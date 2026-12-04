//! Host and probe platforms, the export manifest, and compatibility checks
//! against the destination interpreter.

use super::fail;
use super::freeze::{export_freeze, FreezeMap};
use super::manifest::{PortableManifest, PortablePlatform, PORTABLE_FORMAT, PORTABLE_KIND};
use crate::error::AppError;
use crate::providers::{metal_env, python_env, ProviderId};
use std::collections::BTreeMap;

pub(super) fn current_os() -> &'static str {
    std::env::consts::OS
}

pub(super) fn current_arch() -> &'static str {
    std::env::consts::ARCH
}

pub(super) fn normalize_arch(arch: &str) -> &str {
    match arch {
        "arm64" => "aarch64",
        "aarch64" => "aarch64",
        other => other,
    }
}

/// Platform captured from a live probe. Personal paths never enter the probe,
/// so copying its version/architecture fields cannot leak user data.
pub fn platform_of_probe(probe: &python_env::ProbeRecord) -> PortablePlatform {
    let os = match probe.platform_system.as_str() {
        "Darwin" => "macos",
        "Linux" => "linux",
        "Windows" => "windows",
        other => other,
    }
    .to_owned();
    PortablePlatform {
        os,
        arch: probe.python_arch.clone(),
        python_version: probe.python_version.clone(),
        python_implementation: probe.python_implementation.clone(),
        python_abi: probe.python_abi.clone(),
        macos_version: probe.macos_version.clone(),
    }
}

/// Assemble the export recipe from a healthy manifest and a fresh inventory of
/// the same interpreter. Rejects unprobed or unhealthy runtimes, Metal
/// provenance gaps, unsupported install sources, and anything that would embed
/// personal paths: the manifest carries versions, source kinds and hashes only.
pub fn build_export_manifest(
    manifest: &python_env::PythonRuntimeManifest,
    freeze: &FreezeMap,
) -> Result<PortableManifest, AppError> {
    if !manifest.provider.is_python() {
        return Err(fail("only Python runtimes have portable bundles"));
    }
    let problems = manifest.problems();
    if !problems.is_empty() {
        return Err(AppError::unavailable(format!(
            "cannot export a runtime that is not ready: {}",
            problems.join("; ")
        )));
    }
    let probe = manifest
        .probe
        .as_ref()
        .ok_or_else(|| fail("the runtime has not been probed yet"))?;
    if !probe.errors.is_empty() {
        return Err(AppError::unavailable(format!(
            "cannot export a runtime with probe errors: {}",
            probe.errors.join("; ")
        )));
    }
    let variant = if probe.variant.is_empty() {
        "standard".to_owned()
    } else {
        probe.variant.clone()
    };
    if variant != "standard" && variant != metal_env::VARIANT {
        return Err(fail(format!("unknown vLLM runtime variant: {variant}")));
    }
    let sources = export_freeze(manifest.provider, probe, freeze)?;
    let packages: BTreeMap<String, String> = sources
        .keys()
        .map(|name| {
            freeze
                .get(name)
                .map(|frozen| (name.clone(), frozen.version.clone()))
        })
        .collect::<Option<BTreeMap<_, _>>>()
        .ok_or_else(|| fail("the runtime inventory changed during export"))?;
    let mlx_lm_commit = probe
        .package_versions
        .get("mlx-lm-commit")
        .cloned()
        .unwrap_or_default();
    if variant == metal_env::VARIANT {
        if mlx_lm_commit.len() != 40 || !mlx_lm_commit.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(fail(
                "vllm-metal export requires the exact pinned mlx-lm source revision",
            ));
        }
        if probe.mlx_version != metal_env::MLX_VERSION {
            return Err(fail(format!(
                "vllm-metal export requires mlx=={}",
                metal_env::MLX_VERSION
            )));
        }
    }
    Ok(PortableManifest {
        format: PORTABLE_FORMAT,
        kind: PORTABLE_KIND.into(),
        provider: manifest.provider,
        variant,
        version: probe.version.clone(),
        plugin_version: probe.metal_version.clone(),
        mlx_version: probe.mlx_version.clone(),
        mlx_lm_commit: mlx_lm_commit.to_lowercase(),
        platform: platform_of_probe(probe),
        packages,
        sources: sources
            .into_iter()
            .map(|(name, source)| (name, source.to_owned()))
            .collect(),
        wheels: Vec::new(),
        constraints: if manifest.provider == ProviderId::Vllm && probe.variant == metal_env::VARIANT
        {
            metal_env::CONSTRAINTS.to_owned()
        } else {
            String::new()
        },
    })
}

/// Same-platform gate: a bundle installs only on the OS, architecture and
/// Python ABI family it was captured for. Metal additionally requires macOS
/// 15+ on Apple Silicon with the cp312 ABI.
pub fn check_compatible(
    manifest: &PortableManifest,
    current_os: &str,
    current_arch: &str,
) -> Result<(), AppError> {
    if manifest.platform.os != current_os {
        return Err(AppError::unavailable(format!(
            "portable bundle was built for {} but this host is {}",
            manifest.platform.os, current_os
        )));
    }
    if normalize_arch(&manifest.platform.arch) != normalize_arch(current_arch) {
        return Err(AppError::unavailable(format!(
            "portable bundle was built for {} but this host is {}",
            manifest.platform.arch, current_arch
        )));
    }
    let (major, minor) = python_env::parse_python_version(&manifest.platform.python_version)
        .ok_or_else(|| fail("portable bundle has no usable Python version"))?;
    if !python_env::python_supported(manifest.provider, major, minor) {
        return Err(fail(format!(
            "portable bundle needs Python {major}.{minor}, which {} does not support",
            python_env::package_name(manifest.provider)
        )));
    }
    if manifest.variant == metal_env::VARIANT {
        if manifest.platform.python_implementation != "CPython"
            || manifest.platform.python_abi != "cpython-312-darwin"
        {
            return Err(fail(
                "portable vllm-metal bundle requires the native CPython 3.12 (cp312) ABI",
            ));
        }
        let major_macos = manifest
            .platform
            .macos_version
            .split('.')
            .next()
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(0);
        if manifest.platform.os != "macos" || major_macos < 15 {
            return Err(fail(
                "portable vllm-metal bundle requires Apple Silicon macOS 15 or later",
            ));
        }
    }
    Ok(())
}

/// Base interpreter at import time must satisfy the same ABI the wheels were
/// captured for; otherwise pip would resolve an incompatible closure.
pub fn check_base_interpreter(
    manifest: &PortableManifest,
    base: &PortablePlatform,
) -> Result<(), AppError> {
    if normalize_arch(&base.arch) != normalize_arch(&manifest.platform.arch) {
        return Err(fail(
            "the selected base interpreter has an incompatible architecture",
        ));
    }
    if manifest.variant == metal_env::VARIANT {
        if base.python_implementation != "CPython" || base.python_abi != "cpython-312-darwin" {
            return Err(fail(
                "vllm-metal release wheels require native CPython 3.12 (cp312 ABI)",
            ));
        }
    } else {
        let bundle_tag = abi_python_tag(&manifest.platform.python_abi);
        let base_tag = abi_python_tag(&base.python_abi);
        if bundle_tag.is_some() && base_tag.is_some() && bundle_tag != base_tag {
            return Err(fail(
                "the selected base interpreter ABI does not match the portable bundle",
            ));
        }
        let (major, minor) = python_env::parse_python_version(&base.python_version)
            .ok_or_else(|| fail("the selected base interpreter has no usable Python version"))?;
        if !python_env::python_supported(manifest.provider, major, minor) {
            return Err(fail(format!(
                "{} requires a different Python version than {major}.{minor}",
                python_env::package_name(manifest.provider)
            )));
        }
    }
    Ok(())
}

fn abi_python_tag(abi: &str) -> Option<String> {
    // `cpython-312-x86_64-linux-gnu` -> `cp312`; `cp312` passes through.
    let lower = abi.to_lowercase();
    if let Some(rest) = lower.strip_prefix("cpython-") {
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if digits.len() >= 2 {
            return Some(format!("cp{digits}"));
        }
    }
    if lower.starts_with("cp") && lower[2..].chars().take(3).all(|c| c.is_ascii_digit()) {
        return Some(lower.chars().take(5).collect());
    }
    None
}
