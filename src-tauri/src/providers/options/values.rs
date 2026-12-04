//! Saved option values: validation against a schema, raw extra arguments,
//! and the launch arguments and request fields generated from valid values.

use super::spec::{OptionKind, OptionSpec, OptionTarget};
use super::{
    app_managed_flags, schema, EXTRA_ARGS_KEY, MAX_EXTRA_ARGS, MAX_JSON_BYTES,
    TRUST_REMOTE_CODE_KEY,
};
use crate::providers::{runtime_options, runtime_schema, ProviderId};
use serde::Serialize;
use serde_json::{Map, Value};

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct OptionIssue {
    pub key: String,
    /// `unknown`, `type`, `range`, `choice`, `managed`, `too_large`.
    pub code: &'static str,
    pub message: String,
}

pub(super) fn issue(key: &str, code: &'static str, message: String) -> OptionIssue {
    OptionIssue {
        key: key.to_owned(),
        code,
        message,
    }
}
/// Manifest scalars use the common definition's type, choices and numeric
/// constraints, plus the bounded payload shapes required by manifest v1.
pub(crate) fn valid_manifest_value(
    definition: &runtime_options::OptionDefinition,
    kind: &Value,
    value: &Value,
) -> bool {
    let Ok(text) = definition.scalar(value) else {
        return false;
    };
    match kind["type"].as_str() {
        Some("text") => kind["max_len"]
            .as_u64()
            .is_some_and(|max| text.len() as u64 <= max),
        Some("path") => !text.is_empty(),
        Some("json") => value.is_object(),
        _ => true,
    }
}

pub(super) fn check_value(spec: &OptionSpec, value: &Value) -> Option<OptionIssue> {
    let key = spec.key;
    match spec.kind {
        OptionKind::Integer {
            min,
            max,
            choices,
            sentinel_values,
        } => match value.as_i64() {
            Some(number) if choices.is_some_and(|choices| !choices.contains(&number)) => {
                Some(issue(
                    key,
                    "choice",
                    format!("{key} must be one of the listed values"),
                ))
            }
            Some(number) if sentinel_values.is_some_and(|values| values.contains(&number)) => None,
            Some(number) if (min..=max).contains(&number) => None,
            Some(_) => Some(issue(
                key,
                "range",
                format!("{key} must be between {min} and {max}"),
            )),
            None => Some(issue(key, "type", format!("{key} must be an integer"))),
        },
        OptionKind::Number {
            min,
            max,
            min_exclusive,
            max_exclusive,
        } => match value.as_f64() {
            Some(number)
                if (runtime_options::NumericRange {
                    min: Some(min),
                    max: Some(max),
                    min_exclusive,
                    max_exclusive,
                    sentinel_values: Vec::new(),
                })
                .contains(number) =>
            {
                None
            }
            Some(_) => Some(issue(
                key,
                "range",
                format!(
                    "{key} must be {} {min} and {} {max}",
                    if min_exclusive {
                        "greater than"
                    } else {
                        "at least"
                    },
                    if max_exclusive {
                        "less than"
                    } else {
                        "at most"
                    }
                ),
            )),
            None => Some(issue(key, "type", format!("{key} must be a number"))),
        },
        OptionKind::Flag | OptionKind::Toggle => (!value.is_boolean())
            .then(|| issue(key, "type", format!("{key} must be true or false"))),
        OptionKind::Choice { choices } => match value.as_str() {
            Some(text) if choices.contains(&text) => None,
            Some(text) => Some(issue(
                key,
                "choice",
                format!("{key} does not accept '{text}'"),
            )),
            None => Some(issue(
                key,
                "type",
                format!("{key} must be one of the listed values"),
            )),
        },
        // A value that starts with `-` would be parsed by argparse as the
        // next option instead of this option's value.
        OptionKind::Text { .. } | OptionKind::Path
            if value
                .as_str()
                .is_some_and(|text| text.trim_start().starts_with('-')) =>
        {
            Some(issue(
                key,
                "range",
                format!("{key} must not start with '-'"),
            ))
        }
        OptionKind::Text { max_len } => match value.as_str() {
            Some(text)
                if !text.trim().is_empty() && text.len() <= max_len && !text.contains('\0') =>
            {
                None
            }
            Some(_) => Some(issue(key, "range", format!("{key} is empty or too long"))),
            None => Some(issue(key, "type", format!("{key} must be text"))),
        },
        OptionKind::Path => match value.as_str() {
            Some(text)
                if !text.trim().is_empty() && text.len() <= 32_768 && !text.contains('\0') =>
            {
                None
            }
            _ => Some(issue(key, "type", format!("{key} must be a file path"))),
        },
        OptionKind::Json => match value {
            Value::Object(_)
                if serde_json::to_vec(value).map_or(0, |bytes| bytes.len()) <= MAX_JSON_BYTES =>
            {
                None
            }
            Value::Object(_) => Some(issue(key, "too_large", format!("{key} is too large"))),
            _ => Some(issue(key, "type", format!("{key} must be a JSON object"))),
        },
    }
}

fn flag_name(argument: &str) -> &str {
    argument
        .split_once('=')
        .map_or(argument, |(name, _)| name)
        .trim()
}

/// The option a `--flag` argument sets, spelled the way the schema and the
/// probed help spell it. vLLM v0.31.0 `FlexibleArgumentParser.parse_args`
/// turns `_` into `-` in names and folds `--name.key value` into the JSON
/// option `--name`; mlx-vlm v0.7.6 uses a plain `argparse.ArgumentParser`.
pub fn canonical_flag(provider: ProviderId, argument: &str) -> String {
    let name = flag_name(argument);
    match (provider, name.strip_prefix("--")) {
        (ProviderId::Vllm, Some(rest)) if !rest.is_empty() => {
            let key = rest.split('.').next().unwrap_or(rest).trim_end_matches('+');
            format!("--{}", key.replace('_', "-"))
        }
        _ => name.to_owned(),
    }
}

fn negative_number(argument: &str) -> bool {
    argument
        .strip_prefix('-')
        .is_some_and(|rest| rest.parse::<f64>().is_ok_and(f64::is_finite))
}

/// Why argparse would apply a raw argument to something other than a new,
/// unmanaged option, if it would.
fn raw_argument_problem(
    provider: ProviderId,
    specs: &[OptionSpec],
    argument: &str,
) -> Option<(&'static str, String)> {
    let managed = app_managed_flags(provider);
    let dedicated =
        |name: &str| managed.contains(&name) || specs.iter().any(|spec| spec.flag == Some(name));
    if argument == "--" {
        return Some((
            "type",
            "a bare -- would turn every later argument into a positional value".into(),
        ));
    }
    if argument.starts_with("--") {
        let name = canonical_flag(provider, argument);
        if dedicated(&name) {
            return Some((
                "managed",
                format!("{name} has a dedicated setting and cannot be passed as a raw argument"),
            ));
        }
        // argparse accepts any unambiguous prefix of a long option
        // (`allow_abbrev` defaults to true in both servers).
        let abbreviated = managed
            .iter()
            .copied()
            .chain(specs.iter().filter_map(|spec| spec.flag))
            .find(|flag| flag.starts_with(name.as_str()));
        if let Some(full) = abbreviated {
            return Some(("managed", format!("{name} abbreviates {full}, which has a dedicated setting; spell out the full flag")));
        }
        return None;
    }
    if argument.starts_with('-') && !negative_number(argument) {
        return Some((
            "short",
            format!("short option {argument} is not accepted; use the long --flag spelling so it can be checked"),
        ));
    }
    None
}

/// Every problem with saved options. Problems are reported, never repaired:
/// an unsupported saved value stays visible until the user corrects or resets
/// it, and a launch with any issue is refused.
pub fn validate(provider: ProviderId, options: &Map<String, Value>) -> Vec<OptionIssue> {
    validate_entries(provider, options)
}

pub(crate) fn validate_entries<'a>(
    provider: ProviderId,
    entries: impl IntoIterator<Item = (&'a String, &'a Value)>,
) -> Vec<OptionIssue> {
    let specs = schema(provider);
    let mut issues = Vec::new();
    for (key, value) in entries {
        if key == EXTRA_ARGS_KEY {
            match value.as_array() {
                Some(arguments) if arguments.len() <= MAX_EXTRA_ARGS => {
                    for argument in arguments {
                        match argument.as_str() {
                            Some(text)
                                if !text.trim().is_empty()
                                    && text.len() <= 32_768
                                    && !text.contains('\0') =>
                            {
                                if let Some((code, message)) =
                                    raw_argument_problem(provider, specs, text.trim())
                                {
                                    issues.push(issue(key, code, message));
                                }
                            }
                            _ => issues.push(issue(
                                key,
                                "type",
                                "raw arguments must be non-empty text".into(),
                            )),
                        }
                    }
                }
                _ => issues.push(issue(
                    key,
                    "type",
                    format!("{key} must be a list of at most {MAX_EXTRA_ARGS} arguments"),
                )),
            }
            continue;
        }
        if key == TRUST_REMOTE_CODE_KEY {
            if value != &Value::Bool(false) {
                issues.push(issue(
                    key,
                    "managed",
                    "AioLM does not run code from model repositories; clear trust_remote_code"
                        .into(),
                ));
            }
            continue;
        }
        match specs.iter().find(|spec| spec.key == key) {
            None => issues.push(issue(
                key,
                "unknown",
                format!("{key} is not an option of {}", provider.server()),
            )),
            Some(spec) => issues.extend(check_value(spec, value)),
        }
    }
    issues
}

/// Launch arguments for valid options, in schema order so the command line is
/// deterministic. Callers validate first; invalid values are not emitted.
pub fn launch_args(provider: ProviderId, options: &Map<String, Value>) -> Vec<String> {
    let mut args = Vec::new();
    for spec in schema(provider)
        .iter()
        .filter(|spec| spec.target == OptionTarget::Launch)
    {
        let (Some(_), Some(value)) = (spec.flag, options.get(spec.key)) else {
            continue;
        };
        if check_value(spec, value).is_some() {
            continue;
        }
        // The catalog is a compatibility mapping onto the common option
        // schema; its arguments come from the same resolver as help options.
        args.extend(runtime_schema::spec_arguments(spec, value));
    }
    if let Some(extra) = options.get(EXTRA_ARGS_KEY).and_then(Value::as_array) {
        args.extend(extra.iter().filter_map(Value::as_str).map(str::to_owned));
    }
    args
}

/// Request fields to merge into each generation request.
pub fn request_fields(provider: ProviderId, options: &Map<String, Value>) -> Map<String, Value> {
    schema(provider)
        .iter()
        .filter(|spec| spec.target == OptionTarget::Request)
        .filter_map(|spec| {
            let value = options.get(spec.key)?;
            check_value(spec, value)
                .is_none()
                .then(|| (spec.key.to_owned(), value.clone()))
        })
        .collect()
}
