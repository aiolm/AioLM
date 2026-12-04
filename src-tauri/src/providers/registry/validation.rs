//! Manifest validation: text bounds, process specs, option kinds and saved
//! option issues, and launch binding checks.

use super::command::{bound_launch_flags, expand, launch_prefix};
use super::entrypoint::binding_tokens;
use super::store::{path, root};
use super::types::{
    bridge_environment, ArgBinding, LaunchBindings, ProcessSpec, RuntimeManifest, LIMIT,
    MAX_ARTIFACTS, VERSION,
};
use crate::config::AppConfig;
use crate::providers::{options, runtime_command, runtime_options, runtime_schema};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::path::Path;

pub(super) fn valid_text(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max && !value.contains('\0')
}
pub(super) fn validate_process(process: &ProcessSpec) -> Result<(), String> {
    if !valid_text(&process.program, 32768) || !Path::new(&process.program).is_absolute() {
        return Err("adapter executables must use an absolute user-selected path".into());
    }
    if process.args.len() > 128
        || process
            .args
            .iter()
            .any(|s| s.len() > 32768 || s.contains('\0'))
        || process.env.len() > 64
    {
        return Err("adapter arguments or environment exceed their limits".into());
    }
    if process
        .working_directory
        .as_ref()
        .is_some_and(|p| !valid_text(p, 32768) || !Path::new(p).is_absolute())
    {
        return Err("adapter working directory must be absolute".into());
    }
    for (key, value) in &process.env {
        if !valid_text(key, 128)
            || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            || value.len() > 32768
            || value.contains('\0')
        {
            return Err("invalid adapter environment entry".into());
        }
        if key.starts_with("AIOLM_") || key.starts_with("LLAMA_BOARD_") {
            return Err("adapter environment cannot override application-owned settings".into());
        }
    }
    Ok(())
}
pub fn validate_manifest(m: &RuntimeManifest) -> Result<(), String> {
    if let Some(identity) = &m.public_engine {
        identity.validate()?;
    }
    if let Some(resources) = &m.launch_resources {
        resources.validate()?;
        if m.launch
            .env
            .keys()
            .any(|name| name.eq_ignore_ascii_case(&resources.directory_env))
            || m.bridge_command.as_ref().is_some_and(|bridge| {
                bridge
                    .environment_variable
                    .eq_ignore_ascii_case(&resources.directory_env)
            })
        {
            return Err("launch resource variable conflicts with adapter environment".into());
        }
    }
    if m.schema_version != VERSION || m.adapter_version != VERSION {
        return Err("unsupported runtime manifest or adapter version".into());
    }
    path(m.engine_id, &m.runtime_id)?;
    if !valid_text(&m.display_name, 128) || m.protocol != "openai-v1" {
        return Err("adapter requires a display name and openai-v1 protocol".into());
    }
    if m.platforms.is_empty()
        || m.platforms.len() > 16
        || m.platforms.iter().any(|p| {
            !["macos", "linux", "windows"].contains(&p.os.as_str())
                || !["aarch64", "x86_64"].contains(&p.arch.as_str())
        })
    {
        return Err("adapter must declare explicit supported OS/architecture pairs".into());
    }
    if m.model_formats.is_empty()
        || m.model_formats
            .iter()
            .any(|f| !["gguf", "hf-safetensors", "mlx", "unknown"].contains(&f.as_str()))
    {
        return Err("invalid adapter model formats".into());
    }
    if !m.health_path.starts_with('/')
        || m.health_path.starts_with("//")
        || m.health_path.len() > 128
        || m.health_path.contains(['?', '#', '\\'])
        || m.health_path.chars().any(char::is_control)
    {
        return Err("health path must be a local HTTP path".into());
    }
    if m.models.len() > 128
        || m.models.iter().any(|model| {
            !valid_text(&model.path, 32768)
                || !Path::new(&model.path).is_absolute()
                || !valid_text(&model.name, 256)
        })
    {
        return Err("model bindings require an absolute path and a bounded display name".into());
    }
    validate_process(&m.launch)?;
    validate_process(&m.probe)?;
    bridge_environment(m)?;
    if let Some(bindings) = &m.launch_bindings {
        validate_launch_bindings(bindings, &m.launch.args)?;
    }
    if let Some(layout) = &m.command_layout {
        layout.validate(&launch_prefix(m))?;
    }
    if let Some(metadata) = &m.option_metadata {
        metadata.validate(m.engine_id)?;
    }
    let size = serde_json::to_vec(m).map_err(|e| e.to_string())?.len() as u64;
    if size > LIMIT {
        return Err(format!(
            "the runtime manifest is {} KiB; registrations are limited to {} KiB",
            size.div_ceil(1024),
            LIMIT / 1024
        ));
    }
    if m.artifacts.len() > MAX_ARTIFACTS
        || m.artifacts
            .iter()
            .any(|path| !valid_text(path, 32768) || !Path::new(path).is_absolute())
    {
        return Err("adapter artifacts must be bounded absolute paths".into());
    }
    for template in m
        .launch
        .args
        .iter()
        .chain(m.launch.env.values())
        .chain(m.probe.args.iter())
        .chain(m.probe.env.values())
    {
        expand(template, &AppConfig::default(), 1, "", "model")?;
    }
    if !m
        .probe
        .args
        .iter()
        .chain(m.probe.env.values())
        .any(|s| s.contains("{model}"))
    {
        return Err("adapter probe must resolve the selected {model}".into());
    }
    if !m
        .launch
        .args
        .iter()
        .chain(m.launch.env.values())
        .any(|s| s.contains("{model}"))
    {
        return Err("adapter launch must consume the selected {model}".into());
    }
    if !m
        .launch
        .args
        .iter()
        .chain(m.launch.env.values())
        .any(|s| s.contains("{port}"))
    {
        return Err("adapter launch must bind the app-assigned {port}".into());
    }
    if m.launch.args.iter().any(|s| s.contains("{api_key}")) {
        return Err("credentials must travel through the adapter environment, not argv".into());
    }
    if m.options.len() > 128 {
        return Err("too many adapter options".into());
    }
    let (bound_flags, _) = bound_launch_flags(m);
    let mut keys = std::collections::BTreeSet::new();
    for option in &m.options {
        if let Some(scope) = &option.scope {
            let actual = runtime_command::scope(m.command_layout.as_ref(), &launch_prefix(m))?;
            if !runtime_options::valid_scope(scope) || !actual.starts_with(scope) {
                return Err("adapter option scope is outside its declared command layout".into());
            }
        }
        if !valid_text(&option.key, 128)
            || !option
                .key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_')
            || !keys.insert(&option.key)
            || !["launch", "request"].contains(&option.target.as_str())
        {
            return Err("invalid or duplicate adapter option".into());
        }
        if option.target == "launch"
            && option
                .flag
                .as_ref()
                .is_some_and(|f| !f.starts_with("--") || f.contains(['=', ' ', '\0']))
        {
            return Err("adapter option flag must be a single --flag".into());
        }
        if [
            "model",
            "host",
            "port",
            "api_key",
            "served_model_name",
            "model_alias",
            "messages",
            "prompt",
            "input",
            "stream",
            "stream_options",
            "tools",
            "tool_choice",
            "model_dir",
            "model_path",
            "adapter_path",
            "config",
            "trust_remote_code",
        ]
        .contains(&option.key.as_str())
        {
            return Err("adapter options cannot replace app-owned bindings".into());
        }
        if option.target == "launch" && option.flag.is_none() {
            return Err("launch options require an explicit flag".into());
        }
        if option.flag.as_ref().is_some_and(|flag| {
            options::app_managed_flags(m.engine_id).contains(&flag.as_str())
                || bound_flags.iter().any(|(bound, _)| bound == flag)
        }) {
            return Err("adapter option flag overrides an app-owned binding".into());
        }
        if option.target == "request" && (option.flag.is_some() || option.kind["type"] == "path") {
            return Err("request options cannot expose launch flags or local file bindings".into());
        }
        validate_kind(&option.kind)?;
        if option.target == "launch"
            && !m
                .probe
                .args
                .iter()
                .chain(m.probe.env.values())
                .any(|s| s.contains("{options_json}"))
        {
            return Err("launch options require {options_json} in the model probe".into());
        }
    }
    Ok(())
}
pub(crate) fn numeric_range(kind: &Value) -> Option<runtime_options::NumericRange> {
    let range = runtime_options::NumericRange {
        min: Some(kind["min"].as_f64()?),
        max: Some(kind["max"].as_f64()?),
        min_exclusive: kind
            .get("min_exclusive")
            .map_or(Some(false), Value::as_bool)?,
        max_exclusive: kind
            .get("max_exclusive")
            .map_or(Some(false), Value::as_bool)?,
        sentinel_values: match kind.get("sentinel_values") {
            Some(values) => {
                let values = values.as_array()?;
                if values.len() > 128 {
                    return None;
                }
                values
                    .iter()
                    .map(Value::as_f64)
                    .collect::<Option<Vec<_>>>()?
            }
            None => Vec::new(),
        },
    };
    if kind["type"] == "integer"
        && range
            .sentinel_values
            .iter()
            .any(|value| value.fract() != 0.0)
    {
        return None;
    }
    Some(range)
}

pub(crate) fn validate_kind(kind: &Value) -> Result<(), String> {
    let t = kind.get("type").and_then(Value::as_str).unwrap_or("");
    match t {
        "integer" | "number"
            if numeric_range(kind).is_some_and(|range| {
                range.valid()
                    && kind.get("choices").is_none_or(|choices| {
                        choices.as_array().is_some_and(|choices| {
                            !choices.is_empty()
                                && choices.len() <= 128
                                && choices.iter().all(|choice| {
                                    (t != "integer" || choice.as_i64().is_some())
                                        && choice
                                            .as_f64()
                                            .is_some_and(|value| range.contains(value))
                                })
                        })
                    })
            }) =>
        {
            Ok(())
        }
        "flag" | "toggle" | "path" | "json" => Ok(()),
        "text" if kind["max_len"].as_u64().is_some_and(|n| n <= 32768) => Ok(()),
        "choice"
            if kind["choices"].as_array().is_some_and(|v| {
                !v.is_empty()
                    && v.len() <= 128
                    && v.iter()
                        .all(|x| x.as_str().is_some_and(|s| valid_text(s, 1024)))
            }) =>
        {
            Ok(())
        }
        _ => Err("invalid adapter option schema".into()),
    }
}
pub fn option_issues(
    m: &RuntimeManifest,
    values: &Map<String, Value>,
) -> Vec<options::OptionIssue> {
    let source = runtime_schema::adapter_source(m.engine_id.as_str(), "manifest-v1");
    values
        .iter()
        .filter_map(|(key, value)| {
            let spec = m.options.iter().find(|s| s.key == *key);
            let valid = spec.is_some_and(|spec| {
                runtime_schema::from_external(spec, &source).is_some_and(|definition| {
                    options::valid_manifest_value(&definition, &spec.kind, value)
                })
            });
            (!valid).then(|| options::OptionIssue {
                key: key.clone(),
                code: if spec.is_some() { "type" } else { "unknown" },
                message: format!("unsupported or invalid adapter option: {key}"),
            })
        })
        .collect()
}
pub(super) fn manifest_keys(manifest: &RuntimeManifest) -> Vec<String> {
    manifest
        .options
        .iter()
        .map(|option| option.key.clone())
        .collect()
}

/// Every problem with saved options: manifest options by their declared kind,
/// everything else against the runtime's accepted help. Values are reported,
/// never removed.
pub fn saved_option_issues(
    cfg: &AppConfig,
    m: &RuntimeManifest,
    values: &Map<String, Value>,
) -> Vec<options::OptionIssue> {
    // Common GUI/import values carry occurrence and spelling records. The
    // scalar-only legacy validator must not reject that storage envelope;
    // the effective schema below validates its type, arity, order and facts.
    let structured: BTreeMap<&str, runtime_options::Override> = values
        .iter()
        .filter_map(|(key, value)| {
            let launch_non_json = m.options.iter().any(|option| {
                // JSON values are already objects in the legacy contract;
                // retain its whole-record 64 KiB check for both shapes.
                option.key == *key && option.target == "launch" && option.kind["type"] != "json"
            });
            if !launch_non_json {
                return None;
            }
            runtime_options::Override::deserialize(value)
                .ok()
                .map(|parsed| (key.as_str(), parsed))
        })
        .collect();
    let scalar = values
        .iter()
        .filter(|(key, _)| {
            m.options.iter().any(|option| option.key == **key)
                && !structured.contains_key(key.as_str())
        })
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    let mut issues = option_issues(m, &scalar);
    drop(scalar);
    // max_len is an existing manifest text limit beyond the common schema's
    // bounded text policy. Keep applying it to every explicit occurrence.
    for option in m
        .options
        .iter()
        .filter(|option| option.target == "launch" && option.kind["type"] == "text")
    {
        let Some(value) = structured.get(option.key.as_str()) else {
            continue;
        };
        let max = option.kind["max_len"].as_u64().unwrap_or(0) as usize;
        if value
            .occurrences
            .iter()
            .flatten()
            .filter_map(Value::as_str)
            .any(|text| text.len() > max)
        {
            issues.push(options::OptionIssue {
                key: option.key.clone(),
                code: "type",
                message: format!("{} exceeds its declared text length limit", option.key),
            });
        }
    }
    drop(structured);
    let reported = issues.iter().map(|issue| issue.key.clone()).collect();
    issues.extend(runtime_schema::saved_issues(
        &root(),
        cfg,
        values,
        &reported,
    ));
    issues
}

fn validate_launch_bindings(bindings: &LaunchBindings, args: &[String]) -> Result<(), String> {
    if bindings.version != 1
        || bindings.prefix_len > args.len()
        || bindings.prefix_len > 128
        || bindings.bindings.is_empty()
        || bindings.bindings.len() > 4
    {
        return Err("invalid entry-point binding metadata version or bounds".into());
    }
    let prefix = &args[..bindings.prefix_len];
    if prefix
        .iter()
        .any(|token| token.len() > 32768 || token.contains(['\0', '{']))
    {
        return Err("entry-point binding prefix must contain bounded literal arguments".into());
    }
    let mut expected = prefix.to_vec();
    let mut names = std::collections::BTreeSet::new();
    let mut flags = std::collections::BTreeSet::new();
    for bound in &bindings.bindings {
        if !["model", "host", "port", "model_alias"].contains(&bound.name.as_str())
            || !names.insert(&bound.name)
        {
            return Err("invalid or duplicate entry-point binding name".into());
        }
        if let ArgBinding::Flag { flag, .. } = &bound.argument {
            if !flags.insert(flag) {
                return Err("entry-point bindings cannot share a flag".into());
            }
        }
        expected.extend(binding_tokens(
            &bound.argument,
            &format!("{{{}}}", bound.name),
        )?);
    }
    if let Some(separator) = &bindings.options_separator {
        if separator != "--" {
            return Err("entry-point option separator must be --".into());
        }
        expected.push(separator.clone());
    }
    if expected != args {
        return Err("entry-point binding metadata does not match the launch template".into());
    }
    Ok(())
}
