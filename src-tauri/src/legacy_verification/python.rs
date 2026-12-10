//! Identity format used by stored Python-engine numerical verdicts.
use super::SUITE_VERSION;
use crate::config::AppConfig;
use crate::providers::{
    artifacts, launch,
    python_env::{self, PythonRuntimeManifest},
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::Path};

const ENGINE_SUITE_VERSION: u32 = 2;

fn fingerprint(path: &Path) -> String {
    if path.is_dir() {
        let revision = artifacts::inspect_snapshot(path).revision;
        artifacts::local_fingerprint(path, revision.as_deref())
    } else {
        let mut digest = Sha256::new();
        digest.update(path.as_os_str().as_encoded_bytes());
        if let Ok(stamp) = crate::benchmark::identity::stamp(path) {
            digest.update(serde_json::to_vec(&stamp).unwrap_or_default());
        }
        // File-based models load configuration/tokenizer companions. Include
        // their identities without scanning unrelated models in the parent.
        for name in [
            "config.json",
            "generation_config.json",
            "tokenizer.json",
            "tokenizer_config.json",
            "special_tokens_map.json",
            "added_tokens.json",
            "vocab.json",
            "merges.txt",
            "tokenizer.model",
            "processor_config.json",
            "preprocessor_config.json",
            "chat_template.jinja",
        ] {
            let companion = path.with_file_name(name);
            digest.update(name.as_bytes());
            if let Ok(stamp) = crate::benchmark::identity::stamp(&companion) {
                digest.update(serde_json::to_vec(&stamp).unwrap_or_default());
                // Companions are small; bounded content also catches same-size edits.
                use std::io::Read;
                if let Ok(file) = std::fs::File::open(&companion) {
                    let mut bytes = Vec::new();
                    if file.take(4 * 1024 * 1024).read_to_end(&mut bytes).is_ok() {
                        digest.update(bytes);
                    }
                }
            }
        }
        format!("{:x}", digest.finalize())
    }
}

/// The key a Python engine verdict is stored under. Every input that changes
/// the computation is included, so a verdict never covers another runtime
/// version, model state, adapter or setting.
pub(super) fn engine_key(
    cfg: &AppConfig,
    runtime: &PythonRuntimeManifest,
    hardware_fingerprint: &str,
) -> String {
    let probe = runtime.probe.clone().unwrap_or_default();
    // These inherited GPU controls change the executed devices or kernels
    // without changing the hardware inventory. Store only their digest.
    let device_environment = device_environment_identity(python_env::engine_environment());
    let saved = launch::provider_options(cfg, runtime.provider);
    let adapters = launch::lora_adapters(&saved)
        .unwrap_or_default()
        .iter()
        .map(|adapter| format!("{}={}", adapter.name, fingerprint(Path::new(&adapter.path))))
        .collect::<Vec<_>>()
        .join(";");
    // Sorted explicitly: the key must not depend on map iteration order.
    let options: BTreeMap<String, Value> = saved.into_iter().collect();
    let companions = ["tokenizer", "hf_config_path"]
        .iter()
        .filter_map(|name| {
            options
                .get(*name)
                .and_then(Value::as_str)
                .map(|path| format!("{name}={}", fingerprint(Path::new(path))))
        })
        .collect::<Vec<_>>()
        .join(";");
    let model = cfg.active_model.trim();
    let mut hasher = Sha256::new();
    for part in [
        "engine-deep",
        &SUITE_VERSION.to_string(),
        &ENGINE_SUITE_VERSION.to_string(),
        runtime.provider.as_str(),
        &runtime.id,
        &runtime.python,
        &probe.version,
        &probe.imported_version,
        &probe.variant,
        &probe.metal_version,
        &probe.imported_metal_version,
        &probe.mlx_version,
        &serde_json::to_string(&probe.package_versions).unwrap_or_default(),
        &probe.python_version,
        &probe.python_arch,
        &probe.python_implementation,
        &probe.python_abi,
        &probe.accelerator,
        model,
        &fingerprint(Path::new(model)),
        &serde_json::to_string(&options).unwrap_or_default(),
        &adapters,
        &companions,
        &device_environment,
        hardware_fingerprint,
    ] {
        hasher.update(part.as_bytes());
        hasher.update([0u8]);
    }
    format!("{:x}", hasher.finalize())
}

fn device_environment_identity(
    environment: impl IntoIterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
) -> String {
    let controls: BTreeMap<String, String> = environment
        .into_iter()
        .filter_map(|(key, value)| {
            let key = key.to_string_lossy().to_ascii_uppercase();
            [
                "CUDA_VISIBLE_DEVICES",
                "CUDA_DEVICE_ORDER",
                "CUDA_MODULE_LOADING",
                "HIP_VISIBLE_DEVICES",
                "ROCR_VISIBLE_DEVICES",
                "HSA_OVERRIDE_GFX_VERSION",
                "HSA_ENABLE_SDMA",
                "GPU_MAX_HW_QUEUES",
                "AMD_SERIALIZE_KERNEL",
                "HSA_XNACK",
                "ROCBLAS_TENSILE_LIBPATH",
                "HIPBLASLT_TENSILE_LIBPATH",
                "ROCM_KPACK_PATH",
                "ROCM_KPACK_PATH_PREFIX",
                "ONEAPI_DEVICE_SELECTOR",
                "SYCL_DEVICE_FILTER",
                "ZE_AFFINITY_MASK",
            ]
            .contains(&key.as_str())
            .then(|| (key, value.to_string_lossy().into_owned()))
        })
        .collect();
    format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&controls).unwrap_or_default())
    )
}
