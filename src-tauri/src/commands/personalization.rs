//! Personal instructions and skills for the chat. Validation, missing skills,
//! unavailable roots and save conflicts retain typed errors for the editor.
use crate::error::{AppError, ErrorKind};
use crate::personalization::{
    self, AgentInstructionsFile, ChatPersonalization, Roots, SkillContent, Source,
};

/// Runs file work off the async runtime with the roots resolved now, so a
/// changed `AIOLM_HOME` or home folder is picked up by the next call. A
/// conversation id adds its project folder, while the user lets that project
/// supply instructions and skills.
async fn with_roots<T: Send + 'static>(
    thread_id: Option<String>,
    task: impl FnOnce(&Roots) -> Result<T, AppError> + Send + 'static,
) -> Result<T, AppError> {
    tokio::task::spawn_blocking(move || task(&Roots::for_thread(thread_id.as_deref())))
        .await
        .map_err(|error| {
            AppError::new(
                if error.is_cancelled() {
                    ErrorKind::Cancelled
                } else {
                    ErrorKind::Internal
                },
                format!("personalization task failed: {error}"),
            )
        })?
}

#[tauri::command]
pub(crate) async fn chat_personalization(
    instruction_sources: Vec<Source>,
    thread_id: Option<String>,
) -> Result<ChatPersonalization, AppError> {
    with_roots(thread_id, move |roots| {
        Ok(personalization::load(roots, &instruction_sources))
    })
    .await
}

#[tauri::command]
pub(crate) async fn personalization_read_skill(
    id: String,
    thread_id: Option<String>,
) -> Result<SkillContent, AppError> {
    with_roots(thread_id, move |roots| {
        personalization::read_skill(roots, &id)
    })
    .await
}

/// List or read a file inside a catalog skill's folder, read-only.
#[tauri::command]
pub(crate) async fn personalization_read_skill_file(
    id: String,
    path: String,
    offset: Option<u64>,
    limit: Option<u64>,
    thread_id: Option<String>,
) -> Result<String, AppError> {
    with_roots(thread_id, move |roots| {
        personalization::read_bundled_file(roots, &id, &path, offset, limit)
    })
    .await
}

#[tauri::command]
pub(crate) async fn personalization_read_agents(
    source: Source,
) -> Result<AgentInstructionsFile, AppError> {
    with_roots(None, move |roots| {
        personalization::read_agents(roots, source)
    })
    .await
}

#[tauri::command]
pub(crate) async fn personalization_save_agents(
    source: Source,
    content: String,
    expected_revision: Option<String>,
) -> Result<AgentInstructionsFile, AppError> {
    with_roots(None, move |roots| {
        personalization::save_agents(roots, source, &content, expected_revision.as_deref())
    })
    .await
}
