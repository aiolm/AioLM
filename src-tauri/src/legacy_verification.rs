//! Apply and override numerical failures saved by earlier releases.
mod python;

use crate::config::AppConfig;
use crate::error::AppError;
use crate::gpu::ResolvedGpu;
use crate::providers::{provider_of, ProviderId};
use crate::runtime;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub(crate) const RECORDS_FILE: &str = "verification.json";

// These values are part of the on-disk key format.
const SUITE_VERSION: u32 = 1;
const LEGACY_REFERENCE_ID: &str = "stories15M-q4_0";
const LEGACY_REFERENCE_DIGEST: &str =
    "66967fbece6dbe97886593fdbb73589584927e29119ec31f08090732d1861739";
static CACHE_ACCESS: Mutex<()> = Mutex::new(());

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Verdict {
    Pass,
    Fail,
    Unsupported,
}

#[derive(Deserialize, Serialize)]
struct Record {
    verdict: Verdict,
    detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ratio: Option<f64>,
    #[serde(flatten)]
    extra: Map<String, Value>,
}

#[derive(Default, Deserialize, Serialize)]
struct Cache {
    #[serde(default)]
    deep: BTreeMap<String, Record>,
    #[serde(default)]
    overrides: Vec<String>,
    #[serde(flatten)]
    extra: Map<String, Value>,
}

impl Cache {
    fn failure(&self, key: &str) -> Option<&Record> {
        self.deep
            .get(key)
            .filter(|record| record.verdict == Verdict::Fail)
    }

    fn check(&self, key: &str) -> Result<(), AppError> {
        if let Some(record) = self.failure(key) {
            if !self
                .overrides
                .iter()
                .any(|override_key| override_key == key)
            {
                let measured = record
                    .ratio
                    .map(|ratio| format!(" Measured perplexity ratio {ratio:.3}."))
                    .unwrap_or_default();
                return Err(AppError::validation(format!(
                    "A previous verification recorded wrong results for this model, runtime and device placement.{measured} {} Select a different runtime build or GPU selection, or approve verification override key {key}.",
                    record.detail
                ))
                .with_code("verification_failed"));
            }
        }
        Ok(())
    }
}

fn cache_path() -> Result<PathBuf, AppError> {
    Ok(crate::home::resolve_aiolm_home()
        .map_err(AppError::unavailable)?
        .join(RECORDS_FILE))
}

fn read_cache(path: &Path) -> Result<Cache, AppError> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Cache::default()),
        Err(error) => return Err(AppError::io("cannot read verification records", &error)),
    };
    match serde_json::from_slice(&bytes) {
        Ok(cache) => Ok(cache),
        Err(error) => {
            let backup = path.with_file_name(format!(
                "{RECORDS_FILE}.corrupt-{}",
                uuid::Uuid::new_v4().simple()
            ));
            fs::rename(path, &backup).map_err(|cause| {
                AppError::io("cannot preserve malformed verification records", &cause)
            })?;
            eprintln!(
                "cannot parse verification records ({error}); preserved them at {}",
                backup.display()
            );
            Ok(Cache::default())
        }
    }
}

pub(crate) fn allow_override(key: &str) -> Result<(), AppError> {
    allow_override_at(&cache_path()?, key)
}

fn allow_override_at(path: &Path, key: &str) -> Result<(), AppError> {
    if key.len() != 64 || !key.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(AppError::validation(
            "that is not a verification override key",
        ));
    }
    let _access = CACHE_ACCESS
        .lock()
        .map_err(|_| AppError::internal("verification records lock was poisoned"))?;
    let mut cache = read_cache(path)?;
    if cache.failure(key).is_none() {
        return Err(AppError::not_found(
            "no recorded verification failure matches that override key",
        ));
    }
    if !cache.overrides.iter().any(|item| item == key) {
        cache.overrides.push(key.to_owned());
        let bytes = serde_json::to_vec_pretty(&cache)
            .map_err(|error| AppError::internal(error.to_string()))?;
        crate::config::atomic_write(path, &bytes)?;
    }
    Ok(())
}

pub(crate) fn check_launch(
    cfg: &AppConfig,
    resolved: &ResolvedGpu,
    capabilities: Option<&runtime::RuntimeCapabilities>,
    hardware_fingerprint: Option<&str>,
) -> Result<(), AppError> {
    let provider = provider_of(cfg);
    if provider.is_custom() || (provider == ProviderId::Llama && !uses_accelerator(cfg, resolved)) {
        return Ok(());
    }
    let cache = {
        let _access = CACHE_ACCESS
            .lock()
            .map_err(|_| AppError::internal("verification records lock was poisoned"))?;
        read_cache(&cache_path()?)?
    };
    if !cache
        .deep
        .values()
        .any(|record| record.verdict == Verdict::Fail)
    {
        return Ok(());
    }
    let detected;
    let host = match hardware_fingerprint {
        Some(host) => host,
        None => {
            detected = crate::hardware::detect().fingerprint;
            &detected
        }
    };
    let Some(capabilities) = capabilities else {
        return match crate::providers::selected_python_runtime(cfg) {
            Ok(runtime) => cache.check(&python::engine_key(cfg, &runtime, host)),
            Err(_) => Ok(()),
        };
    };
    let placement_key = cache_key_with_runtime_identity(
        cfg,
        resolved,
        host,
        &capabilities.devices,
        &runtime::verification_identity(&cfg.active_backend, &cfg.active_build),
    );
    if cache.overrides.contains(&placement_key) {
        return Ok(());
    }
    cache.check(&deep_key_from_canary_key(cfg, &placement_key))
}

fn uses_accelerator(cfg: &AppConfig, resolved: &ResolvedGpu) -> bool {
    if cfg.ngl == 0 && !crate::tuning_defaults::inherited(cfg, "ngl") {
        return false;
    }
    if resolved.device_flag.as_deref() == Some("none") {
        return false;
    }
    !cfg.active_backend.is_empty() && cfg.active_backend != "cpu"
}

/// Identify the weights without hashing them: a multi-gigabyte model cannot be
/// digested on every launch, but its path, size and modification time together
/// change whenever the file does.
fn model_identity(path: &str) -> String {
    let meta = fs::metadata(path).ok();
    let size = meta.as_ref().map(|value| value.len()).unwrap_or_default();
    let modified = meta
        .as_ref()
        .and_then(|value| value.modified().ok())
        .and_then(|value| value.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|value| value.as_secs())
        .unwrap_or_default();
    format!("{path}|{size}|{modified}")
}

fn deep_key_from_canary_key(cfg: &AppConfig, canary_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"deep\0");
    hasher.update(canary_key.as_bytes());
    hasher.update([0u8]);
    hasher.update(model_identity(&cfg.active_model).as_bytes());
    hasher.update([0u8]);
    hasher.update(cfg.ngl.to_string().as_bytes());
    format!("{:x}", hasher.finalize())
}

fn cache_key_with_runtime_identity(
    cfg: &AppConfig,
    resolved: &ResolvedGpu,
    hardware_fingerprint: &str,
    runtime_devices: &[String],
    runtime_identity: &str,
) -> String {
    let mut hasher = Sha256::new();
    for part in [
        SUITE_VERSION.to_string().as_str(),
        LEGACY_REFERENCE_ID,
        LEGACY_REFERENCE_DIGEST,
        cfg.active_backend.as_str(),
        cfg.active_build.as_str(),
        runtime_identity,
        resolved.device_flag.as_deref().unwrap_or(""),
        resolved.split_mode.unwrap_or(""),
        &resolved
            .main_gpu_index
            .map(|index| index.to_string())
            .unwrap_or_default(),
        &resolved
            .tensor_split
            .iter()
            .map(f32::to_string)
            .collect::<Vec<_>>()
            .join(","),
        // Offload on or off changes which kernels run; the exact layer count
        // does not, and bucketing keeps a slider from invalidating the cache.
        if cfg.ngl > 0 { "offload" } else { "host" },
        hardware_fingerprint,
        // Driver or device-order changes show up in the runtime's own listing.
        &runtime_devices.join(";"),
    ] {
        hasher.update(part.as_bytes());
        hasher.update([0u8]);
    }
    format!("{:x}", hasher.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // Generated by the earlier key format for the synthetic placement below.
    const SAVED_KEY: &str = "746c51ba6f4626e3807a3b36aad103c4d3d35caa63959cc440c9f536d036e1a3";

    fn failure() -> Value {
        json!({"verdict": "fail", "detail": "Synthetic divergence", "suite_version": 1,
            "recorded_at": "1700000000", "median_kld": 0.6})
    }

    #[test]
    fn legacy_llama_key_matches_only_the_recorded_placement() {
        let cfg = AppConfig {
            active_backend: "rocm".into(),
            active_build: "b1234".into(),
            active_model: String::new(),
            ngl: 99,
            ..Default::default()
        };
        let gpu = ResolvedGpu {
            device_flag: Some("ROCm0,ROCm1".into()),
            split_mode: Some("layer"),
            tensor_split: vec![1.0, 1.0],
            ..Default::default()
        };
        let devices = ["ROCm0".into(), "ROCm1".into()];
        let key_for = |inventory| {
            deep_key_from_canary_key(
                &cfg,
                &cache_key_with_runtime_identity(&cfg, &gpu, "synthetic-host", &devices, inventory),
            )
        };
        let cache: Cache =
            serde_json::from_value(json!({"deep": {(SAVED_KEY): failure()}})).unwrap();
        assert_eq!(key_for("synthetic-inventory"), SAVED_KEY);
        let refusal = cache.check(&key_for("synthetic-inventory")).unwrap_err();
        assert_eq!(refusal.code, Some("verification_failed"));
        assert!(refusal
            .message
            .ends_with(&format!("verification override key {SAVED_KEY}.")));
        assert!(cache.check(&key_for("replaced-inventory")).is_ok());
    }

    #[test]
    fn approving_one_failure_preserves_other_records_and_is_idempotent() {
        let root =
            std::env::temp_dir().join(format!("aiolm-legacy-verdicts-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let path = root.join(RECORDS_FILE);
        let other = "b".repeat(64);
        let missing = "c".repeat(64);
        let previous = json!({"deep": {(SAVED_KEY): failure(), (&other): failure()},
            "entries": {"synthetic-reference": failure()}, "overrides": []});
        fs::write(&path, serde_json::to_vec(&previous).unwrap()).unwrap();

        assert!(allow_override_at(&path, &missing).is_err());
        allow_override_at(&path, SAVED_KEY).unwrap();
        allow_override_at(&path, SAVED_KEY).unwrap();
        let cache = read_cache(&path).unwrap();
        assert!(cache.check(SAVED_KEY).is_ok());
        assert!(cache.check(&other).is_err());
        let mut expected = previous;
        expected["overrides"] = json!([SAVED_KEY]);
        assert_eq!(serde_json::to_value(cache).unwrap(), expected);
        fs::remove_dir_all(root).unwrap();
    }
}
