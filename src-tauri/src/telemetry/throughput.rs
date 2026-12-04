//! Real-time and rolling-average Prefill (pp) / Decode (tg) throughput
//! aggregation shared by internal chat streams and external API gateway traffic.
use super::logs::{history_delta, next_stream_epoch, now_epoch_ms, HistoryDelta, StreamCursor};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const MAX_AVG_SAMPLES: usize = 64;
const MAX_HISTORY_POINTS: usize = 120;
const LIVE_THROTTLE_HISTORY: Duration = Duration::from_millis(500);
const LIVE_STALE_AFTER: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InferenceReport {
    pub session_id: String,
    pub source: String,
    pub phase: String,
    pub prompt_tps: Option<f64>,
    pub decode_tps: Option<f64>,
    pub prompt_tokens: Option<u64>,
    pub decode_tokens: Option<u64>,
    pub ttft_ms: Option<f64>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThroughputStats {
    pub live_pp_tps: Option<f64>,
    pub live_tg_tps: Option<f64>,
    pub last_pp_tps: Option<f64>,
    pub last_tg_tps: Option<f64>,
    pub avg_pp_tps: Option<f64>,
    pub avg_tg_tps: Option<f64>,
    pub completed_requests: u64,
    pub total_prompt_tokens: u64,
    pub total_decode_tokens: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThroughputPoint {
    /// Ascending per-tracker sequence number used as the Dashboard stream cursor.
    pub seq: u64,
    pub timestamp_ms: u64,
    pub session_id: String,
    pub source: String,
    pub phase: String,
    pub pp_tps: Option<f64>,
    pub tg_tps: Option<f64>,
}

#[derive(Default)]
struct SessionThroughput {
    live_pp_tps: Option<f64>,
    live_tg_tps: Option<f64>,
    live_updated_at: Option<Instant>,
    last_pp_tps: Option<f64>,
    last_tg_tps: Option<f64>,
    pp_samples: VecDeque<f64>,
    tg_samples: VecDeque<f64>,
    completed_requests: u64,
    total_prompt_tokens: u64,
    total_decode_tokens: u64,
    last_history_live_at: Option<Instant>,
}

struct TrackerInner {
    history_epoch: u64,
    next_history_seq: u64,
    sessions: HashMap<String, SessionThroughput>,
    global_pp_samples: VecDeque<f64>,
    global_tg_samples: VecDeque<f64>,
    global_last_pp_tps: Option<f64>,
    global_last_tg_tps: Option<f64>,
    global_completed_requests: u64,
    global_total_prompt_tokens: u64,
    global_total_decode_tokens: u64,
    history: VecDeque<ThroughputPoint>,
}

impl Default for TrackerInner {
    fn default() -> Self {
        Self {
            history_epoch: next_stream_epoch(),
            next_history_seq: 0,
            sessions: HashMap::new(),
            global_pp_samples: VecDeque::new(),
            global_tg_samples: VecDeque::new(),
            global_last_pp_tps: None,
            global_last_tg_tps: None,
            global_completed_requests: 0,
            global_total_prompt_tokens: 0,
            global_total_decode_tokens: 0,
            history: VecDeque::new(),
        }
    }
}

#[derive(Default)]
pub struct ThroughputTracker {
    inner: Mutex<TrackerInner>,
}

fn valid_rate(value: Option<f64>) -> Option<f64> {
    value.filter(|rate| rate.is_finite() && *rate > 0.0)
}

fn push_sample(ring: &mut VecDeque<f64>, value: f64) {
    ring.push_back(value);
    while ring.len() > MAX_AVG_SAMPLES {
        ring.pop_front();
    }
}

fn average_samples(ring: &VecDeque<f64>) -> Option<f64> {
    if ring.is_empty() {
        return None;
    }
    let sum: f64 = ring.iter().sum();
    let avg = sum / (ring.len() as f64);
    avg.is_finite().then_some(avg)
}

fn normalize_session_id(session_id: &str) -> String {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        "default".to_owned()
    } else {
        trimmed.to_owned()
    }
}

impl ThroughputTracker {
    pub fn record(&self, report: InferenceReport) {
        let now = Instant::now();
        let timestamp_ms = now_epoch_ms();
        let session_id = normalize_session_id(&report.session_id);
        let source = if report.source == "api" {
            "api"
        } else {
            "chat"
        }
        .to_owned();
        let phase = if report.phase == "complete" {
            "complete"
        } else {
            "live"
        }
        .to_owned();
        let pp_tps = valid_rate(report.prompt_tps);
        let tg_tps = valid_rate(report.decode_tps);

        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut push_history_point = false;

        {
            let session = guard.sessions.entry(session_id.clone()).or_default();
            if phase == "complete" {
                session.live_pp_tps = None;
                session.live_tg_tps = None;
                session.live_updated_at = None;
                session.last_history_live_at = None;
                session.completed_requests = session.completed_requests.saturating_add(1);
                if let Some(tokens) = report.prompt_tokens {
                    session.total_prompt_tokens =
                        session.total_prompt_tokens.saturating_add(tokens);
                }
                if let Some(tokens) = report.decode_tokens {
                    session.total_decode_tokens =
                        session.total_decode_tokens.saturating_add(tokens);
                }
                if let Some(pp) = pp_tps {
                    session.last_pp_tps = Some(pp);
                    push_sample(&mut session.pp_samples, pp);
                }
                if let Some(tg) = tg_tps {
                    session.last_tg_tps = Some(tg);
                    push_sample(&mut session.tg_samples, tg);
                }
                if pp_tps.is_some() || tg_tps.is_some() {
                    push_history_point = true;
                }
            } else if pp_tps.is_some() || tg_tps.is_some() {
                if let Some(pp) = pp_tps {
                    session.live_pp_tps = Some(pp);
                }
                if let Some(tg) = tg_tps {
                    session.live_tg_tps = Some(tg);
                }
                session.live_updated_at = Some(now);
                let due = session
                    .last_history_live_at
                    .is_none_or(|prev| now.duration_since(prev) >= LIVE_THROTTLE_HISTORY);
                if due {
                    session.last_history_live_at = Some(now);
                    push_history_point = true;
                }
            }
        }

        if phase == "complete" {
            guard.global_completed_requests = guard.global_completed_requests.saturating_add(1);
            if let Some(tokens) = report.prompt_tokens {
                guard.global_total_prompt_tokens =
                    guard.global_total_prompt_tokens.saturating_add(tokens);
            }
            if let Some(tokens) = report.decode_tokens {
                guard.global_total_decode_tokens =
                    guard.global_total_decode_tokens.saturating_add(tokens);
            }
            if let Some(pp) = pp_tps {
                guard.global_last_pp_tps = Some(pp);
                push_sample(&mut guard.global_pp_samples, pp);
            }
            if let Some(tg) = tg_tps {
                guard.global_last_tg_tps = Some(tg);
                push_sample(&mut guard.global_tg_samples, tg);
            }
        }

        if push_history_point {
            guard.next_history_seq = guard.next_history_seq.saturating_add(1);
            let seq = guard.next_history_seq;
            guard.history.push_back(ThroughputPoint {
                seq,
                timestamp_ms,
                session_id,
                source,
                phase,
                pp_tps,
                tg_tps,
            });
            while guard.history.len() > MAX_HISTORY_POINTS {
                guard.history.pop_front();
            }
        }
    }

    pub fn reset_session_live(&self, session_id: &str) {
        let key = normalize_session_id(session_id);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(session) = guard.sessions.get_mut(&key) {
            session.live_pp_tps = None;
            session.live_tg_tps = None;
            session.live_updated_at = None;
            session.last_history_live_at = None;
        }
    }

    pub fn remove_session(&self, session_id: &str) {
        let key = normalize_session_id(session_id);
        if key != "default" {
            self.inner
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .sessions
                .remove(&key);
        }
    }

    pub fn session_stats(&self, session_id: &str) -> ThroughputStats {
        let key = normalize_session_id(session_id);
        let now = Instant::now();
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(session) = guard.sessions.get(&key) else {
            return ThroughputStats::default();
        };
        let fresh = session
            .live_updated_at
            .is_some_and(|updated| now.saturating_duration_since(updated) <= LIVE_STALE_AFTER);
        ThroughputStats {
            live_pp_tps: if fresh { session.live_pp_tps } else { None },
            live_tg_tps: if fresh { session.live_tg_tps } else { None },
            last_pp_tps: session.last_pp_tps,
            last_tg_tps: session.last_tg_tps,
            avg_pp_tps: average_samples(&session.pp_samples),
            avg_tg_tps: average_samples(&session.tg_samples),
            completed_requests: session.completed_requests,
            total_prompt_tokens: session.total_prompt_tokens,
            total_decode_tokens: session.total_decode_tokens,
        }
    }

    pub fn aggregate(
        &self,
        live_session_ids: &[String],
    ) -> (ThroughputStats, Vec<ThroughputPoint>) {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let stats = aggregate_stats(&guard, live_session_ids);
        let history = guard.history.iter().cloned().collect();
        (stats, history)
    }

    /// Aggregate stats plus only the history points after `cursor`.
    pub fn aggregate_since(
        &self,
        live_session_ids: &[String],
        cursor: Option<StreamCursor>,
    ) -> (ThroughputStats, HistoryDelta<ThroughputPoint>) {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let stats = aggregate_stats(&guard, live_session_ids);
        let delta = history_delta(
            &guard.history,
            guard.history_epoch,
            guard.next_history_seq,
            cursor,
            |point| point.seq,
        );
        (stats, delta)
    }
}

fn aggregate_stats(guard: &TrackerInner, live_session_ids: &[String]) -> ThroughputStats {
    let now = Instant::now();
    let mut live_pp_sum = 0.0_f64;
    let mut has_live_pp = false;
    let mut live_tg_sum = 0.0_f64;
    let mut has_live_tg = false;

    for id in live_session_ids {
        if let Some(session) = guard.sessions.get(id) {
            let fresh = session
                .live_updated_at
                .is_some_and(|updated| now.saturating_duration_since(updated) <= LIVE_STALE_AFTER);
            if !fresh {
                continue;
            }
            if let Some(pp) = session.live_pp_tps {
                live_pp_sum += pp;
                has_live_pp = true;
            }
            if let Some(tg) = session.live_tg_tps {
                live_tg_sum += tg;
                has_live_tg = true;
            }
        }
    }

    ThroughputStats {
        live_pp_tps: has_live_pp.then_some(live_pp_sum),
        live_tg_tps: has_live_tg.then_some(live_tg_sum),
        last_pp_tps: guard.global_last_pp_tps,
        last_tg_tps: guard.global_last_tg_tps,
        avg_pp_tps: average_samples(&guard.global_pp_samples),
        avg_tg_tps: average_samples(&guard.global_tg_samples),
        completed_requests: guard.global_completed_requests,
        total_prompt_tokens: guard.global_total_prompt_tokens,
        total_decode_tokens: guard.global_total_decode_tokens,
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct ExtractedTimings {
    pub prompt_tps: Option<f64>,
    pub decode_tps: Option<f64>,
    pub prompt_tokens: Option<u64>,
    pub decode_tokens: Option<u64>,
}

fn positive_f64(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v > 0.0)
}

fn token_u64(value: Option<&Value>) -> Option<u64> {
    value.and_then(Value::as_u64)
}

/// Extract prefill/decode tokens and throughput rates from an OpenAI-compatible
/// response payload or SSE chunk (mirroring `src/shared/lib/metrics.ts`).
pub(crate) fn extract_timings_from_json(
    value: &Value,
    request_ms: Option<f64>,
    first_token_ms: Option<f64>,
) -> ExtractedTimings {
    let timings = value.get("timings").and_then(Value::as_object);
    let usage = value
        .get("usage")
        .or_else(|| value.get("message").and_then(|msg| msg.get("usage")))
        .and_then(Value::as_object);
    let metrics = value.get("metrics").and_then(Value::as_object);

    let prompt_tokens_total = usage.and_then(|u| {
        token_u64(u.get("prompt_tokens")).or_else(|| token_u64(u.get("input_tokens")))
    });
    let cached_tokens = timings
        .and_then(|t| token_u64(t.get("cache_n")))
        .or_else(|| {
            usage
                .and_then(|u| u.get("prompt_tokens_details"))
                .and_then(Value::as_object)
                .and_then(|details| token_u64(details.get("cached_tokens")))
        });
    let uncached_prompt_tokens = match (prompt_tokens_total, cached_tokens) {
        (Some(total), Some(cached)) if cached <= total => Some(total - cached),
        (total, _) => total,
    };

    let prompt_tokens = timings
        .and_then(|t| token_u64(t.get("prompt_n")))
        .or(uncached_prompt_tokens);
    let prompt_ms = timings.and_then(|t| positive_f64(t.get("prompt_ms")));
    let prompt_tps = timings
        .and_then(|t| positive_f64(t.get("prompt_per_second")))
        .or_else(|| match (prompt_tokens, prompt_ms) {
            (Some(tokens), Some(ms)) if tokens > 0 => Some((tokens as f64) / ms * 1000.0),
            _ => None,
        });

    let decode_tokens = timings
        .and_then(|t| token_u64(t.get("predicted_n")))
        .or_else(|| {
            usage.and_then(|u| {
                token_u64(u.get("completion_tokens")).or_else(|| token_u64(u.get("output_tokens")))
            })
        });
    let native_gen_ms = timings.and_then(|t| positive_f64(t.get("predicted_ms")));
    let server_gen_ms = metrics.and_then(|m| positive_f64(m.get("generation_time_ms")));

    let decode_tps = timings
        .and_then(|t| positive_f64(t.get("predicted_per_second")))
        .or_else(|| {
            if let (Some(tokens), Some(ms)) = (decode_tokens, native_gen_ms) {
                (tokens > 0).then(|| (tokens as f64) / ms * 1000.0)
            } else if let (Some(tokens), Some(ms)) = (decode_tokens, server_gen_ms) {
                let intervals = tokens.saturating_sub(1);
                (intervals > 0).then(|| (intervals as f64) / ms * 1000.0)
            } else if let (Some(tokens), Some(total_ms), Some(ttft_ms)) =
                (decode_tokens, request_ms, first_token_ms)
            {
                let gen_ms = total_ms - ttft_ms;
                let intervals = tokens.saturating_sub(1);
                (intervals > 0 && gen_ms > 5.0).then(|| (intervals as f64) / gen_ms * 1000.0)
            } else {
                None
            }
        });

    ExtractedTimings {
        prompt_tps,
        decode_tps,
        prompt_tokens,
        decode_tokens,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tracker_computes_live_sums_and_rolling_averages() {
        let tracker = ThroughputTracker::default();
        tracker.record(InferenceReport {
            session_id: "default".into(),
            source: "chat".into(),
            phase: "live".into(),
            prompt_tps: Some(420.0),
            decode_tps: Some(68.5),
            prompt_tokens: Some(128),
            decode_tokens: Some(16),
            ttft_ms: Some(305.0),
        });
        tracker.record(InferenceReport {
            session_id: "extra".into(),
            source: "api".into(),
            phase: "live".into(),
            prompt_tps: Some(200.0),
            decode_tps: Some(31.5),
            prompt_tokens: Some(64),
            decode_tokens: Some(10),
            ttft_ms: Some(150.0),
        });

        let active = vec!["default".to_owned(), "extra".to_owned()];
        let (stats, history) = tracker.aggregate(&active);
        assert_eq!(stats.live_pp_tps, Some(620.0));
        assert_eq!(stats.live_tg_tps, Some(100.0));
        assert_eq!(stats.completed_requests, 0);
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].seq, 1);
        assert_eq!(history[1].seq, 2);

        // The stream delta only carries points after the client's cursor.
        let (_, full) = tracker.aggregate_since(&active, None);
        assert!(full.reset);
        assert_eq!(full.points.len(), 2);
        let cursor = StreamCursor {
            epoch: full.epoch,
            seq: 1,
        };
        let (delta_stats, delta) = tracker.aggregate_since(&active, Some(cursor));
        assert!(!delta.reset);
        assert_eq!(delta_stats, stats);
        assert_eq!(delta.points.len(), 1);
        assert_eq!(delta.points[0].session_id, "extra");

        tracker.record(InferenceReport {
            session_id: "default".into(),
            source: "chat".into(),
            phase: "complete".into(),
            prompt_tps: Some(400.0),
            decode_tps: Some(60.0),
            prompt_tokens: Some(128),
            decode_tokens: Some(64),
            ttft_ms: Some(310.0),
        });
        tracker.record(InferenceReport {
            session_id: "extra".into(),
            source: "api".into(),
            phase: "complete".into(),
            prompt_tps: Some(200.0),
            decode_tps: Some(40.0),
            prompt_tokens: Some(64),
            decode_tokens: Some(32),
            ttft_ms: Some(160.0),
        });

        let (stats, _) = tracker.aggregate(&active);
        assert_eq!(stats.live_pp_tps, None);
        assert_eq!(stats.live_tg_tps, None);
        assert_eq!(stats.avg_pp_tps, Some(300.0));
        assert_eq!(stats.avg_tg_tps, Some(50.0));
        assert_eq!(stats.last_pp_tps, Some(200.0));
        assert_eq!(stats.last_tg_tps, Some(40.0));
        assert_eq!(stats.completed_requests, 2);
        assert_eq!(stats.total_prompt_tokens, 192);
        assert_eq!(stats.total_decode_tokens, 96);

        let default_stats = tracker.session_stats("default");
        assert_eq!(default_stats.avg_tg_tps, Some(60.0));
        assert_eq!(default_stats.total_decode_tokens, 64);
    }

    #[test]
    fn extract_timings_supports_llama_and_openai_usage() {
        let llama = json!({
            "timings": {
                "prompt_n": 100,
                "prompt_ms": 200.0,
                "prompt_per_second": 500.0,
                "predicted_n": 50,
                "predicted_ms": 1000.0,
                "predicted_per_second": 50.0
            }
        });
        let extracted = extract_timings_from_json(&llama, None, None);
        assert_eq!(extracted.prompt_tps, Some(500.0));
        assert_eq!(extracted.decode_tps, Some(50.0));
        assert_eq!(extracted.prompt_tokens, Some(100));
        assert_eq!(extracted.decode_tokens, Some(50));

        let vllm = json!({
            "usage": { "prompt_tokens": 200, "completion_tokens": 51 },
            "metrics": { "generation_time_ms": 1000.0 }
        });
        let extracted_vllm = extract_timings_from_json(&vllm, None, None);
        assert_eq!(extracted_vllm.decode_tps, Some(50.0));
        assert_eq!(extracted_vllm.decode_tokens, Some(51));
    }
}
