//! Real-time and rolling-average Prefill (pp) / Decode (tg) throughput
//! aggregation shared by internal chat streams and external API gateway traffic.
use super::logs::{history_delta, next_stream_epoch, now_epoch_ms, HistoryDelta, StreamCursor};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const MAX_AVG_SAMPLES: usize = 64;
const MAX_HISTORY_POINTS: usize = 50;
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
    #[serde(default)]
    pub context_tokens: Option<u64>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InferenceObservation {
    pub request_ms: Option<f64>,
    pub output_span_ms: Option<f64>,
    pub output_bytes: Option<u64>,
}

impl InferenceObservation {
    pub fn decode_tps(self, tokens: Option<u64>) -> Option<f64> {
        let intervals = tokens?.checked_sub(1)?;
        let span = self.output_span_ms?;
        let request = self.request_ms?;
        (intervals > 0 && span.is_finite() && request.is_finite() && span > 5.0 && span <= request)
            .then(|| intervals as f64 * 1000.0 / span)
    }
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
    pub last_ttft_ms: Option<f64>,
    pub avg_ttft_ms: Option<f64>,
    pub completed_requests: u64,
    pub total_prompt_tokens: u64,
    pub total_decode_tokens: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelThroughputStats {
    pub model: String,
    pub throughput: ThroughputStats,
    pub last_pp_estimated: bool,
    pub last_activity_ms: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThroughputPoint {
    /// Ascending per-tracker sequence number used as the Dashboard stream cursor.
    pub seq: u64,
    pub timestamp_ms: u64,
    pub session_id: String,
    pub model: Option<String>,
    pub source: String,
    pub context_tokens: Option<u64>,
    pub prompt_tokens: Option<u64>,
    pub decode_tokens: Option<u64>,
    pub pp_tps: Option<f64>,
    pub pp_estimated: bool,
    pub tg_tps: Option<f64>,
    pub ttft_ms: Option<f64>,
}

#[derive(Default)]
struct SessionThroughput {
    model: Option<String>,
    live_pp_tps: Option<f64>,
    live_tg_tps: Option<f64>,
    live_updated_at: Option<Instant>,
    last_pp_tps: Option<f64>,
    last_tg_tps: Option<f64>,
    last_ttft_ms: Option<f64>,
    pp_samples: VecDeque<f64>,
    tg_samples: VecDeque<f64>,
    ttft_samples: VecDeque<f64>,
    completed_requests: u64,
    total_prompt_tokens: u64,
    total_decode_tokens: u64,
}

#[derive(Default)]
struct ModelThroughput {
    last_pp_tps: Option<f64>,
    last_pp_estimated: bool,
    last_tg_tps: Option<f64>,
    last_ttft_ms: Option<f64>,
    pp_samples: VecDeque<f64>,
    tg_samples: VecDeque<f64>,
    ttft_samples: VecDeque<f64>,
    completed_requests: u64,
    total_prompt_tokens: u64,
    total_decode_tokens: u64,
    last_activity_ms: Option<u64>,
}

struct TrackerInner {
    history_epoch: u64,
    next_history_seq: u64,
    sessions: HashMap<String, SessionThroughput>,
    models: HashMap<String, ModelThroughput>,
    global_pp_samples: VecDeque<f64>,
    global_tg_samples: VecDeque<f64>,
    global_ttft_samples: VecDeque<f64>,
    global_last_pp_tps: Option<f64>,
    global_last_tg_tps: Option<f64>,
    global_last_ttft_ms: Option<f64>,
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
            models: HashMap::new(),
            global_pp_samples: VecDeque::new(),
            global_tg_samples: VecDeque::new(),
            global_ttft_samples: VecDeque::new(),
            global_last_pp_tps: None,
            global_last_tg_tps: None,
            global_last_ttft_ms: None,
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

pub(crate) fn valid_rate(value: Option<f64>) -> Option<f64> {
    value.filter(|rate| rate.is_finite() && *rate > 0.0)
}

pub(crate) fn estimate_prefill_tps(
    tokens: Option<u64>,
    first_output_ms: Option<f64>,
) -> Option<f64> {
    let tokens = tokens?;
    let ms = valid_rate(first_output_ms)?;
    (tokens > 0 && ms >= 5.0).then(|| tokens as f64 * 1000.0 / ms)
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
    pub fn set_session_model(&self, session_id: &str, model: &str) {
        let key = normalize_session_id(session_id);
        let trimmed = model.trim();
        let next_model = (!trimmed.is_empty()).then(|| trimmed.to_owned());
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let session = guard.sessions.entry(key).or_default();
        if session.model != next_model {
            *session = SessionThroughput {
                model: next_model,
                ..SessionThroughput::default()
            };
        }
    }

    pub fn ensure_session_model(&self, session_id: &str, model: &str) {
        let trimmed = model.trim();
        if trimmed.is_empty() {
            return;
        }
        let key = normalize_session_id(session_id);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let session = guard.sessions.entry(key).or_default();
        if session.model.is_none() {
            session.model = Some(trimmed.to_owned());
        }
    }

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
        let is_complete = report.phase == "complete";
        let reported_pp_tps = valid_rate(report.prompt_tps);
        let tg_tps = valid_rate(report.decode_tps);
        let ttft_ms = valid_rate(report.ttft_ms);

        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());

        if !is_complete {
            if reported_pp_tps.is_some() || tg_tps.is_some() {
                let session = guard.sessions.entry(session_id).or_default();
                if let Some(pp) = reported_pp_tps {
                    session.live_pp_tps = Some(pp);
                }
                if let Some(tg) = tg_tps {
                    session.live_tg_tps = Some(tg);
                }
                session.live_updated_at = Some(now);
            }
            return;
        }

        let pp_tps =
            reported_pp_tps.or_else(|| estimate_prefill_tps(report.prompt_tokens, ttft_ms));
        let pp_estimated = reported_pp_tps.is_none() && pp_tps.is_some();

        let model = {
            let session = guard.sessions.entry(session_id.clone()).or_default();
            session.live_pp_tps = None;
            session.live_tg_tps = None;
            session.live_updated_at = None;
            session.completed_requests = session.completed_requests.saturating_add(1);
            if let Some(tokens) = report.prompt_tokens {
                session.total_prompt_tokens = session.total_prompt_tokens.saturating_add(tokens);
            }
            if let Some(tokens) = report.decode_tokens {
                session.total_decode_tokens = session.total_decode_tokens.saturating_add(tokens);
            }
            if let Some(pp) = pp_tps {
                session.last_pp_tps = Some(pp);
                push_sample(&mut session.pp_samples, pp);
            }
            if let Some(tg) = tg_tps {
                session.last_tg_tps = Some(tg);
                push_sample(&mut session.tg_samples, tg);
            }
            if let Some(ttft) = ttft_ms {
                session.last_ttft_ms = Some(ttft);
                push_sample(&mut session.ttft_samples, ttft);
            }
            session.model.clone()
        };

        if let Some(ref model_name) = model {
            let entry = guard.models.entry(model_name.clone()).or_default();
            entry.completed_requests = entry.completed_requests.saturating_add(1);
            if let Some(tokens) = report.prompt_tokens {
                entry.total_prompt_tokens = entry.total_prompt_tokens.saturating_add(tokens);
            }
            if let Some(tokens) = report.decode_tokens {
                entry.total_decode_tokens = entry.total_decode_tokens.saturating_add(tokens);
            }
            if let Some(pp) = pp_tps {
                entry.last_pp_tps = Some(pp);
                entry.last_pp_estimated = pp_estimated;
                push_sample(&mut entry.pp_samples, pp);
            }
            if let Some(tg) = tg_tps {
                entry.last_tg_tps = Some(tg);
                push_sample(&mut entry.tg_samples, tg);
            }
            if let Some(ttft) = ttft_ms {
                entry.last_ttft_ms = Some(ttft);
                push_sample(&mut entry.ttft_samples, ttft);
            }
            entry.last_activity_ms = Some(timestamp_ms);
        }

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
        if let Some(ttft) = ttft_ms {
            guard.global_last_ttft_ms = Some(ttft);
            push_sample(&mut guard.global_ttft_samples, ttft);
        }

        if pp_tps.is_some() || tg_tps.is_some() || ttft_ms.is_some() {
            guard.next_history_seq = guard.next_history_seq.saturating_add(1);
            let seq = guard.next_history_seq;
            guard.history.push_back(ThroughputPoint {
                seq,
                timestamp_ms,
                session_id,
                model,
                source,
                context_tokens: report.context_tokens,
                prompt_tokens: report.prompt_tokens,
                decode_tokens: report.decode_tokens,
                pp_tps,
                pp_estimated,
                tg_tps,
                ttft_ms,
            });
            while guard.history.len() > MAX_HISTORY_POINTS {
                guard.history.pop_front();
            }
        }
    }

    /// Clears completed-request counters, averages and the speed history for
    /// every scope (overall, per model, per session). Session model attribution
    /// and in-flight live rates stay, so a request streaming during the reset
    /// keeps its live reading and counts as the first sample afterwards. The
    /// history ring gets a new epoch, so Dashboard cursors resync to empty.
    pub fn reset_stats(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let inner = &mut *guard;
        for session in inner.sessions.values_mut() {
            *session = SessionThroughput {
                model: session.model.take(),
                live_pp_tps: session.live_pp_tps,
                live_tg_tps: session.live_tg_tps,
                live_updated_at: session.live_updated_at,
                ..SessionThroughput::default()
            };
        }
        let sessions = std::mem::take(&mut inner.sessions);
        *inner = TrackerInner {
            sessions,
            ..TrackerInner::default()
        };
    }

    pub fn reset_session_live(&self, session_id: &str) {
        let key = normalize_session_id(session_id);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(session) = guard.sessions.get_mut(&key) {
            session.live_pp_tps = None;
            session.live_tg_tps = None;
            session.live_updated_at = None;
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
            last_ttft_ms: session.last_ttft_ms,
            avg_ttft_ms: average_samples(&session.ttft_samples),
            completed_requests: session.completed_requests,
            total_prompt_tokens: session.total_prompt_tokens,
            total_decode_tokens: session.total_decode_tokens,
        }
    }

    pub fn aggregate(
        &self,
        live_session_ids: &[String],
    ) -> (
        ThroughputStats,
        Vec<ModelThroughputStats>,
        Vec<ThroughputPoint>,
    ) {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let stats = aggregate_stats(&guard, live_session_ids);
        let models = aggregate_model_stats(&guard, live_session_ids);
        let history = guard.history.iter().cloned().collect();
        (stats, models, history)
    }

    /// Aggregate stats plus only the history points after `cursor`.
    pub fn aggregate_since(
        &self,
        live_session_ids: &[String],
        cursor: Option<StreamCursor>,
    ) -> (
        ThroughputStats,
        Vec<ModelThroughputStats>,
        HistoryDelta<ThroughputPoint>,
    ) {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let stats = aggregate_stats(&guard, live_session_ids);
        let models = aggregate_model_stats(&guard, live_session_ids);
        let delta = history_delta(
            &guard.history,
            guard.history_epoch,
            guard.next_history_seq,
            cursor,
            |point| point.seq,
        );
        (stats, models, delta)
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
        last_ttft_ms: guard.global_last_ttft_ms,
        avg_ttft_ms: average_samples(&guard.global_ttft_samples),
        completed_requests: guard.global_completed_requests,
        total_prompt_tokens: guard.global_total_prompt_tokens,
        total_decode_tokens: guard.global_total_decode_tokens,
    }
}

fn aggregate_model_stats(
    guard: &TrackerInner,
    live_session_ids: &[String],
) -> Vec<ModelThroughputStats> {
    let now = Instant::now();
    let mut live_by_model: HashMap<String, (Option<f64>, Option<f64>)> = HashMap::new();
    for id in live_session_ids {
        let Some(session) = guard.sessions.get(id) else {
            continue;
        };
        let Some(ref model_name) = session.model else {
            continue;
        };
        let fresh = session
            .live_updated_at
            .is_some_and(|updated| now.saturating_duration_since(updated) <= LIVE_STALE_AFTER);
        if !fresh {
            continue;
        }
        let entry = live_by_model
            .entry(model_name.clone())
            .or_insert((None, None));
        if let Some(pp) = session.live_pp_tps {
            entry.0 = Some(entry.0.unwrap_or(0.0) + pp);
        }
        if let Some(tg) = session.live_tg_tps {
            entry.1 = Some(entry.1.unwrap_or(0.0) + tg);
        }
    }

    let mut rows: Vec<ModelThroughputStats> = guard
        .models
        .iter()
        .map(|(model, entry)| {
            let (live_pp_tps, live_tg_tps) = live_by_model.remove(model).unwrap_or((None, None));
            ModelThroughputStats {
                model: model.clone(),
                throughput: ThroughputStats {
                    live_pp_tps,
                    live_tg_tps,
                    last_pp_tps: entry.last_pp_tps,
                    last_tg_tps: entry.last_tg_tps,
                    avg_pp_tps: average_samples(&entry.pp_samples),
                    avg_tg_tps: average_samples(&entry.tg_samples),
                    last_ttft_ms: entry.last_ttft_ms,
                    avg_ttft_ms: average_samples(&entry.ttft_samples),
                    completed_requests: entry.completed_requests,
                    total_prompt_tokens: entry.total_prompt_tokens,
                    total_decode_tokens: entry.total_decode_tokens,
                },
                last_pp_estimated: entry.last_pp_estimated,
                last_activity_ms: entry.last_activity_ms,
            }
        })
        .collect();

    for (model, (live_pp_tps, live_tg_tps)) in live_by_model {
        rows.push(ModelThroughputStats {
            model,
            throughput: ThroughputStats {
                live_pp_tps,
                live_tg_tps,
                ..ThroughputStats::default()
            },
            last_pp_estimated: false,
            last_activity_ms: None,
        });
    }

    rows.sort_by(|a, b| {
        b.last_activity_ms
            .cmp(&a.last_activity_ms)
            .then_with(|| a.model.cmp(&b.model))
    });
    rows
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct ExtractedTimings {
    pub prompt_tps: Option<f64>,
    pub decode_tps: Option<f64>,
    pub prompt_tokens: Option<u64>,
    pub processed_prompt_tokens: Option<u64>,
    pub decode_tokens: Option<u64>,
    pub context_tokens: Option<u64>,
    pub reported_ttft_ms: Option<f64>,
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
pub(crate) fn extract_timings_from_json(value: &Value) -> ExtractedTimings {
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
        _ => None,
    };

    let native_prompt_tokens = timings.and_then(|t| token_u64(t.get("prompt_n")));
    let context_tokens = native_prompt_tokens
        .map(|n| n.saturating_add(cached_tokens.unwrap_or(0)))
        .or(prompt_tokens_total);
    let processed_prompt_tokens = native_prompt_tokens.or(uncached_prompt_tokens);
    let prompt_tokens = processed_prompt_tokens.or(prompt_tokens_total);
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
            } else {
                None
            }
        });

    ExtractedTimings {
        prompt_tps,
        decode_tps,
        prompt_tokens,
        processed_prompt_tokens,
        decode_tokens,
        context_tokens,
        reported_ttft_ms: metrics.and_then(|m| positive_f64(m.get("time_to_first_token_ms"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tracker_computes_live_sums_and_rolling_averages() {
        let tracker = ThroughputTracker::default();
        tracker.set_session_model("default", "Main-Model.gguf");
        tracker.set_session_model("extra", "Coder-Model.gguf");
        tracker.record(InferenceReport {
            session_id: "default".into(),
            source: "chat".into(),
            phase: "live".into(),
            prompt_tps: Some(420.0),
            decode_tps: Some(68.5),
            prompt_tokens: Some(128),
            decode_tokens: Some(16),
            ttft_ms: Some(305.0),
            context_tokens: Some(128),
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
            context_tokens: Some(64),
        });

        let active = vec!["default".to_owned(), "extra".to_owned()];
        let (stats, models, history) = tracker.aggregate(&active);
        assert_eq!(stats.live_pp_tps, Some(620.0));
        assert_eq!(stats.live_tg_tps, Some(100.0));
        assert_eq!(stats.completed_requests, 0);
        // Live reports do not pollute the completed-request history ring.
        assert!(history.is_empty());
        assert_eq!(models.len(), 2);

        tracker.record(InferenceReport {
            session_id: "default".into(),
            source: "chat".into(),
            phase: "complete".into(),
            prompt_tps: Some(400.0),
            decode_tps: Some(60.0),
            prompt_tokens: Some(128),
            decode_tokens: Some(64),
            ttft_ms: Some(310.0),
            context_tokens: Some(256),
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
            context_tokens: Some(192),
        });

        let (stats, models, history) = tracker.aggregate(&active);
        assert_eq!(stats.live_pp_tps, None);
        assert_eq!(stats.live_tg_tps, None);
        assert_eq!(stats.avg_pp_tps, Some(300.0));
        assert_eq!(stats.avg_tg_tps, Some(50.0));
        assert_eq!(stats.last_pp_tps, Some(200.0));
        assert_eq!(stats.last_tg_tps, Some(40.0));
        assert_eq!(stats.last_ttft_ms, Some(160.0));
        assert_eq!(stats.avg_ttft_ms, Some(235.0));
        assert_eq!(stats.completed_requests, 2);
        assert_eq!(stats.total_prompt_tokens, 192);
        assert_eq!(stats.total_decode_tokens, 96);
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].seq, 1);
        assert_eq!(history[0].model.as_deref(), Some("Main-Model.gguf"));
        assert_eq!(history[0].context_tokens, Some(256));
        assert!(!history[0].pp_estimated);
        assert_eq!(history[1].seq, 2);
        assert_eq!(history[1].model.as_deref(), Some("Coder-Model.gguf"));

        // The stream delta only carries points after the client's cursor.
        let (_, _, full) = tracker.aggregate_since(&active, None);
        assert!(full.reset);
        assert_eq!(full.points.len(), 2);
        let cursor = StreamCursor {
            epoch: full.epoch,
            seq: 1,
        };
        let (delta_stats, delta_models, delta) = tracker.aggregate_since(&active, Some(cursor));
        assert!(!delta.reset);
        assert_eq!(delta_stats, stats);
        assert_eq!(delta_models, models);
        assert_eq!(delta.points.len(), 1);
        assert_eq!(delta.points[0].session_id, "extra");

        let default_stats = tracker.session_stats("default");
        assert_eq!(default_stats.avg_tg_tps, Some(60.0));
        assert_eq!(default_stats.avg_ttft_ms, Some(310.0));
        assert_eq!(default_stats.total_decode_tokens, 64);
    }

    #[test]
    fn reset_stats_clears_completed_speeds_but_keeps_model_binding_and_live_rates() {
        let tracker = ThroughputTracker::default();
        tracker.set_session_model("default", "Alpha-7B.gguf");
        let complete = |pp: f64, tg: f64| InferenceReport {
            session_id: "default".into(),
            source: "chat".into(),
            phase: "complete".into(),
            prompt_tps: Some(pp),
            decode_tps: Some(tg),
            prompt_tokens: Some(100),
            decode_tokens: Some(20),
            ttft_ms: Some(200.0),
            context_tokens: Some(100),
        };
        tracker.record(complete(500.0, 50.0));
        tracker.record(InferenceReport {
            phase: "live".into(),
            ..complete(450.0, 45.0)
        });

        let active = vec!["default".to_owned()];
        let (_, _, before) = tracker.aggregate_since(&active, None);
        let old_cursor = StreamCursor {
            epoch: before.epoch,
            seq: before.last_seq,
        };

        tracker.reset_stats();

        let (stats, models, delta) = tracker.aggregate_since(&active, Some(old_cursor));
        assert_eq!(stats.completed_requests, 0);
        assert_eq!(stats.total_prompt_tokens, 0);
        assert_eq!(stats.total_decode_tokens, 0);
        assert_eq!(stats.avg_pp_tps, None);
        assert_eq!(stats.last_tg_tps, None);
        assert_eq!(stats.avg_ttft_ms, None);
        // The in-flight request keeps its live reading.
        assert_eq!(stats.live_pp_tps, Some(450.0));
        assert_eq!(stats.live_tg_tps, Some(45.0));
        // No completed-request row survives; only the live row for the session's model.
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].model, "Alpha-7B.gguf");
        assert_eq!(models[0].throughput.completed_requests, 0);
        assert_eq!(models[0].throughput.avg_tg_tps, None);
        // A cursor from before the reset resyncs to the empty history.
        assert!(delta.reset);
        assert_ne!(delta.epoch, old_cursor.epoch);
        assert!(delta.points.is_empty());

        let session = tracker.session_stats("default");
        assert_eq!(session.completed_requests, 0);
        assert_eq!(session.avg_pp_tps, None);

        // The next completed request is attributed to the same model and starts fresh averages.
        tracker.record(complete(300.0, 30.0));
        let (stats, models, history) = tracker.aggregate(&active);
        assert_eq!(stats.completed_requests, 1);
        assert_eq!(stats.avg_tg_tps, Some(30.0));
        assert_eq!(models[0].model, "Alpha-7B.gguf");
        assert_eq!(models[0].throughput.avg_pp_tps, Some(300.0));
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].seq, 1);
    }

    #[test]
    fn switching_session_model_resets_session_counters_but_preserves_model_history() {
        let tracker = ThroughputTracker::default();
        tracker.set_session_model("default", "Alpha-7B.gguf");
        tracker.record(InferenceReport {
            session_id: "default".into(),
            source: "chat".into(),
            phase: "complete".into(),
            prompt_tps: Some(800.0),
            decode_tps: Some(80.0),
            prompt_tokens: Some(200),
            decode_tokens: Some(40),
            ttft_ms: Some(250.0),
            context_tokens: Some(200),
        });

        // ensure_session_model does not clobber an explicit model binding.
        tracker.ensure_session_model("default", "Should-Not-Override.gguf");
        assert_eq!(tracker.session_stats("default").completed_requests, 1);

        // Switching the session to a new model clears session-level counters while
        // retaining Alpha-7B's aggregate stats.
        tracker.set_session_model("default", "Beta-32B.gguf");
        assert_eq!(tracker.session_stats("default").completed_requests, 0);

        tracker.record(InferenceReport {
            session_id: "default".into(),
            source: "api".into(),
            phase: "complete".into(),
            prompt_tps: Some(300.0),
            decode_tps: Some(25.0),
            prompt_tokens: Some(150),
            decode_tokens: Some(30),
            ttft_ms: Some(500.0),
            context_tokens: Some(300),
        });

        let (_, models, history) = tracker.aggregate(&["default".to_owned()]);
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].model.as_deref(), Some("Alpha-7B.gguf"));
        assert_eq!(history[1].model.as_deref(), Some("Beta-32B.gguf"));

        let alpha = models.iter().find(|m| m.model == "Alpha-7B.gguf").unwrap();
        let beta = models.iter().find(|m| m.model == "Beta-32B.gguf").unwrap();
        assert_eq!(alpha.throughput.completed_requests, 1);
        assert_eq!(alpha.throughput.avg_tg_tps, Some(80.0));
        assert_eq!(beta.throughput.completed_requests, 1);
        assert_eq!(beta.throughput.avg_tg_tps, Some(25.0));
    }

    #[test]
    fn complete_reports_estimate_pp_tps_from_ttft_when_prompt_tokens_positive() {
        let tracker = ThroughputTracker::default();
        tracker.set_session_model("default", "OpenAI-Proxy.gguf");
        tracker.record(InferenceReport {
            session_id: "default".into(),
            source: "api".into(),
            phase: "complete".into(),
            prompt_tps: None,
            decode_tps: Some(42.0),
            prompt_tokens: Some(500),
            decode_tokens: Some(50),
            ttft_ms: Some(250.0),
            context_tokens: Some(500),
        });
        tracker.record(InferenceReport {
            session_id: "default".into(),
            source: "api".into(),
            phase: "complete".into(),
            prompt_tps: None,
            decode_tps: Some(44.0),
            prompt_tokens: Some(0),
            decode_tokens: Some(20),
            ttft_ms: Some(120.0),
            context_tokens: Some(550),
        });

        let (_, models, history) = tracker.aggregate(&["default".to_owned()]);
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].pp_tps, Some(2000.0));
        assert!(history[0].pp_estimated);
        assert_eq!(history[1].pp_tps, None);
        assert!(!history[1].pp_estimated);
        assert_eq!(history[1].ttft_ms, Some(120.0));

        let model = models
            .iter()
            .find(|m| m.model == "OpenAI-Proxy.gguf")
            .unwrap();
        assert!(model.last_pp_estimated);
        assert_eq!(model.throughput.avg_pp_tps, Some(2000.0));
        assert_eq!(model.throughput.avg_ttft_ms, Some(185.0));
    }

    #[test]
    fn extract_timings_supports_llama_and_openai_usage() {
        let llama = json!({
            "timings": {
                "prompt_n": 100,
                "cache_n": 40,
                "prompt_ms": 200.0,
                "prompt_per_second": 500.0,
                "predicted_n": 50,
                "predicted_ms": 1000.0,
                "predicted_per_second": 50.0
            }
        });
        let extracted = extract_timings_from_json(&llama);
        assert_eq!(extracted.prompt_tps, Some(500.0));
        assert_eq!(extracted.decode_tps, Some(50.0));
        assert_eq!(extracted.prompt_tokens, Some(100));
        assert_eq!(extracted.decode_tokens, Some(50));
        assert_eq!(extracted.context_tokens, Some(140));

        let vllm = json!({
            "usage": {
                "prompt_tokens": 200,
                "completion_tokens": 51,
                "prompt_tokens_details": { "cached_tokens": 50 }
            },
            "metrics": { "generation_time_ms": 1000.0 }
        });
        let extracted_vllm = extract_timings_from_json(&vllm);
        assert_eq!(extracted_vllm.prompt_tokens, Some(150));
        assert_eq!(extracted_vllm.decode_tps, Some(50.0));
        assert_eq!(extracted_vllm.decode_tokens, Some(51));
        assert_eq!(extracted_vllm.context_tokens, Some(200));
    }
}
