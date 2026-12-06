use super::*;

const DOWNLOAD_BUFFER_BYTES: usize = 1024 * 1024;
pub(super) const DOWNLOAD_PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

fn download_error(error: &reqwest::Error, message: String) -> AppError {
    if error.is_timeout() {
        AppError::timeout(message)
    } else {
        AppError::unavailable(message)
    }
}

pub(super) fn emit(
    app: &AppHandle,
    backend: &str,
    build: &str,
    phase: &str,
    received: f64,
    total: f64,
) {
    let _ = app.emit(
        "runtime-download-progress",
        serde_json::json!({
            "backend": backend,
            "build": build,
            "phase": phase,
            "received": received,
            "total": total
        }),
    );
}

pub(super) fn validate_download_url(url: &str) -> Result<(), AppError> {
    let parsed = reqwest::Url::parse(url)
        .map_err(|error| AppError::validation(format!("invalid download URL: {error}")))?;
    if parsed.scheme() != "https" {
        return Err(AppError::validation("runtime download URL must use HTTPS"));
    }
    let host = parsed.host_str().unwrap_or_default();
    if !trusted_runtime_host(host) {
        return Err(AppError::validation(format!(
            "runtime download host is not trusted: {host}"
        )));
    }
    Ok(())
}

/// Hosts allowed to serve the correctness gate's verification model. Kept
/// separate from the runtime download allow-list: these are model weights from
/// the model hub, not release binaries from the source forge.
fn validate_model_download_url(url: &str) -> Result<(), AppError> {
    let parsed = reqwest::Url::parse(url)
        .map_err(|error| AppError::validation(format!("invalid download URL: {error}")))?;
    if parsed.scheme() != "https" {
        return Err(AppError::validation(
            "verification model URL must use HTTPS",
        ));
    }
    let host = parsed.host_str().unwrap_or_default();
    if !trusted_model_host(host) {
        return Err(AppError::validation(format!(
            "verification model host is not trusted: {host}"
        )));
    }
    Ok(())
}

pub fn file_sha256(path: &Path) -> Result<String, AppError> {
    sha256_file(path)
}

/// Fetch a small pinned file and accept it only when it matches the expected
/// size and digest exactly. A verification model that arrived corrupted would
/// make the gate report a fault that is not in the runtime, so a mismatch is
/// discarded rather than used.
///
/// `cancel` stops the request or the body read as soon as it is set, removing
/// the partial file, so a launch cancelled during its preflight does not wait
/// for the whole file.
pub async fn download_verified(
    url: &str,
    path: &Path,
    sha256: &str,
    expected_bytes: u64,
    cancel: Option<&AtomicBool>,
) -> Result<(), AppError> {
    download_verified_with_policy(url, path, sha256, expected_bytes, cancel, true).await
}

async fn cleanup_verified_partial(path: &Path, partial: &Path) {
    let _ = tokio::fs::remove_file(partial).await;
    // Also reclaim any stale single-file `.part` left by earlier builds.
    let legacy = path.with_extension("part");
    if legacy != partial {
        let _ = tokio::fs::remove_file(&legacy).await;
    }
}

pub(super) async fn download_verified_with_policy(
    url: &str,
    path: &Path,
    sha256: &str,
    expected_bytes: u64,
    cancel: Option<&AtomicBool>,
    enforce_trusted_url: bool,
) -> Result<(), AppError> {
    if enforce_trusted_url {
        validate_model_download_url(url)?;
    }
    let partial = path.with_extension(format!("part-{}", uuid::Uuid::new_v4().simple()));
    let fetched = tokio::select! {
        biased;
        () = async {
            match cancel {
                Some(cancel) => crate::cancellation::wait_cancelled(cancel).await,
                None => std::future::pending().await,
            }
        } => Err(AppError::cancelled("verification model download cancelled")),
        written = fetch_verified_part(url, &partial, expected_bytes, enforce_trusted_url) => written,
    };
    let written = match fetched {
        Ok(written) => written,
        Err(error) => {
            cleanup_verified_partial(path, &partial).await;
            return Err(error);
        }
    };
    if cancel.is_some_and(|flag| flag.load(Ordering::Acquire)) {
        cleanup_verified_partial(path, &partial).await;
        return Err(AppError::cancelled("verification model download cancelled"));
    }
    if written != expected_bytes {
        cleanup_verified_partial(path, &partial).await;
        return Err(AppError::validation(format!(
            "verification model is {written} bytes, expected {expected_bytes}"
        )));
    }
    let partial_for_verify = partial.clone();
    let expected_sha256 = sha256.to_owned();
    let digest_check = tokio::task::spawn_blocking(move || sha256_file(&partial_for_verify))
        .await
        .map_err(|error| {
            AppError::new(
                if error.is_cancelled() {
                    crate::error::ErrorKind::Cancelled
                } else {
                    crate::error::ErrorKind::Internal
                },
                format!("verification model hash task failed: {error}"),
            )
        });
    let actual_sha256 = match digest_check {
        Ok(Ok(digest)) => digest,
        Ok(Err(error)) | Err(error) => {
            cleanup_verified_partial(path, &partial).await;
            return Err(error);
        }
    };
    if actual_sha256 != expected_sha256 {
        cleanup_verified_partial(path, &partial).await;
        return Err(AppError::validation(
            "verification model digest does not match its pinned value",
        ));
    }
    if cancel.is_some_and(|flag| flag.load(Ordering::Acquire)) {
        cleanup_verified_partial(path, &partial).await;
        return Err(AppError::cancelled("verification model download cancelled"));
    }
    if let Err(error) = tokio::fs::rename(&partial, path).await {
        cleanup_verified_partial(path, &partial).await;
        return Err(AppError::from_io(&error));
    }
    let legacy = path.with_extension("part");
    if legacy != partial {
        let _ = tokio::fs::remove_file(&legacy).await;
    }
    Ok(())
}

/// Stream the pinned file into `partial` and return the bytes written.
async fn fetch_verified_part(
    url: &str,
    partial: &Path,
    expected_bytes: u64,
    enforce_trusted_url: bool,
) -> Result<u64, AppError> {
    let response = download_http().get(url).send().await.map_err(|error| {
        download_error(
            &error,
            format!("verification model download failed: {error}"),
        )
    })?;
    if enforce_trusted_url {
        validate_model_download_url(response.url().as_str())?;
    }
    if !response.status().is_success() {
        return Err(AppError::new(
            if response.status() == reqwest::StatusCode::NOT_FOUND {
                crate::error::ErrorKind::NotFound
            } else {
                crate::error::ErrorKind::Unavailable
            },
            format!(
                "verification model download returned HTTP {}",
                response.status()
            ),
        ));
    }
    let mut stream = response.bytes_stream();
    let file = tokio::fs::File::create(partial)
        .await
        .map_err(|error| AppError::from_io(&error))?;
    let mut writer = tokio::io::BufWriter::with_capacity(DOWNLOAD_BUFFER_BYTES, file);
    let mut written: u64 = 0;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| {
            download_error(
                &error,
                format!("verification model download failed: {error}"),
            )
        })?;
        written += chunk.len() as u64;
        if written > expected_bytes {
            drop(writer);
            let _ = tokio::fs::remove_file(partial).await;
            return Err(AppError::validation(
                "verification model is larger than its pinned size",
            ));
        }
        writer
            .write_all(&chunk)
            .await
            .map_err(|error| AppError::from_io(&error))?;
    }
    writer
        .flush()
        .await
        .map_err(|error| AppError::from_io(&error))?;
    Ok(written)
}

pub(super) fn normalize_digest(value: &str) -> Result<String, AppError> {
    let hex = value.strip_prefix("sha256:").unwrap_or(value).trim();
    if hex.len() != 64 || !hex.chars().all(|character| character.is_ascii_hexdigit()) {
        return Err(AppError::validation(
            "release asset digest is not a SHA-256 value",
        ));
    }
    Ok(hex.to_ascii_lowercase())
}

pub(super) fn validate_asset_file_name(name: &str) -> Result<(), AppError> {
    let path = Path::new(name);
    if name.is_empty()
        || name.len() > 255
        || path.file_name().and_then(|value| value.to_str()) != Some(name)
        || !(name.ends_with(".zip") || name.ends_with(".tar.gz"))
        || !name
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || ".-_".contains(character))
    {
        return Err(AppError::validation(
            "release asset filename is not a safe ZIP or tar.gz basename",
        ));
    }
    Ok(())
}

pub(super) fn sha256_file(path: &Path) -> Result<String, AppError> {
    let file = fs::File::open(path).map_err(|error| AppError::from_io(&error))?;
    let mut reader = BufReader::new(file);
    let mut hasher = Sha256::new();
    std::io::copy(&mut reader, &mut hasher).map_err(|error| AppError::from_io(&error))?;
    Ok(format!("{:x}", hasher.finalize()))
}

pub(super) async fn download_to_file(
    progress: ProgressSink<'_>,
    phase: &str,
    url: &str,
    path: &Path,
    cancel: &Arc<AtomicBool>,
) -> Result<(), AppError> {
    if cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled("runtime install cancelled"));
    }
    validate_download_url(url)?;
    download_request_to_file(
        progress,
        phase,
        download_http().get(url),
        path,
        cancel,
        validate_download_url,
    )
    .await
}

pub(super) async fn download_request_to_file(
    progress: ProgressSink<'_>,
    phase: &str,
    request: reqwest::RequestBuilder,
    path: &Path,
    cancel: &Arc<AtomicBool>,
    validate_response_url: impl FnOnce(&str) -> Result<(), AppError>,
) -> Result<(), AppError> {
    download_request_to_file_with_interval(
        progress,
        phase,
        request,
        path,
        cancel,
        validate_response_url,
        DOWNLOAD_PROGRESS_INTERVAL,
    )
    .await
}

pub(super) async fn download_request_to_file_with_interval(
    progress: ProgressSink<'_>,
    phase: &str,
    request: reqwest::RequestBuilder,
    path: &Path,
    cancel: &Arc<AtomicBool>,
    validate_response_url: impl FnOnce(&str) -> Result<(), AppError>,
    interval: Duration,
) -> Result<(), AppError> {
    let response = tokio::select! {
        biased;
        _ = crate::cancellation::wait_cancelled(cancel) => {
            return Err(AppError::cancelled("runtime install cancelled"));
        }
        response = request.send() => response
            .map_err(|error| download_error(&error, format!("runtime download failed: {error}")))?,
    };
    validate_response_url(response.url().as_str())?;
    if !response.status().is_success() {
        return Err(AppError::new(
            if response.status() == reqwest::StatusCode::NOT_FOUND {
                crate::error::ErrorKind::NotFound
            } else {
                crate::error::ErrorKind::Unavailable
            },
            format!("runtime download returned HTTP {}", response.status()),
        ));
    }
    if response
        .content_length()
        .is_some_and(|size| size > MAX_ARCHIVE_BYTES)
    {
        return Err(AppError::validation(
            "runtime archive exceeds the configured size limit",
        ));
    }
    let total = response.content_length().unwrap_or(0);
    stream_response_to_file(progress, phase, response, path, 0, total, cancel, interval).await?;
    Ok(())
}

/// Stream one response body into `path`, starting at byte `start`.
///
/// The single place the runtime download loop lives, shared by fresh and
/// resumed transfers. `start` is the number of bytes already on disk: a
/// resumed transfer appends to the existing file and reports progress
/// cumulatively, so the UI sees one continuous file instead of a restart,
/// and `total` is the finished size the body is completing (the pre-existing
/// bytes plus this body for a Range reply). Cancelling or a stream error
/// leaves the bytes written so far in place - they are resumable state, not
/// garbage - and the next attempt re-requests from the flushed length. The
/// buffered tail may be dropped (at most one buffer), which is harmless.
#[allow(clippy::too_many_arguments)]
async fn stream_response_to_file(
    progress: ProgressSink<'_>,
    phase: &str,
    response: reqwest::Response,
    path: &Path,
    start: u64,
    total: u64,
    cancel: &Arc<AtomicBool>,
    interval: Duration,
) -> Result<u64, AppError> {
    let output = if start > 0 {
        tokio::fs::OpenOptions::new().append(true).open(path).await
    } else {
        tokio::fs::File::create(path).await
    }
    .map_err(|error| AppError::from_io(&error))?;
    let mut output = tokio::io::BufWriter::with_capacity(DOWNLOAD_BUFFER_BYTES, output);
    let mut received = start;
    let mut reported = start;
    let mut reported_at = tokio::time::Instant::now();
    let mut stream = response;
    loop {
        let next = stream.chunk();
        tokio::pin!(next);
        let chunk = loop {
            if received == reported {
                tokio::select! {
                    biased;
                    _ = crate::cancellation::wait_cancelled(cancel) => {
                        return Err(AppError::cancelled("runtime install cancelled"));
                    }
                    chunk = &mut next => break chunk,
                }
            } else {
                tokio::select! {
                    biased;
                    _ = crate::cancellation::wait_cancelled(cancel) => {
                        return Err(AppError::cancelled("runtime install cancelled"));
                    }
                    chunk = &mut next => break chunk,
                    () = tokio::time::sleep_until(reported_at + interval) => {
                        progress(phase, received as f64, total as f64);
                        reported = received;
                        reported_at = tokio::time::Instant::now();
                    }
                }
            }
        }
        .map_err(|error| {
            download_error(&error, format!("runtime download stream failed: {error}"))
        })?;
        let Some(chunk) = chunk else {
            break;
        };
        if cancel.load(Ordering::Acquire) {
            return Err(AppError::cancelled("runtime install cancelled"));
        }
        received = received.saturating_add(chunk.len() as u64);
        if received > MAX_ARCHIVE_BYTES {
            return Err(AppError::validation(
                "runtime archive exceeds the configured size limit",
            ));
        }
        write_download_chunk(&mut output, &chunk).await?;
        let now = tokio::time::Instant::now();
        if received != reported && (reported == start || now >= reported_at + interval) {
            progress(phase, received as f64, total as f64);
            reported = received;
            reported_at = now;
        }
    }
    if cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled("runtime install cancelled"));
    }
    output
        .flush()
        .await
        .map_err(|error| AppError::from_io(&error))?;
    if received != reported {
        progress(phase, received as f64, total as f64);
    }
    Ok(received)
}

/// Fetch one archive to a deterministic partial path, continuing the bytes
/// an earlier attempt left there, and return the completed file's size.
///
/// A partial file's name re-identifies the transfer (see `pending`), so
/// cancelling - or quitting the app - mid-download leaves bytes the next
/// install of the same runtime finds and resumes with an HTTP Range request.
/// The reply decides what becomes of them: a 206 whose `Content-Range`
/// begins exactly at the flushed length is appended to; a full 200 (the
/// range was ignored) restarts the transfer at zero on the spot, and so does
/// a 206 whose range header is missing, malformed, or starts elsewhere -
/// appending bytes from any other position could only produce a corrupt
/// archive, and its digest check would fail for a reason the server caused.
/// A 416 means the remote file is no longer than the leftover, which it
/// cannot legitimately complete, so the partial is dropped and refetched.
/// Cancellation and stream errors never delete the partial: retention is the
/// install's decision after hashing, and `note_total` records the whole-file
/// size as soon as response headers reveal it so an interrupted transfer
/// still lists a meaningful total.
pub(super) async fn download_to_file_resumable(
    progress: ProgressSink<'_>,
    phase: &str,
    url: &str,
    partial_path: &Path,
    cancel: &Arc<AtomicBool>,
    note_total: impl Fn(u64) + Send + Sync,
) -> Result<u64, AppError> {
    if cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled("runtime install cancelled"));
    }
    validate_download_url(url)?;
    download_resumable_request_to_file(
        progress,
        phase,
        &mut || download_http().get(url),
        partial_path,
        cancel,
        validate_download_url,
        Some(&note_total),
    )
    .await
}

/// The resume driver behind `download_to_file_resumable`, testable against a
/// local server: the request is rebuilt per attempt (a restart after a 416
/// or an unusable range must send a fresh plain GET), and the response-URL
/// validator is injected like the non-resumable helpers.
pub(super) async fn download_resumable_request_to_file(
    progress: ProgressSink<'_>,
    phase: &str,
    make_request: &mut (dyn FnMut() -> reqwest::RequestBuilder + Send),
    partial_path: &Path,
    cancel: &Arc<AtomicBool>,
    validate_response_url: impl Fn(&str) -> Result<(), AppError>,
    // Send + Sync: install paths run inside Tauri command futures.
    note_total: Option<&(dyn Fn(u64) + Send + Sync)>,
) -> Result<u64, AppError> {
    // One restart is allowed: if a plain request cannot produce the file
    // either, that is an error to report, not a loop to run.
    let mut restarted = false;
    loop {
        if cancel.load(Ordering::Acquire) {
            return Err(AppError::cancelled("runtime install cancelled"));
        }
        // Bytes an earlier attempt already flushed are continued, not refetched.
        let offset = tokio::fs::symlink_metadata(partial_path)
            .await
            .ok()
            .filter(|metadata| metadata.is_file())
            .map_or(0, |metadata| metadata.len());
        let mut request = make_request();
        if offset > 0 {
            request = request.header(reqwest::header::RANGE, format!("bytes={offset}-"));
        }
        let response = tokio::select! {
            biased;
            _ = crate::cancellation::wait_cancelled(cancel) => {
                return Err(AppError::cancelled("runtime install cancelled"));
            }
            response = request.send() => response
                .map_err(|error| download_error(&error, format!("runtime download failed: {error}")))?,
        };
        validate_response_url(response.url().as_str())?;
        let status = response.status();
        // Where this reply's body belongs in the file, and the whole-file
        // size its headers declare once known.
        let (start, declared_total) = match status {
            reqwest::StatusCode::PARTIAL_CONTENT if offset > 0 => {
                match parse_content_range(response.headers().get(reqwest::header::CONTENT_RANGE)) {
                    Some((range_start, total)) if range_start == offset => (offset, total),
                    // A partial reply that does not continue exactly the
                    // bytes on disk - wrong start, or a missing or malformed
                    // header - cannot be appended to; refetch whole.
                    _ if !restarted => {
                        restarted = true;
                        remove_partial(partial_path).await?;
                        continue;
                    }
                    _ => {
                        return Err(AppError::validation(format!(
                            "runtime download could not continue from byte {offset}: HTTP {status}"
                        )));
                    }
                }
            }
            reqwest::StatusCode::RANGE_NOT_SATISFIABLE if offset > 0 && !restarted => {
                restarted = true;
                remove_partial(partial_path).await?;
                continue;
            }
            // A full reply: the server ignored the range, or none was sent.
            reqwest::StatusCode::OK => (0, response.content_length()),
            _ if status.is_success() => {
                return Err(AppError::validation(format!(
                    "runtime download could not continue from byte {offset}: HTTP {status}"
                )));
            }
            _ => {
                return Err(AppError::new(
                    if status == reqwest::StatusCode::NOT_FOUND {
                        crate::error::ErrorKind::NotFound
                    } else {
                        crate::error::ErrorKind::Unavailable
                    },
                    format!("runtime download returned HTTP {status}"),
                ));
            }
        };
        let body_length = response.content_length();
        if body_length.is_some_and(|size| start.saturating_add(size) > MAX_ARCHIVE_BYTES) {
            return Err(AppError::validation(
                "runtime archive exceeds the configured size limit",
            ));
        }
        let total =
            declared_total.unwrap_or_else(|| start.saturating_add(body_length.unwrap_or(0)));
        if total > 0 {
            if let Some(note_total) = note_total {
                note_total(total);
            }
        }
        return stream_response_to_file(
            progress,
            phase,
            response,
            partial_path,
            start,
            total,
            cancel,
            DOWNLOAD_PROGRESS_INTERVAL,
        )
        .await;
    }
}

/// Parse a `Content-Range: bytes <start>-<end>/<total>` header: the byte
/// the reply starts at, and the whole-file size unless it is unknown (`*`).
/// `None` when the header is missing or malformed, which the resume driver
/// treats as "this reply cannot be appended to".
fn parse_content_range(range: Option<&reqwest::header::HeaderValue>) -> Option<(u64, Option<u64>)> {
    let (span, size) = range?
        .to_str()
        .ok()?
        .trim()
        .strip_prefix("bytes ")?
        .split_once('/')?;
    let (start, _end) = span.split_once('-')?;
    Some((start.parse().ok()?, size.parse::<u64>().ok()))
}

async fn remove_partial(path: &Path) -> Result<(), AppError> {
    match tokio::fs::remove_file(path).await {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(AppError::from_io(&error)),
    }
}

pub(super) async fn write_download_chunk<W: tokio::io::AsyncWrite + Unpin>(
    output: &mut W,
    chunk: &[u8],
) -> Result<(), AppError> {
    output
        .write_all(chunk)
        .await
        .map_err(|error| AppError::from_io(&error))
}
