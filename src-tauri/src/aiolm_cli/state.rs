//! Headless server state file, its legacy locations, the command lock and the
//! loopback URL checks applied to recorded state.

use aiolm_lib::config;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use std::{env, fs};

const MAX_HEADLESS_STATE_BYTES: u64 = 64 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct HeadlessState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) launch_resources: Option<String>,
    pub(super) pid: u32,
    pub(super) url: String,
    pub(super) model: String,
    // Configured retention only; this is not an inventory of files the engine opened.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) file_bindings: Option<HeadlessFileBindings>,
    pub(super) started_at: u64,
    #[serde(default)]
    pub(super) executable: String,
    #[serde(default)]
    pub(super) log_path: String,
    #[serde(default)]
    pub(super) log_collector: Option<LogCollectorIdentity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) engine: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct HeadlessFileBindings {
    // Freeze the process plan's directory so relative model selections never rebase.
    pub(super) working_directory: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) model_target: Option<PathBuf>,
    pub(super) auxiliary: Vec<String>,
    /// Existing files and folders named by provider options (draft, embedding
    /// and adapter paths of other engines). `None` in records from releases
    /// that did not keep them, which therefore cannot clear a snapshot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) option_paths: Option<Vec<String>>,
}

/// A headless server start in progress, written before its process opens any
/// model or runtime file and removed once the state file takes over (or the
/// start fails). Deletions and runtime removals read it under the claims lock,
/// so a start and a change of what it uses never overlap.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct HeadlessLaunchIntent {
    /// The CLI process performing the start; a record whose process is gone
    /// is stale and describes nothing.
    pub(super) pid: u32,
    pub(super) model: String,
    pub(super) file_bindings: HeadlessFileBindings,
    pub(super) provider: String,
    pub(super) runtime_id: String,
}

impl HeadlessFileBindings {
    pub(super) fn capture(
        cfg: &config::AppConfig,
        directory: Option<&Path>,
    ) -> Result<Self, String> {
        let directory = directory
            .map(Path::to_path_buf)
            .map(Ok)
            .unwrap_or_else(env::current_dir)
            .and_then(fs::canonicalize)
            .map_err(|error| format!("cannot retain the launch directory: {error}"))?;
        let mut auxiliary = Vec::new();
        for path in [&cfg.mmproj, &cfg.spec_draft_model]
            .into_iter()
            .chain(
                cfg.lora_adapters
                    .iter()
                    .filter(|adapter| adapter.enabled)
                    .map(|adapter| &adapter.path),
            )
            .filter(|path| !path.trim().is_empty())
        {
            // An ignored, nonexistent selection must not block start.
            retain_path(&mut auxiliary, directory.join(path))?;
        }
        // Option values are free text; only those naming an existing file or
        // folder can be a model the engine reads.
        let mut option_paths = Vec::new();
        for value in aiolm_lib::provider_option_strings(cfg) {
            let path = directory.join(value);
            if path.exists() {
                retain_path(&mut option_paths, path)?;
            }
        }
        let model_target = fs::canonicalize(directory.join(&cfg.active_model)).ok();
        Ok(Self {
            working_directory: directory,
            model_target,
            auxiliary,
            option_paths: Some(option_paths),
        })
    }

    pub(super) fn model(&self, model: &str) -> PathBuf {
        self.working_directory.join(model)
    }
}

/// Keep `path` as given, preserving the original name for split siblings, and
/// its existing canonical target for aliases.
fn retain_path(retained: &mut Vec<String>, path: PathBuf) -> Result<(), String> {
    for candidate in std::iter::once(path.clone()).chain(fs::canonicalize(&path).ok()) {
        let candidate = candidate
            .into_os_string()
            .into_string()
            .map_err(|_| "cannot retain a non-UTF-8 configured file path")?;
        if !retained.contains(&candidate) {
            retained.push(candidate);
        }
    }
    Ok(())
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct LogCollectorIdentity {
    pub(super) pid: u32,
    pub(super) executable: String,
}

pub(super) struct CommandLock {
    pub(super) file: fs::File,
}

impl Drop for CommandLock {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

pub(super) fn state_path() -> PathBuf {
    aiolm_lib::home::aiolm_home()
        .join("cli")
        .join("headless-state.json")
}

pub(super) fn state_paths_for(
    current: PathBuf,
    local_app_data: Option<std::ffi::OsString>,
    skip_legacy: bool,
) -> Vec<PathBuf> {
    if skip_legacy {
        return vec![current];
    }
    let previous = local_app_data.filter(|root| !root.is_empty()).map(|root| {
        PathBuf::from(root)
            .join("aiolm")
            .join("headless-state.json")
    });
    std::iter::once(current).chain(previous).collect()
}

/// The current location, followed by where releases before the `.aiolm` data
/// folder kept the state. A server such a release started keeps running
/// across the upgrade and must still be found, reported and stopped.
fn state_paths() -> Vec<PathBuf> {
    state_paths_for(
        state_path(),
        env::var_os("LOCALAPPDATA"),
        aiolm_lib::home::legacy_migration_disabled(),
    )
}

pub(super) fn read_state() -> Result<Option<HeadlessState>, String> {
    read_first_state(&state_paths())
}

pub(super) fn read_first_state(paths: &[PathBuf]) -> Result<Option<HeadlessState>, String> {
    for path in paths {
        if let Some(state) = read_state_at(path)? {
            return Ok(Some(state));
        }
    }
    Ok(None)
}

fn read_state_at(path: &Path) -> Result<Option<HeadlessState>, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(format!(
                "cannot inspect headless state {}: {error}",
                path.display()
            ));
        }
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(format!(
            "headless state is not a regular file: {}",
            path.display()
        ));
    }
    if metadata.len() > MAX_HEADLESS_STATE_BYTES {
        return Err(format!(
            "headless state exceeds {MAX_HEADLESS_STATE_BYTES} bytes"
        ));
    }
    let file = fs::File::open(path)
        .map_err(|error| format!("cannot read headless state {}: {error}", path.display()))?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_HEADLESS_STATE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("cannot read headless state {}: {error}", path.display()))?;
    if bytes.len() as u64 > MAX_HEADLESS_STATE_BYTES {
        return Err(format!(
            "headless state exceeds {MAX_HEADLESS_STATE_BYTES} bytes"
        ));
    }
    let text = String::from_utf8(bytes)
        .map_err(|error| format!("headless state is not UTF-8: {error}"))?;
    serde_json::from_str(&text)
        .map(Some)
        .map_err(|error| format!("invalid headless state {}: {error}", path.display()))
}

pub(super) fn serialized_state(state: &HeadlessState) -> Result<Vec<u8>, String> {
    let bytes = serde_json::to_vec_pretty(state).map_err(|error| error.to_string())?;
    if bytes.len() as u64 > MAX_HEADLESS_STATE_BYTES {
        return Err(format!(
            "headless state exceeds {MAX_HEADLESS_STATE_BYTES} bytes"
        ));
    }
    Ok(bytes)
}

pub(super) fn write_state(state: &HeadlessState) -> Result<(), String> {
    // Check the exact bytes before creating the state directory or staging file.
    let bytes = serialized_state(state)?;
    let path = state_path();
    let parent = path
        .parent()
        .ok_or_else(|| "headless state has no parent directory".to_string())?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("cannot create {}: {error}", parent.display()))?;
    let tmp = path.with_file_name(format!(
        ".headless-state.{}.{}.part",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or_default()
    ));
    let mut created = false;
    let result = (|| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|error| format!("cannot create {}: {error}", tmp.display()))?;
        created = true;
        file.write_all(&bytes)
            .and_then(|_| file.sync_all())
            .map_err(|error| format!("cannot write {}: {error}", tmp.display()))?;
        drop(file);
        if fs::symlink_metadata(&path).is_ok_and(|metadata| metadata.file_type().is_symlink()) {
            return Err(format!(
                "refusing to replace symlinked state {}",
                path.display()
            ));
        }
        fs::rename(&tmp, &path)
            .map_err(|error| format!("cannot activate {}: {error}", path.display()))
    })();
    if let Err(error) = result {
        if !created {
            return Err(error);
        }
        // The closure closes its file before cleanup, including write/sync errors.
        return match fs::remove_file(&tmp) {
            Ok(()) => Err(error),
            Err(cleanup) if cleanup.kind() == std::io::ErrorKind::NotFound => Err(error),
            Err(cleanup) => Err(format!(
                "{error}; cannot remove {}: {cleanup}",
                tmp.display()
            )),
        };
    }
    Ok(())
}

pub(super) fn remove_state() {
    for path in state_paths() {
        let _ = fs::remove_file(path);
    }
}

pub(super) fn log_path() -> PathBuf {
    state_path().with_file_name("headless-server.log")
}

fn intent_path() -> PathBuf {
    state_path().with_file_name("headless-launch.json")
}

/// Record a start in progress. Callers hold the claims lock.
pub(super) fn write_intent(intent: &HeadlessLaunchIntent) -> Result<(), String> {
    let path = intent_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("cannot create {}: {error}", parent.display()))?;
    }
    let bytes = serde_json::to_vec(intent).map_err(|error| error.to_string())?;
    fs::write(&path, bytes).map_err(|error| format!("cannot record the headless start: {error}"))
}

/// The start in progress, if its CLI process is still alive. A record that
/// cannot be read describes nothing usable and is reported as an error.
pub(super) fn read_intent() -> Result<Option<HeadlessLaunchIntent>, String> {
    let bytes = match fs::read(intent_path()) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("cannot read the headless start record: {error}")),
    };
    let intent: HeadlessLaunchIntent = serde_json::from_slice(&bytes)
        .map_err(|error| format!("invalid headless start record: {error}"))?;
    Ok(super::process::process_is_alive(intent.pid).then_some(intent))
}

pub(super) fn remove_intent() {
    let _ = fs::remove_file(intent_path());
}

/// Held by `server start`, `stop` and `restart`, which own the state file and
/// the server process. Nothing else waits for it, so a model loading in the
/// headless server never holds back unrelated commands.
pub(super) fn acquire_lifecycle_lock() -> Result<CommandLock, String> {
    CommandLock::acquire(
        &state_path().with_extension("lock"),
        "another headless server start or stop is already running",
    )
}

/// Held by commands that install, register, connect, select, transfer or
/// remove runtimes, which stay exclusive with each other.
pub(super) fn acquire_runtime_lock() -> Result<CommandLock, String> {
    CommandLock::acquire(
        &state_path().with_file_name("headless-runtime.lock"),
        "another runtime command is already running",
    )
}

/// Short critical sections that must not interleave with a headless start: a
/// start records what it will use, and deletions and runtime removals check
/// that record and the state file, then change files, without releasing it.
pub(super) fn acquire_claims_lock() -> Result<CommandLock, String> {
    CommandLock::wait(&state_path().with_file_name("headless-claims.lock"))
}

impl CommandLock {
    fn open(path: &Path) -> Result<fs::File, String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("cannot create lock directory: {error}"))?;
        }
        // Keep a permanent name: unlinking a lock file lets another command
        // lock a different inode while an existing owner still holds its lock.
        fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path)
            .map_err(|error| format!("cannot open headless lock: {error}"))
    }

    /// Take the lock at once, or fail with `busy` while another command holds it.
    pub(super) fn acquire(path: &Path, busy: &str) -> Result<Self, String> {
        let file = Self::open(path)?;
        match file.try_lock() {
            Ok(()) => Ok(Self { file }),
            Err(fs::TryLockError::WouldBlock) => Err(busy.into()),
            Err(fs::TryLockError::Error(error)) => {
                Err(format!("cannot lock headless command: {error}"))
            }
        }
    }

    /// Wait for the lock; its holders keep it only for a short check and change.
    pub(super) fn wait(path: &Path) -> Result<Self, String> {
        let file = Self::open(path)?;
        file.lock()
            .map_err(|error| format!("cannot lock headless command: {error}"))?;
        Ok(Self { file })
    }
}

pub(super) fn configured_server_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/v1")
}

fn validate_loopback_url(url: &str) -> Result<(), String> {
    let parsed =
        reqwest::Url::parse(url).map_err(|_| "headless state URL is invalid".to_string())?;
    if parsed.scheme() != "http"
        || parsed.host_str() != Some("127.0.0.1")
        || (parsed.port().is_none() && url != configured_server_url(80))
        || parsed.path() != "/v1"
    {
        return Err("headless state URL must be an http loopback /v1 endpoint".into());
    }
    Ok(())
}

pub(super) fn validate_state_url(url: &str, port: u16) -> Result<(), String> {
    validate_loopback_url(url)?;
    if url == configured_server_url(port) {
        Ok(())
    } else {
        Err("headless state URL is not the configured loopback endpoint".into())
    }
}

// Persisted state describes the launch, while saved settings describe the next launch.
pub(super) fn recorded_server_port(url: &str) -> Result<u16, String> {
    let port = reqwest::Url::parse(url)
        .ok()
        .and_then(|parsed| {
            parsed
                .port()
                .or_else(|| (url == configured_server_url(80)).then_some(80))
        })
        .ok_or("headless state URL has no explicit port")?;
    validate_state_url(url, port)?;
    Ok(port)
}
