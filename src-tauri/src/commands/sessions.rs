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
    // Status views report this session as starting from here on, through the
    // queue wait, validation and the stop of replaced sessions.
    let pending = state.sessions.begin_pending_launch(
        &id,
        session::PendingLaunch::new(&cfg.active_model, operation_id.as_deref()),
    )?;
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

/// Snapshot every session, then describe accepted load requests: a stopped
/// or failed target with one reports starting, and a session whose entry does
/// not exist yet is listed as starting. Requests are read after the targets,
/// so a launch that registers while they are read is still listed.
fn collect_sessions<T: session::PendingLaunchView>(
    state: &AppState,
    snapshot: impl Fn(
        &str,
        &str,
        &mut server::ServerState,
        &std::sync::Arc<server::ErrBuf>,
    ) -> (T, Option<server::Teardown>),
) -> Result<Vec<T>, AppError> {
    let mut out = Vec::new();
    let (status, lifecycle, teardown) = {
        let mut server = state
            .server
            .lock()
            .map_err(|_| "server state lock was poisoned".to_string())?;
        let (status, teardown) = snapshot(
            session::DEFAULT_SESSION_ID,
            "default",
            &mut server,
            &state.err,
        );
        (status, server.lifecycle, teardown)
    };
    out.push((session::DEFAULT_SESSION_ID.to_string(), status, lifecycle));
    drop(teardown);
    for entry in state.sessions.entries() {
        let name = entry.display_name();
        let (status, lifecycle, teardown) = {
            let mut server = entry
                .state
                .lock()
                .map_err(|_| "server state lock was poisoned".to_string())?;
            let (status, teardown) = snapshot(&entry.id, &name, &mut server, &entry.err);
            (status, server.lifecycle, teardown)
        };
        out.push((entry.id.clone(), status, lifecycle));
        drop(teardown);
    }
    let mut pending = state.sessions.pending_launches();
    for (id, status, lifecycle) in &mut out {
        let Some(index) = pending.iter().position(|(pending_id, _)| pending_id == id) else {
            continue;
        };
        let (_, launch) = pending.remove(index);
        if session::shows_pending_launch(*lifecycle) {
            status.show_pending_launch(&launch);
        }
    }
    let mut statuses: Vec<T> = out.into_iter().map(|(_, status, _)| status).collect();
    statuses.extend(
        pending
            .iter()
            .map(|(id, launch)| T::pending_only(id, launch)),
    );
    Ok(statuses)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A ready target needs a live process, or its next status read reaps it.
    fn attach_ready(target: &std::sync::Mutex<server::ServerState>, model: &str) {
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
        let mut state = target.lock().unwrap();
        state.begin_launch();
        state.attach_starting(
            child,
            "http://127.0.0.1:1/v1".into(),
            "synthetic-key".into(),
            model.into(),
            String::new(),
            String::new(),
        );
        state.mark_ready();
    }

    fn summary<'a>(
        listed: &'a [session::SessionSummary],
        id: &str,
    ) -> Option<&'a session::SessionSummary> {
        listed.iter().find(|item| item.id == id)
    }

    #[tokio::test]
    async fn a_new_session_is_listed_as_starting_from_the_moment_its_load_is_accepted() {
        let state = AppState::default();
        let gate = state.operation.lock().await;
        let cfg = config::AppConfig {
            active_model: "models/queued.gguf".into(),
            ..Default::default()
        };
        let start = run_session_start(
            &state,
            "synthetic-new".into(),
            cfg,
            Some(true),
            Some(false),
            None,
        );
        tokio::pin!(start);
        tokio::select! {
            biased;
            result = &mut start => panic!("queued launch finished: {result:?}"),
            _ = std::future::ready(()) => {}
        }

        // No entry exists until the launch is admitted, yet the load is listed.
        assert!(state.sessions.get("synthetic-new").is_none());
        let listed = collect_sessions(&state, session::build_summary).unwrap();
        let queued = summary(&listed, "synthetic-new").expect("accepted load is listed");
        assert_eq!(queued.state, "starting");
        assert_eq!(queued.model.as_deref(), Some("models/queued.gguf"));
        assert_eq!(summary(&listed, "default").unwrap().state, "stopped");
        let detailed = collect_sessions(&state, session::build_status).unwrap();
        assert_eq!(
            detailed
                .iter()
                .find(|item| item.id == "synthetic-new")
                .map(|item| item.state.as_str()),
            Some("starting")
        );

        state.sessions.cancel_pending_start("synthetic-new");
        let listed = collect_sessions(&state, session::build_summary).unwrap();
        assert!(summary(&listed, "synthetic-new").is_none());
        drop(gate);
        assert_eq!(
            start.await.unwrap_err().kind,
            crate::error::ErrorKind::Cancelled
        );
        assert!(
            summary(
                &collect_sessions(&state, session::build_summary).unwrap(),
                "synthetic-new"
            )
            .is_none(),
            "a cancelled load leaves nothing behind"
        );
    }

    #[tokio::test]
    async fn a_failed_session_with_an_accepted_retry_reports_starting_without_the_old_failure() {
        let state = AppState::default();
        let entry = state
            .sessions
            .get_or_create("synthetic-retry", "Synthetic retry")
            .unwrap();
        {
            let mut model = entry.state.lock().unwrap();
            model.lifecycle = server::Lifecycle::Failed;
            model.last_error = Some("synthetic previous failure".into());
        }
        let ready = state
            .sessions
            .get_or_create("synthetic-ready", "Synthetic ready")
            .unwrap();
        attach_ready(&ready.state, "models/current.gguf");
        let retry = state
            .sessions
            .begin_pending_launch(
                "synthetic-retry",
                session::PendingLaunch::new("models/retry.gguf", None),
            )
            .unwrap();
        let replacement = state
            .sessions
            .begin_pending_launch(
                "synthetic-ready",
                session::PendingLaunch::new("models/replacement.gguf", None),
            )
            .unwrap();

        let detailed = collect_sessions(&state, session::build_status).unwrap();
        let retried = detailed
            .iter()
            .find(|item| item.id == "synthetic-retry")
            .unwrap();
        assert_eq!(retried.state, "starting");
        assert_eq!(retried.name, "Synthetic retry");
        assert_eq!(retried.model.as_deref(), Some("models/retry.gguf"));
        assert!(retried.error.is_none());
        let serving = detailed
            .iter()
            .find(|item| item.id == "synthetic-ready")
            .unwrap();
        assert_eq!(serving.state, "running");
        assert_eq!(serving.model.as_deref(), Some("models/current.gguf"));
        assert_eq!(detailed.len(), 3, "a tracked session is never listed twice");

        drop(retry);
        drop(replacement);
        let detailed = collect_sessions(&state, session::build_status).unwrap();
        let failed = detailed
            .iter()
            .find(|item| item.id == "synthetic-retry")
            .unwrap();
        assert_eq!(failed.state, "failed");
        assert!(failed.error.is_some());
        super::super::server::stop_session_by_id(&state, "synthetic-ready")
            .await
            .unwrap();
    }
}
