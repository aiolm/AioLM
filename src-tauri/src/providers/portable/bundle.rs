//! Export and import flows: wheel inventory and download, bundle export, and
//! verified offline import into a new isolated environment.

use super::archive::{
    create_staging, ensure_not_cancelled, portable_id, read_archive_files, sha256_file_cancellable,
    write_archive,
};
use super::fail;
use super::freeze::{download_args, parse_wheel_filename, read_freeze_cancellable, FreezeMap};
use super::manifest::{
    validate_manifest, PortableExportInfo, PortableManifest, PortablePlatform, PortableProgress,
    PortableWheel, MAX_PORTABLE_WHEEL_BYTES,
};
use super::platform::{
    build_export_manifest, check_base_interpreter, check_compatible, current_arch, current_os,
};
use crate::error::AppError;
use crate::providers::python_env::{
    run_logged, venv_python, LoggedOperation, MANIFEST as RUNTIME_MANIFEST_FILE,
    MANIFEST_FORMAT as RUNTIME_MANIFEST_FORMAT,
};
use crate::providers::{metal_env, python_env, ProviderId};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// Post-install gate: the fresh probe must report the same engine identity
/// the bundle promised, pass the unchanged readiness rules, and preserve the
/// Metal core/plugin/MLX ABI with the exact mlx-lm source revision.
pub fn check_imported_probe(
    manifest: &PortableManifest,
    probe: &python_env::ProbeRecord,
) -> Result<(), AppError> {
    if !probe.errors.is_empty() {
        return Err(AppError::unavailable(format!(
            "imported runtime probe did not establish readiness: {}",
            probe.errors.join("; ")
        )));
    }
    if probe.version.is_empty() {
        return Err(AppError::unavailable(
            "imported engine did not import after installation",
        ));
    }
    let imported_core = if probe.version == metal_env::CORE_VERSION
        && probe.imported_version == metal_env::VERSION
    {
        // The pinned CPU core reports its public version without the local
        // build suffix once imported; the distribution metadata keeps it.
        metal_env::CORE_VERSION
    } else {
        probe.imported_version.as_str()
    };
    if imported_core != manifest.version
        && !(manifest.version == metal_env::CORE_VERSION
            && probe.imported_version == metal_env::VERSION)
        && probe.version != manifest.version
    {
        return Err(fail(format!(
            "imported engine version {} does not match the bundle {}",
            probe.version, manifest.version
        )));
    }
    if manifest.variant == metal_env::VARIANT {
        if probe.variant != metal_env::VARIANT {
            return Err(fail(
                "imported runtime did not report the vllm-metal variant",
            ));
        }
        if probe.metal_version != manifest.plugin_version {
            return Err(fail(
                "imported vllm-metal plugin version differs from the bundle",
            ));
        }
        if probe.mlx_version != manifest.mlx_version {
            return Err(fail("imported MLX version differs from the bundle"));
        }
        let commit = probe
            .package_versions
            .get("mlx-lm-commit")
            .cloned()
            .unwrap_or_default()
            .to_lowercase();
        if commit != manifest.mlx_lm_commit.to_lowercase() {
            return Err(fail(
                "imported mlx-lm source revision differs from the portable bundle",
            ));
        }
        let problems = metal_env::probe_problems(probe);
        if !problems.is_empty() {
            return Err(fail(format!(
                "imported vllm-metal runtime is not ready: {}",
                problems.join("; ")
            )));
        }
    }
    Ok(())
}

/// Minimal interpreter provenance for a candidate base interpreter. Reads
/// version/architecture/ABI only; never imports engine packages.
pub fn base_platform_of(python: &Path) -> Result<PortablePlatform, AppError> {
    let record = python_env::interpreter_provenance(python, None)?;
    Ok(PortablePlatform {
        os: match record.platform_system.as_str() {
            "Darwin" => "macos",
            "Linux" => "linux",
            "Windows" => "windows",
            other => other,
        }
        .to_owned(),
        arch: record.python_arch,
        python_version: record.python_version,
        python_implementation: record.python_implementation,
        python_abi: record.python_abi,
        macos_version: record.macos_version,
    })
}

/// Full export: validate the registration, inventory the exact installed
/// closure once, gather its wheels with `pip download --only-binary=:all:`
/// into private staging (read-only against the source interpreter, so external
/// environments are never mutated), seal the archive atomically, and clean
/// staging on every exit path. Shared by the desktop IPC command and the
/// headless CLI.
pub async fn export_bundle(
    provider: ProviderId,
    id: &str,
    output: &Path,
    cancel: Arc<AtomicBool>,
    progress: impl FnMut(PortableProgress) + Send,
) -> Result<PortableExportInfo, AppError> {
    ensure_not_cancelled(cancel.as_ref())?;
    let mut manifest = tokio::task::spawn_blocking({
        let id = id.to_owned();
        move || python_env::read(provider, &id)
    })
    .await
    .map_err(AppError::from)??;
    manifest.probe = Some(
        python_env::probe_interpreter(
            provider,
            Path::new(&manifest.python),
            manifest.kind,
            Some(cancel.clone()),
        )
        .await?,
    );
    // One inventory read feeds the recipe, the download pins and the wheel
    // inventory alike, so the environment cannot skew between them.
    let source_python = PathBuf::from(&manifest.python);
    let inventory_cancel = cancel.clone();
    let freeze = tokio::task::spawn_blocking(move || {
        read_freeze_cancellable(provider, &source_python, Some(inventory_cancel.as_ref()))
    })
    .await
    .map_err(|error| {
        AppError::new(
            if error.is_cancelled() {
                crate::error::ErrorKind::Cancelled
            } else {
                crate::error::ErrorKind::Internal
            },
            format!("portable export task failed: {error}"),
        )
    })??;
    let (manifest, freeze, recipe, external_before, staging_guard) =
        tokio::task::spawn_blocking(move || {
            let recipe = build_export_manifest(&manifest, &freeze)?;
            let external_before = (manifest.kind == python_env::InstallationKind::External)
                .then(|| fingerprint_dir(Path::new(&manifest.python).parent()));
            let staging = create_staging(&crate::home::resolve_aiolm_home()?, "export")?;
            Ok::<_, AppError>((manifest, freeze, recipe, external_before, staging))
        })
        .await
        .map_err(AppError::from)??;
    let wheels = staging_guard.0.join("wheels");
    download_wheels(
        Path::new(&manifest.python),
        &manifest.id,
        &recipe,
        &freeze,
        &wheels,
        cancel.clone(),
        progress,
    )
    .await?;
    if cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled("portable runtime operation cancelled"));
    }
    let output_owned = output.to_path_buf();
    let recipe_owned = recipe.clone();
    let id_owned = manifest.id.clone();
    let info = tokio::task::spawn_blocking(move || {
        let _staging_guard = staging_guard;
        export_with_wheels(
            provider,
            &id_owned,
            &recipe_owned,
            &wheels,
            &output_owned,
            cancel.as_ref(),
        )
        .map(|mut info| {
            info.runtime_id = id_owned.clone();
            info
        })
    })
    .await
    .map_err(|error| {
        AppError::new(
            if error.is_cancelled() {
                crate::error::ErrorKind::Cancelled
            } else {
                crate::error::ErrorKind::Internal
            },
            format!("portable export task failed: {error}"),
        )
    })??;
    if let Some(before) = external_before {
        let after = tokio::task::spawn_blocking(move || {
            fingerprint_dir(Path::new(&manifest.python).parent())
        })
        .await
        .map_err(AppError::from)?;
        if before != after {
            return Err(fail(
                "portable export must never mutate an external environment",
            ));
        }
    }
    Ok(info)
}

/// Seal one classified recipe with already-staged wheels. Every staged wheel
/// must belong to the closure and every closure member needs exactly one
/// wheel: extras mean `pip download` resolved undeclared dependencies and the
/// offline import would be incomplete, so they fail instead of being dropped.
pub fn export_with_wheels(
    provider: ProviderId,
    id: &str,
    recipe: &PortableManifest,
    wheels_dir: &Path,
    output: &Path,
    cancel: &AtomicBool,
) -> Result<PortableExportInfo, AppError> {
    ensure_not_cancelled(cancel)?;
    if recipe.provider != provider {
        return Err(fail("portable recipe describes a different provider"));
    }
    let manifest = python_env::read(provider, id)?;
    if manifest.id != id {
        return Err(fail("portable recipe describes a different runtime"));
    }
    let mut full = recipe.clone();
    full.wheels = inventory_wheels_cancellable(recipe, wheels_dir, cancel)?;
    validate_manifest(&full)?;
    let mut info = write_archive(&full, wheels_dir, output, cancel)?;
    info.runtime_id = manifest.id.clone();
    Ok(info)
}

/// Inventory the staged wheels against the recipe: every closure member needs
/// exactly one wheel whose name, version, size and hash match, and no staged
/// file may fall outside the closure.
#[cfg(test)]
pub(super) fn inventory_wheels(
    recipe: &PortableManifest,
    wheels_dir: &Path,
) -> Result<Vec<PortableWheel>, AppError> {
    inventory_wheels_cancellable(recipe, wheels_dir, &AtomicBool::new(false))
}

fn inventory_wheels_cancellable(
    recipe: &PortableManifest,
    wheels_dir: &Path,
    cancel: &AtomicBool,
) -> Result<Vec<PortableWheel>, AppError> {
    let entries = fs::read_dir(wheels_dir).map_err(|e| {
        AppError::new(
            AppError::from_io(&e).kind,
            format!("missing staged wheels: {e}"),
        )
    })?;
    let mut staged: Vec<String> = Vec::new();
    for entry in entries.flatten() {
        let filename = entry.file_name().to_string_lossy().into_owned();
        if !filename.ends_with(".whl") {
            return Err(fail(format!("unsupported distribution file: {filename}")));
        }
        // Every staged file must parse as a wheel before anything else.
        parse_wheel_filename(&filename)?;
        staged.push(filename);
    }
    staged.sort();
    let mut wheels = Vec::new();
    for (name, version) in &recipe.packages {
        ensure_not_cancelled(cancel)?;
        let matches: Vec<&String> = staged
            .iter()
            .filter(|filename| {
                parse_wheel_filename(filename)
                    .is_ok_and(|(dist, ver)| &dist == name && &ver == version)
            })
            .collect();
        if matches.len() != 1 {
            return Err(fail(format!(
                "dependency {name}=={version} needs exactly one vendored wheel"
            )));
        }
        let filename = matches[0].clone();
        let path = wheels_dir.join(&filename);
        let metadata = fs::symlink_metadata(&path).map_err(|e| AppError::from_io(&e))?;
        if !metadata.is_file()
            || metadata.file_type().is_symlink()
            || metadata.len() > MAX_PORTABLE_WHEEL_BYTES
        {
            return Err(fail(format!("wheel {filename} exceeds the size limit")));
        }
        wheels.push(PortableWheel {
            name: name.clone(),
            version: version.clone(),
            filename: filename.clone(),
            sha256: sha256_file_cancellable(&path, cancel)?,
            size: metadata.len(),
        });
    }
    // Anything staged but not in the closure is an undeclared dependency the
    // offline import could not verify: fail instead of silently dropping it.
    for filename in &staged {
        if !wheels.iter().any(|w| &w.filename == filename) {
            return Err(fail(format!(
                "staged wheel {filename} is not part of the recorded dependency closure"
            )));
        }
    }
    wheels.sort_by(|a, b| a.filename.cmp(&b.filename));
    Ok(wheels)
}

fn fingerprint_dir(dir: Option<&Path>) -> String {
    let Some(dir) = dir else {
        return String::new();
    };
    let Ok(entries) = fs::read_dir(dir) else {
        return String::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names.join("\0")
}

/// Gather exact wheels for an export without touching the source environment:
/// `pip download --only-binary=:all:` writes into staging only and never
/// installs, upgrades or builds anything in the runtime. Pins come from the
/// single classified freeze behind `recipe`, so no undeclared latest
/// dependency can slip in.
pub async fn download_wheels(
    python: &Path,
    id: &str,
    recipe: &PortableManifest,
    freeze: &FreezeMap,
    dest: &Path,
    cancel: Arc<AtomicBool>,
    mut progress: impl FnMut(PortableProgress) + Send,
) -> Result<(), AppError> {
    tokio::fs::create_dir_all(dest)
        .await
        .map_err(|e| AppError::from_io(&e))?;
    if recipe
        .sources
        .get("mlx-lm")
        .is_some_and(|source| source == "pinned-git")
    {
        let capture = format!(
            "{}\n{}",
            include_str!("../python/portable_source_probe.py"),
            include_str!("../python/portable_git_wheel.py")
        );
        run_logged(
            python,
            &[
                "-I",
                "-c",
                &capture,
                metal_env::MLX_LM_COMMIT,
                &dest.to_string_lossy(),
            ],
            &cancel,
            |_| {},
            LoggedOperation::Portable,
        )
        .await?;
    }
    let pins = download_args(freeze, &recipe.sources, &recipe.variant);
    let dest_arg = dest.to_string_lossy().into_owned();
    let mut args = vec![
        "-I",
        "-m",
        "pip",
        "download",
        "--no-cache-dir",
        "--no-deps",
        "--only-binary=:all:",
        "--no-input",
        "--disable-pip-version-check",
        "--dest",
        dest_arg.as_str(),
    ];
    let owned: Vec<String> = pins;
    let refs: Vec<&str> = owned.iter().map(String::as_str).collect();
    args.extend(refs);
    let id_owned = id.to_owned();
    let provider = recipe.provider;
    run_logged(
        python,
        &args,
        &cancel,
        |line| {
            progress(PortableProgress {
                provider,
                id: id_owned.clone(),
                phase: "packages",
                line,
            })
        },
        LoggedOperation::Portable,
    )
    .await
}

/// Import one bundle into a new app-owned isolated environment. Every stage is
/// cancellable; failure or cancellation removes the new directory and never
/// publishes a manifest, replaces another runtime, or touches user
/// interpreters. Installation uses only the vendored wheels, offline. The
/// wheels' declared size is checked against free space before they are
/// unpacked; what the installed packages add is not known in advance, so a
/// disk that fills up during installation is reported in the same words.
pub async fn import_bundle(
    archive: &Path,
    cancel: Arc<AtomicBool>,
    progress: impl FnMut(PortableProgress) + Send,
) -> Result<python_env::PythonRuntimeManifest, AppError> {
    import_bundle_unclassified(archive, cancel, progress)
        .await
        .map_err(|error| crate::runtime::disk_full_error("runtime installation", error))
}

async fn import_bundle_unclassified(
    archive: &Path,
    cancel: Arc<AtomicBool>,
    mut progress: impl FnMut(PortableProgress) + Send,
) -> Result<python_env::PythonRuntimeManifest, AppError> {
    if cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled("portable runtime operation cancelled"));
    }
    // The live token travels into the blocking reader: snapshotting its
    // boolean here would let a mid-read cancellation go unnoticed.
    let read_cancel = cancel.clone();
    let (manifest, wheels) = tokio::task::spawn_blocking({
        let archive = archive.to_path_buf();
        move || {
            read_archive_files(
                &archive,
                read_cancel.as_ref(),
                &crate::home::resolve_aiolm_home()?,
            )
        }
    })
    .await
    .map_err(AppError::from)??;
    check_compatible(&manifest, current_os(), current_arch())?;
    if cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled("portable runtime operation cancelled"));
    }
    // Allocate the new identity before doing any work: the directory is
    // created empty and owned by us, and an existing runtime is never reused.
    let id = portable_id(&manifest.version);
    python_env::validate_id(&id)?;
    let cleanup = tokio::task::spawn_blocking({
        let provider = manifest.provider;
        let id = id.clone();
        move || python_env::create_managed_target(provider, &id)
    })
    .await
    .map_err(AppError::from)??;
    let target = cleanup.0.clone();
    let mut emit = |phase: &'static str, line: String| {
        progress(PortableProgress {
            provider: manifest.provider,
            id: id.clone(),
            phase,
            line,
        })
    };
    let result = import_into(&manifest, &wheels.0, &target, &id, &cancel, &mut emit).await;
    match result {
        Ok(record) => {
            let stored = python_env::PythonRuntimeManifest {
                format: RUNTIME_MANIFEST_FORMAT,
                provider: manifest.provider,
                id: id.clone(),
                kind: python_env::InstallationKind::Managed,
                python: venv_python(&target.join("venv"))
                    .to_string_lossy()
                    .into_owned(),
                requested_version: Some(manifest.version.clone()),
                probe: Some(record),
            };
            if cancel.load(Ordering::Acquire) {
                return Err(AppError::cancelled("portable runtime operation cancelled"));
            }
            let published = tokio::task::spawn_blocking(move || {
                let bytes = serde_json::to_vec_pretty(&stored).map_err(|e| e.to_string())?;
                crate::config::atomic_write(&target.join(RUNTIME_MANIFEST_FILE), &bytes)?;
                // Re-read through the public loader before publishing.
                let published = python_env::read(stored.provider, &stored.id)?;
                cleanup.persist();
                Ok::<_, AppError>(published)
            })
            .await
            .map_err(AppError::from)??;
            emit("complete", String::new());
            Ok(published)
        }
        Err(error) => Err(error),
    }
}

async fn import_into(
    manifest: &PortableManifest,
    links: &Path,
    target: &Path,
    id: &str,
    cancel: &Arc<AtomicBool>,
    emit: &mut (impl FnMut(&'static str, String) + Send),
) -> Result<python_env::ProbeRecord, AppError> {
    if cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled("portable runtime operation cancelled"));
    }
    // Choose a base interpreter whose ABI matches the bundle before creating
    // anything executable.
    let bases = tokio::task::spawn_blocking({
        let provider = manifest.provider;
        let cancel = cancel.clone();
        move || {
            let found = python_env::discover_base_interpreters(provider);
            if cancel.load(Ordering::Acquire) {
                return Vec::new();
            }
            found
        }
    })
    .await
    .map_err(AppError::from)?;
    let mut base: Option<(PathBuf, PortablePlatform)> = None;
    for candidate in bases {
        if cancel.load(Ordering::Acquire) {
            return Err(AppError::cancelled("portable runtime operation cancelled"));
        }
        let platform = tokio::task::spawn_blocking({
            let candidate = candidate.clone();
            move || base_platform_of(&candidate)
        })
        .await
        .map_err(AppError::from)?
        .ok();
        if let Some(platform) = platform {
            if check_base_interpreter(manifest, &platform).is_ok() {
                // Metal additionally requires the host to be eligible now, not
                // just the bundle to have been captured on one.
                if manifest.variant == metal_env::VARIANT {
                    let probe_like = python_env::ProbeRecord {
                        variant: metal_env::VARIANT.into(),
                        python_version: platform.python_version.clone(),
                        python_arch: platform.arch.clone(),
                        python_implementation: platform.python_implementation.clone(),
                        python_abi: platform.python_abi.clone(),
                        platform_system: match platform.os.as_str() {
                            "macos" => "Darwin".to_owned(),
                            "linux" => "Linux".to_owned(),
                            "windows" => "Windows".to_owned(),
                            _ => platform.os.clone(),
                        },
                        macos_version: platform.macos_version.clone(),
                        ..Default::default()
                    };
                    if !metal_env::interpreter_problems(&probe_like).is_empty() {
                        continue;
                    }
                }
                base = Some((candidate, platform));
                break;
            }
        }
    }
    // Bundles AioLM exports from its own CPython need the same minor
    // version; provide it rather than asking the user to install Python.
    if base.is_none()
        && python_env::parse_python_version(&manifest.platform.python_version)
            == Some(crate::providers::managed_python::MINOR)
        && crate::providers::managed_python::installed().is_none()
        && crate::providers::managed_python::host_asset().is_some()
    {
        let emit_download = std::sync::Mutex::new(&mut *emit);
        let reported = std::sync::atomic::AtomicU32::new(u32::MAX);
        let python = crate::providers::managed_python::ensure(cancel, &|received, total| {
            let step = if total > 0.0 {
                ((received / total).clamp(0.0, 1.0) * 10.0) as u32 * 10
            } else {
                0
            };
            if reported.swap(step, Ordering::AcqRel) != step {
                if let Ok(mut emit) = emit_download.lock() {
                    emit(
                        "downloading",
                        format!(
                            "Python {} {step}%",
                            crate::providers::managed_python::VERSION
                        ),
                    );
                }
            }
        })
        .await?;
        let platform = tokio::task::spawn_blocking({
            let python = python.clone();
            move || base_platform_of(&python)
        })
        .await
        .map_err(AppError::from)??;
        if check_base_interpreter(manifest, &platform).is_ok() {
            base = Some((python, platform));
        }
    }
    let (base, _) = base.ok_or_else(|| {
        AppError::unavailable(
            "no base Python interpreter on this machine matches the portable bundle ABI",
        )
    })?;
    emit(
        "environment",
        format!("creating environment with {}", base.display()),
    );
    let venv = target.join("venv");
    run_logged(
        &base,
        &["-I", "-m", "venv", &venv.to_string_lossy()],
        cancel,
        |line| emit("environment", line),
        LoggedOperation::Portable,
    )
    .await?;
    // The verifier owns a private wheel directory until installation finishes.
    // The venv is created at its permanent path because venvs cannot be moved.
    // Install in manifest order so the engine and its pinned closure resolve
    // from local files only.
    let mut pins: Vec<String> = manifest
        .packages
        .iter()
        .map(|(name, version)| format!("{name}=={version}"))
        .collect();
    pins.sort();
    let links_arg = links.to_string_lossy().into_owned();
    let mut args: Vec<&str> = vec![
        "-I",
        "-m",
        "pip",
        "install",
        "--no-index",
        "--no-deps",
        "--only-binary=:all:",
        "--no-input",
        "--disable-pip-version-check",
        "--find-links",
        links_arg.as_str(),
    ];
    let owned = pins;
    let refs: Vec<&str> = owned.iter().map(String::as_str).collect();
    args.extend(refs);
    emit(
        "packages",
        format!("installing {} offline from bundle wheels", manifest.version),
    );
    let python = venv_python(&venv);
    run_logged(
        &python,
        &args,
        cancel,
        |line| emit("packages", line),
        LoggedOperation::Portable,
    )
    .await?;
    run_logged(
        &python,
        &["-I", "-m", "pip", "check"],
        cancel,
        |line| emit("packages", line),
        LoggedOperation::Portable,
    )
    .await?;
    emit("probe", String::new());
    let record = python_env::probe_interpreter(
        manifest.provider,
        &python,
        python_env::InstallationKind::Managed,
        Some(cancel.clone()),
    )
    .await?;
    check_imported_probe(manifest, &record)?;
    // The shared readiness rules still apply on top: an import that probes
    // unhealthy is removed, never published.
    let check = python_env::PythonRuntimeManifest {
        format: RUNTIME_MANIFEST_FORMAT,
        provider: manifest.provider,
        id: id.to_owned(),
        kind: python_env::InstallationKind::Managed,
        python: python.to_string_lossy().into_owned(),
        requested_version: Some(manifest.version.clone()),
        probe: Some(record.clone()),
    };
    let problems = tokio::task::spawn_blocking(move || check.problems())
        .await
        .map_err(AppError::from)?;
    if !problems.is_empty() {
        return Err(AppError::unavailable(format!(
            "imported runtime is not ready: {}",
            problems.join("; ")
        )));
    }
    Ok(record)
}
