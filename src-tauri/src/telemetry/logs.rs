//! Bounded in-memory rings for structured telemetry events and per-session raw
//! child stdout/stderr terminal lines.
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

pub(crate) const MAX_EVENT_LOG_ENTRIES: usize = 500;
pub(crate) const MAX_TERMINAL_LINES: usize = 1000;
const MAX_LINE_CHARS: usize = 2048;

pub(crate) fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn bounded_line(text: &str) -> String {
    if text.chars().count() <= MAX_LINE_CHARS {
        text.to_owned()
    } else {
        let mut clipped: String = text.chars().take(MAX_LINE_CHARS).collect();
        clipped.push('…');
        clipped
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryEvent {
    pub seq: u64,
    pub timestamp_ms: u64,
    pub level: String,
    pub category: String,
    pub session_id: Option<String>,
    pub message: String,
}

#[derive(Default)]
struct EventRingInner {
    next_seq: u64,
    entries: VecDeque<TelemetryEvent>,
}

#[derive(Default)]
pub struct EventLogRing {
    inner: Mutex<EventRingInner>,
}

impl EventLogRing {
    pub fn record(
        &self,
        level: &str,
        category: &str,
        session_id: Option<&str>,
        message: impl Into<String>,
    ) -> TelemetryEvent {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.next_seq = guard.next_seq.saturating_add(1);
        let event = TelemetryEvent {
            seq: guard.next_seq,
            timestamp_ms: now_epoch_ms(),
            level: level.to_owned(),
            category: category.to_owned(),
            session_id: session_id
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .map(str::to_owned),
            message: bounded_line(message.into().trim()),
        };
        guard.entries.push_back(event.clone());
        while guard.entries.len() > MAX_EVENT_LOG_ENTRIES {
            guard.entries.pop_front();
        }
        event
    }

    pub fn list(&self, since_seq: Option<u64>, limit: Option<usize>) -> Vec<TelemetryEvent> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let cap = limit
            .unwrap_or(MAX_EVENT_LOG_ENTRIES)
            .min(MAX_EVENT_LOG_ENTRIES);
        if cap == 0 {
            return Vec::new();
        }
        let filtered: Vec<TelemetryEvent> = match since_seq {
            Some(seq) => guard
                .entries
                .iter()
                .filter(|entry| entry.seq > seq)
                .cloned()
                .collect(),
            None => guard.entries.iter().cloned().collect(),
        };
        let skip = filtered.len().saturating_sub(cap);
        filtered.into_iter().skip(skip).collect()
    }

    pub fn clear(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.entries.clear();
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalLine {
    pub seq: u64,
    pub timestamp_ms: u64,
    pub stream: String,
    pub text: String,
}

#[derive(Default)]
struct StreamCarry {
    text: String,
    last_ended_cr: bool,
}

#[derive(Default)]
struct TerminalInner {
    next_seq: u64,
    lines: VecDeque<TerminalLine>,
    stdout: StreamCarry,
    stderr: StreamCarry,
}

impl TerminalInner {
    fn push_line(&mut self, stream: &'static str, text: &str) {
        self.next_seq = self.next_seq.saturating_add(1);
        self.lines.push_back(TerminalLine {
            seq: self.next_seq,
            timestamp_ms: now_epoch_ms(),
            stream: stream.to_owned(),
            text: bounded_line(text),
        });
        while self.lines.len() > MAX_TERMINAL_LINES {
            self.lines.pop_front();
        }
    }

    fn ingest(&mut self, is_stdout: bool, chunk: &str) {
        let stream = if is_stdout { "stdout" } else { "stderr" };
        let mut pending_flush: Vec<String> = Vec::new();
        let carry = if is_stdout {
            &mut self.stdout
        } else {
            &mut self.stderr
        };

        for ch in chunk.chars() {
            match ch {
                '\n' => {
                    if !carry.last_ended_cr {
                        pending_flush.push(std::mem::take(&mut carry.text));
                    }
                    carry.last_ended_cr = false;
                }
                '\r' => {
                    pending_flush.push(std::mem::take(&mut carry.text));
                    carry.last_ended_cr = true;
                }
                _ => {
                    carry.last_ended_cr = false;
                    carry.text.push(ch);
                    if carry.text.chars().count() >= MAX_LINE_CHARS {
                        pending_flush.push(std::mem::take(&mut carry.text));
                    }
                }
            }
        }

        for line in pending_flush {
            self.push_line(stream, &line);
        }
    }

    fn snapshot_lines(&self, since_seq: Option<u64>, limit: Option<usize>) -> Vec<TerminalLine> {
        let cap = limit.unwrap_or(MAX_TERMINAL_LINES).min(MAX_TERMINAL_LINES);
        if cap == 0 {
            return Vec::new();
        }
        let mut combined: Vec<TerminalLine> = match since_seq {
            Some(seq) => self
                .lines
                .iter()
                .filter(|line| line.seq > seq)
                .cloned()
                .collect(),
            None => self.lines.iter().cloned().collect(),
        };
        // Surface an unfinished in-flight line if no trailing newline arrived yet,
        // without advancing `seq` so the completed line replaces it cleanly later.
        let synthetic_seq = self.next_seq.saturating_add(1);
        if since_seq.is_none_or(|seq| synthetic_seq > seq) {
            if !self.stdout.text.is_empty() {
                combined.push(TerminalLine {
                    seq: synthetic_seq,
                    timestamp_ms: now_epoch_ms(),
                    stream: "stdout".into(),
                    text: bounded_line(&self.stdout.text),
                });
            }
            if !self.stderr.text.is_empty() {
                combined.push(TerminalLine {
                    seq: synthetic_seq.saturating_add(1),
                    timestamp_ms: now_epoch_ms(),
                    stream: "stderr".into(),
                    text: bounded_line(&self.stderr.text),
                });
            }
        }
        let skip = combined.len().saturating_sub(cap);
        combined.into_iter().skip(skip).collect()
    }
}

#[derive(Default)]
pub struct TerminalBuffer {
    inner: Mutex<TerminalInner>,
}

impl TerminalBuffer {
    pub fn push_chunk(&self, is_stdout: bool, text: &str) {
        if text.is_empty() {
            return;
        }
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.ingest(is_stdout, text);
    }

    pub fn lines(&self, since_seq: Option<u64>, limit: Option<usize>) -> Vec<TerminalLine> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.snapshot_lines(since_seq, limit)
    }

    pub fn clear(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.lines.clear();
        guard.stdout = StreamCarry::default();
        guard.stderr = StreamCarry::default();
    }
}

#[derive(Default)]
pub struct TerminalRegistry {
    sessions: Mutex<HashMap<String, Arc<TerminalBuffer>>>,
}

impl TerminalRegistry {
    pub fn buffer_for(&self, session_id: &str) -> Arc<TerminalBuffer> {
        let key = normalize_session_key(session_id);
        let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .entry(key.to_owned())
            .or_insert_with(|| Arc::new(TerminalBuffer::default()))
            .clone()
    }

    pub fn lines(
        &self,
        session_id: &str,
        since_seq: Option<u64>,
        limit: Option<usize>,
    ) -> Vec<TerminalLine> {
        let key = normalize_session_key(session_id);
        let buffer = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(key)
            .cloned();
        buffer
            .map(|buf| buf.lines(since_seq, limit))
            .unwrap_or_default()
    }

    pub fn clear(&self, session_id: &str) {
        let key = normalize_session_key(session_id);
        if let Some(buffer) = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(key)
            .cloned()
        {
            buffer.clear();
        }
    }

    pub fn remove(&self, session_id: &str) {
        let key = normalize_session_key(session_id);
        if key != "default" {
            self.sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(key);
        }
    }
}

fn normalize_session_key(session_id: &str) -> &str {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        "default"
    } else {
        trimmed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_log_bounds_capacity_and_filters_by_seq() {
        let ring = EventLogRing::default();
        for index in 0..(MAX_EVENT_LOG_ENTRIES + 25) {
            ring.record("info", "session", Some("default"), format!("event #{index}"));
        }
        let all = ring.list(None, None);
        assert_eq!(all.len(), MAX_EVENT_LOG_ENTRIES);
        assert_eq!(all.first().unwrap().seq, 26);
        assert_eq!(all.last().unwrap().seq, (MAX_EVENT_LOG_ENTRIES + 25) as u64);

        let delta = ring.list(Some(520), None);
        assert_eq!(delta.len(), 5);
        assert_eq!(delta[0].seq, 521);

        ring.clear();
        assert!(ring.list(None, None).is_empty());
        let after_clear = ring.record("warn", "api", None, "restarted");
        assert!(after_clear.seq > 525);
    }

    #[test]
    fn terminal_buffer_handles_partial_chunks_crlf_and_separate_streams() {
        let buf = TerminalBuffer::default();
        buf.push_chunk(true, "loading model");
        buf.push_chunk(false, "stderr warning\r\n");
        buf.push_chunk(true, " 50%\rloading model 100%\r\nready\n");

        let lines = buf.lines(None, None);
        assert_eq!(lines.len(), 4);
        assert_eq!(lines[0].stream, "stderr");
        assert_eq!(lines[0].text, "stderr warning");
        assert_eq!(lines[1].stream, "stdout");
        assert_eq!(lines[1].text, "loading model 50%");
        assert_eq!(lines[2].stream, "stdout");
        assert_eq!(lines[2].text, "loading model 100%");
        assert_eq!(lines[3].stream, "stdout");
        assert_eq!(lines[3].text, "ready");
    }

    #[test]
    fn errbuf_terminal_sink_strips_ansi_and_redacts_secrets() {
        let err = crate::server::ErrBuf::default();
        let buf = Arc::new(TerminalBuffer::default());
        let target = buf.clone();
        err.set_terminal_sink(Some(Arc::new(move |is_stdout, chunk| {
            target.push_chunk(is_stdout, chunk);
        })));
        err.set_secret("lb-secret-token");
        err.push(b"\x1b[32mAuth bearer lb-secret-token failed\x1b[0m\n");

        let lines = buf.lines(None, None);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].stream, "stderr");
        assert!(!lines[0].text.contains("lb-secret-token"));
        assert_eq!(lines[0].text, "Auth bearer [REDACTED] failed");
    }
}
