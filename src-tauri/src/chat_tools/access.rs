//! Chat projects and each conversation's folder and access mode, kept on the
//! native side.
//!
//! A project is a folder the user trusts, added through the native folder
//! picker; conversations started in it work there, as a coding agent opens a
//! repository. The webview only names projects and conversations by id, so it
//! can neither add a folder nor point a conversation at one by path. Raising
//! the access mode asks natively first. Projects, each conversation's project,
//! the default mode new projects start with and the `workspace` mode persist
//! in `chat-tool-access.json`; `full` lasts until the app quits. Conversations
//! themselves are saved with the chat history, never inside the folder.
use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const ACCESS_FILE: &str = "chat-tool-access.json";
/// Conversations a store keeps; the oldest are dropped past this.
const MAX_THREADS: usize = 2_000;
/// Projects a store keeps.
const MAX_PROJECTS: usize = 200;
/// Longest display name a project may be given.
const MAX_NAME_CHARS: usize = 120;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AccessMode {
    /// Reads inside the folder run; writes, commands and anything outside ask.
    #[default]
    Ask,
    /// Everything inside the folder runs; anything outside asks.
    Workspace,
    /// Everything runs without asking, inside or outside the folder.
    Full,
}

impl AccessMode {
    fn rank(self) -> u8 {
        match self {
            Self::Ask => 0,
            Self::Workspace => 1,
            Self::Full => 2,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Access {
    Read,
    Write,
    Execute,
}

/// A mode a project may hand its new conversations: anything but `full`.
fn project_default(mode: AccessMode) -> Result<AccessMode, AppError> {
    if mode == AccessMode::Full {
        return Err(AppError::validation(
            "full access cannot be a project default",
        ));
    }
    Ok(mode)
}

/// Whether a call needs the user's approval before it runs.
pub(crate) fn needs_approval(mode: AccessMode, access: Access, inside: bool) -> bool {
    match (mode, inside) {
        (AccessMode::Full, _) => false,
        (_, false) => true,
        (AccessMode::Ask, true) => access != Access::Read,
        (AccessMode::Workspace, true) => false,
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct StoredThread {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    project: Option<String>,
    #[serde(default)]
    mode: AccessMode,
    #[serde(default)]
    touched: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredProject {
    id: String,
    path: PathBuf,
    name: String,
    #[serde(default)]
    added: u64,
    /// The mode a new conversation in the project starts with; never `full`.
    #[serde(default)]
    default_mode: AccessMode,
    /// The user lets the folder's own `AGENTS.md` and `.agents/skills` guide
    /// its conversations. Off until the user turns it on, which asks natively,
    /// because a folder's files can tell the model what to do.
    #[serde(default)]
    instructions: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct StoredAccess {
    threads: HashMap<String, StoredThread>,
    projects: Vec<StoredProject>,
    /// The default mode a project added from now on starts with; never `full`.
    new_project_mode: AccessMode,
}

/// A new installation, or a file saved before the user chose otherwise, lets
/// new projects run everything inside their folder; anything outside still asks.
impl Default for StoredAccess {
    fn default() -> Self {
        Self {
            threads: HashMap::new(),
            projects: Vec::new(),
            new_project_mode: AccessMode::Workspace,
        }
    }
}

/// A project as the sidebar lists it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectInfo {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) path: String,
    /// False once the folder was moved or deleted; its conversations stay readable.
    pub(crate) exists: bool,
    pub(crate) default_mode: AccessMode,
    /// Conversations in the project follow the folder's instructions and skills.
    pub(crate) instructions: bool,
}

/// What a conversation shows about its folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceInfo {
    pub(crate) project_id: String,
    pub(crate) path: String,
    pub(crate) name: String,
    pub(crate) mode: AccessMode,
    /// The project's instructions and skills are in use.
    pub(crate) instructions: bool,
    /// What the folder offers, so the chat can say there is something to turn on.
    pub(crate) project_files: crate::personalization::ProjectFiles,
}

/// The folder a call runs against, canonical as it was added.
#[derive(Debug, Clone)]
pub(crate) struct Workspace {
    pub(crate) root: PathBuf,
    pub(crate) mode: AccessMode,
}

impl Workspace {
    /// The root as paths are compared against it.
    pub(crate) fn comparable_root(&self) -> PathBuf {
        super::paths::resolve_existing_prefix(&self.root).unwrap_or_else(|_| self.root.clone())
    }
}

fn folder_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| super::paths::display(path))
}

fn project_info(project: &StoredProject) -> ProjectInfo {
    ProjectInfo {
        id: project.id.clone(),
        name: project.name.clone(),
        path: super::paths::display(&project.path),
        exists: project.path.is_dir(),
        default_mode: project.default_mode,
        instructions: project.instructions,
    }
}

pub(crate) struct AccessStore {
    home: PathBuf,
    state: Mutex<StoredAccess>,
    /// `full` is never written to disk.
    full: Mutex<std::collections::HashSet<String>>,
    /// "Keep allowing in this conversation" rules, never written to disk.
    rules: super::session_rules::SessionRules,
}

pub(crate) fn valid_thread_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
}

fn checked(id: &str) -> Result<(), AppError> {
    if valid_thread_id(id) {
        Ok(())
    } else {
        Err(AppError::validation("invalid conversation id"))
    }
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or_default()
}

impl AccessStore {
    pub(crate) fn open(home: PathBuf) -> Self {
        let state = std::fs::read(home.join(ACCESS_FILE))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<StoredAccess>(&bytes).ok())
            .map(|mut stored| {
                stored
                    .projects
                    .retain(|project| valid_thread_id(&project.id) && project.path.is_absolute());
                stored.projects.truncate(MAX_PROJECTS);
                if stored.new_project_mode == AccessMode::Full {
                    stored.new_project_mode = AccessMode::Ask;
                }
                for project in &mut stored.projects {
                    if project.default_mode == AccessMode::Full {
                        project.default_mode = AccessMode::Ask;
                    }
                }
                let known: std::collections::HashSet<_> = stored
                    .projects
                    .iter()
                    .map(|project| project.id.clone())
                    .collect();
                stored.threads.retain(|id, thread| {
                    // `full` never survives a restart, even if a file says so.
                    if thread.mode == AccessMode::Full {
                        thread.mode = AccessMode::Ask;
                    }
                    if thread
                        .project
                        .as_ref()
                        .is_some_and(|project| !known.contains(project))
                    {
                        thread.project = None;
                    }
                    valid_thread_id(id)
                });
                stored
            })
            .unwrap_or_default();
        Self {
            home,
            state: Mutex::new(state),
            full: Mutex::default(),
            rules: Default::default(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, StoredAccess> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn save(&self, state: &StoredAccess) -> Result<(), AppError> {
        std::fs::create_dir_all(&self.home)
            .map_err(|error| AppError::io("cannot create the app folder", &error))?;
        let bytes = serde_json::to_vec_pretty(state)
            .map_err(|error| AppError::internal(format!("cannot encode tool access: {error}")))?;
        let path = self.home.join(ACCESS_FILE);
        let temporary = self
            .home
            .join(format!("{ACCESS_FILE}.{}.tmp", uuid::Uuid::new_v4()));
        std::fs::write(&temporary, bytes)
            .and_then(|()| std::fs::rename(&temporary, &path))
            .map_err(|error| {
                let _ = std::fs::remove_file(&temporary);
                AppError::io("cannot save tool access", &error)
            })
    }

    fn is_full(&self, thread: &str) -> bool {
        self.full
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .contains(thread)
    }

    // ---- projects ----

    /// Projects in the order the user arranged them, new ones last.
    pub(crate) fn projects(&self) -> Vec<ProjectInfo> {
        self.lock().projects.iter().map(project_info).collect()
    }

    /// Add a folder the user picked natively, or return the project that
    /// already has it. Only the IPC layer calls this, right after the picker.
    pub(crate) fn add_project(&self, folder: &Path) -> Result<ProjectInfo, AppError> {
        let canonical = folder
            .canonicalize()
            .map_err(|error| AppError::io("cannot open the chosen folder", &error))?;
        if !canonical.is_dir() {
            return Err(AppError::validation("the chosen path is not a folder"));
        }
        let mut state = self.lock();
        if let Some(known) = state
            .projects
            .iter()
            .find(|project| project.path == canonical)
        {
            return Ok(project_info(known));
        }
        if state.projects.len() >= MAX_PROJECTS {
            return Err(AppError::validation("too many projects; remove one first"));
        }
        let project = StoredProject {
            id: uuid::Uuid::new_v4().to_string(),
            name: folder_name(&canonical),
            path: canonical,
            added: now_secs(),
            default_mode: state.new_project_mode,
            instructions: false,
        };
        let info = project_info(&project);
        state.projects.push(project);
        self.save(&state)?;
        Ok(info)
    }

    fn with_project(
        &self,
        id: &str,
        change: impl FnOnce(&mut StoredProject) -> Result<(), AppError>,
    ) -> Result<ProjectInfo, AppError> {
        let mut state = self.lock();
        let project = state
            .projects
            .iter_mut()
            .find(|project| project.id == id)
            .ok_or_else(|| AppError::not_found("the project no longer exists"))?;
        change(project)?;
        let info = project_info(project);
        self.save(&state)?;
        Ok(info)
    }

    /// Change only the name shown; the folder keeps its own.
    pub(crate) fn rename_project(&self, id: &str, name: &str) -> Result<ProjectInfo, AppError> {
        let name = name.trim();
        if name.is_empty()
            || name.chars().count() > MAX_NAME_CHARS
            || name.chars().any(char::is_control)
        {
            return Err(AppError::validation(
                "enter a project name of up to 120 characters",
            ));
        }
        self.with_project(id, |project| {
            project.name = name.to_owned();
            Ok(())
        })
    }

    pub(crate) fn project_default_mode(&self, id: &str) -> Result<AccessMode, AppError> {
        self.lock()
            .projects
            .iter()
            .find(|project| project.id == id)
            .map(|project| project.default_mode)
            .ok_or_else(|| AppError::not_found("the project no longer exists"))
    }

    pub(crate) fn project_path(&self, id: &str) -> Result<String, AppError> {
        self.lock()
            .projects
            .iter()
            .find(|project| project.id == id)
            .map(|project| super::paths::display(&project.path))
            .ok_or_else(|| AppError::not_found("the project no longer exists"))
    }

    /// The mode new conversations start with. `full` is per conversation only.
    /// Raising it is the caller's to confirm natively first.
    pub(crate) fn set_project_default_mode(
        &self,
        id: &str,
        mode: AccessMode,
    ) -> Result<ProjectInfo, AppError> {
        let mode = project_default(mode)?;
        self.with_project(id, |project| {
            project.default_mode = mode;
            Ok(())
        })
    }

    /// The default mode a project added from now on starts with.
    pub(crate) fn new_project_mode(&self) -> AccessMode {
        self.lock().new_project_mode
    }

    /// Whether `mode` raises the default for new projects; `full` is refused.
    pub(crate) fn raises_new_project_mode(&self, mode: AccessMode) -> Result<bool, AppError> {
        Ok(project_default(mode)?.rank() > self.new_project_mode().rank())
    }

    /// Set the default mode projects added from now on start with; projects
    /// already added keep theirs. Raising it is the caller's to confirm
    /// natively first.
    pub(crate) fn set_new_project_mode(&self, mode: AccessMode) -> Result<AccessMode, AppError> {
        let mode = project_default(mode)?;
        let mut state = self.lock();
        state.new_project_mode = mode;
        self.save(&state)?;
        Ok(mode)
    }

    pub(crate) fn project_instructions(&self, id: &str) -> Result<bool, AppError> {
        self.lock()
            .projects
            .iter()
            .find(|project| project.id == id)
            .map(|project| project.instructions)
            .ok_or_else(|| AppError::not_found("the project no longer exists"))
    }

    /// Whether the project's conversations follow the folder's own
    /// instructions and skills. Turning it on is the caller's to confirm
    /// natively first.
    pub(crate) fn set_project_instructions(
        &self,
        id: &str,
        enabled: bool,
    ) -> Result<ProjectInfo, AppError> {
        self.with_project(id, |project| {
            project.instructions = enabled;
            Ok(())
        })
    }

    /// The folder whose instructions and skills a conversation follows: its
    /// project's, while the user lets that project supply them and the folder
    /// still exists.
    pub(crate) fn instruction_folder(&self, thread: &str) -> Result<Option<PathBuf>, AppError> {
        checked(thread)?;
        let state = self.lock();
        Ok(state
            .threads
            .get(thread)
            .and_then(|stored| stored.project.as_ref())
            .and_then(|id| state.projects.iter().find(|project| &project.id == id))
            .filter(|project| project.instructions && project.path.is_dir())
            .map(|project| project.path.clone()))
    }

    /// Arrange the projects in the sidebar's order. `ids` must name every
    /// project exactly once, so a stale list from another window is refused
    /// rather than dropping or duplicating a project.
    pub(crate) fn reorder_projects(&self, ids: &[String]) -> Result<Vec<ProjectInfo>, AppError> {
        let mut state = self.lock();
        let unique: std::collections::HashSet<&str> = ids.iter().map(String::as_str).collect();
        let complete = ids.len() == state.projects.len()
            && unique.len() == ids.len()
            && state
                .projects
                .iter()
                .all(|project| unique.contains(project.id.as_str()));
        if !complete {
            return Err(AppError::validation(
                "the project list changed; reload it and try again",
            ));
        }
        let position = |id: &str| ids.iter().position(|item| item == id).unwrap_or(usize::MAX);
        state.projects.sort_by_key(|project| position(&project.id));
        self.save(&state)?;
        Ok(state.projects.iter().map(project_info).collect())
    }

    /// Stop offering a project. Its conversations lose the folder and with it
    /// the file tools; the folder itself is never touched.
    pub(crate) fn remove_project(&self, id: &str) -> Result<(), AppError> {
        let mut state = self.lock();
        let before = state.projects.len();
        state.projects.retain(|project| project.id != id);
        if state.projects.len() == before {
            return Ok(());
        }
        for thread in state.threads.values_mut() {
            if thread.project.as_deref() == Some(id) {
                thread.project = None;
            }
        }
        state
            .threads
            .retain(|_, entry| entry.project.is_some() || entry.mode != AccessMode::Ask);
        self.save(&state)
    }

    // ---- conversations ----

    /// The conversation's folder, or `None` for a conversation without one.
    pub(crate) fn workspace(&self, thread: &str) -> Result<Option<Workspace>, AppError> {
        checked(thread)?;
        let state = self.lock();
        let Some(stored) = state.threads.get(thread) else {
            return Ok(None);
        };
        let Some(project) = stored
            .project
            .as_ref()
            .and_then(|id| state.projects.iter().find(|project| &project.id == id))
        else {
            return Ok(None);
        };
        let mode = if self.is_full(thread) {
            AccessMode::Full
        } else {
            stored.mode
        };
        Ok(Some(Workspace {
            root: project.path.clone(),
            mode,
        }))
    }

    /// The mode a conversation's tools would run under.
    pub(crate) fn mode(&self, thread: &str) -> Result<AccessMode, AppError> {
        checked(thread)?;
        if self.is_full(thread) {
            return Ok(AccessMode::Full);
        }
        Ok(self
            .lock()
            .threads
            .get(thread)
            .map(|entry| entry.mode)
            .unwrap_or_default())
    }

    pub(crate) fn info(&self, thread: &str) -> Result<Option<WorkspaceInfo>, AppError> {
        checked(thread)?;
        let (project, mode) = {
            let state = self.lock();
            let Some((project, mode)) = state.threads.get(thread).and_then(|stored| {
                let project = stored
                    .project
                    .as_ref()
                    .and_then(|id| state.projects.iter().find(|project| &project.id == id))?;
                Some((project.clone(), stored.mode))
            }) else {
                return Ok(None);
            };
            (project, mode)
        };
        // The folder is looked at without holding the store.
        let project_files = crate::personalization::project_files(&project.path);
        Ok(Some(WorkspaceInfo {
            project_id: project.id,
            path: super::paths::display(&project.path),
            name: project.name,
            mode: if self.is_full(thread) {
                AccessMode::Full
            } else {
                mode
            },
            instructions: project.instructions,
            project_files,
        }))
    }

    fn update(
        &self,
        thread: &str,
        change: impl FnOnce(&StoredAccess, &mut StoredThread) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        checked(thread)?;
        let mut state = self.lock();
        let mut entry = state.threads.remove(thread).unwrap_or_default();
        let outcome = change(&state, &mut entry);
        entry.touched = now_secs();
        state.threads.insert(thread.to_owned(), entry);
        outcome?;
        if state.threads.len() > MAX_THREADS {
            let mut by_age: Vec<_> = state
                .threads
                .iter()
                .map(|(id, entry)| (entry.touched, id.clone()))
                .collect();
            by_age.sort();
            for (_, id) in by_age.iter().take(state.threads.len() - MAX_THREADS) {
                state.threads.remove(id);
            }
        }
        state
            .threads
            .retain(|_, entry| entry.project.is_some() || entry.mode != AccessMode::Ask);
        self.save(&state)
    }

    /// Start a conversation in a project, with the project's default mode. A
    /// conversation keeps the project it started in.
    pub(crate) fn start_in_project(
        &self,
        thread: &str,
        project: &str,
    ) -> Result<WorkspaceInfo, AppError> {
        self.update(thread, |state, entry| {
            let known = state
                .projects
                .iter()
                .find(|candidate| candidate.id == project)
                .ok_or_else(|| AppError::not_found("the project no longer exists"))?;
            if !known.path.is_dir() {
                return Err(AppError::not_found("the project folder no longer exists"));
            }
            match entry.project.as_deref() {
                Some(current) if current != project => {
                    return Err(AppError::validation(
                        "this conversation already works in another project",
                    ))
                }
                Some(_) => {}
                None => {
                    entry.project = Some(project.to_owned());
                    entry.mode = known.default_mode;
                }
            }
            Ok(())
        })?;
        self.info(thread)?
            .ok_or_else(|| AppError::internal("the project was not attached"))
    }

    /// Set the mode. Raising it is the caller's to confirm natively first.
    pub(crate) fn set_mode(&self, thread: &str, mode: AccessMode) -> Result<(), AppError> {
        checked(thread)?;
        {
            let mut full = self.full.lock().unwrap_or_else(|error| error.into_inner());
            if mode == AccessMode::Full {
                full.insert(thread.to_owned());
            } else {
                full.remove(thread);
            }
        }
        // What is written is what a restart returns to: `full` comes back as `ask`.
        let stored = if mode == AccessMode::Full {
            AccessMode::Ask
        } else {
            mode
        };
        self.update(thread, |_, entry| {
            entry.mode = stored;
            Ok(())
        })
    }

    pub(crate) fn rules(&self) -> &super::session_rules::SessionRules {
        &self.rules
    }

    pub(crate) fn raises(&self, thread: &str, mode: AccessMode) -> Result<bool, AppError> {
        Ok(mode.rank() > self.mode(thread)?.rank())
    }

    pub(crate) fn raises_default(&self, project: &str, mode: AccessMode) -> Result<bool, AppError> {
        Ok(mode.rank() > self.project_default_mode(project)?.rank())
    }

    /// A deleted conversation forgets its project, mode and kept approvals.
    /// The folder itself and its files are never touched.
    pub(crate) fn forget(&self, thread: &str) -> Result<(), AppError> {
        checked(thread)?;
        self.rules.forget(thread);
        self.full
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(thread);
        let mut state = self.lock();
        if state.threads.remove(thread).is_some() {
            self.save(&state)?;
        }
        Ok(())
    }

    /// Erase all conversation folder links, access modes, and kept approvals.
    /// Registered projects and their folders stay intact.
    pub(crate) fn clear_threads(&self) -> Result<(), AppError> {
        self.rules.clear();
        self.full
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clear();
        let mut state = self.lock();
        if !state.threads.is_empty() {
            state.threads.clear();
            self.save(&state)?;
        }
        Ok(())
    }
}

/// The app's store, opened on first use so an unused chat costs nothing.
pub(crate) fn store() -> Result<&'static AccessStore, AppError> {
    static STORE: OnceLock<AccessStore> = OnceLock::new();
    if let Some(store) = STORE.get() {
        return Ok(store);
    }
    let home = crate::home::resolve_aiolm_home().map_err(AppError::validation)?;
    Ok(STORE.get_or_init(|| AccessStore::open(home)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home() -> PathBuf {
        let home = std::env::temp_dir().join(format!("aiolm-chat-access-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&home).unwrap();
        home
    }

    fn folder(home: &Path, name: &str) -> PathBuf {
        let folder = home.join(name);
        std::fs::create_dir_all(&folder).unwrap();
        folder
    }

    #[test]
    fn approval_follows_the_mode_table() {
        use Access::*;
        use AccessMode::*;
        for (mode, access, inside, expected) in [
            (Ask, Read, true, false),
            (Ask, Write, true, true),
            (Ask, Execute, true, true),
            (Ask, Read, false, true),
            (Ask, Write, false, true),
            (Workspace, Read, true, false),
            (Workspace, Write, true, false),
            (Workspace, Execute, true, false),
            (Workspace, Read, false, true),
            (Workspace, Execute, false, true),
            (Full, Read, false, false),
            (Full, Write, false, false),
            (Full, Execute, true, false),
        ] {
            assert_eq!(
                needs_approval(mode, access, inside),
                expected,
                "{mode:?} {access:?} inside={inside}"
            );
        }
    }

    #[test]
    fn a_conversation_has_no_folder_until_it_starts_in_a_project() {
        let home = home();
        let store = AccessStore::open(home.clone());
        assert!(store.workspace("thread-1").unwrap().is_none());
        assert_eq!(store.info("thread-1").unwrap(), None);
        assert!(store.projects().is_empty());
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn adding_a_folder_twice_returns_the_same_project() {
        let home = home();
        let site = folder(&home, "site");
        let store = AccessStore::open(home.clone());
        let first = store.add_project(&site).unwrap();
        assert_eq!(first.name, "site");
        assert!(first.exists);
        let again = store.add_project(&site.join(".")).unwrap();
        assert_eq!(again.id, first.id);
        assert_eq!(store.projects().len(), 1);
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn a_conversation_starts_in_a_project_and_keeps_it() {
        let home = home();
        let store = AccessStore::open(home.clone());
        let site = store.add_project(&folder(&home, "site")).unwrap();
        let api = store.add_project(&folder(&home, "api")).unwrap();
        let info = store.start_in_project("a", &site.id).unwrap();
        assert_eq!(info.project_id, site.id);
        assert_eq!(info.mode, AccessMode::Workspace);
        assert!(
            store.start_in_project("a", &site.id).is_ok(),
            "starting again is harmless"
        );
        let error = store.start_in_project("a", &api.id).unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::Validation);
        assert_eq!(store.info("a").unwrap().unwrap().project_id, site.id);

        let reopened = AccessStore::open(home.clone());
        assert_eq!(
            reopened.workspace("a").unwrap().unwrap().root,
            home.join("site").canonicalize().unwrap()
        );
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn an_unknown_project_id_is_refused() {
        let home = home();
        let store = AccessStore::open(home.clone());
        let error = store.start_in_project("a", "not-a-project").unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::NotFound);
        assert!(store.workspace("a").unwrap().is_none());
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn a_new_conversation_takes_the_project_default_mode() {
        let home = home();
        let store = AccessStore::open(home.clone());
        let site = store.add_project(&folder(&home, "site")).unwrap();
        assert!(store
            .set_project_default_mode(&site.id, AccessMode::Full)
            .is_err());
        store
            .set_project_default_mode(&site.id, AccessMode::Workspace)
            .unwrap();
        assert_eq!(
            store.start_in_project("b", &site.id).unwrap().mode,
            AccessMode::Workspace
        );
        assert!(!store.raises_default(&site.id, AccessMode::Ask).unwrap());
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn a_project_added_later_takes_the_new_project_default_and_earlier_ones_keep_theirs() {
        let home = home();
        let store = AccessStore::open(home.clone());
        let earlier = store.add_project(&folder(&home, "earlier")).unwrap();
        assert_eq!(store.new_project_mode(), AccessMode::Workspace);
        assert_eq!(earlier.default_mode, AccessMode::Workspace);
        assert!(store.raises_new_project_mode(AccessMode::Full).is_err());
        assert!(store.set_new_project_mode(AccessMode::Full).is_err());
        assert!(!store.raises_new_project_mode(AccessMode::Ask).unwrap());

        store.set_new_project_mode(AccessMode::Ask).unwrap();
        assert!(store
            .raises_new_project_mode(AccessMode::Workspace)
            .unwrap());
        let later = store.add_project(&folder(&home, "later")).unwrap();
        assert_eq!(later.default_mode, AccessMode::Ask);
        assert_eq!(
            store.project_default_mode(&earlier.id).unwrap(),
            AccessMode::Workspace
        );
        assert_eq!(
            store.start_in_project("a", &later.id).unwrap().mode,
            AccessMode::Ask
        );

        let reopened = AccessStore::open(home.clone());
        assert_eq!(
            reopened.new_project_mode(),
            AccessMode::Ask,
            "a saved choice outlasts the default"
        );
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn a_file_saved_without_a_new_project_choice_lets_new_projects_work_in_their_folder() {
        let home = home();
        std::fs::write(home.join(ACCESS_FILE), br#"{"threads":{},"projects":[]}"#).unwrap();
        let store = AccessStore::open(home.clone());
        assert_eq!(store.new_project_mode(), AccessMode::Workspace);
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn renaming_changes_only_the_name_shown() {
        let home = home();
        let store = AccessStore::open(home.clone());
        let site = store.add_project(&folder(&home, "site")).unwrap();
        let renamed = store.rename_project(&site.id, "  Web site  ").unwrap();
        assert_eq!(renamed.name, "Web site");
        assert_eq!(renamed.path, site.path);
        assert!(store.rename_project(&site.id, "   ").is_err());
        assert!(store.rename_project(&site.id, &"x".repeat(121)).is_err());
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn projects_keep_the_order_the_user_gave_them() {
        let home = home();
        let store = AccessStore::open(home.clone());
        let ids: Vec<String> = ["one", "two", "three"]
            .iter()
            .map(|name| store.add_project(&folder(&home, name)).unwrap().id)
            .collect();
        let order = vec![ids[2].clone(), ids[0].clone(), ids[1].clone()];
        let arranged = store.reorder_projects(&order).unwrap();
        assert_eq!(
            arranged
                .iter()
                .map(|project| project.id.clone())
                .collect::<Vec<_>>(),
            order
        );
        // The order survives a restart.
        let reopened = AccessStore::open(home.clone());
        assert_eq!(
            reopened
                .projects()
                .iter()
                .map(|project| project.id.clone())
                .collect::<Vec<_>>(),
            order
        );
        // A list that misses, repeats or invents a project changes nothing.
        for stale in [
            vec![ids[0].clone(), ids[1].clone()],
            vec![ids[0].clone(), ids[0].clone(), ids[1].clone()],
            vec![ids[0].clone(), ids[1].clone(), "unknown".to_owned()],
        ] {
            assert!(store.reorder_projects(&stale).is_err());
        }
        assert_eq!(
            store
                .projects()
                .iter()
                .map(|project| project.id.clone())
                .collect::<Vec<_>>(),
            order
        );
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn removing_a_project_detaches_its_conversations_but_keeps_the_folder() {
        let home = home();
        let site_folder = folder(&home, "site");
        std::fs::write(site_folder.join("note.txt"), b"x").unwrap();
        let store = AccessStore::open(home.clone());
        let site = store.add_project(&site_folder).unwrap();
        store.start_in_project("a", &site.id).unwrap();
        store.remove_project(&site.id).unwrap();
        assert!(store.projects().is_empty());
        assert!(store.workspace("a").unwrap().is_none());
        assert!(site_folder.join("note.txt").is_file());
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn a_moved_folder_is_listed_as_missing_and_takes_no_new_conversation() {
        let home = home();
        let gone = folder(&home, "gone");
        let store = AccessStore::open(home.clone());
        let project = store.add_project(&gone).unwrap();
        std::fs::remove_dir_all(&gone).unwrap();
        assert!(!store.projects()[0].exists);
        assert!(store.start_in_project("a", &project.id).is_err());
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn workspace_mode_persists_but_full_does_not() {
        let home = home();
        let store = AccessStore::open(home.clone());
        let site = store.add_project(&folder(&home, "site")).unwrap();
        store.start_in_project("thread-2", &site.id).unwrap();
        store.set_mode("thread-2", AccessMode::Workspace).unwrap();
        store.set_mode("thread-3", AccessMode::Full).unwrap();
        assert_eq!(store.mode("thread-3").unwrap(), AccessMode::Full);

        let reopened = AccessStore::open(home.clone());
        assert_eq!(
            reopened.workspace("thread-2").unwrap().unwrap().mode,
            AccessMode::Workspace
        );
        assert_eq!(reopened.mode("thread-3").unwrap(), AccessMode::Ask);
        assert!(reopened.raises("thread-2", AccessMode::Full).unwrap());
        assert!(!reopened.raises("thread-2", AccessMode::Ask).unwrap());
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn a_stored_full_mode_and_unknown_projects_are_dropped_on_open() {
        let home = home();
        std::fs::write(
            home.join(ACCESS_FILE),
            br#"{"threads":{"t":{"mode":"full","project":"missing"},"bad id":{"mode":"workspace"}},"projects":[{"id":"p","path":"relative","name":"x"}],"newProjectMode":"full"}"#,
        )
        .unwrap();
        let store = AccessStore::open(home.clone());
        assert_eq!(store.mode("t").unwrap(), AccessMode::Ask);
        assert_eq!(store.new_project_mode(), AccessMode::Ask);
        assert!(store.workspace("t").unwrap().is_none());
        assert!(
            store.projects().is_empty(),
            "a relative path is never a project"
        );
        assert!(store.workspace("bad id").is_err());
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn a_project_supplies_instructions_only_after_the_user_turns_them_on() {
        let home = home();
        let site_folder = folder(&home, "site");
        std::fs::write(site_folder.join("AGENTS.md"), b"Use tabs.").unwrap();
        let store = AccessStore::open(home.clone());
        let site = store.add_project(&site_folder).unwrap();
        assert!(!site.instructions, "a new project starts without them");
        store.start_in_project("a", &site.id).unwrap();
        assert_eq!(store.instruction_folder("a").unwrap(), None);
        let info = store.info("a").unwrap().unwrap();
        assert!(!info.instructions);
        assert_eq!(
            info.project_files.instructions_file.as_deref(),
            Some("AGENTS.md"),
            "the folder still says what it offers"
        );

        assert!(
            store
                .set_project_instructions(&site.id, true)
                .unwrap()
                .instructions
        );
        let canonical = site_folder.canonicalize().unwrap();
        assert_eq!(
            store.instruction_folder("a").unwrap(),
            Some(canonical.clone())
        );
        assert_eq!(store.instruction_folder("other").unwrap(), None);

        let reopened = AccessStore::open(home.clone());
        assert!(reopened.project_instructions(&site.id).unwrap());
        assert_eq!(reopened.instruction_folder("a").unwrap(), Some(canonical));

        std::fs::remove_dir_all(&site_folder).unwrap();
        assert_eq!(
            reopened.instruction_folder("a").unwrap(),
            None,
            "a missing folder supplies nothing"
        );
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn forgetting_a_conversation_never_touches_its_folder() {
        let home = home();
        let mine = folder(&home, "mine");
        std::fs::write(mine.join("note.txt"), b"x").unwrap();
        let store = AccessStore::open(home.clone());
        let project = store.add_project(&mine).unwrap();
        store.start_in_project("thread-4", &project.id).unwrap();
        store.forget("thread-4").unwrap();
        assert!(mine.join("note.txt").is_file());
        assert!(store.workspace("thread-4").unwrap().is_none());
        assert_eq!(store.projects().len(), 1, "the project stays");
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn clearing_threads_drops_all_thread_state_on_disk_and_in_memory_while_keeping_projects() {
        let home = home();
        let mine = folder(&home, "mine");
        std::fs::write(mine.join("note.txt"), b"keep").unwrap();
        let store = AccessStore::open(home.clone());
        let project = store.add_project(&mine).unwrap();
        store.start_in_project("thread-a", &project.id).unwrap();
        store.set_mode("thread-a", AccessMode::Workspace).unwrap();
        store.set_mode("thread-b", AccessMode::Full).unwrap();
        store.rules().add(
            "thread-a",
            super::super::session_rules::Rule::ReadFolder(mine.canonicalize().unwrap()),
        );

        store.clear_threads().unwrap();

        assert!(store.workspace("thread-a").unwrap().is_none());
        assert_eq!(store.mode("thread-b").unwrap(), AccessMode::Ask);
        assert!(!store.rules().allows(
            "thread-a",
            &super::super::session_rules::Call {
                access: Access::Read,
                target: &mine.join("note.txt").canonicalize().unwrap(),
                inside: false,
                command: None,
            }
        ));
        let reopened = AccessStore::open(home.clone());
        assert!(reopened.workspace("thread-a").unwrap().is_none());
        assert_eq!(reopened.projects().len(), 1);
        assert!(mine.join("note.txt").is_file());
        std::fs::remove_dir_all(home).unwrap();
    }
}
