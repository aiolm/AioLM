//! Work folder, access mode and built-in tool IPC for the chat.
//!
//! A running call stops through `mcp_cancel_tool_call` with the same call id:
//! built-in tools share the MCP call registry and its shutdown sweep.
use crate::chat_tools::{self, access, access::AccessMode, checkpoints};
use crate::error::AppError;
use crate::web_tools;

async fn blocking_task<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, AppError> + Send + 'static,
) -> Result<T, AppError> {
    tokio::task::spawn_blocking(task)
        .await
        .map_err(|error| AppError::internal(format!("chat project task failed: {error}")))?
}

async fn confirm_raise(mode: AccessMode, folder: &str) -> Result<(), AppError> {
    let description = chat_tools::mode_raise_description(mode, folder);
    let approved = crate::native_confirm::confirm("Change chat tool access", &description)
        .await
        .map_err(AppError::unavailable)?;
    if approved {
        Ok(())
    } else {
        Err(AppError::denied("the access change was declined"))
    }
}

/// The projects the chat sidebar groups conversations by.
#[tauri::command]
pub(crate) async fn chat_projects() -> Result<Vec<access::ProjectInfo>, AppError> {
    let store = access::store()?;
    blocking_task(move || Ok(store.projects())).await
}

/// Add a project from a folder chosen in the native picker; `None` when the
/// picker is cancelled. A folder already added returns its project.
#[tauri::command]
pub(crate) async fn chat_project_add() -> Result<Option<access::ProjectInfo>, AppError> {
    let store = access::store()?;
    let Some(folder) = rfd::AsyncFileDialog::new()
        .set_title("Add a project folder")
        .pick_folder()
        .await
        .map(|handle| handle.path().to_path_buf())
    else {
        return Ok(None);
    };
    blocking_task(move || store.add_project(&folder).map(Some)).await
}

#[tauri::command]
pub(crate) async fn chat_project_rename(
    project_id: String,
    name: String,
) -> Result<access::ProjectInfo, AppError> {
    let store = access::store()?;
    blocking_task(move || store.rename_project(&project_id, &name)).await
}

/// The mode new conversations in the project start with. Raising it asks
/// natively first; `full` is never a default.
#[tauri::command]
pub(crate) async fn chat_project_set_default_mode(
    project_id: String,
    mode: AccessMode,
) -> Result<access::ProjectInfo, AppError> {
    let store = access::store()?;
    if store.raises_default(&project_id, mode)? {
        confirm_raise(mode, &store.project_path(&project_id)?).await?;
    }
    blocking_task(move || store.set_project_default_mode(&project_id, mode)).await
}

/// The default mode a project added from now on starts with.
#[tauri::command]
pub(crate) async fn chat_new_project_mode() -> Result<AccessMode, AppError> {
    let store = access::store()?;
    blocking_task(move || Ok(store.new_project_mode())).await
}

/// Set the default mode projects added from now on start with; projects
/// already added keep theirs. Raising it asks natively first; `full` is never
/// a default.
#[tauri::command]
pub(crate) async fn chat_set_new_project_mode(mode: AccessMode) -> Result<AccessMode, AppError> {
    let store = access::store()?;
    if store.raises_new_project_mode(mode)? {
        let approved = crate::native_confirm::confirm(
            "Change chat tool access",
            "Let projects you add from now on start their new conversations with work folder access?\n\nIn those conversations the model will write files and run commands in the project folder without asking. Commands can still change files outside the folder. Calls that name paths outside it will still ask.\n\nProjects you already added keep their own setting.",
        )
        .await
        .map_err(AppError::unavailable)?;
        if !approved {
            return Err(AppError::denied("the access change was declined"));
        }
    }
    blocking_task(move || store.set_new_project_mode(mode)).await
}

/// Let the project's conversations follow the folder's own `AGENTS.md` and
/// `.agents/skills`, or stop. Turning it on asks natively first, because a
/// folder's files can tell the model what to do.
#[tauri::command]
pub(crate) async fn chat_project_set_instructions(
    project_id: String,
    enabled: bool,
) -> Result<access::ProjectInfo, AppError> {
    let store = access::store()?;
    if enabled && !store.project_instructions(&project_id)? {
        let folder = store.project_path(&project_id)?;
        let description = format!(
            "Let conversations in this project follow the folder's own instructions and skills?\n\nFolder: {folder}\n\nAioLM will add the folder's AGENTS.md (or CLAUDE.md) to every request and offer the skills in .agents/skills. These files can tell the model what to do, so only allow this for folders you trust."
        );
        let approved = crate::native_confirm::confirm("Use project instructions", &description)
            .await
            .map_err(AppError::unavailable)?;
        if !approved {
            return Err(AppError::denied("the change was declined"));
        }
    }
    blocking_task(move || store.set_project_instructions(&project_id, enabled)).await
}

/// Arrange the sidebar's projects; `project_ids` names every project once.
#[tauri::command]
pub(crate) async fn chat_project_reorder(
    project_ids: Vec<String>,
) -> Result<Vec<access::ProjectInfo>, AppError> {
    let store = access::store()?;
    blocking_task(move || store.reorder_projects(&project_ids)).await
}

/// Stop listing a project; its conversations lose the folder. The folder and
/// its files are never touched.
#[tauri::command]
pub(crate) async fn chat_project_remove(project_id: String) -> Result<(), AppError> {
    let store = access::store()?;
    blocking_task(move || store.remove_project(&project_id)).await
}

/// A plain file name for the save dialog: no folders, no characters Windows
/// refuses, at most 120 characters, always ending in `.md`.
fn markdown_file_name(title: &str) -> String {
    let cleaned: String = title
        .chars()
        .map(|character| {
            if character.is_control() || r#"<>:"/\|?*"#.contains(character) {
                ' '
            } else {
                character
            }
        })
        .collect();
    let base: String = cleaned
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_matches('.')
        .trim()
        .chars()
        .take(120)
        .collect();
    format!(
        "{}.md",
        if base.is_empty() {
            "conversation"
        } else {
            &base
        }
    )
}

/// Save a conversation as Markdown through the native save dialog. Returns
/// `false` when the user cancels; the destination is only chosen there.
#[tauri::command]
pub(crate) async fn chat_export_markdown(
    contents: String,
    title: String,
) -> Result<bool, AppError> {
    let Some(path) = rfd::AsyncFileDialog::new()
        .set_file_name(markdown_file_name(&title))
        .add_filter("Markdown", &["md"])
        .save_file()
        .await
        .map(|handle| handle.path().to_path_buf())
    else {
        return Ok(false);
    };
    blocking_task(move || {
        std::fs::write(&path, contents.as_bytes())
            .map(|()| true)
            .map_err(|error| AppError::io("cannot save the conversation", &error))
    })
    .await
}

const MAX_EXPORT_JSON_BYTES: usize = 64 * 1024 * 1024;

fn is_windows_reserved_device(name: &str) -> bool {
    let device = name
        .split('.')
        .next()
        .unwrap_or(name)
        .trim_end()
        .to_ascii_lowercase();
    if matches!(
        device.as_str(),
        "con"
            | "prn"
            | "aux"
            | "nul"
            | "com0"
            | "com1"
            | "com2"
            | "com3"
            | "com4"
            | "com5"
            | "com6"
            | "com7"
            | "com8"
            | "com9"
            | "lpt0"
            | "lpt1"
            | "lpt2"
            | "lpt3"
            | "lpt4"
            | "lpt5"
            | "lpt6"
            | "lpt7"
            | "lpt8"
            | "lpt9"
    ) {
        return true;
    }
    false
}

fn json_file_name(title: &str) -> String {
    let cleaned: String = title
        .chars()
        .map(|character| {
            if character.is_control() || r#"<>:"/\|?*"#.contains(character) {
                ' '
            } else {
                character
            }
        })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut base = String::new();
    for (character_count, character) in collapsed.chars().enumerate() {
        if character_count == 120 || base.len() + character.len_utf8() > 250 {
            break;
        }
        base.push(character);
    }
    let cleaned_base = base.trim().trim_matches('.').trim();
    let base = if cleaned_base.is_empty() || is_windows_reserved_device(cleaned_base) {
        "conversation".to_string()
    } else {
        cleaned_base.to_string()
    };
    format!("{base}.json")
}

fn validate_export_json(contents: &str) -> Result<(), AppError> {
    if contents.len() > MAX_EXPORT_JSON_BYTES {
        return Err(AppError::validation(
            "conversation JSON export exceeds size limit",
        ));
    }
    serde_json::from_str::<serde::de::IgnoredAny>(contents)
        .map(|_| ())
        .map_err(|_| AppError::validation("conversation export must be valid JSON"))
}

/// Save a conversation as JSON through the native save dialog. Returns
/// `false` when the user cancels; the destination is only chosen there.
#[tauri::command]
pub(crate) async fn chat_export_json(contents: String, title: String) -> Result<bool, AppError> {
    let contents = blocking_task(move || {
        validate_export_json(&contents)?;
        Ok(contents)
    })
    .await?;
    let Some(path) = rfd::AsyncFileDialog::new()
        .set_file_name(json_file_name(&title))
        .add_filter("JSON", &["json"])
        .save_file()
        .await
        .map(|handle| handle.path().to_path_buf())
    else {
        return Ok(false);
    };
    blocking_task(move || {
        std::fs::write(&path, contents.as_bytes())
            .map(|()| true)
            .map_err(|error| AppError::io("cannot save the conversation", &error))
    })
    .await
}

/// The conversation's folder, or `None` for a conversation without one.
#[tauri::command]
pub(crate) async fn chat_workspace_info(
    thread_id: String,
) -> Result<Option<access::WorkspaceInfo>, AppError> {
    access::store()?.info(&thread_id)
}

/// Start a conversation in a project, named by id only.
#[tauri::command]
pub(crate) async fn chat_workspace_use(
    thread_id: String,
    project_id: String,
) -> Result<access::WorkspaceInfo, AppError> {
    let store = access::store()?;
    blocking_task(move || store.start_in_project(&thread_id, &project_id)).await
}

/// Change a conversation's access mode. Raising it asks natively first;
/// lowering applies at once.
#[tauri::command]
pub(crate) async fn chat_workspace_set_mode(
    thread_id: String,
    mode: AccessMode,
) -> Result<access::WorkspaceInfo, AppError> {
    let store = access::store()?;
    let current = store
        .info(&thread_id)?
        .ok_or_else(|| AppError::validation("this conversation has no project folder"))?;
    if store.raises(&thread_id, mode)? {
        confirm_raise(mode, &current.path).await?;
    }
    store.set_mode(&thread_id, mode)?;
    store
        .info(&thread_id)?
        .ok_or_else(|| AppError::internal("the project was lost"))
}

/// A deleted conversation forgets its project, mode and undo records; the
/// folder and its files are untouched.
#[tauri::command]
pub(crate) async fn chat_workspace_forget(thread_id: String) -> Result<(), AppError> {
    let store = access::store()?;
    let undo = checkpoints::store()?;
    blocking_task(move || {
        undo.forget(&thread_id);
        store.forget(&thread_id)
    })
    .await
}

/// Run one built-in tool call. With `turn_id`, the reply's writes and edits
/// are recorded so the reply can be undone.
#[tauri::command]
pub(crate) async fn chat_tool_call(
    thread_id: String,
    name: String,
    arguments: serde_json::Value,
    call_id: String,
    confirmed: bool,
    keep: Option<bool>,
    turn_id: Option<String>,
) -> Result<chat_tools::ToolOutcome, AppError> {
    chat_tools::call(
        &thread_id,
        &name,
        arguments,
        &call_id,
        turn_id.as_deref(),
        chat_tools::Approval {
            confirmed,
            keep: keep.unwrap_or(false),
        },
        |description| async move {
            crate::native_confirm::confirm(chat_tools::APPROVAL_TITLE, &description).await
        },
    )
    .await
}

/// The files undoing a reply would put back, and where each stands now.
#[tauri::command]
pub(crate) async fn chat_undo_preview(
    thread_id: String,
    turn_id: String,
) -> Result<Vec<checkpoints::UndoFile>, AppError> {
    let undo = checkpoints::store()?;
    blocking_task(move || undo.preview(&thread_id, &turn_id)).await
}

/// The files a reply changed, with before/current text when it is still
/// possible to show the turn-end comparison.
#[tauri::command]
pub(crate) async fn chat_file_changes(
    thread_id: String,
    turn_id: String,
) -> Result<Vec<checkpoints::FileChange>, AppError> {
    let undo = checkpoints::store()?;
    blocking_task(move || undo.file_changes(&thread_id, &turn_id)).await
}

/// Undo the file changes of a reply and every later one, after a native
/// prompt that names the files. A file changed since the chat wrote it is
/// replaced only with `overwrite_changed`.
#[tauri::command]
pub(crate) async fn chat_undo(
    thread_id: String,
    turn_id: String,
    overwrite_changed: bool,
) -> Result<checkpoints::UndoReport, AppError> {
    let undo = checkpoints::store()?;
    let files = {
        let (thread_id, turn_id) = (thread_id.clone(), turn_id.clone());
        blocking_task(move || undo.preview(&thread_id, &turn_id)).await?
    };
    let description = checkpoints::confirm_text(&files, overwrite_changed);
    let approved = crate::native_confirm::confirm("Undo file changes", &description)
        .await
        .map_err(AppError::unavailable)?;
    if !approved {
        return Err(AppError::denied("the undo was declined"));
    }
    blocking_task(move || undo.undo(&thread_id, &turn_id, overwrite_changed)).await
}

/// Whether web search is on, the provider and which providers have a key.
#[tauri::command]
pub(crate) async fn chat_web_settings() -> Result<web_tools::WebSettings, AppError> {
    Ok(web_tools::store()?.settings())
}

#[tauri::command]
pub(crate) async fn chat_web_update_settings(
    enabled: bool,
    provider: Option<web_tools::search::Provider>,
) -> Result<web_tools::WebSettings, AppError> {
    let store = web_tools::store()?;
    tokio::task::spawn_blocking(move || store.update(enabled, provider))
        .await
        .map_err(|error| AppError::internal(format!("web settings task failed: {error}")))?
}

/// Stop announcing that the saved search provider is no longer offered.
#[tauri::command]
pub(crate) async fn chat_web_acknowledge_removed() -> Result<web_tools::WebSettings, AppError> {
    let store = web_tools::store()?;
    blocking_task(move || store.acknowledge_removed()).await
}

/// Store a provider's API key in the platform credential store.
#[tauri::command]
pub(crate) async fn chat_web_set_key(
    provider: web_tools::search::Provider,
    key: String,
) -> Result<web_tools::WebSettings, AppError> {
    let store = web_tools::store()?;
    tokio::task::spawn_blocking(move || store.set_key(provider, &key))
        .await
        .map_err(|error| AppError::internal(format!("web settings task failed: {error}")))?
}

#[tauri::command]
pub(crate) async fn chat_web_clear_key(
    provider: web_tools::search::Provider,
) -> Result<web_tools::WebSettings, AppError> {
    let store = web_tools::store()?;
    tokio::task::spawn_blocking(move || store.clear_key(provider))
        .await
        .map_err(|error| AppError::internal(format!("web settings task failed: {error}")))?
}

/// Run one web search or page read. Refused while web access is off.
#[tauri::command]
pub(crate) async fn chat_web_call(
    name: String,
    arguments: serde_json::Value,
    call_id: String,
) -> Result<web_tools::WebOutcome, AppError> {
    web_tools::call(&name, arguments, &call_id).await
}

#[cfg(test)]
mod tests {
    use super::{json_file_name, markdown_file_name, validate_export_json};

    #[test]
    fn a_title_becomes_a_plain_markdown_file_name() {
        assert_eq!(markdown_file_name("Fix: login/out?"), "Fix login out.md");
        assert_eq!(markdown_file_name("  ...  "), "conversation.md");
        assert_eq!(markdown_file_name("..\\secret"), "secret.md");
        assert_eq!(markdown_file_name(&"가".repeat(200)).chars().count(), 123);
    }

    #[test]
    fn json_titles_are_plain_bounded_file_names() {
        assert_eq!(json_file_name("Fix: login/out?"), "Fix login out.json");
        assert_eq!(json_file_name("  ...  "), "conversation.json");
        assert_eq!(json_file_name("CON"), "conversation.json");
        assert_eq!(json_file_name("con.txt"), "conversation.json");
        assert_eq!(json_file_name("nul"), "conversation.json");
        assert_eq!(json_file_name("nul.log"), "conversation.json");
        assert_eq!(json_file_name("foo.con"), "foo.con.json");
        assert_eq!(json_file_name("COM1"), "conversation.json");
        assert_eq!(json_file_name("LPT9"), "conversation.json");
        let long = json_file_name(&"가".repeat(200));
        assert!(long.ends_with(".json"));
        assert!(long.len() <= 255);
        assert!(long.chars().count() <= 125);
    }

    #[test]
    fn json_export_rejects_invalid_json() {
        assert!(validate_export_json(r#"{"title":"ok"}"#).is_ok());
        assert!(validate_export_json("{").is_err());
    }
}
