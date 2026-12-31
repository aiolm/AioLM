//! Multi-session registry on top of `server::ServerState`.
//!
//! A "session" is one llama-server process bundle: a primary model plus an
//! optional vision projector and an optional speculative draft model, each
//! with its own port, child process, API key, and lifecycle. The legacy
//! model `start_server`/`stop_server`/`server_status`/`unload_model`
//! commands in `commands/server.rs` operate on `DEFAULT_SESSION_ID`.
//! Desktop model processes use private loopback ports; the external API
//! listener is controlled independently. This module tracks any additional
//! sessions started alongside it, keyed by a caller-chosen (typically UUID)
//! string id.

use crate::server::{self, ErrBuf, Lifecycle, ServerState};
use serde::Serialize;
use std::collections::HashMap;
use std::net::TcpListener;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::Instant;

pub const DEFAULT_SESSION_ID: &str = "default";

pub struct SessionEntry {
    pub id: String,
    pub name: Mutex<String>,
    pub state: Arc<Mutex<ServerState>>,
    pub err: Arc<ErrBuf>,
}

impl SessionEntry {
    fn new(id: String, name: String) -> Arc<Self> {
        Arc::new(Self {
            id,
            name: Mutex::new(name),
            state: Arc::new(Mutex::new(ServerState::new())),
            err: Arc::new(ErrBuf::default()),
        })
    }

    pub fn display_name(&self) -> String {
        self.name
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }
}

/// Tracks every non-default session. The default session's `ServerState`
/// lives directly on `AppState` in `state.rs`, exactly as it did before
/// multi-session support existed; this registry only holds the extra ones.
#[derive(Default)]
pub struct SessionManager {
    extra: Mutex<HashMap<String, Arc<SessionEntry>>>,
    pending_starts: Mutex<HashMap<String, Vec<PendingStart>>>,
    launch_listener: Mutex<Option<LaunchListener>>,
}

/// Told whenever an accepted load request appears or goes away, so status
/// views can re-read instead of waiting for their next poll.
pub type LaunchListener = Arc<dyn Fn() + Send + Sync>;

/// The desktop event a [`LaunchListener`] emits to the webview.
pub const LAUNCH_CHANGED_EVENT: &str = "session-launch-changed";

/// What an accepted load request shows before its process exists.
#[derive(Clone, Debug, Default)]
pub struct PendingLaunch {
    /// The requested primary model; empty when the request did not name one.
    pub model: String,
    /// The launch settings the load will read, from the request and then from
    /// its validated form. Library deletions, model updates and runtime changes
    /// judge an accepted load by these model files and runtime, so a load in
    /// progress refuses only changes to what it actually uses. `None` when the
    /// request carried no settings: it may then use any model file or runtime.
    pub config: Option<Arc<crate::config::AppConfig>>,
    /// Display name for a session that has no tracked entry yet.
    pub name: String,
    /// The frontend operation that owns this request, if it supplied one.
    pub operation_id: Option<String>,
    /// A preflight result waiting for its start command stops counting as a
    /// load once the handoff itself would have expired.
    pub expires_at: Option<Instant>,
}

impl PendingLaunch {
    pub fn new(model: &str, operation_id: Option<&str>) -> Self {
        let model = model.trim();
        Self {
            model: model.to_string(),
            config: None,
            name: crate::model_names::resolve_display_name(model),
            operation_id: operation_id.map(str::to_string),
            expires_at: None,
        }
    }

    /// A load request for `cfg`, recording the model files and runtime it uses.
    pub fn for_config(cfg: &crate::config::AppConfig, operation_id: Option<&str>) -> Self {
        Self {
            config: Some(Arc::new(cfg.clone())),
            ..Self::new(&cfg.active_model, operation_id)
        }
    }
}

/// Launch settings of one accepted load request that has not finished.
#[derive(Clone, Debug)]
pub struct LaunchClaim {
    pub session_id: String,
    pub config: Option<Arc<crate::config::AppConfig>>,
    /// The requested primary model, for requests without settings.
    pub model: String,
    /// Display name for a session that has no tracked entry yet.
    pub name: String,
}

struct PendingStart {
    cancel: Arc<AtomicBool>,
    launch: PendingLaunch,
}

impl PendingStart {
    /// A cancelled or expired request no longer represents a load on its way.
    fn visible(&self, now: Instant) -> bool {
        !self.cancel.load(Ordering::Acquire)
            && self.launch.expires_at.is_none_or(|deadline| now < deadline)
    }
}

pub struct PendingStartGuard {
    manager: Arc<SessionManager>,
    id: String,
    cancel: Arc<AtomicBool>,
}

impl PendingStartGuard {
    pub fn cancel_flag(&self) -> Arc<AtomicBool> {
        self.cancel.clone()
    }

    /// Record the validated launch settings. A load calls this before checking
    /// for conflicting updates, deletions and runtime changes again, so a
    /// change that checks after this sees the files and runtime the load will
    /// actually read.
    pub fn set_config(&self, cfg: &crate::config::AppConfig) {
        let mut pending = self
            .manager
            .pending_starts
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(start) = pending.get_mut(&self.id).and_then(|starts| {
            starts
                .iter_mut()
                .find(|start| Arc::ptr_eq(&start.cancel, &self.cancel))
        }) {
            start.launch.model = cfg.active_model.trim().to_string();
            start.launch.config = Some(Arc::new(cfg.clone()));
        }
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancel.load(Ordering::Acquire)
    }
}

impl Drop for PendingStartGuard {
    fn drop(&mut self) {
        let removed = {
            let mut pending = self
                .manager
                .pending_starts
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let mut removed = false;
            if let Some(tokens) = pending.get_mut(&self.id) {
                let before = tokens.len();
                tokens.retain(|current| !Arc::ptr_eq(&current.cancel, &self.cancel));
                removed = tokens.len() != before;
                if tokens.is_empty() {
                    pending.remove(&self.id);
                }
            }
            removed
        };
        if removed {
            self.manager.notify_launch_change();
        }
    }
}

/// Whether a target in `lifecycle` reports an accepted load request as
/// starting. A ready or starting target already describes itself: a ready
/// model keeps serving until the replacement actually stops it.
pub fn shows_pending_launch(lifecycle: Lifecycle) -> bool {
    matches!(
        lifecycle,
        Lifecycle::Stopped | Lifecycle::Stopping | Lifecycle::Failed | Lifecycle::Crashed
    )
}

/// A status snapshot that can describe an accepted load request.
pub trait PendingLaunchView: Sized {
    /// Report the target as starting the requested model. Diagnostics of the
    /// previous attempt belong to that attempt, not to the load now pending.
    fn show_pending_launch(&mut self, launch: &PendingLaunch);
    /// Describe a session whose load was accepted before its entry exists.
    fn pending_only(id: &str, launch: &PendingLaunch) -> Self;
    /// Report the runtime the accepted load will run from, before its process
    /// has launch settings of its own.
    fn show_launch_runtime(&mut self, launch: &PendingLaunch);
}

/// The runtime a model launched with `cfg` runs from, as status views report
/// it: a managed llama.cpp build, or another engine's runtime. Neither when
/// `cfg` is unknown or names no runtime.
pub fn launch_runtimes(
    cfg: Option<&crate::config::AppConfig>,
) -> (Option<LlamaRuntime>, Option<ProviderRuntime>) {
    let Some(cfg) = cfg else {
        return (None, None);
    };
    let provider = crate::providers::provider_of(cfg);
    if provider == crate::providers::ProviderId::Llama {
        let (backend, build) = (cfg.active_backend.trim(), cfg.active_build.trim());
        let runtime = (!backend.is_empty() && !build.is_empty()).then(|| LlamaRuntime {
            backend: backend.to_owned(),
            build: build.to_owned(),
        });
        return (runtime, None);
    }
    let runtime_id = cfg.active_runtime.trim();
    let runtime = (!runtime_id.is_empty()).then(|| ProviderRuntime {
        provider: provider.as_str().to_owned(),
        runtime_id: runtime_id.to_owned(),
    });
    (None, runtime)
}

impl PendingLaunchView for SessionSummary {
    fn show_pending_launch(&mut self, launch: &PendingLaunch) {
        self.state = Lifecycle::Starting.as_str().to_string();
        self.url = None;
        self.model = (!launch.model.is_empty()).then(|| launch.model.clone());
        self.mmproj = None;
        self.draft_model = None;
        self.pid = None;
        self.show_launch_runtime(launch);
    }

    fn show_launch_runtime(&mut self, launch: &PendingLaunch) {
        (self.runtime, self.provider_runtime) = launch_runtimes(launch.config.as_deref());
    }

    fn pending_only(id: &str, launch: &PendingLaunch) -> Self {
        let mut summary = Self {
            id: id.to_string(),
            name: if launch.name.is_empty() {
                id.to_string()
            } else {
                launch.name.clone()
            },
            state: String::new(),
            url: None,
            model: None,
            mmproj: None,
            draft_model: None,
            pid: None,
            active_requests: 0,
            idle_seconds: 0,
            runtime: None,
            provider_runtime: None,
        };
        summary.show_pending_launch(launch);
        summary
    }
}

impl PendingLaunchView for SessionStatus {
    fn show_pending_launch(&mut self, launch: &PendingLaunch) {
        self.engine = None;
        self.state = Lifecycle::Starting.as_str().to_string();
        self.url = None;
        self.model = (!launch.model.is_empty()).then(|| launch.model.clone());
        self.mmproj = None;
        self.draft_model = None;
        self.api_key = None;
        self.pid = None;
        self.error = None;
        self.error_code = None;
        self.log_tail = None;
        self.execution = None;
        self.show_launch_runtime(launch);
    }

    fn show_launch_runtime(&mut self, launch: &PendingLaunch) {
        (self.runtime, self.provider_runtime) = launch_runtimes(launch.config.as_deref());
    }

    fn pending_only(id: &str, launch: &PendingLaunch) -> Self {
        let summary = SessionSummary::pending_only(id, launch);
        Self {
            engine: None,
            id: summary.id,
            name: summary.name,
            state: summary.state,
            url: None,
            model: summary.model,
            mmproj: None,
            draft_model: None,
            api_key: None,
            pid: None,
            active_requests: 0,
            idle_seconds: 0,
            log_tail: None,
            error: None,
            error_code: None,
            execution: None,
            runtime: summary.runtime,
            provider_runtime: summary.provider_runtime,
        }
    }
}

impl SessionManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Every tracked non-default session, in no particular order.
    pub fn entries(&self) -> Vec<Arc<SessionEntry>> {
        self.extra
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned()
            .collect()
    }

    pub fn ids(&self) -> Vec<String> {
        self.extra
            .lock()
            .map(|guard| guard.keys().cloned().collect())
            .unwrap_or_default()
    }

    pub fn get(&self, id: &str) -> Option<Arc<SessionEntry>> {
        self.extra.lock().ok()?.get(id).cloned()
    }

    pub fn begin_pending_start(self: &Arc<Self>, id: &str) -> Result<PendingStartGuard, String> {
        self.begin_pending_launch(id, PendingLaunch::default())
    }

    /// Accept a load request for `id`. Until the guard drops, status views
    /// report a stopped or failed target as starting `launch.model`.
    pub fn begin_pending_launch(
        self: &Arc<Self>,
        id: &str,
        launch: PendingLaunch,
    ) -> Result<PendingStartGuard, String> {
        self.track_pending_launch(id, Arc::new(AtomicBool::new(false)), launch)
    }

    /// Like [`Self::begin_pending_launch`], but cancelled through `cancel`, a
    /// token the caller already owns (a preflight's own cancellation).
    pub fn track_pending_launch(
        self: &Arc<Self>,
        id: &str,
        cancel: Arc<AtomicBool>,
        launch: PendingLaunch,
    ) -> Result<PendingStartGuard, String> {
        self.pending_starts
            .lock()
            .map_err(|_| "pending session registry lock was poisoned".to_string())?
            .entry(id.to_string())
            .or_default()
            .push(PendingStart {
                cancel: cancel.clone(),
                launch,
            });
        self.notify_launch_change();
        Ok(PendingStartGuard {
            manager: self.clone(),
            id: id.to_string(),
            cancel,
        })
    }

    /// The newest load request for `id` that is still on its way.
    pub fn pending_launch(&self, id: &str) -> Option<PendingLaunch> {
        let now = Instant::now();
        self.pending_starts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)?
            .iter()
            .rev()
            .find(|start| start.visible(now))
            .map(|start| start.launch.clone())
    }

    /// Every id with a load request still on its way, with its newest request.
    pub fn pending_launches(&self) -> Vec<(String, PendingLaunch)> {
        let now = Instant::now();
        let mut launches: Vec<_> = self
            .pending_starts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .filter_map(|(id, starts)| {
                starts
                    .iter()
                    .rev()
                    .find(|start| start.visible(now))
                    .map(|start| (id.clone(), start.launch.clone()))
            })
            .collect();
        launches.sort_by(|left, right| left.0.cmp(&right.0));
        launches
    }

    /// Every accepted load request whose load has not finished, for judging
    /// which model files and runtimes loads are about to read. Unlike
    /// [`Self::pending_launches`] this keeps every request of a session and
    /// cancelled ones too: a cancelled load can still be opening files until
    /// it notices. Only a preflight result whose handoff expired is left out,
    /// since no load will start from it.
    pub fn launch_claims(&self) -> Vec<LaunchClaim> {
        let now = Instant::now();
        self.pending_starts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .flat_map(|(id, starts)| {
                starts
                    .iter()
                    .filter(move |start| {
                        start
                            .launch
                            .expires_at
                            .is_none_or(|deadline| now < deadline)
                    })
                    .map(move |start| LaunchClaim {
                        session_id: id.clone(),
                        config: start.launch.config.clone(),
                        model: start.launch.model.clone(),
                        name: start.launch.name.clone(),
                    })
            })
            .collect()
    }

    pub fn set_launch_listener(&self, listener: LaunchListener) {
        *self
            .launch_listener
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(listener);
    }

    /// Called without the pending registry lock, so a listener may read it.
    fn notify_launch_change(&self) {
        let listener = self
            .launch_listener
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(listener) = listener {
            listener();
        }
    }

    pub fn cancel_pending_start(&self, id: &str) {
        let cancelled = {
            let pending = self
                .pending_starts
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let mut cancelled = false;
            if let Some(tokens) = pending.get(id) {
                for start in tokens {
                    cancelled |= !start.cancel.swap(true, Ordering::AcqRel);
                }
            }
            cancelled
        };
        if cancelled {
            self.notify_launch_change();
        }
    }

    pub fn cancel_all_pending_starts(&self) {
        let cancelled = {
            let pending = self
                .pending_starts
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let mut cancelled = false;
            for tokens in pending.values() {
                for start in tokens {
                    cancelled |= !start.cancel.swap(true, Ordering::AcqRel);
                }
            }
            cancelled
        };
        if cancelled {
            self.notify_launch_change();
        }
    }

    /// Fetch the tracked entry for `id`, creating one named `name` if this is
    /// the first time this id has been seen.
    pub fn get_or_create(&self, id: &str, name: &str) -> Result<Arc<SessionEntry>, String> {
        let mut guard = self
            .extra
            .lock()
            .map_err(|_| "session registry lock was poisoned".to_string())?;
        if let Some(existing) = guard.get(id) {
            return Ok(existing.clone());
        }
        let entry = SessionEntry::new(id.to_string(), name.to_string());
        guard.insert(id.to_string(), entry.clone());
        Ok(entry)
    }

    /// Retire the entry under its state lock. A late launch that retained this
    /// Arc must fail even if it registered after the initial unload cancellation.
    pub fn forget(&self, id: &str) -> Option<Arc<SessionEntry>> {
        let entry = self
            .extra
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id)?;
        let teardown = {
            let mut state = entry.state.lock().unwrap_or_else(|e| e.into_inner());
            state.retired = true;
            state.cancel_launch();
            state.take_child_clearing(&entry.err)
        };
        drop(teardown);
        self.cancel_pending_start(id);
        Some(entry)
    }

    /// Ports currently claimed by a live (non-`Stopped`) tracked session.
    pub fn claimed_ports(&self) -> Vec<u16> {
        self.claimed_ports_excluding("")
    }

    /// Same as [`Self::claimed_ports`], but ignores `exclude_id`'s own
    /// entry — used when relaunching a session in place, so its own
    /// about-to-be-replaced port is never mistaken for a collision with
    /// itself.
    pub fn claimed_ports_excluding(&self, exclude_id: &str) -> Vec<u16> {
        self.entries()
            .iter()
            .filter(|entry| entry.id != exclude_id)
            .filter_map(|entry| {
                let state = entry.state.lock().ok()?;
                (state.lifecycle != Lifecycle::Stopped)
                    .then(|| server::port_from_url(&state.url))
                    .flatten()
            })
            .collect()
    }
}

/// Reserve an ephemeral loopback port, then release it immediately so
/// llama-server can bind it in turn. There is an inherent, small race between
/// the release and the child's own bind; a losing race surfaces as an
/// ordinary, retryable "failed to start" error rather than corrupting any
/// state, which is why this loops a bounded number of times against the
/// caller's excluded-port list rather than trying to close the race window.
pub fn pick_port(excluded: &[u16]) -> Result<u16, crate::error::AppError> {
    for _ in 0..16 {
        let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|error| {
            crate::error::AppError::unavailable(format!(
                "failed to reserve a session port: {error}"
            ))
        })?;
        let port = listener
            .local_addr()
            .map_err(|error| {
                crate::error::AppError::unavailable(format!(
                    "failed to read reserved session port: {error}"
                ))
            })?
            .port();
        drop(listener);
        if !excluded.contains(&port) {
            return Ok(port);
        }
    }
    Err(crate::error::AppError::unavailable(
        "could not find a free port for this session after multiple attempts",
    ))
}

/// Resolve the port a session should launch on: the caller's explicit choice
/// when it is set and free, otherwise a freshly picked one. `0` (and any
/// port already claimed by another tracked session) always triggers a fresh
/// pick, so a config saved before multi-session support existed — whose
/// `port` may collide with whatever else happens to be running — still gets
/// its own port instead of failing to bind.
pub fn effective_port(requested: u16, excluded: &[u16]) -> Result<u16, crate::error::AppError> {
    if requested != 0 && !excluded.contains(&requested) {
        return Ok(requested);
    }
    pick_port(excluded)
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct SessionStatus {
    pub engine: Option<crate::providers::protocol::EngineInfo>,
    pub id: String,
    pub name: String,
    pub state: String,
    pub url: Option<String>,
    pub model: Option<String>,
    pub mmproj: Option<String>,
    pub draft_model: Option<String>,
    pub api_key: Option<String>,
    pub pid: Option<u32>,
    pub active_requests: u32,
    pub idle_seconds: u64,
    pub log_tail: Option<String>,
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<&'static str>,
    pub execution: Option<crate::config::execution::ExecutionSettings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime: Option<LlamaRuntime>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_runtime: Option<ProviderRuntime>,
}

/// A managed llama.cpp build, named the way it is installed and removed.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct LlamaRuntime {
    pub backend: String,
    pub build: String,
}

/// A runtime of an engine other than llama.cpp (a Python environment, a
/// registered adapter or a connected runtime), named the way it is removed.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct ProviderRuntime {
    pub provider: String,
    pub runtime_id: String,
}

/// Lightweight local status for selectors and badges. Diagnostics and execution
/// settings are available from `SessionStatus` when a detail consumer needs them.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct SessionSummary {
    pub id: String,
    pub name: String,
    pub state: String,
    pub url: Option<String>,
    pub model: Option<String>,
    pub mmproj: Option<String>,
    pub draft_model: Option<String>,
    pub pid: Option<u32>,
    pub active_requests: u32,
    pub idle_seconds: u64,
    /// The llama.cpp build the model process runs from, or will run from while
    /// it is starting; absent for other engines. Runtime management uses it to
    /// tell which installed build a model holds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime: Option<LlamaRuntime>,
    /// The same for a model on another engine: the runtime it runs or will run
    /// from.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_runtime: Option<ProviderRuntime>,
}

/// Return a snapshot and cleanup to drop after releasing the session state lock.
#[must_use]
pub fn build_summary(
    id: &str,
    name: &str,
    state: &mut ServerState,
    err: &Arc<ErrBuf>,
) -> (SessionSummary, Option<server::Teardown>) {
    let teardown = server::reap_if_exited(state, err);
    let model = state.loaded_model();
    let (runtime, provider_runtime) = launch_runtimes(state.execution.as_ref());
    (
        SessionSummary {
            id: id.to_string(),
            name: name.to_string(),
            state: state.lifecycle.as_str().to_string(),
            url: (!state.url.is_empty()).then(|| state.url.clone()),
            model: (!model.is_empty()).then(|| model.to_owned()),
            mmproj: (!state.mmproj.is_empty()).then(|| state.mmproj.clone()),
            draft_model: (!state.draft_model.is_empty()).then(|| state.draft_model.clone()),
            pid: state.child.as_ref().map(|child| child.id()),
            active_requests: state.active_requests,
            idle_seconds: state.idle_seconds(),
            runtime,
            provider_runtime,
        },
        teardown,
    )
}

/// Reap a crashed child (see `server::reap_if_exited`) and snapshot the
/// resulting state. Shared by the default session's status view and every
/// entry in the registry so both report crashes identically.
/// Drop the returned cleanup owner after releasing the session state lock.
#[must_use]
pub fn build_status(
    id: &str,
    name: &str,
    state: &mut ServerState,
    err: &Arc<ErrBuf>,
) -> (SessionStatus, Option<server::Teardown>) {
    let (summary, teardown) = build_summary(id, name, state, err);
    let log_tail = state
        .reports_process_log()
        .then(|| err.tail())
        .filter(|tail| !tail.trim().is_empty());
    (
        SessionStatus {
            engine: state.engine.clone(),
            id: summary.id,
            name: summary.name,
            state: summary.state,
            url: summary.url,
            model: (!state.model.is_empty()).then(|| state.model.clone()),
            mmproj: summary.mmproj,
            draft_model: summary.draft_model,
            api_key: (state.lifecycle == Lifecycle::Ready && !state.api_key.is_empty())
                .then(|| state.api_key.clone()),
            pid: summary.pid,
            active_requests: summary.active_requests,
            idle_seconds: summary.idle_seconds,
            log_tail,
            error: state
                .last_error
                .as_ref()
                .map(|error| server::redact_text(error, &state.redaction_secret)),
            error_code: state.last_error_code,
            execution: state
                .execution
                .as_ref()
                .map(crate::config::execution::snapshot),
            runtime: summary.runtime,
            provider_runtime: summary.provider_runtime,
        },
        teardown,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn summaries_omit_diagnostics_credentials_and_execution_settings() {
        let mut state = ServerState::new();
        state.model = "models/synthetic.gguf".into();
        state.api_key = "synthetic-test-key".into();
        state.last_error = Some("synthetic diagnostic".into());
        state.last_error_code = Some("model_file_missing");
        let err = Arc::new(ErrBuf::default());
        let (summary, teardown) = build_summary("test", "Test", &mut state, &err);
        drop(teardown);
        let summary = serde_json::to_value(summary).unwrap();
        assert_eq!(summary["model"], "models/synthetic.gguf");
        for field in ["api_key", "log_tail", "error", "error_code", "execution"] {
            assert!(summary.get(field).is_none(), "summary must omit {field}");
        }
        let (detail, teardown) = build_status("test", "Test", &mut state, &err);
        drop(teardown);
        assert_eq!(summary["state"], detail.state);
        assert_eq!(summary["active_requests"], detail.active_requests);
        assert_eq!(detail.error_code, Some("model_file_missing"));
    }

    #[test]
    fn an_accepted_load_stays_visible_until_released_cancelled_or_expired() {
        let manager = Arc::new(SessionManager::new());
        let notified = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = notified.clone();
        manager.set_launch_listener(Arc::new(move || {
            counter.fetch_add(1, Ordering::Relaxed);
        }));

        let first = manager
            .begin_pending_launch(
                "s1",
                PendingLaunch::new(" models/synthetic.gguf ", Some("op-1")),
            )
            .unwrap();
        assert_eq!(notified.load(Ordering::Relaxed), 1);
        let launch = manager
            .pending_launch("s1")
            .expect("accepted load is visible");
        assert_eq!(launch.model, "models/synthetic.gguf");
        assert_eq!(launch.operation_id.as_deref(), Some("op-1"));
        let listed: Vec<_> = manager
            .pending_launches()
            .into_iter()
            .map(|(id, launch)| (id, launch.model))
            .collect();
        assert_eq!(listed, vec![("s1".to_string(), launch.model.clone())]);
        assert!(manager.pending_launch("other").is_none());

        // A newer request for the same target describes what will load.
        let newer = manager
            .begin_pending_launch("s1", PendingLaunch::new("models/newer.gguf", None))
            .unwrap();
        assert_eq!(
            manager.pending_launch("s1").unwrap().model,
            "models/newer.gguf"
        );

        manager.cancel_pending_start("s1");
        assert!(first.is_cancelled() && newer.is_cancelled());
        assert!(manager.pending_launch("s1").is_none());
        assert!(manager.pending_launches().is_empty());
        let after_cancel = notified.load(Ordering::Relaxed);
        // Repeating a cancellation changes nothing and announces nothing.
        manager.cancel_pending_start("s1");
        assert_eq!(notified.load(Ordering::Relaxed), after_cancel);
        drop(first);
        drop(newer);
        assert_eq!(notified.load(Ordering::Relaxed), after_cancel + 2);

        let expired = manager
            .begin_pending_launch(
                "s2",
                PendingLaunch {
                    expires_at: Some(Instant::now()),
                    ..PendingLaunch::new("models/handoff.gguf", Some("op-2"))
                },
            )
            .unwrap();
        assert!(manager.pending_launch("s2").is_none());
        drop(expired);

        let shared = Arc::new(AtomicBool::new(false));
        let tracked = manager
            .track_pending_launch("s3", shared.clone(), PendingLaunch::default())
            .unwrap();
        assert!(manager.pending_launch("s3").is_some());
        manager.cancel_pending_start("s3");
        assert!(
            shared.load(Ordering::Acquire),
            "a stop cancels the owner's own token"
        );
        drop(tracked);
    }

    #[test]
    fn only_targets_without_a_live_process_report_an_accepted_load() {
        for lifecycle in [
            Lifecycle::Stopped,
            Lifecycle::Stopping,
            Lifecycle::Failed,
            Lifecycle::Crashed,
        ] {
            assert!(shows_pending_launch(lifecycle), "{lifecycle:?}");
        }
        for lifecycle in [Lifecycle::Starting, Lifecycle::Ready] {
            assert!(!shows_pending_launch(lifecycle), "{lifecycle:?}");
        }

        let launch = PendingLaunch::new("models/synthetic.gguf", None);
        let mut state = ServerState::new();
        state.lifecycle = Lifecycle::Failed;
        state.model = "models/stale.gguf".into();
        state.mmproj = "models/stale-mmproj.gguf".into();
        state.draft_model = "models/stale-draft.gguf".into();
        state.url = "http://127.0.0.1:9999/v1".into();
        state.api_key = "stale-secret".into();
        state.execution = Some(crate::config::AppConfig::default());
        state.engine = Some(crate::providers::protocol::EngineInfo::llama(
            "models/stale.gguf",
            crate::providers::artifacts::Modalities::text_only(),
        ));
        state.last_error = Some("previous attempt failed".into());
        let err = Arc::new(ErrBuf::default());
        let (mut status, teardown) = build_status("s1", "Session One", &mut state, &err);
        drop(teardown);
        assert!(status.error.is_some());
        status.show_pending_launch(&launch);
        assert_eq!(status.state, "starting");
        assert_eq!(status.model.as_deref(), Some("models/synthetic.gguf"));
        assert!(
            status.engine.is_none()
                && status.execution.is_none()
                && status.url.is_none()
                && status.mmproj.is_none()
                && status.draft_model.is_none()
                && status.api_key.is_none()
                && status.pid.is_none()
                && status.error.is_none()
                && status.log_tail.is_none()
        );

        let mut summary = SessionSummary {
            id: "s1".into(),
            name: "Session One".into(),
            state: "failed".into(),
            url: Some("http://127.0.0.1:9999/v1".into()),
            model: Some("models/stale.gguf".into()),
            mmproj: Some("models/stale-mmproj.gguf".into()),
            draft_model: Some("models/stale-draft.gguf".into()),
            pid: Some(4242),
            active_requests: 0,
            idle_seconds: 0,
            runtime: Some(LlamaRuntime {
                backend: "cuda".into(),
                build: "b100".into(),
            }),
            provider_runtime: None,
        };
        summary.show_pending_launch(&launch);
        assert_eq!(summary.state, "starting");
        assert_eq!(summary.model.as_deref(), Some("models/synthetic.gguf"));
        assert!(
            summary.url.is_none()
                && summary.mmproj.is_none()
                && summary.draft_model.is_none()
                && summary.pid.is_none()
                && summary.runtime.is_none()
        );

        let listed = SessionSummary::pending_only("new-session", &launch);
        assert_eq!(listed.state, "starting");
        assert_eq!(listed.model.as_deref(), Some("models/synthetic.gguf"));
        assert!(!listed.name.is_empty());

        // A load request names the runtime it will run from, so runtime
        // management can tell which build or environment it holds.
        let llama = crate::config::AppConfig {
            active_model: "models/synthetic.gguf".into(),
            active_backend: "cuda".into(),
            active_build: "b200".into(),
            ..Default::default()
        };
        let starting =
            SessionSummary::pending_only("new-session", &PendingLaunch::for_config(&llama, None));
        assert_eq!(
            starting.runtime,
            Some(LlamaRuntime {
                backend: "cuda".into(),
                build: "b200".into()
            })
        );
        assert!(starting.provider_runtime.is_none());
        let vllm = crate::config::AppConfig {
            active_provider: "vllm".into(),
            active_runtime: "env-1".into(),
            ..llama
        };
        let status =
            SessionStatus::pending_only("new-session", &PendingLaunch::for_config(&vllm, None));
        assert!(status.runtime.is_none());
        assert_eq!(
            status.provider_runtime,
            Some(ProviderRuntime {
                provider: "vllm".into(),
                runtime_id: "env-1".into()
            })
        );
        let unnamed = SessionStatus::pending_only("new-session", &PendingLaunch::default());
        assert_eq!(unnamed.name, "new-session");
        assert_eq!(unnamed.state, "starting");
        assert!(unnamed.model.is_none() && unnamed.api_key.is_none());
    }

    #[test]
    fn registry_creates_reuses_and_forgets_entries_independently() {
        let manager = SessionManager::new();
        assert!(manager.get("s1").is_none());
        let first = manager.get_or_create("s1", "Session One").unwrap();
        let again = manager.get_or_create("s1", "ignored on reuse").unwrap();
        assert!(
            Arc::ptr_eq(&first, &again),
            "reuse must return the same entry"
        );
        assert_eq!(first.display_name(), "Session One");

        manager.get_or_create("s2", "Session Two").unwrap();
        assert_eq!(manager.ids().len(), 2);

        let forgotten = manager.forget("s1").expect("s1 was tracked");
        assert_eq!(forgotten.id, "s1");
        assert!(manager.get("s1").is_none());
        assert_eq!(manager.ids(), vec!["s2".to_string()]);
    }

    #[test]
    fn a_stop_request_cancels_a_start_waiting_for_the_operation_lock() {
        let manager = Arc::new(SessionManager::new());
        let pending = manager.begin_pending_start("queued").unwrap();
        let cancel = pending.cancel_flag();
        let second_pending = manager.begin_pending_start("queued").unwrap();
        let second_cancel = second_pending.cancel_flag();
        assert!(!cancel.load(Ordering::Acquire));
        assert!(!second_cancel.load(Ordering::Acquire));

        manager.cancel_pending_start("queued");

        assert!(cancel.load(Ordering::Acquire));
        assert!(second_cancel.load(Ordering::Acquire));
        drop(pending);
        drop(second_pending);
        let replacement = manager.begin_pending_start("queued").unwrap();
        assert!(!replacement.cancel_flag().load(Ordering::Acquire));
    }

    #[test]
    fn effective_port_reassigns_zero_or_colliding_requests() {
        let claimed = vec![8080];
        let picked = effective_port(0, &claimed).expect("port 0 always reassigns");
        assert_ne!(picked, 0);

        let picked = effective_port(8080, &claimed).expect("colliding port reassigns");
        assert_ne!(picked, 8080);

        let picked = effective_port(59123, &claimed).expect("free explicit port is kept");
        assert_eq!(picked, 59123);
    }

    #[test]
    fn claimed_ports_ignores_stopped_sessions() {
        let manager = SessionManager::new();
        let entry = manager.get_or_create("s1", "Session One").unwrap();
        {
            let mut state = entry.state.lock().unwrap();
            state.url = "http://127.0.0.1:59120/v1".into();
            state.lifecycle = Lifecycle::Ready;
        }
        assert_eq!(manager.claimed_ports(), vec![59120]);

        entry.state.lock().unwrap().lifecycle = Lifecycle::Stopped;
        assert!(manager.claimed_ports().is_empty());
    }

    /// Exercises the same Stopped -> Starting -> Ready -> Crashed transition
    /// a real session goes through, and confirms `build_status` reflects
    /// each state — including reaping a process that exited on its own,
    /// mirroring `server::reap_if_exited`'s own coverage but through the
    /// session-level entry point every registry consumer actually calls.
    #[test]
    fn session_status_tracks_lifecycle_through_a_crash() {
        let entry = SessionEntry::new("s1".into(), "Session One".into());
        assert_eq!(entry.state.lock().unwrap().lifecycle, Lifecycle::Stopped);

        let child = if cfg!(windows) {
            Command::new("cmd")
                .args(["/C", "exit", "0"])
                .spawn()
                .unwrap()
        } else {
            Command::new("sh").args(["-c", "exit 0"]).spawn().unwrap()
        };
        {
            let mut state = entry.state.lock().unwrap();
            state.attach_starting(
                child,
                "http://127.0.0.1:59121/v1".into(),
                "token".into(),
                "model.gguf".into(),
                String::new(),
                String::new(),
            );
            state.lifecycle = Lifecycle::Ready;
        }
        let telemetry = crate::telemetry::TelemetryHub::default();
        entry
            .err
            .set_crash_sink(Some(telemetry.crash_sink(&entry.id)));

        // Give the short-lived child a moment to actually exit before the
        // status build reaps it; try_wait would otherwise still see it as
        // running on a slow CI runner.
        std::thread::sleep(std::time::Duration::from_millis(200));

        let (status, teardown) = {
            let mut state = entry.state.lock().unwrap();
            build_status(&entry.id, &entry.display_name(), &mut state, &entry.err)
        };
        drop(teardown);
        assert_eq!(status.state, "crashed");
        assert!(
            status.api_key.is_none(),
            "crashed sessions must not expose the api key"
        );
        assert!(status.error.is_some());

        // The end is logged once, however many readers ask afterwards.
        drop(build_status(
            &entry.id,
            &entry.display_name(),
            &mut entry.state.lock().unwrap(),
            &entry.err,
        ));
        let events = telemetry.events.list(None, None);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].level, "error");
        assert_eq!(events[0].session_id.as_deref(), Some("s1"));
        assert_eq!(
            events[0].message,
            "Model session ended unexpectedly: exit code 0"
        );
    }

    #[test]
    fn summary_reports_loaded_artifact_while_status_retains_served_model_id() {
        let err = Arc::new(ErrBuf::default());
        let revision = "a".repeat(40);
        let snapshot_path = format!("/lib/hf/org/Inkling-2/snapshots/{revision}");
        for artifact in [
            r"C:\models\Inkling-2-Mini-UD-Q4_K_XL.gguf".to_string(),
            snapshot_path,
            r"C:\models\model-00001-of-00002.safetensors".to_string(),
        ] {
            let child = if cfg!(windows) {
                Command::new("cmd")
                    .args(["/C", "ping -n 30 127.0.0.1 >NUL"])
                    .spawn()
                    .unwrap()
            } else {
                Command::new("sh").args(["-c", "sleep 30"]).spawn().unwrap()
            };
            let mut state = ServerState::new();
            state.begin_launch();
            state.attach_starting(
                child,
                "http://127.0.0.1:1/v1".into(),
                "synthetic-key".into(),
                "served-alias".into(),
                String::new(),
                String::new(),
            );
            state.mark_ready();
            state.execution = Some(crate::config::AppConfig {
                active_model: artifact.clone(),
                ..Default::default()
            });

            let (summary, teardown) = build_summary("s1", "Session One", &mut state, &err);
            assert!(teardown.is_none());
            assert_eq!(summary.model.as_deref(), Some(artifact.as_str()));

            let (status, teardown) = build_status("s1", "Session One", &mut state, &err);
            assert!(teardown.is_none());
            assert_eq!(status.model.as_deref(), Some("served-alias"));
            assert_eq!(
                status
                    .execution
                    .as_ref()
                    .and_then(|cfg| cfg.get("active_model"))
                    .and_then(|value| value.as_str()),
                Some(artifact.as_str())
            );

            state.lifecycle = Lifecycle::Stopped;
            drop(state.take_child());
        }
    }
}
