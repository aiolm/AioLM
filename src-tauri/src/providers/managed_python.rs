//! AioLM's own CPython for engine environments it installs.
//!
//! A managed MLX or vLLM install needs a Python 3.10+ interpreter to create
//! its virtual environment. Relying on one the user installed failed on most
//! Macs: the system `python3` is 3.9, and an app opened from Finder does not
//! see Homebrew's `PATH`. A Homebrew upgrade can also remove the interpreter
//! an existing environment was created from. AioLM therefore installs a
//! pinned, relocatable CPython build from python-build-standalone (the
//! distribution uv and Rye use) into its own data directory and creates
//! managed environments from it. A user-selected interpreter is still used
//! when one is given.

use crate::error::AppError;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

/// python-build-standalone release and the CPython it ships. CPython 3.12
/// satisfies mlx-vlm 0.7.6 (>=3.10), vLLM 0.31 (>=3.10,<3.15) and the native
/// cp312 ABI that vllm-metal release wheels require.
pub const RELEASE: &str = "20261210";
pub const VERSION: &str = "3.12.16";
pub const MINOR: (u32, u32) = (3, 12);

/// `install_only_stripped` archives for each supported host. Digests match
/// both the release asset metadata and the release's `SHA256SUMS`.
const ASSETS: &[(&str, &str, &str, &str)] = &[
    (
        "macos",
        "aarch64",
        "aarch64-apple-darwin",
        "5cf66ad0310b94fa116a65da2074c859d5160f3b144c71cc8aa9beb2b4a995e3",
    ),
    (
        "macos",
        "x86_64",
        "x86_64-apple-darwin",
        "be3d08cf51dbb03e428e7a15109b880228d7260d613a4b1c831fae54e12db191",
    ),
    (
        "linux",
        "x86_64",
        "x86_64-unknown-linux-gnu",
        "05c0406598a6c779949accd76e08e45a324791d461a3770c6966c07030b5718d",
    ),
    (
        "linux",
        "aarch64",
        "aarch64-unknown-linux-gnu",
        "7a359eb34907c3423a78367f0dd7f5f50c5ecc6d854a29647afc227ef50dd02c",
    ),
    (
        "windows",
        "x86_64",
        "x86_64-pc-windows-msvc",
        "5039be67784d9dbe0f4b91bca9a7031d1b0ad3b79cf36ce5798553fbdc3b41bb",
    ),
];

/// Marks a completely extracted installation; written last.
const COMPLETE_MARKER: &str = ".aiolm-complete";
const STAGING_PREFIX: &str = ".staging-";
/// A staging directory this old belongs to an interrupted run.
const STALE_STAGING: Duration = Duration::from_secs(6 * 60 * 60);

pub struct Asset {
    pub file_name: String,
    pub url: String,
    pub sha256: &'static str,
}

/// The archive for an operating system and CPU, if AioLM ships one.
pub fn asset_for(os: &str, arch: &str) -> Option<Asset> {
    let (_, _, triple, sha256) = ASSETS
        .iter()
        .find(|(asset_os, asset_arch, _, _)| *asset_os == os && *asset_arch == arch)?;
    let file_name = format!("cpython-{VERSION}+{RELEASE}-{triple}-install_only_stripped.tar.gz");
    // `+` is a reserved character in a URL path segment.
    let url = format!(
        "https://github.com/astral-sh/python-build-standalone/releases/download/{RELEASE}/{}",
        file_name.replace('+', "%2B")
    );
    Some(Asset {
        file_name,
        url,
        sha256,
    })
}

pub fn host_asset() -> Option<Asset> {
    asset_for(std::env::consts::OS, std::env::consts::ARCH)
}

pub fn root() -> PathBuf {
    crate::runtime::runtimes_root().join("python")
}

fn install_dir_in(root: &Path) -> PathBuf {
    root.join(format!("cpython-{VERSION}-{RELEASE}"))
}

/// The interpreter inside an extracted `install_only` archive.
fn interpreter_in(install: &Path) -> PathBuf {
    if cfg!(windows) {
        install.join("python").join("python.exe")
    } else {
        install.join("python").join("bin").join("python3")
    }
}

fn installed_in(root: &Path) -> Option<PathBuf> {
    let install = install_dir_in(root);
    let python = interpreter_in(&install);
    (install.join(COMPLETE_MARKER).is_file() && python.is_file()).then_some(python)
}

/// AioLM's CPython when it is already installed.
pub fn installed() -> Option<PathBuf> {
    installed_in(&root())
}

/// Serializes installs within this process; a concurrent process that
/// finishes first is accepted when its installation is complete.
static INSTALL_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// AioLM's CPython, downloading and verifying it first when it is missing.
/// `progress` receives the downloaded and total bytes.
pub async fn ensure(
    cancel: &Arc<AtomicBool>,
    progress: &(dyn Fn(f64, f64) + Send + Sync),
) -> Result<PathBuf, AppError> {
    ensure_in(&root(), host_asset(), cancel, progress).await
}

async fn ensure_in(
    root: &Path,
    asset: Option<Asset>,
    cancel: &Arc<AtomicBool>,
    progress: &(dyn Fn(f64, f64) + Send + Sync),
) -> Result<PathBuf, AppError> {
    if let Some(python) = installed_in(root) {
        return Ok(python);
    }
    let asset = asset.ok_or_else(|| {
        AppError::unavailable(format!(
            "AioLM has no Python build for {} {}; select a Python 3.10 or newer interpreter",
            std::env::consts::OS,
            std::env::consts::ARCH
        ))
    })?;
    let _guard = INSTALL_LOCK.lock().await;
    if let Some(python) = installed_in(root) {
        return Ok(python);
    }
    if cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled("runtime install cancelled"));
    }
    std::fs::create_dir_all(root).map_err(|error| AppError::from_io(&error))?;
    remove_stale_staging(root);
    let staging = root.join(format!(
        "{STAGING_PREFIX}{}",
        &uuid::Uuid::new_v4().simple().to_string()[..12]
    ));
    std::fs::create_dir(&staging).map_err(|error| AppError::from_io(&error))?;
    let result = install_into(root, &staging, &asset, cancel, progress).await;
    let _ = std::fs::remove_dir_all(&staging);
    result
}

async fn install_into(
    root: &Path,
    staging: &Path,
    asset: &Asset,
    cancel: &Arc<AtomicBool>,
    progress: &(dyn Fn(f64, f64) + Send + Sync),
) -> Result<PathBuf, AppError> {
    let archive = staging.join(&asset.file_name);
    let extracted = staging.join("install");
    let sink = |_: &str, received: f64, total: f64| progress(received, total);
    crate::runtime::download_pinned_archive(
        &sink,
        &asset.url,
        asset.sha256,
        &archive,
        &extracted,
        cancel,
    )
    .await?;
    let python = interpreter_in(&extracted);
    if !python.is_file() {
        return Err(AppError::validation(
            "the Python archive did not contain the expected interpreter",
        ));
    }
    std::fs::write(extracted.join(COMPLETE_MARKER), VERSION)
        .map_err(|error| AppError::from_io(&error))?;
    let target = install_dir_in(root);
    if let Err(error) = std::fs::rename(&extracted, &target) {
        // Another AioLM process may have finished the same install first.
        return installed_in(root).ok_or_else(|| AppError::from_io(&error));
    }
    installed_in(root).ok_or_else(|| AppError::unavailable("the installed Python is incomplete"))
}

fn remove_stale_staging(root: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let name = entry.file_name();
        if !name.to_string_lossy().starts_with(STAGING_PREFIX) {
            continue;
        }
        let stale = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age >= STALE_STAGING);
        if stale {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "aiolm-managed-python-{label}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn every_supported_host_has_one_pinned_https_archive_from_the_release() {
        for (os, arch) in [
            ("macos", "aarch64"),
            ("macos", "x86_64"),
            ("linux", "x86_64"),
            ("linux", "aarch64"),
            ("windows", "x86_64"),
        ] {
            let asset = asset_for(os, arch).unwrap();
            assert!(asset.url.starts_with(&format!(
                "https://github.com/astral-sh/python-build-standalone/releases/download/{RELEASE}/cpython-{VERSION}%2B{RELEASE}-"
            )));
            assert!(asset.url.ends_with("-install_only_stripped.tar.gz"));
            assert!(!asset.url[8..].contains('+'), "{}", asset.url);
            assert_eq!(asset.sha256.len(), 64);
            assert!(asset.sha256.bytes().all(|byte| byte.is_ascii_hexdigit()));
        }
        assert!(asset_for("linux", "riscv64").is_none());
        assert!(asset_for("freebsd", "x86_64").is_none());
    }

    #[test]
    fn only_a_completely_extracted_installation_counts_as_installed() {
        let root = temp("installed");
        let python = interpreter_in(&install_dir_in(&root));
        std::fs::create_dir_all(python.parent().unwrap()).unwrap();
        std::fs::write(&python, b"synthetic").unwrap();
        assert_eq!(installed_in(&root), None, "an interrupted rename");
        std::fs::write(install_dir_in(&root).join(COMPLETE_MARKER), VERSION).unwrap();
        assert_eq!(installed_in(&root), Some(python));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn an_installed_python_is_reused_without_a_download_and_unsupported_hosts_explain_the_fallback(
    ) {
        let root = temp("ensure");
        let cancel = Arc::new(AtomicBool::new(false));
        let error = ensure_in(&root, None, &cancel, &|_, _| {})
            .await
            .unwrap_err();
        assert!(error.to_string().contains("select a Python 3.10 or newer"));
        let python = interpreter_in(&install_dir_in(&root));
        std::fs::create_dir_all(python.parent().unwrap()).unwrap();
        std::fs::write(&python, b"synthetic").unwrap();
        std::fs::write(install_dir_in(&root).join(COMPLETE_MARKER), VERSION).unwrap();
        // No asset: reuse must not need a download.
        assert_eq!(
            ensure_in(&root, None, &cancel, &|_, _| {}).await.unwrap(),
            python
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn interrupted_staging_is_removed_only_once_it_is_stale() {
        let root = temp("staging");
        let fresh = root.join(format!("{STAGING_PREFIX}fresh"));
        std::fs::create_dir(&fresh).unwrap();
        let unrelated = root.join("keep");
        std::fs::create_dir(&unrelated).unwrap();
        remove_stale_staging(&root);
        assert!(fresh.is_dir(), "a concurrent install may still own it");
        assert!(unrelated.is_dir());
        std::fs::remove_dir_all(root).unwrap();
    }
}
