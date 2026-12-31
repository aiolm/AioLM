//! What the chat's file tools changed, so a reply's changes can be undone.
//!
//! Before `aiolm_write_file` or `aiolm_edit_file` first changes a file during
//! a reply, the file as it was is copied here; a file that did not exist is
//! recorded as missing. After the change succeeds, the hash of what was
//! written is noted, so an edit made afterwards by the user or another
//! program is noticed before undo writes over it. Undoing a reply puts back
//! every file that reply, and every later reply in the conversation, changed
//! with these tools: files the replies created are removed, the others get
//! their earlier contents back. What `aiolm_run_command` changes is not
//! recorded, since a command can change anything.
//!
//! Each conversation keeps `checkpoints.json` and the saved contents, named by
//! their SHA-256, in its own folder under `chat-checkpoints` in the AioLM data
//! folder. Nothing is written inside the work folder.
use super::access::valid_thread_id;
use super::files::write_atomically;
use crate::desktop::prompt_text;
use crate::error::AppError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

const FOLDER: &str = "chat-checkpoints";
const INDEX_FILE: &str = "checkpoints.json";
const BLOBS: &str = "blobs";
/// Replies a conversation can still undo; older ones are dropped.
const MAX_TURNS: usize = 50;
/// A larger file is changed as usual but not kept, so it cannot be put back.
const MAX_SAVED_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Debug, Default, Serialize, Deserialize)]
struct Index {
    #[serde(default)]
    turns: Vec<Turn>,
}

/// The files one reply changed, in the order it first touched them.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Turn {
    id: String,
    #[serde(default)]
    files: Vec<Entry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Entry {
    path: PathBuf,
    /// The hash of the saved contents before the reply changed the file;
    /// `None` when the file did not exist, or was not kept.
    before: Option<String>,
    /// The file was too large to keep.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    unsaved: bool,
    /// The hash of what the tools last wrote; `None` until a change succeeded.
    after: Option<String>,
}

/// Where a file stands compared with what the chat wrote.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum FileState {
    /// As the chat left it: undo puts back what was there before.
    Ready,
    /// Changed since the chat wrote it: undo would replace that change.
    Changed,
    /// Already as it was before the reply; nothing to do.
    Current,
    /// Too large to have been kept, so it cannot be put back.
    Unsaved,
    /// The current state could not be read; comparison is unavailable.
    Unavailable,
}

/// One file an undo would touch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UndoFile {
    pub(crate) path: String,
    /// The reply created the file, so undo removes it.
    pub(crate) created: bool,
    pub(crate) state: FileState,
}

/// Text on both sides of a file change, captured only while the current
/// file still matches what the reply wrote.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileComparison {
    /// `None` means the reply created the file.
    pub(crate) before: Option<String>,
    /// The file as it stands at the reply's turn boundary.
    pub(crate) current: String,
}

/// One file a reply changed, with an optional content comparison.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileChange {
    pub(crate) path: String,
    pub(crate) created: bool,
    pub(crate) state: FileState,
    pub(crate) comparison: Option<FileComparison>,
}

/// What undoing a reply did.
#[derive(Debug, Default, PartialEq, Eq, Serialize)]
pub(crate) struct UndoReport {
    /// Files given back their earlier contents.
    pub(crate) restored: Vec<String>,
    /// Files the replies had created, now removed.
    pub(crate) removed: Vec<String>,
    /// Files left as they are: changed since and not overwritten, or not kept.
    pub(crate) kept: Vec<String>,
}

/// One file across the undone replies: its earliest saved state and the
/// last thing the tools wrote.
struct Planned {
    path: PathBuf,
    before: Option<String>,
    unsaved: bool,
    after: String,
    state: FileState,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PlanMode {
    Undo,
    Changes,
}

pub(crate) struct Checkpoints {
    root: PathBuf,
    lock: Mutex<()>,
}

fn hash_bytes(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// The hash of a file's contents, or `None` when it does not exist.
fn hash_file(path: &Path) -> Result<Option<String>, AppError> {
    let mut file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(AppError::io("cannot read the file", &error)),
    };
    let mut hasher = Sha256::new();
    let mut buffer = vec![0; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| AppError::io("cannot read the file", &error))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(Some(format!("{:x}", hasher.finalize())))
}

/// Read a text file without allowing a large or binary file to flood IPC.
fn read_text(path: &Path) -> Option<String> {
    let file = fs::File::open(path).ok()?;
    if file.metadata().ok()?.len() > MAX_SAVED_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_SAVED_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_SAVED_BYTES || bytes.contains(&0) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

fn checked(thread: &str, turn: &str) -> Result<(), AppError> {
    if valid_thread_id(thread) && valid_thread_id(turn) {
        Ok(())
    } else {
        Err(AppError::validation("invalid conversation or reply id"))
    }
}

impl Checkpoints {
    pub(crate) fn open(home: &Path) -> Self {
        Self {
            root: home.join(FOLDER),
            lock: Mutex::new(()),
        }
    }

    fn guard(&self) -> MutexGuard<'_, ()> {
        self.lock.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn folder(&self, thread: &str) -> PathBuf {
        self.root.join(thread)
    }

    fn load(&self, thread: &str) -> Index {
        fs::read(self.folder(thread).join(INDEX_FILE))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn save(&self, thread: &str, index: &Index) -> Result<(), AppError> {
        let folder = self.folder(thread);
        if index.turns.is_empty() {
            let _ = fs::remove_dir_all(&folder);
            return Ok(());
        }
        fs::create_dir_all(&folder)
            .map_err(|error| AppError::io("cannot create the undo folder", &error))?;
        let bytes = serde_json::to_vec_pretty(index)
            .map_err(|error| AppError::internal(format!("cannot encode undo records: {error}")))?;
        write_atomically(&folder.join(INDEX_FILE), &bytes)
    }

    /// Remove saved contents no reply refers to any more.
    fn collect_garbage(&self, thread: &str, index: &Index) {
        let used: HashSet<&str> = index
            .turns
            .iter()
            .flat_map(|turn| &turn.files)
            .filter_map(|entry| entry.before.as_deref())
            .collect();
        let Ok(blobs) = fs::read_dir(self.folder(thread).join(BLOBS)) else {
            return;
        };
        for blob in blobs.filter_map(Result::ok) {
            if !used.contains(blob.file_name().to_string_lossy().as_ref()) {
                let _ = fs::remove_file(blob.path());
            }
        }
    }

    /// Keep `path` as it is now, before reply `turn` changes it for the first
    /// time. Later changes in the same reply keep the first copy.
    pub(crate) fn before_change(
        &self,
        thread: &str,
        turn: &str,
        path: &Path,
    ) -> Result<(), AppError> {
        checked(thread, turn)?;
        let _guard = self.guard();
        let mut index = self.load(thread);
        let position = match index.turns.iter().position(|known| known.id == turn) {
            Some(position) => position,
            None => {
                index.turns.push(Turn {
                    id: turn.to_owned(),
                    files: Vec::new(),
                });
                index.turns.len() - 1
            }
        };
        if index.turns[position]
            .files
            .iter()
            .any(|entry| entry.path == path)
        {
            return Ok(());
        }
        let (before, unsaved) = match fs::metadata(path) {
            Err(error) if error.kind() == ErrorKind::NotFound => (None, false),
            Err(error) => return Err(AppError::io("cannot read the file", &error)),
            // A folder is never written by these tools; nothing to keep.
            Ok(metadata) if !metadata.is_file() => return Ok(()),
            Ok(metadata) if metadata.len() > MAX_SAVED_BYTES => (None, true),
            Ok(_) => {
                let bytes =
                    fs::read(path).map_err(|error| AppError::io("cannot read the file", &error))?;
                let hash = hash_bytes(&bytes);
                let blob = self.folder(thread).join(BLOBS).join(&hash);
                if !blob.is_file() {
                    write_atomically(&blob, &bytes)?;
                }
                (Some(hash), false)
            }
        };
        index.turns[position].files.push(Entry {
            path: path.to_owned(),
            before,
            unsaved,
            after: None,
        });
        let dropped = index.turns.len().saturating_sub(MAX_TURNS);
        index.turns.drain(..dropped);
        self.save(thread, &index)?;
        if dropped > 0 {
            self.collect_garbage(thread, &index);
        }
        Ok(())
    }

    /// Note what reply `turn` just wrote to `path`.
    pub(crate) fn after_change(
        &self,
        thread: &str,
        turn: &str,
        path: &Path,
    ) -> Result<(), AppError> {
        checked(thread, turn)?;
        let _guard = self.guard();
        let mut index = self.load(thread);
        let Some(entry) = index
            .turns
            .iter_mut()
            .find(|known| known.id == turn)
            .and_then(|known| known.files.iter_mut().find(|entry| entry.path == path))
        else {
            return Ok(());
        };
        entry.after = hash_file(path)?;
        self.save(thread, &index)
    }

    /// Every file changed from reply `turn` on, with where it stands now.
    fn plan(&self, thread: &str, turn: &str) -> Result<(Index, usize, Vec<Planned>), AppError> {
        self.plan_impl(thread, turn, PlanMode::Undo)
    }

    /// Files changed by this reply alone, with unreadable files isolated.
    fn plan_changes(
        &self,
        thread: &str,
        turn: &str,
    ) -> Result<(Index, usize, Vec<Planned>), AppError> {
        self.plan_impl(thread, turn, PlanMode::Changes)
    }

    fn plan_impl(
        &self,
        thread: &str,
        turn: &str,
        mode: PlanMode,
    ) -> Result<(Index, usize, Vec<Planned>), AppError> {
        checked(thread, turn)?;
        let index = self.load(thread);
        let Some(position) = index.turns.iter().position(|known| known.id == turn) else {
            if mode == PlanMode::Changes {
                return Ok((index, 0, Vec::new()));
            }
            return Err(AppError::not_found(
                "there is nothing to undo for this reply",
            ));
        };
        let single_turn = mode == PlanMode::Changes;
        let mut files: BTreeMap<PathBuf, (Option<String>, bool, String)> = BTreeMap::new();
        for (offset, known) in index.turns[position..].iter().enumerate() {
            if single_turn && offset > 0 {
                break;
            }
            for entry in &known.files {
                // A change that never happened has nothing to undo.
                let Some(after) = &entry.after else { continue };
                files
                    .entry(entry.path.clone())
                    .and_modify(|planned| planned.2 = after.clone())
                    .or_insert_with(|| (entry.before.clone(), entry.unsaved, after.clone()));
            }
        }
        let mut planned = Vec::with_capacity(files.len());
        for (path, (before, unsaved, after)) in files {
            let now = match hash_file(&path) {
                Ok(now) => now,
                Err(_) if mode == PlanMode::Changes => {
                    planned.push(Planned {
                        path,
                        before,
                        unsaved,
                        after,
                        state: FileState::Unavailable,
                    });
                    continue;
                }
                Err(error) => return Err(error),
            };
            let state = if unsaved {
                FileState::Unsaved
            } else if now == before {
                FileState::Current
            } else if now.as_deref() == Some(after.as_str()) {
                FileState::Ready
            } else {
                FileState::Changed
            };
            planned.push(Planned {
                path,
                before,
                unsaved,
                after,
                state,
            });
        }
        if planned.is_empty() && mode == PlanMode::Undo {
            return Err(AppError::not_found(
                "there is nothing to undo for this reply",
            ));
        }
        Ok((index, position, planned))
    }

    /// What undoing reply `turn` would do, file by file.
    pub(crate) fn preview(&self, thread: &str, turn: &str) -> Result<Vec<UndoFile>, AppError> {
        let _guard = self.guard();
        let (_, _, planned) = self.plan(thread, turn)?;
        Ok(planned
            .iter()
            .map(|file| UndoFile {
                path: super::paths::display(&file.path),
                created: file.before.is_none() && !file.unsaved,
                state: file.state,
            })
            .collect())
    }

    /// Text comparisons for the files a reply changed. A later edit or an
    /// unavailable text copy leaves the comparison empty; undo still works.
    pub(crate) fn file_changes(
        &self,
        thread: &str,
        turn: &str,
    ) -> Result<Vec<FileChange>, AppError> {
        let _guard = self.guard();
        let (_, _, planned) = self.plan_changes(thread, turn)?;
        Ok(planned
            .iter()
            .map(|file| {
                let mut state = file.state;
                let comparison = if state == FileState::Ready && !file.unsaved {
                    let current_len = fs::metadata(&file.path).ok().map(|meta| meta.len());
                    if current_len.is_some_and(|len| len > MAX_SAVED_BYTES) {
                        state = FileState::Unsaved;
                        None
                    } else {
                        let before = match &file.before {
                            Some(hash) => {
                                read_text(&self.folder(thread).join(BLOBS).join(hash)).map(Some)
                            }
                            None => Some(None),
                        };
                        before.and_then(|before| {
                            read_text(&file.path).and_then(|current| {
                                if hash_bytes(current.as_bytes()).as_str() != file.after.as_str() {
                                    state = FileState::Changed;
                                    None
                                } else {
                                    Some(FileComparison { before, current })
                                }
                            })
                        })
                    }
                } else {
                    None
                };
                FileChange {
                    path: super::paths::display(&file.path),
                    created: file.before.is_none() && !file.unsaved,
                    state,
                    comparison,
                }
            })
            .collect())
    }

    /// Put back every file changed from reply `turn` on. A file changed
    /// since is replaced only with `overwrite_changed`. Afterwards those
    /// replies can no longer be undone: their changes are gone, or the user
    /// chose to keep them.
    pub(crate) fn undo(
        &self,
        thread: &str,
        turn: &str,
        overwrite_changed: bool,
    ) -> Result<UndoReport, AppError> {
        let _guard = self.guard();
        let (mut index, position, planned) = self.plan(thread, turn)?;
        let mut report = UndoReport::default();
        for file in planned {
            let shown = super::paths::display(&file.path);
            match file.state {
                FileState::Current => continue,
                FileState::Unsaved | FileState::Unavailable => {
                    report.kept.push(shown);
                    continue;
                }
                FileState::Changed if !overwrite_changed => {
                    report.kept.push(shown);
                    continue;
                }
                FileState::Ready | FileState::Changed => {}
            }
            match &file.before {
                Some(hash) => {
                    let bytes = fs::read(self.folder(thread).join(BLOBS).join(hash))
                        .map_err(|error| AppError::io("the saved copy is missing", &error))?;
                    write_atomically(&file.path, &bytes)?;
                    report.restored.push(shown);
                }
                None => {
                    match fs::remove_file(&file.path) {
                        Ok(()) => {}
                        Err(error) if error.kind() == ErrorKind::NotFound => {}
                        Err(error) => return Err(AppError::io("cannot remove the file", &error)),
                    }
                    report.removed.push(shown);
                }
            }
        }
        index.turns.truncate(position);
        self.save(thread, &index)?;
        self.collect_garbage(thread, &index);
        Ok(report)
    }

    /// A deleted conversation drops what it kept. Its files are untouched.
    pub(crate) fn forget(&self, thread: &str) {
        if !valid_thread_id(thread) {
            return;
        }
        let _guard = self.guard();
        let _ = fs::remove_dir_all(self.folder(thread));
    }

    /// Erase every undo record and saved blob across all conversations.
    /// Project folders and working files stay untouched.
    pub(crate) fn clear(&self) -> Result<(), AppError> {
        let _guard = self.guard();
        match fs::remove_dir_all(&self.root) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(AppError::io("cannot clear undo checkpoints", &error)),
        }
    }
}

/// The native prompt's text for an undo.
pub(crate) fn confirm_text(files: &[UndoFile], overwrite_changed: bool) -> String {
    const SHOWN: usize = 20;
    let acting: Vec<&UndoFile> = files
        .iter()
        .filter(|file| match file.state {
            FileState::Ready => true,
            FileState::Changed => overwrite_changed,
            FileState::Current | FileState::Unsaved | FileState::Unavailable => false,
        })
        .collect();
    let mut text = format!("{}\n\n", prompt_text::UNDO_INTRO.get());
    for file in acting.iter().take(SHOWN) {
        let action = if file.created {
            prompt_text::UNDO_REMOVE
        } else {
            prompt_text::UNDO_RESTORE
        };
        text.push_str(&action.fill(&[("path", &file.path)]));
        if file.state == FileState::Changed {
            text.push_str(prompt_text::UNDO_CHANGED.get());
        }
        text.push('\n');
    }
    if acting.len() > SHOWN {
        let more = (acting.len() - SHOWN).to_string();
        text.push_str(&prompt_text::UNDO_MORE.fill(&[("count", &more)]));
        text.push('\n');
    }
    // A file already as it was has nothing left to undo, so it is not named as kept.
    let kept = files
        .iter()
        .filter(|file| match file.state {
            FileState::Changed => !overwrite_changed,
            FileState::Unsaved | FileState::Unavailable => true,
            FileState::Ready | FileState::Current => false,
        })
        .count();
    if kept > 0 {
        let kept = prompt_text::UNDO_KEPT.fill(&[("count", &kept.to_string())]);
        text.push_str(&format!("\n{kept}\n"));
    }
    text.push_str(&format!("\n{}", prompt_text::UNDO_COMMANDS.get()));
    text
}

/// The app's undo records, opened on first use.
pub(crate) fn store() -> Result<&'static Checkpoints, AppError> {
    static STORE: OnceLock<Checkpoints> = OnceLock::new();
    if let Some(store) = STORE.get() {
        return Ok(store);
    }
    let home = crate::home::resolve_aiolm_home().map_err(AppError::validation)?;
    Ok(STORE.get_or_init(|| Checkpoints::open(&home)))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        base: PathBuf,
        work: PathBuf,
        store: Checkpoints,
    }

    impl Fixture {
        fn new() -> Self {
            let base =
                std::env::temp_dir().join(format!("aiolm-checkpoints-{}", uuid::Uuid::new_v4()));
            let work = base.join("work");
            fs::create_dir_all(&work).unwrap();
            let store = Checkpoints::open(&base.join("home"));
            Self { base, work, store }
        }

        /// A write by reply `turn`, the way the file tools record it.
        fn write(&self, turn: &str, name: &str, content: &str) -> PathBuf {
            let path = self.work.join(name);
            self.store.before_change("t", turn, &path).unwrap();
            write_atomically(&path, content.as_bytes()).unwrap();
            self.store.after_change("t", turn, &path).unwrap();
            path
        }

        fn read(&self, name: &str) -> Option<String> {
            fs::read_to_string(self.work.join(name)).ok()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    fn states(files: &[UndoFile]) -> Vec<(String, bool, FileState)> {
        files
            .iter()
            .map(|file| {
                let name = Path::new(&file.path)
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned();
                (name, file.created, file.state)
            })
            .collect()
    }

    #[test]
    fn undo_restores_changed_files_and_removes_created_ones() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("a.txt"), "original").unwrap();
        fixture.write("r1", "a.txt", "first edit");
        fixture.write("r1", "a.txt", "second edit");
        fixture.write("r1", "new.txt", "made");
        assert_eq!(
            states(&fixture.store.preview("t", "r1").unwrap()),
            vec![
                ("a.txt".to_owned(), false, FileState::Ready),
                ("new.txt".to_owned(), true, FileState::Ready)
            ]
        );
        let report = fixture.store.undo("t", "r1", false).unwrap();
        assert_eq!(report.restored.len(), 1);
        assert_eq!(report.removed.len(), 1);
        assert!(report.kept.is_empty());
        assert_eq!(fixture.read("a.txt").as_deref(), Some("original"));
        assert_eq!(fixture.read("new.txt"), None);
        assert_eq!(
            fixture.store.preview("t", "r1").unwrap_err().kind,
            crate::error::ErrorKind::NotFound,
            "an undone reply cannot be undone twice"
        );
        assert!(
            !fixture.store.folder("t").exists(),
            "nothing is kept once no reply can be undone"
        );
    }

    #[test]
    fn undoing_a_reply_also_undoes_the_later_ones_but_not_the_earlier_ones() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("a.txt"), "v0").unwrap();
        fixture.write("r1", "a.txt", "v1");
        fixture.write("r2", "a.txt", "v2");
        fixture.write("r2", "b.txt", "b");
        fixture.write("r3", "a.txt", "v3");
        fixture.store.undo("t", "r2", false).unwrap();
        assert_eq!(fixture.read("a.txt").as_deref(), Some("v1"));
        assert_eq!(fixture.read("b.txt"), None);
        // The first reply can still go back to the start.
        fixture.store.undo("t", "r1", false).unwrap();
        assert_eq!(fixture.read("a.txt").as_deref(), Some("v0"));
    }

    #[test]
    fn a_file_changed_since_is_kept_unless_the_user_overwrites_it() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("a.txt"), "original").unwrap();
        fixture.write("r1", "a.txt", "chat");
        fs::write(fixture.work.join("a.txt"), "edited by hand").unwrap();
        assert_eq!(
            states(&fixture.store.preview("t", "r1").unwrap()),
            vec![("a.txt".to_owned(), false, FileState::Changed)]
        );
        let text = confirm_text(&fixture.store.preview("t", "r1").unwrap(), false);
        assert!(text.contains("1 file(s) stay as they are"), "{text}");
        let report = fixture.store.undo("t", "r1", false).unwrap();
        assert_eq!(report.kept.len(), 1);
        assert_eq!(fixture.read("a.txt").as_deref(), Some("edited by hand"));

        fixture.write("r2", "a.txt", "chat again");
        fs::write(fixture.work.join("a.txt"), "edited again").unwrap();
        let text = confirm_text(&fixture.store.preview("t", "r2").unwrap(), true);
        assert!(text.contains("changed since"), "{text}");
        fixture.store.undo("t", "r2", true).unwrap();
        assert_eq!(fixture.read("a.txt").as_deref(), Some("edited by hand"));
    }

    #[test]
    fn a_failed_change_and_a_file_already_back_need_nothing() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("a.txt"), "same").unwrap();
        let path = fixture.work.join("a.txt");
        // The tool failed after the copy was taken: nothing was changed.
        fixture.store.before_change("t", "r1", &path).unwrap();
        assert!(fixture.store.preview("t", "r1").is_err());
        fixture.write("r1", "b.txt", "x");
        fs::remove_file(fixture.work.join("b.txt")).unwrap();
        assert_eq!(
            states(&fixture.store.preview("t", "r1").unwrap()),
            vec![("b.txt".to_owned(), true, FileState::Current)]
        );
        let report = fixture.store.undo("t", "r1", false).unwrap();
        assert_eq!(report, UndoReport::default());
    }

    #[test]
    fn only_the_newest_replies_are_kept_and_their_copies_with_them() {
        let fixture = Fixture::new();
        for turn in 0..MAX_TURNS + 3 {
            fs::write(fixture.work.join("a.txt"), format!("before {turn}")).unwrap();
            fixture.write(&format!("r{turn}"), "a.txt", &format!("after {turn}"));
        }
        assert!(fixture.store.preview("t", "r0").is_err());
        assert!(fixture.store.preview("t", "r3").is_ok());
        let blobs = fs::read_dir(fixture.store.folder("t").join(BLOBS))
            .unwrap()
            .count();
        assert_eq!(blobs, MAX_TURNS);
    }

    #[test]
    fn forgetting_a_conversation_drops_its_copies_but_not_its_files() {
        let fixture = Fixture::new();
        fixture.write("r1", "a.txt", "kept");
        fixture.store.forget("t");
        assert!(!fixture.store.folder("t").exists());
        assert_eq!(fixture.read("a.txt").as_deref(), Some("kept"));
    }

    #[test]
    fn ids_that_could_name_a_path_are_refused() {
        let fixture = Fixture::new();
        let path = fixture.work.join("a.txt");
        for (thread, turn) in [("../x", "r1"), ("t", "../r"), ("", "r"), ("t", "a/b")] {
            assert!(fixture.store.before_change(thread, turn, &path).is_err());
        }
        fixture.store.forget("..");
        assert!(fixture.work.exists());
    }

    #[test]
    fn file_changes_compare_only_the_turn_end_state() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("a.txt"), "one\ntwo\n").unwrap();
        fixture.write("r1", "a.txt", "one\nchanged\n");
        let changes = fixture.store.file_changes("t", "r1").unwrap();
        assert_eq!(changes.len(), 1);
        let comparison = changes[0].comparison.as_ref().unwrap();
        assert_eq!(comparison.before.as_deref(), Some("one\ntwo\n"));
        assert_eq!(comparison.current.as_str(), "one\nchanged\n");

        fs::write(fixture.work.join("a.txt"), "later edit").unwrap();
        let changes = fixture.store.file_changes("t", "r1").unwrap();
        assert_eq!(changes[0].state, FileState::Changed);
        assert!(changes[0].comparison.is_none());
    }

    #[test]
    fn file_changes_uses_only_the_selected_reply() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("a.txt"), "a0").unwrap();
        fixture.write("r1", "a.txt", "a1");
        fixture.write("r2", "b.txt", "b1");
        let changes = fixture.store.file_changes("t", "r1").unwrap();
        assert_eq!(changes.len(), 1);
        assert!(changes[0].path.ends_with("a.txt"));
        assert!(changes[0].comparison.is_some());

        fixture.write("r2", "a.txt", "a2");
        let changes = fixture.store.file_changes("t", "r1").unwrap();
        assert_eq!(changes[0].state, FileState::Changed);
        assert!(changes[0].comparison.is_none());
    }

    #[test]
    fn file_changes_returns_empty_when_there_is_nothing_to_compare() {
        let fixture = Fixture::new();
        assert!(fixture.store.file_changes("t", "r2").unwrap().is_empty());
        let path = fixture.work.join("a.txt");
        fs::write(&path, "before").unwrap();
        fixture.store.before_change("t", "r1", &path).unwrap();
        assert!(fixture.store.file_changes("t", "r1").unwrap().is_empty());
    }

    #[test]
    fn file_changes_isolates_a_file_that_cannot_be_hashed() {
        let fixture = Fixture::new();
        let path = fixture.work.join("directory");
        fs::create_dir(&path).unwrap();
        let mut index = fixture.store.load("t");
        index.turns.push(Turn {
            id: "r1".to_owned(),
            files: vec![Entry {
                path: path.clone(),
                before: Some(hash_bytes(b"before")),
                unsaved: false,
                after: Some(hash_bytes(b"after")),
            }],
        });
        fixture.store.save("t", &index).unwrap();
        let changes = fixture.store.file_changes("t", "r1").unwrap();
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].state, FileState::Unavailable);
        assert!(changes[0].comparison.is_none());
    }

    #[test]
    fn file_changes_mark_created_and_unsaved_files_without_inventing_text() {
        let fixture = Fixture::new();
        fixture.write("r1", "new.txt", "new");
        let changes = fixture.store.file_changes("t", "r1").unwrap();
        assert!(changes[0].created);
        assert_eq!(changes[0].comparison.as_ref().unwrap().before, None);

        let large = fixture.work.join("large.txt");
        fs::File::create(&large)
            .unwrap()
            .set_len(MAX_SAVED_BYTES + 1)
            .unwrap();
        fixture.write("r2", "large.txt", "small");
        let changes = fixture.store.file_changes("t", "r2").unwrap();
        assert_eq!(changes[0].state, FileState::Unsaved);
        assert!(changes[0].comparison.is_none());
    }

    #[test]
    fn file_changes_do_not_present_binary_content_as_text() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("binary.dat"), b"a\0b").unwrap();
        fixture.write("r1", "binary.dat", "text");
        let changes = fixture.store.file_changes("t", "r1").unwrap();
        assert_eq!(changes[0].state, FileState::Ready);
        assert!(changes[0].comparison.is_none());
    }

    #[test]
    fn file_changes_mark_files_that_grew_past_limit_as_unsaved() {
        let fixture = Fixture::new();
        let path = fixture.work.join("grew.txt");
        fs::write(&path, "small").unwrap();
        fixture.store.before_change("t", "r1", &path).unwrap();
        fs::File::create(&path)
            .unwrap()
            .set_len(MAX_SAVED_BYTES + 1)
            .unwrap();
        fixture.store.after_change("t", "r1", &path).unwrap();
        let changes = fixture.store.file_changes("t", "r1").unwrap();
        assert_eq!(changes[0].state, FileState::Unsaved);
        assert!(changes[0].comparison.is_none());
    }

    #[test]
    fn clearing_drops_all_checkpoint_records_and_blobs_but_keeps_working_files() {
        let fixture = Fixture::new();
        fixture.write("r1", "a.txt", "first");
        let path_b = fixture.work.join("b.txt");
        fixture.store.before_change("other", "r2", &path_b).unwrap();
        write_atomically(&path_b, b"second").unwrap();
        fixture.store.after_change("other", "r2", &path_b).unwrap();
        assert!(fixture.store.folder("t").exists());
        assert!(fixture.store.folder("other").exists());

        fixture.store.clear().unwrap();
        // Clearing again when nothing remains is a harmless no-op.
        fixture.store.clear().unwrap();

        assert!(!fixture.store.folder("t").exists());
        assert!(!fixture.store.folder("other").exists());
        assert_eq!(fixture.read("a.txt").as_deref(), Some("first"));
        assert_eq!(fs::read_to_string(&path_b).unwrap(), "second");
    }
}
