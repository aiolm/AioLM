//! Named model session IPC.
use super::server::{
    acquire_launch_operation, ensure_no_active_requests, prepare_launch_for_operation,
    start_on_target, stop_models_for_replacement, stop_session_by_id,
};
use crate::error::AppError;
use crate::{config, server, session, state::AppState};
use std::sync::atomic::Ordering;
use tauri::State;
use uuid::Uuid;

/// Load one session's model bundle, honoring the "stop existing sessions on
/// load" policy (`stop_existing` overrides the persisted default for this
/// call only). `session_id` may be `"default"`/empty to (re)start the
/// legacy single session, an existing tracked id to restart it in place, or
/// a new id (typically a UUID the frontend generates) to start an
/// additional session alongside whatever is already running.
#[tauri::command]
pub(crate) async fn session_start(
    state: State<'_, AppState>,
    session_id: String,
    cfg: config::AppConfig,
    stop_existing: Option<bool>,
    persist: Option<bool>,
    operation_id: Option<String>,
) -> Result<session::SessionStatus, AppError> {
    run_session_start(
        &state,
        session_id,
        cfg,
        stop_existing,
        persist,
        operation_id,
    )
    .await
}

pub(super) async fn run_session_start(
    state: &AppState,
    session_id: String,
    cfg: config::AppConfig,
    stop_existing: Option<bool>,
    persist: Option<bool>,
    operation_id: Option<String>,
) -> Result<session::SessionStatus, AppError> {
    let id = {
        let trimmed = session_id.trim();
        if trimmed.is_empty() {
            Uuid::new_v4().to_string()
        } else {
            trimmed.to_string()
        }
    };
    let pending = state.sessions.begin_pending_start(&id)?;
    let launch_cancel = pending.cancel_flag();
    let serving = operation_id
        .map(|id| state.launch_jobs.begin_launch(id, launch_cancel.clone()))
        .transpose()?;
    let _operation = acquire_launch_operation(state, &launch_cancel).await?;
    if launch_cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled("server start cancelled"));
    }
    let policy = match stop_existing {
        Some(explicit) => explicit,
        None => config::load_result()?.stop_existing_sessions_on_load,
    };
    ensure_no_active_requests(state, &id, policy)?;
    let name = Some(crate::model_names::resolve_display_name(
        cfg.active_model.trim(),
    ))
    .filter(|value| !value.is_empty())
    .unwrap_or_else(|| id.clone());

    let prepared = prepare_launch_for_operation(
        state,
        cfg,
        persist.unwrap_or(id == session::DEFAULT_SESSION_ID),
        &launch_cancel,
        serving
            .as_ref()
            .map(crate::launch_jobs::ServingLaunch::operation_id),
    )
    .await?;
    ensure_no_active_requests(state, &id, policy)?;
    if launch_cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled("server start cancelled"));
    }
    if policy {
        stop_models_for_replacement(state, &id, Some(&launch_cancel)).await?;
    }
    if launch_cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled("server start cancelled"));
    }

    if id == session::DEFAULT_SESSION_ID {
        let target = state.server.clone();
        let err = state.err.clone();
        start_on_target(
            state,
            &id,
            &target,
            &err,
            prepared,
            &launch_cancel,
            serving.as_ref(),
        )
        .await?;
        let (status, teardown) = {
            let mut server = target
                .lock()
                .map_err(|_| "server state lock was poisoned".to_string())?;
            session::build_status(session::DEFAULT_SESSION_ID, "default", &mut server, &err)
        };
        drop(teardown);
        return Ok(status);
    }

    let entry = state.sessions.get_or_create(&id, &name)?;
    *entry
        .name
        .lock()
        .map_err(|_| "session name lock was poisoned".to_string())? = name.clone();
    start_on_target(
        state,
        &id,
        &entry.state,
        &entry.err,
        prepared,
        &launch_cancel,
        serving.as_ref(),
    )
    .await?;
    let (status, teardown) = {
        let mut server = entry
            .state
            .lock()
            .map_err(|_| "server state lock was poisoned".to_string())?;
        session::build_status(&id, &name, &mut server, &entry.err)
    };
    drop(teardown);
    Ok(status)
}

#[tauri::command]
pub(crate) async fn session_stop(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), AppError> {
    let id = session_id.trim();
    let id = if id.is_empty() {
        session::DEFAULT_SESSION_ID
    } else {
        id
    };
    state.sessions.cancel_pending_start(id);
    stop_session_by_id(&state, id).await
}

/// Like `session_stop`, but also forgets a non-default session's tracking
/// entry entirely, freeing its id and port. The default session has no
/// separate "forgotten" state — it always exists as the one legacy slot.
#[tauri::command]
pub(crate) async fn session_unload(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), AppError> {
    let id = session_id.trim();
    let id = if id.is_empty() {
        session::DEFAULT_SESSION_ID
    } else {
        id
    };
    state.sessions.cancel_pending_start(id);
    stop_session_by_id(&state, id).await?;
    if id != session::DEFAULT_SESSION_ID {
        state.sessions.forget(id);
        state.telemetry.remove_session(id);
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn session_list(
    state: State<'_, AppState>,
) -> Result<Vec<session::SessionStatus>, AppError> {
    collect_sessions(&state, session::build_status)
}

#[tauri::command]
pub(crate) fn session_summary_list(
    state: State<'_, AppState>,
) -> Result<Vec<session::SessionSummary>, AppError> {
    collect_sessions(&state, session::build_summary)
}

fn collect_sessions<T>(
    state: &AppState,
    snapshot: impl Fn(
        &str,
        &str,
        &mut server::ServerState,
        &std::sync::Arc<server::ErrBuf>,
    ) -> (T, Option<server::Teardown>),
) -> Result<Vec<T>, AppError> {
    let mut out = Vec::new();
    let (status, teardown) = {
        let mut server = state
            .server
            .lock()
            .map_err(|_| "server state lock was poisoned".to_string())?;
        snapshot(
            session::DEFAULT_SESSION_ID,
            "default",
            &mut server,
            &state.err,
        )
    };
    out.push(status);
    drop(teardown);
    for entry in state.sessions.entries() {
        let name = entry.display_name();
        let (status, teardown) = {
            let mut server = entry
                .state
                .lock()
                .map_err(|_| "server state lock was poisoned".to_string())?;
            snapshot(&entry.id, &name, &mut server, &entry.err)
        };
        out.push(status);
        drop(teardown);
    }
    Ok(out)
}
