//! The skill catalog: skill folders in both roots, their `SKILL.md` files and
//! the ids the chat uses to ask for one.

use super::files::{decode, file_error, read_bounded};
use super::front_matter::metadata;
use super::{
    ChatSkill, Roots, Source, MAX_ID_UTF16, MAX_SKILLS, MAX_SKILL_DIRECTORIES, SKILLS_DIR,
    SKILL_FILE,
};
use crate::error::AppError;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

pub(super) struct CatalogEntry {
    pub(super) skill: ChatSkill,
    pub(super) folder: PathBuf,
}

/// The skills offered to the chat, sorted by name. A skill in AioLM's root
/// replaces a shared skill of the same name. Body reads omit diagnostics,
/// but still validate every candidate that determines the catalog.
pub(super) fn catalog(roots: &Roots, mut warnings: Option<&mut Vec<String>>) -> Vec<CatalogEntry> {
    let mut by_name = BTreeMap::new();
    for source in [Source::Agents, Source::Aiolm] {
        let Ok(root) = roots.get(source) else {
            // `load` has already reported the missing root.
            continue;
        };
        let mut seen = BTreeMap::new();
        for (folder_name, folder) in skill_folders(root, warnings.as_deref_mut()) {
            let skill = match read_entry(source, &folder_name, &folder) {
                Ok((skill, _)) => skill,
                Err(error) => {
                    if let Some(warnings) = &mut warnings {
                        warnings.push(format!("Skill skipped: {error}"));
                    }
                    continue;
                }
            };
            let name = skill.name.clone();
            if let Some(first) = seen.get(&name) {
                if let Some(warnings) = &mut warnings {
                    warnings.push(format!(
                        "Skill skipped: {} uses the name \"{name}\" already used by the {first} folder.",
                        skill.path
                    ));
                }
                continue;
            }
            seen.insert(name.clone(), folder_name.clone());
            by_name.insert(name, CatalogEntry { skill, folder });
        }
    }
    let mut entries = by_name.into_values().collect::<Vec<_>>();
    if entries.len() > MAX_SKILLS {
        let left_out = entries.split_off(MAX_SKILLS);
        if let Some(warnings) = &mut warnings {
            let left_out = left_out
                .into_iter()
                .map(|entry| entry.skill.name)
                .collect::<Vec<_>>();
            warnings.push(format!(
                "Only the first {MAX_SKILLS} skills by name are offered; {} more were left out: {}.",
                left_out.len(),
                left_out.join(", ")
            ));
        }
    }
    entries
}

/// The catalog entry for one skill folder and the `SKILL.md` text it was
/// read from.
fn read_entry(
    source: Source,
    folder_name: &str,
    folder: &Path,
) -> Result<(ChatSkill, String), String> {
    let display = folder.join(SKILL_FILE);
    let text = read_skill_file(folder)?;
    let (name, description) =
        metadata(&text).map_err(|error| format!("{}: {error}", display.display()))?;
    let skill = ChatSkill {
        id: skill_id(source, folder_name),
        name,
        description,
        source,
        path: display.display().to_string(),
    };
    Ok((skill, text))
}

/// The catalog skill `id` and its `SKILL.md` text, from the skill folders of
/// both roots (`[agents, aiolm]`) when they number no more than
/// `MAX_SKILLS`. Besides the skill's own folder, only the folders that could
/// take its name are read: earlier folders of its root, which keep a name
/// they share with it, and, for a shared skill, AioLM's folders, which
/// replace it by name.
pub(super) fn listed_skill(
    source: Source,
    id: &str,
    [agents, aiolm]: &[Vec<(String, PathBuf)>; 2],
) -> Option<(ChatSkill, String, PathBuf)> {
    let own = match source {
        Source::Agents => agents,
        Source::Aiolm => aiolm,
    };
    let position = own
        .iter()
        .position(|(folder_name, _)| skill_id(source, folder_name) == id)?;
    let (folder_name, folder) = &own[position];
    let (skill, text) = read_entry(source, folder_name, folder).ok()?;
    let replacing: &[(String, PathBuf)] = match source {
        Source::Agents => aiolm,
        Source::Aiolm => &[],
    };
    let takes_name = |(_, folder): &(String, PathBuf)| {
        read_skill_file(folder)
            .is_ok_and(|text| metadata(&text).is_ok_and(|(name, _)| name == skill.name))
    };
    let taken = own[..position].iter().chain(replacing).any(takes_name);
    (!taken).then_some((skill, text, folder.clone()))
}

/// Direct subfolders of `<root>/skills`, sorted by name. Linked folders are
/// included; hidden folders and plain files are not skills.
pub(super) fn skill_folders(
    root: &Path,
    mut warnings: Option<&mut Vec<String>>,
) -> Vec<(String, PathBuf)> {
    let dir = root.join(SKILLS_DIR);
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Vec::new(),
        Err(error) => {
            if let Some(warnings) = &mut warnings {
                warnings.push(format!("Skills skipped: {}", file_error(&dir, error)));
            }
            return Vec::new();
        }
    };
    let mut folders = Vec::new();
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                if let Some(warnings) = &mut warnings {
                    warnings.push(format!("Skills skipped: {}", file_error(&dir, error)));
                }
                continue;
            }
        };
        let is_folder = entry
            .file_type()
            .is_ok_and(|kind| kind.is_dir() || kind.is_symlink());
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            if is_folder {
                if let Some(warnings) = &mut warnings {
                    warnings.push(format!(
                        "Skill skipped: {} has a name that is not valid Unicode.",
                        entry.path().display()
                    ));
                }
            }
            continue;
        };
        if is_folder && !name.starts_with('.') {
            folders.push((name, entry.path()));
        }
    }
    folders.sort();
    if folders.len() > MAX_SKILL_DIRECTORIES {
        let left_out = folders.split_off(MAX_SKILL_DIRECTORIES);
        if let Some(warnings) = &mut warnings {
            warnings.push(format!(
            "Only the first {MAX_SKILL_DIRECTORIES} skill folders in {} were read; {} more were left out: {}.",
            dir.display(),
            left_out.len(),
            left_out
                .iter()
                .map(|(name, _)| name.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ));
        }
    }
    folders
}

/// Reads `SKILL.md` of one skill folder. The folder may be a link; the file
/// must resolve inside the folder it belongs to, so a linked `SKILL.md`
/// cannot pull in a file from elsewhere.
pub(super) fn read_skill_file(folder: &Path) -> Result<String, AppError> {
    let display = folder.join(SKILL_FILE);
    let resolved_folder = fs::canonicalize(folder).map_err(|error| file_error(folder, error))?;
    if !resolved_folder.is_dir() {
        return Err(AppError::validation(format!(
            "{} is not a folder.",
            folder.display()
        )));
    }
    let file = fs::canonicalize(resolved_folder.join(SKILL_FILE))
        .map_err(|error| file_error(&display, error))?;
    if !file.starts_with(&resolved_folder) {
        return Err(AppError::validation(format!(
            "{} points outside its skill folder.",
            display.display()
        )));
    }
    let bytes = read_bounded(&file).map_err(|error| file_error(&display, error))?;
    decode(&display, bytes)
}

/// `<source>:<folder>` when that is a safe id, otherwise `<source>:#` and the
/// SHA-256 of the folder name. Folder names starting with `#` are always
/// hashed, so a folder cannot take the id of another folder's hash.
pub(super) fn skill_id(source: Source, folder: &str) -> String {
    let plain = format!("{}:{folder}", source.as_str());
    if !folder.starts_with('#') && is_safe_id(&plain) {
        plain
    } else {
        format!(
            "{}:#{:x}",
            source.as_str(),
            Sha256::digest(folder.as_bytes())
        )
    }
}

/// The chat's own check on ids (`isSafeSkillId`): at most 200 UTF-16 units,
/// no path separators, control characters, or `..`.
pub(super) fn is_safe_id(id: &str) -> bool {
    let length = id.encode_utf16().count();
    (1..=MAX_ID_UTF16).contains(&length)
        && !id.contains(['/', '\\'])
        && !id.contains(char::is_control)
        && !id.contains("..")
}
