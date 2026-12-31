//! Live telemetry hub aggregating host CPU/RAM/GPU metrics, per-session RSS
//! & throughput rates, structured event logs, and raw process terminals.
#[cfg(any(target_os = "linux", test))]
mod intel_drm;
pub mod logs;
pub(crate) mod macos_sensors;
pub(crate) mod ram_info;
pub mod requests;
pub mod runtime_queue;
pub mod system;
pub mod throughput;
pub(crate) mod unix_gpu;
pub(crate) mod windows_gpu;

use crate::server::{self, Lifecycle, ServerState};
use crate::session::DEFAULT_SESSION_ID;
use crate::state::AppState;
use logs::{
    now_epoch_ms, EventDelta, EventLogRing, HistoryDelta, StreamCursor, TelemetryEvent,
    TerminalDelta, TerminalLine, TerminalRegistry, MAX_EVENT_LOG_ENTRIES, MAX_TERMINAL_LINES,
};
use requests::{ActiveRequestProgress, InFlightRequestRegistry};
use runtime_queue::{
    strip_v1_suffix, EngineProbeSample, EngineProbeTarget, EngineQueueSampler,
    SessionQueueTelemetry,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use system::{ResourcePoint, SystemSampler, SystemStatus, SystemTelemetry};
use throughput::{
    InferenceReport, ModelThroughputStats, ThroughputPoint, ThroughputStats, ThroughputTracker,
};

/// Events included in a full snapshot or a stream resync by default.
const DEFAULT_STREAM_EVENTS: usize = 100;
/// Terminal lines included in a stream resync by default.
const DEFAULT_STREAM_TERMINAL_LINES: usize = 300;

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
    pub queue: SessionQueueTelemetry,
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
    pub model_throughput: Vec<ModelThroughputStats>,
    pub throughput_history: Vec<ThroughputPoint>,
    pub sessions: Vec<SessionTelemetry>,
    pub events: Vec<TelemetryEvent>,
    #[serde(default)]
    pub active_requests: Vec<ActiveRequestProgress>,
}

/// What a Dashboard stream client already holds. Every cursor is optional; a
/// missing or stale cursor makes that part of the frame a full resync.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DashboardStreamCursor {
    pub resources: Option<StreamCursor>,
    pub throughput: Option<StreamCursor>,
    pub events: Option<StreamCursor>,
    /// Session whose raw terminal to follow; no terminal delta when absent.
    pub terminal_session_id: Option<String>,
    pub terminal: Option<StreamCursor>,
    pub event_limit: Option<usize>,
    pub terminal_limit: Option<usize>,
}

/// One incremental Dashboard update: current readings in full (they are
/// small), but chart history, events and terminal output only as deltas, so a
/// once-per-second refresh no longer re-sends hundreds of unchanged lines.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DashboardStreamFrame {
    pub timestamp_ms: u64,
    pub api: ApiListenerSnapshot,
    pub system: SystemStatus,
    pub resource_history: HistoryDelta<ResourcePoint>,
    pub throughput: ThroughputStats,
    pub model_throughput: Vec<ModelThroughputStats>,
    pub throughput_history: HistoryDelta<ThroughputPoint>,
    pub sessions: Vec<SessionTelemetry>,
    pub events: EventDelta,
    pub terminal: Option<TerminalDelta>,
    #[serde(default)]
    pub active_requests: Vec<ActiveRequestProgress>,
}

#[derive(Default)]
pub struct TelemetryHub {
    pub system: SystemSampler,
    pub throughput: ThroughputTracker,
    pub events: Arc<EventLogRing>,
    pub terminals: TerminalRegistry,
    pub requests: Arc<InFlightRequestRegistry>,
    pub queue_sampler: Arc<EngineQueueSampler>,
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

    /// Process output only fills the terminal. An engine's own request log
    /// cannot tell user requests from AioLM's readiness checks, verification
    /// requests or benchmarks, so completed requests are recorded only where
    /// AioLM relays them: the built-in chat and the API server.
    pub fn terminal_sink(&self, session_id: &str) -> server::TerminalChunkSink {
        let buffer = self.terminals.buffer_for(session_id);
        Arc::new(move |is_stdout, chunk| {
            buffer.push_chunk(is_stdout, chunk);
        })
    }

    /// Records that a running model's engine ended on its own.
    pub fn crash_sink(&self, session_id: &str) -> server::CrashSink {
        let events = self.events.clone();
        let session_id = session_id.to_owned();
        Arc::new(move |reason| {
            events.record(
                "error",
                "session",
                Some(&session_id),
                format!("Model session ended unexpectedly: {reason}"),
            );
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

    /// Attributes the session's later completed requests to `model`.
    pub fn set_session_model(&self, session_id: &str, model: &str) {
        self.throughput.set_session_model(session_id, model);
    }

    /// Starts the Dashboard's inference speed figures over from zero.
    pub fn reset_throughput_stats(&self) {
        self.throughput.reset_stats();
    }

    pub fn reset_session_throughput(&self, session_id: &str) {
        self.throughput.reset_session_live(session_id);
    }

    pub fn remove_session(&self, session_id: &str) {
        self.throughput.remove_session(session_id);
        self.terminals.remove(session_id);
        self.requests.clear_session(session_id);
        self.queue_sampler.remove_session(session_id);
    }
}

struct SessionMetadataSnapshot {
    id: String,
    name: String,
    lifecycle: Lifecycle,
    state: String,
    provider: Option<String>,
    runtime_id: Option<String>,
    model: Option<String>,
    url: Option<String>,
    api_key: String,
    pid: Option<u32>,
    process_tree: Option<crate::procutil::ProcessHandle>,
    active_requests: u32,
    configured_capacity: Option<u32>,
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
    let raw_model = state.loaded_model();
    let model = (!raw_model.is_empty()).then(|| raw_model.to_owned());
    let snapshot = SessionMetadataSnapshot {
        id: id.to_owned(),
        name: name.to_owned(),
        lifecycle: state.lifecycle,
        state: state.lifecycle.as_str().to_owned(),
        provider,
        runtime_id,
        model,
        url: (!state.url.is_empty()).then(|| state.url.clone()),
        api_key: state.api_key.clone(),
        pid,
        process_tree,
        active_requests: state.active_requests,
        configured_capacity: state.configured_capacity,
        uptime_seconds: state.uptime_seconds(),
        idle_seconds: state.idle_seconds(),
        error: state
            .last_error
            .as_ref()
            .map(|error| server::redact_text(error, &state.redaction_secret)),
    };
    (snapshot, teardown)
}

fn apply_pending_launch(
    meta: &mut SessionMetadataSnapshot,
    launch: &crate::session::PendingLaunch,
) {
    let trimmed = launch.model.trim();
    meta.lifecycle = Lifecycle::Starting;
    meta.state = Lifecycle::Starting.as_str().to_owned();
    meta.model = (!trimmed.is_empty()).then(|| trimmed.to_owned());
    meta.provider = None;
    meta.runtime_id = None;
    meta.url = None;
    meta.api_key.clear();
    meta.pid = None;
    meta.process_tree = None;
    meta.active_requests = 0;
    meta.configured_capacity = None;
    meta.uptime_seconds = None;
    meta.idle_seconds = 0;
    meta.error = None;
}

fn pending_session_snapshot(
    id: String,
    launch: crate::session::PendingLaunch,
) -> SessionMetadataSnapshot {
    let name = if launch.name.is_empty() {
        id.clone()
    } else {
        launch.name.clone()
    };
    let trimmed = launch.model.trim();
    let model = (!trimmed.is_empty()).then(|| trimmed.to_owned());
    SessionMetadataSnapshot {
        id,
        name,
        lifecycle: Lifecycle::Starting,
        state: Lifecycle::Starting.as_str().to_owned(),
        provider: None,
        runtime_id: None,
        model,
        url: None,
        api_key: String::new(),
        pid: None,
        process_tree: None,
        active_requests: 0,
        configured_capacity: None,
        uptime_seconds: None,
        idle_seconds: 0,
        error: None,
    }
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
    let gateway = sources.gateway.lock().unwrap_or_else(|e| e.into_inner());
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

/// Reconcile an engine probe sample with AioLM's tracked relay requests for one
/// session without fabricating unknown capacities or queue depths.
fn reconcile_session_queue(
    server_active_requests: u32,
    configured_capacity: Option<u32>,
    probe: Option<&EngineProbeSample>,
    session_requests: &mut [ActiveRequestProgress],
) -> SessionQueueTelemetry {
    let slot_capacity = probe.and_then(|s| s.slot_capacity).or(configured_capacity);
    let client_local_active = u32::try_from(
        session_requests
            .iter()
            .filter(|req| matches!(req.phase.as_str(), "preparing" | "tool"))
            .count(),
    )
    .unwrap_or(u32::MAX);
    let relay_tracked_engine = u32::try_from(
        session_requests
            .iter()
            .filter(|req| !matches!(req.phase.as_str(), "preparing" | "tool"))
            .count(),
    )
    .unwrap_or(u32::MAX);
    let relay_engine_requests = server_active_requests
        .saturating_sub(client_local_active)
        .max(relay_tracked_engine);

    let promote_queued = |reqs: &mut [ActiveRequestProgress], count: u32| {
        if count == 0 {
            return;
        }
        let mut candidates: Vec<usize> = reqs
            .iter()
            .enumerate()
            .filter(|(_, req)| {
                matches!(req.phase.as_str(), "prefill" | "processing")
                    && req.prompt_tokens_processed.is_none()
                    && req.decoded_tokens.unwrap_or(0) == 0
            })
            .map(|(idx, _)| idx)
            .collect();
        // Queue the newest pre-output requests first (FIFO execution order).
        candidates.sort_by(|&a, &b| {
            reqs[b]
                .started_at_ms
                .cmp(&reqs[a].started_at_ms)
                .then_with(|| reqs[b].id.cmp(&reqs[a].id))
        });
        for idx in candidates.into_iter().take(count as usize) {
            reqs[idx].phase = "queued".to_owned();
        }
    };

    if let Some(sample) = probe.filter(|sample| {
        sample.running.is_some() || sample.queued.is_some() || !sample.slots.is_empty()
    }) {
        let engine_running = sample
            .running
            .unwrap_or_else(|| u32::try_from(sample.slots.len()).unwrap_or(u32::MAX));
        let engine_queued = sample.queued;
        let (effective_engine_running, queued) = if let Some(cap) = slot_capacity.filter(|&c| c > 0)
        {
            let eff_running = engine_running.max(relay_engine_requests.min(cap));
            let inferred_overflow = relay_engine_requests.saturating_sub(cap);
            let q = match engine_queued {
                Some(q) => Some(q.max(inferred_overflow)),
                None if inferred_overflow > 0 => Some(inferred_overflow),
                None if eff_running < cap => Some(0),
                None => None,
            };
            (eff_running, q)
        } else {
            let eff_running = engine_running
                .max(relay_engine_requests.saturating_sub(engine_queued.unwrap_or(0)));
            (eff_running, engine_queued)
        };

        promote_queued(session_requests, queued.unwrap_or(0));

        let running = effective_engine_running;

        let mut request_phases: BTreeMap<String, u32> = BTreeMap::new();
        let mut relay_engine_active: usize = 0;
        for req in session_requests.iter() {
            if req.phase == "queued" {
                continue;
            }
            if matches!(req.phase.as_str(), "prefill" | "decoding" | "processing") {
                relay_engine_active = relay_engine_active.saturating_add(1);
            }
            *request_phases.entry(req.phase.clone()).or_insert(0) += 1;
        }
        if sample.slots.len() > relay_engine_active {
            let mut remaining = sample.slots.len() - relay_engine_active;
            for slot in sample.slots.iter().rev() {
                if remaining == 0 {
                    break;
                }
                *request_phases.entry(slot.phase.clone()).or_insert(0) += 1;
                remaining -= 1;
            }
        }

        return SessionQueueTelemetry {
            running,
            queued,
            slot_capacity,
            source: "engine".to_owned(),
            request_phases,
            slots: sample.slots.clone(),
        };
    }

    let (running, queued) = if let Some(cap) = slot_capacity.filter(|&c| c > 0) {
        if relay_engine_requests > cap {
            let overflow = relay_engine_requests.saturating_sub(cap);
            promote_queued(session_requests, overflow);
            (cap, Some(overflow))
        } else {
            (relay_engine_requests, None)
        }
    } else {
        (relay_engine_requests, None)
    };

    let mut request_phases: BTreeMap<String, u32> = BTreeMap::new();
    let mut non_queued_engine = 0u32;
    for req in session_requests.iter() {
        if req.phase == "queued" {
            continue;
        }
        if !matches!(req.phase.as_str(), "preparing" | "tool") {
            non_queued_engine = non_queued_engine.saturating_add(1);
        }
        *request_phases.entry(req.phase.clone()).or_insert(0) += 1;
    }
    if running > non_queued_engine {
        *request_phases.entry("processing".to_owned()).or_insert(0) +=
            running.saturating_sub(non_queued_engine);
    }
    SessionQueueTelemetry {
        running,
        queued,
        slot_capacity,
        source: "relay".to_owned(),
        request_phases,
        slots: Vec::new(),
    }
}

/// Collect loopback engine targets for non-blocking `/slots` and `/metrics`
/// polling. Every ready engine qualifies; what it answers decides what is shown.
pub(crate) fn collect_probe_targets(sources: &SnapshotSources) -> Vec<EngineProbeTarget> {
    let mut targets = Vec::new();
    let push_if_eligible = |targets: &mut Vec<EngineProbeTarget>, id: &str, state: &ServerState| {
        if state.lifecycle != Lifecycle::Ready || state.url.is_empty() {
            return;
        }
        let base_url = strip_v1_suffix(&state.url);
        if base_url.is_empty() {
            return;
        }
        targets.push(EngineProbeTarget {
            session_id: id.to_owned(),
            base_url,
            api_key: state.api_key.clone(),
            active_requests: state.active_requests,
        });
    };

    {
        let server = sources.server.lock().unwrap_or_else(|e| e.into_inner());
        push_if_eligible(&mut targets, DEFAULT_SESSION_ID, &server);
    }
    for entry in sources.sessions.entries() {
        let server = entry.state.lock().unwrap_or_else(|e| e.into_inner());
        push_if_eligible(&mut targets, &entry.id, &server);
    }
    targets
}

/// Capture every session's state and process-tree RSS without holding any
/// `ServerState` lock across OS process-memory queries. Also returns the ids
/// of sessions that are ready to serve (for live throughput sums) and the
/// reconciled in-flight request snapshot.
fn collect_sessions(
    sources: &SnapshotSources,
    probes: &HashMap<String, EngineProbeSample>,
) -> (
    Vec<SessionTelemetry>,
    Vec<String>,
    Vec<ActiveRequestProgress>,
) {
    let mut raw_sessions = Vec::new();
    let (default_meta, default_teardown) = {
        let mut server = sources.server.lock().unwrap_or_else(|e| e.into_inner());
        capture_session_metadata(DEFAULT_SESSION_ID, "default", &mut server, &sources.err)
    };
    drop(default_teardown);
    raw_sessions.push(default_meta);

    for entry in sources.sessions.entries() {
        let name = entry.display_name();
        let (meta, teardown) = {
            let mut server = entry.state.lock().unwrap_or_else(|e| e.into_inner());
            capture_session_metadata(&entry.id, &name, &mut server, &entry.err)
        };
        drop(teardown);
        raw_sessions.push(meta);
    }

    let mut pending = sources.sessions.pending_launches();
    for meta in &mut raw_sessions {
        let Some(index) = pending.iter().position(|(id, _)| id == &meta.id) else {
            continue;
        };
        let (_, launch) = pending.remove(index);
        if crate::session::shows_pending_launch(meta.lifecycle) {
            apply_pending_launch(meta, &launch);
        }
    }
    for (id, launch) in pending {
        raw_sessions.push(pending_session_snapshot(id, launch));
    }

    let live_ids: Vec<String> = raw_sessions
        .iter()
        .filter(|session| session.state == Lifecycle::Ready.as_str())
        .map(|session| session.id.clone())
        .collect();

    let mut requests_by_session: HashMap<String, Vec<ActiveRequestProgress>> = HashMap::new();
    for req in sources.telemetry.requests.snapshot() {
        requests_by_session
            .entry(req.session_id.clone())
            .or_default()
            .push(req);
    }

    let mut reconciled_requests = Vec::new();
    let sessions: Vec<SessionTelemetry> = raw_sessions
        .into_iter()
        .map(|session| {
            let is_ready = session.state == Lifecycle::Ready.as_str();
            let rss_bytes = session
                .pid
                .filter(|_| is_ready || session.state == Lifecycle::Starting.as_str())
                .and_then(|pid| {
                    crate::performance_bench::memory::current_process_tree_rss(
                        pid,
                        session.process_tree.clone(),
                    )
                });
            let model = session
                .model
                .map(|raw| crate::model_names::resolve_display_name(&raw))
                .filter(|name| !name.is_empty());
            if let Some(ref display_name) = model {
                if is_ready {
                    sources
                        .telemetry
                        .throughput
                        .ensure_session_model(&session.id, display_name);
                }
            }
            let throughput = sources.telemetry.throughput.session_stats(&session.id);
            let mut session_reqs = if is_ready {
                requests_by_session.remove(&session.id).unwrap_or_default()
            } else {
                let _ = requests_by_session.remove(&session.id);
                Vec::new()
            };
            let probe = if is_ready {
                probes.get(&session.id)
            } else {
                None
            };
            let queue = reconcile_session_queue(
                if is_ready { session.active_requests } else { 0 },
                if is_ready {
                    session.configured_capacity
                } else {
                    None
                },
                probe,
                &mut session_reqs,
            );
            reconciled_requests.extend(session_reqs);
            SessionTelemetry {
                id: session.id,
                name: session.name,
                state: session.state,
                provider: session.provider,
                runtime_id: session.runtime_id,
                model,
                url: session.url,
                pid: session.pid,
                active_requests: session.active_requests,
                queue,
                uptime_seconds: session.uptime_seconds,
                idle_seconds: session.idle_seconds,
                rss_bytes,
                throughput,
                error: session.error,
            }
        })
        .collect();
    for (_, leftover) in requests_by_session {
        reconciled_requests.extend(leftover);
    }
    reconciled_requests.sort_by(|a, b| {
        a.started_at_ms
            .cmp(&b.started_at_ms)
            .then_with(|| a.id.cmp(&b.id))
    });
    (sessions, live_ids, reconciled_requests)
}

/// Build a complete telemetry snapshot for the Dashboard.
pub(crate) fn build_dashboard_snapshot_from(
    sources: &SnapshotSources,
    probes: &HashMap<String, EngineProbeSample>,
) -> DashboardSnapshot {
    let (sessions, live_ids, active_requests) = collect_sessions(sources, probes);
    let system = sources.telemetry.system.sample();
    let (throughput, model_throughput, throughput_history) =
        sources.telemetry.throughput.aggregate(&live_ids);
    let events = sources
        .telemetry
        .events
        .list(None, Some(DEFAULT_STREAM_EVENTS));
    let api = api_listener_snapshot(sources);

    DashboardSnapshot {
        timestamp_ms: now_epoch_ms(),
        api,
        system,
        throughput,
        model_throughput,
        throughput_history,
        sessions,
        events,
        active_requests,
    }
}

/// Build one incremental Dashboard stream frame relative to `cursor`.
pub(crate) fn build_dashboard_frame_from(
    sources: &SnapshotSources,
    cursor: &DashboardStreamCursor,
    probes: &HashMap<String, EngineProbeSample>,
) -> DashboardStreamFrame {
    let (sessions, live_ids, active_requests) = collect_sessions(sources, probes);
    let (system, resource_history) = sources.telemetry.system.sample_since(cursor.resources);
    let (throughput, model_throughput, throughput_history) = sources
        .telemetry
        .throughput
        .aggregate_since(&live_ids, cursor.throughput);
    let event_limit = cursor
        .event_limit
        .unwrap_or(DEFAULT_STREAM_EVENTS)
        .min(MAX_EVENT_LOG_ENTRIES);
    let events = sources.telemetry.events.delta(cursor.events, event_limit);
    let terminal_limit = cursor
        .terminal_limit
        .unwrap_or(DEFAULT_STREAM_TERMINAL_LINES)
        .min(MAX_TERMINAL_LINES);
    let terminal = cursor.terminal_session_id.as_deref().map(|session_id| {
        sources
            .telemetry
            .terminals
            .delta(session_id, cursor.terminal, terminal_limit)
    });
    let api = api_listener_snapshot(sources);

    DashboardStreamFrame {
        timestamp_ms: now_epoch_ms(),
        api,
        system,
        resource_history,
        throughput,
        model_throughput,
        throughput_history,
        sessions,
        events,
        terminal,
        active_requests,
    }
}

#[cfg(test)]
pub(crate) fn build_dashboard_snapshot(state: &AppState) -> DashboardSnapshot {
    let empty = HashMap::new();
    build_dashboard_snapshot_from(&SnapshotSources::from(state), &empty)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn engine_request_logs_stay_in_the_terminal() {
        let state = AppState::default();
        state
            .err
            .set_terminal_sink(Some(state.telemetry.terminal_sink("default")));
        // llama-server's readiness-probe summary and a Gufo completion line look
        // the same for internal and user requests, so neither becomes an event.
        let lines = [
            "slot print_timing: id  0 | task 0 | prompt eval time = 20.00 ms / 2 tokens (10.00 ms per token, 100.00 tokens per second)",
            "slot print_timing: id  1 | task 8 | n_gen =  160, tg = 62.00 t/s, tg_3s = 64.70 t/s",
            "2026-01-02 03:04:05 [INFO] [http] request=r42 event=completed method=POST path=/v1/chat/completions status=200 duration_ms=120.0 outcome=completed prompt_tokens=16 generated_tokens=8 finish=stop prefill_tps=320.0 decode_tps=64.0",
        ];
        state.err.push(format!("{}\n", lines.join("\n")).as_bytes());
        assert_eq!(
            state.telemetry.terminal_lines("default", None, None).len(),
            3
        );
        assert!(state.telemetry.events.list(None, None).is_empty());
    }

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

    #[test]
    fn dashboard_frame_sends_only_new_events_and_terminal_lines_after_cursor() {
        let state = AppState::default();
        let sources = SnapshotSources::from(&state);
        state
            .telemetry
            .record_event("info", "app", None, "Telemetry initialized");
        state.telemetry.terminal_sink("default")(false, "ggml init\npartial");

        let first = build_dashboard_frame_from(
            &sources,
            &DashboardStreamCursor {
                terminal_session_id: Some("default".into()),
                ..DashboardStreamCursor::default()
            },
            &HashMap::new(),
        );
        assert_eq!(first.sessions.len(), 1);
        assert!(first.resource_history.reset);
        assert!(!first.resource_history.points.is_empty());
        assert!(first.events.reset);
        assert_eq!(first.events.entries.len(), 1);
        let terminal = first.terminal.as_ref().expect("terminal delta");
        assert!(terminal.reset);
        assert_eq!(terminal.lines.len(), 1);
        assert_eq!(terminal.lines[0].text, "ggml init");
        assert_eq!(terminal.pending[0].text, "partial");

        state
            .telemetry
            .record_event("warn", "session", Some("default"), "Second event");
        state.telemetry.terminal_sink("default")(false, " done\n");
        let cursor = DashboardStreamCursor {
            resources: Some(StreamCursor {
                epoch: first.resource_history.epoch,
                seq: first.resource_history.last_seq,
            }),
            throughput: Some(StreamCursor {
                epoch: first.throughput_history.epoch,
                seq: first.throughput_history.last_seq,
            }),
            events: Some(StreamCursor {
                epoch: first.events.epoch,
                seq: first.events.last_seq,
            }),
            terminal_session_id: Some("default".into()),
            terminal: Some(StreamCursor {
                epoch: terminal.epoch,
                seq: terminal.last_seq,
            }),
            ..DashboardStreamCursor::default()
        };
        let second = build_dashboard_frame_from(&sources, &cursor, &HashMap::new());
        assert!(!second.resource_history.reset);
        assert!(!second.throughput_history.reset);
        assert!(!second.events.reset);
        assert_eq!(second.events.entries.len(), 1);
        assert_eq!(second.events.entries[0].message, "Second event");
        let terminal = second.terminal.expect("terminal delta");
        assert!(!terminal.reset);
        assert_eq!(terminal.lines.len(), 1);
        assert_eq!(terminal.lines[0].text, "partial done");
        assert!(terminal.pending.is_empty());

        // No terminal is streamed unless a session is requested.
        let without_terminal = build_dashboard_frame_from(
            &sources,
            &DashboardStreamCursor::default(),
            &HashMap::new(),
        );
        assert!(without_terminal.terminal.is_none());
    }

    #[test]
    fn collect_sessions_reflects_pending_launches_without_disrupting_ready_targets() {
        let state = AppState::default();
        {
            let mut default = state.server.lock().unwrap();
            default.lifecycle = Lifecycle::Failed;
            default.model = "models/stale.gguf".into();
            default.url = "http://127.0.0.1:9999/v1".into();
            default.last_error = Some("previous crash".into());
            default.execution = Some(crate::config::AppConfig::default());
        }
        let default_lease = state
            .sessions
            .begin_pending_launch(
                DEFAULT_SESSION_ID,
                crate::session::PendingLaunch::new("models/next.gguf", Some("op-default")),
            )
            .unwrap();
        let named_lease = state
            .sessions
            .begin_pending_launch(
                "brand-new",
                crate::session::PendingLaunch::new("models/queued.gguf", Some("op-named")),
            )
            .unwrap();

        let snapshot = build_dashboard_snapshot(&state);
        let default_row = snapshot
            .sessions
            .iter()
            .find(|s| s.id == DEFAULT_SESSION_ID)
            .expect("default session");
        assert_eq!(default_row.state, "starting");
        assert_eq!(default_row.model.as_deref(), Some("next.gguf"));
        assert!(default_row.url.is_none());
        assert!(default_row.error.is_none());
        assert!(default_row.provider.is_none());
        assert!(default_row.runtime_id.is_none());

        let named_row = snapshot
            .sessions
            .iter()
            .find(|s| s.id == "brand-new")
            .expect("brand-new pending session");
        assert_eq!(named_row.state, "starting");
        assert_eq!(named_row.model.as_deref(), Some("queued.gguf"));

        drop(default_lease);
        drop(named_lease);

        let child = if cfg!(windows) {
            std::process::Command::new("cmd")
                .args(["/C", "ping -n 30 127.0.0.1 >NUL"])
                .spawn()
                .unwrap()
        } else {
            std::process::Command::new("sh")
                .args(["-c", "sleep 30"])
                .spawn()
                .unwrap()
        };
        {
            let mut default = state.server.lock().unwrap();
            default.begin_launch();
            default.attach_starting(
                child,
                "http://127.0.0.1:1/v1".into(),
                "secret".into(),
                "models/serving.gguf".into(),
                String::new(),
                String::new(),
            );
            default.mark_ready();
        }
        let replacement_lease = state
            .sessions
            .begin_pending_launch(
                DEFAULT_SESSION_ID,
                crate::session::PendingLaunch::new("models/replacement.gguf", Some("op-replace")),
            )
            .unwrap();
        let ready_snapshot = build_dashboard_snapshot(&state);
        let default_ready = ready_snapshot
            .sessions
            .iter()
            .find(|s| s.id == DEFAULT_SESSION_ID)
            .unwrap();
        assert_eq!(default_ready.state, "running");
        assert_eq!(default_ready.model.as_deref(), Some("serving.gguf"));
        drop(replacement_lease);
        let teardown = {
            let mut default = state.server.lock().unwrap();
            default.lifecycle = Lifecycle::Stopped;
            default.take_child()
        };
        drop(teardown);
    }

    #[test]
    fn dashboard_snapshot_resolves_execution_artifact_over_runtime_alias() {
        let state = AppState::default();
        let revision = "c".repeat(40);
        let snapshot_dir = format!("/lib/hf/org/NonGguf-Model/snapshots/{revision}");
        let spawn_idle_child = || {
            if cfg!(windows) {
                std::process::Command::new("cmd")
                    .args(["/C", "ping -n 30 127.0.0.1 >NUL"])
                    .spawn()
                    .unwrap()
            } else {
                std::process::Command::new("sh")
                    .args(["-c", "sleep 30"])
                    .spawn()
                    .unwrap()
            }
        };
        {
            let mut default = state.server.lock().unwrap();
            default.begin_launch();
            default.attach_starting(
                spawn_idle_child(),
                "http://127.0.0.1:1/v1".into(),
                "secret".into(),
                "served-default-alias".into(),
                String::new(),
                String::new(),
            );
            default.mark_ready();
            default.execution = Some(crate::config::AppConfig {
                active_model: r"C:\models\Inkling-2-Mini-UD-Q4_K_XL.gguf".into(),
                ..Default::default()
            });
        }
        let safetensors = state
            .sessions
            .get_or_create("safetensors-session", "safetensors-session")
            .unwrap();
        {
            let mut server = safetensors.state.lock().unwrap();
            server.begin_launch();
            server.attach_starting(
                spawn_idle_child(),
                "http://127.0.0.1:2/v1".into(),
                "secret".into(),
                "served-safetensors-alias".into(),
                String::new(),
                String::new(),
            );
            server.mark_ready();
            server.execution = Some(crate::config::AppConfig {
                active_model: r"C:\models\model-00001-of-00002.safetensors".into(),
                ..Default::default()
            });
        }
        let hf_snap = state
            .sessions
            .get_or_create("snapshot-session", "snapshot-session")
            .unwrap();
        {
            let mut server = hf_snap.state.lock().unwrap();
            server.begin_launch();
            server.attach_starting(
                spawn_idle_child(),
                "http://127.0.0.1:3/v1".into(),
                "secret".into(),
                "served-snapshot-alias".into(),
                String::new(),
                String::new(),
            );
            server.mark_ready();
            server.execution = Some(crate::config::AppConfig {
                active_model: snapshot_dir,
                ..Default::default()
            });
        }

        let snapshot = build_dashboard_snapshot(&state);
        let default_row = snapshot
            .sessions
            .iter()
            .find(|s| s.id == DEFAULT_SESSION_ID)
            .unwrap();
        assert_eq!(
            default_row.model.as_deref(),
            Some("Inkling-2-Mini-UD-Q4_K_XL.gguf")
        );
        let safe_row = snapshot
            .sessions
            .iter()
            .find(|s| s.id == "safetensors-session")
            .unwrap();
        assert_eq!(safe_row.model.as_deref(), Some("model.safetensors"));
        let snap_row = snapshot
            .sessions
            .iter()
            .find(|s| s.id == "snapshot-session")
            .unwrap();
        assert_eq!(snap_row.model.as_deref(), Some("NonGguf-Model"));

        for target in [&state.server, &safetensors.state, &hf_snap.state] {
            let teardown = {
                let mut server = target.lock().unwrap();
                server.lifecycle = Lifecycle::Stopped;
                server.take_child()
            };
            drop(teardown);
        }
    }

    #[test]
    fn crashed_session_keeps_the_model_name_its_speeds_were_recorded_under() {
        let state = AppState::default();
        let child = if cfg!(windows) {
            std::process::Command::new("cmd")
                .args(["/C", "exit 1"])
                .spawn()
                .unwrap()
        } else {
            std::process::Command::new("sh")
                .args(["-c", "exit 1"])
                .spawn()
                .unwrap()
        };
        state
            .telemetry
            .set_session_model(DEFAULT_SESSION_ID, "synthetic.gguf");
        {
            let mut server = state.server.lock().unwrap();
            server.begin_launch();
            // Readiness replaced the launched path with the id the engine reports.
            server.attach_starting(
                child,
                "http://127.0.0.1:1/v1".into(),
                "secret".into(),
                "synthetic".into(),
                String::new(),
                String::new(),
            );
            server.mark_ready();
            server.execution = Some(crate::config::AppConfig {
                active_model: "models/synthetic.gguf".into(),
                ..Default::default()
            });
        }
        state.telemetry.record_inference(InferenceReport {
            session_id: DEFAULT_SESSION_ID.into(),
            source: "chat".into(),
            phase: "complete".into(),
            prompt_tps: Some(100.0),
            decode_tps: Some(20.0),
            prompt_tokens: Some(10),
            decode_tokens: Some(20),
            ttft_ms: Some(100.0),
            context_tokens: None,
        });

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let snapshot = loop {
            let snapshot = build_dashboard_snapshot(&state);
            if snapshot.sessions[0].state == "crashed" {
                break snapshot;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "exit was never noticed"
            );
            std::thread::sleep(std::time::Duration::from_millis(50));
        };
        assert_eq!(
            snapshot.sessions[0].model.as_deref(),
            Some("synthetic.gguf")
        );
        assert_eq!(snapshot.model_throughput.len(), 1);
        assert_eq!(snapshot.model_throughput[0].model, "synthetic.gguf");
        assert_eq!(
            state.server.lock().unwrap().loaded_model(),
            "models/synthetic.gguf"
        );
    }

    #[test]
    fn cancel_launch_clears_engine_execution_and_model_from_dashboard_snapshot() {
        let state = AppState::default();
        {
            let mut default = state.server.lock().unwrap();
            default.lifecycle = Lifecycle::Ready;
            default.model = "models/synthetic.gguf".into();
            default.execution = Some(crate::config::AppConfig {
                active_model: "models/synthetic.gguf".into(),
                active_backend: "vulkan".into(),
                active_build: "b12987".into(),
                ..Default::default()
            });
            let mut engine = crate::providers::protocol::EngineInfo::llama(
                "models/synthetic.gguf",
                crate::providers::artifacts::Modalities::text_only(),
            );
            engine.runtime_id = "vulkan:b12987".into();
            default.engine = Some(engine);
        }
        {
            let mut default = state.server.lock().unwrap();
            default.model.clear();
            default.cancel_launch();
        }
        let snapshot = build_dashboard_snapshot(&state);
        let default_row = snapshot
            .sessions
            .iter()
            .find(|s| s.id == DEFAULT_SESSION_ID)
            .expect("default session");
        assert_eq!(default_row.state, "stopped");
        assert!(default_row.model.is_none());
        assert!(default_row.provider.is_none());
        assert!(default_row.runtime_id.is_none());
    }

    #[test]
    fn reconcile_session_queue_handles_engine_metrics_slots_and_relay_fallback() {
        let mut reqs = vec![
            ActiveRequestProgress {
                id: "r1".into(),
                session_id: "default".into(),
                model: Some("m".into()),
                source: "api".into(),
                endpoint: "/v1/chat/completions".into(),
                phase: "decoding".into(),
                started_at_ms: 100,
                elapsed_ms: 500,
                prompt_tokens_processed: Some(128),
                prompt_tokens_total: Some(128),
                prompt_tokens_cached: None,
                decoded_tokens: Some(10),
                max_tokens: None,
                live_tps: Some(40.0),
            },
            ActiveRequestProgress {
                id: "r2".into(),
                session_id: "default".into(),
                model: Some("m".into()),
                source: "api".into(),
                endpoint: "/v1/chat/completions".into(),
                phase: "prefill".into(),
                started_at_ms: 200,
                elapsed_ms: 400,
                prompt_tokens_processed: None,
                prompt_tokens_total: None,
                prompt_tokens_cached: None,
                decoded_tokens: None,
                max_tokens: None,
                live_tps: None,
            },
            ActiveRequestProgress {
                id: "r3".into(),
                session_id: "default".into(),
                model: Some("m".into()),
                source: "chat".into(),
                endpoint: "chat".into(),
                phase: "prefill".into(),
                started_at_ms: 300,
                elapsed_ms: 300,
                prompt_tokens_processed: None,
                prompt_tokens_total: None,
                prompt_tokens_cached: None,
                decoded_tokens: None,
                max_tokens: None,
                live_tps: None,
            },
        ];
        let llama_probe = EngineProbeSample {
            running: Some(2),
            queued: Some(1),
            slot_capacity: Some(2),
            slots: vec![
                runtime_queue::SlotProgress {
                    slot_id: 0,
                    task_id: Some(1),
                    phase: "decoding".into(),
                    ..runtime_queue::SlotProgress::default()
                },
                runtime_queue::SlotProgress {
                    slot_id: 1,
                    task_id: Some(2),
                    phase: "prefill".into(),
                    ..runtime_queue::SlotProgress::default()
                },
            ],
        };
        let queue = reconcile_session_queue(3, Some(2), Some(&llama_probe), &mut reqs);
        assert_eq!(queue.source, "engine");
        assert_eq!(queue.running, 2);
        assert_eq!(queue.queued, Some(1));
        assert_eq!(queue.slot_capacity, Some(2));
        assert_eq!(reqs[0].phase, "decoding");
        assert_eq!(reqs[1].phase, "prefill");
        assert_eq!(reqs[2].phase, "queued");
        assert_eq!(queue.request_phases.get("decoding").copied(), Some(1));
        assert_eq!(queue.request_phases.get("prefill").copied(), Some(1));
        assert_eq!(queue.request_phases.get("queued"), None);

        // Without metrics (slots only, full capacity, extra active request) -> infers queued diff.
        let slots_only = EngineProbeSample {
            running: Some(1),
            queued: None,
            slot_capacity: Some(1),
            slots: vec![runtime_queue::SlotProgress {
                slot_id: 0,
                phase: "decoding".into(),
                ..runtime_queue::SlotProgress::default()
            }],
        };
        let mut single = vec![reqs[0].clone()];
        let queue_slots = reconcile_session_queue(3, None, Some(&slots_only), &mut single);
        assert_eq!(queue_slots.queued, Some(2));

        // Relay fallback never fabricates queued = 0.
        let mut relay_reqs = vec![reqs[0].clone()];
        let relay = reconcile_session_queue(2, Some(4), None, &mut relay_reqs);
        assert_eq!(relay.source, "relay");
        assert_eq!(relay.running, 2);
        assert_eq!(relay.queued, None);
        assert_eq!(relay.slot_capacity, Some(4));
        assert_eq!(relay.request_phases.get("decoding").copied(), Some(1));
        assert_eq!(relay.request_phases.get("processing").copied(), Some(1));
    }

    #[test]
    fn reconcile_session_queue_keeps_local_phases_running_and_not_queued() {
        let idle_probe = EngineProbeSample {
            running: Some(0),
            queued: Some(0),
            slot_capacity: Some(4),
            slots: Vec::new(),
        };
        let mut local_reqs = vec![
            ActiveRequestProgress {
                id: "local-prep".into(),
                session_id: "default".into(),
                model: Some("m".into()),
                source: "chat".into(),
                endpoint: "chat".into(),
                phase: "preparing".into(),
                started_at_ms: 100,
                elapsed_ms: 50,
                prompt_tokens_processed: None,
                prompt_tokens_total: None,
                prompt_tokens_cached: None,
                decoded_tokens: None,
                max_tokens: None,
                live_tps: None,
            },
            ActiveRequestProgress {
                id: "local-tool".into(),
                session_id: "default".into(),
                model: Some("m".into()),
                source: "chat".into(),
                endpoint: "chat".into(),
                phase: "tool".into(),
                started_at_ms: 200,
                elapsed_ms: 40,
                prompt_tokens_processed: None,
                prompt_tokens_total: None,
                prompt_tokens_cached: None,
                decoded_tokens: None,
                max_tokens: None,
                live_tps: None,
            },
        ];
        let queue_idle = reconcile_session_queue(2, Some(4), Some(&idle_probe), &mut local_reqs);
        assert_eq!(queue_idle.running, 0);
        assert_eq!(local_reqs[0].phase, "preparing");
        assert_eq!(local_reqs[1].phase, "tool");
        assert_eq!(queue_idle.request_phases.get("preparing").copied(), Some(1));
        assert_eq!(queue_idle.request_phases.get("tool").copied(), Some(1));

        let busy_probe = EngineProbeSample {
            running: Some(1),
            queued: Some(1),
            slot_capacity: Some(1),
            slots: vec![runtime_queue::SlotProgress {
                slot_id: 0,
                phase: "decoding".into(),
                ..runtime_queue::SlotProgress::default()
            }],
        };
        let mut mixed_reqs = vec![
            ActiveRequestProgress {
                id: "prefill-req".into(),
                session_id: "default".into(),
                model: Some("m".into()),
                source: "api".into(),
                endpoint: "/v1/chat/completions".into(),
                phase: "prefill".into(),
                started_at_ms: 150,
                elapsed_ms: 200,
                prompt_tokens_processed: None,
                prompt_tokens_total: None,
                prompt_tokens_cached: None,
                decoded_tokens: None,
                max_tokens: None,
                live_tps: None,
            },
            ActiveRequestProgress {
                id: "newer-prep".into(),
                session_id: "default".into(),
                model: Some("m".into()),
                source: "chat".into(),
                endpoint: "chat".into(),
                phase: "preparing".into(),
                started_at_ms: 300,
                elapsed_ms: 10,
                prompt_tokens_processed: None,
                prompt_tokens_total: None,
                prompt_tokens_cached: None,
                decoded_tokens: None,
                max_tokens: None,
                live_tps: None,
            },
        ];
        let queue_mixed = reconcile_session_queue(2, Some(1), Some(&busy_probe), &mut mixed_reqs);
        // Engine running stays strictly at engine slot occupancy (never 2/1 from client-local work).
        assert_eq!(queue_mixed.running, 1);
        assert_eq!(queue_mixed.queued, Some(1));
        assert_eq!(mixed_reqs[0].phase, "queued");
        assert_eq!(mixed_reqs[1].phase, "preparing");
        assert_eq!(
            queue_mixed.request_phases.get("preparing").copied(),
            Some(1)
        );
    }

    #[test]
    fn reconcile_session_queue_infers_overflow_from_capacity_only_and_stale_idle_probe() {
        let make_prefill = |id: &str, started_at_ms: u64| ActiveRequestProgress {
            id: id.into(),
            session_id: "default".into(),
            model: Some("m".into()),
            source: "api".into(),
            endpoint: "/v1/chat/completions".into(),
            phase: "prefill".into(),
            started_at_ms,
            elapsed_ms: 100,
            prompt_tokens_processed: None,
            prompt_tokens_total: None,
            prompt_tokens_cached: None,
            decoded_tokens: None,
            max_tokens: None,
            live_tps: None,
        };

        // Capacity-only fallback sample with 3 active requests -> 1 running, 2 queued.
        let cap_only = EngineProbeSample {
            running: None,
            queued: None,
            slot_capacity: Some(1),
            slots: Vec::new(),
        };
        let mut reqs = vec![
            make_prefill("r1", 100),
            make_prefill("r2", 200),
            make_prefill("r3", 300),
        ];
        let cap_queue = reconcile_session_queue(3, None, Some(&cap_only), &mut reqs);
        assert_eq!(cap_queue.source, "relay");
        assert_eq!(cap_queue.running, 1);
        assert_eq!(cap_queue.queued, Some(2));
        assert_eq!(cap_queue.slot_capacity, Some(1));
        assert_eq!(reqs[0].phase, "prefill");
        assert_eq!(reqs[1].phase, "queued");
        assert_eq!(reqs[2].phase, "queued");

        // Stale idle engine sample with 5 active requests and capacity 2 -> 2 running, 3 queued.
        let stale_idle = EngineProbeSample {
            running: Some(0),
            queued: Some(0),
            slot_capacity: Some(2),
            slots: Vec::new(),
        };
        let mut burst = vec![
            make_prefill("b1", 100),
            make_prefill("b2", 200),
            make_prefill("b3", 300),
            make_prefill("b4", 400),
            make_prefill("b5", 500),
        ];
        let burst_queue = reconcile_session_queue(5, Some(2), Some(&stale_idle), &mut burst);
        assert_eq!(burst_queue.source, "engine");
        assert_eq!(burst_queue.running, 2);
        assert_eq!(burst_queue.queued, Some(3));
        assert_eq!(burst.iter().filter(|r| r.phase == "queued").count(), 3);
    }
}
