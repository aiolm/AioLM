//! Registration records on disk: their paths, bounded reads and writes, file
//! digests, the model probe cache and inventory scans.

use super::command::launch_fingerprint;
use super::register::{fingerprint, validate_probe_result};
use super::types::{ProbeResult, RuntimeManifest, LIMIT};
use super::validation::validate_manifest;
use crate::config::AppConfig;
use crate::error::AppError;
use crate::providers::{python_env, runtime_auto, ProviderId};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub(super) struct Registration {
    pub(super) manifest: RuntimeManifest,
    pub(super) executable_sha256: String,
    pub(super) probe_sha256: String,
    #[serde(default)]
    pub(super) artifacts_sha256: BTreeMap<String, String>,
    #[serde(default)]
    pub(super) probe: Option<ProbeResult>,
    #[serde(default)]
    pub(super) model_fingerprint: String,
    #[serde(default)]
    pub(super) launch_fingerprint: String,
    #[serde(default)]
    pub(super) error: Option<String>,
}

// Model probes are independently keyed. A slow response for another model
// cannot invalidate the current editor or a concurrent session's readiness.
#[derive(Clone)]
pub(super) struct CachedModelProbe {
    pub(super) registration: PathBuf,
    pub(super) fingerprint: String,
    pub(super) result: Result<ProbeResult, AppError>,
}
#[derive(Default)]
struct ModelProbeCache {
    entries: BTreeMap<String, CachedModelProbe>,
    order: VecDeque<String>,
}

impl ModelProbeCache {
    fn touch(&mut self, key: &str) {
        if self.order.back().is_some_and(|last| last == key) {
            return;
        }
        let existing = self
            .order
            .iter()
            .position(|entry| entry == key)
            .and_then(|index| self.order.remove(index));
        self.order
            .push_back(existing.unwrap_or_else(|| key.to_owned()));
    }

    pub(super) fn get(&mut self, key: &str) -> Option<CachedModelProbe> {
        let entry = self.entries.get(key).cloned()?;
        self.touch(key);
        Some(entry)
    }

    pub(super) fn insert(&mut self, key: String, entry: CachedModelProbe) {
        if self.entries.len() >= 128 && !self.entries.contains_key(&key) {
            if let Some(oldest) = self.order.pop_front() {
                self.entries.remove(&oldest);
            }
        }
        self.touch(&key);
        self.entries.insert(key, entry);
    }

    fn remove_registration(&mut self, registration: &Path) {
        self.entries
            .retain(|_, entry| entry.registration != registration);
        self.order.retain(|key| self.entries.contains_key(key));
    }
}

static MODEL_PROBES: std::sync::LazyLock<std::sync::Mutex<ModelProbeCache>> =
    std::sync::LazyLock::new(Default::default);
fn model_key(registration: &Registration, cfg: &AppConfig) -> String {
    let model = crate::verbatim_path::strip_windows_verbatim_prefix_str(&cfg.active_model);
    let identity = serde_json::json!({"root":root(),"manifest":registration.manifest,"program":registration.executable_sha256,"probe":registration.probe_sha256,"artifacts":registration.artifacts_sha256,"model":model.as_ref(),"launch":launch_fingerprint(&registration.manifest,cfg)});
    format!("{:x}", Sha256::digest(identity.to_string().as_bytes()))
}
pub(super) fn cached_probe(
    registration: &Registration,
    cfg: &AppConfig,
) -> Result<Option<CachedModelProbe>, String> {
    let mut map = MODEL_PROBES
        .lock()
        .map_err(|_| "adapter model probe cache lock was poisoned")?;
    Ok(map.get(&model_key(registration, cfg)))
}
pub(super) fn store_model_probe(
    registration: &Registration,
    cfg: &AppConfig,
    result: Result<ProbeResult, AppError>,
) -> Result<(), String> {
    let mut map = MODEL_PROBES
        .lock()
        .map_err(|_| "adapter model probe cache lock was poisoned")?;
    map.insert(
        model_key(registration, cfg),
        CachedModelProbe {
            registration: path(
                registration.manifest.engine_id,
                &registration.manifest.runtime_id,
            )?,
            fingerprint: fingerprint(&cfg.active_model),
            result,
        },
    );
    Ok(())
}

pub fn root() -> PathBuf {
    crate::runtime::runtimes_root().join("adapters")
}
pub(super) fn path(engine: ProviderId, runtime: &str) -> Result<PathBuf, AppError> {
    if !engine.is_custom() {
        return Err(AppError::validation(
            "external registrations require a custom.* engine ID",
        ));
    }
    python_env::validate_id(runtime)?;
    let target = root()
        .join(engine.as_str())
        .join(runtime)
        .join("registration.json");
    for component in [
        root(),
        root().join(engine.as_str()),
        root().join(engine.as_str()).join(runtime),
        target.clone(),
    ] {
        if fs::symlink_metadata(&component).is_ok_and(|meta| meta.file_type().is_symlink()) {
            return Err(AppError::validation(
                "runtime registration paths must not be symbolic links",
            ));
        }
    }
    Ok(target)
}
pub(super) fn bounded_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T, AppError> {
    let file = fs::File::open(path).map_err(|e| {
        AppError::new(
            AppError::from_io(&e).kind,
            format!("cannot read runtime registration: {e}"),
        )
    })?;
    let mut bytes = Vec::new();
    file.take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| AppError::from_io(&e))?;
    if bytes.len() as u64 > LIMIT {
        return Err(AppError::validation("runtime registration exceeds 256 KiB"));
    }
    serde_json::from_slice(&bytes)
        .map_err(|e| AppError::validation(format!("invalid runtime registration: {e}")))
}
pub(super) fn digest(path: &Path) -> Result<String, AppError> {
    digest_cancellable(path, None)
}
pub(super) fn digest_cancellable(
    path: &Path,
    cancel: Option<&AtomicBool>,
) -> Result<String, AppError> {
    let mut file = fs::File::open(path).map_err(|e| {
        AppError::new(
            AppError::from_io(&e).kind,
            format!("runtime executable is unreadable: {e}"),
        )
    })?;
    let mut sha = Sha256::new();
    let mut buffer = [0; 32768];
    loop {
        if cancel.is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Acquire)) {
            return Err(AppError::cancelled("runtime probe cancelled"));
        }
        let n = file.read(&mut buffer).map_err(|e| AppError::from_io(&e))?;
        if n == 0 {
            break;
        }
        sha.update(&buffer[..n]);
    }
    Ok(format!("{:x}", sha.finalize()))
}
fn read_registration_record(engine: ProviderId, runtime: &str) -> Result<Registration, AppError> {
    let registered: Registration = bounded_json(&path(engine, runtime)?)?;
    #[cfg(test)]
    observe_registry_inventory(true);
    if registered.manifest.engine_id != engine || registered.manifest.runtime_id != runtime {
        return Err(AppError::validation(
            "runtime registration identity mismatch",
        ));
    }
    Ok(registered)
}
pub(super) fn read_registration(
    engine: ProviderId,
    runtime: &str,
) -> Result<Registration, AppError> {
    let registered = read_registration_record(engine, runtime).map_err(|error| {
        if error.code.is_some() || error.kind != crate::error::ErrorKind::NotFound {
            error
        } else {
            error.with_code("runtime_not_installed")
        }
    })?;
    validate_manifest(&registered.manifest)
        .map_err(|error| AppError::validation(error).with_code("configuration_invalid"))?;
    Ok(registered)
}

/// An older option contract can become invalid without making its stored
/// registration disappear. Expose a non-runnable inventory entry for review
/// or removal; executable/probe/launch reads still require the strict check.
pub(super) fn registration_for_inventory(
    mut registered: Registration,
) -> Result<Registration, AppError> {
    if let Err(error) = validate_manifest(&registered.manifest) {
        let mut base = registered.manifest.clone();
        base.options.clear();
        base.option_metadata = None;
        validate_manifest(&base).map_err(AppError::validation)?;
        registered.manifest = base;
        registered.error = Some(format!("runtime options need review: {error}"));
    }
    Ok(registered)
}
pub fn manifest(engine: ProviderId, runtime: &str) -> Result<RuntimeManifest, AppError> {
    Ok(read_registration(engine, runtime)?.manifest)
}

/// Repairing reviewed help must not complete a different registration or run
/// another probe. A later model-specific probe may legitimately replace the
/// original model-independent result, while the manifest and files stay fixed.
pub(crate) fn manifest_for_help_resume(
    expected: &RuntimeManifest,
) -> Result<RuntimeManifest, AppError> {
    let registered = read_registration(expected.engine_id, &expected.runtime_id)?;
    if registered.manifest != *expected {
        return Err(AppError::validation(
            "the registered runtime changed; review its entry point again",
        ));
    }
    if expected
        .artifacts
        .iter()
        .any(|path| !registered.artifacts_sha256.contains_key(path))
        || registered
            .artifacts_sha256
            .keys()
            .any(|path| !expected.artifacts.contains(path))
    {
        return Err(AppError::validation(
            "the registered runtime's artifact hashes are incomplete",
        ));
    }
    check_files(&registered)?;
    let probe = registered
        .probe
        .as_ref()
        .ok_or_else(|| AppError::not_found("the registered runtime has no completed probe"))?;
    validate_probe_result(probe, &registered.manifest, None).map_err(AppError::validation)?;
    Ok(registered.manifest)
}
/// The exact bytes a registration is stored as, refused when the reader
/// (`bounded_json`) could not read them back. Nothing is written then.
pub(super) fn record_bytes(registered: &Registration) -> Result<Vec<u8>, String> {
    let bytes = serde_json::to_vec_pretty(registered).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > LIMIT {
        return Err(format!(
            "the runtime registration record would be {} KiB; registrations are limited to {} KiB. Shorten the manifest's artifact paths, options or option metadata",
            bytes.len().div_ceil(1024),
            LIMIT / 1024
        ));
    }
    Ok(bytes)
}
pub(super) fn save(registered: &Registration) -> Result<(), AppError> {
    let target = path(
        registered.manifest.engine_id,
        &registered.manifest.runtime_id,
    )?;
    let bytes = record_bytes(registered).map_err(AppError::validation)?;
    fs::create_dir_all(target.parent().unwrap()).map_err(|e| AppError::from_io(&e))?;
    crate::config::atomic_write(&target, &bytes)
}

pub(super) fn check_files(r: &Registration) -> Result<(), AppError> {
    if digest(Path::new(&r.manifest.launch.program))? != r.executable_sha256
        || digest(Path::new(&r.manifest.probe.program))? != r.probe_sha256
    {
        return Err(AppError::validation(
            "adapter executable changed; register the updated build explicitly",
        ));
    }
    check_artifacts(r)
}
pub(super) fn check_artifacts(r: &Registration) -> Result<(), AppError> {
    for (path, expected) in &r.artifacts_sha256 {
        if digest(Path::new(path))? != *expected {
            return Err(AppError::validation(
                "adapter artifact changed; register the updated build explicitly",
            ));
        }
    }
    Ok(())
}

/// Help may execute the underlying automatic engine, but never trusts a
/// changed registration artifact or a caller-supplied replacement manifest.
pub(crate) fn check_automatic_help_files(manifest: &RuntimeManifest) -> Result<(), String> {
    let registration = read_registration(manifest.engine_id, &manifest.runtime_id)?;
    if registration.manifest != *manifest
        || !runtime_auto::is_owned_manifest(manifest)
        || manifest.artifacts.len() != registration.artifacts_sha256.len()
        || manifest
            .artifacts
            .iter()
            .any(|path| !registration.artifacts_sha256.contains_key(path))
    {
        return Err(
            "automatic connection artifact identity is incomplete; find the installation again"
                .into(),
        );
    }
    check_artifacts(&registration).map_err(Into::into)
}
/// What the inventory reports. An automatic connection's helper is AioLM
/// itself, so an app update replaces it; the next probe or launch adopts the
/// running build after rechecking every engine and connection file
/// (`refresh`). Only those engine-side files can make it unusable here.
pub(super) fn check_inventory_files(r: &Registration) -> Result<(), AppError> {
    let result = if runtime_auto::is_owned_manifest(&r.manifest) {
        check_artifacts(r)
    } else {
        check_files(r)
    };
    result.map_err(|error| {
        let code = error
            .code
            .unwrap_or(if error.kind == crate::error::ErrorKind::Validation {
                "runtime_unsupported"
            } else {
                "runtime_not_installed"
            });
        AppError::new(error.kind, error.message).with_code(code)
    })
}

pub fn remove(engine: ProviderId, runtime: &str) -> Result<(), AppError> {
    let target = path(engine, runtime)?;
    fs::remove_file(&target).map_err(|e| AppError::from_io(&e))?;
    MODEL_PROBES
        .lock()
        .map_err(|_| "adapter model probe cache lock was poisoned")?
        .remove_registration(&target);
    // Never recursively remove anything in an external engine's directory.
    match fs::remove_dir(target.parent().unwrap()) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::DirectoryNotEmpty => Ok(()),
        Err(error) => Err(AppError::from_io(&error)),
    }
}
#[cfg(test)]
std::thread_local! {
    pub(super) static REGISTRY_INVENTORY_COUNTS: std::cell::Cell<Option<(usize, usize)>> =
        const { std::cell::Cell::new(None) };
}

#[cfg(test)]
fn observe_registry_inventory(record_read: bool) {
    REGISTRY_INVENTORY_COUNTS.with(|counts| {
        if let Some((scans, records)) = counts.get() {
            counts.set(Some((
                scans + usize::from(!record_read),
                records + usize::from(record_read),
            )));
        }
    });
}

pub(super) fn registrations() -> Vec<Registration> {
    #[cfg(test)]
    observe_registry_inventory(false);
    let mut result = Vec::new();
    for engine in fs::read_dir(root())
        .into_iter()
        .flatten()
        .flatten()
        .take(128)
    {
        if !engine.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let Some(id) = engine
            .file_name()
            .to_str()
            .and_then(ProviderId::parse)
            .filter(|id| id.is_custom())
        else {
            continue;
        };
        for runtime in fs::read_dir(engine.path())
            .into_iter()
            .flatten()
            .flatten()
            .take(128)
        {
            if !runtime.file_type().is_ok_and(|kind| kind.is_dir()) {
                continue;
            }
            if let Some(name) = runtime.file_name().to_str() {
                if let Ok(r) =
                    read_registration_record(id, name).and_then(registration_for_inventory)
                {
                    result.push(r);
                }
            }
        }
    }
    result.sort_by(|a, b| {
        (a.manifest.engine_id, a.manifest.runtime_id.as_str())
            .cmp(&(b.manifest.engine_id, b.manifest.runtime_id.as_str()))
    });
    result
}
