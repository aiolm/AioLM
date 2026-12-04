//! Registering, probing and refreshing external process adapters.

use super::command::{expand, launch_fingerprint};
use super::store::{
    bounded_json, check_artifacts, check_files, digest, digest_cancellable, path,
    read_registration, record_bytes, root, save, store_model_probe, Registration,
};
use super::types::{bridge_environment, ProbeResult, RuntimeManifest, LIMIT, VERSION};
use super::validation::{valid_text, validate_manifest};
use crate::config::AppConfig;
use crate::error::AppError;
use crate::providers::{
    artifacts, execution_context, launch, provider_of, runtime_auto, runtime_schema,
};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;

pub(super) fn fingerprint(model: &str) -> String {
    if model.is_empty() {
        return String::new();
    }
    let path = Path::new(model);
    if path.is_file() {
        // Loader/cache identity uses a file stamp and bounded header/config
        // content. Full weight SHA-256 belongs to download/acceptance evidence;
        // repeatedly hashing a 70 GB model would make UI validation unresponsive.
        let mut digest = Sha256::new();
        if let Ok(meta) = fs::metadata(path) {
            digest.update(meta.len().to_le_bytes());
            if let Ok(modified) = meta.modified().and_then(|time| {
                time.duration_since(std::time::UNIX_EPOCH)
                    .map_err(std::io::Error::other)
            }) {
                digest.update(modified.as_nanos().to_le_bytes());
            }
        }
        if let Ok(file) = fs::File::open(path) {
            let mut bytes = Vec::new();
            if file.take(LIMIT).read_to_end(&mut bytes).is_ok() {
                digest.update(bytes);
            }
        }
        return format!("{:x}", digest.finalize());
    }
    artifacts::local_fingerprint(path, None)
}

fn run_probe(
    r: &Registration,
    cfg: &AppConfig,
    cancel: Option<&AtomicBool>,
) -> Result<ProbeResult, AppError> {
    check_files(r)?;
    let m = &r.manifest;
    if !m
        .platforms
        .iter()
        .any(|p| p.os == std::env::consts::OS && p.arch == std::env::consts::ARCH)
    {
        return Err(AppError::unavailable(
            "adapter does not support this OS/architecture",
        ));
    }
    let program = crate::verbatim_path::strip_windows_verbatim_prefix_str(&m.probe.program);
    let mut command = crate::procutil::std_command(program.as_ref());
    command
        .env_clear()
        .envs(crate::runtime::child_environment());
    for arg in &m.probe.args {
        let expanded = expand(
            arg,
            cfg,
            cfg.port,
            "",
            &launch::served_model_name(&cfg.active_model),
        )?;
        command.arg(crate::verbatim_path::strip_windows_verbatim_prefix_arg(&expanded).as_ref());
    }
    if let Some(tail) = runtime_auto::resolved_option_transport(&root(), cfg, m)? {
        command.args(tail);
    }
    for (name, value) in &m.probe.env {
        command.env(
            name,
            expand(
                value,
                cfg,
                cfg.port,
                "",
                &launch::served_model_name(&cfg.active_model),
            )?,
        );
    }
    if let Some((name, value)) = bridge_environment(m)? {
        command.env(name, value);
    }
    if let Some(cwd) = &m.probe.working_directory {
        command.current_dir(crate::verbatim_path::strip_windows_verbatim_prefix_str(cwd).as_ref());
    } else if let Some(cwd) = &m.launch.working_directory {
        command.current_dir(crate::verbatim_path::strip_windows_verbatim_prefix_str(cwd).as_ref());
    } else if path(m.engine_id, &m.runtime_id)?.is_file() {
        if let Some(cwd) = execution_context::directory(cfg, None)? {
            command.current_dir(cwd);
        }
    }
    if !cfg.active_model.is_empty() && !Path::new(&cfg.active_model).exists() {
        return Err(AppError::not_found("selected model path is missing"));
    }
    let before = fingerprint(&cfg.active_model);
    let output = crate::procutil::capture_output_cancellable(
        &mut command,
        if runtime_auto::is_owned_manifest(m) {
            // The app-owned probe may load a model and test JSON plus SSE.
            runtime_auto::OWNED_PROBE_TIMEOUT
        } else {
            Duration::from_secs(30)
        },
        LIMIT as usize,
        cancel,
    )
    .map_err(|e| {
        if e.kind() == std::io::ErrorKind::Interrupted {
            AppError::cancelled("runtime probe cancelled")
        } else {
            AppError::new(
                AppError::from_io(&e).kind,
                format!("adapter probe failed: {e}"),
            )
        }
    })?;
    if !output.status.success() {
        // Engines log progress first and their failure last; keep the end.
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stderr = stderr.trim();
        let tail = stderr
            .char_indices()
            .rev()
            .nth(2047)
            .map_or(stderr, |(start, _)| &stderr[start..]);
        return Err(AppError::internal(format!(
            "adapter probe exited unsuccessfully ({}): {tail}",
            output.status
        )));
    }
    let probe: ProbeResult = serde_json::from_slice(&output.stdout)
        .map_err(|e| AppError::validation(format!("invalid adapter probe JSON: {e}")))?;
    validate_probe_result(&probe, m, Some(&cfg.active_model)).map_err(AppError::validation)?;
    if cancel.is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Acquire)) {
        return Err(AppError::cancelled("runtime probe cancelled"));
    }
    check_files(r)?;
    if before != fingerprint(&cfg.active_model) {
        return Err(AppError::validation("model changed during adapter probe"));
    }
    Ok(probe)
}

pub(super) fn validate_probe_result(
    probe: &ProbeResult,
    manifest: &RuntimeManifest,
    model: Option<&str>,
) -> Result<(), String> {
    if let Some(identity) = &probe.public_engine {
        identity.validate()?;
    }
    if probe.schema_version != VERSION
        || probe.engine_id != manifest.engine_id
        || probe.runtime_id != manifest.runtime_id
        || model.is_some_and(|model| {
            !crate::verbatim_path::same_verbatim_stripped_path(&probe.model, model)
        })
        || !valid_text(&probe.version, 256)
        || !valid_text(&probe.accelerator, 128)
        || !valid_text(&probe.served_model, 256)
    {
        return Err("adapter probe identity, version or model mismatch".into());
    }
    if probe.capabilities.tasks.len() > 4
        || (probe.model_supported && probe.capabilities.tasks.is_empty())
        || probe
            .capabilities
            .tasks
            .iter()
            .any(|t| !["generate", "embed", "transcription", "translate"].contains(&t.as_str()))
    {
        return Err("adapter probe reports invalid tasks".into());
    }
    Ok(())
}
pub(crate) fn load_manifest(source: &Path) -> Result<RuntimeManifest, AppError> {
    let manifest = bounded_json(source)?;
    validate_manifest(&manifest).map_err(AppError::validation)?;
    Ok(manifest)
}

fn registration_config(manifest: &RuntimeManifest) -> AppConfig {
    AppConfig {
        active_provider: manifest.engine_id.as_str().into(),
        active_runtime: manifest.runtime_id.clone(),
        ..Default::default()
    }
}

/// Command arrays are JSON, not shell snippets; argument boundaries and
/// control characters remain visible in the native approval.
pub(crate) fn registration_confirmation(
    source: &Path,
    manifest: &RuntimeManifest,
) -> Result<String, String> {
    let cfg = registration_config(manifest);
    let alias = launch::served_model_name(&cfg.active_model);
    let probe = std::iter::once(Ok(manifest.probe.program.clone()))
        .chain(
            manifest
                .probe
                .args
                .iter()
                .map(|arg| expand(arg, &cfg, cfg.port, "", &alias)),
        )
        .collect::<Result<Vec<_>, String>>()?;
    let launch = std::iter::once(manifest.launch.program.as_str())
        .chain(manifest.launch.args.iter().map(String::as_str))
        .collect::<Vec<_>>();
    Ok(format!(
        "Register runtime manifest:\n{}\n\nRegistration will execute this probe command (JSON array):\n{}\n\nFuture launches use this command template (bindings are supplied at launch):\n{}\n\nOnly approve manifests and programs you trust.",
        source.display(),
        serde_json::to_string(&probe).map_err(|e| e.to_string())?,
        serde_json::to_string(&launch).map_err(|e| e.to_string())?,
    ))
}

pub async fn register(
    source: &Path,
    cancel: Option<Arc<AtomicBool>>,
) -> Result<RuntimeManifest, AppError> {
    let source = source.to_path_buf();
    let manifest = tokio::task::spawn_blocking(move || load_manifest(&source))
        .await
        .map_err(AppError::from)??;
    register_manifest(manifest, cancel).await
}

/// Register a validated manifest: hash its program, probe and artifacts, run
/// the model-independent probe and publish atomically.
pub async fn register_manifest(
    manifest: RuntimeManifest,
    cancel: Option<Arc<AtomicBool>>,
) -> Result<RuntimeManifest, AppError> {
    tokio::task::spawn_blocking(move || register_manifest_blocking(manifest, cancel.as_deref()))
        .await
        .map_err(AppError::from)?
}

fn register_manifest_blocking(
    manifest: RuntimeManifest,
    cancel: Option<&AtomicBool>,
) -> Result<RuntimeManifest, AppError> {
    validate_manifest(&manifest).map_err(AppError::validation)?;
    let target = path(manifest.engine_id, &manifest.runtime_id)?;
    if target.exists() {
        return Err(AppError::busy(
            "runtime ID is already registered; remove its registration before replacing the build",
        ));
    }
    let artifacts_sha256 = manifest
        .artifacts
        .iter()
        .map(|path| Ok((path.clone(), digest_cancellable(Path::new(path), cancel)?)))
        .collect::<Result<BTreeMap<_, _>, AppError>>()?;
    let mut r = Registration {
        artifacts_sha256,
        executable_sha256: digest_cancellable(Path::new(&manifest.launch.program), cancel)?,
        probe_sha256: digest_cancellable(Path::new(&manifest.probe.program), cancel)?,
        manifest,
        probe: None,
        model_fingerprint: String::new(),
        launch_fingerprint: String::new(),
        error: None,
    };
    // A record that cannot be read back is refused before the probe runs;
    // `save` checks the final record again with the probe result.
    record_bytes(&r).map_err(AppError::validation)?;
    let cfg = registration_config(&r.manifest);
    let probe = run_probe(&r, &cfg, cancel)?;
    if cancel.is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Acquire)) {
        return Err(AppError::cancelled("runtime probe cancelled"));
    }
    // Claim publication atomically after probe, so concurrent registrars cannot
    // replace an already registered build. The runtime directory may already
    // hold this runtime's reviewed help from an earlier registration, which a
    // re-registration keeps (and re-validates against the new build).
    let directory = target
        .parent()
        .ok_or_else(|| AppError::validation("invalid runtime registration path"))?
        .to_path_buf();
    fs::create_dir_all(&directory).map_err(|e| AppError::from_io(&e))?;
    let claim = directory.join(".registering");
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&claim)
        .map_err(|e| {
            AppError::new(
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    crate::error::ErrorKind::Busy
                } else {
                    AppError::from_io(&e).kind
                },
                format!("runtime registration collision: {e}"),
            )
        })?;
    let published = if target.exists() {
        Err(AppError::busy(
            "runtime ID is already registered; remove its registration before replacing the build",
        ))
    } else {
        r.probe = Some(probe);
        save(&r)
    };
    let _ = fs::remove_file(&claim);
    if let Err(error) = published {
        // Removes the directory only when nothing else lives there.
        let _ = fs::remove_dir(&directory);
        return Err(error);
    }
    Ok(r.manifest)
}
fn prepare_owned_helper(
    r: &mut Registration,
    cfg: &AppConfig,
    cancel: Option<&AtomicBool>,
) -> Result<(), AppError> {
    if r.manifest.artifacts.len() != r.artifacts_sha256.len()
        || r.manifest
            .artifacts
            .iter()
            .any(|path| !r.artifacts_sha256.contains_key(path))
    {
        return Err(AppError::validation(
            "automatic connection artifact identity is incomplete; find the installation again",
        ));
    }
    check_artifacts(r)?;
    let helper = std::env::current_exe().map_err(|e| AppError::from_io(&e))?;
    let hash = digest(&helper)?;
    if r.manifest.launch.program != helper.to_string_lossy()
        || r.executable_sha256 != hash
        || r.probe_sha256 != hash
    {
        r.manifest.launch.program = helper.to_string_lossy().into_owned();
        r.manifest.probe.program = r.manifest.launch.program.clone();
        r.executable_sha256 = hash.clone();
        r.probe_sha256 = hash;
        save(r)?;
    }
    runtime_schema::ensure_automatic_help(
        &root(),
        cfg,
        &r.manifest,
        cancel.unwrap_or(&AtomicBool::new(false)),
    )?;
    if cancel.is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Acquire)) {
        return Err(AppError::cancelled("server start cancelled"));
    }
    Ok(())
}

/// A known automatic model is verified in its actual serving process, before
/// the proxy becomes ready. Do not load and unload it merely for preflight.
/// This does not publish a fresh probe for changed options.
pub(crate) fn prepare_automatic_launch(
    cfg: &AppConfig,
    cancel: Option<&AtomicBool>,
) -> Result<bool, AppError> {
    if !provider_of(cfg).is_custom() {
        return Ok(false);
    }
    let mut r = read_registration(provider_of(cfg), &cfg.active_runtime)?;
    if !runtime_auto::is_owned_manifest(&r.manifest) {
        return Ok(false);
    }
    prepare_owned_helper(&mut r, cfg, cancel)?;
    if !r.probe.as_ref().is_some_and(|probe| {
        probe.model_supported
            && crate::verbatim_path::same_verbatim_stripped_path(&probe.model, &cfg.active_model)
            && !cfg.active_model.is_empty()
    }) || r.model_fingerprint != fingerprint(&cfg.active_model)
    {
        return Ok(false);
    }
    runtime_auto::resolved_option_transport(&root(), cfg, &r.manifest)?;
    Ok(true)
}

pub async fn refresh(cfg: &AppConfig, cancel: Option<Arc<AtomicBool>>) -> Result<(), AppError> {
    let cfg = cfg.clone();
    tokio::task::spawn_blocking(move || refresh_blocking(&cfg, cancel.as_deref()))
        .await
        .map_err(AppError::from)?
}

fn refresh_blocking(cfg: &AppConfig, cancel: Option<&AtomicBool>) -> Result<(), AppError> {
    let mut r = read_registration(provider_of(cfg), &cfg.active_runtime)?;
    if runtime_auto::is_owned_manifest(&r.manifest) {
        prepare_owned_helper(&mut r, cfg, cancel)?;
        // This probe starts the engine and loads the whole model only to
        // check chat and streaming, which the launch helper repeats every time
        // it serves. A successful probe of this exact model file through this
        // helper is reused, so a start (or a compatibility check) does not load
        // the model twice and leave GPU memory filling and emptying.
        if let Some(probe) = r.probe.clone().filter(|probe| {
            !cfg.active_model.is_empty()
                && probe.model_supported
                && crate::verbatim_path::same_verbatim_stripped_path(
                    &probe.model,
                    &cfg.active_model,
                )
                && r.model_fingerprint == fingerprint(&cfg.active_model)
                && r.launch_fingerprint == launch_fingerprint(&r.manifest, cfg)
        }) {
            return store_model_probe(&r, cfg, Ok(probe)).map_err(AppError::from);
        }
    }
    let result = run_probe(&r, cfg, cancel);
    store_model_probe(&r, cfg, result.clone())?;
    match result {
        Ok(probe) => {
            r.probe = Some(probe);
            r.model_fingerprint = fingerprint(&cfg.active_model);
            r.launch_fingerprint = launch_fingerprint(&r.manifest, cfg);
            r.error = None;
            save(&r)
        }
        Err(error) => {
            if cfg.active_model.is_empty() {
                r.probe = None;
                r.error = Some(error.to_string());
            }
            r.model_fingerprint.clear();
            save(&r)?;
            Err(error)
        }
    }
}
