//! Shared application state and its initial values.
use crate::{error::AppError, gateway, models, server, session};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{atomic::AtomicBool, Arc, Mutex};
use uuid::Uuid;

const API_KEY_FILE: &str = "api-key";

pub(crate) struct AppState {
    pub(crate) server: Arc<Mutex<server::ServerState>>,
    pub(crate) err: Arc<server::ErrBuf>,
    /// Serialises only short config-file writes. It deliberately does not
    /// cover a source download or compile, so read-only calls and settings
    /// saves remain responsive during a PR build.
    pub(crate) config_write: Arc<tokio::sync::Mutex<()>>,
    /// Held by a benchmark run for its whole measurement, and briefly by
    /// library deletions, model updates and runtime changes so they never
    /// overlap one. Model loads do not hold it: they queue on [`Self::launches`],
    /// so a load never refuses work on other models or runtimes. Those check
    /// the resources a load uses instead (see `PendingLaunch::config`).
    pub(crate) operation: Arc<tokio::sync::Mutex<()>>,
    /// Serialises model loads with each other and with benchmark runs, which
    /// hold it together with [`Self::operation`].
    pub(crate) launches: Arc<tokio::sync::Mutex<()>>,
    /// Runtime mutations (install, uninstall, select, activation) are
    /// mutually exclusive without holding the global operation mutex for the
    /// duration of a multi-minute build, except that a runtime can be removed
    /// while a download installs a different one; see [`RuntimeWork`].
    pub(crate) runtime_busy: Arc<AtomicBool>,
    pub(crate) runtime_work: Arc<RuntimeWork>,
    pub(crate) bench_cancel: Arc<AtomicBool>,
    pub(crate) bench_process: Arc<Mutex<Option<crate::procutil::ProcessHandle>>>,
    pub(crate) runtime_cancel: Arc<AtomicBool>,
    pub(crate) model_scans: Arc<models::ScanRegistry>,
    pub(crate) media_jobs: Arc<crate::media::jobs::MediaJobs>,
    pub(crate) launch_jobs: Arc<crate::launch_jobs::LaunchJobs>,
    pub(crate) download_jobs: Arc<crate::download_jobs::DownloadJobs>,
    /// The external API listener. It is independent of every model process:
    /// starting, stopping or replacing models never touches it, and stopping
    /// it never unloads a model.
    pub(crate) gateway: Arc<Mutex<Option<gateway::GatewayHandle>>>,
    /// Serialises API listener start and stop only. It is deliberately not the
    /// global `operation` mutex, so the API stays controllable while a model
    /// is loading.
    pub(crate) api_control: tokio::sync::Mutex<()>,
    /// The key external API clients present. It survives model replacement,
    /// API stop/start, and application restarts until the user changes or
    /// removes it on the API page, and is stored in its own private `api-key`
    /// file rather than `config.json`. An empty key means no authentication.
    pub(crate) api_key: gateway::ApiKey,
    api_key_path: Mutex<Option<PathBuf>>,
    pub(crate) selected_image: Mutex<Option<PathBuf>>,
    pub(crate) selected_document: Mutex<Option<PathBuf>>,
    pub(crate) attachment_drops: Mutex<crate::attachment_drop::AttachmentDrops>,
    pub(crate) exiting: Arc<AtomicBool>,
    /// Set once the normal `RunEvent::Exit` path begins. The update installer
    /// path also sets `exiting` to block new starts before its pre-launch
    /// cleanup, so a failed installer spawn checks this before restoring
    /// `exiting`: clearing a genuine exit would re-allow starts mid-shutdown.
    /// The mutex serializes marking a real exit with releasing an update's
    /// temporary exit gate, so rollback cannot overwrite a concurrent exit.
    pub(crate) normal_exit: Mutex<bool>,
    /// Every session besides the default one above. See `session.rs`.
    pub(crate) sessions: Arc<session::SessionManager>,
    pub(crate) telemetry: Arc<crate::telemetry::TelemetryHub>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            server: Arc::new(Mutex::new(server::ServerState::default())),
            err: Arc::new(server::ErrBuf::default()),
            config_write: Arc::new(tokio::sync::Mutex::new(())),
            operation: Arc::new(tokio::sync::Mutex::new(())),
            launches: Arc::new(tokio::sync::Mutex::new(())),
            runtime_busy: Arc::new(AtomicBool::new(false)),
            runtime_work: Arc::new(RuntimeWork::default()),
            bench_cancel: Arc::new(AtomicBool::new(false)),
            bench_process: Arc::new(Mutex::new(None)),
            runtime_cancel: Arc::new(AtomicBool::new(false)),
            model_scans: Arc::new(models::ScanRegistry::default()),
            media_jobs: Arc::new(crate::media::jobs::MediaJobs::default()),
            launch_jobs: Arc::new(crate::launch_jobs::LaunchJobs::default()),
            download_jobs: Arc::new(crate::download_jobs::DownloadJobs::default()),
            gateway: Arc::new(Mutex::new(None)),
            api_control: tokio::sync::Mutex::new(()),
            api_key: gateway::ApiKey::new(new_api_key()),
            api_key_path: Mutex::new(None),
            selected_image: Mutex::new(None),
            selected_document: Mutex::new(None),
            attachment_drops: Mutex::new(crate::attachment_drop::AttachmentDrops::default()),
            exiting: Arc::new(AtomicBool::new(false)),
            normal_exit: Mutex::new(false),
            sessions: Arc::new(session::SessionManager::new()),
            telemetry: Arc::new(crate::telemetry::TelemetryHub::default()),
        }
    }
}

fn new_api_key() -> Arc<str> {
    format!(
        "sk-aiolm-{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    )
    .into()
}

/// Accepts an API key the user entered and returns the value to store, or
/// `None` when it cannot be one. An empty value is accepted and means no key:
/// the listener then admits any request. A non-empty key must be at most 256
/// printable ASCII characters with no whitespace, so clients can always send
/// it as a single `Authorization` or `x-api-key` header value. Surrounding
/// whitespace is trimmed rather than rejected.
pub(crate) fn normalize_api_key(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Some(String::new());
    }
    (trimmed.len() <= 256 && trimmed.bytes().all(|byte| (0x21..=0x7e).contains(&byte)))
        .then(|| trimmed.to_owned())
}

fn check_private_key_target(path: &Path) -> Result<bool, AppError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if crate::branding::is_link(&metadata) || !metadata.is_file() {
                return Err(AppError::validation(
                    "API key path must be a regular private file, not a link or directory",
                ));
            }
            Ok(true)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(AppError::io("failed to inspect API key file", &error)),
    }
}

fn write_private_api_key(path: &Path, key: &str) -> Result<(), AppError> {
    check_private_key_target(path)?;
    let parent = path
        .parent()
        .ok_or_else(|| AppError::validation("API key path has no parent directory"))?;
    fs::create_dir_all(parent).map_err(|error| AppError::from_io(&error))?;
    let temp = parent.join(format!(".{API_KEY_FILE}.tmp-{}", Uuid::new_v4().simple()));

    let write_result = (|| -> Result<(), AppError> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&temp)
            .map_err(|error| AppError::from_io(&error))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))
                .map_err(|error| AppError::from_io(&error))?;
        }
        file.write_all(key.as_bytes())
            .map_err(|error| AppError::from_io(&error))?;
        file.sync_all().map_err(|error| AppError::from_io(&error))?;
        drop(file);
        crate::config::replace_atomically(&temp, path)?;
        #[cfg(unix)]
        fs::File::open(parent)
            .and_then(|dir| dir.sync_all())
            .map_err(|error| AppError::from_io(&error))?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    write_result
}

fn load_or_create_api_key(path: &Path) -> Result<Arc<str>, AppError> {
    if check_private_key_target(path)? {
        let raw = fs::read_to_string(path)
            .map_err(|error| AppError::io("failed to read API key file", &error))?;
        // A deliberate "no key" is a valid empty file; only content that
        // could never be a saved key (control characters, embedded spaces,
        // oversize) is replaced with a fresh random one.
        if let Some(key) = normalize_api_key(&raw) {
            return Ok(Arc::from(key.as_str()));
        }
    }
    let key = new_api_key();
    write_private_api_key(path, &key)?;
    Ok(key)
}

/// Which runtimes a model process reads or runtime work writes, by the keys
/// runtimes are installed and removed under (`llama.cpp:<backend>/<build>`,
/// `<provider>:<runtime id>`, lowercase).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum RuntimeScope {
    /// The runtime under exactly this key.
    Exact(String),
    /// Some runtime of the engine whose keys start with `<engine>:`, not known
    /// yet (a llama.cpp bundle import names its build only inside the archive).
    AnyOf(String),
}

impl RuntimeScope {
    /// Whether the runtime under `key` is in this scope.
    pub(crate) fn contains(&self, key: &str) -> bool {
        match self {
            Self::Exact(exact) => exact == key,
            Self::AnyOf(engine) => key
                .strip_prefix(engine.as_str())
                .is_some_and(|rest| rest.starts_with(':')),
        }
    }

    pub(crate) fn overlaps(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Exact(key), scope) | (scope, Self::Exact(key)) => scope.contains(key),
            (Self::AnyOf(left), Self::AnyOf(right)) => left == right,
        }
    }
}

/// Runtime work that may overlap. A download install holding `runtime_busy`
/// names the runtime it writes, and removals of other runtimes run beside it:
/// a download can take many minutes and only ever writes its own target.
/// Every other runtime operation stays exclusive, of installs and removals
/// alike. Model loads are kept off only the runtimes being written or removed.
#[derive(Debug, Default)]
pub(crate) struct RuntimeWork {
    inner: Mutex<RuntimeWorkInner>,
}

#[derive(Debug, Default)]
pub(crate) struct RuntimeWorkInner {
    /// Set while a download install holds `runtime_busy`: the key of the
    /// runtime it writes, or `None` when it creates a runtime under a fresh
    /// id that no removal can name.
    pub(crate) installing: Option<Option<String>>,
    /// The runtimes the work holding `runtime_busy` writes in place, which no
    /// model may start from meanwhile. `None` when it writes none a model could
    /// be using (an export, a runtime created under a fresh id, a registration).
    pub(crate) writing: Option<RuntimeScope>,
    /// Keys of the runtimes being removed.
    pub(crate) removing: Vec<String>,
}

impl RuntimeWork {
    pub(crate) fn lock(&self) -> std::sync::MutexGuard<'_, RuntimeWorkInner> {
        self.inner.lock().unwrap_or_else(|error| error.into_inner())
    }
}

pub(crate) struct ConfigWriteGuard {
    file: std::sync::Arc<crate::config::concurrent::ConfigFileLock>,
    _write: tokio::sync::OwnedMutexGuard<()>,
}

impl ConfigWriteGuard {
    pub(crate) fn file_lock(&self) -> std::sync::Arc<crate::config::concurrent::ConfigFileLock> {
        std::sync::Arc::clone(&self.file)
    }

    pub(crate) fn file_lock_ref(&self) -> &crate::config::concurrent::ConfigFileLock {
        &self.file
    }
}

impl AppState {
    /// Take the right to change the settings file: this process's writers
    /// first, then other AioLM processes such as `aiolm-cli`.
    pub(crate) async fn lock_config(&self) -> Result<ConfigWriteGuard, AppError> {
        let write = self.config_write.clone().lock_owned().await;
        let file = tokio::task::spawn_blocking(|| {
            crate::config::concurrent::lock(crate::config::concurrent::APP_WAIT)
        })
        .await
        .map_err(|error| AppError::internal(format!("settings lock task failed: {error}")))??;
        Ok(ConfigWriteGuard {
            file: std::sync::Arc::new(file),
            _write: write,
        })
    }

    /// Whether runtime work now writes or removes a runtime in `scope`, so a
    /// model reading it must not start. Runtime work registers what it writes
    /// before checking which models use it, and loads register their request
    /// before checking here, so of the two that overlap one always refuses.
    pub(crate) fn runtime_write_conflicts(&self, scope: &RuntimeScope) -> bool {
        let work = self.runtime_work.lock();
        work.writing
            .as_ref()
            .is_some_and(|writing| writing.overlaps(scope))
            || work.removing.iter().any(|key| scope.contains(key))
    }

    /// Any runtime is being installed, changed or removed. A measurement waits
    /// for all runtime work, since a concurrent install would skew its timing.
    pub(crate) fn runtime_changing(&self) -> bool {
        self.runtime_busy.load(std::sync::atomic::Ordering::Acquire)
            || !self.runtime_work.lock().removing.is_empty()
    }

    pub(crate) fn current_api_key(&self) -> Arc<str> {
        self.api_key.current()
    }

    pub(crate) fn init_api_key_in(&self, home: &Path) -> Result<Arc<str>, AppError> {
        let path = home.join(API_KEY_FILE);
        *self
            .api_key_path
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(path.clone());
        let key = load_or_create_api_key(&path)?;
        self.api_key.replace(key.clone());
        Ok(key)
    }

    pub(crate) fn init_persistent_api_key(&self) -> Result<Arc<str>, AppError> {
        self.init_api_key_in(&crate::home::aiolm_home())
    }

    /// Stores the given (already normalized) key - empty removes it - so the
    /// listener immediately accepts the new key, any key, or no key.
    pub(crate) fn set_api_key(&self, value: &str) -> Result<Arc<str>, AppError> {
        let next: Arc<str> = Arc::from(value);
        let path = self
            .api_key_path
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        if let Some(path) = path {
            write_private_api_key(&path, &next)?;
        }
        self.api_key.replace(next.clone());
        Ok(next)
    }

    /// What the API listener routes to: the default session plus every named
    /// one, and lists besides them the models saved in `api_listed_models`.
    /// The saved settings are read per request, so the list follows every
    /// writer of the settings file; a file that cannot be read lists none.
    pub(crate) fn model_source(&self) -> gateway::ModelSource {
        gateway::ModelSource::new(self.server.clone(), self.err.clone(), self.sessions.clone())
            .with_listed(Arc::new(|| {
                crate::config::load_result()
                    .map(|cfg| cfg.api_listed_models)
                    .unwrap_or_default()
            }))
    }

    pub(crate) fn begin_normal_exit(&self) {
        self.media_jobs.cancel_all();
        self.launch_jobs.cancel_all();
        self.download_jobs.cancel_all();
        let mut normal_exit = self
            .normal_exit
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        *normal_exit = true;
        self.exiting
            .store(true, std::sync::atomic::Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_application_run_gets_its_own_unguessable_api_key() {
        let first = AppState::default();
        let second = AppState::default();
        let first_key = first.current_api_key();
        let second_key = second.current_api_key();
        assert_ne!(first_key, second_key);
        assert!(first_key.starts_with("sk-aiolm-"));
        assert!(first_key.len() >= 64, "key must carry real entropy");
    }

    #[test]
    fn persistent_api_key_survives_restarts_until_changed_or_recovered() {
        let dir = std::env::temp_dir().join(format!("aiolm-api-key-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let first = AppState::default();
        let initial = first.init_api_key_in(&dir).unwrap();
        assert!(normalize_api_key(&initial).is_some());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(dir.join(API_KEY_FILE))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }

        let second = AppState::default();
        let reloaded = second.init_api_key_in(&dir).unwrap();
        assert_eq!(reloaded, initial);

        // Any printable key without spaces can be stored, not just generated ones.
        let custom = second.set_api_key("my-own-key").unwrap();
        assert_eq!(&*custom, "my-own-key");
        assert_eq!(second.current_api_key(), custom);
        assert_eq!(AppState::default().init_api_key_in(&dir).unwrap(), custom);

        // An empty key persists as "no key" rather than being regenerated.
        let removed = AppState::default();
        removed.init_api_key_in(&dir).unwrap();
        assert_eq!(&*removed.set_api_key("").unwrap(), "");
        let third = AppState::default();
        assert_eq!(&*third.init_api_key_in(&dir).unwrap(), "");

        // Content that can never be a saved key is recovered with a new random
        // valid persisted key.
        fs::write(
            dir.join(API_KEY_FILE),
            b"not a key: whitespace and control \x01 bytes\n",
        )
        .unwrap();
        let recovered = AppState::default().init_api_key_in(&dir).unwrap();
        assert!(normalize_api_key(&recovered).is_some());
        assert!(!recovered.is_empty());
        assert_eq!(
            AppState::default().init_api_key_in(&dir).unwrap(),
            recovered
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn normalize_api_key_accepts_empty_or_printable_ascii() {
        assert_eq!(normalize_api_key("").as_deref(), Some(""));
        assert_eq!(normalize_api_key("  \n").as_deref(), Some(""));
        assert_eq!(normalize_api_key(" my-key ").as_deref(), Some("my-key"));
        assert_eq!(
            normalize_api_key("Ab0-_/~!@#$%").as_deref(),
            Some("Ab0-_/~!@#$%")
        );
        let longest = "k".repeat(256);
        assert_eq!(
            normalize_api_key(&longest).as_deref(),
            Some(longest.as_str())
        );
        assert_eq!(normalize_api_key(&"k".repeat(257)), None);
        assert_eq!(normalize_api_key("space inside"), None);
        assert_eq!(normalize_api_key("tab\tinside"), None);
        assert_eq!(normalize_api_key("unicode 키"), None);
    }

    #[test]
    fn api_key_storage_refuses_non_regular_targets_without_mutating_live_key() {
        let dir = std::env::temp_dir().join(format!("aiolm-api-key-dir-{}", Uuid::new_v4()));
        fs::create_dir_all(dir.join(API_KEY_FILE)).unwrap();

        let state = AppState::default();
        let before = state.current_api_key();
        assert!(state.init_api_key_in(&dir).is_err());
        assert!(state.set_api_key("replacement-key").is_err());
        assert_eq!(state.current_api_key(), before);

        #[cfg(unix)]
        {
            let link_dir =
                std::env::temp_dir().join(format!("aiolm-api-key-link-{}", Uuid::new_v4()));
            fs::create_dir_all(&link_dir).unwrap();
            let target = link_dir.join("target.txt");
            fs::write(&target, b"sk-aiolm-0000").unwrap();
            std::os::unix::fs::symlink(&target, link_dir.join(API_KEY_FILE)).unwrap();
            let link_state = AppState::default();
            let original = link_state.current_api_key();
            assert!(link_state.init_api_key_in(&link_dir).is_err());
            assert!(link_state.set_api_key("replacement-key").is_err());
            assert_eq!(link_state.current_api_key(), original);
            let _ = fs::remove_dir_all(&link_dir);
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
