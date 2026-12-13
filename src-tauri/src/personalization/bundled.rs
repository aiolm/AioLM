//! The files a skill ships beside its `SKILL.md`: guides, references,
//! templates. The model may list and read them, read-only and only inside
//! the skill's own folder, so a skill that points at them works in any chat.
use crate::chat_tools::files::read_file;
use crate::error::AppError;
use std::fs;
use std::path::{Component, Path, PathBuf};

use super::SKILL_FILE;

/// Lines in a folder listing before the rest is summarised.
const MAX_LISTED: usize = 300;
/// Top-level entries shown with a skill before the rest is summarised.
const MAX_SUMMARY: usize = 40;
/// Entries visited when counting or listing, so a huge folder stays cheap.
const MAX_VISITED: usize = 20_000;

/// Hidden entries and installed dependencies are not part of what a skill says.
fn skipped(name: &str) -> bool {
    name.starts_with('.') || name == "node_modules" || name == "__pycache__"
}

/// The skill folder with links resolved, which every path must stay inside.
fn root(folder: &Path) -> Result<PathBuf, AppError> {
    let root = fs::canonicalize(folder)
        .map_err(|error| AppError::io("cannot open the skill folder", &error))?;
    if !root.is_dir() {
        return Err(AppError::validation("the skill folder is not a folder"));
    }
    Ok(root)
}

/// Sorted entries of one folder that are part of the skill.
fn entries(folder: &Path) -> Vec<(String, PathBuf, bool)> {
    let Ok(read) = fs::read_dir(folder) else {
        return Vec::new();
    };
    let mut entries: Vec<_> = read
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().to_str()?.to_owned();
            if skipped(&name) {
                return None;
            }
            let path = entry.path();
            Some((name, path.clone(), path.is_dir()))
        })
        .collect();
    entries.sort_by(|left, right| left.0.cmp(&right.0));
    entries
}

fn count_files(folder: &Path, budget: &mut usize) -> usize {
    let mut count = 0;
    for (_, path, is_dir) in entries(folder) {
        if *budget == 0 {
            break;
        }
        *budget -= 1;
        count += if is_dir {
            count_files(&path, budget)
        } else {
            1
        };
    }
    count
}

/// One line per top-level entry besides `SKILL.md`: `guides/ (194 files)` or
/// `template.html`. Empty when the skill is only its instructions.
pub(super) fn summary(folder: &Path) -> Vec<String> {
    let Ok(root) = root(folder) else {
        return Vec::new();
    };
    let mut budget = MAX_VISITED;
    let all: Vec<String> = entries(&root)
        .into_iter()
        .filter(|(name, _, _)| name != SKILL_FILE)
        .map(|(name, path, is_dir)| {
            if is_dir {
                let files = count_files(&path, &mut budget);
                format!(
                    "{name}/ ({files} file{})",
                    if files == 1 { "" } else { "s" }
                )
            } else {
                name
            }
        })
        .collect();
    clip(all, MAX_SUMMARY)
}

fn clip(mut lines: Vec<String>, limit: usize) -> Vec<String> {
    if lines.len() > limit {
        let more = lines.len() - limit;
        lines.truncate(limit);
        lines.push(format!("… and {more} more"));
    }
    lines
}

/// A relative path made only of plain names; `..`, roots and drive prefixes
/// are refused before anything is touched.
fn relative(path: &str) -> Result<PathBuf, AppError> {
    let trimmed = path.trim().trim_start_matches("./");
    let candidate = Path::new(trimmed);
    let mut clean = PathBuf::new();
    for component in candidate.components() {
        match component {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            _ => {
                return Err(AppError::validation(
                    "give a path inside the skill folder, such as guides/intro.md",
                ))
            }
        }
    }
    Ok(clean)
}

fn listing(root: &Path, folder: &Path) -> String {
    fn walk(root: &Path, folder: &Path, lines: &mut Vec<String>, budget: &mut usize) {
        for (_, path, is_dir) in entries(folder) {
            if *budget == 0 {
                return;
            }
            *budget -= 1;
            let shown = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            if is_dir {
                lines.push(format!("{shown}/"));
                walk(root, &path, lines, budget);
            } else {
                lines.push(shown);
            }
        }
    }
    let mut lines = Vec::new();
    let mut budget = MAX_VISITED;
    walk(root, folder, &mut lines, &mut budget);
    if lines.is_empty() {
        return "(empty folder)\n".to_owned();
    }
    let mut text = clip(lines, MAX_LISTED).join("\n");
    text.push('\n');
    text
}

/// List a folder of the skill, or read one of its files as numbered lines.
/// An empty path lists the whole skill.
pub(super) fn read(
    folder: &Path,
    path: &str,
    offset: Option<u64>,
    limit: Option<u64>,
) -> Result<String, AppError> {
    let root = root(folder)?;
    let target = root.join(relative(path)?);
    let resolved = fs::canonicalize(&target).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            AppError::not_found(format!(
                "{path} is not in the skill folder; read the skill without a path to see its files"
            ))
        } else {
            AppError::io("cannot open the skill file", &error)
        }
    })?;
    if !resolved.starts_with(&root) {
        return Err(AppError::validation(
            "that path leads outside the skill folder",
        ));
    }
    if resolved.is_dir() {
        Ok(listing(&root, &resolved))
    } else {
        read_file(&resolved, offset, limit)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn skill() -> PathBuf {
        let base = std::env::temp_dir().join(format!("aiolm-skill-files-{}", uuid::Uuid::new_v4()));
        let folder = base.join("demo");
        fs::create_dir_all(folder.join("guides/css")).unwrap();
        fs::create_dir_all(folder.join("node_modules/dep")).unwrap();
        fs::write(
            folder.join(SKILL_FILE),
            "---\nname: demo\n---\nRead guides/css/grid.md",
        )
        .unwrap();
        fs::write(folder.join("guides/css/grid.md"), "# Grid\nline two\n").unwrap();
        fs::write(folder.join("guides/index.md"), "index").unwrap();
        fs::write(folder.join("template.html"), "<p>").unwrap();
        fs::write(folder.join(".hidden"), "x").unwrap();
        fs::write(folder.join("node_modules/dep/a.js"), "x").unwrap();
        fs::write(base.join("secret.txt"), "outside").unwrap();
        folder
    }

    fn cleanup(folder: &Path) {
        fs::remove_dir_all(folder.parent().unwrap()).unwrap();
    }

    #[test]
    fn the_summary_counts_each_top_level_folder_and_skips_hidden_and_installed_files() {
        let folder = skill();
        assert_eq!(summary(&folder), vec!["guides/ (2 files)", "template.html"]);
        cleanup(&folder);
    }

    #[test]
    fn a_folder_is_listed_and_a_file_is_read_as_numbered_lines() {
        let folder = skill();
        assert_eq!(
            read(&folder, "", None, None).unwrap(),
            "SKILL.md\nguides/\nguides/css/\nguides/css/grid.md\nguides/index.md\ntemplate.html\n"
        );
        assert_eq!(
            read(&folder, "guides/css", None, None).unwrap(),
            "guides/css/grid.md\n"
        );
        assert_eq!(
            read(&folder, "./guides/css/grid.md", None, None).unwrap(),
            "     1\t# Grid\n     2\tline two\n"
        );
        assert_eq!(
            read(&folder, "guides/css/grid.md", Some(2), Some(1)).unwrap(),
            "     2\tline two\n"
        );
        #[cfg(windows)]
        assert_eq!(
            read(&folder, "guides\\css", None, None).unwrap(),
            "guides/css/grid.md\n"
        );
        cleanup(&folder);
    }

    #[test]
    fn nothing_outside_the_skill_folder_can_be_named() {
        let folder = skill();
        let outside = folder.parent().unwrap().join("secret.txt");
        for path in [
            "../secret.txt",
            "guides/../../secret.txt",
            outside.to_str().unwrap(),
        ] {
            let error = read(&folder, path, None, None).unwrap_err();
            assert!(
                matches!(error.kind, crate::error::ErrorKind::Validation),
                "{path}: {error:?}"
            );
        }
        assert!(matches!(
            read(&folder, "missing.md", None, None).unwrap_err().kind,
            crate::error::ErrorKind::NotFound
        ));
        cleanup(&folder);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_out_of_the_skill_folder_is_refused() {
        let folder = skill();
        std::os::unix::fs::symlink(
            folder.parent().unwrap().join("secret.txt"),
            folder.join("leak.md"),
        )
        .unwrap();
        assert!(read(&folder, "leak.md", None, None).is_err());
        cleanup(&folder);
    }
}
