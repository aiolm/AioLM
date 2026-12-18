//! Managed runtime installation, selection, diagnostics and transfer IPC.
use crate::state::RuntimeScope;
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
    writing: bool,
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

/// Error code the frontend localizes when a change is refused because a model
/// is using the runtime it would replace or remove.
pub(super) const RUNTIME_IN_USE: &str = "runtime_in_use";

/// The runtimes a model launched with `cfg` reads: its llama.cpp build or its
/// engine's runtime, or any runtime of that engine when `cfg` names none.
pub(super) fn launch_runtime_scope(cfg: &config::AppConfig) -> RuntimeScope {
    let provider = crate::providers::provider_of(cfg);
    if provider == crate::providers::ProviderId::Llama {
        let (backend, build) = (cfg.active_backend.trim(), cfg.active_build.trim());
        return if backend.is_empty() || build.is_empty() {
            RuntimeScope::AnyOf(crate::providers::LLAMA_PROVIDER.to_owned())
        } else {
            RuntimeScope::Exact(llama_runtime_key(backend, build))
        };
    }
    let runtime = cfg.active_runtime.trim();
    if runtime.is_empty() {
        RuntimeScope::AnyOf(provider.as_str().to_lowercase())
    } else {
        RuntimeScope::Exact(provider_runtime_key(provider.as_str(), runtime))
    }
}

/// Whether a model reads a runtime in `target`: a process that is running,
/// starting or stopping, or a load that was accepted but has no process yet.
/// Installing, replacing or removing a runtime touches only that runtime, so a
/// model serving from another one, or loading it, does not hold the change
/// back. A process still starting is judged by its load request; one starting
/// without a recorded request could read any runtime and counts.
pub(super) fn runtime_in_use(state: &AppState, target: &RuntimeScope) -> Result<bool, String> {
    let claims = state.sessions.launch_claims();
    let live_uses = |id: &str, server: &crate::server::ServerState| {
        server.lifecycle.blocks_resource_change()
            && match &server.execution {
                Some(cfg) => target.overlaps(&launch_runtime_scope(cfg)),
                // Its load request is judged below with every other one.
                None => !claims.iter().any(|claim| claim.session_id == id),
            }
    };
    if live_uses(
        crate::session::DEFAULT_SESSION_ID,
        &*state
            .server
            .lock()
            .map_err(|_| "server state lock was poisoned".to_string())?,
    ) {
        return Ok(true);
    }
    for entry in state.sessions.entries() {
        if live_uses(
            &entry.id,
            &*entry
                .state
                .lock()
                .map_err(|_| "server state lock was poisoned".to_string())?,
        ) {
            return Ok(true);
        }
    }
    Ok(claims.iter().any(|claim| {
        claim
            .config
            .as_deref()
            .is_none_or(|cfg| target.overlaps(&launch_runtime_scope(cfg)))
    }))
}

/// Refuse a runtime change with `refusal` while a model reads a runtime in
/// `target`. The `runtime_in_use` code lets the frontend localize it.
pub(super) fn ensure_runtime_unused(
    state: &AppState,
    target: &RuntimeScope,
    refusal: &'static str,
) -> Result<(), AppError> {
    if runtime_in_use(state, target)? {
        return Err(AppError::busy(refusal).with_code(RUNTIME_IN_USE));
    }
    Ok(())
}

/// Claim `operation` before a runtime change checks which models use runtimes.
/// Neither model downloads nor model loads hold the gate, so only a benchmark
/// run (or another short library or runtime check) can be holding it. A
/// benchmark rejects the change at once instead of queueing: a queued change
/// would stay silently pending for the whole run and then apply long after the
/// user asked, ignoring a cancel pressed meanwhile.
/// Callers hold `RuntimeBusyGuard` or `RuntimeRemovalGuard` first, which keeps
/// loads off the runtimes they write, so no such load can slip in meanwhile.
pub(super) fn runtime_change_gate(
    state: &AppState,
) -> Result<Option<tokio::sync::MutexGuard<'_, ()>>, AppError> {
    state
        .operation
        .try_lock()
        .map(Some)
        .map_err(|_| AppError::busy("wait for the benchmark to finish before changing runtimes"))
}

impl RuntimeBusyGuard {
    /// Claim exclusive runtime work. It keeps no model from starting until it
    /// calls [`Self::write`] for runtimes it replaces in place; an export, a
    /// registration or a runtime created under a fresh id never does.
    /// Refused while another runtime operation or a removal runs.
    pub(super) fn acquire(state: &AppState) -> Result<Self, AppError> {
        Self::claim(state, None, None)
    }

    /// From now on, write the runtimes in `writes` in place: models reading
    /// them cannot start until this work finishes.
    pub(super) fn write(&mut self, writes: RuntimeScope) {
        self.work.lock().writing = Some(writes);
        self.writing = true;
    }

    /// Claim a download install of the runtime `target` names (`None` for a
    /// runtime created under a fresh id). Removals of other runtimes may run
    /// beside it; one of `target` itself refuses it.
    pub(super) fn acquire_install(
        state: &AppState,
        target: Option<String>,
    ) -> Result<Self, AppError> {
        let writes = target.clone().map(RuntimeScope::Exact);
        Self::claim(state, Some(target), writes)
    }

    fn claim(
        state: &AppState,
        install: Option<Option<String>>,
        writes: Option<RuntimeScope>,
    ) -> Result<Self, AppError> {
        state
            .runtime_busy
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| AppError::busy("another runtime operation is already in progress"))?;
        let mut guard = Self {
            busy: state.runtime_busy.clone(),
            work: state.runtime_work.clone(),
            install: false,
            writing: false,
        };
        let refusal = {
            let mut work = state.runtime_work.lock();
            let refusal = match install {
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
            };
            if refusal.is_none() && writes.is_some() {
                work.writing = writes;
                guard.writing = true;
            }
            refusal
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
        if self.install || self.writing {
            let mut work = self.work.lock();
            if self.install {
                work.installing = None;
            }
            if self.writing {
                work.writing = None;
            }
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
        ensure_runtime_unused(
            &state,
            &RuntimeScope::Exact(llama_runtime_key(&backend, &build)),
            "unload the model using this runtime before reinstalling it",
        )?;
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
    // Re-validated here rather than trusted from the caller: the frontend's
    // checks are for the user's benefit, these are the ones that bind.
    runtime::validate_source_build_backend(&backend)?;
    // The pull request installs under its own build id, so only a model on
    // that build holds it back.
    let target = RuntimeScope::Exact(llama_runtime_key(
        &backend,
        &runtime::pull_request_build_id(&source)?,
    ));
    let mut runtime_busy = RuntimeBusyGuard::acquire(&state)?;
    runtime_busy.write(target.clone());
    {
        let _operation = runtime_change_gate(&state)?;
        ensure_runtime_unused(
            &state,
            &target,
            "unload the model using this runtime before reinstalling it",
        )?;
    }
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
    // Exporting only reads the build, which a model may keep serving from.
    let _runtime_busy = RuntimeBusyGuard::acquire(&state)?;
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
    let mut runtime_busy = RuntimeBusyGuard::acquire(&state)?;
    let path = rfd::AsyncFileDialog::new()
        .set_title("Import aiolm runtime bundle")
        .add_filter("aiolm runtime bundle", &["zip"])
        .pick_file()
        .await
        .map(|handle| handle.path().to_path_buf())
        .ok_or_else(|| AppError::cancelled("runtime import cancelled"))?;
    // The build an archive writes is named only inside it, so the import holds
    // back every llama.cpp build, and only llama.cpp models hold it back. Loads
    // stay free while the file is being picked.
    let target = RuntimeScope::AnyOf(crate::providers::LLAMA_PROVIDER.to_owned());
    runtime_busy.write(target.clone());
    {
        let _operation = runtime_change_gate(&state)?;
        ensure_runtime_unused(
            &state,
            &target,
            "unload llama.cpp models before importing a runtime bundle",
        )?;
    }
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
        ensure_runtime_unused(
            &state,
            &RuntimeScope::Exact(llama_runtime_key(&backend, &build)),
            "unload the model using this runtime before removing it",
        )?;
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

    fn llama(backend: &str, build: &str) -> config::AppConfig {
        config::AppConfig {
            active_backend: backend.into(),
            active_build: build.into(),
            ..Default::default()
        }
    }

    fn build_in_use(state: &AppState, backend: &str, build: &str) -> bool {
        runtime_in_use(
            state,
            &RuntimeScope::Exact(llama_runtime_key(backend, build)),
        )
        .unwrap()
    }

    #[test]
    fn a_load_in_progress_holds_back_only_the_runtime_its_request_names() {
        let state = AppState::default();
        // Queued or validating: the load has no process yet.
        let queued = state
            .sessions
            .begin_pending_launch(
                "named",
                crate::session::PendingLaunch::for_config(&llama("cuda", "b100"), None),
            )
            .unwrap();
        assert!(build_in_use(&state, "cuda", "b100"));
        assert!(!build_in_use(&state, "cuda", "b200"));
        let vllm = RuntimeScope::Exact(provider_runtime_key("vllm", "env-1"));
        assert!(!runtime_in_use(&state, &vllm).unwrap());

        // Starting: the process exists but its launch settings are recorded
        // only once it is ready, so the request still decides.
        let named = state.sessions.get_or_create("named", "Named").unwrap();
        named.state.lock().unwrap().lifecycle = crate::server::Lifecycle::Starting;
        assert!(build_in_use(&state, "cuda", "b100"));
        assert!(!build_in_use(&state, "cuda", "b200"));
        drop(queued);

        // A starting process with no recorded request could read anything.
        assert!(build_in_use(&state, "cuda", "b200"));
        assert!(runtime_in_use(&state, &vllm).unwrap());
        named.state.lock().unwrap().lifecycle = crate::server::Lifecycle::Stopped;
        assert!(!build_in_use(&state, "cuda", "b200"));

        // A request without settings may use any runtime.
        let _unknown = state.sessions.begin_pending_start("other").unwrap();
        assert!(runtime_in_use(&state, &vllm).unwrap());
    }

    #[test]
    fn runtime_work_keeps_only_loads_of_the_runtime_it_writes_from_starting() {
        let state = AppState::default();
        let b100 = RuntimeScope::Exact(llama_runtime_key("cuda", "b100"));
        let b200 = RuntimeScope::Exact(llama_runtime_key("cuda", "b200"));
        let vllm = RuntimeScope::Exact(provider_runtime_key("vllm", "env-1"));
        {
            let _install =
                RuntimeBusyGuard::acquire_install(&state, Some(llama_runtime_key("cuda", "b200")))
                    .unwrap();
            assert!(state.runtime_write_conflicts(&b200));
            assert!(!state.runtime_write_conflicts(&b100));
            assert!(!state.runtime_write_conflicts(&vllm));
            // A load whose build is not named yet may read the one being written.
            assert!(state.runtime_write_conflicts(&RuntimeScope::AnyOf("llama.cpp".into())));
        }
        assert!(!state.runtime_write_conflicts(&b200));
        {
            // An export or registration writes nothing a model reads.
            let _export = RuntimeBusyGuard::acquire(&state).unwrap();
            assert!(!state.runtime_write_conflicts(&b100));
            assert!(state.runtime_changing());
        }
        {
            let mut import = RuntimeBusyGuard::acquire(&state).unwrap();
            import.write(RuntimeScope::AnyOf("llama.cpp".into()));
            assert!(state.runtime_write_conflicts(&b100));
            assert!(!state.runtime_write_conflicts(&vllm));
        }
        assert!(!state.runtime_write_conflicts(&b100));
        let _removal =
            RuntimeRemovalGuard::acquire(&state, provider_runtime_key("vllm", "env-1")).unwrap();
        assert!(state.runtime_write_conflicts(&vllm));
        assert!(!state.runtime_write_conflicts(&b100));
    }

    #[test]
    fn only_a_model_running_from_the_build_holds_back_its_install_or_removal() {
        let state = AppState::default();
        {
            let mut default = state.server.lock().unwrap();
            default.lifecycle = crate::server::Lifecycle::Ready;
            default.execution = Some(llama("cuda", "b100"));
        }
        // Build directories are case-insensitive, so the check is too.
        assert!(build_in_use(&state, "CUDA", "B100"));
        assert!(!build_in_use(&state, "cuda", "b200"));
        assert!(!build_in_use(&state, "vulkan", "b100"));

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
        assert!(!build_in_use(&state, "cuda", "b200"));

        // A stopped model holds nothing, even with settings left behind.
        named.state.lock().unwrap().lifecycle = crate::server::Lifecycle::Stopped;
        state.server.lock().unwrap().lifecycle = crate::server::Lifecycle::Stopped;
        assert!(!build_in_use(&state, "cuda", "b100"));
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
