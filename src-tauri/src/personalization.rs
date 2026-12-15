//! Personal instructions and skills the chat can use.
//!
//! Two roots are read: AioLM's data folder (`AIOLM_HOME`, otherwise `.aiolm`)
//! and the shared `.agents` folder in the user's home folder. Each may hold an
//! `AGENTS.md` with standing instructions and a `skills` folder whose direct
//! subfolders each describe one skill in `SKILL.md`. A conversation in a
//! project also reads the project folder, once the user lets that project
//! supply them: its `AGENTS.md` (or `CLAUDE.md` when there is no
//! `AGENTS.md`) and the skills in its `.agents/skills`. Project files are the
//! most specific and come last. Loading only reads: the chat receives
//! selected instruction files and a catalog of skill names and descriptions,
//! and asks for a full `SKILL.md` by id when it needs one. No skill script is
//! ever run. Only an explicit save writes, and only the chosen root's
//! `AGENTS.md`; project files are never written.

mod bundled;
mod files;
mod front_matter;
mod skills;

use crate::error::AppError;
use files::{
    decode, file_error, file_error_kind, read_bounded, replace_file, revision, write_target,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use skills::{catalog, is_safe_id, listed_skill, read_skill_file, skill_folders};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const AGENTS_FILE: &str = "AGENTS.md";
/// Read from a project folder only when it has no `AGENTS.md`, since many
/// repositories keep their agent instructions there.
const CLAUDE_FILE: &str = "CLAUDE.md";
/// The folder inside a project that holds its `skills`.
const PROJECT_AGENTS_DIR: &str = ".agents";
/// Skill folders counted when telling the user what a project offers.
const MAX_COUNTED_SKILLS: usize = 999;
const SKILLS_DIR: &str = "skills";
const SKILL_FILE: &str = "SKILL.md";
/// Upper bound for one `AGENTS.md` or `SKILL.md`. A larger file is reported
/// and left out instead of being cut short.
pub(crate) const MAX_FILE_BYTES: usize = 64 * 1024;
/// Skills offered to the chat after same-name skills are resolved.
pub(crate) const MAX_SKILLS: usize = 128;
/// Skill folders examined per root, so a huge folder cannot stall loading.
const MAX_SKILL_DIRECTORIES: usize = 2 * MAX_SKILLS;
/// Limits from the Agent Skills format for the catalog metadata. A longer
/// description is shortened for the catalog rather than skipping the skill;
/// the full text stays available through the skill read.
const MAX_NAME_CHARS: usize = 64;
const MAX_DESCRIPTION_CHARS: usize = 1024;
/// Longest skill id the chat accepts, in UTF-16 code units.
const MAX_ID_UTF16: usize = 200;
const BOM: &[u8] = b"\xEF\xBB\xBF";
/// Saves from this process run one at a time, so two saves cannot both pass
/// the revision check before either writes.
static SAVE: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Source {
    Aiolm,
    Agents,
    /// The conversation's project folder.
    Project,
}

/// Instructions and skills apply in this order; a later source refines an
/// earlier one and takes a skill name from it.
const SOURCE_ORDER: [Source; 3] = [Source::Agents, Source::Aiolm, Source::Project];

impl Source {
    fn as_str(self) -> &'static str {
        match self {
            Source::Aiolm => "aiolm",
            Source::Agents => "agents",
            Source::Project => "project",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "aiolm" => Some(Source::Aiolm),
            "agents" => Some(Source::Agents),
            "project" => Some(Source::Project),
            _ => None,
        }
    }

    fn position(self) -> usize {
        SOURCE_ORDER
            .iter()
            .position(|source| *source == self)
            .unwrap_or_default()
    }
}

/// What a project folder offers the chat, looked at without reading it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectFiles {
    /// `AGENTS.md` or `CLAUDE.md`, whichever would be read.
    pub instructions_file: Option<String>,
    /// Skill folders in `.agents/skills`, counted up to 999.
    pub skills: usize,
}

/// The instructions file and skill folders a project folder holds.
pub(crate) fn project_files(folder: &Path) -> ProjectFiles {
    let instructions_file = [AGENTS_FILE, CLAUDE_FILE]
        .into_iter()
        .find(|name| folder.join(name).is_file())
        .map(str::to_owned);
    let skills = std::fs::read_dir(folder.join(PROJECT_AGENTS_DIR).join(SKILLS_DIR))
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .filter(|entry| {
                    !entry.file_name().to_string_lossy().starts_with('.')
                        && entry.path().join(SKILL_FILE).is_file()
                })
                .take(MAX_COUNTED_SKILLS)
                .count()
        })
        .unwrap_or_default();
    ProjectFiles {
        instructions_file,
        skills,
    }
}

#[derive(Debug, Serialize)]
pub(crate) struct AgentInstructionsFile {
    pub source: Source,
    pub path: String,
    pub exists: bool,
    pub content: String,
    /// SHA-256 of the exact bytes on disk; `None` when the file is missing.
    pub revision: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct ChatSkill {
    /// `<source>:<skill folder name>`, or `<source>:#<SHA-256 of the name>`
    /// for a folder name that is not a safe id. Given back to `read_skill`.
    pub id: String,
    pub name: String,
    pub description: String,
    pub source: Source,
    pub path: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct ChatPersonalization {
    pub instructions: Vec<AgentInstructionsFile>,
    pub skills: Vec<ChatSkill>,
    /// Unusable roots and selected instruction files.
    pub warnings: Vec<String>,
    /// Skill folders and `SKILL.md` files that were left out of `skills`.
    /// Kept apart so the chat can stay quiet about them on turns that use no
    /// skills.
    pub skill_warnings: Vec<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct SkillContent {
    pub skill: ChatSkill,
    pub content: String,
    /// What else the skill folder holds, one line per top-level entry, such as
    /// `guides/ (194 files)`. A skill's instructions often point at these.
    pub bundled: Vec<String>,
}

/// Where each source lives, resolved when a command runs.
pub(crate) struct Roots {
    aiolm: Result<PathBuf, AppError>,
    agents: Result<PathBuf, AppError>,
    /// The project folder, only while the user lets it supply instructions
    /// and skills.
    project: Option<ProjectRoot>,
}

struct ProjectRoot {
    folder: PathBuf,
    /// `<folder>/.agents`, which holds the project's `skills`.
    agents: PathBuf,
}

impl Roots {
    /// The roots for a conversation: the personal ones, and its project
    /// folder when the user lets that project supply instructions and skills.
    pub(crate) fn for_thread(thread: Option<&str>) -> Self {
        let mut roots = Self::current();
        if let Some(thread) = thread {
            let folder = crate::chat_tools::access::store()
                .and_then(|store| store.instruction_folder(thread))
                .ok()
                .flatten();
            roots.project = folder.map(|folder| ProjectRoot {
                agents: folder.join(PROJECT_AGENTS_DIR),
                folder,
            });
        }
        roots
    }

    pub(crate) fn current() -> Self {
        let configured = std::env::var_os("AIOLM_HOME").filter(|value| !value.is_empty());
        Self {
            project: None,
            aiolm: crate::home::resolve_aiolm_home().map_err(|message| {
                if configured.is_some_and(|path| !Path::new(&path).is_absolute()) {
                    AppError::validation(message)
                } else {
                    AppError::unavailable(message)
                }
            }),
            agents: std::env::home_dir()
                .filter(|home| home.is_absolute())
                .map(|home| home.join(".agents"))
                .ok_or_else(|| {
                    AppError::unavailable(
                        "The home folder could not be determined, so ~/.agents was not read.",
                    )
                }),
        }
    }

    /// The folder whose `skills` the source offers; for a personal source it
    /// also holds the `AGENTS.md`.
    fn get(&self, source: Source) -> Result<&Path, AppError> {
        let root = match source {
            Source::Aiolm => &self.aiolm,
            Source::Agents => &self.agents,
            Source::Project => {
                return self
                    .project
                    .as_ref()
                    .map(|project| project.agents.as_path())
                    .ok_or_else(|| {
                        AppError::not_found("This conversation has no project instructions.")
                    })
            }
        };
        root.as_deref().map_err(Clone::clone)
    }
}

/// Selected instructions and all skills the chat starts with. Missing roots
/// and files are normal and produce no warning; unusable roots and selected
/// instruction files are named in `warnings`, unusable skill folders and files
/// in `skill_warnings`, and all of them are left out. Roots are always
/// resolved for skills, even when their instructions are not selected. A
/// project the user lets supply instructions always supplies them; the
/// personal selection does not apply to it.
pub(crate) fn load(roots: &Roots, instruction_sources: &[Source]) -> ChatPersonalization {
    let mut warnings = Vec::new();
    let mut instructions = Vec::new();
    // Shared instructions first, then AioLM's own, so AioLM's can refine them.
    for source in [Source::Agents, Source::Aiolm] {
        let root = match roots.get(source) {
            Ok(root) => root,
            Err(error) => {
                warnings.push(error.to_string());
                continue;
            }
        };
        if !instruction_sources.contains(&source) {
            continue;
        }
        match read_instructions(root, source) {
            Ok(file) => instructions.push(file),
            Err(error) => warnings.push(error.to_string()),
        }
    }
    // The project's are the most specific, so they come last.
    if let Some(project) = &roots.project {
        match read_project_instructions(&project.folder) {
            Ok(Some(file)) => instructions.push(file),
            Ok(None) => {}
            Err(error) => warnings.push(error.to_string()),
        }
    }
    let mut skill_warnings = Vec::new();
    let skills = catalog(roots, Some(&mut skill_warnings))
        .into_iter()
        .map(|entry| entry.skill)
        .collect();
    ChatPersonalization {
        instructions,
        skills,
        warnings,
        skill_warnings,
    }
}

pub(crate) fn read_agents(
    roots: &Roots,
    source: Source,
) -> Result<AgentInstructionsFile, AppError> {
    personal(source)?;
    read_instructions(roots.get(source)?, source)
}

/// Settings edit only the personal instruction files; a project's own are
/// the project's to change.
fn personal(source: Source) -> Result<(), AppError> {
    if source == Source::Project {
        return Err(AppError::validation(
            "Project instructions are edited in the project folder.",
        ));
    }
    Ok(())
}

/// Replaces the chosen root's `AGENTS.md` with `content`, but only while the
/// file still has `expected_revision` (`None`: it must still be missing), so
/// an edit made outside AioLM is never overwritten. A missing root and file
/// are created here and nowhere else. When `AGENTS.md` is a link, the file it
/// points to is replaced and the link is kept.
pub(crate) fn save_agents(
    roots: &Roots,
    source: Source,
    content: &str,
    expected_revision: Option<&str>,
) -> Result<AgentInstructionsFile, AppError> {
    personal(source)?;
    let root = roots.get(source)?;
    let path = root.join(AGENTS_FILE);
    let _guard = SAVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let target = write_target(&path)?;
    let current = match read_bounded(&target) {
        Ok(bytes) => Some(bytes),
        Err(error) if error.kind() == ErrorKind::NotFound => None,
        Err(error) => return Err(file_error(&path, error)),
    };
    let current_revision = current.as_deref().map(revision);
    if current_revision.as_deref() != expected_revision {
        return Err(AppError::busy(format!(
            "Save conflict: {} changed after it was opened. Your draft was not saved; reload the file before saving again.",
            path.display()
        )));
    }
    // A byte-order mark already on disk stays there; the editor never sees it.
    let mut bytes = Vec::with_capacity(BOM.len() + content.len());
    if current
        .as_deref()
        .is_some_and(|bytes| bytes.starts_with(BOM))
    {
        bytes.extend_from_slice(BOM);
    }
    bytes.extend_from_slice(content.as_bytes());
    // The limit applies to what lands on disk, so the saved file can always
    // be read back.
    if bytes.len() > MAX_FILE_BYTES {
        return Err(AppError::validation(format!(
            "{} cannot be saved: it would be larger than {} KiB.",
            path.display(),
            MAX_FILE_BYTES / 1024
        )));
    }
    replace_file(&target, &bytes).map_err(|error| {
        AppError::new(
            file_error_kind(&error),
            format!("{} could not be saved: {error}", path.display()),
        )
    })?;
    Ok(AgentInstructionsFile {
        source,
        path: path.display().to_string(),
        exists: true,
        content: content.to_string(),
        revision: Some(revision(&bytes)),
    })
}

/// The full `SKILL.md` of a skill in the current catalog. Ids that are not in
/// the catalog, including any that try to name a path, are refused.
pub(crate) fn read_skill(roots: &Roots, id: &str) -> Result<SkillContent, AppError> {
    let (skill, content, folder) = resolve_skill(roots, id)?;
    let bundled = bundled::summary(&folder);
    Ok(SkillContent {
        skill,
        content,
        bundled,
    })
}

/// A file or folder inside a catalog skill's folder, given as a relative
/// path: a folder is listed, a file is read as numbered text lines. Nothing
/// outside the skill's own folder can be named, by `..` or through a link.
pub(crate) fn read_bundled_file(
    roots: &Roots,
    id: &str,
    path: &str,
    offset: Option<u64>,
    limit: Option<u64>,
) -> Result<String, AppError> {
    let (_, _, folder) = resolve_skill(roots, id)?;
    bundled::read(&folder, path, offset, limit)
}

fn resolve_skill(roots: &Roots, id: &str) -> Result<(ChatSkill, String, PathBuf), AppError> {
    let unknown = || AppError::not_found(format!("The skill {id} is not available."));
    let invalid = || AppError::validation(format!("The skill {id} is not available."));
    let (source, folder) = id.split_once(':').ok_or_else(invalid)?;
    let source = Source::parse(source).ok_or_else(invalid)?;
    if folder.is_empty() || !is_safe_id(id) {
        return Err(invalid());
    }
    let folders = SOURCE_ORDER.map(|source| {
        roots
            .get(source)
            .map(|root| skill_folders(root, None))
            .unwrap_or_default()
    });
    // With no more folders than offered skills the cap cannot leave this
    // skill out, so only the folders that decide its place are read.
    if folders.iter().map(Vec::len).sum::<usize>() <= MAX_SKILLS {
        return listed_skill(source, id, &folders).ok_or_else(unknown);
    }
    let entry = catalog(roots, None)
        .into_iter()
        .find(|entry| entry.skill.id == id)
        .ok_or_else(unknown)?;
    let content = read_skill_file(&entry.folder)?;
    Ok((entry.skill, content, entry.folder))
}

/// The project folder's `AGENTS.md`, or its `CLAUDE.md` when it has no
/// `AGENTS.md`; `None` when it has neither.
fn read_project_instructions(folder: &Path) -> Result<Option<AgentInstructionsFile>, AppError> {
    for name in [AGENTS_FILE, CLAUDE_FILE] {
        let file = read_instructions_file(&folder.join(name), Source::Project)?;
        if file.exists {
            return Ok(Some(file));
        }
    }
    Ok(None)
}

fn read_instructions(root: &Path, source: Source) -> Result<AgentInstructionsFile, AppError> {
    read_instructions_file(&root.join(AGENTS_FILE), source)
}

fn read_instructions_file(path: &Path, source: Source) -> Result<AgentInstructionsFile, AppError> {
    let display = path.display().to_string();
    let bytes = match read_bounded(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Ok(AgentInstructionsFile {
                source,
                path: display,
                exists: false,
                content: String::new(),
                revision: None,
            });
        }
        Err(error) => return Err(file_error(path, error)),
    };
    let file_digest = Sha256::digest(&bytes);
    let content = decode(path, bytes)?;
    Ok(AgentInstructionsFile {
        source,
        path: display,
        exists: true,
        content,
        revision: Some(format!("{file_digest:x}")),
    })
}

#[cfg(test)]
mod tests;
