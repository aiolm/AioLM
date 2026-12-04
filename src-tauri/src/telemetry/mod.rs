//! Live telemetry hub aggregating host CPU/RAM/GPU metrics, per-session RSS
//! & throughput rates, structured event logs, and raw process terminals.
pub mod logs;
pub mod system;
pub mod throughput;
pub(crate) mod windows_gpu;

use crate::server::{self, Lifecycle, ServerState};
use crate::session::DEFAULT_SESSION_ID;
use crate::state::AppState;
use logs::{now_epoch_ms, EventLogRing, TelemetryEvent, TerminalLine, TerminalRegistry};
use serde::Serialize;
use std::sync::Arc;
use system::{SystemSampler, SystemTelemetry};
use throughput::{InferenceReport, ThroughputPoint, ThroughputStats, ThroughputTracker};

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiListenerSnapshot {
    pub running: bool,
    pub url: Option<String>,
    pub port: u16,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTelemetry {
    pub id: String,
    pub name: String,
    pub state: String,
    pub provider: Option<String>,
    pub runtime_id: Option<String>,
    pub model: Option<String>,
    pub url: Option<String>,
    pub pid: Option<u32>,
    pub active_requests: u32,
    pub uptime_seconds: Option<u64>,
    pub idle_seconds: u64,
    pub rss_bytes: Option<u64>,
    pub throughput: ThroughputStats,
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DashboardSnapshot {
    pub timestamp_ms: u64,
    pub api: ApiListenerSnapshot,
    pub system: SystemTelemetry,
    pub throughput: ThroughputStats,
    pub throughput_history: Vec<ThroughputPoint>,
    pub sessions: Vec<SessionTelemetry>,
    pub events: Vec<TelemetryEvent>,
}

#[derive(Default)]
pub struct TelemetryHub {
    pub system: SystemSampler,
    pub throughput: ThroughputTracker,
    pub events: EventLogRing,
    pub terminals: TerminalRegistry,
}

impl TelemetryHub {
    pub fn record_event(
        &self,
        level: &str,
        category: &str,
        session_id: Option<&str>,
        message: impl Into<String>,
    ) -> TelemetryEvent {
        self.events.record(level, category, session_id, message)
    }

    pub fn terminal_sink(&self, session_id: &str) -> server::TerminalChunkSink {
        let buffer = self.terminals.buffer_for(session_id);
        Arc::new(move |is_stdout, chunk| {
            buffer.push_chunk(is_stdout, chunk);
        })
    }

    pub fn clear_terminal(&self, session_id: &str) {
        self.terminals.clear(session_id);
    }

    pub fn terminal_lines(
        &self,
        session_id: &str,
        since_seq: Option<u64>,
        limit: Option<usize>,
    ) -> Vec<TerminalLine> {
        self.terminals.lines(session_id, since_seq, limit)
    }

    pub fn record_inference(&self, report: InferenceReport) {
        self.throughput.record(report);
    }

    pub fn reset_session_throughput(&self, session_id: &str) {
        self.throughput.reset_session_live(session_id);
    }

    pub fn remove_session(&self, session_id: &str) {
        self.throughput.remove_session(session_id);
        self.terminals.remove(session_id);
    }
}

struct SessionMetadataSnapshot {
    id: String,
    name: String,
    state: String,
    provider: Option<String>,
    runtime_id: Option<String>,
    model: Option<String>,
    url: Option<String>,
    pid: Option<u32>,
    process_tree: Option<crate::procutil::ProcessHandle>,
    active_requests: u32,
    uptime_seconds: Option<u64>,
    idle_seconds: u64,
    error: Option<String>,
}

fn capture_session_metadata(
    id: &str,
    name: &str,
    state: &mut ServerState,
    err: &Arc<server::ErrBuf>,
) -> (SessionMetadataSnapshot, Option<server::Teardown>) {
    let teardown = server::reap_if_exited(state, err);
    let (pid, process_tree) = state
        .process_identity()
        .map(|(pid, tree)| (Some(pid), tree))
        .unwrap_or((None, None));
    let provider = state
        .engine
        .as_ref()
        .map(|engine| engine.provider.as_str().to_owned())
        .or_else(|| {
            state
                .execution
                .as_ref()
                .map(|cfg| cfg.active_provider.trim().to_owned())
                .filter(|value| !value.is_empty())
        });
    let runtime_id = state
        .engine
        .as_ref()
        .map(|engine| engine.runtime_id.clone())
        .filter(|value| !value.is_empty())
        .or_else(|| {
            state.execution.as_ref().and_then(|cfg| {
                let runtime = cfg.active_runtime.trim();
                if !runtime.is_empty() {
                    Some(runtime.to_owned())
                } else {
                    let backend = cfg.active_backend.trim();
                    let build = cfg.active_build.trim();
                    match (backend.is_empty(), build.is_empty()) {
                        (false, false) => Some(format!("{backend} · {build}")),
                        (false, true) => Some(backend.to_owned()),
                        _ => None,
                    }
                }
            })
        });
    let model = (!state.model.trim().is_empty())
        .then(|| crate::model_names::resolve_display_name(&state.model));
    let snapshot = SessionMetadataSnapshot {
        id: id.to_owned(),
        name: name.to_owned(),
        state: state.lifecycle.as_str().to_owned(),
        provider,
        runtime_id,
        model,
        url: (!state.url.is_empty()).then(|| state.url.clone()),
        pid,
        process_tree,
        active_requests: state.active_requests,
        uptime_seconds: state.uptime_seconds(),
        idle_seconds: state.idle_seconds(),
        error: state
            .last_error
            .as_ref()
            .map(|error| server::redact_text(error, &state.redaction_secret)),
    };
    (snapshot, teardown)
}

#[derive(Clone)]
pub(crate) struct SnapshotSources {
    pub server: Arc<std::sync::Mutex<ServerState>>,
    pub err: Arc<server::ErrBuf>,
    pub gateway: Arc<std::sync::Mutex<Option<crate::gateway::GatewayHandle>>>,
    pub sessions: Arc<crate::session::SessionManager>,
    pub telemetry: Arc<TelemetryHub>,
}

impl From<&AppState> for SnapshotSources {
    fn from(state: &AppState) -> Self {
        Self {
            server: state.server.clone(),
            err: state.err.clone(),
            gateway: state.gateway.clone(),
            sessions: state.sessions.clone(),
            telemetry: state.telemetry.clone(),
        }
    }
}

fn api_listener_snapshot(sources: &SnapshotSources) -> ApiListenerSnapshot {
    let configured_port = crate::config::load_result()
        .map(|cfg| cfg.port)
        .unwrap_or_else(|_| crate::config::AppConfig::default().port);
    let gateway = sources
        .gateway
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    match gateway.as_ref().filter(|handle| handle.is_running()) {
        Some(handle) => ApiListenerSnapshot {
            running: true,
            url: Some(format!("http://127.0.0.1:{}/v1", handle.port)),
            port: handle.port,
        },
        None => ApiListenerSnapshot {
            running: false,
            url: None,
            port: configured_port,
        },
    }
}

/// Build a complete telemetry snapshot for the Dashboard without holding any
/// `ServerState` lock across OS process-memory or GPU queries.
pub(crate) fn build_dashboard_snapshot_from(sources: &SnapshotSources) -> DashboardSnapshot {
    let mut raw_sessions = Vec::new();
    let (default_meta, default_teardown) = {
        let mut server = sources
            .server
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        capture_session_metadata(DEFAULT_SESSION_ID, "default", &mut server, &sources.err)
    };
    drop(default_teardown);
    raw_sessions.push(default_meta);

    for entry in sources.sessions.entries() {
        let name = entry.display_name();
        let (meta, teardown) = {
            let mut server = entry
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            capture_session_metadata(&entry.id, &name, &mut server, &entry.err)
        };
        drop(teardown);
        raw_sessions.push(meta);
    }

    let live_ids: Vec<String> = raw_sessions
        .iter()
        .filter(|session| session.state == Lifecycle::Ready.as_str())
        .map(|session| session.id.clone())
        .collect();

    let sessions: Vec<SessionTelemetry> = raw_sessions
        .into_iter()
        .map(|session| {
            let rss_bytes = session
                .pid
                .filter(|_| {
                    session.state == Lifecycle::Ready.as_str()
                        || session.state == Lifecycle::Starting.as_str()
                })
                .and_then(|pid| {
                    crate::performance_bench::memory::current_process_tree_rss(
                        pid,
                        session.process_tree.clone(),
                    )
                });
            let throughput = sources.telemetry.throughput.session_stats(&session.id);
            SessionTelemetry {
                id: session.id,
                name: session.name,
                state: session.state,
                provider: session.provider,
                runtime_id: session.runtime_id,
                model: session.model,
                url: session.url,
                pid: session.pid,
                active_requests: session.active_requests,
                uptime_seconds: session.uptime_seconds,
                idle_seconds: session.idle_seconds,
                rss_bytes,
                throughput,
                error: session.error,
            }
        })
        .collect();

    let system = sources.telemetry.system.sample();
    let (throughput, throughput_history) = sources.telemetry.throughput.aggregate(&live_ids);
    let events = sources.telemetry.events.list(None, Some(100));
    let api = api_listener_snapshot(sources);

    DashboardSnapshot {
        timestamp_ms: now_epoch_ms(),
        api,
        system,
        throughput,
        throughput_history,
        sessions,
        events,
    }
}

#[cfg(test)]
pub(crate) fn build_dashboard_snapshot(state: &AppState) -> DashboardSnapshot {
    build_dashboard_snapshot_from(&SnapshotSources::from(state))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_dashboard_snapshot_succeeds_for_idle_app_state() {
        let state = AppState::default();
        state
            .telemetry
            .record_event("info", "app", None, "Telemetry initialized");
        let snapshot = build_dashboard_snapshot(&state);
        assert_eq!(snapshot.sessions.len(), 1);
        assert_eq!(snapshot.sessions[0].id, "default");
        assert_eq!(snapshot.sessions[0].state, "stopped");
        assert_eq!(snapshot.sessions[0].rss_bytes, None);
        assert_eq!(snapshot.events.len(), 1);
        assert_eq!(snapshot.events[0].message, "Telemetry initialized");
    }
}
