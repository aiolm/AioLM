//! Non-blocking loopback probes for engine-native request queue depth and
//! slot-level prompt/decode progress. Every engine is asked the same way
//! (`/slots` + `/metrics`) and recognized by what it answers, never by its
//! name. Unsupported endpoints are cached per `(url, api_key)` so dashboards
//! never spam refusals or stall frames.
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const PROBE_CONNECT_TIMEOUT: Duration = Duration::from_millis(200);
const PROBE_TIMEOUT: Duration = Duration::from_millis(2500);
const PROBE_AWAIT_BUDGET: Duration = Duration::from_millis(180);
const CACHE_TTL: Duration = Duration::from_millis(750);
const ERROR_FALLBACK_MAX_AGE: Duration = Duration::from_secs(3);
/// How long an endpoint that answered without queue facts is left alone. An
/// engine may publish its gauges only after its first request, so it is asked
/// again rather than written off.
const UNRECOGNIZED_RETRY: Duration = Duration::from_secs(10);
const RESPONSE_LIMIT: usize = 4 * 1024 * 1024;

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlotProgress {
    pub slot_id: u32,
    pub task_id: Option<i64>,
    /// `"prefill"` | `"decoding"` | `"processing"`
    pub phase: String,
    pub n_ctx: Option<u64>,
    pub prompt_tokens_processed: Option<u64>,
    pub prompt_tokens_total: Option<u64>,
    pub prompt_tokens_cached: Option<u64>,
    pub decoded_tokens: Option<u64>,
    pub max_tokens: Option<u64>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionQueueTelemetry {
    pub running: u32,
    pub queued: Option<u32>,
    pub slot_capacity: Option<u32>,
    /// `"engine"` | `"relay"`
    pub source: String,
    #[serde(default)]
    pub request_phases: BTreeMap<String, u32>,
    #[serde(default)]
    pub slots: Vec<SlotProgress>,
}

#[derive(Clone, Debug)]
pub struct EngineProbeTarget {
    pub session_id: String,
    /// Loopback server base URL without trailing `/v1`.
    pub base_url: String,
    pub api_key: String,
    pub active_requests: u32,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct EngineProbeSample {
    pub running: Option<u32>,
    pub queued: Option<u32>,
    pub slot_capacity: Option<u32>,
    pub slots: Vec<SlotProgress>,
}

/// Whether one endpoint is still worth asking.
#[derive(Clone, Copy, Default)]
enum EndpointState {
    #[default]
    Ask,
    Unsupported,
    AskAfter(Instant),
}

impl EndpointState {
    fn should_ask(self) -> bool {
        match self {
            Self::Ask => true,
            Self::Unsupported => false,
            Self::AskAfter(at) => Instant::now() >= at,
        }
    }

    fn after<T>(self, outcome: Option<&ProbeOutcome<T>>) -> Self {
        match outcome {
            None => self,
            Some(ProbeOutcome::Value(_) | ProbeOutcome::Failed) => Self::Ask,
            Some(ProbeOutcome::Unsupported) => Self::Unsupported,
            Some(ProbeOutcome::Unrecognized) => Self::AskAfter(Instant::now() + UNRECOGNIZED_RETRY),
        }
    }
}

#[derive(Default)]
struct SessionProbeCache {
    base_url: String,
    api_key: String,
    last_sampled_at: Option<Instant>,
    last_active_requests: u32,
    last_sample: Option<EngineProbeSample>,
    known_slot_capacity: Option<u32>,
    metrics: EndpointState,
    slots: EndpointState,
    in_flight: bool,
}

pub struct EngineQueueSampler {
    client: reqwest::Client,
    cache: Mutex<HashMap<String, SessionProbeCache>>,
}

impl Default for EngineQueueSampler {
    fn default() -> Self {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(PROBE_CONNECT_TIMEOUT)
            .timeout(PROBE_TIMEOUT)
            .build()
            .expect("static telemetry probe client configuration must be valid");
        Self {
            client,
            cache: Mutex::new(HashMap::new()),
        }
    }
}

pub(crate) fn strip_v1_suffix(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/');
    trimmed
        .strip_suffix("/v1")
        .unwrap_or(trimmed)
        .trim_end_matches('/')
        .to_owned()
}

fn non_negative_u64(value: Option<&Value>) -> Option<u64> {
    value.and_then(|v| {
        v.as_u64()
            .or_else(|| v.as_i64().and_then(|n| (n >= 0).then_some(n as u64)))
    })
}

fn positive_u64(value: Option<&Value>) -> Option<u64> {
    value.and_then(|v| {
        v.as_u64()
            .filter(|&n| n > 0)
            .or_else(|| v.as_i64().and_then(|n| (n > 0).then_some(n as u64)))
    })
}

/// Parse `llama-server` `GET /slots` JSON array into `(slot_capacity, active_slots)`.
/// Supports both object-form (`next_token: { ... }`) and array-form (`next_token: [{ ... }]`)
/// as well as `prompt_progress` and top-level `n_prompt_tokens*` fields.
pub(crate) fn parse_llama_slots(value: &Value) -> Option<(u32, Vec<SlotProgress>)> {
    let array = value.as_array()?;
    // Another server may answer this path with an unrelated list.
    if !array.iter().all(|item| {
        item.get("is_processing").is_some_and(Value::is_boolean)
            || item.get("state").is_some_and(Value::is_number)
    }) {
        return None;
    }
    let slot_capacity = u32::try_from(array.len()).unwrap_or(u32::MAX);
    let mut active = Vec::new();
    for (idx, item) in array.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let is_processing = obj
            .get("is_processing")
            .and_then(Value::as_bool)
            .or_else(|| obj.get("state").and_then(Value::as_i64).map(|s| s > 0))
            .unwrap_or(false);
        if !is_processing {
            continue;
        }
        let slot_id = obj
            .get("id")
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok())
            .unwrap_or(idx as u32);
        let task_id = obj
            .get("id_task")
            .and_then(Value::as_i64)
            .filter(|&n| n >= 0);
        let n_ctx = positive_u64(obj.get("n_ctx"));

        let prompt_progress = obj.get("prompt_progress").and_then(Value::as_object);
        let prompt_tokens_total = prompt_progress
            .and_then(|pp| positive_u64(pp.get("total")))
            .or_else(|| positive_u64(obj.get("n_prompt_tokens")));
        let prompt_tokens_processed = prompt_progress
            .and_then(|pp| non_negative_u64(pp.get("processed")))
            .or_else(|| non_negative_u64(obj.get("n_prompt_tokens_processed")));
        let prompt_tokens_cached = prompt_progress
            .and_then(|pp| non_negative_u64(pp.get("cache")))
            .or_else(|| non_negative_u64(obj.get("n_prompt_tokens_cache")));

        let next_token = match obj.get("next_token") {
            Some(Value::Object(map)) => Some(map),
            Some(Value::Array(items)) => items.first().and_then(Value::as_object),
            _ => None,
        };
        let decoded_tokens = next_token.and_then(|nt| non_negative_u64(nt.get("n_decoded")));
        // Only trust explicit positive `params.n_predict`; `n_remain` reflects
        // context headroom when `n_predict == -1` (unlimited) and distorts % bars.
        let max_tokens = obj
            .get("params")
            .and_then(Value::as_object)
            .and_then(|params| positive_u64(params.get("n_predict")));

        let phase = if decoded_tokens.unwrap_or(0) > 0 {
            "decoding"
        } else if prompt_tokens_total.unwrap_or(0) > 0 {
            "prefill"
        } else {
            "processing"
        }
        .to_owned();

        active.push(SlotProgress {
            slot_id,
            task_id,
            phase,
            n_ctx,
            prompt_tokens_processed,
            prompt_tokens_total,
            prompt_tokens_cached,
            decoded_tokens,
            max_tokens,
        });
    }
    Some((slot_capacity, active))
}

/// Extract and sum a Prometheus gauge value across all label sets matching `metric_name`.
pub(crate) fn parse_prometheus_gauge(text: &str, metric_name: &str) -> Option<u32> {
    let mut sum = 0.0_f64;
    let mut matched = false;
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some(rest) = line.strip_prefix(metric_name) else {
            continue;
        };
        let after_name = if let Some(labeled) = rest.strip_prefix('{') {
            let Some(end) = labeled.find('}') else {
                continue;
            };
            &labeled[end + 1..]
        } else if rest.starts_with(|ch: char| ch.is_ascii_whitespace()) {
            rest
        } else {
            continue;
        };
        let Some(value_str) = after_name.split_whitespace().next() else {
            continue;
        };
        if let Ok(value) = value_str.parse::<f64>() {
            if value.is_finite() && value >= 0.0 {
                sum += value;
                matched = true;
            }
        }
    }
    matched.then(|| {
        let rounded = sum.round();
        if rounded >= u32::MAX as f64 {
            u32::MAX
        } else {
            rounded as u32
        }
    })
}

/// Gauges engines publish for requests being processed and requests waiting.
/// The names are the engines' own; an engine that reuses one is read as well.
const QUEUE_GAUGES: [(&str, &str); 4] = [
    ("llamacpp:requests_processing", "llamacpp:requests_deferred"),
    ("vllm:num_requests_running", "vllm:num_requests_waiting"),
    ("sglang:num_running_reqs", "sglang:num_queue_reqs"),
    ("tgi_batch_current_size", "tgi_queue_size"),
];

/// Running and waiting request counts from the first known pair of gauges the
/// text contains, or `None` when it has none of them.
pub(crate) fn parse_queue_metrics(text: &str) -> Option<(Option<u32>, Option<u32>)> {
    QUEUE_GAUGES.iter().find_map(|(running, queued)| {
        let counts = (
            parse_prometheus_gauge(text, running),
            parse_prometheus_gauge(text, queued),
        );
        (counts.0.is_some() || counts.1.is_some()).then_some(counts)
    })
}

enum ProbeOutcome<T> {
    Value(T),
    /// The engine does not offer the endpoint, or refuses it.
    Unsupported,
    /// The engine answered, but not with queue facts this module reads.
    Unrecognized,
    Failed,
}

async fn fetch(
    client: &reqwest::Client,
    base_url: &str,
    path: &str,
    api_key: &str,
) -> ProbeOutcome<Vec<u8>> {
    let mut req = client.get(format!("{base_url}{path}"));
    if !api_key.is_empty() {
        req = req.bearer_auth(api_key);
    }
    let Ok(mut response) = req.send().await else {
        return ProbeOutcome::Failed;
    };
    if matches!(
        response.status().as_u16(),
        300..=399 | 401 | 403 | 404 | 405 | 501
    ) {
        return ProbeOutcome::Unsupported;
    }
    if !response.status().is_success() {
        return ProbeOutcome::Failed;
    }
    let mut bytes = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) if bytes.len() + chunk.len() > RESPONSE_LIMIT => {
                return ProbeOutcome::Unrecognized;
            }
            Ok(Some(chunk)) => bytes.extend_from_slice(&chunk),
            Ok(None) => return ProbeOutcome::Value(bytes),
            Err(_) => return ProbeOutcome::Failed,
        }
    }
}

impl<T> ProbeOutcome<T> {
    fn read<U>(self, parse: impl FnOnce(T) -> Option<U>) -> ProbeOutcome<U> {
        match self {
            Self::Value(value) => {
                parse(value).map_or(ProbeOutcome::Unrecognized, ProbeOutcome::Value)
            }
            Self::Unsupported => ProbeOutcome::Unsupported,
            Self::Unrecognized => ProbeOutcome::Unrecognized,
            Self::Failed => ProbeOutcome::Failed,
        }
    }
}

struct InFlightGuard {
    sampler: std::sync::Arc<EngineQueueSampler>,
    session_id: String,
    base_url: String,
    api_key: String,
    armed: bool,
}

impl InFlightGuard {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let mut guard = self.sampler.cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard.get_mut(&self.session_id) {
            if entry.base_url == self.base_url && entry.api_key == self.api_key {
                entry.in_flight = false;
            }
        }
    }
}

fn cache_fallback(entry: &SessionProbeCache, active_requests: u32) -> Option<EngineProbeSample> {
    if entry.last_active_requests == active_requests
        && entry
            .last_sampled_at
            .is_some_and(|at| at.elapsed() <= ERROR_FALLBACK_MAX_AGE)
    {
        if let Some(sample) = entry.last_sample.clone() {
            return Some(sample);
        }
    }
    entry.known_slot_capacity.map(|cap| EngineProbeSample {
        slot_capacity: Some(cap),
        ..EngineProbeSample::default()
    })
}

impl EngineQueueSampler {
    pub fn invalidate_session(&self, session_id: &str) {
        self.cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id);
    }

    pub fn remove_session(&self, session_id: &str) {
        self.invalidate_session(session_id);
    }

    pub async fn sample_sessions(
        self: &std::sync::Arc<Self>,
        targets: &[EngineProbeTarget],
    ) -> HashMap<String, EngineProbeSample> {
        let futures = targets.iter().map(|target| self.sample_one(target));
        let results = futures_util::future::join_all(futures).await;
        results
            .into_iter()
            .filter_map(|(id, sample)| sample.map(|s| (id, s)))
            .collect()
    }

    fn current_fallback(&self, target: &EngineProbeTarget) -> Option<EngineProbeSample> {
        let guard = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard.get(&target.session_id)?;
        if entry.base_url != target.base_url || entry.api_key != target.api_key {
            return None;
        }
        cache_fallback(entry, target.active_requests)
    }

    async fn sample_one(
        self: &std::sync::Arc<Self>,
        target: &EngineProbeTarget,
    ) -> (String, Option<EngineProbeSample>) {
        if target.base_url.is_empty() {
            return (target.session_id.clone(), None);
        }

        let (slots_state, metrics_state, fallback_now) = {
            let mut guard = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            let entry = guard.entry(target.session_id.clone()).or_default();
            if entry.base_url != target.base_url || entry.api_key != target.api_key {
                *entry = SessionProbeCache {
                    base_url: target.base_url.clone(),
                    api_key: target.api_key.clone(),
                    ..SessionProbeCache::default()
                };
            }
            if entry
                .last_sampled_at
                .is_some_and(|at| at.elapsed() < CACHE_TTL)
                && entry.last_active_requests == target.active_requests
            {
                return (target.session_id.clone(), entry.last_sample.clone());
            }
            let fallback = cache_fallback(entry, target.active_requests);
            if entry.in_flight {
                return (target.session_id.clone(), fallback);
            }
            entry.in_flight = true;
            (entry.slots, entry.metrics, fallback)
        };

        let (tx, rx) = tokio::sync::oneshot::channel();
        let sampler = std::sync::Arc::clone(self);
        let owned_target = target.clone();
        tokio::spawn(async move {
            let mut inflight_guard = InFlightGuard {
                sampler: std::sync::Arc::clone(&sampler),
                session_id: owned_target.session_id.clone(),
                base_url: owned_target.base_url.clone(),
                api_key: owned_target.api_key.clone(),
                armed: true,
            };

            let ask = |state: EndpointState, path: &'static str| {
                let sampler = &sampler;
                let target = &owned_target;
                async move {
                    if !state.should_ask() {
                        return None;
                    }
                    Some(fetch(&sampler.client, &target.base_url, path, &target.api_key).await)
                }
            };
            let (slots_answer, metrics_answer) =
                tokio::join!(ask(slots_state, "/slots"), ask(metrics_state, "/metrics"));
            let slots_outcome = slots_answer.map(|answer| {
                answer.read(|bytes| parse_llama_slots(&serde_json::from_slice(&bytes).ok()?))
            });
            let metrics_outcome = metrics_answer.map(|answer| {
                answer.read(|bytes| parse_queue_metrics(&String::from_utf8_lossy(&bytes)))
            });
            let next_slots = slots_state.after(slots_outcome.as_ref());
            let next_metrics = metrics_state.after(metrics_outcome.as_ref());

            let mut next_sample = EngineProbeSample::default();
            let mut got_any = false;
            if let Some(ProbeOutcome::Value((cap, slots))) = slots_outcome {
                next_sample.slot_capacity = Some(cap);
                next_sample.running = Some(u32::try_from(slots.len()).unwrap_or(u32::MAX));
                next_sample.slots = slots;
                got_any = true;
            }
            if let Some(ProbeOutcome::Value((running, queued))) = metrics_outcome {
                next_sample.running = running.or(next_sample.running);
                next_sample.queued = queued;
                got_any = true;
            }

            let result = {
                let mut guard = sampler.cache.lock().unwrap_or_else(|e| e.into_inner());
                match guard.get_mut(&owned_target.session_id) {
                    Some(entry)
                        if entry.base_url == owned_target.base_url
                            && entry.api_key == owned_target.api_key =>
                    {
                        entry.in_flight = false;
                        entry.slots = next_slots;
                        entry.metrics = next_metrics;
                        entry.known_slot_capacity = next_sample
                            .slot_capacity
                            .filter(|&c| c > 0)
                            .or(entry.known_slot_capacity);
                        if got_any {
                            if next_sample.slot_capacity.is_none() {
                                next_sample.slot_capacity = entry.known_slot_capacity;
                            }
                            entry.last_sampled_at = Some(Instant::now());
                            entry.last_active_requests = owned_target.active_requests;
                            entry.last_sample = Some(next_sample.clone());
                            Some(next_sample)
                        } else {
                            cache_fallback(entry, owned_target.active_requests)
                        }
                    }
                    _ => got_any.then_some(next_sample),
                }
            };
            inflight_guard.disarm();

            let _ = tx.send(result);
        });

        let sample = match tokio::time::timeout(PROBE_AWAIT_BUDGET, rx).await {
            Ok(Ok(value)) => value,
            Ok(Err(_)) | Err(_) => self.current_fallback(target).or(fallback_now),
        };
        (target.session_id.clone(), sample)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    #[test]
    fn parse_llama_slots_supports_object_and_array_next_token_and_prompt_progress() {
        let payload = json!([
            {
                "id": 0,
                "id_task": 7,
                "n_ctx": 8192,
                "is_processing": true,
                "params": { "n_predict": 512 },
                "prompt_progress": { "total": 4000, "processed": 2500, "cache": 1000 },
                "next_token": { "n_decoded": 0, "n_remain": 512 }
            },
            {
                "id": 1,
                "id_task": 8,
                "n_ctx": 8192,
                "is_processing": true,
                "params": { "n_predict": -1 },
                "n_prompt_tokens": 120,
                "n_prompt_tokens_processed": 120,
                "n_prompt_tokens_cache": 40,
                "next_token": [{ "n_decoded": 32, "n_remain": 68 }]
            },
            {
                "id": 2,
                "id_task": -1,
                "n_ctx": 8192,
                "is_processing": false
            }
        ]);

        let (cap, slots) = parse_llama_slots(&payload).expect("parsed slots");
        assert_eq!(cap, 3);
        assert_eq!(slots.len(), 2);

        assert_eq!(slots[0].slot_id, 0);
        assert_eq!(slots[0].task_id, Some(7));
        assert_eq!(slots[0].phase, "prefill");
        assert_eq!(slots[0].prompt_tokens_total, Some(4000));
        assert_eq!(slots[0].prompt_tokens_processed, Some(2500));
        assert_eq!(slots[0].prompt_tokens_cached, Some(1000));
        assert_eq!(slots[0].max_tokens, Some(512));

        assert_eq!(slots[1].slot_id, 1);
        assert_eq!(slots[1].task_id, Some(8));
        assert_eq!(slots[1].phase, "decoding");
        assert_eq!(slots[1].decoded_tokens, Some(32));
        assert_eq!(slots[1].max_tokens, None);
        assert_eq!(slots[1].prompt_tokens_total, Some(120));
        assert_eq!(slots[1].prompt_tokens_cached, Some(40));
    }

    #[test]
    fn parse_prometheus_gauges_extracts_llama_and_vllm_counts() {
        let llama = "\
# HELP llamacpp:requests_processing Number of requests processing.\n\
# TYPE llamacpp:requests_processing gauge\n\
llamacpp:requests_processing 2\n\
llamacpp:requests_processing_total 99\n\
llamacpp:requests_deferred 3\n";
        assert_eq!(parse_queue_metrics(llama), Some((Some(2), Some(3))));

        let vllm = "\
# HELP vllm:num_requests_running Number of requests in model execution batches.\n\
vllm:num_requests_running{engine=\"0\",model_name=\"qwen\"} 1.0\n\
vllm:num_requests_running{engine=\"1\",model_name=\"qwen\"} 2.0\n\
vllm:num_requests_waiting{engine=\"0\",model_name=\"qwen\"} 4\n";
        assert_eq!(parse_queue_metrics(vllm), Some((Some(3), Some(4))));
        assert_eq!(parse_prometheus_gauge(vllm, "vllm:missing"), None);

        let sglang = "sglang:num_running_reqs{model_name=\"m\"} 5.0\nsglang:num_queue_reqs{model_name=\"m\"} 6.0\n";
        assert_eq!(parse_queue_metrics(sglang), Some((Some(5), Some(6))));
        let tgi = "tgi_batch_current_size 7\ntgi_queue_size 8\n";
        assert_eq!(parse_queue_metrics(tgi), Some((Some(7), Some(8))));
        assert_eq!(parse_queue_metrics("process_cpu_seconds_total 4\n"), None);
        assert_eq!(parse_queue_metrics("<!doctype html>"), None);
    }

    #[test]
    fn unrelated_lists_are_not_read_as_slots() {
        assert_eq!(
            parse_llama_slots(&json!([{"id": 1, "name": "other"}])),
            None
        );
        assert_eq!(parse_llama_slots(&json!({"slots": []})), None);
    }

    /// Answers every request with `respond(path)` until dropped, counting them.
    async fn serve(
        respond: fn(&str) -> (&'static str, &'static str),
    ) -> (String, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let hits = Arc::new(AtomicUsize::new(0));
        let seen = Arc::clone(&hits);
        let task = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = [0u8; 1024];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                seen.fetch_add(1, Ordering::SeqCst);
                let request = String::from_utf8_lossy(&buf[..n]).into_owned();
                let (status, body) = respond(request.split(' ').nth(1).unwrap_or_default());
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
            }
        });
        (base, hits, task)
    }

    fn target(base_url: String) -> EngineProbeTarget {
        EngineProbeTarget {
            session_id: "default".into(),
            base_url,
            api_key: String::new(),
            active_requests: 0,
        }
    }

    /// Samples once the probe has stored its answer, however long that takes.
    /// A single call gives up after `PROBE_AWAIT_BUDGET`, which a loaded
    /// machine can outlast.
    async fn sample_settled(
        sampler: &Arc<EngineQueueSampler>,
        target: &EngineProbeTarget,
    ) -> Option<EngineProbeSample> {
        let targets = std::slice::from_ref(target);
        sampler.sample_sessions(targets).await;
        tokio::time::timeout(Duration::from_secs(10), async {
            while sampler.cache.lock().unwrap()[&target.session_id].in_flight {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the probe finishes");
        sampler
            .sample_sessions(targets)
            .await
            .remove(&target.session_id)
    }

    #[tokio::test]
    async fn sampler_reads_any_engine_that_publishes_a_known_queue_gauge() {
        let (base, hits, task) = serve(|path| match path {
            "/metrics" => (
                "200 OK",
                "sglang:num_running_reqs 2\nsglang:num_queue_reqs 1\n",
            ),
            _ => ("404 Not Found", ""),
        })
        .await;
        let sampler = Arc::new(EngineQueueSampler::default());
        let target = target(base);
        let sample = sample_settled(&sampler, &target).await.expect("sample");
        assert_eq!((sample.running, sample.queued), (Some(2), Some(1)));
        assert_eq!(sample.slot_capacity, None);
        assert_eq!(hits.load(Ordering::SeqCst), 2);
        task.abort();
    }

    #[tokio::test]
    async fn sampler_stops_asking_engines_that_refuse_or_answer_something_else() {
        for respond in [
            (|_: &str| ("401 Unauthorized", "")) as fn(&str) -> (&'static str, &'static str),
            |_: &str| ("302 Found", ""),
            |_: &str| ("200 OK", "<!doctype html><title>Synthetic</title>"),
        ] {
            let (base, hits, task) = serve(respond).await;
            let sampler = Arc::new(EngineQueueSampler::default());
            let target = target(base);
            for _ in 0..3 {
                assert_eq!(sample_settled(&sampler, &target).await, None);
            }
            assert_eq!(hits.load(Ordering::SeqCst), 2);
            task.abort();
        }
    }

    #[tokio::test]
    async fn sampler_caches_unsupported_501_and_reads_supported_endpoints() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let metrics_hits = Arc::new(AtomicUsize::new(0));
        let slots_hits = Arc::new(AtomicUsize::new(0));
        let mh = metrics_hits.clone();
        let sh = slots_hits.clone();

        let server = std::thread::spawn(move || {
            for stream in listener.incoming().take(3) {
                let mut stream = stream.unwrap();
                let mut buf = [0u8; 1024];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let (status, content_type, body) = if req.starts_with("GET /metrics ") {
                    mh.fetch_add(1, Ordering::SeqCst);
                    ("501 Not Implemented", "text/plain", "disabled")
                } else if req.starts_with("GET /slots ") {
                    sh.fetch_add(1, Ordering::SeqCst);
                    (
                        "200 OK",
                        "application/json",
                        r#"[{"id":0,"is_processing":true,"n_prompt_tokens":100,"n_prompt_tokens_processed":60,"next_token":{"n_decoded":0,"n_remain":10}},{"id":1,"is_processing":false}]"#,
                    )
                } else {
                    ("404 Not Found", "text/plain", "")
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });

        let sampler = Arc::new(EngineQueueSampler::default());
        let target = EngineProbeTarget {
            session_id: "default".into(),
            base_url: format!("http://{addr}"),
            api_key: "secret".into(),
            active_requests: 1,
        };
        let sample = sample_settled(&sampler, &target).await.expect("sample");
        assert_eq!(sample.slot_capacity, Some(2));
        assert_eq!(sample.running, Some(1));
        assert_eq!(sample.queued, None);
        assert_eq!(sample.slots.len(), 1);
        assert_eq!(metrics_hits.load(Ordering::SeqCst), 1);
        assert_eq!(slots_hits.load(Ordering::SeqCst), 1);

        // Expire cache TTL and sample again: /metrics stays skipped due to cached 501.
        {
            let mut guard = sampler.cache.lock().unwrap();
            guard.get_mut("default").unwrap().last_sampled_at =
                Some(Instant::now() - CACHE_TTL - Duration::from_millis(50));
        }
        let second = sample_settled(&sampler, &target).await.expect("sample");
        assert_eq!(second.slot_capacity, Some(2));
        assert_eq!(metrics_hits.load(Ordering::SeqCst), 1);
        assert_eq!(slots_hits.load(Ordering::SeqCst), 2);
        let _ = server.join();
    }

    #[tokio::test]
    async fn sampler_preserves_known_capacity_on_slow_probe_and_bypasses_ttl_on_active_change() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let slots_hits = Arc::new(AtomicUsize::new(0));
        let sh = slots_hits.clone();
        // The second /slots answer is held back until the test releases it.
        let (release, released) = std::sync::mpsc::channel::<()>();

        let server = std::thread::spawn(move || {
            for stream in listener.incoming().take(3) {
                let mut stream = stream.unwrap();
                let mut buf = [0u8; 1024];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                if req.starts_with("GET /metrics ") {
                    let resp = "HTTP/1.1 501 Not Implemented\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
                } else if req.starts_with("GET /slots ") {
                    let hit = sh.fetch_add(1, Ordering::SeqCst) + 1;
                    if hit == 2 {
                        let _ = released.recv();
                    }
                    let body = if hit == 1 {
                        r#"[{"id":0,"is_processing":false},{"id":1,"is_processing":false}]"#
                    } else {
                        r#"[{"id":0,"is_processing":true,"n_prompt_tokens":100,"n_prompt_tokens_processed":50},{"id":1,"is_processing":false}]"#
                    };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
                }
            }
        });

        let sampler = Arc::new(EngineQueueSampler::default());
        let idle_target = EngineProbeTarget {
            session_id: "default".into(),
            base_url: format!("http://{addr}"),
            api_key: String::new(),
            active_requests: 0,
        };
        let first = sample_settled(&sampler, &idle_target)
            .await
            .expect("sample");
        assert_eq!(first.slot_capacity, Some(2));
        assert_eq!(first.running, Some(0));

        // Burst of active requests bypasses CACHE_TTL; slow background probe returns
        // capacity-only fallback immediately rather than the stale idle count.
        let busy_target = EngineProbeTarget {
            session_id: "default".into(),
            base_url: format!("http://{addr}"),
            api_key: String::new(),
            active_requests: 3,
        };
        let during_slow = sampler
            .sample_sessions(std::slice::from_ref(&busy_target))
            .await;
        let fallback = during_slow.get("default").expect("capacity fallback");
        assert_eq!(fallback.slot_capacity, Some(2));
        assert_eq!(fallback.running, None);
        assert_eq!(fallback.queued, None);

        // Once the background probe finishes, the next call sees fresh running counts.
        release.send(()).unwrap();
        let fresh = sample_settled(&sampler, &busy_target)
            .await
            .expect("fresh sample");
        assert_eq!(fresh.slot_capacity, Some(2));
        assert_eq!(fresh.running, Some(1));
        assert_eq!(slots_hits.load(Ordering::SeqCst), 2);
        let _ = server.join();
    }
}
