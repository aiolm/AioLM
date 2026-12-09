//! Typed `@path` attachments from the chat composer.
//!
//! Completion lists every folder and file of one directory level (names
//! only), so nothing that exists is missing from the list; an unreadable
//! folder is just an empty list. Whether a file can be attached is decided
//! when it is chosen, with an error that names it. Typing a path is not a
//! native selection, so attaching one asks for native approval first: known
//! document types remember it like project document bindings, while media
//! and other text files ask each time. The existing readers then apply their
//! usual type and size checks.
use super::{
    clear_attachment_selection, document_extension, grant_canonical_attachment, grants,
    persist_selected_document, resolve_attachment_selection, AttachmentSelection,
};
use crate::error::{AppError, ErrorKind};
use crate::state::AppState;
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::State;

/// Entries returned for one directory; the composer shows fewer.
const MAX_LISTED_ENTRIES: usize = 2_000;
/// Directory entries inspected before giving up on very large folders.
const MAX_SCANNED_ENTRIES: usize = 5_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct AttachmentDirectoryEntry {
    name: String,
    directory: bool,
}

/// Accepts absolute paths and `~`-relative paths; anything else has no base folder.
fn expand_typed_path(raw: &str, home: Option<PathBuf>) -> Option<PathBuf> {
    let trimmed = raw.trim();
    let path = if trimmed == "~" {
        home?
    } else if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        home?.join(rest)
    } else {
        PathBuf::from(trimmed)
    };
    path.is_absolute().then_some(path)
}

fn list_directory(directory: &Path) -> Vec<AttachmentDirectoryEntry> {
    let Ok(entries) = fs::read_dir(directory) else {
        return Vec::new();
    };
    let mut listed: Vec<AttachmentDirectoryEntry> = entries
        .take(MAX_SCANNED_ENTRIES)
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let file_type = entry.file_type().ok()?;
            // Links are listed as whatever they point to.
            let directory = if file_type.is_symlink() {
                fs::metadata(entry.path()).ok()?.is_dir()
            } else {
                file_type.is_dir()
            };
            Some(AttachmentDirectoryEntry { name, directory })
        })
        .collect();
    listed.sort_by(|left, right| {
        right
            .directory
            .cmp(&left.directory)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });
    listed.truncate(MAX_LISTED_ENTRIES);
    listed
}

#[tauri::command]
pub(crate) async fn list_attachment_directory(
    path: String,
) -> Result<Vec<AttachmentDirectoryEntry>, AppError> {
    let Some(directory) = expand_typed_path(&path, std::env::home_dir()) else {
        return Ok(Vec::new());
    };
    tokio::task::spawn_blocking(move || list_directory(&directory))
        .await
        .map_err(|error| AppError::internal(format!("directory listing task failed: {error}")))
}

fn resolve_typed_file(raw: &str) -> Result<(PathBuf, AttachmentSelection), AppError> {
    let requested = expand_typed_path(raw, std::env::home_dir()).ok_or_else(|| {
        AppError::validation("type an absolute path or a path that starts with ~")
    })?;
    let (canonical, selection) = resolve_attachment_selection(&requested)?;
    let metadata = fs::metadata(&canonical)
        .map_err(|error| AppError::io("cannot inspect attachment", &error))?;
    if !metadata.is_file() {
        return Err(AppError::validation("attachment path is not a file"));
    }
    Ok((canonical, selection))
}

/// Grants a typed path to the attachment readers once the user approves it
/// natively. Returns `None` when the user declines, like a cancelled picker.
#[tauri::command]
pub(crate) async fn select_typed_attachment(
    state: State<'_, AppState>,
    path: String,
) -> Result<Option<String>, AppError> {
    select_typed_attachment_with(&state, &path, |canonical| async move {
        let description = format!("Attach this file to the chat?\n\n{}", canonical.display());
        crate::native_confirm::confirm("Attach file", &description).await
    })
    .await
}

async fn select_typed_attachment_with<F, Fut>(
    state: &AppState,
    raw: &str,
    confirm: F,
) -> Result<Option<String>, AppError>
where
    F: FnOnce(PathBuf) -> Fut,
    Fut: std::future::Future<Output = Result<bool, String>>,
{
    clear_attachment_selection(state)?;
    let owned = raw.to_owned();
    let (canonical, selection) = tokio::task::spawn_blocking(move || resolve_typed_file(&owned))
        .await
        .map_err(|error| AppError::internal(format!("attachment path task failed: {error}")))??;
    let approved = match selection {
        // The persistent grant store holds known document types only.
        AttachmentSelection::Document if document_extension(&canonical) => {
            grants::document_grants()?
                .authorize(&canonical, || confirm(canonical.clone()))
                .await
                .map(|()| true)
                .or_else(|error| match error.kind {
                    ErrorKind::Denied => Ok(false),
                    _ => Err(error),
                })?
        }
        AttachmentSelection::Document | AttachmentSelection::Media => confirm(canonical.clone())
            .await
            .map_err(AppError::unavailable)?,
    };
    if !approved {
        return Ok(None);
    }
    // The file can change while the dialog is open.
    let again = canonical.to_string_lossy().into_owned();
    let (current, selection) = tokio::task::spawn_blocking(move || resolve_typed_file(&again))
        .await
        .map_err(|error| AppError::internal(format!("attachment path task failed: {error}")))??;
    if current != canonical {
        return Err(AppError::validation(
            "attachment path changed while awaiting approval",
        ));
    }
    let selected = grant_canonical_attachment(state, canonical, selection)?;
    persist_selected_document(Some(selected))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let root = std::env::temp_dir()
                .join(format!("aiolm-typed-attachment-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&root).expect("create typed attachment test directory");
            Self(root)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn typed_paths_must_be_absolute_or_start_at_home() {
        let home = std::env::temp_dir().join("synthetic-home");
        assert_eq!(
            expand_typed_path("~", Some(home.clone())),
            Some(home.clone())
        );
        assert_eq!(
            expand_typed_path("~/notes/a.md", Some(home.clone())),
            Some(home.join("notes/a.md"))
        );
        assert_eq!(
            expand_typed_path("~\\notes", Some(home.clone())),
            Some(home.join("notes"))
        );
        assert_eq!(expand_typed_path("~/notes", None), None);
        assert_eq!(expand_typed_path("notes/a.md", Some(home.clone())), None);
        assert_eq!(expand_typed_path("./a.md", Some(home.clone())), None);
        assert_eq!(expand_typed_path("~other/a.md", Some(home)), None);
        let absolute = std::env::temp_dir();
        assert_eq!(
            expand_typed_path(&format!("  {}  ", absolute.display()), None),
            Some(absolute)
        );
    }

    #[test]
    fn directory_listing_shows_every_entry_with_folders_first() {
        let root = TempDir::new();
        fs::create_dir(root.0.join("zeta")).unwrap();
        fs::create_dir(root.0.join(".hidden")).unwrap();
        for name in ["b.md", "A.png", "c.exe", "Readme", ".config.json"] {
            fs::write(root.0.join(name), b"x").unwrap();
        }
        let names: Vec<(String, bool)> = list_directory(&root.0)
            .into_iter()
            .map(|entry| (entry.name, entry.directory))
            .collect();
        assert_eq!(
            names,
            vec![
                (".hidden".into(), true),
                ("zeta".into(), true),
                (".config.json".into(), false),
                ("A.png".into(), false),
                ("b.md".into(), false),
                ("c.exe".into(), false),
                ("Readme".into(), false),
            ]
        );
        assert!(list_directory(&root.0.join("missing")).is_empty());
        assert!(list_directory(&root.0.join("b.md")).is_empty());
    }

    #[tokio::test]
    async fn typed_media_is_granted_only_after_approval() {
        let root = TempDir::new();
        let photo = root.0.join("photo.png");
        fs::write(&photo, b"png").unwrap();
        let canonical = photo.canonicalize().unwrap();
        let state = AppState::default();
        let raw = photo.to_string_lossy().into_owned();

        let declined = select_typed_attachment_with(&state, &raw, |_| async { Ok(false) })
            .await
            .expect("declined selection");
        assert_eq!(declined, None);
        assert!(state.selected_image.lock().unwrap().is_none());

        let approved = select_typed_attachment_with(&state, &raw, |asked| {
            let expected = canonical.clone();
            async move {
                assert_eq!(asked, expected);
                Ok(true)
            }
        })
        .await
        .expect("approved selection");
        assert_eq!(
            approved.as_deref(),
            Some(canonical.to_string_lossy().as_ref())
        );
        assert_eq!(
            state.selected_image.lock().unwrap().as_deref(),
            Some(canonical.as_path())
        );
        assert!(state.selected_document.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn typed_paths_reject_folders_unsupported_files_and_relative_input() {
        let root = TempDir::new();
        fs::write(root.0.join("tool.exe"), b"MZ\0\0synthetic program").unwrap();
        let state = AppState::default();
        let never = |_: PathBuf| -> std::future::Ready<Result<bool, String>> {
            panic!("no approval expected")
        };
        for raw in [
            root.0.join("tool.exe").to_string_lossy().into_owned(),
            root.0.join("missing.md").to_string_lossy().into_owned(),
            "relative/notes.md".to_string(),
        ] {
            assert!(select_typed_attachment_with(&state, &raw, never)
                .await
                .is_err());
        }
        fs::create_dir(root.0.join("folder.md")).unwrap();
        let folder = root.0.join("folder.md").to_string_lossy().into_owned();
        assert!(select_typed_attachment_with(&state, &folder, never)
            .await
            .is_err());
        let binary = root.0.join("tool.exe").to_string_lossy().into_owned();
        let error = select_typed_attachment_with(&state, &binary, never)
            .await
            .unwrap_err();
        assert!(
            error
                .message
                .contains("tool.exe is not an image, audio, video, or text document"),
            "{}",
            error.message
        );
    }

    #[tokio::test]
    async fn typed_text_files_without_a_known_extension_attach_as_documents() {
        let root = TempDir::new();
        let state = AppState::default();
        for (name, body) in [
            ("events.jsonl", "{\"a\":1}\n"),
            ("Makefile", "all:\n\techo synthetic\n"),
            (".gitignore", "target/\n"),
        ] {
            let path = root.0.join(name);
            fs::write(&path, body).unwrap();
            let canonical = path.canonicalize().unwrap();
            let raw = path.to_string_lossy().into_owned();
            // Not a known document type, so the approval is asked each time
            // and never written to the persistent grant store.
            let asked = std::cell::Cell::new(0);
            let selected = select_typed_attachment_with(&state, &raw, |_| {
                asked.set(asked.get() + 1);
                async { Ok(true) }
            })
            .await
            .expect("text file selection");
            assert_eq!(asked.get(), 1);
            assert_eq!(
                selected.as_deref(),
                Some(canonical.to_string_lossy().as_ref())
            );
            let chosen = state.selected_document.lock().unwrap().clone();
            let readable =
                super::super::ensure_selected_document_path(chosen.as_deref(), &path).unwrap();
            assert_eq!(
                super::super::read_document_path(readable).await.unwrap(),
                body
            );
        }
    }
}
