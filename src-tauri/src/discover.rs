// Hugging Face Discover/search/download support.
mod digests;
mod download;
mod pending;
mod resume;
mod snapshots;
mod updates;
use crate::error::{AppError, ErrorKind};
use futures_util::StreamExt;
#[cfg(test)]
pub use pending::PendingFile;
pub use pending::{
    discard as discard_pending_download, find as find_pending_download, list as pending_downloads,
    PendingDownload,
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
pub use snapshots::{download_snapshot, installed_snapshots};
pub(crate) use snapshots::{
    read_snapshot_manifest, read_snapshot_manifest_for_inspection, snapshot_path,
};
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::Duration;
use tauri::AppHandle;
use tokio::io::AsyncWriteExt;
pub use updates::{check_model_updates, update_model, ModelUpdateResult, ModelUpdateStatus};
pub(crate) use updates::{
    gguf_metadata, gguf_staging_owner_local_name, gguf_update_uses_companions,
    is_update_staging_dir_name,
};
use uuid::Uuid;

const HF_API: &str = "https://huggingface.co/api";
const HF_TOKEN_FILE: &str = "hf-token";
const MAX_QUERY_LENGTH: usize = 200;
const MAX_API_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_TREE_ENTRIES: usize = 50_000;
const MAX_MODEL_BYTES: u64 = 512 * 1024 * 1024 * 1024;
const DOWNLOAD_BUFFER_BYTES: usize = 1024 * 1024;
const DOWNLOAD_UPDATE_INTERVAL: Duration = Duration::from_millis(100);
const DOWNLOAD_CANCELLED: &str = "model download cancelled";

/// Sort orders the Hugging Face model API accepts. The API answers HTTP 400
/// for anything else, so the set is closed here rather than forwarded blindly.
pub const SORT_KEYS: [&str; 4] = ["downloads", "likes", "lastModified", "trendingScore"];
/// Discovery opens on what is rising on the Hub now; a request that omits the
/// order gets the same ranking the panel starts with.
pub const DEFAULT_SORT: &str = "trendingScore";

/// Properties the listing has to ask for by name. `expand` replaces the
/// default field set rather than adding to it, so every field `HfModel`
/// carries is listed here — and `gated`, which the default set omits
/// entirely, is finally reported instead of silently reading as "not gated".
const EXPAND_FIELDS: [&str; 7] = [
    "author",
    "gated",
    "downloads",
    "likes",
    "lastModified",
    "pipeline_tag",
    "tags",
];

#[derive(Serialize, Clone, Debug)]
pub struct HfModel {
    pub id: String,
    pub author: String,
    pub downloads: u64,
    pub likes: u64,
    pub last_modified: String,
    pub pipeline_tag: Option<String>,
    pub tags: Vec<String>,
    pub gated: bool,
}

#[derive(Serialize, Clone, Debug)]
pub struct HfFile {
    pub path: String,
    pub size_bytes: u64,
    pub oid: Option<String>,
    pub is_mmproj: bool,
    pub download_url: String,
    pub companions_available: bool,
}

#[derive(Serialize, Clone, Debug)]
pub struct HfSnapshotFile {
    pub path: String,
    pub size_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oid: Option<String>,
}

/// What one listing of a repository's file tree shows Discover can offer.
///
/// All fields come from one tree read. Root weights enable the whole-snapshot
/// action; safe regular Safetensors files across folders enable selection.
/// Neither certifies completeness or runtime compatibility.
#[derive(Serialize, Clone, Debug)]
pub struct HfRepositoryInspection {
    pub gguf_files: Vec<HfFile>,
    pub safetensors_files: Vec<HfSnapshotFile>,
    pub has_root_safetensors: bool,
}

/// A repository file that is already present at its download destination.
#[derive(Serialize, Clone, Debug)]
pub struct InstalledHfFile {
    /// Repository-relative path, matching `HfFile::path`.
    pub path: String,
    /// Where the file sits under the configured models directory.
    pub local_path: String,
    pub size_bytes: u64,
    /// Parts of this file's multi-part GGUF that are still absent. Empty for a
    /// single-file model and for a complete set, so a caller can tell "this
    /// file is here" from "this model is ready to run".
    pub missing_shards: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct DownloadedModel {
    pub repo_id: String,
    pub file_path: String,
    pub path: String,
    pub size_bytes: u64,
}

#[derive(Deserialize, Debug)]
struct ApiModel {
    id: String,
    #[serde(default)]
    author: String,
    #[serde(default)]
    downloads: u64,
    #[serde(default)]
    likes: u64,
    #[serde(default, rename = "lastModified")]
    last_modified: Option<String>,
    #[serde(default, rename = "pipeline_tag")]
    pipeline_tag: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default, deserialize_with = "deserialize_gated")]
    gated: bool,
}

/// The Hub reports access control as `false` or as the string naming how
/// approval works (`"auto"`, `"manual"`). Reading it as a plain bool made a
/// single gated repository fail the whole listing, so both spellings are
/// accepted and anything other than "not gated" counts as gated.
fn deserialize_gated<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<bool, D::Error> {
    Ok(match serde_json::Value::deserialize(deserializer)? {
        serde_json::Value::Bool(value) => value,
        serde_json::Value::String(value) => !matches!(
            value.to_ascii_lowercase().as_str(),
            "false" | "none" | "no" | ""
        ),
        _ => false,
    })
}

#[derive(Clone, Deserialize, Debug)]
struct ApiLfs {
    #[serde(default)]
    oid: Option<String>,
}

#[derive(Clone, Deserialize, Debug)]
struct ApiTreeEntry {
    path: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    oid: Option<String>,
    #[serde(default)]
    lfs: Option<ApiLfs>,
    #[serde(rename = "type")]
    entry_type: String,
}

fn io_error(error: &std::io::Error, message: String) -> AppError {
    let kind = match error.kind() {
        std::io::ErrorKind::NotFound => ErrorKind::NotFound,
        std::io::ErrorKind::TimedOut => ErrorKind::Timeout,
        std::io::ErrorKind::ResourceBusy | std::io::ErrorKind::AlreadyExists => ErrorKind::Busy,
        _ => ErrorKind::Internal,
    };
    AppError::new(kind, message)
}

fn network_error(error: &reqwest::Error, message: String) -> AppError {
    let kind = if error.is_timeout() {
        ErrorKind::Timeout
    } else {
        ErrorKind::Unavailable
    };
    AppError::new(kind, message)
}

fn http_error(status: reqwest::StatusCode, message: String) -> AppError {
    let kind = match status {
        reqwest::StatusCode::NOT_FOUND => ErrorKind::NotFound,
        reqwest::StatusCode::REQUEST_TIMEOUT | reqwest::StatusCode::GATEWAY_TIMEOUT => {
            ErrorKind::Timeout
        }
        reqwest::StatusCode::TOO_MANY_REQUESTS => ErrorKind::Busy,
        _ if status.is_client_error()
            && !matches!(
                status,
                reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN
            ) =>
        {
            ErrorKind::Validation
        }
        _ => ErrorKind::Unavailable,
    };
    AppError::new(kind, message)
}

fn client() -> Result<reqwest::Client, AppError> {
    reqwest::Client::builder()
        .user_agent("aiolm/0.1")
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(30))
        .redirect(crate::http_policy::https_redirect_policy(trusted_hf_host))
        .build()
        .map_err(|error| {
            network_error(&error, format!("Hugging Face client setup failed: {error}"))
        })
}

/// `reqwest`'s `timeout` covers the response body too, so the API client's 45s
/// budget would abort every multi-gigabyte model transfer mid-stream. Downloads
/// get no overall deadline and rely on the per-read timeout to catch a stall.
fn download_client() -> Result<reqwest::Client, AppError> {
    reqwest::Client::builder()
        .user_agent("aiolm/0.1")
        .connect_timeout(Duration::from_secs(30))
        .read_timeout(Duration::from_secs(60))
        .redirect(crate::http_policy::https_redirect_policy(trusted_hf_host))
        .build()
        .map_err(|error| {
            network_error(&error, format!("Hugging Face client setup failed: {error}"))
        })
}

fn trusted_hf_host(host: &str) -> bool {
    host == "huggingface.co"
        || host.ends_with(".huggingface.co")
        || host == "hf.co"
        || host.ends_with(".hf.co")
}

fn validate_response_url(response: &reqwest::Response) -> Result<(), AppError> {
    if response.url().scheme() != "https" {
        return Err(AppError::validation("Hugging Face response must use HTTPS"));
    }
    let host = response.url().host_str().unwrap_or_default();
    if trusted_hf_host(host) {
        Ok(())
    } else {
        Err(AppError::validation(format!(
            "Hugging Face redirected to an untrusted host: {host}"
        )))
    }
}

async fn bounded_response_bytes(
    response: reqwest::Response,
    limit: usize,
) -> Result<Vec<u8>, AppError> {
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(AppError::validation(format!(
            "Hugging Face response exceeds the {limit} byte limit"
        )));
    }
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| {
            network_error(
                &error,
                format!("Hugging Face response could not be read: {error}"),
            )
        })?;
        if bytes.len().saturating_add(chunk.len()) > limit {
            return Err(AppError::validation(format!(
                "Hugging Face response exceeds the {limit} byte limit"
            )));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct HfTokenStatus {
    pub configured: bool,
}

fn check_private_token_target(path: &Path) -> Result<bool, AppError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if crate::branding::is_link(&metadata) || !metadata.is_file() {
                return Err(AppError::validation(
                    "Hugging Face token path must be a regular private file, not a link or directory",
                ));
            }
            Ok(true)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(AppError::io(
            "failed to inspect Hugging Face token file",
            &error,
        )),
    }
}

fn validate_hf_token(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::validation("enter a Hugging Face access token"));
    }
    if trimmed.len() < 8
        || trimmed.len() > 512
        || !trimmed.bytes().all(|byte| byte.is_ascii_graphic())
    {
        return Err(AppError::validation(
            "Hugging Face access token format is invalid",
        ));
    }
    Ok(trimmed.to_owned())
}

fn hf_token_path() -> Result<PathBuf, AppError> {
    Ok(crate::home::resolve_aiolm_home()
        .map_err(AppError::unavailable)?
        .join(HF_TOKEN_FILE))
}

fn load_hf_token_from(path: &Path) -> Result<Option<String>, AppError> {
    if !check_private_token_target(path)? {
        return Ok(None);
    }
    let metadata = fs::symlink_metadata(path)
        .map_err(|error| AppError::io("failed to inspect Hugging Face token file", &error))?;
    if metadata.len() > 2048 {
        return Err(AppError::validation(
            "Hugging Face token file exceeds the safety limit",
        ));
    }
    let raw = fs::read_to_string(path)
        .map_err(|error| AppError::io("failed to read Hugging Face token file", &error))?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    Ok(Some(validate_hf_token(trimmed)?))
}

fn write_hf_token_to(path: &Path, token: &str) -> Result<(), AppError> {
    use std::io::Write;
    let validated = validate_hf_token(token)?;
    check_private_token_target(path)?;
    let parent = path
        .parent()
        .ok_or_else(|| AppError::validation("Hugging Face token path has no parent directory"))?;
    fs::create_dir_all(parent).map_err(|error| AppError::from_io(&error))?;
    let temp = parent.join(format!(".{HF_TOKEN_FILE}.tmp-{}", Uuid::new_v4().simple()));
    let write_result = (|| -> Result<(), AppError> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&temp)
            .map_err(|error| AppError::from_io(&error))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))
                .map_err(|error| AppError::from_io(&error))?;
        }
        file.write_all(validated.as_bytes())
            .map_err(|error| AppError::from_io(&error))?;
        file.sync_all().map_err(|error| AppError::from_io(&error))?;
        drop(file);
        crate::config::replace_atomically(&temp, path)?;
        #[cfg(unix)]
        fs::File::open(parent)
            .and_then(|dir| dir.sync_all())
            .map_err(|error| AppError::from_io(&error))?;
        Ok(())
    })();
    if write_result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    write_result
}

fn clear_hf_token_at(path: &Path) -> Result<(), AppError> {
    if !check_private_token_target(path)? {
        return Ok(());
    }
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(AppError::io("failed to clear Hugging Face token", &error)),
    }
}

pub fn token_status() -> Result<HfTokenStatus, AppError> {
    let path = hf_token_path()?;
    Ok(HfTokenStatus {
        configured: load_hf_token_from(&path)?.is_some(),
    })
}

pub fn set_token(token: &str) -> Result<HfTokenStatus, AppError> {
    let path = hf_token_path()?;
    write_hf_token_to(&path, token)?;
    Ok(HfTokenStatus { configured: true })
}

pub fn clear_token() -> Result<HfTokenStatus, AppError> {
    let path = hf_token_path()?;
    clear_hf_token_at(&path)?;
    Ok(HfTokenStatus { configured: false })
}

/// What Hugging Face answered when asked who the saved token belongs to.
/// `account` is the name the Hub reported; it stays empty when the Hub accepted
/// the token without naming an account.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct HfTokenCheck {
    pub valid: bool,
    pub account: Option<String>,
}

#[derive(Deserialize)]
struct WhoAmI {
    #[serde(default)]
    name: Option<String>,
}

/// Reads Hugging Face's answer to a `whoami-v2` request. 401 and 403 are the
/// Hub's verdict on the token itself; any other failure says nothing about the
/// token and is reported as an error instead of a rejection.
fn classify_token_check(
    status: reqwest::StatusCode,
    body: &[u8],
) -> Result<HfTokenCheck, AppError> {
    match status {
        reqwest::StatusCode::OK => {
            let who = serde_json::from_slice::<WhoAmI>(body).map_err(|_| {
                AppError::unavailable("unexpected response from Hugging Face while checking token")
            })?;
            Ok(HfTokenCheck {
                valid: true,
                account: who
                    .name
                    .map(|name| name.trim().to_owned())
                    .filter(|name| !name.is_empty()),
            })
        }
        reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN => Ok(HfTokenCheck {
            valid: false,
            account: None,
        }),
        _ => Err(http_error(
            status,
            format!("Hugging Face token check failed (HTTP {status})"),
        )),
    }
}

/// Asks Hugging Face once whether the saved token is accepted. Runs only when
/// the user requests it; saving a token never contacts the Hub.
pub async fn check_token() -> Result<HfTokenCheck, AppError> {
    let token = tokio::task::spawn_blocking(|| {
        let path = hf_token_path()?;
        load_hf_token_from(&path)
    })
    .await
    .map_err(|error| AppError::internal(format!("token read task failed: {error}")))??
    .ok_or_else(|| {
        AppError::validation("save a Hugging Face access token before checking it")
    })?;
    let response = client()?
        .get(format!("{HF_API}/whoami-v2"))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|error| {
            network_error(&error, format!("Hugging Face token check failed: {error}"))
        })?;
    validate_response_url(&response)?;
    let status = response.status();
    let body = bounded_response_bytes(response, MAX_API_RESPONSE_BYTES).await?;
    classify_token_check(status, &body)
}

pub(super) fn current_hf_token() -> Option<String> {
    let path = hf_token_path().ok()?;
    load_hf_token_from(&path).ok().flatten()
}

pub(super) fn should_send_hf_auth(url: &reqwest::Url) -> bool {
    url.scheme() == "https" && matches!(url.host_str(), Some("huggingface.co" | "hf.co"))
}

pub(super) fn apply_hf_auth(
    request: reqwest::RequestBuilder,
    url: &reqwest::Url,
) -> reqwest::RequestBuilder {
    if should_send_hf_auth(url) {
        if let Some(token) = current_hf_token() {
            return request.bearer_auth(token);
        }
    }
    request
}

pub(super) fn auth_failure_message(status: reqwest::StatusCode, has_token: bool) -> String {
    if has_token {
        format!(
            "Hugging Face rejected access (HTTP {status}). Accept the model license on huggingface.co or check your Hugging Face access token."
        )
    } else {
        format!(
            "This repository requires authentication (HTTP {status}). Accept its terms on huggingface.co and add a Hugging Face access token in Settings."
        )
    }
}

async fn decode_json<T: DeserializeOwned>(response: reqwest::Response) -> Result<T, AppError> {
    let status = response.status();
    let bytes = bounded_response_bytes(response, MAX_API_RESPONSE_BYTES).await?;
    let body = String::from_utf8(bytes).map_err(|error| {
        AppError::validation(format!("Hugging Face response was not UTF-8: {error}"))
    })?;
    if matches!(
        status,
        reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN
    ) {
        return Err(http_error(
            status,
            auth_failure_message(status, current_hf_token().is_some()),
        ));
    }
    if !status.is_success() {
        let detail = body.lines().next().unwrap_or("request failed");
        return Err(http_error(
            status,
            format!(
                "Hugging Face API {status}: {}",
                detail.chars().take(300).collect::<String>()
            ),
        ));
    }
    serde_json::from_str(&body).map_err(|error| {
        AppError::validation(format!("Hugging Face response was invalid JSON: {error}"))
    })
}

pub fn validate_repo_id(repo_id: &str) -> Result<(), AppError> {
    let value = repo_id.trim();
    let parts: Vec<&str> = value.split('/').collect();
    if parts.len() != 2
        || parts.iter().any(|part| {
            part.is_empty()
                || part.len() > 128
                || !part
                    .chars()
                    .all(|character| character.is_ascii_alphanumeric() || ".-_".contains(character))
                || part.starts_with('.')
        })
    {
        return Err(AppError::validation(
            "Hugging Face repo must use the form author/model with safe names",
        ));
    }
    Ok(())
}

pub fn validate_repo_path(file_path: &str) -> Result<(), AppError> {
    let value = file_path.trim();
    if value.is_empty() || value.starts_with('/') || value.contains('\\') {
        return Err(AppError::validation(
            "model file path is not a safe relative path",
        ));
    }
    for part in value.split('/') {
        if part.is_empty()
            || part == "."
            || part == ".."
            || part.len() > 255
            || part.ends_with('.')
            || part.ends_with(' ')
            || part.chars().any(|character| {
                character.is_control() || ['<', '>', ':', '"', '|', '?', '*'].contains(&character)
            })
        {
            return Err(AppError::validation(
                "model file path contains an unsafe component",
            ));
        }
    }
    if !value.to_ascii_lowercase().ends_with(".gguf") {
        return Err(AppError::validation("Discover only downloads GGUF files"));
    }
    Ok(())
}

fn is_mmproj(file_path: &str) -> bool {
    file_path
        .rsplit('/')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase()
        .starts_with("mmproj")
}

fn download_url_at(repo_id: &str, file_path: &str, revision: &str) -> String {
    let mut url = reqwest::Url::parse("https://huggingface.co").expect("static hub URL");
    url.path_segments_mut()
        .expect("hub URL supports path segments")
        .extend(repo_id.split('/'))
        .extend(["resolve", revision])
        .extend(file_path.split('/'));
    url.query_pairs_mut().append_pair("download", "true");
    url.into()
}

fn repo_directory(repo_id: &str) -> PathBuf {
    repo_id.split('/').fold(PathBuf::new(), |mut path, part| {
        path.push(part);
        path
    })
}

fn relative_path(file_path: &str) -> PathBuf {
    file_path.split('/').fold(PathBuf::new(), |mut path, part| {
        path.push(part);
        path
    })
}

fn models_root(models_dir: &str) -> Result<PathBuf, AppError> {
    let input = models_dir.trim();
    if input.is_empty() {
        return Err(AppError::validation("models directory is empty"));
    }
    fs::create_dir_all(input)
        .map_err(|error| io_error(&error, format!("cannot create models directory: {error}")))?;
    let root = Path::new(input)
        .canonicalize()
        .map_err(|error| io_error(&error, format!("cannot open models directory: {error}")))?;
    if !root.is_dir() {
        return Err(AppError::validation("models path is not a directory"));
    }
    Ok(root)
}

fn target_path(models_dir: &str, repo_id: &str, file_path: &str) -> Result<PathBuf, AppError> {
    validate_repo_id(repo_id)?;
    validate_repo_path(file_path)?;
    let root = models_root(models_dir)?;
    let target = root
        .join("hf")
        .join(repo_directory(repo_id))
        .join(relative_path(file_path));
    let parent = target
        .parent()
        .ok_or_else(|| AppError::validation("download destination has no parent"))?;
    fs::create_dir_all(parent)
        .map_err(|error| io_error(&error, format!("cannot create download directory: {error}")))?;
    let canonical_parent = parent.canonicalize().map_err(|error| {
        io_error(
            &error,
            format!("cannot resolve download directory: {error}"),
        )
    })?;
    if !canonical_parent.starts_with(&root) {
        return Err(AppError::validation(
            "download destination escapes the models directory",
        ));
    }
    Ok(canonical_parent.join(
        target
            .file_name()
            .ok_or_else(|| AppError::validation("download filename is empty"))?,
    ))
}

fn same_path_identity(left: &Path, right: &Path) -> bool {
    #[cfg(windows)]
    {
        let normalize = |path: &Path| {
            let value = path.to_string_lossy();
            let value = value.strip_prefix(r"\\?\").unwrap_or(value.as_ref());
            value.to_ascii_lowercase()
        };
        normalize(left) == normalize(right)
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

async fn ensure_download_parent(path: &Path) -> Result<(), AppError> {
    let parent = path
        .parent()
        .ok_or_else(|| AppError::validation("download destination has no parent"))?;
    let metadata = tokio::fs::symlink_metadata(parent).await.map_err(|error| {
        io_error(
            &error,
            format!("cannot inspect download directory: {error}"),
        )
    })?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(AppError::validation(
            "download directory must be a real directory",
        ));
    }
    let resolved = tokio::fs::canonicalize(parent).await.map_err(|error| {
        io_error(
            &error,
            format!("cannot resolve download directory: {error}"),
        )
    })?;
    if !same_path_identity(&resolved, parent) {
        return Err(AppError::validation(
            "download directory must not be a reparse point",
        ));
    }
    Ok(())
}

async fn create_staging_file(path: &Path) -> Result<tokio::fs::File, AppError> {
    ensure_download_parent(path).await?;
    match tokio::fs::symlink_metadata(path).await {
        Ok(_) => return Err(AppError::busy("download staging path already exists")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(io_error(
                &error,
                format!("cannot inspect download staging path: {error}"),
            ))
        }
    }
    tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .await
        .map_err(|error| io_error(&error, format!("cannot stage model download: {error}")))
}

async fn activate_download(part: &Path, target: &Path) -> Result<(), AppError> {
    ensure_download_parent(target).await?;
    match tokio::fs::symlink_metadata(target).await {
        Ok(_) => {
            return Err(AppError::busy(
                "a different model appeared at the download destination",
            ))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(io_error(
                &error,
                format!("cannot inspect model destination before activation: {error}"),
            ));
        }
    }
    tokio::fs::hard_link(part, target).await.map_err(|error| {
        io_error(
            &error,
            format!("cannot activate downloaded model without overwrite: {error}"),
        )
    })?;
    tokio::fs::remove_file(part).await.map_err(|error| {
        io_error(
            &error,
            format!("cannot clean up staged model download: {error}"),
        )
    })
}

/// Search format used when a caller names none: every model repository.
pub const DEFAULT_SEARCH_FORMAT: &str = "all";

/// Hub tag filters for each search format. `all` sends none, so the listing
/// covers every model repository whatever its files; MLX repositories carry
/// both the `safetensors` and `mlx` tags.
fn search_filters(format: &str) -> Result<&'static [&'static str], AppError> {
    match format {
        "all" => Ok(&[]),
        "gguf" => Ok(&["gguf"]),
        "safetensors" => Ok(&["safetensors"]),
        "mlx" => Ok(&["safetensors", "mlx"]),
        _ => Err(AppError::validation("unsupported model format")),
    }
}

/// The exact model-listing request URL, validated before anything is sent.
fn search_url(query: &str, limit: u32, sort: &str, format: &str) -> Result<reqwest::Url, AppError> {
    let filters = search_filters(format)?;
    let query = query.trim();
    if query.len() > MAX_QUERY_LENGTH || query.chars().any(char::is_control) {
        return Err(AppError::validation(
            "model search query is invalid or too long",
        ));
    }
    if !SORT_KEYS.contains(&sort) {
        return Err(AppError::validation("model sort order is not supported"));
    }
    let limit = limit.clamp(1, 50).to_string();
    let mut url = reqwest::Url::parse(&format!("{HF_API}/models")).map_err(|error| {
        AppError::validation(format!("model search request is invalid: {error}"))
    })?;
    {
        let mut pairs = url.query_pairs_mut();
        for tag in filters {
            pairs.append_pair("filter", tag);
        }
        pairs
            .append_pair("sort", sort)
            .append_pair("direction", "-1")
            .append_pair("limit", &limit);
        for field in EXPAND_FIELDS {
            pairs.append_pair("expand[]", field);
        }
        if !query.is_empty() {
            pairs.append_pair("search", query);
        }
    }
    Ok(url)
}

/// List model repositories in the requested order, narrowed to one artifact
/// format only when the caller asks for one.
///
/// An empty query is not an error: Discover opens on the catalog itself, and
/// the `search` parameter is then left off so the API returns its ranked list
/// rather than the result of matching an empty term.
pub async fn search_format(
    query: &str,
    limit: u32,
    sort: &str,
    format: &str,
) -> Result<Vec<HfModel>, AppError> {
    let url = search_url(query, limit, sort, format)?;
    let response = apply_hf_auth(client()?.get(url.clone()), &url)
        .send()
        .await
        .map_err(|error| {
            network_error(&error, format!("Hugging Face model search failed: {error}"))
        })?;
    validate_response_url(&response)?;
    let items: Vec<ApiModel> = decode_json(response).await?;
    Ok(items
        .into_iter()
        .map(|item| HfModel {
            id: item.id,
            author: item.author,
            downloads: item.downloads,
            likes: item.likes,
            last_modified: item.last_modified.unwrap_or_default(),
            pipeline_tag: item.pipeline_tag,
            tags: item.tags,
            gated: item.gated,
        })
        .collect())
}

/// Read the selected repository's file tree once and report its downloadable
/// GGUF and Safetensors files, plus the separate whole-snapshot root-weight flag.
pub async fn files(repo_id: &str) -> Result<HfRepositoryInspection, AppError> {
    validate_repo_id(repo_id)?;
    let entries = repository_tree(repo_id, "main", &AtomicBool::new(false)).await?;
    inspect_repository(repo_id, "main", &entries)
}

fn inspect_repository(
    repo_id: &str,
    revision: &str,
    entries: &[ApiTreeEntry],
) -> Result<HfRepositoryInspection, AppError> {
    Ok(HfRepositoryInspection {
        gguf_files: listed_gguf_files(repo_id, revision, entries)?,
        safetensors_files: entries
            .iter()
            .filter(|entry| {
                entry.entry_type == "file"
                    && entry.path.ends_with(".safetensors")
                    && snapshots::safe_data_file(&entry.path).is_ok()
            })
            .map(|entry| HfSnapshotFile {
                path: entry.path.clone(),
                size_bytes: entry.size,
                oid: entry
                    .lfs
                    .as_ref()
                    .and_then(|value| value.oid.clone())
                    .or_else(|| entry.oid.clone()),
            })
            .collect(),
        has_root_safetensors: has_root_safetensors(entries),
    })
}

/// The same root-weight test the snapshot planner applies, read from the
/// borrowed tree. Tags and the configured engine are never consulted.
fn has_root_safetensors(entries: &[ApiTreeEntry]) -> bool {
    entries.iter().any(|entry| {
        let root = !entry.path.contains('/');
        entry.entry_type == "file" && root && entry.path.ends_with(".safetensors")
    })
}

async fn immutable_revision(repo: &str, cancel: &AtomicBool) -> Result<String, AppError> {
    let url = reqwest::Url::parse(&format!("{HF_API}/models/{repo}/revision/main"))
        .map_err(|error| AppError::validation(error.to_string()))?;
    let response = tokio::select! {
        _ = crate::cancellation::wait_cancelled(cancel) => return Err(AppError::cancelled(DOWNLOAD_CANCELLED)),
        response = apply_hf_auth(client()?.get(url.clone()), &url).send() => response.map_err(|error| network_error(&error, error.to_string()))?
    };
    validate_response_url(&response)?;
    let metadata: serde_json::Value = tokio::select! {
        _ = crate::cancellation::wait_cancelled(cancel) => return Err(AppError::cancelled(DOWNLOAD_CANCELLED)),
        metadata = decode_json(response) => metadata?
    };
    let revision = metadata
        .get("sha")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| AppError::validation("repository did not return an immutable revision"))?;
    if revision.len() != 40 || !revision.bytes().all(|value| value.is_ascii_hexdigit()) {
        return Err(AppError::validation("invalid repository revision"));
    }
    Ok(revision.into())
}

async fn download_revision<F>(revision: Option<&str>, latest: F) -> Result<String, AppError>
where
    F: Future<Output = Result<String, AppError>>,
{
    match revision {
        Some(revision) => {
            if revision.len() != 40 || !revision.bytes().all(|value| value.is_ascii_hexdigit()) {
                return Err(AppError::validation("interrupted download has no valid immutable revision; staged bytes were retained"));
            }
            Ok(revision.to_owned())
        }
        None => latest.await,
    }
}

fn tree_next_page(
    headers: &reqwest::header::HeaderMap,
    repo: &str,
    revision: &str,
) -> Result<Option<String>, AppError> {
    let next = headers
        .get("link")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(',').find(|link| link.contains("rel=\"next\"")))
        .and_then(|link| link.trim().strip_prefix('<')?.split('>').next())
        .map(str::to_owned);
    if let Some(url) = &next {
        let parsed =
            reqwest::Url::parse(url).map_err(|error| AppError::validation(error.to_string()))?;
        if parsed.scheme() != "https"
            || parsed.host_str() != Some("huggingface.co")
            || parsed.path() != format!("/api/models/{repo}/tree/{revision}")
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err(AppError::validation("unsafe repository pagination link"));
        }
    }
    Ok(next)
}

async fn repository_tree(
    repo: &str,
    revision: &str,
    cancel: &AtomicBool,
) -> Result<Vec<ApiTreeEntry>, AppError> {
    let mut entries = Vec::new();
    let mut next = Some(format!(
        "{HF_API}/models/{repo}/tree/{revision}?recursive=true&expand=false"
    ));
    let mut visited = std::collections::HashSet::new();
    while let Some(url) = next.take() {
        if !visited.insert(url.clone()) || visited.len() > 100 {
            return Err(AppError::validation(
                "repository pagination exceeded its limit",
            ));
        }
        let parsed =
            reqwest::Url::parse(&url).map_err(|error| AppError::validation(error.to_string()))?;
        let response = tokio::select! {
            _ = crate::cancellation::wait_cancelled(cancel) => return Err(AppError::cancelled(DOWNLOAD_CANCELLED)),
            response = apply_hf_auth(client()?.get(parsed.clone()), &parsed).send() => response.map_err(|error| network_error(&error, error.to_string()))?
        };
        validate_response_url(&response)?;
        next = tree_next_page(response.headers(), repo, revision)?;
        let page: Vec<ApiTreeEntry> = tokio::select! {
            _ = crate::cancellation::wait_cancelled(cancel) => return Err(AppError::cancelled(DOWNLOAD_CANCELLED)),
            page = decode_json(response) => page?
        };
        entries.extend(page);
        if entries.len() > MAX_TREE_ENTRIES {
            return Err(AppError::validation("repository contains too many files"));
        }
    }
    Ok(entries)
}

fn listed_gguf_files(
    repo_id: &str,
    revision: &str,
    entries: &[ApiTreeEntry],
) -> Result<Vec<HfFile>, AppError> {
    // Index companion names once. A repository may list thousands of GGUF
    // variants; searching its whole tree again per row would be quadratic.
    let mut loading: std::collections::HashMap<String, std::collections::HashSet<String>> =
        std::collections::HashMap::new();
    for entry in entries {
        if entry.entry_type != "file" {
            continue;
        }
        let (directory, name) = entry.path.rsplit_once('/').unwrap_or(("", &entry.path));
        loading
            .entry(directory.into())
            .or_default()
            .insert(name.into());
    }
    entries
        .iter()
        .filter(|entry| {
            entry.entry_type == "file" && entry.path.to_ascii_lowercase().ends_with(".gguf")
        })
        .map(|entry| {
            validate_repo_path(&entry.path)?;
            let directory = entry
                .path
                .rsplit_once('/')
                .map(|(directory, _)| directory)
                .unwrap_or("");
            let local = loading
                .get(directory)
                .filter(|names| names.contains("config.json"))
                .or_else(|| loading.get(""));
            let companions_available = !is_mmproj(&entry.path)
                && shard_group(entry.path.rsplit('/').next().unwrap_or_default()).is_none()
                && local.is_some_and(|names| {
                    names.contains("config.json")
                        && (["tokenizer.json", "tokenizer.model", "spiece.model"]
                            .iter()
                            .any(|name| names.contains(*name))
                            || (names.contains("vocab.json") && names.contains("merges.txt")))
                });
            // HF stores large files in Git LFS: `oid` is the 40-char git blob
            // SHA while the real file SHA-256 lives in `lfs.oid`.
            let oid = entry
                .lfs
                .as_ref()
                .and_then(|lfs| lfs.oid.clone())
                .or_else(|| entry.oid.clone());
            Ok(HfFile {
                path: entry.path.clone(),
                size_bytes: entry.size,
                oid,
                is_mmproj: is_mmproj(&entry.path),
                download_url: download_url_at(repo_id, &entry.path, revision),
                companions_available,
            })
        })
        .collect()
}

/// GGUF's standard multi-part suffix is `-00001-of-00033.gguf` (four-digit
/// parts are accepted too). Generates the group in order, without allocating
/// names just to recognize a split model.
pub(crate) fn shard_group(name: &str) -> Option<impl Iterator<Item = String> + '_> {
    let parts = crate::model_names::parse_gguf_shard(name)?;
    Some((1..=parts.total).map(move |part| parts.format_part(part)))
}

fn installed_file_metadata(target: &Path, root: &Path) -> Option<fs::Metadata> {
    let resolved = target.canonicalize().ok()?;
    if !resolved.starts_with(root) {
        return None;
    }
    fs::metadata(resolved)
        .ok()
        .filter(|metadata| metadata.is_file())
}

/// Which parts of `target`'s multi-part set are not in the selected library.
fn missing_shards(
    target: &Path,
    root: &Path,
    groups: &mut std::collections::HashMap<PathBuf, Vec<String>>,
) -> Vec<String> {
    let Some(name) = target.file_name().and_then(|value| value.to_str()) else {
        return Vec::new();
    };
    let Some(group) = shard_group(name) else {
        return Vec::new();
    };
    let parent = target.parent().unwrap_or(Path::new(""));
    let mut group = group.peekable();
    let Some(first) = group.peek() else {
        return Vec::new();
    };
    // Every row in a split set needs the same result. Reuse it only within
    // this query; the next query must observe newly downloaded/deleted parts.
    groups
        .entry(parent.join(first))
        .or_insert_with(|| {
            group
                .filter(|part| installed_file_metadata(&parent.join(part), root).is_none())
                .collect()
        })
        .clone()
}

/// Which of `files` this machine already holds for `repo_id`.
///
/// Reports only the destination a Discover download actually writes to —
/// `<models_dir>/hf/<author>/<model>/<path>` — so a model of the same name
/// stored elsewhere in the library is never mistaken for this repository's
/// copy, and so the answer follows the configured directory rather than any
/// fixed location. Purely a read: unlike the download path it creates nothing.
pub fn installed_files(
    models_dir: &str,
    repo_id: &str,
    files: &[String],
) -> Result<Vec<InstalledHfFile>, AppError> {
    validate_repo_id(repo_id)?;
    let root = models_dir.trim();
    if root.is_empty() {
        return Err(AppError::validation("models directory is empty"));
    }
    if files.len() > MAX_TREE_ENTRIES {
        return Err(AppError::validation(
            "too many repository files to inspect safely",
        ));
    }
    // Resolve the selected library without creating it. Root aliases remain
    // valid, but a repository link must not claim files outside that library
    // which the download path would refuse to write.
    let Ok(canonical_root) = Path::new(root).canonicalize() else {
        return Ok(Vec::new());
    };
    let base = Path::new(root).join("hf").join(repo_directory(repo_id));
    let mut installed = Vec::new();
    let mut shard_groups = std::collections::HashMap::new();
    for file in files {
        if validate_repo_path(file).is_err() {
            continue;
        }
        let target = base.join(relative_path(file));
        let Some(metadata) = installed_file_metadata(&target, &canonical_root) else {
            continue;
        };
        installed.push(InstalledHfFile {
            path: file.clone(),
            local_path: target.to_string_lossy().into_owned(),
            size_bytes: metadata.len(),
            missing_shards: missing_shards(&target, &canonical_root, &mut shard_groups),
        });
    }
    Ok(installed)
}

fn expected_sha256(oid: Option<&str>) -> Option<String> {
    let value = oid?
        .strip_prefix("sha256:")
        .unwrap_or(oid?)
        .to_ascii_lowercase();
    (value.len() == 64 && value.chars().all(|character| character.is_ascii_hexdigit()))
        .then_some(value)
}

/// Hash a file that is already at a download destination. Reads are bounded by
/// the size the repository declares and checked for cancellation between
/// chunks, so verifying a resumed multi-GiB file can be stopped like a transfer.
async fn hash_existing_file<F>(
    path: &Path,
    size: u64,
    cancel: &AtomicBool,
    mut progress: F,
) -> Result<String, AppError>
where
    F: FnMut(u64),
{
    use tokio::io::AsyncReadExt;
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|error| io_error(&error, format!("cannot verify downloaded file: {error}")))?;
    let length = file
        .metadata()
        .await
        .map_err(|error| io_error(&error, format!("cannot verify downloaded file: {error}")))?
        .len();
    if length != size {
        return Err(AppError::validation(format!(
            "existing file is {length} bytes; expected {size}"
        )));
    }
    let mut hasher = Sha256::new();
    let mut buffer = vec![0_u8; DOWNLOAD_BUFFER_BYTES];
    let mut read = 0_u64;
    let mut last_progress = std::time::Instant::now();
    loop {
        if cancel.load(Ordering::Acquire) {
            return Err(AppError::cancelled(DOWNLOAD_CANCELLED));
        }
        let count = file
            .read(&mut buffer)
            .await
            .map_err(|error| io_error(&error, format!("cannot hash downloaded file: {error}")))?;
        if count == 0 {
            break;
        }
        read = read.saturating_add(count as u64);
        if read > size {
            return Err(AppError::validation(
                "existing file grew while it was verified",
            ));
        }
        hasher.update(&buffer[..count]);
        if last_progress.elapsed() >= DOWNLOAD_UPDATE_INTERVAL {
            progress(read);
            last_progress = std::time::Instant::now();
        }
    }
    if read != size {
        return Err(AppError::validation(
            "existing file shrank while it was verified",
        ));
    }
    progress(read);
    Ok(format!("{:x}", hasher.finalize()))
}

/// Records which repository served the bytes now at `target`, so a later
/// measurement can name the model's actual distributor.
///
/// Only ever called with proof: either this application just transferred the
/// file, or the file already there matched the digest the repository publishes.
/// `digest` is that published identity when one was checked; a later download
/// of the same unchanged file then skips hashing it again (`verified_before`).
/// A receipt that cannot be written costs provenance on a later run and nothing
/// else, so it never turns a finished download into a failure.
fn note_download(target: &Path, repo_id: &str, file_path: &str, digest: Option<&str>) {
    if let Ok(root) = crate::benchmark::data_root() {
        let _ = crate::benchmark::download_receipt::record_verified(
            &root, target, repo_id, file_path, digest,
        );
    }
}

/// Whether this application already proved `target`, unchanged since, against
/// the published digest `oid`, according to the receipts under `receipts`.
fn verified_before(receipts: Option<&Path>, target: &Path, oid: &str) -> bool {
    receipts
        .and_then(|root| crate::benchmark::download_receipt::verified_digest(root, target))
        .is_some_and(|recorded| digests::identities_equal(Some(&recorded), Some(oid)))
}

pub use download::download;
#[cfg(test)]
use download::download_file;
use download::{emit_progress, model_download_plan, receive_download};

#[cfg(test)]
mod tests;
