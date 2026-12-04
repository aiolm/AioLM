//! Bundle manifest types, archive entry policy and manifest validation.

use super::freeze::{parse_wheel_filename, required_packages, SOURCE_PYPI, SOURCE_RELEASE_URL};
use super::{check_version_pair, fail, valid_distribution, valid_version};
use crate::error::AppError;
use crate::providers::{metal_env, python_env, ProviderId};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;

/// Bundle schema version. Readers reject anything else explicitly.
pub const PORTABLE_FORMAT: u32 = 1;
/// Stable bundle discriminator, distinct from llama bundle manifests.
pub const PORTABLE_KIND: &str = "aiolm-python-runtime-portable";
/// Manifest file name at the archive root.
pub const PORTABLE_MANIFEST_NAME: &str = "portable-manifest.json";
/// Directory inside the archive that holds every wheel.
pub const PORTABLE_WHEELS_DIR: &str = "wheels";

/// Largest accepted portable archive: vendored torch/CUDA wheels are big, but
/// the bundle stays bounded so a malicious archive cannot exhaust the disk.
pub const MAX_PORTABLE_ARCHIVE_BYTES: u64 = 8 * 1024 * 1024 * 1024;
/// Largest total of manifest plus wheel bytes after verification.
pub const MAX_PORTABLE_EXTRACTED_BYTES: u64 = 16 * 1024 * 1024 * 1024;
/// Largest single wheel: CUDA torch wheels approach a gigabyte.
pub const MAX_PORTABLE_WHEEL_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Largest manifest JSON: identities only, never embedded wheels.
pub const MAX_PORTABLE_MANIFEST_BYTES: u64 = 1024 * 1024;
/// Largest entry count: one manifest plus a closed dependency set.
pub const MAX_PORTABLE_ENTRIES: usize = 1024;

/// Host platform the bundle was captured on, and the interpreter ABI its
/// wheels were built for. Recorded at export, re-checked at import.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct PortablePlatform {
    pub os: String,
    pub arch: String,
    pub python_version: String,
    pub python_implementation: String,
    pub python_abi: String,
    pub macos_version: String,
}

/// One vendored wheel: exact distribution identity plus integrity evidence.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct PortableWheel {
    /// Normalized distribution name (`scikit-learn`, never `scikit_learn`).
    pub name: String,
    pub version: String,
    /// Archive file name under `wheels/`, e.g. `torch-2.4.0-...whl`.
    pub filename: String,
    /// Lowercase hex SHA-256 of the wheel bytes.
    pub sha256: String,
    pub size: u64,
}

/// Versioned bundle recipe. Carries identities and hashes only: no absolute
/// paths, no home directories, no URLs with credentials, no tokens.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct PortableManifest {
    pub format: u32,
    pub kind: String,
    pub provider: ProviderId,
    /// `standard` or `vllm-metal`.
    pub variant: String,
    /// Engine version, e.g. `0.31.0`, `0.30.0`, `0.7.6`.
    pub version: String,
    #[serde(default)]
    pub plugin_version: String,
    #[serde(default)]
    pub mlx_version: String,
    /// Exact 40-hex mlx-lm source revision for Metal bundles, else empty.
    #[serde(default)]
    pub mlx_lm_commit: String,
    pub platform: PortablePlatform,
    /// Exact normalized distribution name to exact version: the complete
    /// installed freeze minus the venv bootstrap (`pip`, `setuptools`,
    /// `wheel`), so the target reinstalls the same closure, not the latest
    /// resolvable one.
    pub packages: BTreeMap<String, String>,
    /// Where each vendored wheel came from: `pypi` for index downloads,
    /// `release-url` for the pinned Metal release assets. Only personal-data
    /// free source kinds are representable here; anything else (local paths,
    /// editables, VCS checkouts, unknown hosts) fails the export explicitly
    /// instead of being recorded.
    pub sources: BTreeMap<String, String>,
    pub wheels: Vec<PortableWheel>,
    /// Pinned constraint text for Metal bundles, else empty.
    #[serde(default)]
    pub constraints: String,
}

/// What an export publishes: where the archive is and what it holds. Uses
/// provider-scoped identities only, never llama `(backend, build)`.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct PortableExportInfo {
    pub path: String,
    pub provider: ProviderId,
    pub runtime_id: String,
    pub variant: String,
    pub version: String,
    pub archive_sha256: String,
    pub bytes: u64,
    pub wheels: usize,
}

#[derive(Serialize, Clone, Debug)]
pub struct PortableProgress {
    pub provider: ProviderId,
    pub id: String,
    pub phase: &'static str,
    pub line: String,
}

/// Archive entry policy: exactly one manifest at the root plus wheels.
/// Everything else, including sdists, hook scripts and nested archives, is an
/// unsupported source and is rejected before anything runs.
pub(super) fn safe_archive_path(value: &str) -> Result<PathBuf, AppError> {
    // Policy runs on the raw entry string: `PathBuf` renders separators
    // platform-natively (`\` on Windows), which would break the stable
    // `wheels/<name>.whl` layout below.
    if value.len() > 4096 || value.starts_with('/') || value.contains(['\\', ':', '\0']) {
        return Err(fail("portable bundle contains an unsafe path"));
    }
    let mut components: Vec<&str> = Vec::new();
    for component in value.split('/') {
        match component {
            "" | "." => {}
            ".." => return Err(fail("portable bundle contains an unsafe path")),
            _ => components.push(component),
        }
    }
    if components.is_empty() {
        return Err(fail("portable bundle contains an empty file path"));
    }
    if components.len() == 1 && components[0] == PORTABLE_MANIFEST_NAME {
        return Ok(PathBuf::from(value));
    }
    if components.len() == 2 && components[0] == PORTABLE_WHEELS_DIR {
        parse_wheel_filename(components[1])?;
        return Ok(PathBuf::from(value));
    }
    Err(fail(format!("unexpected file in portable bundle: {value}")))
}

fn is_hex_sha256(value: &str) -> bool {
    value.len() == 64 && value.chars().all(|c| c.is_ascii_hexdigit())
}

/// Manifest self-checks: schema version, provider-scoped identity, exact
/// versions, wheel inventory with hashes, Metal provenance, and a scan for
/// personal paths or credentials that must never be exported.
pub fn validate_manifest(manifest: &PortableManifest) -> Result<(), AppError> {
    if manifest.format != PORTABLE_FORMAT {
        return Err(fail(format!(
            "unsupported portable bundle format: {}",
            manifest.format
        )));
    }
    if manifest.kind != PORTABLE_KIND {
        return Err(fail(format!(
            "not an AioLM Python runtime bundle: {}",
            manifest.kind
        )));
    }
    if !manifest.provider.is_python() {
        return Err(fail("portable bundles only describe Python runtimes"));
    }
    if manifest.variant != "standard" && manifest.variant != metal_env::VARIANT {
        return Err(fail(format!(
            "unknown vLLM runtime variant: {}",
            manifest.variant
        )));
    }
    if manifest.provider == ProviderId::MlxVlm && manifest.variant == metal_env::VARIANT {
        return Err(fail("mlx-vlm bundles never use the vllm-metal variant"));
    }
    if !valid_version(&manifest.version) {
        return Err(fail(format!(
            "invalid engine version: {}",
            manifest.version
        )));
    }
    if manifest.wheels.is_empty() || manifest.wheels.len() > MAX_PORTABLE_ENTRIES {
        return Err(fail("portable bundle has no wheels"));
    }
    let mut seen = HashSet::new();
    for wheel in &manifest.wheels {
        if !seen.insert(wheel.filename.clone()) {
            return Err(fail(format!(
                "portable bundle repeats a file path: {}",
                wheel.filename
            )));
        }
        let (name, version) = parse_wheel_filename(&wheel.filename)?;
        if name != wheel.name {
            return Err(fail(format!(
                "wheel filename does not match its recorded distribution: {}",
                wheel.filename
            )));
        }
        if version != wheel.version {
            return Err(fail(format!(
                "wheel filename does not match its recorded version: {}",
                wheel.filename
            )));
        }
        // The closure is engine-specific and cannot be allowlisted statically
        // (torch alone vendors a dozen `nvidia-*` wheels): membership in the
        // recorded closure plus the engine-minimum below is the gate, and the
        // post-install probe must still report the promised engine identity.
        if manifest
            .packages
            .get(&wheel.name)
            .is_none_or(|v| *v != wheel.version)
        {
            return Err(fail(format!(
                "wheel {} is not part of the recorded dependency closure",
                wheel.filename
            )));
        }
        if !is_hex_sha256(&wheel.sha256) {
            return Err(fail(format!(
                "wheel {} has no valid SHA-256 digest",
                wheel.filename
            )));
        }
        if wheel.size == 0 || wheel.size > MAX_PORTABLE_WHEEL_BYTES {
            return Err(fail(format!(
                "wheel {} has an invalid size",
                wheel.filename
            )));
        }
        if !valid_version(&wheel.version) {
            return Err(fail(format!("invalid version for {}", wheel.name)));
        }
        if !valid_distribution(&wheel.name) {
            return Err(fail(format!(
                "wheel {} has an invalid distribution name",
                wheel.filename
            )));
        }
    }
    for (name, version) in &manifest.packages {
        if !valid_distribution(name) {
            return Err(fail(format!("invalid distribution name: {name}")));
        }
        if !valid_version(version) {
            return Err(fail(format!("invalid version for {name}")));
        }
        if manifest.sources.get(name).is_none_or(|s| {
            *s != SOURCE_PYPI
                && *s != SOURCE_RELEASE_URL
                && !(s == "pinned-git"
                    && name == "mlx-lm"
                    && manifest.variant == metal_env::VARIANT)
        }) {
            return Err(fail(format!(
                "dependency {name} has no reproducible wheel source"
            )));
        }
        if !manifest.wheels.iter().any(|w| &w.name == name) {
            return Err(fail(format!(
                "dependency {name}=={version} has no vendored wheel"
            )));
        }
    }
    if manifest.sources.len() != manifest.packages.len()
        || manifest
            .sources
            .keys()
            .any(|name| !manifest.packages.contains_key(name))
    {
        return Err(fail(
            "portable bundle wheel sources do not match its dependency closure",
        ));
    }
    for required in required_packages(manifest.provider, &manifest.variant) {
        if !manifest.packages.contains_key(*required) {
            return Err(fail(format!(
                "portable bundle is missing the required dependency {required}"
            )));
        }
    }
    if manifest.variant == metal_env::VARIANT {
        if manifest.plugin_version != metal_env::VERSION
            || !matches!(
                manifest.version.as_str(),
                m if m == metal_env::VERSION || m == metal_env::CORE_VERSION
            )
        {
            return Err(fail(
                "portable vllm-metal bundle requires the pinned matched 0.30.0 core and plugin",
            ));
        }
        if manifest.mlx_version != metal_env::MLX_VERSION {
            return Err(fail(format!(
                "portable vllm-metal bundle requires mlx=={}",
                metal_env::MLX_VERSION
            )));
        }
        if manifest.mlx_lm_commit != metal_env::MLX_LM_COMMIT {
            return Err(fail(
                "portable vllm-metal bundle is missing the exact mlx-lm source revision",
            ));
        }
    }
    let encoded = serde_json::to_vec(manifest).map_err(|e| e.to_string())?;
    if encoded.len() as u64 > MAX_PORTABLE_MANIFEST_BYTES {
        return Err(fail("portable bundle manifest exceeds the size limit"));
    }
    // Personal paths and credentials must never cross machines in a bundle.
    let text = String::from_utf8_lossy(&encoded);
    let folded_text = text.to_lowercase();
    for marker in [
        "/home/",
        "/users/",
        "c:\\users",
        "c:/users",
        "\\\\",
        "api_key",
        "apikey",
        "auth_token",
        "hf_token",
        "password",
        "secret",
    ] {
        if folded_text.contains(marker) {
            return Err(fail(
                "portable bundle manifest must not contain personal paths or credentials",
            ));
        }
    }
    if text.contains("backend") || text.contains("build") {
        return Err(fail(
            "portable bundle manifest must keep provider identities separate from native build metadata",
        ));
    }
    let engine = python_env::package_name(manifest.provider);
    check_version_pair(
        engine,
        &manifest.version,
        manifest.packages.get(engine).map(String::as_str),
    )?;
    if manifest.variant == metal_env::VARIANT {
        check_version_pair(
            "vllm-metal",
            &manifest.plugin_version,
            manifest.packages.get("vllm-metal").map(String::as_str),
        )?;
    }
    if !manifest.mlx_version.is_empty()
        && (manifest.provider == ProviderId::MlxVlm || manifest.variant == metal_env::VARIANT)
    {
        check_version_pair(
            "mlx",
            &manifest.mlx_version,
            manifest.packages.get("mlx").map(String::as_str),
        )?;
    }
    Ok(())
}
