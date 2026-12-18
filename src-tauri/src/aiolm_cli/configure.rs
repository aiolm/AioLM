//! `config get` and `config set`: typed overrides, provider option maps and
//! redacted output.

use super::redact::redact_json;
use aiolm_lib::config;
use serde_json::{json, Value};

fn parse_value<T>(key: &str, value: &str) -> Result<T, String>
where
    T: std::str::FromStr,
    T::Err: std::fmt::Display,
{
    value
        .parse::<T>()
        .map_err(|error| format!("invalid value for {key}: {error}"))
}

pub(super) fn apply_config_override(
    cfg: &mut config::AppConfig,
    key: &str,
    value: &str,
) -> Result<(), String> {
    if matches!(
        key.to_ascii_lowercase().as_str(),
        "api_key" | "token" | "password" | "secret" | "credential" | "connection_string"
    ) {
        return Err(format!(
            "config field {key} is credential-like and cannot be set by the CLI"
        ));
    }
    match key {
        "models_dir" => cfg.models_dir = value.into(),
        "active_model" => cfg.active_model = value.into(),
        "active_backend" => cfg.active_backend = value.into(),
        "active_build" => cfg.active_build = value.into(),
        "mmproj" => cfg.mmproj = value.into(),
        "flash_attn" => cfg.flash_attn = value.into(),
        "spec_type" => cfg.spec_type = value.into(),
        "spec_draft_ngl" => cfg.spec_draft_ngl = value.into(),
        "spec_draft_device" => cfg.spec_draft_device = value.into(),
        "spec_draft_model" => cfg.spec_draft_model = value.into(),
        "reasoning" => cfg.reasoning = value.into(),
        "reasoning_format" => cfg.reasoning_format = value.into(),
        "reasoning_effort" => cfg.reasoning_effort = value.into(),
        "reasoning_budget_message" => cfg.reasoning_budget_message = value.into(),
        "reasoning_preserve" => cfg.reasoning_preserve = value.into(),
        "port" => cfg.port = parse_value(key, value)?,
        "ngl" => cfg.ngl = parse_value(key, value)?,
        "ctx_size" => {
            let context = parse_value(key, value)?;
            if context != 0 && context < 512 {
                return Err("ctx_size must be 0 (model context) or at least 512".into());
            }
            cfg.ctx_size = context;
        }
        "batch_size" => {
            let batch = parse_value(key, value)?;
            if batch == 0
                || (!cfg.runtime_defaults.iter().any(|key| key == "ubatch_size")
                    && batch < cfg.ubatch_size)
            {
                return Err(
                    "batch_size must be positive and at least the explicit ubatch_size".into(),
                );
            }
            cfg.batch_size = batch;
        }
        "ubatch_size" => {
            let microbatch = parse_value(key, value)?;
            if microbatch == 0
                || (!cfg.runtime_defaults.iter().any(|key| key == "batch_size")
                    && microbatch > cfg.batch_size)
            {
                return Err(
                    "ubatch_size must be positive and at most the explicit batch_size".into(),
                );
            }
            cfg.ubatch_size = microbatch;
        }
        "keep" => cfg.keep = parse_value(key, value)?,
        "cache_type_k" => cfg.cache_type_k = value.into(),
        "cache_type_v" => cfg.cache_type_v = value.into(),
        "n_cpu_moe" => cfg.n_cpu_moe = parse_value(key, value)?,
        "threads" => cfg.threads = parse_value(key, value)?,
        "top_k" => cfg.top_k = parse_value(key, value)?,
        "spec_draft_n_max" => cfg.spec_draft_n_max = parse_value(key, value)?,
        "spec_draft_n_min" => cfg.spec_draft_n_min = parse_value(key, value)?,
        "iters" => cfg.iters = parse_value(key, value)?,
        "parallel" => cfg.parallel = parse_value(key, value)?,
        "request_timeout_seconds" => cfg.request_timeout_seconds = parse_value(key, value)?,
        "temperature" => cfg.temperature = parse_value(key, value)?,
        "top_p" => cfg.top_p = parse_value(key, value)?,
        "spec_draft_p_min" => cfg.spec_draft_p_min = parse_value(key, value)?,
        "spec_draft_p_split" => cfg.spec_draft_p_split = parse_value(key, value)?,
        "reasoning_budget" => cfg.reasoning_budget = parse_value(key, value)?,
        "sleep_idle_seconds" => {
            let seconds = parse_value(key, value)?;
            if seconds == 0 || seconds < -1 {
                return Err(
                    "sleep_idle_seconds must be -1 (disabled) or a positive number of seconds"
                        .into(),
                );
            }
            cfg.sleep_idle_seconds = seconds;
        }
        "server_args" => {
            cfg.server_args = serde_json::from_str(value)
                .map_err(|error| format!("server_args must be a JSON string array: {error}"))?;
        }
        "chat_options" => {
            cfg.chat_options = serde_json::from_str(value)
                .map_err(|error| format!("chat_options must be a JSON object: {error}"))?;
        }
        "lora_adapters" => {
            cfg.lora_adapters = serde_json::from_str(value)
                .map_err(|error| format!("lora_adapters must be a JSON array: {error}"))?;
        }
        "provider_options" => cfg.provider_options = parse_provider_options(cfg, value)?,
        _ => return Err(format!("unsupported config field: {key}")),
    }
    cfg.runtime_defaults.retain(|field| field != key);
    cfg.normalize();
    cfg.validate()
}

pub(super) fn config_value() -> Result<Value, String> {
    redact_config(&config::load_result()?)
}

/// Name-based redaction plus the option values the selected runtime's schema
/// marks secret, whatever their names. The saved configuration is unchanged.
pub(super) fn redact_config(cfg: &config::AppConfig) -> Result<Value, String> {
    let mut value = serde_json::to_value(cfg)
        .map(redact_json)
        .map_err(|error| format!("cannot serialize config: {error}"))?;
    aiolm_lib::providers::runtime_schema::mask_config(
        &aiolm_lib::providers::registry::root(),
        cfg,
        &mut value,
        "[REDACTED]",
    );
    Ok(value)
}

/// `provider_options` replaces the whole provider-keyed map. Each provider's
/// options must pass the shared schema and binding validation before anything
/// is saved. The selected runtime's map is checked against the same effective
/// schema the settings window and launch use (catalog or manifest options,
/// accepted help options, confirmed syntax and a saved order record). Other
/// built-in maps are checked against their catalog without reading any engine
/// or file, so options for an engine this host cannot run stay editable.
fn parse_provider_options(
    cfg: &config::AppConfig,
    value: &str,
) -> Result<std::collections::BTreeMap<String, serde_json::Map<String, Value>>, String> {
    aiolm_lib::providers::adapter::parse_option_maps(cfg, value)
}

pub(super) fn config_set_value(key: &str, value: &str) -> Result<Value, String> {
    // Settings describe the next launch, so a running or starting headless
    // server does not hold them back. The desktop app writes the same file;
    // wait for it rather than interleave.
    let config_lock = config::concurrent::lock(config::concurrent::CLI_WAIT)?;
    let mut cfg = config::load_result_locked(&config_lock)?;
    apply_config_override(&mut cfg, key, value).map_err(|error| {
        if matches!(key, "active_backend" | "active_build") {
            format!("{error}; use runtime select <backend> <build> to change the pair together")
        } else {
            error
        }
    })?;
    let saved = config::save(&cfg)?;
    Ok(json!({
        "ok": true,
        "changed": key,
        "config": redact_config(&saved)?,
    }))
}
