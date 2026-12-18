//! Local model selection, scanning and verified deletion IPC.
//! Error kinds preserve scan cancellation, missing files, invalid selections,
//! busy model/session bindings and internal task or filesystem failures.
#[cfg(not(windows))]
use super::files::open_verified_file;
use crate::providers::artifacts::SnapshotDisplayName;
use crate::{config, error::AppError, gguf, models, server, state::AppState};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::State;

/// What a model file's own header says about it.
///
/// Read on demand for selected or visible models, separately from folder scans,
/// so opening a large library does not require reading every file's header.
#[tauri::command]
pub(crate) async fn model_metadata(path: String) -> Result<gguf::ModelMetadata, AppError> {
    let receipt_root = crate::benchmark::data_root().ok();
    tokio::task::spawn_blocking(move || {
        let models_root = config::load_result()
            .ok()
            .map(|cfg| PathBuf::from(cfg.models_dir));
        read_model_metadata(
            Path::new(&path),
            receipt_root.as_deref(),
            models_root.as_deref(),
        )
    })
    .await
    .map_err(|error| AppError::internal(format!("model metadata task failed: {error}")))?
}

/// Resolve selected snapshot labels without inspecting weight contents.
#[tauri::command]
pub(crate) async fn snapshot_model_name(
    path: String,
) -> Result<Option<SnapshotDisplayName>, AppError> {
    tokio::task::spawn_blocking(move || {
        crate::providers::artifacts::snapshot_display_name(Path::new(&path))
    })
    .await
    .map_err(|error| AppError::internal(format!("snapshot name task failed: {error}")))
}

/// The longest context the model itself declares: a GGUF header's
/// `context_length`, or a snapshot's `config.json` position limit. Chat falls
/// back to it when a running engine does not report its own context size.
#[tauri::command]
pub(crate) async fn model_context_length(path: String) -> Result<Option<u64>, AppError> {
    tokio::task::spawn_blocking(move || declared_context_length(Path::new(&path)))
        .await
        .map_err(|error| AppError::internal(format!("context length task failed: {error}")))
}

/// Largest `config.json` read for a context length; real ones are a few KiB.
const MAX_MODEL_CONFIG_BYTES: u64 = 4 * 1024 * 1024;

fn declared_context_length(path: &Path) -> Option<u64> {
    if path.is_file() {
        return gguf::read_metadata(path)
            .ok()?
            .context_length
            .filter(|length| *length > 0);
    }
    let config = path.join("config.json");
    if fs::metadata(&config).ok()?.len() > MAX_MODEL_CONFIG_BYTES {
        return None;
    }
    let value: serde_json::Value = serde_json::from_slice(&fs::read(config).ok()?).ok()?;
    // Multimodal snapshots keep the language model's limits in a nested config.
    let sections = [
        &value,
        &value["text_config"],
        &value["llm_config"],
        &value["language_config"],
    ];
    let keys = [
        "max_position_embeddings",
        "max_sequence_length",
        "seq_length",
        "n_positions",
    ];
    let length = sections
        .iter()
        .flat_map(|section| keys.iter().filter_map(|key| section[key].as_u64()))
        .find(|length| *length > 0);
    length
}

/// Pre-load VRAM and RAM/SSD offload plan for the configuration being edited.
///
/// Only file metadata and bounded GGUF headers are read, off the async
/// runtime; no model is loaded and no runtime is started.
#[tauri::command]
pub(crate) async fn estimate_model_resources(
    config: config::AppConfig,
    runtime_devices: Option<Vec<String>>,
) -> Result<crate::resource_estimate::ResourceEstimate, AppError> {
    tokio::task::spawn_blocking(move || {
        let devices = runtime_devices.unwrap_or_default();
        let environment = crate::resource_estimate::Environment::detect(&config, &devices);
        crate::resource_estimate::estimate(&config, &environment)
    })
    .await
    .map_err(|error| AppError::internal(format!("resource estimate task failed: {error}")))
}

fn read_model_metadata(
    path: &Path,
    receipt_root: Option<&Path>,
    models_root: Option<&Path>,
) -> Result<gguf::ModelMetadata, AppError> {
    let mut metadata = gguf::read_metadata(path).map_err(|message| {
        if matches!(path.try_exists(), Ok(false)) {
            AppError::not_found(message)
        } else {
            AppError::validation(message)
        }
    })?;
    metadata.download_repository = receipt_root
        .and_then(|root| crate::benchmark::download_receipt::read(root, path))
        .map(|receipt| receipt.repository);
    metadata.directory_repository = models_root.and_then(|root| directory_repository(root, path));
    Ok(metadata)
}

/// Import libraries preserve repository identity as root/publisher/model/file.
/// Resolve both paths before interpreting only components inside the library.
fn directory_repository(root: &Path, path: &Path) -> Option<String> {
    let root = root.canonicalize().ok()?;
    let path = path.canonicalize().ok()?;
    let relative = path.strip_prefix(root).ok()?;
    let parts: Vec<_> = relative
        .iter()
        .map(|part| part.to_str())
        .collect::<Option<_>>()?;
    let repo = match parts.as_slice() {
        ["hf", owner, model, ..] if parts.len() >= 4 => format!("{owner}/{model}"),
        [owner, model, _file] => format!("{owner}/{model}"),
        _ => return None,
    };
    crate::discover::validate_repo_id(&repo).ok()?;
    Some(repo)
}

#[tauri::command]
pub(crate) async fn list_models(
    state: State<'_, AppState>,
    models_dir: String,
    scan_id: Option<String>,
) -> Result<models::ModelScan, AppError> {
    let job = scan_id.map(|id| state.model_scans.begin(id)).transpose()?;
    tokio::task::spawn_blocking(move || {
        let dir = if models_dir.trim().is_empty() {
            let cfg = config::load_result()?;
            // The folder the application owns is created on demand, so the first
            // scan after an installation lists an empty folder instead of
            // failing on a path that was never made. Whatever stops it from
            // being created is reported here, where the user is looking for it.
            config::ensure_default_models_dir(&cfg)?;
            cfg.models_dir
        } else {
            models_dir
        };
        match job {
            Some(job) => models::scan_cancellable(&dir, &job.cancel),
            None => models::scan(&dir),
        }
    })
    .await
    .map_err(|error| AppError::internal(format!("model scan task failed: {error}")))?
}

#[tauri::command]
pub(crate) fn cancel_model_scan(
    state: State<'_, AppState>,
    scan_id: String,
) -> Result<(), AppError> {
    state.model_scans.cancel(&scan_id)
}

#[cfg(windows)]
fn remove_verified_file(path: &Path, expected: &Path) -> Result<(), AppError> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FileDispositionInfo, GetFileInformationByHandle, SetFileInformationByHandle,
        BY_HANDLE_FILE_INFORMATION, DELETE, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_DISPOSITION_INFO, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE, OPEN_EXISTING,
    };

    let resolved_before = path
        .canonicalize()
        .map_err(|error| AppError::io("cannot resolve model before deletion", &error))?;
    if resolved_before != expected {
        return Err(AppError::validation("model path changed before deletion"));
    }
    let wide_path: Vec<u16> = OsStr::new(path)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let handle = unsafe {
        CreateFileW(
            wide_path.as_ptr(),
            DELETE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            null(),
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(AppError::io(
            "cannot open model for deletion",
            &std::io::Error::last_os_error(),
        ));
    }
    let result = (|| {
        let mut file_info = BY_HANDLE_FILE_INFORMATION::default();
        if unsafe { GetFileInformationByHandle(handle, &mut file_info) } == 0 {
            return Err(AppError::io(
                "cannot inspect model before deletion",
                &std::io::Error::last_os_error(),
            ));
        }
        if file_info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(AppError::validation(
                "model path must not be a reparse point",
            ));
        }
        let resolved_after = path
            .canonicalize()
            .map_err(|error| AppError::io("cannot resolve model before deletion", &error))?;
        if resolved_after != expected {
            return Err(AppError::validation(
                "model path changed while it was being opened",
            ));
        }
        let mut disposition = FILE_DISPOSITION_INFO { DeleteFile: true };
        if unsafe {
            SetFileInformationByHandle(
                handle,
                FileDispositionInfo,
                (&mut disposition as *mut FILE_DISPOSITION_INFO).cast(),
                std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
            )
        } == 0
        {
            return Err(AppError::io(
                "cannot delete model file",
                &std::io::Error::last_os_error(),
            ));
        }
        Ok(())
    })();
    unsafe { CloseHandle(handle) };
    result
}

#[cfg(not(windows))]
fn remove_verified_file(path: &Path, expected: &Path) -> Result<(), AppError> {
    let _file = open_verified_file(path, expected, "model")?;
    fs::remove_file(path).map_err(|error| AppError::io("cannot delete model file", &error))
}

/// A benchmark holds `operation` for its whole run. Waiting for it would leave
/// the request silently pending and delete the file long after the user asked,
/// so a running benchmark rejects the deletion at once. Model loads do not
/// hold `operation`: a load conflicts only through the files it names, which
/// [`model_in_use_by`] checks after the deletion has claimed its paths.
fn claim_deletion(state: &AppState) -> Result<tokio::sync::MutexGuard<'_, ()>, AppError> {
    state
        .operation
        .try_lock()
        .map_err(|_| AppError::busy("wait for the benchmark to finish before deleting a model"))
}

/// Set on a deletion error once at least one file is already gone, so the
/// caller knows the saved selection must not be restored to the old paths.
pub(crate) const DELETION_INCOMPLETE: &str = "deletion_incomplete";

const SELECTED_FILE_PROBLEM: &str =
    "select another model/projector/draft before deleting the active file";
const SELECTED_SNAPSHOT_PROBLEM: &str =
    "select another model/projector/draft before deleting this snapshot";

/// What one deletion request removes, after every check that releasing the
/// saved model, projector and draft selection cannot resolve.
enum DeletionTarget {
    Snapshot(PathBuf),
    Files(Vec<PathBuf>),
}

impl DeletionTarget {
    /// Whether a saved path names the target, a file inside a snapshot, or any
    /// shard of a split model the request removes.
    fn binds(&self, value: &str) -> bool {
        match self {
            Self::Snapshot(directory) => binds_into(value, directory),
            Self::Files(files) => {
                !value.trim().is_empty()
                    && files
                        .iter()
                        .any(|file| model_binding_uses_file(Path::new(value), file))
            }
        }
    }

    fn selection_problem(&self, cfg: &config::AppConfig) -> Option<&'static str> {
        [&cfg.active_model, &cfg.mmproj, &cfg.spec_draft_model]
            .into_iter()
            .any(|path| self.binds(path))
            .then_some(match self {
                Self::Snapshot(_) => SELECTED_SNAPSHOT_PROBLEM,
                Self::Files(_) => SELECTED_FILE_PROBLEM,
            })
    }
}

/// Which active or pending session currently holds a model file or snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum ModelUser {
    DefaultServer,
    NamedSession(String),
}

fn collect_string_values(value: &serde_json::Value, out: &mut Vec<String>) {
    match value {
        serde_json::Value::String(text) => {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                out.push(trimmed.to_owned());
            }
        }
        serde_json::Value::Object(values) => {
            for item in values.values() {
                collect_string_values(item, out);
            }
        }
        serde_json::Value::Array(values) => {
            for item in values {
                collect_string_values(item, out);
            }
        }
        _ => {}
    }
}

/// Every model, projector, draft, enabled LoRA adapter, and provider option
/// path referenced by `cfg`.
pub(super) fn config_model_paths(cfg: &config::AppConfig) -> Vec<String> {
    let mut paths = Vec::new();
    for value in [&cfg.active_model, &cfg.mmproj, &cfg.spec_draft_model] {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            paths.push(trimmed.to_owned());
        }
    }
    for adapter in &cfg.lora_adapters {
        if adapter.enabled {
            let trimmed = adapter.path.trim();
            if !trimmed.is_empty() {
                paths.push(trimmed.to_owned());
            }
        }
    }
    paths.extend(provider_option_strings(cfg));
    paths
}

/// Every non-empty string among `cfg`'s provider options: the draft,
/// embedding and adapter paths a non-llama.cpp engine launches with, among
/// other values.
pub fn provider_option_strings(cfg: &config::AppConfig) -> Vec<String> {
    let mut values = Vec::new();
    for options in cfg.provider_options.values() {
        for value in options.values() {
            collect_string_values(value, &mut values);
        }
    }
    values
}

fn same_local_path(left: &Path, right: &Path) -> bool {
    if let (Ok(left_canon), Ok(right_canon)) = (fs::canonicalize(left), fs::canonicalize(right)) {
        return left_canon == right_canon;
    }
    !left.as_os_str().is_empty()
        && !right.as_os_str().is_empty()
        && crate::download_jobs::normalize_path_key(left)
            == crate::download_jobs::normalize_path_key(right)
}

fn session_uses_non_llama_companion_dir(server: &server::ServerState, target_file: &Path) -> bool {
    if !server.lifecycle.blocks_resource_change() {
        return false;
    }
    let is_non_llama = server
        .engine
        .as_ref()
        .is_some_and(|engine| engine.provider != crate::providers::ProviderId::Llama)
        || server.execution.as_ref().is_some_and(|cfg| {
            crate::providers::provider_of(cfg) != crate::providers::ProviderId::Llama
        });
    if !is_non_llama {
        return false;
    }
    let mut paths = vec![&server.model, &server.mmproj, &server.draft_model]
        .into_iter()
        .filter(|path| !path.trim().is_empty())
        .cloned()
        .collect::<Vec<_>>();
    if let Some(cfg) = &server.execution {
        paths.extend(config_model_paths(cfg));
    }
    shares_companion_dir(&paths, target_file)
}

/// Whether any of `paths` lies in the folder of `target_file`, whose shared
/// companion files a non-llama.cpp engine reads.
fn shares_companion_dir(paths: &[String], target_file: &Path) -> bool {
    let Some(target_parent) = target_file
        .parent()
        .map(crate::download_jobs::normalize_path_key)
    else {
        return false;
    };
    paths.iter().any(|path| {
        Path::new(path)
            .parent()
            .map(crate::download_jobs::normalize_path_key)
            .is_some_and(|parent| parent == target_parent)
    })
}

/// Whether an accepted load that has no process yet will read `path` (a
/// snapshot directory when `is_dir`, otherwise any of `files`), judged from
/// its launch settings like a live session's. A request without settings is
/// judged by its primary model alone.
fn launch_uses_model_target(
    claim: &crate::session::LaunchClaim,
    path: &Path,
    files: &[PathBuf],
    is_dir: bool,
    check_non_llama_companion_dir: bool,
) -> bool {
    let Some(cfg) = claim.config.as_deref() else {
        if claim.model.trim().is_empty() {
            return false;
        }
        return if is_dir {
            launch_binds_into_snapshot(&claim.model, path)
        } else {
            files
                .iter()
                .any(|candidate| model_binding_uses_file(Path::new(&claim.model), candidate))
        };
    };
    if is_dir {
        return config_binding_problem(cfg, path).is_some()
            || [&cfg.active_model, &cfg.mmproj, &cfg.spec_draft_model]
                .iter()
                .any(|model| launch_binds_into_snapshot(model, path));
    }
    let paths = config_model_paths(cfg);
    files.iter().any(|candidate| {
        paths
            .iter()
            .any(|model| model_binding_uses_file(Path::new(model), candidate))
    }) || (check_non_llama_companion_dir
        && crate::providers::provider_of(cfg) != crate::providers::ProviderId::Llama
        && shares_companion_dir(&paths, path))
}

fn session_uses_model_target(
    server: &server::ServerState,
    path: &Path,
    extra_files: &[PathBuf],
    check_non_llama_companion_dir: bool,
) -> bool {
    if path.is_dir() {
        return session_uses_snapshot(server, path);
    }
    let files = if extra_files.is_empty() {
        vec![path.to_path_buf()]
    } else {
        extra_files.to_vec()
    };
    if files
        .iter()
        .any(|candidate| session_uses_model_file(server, candidate))
    {
        return true;
    }
    check_non_llama_companion_dir && session_uses_non_llama_companion_dir(server, path)
}

fn launch_binds_into_snapshot(launch_model: &str, candidate: &Path) -> bool {
    if binds_into(launch_model, candidate) {
        return true;
    }
    let trimmed = launch_model.trim();
    if trimmed.is_empty() {
        return false;
    }
    let launch_key = crate::download_jobs::normalize_path_key(Path::new(trimmed));
    let dir_key = crate::download_jobs::normalize_path_key(candidate);
    launch_key == dir_key
        || launch_key
            .strip_prefix(&dir_key)
            .is_some_and(|rest| rest.starts_with('/'))
}

/// Return the first active or pending-launch session using `path` (or any shard
/// in `extra_files`), including the default server.
pub(super) fn model_in_use_by(
    state: &AppState,
    path: &Path,
    extra_files: &[PathBuf],
    check_non_llama_companion_dir: bool,
) -> Result<Option<ModelUser>, AppError> {
    {
        let server = state
            .server
            .lock()
            .map_err(|_| "server state lock was poisoned".to_string())?;
        if session_uses_model_target(&server, path, extra_files, check_non_llama_companion_dir) {
            return Ok(Some(ModelUser::DefaultServer));
        }
    }
    for entry in state.sessions.entries() {
        let server = entry
            .state
            .lock()
            .map_err(|_| "server state lock was poisoned".to_string())?;
        if session_uses_model_target(&server, path, extra_files, check_non_llama_companion_dir) {
            return Ok(Some(ModelUser::NamedSession(entry.display_name())));
        }
    }
    let is_dir = path.is_dir();
    let files: Vec<PathBuf> = if extra_files.is_empty() {
        vec![path.to_path_buf()]
    } else {
        extra_files.to_vec()
    };
    for claim in state.sessions.launch_claims() {
        if launch_uses_model_target(&claim, path, &files, is_dir, check_non_llama_companion_dir) {
            if claim.session_id == crate::session::DEFAULT_SESSION_ID {
                return Ok(Some(ModelUser::DefaultServer));
            }
            let name = state
                .sessions
                .get(&claim.session_id)
                .map(|entry| entry.display_name())
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| {
                    if claim.name.is_empty() {
                        claim.session_id.clone()
                    } else {
                        claim.name.clone()
                    }
                });
            return Ok(Some(ModelUser::NamedSession(name)));
        }
    }
    Ok(None)
}

/// The deletion plan and the deletion itself both call this, so the refusals
/// the confirmation can show are the ones the deletion would raise. The saved
/// model, projector and draft selection is left to the caller: the plan
/// reports it for release, the deletion refuses while it is still saved.
fn deletion_target(
    state: &AppState,
    cfg: &config::AppConfig,
    path: &str,
    paths: Option<Vec<String>>,
) -> Result<DeletionTarget, AppError> {
    if Path::new(path).is_dir() {
        let candidate = resolve_snapshot(cfg, Path::new(path))?;
        if let Some(problem) = snapshot_binding_problem(cfg, &candidate) {
            return Err(AppError::busy(problem));
        }
        match model_in_use_by(state, &candidate, &[], false)? {
            Some(ModelUser::DefaultServer) => {
                return Err(AppError::busy("stop the server before deleting a model"));
            }
            Some(ModelUser::NamedSession(name)) => {
                return Err(AppError::busy(format!(
                    "stop session '{name}' before deleting a snapshot it is using"
                )));
            }
            None => {}
        }
        // Ownership and every listed file are checked before anything is
        // released, not only when the deletion starts.
        snapshot_deletion_plan(&candidate)?;
        return Ok(DeletionTarget::Snapshot(candidate));
    }
    let requested = paths.unwrap_or_else(|| vec![path.to_owned()]);
    if requested.is_empty() || requested.len() > 10_000 || !requested.iter().any(|p| p == path) {
        return Err(AppError::validation("invalid model file selection"));
    }
    let mut candidates = Vec::new();
    // Validate the entire selection before checking bindings or removing any shard.
    for requested_path in requested {
        let candidate = resolve_model_file(Path::new(&cfg.models_dir), Path::new(&requested_path))?;
        if !candidates.contains(&candidate) {
            candidates.push(candidate);
        }
    }
    if let Some(first) = candidates.first() {
        match model_in_use_by(state, first, &candidates, false)? {
            Some(ModelUser::DefaultServer) => {
                return Err(AppError::busy("stop the server before deleting a model"));
            }
            Some(ModelUser::NamedSession(name)) => {
                return Err(AppError::busy(format!(
                    "stop session '{name}' before deleting a model it is using"
                )));
            }
            None => {}
        }
    }
    for candidate in &candidates {
        if cfg.lora_adapters.iter().any(|adapter| {
            adapter.enabled
                && fs::canonicalize(&adapter.path)
                    .ok()
                    .is_some_and(|adapter_path| adapter_path == *candidate)
        }) {
            return Err(AppError::busy(
                "select another configuration before deleting an enabled LoRA adapter",
            ));
        }
    }
    plan_gguf_update_cleanup(&candidates)?;
    Ok(DeletionTarget::Files(candidates))
}

/// A saved session whose model bundle names the deletion target.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, Default, PartialEq)]
pub(crate) struct SessionDeletionBinding {
    pub id: String,
    pub name: String,
    pub primary_model: Option<String>,
    pub mmproj: Option<String>,
    pub draft_model: Option<String>,
}

/// A settings profile application whose saved projector or draft model names
/// the deletion target.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, Default, PartialEq)]
pub(crate) struct ProfileSettingBinding {
    pub key: String,
    pub mmproj: Option<String>,
    pub spec_draft_model: Option<String>,
}

/// A reusable settings profile whose saved projector or draft model names the
/// deletion target. Applying it later would launch with a missing file.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, Default, PartialEq)]
pub(crate) struct ProfileEntryBinding {
    pub id: String,
    pub mmproj: Option<String>,
    pub spec_draft_model: Option<String>,
}

/// Settings applied per model (not per session) to a model being deleted.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, Default, PartialEq)]
pub(crate) struct ProfileApplicationBinding {
    pub key: String,
    pub model: String,
}

/// Saved values that name a model file or snapshot about to be deleted. Each
/// value is the saved string itself, so the caller only changes an entry that
/// still holds it when its own save runs.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, Default, PartialEq)]
pub(crate) struct DeletionBindings {
    pub active_model: Option<String>,
    pub mmproj: Option<String>,
    pub spec_draft_model: Option<String>,
    pub api_listed_models: Vec<String>,
    pub sessions: Vec<SessionDeletionBinding>,
    /// Applied settings kept per model (not per session) for a deleted model.
    pub profile_applications: Vec<ProfileApplicationBinding>,
    pub profile_settings: Vec<ProfileSettingBinding>,
    pub profile_entries: Vec<ProfileEntryBinding>,
}

fn deletion_bindings(cfg: &config::AppConfig, target: &DeletionTarget) -> DeletionBindings {
    let bound = |value: &String| target.binds(value).then(|| value.clone());
    let setting = |settings: &serde_json::Map<String, serde_json::Value>, key: &str| {
        settings
            .get(key)
            .and_then(serde_json::Value::as_str)
            .filter(|value| target.binds(value))
            .map(str::to_owned)
    };
    let mut bindings = DeletionBindings {
        active_model: bound(&cfg.active_model),
        mmproj: bound(&cfg.mmproj),
        spec_draft_model: bound(&cfg.spec_draft_model),
        api_listed_models: cfg
            .api_listed_models
            .iter()
            .filter(|value| target.binds(value))
            .cloned()
            .collect(),
        ..DeletionBindings::default()
    };
    for definition in &cfg.sessions {
        let session = SessionDeletionBinding {
            id: definition.id.clone(),
            name: definition.name.clone(),
            primary_model: bound(&definition.models.primary_model),
            mmproj: bound(&definition.models.mmproj),
            draft_model: bound(&definition.models.draft_model),
        };
        if session.primary_model.is_some()
            || session.mmproj.is_some()
            || session.draft_model.is_some()
        {
            bindings.sessions.push(session);
        }
    }
    if let Some(library) = &cfg.settings_profiles {
        for (key, application) in &library.applied {
            // A session's application follows its definition, which keeps
            // naming a deleted primary model until the user picks another.
            if !key.starts_with("session:") && target.binds(&application.model) {
                bindings
                    .profile_applications
                    .push(ProfileApplicationBinding {
                        key: key.clone(),
                        model: application.model.clone(),
                    });
                continue;
            }
            let setting = ProfileSettingBinding {
                key: key.clone(),
                mmproj: setting(&application.settings, "mmproj"),
                spec_draft_model: setting(&application.settings, "spec_draft_model"),
            };
            if setting.mmproj.is_some() || setting.spec_draft_model.is_some() {
                bindings.profile_settings.push(setting);
            }
        }
        for entry in &library.entries {
            let binding = ProfileEntryBinding {
                id: entry.id.clone(),
                mmproj: setting(&entry.settings, "mmproj"),
                spec_draft_model: setting(&entry.settings, "spec_draft_model"),
            };
            if binding.mmproj.is_some() || binding.spec_draft_model.is_some() {
                bindings.profile_entries.push(binding);
            }
        }
    }
    bindings
}

fn delete_paths_for(path: &str, paths: Option<&[String]>) -> Vec<String> {
    if Path::new(path).is_dir() {
        vec![path.to_owned()]
    } else {
        paths
            .map(<[String]>::to_vec)
            .unwrap_or_else(|| vec![path.to_owned()])
    }
}

fn plan_model_deletion(
    state: &AppState,
    cfg: &config::AppConfig,
    path: &str,
    paths: Option<Vec<String>>,
) -> Result<DeletionBindings, AppError> {
    let _operation = claim_deletion(state)?;
    let delete_paths = delete_paths_for(path, paths.as_deref());
    let _download_claim = state.download_jobs.claim_paths_for_cleanup(&delete_paths)?;
    let target = deletion_target(state, cfg, path, paths)?;
    Ok(deletion_bindings(cfg, &target))
}

/// Report what deleting a model file or snapshot would leave pointing at it,
/// after the same refusals the deletion raises. Changes nothing.
#[tauri::command]
pub(crate) async fn model_deletion_plan(
    state: State<'_, AppState>,
    path: String,
    paths: Option<Vec<String>>,
) -> Result<DeletionBindings, AppError> {
    let cfg = config::load_result()?;
    plan_model_deletion(&state, &cfg, &path, paths)
}

/// Saved model paths that no longer exist, checked the way a launch opens
/// them, so saved sessions whose model was deleted or moved can say so.
#[tauri::command]
pub(crate) async fn missing_model_paths(paths: Vec<String>) -> Result<Vec<String>, AppError> {
    if paths.len() > 1_000 {
        return Err(AppError::validation("too many model paths"));
    }
    tokio::task::spawn_blocking(move || {
        paths
            .into_iter()
            .filter(|path| !path.trim().is_empty() && !Path::new(path).exists())
            .collect()
    })
    .await
    .map_err(|error| AppError::internal(format!("model path check failed: {error}")))
}

#[tauri::command]
pub(crate) async fn delete_model(
    state: State<'_, AppState>,
    path: String,
    paths: Option<Vec<String>>,
    journal: Option<String>,
) -> Result<(), AppError> {
    let operation = claim_deletion(&state)?;
    // Held until the files are gone: a settings save that selects the target
    // again cannot land between the check below and the removal.
    let config_write = state.lock_config().await?;
    let cfg = config::load_result_locked(config_write.file_lock_ref())?;
    // Downloads no longer hold the operation gate, so reserve the paths
    // against in-progress transfers before any bytes are removed.
    let delete_paths = delete_paths_for(&path, paths.as_deref());
    let _download_claim = state.download_jobs.claim_paths_for_cleanup(&delete_paths)?;
    let target = deletion_target(&state, &cfg, &path, paths)?;
    // The desktop releases these through its own settings save first; a
    // selection saved again since then is still refused here.
    if let Some(problem) = target.selection_problem(&cfg) {
        return Err(AppError::busy(problem));
    }
    // The path claim is registered, so a benchmark starting from here sees it
    // and refuses these files; other benchmark or library work need not wait
    // for the removal itself.
    drop(operation);
    // From here the next start must not put the released selection back, so
    // record it before the first removal; a record that cannot be written
    // stops the deletion with nothing removed.
    if let Some(id) = &journal {
        super::model_deletion_journal::mark_deleting(id)?;
    }
    let result = match target {
        DeletionTarget::Snapshot(directory) => delete_snapshot(&directory),
        DeletionTarget::Files(files) => delete_model_files(&files),
    };
    if let (Some(id), Err(error)) = (&journal, &result) {
        if error.code != Some(DELETION_INCOMPLETE) {
            // Nothing was removed: the release may still be undone.
            if let Err(record) = super::model_deletion_journal::mark_released(id) {
                eprintln!("could not update the model deletion record: {record}");
            }
        }
    }
    result
}

fn remove_files(files: &[PathBuf]) -> Result<(), AppError> {
    for (index, file) in files.iter().enumerate() {
        remove_verified_file(file, file).map_err(|error| {
            if index > 0 {
                error.with_code(DELETION_INCOMPLETE)
            } else {
                error
            }
        })?;
    }
    Ok(())
}

/// A configured path that is the snapshot or a file inside it.
fn binds_into(path: &str, candidate: &Path) -> bool {
    !path.trim().is_empty()
        && fs::canonicalize(path).is_ok_and(|bound| bound.starts_with(candidate))
}

/// Provider bindings (draft, embedding and LoRA snapshots) are path strings in
/// option maps. Every provider's map counts: switching back would use them.
fn provider_options_bind(cfg: &config::AppConfig, candidate: &Path) -> bool {
    fn contains(value: &serde_json::Value, candidate: &Path) -> bool {
        match value {
            serde_json::Value::String(path) => binds_into(path, candidate),
            serde_json::Value::Object(values) => {
                values.values().any(|value| contains(value, candidate))
            }
            serde_json::Value::Array(values) => {
                values.iter().any(|value| contains(value, candidate))
            }
            _ => false,
        }
    }
    cfg.provider_options
        .values()
        .any(|options| options.values().any(|value| contains(value, candidate)))
}

fn session_uses_snapshot(server: &server::ServerState, candidate: &Path) -> bool {
    server.lifecycle.blocks_resource_change()
        && ([&server.model, &server.mmproj, &server.draft_model]
            .iter()
            .any(|path| binds_into(path, candidate))
            || server
                .execution
                .as_ref()
                .is_some_and(|cfg| config_binding_problem(cfg, candidate).is_some()))
}

fn config_binding_problem(cfg: &config::AppConfig, candidate: &Path) -> Option<&'static str> {
    if [&cfg.active_model, &cfg.mmproj, &cfg.spec_draft_model]
        .iter()
        .any(|path| binds_into(path, candidate))
    {
        return Some(SELECTED_SNAPSHOT_PROBLEM);
    }
    snapshot_binding_problem(cfg, candidate)
}

/// Snapshot bindings that releasing the saved model, projector and draft
/// selection does not remove.
fn snapshot_binding_problem(cfg: &config::AppConfig, candidate: &Path) -> Option<&'static str> {
    if cfg
        .lora_adapters
        .iter()
        .any(|adapter| adapter.enabled && binds_into(&adapter.path, candidate))
    {
        return Some("select another configuration before deleting an enabled LoRA adapter");
    }
    provider_options_bind(cfg, candidate)
        .then_some("remove draft, embedding or LoRA bindings before deleting this snapshot")
}

/// Resolve a snapshot folder inside the library that no saved selection uses.
fn ensure_deletable_snapshot(cfg: &config::AppConfig, path: &Path) -> Result<PathBuf, AppError> {
    let candidate = resolve_snapshot(cfg, path)?;
    if let Some(problem) = config_binding_problem(cfg, &candidate) {
        return Err(AppError::busy(problem));
    }
    Ok(candidate)
}

/// Resolve a snapshot folder inside the library.
fn resolve_snapshot(cfg: &config::AppConfig, path: &Path) -> Result<PathBuf, AppError> {
    let root = fs::canonicalize(&cfg.models_dir)
        .map_err(|error| AppError::io("cannot resolve models root", &error))?;
    let candidate = fs::canonicalize(path)
        .map_err(|error| AppError::io("cannot resolve snapshot path", &error))?;
    if !candidate.starts_with(&root) || candidate == root || !candidate.is_dir() {
        return Err(AppError::validation(
            "snapshot must be a folder inside the configured models directory",
        ));
    }
    Ok(candidate)
}

const MAX_UPDATE_STAGING_DEPTH: usize = 32;
const MAX_UPDATE_STAGING_ENTRIES: usize = 100_000;

fn same_file_name(left: &str, right: &str) -> bool {
    #[cfg(windows)]
    {
        left.eq_ignore_ascii_case(right)
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

fn push_unique_name(names: &mut Vec<String>, candidate: String) {
    if !names
        .iter()
        .any(|existing| same_file_name(existing, &candidate))
    {
        names.push(candidate);
    }
}

fn sort_folders_deepest_first(folders: &mut Vec<PathBuf>) {
    folders.sort_by(|left, right| {
        right
            .components()
            .count()
            .cmp(&left.components().count())
            .then_with(|| left.cmp(right))
    });
    folders.dedup();
}

/// `.{name}.tmp-{32hex}` written by `atomic_write` for `name`.
fn atomic_temp_name(file_name: &str) -> Option<&str> {
    let rest = file_name.strip_prefix('.')?;
    let (name, id) = rest.rsplit_once(".tmp-")?;
    (id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit())).then_some(name)
}

/// `.{name}.{id}.part` (16-hex resumable or 32-hex legacy download staging)
/// and `.{name}.tmp-{uuid}` (32-hex manifest replacement) are left only by an
/// interrupted write of the listed `name`.
fn staged_name(file_name: &str) -> Option<&str> {
    if let Some(value) = file_name
        .strip_prefix('.')
        .and_then(|rest| rest.strip_suffix(".part"))
    {
        let (name, id) = value.rsplit_once('.')?;
        return ((id.len() == 16 || id.len() == 32)
            && id.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then_some(name);
    }
    atomic_temp_name(file_name)
}

/// Collect regular files and subdirectories inside an app-owned `.aiolm-update-{32hex}`
/// staging directory without following symlinks or reparse points.
fn collect_update_staging_entries(
    stage_dir: &Path,
    files: &mut Vec<PathBuf>,
    folders: &mut Vec<PathBuf>,
) -> Result<(), AppError> {
    let mut pending = vec![(stage_dir.to_path_buf(), 0usize)];
    let mut entries_seen = 0usize;
    while let Some((dir, depth)) = pending.pop() {
        folders.push(dir.clone());
        let entries = fs::read_dir(&dir)
            .map_err(|error| AppError::io("cannot inspect update staging directory", &error))?;
        for entry in entries {
            entries_seen += 1;
            if entries_seen > MAX_UPDATE_STAGING_ENTRIES {
                return Err(AppError::validation(
                    "update staging directory exceeds the entry limit",
                ));
            }
            let entry = entry
                .map_err(|error| AppError::io("cannot inspect update staging entry", &error))?;
            let path = entry.path();
            let meta = fs::symlink_metadata(&path)
                .map_err(|error| AppError::io("cannot inspect update staging entry", &error))?;
            if meta.file_type().is_symlink()
                || !fs::canonicalize(&path).is_ok_and(|resolved| resolved == path)
            {
                return Err(AppError::validation(
                    "update staging entry is a link or outside its folder",
                ));
            }
            if meta.is_dir() {
                if depth >= MAX_UPDATE_STAGING_DEPTH {
                    return Err(AppError::validation(
                        "update staging directory is too deeply nested",
                    ));
                }
                pending.push((path, depth + 1));
            } else if meta.is_file() {
                files.push(path);
            } else {
                return Err(AppError::validation(
                    "update staging entry is not a regular file or directory",
                ));
            }
        }
    }
    Ok(())
}

/// Everything deleting a GGUF/mmproj selection removes beyond the model files
/// themselves: `.{name}.aiolm-update.json`, interrupted `.tmp-*` replacements
/// for those sidecars, and leftover `.aiolm-update-{32hex}` staging directories
/// whose `metadata.json` belongs to one of the deleted models.
fn plan_gguf_update_cleanup(files: &[PathBuf]) -> Result<(Vec<PathBuf>, Vec<PathBuf>), AppError> {
    let mut targets_by_parent: std::collections::BTreeMap<PathBuf, Vec<String>> =
        Default::default();
    for file in files {
        let (Some(raw_parent), Some(name)) = (
            file.parent(),
            file.file_name().and_then(|value| value.to_str()),
        ) else {
            continue;
        };
        let parent = fs::canonicalize(raw_parent).unwrap_or_else(|_| raw_parent.to_path_buf());
        let names = targets_by_parent.entry(parent.clone()).or_default();
        push_unique_name(names, name.to_owned());
        if let Some(parts) = crate::model_names::parse_gguf_shard(name) {
            let first_name = parts.format_part(1);
            if !same_file_name(&first_name, name)
                && !names
                    .iter()
                    .any(|existing| same_file_name(existing, &first_name))
            {
                let first_path = parent.join(&first_name);
                match fs::symlink_metadata(&first_path) {
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        push_unique_name(names, first_name);
                    }
                    Ok(_) => {}
                    Err(error) => {
                        return Err(AppError::io("cannot inspect model shard", &error));
                    }
                }
            }
        }
    }

    let mut update_files = Vec::new();
    let mut update_folders = Vec::new();
    for (parent, names) in targets_by_parent {
        let mut expected_sidecars = Vec::with_capacity(names.len());
        for name in &names {
            let sidecar = crate::discover::gguf_metadata(&parent.join(name))?;
            if let Some(sidecar_name) = sidecar.file_name().and_then(|value| value.to_str()) {
                push_unique_name(&mut expected_sidecars, sidecar_name.to_owned());
            }
            match fs::symlink_metadata(&sidecar) {
                Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => {
                    if let Ok(resolved) = fs::canonicalize(&sidecar) {
                        if resolved.parent() == Some(parent.as_path())
                            && resolved
                                .file_name()
                                .and_then(|value| value.to_str())
                                .zip(sidecar.file_name().and_then(|value| value.to_str()))
                                .is_some_and(|(actual, expected)| same_file_name(actual, expected))
                        {
                            update_files.push(resolved);
                        }
                    }
                }
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    return Err(AppError::io("cannot inspect model update metadata", &error));
                }
            }
        }

        let entries = match fs::read_dir(&parent) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(AppError::io("cannot inspect model update files", &error));
            }
        };
        for entry in entries {
            let Ok(entry) = entry else {
                continue;
            };
            let entry_name = entry.file_name();
            let Some(entry_name_str) = entry_name.to_str() else {
                continue;
            };
            let path = entry.path();
            if atomic_temp_name(entry_name_str).is_some_and(|base| {
                expected_sidecars
                    .iter()
                    .any(|expected| same_file_name(base, expected))
            }) && entry.file_type().is_ok_and(|kind| kind.is_file())
            {
                if fs::canonicalize(&path).is_ok_and(|resolved| resolved == path) {
                    update_files.push(path);
                }
                continue;
            }
            if crate::discover::is_update_staging_dir_name(entry_name_str)
                && entry.file_type().is_ok_and(|kind| kind.is_dir())
            {
                match fs::symlink_metadata(&path) {
                    Ok(meta)
                        if meta.is_dir()
                            && !meta.file_type().is_symlink()
                            && fs::canonicalize(&path).is_ok_and(|resolved| resolved == path) =>
                    {
                        if crate::discover::gguf_staging_owner_local_name(&path).is_some_and(
                            |owner| names.iter().any(|name| same_file_name(&owner, name)),
                        ) {
                            collect_update_staging_entries(
                                &path,
                                &mut update_files,
                                &mut update_folders,
                            )?;
                        }
                    }
                    Ok(_) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => {
                        return Err(AppError::io(
                            "cannot inspect update staging directory",
                            &error,
                        ));
                    }
                }
            }
        }
    }
    sort_folders_deepest_first(&mut update_folders);
    Ok((update_files, update_folders))
}

fn delete_model_files(files: &[PathBuf]) -> Result<(), AppError> {
    let (update_files, update_folders) = plan_gguf_update_cleanup(files)?;
    remove_files(files)?;
    for file in &update_files {
        match remove_verified_file(file, file) {
            Ok(()) => {}
            Err(error) if error.kind == crate::error::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(if files.is_empty() {
                    error
                } else {
                    error.with_code(DELETION_INCOMPLETE)
                });
            }
        }
    }
    for folder in &update_folders {
        let _ = fs::remove_dir(folder);
    }
    Ok(())
}

/// Everything deleting an app-owned snapshot removes, validated before any
/// removal: regular files its manifest lists, staging files this app left for
/// them, leftover update staging directories, then the manifest. Unlisted user
/// files are never included. Folders are returned deepest first and are only
/// ever removed when empty.
fn snapshot_deletion_plan(directory: &Path) -> Result<(Vec<PathBuf>, Vec<PathBuf>), AppError> {
    use crate::providers::artifacts::SNAPSHOT_MANIFEST;
    let manifest_path = directory.join(SNAPSHOT_MANIFEST);
    let manifest = crate::discover::read_snapshot_manifest(&manifest_path)?
        .ok_or_else(|| AppError::validation("only app-owned snapshots can be deleted; external folders and shared Hugging Face caches must be managed by their owner"))?;
    let mut listed: std::collections::BTreeMap<PathBuf, std::collections::HashSet<String>> =
        Default::default();
    listed
        .entry(directory.to_path_buf())
        .or_default()
        .insert(SNAPSHOT_MANIFEST.into());
    let mut files = Vec::new();
    for file in &manifest.files {
        let candidate = crate::discover::snapshot_path(directory, &file.path);
        let (Some(parent), Some(name)) = (
            candidate.parent(),
            candidate.file_name().and_then(|name| name.to_str()),
        ) else {
            return Err(AppError::validation("invalid snapshot ownership manifest"));
        };
        listed
            .entry(parent.to_path_buf())
            .or_default()
            .insert(name.to_owned());
        match fs::symlink_metadata(&candidate) {
            Ok(metadata)
                if metadata.is_file()
                    && fs::canonicalize(&candidate).is_ok_and(|resolved| resolved == candidate) =>
            {
                files.push(candidate)
            }
            Ok(_) => {
                return Err(AppError::validation(format!(
                    "snapshot entry is a link or not a regular file: {}",
                    file.path
                )));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(AppError::io(
                    &format!("cannot inspect snapshot file {}", file.path),
                    &error,
                ));
            }
        }
    }
    for (folder, names) in &listed {
        let Ok(entries) = fs::read_dir(folder) else {
            continue;
        };
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            if file_name
                .to_str()
                .and_then(staged_name)
                .is_some_and(|name| names.contains(name))
                && entry.file_type().is_ok_and(|kind| kind.is_file())
            {
                files.push(entry.path());
            }
        }
    }
    let mut staging_folders = Vec::new();
    for entry in fs::read_dir(directory)
        .map_err(|error| AppError::io("cannot inspect snapshot directory", &error))?
    {
        let entry =
            entry.map_err(|error| AppError::io("cannot inspect snapshot directory", &error))?;
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !crate::discover::is_update_staging_dir_name(name_str) {
            continue;
        }
        let path = entry.path();
        match fs::symlink_metadata(&path) {
            Ok(meta)
                if meta.is_dir()
                    && !meta.file_type().is_symlink()
                    && fs::canonicalize(&path).is_ok_and(|resolved| resolved == path) =>
            {
                collect_update_staging_entries(&path, &mut files, &mut staging_folders)?;
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(AppError::io(
                    "cannot inspect update staging directory",
                    &error,
                ));
            }
        }
    }
    files.push(manifest_path);
    let mut folders = listed
        .into_keys()
        .flat_map(|folder| {
            folder
                .ancestors()
                .take_while(|path| *path != directory && path.starts_with(directory))
                .map(Path::to_path_buf)
                .collect::<Vec<_>>()
        })
        .collect::<Vec<_>>();
    folders.extend(staging_folders);
    sort_folders_deepest_first(&mut folders);
    Ok((files, folders))
}

fn delete_snapshot(directory: &Path) -> Result<(), AppError> {
    let (files, folders) = snapshot_deletion_plan(directory)?;
    // The manifest is removed last, so an interrupted deletion can be retried.
    remove_files(&files)?;
    for folder in folders.iter().map(PathBuf::as_path).chain([directory]) {
        let _ = fs::remove_dir(folder);
    }
    Ok(())
}

/// Delete an app-owned snapshot for non-GUI clients after the same saved
/// binding checks as the desktop. Callers check their own running servers.
/// The folder remains when it still holds files the manifest does not list.
pub fn delete_owned_snapshot(cfg: &config::AppConfig, path: &Path) -> Result<PathBuf, AppError> {
    let candidate = ensure_deletable_snapshot(cfg, path)?;
    delete_snapshot(&candidate)?;
    Ok(candidate)
}

fn session_uses_model_file(server: &server::ServerState, candidate: &Path) -> bool {
    if !server.lifecycle.blocks_resource_change() {
        return false;
    }
    let mut paths = vec![&server.model, &server.mmproj, &server.draft_model]
        .into_iter()
        .filter(|path| !path.trim().is_empty())
        .cloned()
        .collect::<Vec<_>>();
    if let Some(cfg) = &server.execution {
        paths.extend(config_model_paths(cfg));
    }
    paths
        .into_iter()
        .any(|path| model_binding_uses_file(Path::new(&path), candidate))
}

/// A split binding names its entrypoint, but every shard remains in use.
/// Resolve each declared sibling so file aliases receive the same protection.
fn model_binding_uses_file(path: &Path, candidate: &Path) -> bool {
    if same_local_path(path, candidate) {
        return true;
    }
    let Some(parts) = path
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(crate::model_names::parse_gguf_shard)
    else {
        return false;
    };
    let parent = path.parent().unwrap_or(Path::new(""));
    (1..=parts.total)
        .any(|index| same_local_path(&parent.join(parts.format_part(index)), candidate))
}

#[tauri::command]
pub(crate) async fn pick_models_dir() -> Result<Option<String>, AppError> {
    Ok(rfd::AsyncFileDialog::new()
        .set_title("Choose a GGUF models directory")
        .pick_folder()
        .await
        .map(|handle| handle.path().to_string_lossy().into_owned()))
}

#[tauri::command]
pub(crate) async fn pick_lora_adapter() -> Result<Option<String>, AppError> {
    Ok(rfd::AsyncFileDialog::new()
        .set_title("Choose a LoRA adapter GGUF")
        .add_filter("GGUF adapter", &["gguf"])
        .pick_file()
        .await
        .map(|handle| handle.path().to_path_buf())
        .filter(|path| {
            path.extension()
                .and_then(|value| value.to_str())
                .is_some_and(|value| value.eq_ignore_ascii_case("gguf"))
        })
        .map(|path| path.to_string_lossy().into_owned()))
}

fn ensure_deletable_model_path(
    models_root: &Path,
    path: &Path,
    active_model: &str,
    active_mmproj: &str,
    active_draft: &str,
) -> Result<PathBuf, AppError> {
    let candidate = resolve_model_file(models_root, path)?;
    for active in [active_model, active_mmproj, active_draft] {
        if active.is_empty() {
            continue;
        }
        if model_binding_uses_file(Path::new(active), &candidate) {
            return Err(AppError::busy(SELECTED_FILE_PROBLEM));
        }
    }
    Ok(candidate)
}

/// Resolve a GGUF or projector file inside the library.
fn resolve_model_file(models_root: &Path, path: &Path) -> Result<PathBuf, AppError> {
    let root = fs::canonicalize(models_root)
        .map_err(|error| AppError::io("cannot resolve models root", &error))?;
    let candidate = fs::canonicalize(path)
        .map_err(|error| AppError::io("cannot resolve model path", &error))?;
    if !candidate.starts_with(&root) {
        return Err(AppError::validation(
            "model path must stay inside the configured models directory",
        ));
    }
    if !candidate.is_file() {
        return Err(AppError::validation("model path is not a regular file"));
    }
    if !matches!(
        candidate
            .extension()
            .and_then(|value| value.to_str())
            .map(|value| value.to_ascii_lowercase())
            .as_deref(),
        Some("gguf") | Some("mmproj")
    ) {
        return Err(AppError::validation(
            "only GGUF and mmproj files can be deleted",
        ));
    }
    Ok(candidate)
}

/// Validate a model/projector deletion request for non-GUI clients.
pub fn deletable_model_path(
    models_root: &Path,
    path: &Path,
    active_model: &str,
    active_mmproj: &str,
    active_draft: &str,
) -> Result<PathBuf, AppError> {
    ensure_deletable_model_path(models_root, path, active_model, active_mmproj, active_draft)
}

/// Delete a canonical GGUF or mmproj file returned by [`deletable_model_path`]
/// together with its app-owned update sidecars and staging directories.
pub fn delete_owned_model_file(path: &Path) -> Result<(), AppError> {
    delete_model_files(&[path.to_path_buf()])
}

#[cfg(test)]
mod tests {
    #[test]
    fn declared_context_length_reads_a_snapshot_config_and_its_nested_text_config() {
        let dir =
            std::env::temp_dir().join(format!("aiolm-context-length-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(super::declared_context_length(&dir), None);
        std::fs::write(
            dir.join("config.json"),
            r#"{"max_position_embeddings":32768}"#,
        )
        .unwrap();
        assert_eq!(super::declared_context_length(&dir), Some(32768));
        std::fs::write(
            dir.join("config.json"),
            r#"{"model_type":"vlm","text_config":{"max_position_embeddings":131072}}"#,
        )
        .unwrap();
        assert_eq!(super::declared_context_length(&dir), Some(131072));
        std::fs::write(dir.join("config.json"), r#"{"max_position_embeddings":0}"#).unwrap();
        assert_eq!(super::declared_context_length(&dir), None);
        std::fs::write(dir.join("config.json"), b"not json").unwrap();
        assert_eq!(super::declared_context_length(&dir), None);
        assert_eq!(super::declared_context_length(&dir.join("missing")), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn deletion_is_rejected_at_once_while_a_benchmark_holds_the_operation_gate() {
        let state = crate::state::AppState::default();
        let benchmark = state.operation.lock().await;
        let error = super::claim_deletion(&state).unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::Busy);
        drop(benchmark);
        assert!(super::claim_deletion(&state).is_ok());
    }

    #[test]
    fn imported_model_publisher_comes_from_repository_folders_inside_library() {
        let root = std::env::temp_dir().join(format!("aiolm-import-{}", uuid::Uuid::new_v4()));
        let mut header = b"GGUF".to_vec();
        header.extend_from_slice(&3u32.to_le_bytes());
        header.extend_from_slice(&0u64.to_le_bytes());
        header.extend_from_slice(&0u64.to_le_bytes());
        for (relative, expected) in [
            (
                "community-publisher/example-GGUF/model.gguf",
                Some("community-publisher/example-GGUF"),
            ),
            (
                "ExamplePublisher/example-GGUF/mmproj.gguf",
                Some("ExamplePublisher/example-GGUF"),
            ),
            ("hf/example/model/quant/model.gguf", Some("example/model")),
            ("model.gguf", None),
            ("quant/model.gguf", None),
            ("arbitrary/nested/folders/model.gguf", None),
            ("invalid owner/model/file.gguf", None),
        ] {
            let path = root.join(relative);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, &header).unwrap();
            let metadata = super::read_model_metadata(&path, None, Some(&root)).unwrap();
            assert_eq!(
                metadata.directory_repository.as_deref(),
                expected,
                "{relative}"
            );
            assert!(metadata.download_repository.is_none());
        }
        let narrower_root = root.join("community-publisher");
        assert!(super::directory_repository(
            &narrower_root,
            &root.join("ExamplePublisher/example-GGUF/mmproj.gguf")
        )
        .is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn model_publisher_uses_only_a_receipt_for_the_current_file() {
        let root = std::env::temp_dir().join(format!("aiolm-publisher-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("example.gguf");
        let mut header = b"GGUF".to_vec();
        header.extend_from_slice(&3u32.to_le_bytes());
        header.extend_from_slice(&0u64.to_le_bytes());
        header.extend_from_slice(&0u64.to_le_bytes());
        std::fs::write(&path, &header).unwrap();
        assert!(super::read_model_metadata(&path, Some(&root), None)
            .unwrap()
            .download_repository
            .is_none());
        crate::benchmark::download_receipt::record(
            &root,
            &path,
            "example-publisher/example-model",
            "example.gguf",
        )
        .unwrap();
        assert_eq!(
            super::read_model_metadata(&path, Some(&root), None)
                .unwrap()
                .download_repository
                .as_deref(),
            Some("example-publisher/example-model")
        );
        header.extend_from_slice(b"replacement");
        std::fs::write(&path, &header).unwrap();
        assert!(super::read_model_metadata(&path, Some(&root), None)
            .unwrap()
            .download_repository
            .is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    use super::*;

    #[tokio::test]
    async fn model_metadata_distinguishes_missing_files_and_invalid_headers() {
        let path = std::env::temp_dir().join(format!(
            "aiolm-metadata-errors-{}.gguf",
            uuid::Uuid::new_v4()
        ));
        let missing = model_metadata(path.to_string_lossy().into_owned())
            .await
            .unwrap_err();
        assert_eq!(missing.kind, crate::error::ErrorKind::NotFound);
        assert!(missing.message.starts_with("cannot open the model: "));
        fs::write(&path, b"NOPE").unwrap();
        let invalid = model_metadata(path.to_string_lossy().into_owned())
            .await
            .unwrap_err();
        fs::remove_file(path).unwrap();
        assert_eq!(invalid.kind, crate::error::ErrorKind::Validation);
        assert_eq!(invalid.message, "not a GGUF file");
    }

    #[test]
    fn model_delete_errors_preserve_missing_validation_and_busy_kinds() {
        use crate::error::ErrorKind;
        let root =
            std::env::temp_dir().join(format!("aiolm-delete-kinds-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let model = root.join("model.gguf");
        fs::write(&model, b"model").unwrap();
        let active = ensure_deletable_model_path(&root, &model, &model.to_string_lossy(), "", "")
            .unwrap_err();
        assert_eq!(active.kind, ErrorKind::Busy);
        assert_eq!(
            active.message,
            "select another model/projector/draft before deleting the active file"
        );
        let missing =
            ensure_deletable_model_path(&root, &root.join("missing.gguf"), "", "", "").unwrap_err();
        assert_eq!(missing.kind, ErrorKind::NotFound);
        let invalid = ensure_deletable_model_path(&root, &root, "", "", "").unwrap_err();
        assert_eq!(invalid.kind, ErrorKind::Validation);
        assert_eq!(invalid.message, "model path is not a regular file");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn model_delete_requires_root_containment_and_inactive_path() {
        let root = std::env::temp_dir().join(format!("aiolm-delete-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).expect("create model root");
        let model = root.join("nested").join("model.gguf");
        fs::create_dir_all(model.parent().unwrap()).expect("create nested model root");
        fs::write(&model, b"model").expect("write model");
        let canonical = model.canonicalize().expect("canonicalize model");
        assert!(ensure_deletable_model_path(&root, &model, "", "", "").is_ok());
        assert!(
            ensure_deletable_model_path(&root, &model, &canonical.to_string_lossy(), "", "")
                .is_err()
        );
        assert!(
            ensure_deletable_model_path(&root, &model, "", "", &canonical.to_string_lossy())
                .is_err()
        );
        assert!(
            super::deletable_model_path(&root, &model, "", "", &canonical.to_string_lossy())
                .is_err()
        );
        assert!(ensure_deletable_model_path(&root, Path::new("outside.gguf"), "", "", "").is_err());
        assert!(
            ensure_deletable_model_path(&root, Path::new("nested/model.txt"), "", "", "").is_err()
        );
        assert!(super::remove_verified_file(&canonical, &canonical).is_ok());
        assert!(!model.exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn every_model_role_in_a_running_session_blocks_file_deletion() {
        let root =
            std::env::temp_dir().join(format!("aiolm-session-delete-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).expect("create model root");
        let primary = root.join("primary.gguf");
        let projector = root.join("mmproj.gguf");
        let draft = root.join("draft.gguf");
        let adapter = root.join("adapter.gguf");
        for path in [&primary, &projector, &draft, &adapter] {
            fs::write(path, b"model").expect("write model fixture");
        }
        let mut server = crate::server::ServerState::default();
        server.lifecycle = crate::server::Lifecycle::Ready;
        server.model = primary.to_string_lossy().into_owned();
        server.mmproj = projector.to_string_lossy().into_owned();
        server.draft_model = draft.to_string_lossy().into_owned();
        server.execution = Some(config::AppConfig {
            lora_adapters: vec![config::LoraAdapterConfig {
                path: adapter.to_string_lossy().into_owned(),
                scale: 1.0,
                enabled: true,
            }],
            ..Default::default()
        });
        assert!(super::session_uses_model_file(
            &server,
            &adapter.canonicalize().unwrap()
        ));

        assert!(super::session_uses_model_file(
            &server,
            &primary.canonicalize().unwrap()
        ));
        assert!(super::session_uses_model_file(
            &server,
            &projector.canonicalize().unwrap()
        ));
        assert!(super::session_uses_model_file(
            &server,
            &draft.canonicalize().unwrap()
        ));

        server.lifecycle = crate::server::Lifecycle::Stopped;
        assert!(!super::session_uses_model_file(
            &server,
            &primary.canonicalize().unwrap()
        ));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn every_shard_of_a_saved_model_binding_is_protected() {
        let root =
            std::env::temp_dir().join(format!("aiolm-saved-shards-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let first = root.join("model-00001-of-00002.gguf");
        let second = root.join("model-00002-of-00002.gguf");
        let unrelated = root.join("other-00002-of-00002.gguf");
        for path in [&first, &second, &unrelated] {
            fs::write(path, b"synthetic shard").unwrap();
        }
        let binding = first.to_string_lossy();
        for (primary, projector, draft) in [
            (binding.as_ref(), "", ""),
            ("", binding.as_ref(), ""),
            ("", "", binding.as_ref()),
        ] {
            assert!(
                ensure_deletable_model_path(&root, &second, primary, projector, draft).is_err()
            );
            assert!(
                ensure_deletable_model_path(&root, &unrelated, primary, projector, draft).is_ok()
            );
        }
        fs::remove_file(&first).unwrap();
        assert!(ensure_deletable_model_path(&root, &second, &binding, "", "").is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_running_named_session_protects_later_shards_of_every_model_role() {
        let root =
            std::env::temp_dir().join(format!("aiolm-session-shards-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let first = root.join("model-00001-of-00002.gguf");
        let second = root.join("model-00002-of-00002.gguf");
        fs::write(&first, b"synthetic first shard").unwrap();
        fs::write(&second, b"synthetic second shard").unwrap();
        let candidate = second.canonicalize().unwrap();
        for role in ["primary", "projector", "draft"] {
            let mut server = crate::server::ServerState::default();
            server.lifecycle = crate::server::Lifecycle::Ready;
            let binding = first.to_string_lossy().into_owned();
            match role {
                "primary" => server.model = binding,
                "projector" => server.mmproj = binding,
                _ => server.draft_model = binding,
            }
            assert!(session_uses_model_file(&server, &candidate), "{role}");
            server.lifecycle = crate::server::Lifecycle::Stopped;
            assert!(!session_uses_model_file(&server, &candidate), "{role}");
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn shard_bindings_protect_the_files_reached_through_aliases() {
        use std::os::unix::fs::symlink;
        let root =
            std::env::temp_dir().join(format!("aiolm-shard-aliases-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("weights")).unwrap();
        let primary = root.join("weights/primary.gguf");
        let shared = root.join("weights/shared.gguf");
        fs::write(&primary, b"synthetic first shard").unwrap();
        fs::write(&shared, b"synthetic second shard").unwrap();
        let first = root.join("model-00001-of-00002.gguf");
        symlink(&primary, &first).unwrap();
        symlink(&shared, root.join("model-00002-of-00002.gguf")).unwrap();
        assert!(model_binding_uses_file(
            &first,
            &shared.canonicalize().unwrap()
        ));
        fs::remove_dir_all(root).unwrap();
    }

    fn snapshot_fixture(label: &str) -> (PathBuf, PathBuf) {
        use crate::providers::artifacts::{SnapshotFile, SnapshotManifest, SNAPSHOT_MANIFEST};
        let root =
            std::env::temp_dir().join(format!("aiolm-snapshot-{label}-{}", uuid::Uuid::new_v4()));
        let snapshot = root
            .join("hf")
            .join("example")
            .join("model")
            .join("snapshots")
            .join("0".repeat(40));
        fs::create_dir_all(snapshot.join("nested").join("deeper")).unwrap();
        let files = [
            "config.json",
            "model.safetensors",
            "nested/deeper/tokenizer.json",
            "missing.safetensors",
        ];
        for file in &files[..3] {
            fs::write(
                crate::discover::snapshot_path(&snapshot, file),
                b"synthetic",
            )
            .unwrap();
        }
        let manifest = SnapshotManifest {
            format: 1,
            repository: "example/model".into(),
            revision: "0".repeat(40),
            selected_file: None,
            files: files
                .iter()
                .map(|path| SnapshotFile {
                    path: (*path).into(),
                    remote_path: None,
                    size: 9,
                    oid: None,
                })
                .collect(),
            complete: false,
        };
        fs::write(
            snapshot.join(SNAPSHOT_MANIFEST),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
        (
            root.canonicalize().unwrap(),
            snapshot.canonicalize().unwrap(),
        )
    }

    #[test]
    fn snapshot_deletion_removes_only_manifest_owned_files_and_staging() {
        let (root, snapshot) = snapshot_fixture("owned");
        let part = format!(
            ".missing.safetensors.{}.part",
            uuid::Uuid::new_v4().simple()
        );
        let manifest_temporary = format!(
            ".{}.tmp-{}",
            crate::providers::artifacts::SNAPSHOT_MANIFEST,
            uuid::Uuid::new_v4().simple()
        );
        for name in [&part, &manifest_temporary] {
            fs::write(snapshot.join(name), b"staged").unwrap();
        }
        // Unlisted files, including look-alike staging names, belong to the user.
        for name in [
            "notes.txt",
            ".notes.txt.0123456789abcdef0123456789abcdef.part",
            ".model.safetensors.not-a-uuid.part",
        ] {
            fs::write(snapshot.join(name), b"user").unwrap();
        }
        fs::write(snapshot.join("nested").join("user.json"), b"user").unwrap();
        delete_snapshot(&snapshot).unwrap();
        let mut remaining = fs::read_dir(&snapshot)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect::<Vec<_>>();
        remaining.sort();
        assert_eq!(
            remaining,
            [
                ".model.safetensors.not-a-uuid.part",
                ".notes.txt.0123456789abcdef0123456789abcdef.part",
                "nested",
                "notes.txt"
            ]
        );
        assert!(
            !snapshot.join("nested").join("deeper").exists(),
            "emptied folders are removed"
        );
        assert!(snapshot.join("nested").join("user.json").exists());

        let (_, clean) = snapshot_fixture("clean");
        assert!(
            delete_owned_snapshot(
                &config::AppConfig {
                    models_dir: root.to_string_lossy().into_owned(),
                    ..Default::default()
                },
                &clean
            )
            .is_err(),
            "outside its own library"
        );
        delete_snapshot(&clean).unwrap();
        assert!(!clean.exists());
        let _ = fs::remove_dir_all(root);
        let _ = fs::remove_dir_all(clean.ancestors().nth(5).unwrap());
    }

    #[test]
    fn deleting_flattened_selected_snapshot_preserves_remote_paths_and_sibling_installs() {
        use crate::providers::artifacts::{SnapshotFile, SnapshotManifest, SNAPSHOT_MANIFEST};
        let (root, whole) = snapshot_fixture("selected-isolation");
        let snapshots = whole.parent().unwrap();
        let selected = snapshots.join("1".repeat(40));
        let sibling = snapshots.join("2".repeat(40));
        for directory in [&selected, &sibling] {
            fs::create_dir_all(directory).unwrap();
            fs::write(directory.join("config.json"), b"{}").unwrap();
            fs::write(directory.join("model.safetensors"), b"selected weights").unwrap();
        }
        // This unlisted path looks like the original repository's location,
        // but only the normalized local binding belongs to this install.
        fs::create_dir_all(selected.join("nested")).unwrap();
        fs::write(selected.join("nested/variant.safetensors"), b"user copy").unwrap();
        let manifest = SnapshotManifest {
            format: 2,
            repository: "example/model".into(),
            revision: "a".repeat(40),
            selected_file: Some("nested/variant.safetensors".into()),
            files: vec![
                SnapshotFile {
                    path: "config.json".into(),
                    remote_path: Some("nested/config.json".into()),
                    size: 2,
                    oid: None,
                },
                SnapshotFile {
                    path: "model.safetensors".into(),
                    remote_path: Some("nested/variant.safetensors".into()),
                    size: 16,
                    oid: None,
                },
            ],
            complete: true,
        };
        fs::write(
            selected.join(SNAPSHOT_MANIFEST),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
        let mut sibling_manifest = manifest.clone();
        sibling_manifest.selected_file = Some("nested/another.safetensors".into());
        sibling_manifest.files[1].remote_path = sibling_manifest.selected_file.clone();
        let sibling_metadata = serde_json::to_vec(&sibling_manifest).unwrap();
        fs::write(sibling.join(SNAPSHOT_MANIFEST), &sibling_metadata).unwrap();
        let cfg = config::AppConfig {
            models_dir: root.to_string_lossy().into_owned(),
            ..Default::default()
        };
        delete_owned_snapshot(&cfg, &selected).unwrap();
        assert!(!selected.join("model.safetensors").exists());
        assert!(!selected.join("config.json").exists());
        assert!(!selected.join(SNAPSHOT_MANIFEST).exists());
        assert_eq!(
            fs::read(selected.join("nested/variant.safetensors")).unwrap(),
            b"user copy"
        );
        assert_eq!(
            fs::read(sibling.join("model.safetensors")).unwrap(),
            b"selected weights"
        );
        assert_eq!(
            fs::read(sibling.join(SNAPSHOT_MANIFEST)).unwrap(),
            sibling_metadata
        );
        assert!(whole.join("model.safetensors").is_file());
        assert!(whole.join(SNAPSHOT_MANIFEST).is_file());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn snapshot_deletion_validates_everything_before_removing_anything() {
        let (root, snapshot) = snapshot_fixture("invalid");
        fs::remove_file(snapshot.join("model.safetensors")).unwrap();
        fs::create_dir(snapshot.join("model.safetensors")).unwrap();
        assert!(delete_snapshot(&snapshot).is_err());
        assert!(
            snapshot.join("config.json").exists()
                && snapshot
                    .join(crate::providers::artifacts::SNAPSHOT_MANIFEST)
                    .exists()
        );
        fs::remove_file(snapshot.join(crate::providers::artifacts::SNAPSHOT_MANIFEST)).unwrap();
        assert!(delete_snapshot(&snapshot)
            .unwrap_err()
            .message
            .contains("app-owned"));
        assert!(snapshot.join("config.json").exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn saved_and_running_bindings_block_snapshot_deletion() {
        let (root, snapshot) = snapshot_fixture("bindings");
        let inside = snapshot.join("config.json").to_string_lossy().into_owned();
        let base = config::AppConfig {
            models_dir: root.to_string_lossy().into_owned(),
            ..Default::default()
        };
        assert_eq!(
            ensure_deletable_snapshot(&base, &snapshot).unwrap(),
            snapshot
        );
        assert!(
            ensure_deletable_snapshot(&base, &root).is_err(),
            "the library root is not a snapshot"
        );
        assert!(
            ensure_deletable_snapshot(&base, &snapshot.join("config.json")).is_err(),
            "files use the GGUF path"
        );
        let mut options = serde_json::Map::new();
        options.insert(
            "embedding_model".into(),
            serde_json::json!(snapshot.to_string_lossy()),
        );
        let mut lora = serde_json::Map::new();
        lora.insert(
            "lora_adapters".into(),
            serde_json::json!([{ "name": "adapter", "path": inside }]),
        );
        for cfg in [
            config::AppConfig {
                active_model: snapshot.to_string_lossy().into_owned(),
                ..base.clone()
            },
            config::AppConfig {
                mmproj: inside.clone(),
                ..base.clone()
            },
            config::AppConfig {
                spec_draft_model: inside.clone(),
                ..base.clone()
            },
            config::AppConfig {
                lora_adapters: vec![config::LoraAdapterConfig {
                    path: inside.clone(),
                    scale: 1.0,
                    enabled: true,
                }],
                ..base.clone()
            },
            // Bindings of a provider that is not selected now still count.
            config::AppConfig {
                provider_options: [("mlx-vlm".to_owned(), options)].into(),
                ..base.clone()
            },
            config::AppConfig {
                provider_options: [("vllm".to_owned(), lora)].into(),
                ..base.clone()
            },
        ] {
            assert!(ensure_deletable_snapshot(&cfg, &snapshot).is_err());
            assert!(delete_owned_snapshot(&cfg, &snapshot).is_err());
        }
        let mut server = crate::server::ServerState::default();
        server.lifecycle = crate::server::Lifecycle::Ready;
        server.draft_model = inside.clone();
        assert!(session_uses_snapshot(&server, &snapshot));
        server.draft_model.clear();
        server.execution = Some(config::AppConfig {
            spec_draft_model: inside,
            ..Default::default()
        });
        assert!(session_uses_snapshot(&server, &snapshot));
        server.lifecycle = crate::server::Lifecycle::Stopped;
        assert!(!session_uses_snapshot(&server, &snapshot));
        assert!(snapshot.join("config.json").exists());
        assert_eq!(delete_owned_snapshot(&base, &snapshot).unwrap(), snapshot);
        assert!(!snapshot.exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn only_staging_names_with_an_app_identifier_are_recognized() {
        let id = uuid::Uuid::new_v4().simple().to_string();
        assert_eq!(
            staged_name(&format!(".model.safetensors.{id}.part")),
            Some("model.safetensors")
        );
        assert_eq!(
            staged_name(".model.safetensors.0123456789abcdef.part"),
            Some("model.safetensors")
        );
        assert_eq!(
            staged_name(&format!(".config.json.tmp-{id}")),
            Some("config.json")
        );
        for name in [
            "model.safetensors.part",
            ".model.safetensors.part",
            &format!("model.{id}.part"),
            ".model.short.part",
            ".config.json.tmp-0123456789abcdef",
            &format!(".model.{}.part", "g".repeat(32)),
        ] {
            assert_eq!(staged_name(name), None, "{name}");
        }
    }

    #[test]
    fn execution_file_bindings_protect_named_sessions_after_served_id_replacement() {
        // Supplemental exact-guard coverage, not public deletion or readiness proof.
        struct Area(PathBuf);
        impl Drop for Area {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let owned_path =
            std::env::temp_dir().join(format!("aiolm-live-binding-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&owned_path).unwrap();
        let area = Area(owned_path);
        let first = area.0.join("loaded-00001-of-00002.gguf");
        let second = area.0.join("loaded-00002-of-00002.gguf");
        let unrelated = area.0.join("other.gguf");
        for path in [&first, &second, &unrelated] {
            fs::write(path, b"synthetic fixture").unwrap();
        }
        let candidates = [
            first.canonicalize().unwrap(),
            second.canonicalize().unwrap(),
        ];
        let unrelated = unrelated.canonicalize().unwrap();
        let mut observations = Vec::new();
        for role in [
            "primary",
            "projector",
            "draft",
            "enabled-lora",
            "disabled-lora",
        ] {
            let mut cfg = config::AppConfig::default();
            let binding = first.to_string_lossy().into_owned();
            match role {
                "primary" => cfg.active_model = binding,
                "projector" => cfg.mmproj = binding,
                "draft" => cfg.spec_draft_model = binding,
                _ => cfg.lora_adapters.push(config::LoraAdapterConfig {
                    path: binding,
                    scale: 1.0,
                    enabled: role == "enabled-lora",
                }),
            }
            let mut state = crate::server::ServerState::new();
            state.model = "fake-model".into();
            state.execution = Some(cfg);
            for lifecycle in [
                crate::server::Lifecycle::Starting,
                crate::server::Lifecycle::Ready,
                crate::server::Lifecycle::Stopping,
                crate::server::Lifecycle::Stopped,
            ] {
                state.lifecycle = lifecycle;
                observations.push((
                    role,
                    lifecycle,
                    candidates
                        .iter()
                        .map(|path| session_uses_model_file(&state, path))
                        .collect::<Vec<_>>(),
                    session_uses_model_file(&state, &unrelated),
                ));
            }
        }
        let all_files_present = [&first, &second]
            .iter()
            .all(|path| fs::read(path).unwrap() == b"synthetic fixture");
        // Every observation is collected and the owned directory removed before assertions.
        let owned_path = area.0.clone();
        drop(area);
        assert!(
            !owned_path.exists(),
            "owned guard fixture directory removed"
        );
        assert!(all_files_present);
        eprintln!("guard observations after checked owned-area cleanup: {observations:?}");
        for (role, lifecycle, protected, unrelated) in observations {
            let expected = lifecycle.blocks_resource_change() && role != "disabled-lora";
            eprintln!(
                "guard {role}/{lifecycle:?}: protected={protected:?}, unrelated={unrelated}, expected={expected}; owned area absent"
            );
            assert_eq!(protected, [expected, expected], "{role}/{lifecycle:?}");
            assert!(!unrelated, "{role}/{lifecycle:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn execution_shards_protect_their_link_targets_after_served_id_replacement() {
        // Supplemental guard-only link case on the already supported Unix path.
        use std::os::unix::fs::symlink;
        struct Area(PathBuf);
        impl Drop for Area {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let owned_path =
            std::env::temp_dir().join(format!("aiolm-live-binding-link-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&owned_path).unwrap();
        let area = Area(owned_path);
        let first_target = area.0.join("first.gguf");
        let second_target = area.0.join("second.gguf");
        fs::write(&first_target, b"synthetic first").unwrap();
        fs::write(&second_target, b"synthetic second").unwrap();
        let first = area.0.join("loaded-00001-of-00002.gguf");
        symlink(&first_target, &first).unwrap();
        symlink(&second_target, area.0.join("loaded-00002-of-00002.gguf")).unwrap();
        let mut state = crate::server::ServerState::new();
        state.lifecycle = crate::server::Lifecycle::Ready;
        state.model = "fake-model".into();
        state.execution = Some(config::AppConfig {
            active_model: first.to_string_lossy().into_owned(),
            ..Default::default()
        });
        let protected = session_uses_model_file(&state, &second_target.canonicalize().unwrap());
        state.lifecycle = crate::server::Lifecycle::Stopped;
        let stopped = session_uses_model_file(&state, &second_target.canonicalize().unwrap());
        let owned_path = area.0.clone();
        drop(area);
        assert!(
            !owned_path.exists(),
            "owned guard fixture directory removed"
        );
        assert!(protected);
        assert!(!stopped);
    }

    fn split_model_fixture(label: &str) -> (PathBuf, PathBuf, PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!(
            "aiolm-delete-plan-{label}-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&root).unwrap();
        let first = root.join("model-00001-of-00002.gguf");
        let second = root.join("model-00002-of-00002.gguf");
        let other = root.join("other.gguf");
        for file in [&first, &second, &other] {
            fs::write(file, b"synthetic").unwrap();
        }
        (
            root.canonicalize().unwrap(),
            first.canonicalize().unwrap(),
            second.canonicalize().unwrap(),
            other.canonicalize().unwrap(),
        )
    }

    fn profile_library(
        entries: serde_json::Value,
        applied: serde_json::Value,
    ) -> config::profiles::SettingsProfileLibrary {
        serde_json::from_value(serde_json::json!({
            "version": 1,
            "revision": 4,
            "entries": entries,
            "applied": applied,
            "legacy_imported": false,
        }))
        .unwrap()
    }

    #[test]
    fn deletion_plan_reports_every_saved_reference_to_a_split_model() {
        let (root, first, second, other) = split_model_fixture("split");
        let text = |path: &Path| path.to_string_lossy().into_owned();
        let session = |id: &str, primary: &Path, draft: &str| config::SessionDefinition {
            id: id.into(),
            name: format!("Session {id}"),
            models: config::SessionModels {
                primary_model: text(primary),
                mmproj: String::new(),
                draft_model: draft.into(),
            },
            ..Default::default()
        };
        let cfg = config::AppConfig {
            models_dir: text(&root),
            // The entrypoint names the split model; the second shard is bound too.
            active_model: text(&first),
            spec_draft_model: text(&second),
            mmproj: text(&other),
            api_listed_models: vec![text(&first), text(&other)],
            sessions: vec![
                session("bound", &first, ""),
                session("draft", &other, &text(&second)),
                session("unrelated", &other, ""),
            ],
            settings_profiles: Some(profile_library(
                serde_json::json!([
                    {
                        "id": "uses-draft", "name": "Uses draft", "scope": "global", "revision": 2,
                        "settings": { "spec_draft_model": text(&second), "spec_type": "draft" },
                    },
                    {
                        "id": "unrelated", "name": "Unrelated", "scope": "global", "revision": 1,
                        "settings": { "mmproj": text(&other) },
                    },
                ]),
                serde_json::json!({
                "model:first": { "model": text(&first), "settings": {}, "system_prompt": "" },
                "model:other": {
                    "model": text(&other),
                    "settings": { "spec_draft_model": text(&second), "mmproj": text(&other) },
                    "system_prompt": "",
                },
                "session:bound": { "model": text(&first), "settings": {}, "system_prompt": "" },
                }),
            )),
            ..Default::default()
        };
        let state = crate::state::AppState::default();
        let target = deletion_target(
            &state,
            &cfg,
            &text(&first),
            Some(vec![text(&first), text(&second)]),
        )
        .unwrap();
        assert_eq!(target.selection_problem(&cfg), Some(SELECTED_FILE_PROBLEM));
        let bindings = deletion_bindings(&cfg, &target);
        assert_eq!(
            bindings.active_model.as_deref(),
            Some(text(&first).as_str())
        );
        assert_eq!(
            bindings.spec_draft_model.as_deref(),
            Some(text(&second).as_str())
        );
        assert_eq!(bindings.mmproj, None);
        assert_eq!(bindings.api_listed_models, vec![text(&first)]);
        assert_eq!(
            bindings.sessions,
            vec![
                SessionDeletionBinding {
                    id: "bound".into(),
                    name: "Session bound".into(),
                    primary_model: Some(text(&first)),
                    ..Default::default()
                },
                SessionDeletionBinding {
                    id: "draft".into(),
                    name: "Session draft".into(),
                    draft_model: Some(text(&second)),
                    ..Default::default()
                },
            ]
        );
        // A session's own application stays with its definition.
        assert_eq!(
            bindings.profile_applications,
            vec![ProfileApplicationBinding {
                key: "model:first".into(),
                model: text(&first),
            }]
        );
        assert_eq!(
            bindings.profile_settings,
            vec![ProfileSettingBinding {
                key: "model:other".into(),
                spec_draft_model: Some(text(&second)),
                ..Default::default()
            }]
        );
        assert_eq!(
            bindings.profile_entries,
            vec![ProfileEntryBinding {
                id: "uses-draft".into(),
                spec_draft_model: Some(text(&second)),
                ..Default::default()
            }]
        );
        let released = config::AppConfig {
            active_model: String::new(),
            spec_draft_model: String::new(),
            ..cfg.clone()
        };
        assert_eq!(target.selection_problem(&released), None);
        assert!(
            first.exists() && second.exists(),
            "the plan removes nothing"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn deletion_plan_keeps_refusing_what_releasing_the_selection_cannot_resolve() {
        let (root, snapshot) = snapshot_fixture("plan");
        let inside = snapshot.join("config.json").to_string_lossy().into_owned();
        let path = snapshot.to_string_lossy().into_owned();
        let base = config::AppConfig {
            models_dir: root.to_string_lossy().into_owned(),
            active_model: path.clone(),
            mmproj: inside.clone(),
            ..Default::default()
        };
        let state = crate::state::AppState::default();
        let target = deletion_target(&state, &base, &path, None).unwrap();
        assert_eq!(
            target.selection_problem(&base),
            Some(SELECTED_SNAPSHOT_PROBLEM)
        );
        let bindings = deletion_bindings(&base, &target);
        assert_eq!(bindings.active_model.as_deref(), Some(path.as_str()));
        assert_eq!(bindings.mmproj.as_deref(), Some(inside.as_str()));
        let mut options = serde_json::Map::new();
        options.insert("embedding_model".into(), serde_json::json!(path));
        for cfg in [
            config::AppConfig {
                lora_adapters: vec![config::LoraAdapterConfig {
                    path: inside.clone(),
                    scale: 1.0,
                    enabled: true,
                }],
                ..base.clone()
            },
            config::AppConfig {
                provider_options: [("mlx-vlm".to_owned(), options.clone())].into(),
                ..base.clone()
            },
        ] {
            let error = deletion_target(&state, &cfg, &path, None).err().unwrap();
            assert_eq!(error.kind, crate::error::ErrorKind::Busy);
        }
        fs::remove_file(snapshot.join(crate::providers::artifacts::SNAPSHOT_MANIFEST)).unwrap();
        let error = deletion_target(&state, &base, &path, None).err().unwrap();
        assert_eq!(error.kind, crate::error::ErrorKind::Validation);
        assert!(snapshot.join("config.json").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_failure_after_a_removed_file_marks_the_deletion_incomplete() {
        let (root, first, second, _other) = split_model_fixture("incomplete");
        let missing = root.join("missing.gguf");
        let untouched = remove_files(std::slice::from_ref(&missing)).unwrap_err();
        assert_eq!(untouched.code, None);
        let partial = remove_files(&[first.clone(), missing]).unwrap_err();
        assert_eq!(partial.code, Some(DELETION_INCOMPLETE));
        assert!(!first.exists());
        assert!(second.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn deletion_plan_rejects_when_operation_or_overlapping_download_is_active() {
        let (root, first, _second, other) = split_model_fixture("plan-busy");
        let cfg = config::AppConfig {
            models_dir: root.to_string_lossy().into_owned(),
            ..Default::default()
        };
        let state = crate::state::AppState::default();
        let other_path = other.to_string_lossy().into_owned();

        let held_op = state.operation.lock().await;
        let op_error = plan_model_deletion(&state, &cfg, &other_path, None).unwrap_err();
        assert_eq!(op_error.kind, crate::error::ErrorKind::Busy);
        drop(held_op);

        let key = format!(
            "file:{}",
            crate::jobs::download_jobs::normalize_path_key(&first)
        );
        let download = state.download_jobs.begin("dl-overlap", vec![key]).unwrap();
        let first_path = first.to_string_lossy().into_owned();
        let dl_error = plan_model_deletion(&state, &cfg, &first_path, None).unwrap_err();
        assert_eq!(dl_error.kind, crate::error::ErrorKind::Busy);
        assert!(plan_model_deletion(&state, &cfg, &other_path, None).is_ok());
        drop(download);
        assert!(plan_model_deletion(&state, &cfg, &first_path, None).is_ok());

        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn a_load_in_progress_protects_only_the_files_it_names() {
        let (root, first, second, other) = split_model_fixture("loading-delete");
        let projector = root.join("mmproj-vision.gguf");
        fs::write(&projector, b"synthetic").unwrap();
        let cfg = config::AppConfig {
            models_dir: root.to_string_lossy().into_owned(),
            ..Default::default()
        };
        let state = crate::state::AppState::default();
        // A load still queued or validating: it holds the load queue and has
        // no process yet, only its accepted request.
        let _loading = state.launches.lock().await;
        let _pending = state
            .sessions
            .begin_pending_launch(
                "named",
                crate::session::PendingLaunch::for_config(
                    &config::AppConfig {
                        active_model: first.to_string_lossy().into_owned(),
                        mmproj: projector.to_string_lossy().into_owned(),
                        ..Default::default()
                    },
                    None,
                ),
            )
            .unwrap();
        let other_path = other.to_string_lossy().into_owned();
        assert!(plan_model_deletion(&state, &cfg, &other_path, None).is_ok());
        for used in [&first, &second, &projector] {
            let error = plan_model_deletion(&state, &cfg, &used.to_string_lossy(), None)
                .expect_err("a file the load names must stay");
            assert_eq!(error.kind, crate::error::ErrorKind::Busy);
        }

        // A deletion in progress keeps loads off its files, and only those.
        let deleting = state
            .download_jobs
            .claim_paths_for_cleanup(std::slice::from_ref(&other_path))
            .unwrap();
        let load = |model: &Path| config::AppConfig {
            active_model: model.to_string_lossy().into_owned(),
            ..Default::default()
        };
        let refused =
            super::super::server::ensure_model_files_available(&state, &load(&other)).unwrap_err();
        assert_eq!(refused.kind, crate::error::ErrorKind::Busy);
        assert!(super::super::server::ensure_model_files_available(&state, &load(&first)).is_ok());
        drop(deleting);
        assert!(super::super::server::ensure_model_files_available(&state, &load(&other)).is_ok());

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn default_server_running_allows_deleting_unrelated_models_and_blocks_its_own_models() {
        let (root, first, second, other) = split_model_fixture("default-server-delete");
        let projector = root.join("mmproj-vision.gguf");
        let draft = root.join("draft.gguf");
        let adapter = root.join("adapter.gguf");
        for path in [&projector, &draft, &adapter] {
            fs::write(path, b"synthetic").unwrap();
        }
        let cfg = config::AppConfig {
            models_dir: root.to_string_lossy().into_owned(),
            ..Default::default()
        };
        let state = crate::state::AppState::default();
        {
            let mut server = state.server.lock().unwrap();
            server.lifecycle = crate::server::Lifecycle::Ready;
            server.model = first.to_string_lossy().into_owned();
            server.mmproj = projector.to_string_lossy().into_owned();
            server.draft_model = draft.to_string_lossy().into_owned();
            server.execution = Some(config::AppConfig {
                lora_adapters: vec![config::LoraAdapterConfig {
                    path: adapter.to_string_lossy().into_owned(),
                    scale: 1.0,
                    enabled: true,
                }],
                ..Default::default()
            });
        }

        // Unrelated model can be planned/deleted while the default server is running.
        assert!(deletion_target(&state, &cfg, &other.to_string_lossy(), None).is_ok());

        // Primary model, second shard, projector, draft, and enabled LoRA are blocked.
        for used in [&first, &second, &projector, &draft, &adapter] {
            let err = deletion_target(&state, &cfg, &used.to_string_lossy(), None)
                .err()
                .expect("model used by default server must be rejected");
            assert_eq!(err.kind, crate::error::ErrorKind::Busy);
            assert_eq!(err.message, "stop the server before deleting a model");
        }

        // Pending launches also protect their target model while leaving others deletable.
        {
            let mut server = state.server.lock().unwrap();
            server.lifecycle = crate::server::Lifecycle::Stopped;
            server.execution = None;
        }
        let _pending = state
            .sessions
            .begin_pending_launch(
                crate::session::DEFAULT_SESSION_ID,
                crate::session::PendingLaunch::new(&first.to_string_lossy(), None),
            )
            .unwrap();
        assert!(deletion_target(&state, &cfg, &other.to_string_lossy(), None).is_ok());
        let pending_err = deletion_target(&state, &cfg, &second.to_string_lossy(), None)
            .err()
            .expect("pending launch target shard must be protected");
        assert_eq!(pending_err.kind, crate::error::ErrorKind::Busy);
        assert_eq!(
            pending_err.message,
            "stop the server before deleting a model"
        );

        let _ = fs::remove_dir_all(root);
    }

    fn write_gguf_update_manifest(stage_dir: &Path, entrypoint: &str, local: &str) {
        fs::create_dir_all(stage_dir.join("data")).unwrap();
        fs::create_dir_all(stage_dir.join("backup")).unwrap();
        fs::write(stage_dir.join("data").join("0"), b"staged weights").unwrap();
        fs::write(stage_dir.join("backup").join("0"), b"backup weights").unwrap();
        let manifest = serde_json::json!({
            "format": 1,
            "repository": "example/model",
            "revision": "a".repeat(40),
            "entrypoint": entrypoint,
            "companions": false,
            "files": [{
                "remote": entrypoint,
                "local": local,
                "size": 14,
                "oid": null
            }]
        });
        fs::write(
            stage_dir.join("metadata.json"),
            serde_json::to_vec_pretty(&manifest).unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn gguf_deletion_removes_owned_update_files_and_preserves_siblings() {
        let root = std::env::temp_dir().join(format!("aiolm-gguf-upd-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();

        let model = root.join("model.gguf");
        let sidecar = root.join(".model.gguf.aiolm-update.json");
        let temp_id = uuid::Uuid::new_v4().simple().to_string();
        let sidecar_tmp = root.join(format!("..model.gguf.aiolm-update.json.tmp-{temp_id}"));
        let stage_id = uuid::Uuid::new_v4().simple().to_string();
        let stage_dir = root.join(format!(".aiolm-update-{stage_id}"));

        let other = root.join("other.gguf");
        let other_sidecar = root.join(".other.gguf.aiolm-update.json");
        let other_stage_id = uuid::Uuid::new_v4().simple().to_string();
        let other_stage_dir = root.join(format!(".aiolm-update-{other_stage_id}"));
        let config = root.join("config.json");
        let notes = root.join("notes.txt");
        let user_dir = root.join(".aiolm-update-notes");

        fs::write(&model, b"model weights").unwrap();
        fs::write(&sidecar, b"{}").unwrap();
        fs::write(&sidecar_tmp, b"partial").unwrap();
        write_gguf_update_manifest(&stage_dir, "model.gguf", "model.gguf");

        fs::write(&other, b"other weights").unwrap();
        fs::write(&other_sidecar, b"{\"keep\":true}").unwrap();
        write_gguf_update_manifest(&other_stage_dir, "other.gguf", "other.gguf");
        fs::write(&config, b"{\"model_type\":\"llama\"}").unwrap();
        fs::write(&notes, b"user notes").unwrap();
        fs::create_dir_all(&user_dir).unwrap();
        fs::write(user_dir.join("keep.txt"), b"keep").unwrap();

        delete_owned_model_file(&model.canonicalize().unwrap()).unwrap();

        assert!(!model.exists());
        assert!(!sidecar.exists());
        assert!(!sidecar_tmp.exists());
        assert!(!stage_dir.exists());

        assert_eq!(fs::read(&other).unwrap(), b"other weights");
        assert_eq!(fs::read(&other_sidecar).unwrap(), b"{\"keep\":true}");
        assert_eq!(
            fs::read(other_stage_dir.join("data").join("0")).unwrap(),
            b"staged weights"
        );
        assert_eq!(fs::read(&config).unwrap(), b"{\"model_type\":\"llama\"}");
        assert_eq!(fs::read(&notes).unwrap(), b"user notes");
        assert_eq!(fs::read(user_dir.join("keep.txt")).unwrap(), b"keep");

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn split_gguf_deletion_cleans_entrypoint_update_files_only_when_entrypoint_is_removed_or_missing(
    ) {
        let (root, first, second, _other) = split_model_fixture("split-update");
        let first_name = first.file_name().unwrap().to_str().unwrap();
        let second_name = second.file_name().unwrap().to_str().unwrap();
        let first_sidecar = root.join(format!(".{first_name}.aiolm-update.json"));
        let second_sidecar = root.join(format!(".{second_name}.aiolm-update.json"));
        let stage_id = uuid::Uuid::new_v4().simple().to_string();
        let stage_dir = root.join(format!(".aiolm-update-{stage_id}"));

        // Case 1: deleting all shards removes shard 1's update sidecar and staging directory.
        fs::write(&first_sidecar, b"{}").unwrap();
        write_gguf_update_manifest(&stage_dir, first_name, first_name);
        delete_model_files(&[first.clone(), second.clone()]).unwrap();
        assert!(!first.exists());
        assert!(!second.exists());
        assert!(!first_sidecar.exists());
        assert!(!stage_dir.exists());

        // Case 2: deleting only shard 2 while shard 1 remains preserves shard 1's update files.
        fs::write(&first, b"shard1").unwrap();
        fs::write(&second, b"shard2").unwrap();
        fs::write(&first_sidecar, b"{}").unwrap();
        fs::write(&second_sidecar, b"{}").unwrap();
        write_gguf_update_manifest(&stage_dir, first_name, first_name);
        delete_model_files(std::slice::from_ref(&second)).unwrap();
        assert!(!second.exists());
        assert!(!second_sidecar.exists());
        assert!(first.exists());
        assert!(first_sidecar.exists());
        assert!(stage_dir.exists());

        // Case 3: deleting shard 2 after shard 1 is already missing removes orphaned shard 1 metadata.
        fs::remove_file(&first).unwrap();
        fs::write(&second, b"shard2").unwrap();
        delete_model_files(std::slice::from_ref(&second)).unwrap();
        assert!(!second.exists());
        assert!(!first_sidecar.exists());
        assert!(!stage_dir.exists());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn snapshot_deletion_removes_update_staging_directories_and_preserves_user_dirs() {
        let (root, snapshot) = snapshot_fixture("owned-update");
        let stage_dir = snapshot.join(format!(".aiolm-update-{}", uuid::Uuid::new_v4().simple()));
        for subdir in ["data", "backup", "view"] {
            fs::create_dir_all(stage_dir.join(subdir)).unwrap();
        }
        fs::write(stage_dir.join("data").join("0"), b"new weights").unwrap();
        fs::write(stage_dir.join("backup").join("0"), b"old weights").unwrap();
        fs::write(stage_dir.join("view").join("config.json"), b"{}").unwrap();
        fs::write(stage_dir.join("metadata.json"), b"{}").unwrap();

        let user_dir = snapshot.join(".aiolm-update-custom");
        fs::create_dir_all(&user_dir).unwrap();
        fs::write(user_dir.join("keep.txt"), b"user file").unwrap();
        fs::write(snapshot.join("notes.txt"), b"user file").unwrap();

        delete_snapshot(&snapshot).unwrap();

        assert!(!stage_dir.exists());
        assert_eq!(fs::read(user_dir.join("keep.txt")).unwrap(), b"user file");
        assert_eq!(fs::read(snapshot.join("notes.txt")).unwrap(), b"user file");
        let _ = fs::remove_dir_all(root);

        let (clean_root, clean) = snapshot_fixture("clean-update");
        let clean_stage = clean.join(format!(".aiolm-update-{}", uuid::Uuid::new_v4().simple()));
        for subdir in ["data", "backup", "view"] {
            fs::create_dir_all(clean_stage.join(subdir)).unwrap();
        }
        fs::write(clean_stage.join("data").join("0"), b"new weights").unwrap();
        fs::write(clean_stage.join("backup").join("0"), b"old weights").unwrap();
        fs::write(clean_stage.join("view").join("config.json"), b"{}").unwrap();
        fs::write(clean_stage.join("metadata.json"), b"{}").unwrap();

        delete_snapshot(&clean).unwrap();
        assert!(!clean.exists());
        let _ = fs::remove_dir_all(clean_root);
    }

    #[test]
    fn failed_gguf_deletion_preserves_update_metadata_without_marking_incomplete() {
        let root = std::env::temp_dir().join(format!("aiolm-gguf-fail-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();

        let missing = root.join("missing.gguf");
        let sidecar = root.join(".missing.gguf.aiolm-update.json");
        let temp_id = uuid::Uuid::new_v4().simple().to_string();
        let sidecar_tmp = root.join(format!("..missing.gguf.aiolm-update.json.tmp-{temp_id}"));
        let stage_dir = root.join(format!(".aiolm-update-{}", uuid::Uuid::new_v4().simple()));
        fs::write(&sidecar, b"{\"revision\":\"keep\"}").unwrap();
        fs::write(&sidecar_tmp, b"temp").unwrap();
        write_gguf_update_manifest(&stage_dir, "missing.gguf", "missing.gguf");

        let error = delete_model_files(std::slice::from_ref(&missing)).unwrap_err();
        assert_eq!(error.code, None);
        assert_eq!(fs::read(&sidecar).unwrap(), b"{\"revision\":\"keep\"}");
        assert_eq!(fs::read(&sidecar_tmp).unwrap(), b"temp");
        assert!(stage_dir.join("metadata.json").is_file());

        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_in_or_replacing_update_files_are_never_followed() {
        use std::os::unix::fs::symlink;

        let root = std::env::temp_dir().join(format!("aiolm-upd-sym-{}", uuid::Uuid::new_v4()));
        let library = root.join("library");
        let outside = root.join("outside");
        fs::create_dir_all(&library).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let library = library.canonicalize().unwrap();
        let outside = outside.canonicalize().unwrap();

        let external = outside.join("keep.json");
        fs::write(&external, b"external").unwrap();

        // 1. A symlink at the GGUF update sidecar path is ignored; its target stays intact.
        let model = library.join("model.gguf");
        let sidecar = library.join(".model.gguf.aiolm-update.json");
        fs::write(&model, b"model").unwrap();
        symlink(&external, &sidecar).unwrap();
        delete_owned_model_file(&model).unwrap();
        assert!(!model.exists());
        assert!(fs::symlink_metadata(&sidecar)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(fs::read(&external).unwrap(), b"external");

        // 2. A symlink inside an owned `.aiolm-update-{32hex}` directory aborts GGUF deletion before deleting the model.
        let guarded = library.join("guarded.gguf");
        fs::write(&guarded, b"guarded").unwrap();
        let stage_dir = library.join(format!(".aiolm-update-{}", uuid::Uuid::new_v4().simple()));
        write_gguf_update_manifest(&stage_dir, "guarded.gguf", "guarded.gguf");
        symlink(&external, stage_dir.join("data").join("link")).unwrap();
        let err = delete_model_files(std::slice::from_ref(&guarded)).unwrap_err();
        assert_eq!(err.kind, crate::error::ErrorKind::Validation);
        assert_eq!(fs::read(&guarded).unwrap(), b"guarded");
        assert_eq!(fs::read(&external).unwrap(), b"external");

        // 3. A symlink inside a snapshot's `.aiolm-update-{32hex}` directory aborts snapshot deletion before deleting files.
        let (snap_root, snapshot) = snapshot_fixture("symlink-staging");
        let snap_stage = snapshot.join(format!(".aiolm-update-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(snap_stage.join("data")).unwrap();
        symlink(&external, snap_stage.join("data").join("link")).unwrap();
        let snap_err = delete_snapshot(&snapshot).unwrap_err();
        assert_eq!(snap_err.kind, crate::error::ErrorKind::Validation);
        assert!(snapshot.join("config.json").is_file());
        assert!(snapshot
            .join(crate::providers::artifacts::SNAPSHOT_MANIFEST)
            .is_file());
        assert_eq!(fs::read(&external).unwrap(), b"external");

        let _ = fs::remove_dir_all(snap_root);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn update_staging_and_atomic_temp_name_validation() {
        let hex32 = "0123456789abcdef0123456789ABCDEF";
        assert!(crate::discover::is_update_staging_dir_name(&format!(
            ".aiolm-update-{hex32}"
        )));
        for invalid in [
            format!("aiolm-update-{hex32}"),
            format!(".aiolm-update-{}", "a".repeat(31)),
            format!(".aiolm-update-{}", "a".repeat(33)),
            format!(".aiolm-update-{}", "a".repeat(16)),
            format!(".aiolm-update-{}g", "a".repeat(31)),
            ".aiolm-update-notes".to_owned(),
            ".aiolm-update-".to_owned(),
        ] {
            assert!(
                !crate::discover::is_update_staging_dir_name(&invalid),
                "{invalid}"
            );
        }

        assert_eq!(
            atomic_temp_name(&format!("..model.gguf.aiolm-update.json.tmp-{hex32}")),
            Some(".model.gguf.aiolm-update.json")
        );
        for invalid in [
            format!("model.gguf.tmp-{hex32}"),
            "..model.gguf.aiolm-update.json.tmp-0123456789abcdef".to_owned(),
            format!("..model.gguf.aiolm-update.json.tmp-{}g", "a".repeat(31)),
            format!("..model.gguf.aiolm-update.json-tmp-{hex32}"),
            format!(".model.gguf.aiolm-update.json.{hex32}"),
        ] {
            assert_eq!(atomic_temp_name(&invalid), None, "{invalid}");
        }
    }
}
