//! Non-blocking in-flight request registry shared by the API gateway and
//! internal chat (turns, auto-title, compaction). Tracks phase and progress
//! without ever gating or delaying upstream execution.
use super::logs::now_epoch_ms;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Instant;

const MAX_TRACKED_REQUESTS: usize = 256;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveRequestProgress {
    pub id: String,
    pub session_id: String,
    pub model: Option<String>,
    /// `"chat"` | `"api"` | `"title"` | `"compact"`
    pub source: String,
    pub endpoint: String,
    /// `"queued"` | `"preparing"` | `"prefill"` | `"decoding"` | `"tool"` | `"processing"`
    pub phase: String,
    pub started_at_ms: u64,
    pub elapsed_ms: u64,
    pub prompt_tokens_processed: Option<u64>,
    pub prompt_tokens_total: Option<u64>,
    pub prompt_tokens_cached: Option<u64>,
    pub decoded_tokens: Option<u64>,
    pub max_tokens: Option<u64>,
    pub live_tps: Option<f64>,
}

#[derive(Clone, Debug, Default)]
pub struct NewRequest {
    pub id: String,
    pub session_id: String,
    pub model: Option<String>,
    pub source: String,
    pub endpoint: String,
    pub phase: String,
    pub max_tokens: Option<u64>,
}

#[derive(Clone, Debug, Default)]
pub struct RequestUpdate {
    pub phase: Option<String>,
    pub prompt_tokens_processed: Option<u64>,
    pub prompt_tokens_total: Option<u64>,
    pub prompt_tokens_cached: Option<u64>,
    pub decoded_tokens: Option<u64>,
    pub max_tokens: Option<u64>,
    pub live_tps: Option<f64>,
}

struct StoredRequest {
    id: String,
    session_id: String,
    model: Option<String>,
    source: String,
    endpoint: String,
    phase: String,
    started_at_ms: u64,
    started_at: Instant,
    prompt_tokens_processed: Option<u64>,
    prompt_tokens_total: Option<u64>,
    prompt_tokens_cached: Option<u64>,
    decoded_tokens: Option<u64>,
    max_tokens: Option<u64>,
    live_tps: Option<f64>,
}

impl StoredRequest {
    fn to_progress(&self, now: Instant) -> ActiveRequestProgress {
        ActiveRequestProgress {
            id: self.id.clone(),
            session_id: self.session_id.clone(),
            model: self.model.clone(),
            source: self.source.clone(),
            endpoint: self.endpoint.clone(),
            phase: self.phase.clone(),
            started_at_ms: self.started_at_ms,
            elapsed_ms: now.saturating_duration_since(self.started_at).as_millis() as u64,
            prompt_tokens_processed: self.prompt_tokens_processed,
            prompt_tokens_total: self.prompt_tokens_total,
            prompt_tokens_cached: self.prompt_tokens_cached,
            decoded_tokens: self.decoded_tokens,
            max_tokens: self.max_tokens,
            live_tps: self.live_tps,
        }
    }
}

#[derive(Default)]
pub struct InFlightRequestRegistry {
    entries: Mutex<HashMap<String, StoredRequest>>,
}

impl InFlightRequestRegistry {
    pub fn register(&self, request: NewRequest) -> String {
        let id = if request.id.trim().is_empty() {
            uuid::Uuid::new_v4().to_string()
        } else {
            request.id
        };
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() >= MAX_TRACKED_REQUESTS && !guard.contains_key(&id) {
            if let Some(oldest_id) = guard
                .values()
                .min_by(|a, b| {
                    a.started_at
                        .cmp(&b.started_at)
                        .then_with(|| a.id.cmp(&b.id))
                })
                .map(|entry| entry.id.clone())
            {
                guard.remove(&oldest_id);
            }
        }
        guard.insert(
            id.clone(),
            StoredRequest {
                id: id.clone(),
                session_id: if request.session_id.trim().is_empty() {
                    "default".to_owned()
                } else {
                    request.session_id
                },
                model: request.model.filter(|m| !m.trim().is_empty()),
                source: request.source,
                endpoint: request.endpoint,
                phase: request.phase,
                started_at_ms: now_epoch_ms(),
                started_at: Instant::now(),
                prompt_tokens_processed: None,
                prompt_tokens_total: None,
                prompt_tokens_cached: None,
                decoded_tokens: None,
                max_tokens: request.max_tokens.filter(|&n| n > 0),
                live_tps: None,
            },
        );
        id
    }

    pub fn register_guard(self: &Arc<Self>, request: NewRequest) -> TrackedRequestGuard {
        let id = self.register(request);
        TrackedRequestGuard {
            registry: Arc::clone(self),
            id,
            active: true,
        }
    }

    pub fn update(&self, id: &str, patch: RequestUpdate) {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let Some(entry) = guard.get_mut(id) else {
            return;
        };
        if let Some(phase) = patch.phase {
            let phase_changed = entry.phase != phase;
            if phase_changed && matches!(phase.as_str(), "prefill" | "preparing" | "tool") {
                entry.prompt_tokens_processed = None;
                entry.prompt_tokens_total = None;
                entry.prompt_tokens_cached = None;
                entry.decoded_tokens = None;
                entry.live_tps = None;
                if phase == "prefill" {
                    entry.started_at_ms = now_epoch_ms();
                    entry.started_at = Instant::now();
                }
            }
            entry.phase = phase;
        }
        if patch.prompt_tokens_processed.is_some() {
            entry.prompt_tokens_processed = patch.prompt_tokens_processed;
        }
        if patch.prompt_tokens_total.is_some() {
            entry.prompt_tokens_total = patch.prompt_tokens_total;
        }
        if patch.prompt_tokens_cached.is_some() {
            entry.prompt_tokens_cached = patch.prompt_tokens_cached;
        }
        if patch.decoded_tokens.is_some() {
            entry.decoded_tokens = patch.decoded_tokens;
        }
        if let Some(max_tokens) = patch.max_tokens.filter(|&n| n > 0) {
            entry.max_tokens = Some(max_tokens);
        }
        if let Some(tps) = patch.live_tps {
            if tps.is_finite() && tps > 0.0 {
                entry.live_tps = Some(tps);
            }
        }
    }

    pub fn finish(&self, id: &str) {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
    }

    pub fn clear_session(&self, session_id: &str) {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|_, entry| entry.session_id != session_id);
    }

    /// Removes all frontend-owned entries (`chat`, `title`, `compact`) on webview
    /// reload while leaving active API gateway leases intact.
    pub fn clear_frontend(&self) {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|_, entry| entry.source == "api");
    }

    pub fn snapshot(&self) -> Vec<ActiveRequestProgress> {
        let now = Instant::now();
        let guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let mut items: Vec<ActiveRequestProgress> =
            guard.values().map(|entry| entry.to_progress(now)).collect();
        items.sort_by(|a, b| {
            a.started_at_ms
                .cmp(&b.started_at_ms)
                .then_with(|| a.id.cmp(&b.id))
        });
        items
    }

    #[cfg(test)]
    pub fn snapshot_for_session(&self, session_id: &str) -> Vec<ActiveRequestProgress> {
        self.snapshot()
            .into_iter()
            .filter(|item| item.session_id == session_id)
            .collect()
    }
}

/// RAII lease releasing a tracked request whenever its handler completes,
/// errors, disconnects, or is dropped on cancellation.
pub struct TrackedRequestGuard {
    registry: Arc<InFlightRequestRegistry>,
    id: String,
    active: bool,
}

impl TrackedRequestGuard {
    pub fn update(&self, patch: RequestUpdate) {
        if self.active {
            self.registry.update(&self.id, patch);
        }
    }

    pub fn finish(&mut self) {
        if self.active {
            self.active = false;
            self.registry.finish(&self.id);
        }
    }
}

impl Drop for TrackedRequestGuard {
    fn drop(&mut self) {
        self.finish();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guard_registers_updates_and_removes_on_drop() {
        let registry = Arc::new(InFlightRequestRegistry::default());
        {
            let guard = registry.register_guard(NewRequest {
                id: "req-1".into(),
                session_id: "default".into(),
                model: Some("qwen.gguf".into()),
                source: "api".into(),
                endpoint: "/v1/chat/completions".into(),
                phase: "prefill".into(),
                max_tokens: Some(256),
            });
            guard.update(RequestUpdate {
                phase: Some("decoding".into()),
                decoded_tokens: Some(12),
                live_tps: Some(45.5),
                ..RequestUpdate::default()
            });
            let snap = registry.snapshot_for_session("default");
            assert_eq!(snap.len(), 1);
            assert_eq!(snap[0].phase, "decoding");
            assert_eq!(snap[0].decoded_tokens, Some(12));
            assert_eq!(snap[0].max_tokens, Some(256));
            assert_eq!(snap[0].live_tps, Some(45.5));
        }
        assert!(registry.snapshot().is_empty());
    }

    #[test]
    fn clear_frontend_preserves_api_and_clear_session_is_scoped() {
        let registry = Arc::new(InFlightRequestRegistry::default());
        registry.register(NewRequest {
            id: "chat-1".into(),
            session_id: "default".into(),
            source: "chat".into(),
            endpoint: "chat".into(),
            phase: "preparing".into(),
            ..NewRequest::default()
        });
        registry.register(NewRequest {
            id: "title-1".into(),
            session_id: "default".into(),
            source: "title".into(),
            endpoint: "chat/title".into(),
            phase: "prefill".into(),
            ..NewRequest::default()
        });
        registry.register(NewRequest {
            id: "api-1".into(),
            session_id: "default".into(),
            source: "api".into(),
            endpoint: "/v1/chat/completions".into(),
            phase: "prefill".into(),
            ..NewRequest::default()
        });
        registry.register(NewRequest {
            id: "api-2".into(),
            session_id: "other".into(),
            source: "api".into(),
            endpoint: "/v1/messages".into(),
            phase: "decoding".into(),
            ..NewRequest::default()
        });

        registry.clear_frontend();
        let remaining: Vec<_> = registry.snapshot().into_iter().map(|r| r.id).collect();
        assert_eq!(remaining.len(), 2);
        assert!(remaining.contains(&"api-1".to_owned()));
        assert!(remaining.contains(&"api-2".to_owned()));

        registry.clear_session("default");
        let after_session_clear: Vec<_> = registry.snapshot().into_iter().map(|r| r.id).collect();
        assert_eq!(after_session_clear, vec!["api-2".to_owned()]);
    }

    #[test]
    fn registry_evicts_oldest_past_cap() {
        let registry = InFlightRequestRegistry::default();
        for idx in 0..(MAX_TRACKED_REQUESTS + 5) {
            registry.register(NewRequest {
                id: format!("req-{idx}"),
                session_id: "default".into(),
                source: "api".into(),
                endpoint: "/v1/chat/completions".into(),
                phase: "prefill".into(),
                ..NewRequest::default()
            });
        }
        assert_eq!(registry.snapshot().len(), MAX_TRACKED_REQUESTS);
    }
}
