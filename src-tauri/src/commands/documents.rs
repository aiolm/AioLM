//! Native document and image selection, extraction and bounded reads.
mod grants;
pub(crate) mod typed_path;
use super::files::open_verified_file;
use crate::error::AppError;
use crate::state::AppState;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use std::fs;
use std::io::{self, Cursor, Read, Write};
use std::path::{Path, PathBuf};
use tauri::{Manager, State};
use zip::ZipArchive;

const MAX_DOCUMENT_BYTES: u64 = 8 * 1024 * 1024;
const MAX_EXTRACTED_DOCUMENT_BYTES: usize = 16 * 1024 * 1024;
const IMAGE_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "webp"];
const DOCUMENT_EXTENSIONS: &[&str] = &[
    "txt", "md", "markdown", "csv", "json", "log", "xml", "html", "htm", "yaml", "yml", "toml",
    "ini", "py", "rs", "ts", "tsx", "js", "jsx", "css", "sql", "sh", "ps1", "docx", "pdf",
];

struct LimitedWriter {
    bytes: Vec<u8>,
    limit: usize,
    exceeded: bool,
}

impl LimitedWriter {
    fn new(limit: usize) -> Self {
        Self {
            bytes: Vec::with_capacity(limit.min(64 * 1024)),
            limit,
            exceeded: false,
        }
    }
}

impl Write for LimitedWriter {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let remaining = self.limit.saturating_sub(self.bytes.len());
        if bytes.len() > remaining {
            self.bytes.extend_from_slice(&bytes[..remaining]);
            self.exceeded = true;
            return Err(io::Error::other(
                "extracted document text exceeds the safety limit",
            ));
        }
        self.bytes.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn image_mime_type(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

fn select_picked_image(state: &AppState, path: PathBuf) -> Result<String, AppError> {
    let canonical = path
        .canonicalize()
        .map_err(|error| AppError::io("cannot select image", &error))?;
    if image_mime_type(&canonical).is_none() {
        return Err(AppError::validation(
            "unsupported image type; choose PNG, JPEG, or WebP",
        ));
    }
    let mut selected = state
        .selected_image
        .lock()
        .map_err(|_| AppError::internal("image selection state was poisoned"))?;
    *selected = Some(canonical.clone());
    Ok(canonical.to_string_lossy().into_owned())
}

#[tauri::command]
pub(crate) async fn pick_image(state: State<'_, AppState>) -> Result<Option<String>, AppError> {
    let path = rfd::AsyncFileDialog::new()
        .set_title("Choose an image for vision chat")
        .add_filter("Images", IMAGE_EXTENSIONS)
        .pick_file()
        .await
        .map(|handle| handle.path().to_path_buf());
    path.map(|chosen| select_picked_image(&state, chosen))
        .transpose()
}

fn document_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| DOCUMENT_EXTENSIONS.contains(&value.to_ascii_lowercase().as_str()))
}

/// Bytes inspected to decide whether a file without a known document
/// extension (`.jsonl`, `.lock`, `Makefile`, `.gitignore`) is plain text.
const TEXT_SNIFF_BYTES: usize = 8 * 1024;

/// Plain text has no NUL byte and decodes as UTF-8; a character cut at the
/// sniff boundary still counts. Size and extraction limits apply when read.
fn looks_like_text(path: &Path) -> bool {
    let Ok(file) = fs::File::open(path) else {
        return false;
    };
    let mut head = Vec::with_capacity(TEXT_SNIFF_BYTES);
    if file
        .take(TEXT_SNIFF_BYTES as u64)
        .read_to_end(&mut head)
        .is_err()
        || head.contains(&0)
    {
        return false;
    }
    match std::str::from_utf8(&head) {
        Ok(_) => true,
        Err(error) => error.error_len().is_none() && head.len() == TEXT_SNIFF_BYTES,
    }
}

fn readable_document(path: &Path) -> bool {
    document_extension(path) || looks_like_text(path)
}

enum AttachmentSelection {
    Media,
    Document,
}

fn resolve_attachment_selection(path: &Path) -> Result<(PathBuf, AttachmentSelection), AppError> {
    let canonical = path
        .canonicalize()
        .map_err(|error| AppError::io("cannot select attachment", &error))?;
    let selection = if crate::media::mime(&canonical).is_some() {
        AttachmentSelection::Media
    } else if readable_document(&canonical) {
        AttachmentSelection::Document
    } else {
        let name = canonical
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        return Err(AppError::validation(format!(
            "unsupported attachment type: {name} is not an image, audio, video, or text document"
        )));
    };
    Ok((canonical, selection))
}

fn grant_canonical_attachment(
    state: &AppState,
    canonical: PathBuf,
    selection: AttachmentSelection,
) -> Result<String, AppError> {
    let selection = match selection {
        AttachmentSelection::Media => &state.selected_image,
        AttachmentSelection::Document => &state.selected_document,
    };
    let mut selected = selection
        .lock()
        .map_err(|_| "attachment selection state was poisoned".to_string())?;
    *selected = Some(canonical.clone());
    Ok(canonical.to_string_lossy().into_owned())
}

fn grant_selected_attachment(state: &AppState, path: &Path) -> Result<String, AppError> {
    let (canonical, selection) = resolve_attachment_selection(path)?;
    grant_canonical_attachment(state, canonical, selection)
}

#[tauri::command]
pub(crate) async fn pick_attachment(
    state: State<'_, AppState>,
) -> Result<Option<String>, AppError> {
    clear_attachment_selection(&state)?;
    let extensions: Vec<&str> = crate::media::EXTENSIONS
        .iter()
        .chain(DOCUMENT_EXTENSIONS)
        .copied()
        .collect();
    let path = rfd::AsyncFileDialog::new()
        .set_title("Choose an attachment for chat")
        .add_filter("Images and documents", &extensions)
        .add_filter("Images", IMAGE_EXTENSIONS)
        .add_filter("Documents", DOCUMENT_EXTENSIONS)
        .pick_file()
        .await
        .map(|handle| handle.path().to_path_buf());
    let selected = path
        .map(|path| grant_selected_attachment(&state, &path))
        .transpose()?;
    persist_selected_document(selected)
}

fn persist_selected_document(selected: Option<String>) -> Result<Option<String>, AppError> {
    if let Some(path) = selected
        .as_deref()
        .map(Path::new)
        .filter(|path| document_extension(path))
    {
        grants::document_grants()?.grant(path)?;
    }
    Ok(selected)
}

fn clear_attachment_selection(state: &AppState) -> Result<(), AppError> {
    *state
        .selected_image
        .lock()
        .map_err(|_| "image selection state was poisoned".to_string())? = None;
    *state
        .selected_document
        .lock()
        .map_err(|_| "document selection state was poisoned".to_string())? = None;
    Ok(())
}

#[cfg(test)]
fn claim_dropped_attachment(
    state: &AppState,
    window: &str,
    id: &str,
    now: std::time::Instant,
) -> Result<Option<String>, AppError> {
    claim_dropped_attachment_with(state, window, id, || now, resolve_attachment_selection)
}

fn claim_dropped_attachment_with(
    state: &AppState,
    window: &str,
    id: &str,
    clock: impl Fn() -> std::time::Instant,
    resolve: impl FnOnce(&Path) -> Result<(PathBuf, AttachmentSelection), AppError>,
) -> Result<Option<String>, AppError> {
    let claim = state
        .attachment_drops
        .lock()
        .map_err(|_| "attachment drop state was poisoned".to_string())?
        .claim(window, id, clock())?;
    // Filesystem resolution runs without holding the selection store lock.
    let resolved = resolve(claim.path());
    let mut drops = state
        .attachment_drops
        .lock()
        .map_err(|_| "attachment drop state was poisoned".to_string())?;
    drops.complete(window, &claim, clock())?;
    // Publication is linearized with discard. Invalid/cancelled tickets never
    // clear grants; genuine live failures behave like a failed native picker.
    clear_attachment_selection(state)?;
    let result = resolved.and_then(|(canonical, selection)| {
        grant_canonical_attachment(state, canonical, selection).map(Some)
    });
    drop(drops);
    result
}

#[tauri::command]
pub(crate) async fn claim_attachment_drop(
    webview: tauri::Webview,
    id: String,
) -> Result<Option<String>, AppError> {
    crate::attachment_drop::ensure_main_webview(webview.label(), webview.window().label())?;
    let app = webview.app_handle().clone();
    // Canonicalization belongs on a worker, never the GUI Drop callback.
    tokio::task::spawn_blocking(move || {
        let selected = claim_dropped_attachment_with(
            &app.state::<AppState>(),
            "main",
            &id,
            std::time::Instant::now,
            resolve_attachment_selection,
        )?;
        persist_selected_document(selected)
    })
    .await
    .map_err(|error| format!("attachment drop selection task failed: {error}"))?
}

#[tauri::command]
pub(crate) fn discard_attachment_drop(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), AppError> {
    crate::attachment_drop::ensure_main_webview(webview.label(), webview.window().label())?;
    state
        .attachment_drops
        .lock()
        .map_err(|_| "attachment drop state was poisoned".to_string())?
        .discard("main", &id, std::time::Instant::now())
}

fn xml_text(value: &str) -> String {
    let mut output = String::new();
    let mut in_tag = false;
    let mut tag = String::new();
    for character in value.chars() {
        match character {
            '<' => {
                in_tag = true;
                tag.clear();
            }
            '>' if in_tag => {
                in_tag = false;
                let lower = tag.to_ascii_lowercase();
                if lower.starts_with("/w:p") || lower.starts_with("w:br") {
                    output.push('\n');
                } else if lower.starts_with("w:tab") {
                    output.push('\t');
                }
            }
            _ if in_tag => tag.push(character),
            '&' => output.push('&'),
            _ => output.push(character),
        }
    }
    if !output.contains('&') {
        return output;
    }
    output
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

fn extract_docx_text(bytes: &[u8]) -> Result<String, AppError> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|error| AppError::validation(format!("cannot read DOCX archive: {error}")))?;
    let document = archive
        .by_name("word/document.xml")
        .map_err(|error| AppError::validation(format!("DOCX document.xml is missing: {error}")))?;
    if document.size() > MAX_DOCUMENT_BYTES {
        return Err(AppError::validation(
            "DOCX document.xml exceeds the 8 MiB safety limit",
        ));
    }
    let mut xml = String::new();
    document
        .take(MAX_DOCUMENT_BYTES + 1)
        .read_to_string(&mut xml)
        .map_err(|error| AppError::validation(format!("cannot read DOCX XML: {error}")))?;
    if xml.len() as u64 > MAX_DOCUMENT_BYTES {
        return Err(AppError::validation(
            "DOCX document.xml exceeds the 8 MiB safety limit",
        ));
    }
    Ok(xml_text(&xml))
}

fn extract_pdf_text(bytes: &[u8]) -> Result<String, AppError> {
    let mut document = pdf_extract::Document::load_mem(bytes)
        .map_err(|error| AppError::validation(format!("cannot load PDF: {error}")))?;
    if document.is_encrypted() {
        document.decrypt("").map_err(|error| {
            AppError::validation(format!("cannot decrypt PDF without a password: {error}"))
        })?;
    }
    let mut writer = LimitedWriter::new(MAX_EXTRACTED_DOCUMENT_BYTES);
    let extraction = {
        let mut output = pdf_extract::PlainTextOutput::new(&mut writer as &mut dyn Write);
        pdf_extract::output_doc(&document, &mut output)
    };
    if writer.exceeded {
        return Err(AppError::validation(
            "extracted PDF text exceeds the 16 MiB safety limit",
        ));
    }
    extraction.map_err(|error| {
        AppError::validation(format!(
            "PDF text extraction failed; scanned/image-only PDFs need OCR: {error}"
        ))
    })?;
    Ok(match String::from_utf8(writer.bytes) {
        Ok(text) => text,
        Err(error) => String::from_utf8_lossy(error.as_bytes()).into_owned(),
    })
}

fn extract_document_text(path: &Path, bytes: Vec<u8>) -> Result<String, AppError> {
    match path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())
        .as_deref()
    {
        Some("docx") => extract_docx_text(&bytes),
        Some("pdf") => extract_pdf_text(&bytes),
        _ => {
            if bytes.contains(&0) {
                return Err(AppError::validation(
                    "binary documents are not supported; choose a text, DOCX, or PDF document",
                ));
            }
            Ok(match String::from_utf8(bytes) {
                Ok(text) => text,
                Err(error) => String::from_utf8_lossy(error.as_bytes()).into_owned(),
            })
        }
    }
}

fn select_picked_document(
    state: &AppState,
    path: PathBuf,
    grant: impl FnOnce(&Path) -> Result<(), AppError>,
) -> Result<String, AppError> {
    let canonical = path
        .canonicalize()
        .map_err(|error| AppError::io("cannot select document", &error))?;
    if !document_extension(&canonical) {
        return Err(AppError::validation(
            "unsupported document type; choose a text, DOCX, or PDF document",
        ));
    }
    grant(&canonical)?;
    let mut selected = state
        .selected_document
        .lock()
        .map_err(|_| AppError::internal("document selection state was poisoned"))?;
    *selected = Some(canonical.clone());
    Ok(canonical.to_string_lossy().into_owned())
}

#[tauri::command]
pub(crate) async fn pick_document(state: State<'_, AppState>) -> Result<Option<String>, AppError> {
    let path = rfd::AsyncFileDialog::new()
        .set_title("Choose a document for offline chat")
        .add_filter("Documents", DOCUMENT_EXTENSIONS)
        .pick_file()
        .await
        .map(|handle| handle.path().to_path_buf());
    let chosen = path
        .map(|chosen| {
            select_picked_document(&state, chosen, |path| {
                grants::document_grants()?.grant(path)
            })
        })
        .transpose()?;
    persist_selected_document(chosen)
}

fn ensure_selected_document_path(
    selected: Option<&Path>,
    requested: &Path,
) -> Result<PathBuf, AppError> {
    let canonical = requested
        .canonicalize()
        .map_err(|error| AppError::io("cannot read document", &error))?;
    if selected != Some(canonical.as_path()) {
        return Err(AppError::denied(
            "document path was not selected by the native picker",
        ));
    }
    if !readable_document(&canonical) {
        return Err(AppError::validation(
            "unsupported document type; choose a text, DOCX, or PDF document",
        ));
    }
    Ok(canonical)
}

fn ensure_document_binding_path(requested: &Path) -> Result<PathBuf, AppError> {
    if !requested.is_absolute() {
        return Err(AppError::validation(
            "persisted document bindings must use an absolute path",
        ));
    }
    let canonical = requested
        .canonicalize()
        .map_err(|error| AppError::io("cannot read document binding", &error))?;
    if !document_extension(&canonical) {
        return Err(AppError::validation(
            "unsupported document type; choose a text, DOCX, or PDF document",
        ));
    }
    let metadata = fs::symlink_metadata(&canonical)
        .map_err(|error| AppError::io("cannot inspect document binding", &error))?;
    if !metadata.is_file() {
        return Err(AppError::validation(
            "document binding is not a regular file",
        ));
    }
    Ok(canonical)
}

async fn read_document_path(canonical: PathBuf) -> Result<String, AppError> {
    tokio::task::spawn_blocking(move || {
        let file = open_verified_file(&canonical, &canonical, "document")?;
        let metadata = file
            .metadata()
            .map_err(|error| AppError::io("cannot inspect document", &error))?;
        if metadata.len() > MAX_DOCUMENT_BYTES {
            return Err(AppError::validation("document exceeds the 8 MiB limit"));
        }
        let mut bytes = Vec::new();
        file.take(MAX_DOCUMENT_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| AppError::io("cannot read document", &error))?;
        if bytes.len() as u64 > MAX_DOCUMENT_BYTES {
            return Err(AppError::validation("document exceeds the 8 MiB limit"));
        }
        let text = extract_document_text(&canonical, bytes)?;
        if text.trim().is_empty() {
            return Err(AppError::validation(
                "document has no extractable text; scanned/image-only PDFs need OCR",
            ));
        }
        if text.len() > MAX_EXTRACTED_DOCUMENT_BYTES {
            return Err(AppError::validation(
                "extracted document text exceeds the 16 MiB safety limit",
            ));
        }
        Ok(text)
    })
    .await
    .map_err(|error| format!("document read task failed: {error}"))?
}

#[tauri::command]
pub(crate) async fn read_document_text(
    state: State<'_, AppState>,
    path: String,
) -> Result<String, AppError> {
    let canonical = {
        let mut selected = state
            .selected_document
            .lock()
            .map_err(|_| "document selection state was poisoned".to_string())?;
        let canonical = ensure_selected_document_path(selected.as_deref(), Path::new(path.trim()))?;
        *selected = None;
        canonical
    };
    read_document_path(canonical).await
}

fn ensure_selected_image_path(
    selected: Option<&Path>,
    requested: &Path,
) -> Result<PathBuf, AppError> {
    let canonical = requested
        .canonicalize()
        .map_err(|error| AppError::io("cannot read image", &error))?;
    if selected != Some(canonical.as_path()) {
        return Err(AppError::denied(
            "image path was not selected by the native picker",
        ));
    }
    Ok(canonical)
}

#[tauri::command]
pub(crate) async fn read_image_data(
    state: State<'_, AppState>,
    path: String,
) -> Result<String, AppError> {
    let canonical = {
        let mut selected = state
            .selected_image
            .lock()
            .map_err(|_| "image selection state was poisoned".to_string())?;
        let canonical = ensure_selected_image_path(selected.as_deref(), Path::new(path.trim()))?;
        *selected = None;
        canonical
    };
    tokio::task::spawn_blocking(move || {
        let mime = image_mime_type(&canonical).ok_or_else(|| {
            AppError::validation("unsupported image type; use PNG, JPEG, or WebP")
        })?;
        let file = open_verified_file(&canonical, &canonical, "image")?;
        let metadata = file
            .metadata()
            .map_err(|error| AppError::io("cannot inspect image", &error))?;
        const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
        if metadata.len() > MAX_IMAGE_BYTES {
            return Err(AppError::validation("image exceeds the 20 MiB limit"));
        }
        let mut bytes = Vec::new();
        file.take(MAX_IMAGE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| AppError::io("cannot read image", &error))?;
        if bytes.len() as u64 > MAX_IMAGE_BYTES {
            return Err(AppError::validation("image exceeds the 20 MiB limit"));
        }
        Ok(format!("data:{mime};base64,{}", BASE64.encode(bytes)))
    })
    .await
    .map_err(|error| format!("image read task failed: {error}"))?
}

#[tauri::command]
pub(crate) async fn import_media(
    state: State<'_, AppState>,
    path: String,
) -> Result<crate::media::Attachment, AppError> {
    let canonical = {
        let mut selected = state
            .selected_image
            .lock()
            .map_err(|_| "media selection state was poisoned")?;
        let canonical = ensure_selected_image_path(selected.as_deref(), Path::new(&path))?;
        *selected = None;
        canonical
    };
    tokio::task::spawn_blocking(move || {
        let file = open_verified_file(&canonical, &canonical, "media")?;
        crate::media::import_selected(&canonical, file)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn import_pasted_image(
    base64_data: String,
    mime: String,
    name: String,
) -> Result<crate::media::Attachment, AppError> {
    if base64_data.len() > 28 * 1024 * 1024 {
        return Err(AppError::validation(
            "pasted image exceeds the 20 MiB limit",
        ));
    }
    tokio::task::spawn_blocking(move || {
        let bytes = BASE64
            .decode(base64_data.trim())
            .map_err(|_| AppError::validation("invalid pasted image encoding"))?;
        crate::media::import_image_bytes(&bytes, &mime, &name)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn resolve_media(
    reference: String,
    provider_id: String,
) -> Result<serde_json::Value, AppError> {
    let provider = crate::providers::ProviderId::parse(&provider_id)
        .ok_or_else(|| AppError::validation("unknown media provider"))?;
    tokio::task::spawn_blocking(move || crate::media::resolve(&reference, provider))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn cancel_media_operation(
    state: State<'_, AppState>,
    operation_id: String,
) -> Result<(), AppError> {
    state.media_jobs.cancel(&operation_id)
}

#[tauri::command]
pub(crate) async fn transcribe_media(
    state: State<'_, AppState>,
    reference: String,
    session_id: String,
    operation_id: String,
) -> Result<crate::gateway::Transcription, AppError> {
    if state.exiting.load(std::sync::atomic::Ordering::Acquire) {
        return Err(AppError::cancelled("application is exiting"));
    }
    let job = state.media_jobs.begin(operation_id)?;
    if job.cancel.load(std::sync::atomic::Ordering::Acquire) {
        return Err(AppError::cancelled("media preparation cancelled"));
    }
    let audio = tokio::task::spawn_blocking(move || crate::media::read_owned_audio(&reference))
        .await
        .map_err(|error| error.to_string())??;
    crate::gateway::transcribe_audio(state.model_source(), session_id, audio, job.cancel.clone())
        .await
}

#[tauri::command]
pub(crate) async fn extract_video_frames(
    state: tauri::State<'_, crate::state::AppState>,
    reference: String,
    operation_id: String,
    max_frames: Option<usize>,
) -> Result<crate::media::preprocessing::VideoFrames, AppError> {
    if state.exiting.load(std::sync::atomic::Ordering::Acquire) {
        return Err(AppError::cancelled("application is exiting"));
    }
    let job = state.media_jobs.begin(operation_id)?;
    crate::media::preprocessing::extract_video_frames(
        &reference,
        max_frames.unwrap_or(4),
        job.cancel.clone(),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_mime_type_accepts_supported_formats_only() {
        assert_eq!(image_mime_type(Path::new("photo.PNG")), Some("image/png"));
        assert_eq!(image_mime_type(Path::new("photo.jpeg")), Some("image/jpeg"));
        assert_eq!(image_mime_type(Path::new("photo.webp")), Some("image/webp"));
        assert_eq!(image_mime_type(Path::new("photo.svg")), None);
    }

    #[test]
    fn text_detection_accepts_utf8_without_nul_and_rejects_binary() {
        let root = std::env::temp_dir().join(format!("aiolm-text-sniff-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let write = |name: &str, bytes: &[u8]| {
            let path = root.join(name);
            fs::write(&path, bytes).unwrap();
            path
        };
        assert!(looks_like_text(&write("events.jsonl", b"{\"a\":1}\n")));
        assert!(looks_like_text(&write(
            "Makefile",
            "한글 target\n".as_bytes()
        )));
        assert!(!looks_like_text(&write("program.exe", b"MZ\0\0program")));
        assert!(!looks_like_text(&write("latin1.cfg", b"caf\xe9\n")));
        // A character cut by the sniff window is still text.
        let mut long = vec![b'a'; TEXT_SNIFF_BYTES - 1];
        long.extend_from_slice("é".as_bytes());
        assert!(looks_like_text(&write("long.log2", &long)));
        assert!(!looks_like_text(&root.join("missing.txt")));
        assert!(!looks_like_text(&root));
        let (_, selection) = resolve_attachment_selection(&root.join("events.jsonl")).unwrap();
        assert!(matches!(selection, AttachmentSelection::Document));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn unified_attachment_selection_grants_only_the_matching_reader() {
        let root =
            std::env::temp_dir().join(format!("aiolm-attachment-path-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).expect("create attachment test directory");
        for (name, is_image) in [("photo.PNG", true), ("manual.PDF", false)] {
            let state = AppState::default();
            let path = root.join(name);
            fs::write(&path, b"selected").expect("write attachment");
            let canonical = path.canonicalize().expect("canonicalize attachment");

            assert_eq!(
                grant_selected_attachment(&state, &path).expect("grant selected attachment"),
                canonical.to_string_lossy()
            );
            let image = state.selected_image.lock().expect("image selection state");
            let document = state
                .selected_document
                .lock()
                .expect("document selection state");
            assert_eq!(
                ensure_selected_image_path(image.as_deref(), &path).is_ok(),
                is_image
            );
            assert_eq!(
                ensure_selected_document_path(document.as_deref(), &path).is_ok(),
                !is_image
            );
        }

        let state = AppState::default();
        let unsupported = root.join("program.exe");
        fs::write(&unsupported, b"MZ\0\0unsupported program")
            .expect("write unsupported attachment");
        assert!(grant_selected_attachment(&state, &unsupported).is_err());
        assert!(state
            .selected_image
            .lock()
            .expect("image selection state")
            .is_none());
        assert!(state
            .selected_document
            .lock()
            .expect("document selection state")
            .is_none());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn invalid_drop_claims_and_discards_preserve_existing_reader_grants() {
        let root = std::env::temp_dir().join(format!("aiolm-drop-grants-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let document = root.join("selected.txt");
        let image = root.join("selected.png");
        let dropped = root.join("합성 문서.txt");
        for path in [&document, &image, &dropped] {
            fs::write(path, b"synthetic selection").unwrap();
        }
        let state = AppState::default();
        grant_selected_attachment(&state, &document).unwrap();
        grant_selected_attachment(&state, &image).unwrap();
        let now = std::time::Instant::now();
        let id = state
            .attachment_drops
            .lock()
            .unwrap()
            .capture("main", std::slice::from_ref(&dropped), now)
            .unwrap();
        assert!(claim_dropped_attachment(&state, "main", "forged", now).is_err());
        assert!(
            claim_dropped_attachment(&state, "main", &uuid::Uuid::new_v4().to_string(), now)
                .is_err()
        );
        assert!(claim_dropped_attachment(&state, "other", &id, now).is_err());
        assert!(state
            .attachment_drops
            .lock()
            .unwrap()
            .discard("other", &id, now)
            .is_err());
        state
            .attachment_drops
            .lock()
            .unwrap()
            .discard("main", &uuid::Uuid::new_v4().to_string(), now)
            .unwrap();
        let later = now + std::time::Duration::from_secs(120);
        assert!(claim_dropped_attachment(&state, "main", &id, later).is_err());
        {
            let selected = state.selected_document.lock().unwrap();
            assert!(ensure_selected_document_path(selected.as_deref(), &document).is_ok());
            assert!(ensure_selected_document_path(selected.as_deref(), &dropped).is_err());
        }
        assert!(ensure_selected_image_path(
            state.selected_image.lock().unwrap().as_deref(),
            &image
        )
        .is_ok());

        let next = state
            .attachment_drops
            .lock()
            .unwrap()
            .capture("main", std::slice::from_ref(&dropped), later)
            .unwrap();
        assert_eq!(
            claim_dropped_attachment(&state, "main", &next, later)
                .unwrap()
                .unwrap(),
            dropped.canonicalize().unwrap().to_string_lossy()
        );
        assert!(claim_dropped_attachment(&state, "main", &next, later).is_err());
        state
            .attachment_drops
            .lock()
            .unwrap()
            .discard("main", &next, later)
            .unwrap();
        assert!(ensure_selected_document_path(
            state.selected_document.lock().unwrap().as_deref(),
            &dropped
        )
        .is_ok());
        assert!(state.selected_image.lock().unwrap().is_none());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn genuine_unsupported_drop_consumes_selection_and_clears_stale_grants() {
        let root =
            std::env::temp_dir().join(format!("aiolm-drop-failure-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let document = root.join("selected.txt");
        let image = root.join("selected.png");
        let unsupported = root.join("program.exe");
        for path in [&document, &image] {
            fs::write(path, b"synthetic selection").unwrap();
        }
        fs::write(&unsupported, b"MZ\0\0synthetic program").unwrap();
        let state = AppState::default();
        grant_selected_attachment(&state, &document).unwrap();
        grant_selected_attachment(&state, &image).unwrap();
        let now = std::time::Instant::now();
        let id = state
            .attachment_drops
            .lock()
            .unwrap()
            .capture("main", &[unsupported], now)
            .unwrap();
        assert!(claim_dropped_attachment(&state, "main", &id, now)
            .unwrap_err()
            .message
            .contains("unsupported attachment type"));
        assert!(state.selected_document.lock().unwrap().is_none());
        assert!(state.selected_image.lock().unwrap().is_none());
        assert!(claim_dropped_attachment(&state, "main", &id, now).is_err());
        let _ = fs::remove_dir_all(root);
    }

    fn cancelled_drop_keeps_newer_reader_grant(expired: bool) {
        let root = std::env::temp_dir().join(format!("aiolm-drop-cancel-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let old = root.join("old.txt");
        let new = root.join("new.txt");
        fs::write(&old, b"old selection").unwrap();
        fs::write(&new, b"new selection").unwrap();
        let state = std::sync::Arc::new(AppState::default());
        let now = std::time::Instant::now();
        let old_id = state
            .attachment_drops
            .lock()
            .unwrap()
            .capture("main", &[old], now)
            .unwrap();
        let (entered, waiting) = std::sync::mpsc::channel();
        let (release, resume) = std::sync::mpsc::channel();
        let old_state = state.clone();
        let old_token = old_id.clone();
        let publication_time = if expired {
            now + std::time::Duration::from_secs(120)
        } else {
            now
        };
        let clock_calls = std::sync::atomic::AtomicUsize::new(0);
        let worker = std::thread::spawn(move || {
            claim_dropped_attachment_with(
                &old_state,
                "main",
                &old_token,
                || {
                    if clock_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                        now
                    } else {
                        publication_time
                    }
                },
                |path| {
                    entered.send(()).unwrap();
                    resume.recv().unwrap();
                    resolve_attachment_selection(path)
                },
            )
        });
        waiting
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        if !expired {
            state
                .attachment_drops
                .lock()
                .unwrap()
                .discard("main", &old_id, now)
                .unwrap();
        }
        let new_id = state
            .attachment_drops
            .lock()
            .unwrap()
            .capture("main", std::slice::from_ref(&new), publication_time)
            .unwrap();
        claim_dropped_attachment(&state, "main", &new_id, publication_time).unwrap();
        release.send(()).unwrap();
        let old_result = worker.join().unwrap();
        let new_grant_preserved =
            ensure_selected_document_path(state.selected_document.lock().unwrap().as_deref(), &new)
                .is_ok();
        let _ = fs::remove_dir_all(root);
        assert!(
            new_grant_preserved,
            "new selection was overwritten: expired={expired}"
        );
        assert_eq!(
            old_result
                .expect_err("cancelled/expired claim must not publish")
                .kind,
            crate::error::ErrorKind::Cancelled,
            "cancelled/expired claim published: expired={expired}"
        );
    }

    #[test]
    fn discarded_drop_cannot_publish_over_a_newer_reader_grant() {
        cancelled_drop_keeps_newer_reader_grant(false);
    }

    #[test]
    fn expired_drop_cannot_publish_over_a_newer_reader_grant() {
        cancelled_drop_keeps_newer_reader_grant(true);
    }

    #[test]
    fn image_read_requires_the_path_returned_by_the_native_picker() {
        let root = std::env::temp_dir().join(format!("aiolm-image-path-{}", std::process::id()));
        fs::create_dir_all(&root).expect("create image test directory");
        let selected = root.join("selected.png");
        let other = root.join("other.png");
        fs::write(&selected, b"selected").expect("write selected image");
        fs::write(&other, b"other").expect("write other image");
        let canonical = selected
            .canonicalize()
            .expect("canonicalize selected image");

        assert!(ensure_selected_image_path(Some(&canonical), &selected).is_ok());
        assert_eq!(
            ensure_selected_image_path(Some(&canonical), &other)
                .unwrap_err()
                .kind,
            crate::error::ErrorKind::Denied
        );
        assert_eq!(
            ensure_selected_image_path(None, &selected)
                .unwrap_err()
                .kind,
            crate::error::ErrorKind::Denied
        );
        let _ = fs::remove_dir_all(root);
    }

    /// One page using the standard Helvetica font, so text extraction relies on the
    /// built-in font metrics and encoding rather than data embedded in the file.
    fn synthetic_pdf(content: &[u8]) -> Vec<u8> {
        use pdf_extract::{Dictionary, Document, Object, Stream};

        let mut document = Document::with_version("1.5");
        let mut font = Dictionary::new();
        font.set("Type", "Font");
        font.set("Subtype", "Type1");
        font.set("BaseFont", "Helvetica");
        let mut fonts = Dictionary::new();
        fonts.set("F1", document.add_object(font));
        let mut resources = Dictionary::new();
        resources.set("Font", fonts);
        let contents = document.add_object(Stream::new(Dictionary::new(), content.to_vec()));
        let pages_id = document.new_object_id();
        let mut page = Dictionary::new();
        page.set("Type", "Page");
        page.set("Parent", pages_id);
        page.set("MediaBox", [0, 0, 612, 792].map(Object::Integer).to_vec());
        page.set("Resources", resources);
        page.set("Contents", contents);
        let page_id = document.add_object(page);
        let mut pages = Dictionary::new();
        pages.set("Type", "Pages");
        pages.set("Kids", vec![Object::Reference(page_id)]);
        pages.set("Count", 1);
        document.set_object(pages_id, pages);
        let mut catalog = Dictionary::new();
        catalog.set("Type", "Catalog");
        catalog.set("Pages", pages_id);
        let catalog_id = document.add_object(catalog);
        document.trailer.set("Root", catalog_id);
        let mut bytes = Vec::new();
        document.save_to(&mut bytes).expect("write PDF fixture");
        bytes
    }

    #[tokio::test]
    async fn document_read_requires_native_selection_and_text_extension() {
        let root =
            std::env::temp_dir().join(format!("aiolm-document-path-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).expect("create document test directory");
        let selected = root.join("selected.md");
        let other = root.join("other.md");
        let binary = root.join("binary.exe");
        fs::write(&selected, b"selected").expect("write selected document");
        fs::write(&other, b"other").expect("write other document");
        fs::write(&binary, b"binary").expect("write binary document");
        let canonical = selected
            .canonicalize()
            .expect("canonicalize selected document");

        assert!(document_extension(&selected));
        assert!(document_extension(Path::new("manual.docx")));
        assert!(document_extension(Path::new("manual.PDF")));
        assert!(!document_extension(&binary));
        assert!(ensure_selected_document_path(Some(&canonical), &selected).is_ok());
        assert!(ensure_selected_document_path(Some(&canonical), &other).is_err());
        assert!(ensure_selected_document_path(None, &selected).is_err());
        assert_eq!(
            ensure_selected_document_path(None, &selected)
                .unwrap_err()
                .kind,
            crate::error::ErrorKind::Denied
        );
        assert_eq!(
            ensure_document_binding_path(&root.join("missing.txt"))
                .unwrap_err()
                .kind,
            crate::error::ErrorKind::NotFound
        );
        assert!(ensure_selected_document_path(Some(&canonical), &binary).is_err());

        for (bytes, expected) in [
            (
                "\u{feff}한글\r\nAlpha & beta\n".as_bytes(),
                "\u{feff}한글\r\nAlpha & beta\n",
            ),
            (b"a\xff\xc3(b".as_slice(), "a\u{fffd}\u{fffd}(b"),
        ] {
            fs::write(&selected, bytes).expect("write text encoding fixture");
            assert_eq!(
                read_document_path(canonical.clone())
                    .await
                    .expect("read document text"),
                expected
            );
        }
        for (bytes, expected) in [
            (
                b"text\0data".as_slice(),
                "binary documents are not supported; choose a text, DOCX, or PDF document",
            ),
            (
                b" \r\n\t".as_slice(),
                "document has no extractable text; scanned/image-only PDFs need OCR",
            ),
        ] {
            fs::write(&selected, bytes).expect("write rejected text fixture");
            assert_eq!(
                read_document_path(canonical.clone())
                    .await
                    .expect_err("reject unusable document")
                    .message,
                expected
            );
        }
        fs::write(&selected, vec![b'x'; MAX_DOCUMENT_BYTES as usize + 1])
            .expect("write oversized document");
        assert_eq!(
            read_document_path(canonical.clone())
                .await
                .expect_err("reject oversized document")
                .message,
            "document exceeds the 8 MiB limit"
        );

        let docx = root.join("manual.docx");
        for (xml, expected) in [
            ("<w:p><w:t>한글 Alpha</w:t><w:tab/><w:t>Beta</w:t></w:p>", "한글 Alpha\tBeta\n"),
            ("<w:p><w:t>&amp;lt; &amp;amp; &amp;gt; &amp;quot; &amp;apos; &lt;w:p&gt;</w:t></w:p>", "< &amp; > \" ' <w:p>\n"),
        ] {
            let file = fs::File::create(&docx).expect("create DOCX fixture");
            let mut archive = zip::ZipWriter::new(file);
            archive.start_file("word/document.xml", zip::write::SimpleFileOptions::default())
                .expect("start document.xml");
            archive.write_all(xml.as_bytes()).expect("write DOCX XML");
            archive.finish().expect("finish DOCX fixture");
            assert_eq!(
                read_document_path(docx.canonicalize().expect("canonicalize DOCX"))
                    .await
                    .expect("read DOCX document"),
                expected
            );
        }

        // Plain-text layout puts two newlines before the first line and one newline before
        // a following line placed less than 1.5 font sizes below it. Rewriting the bound
        // path must return only the new document's text.
        let pdf = root.join("manual.pdf");
        for (content, expected) in [
            (
                b"BT /F1 12 Tf 72 712 Td (Alpha beta 1) Tj 0 -14 Td (Line two.) Tj ET".as_slice(),
                "\n\nAlpha beta 1\nLine two.",
            ),
            (
                b"BT /F1 12 Tf 72 712 Td (Gamma 22 delta) Tj 0 -14 Td (End.) Tj ET".as_slice(),
                "\n\nGamma 22 delta\nEnd.",
            ),
        ] {
            fs::write(&pdf, synthetic_pdf(content)).expect("write PDF fixture");
            assert_eq!(
                read_document_path(pdf.canonicalize().expect("canonicalize PDF"))
                    .await
                    .expect("read PDF document"),
                expected
            );
        }
        fs::write(&pdf, synthetic_pdf(b"q Q")).expect("write PDF fixture without text");
        assert_eq!(
            read_document_path(pdf.canonicalize().expect("canonicalize PDF"))
                .await
                .expect_err("reject PDF without text")
                .message,
            "document has no extractable text; scanned/image-only PDFs need OCR"
        );
        fs::write(&pdf, b"%PDF-1.7\nnot a complete PDF document\n").expect("write malformed PDF");
        let error = read_document_path(pdf.canonicalize().expect("canonicalize PDF"))
            .await
            .expect_err("reject malformed PDF");
        assert!(error.message.starts_with("cannot load PDF: "), "{error}");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn docx_xml_text_preserves_paragraphs_tabs_and_entities() {
        let xml = r#"<w:document><w:p><w:r><w:t>A &amp; B</w:t><w:tab/><w:t>C</w:t></w:r></w:p><w:p><w:t>Next</w:t></w:p></w:document>"#;
        assert_eq!(xml_text(xml), "A & B\tC\nNext\n");
    }

    #[test]
    fn limited_document_writer_stops_before_unbounded_growth() {
        let mut writer = LimitedWriter::new(4);
        assert!(writer.write_all(b"12345").is_err());
        assert_eq!(writer.bytes, b"1234");
        assert!(writer.exceeded);
    }

    #[test]
    fn docx_declared_uncompressed_xml_size_is_bounded() {
        let path =
            std::env::temp_dir().join(format!("aiolm-docx-bomb-{}.docx", uuid::Uuid::new_v4()));
        let file = fs::File::create(&path).expect("create DOCX fixture");
        let mut archive = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        archive
            .start_file("word/document.xml", options)
            .expect("start document.xml");
        archive
            .write_all(&vec![b'x'; MAX_DOCUMENT_BYTES as usize + 1])
            .expect("write oversized XML");
        archive.finish().expect("finish DOCX fixture");
        let bytes = fs::read(&path).expect("read DOCX fixture");
        let error = super::extract_docx_text(&bytes).expect_err("oversized XML must be rejected");
        assert!(error.message.contains("8 MiB"));
        let _ = fs::remove_file(path);
    }

    #[test]
    fn select_picked_files_reject_unsupported_types_without_clearing_prior_selection() {
        let root =
            std::env::temp_dir().join(format!("aiolm-pick-preserve-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let valid_doc = root.join("notes.md");
        let bad_doc = root.join("binary.exe");
        let valid_img = root.join("photo.png");
        let bad_img = root.join("clip.txt");
        for path in [&valid_doc, &bad_doc, &valid_img, &bad_img] {
            fs::write(path, b"synthetic").unwrap();
        }
        let state = AppState::default();
        let doc_grants = grants::DocumentGrants::new(root.join("doc-grants.json"));
        let grant = |path: &Path| doc_grants.grant(path);
        let selected_doc = select_picked_document(&state, valid_doc, grant).unwrap();
        assert_eq!(
            select_picked_document(&state, bad_doc, grant)
                .unwrap_err()
                .kind,
            crate::error::ErrorKind::Validation
        );
        assert_eq!(
            state
                .selected_document
                .lock()
                .unwrap()
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned())
                .as_deref(),
            Some(selected_doc.as_str())
        );

        let selected_img = select_picked_image(&state, valid_img.clone()).unwrap();
        assert_eq!(
            select_picked_image(&state, bad_img).unwrap_err().kind,
            crate::error::ErrorKind::Validation
        );
        assert_eq!(
            state
                .selected_image
                .lock()
                .unwrap()
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned())
                .as_deref(),
            Some(selected_img.as_str())
        );
        let _ = fs::remove_dir_all(root);
    }
}
