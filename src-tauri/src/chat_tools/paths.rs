//! Where a tool's path really points, and whether that is inside the work folder.
//!
//! A target may not exist yet (a file about to be written), so the deepest
//! existing ancestor is resolved and the rest appended. Resolving follows
//! symbolic links and junctions, so a link that leads out of the folder is
//! judged by where it leads, never by where it sits.
use crate::error::AppError;
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedPath {
    /// The resolved target, for display and for the operation itself.
    pub(crate) path: PathBuf,
    /// Whether the target lies inside the work folder.
    pub(crate) inside: bool,
}

/// Resolve `raw` against `root` (the work folder, already canonical).
pub(crate) fn resolve(
    root: &Path,
    raw: &str,
    home: Option<&Path>,
) -> Result<ResolvedPath, AppError> {
    let trimmed = raw.trim();
    if trimmed.contains('\0') {
        return Err(AppError::validation("path contains a NUL character"));
    }
    let requested = if trimmed.is_empty() || trimmed == "." {
        root.to_path_buf()
    } else if trimmed == "~" {
        home.ok_or_else(|| AppError::not_found("home folder is not available"))?
            .to_path_buf()
    } else if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        home.ok_or_else(|| AppError::not_found("home folder is not available"))?
            .join(rest)
    } else {
        let path = PathBuf::from(trimmed);
        if path.is_absolute() {
            path
        } else {
            root.join(path)
        }
    };
    let path = resolve_existing_prefix(&lexically_normal(&requested)?)?;
    let inside = path.starts_with(root);
    Ok(ResolvedPath { path, inside })
}

/// Removes `.` and folds `..` without touching the file system; a `..` that
/// would climb above the root of the path is refused.
fn lexically_normal(path: &Path) -> Result<PathBuf, AppError> {
    let mut normal = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !normal.pop() || normal.as_os_str().is_empty() {
                    return Err(AppError::validation("path climbs above its root"));
                }
            }
            other => normal.push(other.as_os_str()),
        }
    }
    Ok(normal)
}

/// Canonicalizes the deepest ancestor that exists and appends the rest.
pub(crate) fn resolve_existing_prefix(path: &Path) -> Result<PathBuf, AppError> {
    let mut existing = path.to_path_buf();
    let mut missing = Vec::new();
    loop {
        match existing.canonicalize() {
            Ok(canonical) => {
                let mut resolved = canonical;
                for part in missing.iter().rev() {
                    resolved.push(part);
                }
                return Ok(resolved);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let Some(name) = existing.file_name().map(ToOwned::to_owned) else {
                    return Err(AppError::io("cannot resolve the path", &error));
                };
                missing.push(name);
                if !existing.pop() {
                    return Err(AppError::io("cannot resolve the path", &error));
                }
            }
            Err(error) => return Err(AppError::io("cannot resolve the path", &error)),
        }
    }
}

/// The path as people read it: without the `\\?\` prefix `canonicalize`
/// adds on Windows.
pub(crate) fn display(path: &Path) -> String {
    let text = path.display().to_string();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("aiolm-chat-paths-{name}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        root.canonicalize().unwrap()
    }

    #[test]
    fn relative_and_missing_paths_resolve_inside_the_folder() {
        let root = scratch("inside");
        std::fs::create_dir(root.join("src")).unwrap();
        let existing = resolve(&root, "src", None).unwrap();
        assert_eq!(
            existing,
            ResolvedPath {
                path: root.join("src"),
                inside: true
            }
        );
        let missing = resolve(&root, "src/new/deep.txt", None).unwrap();
        assert_eq!(missing.path, root.join("src").join("new").join("deep.txt"));
        assert!(missing.inside);
        assert_eq!(resolve(&root, ".", None).unwrap().path, root);
        assert_eq!(resolve(&root, "", None).unwrap().path, root);
        assert!(resolve(&root, "./src/../src/a.txt", None).unwrap().inside);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn climbing_out_or_naming_another_folder_is_outside() {
        let root = scratch("outside");
        let sibling = root.parent().unwrap().join(format!(
            "{}-other",
            root.file_name().unwrap().to_string_lossy()
        ));
        let climbed = resolve(&root, "../escape.txt", None).unwrap();
        assert!(!climbed.inside);
        assert!(
            !resolve(&root, &sibling.display().to_string(), None)
                .unwrap()
                .inside
        );
        let home = root.join("home");
        let tilde = resolve(&root, "~/notes.md", Some(&home)).unwrap();
        assert!(tilde.inside, "a home inside the folder stays inside");
        assert!(
            !resolve(&root, "~/x", Some(root.parent().unwrap()))
                .unwrap()
                .inside
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_folder_name_that_only_shares_a_prefix_is_outside() {
        let root = scratch("prefix");
        let lookalike = PathBuf::from(format!("{}-evil", root.display()));
        std::fs::create_dir_all(&lookalike).unwrap();
        assert!(
            !resolve(&root, &lookalike.join("a.txt").display().to_string(), None)
                .unwrap()
                .inside
        );
        std::fs::remove_dir_all(root).unwrap();
        std::fs::remove_dir_all(lookalike).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_link_that_leads_out_of_the_folder_is_outside() {
        let root = scratch("link");
        let target = scratch("link-target");
        std::os::unix::fs::symlink(&target, root.join("out")).unwrap();
        let through = resolve(&root, "out/secret.txt", None).unwrap();
        assert!(!through.inside);
        assert_eq!(through.path, target.join("secret.txt"));
        std::fs::remove_dir_all(root).unwrap();
        std::fs::remove_dir_all(target).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn a_junction_that_leads_out_of_the_folder_is_outside() {
        let root = scratch("junction");
        let target = scratch("junction-target");
        let link = root.join("out");
        let created = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(display(&target))
            .output()
            .unwrap();
        assert!(created.status.success(), "mklink failed: {created:?}");
        let through = resolve(&root, "out\\secret.txt", None).unwrap();
        assert!(!through.inside);
        assert_eq!(through.path, target.join("secret.txt"));
        std::fs::remove_dir(&link).unwrap();
        std::fs::remove_dir_all(root).unwrap();
        std::fs::remove_dir_all(target).unwrap();
    }

    #[test]
    fn display_drops_the_verbatim_prefix() {
        assert_eq!(display(Path::new(r"\\?\C:\work\a.txt")), r"C:\work\a.txt");
        assert_eq!(
            display(Path::new(r"\\?\UNC\server\share\a")),
            r"\\server\share\a"
        );
        assert_eq!(display(Path::new("/tmp/a")), "/tmp/a");
    }
}
