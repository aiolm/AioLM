//! Launch preflight ownership and explicit model verification commands.
//! Typed cancellation and admission errors cross IPC without changing diagnostic text.
use crate::error::AppError;
use crate::launch_validation::{validate_launch_detailed, validate_start_config};
use crate::{config, gpu, hardware, runtime, state::AppState};
use std::sync::atomic::Ordering;
use tauri::State;

#[tauri::command]
pub(crate) async fn preflight_launch(
    state: State<'_, AppState>,
    cfg: config::AppConfig,
    operation_id: Option<String>,
    session_id: Option<String>,
) -> Result<config::AppConfig, AppError> {
    run_launch_preflight(&state, cfg, operation_id, session_id).await
}

/// `session_id` names the session this preflight prepares a load for. The
/// load is then reported as starting from the preflight on, instead of only
/// once its start command arrives, and stopping that session cancels it.
async fn run_launch_preflight(
    state: &AppState,
    mut cfg: config::AppConfig,
    operation_id: Option<String>,
    session_id: Option<String>,
) -> Result<config::AppConfig, AppError> {
    let has_operation_id = operation_id.is_some();
    let op_id = operation_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let job = state.launch_jobs.begin(op_id.clone())?;
    if state.exiting.load(Ordering::Acquire) || job.cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled("server start cancelled"));
    }
    super::server::ensure_not_updating(state, &cfg)?;
    let target = session_id.map(|id| match id.trim() {
        "" => crate::session::DEFAULT_SESSION_ID.to_string(),
        trimmed => trimmed.to_string(),
    });
    let launch = crate::session::PendingLaunch::new(
        &cfg.active_model,
        has_operation_id.then_some(op_id.as_str()),
    );
    let _preflight = target
        .as_deref()
        .map(|id| {
            state
                .sessions
                .track_pending_launch(id, job.cancel.clone(), launch.clone())
        })
        .transpose()?;
    // Re-check after registering the pending launch so a concurrent update that
    // started before registration cannot race validation or handoff.
    super::server::ensure_not_updating(state, &cfg)?;
    let result = validate_launch_detailed(&mut cfg, Some(&job.cancel), false).await;
    // A cancellation racing a successful probe must not publish settings for
    // the caller to save or use to replace a running model.
    if state.exiting.load(Ordering::Acquire) || job.cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled("server start cancelled"));
    }
    let validated = result?;
    if has_operation_id {
        let completed_at = std::time::Instant::now();
        // Registered before the preflight's own request is released, so the
        // target never reads as stopped between the two.
        let lease = target
            .as_deref()
            .map(|id| {
                state.sessions.begin_pending_launch(
                    id,
                    crate::session::PendingLaunch {
                        expires_at: Some(completed_at + crate::launch_jobs::PREFLIGHT_HANDOFF_TTL),
                        ..launch
                    },
                )
            })
            .transpose()?;
        if !state.launch_jobs.store_handoff(
            &op_id,
            crate::launch_jobs::PreflightHandoff {
                execution: config::execution::snapshot(&cfg),
                gpu: validated.gpu,
                capabilities: validated.capabilities,
                hardware_fingerprint: validated.hardware_fingerprint,
                completed_at,
                lease,
            },
        )? {
            return Err(AppError::cancelled("server start cancelled"));
        }
    }
    Ok(cfg)
}

#[tauri::command]
pub(crate) fn preflight_launch_cancel(
    state: State<'_, AppState>,
    operation_id: String,
) -> Result<(), AppError> {
    state.launch_jobs.cancel(&operation_id)
}

/// Cancel only this operation's preflight and native launch generation.
#[tauri::command]
pub(crate) fn launch_cancel(
    state: State<'_, AppState>,
    operation_id: String,
    session_id: Option<String>,
) -> Result<(), AppError> {
    super::server::cancel_launch_operation(&state, &operation_id, session_id.as_deref())
}

/// Accept a blocked GPU placement and let it start anyway.
///
/// The refusal prints the key for the exact combination it measured; nothing
/// else unlocks, so agreeing to run one known-bad setup cannot quietly cover a
/// different runtime, GPU selection, or machine.
#[tauri::command]
pub(crate) async fn allow_verification_override(key: String) -> Result<(), AppError> {
    crate::verify::allow_override(&key)
}

/// Score the selected model's own weights on the selected devices against the
/// host, and store the verdict.
///
/// Opt-in on purpose: streaming the user's weights twice can take minutes
/// rather than seconds, so nothing calls it automatically. Stored failures
/// still block matching launches unless overridden.
#[tauri::command]
pub(crate) async fn verify_model_deeply(
    state: State<'_, AppState>,
    mut cfg: config::AppConfig,
) -> Result<crate::verify::Record, AppError> {
    crate::providers::adapter::require_feature(
        &cfg,
        crate::providers::adapter::RuntimeFeature::DeepVerification,
    )
    .map_err(AppError::validation)?;
    let _operation = begin_deep_verification(&state)?;
    cfg.normalize();
    cfg.validate().map_err(AppError::validation)?;
    super::server::ensure_not_updating(&state, &cfg)?;
    if crate::providers::provider_of(&cfg) != crate::providers::ProviderId::Llama {
        return crate::verify::engine::run_deep(&cfg, state.verify_cancel.clone()).await;
    }
    validate_start_config(&mut cfg)?;
    let capabilities =
        runtime::probe_for_launch(&cfg.active_backend, &cfg.active_build, None).await?;
    let profile = hardware::detect();
    let resolved = gpu::resolve_with_runtime_devices(
        &cfg.gpu,
        &cfg.active_backend,
        &profile,
        &capabilities.devices,
    )
    .map_err(AppError::validation)?;
    crate::verify::run_deep(
        &cfg,
        &resolved,
        &profile.fingerprint,
        &capabilities.devices,
        Some(&state.verify_cancel),
    )
    .await
}

/// Ask a deep verification in flight to stop. It reads the flag between passes
/// and between chunks, so a cancel is honoured without killing the process.
#[tauri::command]
pub(crate) fn verify_cancel(state: State<'_, AppState>) -> Result<(), AppError> {
    state.verify_cancel.store(true, Ordering::Release);
    Ok(())
}

fn begin_deep_verification(state: &AppState) -> Result<tokio::sync::MutexGuard<'_, ()>, AppError> {
    let operation = state
        .operation
        .try_lock()
        .map_err(|_| AppError::busy("another model operation is in progress"))?;
    if state.exiting.load(Ordering::Acquire) {
        return Err(AppError::cancelled("application is exiting"));
    }
    if state.runtime_changing() {
        return Err(AppError::busy(
            "wait for the runtime operation to finish before deep verification",
        ));
    }
    if super::runtimes::runtime_resources_in_use(state)? {
        return Err(AppError::busy(
            "stop all model sessions before deep verification",
        ));
    }
    // Only the run that owns the operation may clear a previous cancellation.
    state.verify_cancel.store(false, Ordering::Release);
    Ok(operation)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_queued_preflight_cancel_stops_before_validation_and_releases_its_owner() {
        let state = AppState::default();
        state.launch_jobs.cancel("queued-launch").unwrap();
        let result = run_launch_preflight(
            &state,
            config::AppConfig::default(),
            Some("queued-launch".into()),
            None,
        )
        .await;
        let error = result.unwrap_err();
        assert_eq!(error.message, "server start cancelled");
        assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
        let retry = state.launch_jobs.begin("queued-launch".into()).unwrap();
        assert!(!retry.cancel.load(Ordering::Acquire));
        // Existing cfg-only clients still enter the ordinary validation gate.
        let legacy = run_launch_preflight(&state, config::AppConfig::default(), None, None).await;
        assert!(legacy.is_err());
        assert_ne!(legacy.unwrap_err().kind, crate::error::ErrorKind::Cancelled);
    }

    #[tokio::test]
    async fn an_exiting_app_refuses_a_preflight_before_executing_the_runtime() {
        let state = AppState::default();
        state.begin_normal_exit();
        let result = run_launch_preflight(
            &state,
            config::AppConfig::default(),
            Some("exit-launch".into()),
            None,
        )
        .await;
        let error = result.unwrap_err();
        assert_eq!(error.message, "server start cancelled");
        assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
    }

    #[test]
    fn deep_verification_excludes_active_sessions_and_preserves_an_existing_run_cancellation() {
        let state = AppState::default();
        let first = begin_deep_verification(&state).unwrap();
        state.verify_cancel.store(true, Ordering::Release);
        assert_eq!(
            begin_deep_verification(&state).unwrap_err().kind,
            crate::error::ErrorKind::Busy
        );
        assert!(state.verify_cancel.load(Ordering::Acquire));
        drop(first);
        let named = state
            .sessions
            .get_or_create("synthetic", "Synthetic")
            .unwrap();
        named.state.lock().unwrap().lifecycle = crate::server::Lifecycle::Ready;
        let error = begin_deep_verification(&state).unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::Busy);
        assert!(error.message.contains("all model sessions"));
        assert!(state.verify_cancel.load(Ordering::Acquire));
        named.state.lock().unwrap().lifecycle = crate::server::Lifecycle::Stopped;
        state.runtime_busy.store(true, Ordering::Release);
        assert!(begin_deep_verification(&state).is_err());
        state.runtime_busy.store(false, Ordering::Release);
        state.exiting.store(true, Ordering::Release);
        assert!(begin_deep_verification(&state).is_err());
        state.exiting.store(false, Ordering::Release);
        let recovered = begin_deep_verification(&state).unwrap();
        assert!(!state.verify_cancel.load(Ordering::Acquire));
        drop(recovered);
    }

    #[tokio::test]
    async fn preflight_rejects_an_updating_model_without_registering_a_pending_launch() {
        let state = AppState::default();
        let root =
            std::env::temp_dir().join(format!("aiolm-preflight-upd-{}", uuid::Uuid::new_v4()));
        let model = root.join("hf/owner/alpha/model.gguf");
        std::fs::create_dir_all(model.parent().unwrap()).unwrap();
        std::fs::write(&model, b"synthetic").unwrap();
        let model_path = model.to_string_lossy().into_owned();
        let targets =
            crate::download_jobs::update_target_keys(&model_path, &root.to_string_lossy(), false)
                .unwrap();
        let _lease = state
            .download_jobs
            .begin_update("upd-preflight", targets)
            .unwrap();

        let cfg = config::AppConfig {
            active_model: model_path,
            ..Default::default()
        };
        let err = run_launch_preflight(
            &state,
            cfg,
            Some("op-preflight-upd".into()),
            Some("default".into()),
        )
        .await
        .unwrap_err();
        assert_eq!(err.kind, crate::error::ErrorKind::Busy);
        assert!(state.sessions.pending_launches().is_empty());

        let _ = std::fs::remove_dir_all(root);
    }
}
