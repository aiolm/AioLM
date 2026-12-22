//! Server command lines and readiness checks for Python-based engines.
//!
//! The command line is built only from the selected runtime, the selected
//! model, application-owned bindings and validated schema options. Credentials
//! are passed through the environment variables each engine reads
//! (`VLLM_API_KEY`, `MLX_VLM_SERVER_API_KEY`), never on the command line where
//! other local processes could read them.
use super::artifacts::{self, ArtifactFormat, ModelArtifact};
use super::catalog_data as data;
use super::compat;
use super::options::{self, OptionIssue};
use super::python_env::{InstallationKind, PythonRuntimeManifest};
use super::ProviderId;
use crate::config::AppConfig;
use serde::Serialize;
use serde_json::{Map, Value};
use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// Options that bind files to the launch; they have dedicated controls and
/// validation instead of free-form schema entries.
pub const LORA_ADAPTERS_KEY: &str = "lora_adapters";
pub const REQUEST_LORA_KEY: &str = "request_lora";
pub const DRAFT_MODEL_KEY: &str = "draft_model";
pub const BINDING_KEYS: &[&str] = &[LORA_ADAPTERS_KEY, REQUEST_LORA_KEY, DRAFT_MODEL_KEY];

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct ProviderLora {
    pub name: String,
    pub path: String,
}

/// Saved options for one provider, without another provider's values.
pub fn provider_options(cfg: &AppConfig, provider: ProviderId) -> Map<String, Value> {
    cfg.provider_options
        .get(provider.as_str())
        .cloned()
        .unwrap_or_default()
}

/// Catalog values without a saved command-line position.
fn unordered(
    provider: ProviderId,
    options: &Map<String, Value>,
    recorded: &std::collections::BTreeSet<String>,
) -> Map<String, Value> {
    let mut selected = options::schema(provider)
        .iter()
        .filter(|spec| {
            spec.target == options::OptionTarget::Launch
                && !BINDING_KEYS.contains(&spec.key)
                && !recorded.contains(spec.key)
        })
        .filter_map(|spec| {
            options
                .get(spec.key)
                .map(|value| (spec.key.to_owned(), value.clone()))
        })
        .collect::<Map<_, _>>();
    if !recorded.contains(options::EXTRA_ARGS_KEY) {
        if let Some(value) = options.get(options::EXTRA_ARGS_KEY) {
            selected.insert(options::EXTRA_ARGS_KEY.into(), value.clone());
        }
    }
    selected
}

fn valid_adapter_name(name: &str) -> bool {
    name.len() <= 64
        && name.starts_with(|value: char| value.is_ascii_alphanumeric())
        && name
            .chars()
            .all(|value| value.is_ascii_alphanumeric() || "-_.".contains(value))
}

/// Paths are passed as separate argv words; argparse would read one that
/// starts with `-` as an option rather than as the value.
fn argument_path(label: &str, path: &str) -> Result<(), String> {
    if path.trim_start().starts_with('-') {
        return Err(format!("{label} path must not start with '-': {path}"));
    }
    Ok(())
}

const MAX_ADAPTER_CONFIG_BYTES: u64 = 1024 * 1024;
const VLLM_DEFAULT_MAX_LORA_RANK: i64 = 16;

fn nonempty_file(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|metadata| metadata.is_file() && metadata.len() > 0)
}

/// Adapters are directories holding the configuration and weights each engine
/// reads. A GGUF LoRA file is a llama.cpp format and is not accepted here.
///
/// vLLM v0.31.0 (`lora/peft_helper.py`, `lora/lora_model.py`): PEFT
/// `adapter_config.json` with a positive `r`, `lora_alpha` and
/// `target_modules`, no bias, no DoRA, `modules_to_save` limited to
/// classifier heads, `r` within `--max-lora-rank`, and weights in
/// `adapter_model.safetensors`. vLLM falls back to `adapter_model.bin`/`.pt`
/// through `torch.load(weights_only=True)`, a restricted unpickler whose
/// safety depends on the torch build of the runtime (external runtimes are not
/// pinned); AioLM loads model data only from safetensors, so those are refused.
/// mlx-vlm v0.7.6 (`trainer/utils.py` `apply_lora_layers`):
/// `adapter_config.json` with `rank` or `lora_parameters`, and
/// `adapters.safetensors`.
fn adapter_problem(provider: ProviderId, path: &Path, max_rank: Option<i64>) -> Option<String> {
    if !path.is_dir() {
        return Some(format!(
            "adapter directory does not exist: {}",
            path.display()
        ));
    }
    let config_path = path.join("adapter_config.json");
    let config = match std::fs::metadata(&config_path) {
        Ok(metadata) if metadata.is_file() && metadata.len() <= MAX_ADAPTER_CONFIG_BYTES => {
            match std::fs::read(&config_path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            {
                Some(Value::Object(config)) => config,
                _ => {
                    return Some(format!(
                        "{} is not a valid JSON object",
                        config_path.display()
                    ))
                }
            }
        }
        Ok(metadata) if metadata.is_file() => {
            return Some(format!(
                "{} is too large to be an adapter configuration",
                config_path.display()
            ))
        }
        _ => {
            return Some(format!(
                "{} is not a PEFT/MLX adapter (adapter_config.json is missing)",
                path.display()
            ))
        }
    };
    let name = path.display();
    match provider {
        ProviderId::Custom(_) => {
            return Some("external adapter bindings must be declared by its option schema".into())
        }
        ProviderId::Vllm => {
            let rank = match config.get("r").and_then(Value::as_i64) {
                Some(rank) if rank > 0 => rank,
                _ => {
                    return Some(format!(
                        "{name}: adapter_config.json needs a positive integer `r` (PEFT LoRA rank)"
                    ))
                }
            };
            if !config.get("lora_alpha").is_some_and(Value::is_number) {
                return Some(format!(
                    "{name}: adapter_config.json needs a numeric `lora_alpha`"
                ));
            }
            if !config
                .get("target_modules")
                .is_some_and(|value| value.is_string() || value.is_array())
            {
                return Some(format!(
                    "{name}: adapter_config.json needs `target_modules`"
                ));
            }
            if config.get("bias").is_some_and(|bias| bias != "none") {
                return Some(format!("{name}: vLLM does not support adapter bias"));
            }
            if config.get("use_dora") == Some(&Value::Bool(true)) {
                return Some(format!("{name}: vLLM does not support DoRA adapters"));
            }
            match config.get("modules_to_save") {
                None | Some(Value::Null) => {}
                Some(Value::Array(modules))
                    if modules
                        .iter()
                        .all(|module| matches!(module.as_str(), Some("classifier" | "score"))) => {}
                Some(_) => {
                    return Some(format!(
                        "{name}: vLLM only accepts modules_to_save of classifier or score heads"
                    ))
                }
            }
            let limit = max_rank.unwrap_or(VLLM_DEFAULT_MAX_LORA_RANK);
            if rank > limit {
                return Some(format!(
                    "{name}: LoRA rank {rank} exceeds max_lora_rank {limit}"
                ));
            }
            if !nonempty_file(&path.join("adapter_model.safetensors")) {
                if let Some(pickle) = ["adapter_model.bin", "adapter_model.pt"]
                    .into_iter()
                    .find(|file| path.join(file).is_file())
                {
                    return Some(format!(
                        "{name}: {pickle} is a pickle checkpoint; AioLM loads adapters only from adapter_model.safetensors. \
                         Re-save the adapter with safetensors (PEFT save_pretrained(..., safe_serialization=True))"
                    ));
                }
                return Some(format!("{name}: adapter_model.safetensors is missing"));
            }
        }
        ProviderId::MlxVlm => {
            if !config.contains_key("rank") && !config.contains_key("lora_parameters") {
                return Some(format!(
                    "{name}: adapter_config.json has no `rank` or `lora_parameters`"
                ));
            }
            if !nonempty_file(&path.join("adapters.safetensors")) {
                return Some(format!("{name}: adapters.safetensors is missing"));
            }
        }
        ProviderId::Llama => {
            return Some("llama.cpp adapters are configured in its own settings".into())
        }
    }
    None
}

/// A draft model is a complete local snapshot. Drafters often have no
/// tokenizer of their own, so only configuration and weights are required. A
/// `draft_kind` that contradicts the drafter's `model_type` is refused the way
/// mlx-vlm v0.7.6 `speculative/drafters` would refuse it after loading.
fn draft_problem(path: &Path, kind: Option<&str>) -> Option<String> {
    if !path.is_dir() {
        return Some(format!(
            "draft model directory does not exist: {}",
            path.display()
        ));
    }
    let artifact = artifacts::inspect_snapshot(path);
    let config = draft_config(path);
    // EAGLE-3 speculators checkpoints name their type only in
    // `speculators_model_type`, which the generic inspection does not read.
    if artifact.format == ArtifactFormat::Gguf
        || artifact.format == ArtifactFormat::Unknown
            && config.get("speculators_model_type").is_none()
    {
        return Some(format!(
            "{} is not a safetensors model snapshot",
            path.display()
        ));
    }
    if artifact.incomplete {
        return Some(format!(
            "the draft model download did not complete: {}",
            path.display()
        ));
    }
    if let Some(file) = artifact
        .missing
        .iter()
        .find(|file| file.as_str() != "tokenizer.json")
    {
        return Some(format!("the draft model is missing {file}"));
    }
    match (kind, mlx_drafter_kind(&artifact, &config)) {
        (Some(kind), Some(expected)) if kind != expected => Some(format!(
            "the draft model is a '{expected}' drafter but draft_kind is '{kind}'"
        )),
        _ => None,
    }
}

/// mlx-vlm `--draft-model`: besides being a complete snapshot, it must be a
/// checkpoint mlx-vlm v0.7.6 `get_model_and_args` loads as a drafter. Any
/// other model loads as a regular one, the server reports the drafter ready,
/// and then every generation fails.
fn mlx_draft_problem(path: &Path, kind: Option<&str>) -> Option<String> {
    if let Some(problem) = draft_problem(path, kind) {
        return Some(problem);
    }
    let artifact = artifacts::inspect_snapshot(path);
    let config = draft_config(path);
    let drafter_architecture = artifact.architectures.iter().any(|architecture| {
        matches!(
            architecture.as_str(),
            "DFlash2DraftModel" | "Gemma4DSparkModel"
        )
    });
    let drafter_type = draft_model_type(&artifact, &config).is_some_and(|model_type| {
        ["dflash", "dspark", "eagle", "assistant"]
            .iter()
            .any(|marker| model_type.contains(marker))
    });
    let drafter = mlx_drafter_kind(&artifact, &config).is_some()
        || config.get("dflash_config").is_some()
        || drafter_architecture
        || drafter_type;
    (!drafter).then(|| {
        format!(
            "{} is not a speculative drafter checkpoint: mlx-vlm needs an MTP, DFlash/DSpark or EAGLE-3 drafter, not a regular model",
            path.display()
        )
    })
}

fn draft_config(path: &Path) -> Value {
    std::fs::read(path.join("config.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .unwrap_or(Value::Null)
}

fn draft_model_type(artifact: &ModelArtifact, config: &Value) -> Option<String> {
    artifact
        .model_type
        .as_deref()
        .or_else(|| config.get("speculators_model_type").and_then(Value::as_str))
        .map(str::to_ascii_lowercase)
}

/// mlx-vlm v0.7.6 `_expected_drafter_kind`: the model_type table, an `mtp`
/// type name, then declared next-token-prediction layers.
fn mlx_drafter_kind(artifact: &ModelArtifact, config: &Value) -> Option<&'static str> {
    let declares_nextn = [Some(config), config.get("text_config")]
        .into_iter()
        .flatten()
        .any(|section| {
            section
                .get("num_nextn_predict_layers")
                .and_then(Value::as_i64)
                .is_some_and(|count| count > 0)
        });
    draft_model_type(artifact, config)
        .and_then(|model_type| {
            data::MLX_VLM_DRAFTER_KIND_BY_MODEL_TYPE
                .iter()
                .find(|(known, _)| *known == model_type)
                .map(|(_, kind)| *kind)
                .or_else(|| model_type.contains("mtp").then_some("mtp"))
        })
        .or_else(|| declares_nextn.then_some("mtp"))
}

/// Whether the selected model is served for embeddings only, decided by the
/// same compatibility verdict the UI and gateway use.
fn embedding_only(model: &Path, runtime: &PythonRuntimeManifest) -> bool {
    let Ok(artifact) = super::execution::inspect(model) else {
        return false;
    };
    let verdict = compat::assess(&artifact, runtime.provider, runtime.probe.as_ref());
    verdict.tasks.contains(&"embed") && !verdict.tasks.contains(&"generate")
}

pub fn lora_adapters(options: &Map<String, Value>) -> Result<Vec<ProviderLora>, String> {
    let Some(value) = options.get(LORA_ADAPTERS_KEY) else {
        return Ok(Vec::new());
    };
    let items = value
        .as_array()
        .ok_or("LoRA adapters must be a list of {name, path}")?;
    if items.len() > 32 {
        return Err("too many LoRA adapters (max 32)".into());
    }
    let mut adapters = Vec::new();
    for item in items {
        let name = item.get("name").and_then(Value::as_str).unwrap_or_default();
        let path = item.get("path").and_then(Value::as_str).unwrap_or_default();
        if !valid_adapter_name(name) {
            return Err(format!("invalid LoRA adapter name: '{name}'"));
        }
        if path.trim().is_empty() || path.contains('\0') || path.len() > 32_768 {
            return Err(format!("LoRA adapter '{name}' has an invalid path"));
        }
        if adapters
            .iter()
            .any(|adapter: &ProviderLora| adapter.name == name)
        {
            return Err(format!("duplicate LoRA adapter name: {name}"));
        }
        adapters.push(ProviderLora {
            name: name.to_owned(),
            path: path.to_owned(),
        });
    }
    Ok(adapters)
}

/// Schema issues plus binding issues, for display and to refuse a launch.
pub fn option_issues(provider: ProviderId, options: &Map<String, Value>) -> Vec<OptionIssue> {
    let mut issues = options::validate_entries(
        provider,
        options
            .iter()
            .filter(|(key, _)| !BINDING_KEYS.contains(&key.as_str())),
    );
    let mut binding = |key: &str, message: String| {
        issues.push(OptionIssue {
            key: key.to_owned(),
            code: "binding",
            message,
        })
    };
    match lora_adapters(options) {
        Ok(adapters) => {
            if provider == ProviderId::MlxVlm && adapters.len() > 1 {
                binding(
                    LORA_ADAPTERS_KEY,
                    "mlx-vlm loads one adapter per server (--adapter-path)".into(),
                );
            }
            if let Some(selected) = options.get(REQUEST_LORA_KEY) {
                match selected.as_str() {
                    Some(name) if adapters.iter().any(|adapter| adapter.name == name) => {}
                    _ => binding(
                        REQUEST_LORA_KEY,
                        "the request adapter must name a configured adapter".into(),
                    ),
                }
                if provider != ProviderId::Vllm {
                    binding(
                        REQUEST_LORA_KEY,
                        "only vLLM selects adapters per request".into(),
                    );
                }
            }
        }
        Err(error) => binding(LORA_ADAPTERS_KEY, error),
    }
    if let Some(value) = options.get(DRAFT_MODEL_KEY) {
        if provider != ProviderId::MlxVlm {
            binding(
                DRAFT_MODEL_KEY,
                "vLLM configures draft models through speculative_config".into(),
            );
        } else if value
            .as_str()
            .is_none_or(|path| path.trim().is_empty() || path.contains('\0'))
        {
            binding(
                DRAFT_MODEL_KEY,
                "the draft model must be a local model directory".into(),
            );
        }
    }
    if provider == ProviderId::Vllm {
        // vLLM v0.31.0 `cli_args.validate_parsed_serve_args` exits when auto
        // tool choice has no parser.
        if options.get("enable_auto_tool_choice") == Some(&Value::Bool(true))
            && !options.contains_key("tool_call_parser")
        {
            issues.push(OptionIssue {
                key: "enable_auto_tool_choice".into(),
                code: "binding",
                message: "enable_auto_tool_choice requires tool_call_parser".into(),
            });
        }
    }
    issues
}

/// Server flags a saved option makes the command line carry, including the
/// dedicated bindings, so a probed runtime can say which it lacks.
fn option_flags(provider: ProviderId, key: &str, value: &Value) -> Vec<String> {
    match (provider, key) {
        (ProviderId::Vllm, LORA_ADAPTERS_KEY)
            if value.as_array().is_some_and(|items| !items.is_empty()) =>
        {
            vec!["--enable-lora".into(), "--lora-modules".into()]
        }
        (ProviderId::MlxVlm, LORA_ADAPTERS_KEY)
            if value.as_array().is_some_and(|items| !items.is_empty()) =>
        {
            vec!["--adapter-path".into()]
        }
        (ProviderId::MlxVlm, DRAFT_MODEL_KEY) => vec!["--draft-model".into()],
        _ => {
            let Some(spec) = options::schema(provider)
                .iter()
                .find(|spec| spec.key == key)
            else {
                return Vec::new();
            };
            match (spec.flag, spec.kind) {
                (Some(flag), options::OptionKind::Toggle) if value == &Value::Bool(false) => {
                    vec![format!("--no-{}", &flag[2..])]
                }
                (Some(_), options::OptionKind::Flag) if value != &Value::Bool(true) => Vec::new(),
                (Some(flag), _) => vec![flag.to_owned()],
                (None, _) => Vec::new(),
            }
        }
    }
}

/// Flags the probed server reports, when the probe recorded them.
fn probed_flags(runtime: &PythonRuntimeManifest) -> Option<&[String]> {
    runtime
        .probe
        .as_ref()
        .map(|probe| probe.server_flags.as_slice())
        .filter(|flags| !flags.is_empty())
}

fn vllm_has_raw_flag(options: &Map<String, Value>, flag: &str) -> bool {
    options
        .get(options::EXTRA_ARGS_KEY)
        .and_then(Value::as_array)
        .is_some_and(|arguments| {
            arguments
                .iter()
                .filter_map(Value::as_str)
                .any(|argument| options::canonical_flag(ProviderId::Vllm, argument) == flag)
        })
}

/// Chat needs tokenizer/cache counts and decode timings during ordinary use.
/// Enable only flags the selected installation reported, without modifying
/// profiles or overriding explicit choices. Unknown/older runtimes keep their
/// own defaults, and disabled engine statistics preclude per-request timing.
fn enable_supported_vllm_telemetry(
    runtime: &PythonRuntimeManifest,
    saved_options: &Map<String, Value>,
    launch_options: &mut Map<String, Value>,
) {
    let Some(flags) = probed_flags(runtime) else {
        return;
    };
    for (key, flag) in [
        (
            "enable_prompt_tokens_details",
            "--enable-prompt-tokens-details",
        ),
        ("enable_per_request_metrics", "--enable-per-request-metrics"),
    ] {
        if !saved_options.contains_key(key)
            && flags.iter().any(|supported| supported == flag)
            && (key != "enable_per_request_metrics"
                || !vllm_has_raw_flag(saved_options, "--disable-log-stats"))
        {
            launch_options.insert(key.into(), Value::Bool(true));
        }
    }
}

const METAL_UNSUPPORTED_KEYS: &[&str] = &[
    "cpu_offload_gb",
    "tensor_parallel_size",
    "pipeline_parallel_size",
    "min_tokens",
    "logit_bias",
];
const METAL_KV_DTYPES: &[&str] = &["auto", "float16", "bfloat16"];
const METAL_QUANTIZATIONS: &[&str] = &[
    "awq",
    "auto_awq",
    "gguf",
    "fp8",
    "mxfp4",
    "compressed-tensors",
];
// Raw flags are deliberately limited to observability and synchronous
// scheduling. Loader/backend/config overrides could bypass model evidence or
// change app-owned companions; they need a typed, validated setting first.
const METAL_RAW_FLAGS: &[&str] = &[
    "--disable-log-stats",
    "--enable-log-requests",
    "--disable-log-requests",
    "--no-async-scheduling",
];

/// The runtime-scoped schema keeps saved rejected values available to the UI
/// separately, while showing only flags this runtime can actually honor.
pub fn option_schema(runtime: &PythonRuntimeManifest) -> Vec<options::OptionSpec> {
    let metal = runtime.provider == ProviderId::Vllm && compat::is_metal(runtime.probe.as_ref());
    options::schema(runtime.provider)
        .iter()
        .filter_map(|spec| {
            if metal && METAL_UNSUPPORTED_KEYS.contains(&spec.key) {
                return None;
            }
            if let (Some(flag), Some(flags)) = (spec.flag, probed_flags(runtime)) {
                if !flags
                    .iter()
                    .any(|known| known == flag || known == &format!("--no-{}", &flag[2..]))
                {
                    return None;
                }
            }
            let mut spec = *spec;
            if metal && spec.key == "kv_cache_dtype" {
                spec.kind = options::OptionKind::Choice {
                    choices: METAL_KV_DTYPES,
                };
            }
            if metal && spec.key == "quantization" {
                spec.kind = options::OptionKind::Choice {
                    choices: METAL_QUANTIZATIONS,
                };
            }
            Some(spec)
        })
        .collect()
}

fn metal_option_issues(options: &Map<String, Value>) -> Vec<OptionIssue> {
    let mut issues = Vec::new();
    let mut reject = |key: &str, message: &str| {
        issues.push(OptionIssue {
            key: key.into(),
            code: "variant",
            message: message.into(),
        })
    };
    for key in METAL_UNSUPPORTED_KEYS {
        if options.contains_key(*key) {
            reject(key, "this setting is unavailable in the app's single-device Metal launch; clear the saved value");
        }
    }
    if options
        .get("kv_cache_dtype")
        .and_then(Value::as_str)
        .is_some_and(|dtype| !METAL_KV_DTYPES.contains(&dtype))
    {
        reject("kv_cache_dtype", "Metal KV cache uses model dtype; quantized KV dtypes are unsupported (TurboQuant uses a separate plugin configuration)");
    }
    if let Some(kv) = options
        .get("kv_cache_dtype")
        .and_then(Value::as_str)
        .filter(|v| *v != "auto")
    {
        let dtype = options
            .get("dtype")
            .and_then(Value::as_str)
            .unwrap_or("auto");
        let normalized = match dtype {
            "half" => "float16",
            other => other,
        };
        if normalized != kv {
            reject("kv_cache_dtype", "an explicit Metal KV dtype requires the same explicit model dtype; use auto otherwise");
        }
    }
    if options
        .get("quantization")
        .and_then(Value::as_str)
        .is_some_and(|q| !METAL_QUANTIZATIONS.contains(&q))
    {
        reject(
            "quantization",
            "the selected quantization method is not supported by the Metal MLX loader",
        );
    }
    if let Some(limits) = options
        .get("limit_mm_per_prompt")
        .and_then(Value::as_object)
    {
        if limits
            .iter()
            .any(|(name, value)| name != "image" && value.as_u64() != Some(0))
        {
            reject(
                "limit_mm_per_prompt",
                "Metal chat accepts only image media; audio/video limits must be zero",
            );
        }
    }
    if let Some(extra) = options
        .get(options::EXTRA_ARGS_KEY)
        .and_then(Value::as_array)
    {
        for arg in extra.iter().filter_map(Value::as_str) {
            let flag = options::canonical_flag(ProviderId::Vllm, arg);
            if !METAL_RAW_FLAGS.contains(&flag.as_str()) || arg.contains('=') {
                reject(options::EXTRA_ARGS_KEY, "Metal extra_args accepts only standalone logging flags and --no-async-scheduling; loader, config, companion and backend overrides require validated app controls");
            }
        }
    }
    if let Some(spec) = options.get("speculative_config").and_then(Value::as_object) {
        const SPEC_KEYS: &[&str] = &[
            "method",
            "model",
            "num_speculative_tokens",
            "num_speculative_tokens_per_decode_step",
            "prompt_lookup_min",
            "prompt_lookup_max",
            "use_heterogeneous_vocab",
        ];
        if spec.keys().any(|key| !SPEC_KEYS.contains(&key.as_str())) {
            reject("speculative_config", "Metal speculative_config contains an unvalidated setting; use only documented method, model, token count and ngram lookup controls");
        }
        if options.get("enable_lora") == Some(&Value::Bool(true))
            || options
                .get(LORA_ADAPTERS_KEY)
                .and_then(Value::as_array)
                .is_some_and(|v| !v.is_empty())
        {
            reject(
                "speculative_config",
                "Metal does not combine LoRA with speculative decoding",
            );
        }
        if !matches!(
            spec.get("method").and_then(Value::as_str),
            Some("mtp" | "draft_model" | "ngram")
        ) {
            reject(
                "speculative_config",
                "Metal supports only mtp, draft_model and ngram speculative methods",
            );
        }
        if spec
            .get("num_speculative_tokens")
            .and_then(Value::as_u64)
            .is_none_or(|n| n == 0 || n > 64)
        {
            reject(
                "speculative_config",
                "speculative decoding requires num_speculative_tokens between 1 and 64",
            );
        }
        if spec.get("use_heterogeneous_vocab") == Some(&Value::Bool(true)) {
            reject(
                "speculative_config",
                "Metal speculative decoding requires identical target and draft vocabularies",
            );
        }
        if spec
            .get("use_heterogeneous_vocab")
            .is_some_and(|v| !v.is_boolean())
        {
            reject(
                "speculative_config",
                "use_heterogeneous_vocab must be a boolean",
            );
        }
        for key in ["prompt_lookup_min", "prompt_lookup_max"] {
            if spec
                .get(key)
                .is_some_and(|v| v.as_u64().is_none_or(|n| n == 0 || n > 1024))
            {
                reject(
                    "speculative_config",
                    "ngram lookup bounds must be integers between 1 and 1024",
                );
            }
        }
        if let Some(steps) = spec.get("num_speculative_tokens_per_decode_step") {
            let max = spec
                .get("num_speculative_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            if steps.as_array().is_none_or(|items| {
                items.is_empty()
                    || items.len() > 1024
                    || items.iter().any(|v| v.as_u64().is_none_or(|n| n > max))
            }) {
                reject("speculative_config", "dynamic speculative token counts must be a nonempty list bounded by num_speculative_tokens");
            }
        }
        if spec.contains_key("long_prefill_token_threshold") {
            reject("speculative_config", "long_prefill_token_threshold is a scheduler setting, not a Metal speculative setting");
        }
    }
    issues
}

fn local_model_config(path: &Path) -> Result<Value, String> {
    let file = path.join("config.json");
    let metadata = std::fs::metadata(&file)
        .map_err(|_| format!("missing local configuration: {}", file.display()))?;
    if !metadata.is_file() || metadata.len() > 4 * 1024 * 1024 {
        return Err("model configuration is not a bounded local JSON file".into());
    }
    serde_json::from_slice(&std::fs::read(file).map_err(|e| e.to_string())?)
        .map_err(|e| format!("model configuration is invalid: {e}"))
}

fn validate_metal_model_options(
    model: &Path,
    runtime: &PythonRuntimeManifest,
    options: &Map<String, Value>,
) -> Result<(), String> {
    let artifact = super::execution::inspect(model)?;
    let verdict = compat::assess(&artifact, ProviderId::Vllm, runtime.probe.as_ref());
    if !verdict.loadable() || !verdict.readiness.is_empty() {
        return Err(verdict
            .reasons
            .iter()
            .map(|r| r.detail.clone())
            .chain(verdict.readiness.iter().map(|r| r.detail.clone()))
            .collect::<Vec<_>>()
            .join("; "));
    }
    let pooling = options.get("runner").and_then(Value::as_str) == Some("pooling")
        || verdict.tasks == ["embed"];
    let lora = options.get("enable_lora") == Some(&Value::Bool(true))
        || !lora_adapters(options)?.is_empty();
    if verdict.tasks.contains(&"transcription") {
        if options
            .get("runner")
            .and_then(Value::as_str)
            .is_some_and(|runner| runner != "auto")
        {
            return Err("Metal transcription selects its speech runner automatically; leave runner unset or auto".into());
        }
        if lora
            || options.contains_key("speculative_config")
            || options.contains_key("quantization")
        {
            return Err("Metal transcription has no verified LoRA, speculative decoding or quantization override binding".into());
        }
    }
    if pooling && !verdict.tasks.contains(&"embed") {
        return Err("this Metal model has no app-supported embedding pooling path".into());
    }
    if pooling && options.contains_key("speculative_config") {
        return Err("Metal pooling does not use speculative decoding".into());
    }
    if lora && (pooling || verdict.modalities.image || artifact.format == ArtifactFormat::Gguf) {
        return Err("AioLM offers Metal LoRA only for text safetensors generation; pooling, native image and GGUF adapter combinations have no validated app binding".into());
    }
    if options.get("quantization").and_then(Value::as_str) == Some("gguf")
        && artifact.format != ArtifactFormat::Gguf
    {
        return Err("quantization=gguf requires local GGUF weights".into());
    }
    if let Some(selected) = options
        .get("quantization")
        .and_then(Value::as_str)
        .filter(|q| *q != "gguf")
    {
        let declared = artifact.quantization.as_deref().unwrap_or("");
        if artifact.format == ArtifactFormat::Mlx
            || (selected != declared && !(selected == "auto_awq" && declared == "awq"))
        {
            return Err("Metal quantization must match the checkpoint's declared loader method; leave it unset for native MLX weights".into());
        }
    }
    if artifact.format == ArtifactFormat::Gguf
        && options
            .get("quantization")
            .and_then(Value::as_str)
            .is_some_and(|q| q != "gguf")
    {
        return Err("GGUF weights require automatic or gguf quantization".into());
    }
    if let Some(spec) = options.get("speculative_config").and_then(Value::as_object) {
        let target_config_dir = if model.is_file() {
            model.parent().unwrap_or(model)
        } else {
            model
        };
        let target_config = local_model_config(target_config_dir)?;
        let model_type = target_config
            .get("model_type")
            .and_then(Value::as_str)
            .unwrap_or("");
        if verdict.modalities.image
            || [
                "qwen3_5",
                "qwen3_5_moe",
                "qwen3_next",
                "lfm2",
                "nemotron_h",
                "granitemoehybrid",
            ]
            .contains(&model_type)
        {
            return Err(
                "Metal speculative decoding requires a text-only non-hybrid paged-attention target"
                    .into(),
            );
        }
        let method = spec.get("method").and_then(Value::as_str).unwrap_or("");
        if method == "ngram" {
            if spec.contains_key("model") {
                return Err("ngram speculation does not load a draft model".into());
            }
            let min = spec
                .get("prompt_lookup_min")
                .and_then(Value::as_u64)
                .unwrap_or(1);
            let max = spec
                .get("prompt_lookup_max")
                .and_then(Value::as_u64)
                .unwrap_or(5);
            if min == 0 || min > max {
                return Err(
                    "ngram prompt lookup requires 1 <= prompt_lookup_min <= prompt_lookup_max"
                        .into(),
                );
            }
        } else {
            let draft = spec
                .get("model")
                .and_then(Value::as_str)
                .ok_or("Metal speculative decoding requires a complete local draft model")?;
            argument_path("draft model", draft)?;
            let draft_path = Path::new(draft);
            if let Some(problem) = draft_problem(draft_path, None) {
                return Err(problem);
            }
            let draft_config = local_model_config(draft_path)?;
            if method == "mtp" {
                if !["gemma4", "gemma4_text"].contains(&model_type)
                    || draft_config.get("model_type").and_then(Value::as_str)
                        != Some("gemma4_assistant")
                {
                    return Err("Metal mtp requires a Gemma4 target and matching Gemma4 assistant checkpoint".into());
                }
            } else {
                let draft_artifact = artifacts::inspect_snapshot(draft_path);
                let draft_verdict =
                    compat::assess(&draft_artifact, ProviderId::Vllm, runtime.probe.as_ref());
                if !draft_verdict.loadable()
                    || !draft_verdict.tasks.contains(&"generate")
                    || draft_artifact.modalities.image
                    || draft_artifact.modalities.audio
                    || draft_artifact.modalities.video
                    || draft_config
                        .get("sliding_window")
                        .is_some_and(|v| !v.is_null() && v.as_u64() != Some(0))
                    || draft_config
                        .get("layer_types")
                        .and_then(Value::as_array)
                        .is_some_and(|types| {
                            types.iter().any(|t| t.as_str() != Some("full_attention"))
                        })
                    || [
                        "qwen3_5",
                        "qwen3_5_moe",
                        "qwen3_next",
                        "lfm2",
                        "nemotron_h",
                        "granitemoehybrid",
                    ]
                    .contains(&draft_artifact.model_type.as_deref().unwrap_or(""))
                {
                    return Err("Metal draft_model must be a supported full-attention, non-hybrid text model".into());
                }
            }
            let target_vocab = target_config
                .get("text_config")
                .unwrap_or(&target_config)
                .get("vocab_size")
                .and_then(Value::as_u64);
            let draft_vocab = draft_config
                .get("text_config")
                .unwrap_or(&draft_config)
                .get("vocab_size")
                .and_then(Value::as_u64);
            if target_vocab.is_none() || target_vocab != draft_vocab {
                return Err("Metal draft and target must declare the same vocab_size; heterogeneous vocabularies are unsupported".into());
            }
        }
    }
    if matches!(
        artifact.model_type.as_deref(),
        Some("nemotron_h" | "granitemoehybrid")
    ) && options.get("enable_prefix_caching") == Some(&Value::Bool(true))
    {
        return Err("Metal disables prefix caching for this hybrid model; clear enable_prefix_caching or set it to false".into());
    }
    Ok(())
}

pub fn runtime_option_issues(
    runtime: &PythonRuntimeManifest,
    options: &Map<String, Value>,
) -> Vec<OptionIssue> {
    let mut issues = option_issues(runtime.provider, options);
    // Accepted raw arguments follow typed options, so vLLM's
    // BooleanOptionalAction applies an explicit raw opt-out last.
    if runtime.provider == ProviderId::Vllm
        && options.get("enable_per_request_metrics") == Some(&Value::Bool(true))
        && vllm_has_raw_flag(options, "--disable-log-stats")
        && !vllm_has_raw_flag(options, "--no-enable-per-request-metrics")
    {
        issues.push(OptionIssue {
            key: "enable_per_request_metrics".into(),
            code: "dependency",
            message: "Per-request metrics require engine statistics; remove --disable-log-stats or set enable_per_request_metrics to false".into(),
        });
    }
    if runtime.provider == ProviderId::Vllm && compat::is_metal(runtime.probe.as_ref()) {
        issues.extend(metal_option_issues(options));
    }
    let (Some(flags), Some(probe)) = (probed_flags(runtime), runtime.probe.as_ref()) else {
        return issues;
    };
    let server = runtime.provider.server();
    for (key, value) in options {
        for flag in option_flags(runtime.provider, key, value) {
            if !flags.contains(&flag) {
                issues.push(OptionIssue {
                    key: key.clone(),
                    code: "version",
                    message: format!(
                        "{server} {} does not support {flag}; clear the saved option",
                        probe.version
                    ),
                });
            }
        }
    }
    if let Some(extra) = options
        .get(options::EXTRA_ARGS_KEY)
        .and_then(Value::as_array)
    {
        for argument in extra
            .iter()
            .filter_map(Value::as_str)
            .filter(|value| value.starts_with("--"))
        {
            let flag = options::canonical_flag(runtime.provider, argument);
            if !flags.contains(&flag) {
                issues.push(OptionIssue {
                    key: options::EXTRA_ARGS_KEY.into(),
                    code: "version",
                    message: format!("{server} {} does not support {flag}", probe.version),
                });
            }
        }
    }
    issues
}

fn catalog_keys(runtime: &PythonRuntimeManifest) -> Vec<String> {
    option_schema(runtime)
        .iter()
        .map(|spec| spec.key.to_owned())
        .collect()
}

/// Catalog checks, plus checks against the runtime's accepted help for saved
/// keys the catalog does not describe (those are retained, never dropped).
pub fn saved_option_issues(
    cfg: &AppConfig,
    runtime: &PythonRuntimeManifest,
    options: &Map<String, Value>,
) -> Vec<OptionIssue> {
    let catalog = catalog_keys(runtime);
    let mut issues: Vec<OptionIssue> = runtime_option_issues(runtime, options)
        .into_iter()
        .filter(|issue| !(issue.code == "unknown" && !catalog.contains(&issue.key)))
        .collect();
    let reported = issues.iter().map(|issue| issue.key.clone()).collect();
    issues.extend(super::runtime_schema::saved_issues_for(
        &super::registry::root(),
        cfg,
        super::runtime_schema::Selected::python(runtime),
        options,
        &reported,
    ));
    issues
}

/// Name the engine serves the model under. vLLM rejects names containing `/`
/// for some clients, so the name is the model's display name (no directory,
/// revision hash or split-part suffix) reduced to safe characters.
pub fn served_model_name(model: &str) -> String {
    let base = crate::model_names::resolve_display_name(model);
    let base = if base.is_empty() {
        "model".to_owned()
    } else {
        base
    };
    let mut name = base
        .chars()
        .map(|value| {
            if value.is_ascii_alphanumeric() || "-_.".contains(value) {
                value
            } else {
                '-'
            }
        })
        .collect::<String>();
    name.truncate(96);
    // A leading `-` would make the value parse as an option.
    let name = name.trim_start_matches(['-', '.']);
    if name.trim_matches('-').is_empty() {
        "model".into()
    } else {
        name.to_owned()
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct EngineCommand {
    pub program: PathBuf,
    pub args: Vec<String>,
    /// Environment entries added to the engine's cleared base environment.
    pub env: Vec<(OsString, OsString)>,
    pub working_directory: Option<PathBuf>,
    /// The id requests must carry in `model`.
    pub upstream_model: String,
    pub readiness: Readiness,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Readiness {
    /// Path relative to the server root polled until it answers 200.
    pub health_path: String,
    /// Whether the health endpoint requires the bearer key.
    pub health_authenticated: bool,
    /// The selected model id, or provisional native alias, expected in `/v1/models`.
    pub expected_model: String,
    /// Explicit aliases from the final native argv. Empty for other adapters.
    /// A matching returned id, not alias ordering, determines final routing.
    pub expected_model_aliases: Vec<String>,
}

fn interpreter_flags(kind: InstallationKind) -> Vec<String> {
    match kind {
        InstallationKind::Managed => vec!["-I".into()],
        InstallationKind::External => Vec::new(),
    }
}

/// The exact interpreter arguments, help arguments and subcommand scope that
/// describe this runtime's launch entry point. Help runs the same module the
/// launch command runs, so its options are the launch options.
pub fn help_entry(runtime: &PythonRuntimeManifest) -> Result<(Vec<String>, Vec<String>), String> {
    let mut args = interpreter_flags(runtime.kind);
    let scope = match runtime.provider {
        ProviderId::Vllm => {
            args.extend([
                "-m".into(),
                "vllm.entrypoints.cli.main".into(),
                "serve".into(),
                "--help=all".into(),
            ]);
            vec!["serve".into()]
        }
        ProviderId::MlxVlm => {
            args.extend(["-m".into(), "mlx_vlm.server".into(), "--help".into()]);
            Vec::new()
        }
        _ => return Err("this runtime has no Python entry point".into()),
    };
    Ok((args, scope))
}

/// Build the command for a validated configuration. Refuses any option issue
/// rather than dropping the offending value.
pub fn engine_command(
    cfg: &AppConfig,
    runtime: &PythonRuntimeManifest,
    port: u16,
    api_key: &str,
) -> Result<EngineCommand, String> {
    let provider = runtime.provider;
    let empty_options = Map::new();
    let options = cfg
        .provider_options
        .get(provider.as_str())
        .unwrap_or(&empty_options);
    let catalog = catalog_keys(runtime);
    let issues = saved_option_issues(cfg, runtime, options);
    if !issues.is_empty() {
        return Err(format!(
            "{} settings need attention before starting: {}",
            provider.server(),
            issues
                .iter()
                .map(|issue| issue.message.clone())
                .collect::<Vec<_>>()
                .join("; ")
        ));
    }
    let trimmed_model = cfg.active_model.trim();
    if trimmed_model.is_empty() {
        return Err("select a model before starting the server".into());
    }
    argument_path("model", trimmed_model)?;
    let clean_model = crate::verbatim_path::strip_windows_verbatim_prefix_str(trimmed_model);
    let model = clean_model.as_ref();
    let metal = provider == ProviderId::Vllm && compat::is_metal(runtime.probe.as_ref());
    if metal {
        validate_metal_model_options(Path::new(model), runtime, options)?;
    }
    let primary_embedding = embedding_only(Path::new(model), runtime);
    let adapters = lora_adapters(options)?;
    let max_rank = options.get("max_lora_rank").and_then(Value::as_i64);
    for adapter in &adapters {
        argument_path("adapter", &adapter.path)?;
        if let Some(problem) = adapter_problem(provider, Path::new(&adapter.path), max_rank) {
            return Err(problem);
        }
    }
    if let Some(embedding) = options.get("embedding_model").and_then(Value::as_str) {
        let path = Path::new(embedding);
        let mut artifact = artifacts::inspect_snapshot(path);
        // The engine loads this path through its embedding loader, which
        // applies the embedding model-type remapping (qwen3 -> qwen3_embedding)
        // whether or not the snapshot carries sentence-transformers files, so
        // assess it in that role. A chat type without an embedding
        // implementation is still refused.
        artifact.role = artifacts::ArtifactRole::Embedding;
        let verdict = compat::assess(&artifact, provider, runtime.probe.as_ref());
        if !path.is_dir()
            || !artifact.ready_files()
            || !verdict.loadable()
            || verdict.tasks != ["embed"]
        {
            return Err(format!(
                "embedding_model must be a complete local snapshot of an embedding model {} can serve",
                provider.server()
            ));
        }
    }
    let mut args = interpreter_flags(runtime.kind);
    let mut env = Vec::new();
    // Values a saved order record positions are emitted after the catalog's
    // own arguments, in that order, by the common resolver.
    let recorded = super::runtime_ordered::recorded_keys(options);
    let (upstream_model, readiness) = match provider {
        ProviderId::Vllm => {
            let served = served_model_name(model);
            args.extend([
                "-m".into(),
                "vllm.entrypoints.cli.main".into(),
                "serve".into(),
                model.to_owned(),
                "--host".into(),
                "127.0.0.1".into(),
                "--port".into(),
                port.to_string(),
                "--served-model-name".into(),
                served.clone(),
            ]);
            if !adapters.is_empty() {
                if options.get("enable_lora").and_then(Value::as_bool) != Some(true) {
                    args.push("--enable-lora".into());
                }
                args.push("--lora-modules".into());
                args.extend(adapters.iter().map(|adapter| {
                    format!(
                        "{}={}",
                        adapter.name,
                        crate::verbatim_path::strip_windows_verbatim_prefix_str(&adapter.path)
                    )
                }));
            }
            let mut launch_options = unordered(provider, options, &recorded);
            enable_supported_vllm_telemetry(runtime, options, &mut launch_options);
            if metal {
                env.extend([
                    // vLLM applies this allowlist to platform plugins too;
                    // omitting `metal` would select the CPU core at launch.
                    ("VLLM_PLUGINS".into(), "metal,gguf_metal".into()),
                    ("VLLM_MLX_DEVICE".into(), "gpu".into()),
                    ("VLLM_METAL_MULTIMODAL_MODE".into(), "auto".into()),
                    ("VLLM_USE_V2_MODEL_RUNNER".into(), "0".into()),
                    ("HF_HUB_OFFLINE".into(), "1".into()),
                    ("TRANSFORMERS_OFFLINE".into(), "1".into()),
                ]);
                if Path::new(model).is_file() {
                    let companion = Path::new(model)
                        .parent()
                        .ok_or("GGUF requires a local companion directory")?
                        .to_string_lossy()
                        .into_owned();
                    args.extend([
                        "--tokenizer".into(),
                        companion.clone(),
                        "--hf-config-path".into(),
                        companion,
                    ]);
                }
                if options.contains_key("speculative_config") {
                    args.push("--no-async-scheduling".into());
                }
            }
            // vLLM picks the runner from the architecture when it is `auto`;
            // an embedding-only model is named explicitly so the launched
            // runner always matches the task the session advertises.
            let runner = options
                .get("runner")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if primary_embedding && runner.as_deref() != Some("pooling") {
                if runner.as_deref() == Some("generate") {
                    return Err(
                        "this model is served for embeddings only and requires the pooling runner"
                            .into(),
                    );
                }
                if recorded.contains("runner") {
                    return Err("this model is served for embeddings only; remove runner from the saved option order so the pooling runner can be selected".into());
                }
                launch_options.remove("runner");
                args.extend(["--runner".into(), "pooling".into()]);
            }
            args.extend(
                options::launch_args(provider, &launch_options)
                    .into_iter()
                    .map(|arg| {
                        crate::verbatim_path::strip_windows_verbatim_prefix_arg(&arg).into_owned()
                    }),
            );
            if !api_key.is_empty() {
                env.push(("VLLM_API_KEY".into(), api_key.into()));
            }
            (
                served.clone(),
                Readiness {
                    health_path: "/health".into(),
                    health_authenticated: false,
                    expected_model: served,
                    expected_model_aliases: Vec::new(),
                },
            )
        }
        ProviderId::MlxVlm => {
            args.extend([
                "-m".into(),
                "mlx_vlm.server".into(),
                "--host".into(),
                "127.0.0.1".into(),
                "--port".into(),
                port.to_string(),
                if primary_embedding {
                    "--embedding-model".into()
                } else {
                    "--model".into()
                },
                model.to_owned(),
            ]);
            // mlx-vlm v0.7.6 `server/cli.py` applies `--adapter-path` only
            // to the `--model` it preloads.
            if let Some(adapter) = adapters.first() {
                if primary_embedding {
                    return Err("mlx-vlm embedding sessions do not accept LoRA adapters".into());
                }
                args.push("--adapter-path".into());
                args.push(
                    crate::verbatim_path::strip_windows_verbatim_prefix_str(&adapter.path)
                        .into_owned(),
                );
            }
            if let Some(draft) = options.get(DRAFT_MODEL_KEY).and_then(Value::as_str) {
                if primary_embedding {
                    return Err("mlx-vlm embedding sessions do not use a draft model".into());
                }
                argument_path("draft model", draft)?;
                if let Some(problem) = mlx_draft_problem(
                    Path::new(draft),
                    options.get("draft_kind").and_then(Value::as_str),
                ) {
                    return Err(problem);
                }
                args.push("--draft-model".into());
                args.push(
                    crate::verbatim_path::strip_windows_verbatim_prefix_str(draft).into_owned(),
                );
            }
            if primary_embedding && options.contains_key("embedding_model") {
                return Err(
                    "select the embedding model as the primary model or companion, not both".into(),
                );
            }
            args.extend(
                options::launch_args(provider, &unordered(provider, options, &recorded))
                    .into_iter()
                    .map(|arg| {
                        crate::verbatim_path::strip_windows_verbatim_prefix_arg(&arg).into_owned()
                    }),
            );
            // mlx-vlm 0.7.6 constructs RuntimeConfig while importing the
            // server package, before its CLI sets MAX_KV_SIZE. Seed the same
            // validated budget before import so /v1/settings and generation
            // both honor the selected per-request KV allocation.
            if let Some(size) = options.get("max_kv_size").and_then(Value::as_u64) {
                env.push(("MAX_KV_SIZE".into(), size.to_string().into()));
            }
            if !api_key.is_empty() {
                env.push(("MLX_VLM_SERVER_API_KEY".into(), api_key.into()));
            }
            // mlx-vlm loads whatever `model` a request names, so requests must
            // carry this exact preloaded path.
            (
                model.to_owned(),
                Readiness {
                    health_path: "/health".into(),
                    health_authenticated: true,
                    expected_model: model.to_owned(),
                    expected_model_aliases: Vec::new(),
                },
            )
        }
        ProviderId::Llama => return Err("llama.cpp is launched through server::spawn".into()),
        ProviderId::Custom(_) => return Err("external engines use their registered adapter".into()),
    };
    // Options only the runtime's accepted help describes follow the catalog
    // options, through the same resolver and only for unchanged help.
    args.extend(super::runtime_schema::help_launch_args(
        &super::registry::root(),
        cfg,
        &super::runtime_schema::Selected::python(runtime)?,
        options,
        &catalog,
    )?);
    // Every flag the command carries, dedicated bindings included, must be one
    // the installed server reported; an older or newer engine would otherwise
    // exit at startup with an argument error.
    if let (Some(flags), Some(probe)) = (probed_flags(runtime), runtime.probe.as_ref()) {
        let mut missing = args
            .iter()
            .filter(|arg| arg.starts_with("--"))
            .map(|arg| options::canonical_flag(provider, arg))
            .filter(|flag| !flags.iter().any(|supported| supported == flag))
            .collect::<Vec<_>>();
        missing.dedup();
        if !missing.is_empty() {
            return Err(format!(
                "{} {} does not support {}; update the runtime or change the settings that need them",
                provider.server(),
                probe.version,
                missing.join(", ")
            ));
        }
    }
    Ok(EngineCommand {
        program: crate::verbatim_path::strip_windows_verbatim_prefix(PathBuf::from(
            &runtime.python,
        )),
        working_directory: super::execution_context::directory(cfg, None)?,
        args,
        env,
        upstream_model,
        readiness,
    })
}

/// The command a user would type, with the credential left out. Used for the
/// command preview and benchmark provenance.
pub fn preview(command: &EngineCommand) -> Vec<String> {
    std::iter::once(command.program.to_string_lossy().into_owned())
        .chain(command.args.iter().cloned())
        .collect()
}

#[cfg(test)]
#[path = "launch_tests.rs"]
mod tests;
