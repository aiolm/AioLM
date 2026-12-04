//! Reading the source interpreter's installed distributions, classifying
//! where each wheel came from, and the pinned package lists.

use super::{check_version_pair, fail, normalize_dist, valid_distribution, valid_version};
use crate::error::AppError;
use crate::providers::{metal_env, python_env, ProviderId};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

/// Wheel source kinds recorded in [`PortableManifest::sources`].
pub const SOURCE_PYPI: &str = "pypi";
pub const SOURCE_RELEASE_URL: &str = "release-url";

/// The single pinned source capture is tested independently from index wheels.
#[cfg(test)]
pub(super) const MLX_LM_UPSTREAM: &str = "github.com/ml-explore/mlx-lm";

/// One installed distribution in the source interpreter: exact version plus
/// the installer provenance `pip` recorded, if any.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FrozenDist {
    pub version: String,
    /// Raw `direct_url.json` text when the installer left one, else `None`
    /// (a plain index install).
    pub direct_url: Option<String>,
    pub portable_commit: String,
}

/// Complete installed inventory of the source interpreter, keyed by
/// normalized distribution name.
pub type FreezeMap = BTreeMap<String, FrozenDist>;

/// Read-only inventory of every distribution installed in one interpreter.
/// Runs with `-I` and imports `importlib.metadata` only: nothing is
/// installed, upgraded, or imported beyond the metadata reader itself, so an
/// external environment is never mutated.
pub fn read_freeze(provider: ProviderId, python: &Path) -> Result<FreezeMap, AppError> {
    read_freeze_cancellable(provider, python, None)
}

pub(super) fn read_freeze_cancellable(
    provider: ProviderId,
    python: &Path,
    cancel: Option<&AtomicBool>,
) -> Result<FreezeMap, AppError> {
    let script = format!(
        "{}\n{}",
        include_str!("../python/portable_source_probe.py"),
        include_str!("../python/portable_inventory.py")
    );
    let mut command = crate::procutil::std_command(python);
    command
        .env_clear()
        .envs(python_env::engine_environment())
        .args(["-I", "-c", &script, python_env::package_name(provider)]);
    let output = crate::procutil::capture_stdout_cancellable(
        &mut command,
        Duration::from_secs(60),
        4 * 1024 * 1024,
        cancel,
    )
    .map_err(|error| {
        if error.kind() == std::io::ErrorKind::Interrupted
            && cancel.is_some_and(|flag| flag.load(Ordering::Acquire))
        {
            AppError::cancelled("portable runtime operation cancelled")
        } else {
            AppError::new(
                AppError::from_io(&error).kind,
                format!("runtime inventory check failed: {error}"),
            )
        }
    })?;
    if !output.status.success() {
        return Err(AppError::unavailable("runtime inventory check failed"));
    }
    parse_freeze_output(&String::from_utf8_lossy(&output.stdout))
}

/// Parse the `AIOLM_FREEZE=` inventory line. Engine warnings on stdout are
/// ignored: only the marked line is trusted.
pub fn parse_freeze_output(stdout: &str) -> Result<FreezeMap, AppError> {
    let line = stdout
        .lines()
        .rev()
        .find_map(|line| line.trim().strip_prefix("AIOLM_FREEZE="))
        .ok_or_else(|| fail("the interpreter did not report an inventory"))?;
    let entries: Vec<FreezeEntry> = serde_json::from_str(line)
        .map_err(|error| AppError::validation(format!("invalid inventory: {error}")))?;
    let mut freeze = FreezeMap::new();
    for entry in entries {
        let name = normalize_dist(&entry.name);
        if !valid_distribution(&name) || !valid_version(&entry.version) {
            return Err(fail(format!(
                "invalid installed distribution: {}",
                entry.name
            )));
        }
        freeze.insert(
            name,
            FrozenDist {
                version: entry.version,
                direct_url: entry.direct_url,
                portable_commit: entry.portable_commit,
            },
        );
    }
    Ok(freeze)
}

#[derive(Deserialize)]
struct FreezeEntry {
    pub(super) name: String,
    pub(super) version: String,
    #[serde(default)]
    pub(super) direct_url: Option<String>,
    #[serde(default)]
    pub(super) portable_commit: String,
}

/// Minimal `direct_url.json` view: PEP 610 installer provenance.
#[derive(Deserialize, Default)]
struct DirectUrl {
    #[serde(default)]
    pub(super) url: Option<String>,
    #[serde(default)]
    pub(super) vcs_info: Option<VcsInfo>,
    #[serde(default)]
    pub(super) archive_info: Option<serde_json::Value>,
    #[serde(default)]
    pub(super) dir_info: Option<DirInfo>,
}

#[derive(Deserialize, Default)]
struct VcsInfo {
    #[serde(default)]
    pub(super) vcs: Option<String>,
    #[serde(default)]
    pub(super) commit_id: Option<String>,
}

#[derive(Deserialize, Default)]
struct DirInfo {
    #[serde(default)]
    pub(super) editable: Option<bool>,
}

/// How one frozen distribution can be vendored reproducibly.
enum WheelSource {
    /// `name==version` from the package index.
    Pypi,
    /// The pinned Metal release asset pip verifies by its `#sha256` fragment.
    ReleaseUrl,
    PinnedGit,
    /// Fails the export with the carried reason; never recorded silently.
    Unsupported(String),
}

/// Classify one installed distribution. Index installs and the two pinned
/// Metal release assets vendor reproducibly; local directories, editables,
/// VCS checkouts and unknown hosts are unsupported sources and are named
/// explicitly so the user knows exactly which distribution blocks the export.
fn classify_source(
    provider: ProviderId,
    variant: &str,
    name: &str,
    frozen: &FrozenDist,
) -> WheelSource {
    if provider == ProviderId::Vllm
        && variant == metal_env::VARIANT
        && name == "mlx-lm"
        && frozen.portable_commit == metal_env::MLX_LM_COMMIT
    {
        return WheelSource::PinnedGit;
    }
    let direct: Option<DirectUrl> = match frozen.direct_url.as_deref() {
        Some(text) => match serde_json::from_str(text) {
            Ok(value) => Some(value),
            Err(_) => {
                return WheelSource::Unsupported(format!(
                    "{name} has unreadable installer provenance"
                ))
            }
        },
        None => None,
    };
    match direct {
        None => WheelSource::Pypi,
        Some(direct) => {
            if let Some(vcs) = direct.vcs_info {
                let commit = vcs.commit_id.unwrap_or_default();
                if provider == ProviderId::Vllm
                    && variant == metal_env::VARIANT
                    && name == "mlx-lm"
                    && commit == metal_env::MLX_LM_COMMIT
                    && vcs.vcs.as_deref() == Some("git")
                    && matches!(
                        direct.url.as_deref(),
                        Some("https://github.com/ml-explore/mlx-lm")
                            | Some("https://github.com/ml-explore/mlx-lm.git")
                    )
                {
                    return WheelSource::PinnedGit;
                }
                // A wheel reinstall drops `vcs_info`, which the Metal probe
                // requires for mlx-lm and which no probe records for anything
                // else: shipping the commit would fabricate unverifiable
                // provenance, so VCS sources fail explicitly instead.
                return WheelSource::Unsupported(format!(
                    "{name}=={} is installed from git commit {commit}; portable bundles cannot preserve VCS provenance verified by the runtime probe (only index and pinned release wheels round-trip)",
                    frozen.version,
                ));
            }
            if direct
                .dir_info
                .is_some_and(|info| info.editable.unwrap_or(false))
            {
                return WheelSource::Unsupported(format!(
                    "{name}=={} is an editable install; portable bundles only vendor reproducible wheels",
                    frozen.version
                ));
            }
            if direct.archive_info.is_some() {
                if variant == metal_env::VARIANT {
                    for (dist, version, wheel) in [
                        ("vllm", metal_env::CORE_VERSION, metal_env::CORE_WHEEL),
                        ("vllm-metal", metal_env::VERSION, metal_env::PLUGIN_WHEEL),
                    ] {
                        if name == dist
                            && frozen.version == version
                            && direct
                                .url
                                .as_deref()
                                .is_some_and(|url| same_release_asset(url, wheel))
                        {
                            let _ = provider;
                            return WheelSource::ReleaseUrl;
                        }
                    }
                }
                // An index wheel reinstall keeps no local state: re-fetching
                // the same pinned version from the index reproduces it.
                if direct.url.as_deref().is_some_and(is_index_url) {
                    return WheelSource::Pypi;
                }
                return WheelSource::Unsupported(format!(
                    "{name}=={} comes from an unsupported archive URL; portable bundles only vendor index and pinned release wheels",
                    frozen.version
                ));
            }
            if let Some(url) = direct.url.as_deref() {
                return WheelSource::Unsupported(format!(
                    "{name}=={} comes from an unsupported source ({url}); portable bundles only vendor index and pinned release wheels",
                    frozen.version
                ));
            }
            WheelSource::Unsupported(format!(
                "{name}=={} has unreadable installer provenance; portable bundles only vendor index and pinned release wheels",
                frozen.version
            ))
        }
    }
}

/// Same release asset with or without its `#sha256` fragment.
fn same_release_asset(installed: &str, pinned: &str) -> bool {
    installed.split('#').next() == pinned.split('#').next()
}

/// The public index hosts; anything else is not a reproducible source.
fn is_index_url(url: &str) -> bool {
    url.starts_with("https://files.pythonhosted.org/") || url.starts_with("https://pypi.org/")
}

/// Exact dependency closure for one runtime: the complete installed freeze
/// (minus venv bootstrap), every member classified to a reproducible wheel
/// source. Probe identities and the freeze must agree on the engine, or the
/// environment changed between probing and export and the recipe refuses to
/// guess which one is authoritative.
pub fn export_freeze(
    provider: ProviderId,
    probe: &python_env::ProbeRecord,
    freeze: &FreezeMap,
) -> Result<BTreeMap<String, &'static str>, AppError> {
    let variant = if probe.variant.is_empty() {
        "standard"
    } else {
        probe.variant.as_str()
    };
    if probe.version.is_empty() {
        return Err(fail(format!(
            "{} is not importable from this interpreter",
            python_env::package_name(provider)
        )));
    }
    let engine = normalize_dist(python_env::package_name(provider));
    let frozen_engine = freeze.get(&engine).ok_or_else(|| {
        fail(format!(
            "cannot export a portable bundle without an exact installed version for {engine}"
        ))
    })?;
    // The probe and the freeze are two reads of one environment; a version
    // skew between them means the environment changed mid-export.
    let expected_engine = probe.version.clone();
    if frozen_engine.version != expected_engine {
        return Err(fail(format!(
            "the runtime changed between probing ({expected_engine}) and export ({}); probe it again",
            frozen_engine.version
        )));
    }
    if variant == metal_env::VARIANT {
        if probe.metal_version.is_empty() {
            return Err(fail("vllm-metal bundle has no plugin version"));
        }
        let plugin = freeze.get("vllm-metal").ok_or_else(|| {
            fail(
                "cannot export a portable bundle without an exact installed version for vllm-metal",
            )
        })?;
        if plugin.version != probe.metal_version {
            return Err(fail(format!(
                "the runtime changed between probing ({}) and export ({}); probe it again",
                probe.metal_version, plugin.version
            )));
        }
    }
    for required in required_packages(provider, variant) {
        if !freeze.contains_key(*required) {
            return Err(fail(format!(
                "cannot export a portable bundle without an exact installed version for {required}"
            )));
        }
    }
    let mut sources: BTreeMap<String, &'static str> = BTreeMap::new();
    for (name, frozen) in freeze {
        // Inventory already contains only active dependencies. If setuptools,
        // wheel or pip is a runtime dependency, its exact wheel must travel too.
        if !valid_version(&frozen.version) {
            return Err(fail(format!("invalid installed version for {name}")));
        }
        match classify_source(provider, variant, name, frozen) {
            WheelSource::Pypi => {
                sources.insert(name.clone(), SOURCE_PYPI);
            }
            WheelSource::ReleaseUrl => {
                sources.insert(name.clone(), SOURCE_RELEASE_URL);
            }
            WheelSource::Unsupported(reason) => return Err(fail(reason)),
            WheelSource::PinnedGit => {
                sources.insert(name.clone(), "pinned-git");
            }
        }
    }
    if !probe.mlx_version.is_empty()
        && (provider == ProviderId::MlxVlm
            || (provider == ProviderId::Vllm && variant == metal_env::VARIANT))
    {
        check_version_pair(
            "mlx",
            &probe.mlx_version,
            freeze.get("mlx").map(|frozen| frozen.version.as_str()),
        )?;
    }
    Ok(sources)
}

/// `pip download` arguments for a classified closure, sorted for
/// determinism: `name==version` pins for index wheels, `name @ url` for the
/// pinned release assets pip verifies by fragment hash. The VCS case never
/// reaches pip: it fails at classification with an explicit contract.
pub fn download_args(
    freeze: &FreezeMap,
    sources: &BTreeMap<String, String>,
    variant: &str,
) -> Vec<String> {
    let mut args: Vec<String> = sources
        .iter()
        .filter_map(|(name, source)| {
            let frozen = freeze.get(name)?;
            match source.as_str() {
                "pinned-git" => None,
                SOURCE_RELEASE_URL if variant == metal_env::VARIANT => {
                    let wheel = if name == "vllm" {
                        metal_env::CORE_WHEEL
                    } else {
                        metal_env::PLUGIN_WHEEL
                    };
                    Some(format!("{name} @ {wheel}"))
                }
                _ => Some(format!("{name}=={}", frozen.version)),
            }
        })
        .collect();
    args.sort();
    args
}

/// Minimum exact identities an export must carry so the target machine
/// reinstalls the same dependency closure, not the latest resolvable one.
pub(super) fn required_packages(provider: ProviderId, variant: &str) -> &'static [&'static str] {
    match (provider, variant) {
        (ProviderId::Vllm, "vllm-metal") => &["vllm", "vllm-metal", "mlx"],
        (ProviderId::Vllm, _) => &["vllm", "torch", "transformers", "tokenizers", "safetensors"],
        (ProviderId::MlxVlm, _) => &[
            "mlx-vlm",
            "mlx",
            "transformers",
            "tokenizers",
            "safetensors",
        ],
        _ => &[],
    }
}

/// Split `name-version-...whl` into its normalized distribution and version.
/// Only binary wheels are portable: sdists (`.tar.gz`), plain `.zip` files and
/// `setup.py` sources are rejected as unsupported install sources.
pub fn parse_wheel_filename(filename: &str) -> Result<(String, String), AppError> {
    if !filename.ends_with(".whl") || filename.contains('/') || filename.contains('\\') {
        return Err(fail(format!("unsupported distribution file: {filename}")));
    }
    let stem = filename.strip_suffix(".whl").unwrap_or(filename);
    let parts: Vec<&str> = stem.split('-').collect();
    if parts.len() < 5 {
        return Err(fail(format!("unsupported distribution file: {filename}")));
    }
    // Wheel layout: {distribution}-{version}(-{build})?-{python}-{abi}-{platform}.
    // The identity is always the first two components.
    let (name, version) = (parts[0], parts[1]);
    let name = normalize_dist(name);
    if !valid_distribution(&name) || !valid_version(version) {
        return Err(fail(format!("unsupported distribution file: {filename}")));
    }
    Ok((name, version.to_owned()))
}
