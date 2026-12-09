//! Dashboard telemetry, structured event logs, and raw process terminal IPC.
use crate::error::AppError;
use crate::state::AppState;
use crate::telemetry::logs::{TelemetryEvent, TerminalLine};
use crate::telemetry::throughput::InferenceReport;
use crate::telemetry::{self, DashboardSnapshot};
use tauri::State;

const MAX_SESSION_ID_LEN: usize = 128;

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
    tokio::task::spawn_blocking(move || telemetry::build_dashboard_snapshot_from(&sources))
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
    tokio::task::spawn_blocking(move || telemetry::build_dashboard_frame_from(&sources, &cursor))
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

    let is_complete = report.phase == "complete";
    let session_id = report.session_id.clone();
    let source = report.source.clone();
    let pp = report.prompt_tps;
    let tg = report.decode_tps;
    state.telemetry.record_inference(report);

    if is_complete {
        let mut metrics = Vec::new();
        if let Some(pp) = pp.filter(|v| v.is_finite() && *v > 0.0) {
            metrics.push(format!("pp {pp:.1} tok/s"));
        }
        if let Some(tg) = tg.filter(|v| v.is_finite() && *v > 0.0) {
            metrics.push(format!("tg {tg:.1} tok/s"));
        }
        let summary = if metrics.is_empty() {
            format!("{source} generation completed")
        } else {
            format!("{source} generation completed ({})", metrics.join(" · "))
        };
        state
            .telemetry
            .record_event("info", "inference", Some(&session_id), summary);
    }
    Ok(())
}
