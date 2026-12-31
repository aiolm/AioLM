//! Model process IPC, shared session lifecycle operations and idle tracking.
use crate::error::AppError;
use crate::launch_jobs::ServingLaunch;
use crate::launch_validation::{validate_launch_detailed, validate_start_config, ValidatedLaunch};
use crate::{config, gpu, server, session, state::AppState, tuning_defaults};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::Duration;
use tauri::{Manager, State};
use uuid::Uuid;

pub(crate) struct PreparedLaunch {
    pub cfg: config::AppConfig,
    pub(crate) gpu: gpu::ResolvedGpu,
    capabilities: Option<crate::runtime::RuntimeCapabilities>,
}

/// A dropped readiness future must not leave a model loading on a session.
/// Generation checks keep an older future from stopping its replacement.
struct LaunchGuard {
    target: Arc<Mutex<server::ServerState>>,
    generation: u64,
}

impl Drop for LaunchGuard {
    fn drop(&mut self) {
        let teardown = {
            let mut model = self.target.lock().unwrap_or_else(|e| e.into_inner());
            if model.is_current_launch(self.generation)
                && model.lifecycle == server::Lifecycle::Starting
            {
                let teardown = model.take_child();
                model.cancel_launch();
                model.url.clear();
                model.api_key.clear();
                model.redaction_secret.clear();
                model.model.clear();
                model.mmproj.clear();
                model.draft_model.clear();
                teardown
            } else {
                None
            }
        };
        drop(teardown);
    }
}

fn take_matching_handoff(
    state: &AppState,
    operation_id: Option<&str>,
    cfg: &mut config::AppConfig,
) -> Result<Option<ValidatedLaunch>, AppError> {
    let Some(id) = operation_id else {
        return Ok(None);
    };
    let Some(handoff) = state.launch_jobs.take_handoff(id) else {
        return Ok(None);
    };
    // The target was stopped after its preflight finished. That stop covered
    // this launch, which the status views already stopped reporting.
    if handoff
        .lease
        .as_ref()
        .is_some_and(crate::session::PendingStartGuard::is_cancelled)
    {
        return Err(AppError::cancelled("server start cancelled"));
    }
    cfg.normalize();
    if config::execution::snapshot(cfg) != handoff.execution {
        return Ok(None);
    }
    validate_start_config(cfg)?;
    crate::legacy_verification::check_launch(
        cfg,
        &handoff.gpu,
        handoff.capabilities.as_ref(),
        None,
    )?;
    Ok(Some(ValidatedLaunch {
        gpu: handoff.gpu,
        capabilities: handoff.capabilities,
    }))
}

/// Complete validation and optional persistence before stopping any session.
#[cfg_attr(not(test), allow(dead_code))]
pub(super) async fn prepare_launch(
    state: &AppState,
    cfg: config::AppConfig,
    persist: bool,
    launch_cancel: &Arc<AtomicBool>,
) -> Result<PreparedLaunch, AppError> {
    prepare_launch_for_operation(state, cfg, persist, launch_cancel, None).await
}

pub(crate) async fn prepare_launch_for_operation(
    state: &AppState,
    mut cfg: config::AppConfig,
    persist: bool,
    launch_cancel: &Arc<AtomicBool>,
    operation_id: Option<&str>,
) -> Result<PreparedLaunch, AppError> {
    ensure_launch_allowed(state, launch_cancel, &cfg)?;
    // Probes and dependency repair stop with their own cancellation messages.
    // Normalize a failed owned launch before post-success admission checks;
    // unrelated busy/exit state must not turn its cancellation into an alert.
    let validated = match take_matching_handoff(state, operation_id, &mut cfg) {
        Ok(Some(validated)) => validated,
        Ok(None) => validate_launch_detailed(&mut cfg, Some(launch_cancel), true)
            .await
            .map_err(|error| {
                if launch_cancel.load(Ordering::Acquire) {
                    AppError::cancelled("server start cancelled")
                } else {
                    error
                }
            })?,
        Err(error) => {
            return Err(if launch_cancel.load(Ordering::Acquire) {
                AppError::cancelled("server start cancelled")
            } else {
                error
            });
        }
    };
    ensure_launch_allowed(state, launch_cancel, &cfg)?;
    if persist {
        let config_write = state.lock_config().await?;
        ensure_launch_allowed(state, launch_cancel, &cfg)?;
        let latest = config::load_result_locked(config_write.file_lock_ref())?;
        cfg = config::save(
            &config::execution::merge_launch(&latest, &cfg).map_err(AppError::validation)?,
        )?;
    }
    Ok(PreparedLaunch {
        cfg,
        gpu: validated.gpu,
        capabilities: validated.capabilities,
    })
}

/// Refuse a launch of `cfg` while the runtime it reads is being installed in
/// place or removed. Runtime work on other runtimes, a download of another
/// build or an export never holds a load back.
fn ensure_launch_allowed(
    state: &AppState,
    launch_cancel: &AtomicBool,
    cfg: &config::AppConfig,
) -> Result<(), AppError> {
    if state.runtime_write_conflicts(&super::runtimes::launch_runtime_scope(cfg)) {
        return Err(AppError::busy(
            "the runtime this model uses is being installed or removed; wait for it to finish",
        ));
    }
    if state.exiting.load(Ordering::Acquire) {
        return Err(AppError::cancelled("application is exiting"));
    }
    if launch_cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled("server start cancelled"));
    }
    Ok(())
}

/// Reject launches, preflights and benchmarks whose target weights, sidecars,
/// or non-Llama companions are currently being updated or deleted. Loads
/// register their request first and check here after, while updates and
/// deletions claim their files first and check loads after, so of a load and a
/// conflicting change that overlap, at least one sees the other and refuses.
pub(super) fn ensure_model_files_available(
    state: &AppState,
    cfg: &config::AppConfig,
) -> Result<(), AppError> {
    let paths = super::models::config_model_paths(cfg);
    if paths.is_empty() {
        return Ok(());
    }
    let active_trimmed = cfg.active_model.trim();
    let companion_conflict = crate::providers::provider_of(cfg)
        != crate::providers::ProviderId::Llama
        && !active_trimmed.is_empty()
        && !std::path::Path::new(active_trimmed).is_dir()
        && state
            .download_jobs
            .updating_companion_dirs_conflict(&[active_trimmed.to_owned()]);
    if state.download_jobs.updating_paths_conflict(&paths) || companion_conflict {
        return Err(AppError::busy(
            "this model is being updated; wait for the update to finish",
        ));
    }
    if state.download_jobs.deleting_paths_conflict(&paths) {
        return Err(AppError::busy(
            "this model is being deleted; choose another model",
        ));
    }
    Ok(())
}

/// Starting replaces only the selected target; other sessions keep running.
/// Active responses on that target must finish before the transition.
pub(super) fn ensure_no_active_requests(state: &AppState, target_id: &str) -> Result<(), AppError> {
    let mut targets = Vec::new();
    if target_id == session::DEFAULT_SESSION_ID {
        targets.push((
            session::DEFAULT_SESSION_ID.to_string(),
            state.server.clone(),
        ));
    }
    targets.extend(
        state
            .sessions
            .entries()
            .into_iter()
            .filter(|entry| entry.id == target_id)
            .map(|entry| (entry.id.clone(), entry.state.clone())),
    );
    for (id, target) in targets {
        let server = target
            .lock()
            .map_err(|_| "server state lock was poisoned".to_string())?;
        if server.lifecycle.blocks_resource_change() && server.active_requests > 0 {
            return Err(AppError::busy(format!(
                "finish or stop the active response in session '{id}' before loading a model"
            ))
            .with_code("active_response"));
        }
    }
    Ok(())
}

/// Launch a previously validated configuration on one session target.
pub(super) async fn start_on_target(
    state: &AppState,
    session_id: &str,
    target: &Arc<Mutex<server::ServerState>>,
    err: &Arc<server::ErrBuf>,
    prepared: PreparedLaunch,
    launch_cancel: &Arc<AtomicBool>,
    operation: Option<&ServingLaunch>,
) -> Result<String, AppError> {
    ensure_launch_allowed(state, launch_cancel, &prepared.cfg)?;
    let PreparedLaunch {
        cfg: saved,
        gpu: resolved_gpu,
        capabilities,
    } = prepared;
    let draft_model = if tuning_defaults::speculative_enabled(&saved) {
        saved.spec_draft_model.clone()
    } else {
        String::new()
    };
    let (launch_generation, worker_cfg, teardown) = {
        let mut server = target
            .lock()
            .map_err(|_| "server state lock was poisoned".to_string())?;
        // Stop/unload can complete while this launch waits for the target lock.
        ensure_launch_allowed(state, launch_cancel, &saved)?;
        if server.retired {
            return Err(AppError::cancelled("session was unloaded"));
        }
        if server.lifecycle.blocks_resource_change() && server.active_requests > 0 {
            return Err(AppError::busy(
                "finish or stop the active response before replacing this model",
            )
            .with_code("active_response"));
        }
        // The saved port belongs to the external API. Internal chat and the
        // API router use this process's live URL, never the configured port.
        let worker_cfg = private_worker_config(&saved)?;
        let generation = server.begin_launch();
        if let Some(operation) = operation {
            server.bind_launch_operation(operation.operation_id(), generation);
        }
        server.last_error = None;
        server.last_error_code = None;
        server.url.clear();
        server.api_key.clear();
        server.redaction_secret.clear();
        // The target names the files this launch loads from here on, so status
        // views keep naming the model while the previous process stops and
        // the new one spawns, instead of reporting a load without a model.
        server.model.clone_from(&saved.active_model);
        server.mmproj.clone_from(&saved.mmproj);
        server.draft_model.clone_from(&draft_model);
        let teardown = server.take_child_clearing(err);
        (generation, worker_cfg, teardown)
    };
    let _launch_owner = LaunchGuard {
        target: target.clone(),
        generation: launch_generation,
    };
    drop(teardown);
    server::wait_teardowns(target).await;
    // A load cancelled while the replaced process stopped leaves the session's
    // terminal, speed figures and event log as that process left them.
    {
        let server = target
            .lock()
            .map_err(|_| "server state lock was poisoned".to_string())?;
        if !server.is_current_launch(launch_generation) || launch_cancel.load(Ordering::Acquire) {
            return Err(AppError::cancelled("server start cancelled"));
        }
    }
    err.clear();
    err.clear_secret();
    state.telemetry.reset_session_throughput(session_id);
    state.telemetry.clear_terminal(session_id);
    err.set_terminal_sink(Some(state.telemetry.terminal_sink(session_id)));
    err.set_crash_sink(Some(state.telemetry.crash_sink(session_id)));
    let display_model = crate::model_names::resolve_display_name(&saved.active_model);
    state
        .telemetry
        .set_session_model(session_id, &display_model);
    state.telemetry.record_event(
        "info",
        "session",
        Some(session_id),
        format!("Starting model session ({display_model})"),
    );

    let api_key = format!("lb-{}", Uuid::new_v4().simple());
    let engine = match crate::providers::execution::probed_info_with_capabilities(
        &worker_cfg,
        capabilities.as_ref(),
    )
    .await
    {
        Ok(engine) => engine,
        Err(error) => {
            return Err(fail_launch(
                state,
                session_id,
                target,
                launch_generation,
                error,
                "Failed to inspect the model runtime",
            ))
        }
    };
    ensure_launch_allowed(state, launch_cancel, &saved)?;
    let server::SpawnedServer {
        child,
        url,
        key_file: api_key_file,
        readiness,
        request_capacity,
    } = match server::spawn(&worker_cfg, &api_key, err, &resolved_gpu, None) {
        Ok(value) => value,
        Err(error) => {
            return Err(fail_launch(
                state,
                session_id,
                target,
                launch_generation,
                error,
                "Failed to start model process",
            ))
        }
    };

    let mut orphan = Some(child);
    let (cancelled, teardown) = {
        let (mut server, poisoned) = match target.lock() {
            Ok(server) => (server, false),
            Err(error) => (error.into_inner(), true),
        };
        if poisoned
            || !server.is_current_launch(launch_generation)
            || state.exiting.load(Ordering::Acquire)
            || launch_cancel.load(Ordering::Acquire)
        {
            if !poisoned && server.is_current_launch(launch_generation) {
                server.url.clear();
                server.api_key.clear();
                server.redaction_secret.clear();
                server.model.clear();
                server.mmproj.clear();
                server.draft_model.clear();
                server.cancel_launch();
            }
            let teardown = orphan
                .take()
                .map(|child| server.queue_child(child).clearing(err.clone()));
            let error = if poisoned {
                AppError::internal("server state lock was poisoned")
            } else if state.exiting.load(Ordering::Acquire) {
                AppError::cancelled("application is exiting")
            } else {
                AppError::cancelled("server start cancelled")
            };
            (Some(error), teardown)
        } else {
            if let Some(child) = orphan.take() {
                server.attach_starting(
                    child,
                    url.clone(),
                    api_key.clone(),
                    saved.active_model.clone(),
                    saved.mmproj.clone(),
                    draft_model,
                );
                server.engine = Some(engine);
                server.configured_capacity = request_capacity;
                state.telemetry.requests.clear_session(session_id);
                state.telemetry.queue_sampler.invalidate_session(session_id);
            }
            (None, None)
        }
    };
    drop(teardown);
    if let Some(error) = cancelled {
        server::wait_teardowns(target).await;
        err.clear();
        err.clear_secret();
        server::cleanup_api_key_file(api_key_file.as_deref());
        return Err(error);
    }

    let readiness_result = server::wait_ready(
        target.clone(),
        &url,
        &api_key,
        server::SERVER_START_TIMEOUT_SECS,
        err,
        readiness,
    )
    .await;
    let (result, teardown) = {
        let mut server = target
            .lock()
            .map_err(|_| "server state lock was poisoned".to_string())?;
        match readiness_result {
            Ok(()) => {
                if !server.is_current_launch(launch_generation)
                    || state.exiting.load(Ordering::Acquire)
                    || launch_cancel.load(Ordering::Acquire)
                {
                    let teardown = if server.is_current_launch(launch_generation) {
                        let teardown = server.take_child_clearing(err);
                        server.url.clear();
                        server.api_key.clear();
                        server.redaction_secret.clear();
                        server.model.clear();
                        server.mmproj.clear();
                        server.draft_model.clear();
                        server.cancel_launch();
                        teardown
                    } else {
                        None
                    };
                    (
                        Err(if state.exiting.load(Ordering::Acquire) {
                            AppError::cancelled("application is exiting")
                        } else {
                            AppError::cancelled("server start cancelled")
                        }),
                        teardown,
                    )
                } else {
                    server.mark_ready();
                    server.execution = Some(saved);
                    server.last_error = None;
                    server.last_error_code = None;
                    state.telemetry.record_event(
                        "info",
                        "session",
                        Some(session_id),
                        "Model session ready",
                    );
                    (Ok(url), None)
                }
            }
            Err(error) => {
                if !server.is_current_launch(launch_generation) {
                    (Err(AppError::cancelled("server start cancelled")), None)
                } else {
                    let teardown = server.take_child();
                    server.url = url;
                    server.api_key.clear();
                    server.mmproj.clear();
                    server.draft_model.clear();
                    if state.exiting.load(Ordering::Acquire) {
                        server.url.clear();
                        server.model.clear();
                        server.cancel_launch();
                    } else {
                        server.lifecycle = server::Lifecycle::Failed;
                    }
                    server.last_error = Some(error.to_string());
                    server.last_error_code = error.code;
                    state.telemetry.record_event(
                        "error",
                        "session",
                        Some(session_id),
                        format!("Model session failed before ready: {error}"),
                    );
                    (Err(error), teardown)
                }
            }
        }
    };
    drop(teardown);
    server::wait_teardowns(target).await;
    server::cleanup_api_key_file(api_key_file.as_deref());
    result
}

/// A launch that fails after it replaced its target's model leaves the target
/// failed with the error, as a load that fails before ready does: it keeps
/// naming its model, and only an exiting app reports it stopped instead.
fn fail_launch(
    state: &AppState,
    session_id: &str,
    target: &Mutex<server::ServerState>,
    generation: u64,
    error: AppError,
    event: &str,
) -> AppError {
    let Ok(mut server) = target.lock() else {
        return AppError::internal("server state lock was poisoned");
    };
    if !server.is_current_launch(generation) {
        return AppError::cancelled("server start cancelled");
    }
    server.mmproj.clear();
    server.draft_model.clear();
    server.lifecycle = if state.exiting.load(Ordering::Acquire) {
        server.model.clear();
        server::Lifecycle::Stopped
    } else {
        server::Lifecycle::Failed
    };
    server.last_error = Some(error.to_string());
    server.last_error_code = error.code;
    state.telemetry.record_event(
        "error",
        "session",
        Some(session_id),
        format!("{event}: {error}"),
    );
    error
}

fn private_worker_config(saved: &config::AppConfig) -> Result<config::AppConfig, AppError> {
    let mut worker = saved.clone();
    worker.port = session::effective_port(0, &[saved.port])?;
    Ok(worker)
}

#[tauri::command]
pub(crate) async fn start_server(
    state: State<'_, AppState>,
    cfg: config::AppConfig,
    persist: Option<bool>,
    operation_id: Option<String>,
) -> Result<String, AppError> {
    run_start_server(&state, cfg, persist, operation_id).await
}

pub(super) async fn run_start_server(
    state: &AppState,
    cfg: config::AppConfig,
    persist: Option<bool>,
    operation_id: Option<String>,
) -> Result<String, AppError> {
    // Status views report the default session as starting from here on,
    // through the queue wait and validation.
    let pending = state.sessions.begin_pending_launch(
        session::DEFAULT_SESSION_ID,
        session::PendingLaunch::for_config(&cfg, operation_id.as_deref()),
    )?;
    let launch_cancel = pending.cancel_flag();
    let serving = operation_id
        .map(|id| state.launch_jobs.begin_launch(id, launch_cancel.clone()))
        .transpose()?;
    let _operation = acquire_launch_operation(state, &launch_cancel).await?;
    if launch_cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled("server start cancelled"));
    }
    ensure_model_files_available(state, &cfg)?;
    ensure_no_active_requests(state, session::DEFAULT_SESSION_ID)?;
    let prepared = prepare_launch_for_operation(
        state,
        cfg,
        persist.unwrap_or(true),
        &launch_cancel,
        serving.as_ref().map(ServingLaunch::operation_id),
    )
    .await?;
    pending.set_config(&prepared.cfg);
    ensure_model_files_available(state, &prepared.cfg)?;
    ensure_no_active_requests(state, session::DEFAULT_SESSION_ID)?;
    let target = state.server.clone();
    let err = state.err.clone();
    start_on_target(
        state,
        session::DEFAULT_SESSION_ID,
        &target,
        &err,
        prepared,
        &launch_cancel,
        serving.as_ref(),
    )
    .await
}

/// Tear down one session's process and reset it to `Stopped`. Shared by the
/// default and named model sessions. The external API has its own lifecycle.
fn stop_target(
    server: &mut server::ServerState,
    err: &Arc<server::ErrBuf>,
) -> Option<server::Teardown> {
    server.cancel_active_requests();
    server.lifecycle = server::Lifecycle::Stopping;
    let teardown = server.take_child_clearing(err);
    server.cancel_launch();
    server.url.clear();
    server.api_key.clear();
    server.redaction_secret.clear();
    server.model.clear();
    server.mmproj.clear();
    server.draft_model.clear();
    server.last_error = None;
    server.last_error_code = None;
    server.active_requests = 0;
    server.frontend_active_requests = 0;
    server.touch_activity();
    teardown
}

/// Queue a model load behind another load or a benchmark run, while honoring a
/// cancel pressed during that wait right away rather than only once the holder
/// finishes. Loads queue on `launches`, not on `operation`, so a load in
/// progress never refuses deletions, updates or runtime changes of other
/// models and runtimes; those judge the resources the load names instead.
pub(super) async fn acquire_launch_operation<'a>(
    state: &'a AppState,
    cancel: &AtomicBool,
) -> Result<tokio::sync::MutexGuard<'a, ()>, AppError> {
    tokio::select! {
        biased;
        guard = state.launches.lock() => Ok(guard),
        () = async {
            while !cancel.load(Ordering::Acquire) {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        } => Err(AppError::cancelled("server start cancelled")),
    }
}

pub(super) fn cancel_launch_operation(
    state: &AppState,
    operation_id: &str,
    session_id: Option<&str>,
) -> Result<(), AppError> {
    state.launch_jobs.cancel_operation(operation_id)?;
    let id = session_id.unwrap_or(session::DEFAULT_SESSION_ID).trim();
    let id = if id.is_empty() {
        session::DEFAULT_SESSION_ID
    } else {
        id
    };
    let entry = if id == session::DEFAULT_SESSION_ID {
        None
    } else {
        let Some(entry) = state.sessions.get(id) else {
            return Ok(());
        };
        Some(entry)
    };
    let (target, err) = match &entry {
        Some(entry) => (&entry.state, &entry.err),
        None => (&state.server, &state.err),
    };
    let (stopped, teardown) = {
        let mut model = target
            .lock()
            .map_err(|_| "server state lock was poisoned")?;
        if model.owns_launch_operation(operation_id)
            && matches!(
                model.lifecycle,
                server::Lifecycle::Starting | server::Lifecycle::Ready
            )
        {
            // Launch cancellation must still spare an already-ready model serving a response;
            // explicit manual unload/stop uses stop_session_by_id to cancel active requests.
            ensure_can_unload(&model)?;
            (true, stop_target(&mut model, err))
        } else {
            (false, None)
        }
    };
    drop(teardown);
    if stopped {
        state
            .telemetry
            .record_event("info", "session", Some(id), "Model load cancelled");
    }
    Ok(())
}

/// Stop the default session or one tracked extra session by id. Stopping an
/// id nothing is tracked under is a no-op success: it is already stopped as
/// far as any caller can observe.
pub(super) async fn stop_session_by_id(state: &AppState, id: &str) -> Result<(), AppError> {
    // A policy-driven stop must also invalidate starts queued behind the
    // operation lock, otherwise they could launch after the replacement.
    state.sessions.cancel_pending_start(id);
    let entry = if id == session::DEFAULT_SESSION_ID {
        None
    } else {
        let Some(entry) = state.sessions.get(id) else {
            return Ok(());
        };
        Some(entry)
    };
    let (target, err) = match &entry {
        Some(entry) => (&entry.state, &entry.err),
        None => (&state.server, &state.err),
    };
    let teardown = {
        let mut model = target
            .lock()
            .map_err(|_| "server state lock was poisoned".to_string())?;
        stop_target(&mut model, err)
    };
    drop(teardown);
    server::wait_teardowns(target).await;
    err.clear();
    err.clear_secret();
    state.telemetry.reset_session_throughput(id);
    state.telemetry.requests.clear_session(id);
    state.telemetry.queue_sampler.invalidate_session(id);
    state
        .telemetry
        .record_event("info", "session", Some(id), "Model session stopped");
    Ok(())
}

fn ensure_can_unload(server: &server::ServerState) -> Result<(), AppError> {
    if server.lifecycle.blocks_resource_change() && server.active_requests > 0 {
        return Err(AppError::busy(
            "finish or stop the active response before unloading this model",
        )
        .with_code("active_response"));
    }
    Ok(())
}

pub(crate) async fn stop_default_session(state: &AppState) -> Result<(), AppError> {
    state
        .sessions
        .cancel_pending_start(session::DEFAULT_SESSION_ID);
    stop_session_by_id(state, session::DEFAULT_SESSION_ID).await
}

#[tauri::command]
pub(crate) async fn stop_server(state: State<'_, AppState>) -> Result<(), AppError> {
    stop_default_session(&state).await
}

#[tauri::command]
pub(crate) async fn unload_model(state: State<'_, AppState>) -> Result<(), AppError> {
    // llama-server is configured as a single-model process in this app. A
    // safe unload tears down the process instead of claiming the model remains resident.
    stop_server(state).await
}

#[tauri::command]
pub(crate) async fn server_activity(
    state: State<'_, AppState>,
    phase: String,
    session_id: Option<String>,
) -> Result<(), AppError> {
    let target = activity_target(&state, session_id.as_deref())?;
    let mut server = target
        .lock()
        .map_err(|_| "server state lock was poisoned".to_string())?;
    if phase == "end" {
        if server.frontend_active_requests > 0 {
            server.end_frontend_request();
        }
        return Ok(());
    }
    if server.lifecycle != server::Lifecycle::Ready {
        return Err(AppError::unavailable(
            "server is not ready for activity tracking",
        ));
    }
    match phase.as_str() {
        "start" => server.begin_frontend_request(),
        "touch" => server.touch_activity(),
        _ => {
            return Err(AppError::validation(
                "server activity phase must be start, end, or touch",
            ))
        }
    }
    Ok(())
}

/// Drop chat UI activity counts when the webview reloads so an interrupted
/// frontend stream never leaves the loaded model un-unloadable while keeping
/// in-flight API gateway leases untouched.
pub(crate) fn clear_frontend_activity(state: &AppState) {
    state.telemetry.requests.clear_frontend();
    state
        .server
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear_frontend_requests();
    for entry in state.sessions.entries() {
        entry
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear_frontend_requests();
    }
}

fn activity_target(
    state: &AppState,
    session_id: Option<&str>,
) -> Result<Arc<Mutex<server::ServerState>>, AppError> {
    match session_id.map(str::trim).filter(|id| !id.is_empty()) {
        None | Some(session::DEFAULT_SESSION_ID) => Ok(state.server.clone()),
        Some(id) => state
            .sessions
            .get(id)
            .map(|entry| entry.state.clone())
            .ok_or_else(|| AppError::not_found(format!("session is not running: {id}"))),
    }
}

#[tauri::command]
pub(crate) async fn apply_request_settings(
    state: State<'_, AppState>,
    cfg: config::AppConfig,
    session_id: Option<String>,
) -> Result<config::execution::ExecutionSettings, AppError> {
    // Settings apply to a Ready model in place, under its own state lock. A
    // replacement of the same target brings its own settings when it starts,
    // and loads of other sessions do not touch this one, so nothing waits.
    let target = activity_target(&state, session_id.as_deref())?;
    let mut server = target
        .lock()
        .map_err(|_| "server state lock was poisoned".to_string())?;
    if server.lifecycle != server::Lifecycle::Ready {
        return Err(AppError::unavailable(
            "server is not ready for request settings",
        ));
    }
    let live = server
        .execution
        .as_ref()
        .ok_or_else(|| "running execution settings are unavailable".to_string())?;
    let next =
        config::execution::apply_request_settings(live, &cfg).map_err(AppError::validation)?;
    let snapshot = config::execution::snapshot(&next);
    let mut engine = crate::providers::execution::info(&next)?;
    if let Some(previous) = &server.engine {
        crate::providers::execution::keep_launch_capabilities(&mut engine, previous);
    }
    server.engine = Some(engine);
    server.execution = Some(next);
    Ok(snapshot)
}

/// Idle unloads skip a tick while a benchmark (or a short library or runtime
/// check) holds the gate instead of parking the watchdog behind it; the next
/// tick re-evaluates the idle deadline. Model loads do not hold the gate, so
/// an idle model still unloads while another one loads.
async fn unload_idle_server(state: &AppState) -> bool {
    let Ok(_operation) = state.operation.try_lock() else {
        return false;
    };
    let teardown = {
        let Ok(mut server) = state.server.lock() else {
            return false;
        };
        if server.lifecycle != server::Lifecycle::Ready
            || !server
                .execution
                .as_ref()
                .is_some_and(|cfg| server.auto_unload_due(tuning_defaults::app_idle_timeout(cfg)))
        {
            return false;
        }
        stop_target(&mut server, &state.err)
    };
    drop(teardown);
    server::wait_teardowns(&state.server).await;
    state.err.clear();
    state.err.clear_secret();
    state
        .telemetry
        .reset_session_throughput(session::DEFAULT_SESSION_ID);
    state.telemetry.record_event(
        "info",
        "session",
        Some(session::DEFAULT_SESSION_ID),
        "Idle model session unloaded",
    );
    true
}

async fn unload_idle_named_sessions(state: &AppState) {
    let Ok(_operation) = state.operation.try_lock() else {
        return;
    };
    for entry in state.sessions.entries() {
        let teardown = {
            let Ok(mut server) = entry.state.lock() else {
                continue;
            };
            if server.lifecycle == server::Lifecycle::Ready
                && server.execution.as_ref().is_some_and(|cfg| {
                    server.auto_unload_due(tuning_defaults::app_idle_timeout(cfg))
                })
            {
                stop_target(&mut server, &entry.err)
            } else {
                continue;
            }
        };
        drop(teardown);
        server::wait_teardowns(&entry.state).await;
        entry.err.clear();
        entry.err.clear_secret();
        state.telemetry.reset_session_throughput(&entry.id);
        state.telemetry.record_event(
            "info",
            "session",
            Some(&entry.id),
            "Idle model session unloaded",
        );
    }
}

pub(crate) async fn idle_watchdog(app: tauri::AppHandle) {
    loop {
        tokio::time::sleep(Duration::from_secs(5)).await;
        let Some(state) = app.try_state::<AppState>() else {
            break;
        };
        if state.exiting.load(Ordering::Acquire) {
            break;
        }
        let _ = unload_idle_server(&state).await;
        unload_idle_named_sessions(&state).await;
    }
}

#[tauri::command]
pub(crate) fn server_status(state: State<'_, AppState>) -> Result<serde_json::Value, AppError> {
    server_status_response(&state)
}

fn server_status_response(state: &AppState) -> Result<serde_json::Value, AppError> {
    let teardown;
    let mut server = state
        .server
        .lock()
        .map_err(|_| "server state lock was poisoned".to_string())?;
    teardown = server::reap_if_exited(&mut server, &state.err);
    if teardown.is_some() {
        state
            .telemetry
            .requests
            .clear_session(session::DEFAULT_SESSION_ID);
    }
    // An accepted load request is reported as starting before its process
    // exists. The previous attempt's diagnostics do not describe that load.
    let pending = session::shows_pending_launch(server.lifecycle)
        .then(|| state.sessions.pending_launch(session::DEFAULT_SESSION_ID))
        .flatten();
    let lifecycle = if pending.is_some() {
        server::Lifecycle::Starting
    } else {
        server.lifecycle
    };

    let mut response = serde_json::Map::new();
    response.insert("state".into(), lifecycle.as_str().into());
    if let Some(operation_id) = pending
        .as_ref()
        .and_then(|launch| launch.operation_id.as_ref())
    {
        response.insert("pending_operation_id".into(), operation_id.clone().into());
    }
    if let Some(engine) = server.engine.as_ref().filter(|_| pending.is_none()) {
        response.insert(
            "engine".into(),
            serde_json::to_value(engine).map_err(|error| error.to_string())?,
        );
    }
    response.insert("active_requests".into(), server.active_requests.into());
    response.insert("idle_seconds".into(), server.idle_seconds().into());
    // A pending launch carries the settings accepted for this load. The
    // previous process's execution stays hidden until that load finishes.
    let execution = if let Some(launch) = pending.as_ref() {
        launch.config.as_deref().map(config::execution::snapshot)
    } else {
        server.execution.as_ref().map(config::execution::snapshot)
    };
    if let Some(execution) = execution {
        response.insert("execution".into(), execution.into());
    }
    if pending.is_none() && !server.url.is_empty() {
        response.insert("url".into(), server.url.clone().into());
    }
    if let Some(launch) = pending.as_ref() {
        if !launch.model.is_empty() {
            response.insert("model".into(), launch.model.clone().into());
        }
    } else if !server.model.is_empty() {
        response.insert("model".into(), server.model.clone().into());
    }
    if server.lifecycle == server::Lifecycle::Ready && !server.api_key.is_empty() {
        response.insert("api_key".into(), server.api_key.clone().into());
        if !server.mmproj.is_empty() {
            response.insert("mmproj".into(), server.mmproj.clone().into());
        }
    }
    if let Some(child) = server.child.as_ref().filter(|_| pending.is_none()) {
        response.insert("pid".into(), child.id().into());
    }
    if pending.is_none() && server.reports_process_log() {
        let log_tail = state.err.tail();
        if !log_tail.trim().is_empty() {
            response.insert("log_tail".into(), log_tail.into());
        }
    }
    if let Some(error) = server.last_error.as_ref().filter(|_| pending.is_none()) {
        response.insert(
            "error".into(),
            server::redact_text(error, &server.redaction_secret).into(),
        );
        if let Some(code) = server.last_error_code {
            response.insert("error_code".into(), code.into());
        }
    }
    if let Some(cfg) = server
        .execution
        .clone()
        .or_else(|| config::load_result().ok())
    {
        // The backend/build selection belongs to llama.cpp. Other engines
        // retain those settings for a future switch; they are not evidence
        // of the running engine's accelerator. Its identity is in `engine`.
        let provider = server
            .engine
            .as_ref()
            .map(|engine| engine.provider)
            .unwrap_or_else(|| crate::providers::provider_of(&cfg));
        response.insert(
            "memory".into(),
            if tuning_defaults::inherited(&cfg, "ctx_size")
                || tuning_defaults::inherited(&cfg, "parallel")
            {
                serde_json::Value::Null
            } else {
                serde_json::to_value(server::estimate_status_memory(&cfg, &server))
                    .unwrap_or(serde_json::Value::Null)
            },
        );
        response.insert(
            "lifecycle".into(),
            serde_json::json!({
                "sleep_idle_seconds": tuning_defaults::app_idle_timeout(&cfg),
                "request_timeout_seconds": cfg.request_timeout_seconds,
                "parallel": if tuning_defaults::inherited(&cfg, "parallel") { 0 } else { cfg.parallel },
                "active_requests": server.active_requests,
                "idle_seconds": server.idle_seconds(),
                "auto_unload_due": server.auto_unload_due(tuning_defaults::app_idle_timeout(&cfg)),
                "effective_model": if server.model.is_empty() { serde_json::Value::Null } else { server.model.clone().into() },
                "effective_backend": if provider == crate::providers::ProviderId::Llama && !cfg.active_backend.is_empty() { cfg.active_backend.into() } else { serde_json::Value::Null },
            }),
        );
    }
    drop(server);
    drop(teardown);
    Ok(response.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_load_queued_behind_a_benchmark_cancels_without_waiting_for_it() {
        let state = AppState::default();
        // A benchmark holds the load queue for its whole run.
        let benchmark = state.launches.lock().await;
        let cancel = Arc::new(AtomicBool::new(false));
        let flag = cancel.clone();
        let canceller = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            flag.store(true, Ordering::Release);
        });
        let error = tokio::time::timeout(
            Duration::from_secs(5),
            acquire_launch_operation(&state, &cancel),
        )
        .await
        .expect("a cancel must not wait for the benchmark to finish")
        .unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
        canceller.await.unwrap();
        drop(benchmark);

        // Without a cancel the load still queues and proceeds once the gate frees.
        let cancel = AtomicBool::new(false);
        assert!(acquire_launch_operation(&state, &cancel).await.is_ok());
    }

    #[tokio::test]
    async fn idle_unload_skips_a_tick_instead_of_waiting_behind_a_benchmark() {
        let state = AppState::default();
        {
            let mut model = state.server.lock().unwrap();
            model.lifecycle = server::Lifecycle::Ready;
            model.execution = Some(config::AppConfig {
                sleep_idle_seconds: 1,
                ..Default::default()
            });
            model.last_activity_at = std::time::Instant::now() - Duration::from_secs(10);
        }
        let benchmark = state.operation.lock().await;
        let skipped = tokio::time::timeout(Duration::from_secs(5), async {
            let unloaded = unload_idle_server(&state).await;
            unload_idle_named_sessions(&state).await;
            unloaded
        })
        .await
        .expect("the idle watchdog must not queue behind a benchmark");
        assert!(!skipped);
        assert_eq!(
            state.server.lock().unwrap().lifecycle,
            server::Lifecycle::Ready
        );
        drop(benchmark);
    }

    #[test]
    fn python_runtime_status_does_not_report_the_saved_llama_backend() {
        for provider in ["vllm", "mlx-vlm"] {
            let state = AppState::default();
            state.server.lock().unwrap().execution = Some(config::AppConfig {
                active_provider: provider.into(),
                active_backend: "cpu".into(),
                ..Default::default()
            });
            let status = server_status_response(&state).unwrap();
            assert_eq!(
                status["lifecycle"]["effective_backend"],
                serde_json::Value::Null
            );
            assert_eq!(status["execution"]["active_provider"], provider);
            assert_eq!(status["execution"]["active_backend"], "cpu");
        }
    }

    #[test]
    fn native_runtime_status_retains_its_backend_or_reports_it_unavailable() {
        for backend in ["cpu", "metal", ""] {
            let state = AppState::default();
            state.server.lock().unwrap().execution = Some(config::AppConfig {
                active_backend: backend.into(),
                ..Default::default()
            });
            let status = server_status_response(&state).unwrap();
            let expected = if backend.is_empty() {
                serde_json::Value::Null
            } else {
                backend.into()
            };
            assert_eq!(status["lifecycle"]["effective_backend"], expected);
        }
    }

    #[test]
    fn runtime_status_uses_the_engine_identity_before_the_saved_provider() {
        let state = AppState::default();
        let mut engine = crate::providers::protocol::EngineInfo::llama(
            "synthetic-model",
            crate::providers::artifacts::Modalities::text_only(),
        );
        engine.provider = crate::providers::ProviderId::Vllm;
        engine.runtime_id = "synthetic-metal-runtime".into();
        engine.runtime_variant = "vllm-metal".into();
        {
            let mut server = state.server.lock().unwrap();
            server.execution = Some(config::AppConfig {
                active_backend: "cpu".into(),
                ..Default::default()
            });
            server.engine = Some(engine);
        }
        let status = server_status_response(&state).unwrap();
        assert_eq!(
            status["lifecycle"]["effective_backend"],
            serde_json::Value::Null
        );
        assert_eq!(status["engine"]["provider"], "vllm");
        assert_eq!(status["engine"]["runtime_variant"], "vllm-metal");
        assert_eq!(status["engine"]["runtime_id"], "synthetic-metal-runtime");
    }

    /// Poll a launch once, so it registers its request and parks at the gate.
    async fn park<F: std::future::Future>(launch: std::pin::Pin<&mut F>)
    where
        F::Output: std::fmt::Debug,
    {
        let mut launch = launch;
        tokio::select! {
            biased;
            result = &mut launch => panic!("queued launch finished: {result:?}"),
            _ = std::future::ready(()) => {}
        }
    }

    #[tokio::test]
    async fn an_accepted_default_load_reports_starting_before_its_process_exists() {
        let state = AppState::default();
        {
            let mut model = state.server.lock().unwrap();
            model.lifecycle = server::Lifecycle::Failed;
            model.last_error = Some("synthetic previous failure".into());
        }
        let gate = state.launches.lock().await;
        let cfg = config::AppConfig {
            active_model: "models/queued.gguf".into(),
            active_provider: "custom.auto-0123456789abcdef".into(),
            active_runtime: "connection-0123456789abcdef".into(),
            ..Default::default()
        };
        let start = run_start_server(&state, cfg, Some(false), Some("queued-load".into()));
        tokio::pin!(start);
        park(start.as_mut()).await;

        let status = server_status_response(&state).unwrap();
        assert_eq!(status["state"], "starting");
        assert_eq!(status["model"], "models/queued.gguf");
        assert_eq!(status["pending_operation_id"], "queued-load");
        assert_eq!(
            status["execution"]["active_provider"],
            "custom.auto-0123456789abcdef"
        );
        assert_eq!(
            status["execution"]["active_runtime"],
            "connection-0123456789abcdef"
        );
        assert!(
            status.get("error").is_none(),
            "the previous attempt's failure does not describe the queued load"
        );

        stop_default_session(&state).await.unwrap();
        let status = server_status_response(&state).unwrap();
        assert_eq!(status["state"], "stopped");
        assert!(status.get("pending_operation_id").is_none());
        drop(gate);
        let error = start.await.unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
        assert_eq!(server_status_response(&state).unwrap()["state"], "stopped");
    }

    /// A live stand-in for a model process; a ready target without one is
    /// reaped as crashed on its next status read.
    fn idle_child() -> std::process::Child {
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
    }

    fn attach_ready(target: &Mutex<server::ServerState>, model: &str) {
        let mut state = target.lock().unwrap();
        state.begin_launch();
        state.attach_starting(
            idle_child(),
            "http://127.0.0.1:1/v1".into(),
            "synthetic-key".into(),
            model.into(),
            String::new(),
            String::new(),
        );
        state.mark_ready();
    }

    #[tokio::test]
    async fn a_ready_model_keeps_reporting_running_while_its_replacement_waits() {
        let state = AppState::default();
        attach_ready(&state.server, "models/current.gguf");
        let gate = state.launches.lock().await;
        let cfg = config::AppConfig {
            active_model: "models/replacement.gguf".into(),
            ..Default::default()
        };
        let start = run_start_server(&state, cfg, Some(false), None);
        tokio::pin!(start);
        park(start.as_mut()).await;
        let status = server_status_response(&state).unwrap();
        assert_eq!(status["state"], "running");
        assert_eq!(status["model"], "models/current.gguf");
        state
            .sessions
            .cancel_pending_start(session::DEFAULT_SESSION_ID);
        drop(gate);
        assert_eq!(
            start.await.unwrap_err().kind,
            crate::error::ErrorKind::Cancelled
        );
        stop_default_session(&state).await.unwrap();
    }

    #[tokio::test]
    async fn a_preflight_handoff_keeps_its_target_starting_until_stopped_or_released() {
        let state = AppState::default();
        let mut cfg = config::AppConfig {
            active_model: "models/prepared.gguf".into(),
            ..Default::default()
        };
        cfg.normalize();
        let handoff = |lease| crate::launch_jobs::PreflightHandoff {
            execution: config::execution::snapshot(&cfg),
            gpu: gpu::ResolvedGpu::default(),
            capabilities: None,
            completed_at: std::time::Instant::now(),
            lease: Some(lease),
        };
        let lease = |state: &AppState| {
            state
                .sessions
                .begin_pending_launch(
                    session::DEFAULT_SESSION_ID,
                    session::PendingLaunch::new("models/prepared.gguf", Some("prepared")),
                )
                .unwrap()
        };

        // Stopping the target between preflight and start cancels that start.
        state
            .launch_jobs
            .store_handoff("prepared", handoff(lease(&state)))
            .unwrap();
        assert_eq!(server_status_response(&state).unwrap()["state"], "starting");
        stop_default_session(&state).await.unwrap();
        assert_eq!(server_status_response(&state).unwrap()["state"], "stopped");
        let error = take_matching_handoff(&state, Some("prepared"), &mut cfg.clone())
            .err()
            .expect("a stopped target refuses its pending handoff");
        assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
        assert!(state
            .sessions
            .pending_launch(session::DEFAULT_SESSION_ID)
            .is_none());

        // Cancelling the operation releases the handoff and its starting state.
        state
            .launch_jobs
            .store_handoff("prepared", handoff(lease(&state)))
            .unwrap();
        assert_eq!(server_status_response(&state).unwrap()["state"], "starting");
        state.launch_jobs.cancel("prepared").unwrap();
        assert_eq!(server_status_response(&state).unwrap()["state"], "stopped");
    }

    #[tokio::test]
    async fn pending_default_launch_hides_stale_previous_model_and_diagnostics() {
        let state = AppState::default();
        {
            let mut model = state.server.lock().unwrap();
            model.lifecycle = server::Lifecycle::Failed;
            model.model = "models/previous.gguf".into();
            model.url = "http://127.0.0.1:9999/v1".into();
            model.execution = Some(config::AppConfig::default());
            model.engine = Some(crate::providers::protocol::EngineInfo::llama(
                "models/previous.gguf",
                crate::providers::artifacts::Modalities::text_only(),
            ));
            model.last_error = Some("previous crash".into());
        }
        state.err.push(b"stale stderr line\n");

        let gate = state.launches.lock().await;
        let cfg = config::AppConfig {
            active_model: "models/next.gguf".into(),
            ..Default::default()
        };
        let start = run_start_server(&state, cfg, Some(false), Some("next-op".into()));
        tokio::pin!(start);
        park(start.as_mut()).await;

        let status = server_status_response(&state).unwrap();
        assert_eq!(status["state"], "starting");
        assert_eq!(status["model"], "models/next.gguf");
        assert!(status.get("engine").is_none());
        assert_eq!(status["execution"]["active_model"], "models/next.gguf");
        assert!(status.get("url").is_none());
        assert!(status.get("pid").is_none());
        assert!(status.get("error").is_none());
        assert!(status.get("log_tail").is_none());

        stop_default_session(&state).await.unwrap();
        drop(gate);
        assert_eq!(
            start.await.unwrap_err().kind,
            crate::error::ErrorKind::Cancelled
        );
    }

    #[tokio::test]
    async fn a_launch_retaining_a_forgotten_entry_cannot_revive_that_model() {
        let state = AppState::default();
        let original = state.sessions.get_or_create("retired", "Retired").unwrap();
        state.sessions.forget("retired").unwrap();
        let prepared = PreparedLaunch {
            cfg: config::AppConfig {
                active_model: "synthetic.gguf".into(),
                ..Default::default()
            },
            gpu: gpu::ResolvedGpu::default(),
            capabilities: None,
        };
        // This token was registered after unload's initial cancellation. The
        // retained target itself must reject the late request before spawning.
        let cancel = Arc::new(AtomicBool::new(false));
        let error = start_on_target(
            &state,
            "retired",
            &original.state,
            &original.err,
            prepared,
            &cancel,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(error.message, "session was unloaded");
        assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
        assert!(original.state.lock().unwrap().child.is_none());
        assert_eq!(
            original.state.lock().unwrap().lifecycle,
            server::Lifecycle::Stopped
        );
        let replacement = state
            .sessions
            .get_or_create("retired", "Replacement")
            .unwrap();
        assert!(!replacement.state.lock().unwrap().retired);
        assert!(!Arc::ptr_eq(&original, &replacement));
    }

    #[tokio::test]
    async fn a_launch_names_its_model_while_the_previous_process_stops() {
        let state = AppState::default();
        let previous = if cfg!(windows) {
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
        // The replaced process is still stopping until this teardown drops,
        // and its last request was long ago.
        let stopping = {
            let mut model = state.server.lock().unwrap();
            model.last_activity_at = std::time::Instant::now() - Duration::from_secs(60);
            model.queue_child(previous.into())
        };
        state.err.push(b"previous model shutting down\n");
        let prepared = PreparedLaunch {
            cfg: config::AppConfig {
                active_model: "models/next.gguf".into(),
                ..Default::default()
            },
            gpu: gpu::ResolvedGpu::default(),
            capabilities: None,
        };
        let cancel = Arc::new(AtomicBool::new(false));
        let start = start_on_target(
            &state,
            session::DEFAULT_SESSION_ID,
            &state.server,
            &state.err,
            prepared,
            &cancel,
            None,
        );
        tokio::pin!(start);
        park(start.as_mut()).await;

        let status = server_status_response(&state).unwrap();
        assert_eq!(status["state"], "starting");
        assert_eq!(status["model"], "models/next.gguf");
        // The replaced process's output is not this load's diagnostics.
        assert!(status.get("log_tail").is_none());
        let snapshot = crate::telemetry::build_dashboard_snapshot(&state);
        let default = snapshot
            .sessions
            .iter()
            .find(|session| session.id == session::DEFAULT_SESSION_ID)
            .unwrap();
        assert_eq!(default.state, "starting");
        assert_eq!(
            default.model.as_deref(),
            Some(crate::model_names::resolve_display_name("models/next.gguf").as_str())
        );
        assert!(default.idle_seconds < 60);

        cancel.store(true, Ordering::Release);
        drop(stopping);
        assert_eq!(
            start.await.unwrap_err().kind,
            crate::error::ErrorKind::Cancelled
        );
        let model = state.server.lock().unwrap();
        assert_eq!(model.lifecycle, server::Lifecycle::Stopped);
        assert!(model.model.is_empty());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn abandoning_readiness_reclaims_a_poisoned_session_without_stopping_a_replacement() {
        let target = Arc::new(Mutex::new(server::ServerState::new()));
        let child = crate::procutil::std_command("cmd")
            .args(["/c", "ping -n 60 127.0.0.1 > nul"])
            .spawn()
            .unwrap();
        let exit = crate::procutil::ProcessExitProbe::open(child.id()).unwrap();
        let generation = {
            let mut model = target.lock().unwrap();
            let generation = model.begin_launch();
            model.attach_starting(
                child,
                "http://127.0.0.1:1/v1".into(),
                "synthetic-key".into(),
                "synthetic.gguf".into(),
                String::new(),
                String::new(),
            );
            generation
        };
        let poisoned = target.clone();
        let _ = std::thread::spawn(move || {
            let _lock = poisoned.lock().unwrap();
            panic!("synthetic poisoned state");
        })
        .join();
        drop(LaunchGuard {
            target: target.clone(),
            generation,
        });
        server::wait_teardowns(&target).await;
        assert!(exit.exited());
        {
            let mut model = target.lock().unwrap_or_else(|e| e.into_inner());
            assert_eq!(model.lifecycle, server::Lifecycle::Stopped);
            assert!(model.child.is_none());
            assert!(model.api_key.is_empty());
            model.begin_launch();
        }
        drop(LaunchGuard {
            target: target.clone(),
            generation,
        });
        assert_eq!(
            target.lock().unwrap_or_else(|e| e.into_inner()).lifecycle,
            server::Lifecycle::Starting
        );
    }

    #[test]
    fn model_worker_uses_a_private_port_without_changing_saved_api_settings() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let api_port = listener.local_addr().unwrap().port();
        let cfg = config::AppConfig {
            port: api_port,
            active_model: "synthetic.gguf".into(),
            ..Default::default()
        };
        let worker = private_worker_config(&cfg).unwrap();
        assert_ne!(worker.port, 0);
        assert_ne!(worker.port, api_port);
        assert_eq!(cfg.port, api_port);
        assert_eq!(worker.active_model, cfg.active_model);
        assert_eq!(
            config::execution::snapshot(&worker),
            config::execution::snapshot(&cfg)
        );
        assert!(std::net::TcpListener::bind(("127.0.0.1", worker.port)).is_ok());
    }

    #[tokio::test]
    async fn manual_unload_cancels_active_responses_in_default_and_named_models() {
        let state = AppState::default();
        let named = state.sessions.get_or_create("named", "Named").unwrap();
        let mut receivers = Vec::new();
        for target in [&state.server, &named.state] {
            let mut model = target.lock().unwrap();
            model.lifecycle = server::Lifecycle::Ready;
            model.model = "synthetic.gguf".into();
            model.execution = Some(config::AppConfig {
                active_model: "synthetic.gguf".into(),
                ..Default::default()
            });
            model.engine = Some(crate::providers::protocol::EngineInfo::llama(
                "synthetic.gguf",
                crate::providers::artifacts::Modalities::text_only(),
            ));
            model.begin_request();
            model.begin_frontend_request();
            receivers.push(model.subscribe_request_cancel());
        }
        for ((id, target), rx) in [("default", &state.server), ("named", &named.state)]
            .into_iter()
            .zip(receivers)
        {
            stop_session_by_id(&state, id).await.unwrap();
            assert!(*rx.borrow(), "unload must signal cancellation on {id}");
            let model = target.lock().unwrap();
            assert_eq!(model.lifecycle, server::Lifecycle::Stopped);
            assert!(model.model.is_empty());
            assert!(model.execution.is_none());
            assert!(model.engine.is_none());
            assert_eq!(model.active_requests, 0);
            assert_eq!(model.frontend_active_requests, 0);
        }
    }

    #[tokio::test]
    async fn model_unload_still_cancels_a_pending_load() {
        let state = AppState::default();
        let pending = state.sessions.begin_pending_start("default").unwrap();
        state.server.lock().unwrap().begin_launch();
        stop_session_by_id(&state, "default").await.unwrap();
        assert!(pending.cancel_flag().load(Ordering::Acquire));
        assert_eq!(
            state.server.lock().unwrap().lifecycle,
            server::Lifecycle::Stopped
        );
    }

    #[tokio::test]
    async fn loading_after_a_crash_can_be_cancelled_without_stale_request_counts() {
        let state = AppState::default();
        {
            let mut model = state.server.lock().unwrap();
            model.lifecycle = server::Lifecycle::Ready;
            model.active_requests = 2;
            assert!(server::reap_if_exited(&mut model, &state.err).is_none());
            assert_eq!(model.lifecycle, server::Lifecycle::Crashed);
            assert_eq!(model.active_requests, 0);
            // A recovered older state must also be cleared at the start of a
            // new generation, before spawning and attaching the child.
            model.active_requests = 1;
            model.begin_launch();
        }
        stop_session_by_id(&state, "default").await.unwrap();
        assert_eq!(
            state.server.lock().unwrap().lifecycle,
            server::Lifecycle::Stopped
        );
    }

    #[tokio::test]
    async fn default_idle_unload_spares_active_responses_and_clears_execution() {
        let state = AppState::default();
        {
            let mut model = state.server.lock().unwrap();
            model.lifecycle = server::Lifecycle::Ready;
            model.execution = Some(config::AppConfig {
                sleep_idle_seconds: 1,
                ..Default::default()
            });
            model.begin_request();
            model.last_activity_at = std::time::Instant::now() - Duration::from_secs(10);
        }
        assert!(!unload_idle_server(&state).await);
        {
            let mut model = state.server.lock().unwrap();
            model.end_request();
            model.last_activity_at = std::time::Instant::now() - Duration::from_secs(10);
        }
        assert!(unload_idle_server(&state).await);
        let model = state.server.lock().unwrap();
        assert_eq!(model.lifecycle, server::Lifecycle::Stopped);
        assert!(model.execution.is_none());
        assert!(model.api_key.is_empty());
        assert!(model.url.is_empty());
    }

    #[tokio::test]
    async fn public_api_and_its_key_survive_manual_and_idle_model_unload() {
        let state = AppState::default();
        let handle = crate::gateway::start(state.model_source(), state.api_key.clone(), 0)
            .await
            .unwrap();
        let url = format!("http://127.0.0.1:{}/v1/models", handle.port);
        state.gateway.lock().unwrap().replace(handle);
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        for idle in [false, true] {
            {
                let mut model = state.server.lock().unwrap();
                model.lifecycle = server::Lifecycle::Ready;
                model.url = "http://127.0.0.1:9/v1".into();
                model.api_key = "synthetic-worker-key".into();
                model.model = "synthetic.gguf".into();
                model.execution = Some(config::AppConfig {
                    sleep_idle_seconds: 1,
                    ..Default::default()
                });
                model.last_activity_at = std::time::Instant::now() - Duration::from_secs(10);
            }
            let loaded: serde_json::Value = client
                .get(&url)
                .bearer_auth(&*state.current_api_key())
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(loaded["data"].as_array().unwrap().len(), 1);

            if idle {
                assert!(unload_idle_server(&state).await);
            } else {
                stop_session_by_id(&state, "default").await.unwrap();
            }
            assert!(state.gateway.lock().unwrap().as_ref().unwrap().is_running());
            let empty: serde_json::Value = client
                .get(&url)
                .bearer_auth(&*state.current_api_key())
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(empty["data"], serde_json::json!([]));
        }
        let handle = state.gateway.lock().unwrap().take().unwrap();
        crate::gateway::stop(handle).await;
    }

    #[test]
    fn launch_activity_guard_checks_only_the_target_session() {
        // Sessions always load alongside each other, so a response on one
        // session never blocks loading another.
        let state = AppState::default();
        let work = state.sessions.get_or_create("work", "Work").unwrap();
        {
            let mut server = work.state.lock().unwrap();
            server.lifecycle = server::Lifecycle::Ready;
            server.active_requests = 1;
        }
        assert!(ensure_no_active_requests(&state, "work").is_err());
        assert!(ensure_no_active_requests(&state, "default").is_ok());
        assert!(ensure_no_active_requests(&state, "other").is_ok());
        assert_eq!(work.state.lock().unwrap().active_requests, 1);
        assert_eq!(
            work.state.lock().unwrap().lifecycle,
            server::Lifecycle::Ready
        );

        work.state.lock().unwrap().active_requests = 0;
        {
            let mut default = state.server.lock().unwrap();
            default.lifecycle = server::Lifecycle::Ready;
            default.begin_request();
        }
        assert!(ensure_no_active_requests(&state, "default").is_err());
        assert!(ensure_no_active_requests(&state, "work").is_ok());
    }

    #[tokio::test]
    async fn prepared_launch_rechecks_activity_before_replacing_its_target() {
        let state = AppState::default();
        assert!(ensure_no_active_requests(&state, "default").is_ok());
        {
            let mut current = state.server.lock().unwrap();
            current.lifecycle = server::Lifecycle::Ready;
            current.model = "current.gguf".into();
            current.begin_request();
        }
        let prepared = PreparedLaunch {
            cfg: config::AppConfig::default(),
            gpu: gpu::ResolvedGpu::default(),
            capabilities: None,
        };
        let result = start_on_target(
            &state,
            session::DEFAULT_SESSION_ID,
            &state.server,
            &state.err,
            prepared,
            &Arc::new(AtomicBool::new(false)),
            None,
        )
        .await;
        assert!(result.unwrap_err().message.contains("active response"));
        let current = state.server.lock().unwrap();
        assert_eq!(current.lifecycle, server::Lifecycle::Ready);
        assert_eq!(current.model, "current.gguf");
        assert_eq!(current.active_requests, 1);
    }

    #[tokio::test]
    async fn invalid_replacement_keeps_current_and_other_sessions_untouched() {
        let state = AppState::default();
        {
            let mut current = state.server.lock().unwrap();
            current.lifecycle = server::Lifecycle::Ready;
            current.model = "current.gguf".into();
            current.execution = Some(config::AppConfig {
                active_model: "current.gguf".into(),
                ..Default::default()
            });
        }
        let other = state.sessions.get_or_create("other", "Other").unwrap();
        other.state.lock().unwrap().lifecycle = server::Lifecycle::Ready;
        let replacement = config::AppConfig {
            active_backend: "cpu".into(),
            active_build: "b123".into(),
            ..config::AppConfig::default()
        };
        let result =
            prepare_launch(&state, replacement, true, &Arc::new(AtomicBool::new(false))).await;
        assert!(result
            .err()
            .unwrap()
            .message
            .contains("select a GGUF model"));
        let current = state.server.lock().unwrap();
        assert_eq!(current.lifecycle, server::Lifecycle::Ready);
        assert_eq!(current.model, "current.gguf");
        assert_eq!(
            current.execution.as_ref().unwrap().active_model,
            "current.gguf"
        );
        assert_eq!(
            other.state.lock().unwrap().lifecycle,
            server::Lifecycle::Ready
        );
    }

    #[test]
    fn activity_targets_never_fall_back_from_an_unknown_named_session() {
        let state = AppState::default();
        let named = state.sessions.get_or_create("named", "Named").unwrap();
        assert!(Arc::ptr_eq(
            &activity_target(&state, None).unwrap(),
            &state.server
        ));
        assert!(Arc::ptr_eq(
            &activity_target(&state, Some("default")).unwrap(),
            &state.server
        ));
        assert!(Arc::ptr_eq(
            &activity_target(&state, Some("named")).unwrap(),
            &named.state
        ));
        assert!(activity_target(&state, Some("missing")).is_err());
    }

    #[tokio::test]
    async fn named_idle_policy_uses_live_settings_and_spares_active_requests() {
        let state = AppState::default();
        let idle = state.sessions.get_or_create("idle", "Idle").unwrap();
        let busy = state.sessions.get_or_create("busy", "Busy").unwrap();
        for entry in [&idle, &busy] {
            let mut server = entry.state.lock().unwrap();
            server.lifecycle = server::Lifecycle::Ready;
            server.execution = Some(config::AppConfig {
                sleep_idle_seconds: 1,
                ..Default::default()
            });
            server.last_activity_at = std::time::Instant::now() - Duration::from_secs(10);
        }
        busy.state.lock().unwrap().active_requests = 1;
        unload_idle_named_sessions(&state).await;
        assert_eq!(
            idle.state.lock().unwrap().lifecycle,
            server::Lifecycle::Stopped
        );
        assert!(idle.state.lock().unwrap().execution.is_none());
        assert_eq!(
            busy.state.lock().unwrap().lifecycle,
            server::Lifecycle::Ready
        );
    }

    #[tokio::test]
    async fn clear_frontend_activity_releases_leaked_ui_requests_without_dropping_gateway_leases() {
        let state = AppState::default();
        let named = state.sessions.get_or_create("named", "Named").unwrap();
        for target in [&state.server, &named.state] {
            let mut model = target.lock().unwrap();
            model.lifecycle = server::Lifecycle::Ready;
            model.model = "synthetic.gguf".into();
            model.begin_frontend_request();
            model.begin_request();
            assert_eq!(model.active_requests, 2);
            assert_eq!(model.frontend_active_requests, 1);
        }

        clear_frontend_activity(&state);

        for (id, target) in [("default", &state.server), ("named", &named.state)] {
            {
                let model = target.lock().unwrap();
                assert_eq!(model.frontend_active_requests, 0);
                assert_eq!(model.active_requests, 1);
            }
            let err = ensure_no_active_requests(&state, id).unwrap_err();
            assert_eq!(err.kind, crate::error::ErrorKind::Busy);
            assert!(err.message.contains("active response"));

            target.lock().unwrap().end_request();
            ensure_no_active_requests(&state, id).unwrap();
            stop_session_by_id(&state, id).await.unwrap();
            assert_eq!(target.lock().unwrap().lifecycle, server::Lifecycle::Stopped);
        }
    }

    #[test]
    fn extra_frontend_end_never_underflows_gateway_active_requests() {
        let mut model = server::ServerState::default();
        model.lifecycle = server::Lifecycle::Ready;
        model.begin_request();
        model.begin_frontend_request();
        assert_eq!(model.active_requests, 2);
        assert_eq!(model.frontend_active_requests, 1);

        model.end_frontend_request();
        model.end_frontend_request();
        assert_eq!(model.frontend_active_requests, 0);
        assert_eq!(model.active_requests, 1);
    }

    #[tokio::test]
    async fn matching_preflight_handoff_reuses_gpu_and_capabilities_without_reprobing() {
        let root = std::env::temp_dir().join(format!("aiolm-handoff-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let model = root.join("model.gguf");
        std::fs::write(
            &model,
            crate::gguf::fixture::file(
                &[(
                    "general.architecture".into(),
                    crate::gguf::fixture::Value::Str("llama"),
                )],
                &[],
            ),
        )
        .unwrap();
        let cfg = config::AppConfig {
            active_backend: "vulkan".into(),
            active_build: "b999999".into(),
            active_model: model.to_string_lossy().into_owned(),
            ..Default::default()
        };
        let state = AppState::default();
        let expected_gpu = gpu::ResolvedGpu {
            device_flag: Some("Vulkan0".into()),
            ..Default::default()
        };
        let expected_caps = crate::runtime::RuntimeCapabilities {
            backend: "vulkan".into(),
            build: "b999999".into(),
            executable: "llama-server".into(),
            state: "available".into(),
            version: "test".into(),
            flags: vec!["--model".into()],
            server_help: "--model FILE".into(),
            supports_dflash: false,
            devices: vec!["Vulkan0: Synthetic".into()],
            diagnostics: vec![],
            bench_available: false,
        };
        let mut normalized = cfg.clone();
        normalized.normalize();
        state
            .launch_jobs
            .store_handoff(
                "handoff-match",
                crate::launch_jobs::PreflightHandoff {
                    execution: config::execution::snapshot(&normalized),
                    gpu: expected_gpu.clone(),
                    capabilities: Some(expected_caps.clone()),
                    completed_at: std::time::Instant::now(),
                    lease: None,
                },
            )
            .unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let prepared = prepare_launch_for_operation(
            &state,
            cfg.clone(),
            false,
            &cancel,
            Some("handoff-match"),
        )
        .await
        .expect("matching handoff succeeds without invoking a missing runtime binary");
        assert_eq!(prepared.gpu, expected_gpu);
        assert_eq!(
            prepared.capabilities.as_ref().map(|caps| &caps.devices),
            Some(&expected_caps.devices)
        );
        // Consumed once, so a second start without a new preflight falls back to runtime probe.
        let fallback_error = prepare_launch_for_operation(
            &state,
            cfg.clone(),
            false,
            &cancel,
            Some("handoff-match"),
        )
        .await
        .err()
        .expect("consumed handoff must fall back to full runtime validation");
        assert!(
            fallback_error.message.contains("failed preflight")
                || fallback_error.message.contains("not installed"),
            "{fallback_error}"
        );

        // Mismatched execution settings invalidate the handoff and fall back to validation.
        state
            .launch_jobs
            .store_handoff(
                "handoff-mismatch",
                crate::launch_jobs::PreflightHandoff {
                    execution: config::execution::snapshot(&normalized),
                    gpu: expected_gpu,
                    capabilities: Some(expected_caps),
                    completed_at: std::time::Instant::now(),
                    lease: None,
                },
            )
            .unwrap();
        let mut changed = cfg;
        changed.ctx_size = 8192;
        let mismatch_error =
            prepare_launch_for_operation(&state, changed, false, &cancel, Some("handoff-mismatch"))
                .await
                .err()
                .expect("mismatched config must not reuse handoff");
        assert!(
            mismatch_error.message.contains("failed preflight")
                || mismatch_error.message.contains("not installed"),
            "{mismatch_error}"
        );
        assert!(state.launch_jobs.take_handoff("handoff-mismatch").is_none());

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn ensure_model_files_available_rejects_updating_roles_and_allows_unrelated_models() {
        let state = AppState::default();
        let root = std::env::temp_dir().join(format!("aiolm-launch-upd-{}", uuid::Uuid::new_v4()));
        let root_str = root.to_string_lossy().into_owned();
        let updating_dir = root.join("hf/owner/updating");
        let other_dir = root.join("hf/owner/other");
        std::fs::create_dir_all(&updating_dir).unwrap();
        std::fs::create_dir_all(&other_dir).unwrap();

        let shard_1 = updating_dir.join("m-00001-of-00002.gguf");
        let shard_2 = updating_dir.join("m-00002-of-00002.gguf");
        let companion_gguf = updating_dir.join("sibling.gguf");
        let other_model = other_dir.join("other.gguf");
        for file in [&shard_1, &shard_2, &companion_gguf, &other_model] {
            std::fs::write(file, b"synthetic").unwrap();
        }

        let shard_1_str = shard_1.to_string_lossy().into_owned();
        let shard_2_str = shard_2.to_string_lossy().into_owned();
        let companion_gguf_str = companion_gguf.to_string_lossy().into_owned();
        let other_str = other_model.to_string_lossy().into_owned();

        let targets =
            crate::download_jobs::update_target_keys(&shard_1_str, &root_str, true).unwrap();
        let _lease = state
            .download_jobs
            .begin_update("upd-launch-test", targets)
            .unwrap();

        // Unrelated model and a normal download-only target are allowed.
        let dl_targets =
            crate::download_jobs::gguf_target_keys("owner/other", "other.gguf", &root_str, false)
                .unwrap();
        let _dl = state.download_jobs.begin("dl-other", dl_targets).unwrap();
        let ok_cfg = config::AppConfig {
            active_model: other_str.clone(),
            ..Default::default()
        };
        assert!(ensure_model_files_available(&state, &ok_cfg).is_ok());

        // Primary shard, second shard, mmproj, draft, enabled LoRA, and provider_options are blocked.
        let mut opt_map = serde_json::Map::new();
        opt_map.insert("draft".into(), serde_json::json!(shard_2_str));
        let blocked_configs = [
            config::AppConfig {
                active_model: shard_1_str.clone(),
                ..Default::default()
            },
            config::AppConfig {
                active_model: shard_2_str.clone(),
                ..Default::default()
            },
            config::AppConfig {
                active_model: other_str.clone(),
                mmproj: shard_1_str.clone(),
                ..Default::default()
            },
            config::AppConfig {
                active_model: other_str.clone(),
                spec_draft_model: shard_2_str.clone(),
                ..Default::default()
            },
            config::AppConfig {
                active_model: other_str.clone(),
                lora_adapters: vec![config::LoraAdapterConfig {
                    path: shard_1_str.clone(),
                    scale: 1.0,
                    enabled: true,
                }],
                ..Default::default()
            },
            config::AppConfig {
                active_model: other_str.clone(),
                provider_options: [("vllm".into(), opt_map)].into(),
                ..Default::default()
            },
        ];
        for cfg in &blocked_configs {
            let err = ensure_model_files_available(&state, cfg).unwrap_err();
            assert_eq!(err.kind, crate::error::ErrorKind::Busy);
        }

        // Disabled LoRA does not block.
        let disabled_lora = config::AppConfig {
            active_model: other_str,
            lora_adapters: vec![config::LoraAdapterConfig {
                path: shard_1_str,
                scale: 1.0,
                enabled: false,
            }],
            ..Default::default()
        };
        assert!(ensure_model_files_available(&state, &disabled_lora).is_ok());

        // Same-folder sibling GGUF is allowed on llama.cpp, blocked on non-llama.cpp when companions=true.
        let sibling_llama = config::AppConfig {
            active_provider: "llama.cpp".into(),
            active_model: companion_gguf_str.clone(),
            ..Default::default()
        };
        assert!(ensure_model_files_available(&state, &sibling_llama).is_ok());
        let sibling_vllm = config::AppConfig {
            active_provider: "vllm".into(),
            active_model: companion_gguf_str,
            ..Default::default()
        };
        assert_eq!(
            ensure_model_files_available(&state, &sibling_vllm)
                .unwrap_err()
                .kind,
            crate::error::ErrorKind::Busy
        );

        let _ = std::fs::remove_dir_all(root);
    }
}

#[cfg(all(test, any(unix, windows)))]
mod launch_preparation_tests;

#[cfg(test)]
mod scoped_launch_tests;
