//! A record of model deletions in progress, kept beside `config.json`.
//!
//! The desktop releases the saved model, projector and draft selection before
//! it removes the files, and cleans the references left behind after. Neither
//! settings write can be made atomic with the file removal, so each deletion is
//! recorded here first. On the next start an entry the app did not finish is
//! settled:
//!
//! - `released`: recorded before the release save, which adds what it changes
//!   under the settings lock before it writes, but no file removal began. The
//!   released values are put back where the saved settings still hold what the
//!   release wrote.
//! - `deleting`: the file removal began. The selection is never put back. A
//!   deletion that finished becomes `cleanup`; one that did not is dropped, the
//!   same rule as an incomplete deletion while the app runs.
//! - `cleanup`: the frontend cleans the remaining references with the plan
//!   recorded here, then finishes the entry.
//!
//! The record lives in its own file rather than in `config.json`, because the
//! frontend saves the whole configuration and older builds and the CLI would
//! otherwise have to preserve a field they do not know.

use super::models::DeletionBindings;
use crate::{config, error::AppError, state::AppState};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::State;

const JOURNAL_FILE: &str = "model-deletion-journal.json";
const VERSION: u32 = 1;
const MAX_ENTRIES: usize = 64;
const MAX_PATHS: usize = 1_000;
const MAX_TEXT: usize = 4_096;
const MAX_BYTES: u64 = 8 * 1024 * 1024;

#[derive(serde::Serialize, serde::Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Stage {
    Released,
    Deleting,
    Cleanup,
}

/// The only saved values a release may change.
#[derive(
    serde::Serialize, serde::Deserialize, Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord,
)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ReleasedKey {
    ActiveModel,
    Mmproj,
    SpecDraftModel,
    SpecType,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReleasedValue {
    pub previous: String,
    pub written: String,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
struct Entry {
    id: String,
    stage: Stage,
    /// A snapshot is one folder path; a file deletion lists every file.
    snapshot: bool,
    paths: Vec<String>,
    /// What the release save changed, recorded by that save before it writes
    /// the settings. Empty until then, and for a deletion with no selection.
    released: BTreeMap<ReleasedKey, ReleasedValue>,
    plan: DeletionBindings,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
struct Journal {
    version: u32,
    entries: Vec<Entry>,
}

/// A finished deletion whose references the frontend still has to clean.
#[derive(serde::Serialize, Debug, PartialEq)]
pub(crate) struct PendingCleanup {
    pub id: String,
    pub paths: Vec<String>,
    pub plan: DeletionBindings,
}

fn text_ok(value: &str) -> bool {
    value.len() <= MAX_TEXT
}

impl Journal {
    fn empty() -> Self {
        Self {
            version: VERSION,
            entries: Vec::new(),
        }
    }

    fn validate(&self) -> Result<(), String> {
        if self.version != VERSION {
            return Err(format!("unsupported version {}", self.version));
        }
        if self.entries.len() > MAX_ENTRIES {
            return Err("too many entries".into());
        }
        let mut ids = HashSet::new();
        for entry in &self.entries {
            if entry.id.is_empty() || entry.id.len() > 64 || !ids.insert(entry.id.as_str()) {
                return Err("missing, oversized or repeated entry id".into());
            }
            if entry.paths.is_empty()
                || entry.paths.len() > MAX_PATHS
                || (entry.snapshot && entry.paths.len() != 1)
                || entry
                    .paths
                    .iter()
                    .any(|path| path.trim().is_empty() || !text_ok(path))
            {
                return Err("invalid deletion paths".into());
            }
            if entry
                .released
                .values()
                .any(|value| !text_ok(&value.previous) || !text_ok(&value.written))
            {
                return Err("oversized released value".into());
            }
        }
        Ok(())
    }
}

fn journal_path() -> PathBuf {
    config::config_path().with_file_name(JOURNAL_FILE)
}

enum Loaded {
    Ready(Journal),
    Corrupt(String),
}

fn read(path: &Path) -> Result<Loaded, AppError> {
    let metadata = match fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Loaded::Ready(Journal::empty()))
        }
        Err(error) => {
            return Err(AppError::io(
                "cannot inspect the model deletion record",
                &error,
            ))
        }
    };
    if !metadata.is_file() || metadata.len() > MAX_BYTES {
        return Ok(Loaded::Corrupt("not a file or too large".into()));
    }
    let raw = fs::read(path)
        .map_err(|error| AppError::io("cannot read the model deletion record", &error))?;
    let journal = match serde_json::from_slice::<Journal>(&raw) {
        Ok(journal) => journal,
        Err(error) => return Ok(Loaded::Corrupt(error.to_string())),
    };
    Ok(match journal.validate() {
        Ok(()) => Loaded::Ready(journal),
        Err(reason) => Loaded::Corrupt(reason),
    })
}

/// Move an unreadable record aside under a name of its own, so it is kept for
/// inspection and never mistaken for a valid one. Settings are not touched.
fn quarantine(path: &Path, reason: &str) -> Result<(), AppError> {
    let target = path.with_file_name(format!(
        "model-deletion-journal.corrupt-{}.json",
        uuid::Uuid::new_v4().simple()
    ));
    fs::rename(path, &target)
        .map_err(|error| AppError::io("cannot move aside the model deletion record", &error))?;
    eprintln!(
        "set aside an unreadable model deletion record ({reason}): {}",
        target.display()
    );
    Ok(())
}

/// The record as it stands, with an unreadable one set aside first.
fn load(path: &Path) -> Result<Journal, AppError> {
    match read(path)? {
        Loaded::Ready(journal) => Ok(journal),
        Loaded::Corrupt(reason) => {
            quarantine(path, &reason)?;
            Ok(Journal::empty())
        }
    }
}

fn write(path: &Path, journal: &Journal) -> Result<(), AppError> {
    if journal.entries.is_empty() {
        return match fs::remove_file(path) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(AppError::io(
                "cannot remove the model deletion record",
                &error,
            )),
            _ => Ok(()),
        };
    }
    journal.validate().map_err(AppError::validation)?;
    let content = serde_json::to_vec_pretty(journal).map_err(|error| {
        AppError::internal(format!("cannot encode the deletion record: {error}"))
    })?;
    config::atomic_write(path, &content)
}

fn begin_at(path: &Path, entry: Entry) -> Result<(), AppError> {
    let mut journal = load(path)?;
    if journal.entries.len() >= MAX_ENTRIES {
        return Err(AppError::busy(
            "too many model deletions are still unfinished; restart the app to settle them",
        ));
    }
    journal.entries.push(entry);
    write(path, &journal)
}

/// Move an entry to `stage`. Errors when the entry is not recorded.
fn set_stage_at(path: &Path, id: &str, stage: Stage) -> Result<(), AppError> {
    let mut journal = load(path)?;
    let entry = journal
        .entries
        .iter_mut()
        .find(|entry| entry.id == id)
        .ok_or_else(|| AppError::validation("the model deletion record is missing"))?;
    entry.stage = stage;
    write(path, &journal)
}

fn finish_at(path: &Path, id: &str) -> Result<(), AppError> {
    let mut journal = load(path)?;
    let before = journal.entries.len();
    journal.entries.retain(|entry| entry.id != id);
    if journal.entries.len() == before {
        return Ok(());
    }
    write(path, &journal)
}

fn pending_at(path: &Path) -> Result<Vec<PendingCleanup>, AppError> {
    Ok(load(path)?
        .entries
        .into_iter()
        .filter(|entry| entry.stage == Stage::Cleanup)
        .map(|entry| PendingCleanup {
            id: entry.id,
            paths: entry.paths,
            plan: entry.plan,
        })
        .collect())
}

fn is_missing_error(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::NotFound
}

fn path_gone(path: &Path) -> bool {
    matches!(fs::symlink_metadata(path), Err(error) if is_missing_error(&error))
}

/// Whether every file the deletion targeted is gone. A snapshot counts as
/// deleted once its manifest is gone: the manifest is removed last, and the
/// folder itself may stay behind holding files the user added.
fn deletion_finished(entry: &Entry) -> bool {
    if entry.snapshot {
        let manifest =
            Path::new(&entry.paths[0]).join(crate::providers::artifacts::SNAPSHOT_MANIFEST);
        return path_gone(&manifest);
    }
    entry.paths.iter().all(|path| path_gone(Path::new(path)))
}

fn can_restore_path(previous: &str) -> bool {
    previous.trim().is_empty() || Path::new(previous).exists()
}

fn restore_field(field: &mut String, value: &ReleasedValue, require_existing_path: bool) -> bool {
    if require_existing_path && !can_restore_path(&value.previous) {
        return false;
    }
    if *field == value.written && *field != value.previous {
        field.clone_from(&value.previous);
        return true;
    }
    false
}

fn restore(cfg: &mut config::AppConfig, released: &BTreeMap<ReleasedKey, ReleasedValue>) -> bool {
    let mut changed = false;
    // Restore path fields first so `SpecType` can see whether a draft model
    // path still exists (or was restored) before re-enabling `"draft"` mode.
    for (key, value) in released {
        let field = match key {
            ReleasedKey::ActiveModel => &mut cfg.active_model,
            ReleasedKey::Mmproj => &mut cfg.mmproj,
            ReleasedKey::SpecDraftModel => &mut cfg.spec_draft_model,
            ReleasedKey::SpecType => continue,
        };
        changed |= restore_field(field, value, true);
    }
    if let Some(value) = released.get(&ReleasedKey::SpecType) {
        let allow_spec_type = !released.contains_key(&ReleasedKey::SpecDraftModel)
            || !cfg.spec_draft_model.trim().is_empty();
        if allow_spec_type {
            changed |= restore_field(&mut cfg.spec_type, value, false);
        }
    }
    changed
}

fn released_field(cfg: &config::AppConfig, key: ReleasedKey) -> &str {
    match key {
        ReleasedKey::ActiveModel => &cfg.active_model,
        ReleasedKey::Mmproj => &cfg.mmproj,
        ReleasedKey::SpecDraftModel => &cfg.spec_draft_model,
        ReleasedKey::SpecType => &cfg.spec_type,
    }
}

const RELEASED_KEYS: [ReleasedKey; 4] = [
    ReleasedKey::ActiveModel,
    ReleasedKey::Mmproj,
    ReleasedKey::SpecDraftModel,
    ReleasedKey::SpecType,
];

/// Record what a release save changes, from the saved settings it replaces
/// to the ones it writes. A key recorded before keeps its first `previous`,
/// so a retried save whose first attempt already landed loses nothing.
fn record_release_at(
    path: &Path,
    id: &str,
    before: &config::AppConfig,
    after: &config::AppConfig,
) -> Result<(), AppError> {
    let mut journal = load(path)?;
    let entry = journal
        .entries
        .iter_mut()
        .find(|entry| entry.id == id)
        .ok_or_else(|| AppError::validation("the model deletion record is missing"))?;
    let mut changed = false;
    for key in RELEASED_KEYS {
        let (previous, written) = (released_field(before, key), released_field(after, key));
        if previous == written {
            continue;
        }
        entry
            .released
            .entry(key)
            .and_modify(|value| value.written = written.to_owned())
            .or_insert_with(|| ReleasedValue {
                previous: previous.to_owned(),
                written: written.to_owned(),
            });
        changed = true;
    }
    if changed {
        write(path, &journal)?;
    }
    Ok(())
}

/// Called by `save_config` for the save that releases a deletion's selection,
/// while it holds the settings lock and before it writes the settings: a stop
/// between the two leaves a record whose written values are not saved, which
/// the next start leaves alone.
pub(crate) fn record_release(
    id: &str,
    before: &config::AppConfig,
    after: &config::AppConfig,
) -> Result<(), AppError> {
    record_release_at(&journal_path(), id, before, after)
}
/// Settle what an earlier process left unfinished. The settings are saved
/// before the record changes, so a failed save is retried on the next start.
#[cfg(test)]
fn recover_at(path: &Path, config_path: &Path) -> Result<(), AppError> {
    recover_at_with_lock(path, config_path, None)
}

fn recover_at_with_lock(
    path: &Path,
    config_path: &Path,
    config_lock: Option<&config::concurrent::ConfigFileLock>,
) -> Result<(), AppError> {
    let journal = load(path)?;
    if journal.entries.is_empty() {
        return write(path, &journal);
    }
    let mut cfg = None;
    let mut changed = false;
    let mut entries = Vec::new();
    for mut entry in journal.entries {
        match entry.stage {
            Stage::Released => {
                if entry.released.is_empty() {
                    continue;
                }
                if cfg.is_none() {
                    cfg = Some(match config_lock {
                        Some(lock) => config::load_from_path_locked(config_path, lock)?,
                        None => config::load_from_path(config_path)?,
                    });
                }
                if let Some(cfg) = cfg.as_mut() {
                    changed |= restore(cfg, &entry.released);
                }
            }
            Stage::Deleting => {
                if deletion_finished(&entry) {
                    entry.stage = Stage::Cleanup;
                    entries.push(entry);
                }
            }
            Stage::Cleanup => entries.push(entry),
        }
    }
    if let Some(cfg) = cfg.filter(|_| changed) {
        config::save_to_path(&cfg, config_path)?;
    }
    write(
        path,
        &Journal {
            version: VERSION,
            entries,
        },
    )
}

/// Run once by the desktop app as it starts, before anything reads the
/// settings. The CLI never runs it, since the app may be mid-deletion.
pub(crate) fn recover() -> Result<(), AppError> {
    // Puts a released selection back in the settings, which a CLI command may
    // be writing at the same moment.
    let config_file = config::concurrent::lock(config::concurrent::APP_WAIT)?;
    recover_at_with_lock(&journal_path(), &config::config_path(), Some(&config_file))
}

/// Drop a deletion's record synchronously when a release save fails before
/// touching disk.
pub(crate) fn finish(id: &str) -> Result<(), AppError> {
    finish_at(&journal_path(), id)
}

/// Called by `delete_model` while it holds the settings lock, right before the
/// first file is removed.
pub(crate) fn mark_deleting(id: &str) -> Result<(), AppError> {
    set_stage_at(&journal_path(), id, Stage::Deleting)
}

/// Called by `delete_model` when the removal failed before any file was gone,
/// so the next start may put the released selection back.
pub(crate) fn mark_released(id: &str) -> Result<(), AppError> {
    set_stage_at(&journal_path(), id, Stage::Released)
}

/// Record a deletion before anything changes. `plan` holds the references to
/// clean once the files are gone; the release save fills in what it changes.
#[tauri::command]
pub(crate) async fn model_deletion_journal_begin(
    state: State<'_, AppState>,
    path: String,
    paths: Option<Vec<String>>,
    plan: DeletionBindings,
) -> Result<String, AppError> {
    let _config_write = state.config_write.lock().await;
    let snapshot = Path::new(&path).is_dir();
    let paths = match paths {
        Some(paths) if !snapshot => paths,
        _ => vec![path],
    };
    let id = uuid::Uuid::new_v4().simple().to_string();
    let entry = Entry {
        id: id.clone(),
        stage: Stage::Released,
        snapshot,
        paths,
        released: BTreeMap::new(),
        plan,
    };
    Journal {
        version: VERSION,
        entries: vec![entry.clone()],
    }
    .validate()
    .map_err(AppError::validation)?;
    begin_at(&journal_path(), entry)?;
    Ok(id)
}

/// Drop a deletion's record once its settings work is saved. An id that is
/// not recorded succeeds, so a repeated call is harmless.
#[tauri::command]
pub(crate) async fn model_deletion_journal_finish(
    state: State<'_, AppState>,
    id: String,
) -> Result<(), AppError> {
    let _config_write = state.config_write.lock().await;
    finish_at(&journal_path(), &id)
}

/// Deletions an earlier process finished whose references are still to clean.
#[tauri::command]
pub(crate) async fn model_deletion_journal_pending(
    state: State<'_, AppState>,
) -> Result<Vec<PendingCleanup>, AppError> {
    let _config_write = state.config_write.lock().await;
    pending_at(&journal_path())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(label: &str) -> Self {
            let root = std::env::temp_dir().join(format!(
                "aiolm-deletion-journal-{label}-{}",
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&root).unwrap();
            Self(root)
        }
        fn journal(&self) -> PathBuf {
            self.0.join(JOURNAL_FILE)
        }
        fn config(&self) -> PathBuf {
            self.0.join("config.json")
        }
        fn file(&self, name: &str) -> String {
            let path = self.0.join(name);
            fs::write(&path, b"GGUF").unwrap();
            path.to_string_lossy().into_owned()
        }
        fn quarantined(&self) -> usize {
            fs::read_dir(&self.0)
                .unwrap()
                .flatten()
                .filter(|entry| {
                    entry
                        .file_name()
                        .to_string_lossy()
                        .starts_with("model-deletion-journal.corrupt-")
                })
                .count()
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn entry(id: &str, stage: Stage, paths: Vec<String>) -> Entry {
        Entry {
            id: id.into(),
            stage,
            snapshot: false,
            paths,
            released: BTreeMap::new(),
            plan: DeletionBindings::default(),
        }
    }

    fn released(pairs: &[(ReleasedKey, &str, &str)]) -> BTreeMap<ReleasedKey, ReleasedValue> {
        pairs
            .iter()
            .map(|(key, previous, written)| {
                (
                    *key,
                    ReleasedValue {
                        previous: (*previous).into(),
                        written: (*written).into(),
                    },
                )
            })
            .collect()
    }

    fn save_config(scratch: &Scratch, edit: impl FnOnce(&mut config::AppConfig)) {
        let mut cfg = config::AppConfig::default();
        edit(&mut cfg);
        config::save_to_path(&cfg, &scratch.config()).unwrap();
    }

    fn ids(path: &Path) -> Vec<(String, Stage)> {
        match read(path).unwrap() {
            Loaded::Ready(journal) => journal
                .entries
                .into_iter()
                .map(|entry| (entry.id, entry.stage))
                .collect(),
            Loaded::Corrupt(reason) => panic!("record unreadable: {reason}"),
        }
    }

    #[test]
    fn concurrent_deletions_are_kept_in_order_and_the_last_finish_removes_the_record() {
        let scratch = Scratch::new("order");
        let journal = scratch.journal();
        for id in ["a", "b", "c"] {
            begin_at(
                &journal,
                entry(id, Stage::Released, vec!["/m/x.gguf".into()]),
            )
            .unwrap();
        }
        finish_at(&journal, "b").unwrap();
        assert_eq!(
            ids(&journal),
            [("a".into(), Stage::Released), ("c".into(), Stage::Released)]
        );
        finish_at(&journal, "b").unwrap();
        finish_at(&journal, "a").unwrap();
        finish_at(&journal, "c").unwrap();
        assert!(!journal.exists());
        finish_at(&journal, "c").unwrap();
    }

    #[test]
    fn a_stage_change_for_an_unrecorded_deletion_is_refused() {
        let scratch = Scratch::new("stage");
        let journal = scratch.journal();
        assert!(set_stage_at(&journal, "missing", Stage::Deleting).is_err());
        begin_at(
            &journal,
            entry("a", Stage::Released, vec!["/m/x.gguf".into()]),
        )
        .unwrap();
        set_stage_at(&journal, "a", Stage::Deleting).unwrap();
        assert_eq!(ids(&journal), [("a".into(), Stage::Deleting)]);
    }

    #[test]
    fn a_full_record_refuses_another_deletion() {
        let scratch = Scratch::new("full");
        let journal = scratch.journal();
        for index in 0..MAX_ENTRIES {
            begin_at(
                &journal,
                entry(
                    &index.to_string(),
                    Stage::Released,
                    vec!["/m/x.gguf".into()],
                ),
            )
            .unwrap();
        }
        assert!(begin_at(
            &journal,
            entry("over", Stage::Released, vec!["/m/x.gguf".into()])
        )
        .is_err());
        assert_eq!(ids(&journal).len(), MAX_ENTRIES);
    }

    #[test]
    fn an_unreadable_record_is_set_aside_without_touching_settings() {
        let plan = serde_json::to_string(&DeletionBindings::default()).unwrap();
        let record = |paths: &str, released: &str| {
            format!(
                r#"{{"version":1,"entries":[{{"id":"a","stage":"released","snapshot":false,"paths":{paths},"released":{released},"plan":{plan}}}]}}"#
            )
        };
        let oversized = format!(r#"["{}"]"#, "x".repeat(MAX_TEXT + 1));
        for content in [
            "not json".to_string(),
            r#"{"version":2,"entries":[]}"#.to_string(),
            record(
                r#"["/m/x"]"#,
                r#"{"ctx_size":{"previous":"1","written":""}}"#,
            ),
            record("[]", "{}"),
            record(&oversized, "{}"),
        ] {
            let scratch = Scratch::new("corrupt");
            save_config(&scratch, |cfg| cfg.active_model = String::new());
            let before = fs::read(scratch.config()).unwrap();
            fs::write(scratch.journal(), content).unwrap();
            recover_at(&scratch.journal(), &scratch.config()).unwrap();
            assert!(!scratch.journal().exists());
            assert_eq!(scratch.quarantined(), 1);
            assert_eq!(fs::read(scratch.config()).unwrap(), before);
        }
    }

    #[test]
    fn a_release_whose_removal_never_began_is_put_back_where_still_released() {
        let scratch = Scratch::new("restore");
        let model = scratch.file("alpha.gguf");
        let draft = scratch.file("draft.gguf");
        save_config(&scratch, |cfg| {
            cfg.active_model = String::new();
            cfg.spec_draft_model = scratch.0.join("other.gguf").to_string_lossy().into_owned();
            cfg.spec_type = "none".into();
        });
        let mut record = entry("a", Stage::Released, vec![model.clone()]);
        record.released = released(&[
            (ReleasedKey::ActiveModel, &model, ""),
            (ReleasedKey::SpecDraftModel, &draft, ""),
            (ReleasedKey::SpecType, "draft", "none"),
        ]);
        begin_at(&scratch.journal(), record).unwrap();
        recover_at(&scratch.journal(), &scratch.config()).unwrap();
        let cfg = config::load_from_path(&scratch.config()).unwrap();
        assert_eq!(cfg.active_model, model);
        // Chosen again since the release: kept.
        assert!(cfg.spec_draft_model.ends_with("other.gguf"));
        assert_eq!(cfg.spec_type, "draft");
        assert!(!scratch.journal().exists());
    }

    #[test]
    fn a_removal_that_began_never_puts_the_selection_back() {
        let scratch = Scratch::new("began");
        let first = scratch.file("model-00001-of-00002.gguf");
        let second = scratch
            .0
            .join("model-00002-of-00002.gguf")
            .to_string_lossy()
            .into_owned();
        save_config(&scratch, |cfg| cfg.active_model = String::new());
        let mut partial = entry(
            "partial",
            Stage::Deleting,
            vec![first.clone(), second.clone()],
        );
        partial.released = released(&[(ReleasedKey::ActiveModel, &first, "")]);
        let mut untouched = entry("untouched", Stage::Deleting, vec![first.clone()]);
        untouched.released = released(&[(ReleasedKey::ActiveModel, &first, "")]);
        let finished = entry("finished", Stage::Deleting, vec![second.clone()]);
        for record in [partial, untouched, finished] {
            begin_at(&scratch.journal(), record).unwrap();
        }
        recover_at(&scratch.journal(), &scratch.config()).unwrap();
        assert_eq!(
            config::load_from_path(&scratch.config())
                .unwrap()
                .active_model,
            ""
        );
        assert_eq!(
            ids(&scratch.journal()),
            [("finished".into(), Stage::Cleanup)]
        );
        let pending = pending_at(&scratch.journal()).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].paths, [second]);
    }

    #[test]
    fn a_snapshot_is_finished_once_its_manifest_is_gone_even_if_user_files_remain() {
        let scratch = Scratch::new("snapshot");
        let kept = scratch.0.join("kept");
        let removed = scratch.0.join("removed");
        for folder in [&kept, &removed] {
            fs::create_dir_all(folder).unwrap();
            fs::write(folder.join("notes.txt"), b"user file").unwrap();
        }
        fs::write(
            kept.join(crate::providers::artifacts::SNAPSHOT_MANIFEST),
            b"{}",
        )
        .unwrap();
        for (id, folder) in [("kept", &kept), ("removed", &removed)] {
            let mut record = entry(
                id,
                Stage::Deleting,
                vec![folder.to_string_lossy().into_owned()],
            );
            record.snapshot = true;
            begin_at(&scratch.journal(), record).unwrap();
        }
        recover_at(&scratch.journal(), &scratch.config()).unwrap();
        assert_eq!(
            ids(&scratch.journal()),
            [("removed".into(), Stage::Cleanup)]
        );
    }

    #[test]
    fn a_settings_failure_keeps_the_record_for_the_next_start() {
        let scratch = Scratch::new("retry");
        let model = scratch.file("alpha.gguf");
        fs::write(scratch.config(), b"not json").unwrap();
        let mut record = entry("a", Stage::Released, vec![model.clone()]);
        record.released = released(&[(ReleasedKey::ActiveModel, &model, "")]);
        begin_at(&scratch.journal(), record).unwrap();
        assert!(recover_at(&scratch.journal(), &scratch.config()).is_err());
        assert_eq!(ids(&scratch.journal()), [("a".into(), Stage::Released)]);

        save_config(&scratch, |cfg| cfg.active_model = String::new());
        recover_at(&scratch.journal(), &scratch.config()).unwrap();
        assert_eq!(
            config::load_from_path(&scratch.config())
                .unwrap()
                .active_model,
            model
        );
        assert!(!scratch.journal().exists());
    }

    #[test]
    fn a_release_save_records_only_what_it_changes_and_keeps_the_first_previous_value() {
        let scratch = Scratch::new("record");
        let journal = scratch.journal();
        let before = config::AppConfig {
            active_model: "/m/alpha.gguf".into(),
            spec_draft_model: "/m/draft.gguf".into(),
            spec_type: "draft".into(),
            mmproj: "/m/kept.gguf".into(),
            ..config::AppConfig::default()
        };
        let mut after = before.clone();
        after.active_model.clear();
        after.spec_draft_model.clear();
        after.spec_type = "none".into();
        after.ctx_size += 1;
        assert!(record_release_at(&journal, "missing", &before, &after).is_err());
        begin_at(
            &journal,
            entry("a", Stage::Released, vec!["/m/alpha.gguf".into()]),
        )
        .unwrap();
        record_release_at(&journal, "a", &before, &after).unwrap();
        // A retry whose first attempt already landed sees no change, and keeps the record.
        record_release_at(&journal, "a", &after, &after).unwrap();
        let Loaded::Ready(recorded) = read(&journal).unwrap() else {
            panic!("record unreadable")
        };
        assert_eq!(
            recorded.entries[0].released,
            released(&[
                (ReleasedKey::ActiveModel, "/m/alpha.gguf", ""),
                (ReleasedKey::SpecDraftModel, "/m/draft.gguf", ""),
                (ReleasedKey::SpecType, "draft", "none"),
            ])
        );
    }

    #[test]
    fn a_release_recorded_but_never_saved_puts_nothing_back() {
        let scratch = Scratch::new("unsaved");
        let model = scratch.file("alpha.gguf");
        let other = scratch.file("other.gguf");
        // The settings still hold the selection: the stop came between the
        // record and the settings write.
        save_config(&scratch, |cfg| cfg.active_model = model.clone());
        let before = config::AppConfig {
            active_model: model.clone(),
            ..config::AppConfig::default()
        };
        let mut after = before.clone();
        after.active_model.clear();
        begin_at(
            &scratch.journal(),
            entry("a", Stage::Released, vec![model.clone()]),
        )
        .unwrap();
        record_release_at(&scratch.journal(), "a", &before, &after).unwrap();
        recover_at(&scratch.journal(), &scratch.config()).unwrap();
        assert_eq!(
            config::load_from_path(&scratch.config())
                .unwrap()
                .active_model,
            model
        );
        assert!(!scratch.journal().exists());
        // A record with nothing released is dropped without reading the settings.
        begin_at(&scratch.journal(), entry("b", Stage::Released, vec![other])).unwrap();
        fs::write(scratch.config(), b"not json").unwrap();
        recover_at(&scratch.journal(), &scratch.config()).unwrap();
        assert!(!scratch.journal().exists());
    }

    #[test]
    fn a_cleanup_is_kept_until_finished() {
        let scratch = Scratch::new("cleanup");
        begin_at(
            &scratch.journal(),
            entry("a", Stage::Cleanup, vec!["/gone/x.gguf".into()]),
        )
        .unwrap();
        recover_at(&scratch.journal(), &scratch.config()).unwrap();
        recover_at(&scratch.journal(), &scratch.config()).unwrap();
        assert_eq!(pending_at(&scratch.journal()).unwrap().len(), 1);
        finish_at(&scratch.journal(), "a").unwrap();
        assert!(pending_at(&scratch.journal()).unwrap().is_empty());
    }

    #[test]
    fn orphaned_released_entries_do_not_resurrect_missing_models() {
        let scratch = Scratch::new("orphan-released");
        let gone_model = scratch
            .config()
            .with_file_name("deleted-model.gguf")
            .display()
            .to_string();
        let gone_mmproj = scratch
            .config()
            .with_file_name("deleted-mmproj.gguf")
            .display()
            .to_string();
        let gone_draft = scratch
            .config()
            .with_file_name("deleted-draft.gguf")
            .display()
            .to_string();
        let kept_mmproj_path = scratch.config().with_file_name("kept-mmproj.gguf");
        fs::write(&kept_mmproj_path, b"mmproj").unwrap();
        let kept_mmproj = kept_mmproj_path.display().to_string();

        save_config(&scratch, |cfg| {
            cfg.active_model.clear();
            cfg.mmproj.clear();
            cfg.spec_draft_model.clear();
            cfg.spec_type = "none".into();
        });
        let mut orphan_all_missing =
            entry("orphan-gone", Stage::Released, vec![gone_model.clone()]);
        orphan_all_missing.released = released(&[
            (ReleasedKey::ActiveModel, &gone_model, ""),
            (ReleasedKey::Mmproj, &gone_mmproj, ""),
            (ReleasedKey::SpecDraftModel, &gone_draft, ""),
            (ReleasedKey::SpecType, "draft", "none"),
        ]);
        begin_at(&scratch.journal(), orphan_all_missing).unwrap();
        recover_at(&scratch.journal(), &scratch.config()).unwrap();
        let cfg = config::load_from_path(&scratch.config()).unwrap();
        assert_eq!(cfg.active_model, "");
        assert_eq!(cfg.mmproj, "");
        assert_eq!(cfg.spec_draft_model, "");
        assert_eq!(cfg.spec_type, "none");
        assert!(!scratch.journal().exists());

        // Existing non-deleted targets in a mixed entry still restore cleanly
        // while deleted targets remain cleared.
        let mut mixed = entry("orphan-mixed", Stage::Released, vec![gone_model.clone()]);
        mixed.released = released(&[
            (ReleasedKey::ActiveModel, &gone_model, ""),
            (ReleasedKey::Mmproj, &kept_mmproj, ""),
        ]);
        begin_at(&scratch.journal(), mixed).unwrap();
        recover_at(&scratch.journal(), &scratch.config()).unwrap();
        let cfg = config::load_from_path(&scratch.config()).unwrap();
        assert_eq!(cfg.active_model, "");
        assert_eq!(cfg.mmproj, kept_mmproj);
        assert!(!scratch.journal().exists());
    }

    #[test]
    fn only_not_found_counts_as_deleted_file() {
        let scratch = Scratch::new("missing-kind");
        let existing = scratch.config().with_file_name("present.gguf");
        fs::write(&existing, b"ok").unwrap();
        let gone = scratch.config().with_file_name("gone.gguf");
        assert!(path_gone(&gone));
        assert!(!path_gone(&existing));
        assert!(is_missing_error(&std::io::Error::from(
            std::io::ErrorKind::NotFound
        )));
        assert!(!is_missing_error(&std::io::Error::from(
            std::io::ErrorKind::PermissionDenied
        )));
        assert!(!is_missing_error(&std::io::Error::other("offline device")));
    }
}
