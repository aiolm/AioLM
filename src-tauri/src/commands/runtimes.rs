//! Managed runtime installation, selection, diagnostics and transfer IPC.
use crate::{backends, config, error::AppError, gpu, hardware, runtime, state::AppState};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tauri::{Emitter, State};

pub(super) struct RuntimeBusyGuard {
    busy: Arc<AtomicBool>,
}

pub(super) fn runtime_resources_in_use(state: &AppState) -> Result<bool, String> {
    if state
        .server
        .lock()
        .map_err(|_| "server state lock was poisoned".to_string())?
        .lifecycle
        .blocks_resource_change()
    {
        return Ok(true);
    }
    for entry in state.sessions.entries() {
        if entry
            .state
            .lock()
            .map_err(|_| "server state lock was poisoned".to_string())?
            .lifecycle
            .blocks_resource_change()
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Claim `operation` before a runtime change checks `runtime_resources_in_use`.
/// A model download also holds `operation`, for its whole transfer, but it
/// already required every session to be stopped, keeps new starts waiting, and
/// touches no runtime files, so the change proceeds beside it. Any other holder
/// (a benchmark run or a model load) is rejected at once instead of queueing:
/// a queued change would stay silently pending for the whole run and then
/// apply long after the user asked, ignoring a cancel pressed meanwhile.
/// Callers hold `RuntimeBusyGuard` first, so no start can slip in once the
/// download ends.
pub(super) fn runtime_change_gate(
    state: &AppState,
) -> Result<Option<tokio::sync::MutexGuard<'_, ()>>, AppError> {
    if let Ok(guard) = state.operation.try_lock() {
        return Ok(Some(guard));
    }
    if state.model_download.load(Ordering::Acquire) {
        return Ok(None);
    }
    Err(AppError::busy(
        "wait for the current model or benchmark operation to finish before changing runtimes",
    ))
}

impl RuntimeBusyGuard {
    pub(super) fn acquire(busy: &Arc<AtomicBool>) -> Result<Self, AppError> {
        busy.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| Self { busy: busy.clone() })
            .map_err(|_| AppError::busy("another runtime operation is already in progress"))
    }
}

impl Drop for RuntimeBusyGuard {
    fn drop(&mut self) {
        self.busy.store(false, Ordering::Release);
    }
}

#[derive(serde::Serialize)]
pub(crate) struct DeviceReport {
    profile: hardware::DeviceProfile,
    backends: Vec<backends::BackendSuitability>,
    system_memory_bytes: Option<u64>,
}

/// Local hardware plus the backend verdicts derived from it. Detection is a
/// handful of registry reads, so it is recomputed per call rather than cached
/// into staleness when a GPU or driver changes.
#[tauri::command]
pub(crate) fn device_profile() -> DeviceReport {
    let profile = hardware::detect();
    let backends = backends::recommend(&profile);
    DeviceReport {
        profile,
        backends,
        system_memory_bytes: crate::hardware_memory::system_memory_bytes(),
    }
}

#[tauri::command]
pub(crate) async fn rt_list() -> Result<Vec<runtime::InstalledRuntime>, AppError> {
    tokio::task::spawn_blocking(runtime::list_installed)
        .await
        .map_err(|error| AppError::internal(format!("runtime list task failed: {error}")))
}

#[tauri::command]
pub(crate) async fn rt_latest(
    backend: String,
    refresh: bool,
) -> Result<runtime::LatestInfo, AppError> {
    if refresh {
        runtime::clear_api_cache();
    }
    runtime::latest_for(&backend).await
}

#[tauri::command]
pub(crate) async fn rt_install(
    state: State<'_, AppState>,
    app: tauri::AppHandle,
    backend: String,
    build: String,
) -> Result<runtime::InstalledRuntime, AppError> {
    let _runtime_busy = RuntimeBusyGuard::acquire(&state.runtime_busy)?;
    {
        let _operation = runtime_change_gate(&state)?;
        if runtime_resources_in_use(&state)? {
            return Err(AppError::busy("stop the server before changing runtimes"));
        }
    }
    runtime::validate_runtime_identifiers(&backend, &build)?;
    state.runtime_cancel.store(false, Ordering::Release);
    runtime::install(app, &backend, &build, state.runtime_cancel.clone()).await
}

/// Resolve a pull request for the confirmation dialog. Read-only: it touches
/// the GitHub API and nothing else, so it needs no operation lock.
#[tauri::command]
pub(crate) async fn rt_pr_preview(
    backend: String,
    source: String,
) -> Result<runtime::PullRequestPreview, AppError> {
    runtime::validate_source_build_backend(&backend)?;
    let preview = runtime::pull_request_preview(&backend, &source).await?;
    // A published artifact is already compiled and can be installed on a
    // machine with no CMake/compiler/SDK. If there is no matching artifact,
    // retain the local source-build preflight so the confirmation dialog never
    // promises an install that cannot start.
    if preview.artifact.is_none() {
        runtime::source_build_preflight(&backend).await.map_err(|error| {
            let message = if let Some(artifact_error) = preview.artifact_error.as_deref() {
                format!(
                    "prebuilt PR artifact lookup failed: {artifact_error}; local source build is unavailable: {error}"
                )
            } else {
                format!(
                    "no compatible prebuilt PR artifact is published for this PC, and local source build is unavailable: {error}"
                )
            };
            AppError::new(error.kind, message)
        })?;
    }
    Ok(preview)
}

#[tauri::command]
pub(crate) async fn rt_install_pr(
    state: State<'_, AppState>,
    app: tauri::AppHandle,
    backend: String,
    source: String,
    confirmed_commit: String,
) -> Result<runtime::InstalledRuntime, AppError> {
    let _runtime_busy = RuntimeBusyGuard::acquire(&state.runtime_busy)?;
    {
        let _operation = runtime_change_gate(&state)?;
        if runtime_resources_in_use(&state)? {
            return Err(AppError::busy("stop the server before changing runtimes"));
        }
    }
    // Re-validated here rather than trusted from the caller: the frontend's
    // checks are for the user's benefit, these are the ones that bind.
    runtime::validate_source_build_backend(&backend)?;
    runtime::pull_request_build_id(&source)?;
    state.runtime_cancel.store(false, Ordering::Release);
    runtime::install_pr(
        app,
        &backend,
        &source,
        &confirmed_commit,
        state.runtime_cancel.clone(),
    )
    .await
}

#[tauri::command]
pub(crate) async fn rt_export(
    state: State<'_, AppState>,
    app: tauri::AppHandle,
    backend: String,
    build: String,
) -> Result<runtime::RuntimeBundleInfo, AppError> {
    let _runtime_busy = RuntimeBusyGuard::acquire(&state.runtime_busy)?;
    {
        let _operation = runtime_change_gate(&state)?;
        if runtime_resources_in_use(&state)? {
            return Err(AppError::busy("stop the server before exporting a runtime"));
        }
    }
    runtime::validate_runtime_identifiers(&backend, &build)?;
    let suggested_name = format!("aiolm-runtime-{backend}-{build}.zip");
    let path = tokio::task::spawn_blocking(move || {
        rfd::FileDialog::new()
            .set_title("Export aiolm runtime bundle")
            .set_file_name(&suggested_name)
            .add_filter("aiolm runtime bundle", &["zip"])
            .save_file()
    })
    .await
    .map_err(|error| format!("runtime export picker failed: {error}"))?
    .ok_or_else(|| AppError::cancelled("runtime export cancelled"))?;
    state.runtime_cancel.store(false, Ordering::Release);
    let cancel = state.runtime_cancel.clone();
    let progress_build = build.clone();
    tokio::task::spawn_blocking(move || {
        runtime::export_bundle(
            &path,
            &backend,
            &build,
            &|phase, received, total| {
                let _ = app.emit(
                    "runtime-download-progress",
                    serde_json::json!({
                    "backend": "export",
                    "build": progress_build,
                        "phase": phase,
                        "received": received,
                        "total": total
                    }),
                );
            },
            &cancel,
        )
    })
    .await
    .map_err(|error| format!("runtime export task failed: {error}"))?
}

#[tauri::command]
pub(crate) async fn rt_import(
    state: State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<runtime::InstalledRuntime, AppError> {
    let _runtime_busy = RuntimeBusyGuard::acquire(&state.runtime_busy)?;
    {
        let _operation = runtime_change_gate(&state)?;
        if runtime_resources_in_use(&state)? {
            return Err(AppError::busy("stop the server before importing a runtime"));
        }
    }
    let path = tokio::task::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("Import aiolm runtime bundle")
            .add_filter("aiolm runtime bundle", &["zip"])
            .pick_file()
    })
    .await
    .map_err(|error| format!("runtime import picker failed: {error}"))?
    .ok_or_else(|| AppError::cancelled("runtime import cancelled"))?;
    state.runtime_cancel.store(false, Ordering::Release);
    let cancel = state.runtime_cancel.clone();
    let progress_app = app.clone();
    runtime::import_bundle(
        &path,
        &|phase, received, total| {
            let _ = progress_app.emit(
                "runtime-download-progress",
                serde_json::json!({
                    "backend": "import",
                    "build": "bundle",
                    "phase": phase,
                    "received": received,
                    "total": total
                }),
            );
        },
        cancel,
    )
    .await
}

#[tauri::command]
pub(crate) fn rt_cancel(state: State<'_, AppState>) {
    state.runtime_cancel.store(true, Ordering::Release);
}

/// Runtime archive downloads that stopped before their install finished
/// (cancelled mid-transfer, or cut off by quitting the app), most recent
/// first, with the partial bytes measured from disk. The next install of the
/// same runtime resumes these transfers byte-level; nothing here pauses or
/// restarts anything by itself.
#[tauri::command]
pub(crate) async fn rt_pending_downloads(
) -> Result<Vec<runtime::PendingRuntimeDownload>, AppError> {
    tokio::task::spawn_blocking(runtime::list_pending_downloads)
        .await
        .map_err(|error| {
            AppError::internal(format!("pending runtime downloads task failed: {error}"))
        })
}

/// Forget an interrupted runtime download and delete its partial archives.
/// Refused while any runtime operation holds the busy guard, so removal can
/// never race an install writing to the same deterministic paths, and an
/// entry whose identifiers cannot be trusted is rejected without deleting
/// anything: only paths re-derived from a valid entry are ever removed.
#[tauri::command]
pub(crate) async fn rt_discard_pending_download(
    state: State<'_, AppState>,
    id: String,
) -> Result<(), AppError> {
    let _runtime_busy = RuntimeBusyGuard::acquire(&state.runtime_busy)?;
    tokio::task::spawn_blocking(move || runtime::discard_pending_download(&id))
        .await
        .map_err(|error| {
            AppError::internal(format!("discard pending runtime download task failed: {error}"))
        })?
}

#[tauri::command]
pub(crate) async fn rt_uninstall(
    state: State<'_, AppState>,
    backend: String,
    build: String,
) -> Result<(), AppError> {
    let _runtime_busy = RuntimeBusyGuard::acquire(&state.runtime_busy)?;
    {
        let _operation = runtime_change_gate(&state)?;
        if runtime_resources_in_use(&state)? {
            return Err(AppError::busy("stop the server before changing runtimes"));
        }
    }
    let (removed_backend, removed_build) = (backend.clone(), build.clone());
    tokio::task::spawn_blocking(move || runtime::uninstall(&backend, &build))
        .await
        .map_err(|error| format!("runtime uninstall task failed: {error}"))??;
    // The runtime a model launches with is part of its profile, so removing the
    // build has to reach every profile naming it. Done after the files are gone:
    // a failed uninstall must leave the settings describing what is still there.
    let _config_write = state.config_write.lock().await;
    tokio::task::spawn_blocking(move || {
        let mut cfg = config::load_result()?;
        if config::profiles::forget_runtime(&mut cfg, &removed_backend, &removed_build) {
            config::save(&cfg)?;
        }
        Ok::<(), String>(())
    })
    .await
    .map_err(|error| format!("runtime profile cleanup task failed: {error}"))??;
    Ok(())
}

/// Re-point `cfg.gpu` at the backend the config is moving to.
///
/// A saved selection names devices inside the previous backend's own
/// enumeration, which the new one does not answer to. Translating it here,
/// while both device lists are available, is what keeps a placement from
/// looking fine in settings and then failing at launch. `cfg` still carries the
/// backend being left, so callers apply this before they overwrite it.
async fn realign_gpu_placement(cfg: &mut config::AppConfig, backend: &str, devices: &[String]) {
    if cfg.active_backend != backend && !cfg.gpu.is_empty() {
        let previous = match runtime::probe(&cfg.active_backend, &cfg.active_build).await {
            Ok(previous) => previous.devices,
            Err(_) => Vec::new(),
        };
        let remapped =
            gpu::remap_runtime_devices(&cfg.gpu, &cfg.active_backend, &previous, backend, devices);
        cfg.gpu = remapped.placement;
    }
    // Leave the runtime with a placement it can actually resolve. An empty
    // selection means "whatever the backend picks", which this app refuses for
    // indistinguishable cards anyway, so a selection that did not survive the
    // switch — or was never made — becomes every device this runtime reports.
    if cfg.gpu.gpu_ids.is_empty() {
        cfg.gpu.gpu_ids = gpu::select_all_runtime_devices(backend, devices);
    }
}

/// Apply the same realignment to a config saved from somewhere other than the
/// runtimes panel.
///
/// Model settings carries its own runtime picker, so a backend switch reaches
/// `save_config` without ever passing through `rt_select`. Without this the
/// placement kept the old backend's device names, which the GPU panel reported
/// as "references a GPU that is not detected" until the user reselected by
/// hand. A probe failure leaves the placement untouched: a config may name a
/// runtime that is not installed yet, and guessing at devices would be worse
/// than carrying the selection forward unchanged.
pub(crate) async fn realign_saved_gpu_placement(
    previous: &config::AppConfig,
    cfg: &mut config::AppConfig,
) {
    if !needs_saved_gpu_realignment(previous, cfg) {
        return;
    }
    let Ok(capabilities) = runtime::probe(&cfg.active_backend, &cfg.active_build).await else {
        return;
    };
    let (backend, build) = (cfg.active_backend.clone(), cfg.active_build.clone());
    cfg.active_backend = previous.active_backend.clone();
    cfg.active_build = previous.active_build.clone();
    realign_gpu_placement(cfg, &backend, &capabilities.devices).await;
    cfg.active_backend = backend;
    cfg.active_build = build;
}

fn needs_saved_gpu_realignment(previous: &config::AppConfig, cfg: &config::AppConfig) -> bool {
    // These backend/device names belong to the managed llama.cpp adapter.
    // Other adapters retain dormant legacy fields in project/profile snapshots;
    // changing those fields must not probe llama.cpp or replace their placement.
    use crate::providers::{provider_of, ProviderId};
    provider_of(previous) == ProviderId::Llama
        && provider_of(cfg) == ProviderId::Llama
        && previous.active_backend != cfg.active_backend
}

#[tauri::command]
pub(crate) async fn rt_probe(
    backend: String,
    build: String,
) -> Result<runtime::RuntimeCapabilities, AppError> {
    runtime::probe(&backend, &build).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_gpu_realignment_only_translates_between_llama_backends() {
        let mut previous = config::AppConfig {
            active_backend: "rocm".into(),
            ..Default::default()
        };
        let mut next = previous.clone();
        next.active_backend = "vulkan".into();
        assert!(needs_saved_gpu_realignment(&previous, &next));
        assert!(!needs_saved_gpu_realignment(&previous, &previous));
        for provider in ["custom.personal", "vllm", "mlx-vlm"] {
            next.active_provider = provider.into();
            assert!(!needs_saved_gpu_realignment(&previous, &next));
            previous.active_provider = provider.into();
            assert!(!needs_saved_gpu_realignment(&previous, &next));
            next.active_provider = "llama.cpp".into();
            assert!(!needs_saved_gpu_realignment(&previous, &next));
            previous.active_provider = "llama.cpp".into();
        }
    }

    #[test]
    fn runtime_mutations_check_named_sessions_as_well_as_default() {
        let state = AppState::default();
        assert!(!runtime_resources_in_use(&state).unwrap());
        let named = state.sessions.get_or_create("named", "Named").unwrap();
        named.state.lock().unwrap().lifecycle = crate::server::Lifecycle::Ready;
        assert!(runtime_resources_in_use(&state).unwrap());
        named.state.lock().unwrap().lifecycle = crate::server::Lifecycle::Stopped;
        assert!(!runtime_resources_in_use(&state).unwrap());
        state.server.lock().unwrap().lifecycle = crate::server::Lifecycle::Starting;
        assert!(runtime_resources_in_use(&state).unwrap());
    }

    #[test]
    fn runtime_busy_guard_releases_on_every_exit_path() {
        let busy = Arc::new(AtomicBool::new(false));
        for _ in 0..3 {
            {
                let guard = super::RuntimeBusyGuard::acquire(&busy).expect("acquire runtime");
                let error = super::RuntimeBusyGuard::acquire(&busy)
                    .err()
                    .expect("busy guard");
                assert_eq!(error.kind, crate::error::ErrorKind::Busy);
                assert_eq!(
                    error.message,
                    "another runtime operation is already in progress"
                );
                // Dropping this guard models success, an error, and a
                // cancellation unwinding the async install future.
                drop(guard);
            }
            assert!(!busy.load(std::sync::atomic::Ordering::Acquire));
        }
    }
}
