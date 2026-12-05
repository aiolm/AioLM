//! Application self-update: checking this project's published GitHub releases
//! for a newer stable version and opening the verified installer that matches
//! how this copy was installed. macOS DMG and Linux DEB handoffs require the
//! user to finish installation in the system interface.
//!
//! The trust model is the one `install.ps1` already applies to a first-time
//! install. Release metadata and installer assets are fetched over HTTPS from
//! this project's own repository and GitHub's asset delivery hosts only, every
//! redirect is checked against the same host list, and an installer runs only
//! after its SHA-256 matches the digest GitHub publishes for that asset or the
//! entry for it in the release's `checksums.txt`. Nothing the renderer sends
//! is trusted beyond a plain `MAJOR.MINOR.PATCH` version string: the release,
//! its asset, its download URL and its digest are all resolved here again
//! before anything is executed.

use crate::error::AppError;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::io::BufReader;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::time::Duration;
use tokio::io::AsyncWriteExt;

/// The repository `install.ps1` and the release workflow publish installers
/// from. Updates are never fetched from anywhere else.
const RELEASE_REPOSITORY: &str = "aiolm/AioLM";
/// The release page offered to builds that cannot install an update
/// themselves. It is fixed here rather than taken from the renderer or from
/// release metadata, so the only page this app ever opens is the official one.
pub const RELEASE_PAGE_URL: &str = "https://github.com/aiolm/AioLM/releases/latest";
const PRODUCT_NAME: &str = "AioLM";
const CHECKSUMS_ASSET: &str = "checksums.txt";
const USER_AGENT: &str = concat!("aiolm/", env!("CARGO_PKG_VERSION"));

/// Release metadata is a single JSON document; nothing this app reads from the
/// API comes close to this, so a larger body is a sign the response is not the
/// one that was asked for.
const MAX_METADATA_BYTES: usize = 2 * 1024 * 1024;
/// `checksums.txt` holds one line per release asset.
const MAX_CHECKSUMS_BYTES: usize = 64 * 1024;
/// Backstop for an installer whose release metadata declares no size.
const MAX_INSTALLER_BYTES: u64 = 512 * 1024 * 1024;
/// The longest written bytes go unreported while a download waits for its
/// next read. Changes to the percentage shown are reported as they are
/// written, so this only bounds how stale the count gets on a slow or stalled
/// transfer or one of unknown size, at no more than two extra events a second.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(500);

/// Only one install may download and launch at a time, whatever the renderer
/// sends: two installers running over the same files is worse than a refusal.
static INSTALL_RUNNING: AtomicBool = AtomicBool::new(false);

pub const INSTALL_CANCELLED: &str = "application update cancelled";

/// Whether one install can still be called off. Until the verified installer
/// is about to launch, a cancel stops the release lookup or the download at
/// once (a hash in progress stops when it finishes) and the staged files are
/// removed. Launching is the point of no return: the pre-launch shutdown
/// stops running sessions and the app exits, so from then on a cancel is
/// refused rather than reported as done while the installer opens anyway.
#[derive(Debug, Default)]
pub struct InstallCancel(AtomicU8);

const INSTALL_ACTIVE: u8 = 0;
const INSTALL_CALLED_OFF: u8 = 1;
const INSTALL_LAUNCHING: u8 = 2;

impl InstallCancel {
    /// Call the install off unless its installer is already launching.
    pub fn cancel(&self) -> Result<(), AppError> {
        match self.0.compare_exchange(
            INSTALL_ACTIVE,
            INSTALL_CALLED_OFF,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) | Err(INSTALL_CALLED_OFF) => Ok(()),
            Err(_) => Err(AppError::busy(
                "the installer is already opening, so the update can no longer be cancelled",
            )),
        }
    }

    fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::Acquire) == INSTALL_CALLED_OFF
    }

    async fn cancelled(&self) {
        while !self.is_cancelled() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// Run `work` unless the install is called off first; a cancel drops it
    /// mid-request or mid-read, closing its connection and file.
    async fn unless_cancelled<T>(
        &self,
        work: impl std::future::Future<Output = Result<T, AppError>>,
    ) -> Result<T, AppError> {
        tokio::select! {
            biased;
            () = self.cancelled() => Err(AppError::cancelled(INSTALL_CANCELLED)),
            result = work => result,
        }
    }

    /// Pass the point of no return, or report the cancel that came first.
    pub(crate) fn commit_launch(&self) -> Result<(), AppError> {
        self.0
            .compare_exchange(
                INSTALL_ACTIVE,
                INSTALL_LAUNCHING,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .map(|_| ())
            .map_err(|_| AppError::cancelled(INSTALL_CANCELLED))
    }
}

/// What the startup notification and the settings panel are told about the
/// published releases. Serialised in `snake_case`, matching the IPC contract.
#[derive(serde::Serialize, Debug, Clone, PartialEq, Eq)]
pub struct UpdateStatus {
    pub current_version: String,
    /// The newest stable published version, reported even when it is the one
    /// already running so settings can say "up to date"; `null` when the
    /// latest release is a draft, a pre-release or not a stable version.
    pub latest_version: Option<String>,
    /// `latest_version` is strictly newer than `current_version`.
    pub available: bool,
    /// This build can install that update itself: a supported platform, a
    /// recognised installation, and a matching installer asset in the release
    /// with a SHA-256 digest, or a trusted `checksums.txt`, to verify it against.
    pub can_install: bool,
    pub release_url: Option<String>,
    pub published_at: Option<String>,
    pub notes: Option<String>,
}

/// Where install progress goes. Keeping this behind a callback lets the
/// download path run under `cargo test` without a Tauri window.
pub type ProgressSink<'a> = &'a (dyn Fn(&str, u64, Option<u64>) + Send + Sync);

/// The installer matching this copy's platform and installation method.
/// Windows flavours stay distinct to avoid two registered installations.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InstallKind {
    Nsis,
    Msi,
    #[cfg(any(target_os = "macos", target_os = "linux", test))]
    Dmg(InstallerArch),
    #[cfg(any(target_os = "macos", target_os = "linux", test))]
    Deb(InstallerArch),
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InstallerArch {
    X64,
    Arm64,
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn unix_install_kind(os: &str, arch: &str) -> Option<InstallKind> {
    let arch = match arch {
        "x86_64" => InstallerArch::X64,
        "aarch64" => InstallerArch::Arm64,
        _ => return None,
    };
    match os {
        "macos" => Some(InstallKind::Dmg(arch)),
        "linux" => Some(InstallKind::Deb(arch)),
        _ => None,
    }
}

#[derive(Deserialize, Clone, Debug, Default)]
struct Release {
    #[serde(default)]
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    assets: Vec<ReleaseAsset>,
}

#[derive(Deserialize, Clone, Debug)]
struct ReleaseAsset {
    name: String,
    browser_download_url: String,
    /// `sha256:<hex>`, published by GitHub for assets uploaded through the
    /// release API.
    #[serde(default)]
    digest: Option<String>,
    #[serde(default)]
    size: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Version {
    major: u64,
    minor: u64,
    patch: u64,
}

impl std::fmt::Display for Version {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}.{}.{}", self.major, self.minor, self.patch)
    }
}

/// The latest published release, reduced to what the renderer is told.
struct LatestRelease {
    version: String,
    newer: bool,
    release_url: Option<String>,
    published_at: Option<String>,
    notes: Option<String>,
}

/// Parse a stable `MAJOR.MINOR.PATCH` version numerically rather than by text,
/// so 0.1.10 is newer than 0.1.9. Pre-release and build metadata (`1.2.3-rc.1`,
/// `1.2.3+build`) are deliberately unparseable: this updater only ever offers
/// the stable releases the release workflow publishes.
fn parse_version(value: &str) -> Result<Version, String> {
    let text = value.strip_prefix('v').unwrap_or(value);
    let invalid = || format!("{value} is not a stable MAJOR.MINOR.PATCH release version");
    let parts: Vec<&str> = text.split('.').collect();
    if parts.len() != 3 {
        return Err(invalid());
    }
    let mut numbers = [0_u64; 3];
    for (slot, part) in numbers.iter_mut().zip(parts) {
        // Nine digits keep every component inside u64 while still allowing any
        // version this project could plausibly publish.
        if part.is_empty() || part.len() > 9 || !part.chars().all(|value| value.is_ascii_digit()) {
            return Err(invalid());
        }
        *slot = part.parse::<u64>().map_err(|_| invalid())?;
    }
    Ok(Version {
        major: numbers[0],
        minor: numbers[1],
        patch: numbers[2],
    })
}

/// The version the renderer asks to install becomes part of a GitHub tag URL,
/// so it is accepted only in the exact canonical form this app reports: plain
/// digits and dots, no `v` prefix, no padding, nothing else.
fn parse_requested_version(value: &str) -> Result<Version, String> {
    let version = parse_version(value)?;
    if version.to_string() != value {
        return Err(format!(
            "{value} is not a stable MAJOR.MINOR.PATCH release version"
        ));
    }
    Ok(version)
}

/// Exact Tauri bundle names; never substitute an asset for another architecture.
fn installer_asset_name(kind: InstallKind, version: &str) -> String {
    match kind {
        InstallKind::Nsis => format!("{PRODUCT_NAME}_{version}_x64-setup.exe"),
        InstallKind::Msi => format!("{PRODUCT_NAME}_{version}_x64_en-US.msi"),
        #[cfg(any(target_os = "macos", target_os = "linux", test))]
        InstallKind::Dmg(arch) => format!(
            "{PRODUCT_NAME}_{version}_{}.dmg",
            match arch {
                InstallerArch::X64 => "x64",
                InstallerArch::Arm64 => "aarch64",
            }
        ),
        #[cfg(any(target_os = "macos", target_os = "linux", test))]
        InstallKind::Deb(arch) => format!(
            "{PRODUCT_NAME}_{version}_{}.deb",
            match arch {
                InstallerArch::X64 => "amd64",
                InstallerArch::Arm64 => "arm64",
            }
        ),
    }
}

fn find_asset<'a>(assets: &'a [ReleaseAsset], name: &str) -> Result<&'a ReleaseAsset, String> {
    assets
        .iter()
        .find(|asset| asset.name == name)
        .ok_or_else(|| format!("release does not publish the installer asset {name}"))
}

/// Whether `install` could actually run for this release: a platform with a
/// published installer, an installation this app recognises, an asset for
/// that installer with a download URL this app is willing to fetch, and a
/// digest source `expected_digest` would not refuse before any request: the
/// asset's own digest when it carries one, otherwise the release's first
/// `checksums.txt` asset on a trusted URL. That file's entry, and the
/// installer's hash, can only be checked when `install` downloads them.
fn installable(kind: Option<InstallKind>, assets: &[ReleaseAsset], version: &str) -> bool {
    kind.is_some_and(|kind| {
        find_asset(assets, &installer_asset_name(kind, version)).is_ok_and(|asset| {
            validate_asset_url(&asset.browser_download_url).is_ok()
                && match asset.digest.as_deref() {
                    Some(digest) => normalize_digest(digest).is_ok(),
                    None => find_asset(assets, CHECKSUMS_ASSET).is_ok_and(|checksums| {
                        validate_asset_url(&checksums.browser_download_url).is_ok()
                    }),
                }
        })
    })
}

/// Reduce a release document to what the UI is told, without offering drafts,
/// pre-releases or tags that are not stable versions.
fn stable_release(current: Version, release: &Release) -> Option<LatestRelease> {
    if release.draft || release.prerelease {
        return None;
    }
    let version = parse_version(&release.tag_name).ok()?;
    Some(LatestRelease {
        newer: version > current,
        version: version.to_string(),
        release_url: release
            .html_url
            .as_deref()
            .filter(|url| validate_release_page_url(url).is_ok())
            .map(str::to_owned),
        published_at: release.published_at.clone(),
        notes: release
            .body
            .as_deref()
            .map(str::trim)
            .filter(|notes| !notes.is_empty())
            .map(str::to_owned),
    })
}

/// Hosts GitHub serves this project's release metadata and assets from. Used
/// for every redirect hop as well as the URLs the API hands back.
fn trusted_host(url: &reqwest::Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    let host = url.host_str().unwrap_or_default();
    host == "api.github.com"
        || host == "github.com"
        || host == "objects.githubusercontent.com"
        || host.ends_with(".githubusercontent.com")
}

/// Release assets are served from this repository's own download path or from
/// GitHub's asset delivery hosts; anything else ends the transfer.
fn validate_asset_url(url: &str) -> Result<(), String> {
    let parsed =
        reqwest::Url::parse(url).map_err(|error| format!("invalid release asset URL: {error}"))?;
    if parsed.scheme() != "https" {
        return Err("release asset URL must use HTTPS".into());
    }
    let host = parsed.host_str().unwrap_or_default();
    if host == "github.com" {
        let prefix = format!("/{RELEASE_REPOSITORY}/releases/download/");
        if !parsed.path().starts_with(&prefix) {
            return Err(format!(
                "release asset URL does not belong to {RELEASE_REPOSITORY}: {url}"
            ));
        }
        return Ok(());
    }
    if host == "objects.githubusercontent.com" || host.ends_with(".githubusercontent.com") {
        return Ok(());
    }
    Err(format!("release asset host is not trusted: {host}"))
}

/// The page the UI offers when this app cannot install the update itself. It
/// is handed to the renderer, so it is pinned to this repository's releases.
fn validate_release_page_url(url: &str) -> Result<(), String> {
    let parsed =
        reqwest::Url::parse(url).map_err(|error| format!("invalid release page URL: {error}"))?;
    if parsed.scheme() != "https" || parsed.host_str() != Some("github.com") {
        return Err("release page URL must be an HTTPS github.com URL".into());
    }
    if !parsed
        .path()
        .starts_with(&format!("/{RELEASE_REPOSITORY}/releases"))
    {
        return Err(format!(
            "release page URL does not belong to {RELEASE_REPOSITORY}"
        ));
    }
    Ok(())
}

fn trusted_redirects() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 5 {
            attempt.error("release request followed too many redirects")
        } else if trusted_host(attempt.url()) {
            attempt.follow()
        } else {
            attempt.error("release request was redirected to an untrusted host")
        }
    })
}

fn metadata_http() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .timeout(Duration::from_secs(30))
        .redirect(trusted_redirects())
        .build()
        .expect("static HTTP client configuration must be valid")
}

/// Installers run to tens of megabytes, so the API client's whole-request
/// budget would abort a slow but healthy transfer. A stalled connection is
/// caught by the per-read timeout instead.
fn download_http() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .connect_timeout(Duration::from_secs(30))
        .read_timeout(Duration::from_secs(60))
        .redirect(trusted_redirects())
        .build()
        .expect("static HTTP client configuration must be valid")
}

fn network_error(error: reqwest::Error, message: String) -> AppError {
    if error.is_timeout() {
        AppError::timeout(message)
    } else {
        AppError::unavailable(message)
    }
}

async fn bounded_text(
    response: reqwest::Response,
    limit: usize,
    label: &str,
) -> Result<String, AppError> {
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(AppError::unavailable(format!(
            "{label} response exceeds its size limit"
        )));
    }
    let mut bytes = Vec::new();
    let mut stream = response;
    while let Some(chunk) = stream.chunk().await.map_err(|error| {
        let message = format!("{label} response failed: {error}");
        network_error(error, message)
    })? {
        if bytes.len().saturating_add(chunk.len()) > limit {
            return Err(AppError::unavailable(format!(
                "{label} response exceeds its size limit"
            )));
        }
        bytes.extend_from_slice(&chunk);
    }
    String::from_utf8(bytes)
        .map_err(|error| AppError::unavailable(format!("{label} response was not UTF-8: {error}")))
}

fn api_error(status: reqwest::StatusCode, body: &str) -> String {
    let message = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|value| {
            value
                .get("message")
                .and_then(|message| message.as_str())
                .map(str::to_owned)
        })
        .unwrap_or_else(|| body.lines().next().unwrap_or("request failed").to_owned());
    format!("GitHub API {status}: {message}")
}

/// Turn one release API response into a document, into "no such release", or
/// into an error.
///
/// GitHub answers 404 both for a repository that has never published a release
/// and for a tag that does not exist, so the two callers decide what that
/// means: a missing "latest" release is simply nothing to offer, while a
/// missing tag for a version the renderer asked to install is a failure.
fn release_from_response(
    status: reqwest::StatusCode,
    body: &str,
) -> Result<Option<Release>, String> {
    if status == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !status.is_success() {
        return Err(api_error(status, body));
    }
    serde_json::from_str(body)
        .map(Some)
        .map_err(|error| format!("invalid GitHub release response: {error}"))
}

async fn fetch_release(path: &str) -> Result<Option<Release>, AppError> {
    let url = format!("https://api.github.com/repos/{RELEASE_REPOSITORY}/{path}");
    let response = metadata_http()
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|error| {
            let message = format!("release lookup failed: {error}");
            network_error(error, message)
        })?;
    let status = response.status();
    let body = bounded_text(response, MAX_METADATA_BYTES, "release metadata").await?;
    release_from_response(status, &body).map_err(AppError::unavailable)
}

fn normalize_digest(value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    let hex = trimmed.strip_prefix("sha256:").unwrap_or(trimmed);
    if hex.len() != 64 || !hex.chars().all(|value| value.is_ascii_hexdigit()) {
        return Err("release asset digest is not a SHA-256 value".into());
    }
    Ok(hex.to_ascii_lowercase())
}

/// Read one `<sha256>  <asset name>` line out of a release's `checksums.txt`.
fn digest_from_checksums(text: &str, asset_name: &str) -> Option<String> {
    text.lines().find_map(|line| {
        let mut fields = line.split_whitespace();
        let hash = fields.next()?;
        let name = fields.next()?;
        if fields.next().is_some() || name != asset_name {
            return None;
        }
        normalize_digest(hash).ok()
    })
}

/// The digest an installer must match before it is allowed to run: GitHub's
/// own asset digest when the release carries one, otherwise the release's
/// `checksums.txt` entry for exactly that asset.
async fn expected_digest(
    asset: &ReleaseAsset,
    assets: &[ReleaseAsset],
) -> Result<String, AppError> {
    if let Some(digest) = asset.digest.as_deref() {
        return normalize_digest(digest).map_err(AppError::validation);
    }
    let checksums = find_asset(assets, CHECKSUMS_ASSET).map_err(|_| {
        AppError::not_found(format!(
            "release publishes no SHA-256 digest for {} and no {CHECKSUMS_ASSET}; refusing an unverified installer",
            asset.name
        ))
    })?;
    validate_asset_url(&checksums.browser_download_url).map_err(AppError::validation)?;
    let response = download_http()
        .get(&checksums.browser_download_url)
        .send()
        .await
        .map_err(|error| {
            let message = format!("{CHECKSUMS_ASSET} download failed: {error}");
            network_error(error, message)
        })?;
    validate_asset_url(response.url().as_str()).map_err(AppError::validation)?;
    if !response.status().is_success() {
        let kind = if response.status() == reqwest::StatusCode::NOT_FOUND {
            crate::error::ErrorKind::NotFound
        } else {
            crate::error::ErrorKind::Unavailable
        };
        return Err(AppError::new(
            kind,
            format!(
                "{CHECKSUMS_ASSET} download returned HTTP {}",
                response.status()
            ),
        ));
    }
    let text = bounded_text(response, MAX_CHECKSUMS_BYTES, CHECKSUMS_ASSET).await?;
    digest_from_checksums(&text, &asset.name).ok_or_else(|| {
        AppError::not_found(format!(
            "{CHECKSUMS_ASSET} has no SHA-256 entry for {}; refusing an unverified installer",
            asset.name
        ))
    })
}

fn open_installer(path: &Path) -> Result<std::fs::File, AppError> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    // Keep the hashed file locked against replacement and writes until the
    // Windows launcher has opened it. System package openers on Unix require
    // a pathname, so those platforms re-verify immediately before handoff.
    #[cfg(windows)]
    std::os::windows::fs::OpenOptionsExt::share_mode(&mut options, 1);
    options
        .open(path)
        .map_err(|error| AppError::from_io(&error))
}

fn sha256_reader(file: &std::fs::File) -> Result<String, AppError> {
    let mut reader = BufReader::new(file);
    let mut hasher = Sha256::new();
    std::io::copy(&mut reader, &mut hasher).map_err(|error| AppError::from_io(&error))?;
    Ok(format!("{:x}", hasher.finalize()))
}

fn sha256_file(path: &Path) -> Result<String, AppError> {
    sha256_reader(&open_installer(path)?)
}

fn launch_verified_installer(
    kind: InstallKind,
    path: &Path,
    expected: &str,
) -> Result<(), AppError> {
    let file = open_installer(path)?;
    let actual = sha256_reader(&file)?;
    if actual != expected {
        return Err(AppError::validation(format!(
            "installer SHA-256 mismatch: expected {expected}, got {actual}"
        )));
    }
    // `file` stays open across the launch, including its Windows sharing lock.
    launch_installer(kind, path)
}

fn create_installer_file(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)
}

async fn download_installer(
    progress: ProgressSink<'_>,
    url: &str,
    path: &Path,
    limit: u64,
) -> Result<u64, AppError> {
    let response = download_http().get(url).send().await.map_err(|error| {
        let message = format!("installer download failed: {error}");
        network_error(error, message)
    })?;
    validate_asset_url(response.url().as_str()).map_err(AppError::validation)?;
    if !response.status().is_success() {
        let kind = if response.status() == reqwest::StatusCode::NOT_FOUND {
            crate::error::ErrorKind::NotFound
        } else {
            crate::error::ErrorKind::Unavailable
        };
        return Err(AppError::new(
            kind,
            format!("installer download returned HTTP {}", response.status()),
        ));
    }
    let total = response.content_length();
    if total.is_some_and(|length| length > limit) {
        return Err(AppError::validation(
            "installer download is larger than the release declares",
        ));
    }
    let file = tokio::fs::File::from_std(
        create_installer_file(path)
            .map_err(|error| AppError::io("could not write the downloaded installer", &error))?,
    );
    let writer = tokio::io::BufWriter::with_capacity(1024 * 1024, file);
    write_installer(progress, response, writer, total, limit, PROGRESS_INTERVAL).await
}

/// Stream an already validated installer response into `file`.
///
/// Every chunk is still checked against `limit` before it is written, but a
/// body can arrive in many chunks and each report becomes one event to the
/// renderer, which shows only a whole percentage of a known `total` and an
/// indeterminate bar otherwise. So a report is made for the first bytes, for
/// each write that changes the percentage the renderer shows, and otherwise
/// once `interval` has passed since the last one. The interval is checked as
/// each chunk is written and, by a timer, while the next read is pending; a
/// write or flush that is itself slow delays a report by its own duration.
/// A report only ever counts bytes `write_all` has confirmed, never a chunk
/// that was refused, and whatever is still unreported when the body ends or
/// fails is reported once before returning. The last report is therefore the
/// confirmed byte count: a failed write may have left more in the file, and on
/// a failure the report says only how far the download got. The timer belongs
/// to this future, so nothing is reported once it returns or is dropped.
async fn write_installer<W: tokio::io::AsyncWrite + Unpin>(
    progress: ProgressSink<'_>,
    mut response: reqwest::Response,
    mut file: W,
    total: Option<u64>,
    limit: u64,
    interval: Duration,
) -> Result<u64, AppError> {
    // The percentage the settings panel shows, computed the same way in
    // floating point: `Math.min(100, Math.floor(downloaded / total * 100))`.
    let percent = |bytes: u64| {
        total
            .filter(|&total| total > 0)
            .map(|total| (bytes as f64 / total as f64 * 100.0).floor().min(100.0) as u64)
    };
    let mut received = 0_u64;
    let mut reported = 0_u64;
    let mut reported_at = tokio::time::Instant::now();
    let streamed = loop {
        let next = response.chunk();
        tokio::pin!(next);
        // A timer that fires keeps polling the same read: the client's
        // per-read timeout lives in the body and restarts only on a frame.
        let chunk = loop {
            if received == reported {
                break next.await;
            }
            tokio::select! {
                biased;
                chunk = &mut next => break chunk,
                () = tokio::time::sleep_until(reported_at + interval) => {
                    progress("downloading", received, total);
                    reported = received;
                    reported_at = tokio::time::Instant::now();
                }
            }
        };
        let chunk = match chunk {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break Ok(()),
            Err(error) => {
                let message = format!("installer download failed: {error}");
                break Err(network_error(error, message));
            }
        };
        let written = received.saturating_add(chunk.len() as u64);
        if written > limit {
            break Err(AppError::validation(
                "installer download is larger than the release declares",
            ));
        }
        if let Err(error) = file.write_all(&chunk).await {
            break Err(AppError::io(
                "could not write the downloaded installer",
                &error,
            ));
        }
        received = written;
        let now = tokio::time::Instant::now();
        if received != reported
            && (reported == 0
                || percent(received) != percent(reported)
                || now >= reported_at + interval)
        {
            progress("downloading", received, total);
            reported = received;
            reported_at = now;
        }
    };
    if received != reported {
        progress("downloading", received, total);
    }
    streamed?;
    file.flush()
        .await
        .map_err(|error| AppError::io("could not write the downloaded installer", &error))?;
    Ok(received)
}

/// A fresh private directory under `<home>/updates`. The installer keeps
/// running after this process exits, so the directory is removed here only
/// when the update fails before launch; later starts reclaim it through
/// [`purge_stale_update_directories`].
fn update_directory() -> Result<PathBuf, AppError> {
    update_directory_in(&crate::home::resolve_aiolm_home()?)
}

const UPDATES_DIRECTORY: &str = "updates";
/// A launched installer may still be running (or relaunching the app) shortly
/// after startup, so only staging older than this is reclaimed.
const STALE_UPDATE_AGE: Duration = Duration::from_secs(60 * 60);

fn private_directory_builder() -> std::fs::DirBuilder {
    let builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    let mut builder = builder;
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder
}

fn update_directory_in(home: &Path) -> Result<PathBuf, AppError> {
    let root = home.join(UPDATES_DIRECTORY);
    let mut root_builder = private_directory_builder();
    root_builder.recursive(true);
    root_builder
        .create(&root)
        .map_err(|error| AppError::io("could not create the update download directory", &error))?;
    let directory = root.join(uuid::Uuid::new_v4().simple().to_string());
    private_directory_builder()
        .create(&directory)
        .map_err(|error| AppError::io("could not create the update download directory", &error))?;
    Ok(directory)
}

/// Remove installer staging left by earlier successful updates. Entries that
/// are recent, still in use (Windows keeps a running installer locked) or
/// unreadable are kept and retried on a later start.
pub fn purge_stale_update_directories() {
    if let Ok(home) = crate::home::resolve_aiolm_home() {
        purge_stale_update_directories_in(&home, STALE_UPDATE_AGE, std::time::SystemTime::now());
    }
}

fn purge_stale_update_directories_in(
    home: &Path,
    older_than: Duration,
    now: std::time::SystemTime,
) {
    let Ok(entries) = std::fs::read_dir(home.join(UPDATES_DIRECTORY)) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        let stale = metadata
            .modified()
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age >= older_than);
        if stale && metadata.is_dir() {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

struct InstallGuard {
    release_on_drop: bool,
}

impl InstallGuard {
    fn acquire() -> Result<Self, AppError> {
        INSTALL_RUNNING
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| Self {
                release_on_drop: true,
            })
            .map_err(|_| AppError::busy("an application update is already being installed"))
    }

    /// Keep the latch closed for the rest of this process's life.
    ///
    /// Once an installer is running the app is on its way out, but the window
    /// is still up until the deferred shutdown completes. Releasing the latch
    /// when `install` returns would let a second invoke from that window start
    /// a second installer over the same files, so a launched installer keeps
    /// it: only a failure before the launch hands it back.
    fn hold_until_exit(mut self) {
        self.release_on_drop = false;
    }
}

impl Drop for InstallGuard {
    fn drop(&mut self) {
        if self.release_on_drop {
            INSTALL_RUNNING.store(false, Ordering::Release);
        }
    }
}

#[cfg(windows)]
pub fn detect_install_kind() -> Result<InstallKind, AppError> {
    windows_install::detect()
}

#[cfg(target_os = "macos")]
pub fn detect_install_kind() -> Result<InstallKind, AppError> {
    let executable = std::env::current_exe()
        .and_then(std::fs::canonicalize)
        .map_err(|error| AppError::io("could not locate the running executable", &error))?;
    let home = std::env::home_dir().and_then(|path| path.canonicalize().ok());
    if !mac_install_location(&executable, home.as_deref()) {
        return Err(AppError::unavailable("this copy is not installed in an Applications folder; install the macOS update from the release page instead"));
    }
    unix_install_kind("macos", std::env::consts::ARCH).ok_or_else(|| {
        AppError::unavailable("this macOS architecture has no supported update installer")
    })
}

#[cfg(any(target_os = "macos", test))]
fn mac_install_location(executable: &Path, home: Option<&Path>) -> bool {
    let relative = Path::new("AioLM.app")
        .join("Contents")
        .join("MacOS")
        .join("aiolm");
    // Requiring an installed location excludes mounted DMGs, App Translocation
    // and development bundles, which must use the release-page fallback.
    executable == Path::new("/Applications").join(&relative)
        || home.is_some_and(|home| executable == home.join("Applications").join(&relative))
}

#[cfg(target_os = "linux")]
pub fn detect_install_kind() -> Result<InstallKind, AppError> {
    linux_install::detect()
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
pub fn detect_install_kind() -> Result<InstallKind, AppError> {
    Err(AppError::unavailable(
        "this platform has no supported update installer; use the release page instead",
    ))
}

async fn installed_kind() -> Result<InstallKind, AppError> {
    tokio::task::spawn_blocking(detect_install_kind)
        .await
        .map_err(|error| AppError::internal(format!("installation detection failed: {error}")))?
}

#[cfg(windows)]
fn launch_installer(kind: InstallKind, path: &Path) -> Result<(), AppError> {
    windows_install::launch(kind, path)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn launch_installer(kind: InstallKind, path: &Path) -> Result<(), AppError> {
    let program = match (std::env::consts::OS, kind) {
        ("macos", InstallKind::Dmg(_)) => "/usr/bin/open",
        ("linux", InstallKind::Deb(_)) => "/usr/bin/xdg-open",
        _ => {
            return Err(AppError::validation(
                "installer does not match the running platform",
            ))
        }
    };
    use std::os::unix::process::CommandExt;
    let mut command = crate::procutil::std_command(program);
    command
        .arg(path)
        .process_group(0)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    // The app's managed-process shutdown already ran. The system installer
    // must outlive it, so it is deliberately not an OwnedChild/transient task.
    let mut child = command.spawn().map_err(|error| {
        AppError::unavailable(format!("could not open the verified installer: {error}"))
    })?;
    let deadline = std::time::Instant::now() + Duration::from_secs(1);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => return Err(AppError::unavailable(format!("the system could not open the installer ({status}); install the update from the release page"))),
            Err(error) => return Err(AppError::io("could not check the installer launcher", &error)),
            Ok(None) if std::time::Instant::now() >= deadline => return Ok(()),
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
        }
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn launch_installer(_kind: InstallKind, _path: &Path) -> Result<(), AppError> {
    Err(AppError::unavailable(
        "this platform has no supported update installer",
    ))
}

// Tauri derives the Debian control Package from the product's kebab-case name.
#[cfg(any(target_os = "linux", test))]
const DEB_PACKAGE_NAME: &str = "aio-lm";

#[cfg(any(target_os = "linux", test))]
fn deb_architecture(arch: InstallerArch) -> &'static str {
    match arch {
        InstallerArch::X64 => "amd64",
        InstallerArch::Arm64 => "arm64",
    }
}

#[cfg(any(target_os = "linux", test))]
fn deb_package_owner(output: &str, executable: &Path, arch: InstallerArch) -> Option<String> {
    let qualified = format!("{DEB_PACKAGE_NAME}:{}", deb_architecture(arch));
    let mut owners = output.lines().filter_map(|line| {
        let (package, path) = line.split_once(": ")?;
        (Path::new(path) == executable && (package == DEB_PACKAGE_NAME || package == qualified))
            .then(|| package.to_owned())
    });
    let owner = owners.next()?;
    owners.next().is_none().then_some(owner)
}

#[cfg(any(target_os = "linux", test))]
fn deb_status_matches(output: &str, arch: InstallerArch) -> bool {
    let fields = output.trim().split('\t').collect::<Vec<_>>();
    fields == [DEB_PACKAGE_NAME, "installed", deb_architecture(arch)]
}

#[cfg(target_os = "linux")]
mod linux_install;

/// What the startup notification and the settings panel call. It never
/// downloads or installs anything: an install always starts from an explicit
/// request carrying the version to install.
pub async fn check(current_version: &str) -> Result<UpdateStatus, AppError> {
    let current = parse_version(current_version).map_err(AppError::validation)?;
    // GitHub's "latest" release is already the newest non-draft,
    // non-pre-release one; `stable_release` re-checks both flags rather than
    // relying on that.
    // A repository with no published release answers 404 here, which is not a
    // failure: there is simply nothing to offer yet.
    let Some(release) = fetch_release("releases/latest").await? else {
        return Ok(UpdateStatus {
            current_version: current.to_string(),
            latest_version: None,
            available: false,
            can_install: false,
            release_url: None,
            published_at: None,
            notes: None,
        });
    };
    let Some(latest) = stable_release(current, &release) else {
        return Ok(UpdateStatus {
            current_version: current.to_string(),
            latest_version: None,
            available: false,
            can_install: false,
            release_url: None,
            published_at: None,
            notes: None,
        });
    };
    let can_install = latest.newer
        && installable(
            installed_kind().await.ok(),
            &release.assets,
            &latest.version,
        );
    Ok(UpdateStatus {
        current_version: current.to_string(),
        latest_version: Some(latest.version),
        available: latest.newer,
        can_install,
        release_url: latest.release_url,
        published_at: latest.published_at,
        notes: latest.notes,
    })
}

/// Download and start the installer for `requested_version`.
///
/// Only the version string crosses from the renderer. The release is looked up
/// again here, its draft and pre-release flags and its tag are re-checked, the
/// asset is chosen by the name the release workflow publishes for this
/// installation's flavour, and the file is hashed against the release's digest
/// before the installer is allowed to start. Returns once the installer has
/// been launched; the caller shuts the app down so the installer can replace
/// the files this process holds open. A launched installer keeps the
/// single-install latch closed until this process is gone.
///
/// `before_launch` runs after the installer hash matches and before the
/// installer spawns, so the caller can stop its managed servers and jobs
/// deterministically before the installer's "application is running" check can
/// force-kill this process. Failures before that point (a download, a hash, a
/// missing release) return without calling it, leaving running sessions
/// untouched; if the spawn itself fails the app stays open with an error.
///
/// `cancel` calls the install off up to that same point, and is refused from
/// it on; see [`InstallCancel`].
pub async fn install(
    progress: ProgressSink<'_>,
    requested_version: &str,
    current_version: &str,
    before_launch: Option<Box<dyn FnOnce() + Send + 'static>>,
    cancel: &InstallCancel,
) -> Result<(), AppError> {
    let guard = InstallGuard::acquire()?;
    let current = parse_version(current_version).map_err(AppError::validation)?;
    let requested = parse_requested_version(requested_version).map_err(AppError::validation)?;
    if requested <= current {
        return Err(AppError::validation(format!(
            "{PRODUCT_NAME} {requested} is not newer than the installed {current}"
        )));
    }
    let kind = cancel.unless_cancelled(installed_kind()).await?;
    // Unlike the "latest" lookup, a missing tag here is a failure: the
    // renderer asked to install a version that this repository does not
    // publish.
    let release = cancel
        .unless_cancelled(fetch_release(&format!("releases/tags/v{requested}")))
        .await?
        .ok_or_else(|| {
            AppError::not_found(format!(
                "release v{requested} is not published by {RELEASE_REPOSITORY}"
            ))
        })?;
    if release.draft || release.prerelease {
        return Err(AppError::validation(format!(
            "release v{requested} is a draft or pre-release and is not offered as an update"
        )));
    }
    if parse_version(&release.tag_name).ok() != Some(requested) {
        return Err(AppError::validation(format!(
            "release v{requested} is published under the unexpected tag {}",
            release.tag_name
        )));
    }
    let name = installer_asset_name(kind, &requested.to_string());
    let asset = find_asset(&release.assets, &name).map_err(AppError::not_found)?;
    validate_asset_url(&asset.browser_download_url).map_err(AppError::validation)?;
    let expected = cancel
        .unless_cancelled(expected_digest(asset, &release.assets))
        .await?;
    let limit = if asset.size == 0 {
        MAX_INSTALLER_BYTES
    } else {
        asset.size.min(MAX_INSTALLER_BYTES)
    };

    let directory = update_directory()?;
    let installer = directory.join(&name);
    let result = async {
        progress("downloading", 0, (asset.size > 0).then_some(asset.size));
        let received = cancel
            .unless_cancelled(download_installer(
                progress,
                &asset.browser_download_url,
                &installer,
                limit,
            ))
            .await?;
        if asset.size > 0 && received != asset.size {
            return Err(AppError::validation(format!(
                "downloaded installer is {received} bytes, but the release declares {}",
                asset.size
            )));
        }
        progress("verifying", received, Some(received));
        let hash_path = installer.clone();
        let actual = tokio::task::spawn_blocking(move || sha256_file(&hash_path))
            .await
            .map_err(|error| {
                AppError::internal(format!("installer hash task failed: {error}"))
            })??;
        if actual != expected {
            return Err(AppError::validation(format!(
                "installer SHA-256 mismatch: expected {expected}, got {actual}"
            )));
        }
        // A cancel during the hash lands here, before anything is stopped.
        cancel.commit_launch()?;
        progress("installing", received, Some(received));
        if let Some(before_launch) = before_launch {
            tokio::task::spawn_blocking(before_launch)
                .await
                .map_err(|error| {
                    AppError::internal(format!("installer shutdown task failed: {error}"))
                })?;
        }
        let installer = installer.clone();
        tokio::task::spawn_blocking(move || launch_verified_installer(kind, &installer, &expected))
            .await
            .map_err(|error| AppError::internal(format!("installer launch task failed: {error}")))?
    }
    .await;
    match result {
        // The installer owns the download directory from here on, and the
        // latch stays closed behind it.
        Ok(()) => {
            guard.hold_until_exit();
            Ok(())
        }
        Err(error) => {
            let _ = std::fs::remove_dir_all(&directory);
            drop(guard);
            Err(error)
        }
    }
}

#[cfg(windows)]
mod windows_install;

#[cfg(test)]
mod tests;
