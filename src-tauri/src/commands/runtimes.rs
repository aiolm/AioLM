//! Managed runtime installation, selection, diagnostics and transfer IPC.
use crate::{backends, config, error::AppError, gpu, hardware, runtime, state::AppState};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tauri::{Emitter, State};

pub(super) struct RuntimeBusyGuard {
    busy: Arc<AtomicBool>,
    work: Arc<crate::state::RuntimeWork>,
    install: bool,
}

/// Holds one runtime's removal; see [`crate::state::RuntimeWork`].
pub(super) struct RuntimeRemovalGuard {
    work: Arc<crate::state::RuntimeWork>,
    target: String,
}

/// The key a llama.cpp build is installed and removed under. Builds live in
/// directories, so names that differ only in case are the same build on a
/// case-insensitive file system.
pub(super) fn llama_runtime_key(backend: &str, build: &str) -> String {
    format!("llama.cpp:{}/{}", backend.trim(), build.trim()).to_lowercase()
}

/// The key a provider runtime is removed under.
pub(super) fn provider_runtime_key(provider: &str, runtime_id: &str) -> String {
    format!("{}:{}", provider.trim(), runtime_id.trim()).to_lowercase()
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

/// Error code the frontend localizes when a change is refused because a model
/// is using the build it would replace or remove.
const RUNTIME_IN_USE: &str = "runtime_in_use";

/// Whether a model process that is running, starting or stopping may be using
/// the llama.cpp build `backend`/`build`. Installing or removing a build only
/// touches that build's own directory, so a model serving from another build
/// or another engine does not hold either back. A process whose launch
/// settings are not known yet could be using any build and counts as a user.
fn llama_runtime_in_use(state: &AppState, backend: &str, build: &str) -> Result<bool, String> {
    let target = llama_runtime_key(backend, build);
    let uses = |server: &crate::server::ServerState| {
        server.lifecycle.blocks_resource_change()
            && (server.execution.is_none()
                || server
                    .llama_runtime()
                    .is_some_and(|(backend, build)| llama_runtime_key(backend, build) == target))
    };
    if uses(
        &*state
            .server
            .lock()
            .map_err(|_| "server state lock was poisoned".to_string())?,
    ) {
        return Ok(true);
    }
    for entry in state.sessions.entries() {
        if uses(
            &*entry
                .state
                .lock()
                .map_err(|_| "server state lock was poisoned".to_string())?,
        ) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Claim `operation` before a runtime change checks which models use runtimes.
/// Model downloads no longer hold the gate (they run beside loaded models), so
/// only a benchmark run or a model load can be holding it. Those reject the
/// change at once instead of queueing: a queued change would stay silently
/// pending for the whole run and then apply long after the user asked,
/// ignoring a cancel pressed meanwhile.
/// Callers hold `RuntimeBusyGuard` first, so no start can slip in meanwhile.
pub(super) fn runtime_change_gate(
    state: &AppState,
) -> Result<Option<tokio::sync::MutexGuard<'_, ()>>, AppError> {
    state.operation.try_lock().map(Some).map_err(|_| {
        AppError::busy(
            "wait for the current model or benchmark operation to finish before changing runtimes",
        )
    })
}

impl RuntimeBusyGuard {
    /// Claim exclusive runtime work. Refused while another runtime operation
    /// or a removal runs.
    pub(super) fn acquire(state: &AppState) -> Result<Self, AppError> {
        Self::claim(state, None)
    }

    /// Claim a download install of the runtime `target` names (`None` for a
    /// runtime created under a fresh id). Removals of other runtimes may run
    /// beside it; one of `target` itself refuses it.
    pub(super) fn acquire_install(
        state: &AppState,
        target: Option<String>,
    ) -> Result<Self, AppError> {
        Self::claim(state, Some(target))
    }

    fn claim(state: &AppState, install: Option<Option<String>>) -> Result<Self, AppError> {
        state
            .runtime_busy
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| AppError::busy("another runtime operation is already in progress"))?;
        let mut guard = Self {
            busy: state.runtime_busy.clone(),
            work: state.runtime_work.clone(),
            install: false,
        };
        let refusal = {
            let mut work = state.runtime_work.lock();
            match install {
                None if !work.removing.is_empty() => Some(AppError::busy(
                    "wait for the runtime removal to finish before changing runtimes",
                )),
                Some(Some(target)) if work.removing.contains(&target) => Some(AppError::busy(
                    "this runtime is being removed; install it again once the removal finishes",
                )),
                None => None,
                Some(target) => {
                    work.installing = Some(target);
                    guard.install = true;
                    None
                }
            }
        };
        match refusal {
            // Dropping the guard hands `runtime_busy` back.
            Some(error) => Err(error),
            None => Ok(guard),
        }
    }
}

impl Drop for RuntimeBusyGuard {
    fn drop(&mut self) {
        // Withdraw the install target before the flag, so a removal never
        // sees the flag set without knowing whether it may run beside it.
        if self.install {
            self.work.lock().installing = None;
        }
        self.busy.store(false, Ordering::Release);
    }
}

impl RuntimeRemovalGuard {
    /// Claim the removal of `target`: refused while exclusive runtime work
    /// runs, or a download installs `target` itself.
    pub(super) fn acquire(state: &AppState, target: String) -> Result<Self, AppError> {
        let mut work = state.runtime_work.lock();
        if work.removing.contains(&target) {
            return Err(AppError::busy("this runtime is already being removed"));
        }
        if state.runtime_busy.load(Ordering::Acquire) {
            match &work.installing {
                Some(Some(installing)) if *installing == target => {
                    return Err(AppError::busy(
                        "stop or pause this runtime's download before removing it",
                    ))
                }
                Some(_) => {}
                None => {
                    return Err(AppError::busy(
                        "another runtime operation is already in progress",
                    ))
                }
            }
        }
        work.removing.push(target.clone());
        Ok(Self {
            work: state.runtime_work.clone(),
            target,
        })
    }
}

impl Drop for RuntimeRemovalGuard {
    fn drop(&mut self) {
        let mut work = self.work.lock();
        if let Some(index) = work.removing.iter().position(|item| *item == self.target) {
            work.removing.swap_remove(index);
        }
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
pub(crate) async fn device_profile() -> Result<DeviceReport, AppError> {
    tokio::task::spawn_blocking(|| {
        let profile = hardware::detect();
        let mut backends = backends::recommend(&profile);
        runtime::annotate_backend_prerequisites(&mut backends);
        DeviceReport {
            profile,
            backends,
            system_memory_bytes: crate::hardware::memory::system_memory_bytes(),
        }
    })
    .await
    .map_err(AppError::from)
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
    let _runtime_busy =
        RuntimeBusyGuard::acquire_install(&state, Some(llama_runtime_key(&backend, &build)))?;
    {
        let _operation = runtime_change_gate(&state)?;
        if llama_runtime_in_use(&state, &backend, &build)? {
            return Err(AppError::busy(
                "unload the model using this runtime before reinstalling it",
            )
            .with_code(RUNTIME_IN_USE));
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
    let _runtime_busy = RuntimeBusyGuard::acquire(&state)?;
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
    let _runtime_busy = RuntimeBusyGuard::acquire(&state)?;
    {
        let _operation = runtime_change_gate(&state)?;
        if runtime_resources_in_use(&state)? {
            return Err(AppError::busy("stop the server before exporting a runtime"));
        }
    }
    runtime::validate_runtime_identifiers(&backend, &build)?;
    let suggested_name = format!("aiolm-runtime-{backend}-{build}.zip");
    let path = rfd::AsyncFileDialog::new()
        .set_title("Export aiolm runtime bundle")
        .set_file_name(&suggested_name)
        .add_filter("aiolm runtime bundle", &["zip"])
        .save_file()
        .await
        .map(|handle| handle.path().to_path_buf())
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
    let _runtime_busy = RuntimeBusyGuard::acquire(&state)?;
    {
        let _operation = runtime_change_gate(&state)?;
        if runtime_resources_in_use(&state)? {
            return Err(AppError::busy("stop the server before importing a runtime"));
        }
    }
    let path = rfd::AsyncFileDialog::new()
        .set_title("Import aiolm runtime bundle")
        .add_filter("aiolm runtime bundle", &["zip"])
        .pick_file()
        .await
        .map(|handle| handle.path().to_path_buf())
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
pub(crate) async fn rt_pending_downloads() -> Result<Vec<runtime::PendingRuntimeDownload>, AppError>
{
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
    let _runtime_busy = RuntimeBusyGuard::acquire(&state)?;
    tokio::task::spawn_blocking(move || runtime::discard_pending_download(&id))
        .await
        .map_err(|error| {
            AppError::internal(format!(
                "discard pending runtime download task failed: {error}"
            ))
        })?
}

#[tauri::command]
pub(crate) async fn rt_uninstall(
    state: State<'_, AppState>,
    backend: String,
    build: String,
) -> Result<(), AppError> {
    let _removal = RuntimeRemovalGuard::acquire(&state, llama_runtime_key(&backend, &build))?;
    {
        let _operation = runtime_change_gate(&state)?;
        if llama_runtime_in_use(&state, &backend, &build)? {
            return Err(
                AppError::busy("unload the model using this runtime before removing it")
                    .with_code(RUNTIME_IN_USE),
            );
        }
    }
    let (removed_backend, removed_build) = (backend.clone(), build.clone());
    tokio::task::spawn_blocking(move || runtime::uninstall(&backend, &build))
        .await
        .map_err(|error| format!("runtime uninstall task failed: {error}"))??;
    // The runtime a model launches with is part of its profile, so removing the
    // build has to reach every profile naming it. Done after the files are gone:
    // a failed uninstall must leave the settings describing what is still there.
    let config_write = state.lock_config().await?;
    let file_lock = config_write.file_lock();
    tokio::task::spawn_blocking(move || {
        let mut cfg = config::load_result_locked(&file_lock)?;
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
        let previous =
            match runtime::probe_for_launch(&cfg.active_backend, &cfg.active_build, None).await {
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
    let Ok(capabilities) =
        runtime::probe_for_launch(&cfg.active_backend, &cfg.active_build, None).await
    else {
        return;
    };
    let (backend, build) = (cfg.active_backend.clone(), cfg.active_build.clone());
    cfg.active_backend = previous.active_backend.clone();
    cfg.active_build = previous.active_build.clone();
    realign_gpu_placement(cfg, &backend, &capabilities.devices).await;
    cfg.active_backend = backend;
    cfg.active_build = build;
}

pub(super) fn needs_saved_gpu_realignment(
    previous: &config::AppConfig,
    cfg: &config::AppConfig,
) -> bool {
    // These backend/device names belong to the managed llama.cpp adapter.
    // Other adapters retain dormant legacy fields in profile snapshots;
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
    fn only_a_model_running_from_the_build_holds_back_its_install_or_removal() {
        let state = AppState::default();
        let llama = |backend: &str, build: &str| config::AppConfig {
            active_backend: backend.into(),
            active_build: build.into(),
            ..Default::default()
        };
        {
            let mut default = state.server.lock().unwrap();
            default.lifecycle = crate::server::Lifecycle::Ready;
            default.execution = Some(llama("cuda", "b100"));
        }
        // Build directories are case-insensitive, so the check is too.
        assert!(llama_runtime_in_use(&state, "CUDA", "B100").unwrap());
        assert!(!llama_runtime_in_use(&state, "cuda", "b200").unwrap());
        assert!(!llama_runtime_in_use(&state, "vulkan", "b100").unwrap());

        // Another engine never runs from a llama.cpp build, whatever its
        // settings still name.
        let named = state.sessions.get_or_create("named", "Named").unwrap();
        {
            let mut session = named.state.lock().unwrap();
            session.lifecycle = crate::server::Lifecycle::Ready;
            session.execution = Some(config::AppConfig {
                active_provider: "vllm".into(),
                ..llama("cuda", "b200")
            });
        }
        assert!(!llama_runtime_in_use(&state, "cuda", "b200").unwrap());

        // A launch whose settings are not recorded yet may use any build.
        {
            let mut session = named.state.lock().unwrap();
            session.lifecycle = crate::server::Lifecycle::Starting;
            session.execution = None;
        }
        assert!(llama_runtime_in_use(&state, "cuda", "b200").unwrap());

        // A stopped model holds nothing, even with settings left behind.
        named.state.lock().unwrap().lifecycle = crate::server::Lifecycle::Stopped;
        state.server.lock().unwrap().lifecycle = crate::server::Lifecycle::Stopped;
        assert!(!llama_runtime_in_use(&state, "cuda", "b100").unwrap());
    }

    #[test]
    fn runtime_busy_guard_releases_on_every_exit_path() {
        let state = AppState::default();
        let busy = state.runtime_busy.clone();
        for _ in 0..3 {
            {
                let guard = super::RuntimeBusyGuard::acquire(&state).expect("acquire runtime");
                let error = super::RuntimeBusyGuard::acquire(&state)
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

    fn removal(
        state: &AppState,
        backend: &str,
        build: &str,
    ) -> Result<RuntimeRemovalGuard, AppError> {
        RuntimeRemovalGuard::acquire(state, llama_runtime_key(backend, build))
    }

    #[test]
    fn a_runtime_can_be_removed_while_a_download_installs_another() {
        let state = AppState::default();
        let download =
            RuntimeBusyGuard::acquire_install(&state, Some(llama_runtime_key("cuda", "b200")))
                .expect("a download install starts");
        let older = removal(&state, "cuda", "b100").expect("another build of the backend");
        let other = removal(&state, "vulkan", "b200").expect("another backend");
        let provider = RuntimeRemovalGuard::acquire(&state, provider_runtime_key("vllm", "env-a"))
            .expect("a provider runtime");
        // A removal in progress still keeps models from starting.
        drop(download);
        assert!(state.runtime_changing());
        drop((older, other, provider));
        assert!(!state.runtime_changing());
    }

    #[test]
    fn the_build_a_download_writes_cannot_be_removed_and_vice_versa() {
        let state = AppState::default();
        let download =
            RuntimeBusyGuard::acquire_install(&state, Some(llama_runtime_key("cuda", "b200")))
                .unwrap();
        let error = removal(&state, "CUDA", "B200").err().expect("same build");
        assert_eq!(error.kind, crate::error::ErrorKind::Busy);
        assert!(error.message.contains("download"), "{}", error.message);
        drop(download);

        let removing = removal(&state, "cuda", "b200").unwrap();
        let error =
            RuntimeBusyGuard::acquire_install(&state, Some(llama_runtime_key("cuda", "b200")))
                .err()
                .expect("install of a build being removed");
        assert_eq!(error.kind, crate::error::ErrorKind::Busy);
        // The refused install handed the flag back.
        assert!(!state.runtime_busy.load(Ordering::Acquire));
        let other =
            RuntimeBusyGuard::acquire_install(&state, Some(llama_runtime_key("cuda", "b300")))
                .expect("a different build installs beside the removal");
        drop((other, removing));
        assert!(!state.runtime_changing());
    }

    #[test]
    fn exclusive_runtime_work_and_removals_still_exclude_each_other() {
        let state = AppState::default();
        let exclusive = RuntimeBusyGuard::acquire(&state).unwrap();
        assert!(
            removal(&state, "cuda", "b100").is_err(),
            "removal during exclusive work"
        );
        drop(exclusive);

        let removing = removal(&state, "cuda", "b100").unwrap();
        assert!(
            removal(&state, "cuda", "b100").is_err(),
            "the same removal twice"
        );
        let error = RuntimeBusyGuard::acquire(&state)
            .err()
            .expect("exclusive during a removal");
        assert_eq!(error.kind, crate::error::ErrorKind::Busy);
        assert!(!state.runtime_busy.load(Ordering::Acquire));
        drop(removing);
        assert!(RuntimeBusyGuard::acquire(&state).is_ok());
    }

    #[test]
    fn a_fresh_provider_install_leaves_every_existing_runtime_removable() {
        let state = AppState::default();
        let install = RuntimeBusyGuard::acquire_install(&state, None).unwrap();
        let removing = RuntimeRemovalGuard::acquire(&state, provider_runtime_key("vllm", "env-a"))
            .expect("existing runtime removable during a fresh install");
        drop(removing);
        drop(install);
        assert!(state.runtime_work.lock().installing.is_none());
        assert!(!state.runtime_changing());
    }
}
