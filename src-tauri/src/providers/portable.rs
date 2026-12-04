//! Portable Python runtime bundles for Linux vLLM, vllm-metal and mlx-vlm.
//!
//! A CPython virtual environment embeds absolute paths in its scripts and
//! configuration, so it can never be copied to another machine and relocated.
//! A portable bundle is instead a bounded, versioned, reproducible recipe:
//! exact package identities with checksummed wheels and the platform, CPU
//! architecture and Python ABI they were built for, with no personal paths or
//! credentials. Import recreates a new app-owned isolated environment from the
//! vendored wheels only (`pip install --no-index --only-binary=:all:`), probes
//! readiness with the same rules as a fresh install, publishes the manifest
//! atomically, and removes its staging directory on failure or cancellation.
//!
//! Guarantees, enforced by the validators below and covered by synthetic tests:
//! - Export never mutates an external interpreter: it only reads the probe and
//!   runs `pip download` into a staging directory.
//! - Import never replaces another runtime and never installs into a user
//!   interpreter: it always allocates a fresh unique `portable-*` directory
//!   under the app-owned providers root.
//! - Incompatible platform/ABI, altered hashes, path escapes, archive
//!   collisions, unsupported install sources and unknown distributions are
//!   rejected explicitly before anything is executed or published.
//! - No sdists are ever accepted or built, so imported install hooks and
//!   `setup.py` builds cannot run.
//! - Metal core/plugin/MLX ABI and the exact mlx-lm source revision travel in
//!   the manifest and are re-verified against the post-install probe.
//! - Verified wheels stay in private staging under AioLM's home until the
//!   operation finishes; Unix staging directories are created with mode 0700.
//! - Public identities stay provider-scoped (`provider`, `runtime_id`); the
//!   native llama `(backend, build)` vocabulary never appears in this format.

mod archive;
mod bundle;
mod freeze;
mod manifest;
mod platform;

use crate::error::AppError;

pub use archive::{portable_id, write_archive};
pub use bundle::{
    base_platform_of, check_imported_probe, download_wheels, export_bundle, export_with_wheels,
    import_bundle,
};
pub use freeze::{
    download_args, export_freeze, parse_freeze_output, parse_wheel_filename, read_freeze,
    FreezeMap, FrozenDist, SOURCE_PYPI, SOURCE_RELEASE_URL,
};
pub use manifest::{
    validate_manifest, PortableExportInfo, PortableManifest, PortablePlatform, PortableProgress,
    PortableWheel, MAX_PORTABLE_ARCHIVE_BYTES, MAX_PORTABLE_ENTRIES, MAX_PORTABLE_EXTRACTED_BYTES,
    MAX_PORTABLE_MANIFEST_BYTES, MAX_PORTABLE_WHEEL_BYTES, PORTABLE_FORMAT, PORTABLE_KIND,
    PORTABLE_MANIFEST_NAME, PORTABLE_WHEELS_DIR,
};
pub use platform::{
    build_export_manifest, check_base_interpreter, check_compatible, platform_of_probe,
};

fn fail(message: impl Into<String>) -> AppError {
    AppError::validation(message)
}

fn check_version_pair(name: &str, promised: &str, actual: Option<&str>) -> Result<(), AppError> {
    if actual != Some(promised) {
        return Err(fail(format!(
            "{name} version in the dependency closure ({}) does not match the declared version {promised}",
            actual.unwrap_or("<missing>"),
        )));
    }
    Ok(())
}

/// Distribution names compare case-insensitively with `-`, `_`, `.` equal.
pub fn normalize_dist(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut dash = false;
    for value in name.chars() {
        if value == '-' || value == '_' || value == '.' {
            if !out.is_empty() && !dash {
                out.push('-');
                dash = true;
            }
        } else {
            dash = false;
            out.extend(value.to_lowercase());
        }
    }
    out.trim_matches('-').to_owned()
}

fn valid_version(version: &str) -> bool {
    !version.is_empty()
        && version.len() <= 64
        && version
            .chars()
            .all(|value| value.is_ascii_alphanumeric() || "._-+!".contains(value))
}

fn valid_distribution(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && normalize_dist(name) == name
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name.as_bytes()[name.len() - 1].is_ascii_alphanumeric()
}

#[cfg(test)]
mod tests;
