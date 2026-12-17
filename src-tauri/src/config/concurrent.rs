//! Settings written by more than one process.
//!
//! The desktop app and `aiolm-cli` both read `config.json`, change it and
//! write it back. A lock file beside it serialises those read-modify-write
//! sections across processes, and a settings save from the app's frontend is
//! applied as a change against the settings the frontend last held, so a CLI
//! edit made in the meantime survives a later save from an open window.
use super::AppConfig;
use crate::error::AppError;
use serde_json::{Map, Value};
use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const LOCK_FILE: &str = "config.lock";
const POLL: Duration = Duration::from_millis(20);

/// How long the desktop app waits for another process's settings write.
pub const APP_WAIT: Duration = Duration::from_secs(10);
/// How long a CLI command waits; the app may hold the lock through a deletion.
pub const CLI_WAIT: Duration = Duration::from_secs(60);

/// Exclusive right to write the settings file, released on drop.
pub struct ConfigFileLock {
    _file: File,
    path: PathBuf,
}

impl ConfigFileLock {
    /// Whether this guard already locks `config` (`config.json` path).
    pub(crate) fn locks(&self, config: &Path) -> bool {
        self.path == lock_path(config)
    }
}

fn lock_path(config: &Path) -> PathBuf {
    config.with_file_name(LOCK_FILE)
}

/// Lock the settings file at `config` (the `config.json` path), waiting up to
/// `wait` for another holder. The lock file keeps its name and is never
/// removed: unlinking it would let a second writer lock a different file.
pub fn lock_at(config: &Path, wait: Duration) -> Result<ConfigFileLock, AppError> {
    let path = lock_path(config);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| AppError::io("failed to create the settings folder", &error))?;
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)
        .map_err(|error| AppError::io("failed to open the settings lock", &error))?;
    let deadline = Instant::now() + wait;
    loop {
        match file.try_lock() {
            Ok(()) => break,
            Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                std::thread::sleep(POLL);
            }
            Err(TryLockError::WouldBlock) => {
                return Err(AppError::busy(
                    "another AioLM process is saving the settings; try again",
                ));
            }
            Err(TryLockError::Error(error)) => {
                return Err(AppError::io("failed to lock the settings", &error));
            }
        }
    }
    Ok(ConfigFileLock { _file: file, path })
}

/// Lock the settings file of this AioLM home.
pub fn lock(wait: Duration) -> Result<ConfigFileLock, AppError> {
    lock_at(&super::config_path(), wait)
}

const RUNTIME_GROUP: &[&str] = &[
    "active_provider",
    "active_runtime",
    "active_backend",
    "active_build",
    "gpu",
];

/// Fields that only make sense together: when a save changes one of them, the
/// whole group comes from that save, never half from another writer.
const GROUPS: &[&[&str]] = &[
    // A runtime selection, and the devices named in that runtime's enumeration.
    RUNTIME_GROUP,
    &["active_model", "mmproj"],
    // Speculative drafting couples the mode with its draft model.
    &["spec_type", "spec_draft_model"],
    // The micro-batch is validated against the batch.
    &["batch_size", "ubatch_size"],
];

/// Whether the desktop save changed any runtime/GPU field relative to `base`.
pub(crate) fn runtime_selection_changed(base: &AppConfig, ours: &AppConfig) -> bool {
    base.active_provider != ours.active_provider
        || base.active_runtime != ours.active_runtime
        || base.active_backend != ours.active_backend
        || base.active_build != ours.active_build
        || base.gpu != ours.gpu
}

/// Names a field that inherits its runtime default. The CLI drops a field from
/// it when setting the field, so it is merged entry by entry.
const RUNTIME_DEFAULTS: &str = "runtime_defaults";

fn object(cfg: &AppConfig) -> Result<Map<String, Value>, AppError> {
    match serde_json::to_value(cfg) {
        Ok(Value::Object(map)) => Ok(map),
        Ok(_) => Err(AppError::internal(
            "settings did not serialize as an object",
        )),
        Err(error) => Err(AppError::internal(format!(
            "cannot serialize settings: {error}"
        ))),
    }
}

fn entries(map: &Map<String, Value>) -> Vec<Value> {
    map.get(RUNTIME_DEFAULTS)
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

/// Apply a save from the app's frontend on top of the settings on disk.
///
/// `base` is the settings the frontend applied its change to and `ours` the
/// result it sends. A field the frontend did not change keeps the value on disk
/// (`theirs`), whoever wrote it. A field both changed takes the frontend's
/// value: the person in front of the window decided last.
pub fn merge_app_save(
    theirs: &AppConfig,
    base: &AppConfig,
    ours: &AppConfig,
) -> Result<AppConfig, AppError> {
    let theirs = object(theirs)?;
    let base = object(base)?;
    let ours = object(ours)?;
    let mut changed: BTreeSet<&str> = ours
        .keys()
        .chain(base.keys())
        .filter(|key| ours.get(*key) != base.get(*key))
        .map(String::as_str)
        .collect();
    for group in GROUPS {
        if group.iter().any(|key| changed.contains(key)) {
            changed.extend(group.iter().copied());
        }
    }
    let mut merged = theirs.clone();
    for key in &changed {
        if *key == RUNTIME_DEFAULTS {
            continue;
        }
        match ours.get(*key) {
            Some(value) => merged.insert((*key).to_owned(), value.clone()),
            None => merged.remove(*key),
        };
    }
    let theirs_defaults = entries(&theirs);
    let mut kept = if changed.contains(RUNTIME_DEFAULTS) {
        let (before, after) = (entries(&base), entries(&ours));
        let mut kept: Vec<Value> = theirs_defaults
            .iter()
            .filter(|entry| after.contains(entry) || !before.contains(entry))
            .cloned()
            .collect();
        for entry in after {
            if !before.contains(&entry) && !kept.contains(&entry) {
                kept.push(entry);
            }
        }
        kept
    } else {
        theirs_defaults.clone()
    };
    let ours_defaults = entries(&ours);
    for key in &changed {
        if *key == RUNTIME_DEFAULTS || !crate::tuning_defaults::is_known(key) {
            continue;
        }
        let token = Value::String((*key).to_owned());
        if ours_defaults.contains(&token) {
            if !kept.contains(&token) {
                kept.push(token);
            }
        } else {
            kept.retain(|entry| entry != &token);
        }
    }
    if changed.contains(RUNTIME_DEFAULTS) || kept != theirs_defaults {
        merged.insert(RUNTIME_DEFAULTS.into(), Value::Array(kept));
    }
    serde_json::from_value(Value::Object(merged))
        .map_err(|error| AppError::validation(format!("cannot merge the settings: {error}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Self {
            let dir =
                std::env::temp_dir().join(format!("aiolm-config-lock-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn config(&self) -> PathBuf {
            self.0.join("config.json")
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_second_writer_waits_for_the_first_and_gives_up_as_busy() {
        let scratch = Scratch::new();
        let first = lock_at(&scratch.config(), Duration::ZERO).unwrap();
        let error = lock_at(&scratch.config(), Duration::from_millis(60))
            .err()
            .unwrap();
        assert_eq!(error.kind, crate::error::ErrorKind::Busy);
        drop(first);
        // Parallel tests that start processes can briefly keep a copy of a
        // descriptor this test just closed; wait like a real writer would.
        lock_at(&scratch.config(), Duration::from_secs(5)).unwrap();
        assert!(scratch.0.join(LOCK_FILE).exists(), "the lock file is kept");
    }

    #[test]
    fn a_held_lock_matches_its_own_config_and_blocks_unwitnessed_migration() {
        let scratch = Scratch::new();
        let other = Scratch::new();
        let held = lock_at(&scratch.config(), Duration::ZERO).unwrap();
        assert!(held.locks(&scratch.config()));
        assert!(!held.locks(&other.config()));

        fs::write(
            scratch.config(),
            br#"{"config_version":1,"models_dir":"models"}"#,
        )
        .unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let wait_path = scratch.config();
        let handle = std::thread::spawn(move || {
            let result = super::super::load_from_path(&wait_path);
            let _ = tx.send(result);
        });
        assert!(
            rx.recv_timeout(Duration::from_millis(80)).is_err(),
            "an unwitnessed migration must wait even inside the same process"
        );
        drop(held);
        let migrated = rx.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
        assert_eq!(migrated.models_dir, "models");
        handle.join().unwrap();
    }

    #[test]
    fn a_migration_under_a_held_lock_still_writes_the_upgraded_file_across_threads() {
        let scratch = Scratch::new();
        fs::write(
            scratch.config(),
            br#"{"config_version":1,"models_dir":"models"}"#,
        )
        .unwrap();
        let held = std::sync::Arc::new(lock_at(&scratch.config(), Duration::ZERO).unwrap());
        let held_for_worker = std::sync::Arc::clone(&held);
        let config_path = scratch.config();
        let loaded = std::thread::spawn(move || {
            super::super::load_from_path_locked(&config_path, &held_for_worker)
        })
        .join()
        .unwrap()
        .unwrap();
        let written: Value = serde_json::from_slice(&fs::read(scratch.config()).unwrap()).unwrap();
        assert_eq!(written["config_version"], loaded.config_version);
    }

    fn config() -> AppConfig {
        AppConfig::default()
    }

    #[test]
    fn a_field_the_app_did_not_change_keeps_what_another_writer_saved() {
        let base = config();
        let theirs = AppConfig {
            ctx_size: 32768,
            ..config()
        };
        let ours = AppConfig {
            port: 9001,
            ..config()
        };
        let merged = merge_app_save(&theirs, &base, &ours).unwrap();
        assert_eq!(merged.ctx_size, 32768);
        assert_eq!(merged.port, 9001);
    }

    #[test]
    fn the_app_wins_a_field_both_changed() {
        let base = config();
        let theirs = AppConfig {
            ctx_size: 32768,
            ..config()
        };
        let ours = AppConfig {
            ctx_size: 12288,
            ..config()
        };
        assert_eq!(
            merge_app_save(&theirs, &base, &ours).unwrap().ctx_size,
            12288
        );
    }

    #[test]
    fn a_runtime_selection_is_taken_whole_from_one_side() {
        let base = config();
        let theirs = AppConfig {
            active_provider: "llama.cpp".into(),
            active_backend: "vulkan".into(),
            active_build: "b1".into(),
            ..config()
        };
        let ours = AppConfig {
            active_build: "b2".into(),
            ..config()
        };
        let merged = merge_app_save(&theirs, &base, &ours).unwrap();
        assert_eq!(merged.active_build, "b2");
        assert_eq!(merged.active_backend, base.active_backend);
        assert_eq!(merged.active_provider, base.active_provider);
    }

    #[test]
    fn runtime_defaults_keep_each_sides_own_entries() {
        let base = AppConfig {
            runtime_defaults: vec!["temperature".into(), "top_p".into()],
            ..config()
        };
        // The CLI set temperature, which takes it off the inherited list.
        let theirs = AppConfig {
            runtime_defaults: vec!["top_p".into()],
            temperature: 0.2,
            ..base.clone()
        };
        // The app reset top_k to its runtime default.
        let ours = AppConfig {
            runtime_defaults: vec!["temperature".into(), "top_p".into(), "top_k".into()],
            ..base.clone()
        };
        let merged = merge_app_save(&theirs, &base, &ours).unwrap();
        assert_eq!(merged.runtime_defaults, vec!["top_p", "top_k"]);
        assert_eq!(merged.temperature, 0.2);
    }

    #[test]
    fn an_unchanged_profile_library_keeps_the_revision_on_disk() {
        let base = config();
        let theirs = AppConfig {
            settings_profiles: Some(super::super::profiles::SettingsProfileLibrary {
                revision: 7,
                ..Default::default()
            }),
            ..config()
        };
        let ours = AppConfig {
            port: 9001,
            ..config()
        };
        let merged = merge_app_save(&theirs, &base, &ours).unwrap();
        assert_eq!(
            merged
                .settings_profiles
                .as_ref()
                .map(|library| library.revision),
            Some(7)
        );
        super::super::profiles::prepare_config_update(&theirs, &merged).unwrap();
    }

    #[test]
    fn speculative_fields_and_grouped_runtime_defaults_merge_consistently() {
        let base = AppConfig {
            batch_size: 2048,
            ubatch_size: 512,
            runtime_defaults: vec!["ubatch_size".into()],
            ..config()
        };
        // CLI customized ubatch_size (clearing it from runtime_defaults) and changed draft model.
        let theirs = AppConfig {
            ubatch_size: 256,
            runtime_defaults: Vec::new(),
            spec_type: "draft".into(),
            spec_draft_model: "models/cli-draft.gguf".into(),
            ..base.clone()
        };
        // Desktop changed batch_size while keeping ubatch_size inherited, and turned speculation off.
        let ours = AppConfig {
            batch_size: 4096,
            spec_type: "none".into(),
            spec_draft_model: "models/old-draft.gguf".into(),
            ..base.clone()
        };
        let merged = merge_app_save(&theirs, &base, &ours).unwrap();
        assert_eq!(merged.batch_size, 4096);
        assert_eq!(merged.ubatch_size, 512);
        assert_eq!(merged.runtime_defaults, vec!["ubatch_size"]);
        assert_eq!(merged.spec_type, "none");
        assert_eq!(merged.spec_draft_model, "models/old-draft.gguf");
    }

    #[test]
    fn runtime_selection_changed_detects_runtime_and_gpu_edits() {
        let base = config();
        assert!(!runtime_selection_changed(
            &base,
            &AppConfig {
                port: 9001,
                ..base.clone()
            }
        ));
        assert!(runtime_selection_changed(
            &base,
            &AppConfig {
                active_build: "b2".into(),
                ..base.clone()
            }
        ));
        let mut gpu_changed = base.clone();
        gpu_changed.gpu.gpu_ids = vec!["0".into()];
        assert!(runtime_selection_changed(&base, &gpu_changed));
    }
}
