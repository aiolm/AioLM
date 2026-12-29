//! Dashboard telemetry, structured event logs, and raw process terminal IPC.
use crate::error::AppError;
use crate::state::AppState;
use crate::telemetry::logs::{inference_event_details, TelemetryEvent, TerminalLine};
use crate::telemetry::requests::{NewRequest, RequestUpdate};
use crate::telemetry::throughput::{InferenceObservation, InferenceReport};
use crate::telemetry::{self, DashboardSnapshot};
use tauri::State;

const MAX_SESSION_ID_LEN: usize = 128;
const MAX_REQUEST_ID_LEN: usize = 128;

fn validate_request_id(request_id: &str) -> Result<String, AppError> {
    let trimmed = request_id.trim();
    if trimmed.is_empty() {
        return Err(AppError::validation("request id is required"));
    }
    if trimmed.len() > MAX_REQUEST_ID_LEN {
        return Err(AppError::validation("request id is too long"));
    }
    Ok(trimmed.to_owned())
}

fn validate_request_phase(phase: &str) -> Result<String, AppError> {
    match phase {
        "queued" | "preparing" | "prefill" | "decoding" | "tool" | "processing" => {
            Ok(phase.to_owned())
        }
        _ => Err(AppError::validation("invalid telemetry request phase")),
    }
}

fn validate_session_id(session_id: &str) -> Result<String, AppError> {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return Ok("default".to_owned());
    }
    if trimmed.len() > MAX_SESSION_ID_LEN {
        return Err(AppError::validation("session id is too long"));
    }
    Ok(trimmed.to_owned())
}

#[tauri::command]
pub(crate) async fn dashboard_snapshot(
    state: State<'_, AppState>,
) -> Result<DashboardSnapshot, AppError> {
    let sources = telemetry::SnapshotSources::from(state.inner());
    let targets = telemetry::collect_probe_targets(&sources);
    let sampler = state.telemetry.queue_sampler.clone();
    let probe_fut = async move { sampler.sample_sessions(&targets).await };
    let probes = probe_fut.await;
    tokio::task::spawn_blocking(move || telemetry::build_dashboard_snapshot_from(&sources, &probes))
        .await
        .map_err(|error| AppError::internal(format!("telemetry snapshot task failed: {error}")))
}

/// Incremental Dashboard update: current readings plus only the chart points,
/// events and terminal lines recorded after the client's cursors.
#[tauri::command]
pub(crate) async fn dashboard_stream(
    state: State<'_, AppState>,
    cursor: Option<telemetry::DashboardStreamCursor>,
) -> Result<telemetry::DashboardStreamFrame, AppError> {
    let mut cursor = cursor.unwrap_or_default();
    if let Some(session_id) = cursor.terminal_session_id.as_deref() {
        cursor.terminal_session_id = Some(validate_session_id(session_id)?);
    }
    let sources = telemetry::SnapshotSources::from(state.inner());
    let targets = telemetry::collect_probe_targets(&sources);
    let sampler = state.telemetry.queue_sampler.clone();
    let probes = sampler.sample_sessions(&targets).await;
    tokio::task::spawn_blocking(move || {
        telemetry::build_dashboard_frame_from(&sources, &cursor, &probes)
    })
    .await
    .map_err(|error| AppError::internal(format!("telemetry stream task failed: {error}")))
}

#[tauri::command]
pub(crate) fn telemetry_events(
    state: State<'_, AppState>,
    since_seq: Option<u64>,
    limit: Option<usize>,
) -> Result<Vec<TelemetryEvent>, AppError> {
    Ok(state.telemetry.events.list(since_seq, limit))
}

#[tauri::command]
pub(crate) fn telemetry_clear_events(state: State<'_, AppState>) -> Result<(), AppError> {
    state.telemetry.events.clear();
    Ok(())
}

/// Clears the overall and per-model inference speed averages, counters and history.
#[tauri::command]
pub(crate) fn telemetry_reset_throughput(state: State<'_, AppState>) -> Result<(), AppError> {
    state.telemetry.reset_throughput_stats();
    Ok(())
}

#[tauri::command]
pub(crate) fn telemetry_terminal_lines(
    state: State<'_, AppState>,
    session_id: String,
    since_seq: Option<u64>,
    limit: Option<usize>,
) -> Result<Vec<TerminalLine>, AppError> {
    let session_id = validate_session_id(&session_id)?;
    Ok(state
        .telemetry
        .terminal_lines(&session_id, since_seq, limit))
}

#[tauri::command]
pub(crate) fn telemetry_clear_terminal(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), AppError> {
    let session_id = validate_session_id(&session_id)?;
    state.telemetry.clear_terminal(&session_id);
    Ok(())
}

#[tauri::command]
pub(crate) fn telemetry_record_inference(
    state: State<'_, AppState>,
    mut report: InferenceReport,
    observation: Option<InferenceObservation>,
) -> Result<(), AppError> {
    report.session_id = validate_session_id(&report.session_id)?;
    if !matches!(report.source.as_str(), "chat" | "api") {
        report.source = "chat".to_owned();
    }
    if !matches!(report.phase.as_str(), "live" | "complete") {
        return Err(AppError::validation(
            "telemetry inference phase must be 'live' or 'complete'",
        ));
    }

    if report.phase == "complete" {
        let observed = observation.unwrap_or_default();
        let details = inference_event_details(&report, observed, true);
        state.telemetry.events.record_with_inference_rates(
            "info",
            "inference",
            Some(&report.session_id),
            format!(
                "{} generation completed · {}",
                report.source, details.message
            ),
            details.inference_rates,
        );
    }
    state.telemetry.record_inference(report);
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) fn telemetry_request_start(
    state: State<'_, AppState>,
    request_id: String,
    session_id: String,
    source: Option<String>,
    endpoint: Option<String>,
    model: Option<String>,
    phase: Option<String>,
    max_tokens: Option<u64>,
) -> Result<(), AppError> {
    let id = validate_request_id(&request_id)?;
    let session_id = validate_session_id(&session_id)?;
    let source = match source.as_deref() {
        Some("title") => "title",
        Some("compact") => "compact",
        _ => "chat",
    }
    .to_owned();
    let endpoint = endpoint
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| source.clone());
    let phase = validate_request_phase(phase.as_deref().unwrap_or("preparing"))?;
    state.telemetry.requests.register(NewRequest {
        id,
        session_id,
        model: model.map(|m| crate::model_names::resolve_display_name(m.trim())),
        source,
        endpoint,
        phase,
        max_tokens,
    });
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) fn telemetry_request_update(
    state: State<'_, AppState>,
    request_id: String,
    phase: Option<String>,
    prompt_tokens_processed: Option<u64>,
    prompt_tokens_total: Option<u64>,
    prompt_tokens_cached: Option<u64>,
    decoded_tokens: Option<u64>,
    live_tps: Option<f64>,
) -> Result<(), AppError> {
    let id = validate_request_id(&request_id)?;
    let phase = match phase {
        Some(value) => Some(validate_request_phase(&value)?),
        None => None,
    };
    state.telemetry.requests.update(
        &id,
        RequestUpdate {
            phase,
            prompt_tokens_processed,
            prompt_tokens_total,
            prompt_tokens_cached,
            decoded_tokens,
            max_tokens: None,
            live_tps,
        },
    );
    Ok(())
}

#[tauri::command]
pub(crate) fn telemetry_request_end(
    state: State<'_, AppState>,
    request_id: String,
) -> Result<(), AppError> {
    let id = validate_request_id(&request_id)?;
    state.telemetry.requests.finish(&id);
    Ok(())
}
