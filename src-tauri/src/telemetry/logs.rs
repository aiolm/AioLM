//! Bounded in-memory rings for structured telemetry events and per-session raw
//! child stdout/stderr terminal lines.
use super::throughput::{estimate_prefill_tps, valid_rate, InferenceObservation, InferenceReport};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub(crate) const MAX_EVENT_LOG_ENTRIES: usize = 500;
pub(crate) const MAX_TERMINAL_LINES: usize = 1000;
const MAX_LINE_CHARS: usize = 2048;

fn inference_rate(label: &str, measured: Option<f64>, estimated: Option<f64>) -> Option<String> {
    valid_rate(measured)
        .map(|rate| format!("{label} {rate:.1} tok/s"))
        .or_else(|| estimated.map(|rate| format!("{label} ~{rate:.1} tok/s")))
}

fn prefill_event_detail(
    rate: Option<f64>,
    processed_tokens: Option<u64>,
    input_tokens: Option<u64>,
    first_output_ms: Option<f64>,
) -> Option<String> {
    let estimate = estimate_prefill_tps(processed_tokens.or(input_tokens), first_output_ms);
    inference_rate("pp", rate, estimate).or_else(|| {
        (processed_tokens == Some(0) && input_tokens.is_some_and(|tokens| tokens > 0))
            .then(|| "pp fully cached".to_owned())
    })
}

pub(crate) struct InferenceEventDetails {
    pub message: String,
    pub inference_rates: Option<String>,
}

pub(crate) fn inference_event_details(
    report: &InferenceReport,
    observed: InferenceObservation,
    text_generation: bool,
) -> InferenceEventDetails {
    let mut details = Vec::new();
    let request_ms = observed
        .request_ms
        .filter(|ms| ms.is_finite() && *ms >= 0.0);
    if let Some(ms) = request_ms {
        details.push(format!("{ms:.0} ms"));
    }
    let first_output_ms = report.ttft_ms.filter(|ms| {
        ms.is_finite() && *ms >= 0.0 && request_ms.is_none_or(|request| *ms <= request)
    });
    if let Some(ms) = first_output_ms {
        details.push(format!("first output {ms:.0} ms"));
    }
    if let Some(tokens) = report.decode_tokens {
        details.push(format!("{tokens} tok"));
    }
    let prefill = if text_generation {
        Some(
            prefill_event_detail(
                report.prompt_tps,
                report.prompt_tokens,
                report.context_tokens,
                first_output_ms,
            )
            .unwrap_or_else(|| "pp unavailable".to_owned()),
        )
    } else {
        inference_rate("pp", report.prompt_tps, None)
    };
    let estimated_decode = observed
        .decode_tps(report.decode_tokens)
        .filter(|_| text_generation);
    let decode_rate = inference_rate("tg", report.decode_tps, estimated_decode);
    let decode_missing = text_generation && decode_rate.is_none();
    let decode = decode_rate.or_else(|| text_generation.then(|| "tg unavailable".to_owned()));
    let inference_rates = text_generation.then(|| {
        [prefill.as_deref(), decode.as_deref()]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(" · ")
    });
    details.extend(prefill);
    details.extend(decode);
    if decode_missing {
        if let Some(bytes) = observed.output_bytes.filter(|bytes| *bytes > 0) {
            if let Some(ms) = request_ms.filter(|ms| *ms >= 1.0) {
                let rate = bytes as f64 * 1000.0 / ms;
                details.push(format!("output {bytes} B ({rate:.0} B/s over request)"));
            } else {
                details.push(format!("output {bytes} B"));
            }
        }
    }
    InferenceEventDetails {
        message: details.join(" · "),
        inference_rates,
    }
}

pub(crate) fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Position a Dashboard stream client has already received from one ring.
///
/// `epoch` names the ring instance: it changes whenever the ring is cleared or
/// recreated (and differs across app restarts), so a stale cursor is detected
/// instead of silently skipping or duplicating entries. `seq` is the last
/// committed entry sequence number the client holds.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StreamCursor {
    pub epoch: u64,
    pub seq: u64,
}

/// Hands out ring epochs. Seeded from the wall clock so epochs issued after an
/// app restart never collide with ones a still-open webview remembers.
pub(crate) fn next_stream_epoch() -> u64 {
    static COUNTER: OnceLock<AtomicU64> = OnceLock::new();
    COUNTER
        .get_or_init(|| AtomicU64::new(now_epoch_ms().max(1)))
        .fetch_add(1, Ordering::Relaxed)
}

/// Resolve which committed sequence number a delta should continue after.
/// `None` means the client must discard what it holds and take a full resync.
///
/// Every ring numbers its entries consecutively, so when the oldest entry it
/// still holds (`oldest_seq`) is past the one after the cursor, entries the
/// client never received were evicted (for example while the window was
/// minimized) and appending would leave a silent gap.
pub(crate) fn resume_after(
    cursor: Option<StreamCursor>,
    epoch: u64,
    last_seq: u64,
    oldest_seq: Option<u64>,
) -> Option<u64> {
    cursor
        .filter(|cursor| cursor.epoch == epoch && cursor.seq <= last_seq)
        .filter(|cursor| oldest_seq.is_none_or(|oldest| oldest <= cursor.seq.saturating_add(1)))
        .map(|cursor| cursor.seq)
}

/// Chart history points recorded after a client's [`StreamCursor`].
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryDelta<T> {
    pub epoch: u64,
    pub last_seq: u64,
    /// Replace the held history with `points` instead of appending.
    pub reset: bool,
    pub points: Vec<T>,
}

/// Build a history delta from a bounded ring whose entries carry ascending
/// sequence numbers.
pub(crate) fn history_delta<T: Clone>(
    ring: &VecDeque<T>,
    epoch: u64,
    last_seq: u64,
    cursor: Option<StreamCursor>,
    seq_of: impl Fn(&T) -> u64,
) -> HistoryDelta<T> {
    let after = resume_after(cursor, epoch, last_seq, ring.front().map(&seq_of));
    let from = after.unwrap_or(0);
    HistoryDelta {
        epoch,
        last_seq,
        reset: after.is_none(),
        points: ring
            .iter()
            .filter(|point| seq_of(point) > from)
            .cloned()
            .collect(),
    }
}

/// Keep only the newest `cap` entries of a delta.
fn keep_tail<T>(mut items: Vec<T>, cap: usize) -> Vec<T> {
    let skip = items.len().saturating_sub(cap);
    if skip > 0 {
        items.drain(..skip);
    }
    items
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inference_rates: Option<String>,
}

/// Structured events recorded after a client's [`StreamCursor`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventDelta {
    pub epoch: u64,
    pub last_seq: u64,
    /// The client's cursor was stale (ring cleared, app restarted, or first
    /// request): replace the held list with `entries` instead of appending.
    pub reset: bool,
    pub entries: Vec<TelemetryEvent>,
}

struct EventRingInner {
    epoch: u64,
    next_seq: u64,
    entries: VecDeque<TelemetryEvent>,
}

impl Default for EventRingInner {
    fn default() -> Self {
        Self {
            epoch: next_stream_epoch(),
            next_seq: 0,
            entries: VecDeque::new(),
        }
    }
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
        self.record_with_inference_rates(level, category, session_id, message, None)
    }

    pub(crate) fn record_with_inference_rates(
        &self,
        level: &str,
        category: &str,
        session_id: Option<&str>,
        message: impl Into<String>,
        inference_rates: Option<String>,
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
            inference_rates,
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

    /// Events after `cursor`, at most `limit` (newest kept). A stale or missing
    /// cursor yields the newest `limit` events with `reset` set.
    pub fn delta(&self, cursor: Option<StreamCursor>, limit: usize) -> EventDelta {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let cap = limit.min(MAX_EVENT_LOG_ENTRIES);
        let after = resume_after(
            cursor,
            guard.epoch,
            guard.next_seq,
            guard.entries.front().map(|entry| entry.seq),
        );
        let from = after.unwrap_or(0);
        let fresh: Vec<TelemetryEvent> = if cap == 0 {
            Vec::new()
        } else {
            guard
                .entries
                .iter()
                .filter(|entry| entry.seq > from)
                .cloned()
                .collect()
        };
        // More new events than the client takes would drop the middle ones:
        // send the newest window as a resync instead of an append.
        let overflow = fresh.len() > cap;
        EventDelta {
            epoch: guard.epoch,
            last_seq: guard.next_seq,
            reset: after.is_none() || overflow,
            entries: keep_tail(fresh, cap),
        }
    }

    pub fn clear(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.entries.clear();
        guard.epoch = next_stream_epoch();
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

/// Terminal output of one session after a client's [`StreamCursor`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalDelta {
    pub session_id: String,
    pub epoch: u64,
    pub last_seq: u64,
    /// Replace the held lines with `lines` instead of appending.
    pub reset: bool,
    /// Newly committed (newline-terminated) lines; the cursor advances past them.
    pub lines: Vec<TerminalLine>,
    /// Unfinished in-flight lines, shown after `lines` and replaced wholesale on
    /// every delta. They never advance the cursor, so the completed line that
    /// later takes their sequence number is still delivered.
    pub pending: Vec<TerminalLine>,
}

#[derive(Default)]
struct StreamCarry {
    text: String,
    last_ended_cr: bool,
}

struct TerminalInner {
    epoch: u64,
    next_seq: u64,
    lines: VecDeque<TerminalLine>,
    stdout: StreamCarry,
    stderr: StreamCarry,
}

impl Default for TerminalInner {
    fn default() -> Self {
        Self {
            epoch: next_stream_epoch(),
            next_seq: 0,
            lines: VecDeque::new(),
            stdout: StreamCarry::default(),
            stderr: StreamCarry::default(),
        }
    }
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

    /// Unfinished in-flight lines (no trailing newline yet), numbered after the
    /// last committed line without advancing `next_seq`, so the completed line
    /// replaces them cleanly later.
    fn pending_lines(&self) -> Vec<TerminalLine> {
        let synthetic_seq = self.next_seq.saturating_add(1);
        let mut pending = Vec::new();
        if !self.stdout.text.is_empty() {
            pending.push(TerminalLine {
                seq: synthetic_seq,
                timestamp_ms: now_epoch_ms(),
                stream: "stdout".into(),
                text: bounded_line(&self.stdout.text),
            });
        }
        if !self.stderr.text.is_empty() {
            pending.push(TerminalLine {
                seq: synthetic_seq.saturating_add(1),
                timestamp_ms: now_epoch_ms(),
                stream: "stderr".into(),
                text: bounded_line(&self.stderr.text),
            });
        }
        pending
    }

    fn committed_after(&self, after: Option<u64>) -> Vec<TerminalLine> {
        match after {
            Some(seq) => self
                .lines
                .iter()
                .filter(|line| line.seq > seq)
                .cloned()
                .collect(),
            None => self.lines.iter().cloned().collect(),
        }
    }

    fn snapshot_lines(&self, since_seq: Option<u64>, limit: Option<usize>) -> Vec<TerminalLine> {
        let cap = limit.unwrap_or(MAX_TERMINAL_LINES).min(MAX_TERMINAL_LINES);
        if cap == 0 {
            return Vec::new();
        }
        let mut combined = self.committed_after(since_seq);
        let synthetic_seq = self.next_seq.saturating_add(1);
        if since_seq.is_none_or(|seq| synthetic_seq > seq) {
            combined.extend(self.pending_lines());
        }
        keep_tail(combined, cap)
    }

    fn delta(&self, session_id: &str, cursor: Option<StreamCursor>, limit: usize) -> TerminalDelta {
        let cap = limit.min(MAX_TERMINAL_LINES);
        let after = resume_after(
            cursor,
            self.epoch,
            self.next_seq,
            self.lines.front().map(|line| line.seq),
        );
        let (committed, pending) = if cap == 0 {
            (Vec::new(), Vec::new())
        } else {
            (self.committed_after(after), self.pending_lines())
        };
        // As with events, more new lines than the client keeps is a resync.
        let overflow = committed.len() > cap;
        let lines = keep_tail(committed, cap);
        TerminalDelta {
            session_id: session_id.to_owned(),
            epoch: self.epoch,
            last_seq: self.next_seq,
            reset: after.is_none() || overflow,
            lines,
            pending,
        }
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

    pub fn delta(
        &self,
        session_id: &str,
        cursor: Option<StreamCursor>,
        limit: usize,
    ) -> TerminalDelta {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.delta(session_id, cursor, limit)
    }

    pub fn clear(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.lines.clear();
        guard.stdout = StreamCarry::default();
        guard.stderr = StreamCarry::default();
        guard.epoch = next_stream_epoch();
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

    /// Terminal delta for one session. A session that never produced output has
    /// no buffer yet: report an empty reset so the client drops stale lines.
    pub fn delta(
        &self,
        session_id: &str,
        cursor: Option<StreamCursor>,
        limit: usize,
    ) -> TerminalDelta {
        let key = normalize_session_key(session_id);
        let buffer = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(key)
            .cloned();
        match buffer {
            Some(buf) => buf.delta(key, cursor, limit),
            None => TerminalDelta {
                session_id: key.to_owned(),
                epoch: 0,
                last_seq: 0,
                reset: true,
                lines: Vec::new(),
                pending: Vec::new(),
            },
        }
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
    fn chat_event_estimates_prefill_from_reported_input_and_marks_full_cache_reuse() {
        let mut report = InferenceReport {
            session_id: "default".into(),
            source: "chat".into(),
            phase: "complete".into(),
            prompt_tps: None,
            decode_tps: Some(64.0),
            prompt_tokens: None,
            decode_tokens: Some(10),
            ttft_ms: Some(100.0),
            context_tokens: Some(80),
        };
        let observed = InferenceObservation::default();
        let summary = inference_event_details(&report, observed, true);
        assert!(summary.message.ends_with("pp ~800.0 tok/s · tg 64.0 tok/s"));
        assert_eq!(
            summary.inference_rates.as_deref(),
            Some("pp ~800.0 tok/s · tg 64.0 tok/s")
        );

        report.prompt_tokens = Some(0);
        let summary = inference_event_details(&report, observed, true);
        assert!(summary.message.ends_with("pp fully cached · tg 64.0 tok/s"));
    }

    #[test]
    fn event_log_bounds_capacity_and_filters_by_seq() {
        let ring = EventLogRing::default();
        for index in 0..(MAX_EVENT_LOG_ENTRIES + 25) {
            ring.record(
                "info",
                "session",
                Some("default"),
                format!("event #{index}"),
            );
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
    fn event_delta_appends_after_cursor_and_resets_on_stale_epoch() {
        let ring = EventLogRing::default();
        ring.record("info", "app", None, "first");
        ring.record("info", "app", None, "second");

        let initial = ring.delta(None, 100);
        assert!(initial.reset);
        assert_eq!(initial.entries.len(), 2);
        assert_eq!(initial.last_seq, 2);

        let cursor = StreamCursor {
            epoch: initial.epoch,
            seq: initial.last_seq,
        };
        let idle = ring.delta(Some(cursor), 100);
        assert!(!idle.reset);
        assert!(idle.entries.is_empty());

        ring.record("warn", "api", Some("extra-1"), "third");
        let next = ring.delta(Some(cursor), 100);
        assert!(!next.reset);
        assert_eq!(next.entries.len(), 1);
        assert_eq!(next.entries[0].message, "third");

        // Clearing starts a new epoch, so the old cursor resyncs to the empty ring.
        ring.clear();
        let cleared = ring.delta(Some(cursor), 100);
        assert!(cleared.reset);
        assert_ne!(cleared.epoch, initial.epoch);
        assert!(cleared.entries.is_empty());

        // A cursor ahead of the ring (e.g. from before an app restart) also resyncs.
        let ahead = ring.delta(
            Some(StreamCursor {
                epoch: cleared.epoch,
                seq: 9_999,
            }),
            100,
        );
        assert!(ahead.reset);

        // The limit keeps the newest entries.
        for index in 0..10 {
            ring.record("info", "app", None, format!("bulk {index}"));
        }
        let tail = ring.delta(None, 3);
        assert_eq!(tail.entries.len(), 3);
        assert_eq!(tail.entries[2].message, "bulk 9");
    }

    #[test]
    fn history_delta_resyncs_when_unseen_points_were_evicted() {
        let ring: VecDeque<u64> = (11..=20).collect();
        let cursor = |seq| Some(StreamCursor { epoch: 7, seq });
        // The next point the client expects is still held: append.
        let contiguous = history_delta(&ring, 7, 20, cursor(10), |point| *point);
        assert!(!contiguous.reset);
        assert_eq!(contiguous.points, (11..=20).collect::<Vec<_>>());
        // Points 6..=10 were evicted before the client saw them: replace.
        let gap = history_delta(&ring, 7, 20, cursor(5), |point| *point);
        assert!(gap.reset);
        assert_eq!(gap.points, (11..=20).collect::<Vec<_>>());
        // Nothing new is not a gap.
        let idle = history_delta(&ring, 7, 20, cursor(20), |point| *point);
        assert!(!idle.reset);
        assert!(idle.points.is_empty());
    }

    #[test]
    fn event_and_terminal_deltas_resync_after_eviction_or_overflow() {
        let ring = EventLogRing::default();
        ring.record("info", "app", None, "seen");
        let seen = ring.delta(None, 100);
        let cursor = StreamCursor {
            epoch: seen.epoch,
            seq: seen.last_seq,
        };
        for index in 0..5 {
            ring.record("info", "app", None, format!("new {index}"));
        }
        // Five new events with room for three: the newest three replace the list.
        let overflow = ring.delta(Some(cursor), 3);
        assert!(overflow.reset);
        assert_eq!(overflow.entries.len(), 3);
        assert_eq!(overflow.entries[2].message, "new 4");
        let fits = ring.delta(Some(cursor), 5);
        assert!(!fits.reset);
        assert_eq!(fits.entries.len(), 5);
        for index in 0..MAX_EVENT_LOG_ENTRIES {
            ring.record("info", "app", None, format!("flood {index}"));
        }
        let evicted = ring.delta(Some(cursor), MAX_EVENT_LOG_ENTRIES);
        assert!(evicted.reset);

        let buffer = TerminalBuffer::default();
        buffer.push_chunk(true, "first\n");
        let first = buffer.delta("default", None, 300);
        let cursor = StreamCursor {
            epoch: first.epoch,
            seq: first.last_seq,
        };
        buffer.push_chunk(true, "a\nb\nc\n");
        let overflow = buffer.delta("default", Some(cursor), 2);
        assert!(overflow.reset);
        assert_eq!(overflow.lines.len(), 2);
        assert_eq!(overflow.lines[1].text, "c");
        let fits = buffer.delta("default", Some(cursor), 3);
        assert!(!fits.reset);
        for index in 0..MAX_TERMINAL_LINES {
            buffer.push_chunk(true, &format!("line {index}\n"));
        }
        assert!(buffer.delta("default", Some(cursor), 300).reset);
    }

    #[test]
    fn terminal_delta_separates_pending_line_from_committed_cursor() {
        let registry = TerminalRegistry::default();
        let missing = registry.delta("extra-1", None, 300);
        assert!(missing.reset);
        assert!(missing.lines.is_empty());

        let buffer = registry.buffer_for("extra-1");
        buffer.push_chunk(true, "ready\nloading 10%");
        let first = registry.delta("extra-1", None, 300);
        assert!(first.reset);
        assert_eq!(first.session_id, "extra-1");
        assert_eq!(first.lines.len(), 1);
        assert_eq!(first.lines[0].text, "ready");
        assert_eq!(first.pending.len(), 1);
        assert_eq!(first.pending[0].text, "loading 10%");
        assert_eq!(first.last_seq, 1);

        let cursor = StreamCursor {
            epoch: first.epoch,
            seq: first.last_seq,
        };
        buffer.push_chunk(true, " done\n");
        let second = registry.delta("extra-1", Some(cursor), 300);
        assert!(!second.reset);
        assert_eq!(second.lines.len(), 1);
        assert_eq!(second.lines[0].text, "loading 10% done");
        assert!(second.pending.is_empty());

        // Clearing or removing the session changes the epoch and forces a resync.
        registry.clear("extra-1");
        let cleared = registry.delta("extra-1", Some(cursor), 300);
        assert!(cleared.reset);
        assert!(cleared.lines.is_empty());
        registry.remove("extra-1");
        registry
            .buffer_for("extra-1")
            .push_chunk(false, "restarted\n");
        let recreated = registry.delta("extra-1", Some(cursor), 300);
        assert!(recreated.reset);
        assert_eq!(recreated.lines[0].text, "restarted");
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
