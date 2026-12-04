//! Importing a pasted command line into schema options and extra arguments.

use super::shell::{split_command_with_syntax, CommandSyntax};
use super::spec::{OptionKind, OptionSpec};
use super::values::{canonical_flag, check_value};
use super::{app_managed_flags, schema, EXTRA_ARGS_KEY};
use crate::providers::ProviderId;
use serde::Serialize;
use serde_json::{Map, Value};

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct ImportedCommand {
    pub options: Map<String, Value>,
    /// The model the command named, reported for confirmation; importing never
    /// selects a model or runtime by itself.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Arguments that were recognised but are owned by the application.
    pub managed: Vec<String>,
    /// Arguments this provider's schema does not describe, kept verbatim for
    /// review rather than guessed.
    pub unrecognized: Vec<String>,
}

fn parse_spec_value(spec: &OptionSpec, text: &str) -> Option<Value> {
    let value = match spec.kind {
        OptionKind::Integer { .. } => Value::from(text.parse::<i64>().ok()?),
        OptionKind::Number { .. } => {
            let number = text.parse::<f64>().ok()?;
            serde_json::Number::from_f64(number).map(Value::Number)?
        }
        OptionKind::Json => serde_json::from_str::<Value>(text).ok()?,
        OptionKind::Flag | OptionKind::Toggle => return None,
        _ => Value::String(text.to_owned()),
    };
    check_value(spec, &value).is_none().then_some(value)
}

/// Import a command line for one provider. Only that provider's flags are
/// recognised; a llama.cpp flag in a vLLM command is reported, not translated.
pub fn import_command(provider: ProviderId, text: &str) -> Result<ImportedCommand, String> {
    import_command_with_syntax(provider, text, CommandSyntax::Posix)
}

pub fn import_command_with_syntax(
    provider: ProviderId,
    text: &str,
    syntax: CommandSyntax,
) -> Result<ImportedCommand, String> {
    let words = split_command_with_syntax(text, syntax)?;
    let mut result = ImportedCommand::default();
    let specs = schema(provider);
    let mut index = 0;
    // Skip the launcher: `vllm serve`, `python -m vllm.entrypoints.cli.main serve`,
    // `python -m mlx_vlm.server`, or an environment prefix.
    while index < words.len() {
        let word = words[index].as_str();
        let base = word.rsplit(['/', '\\']).next().unwrap_or(word);
        if word.contains('=') && !word.starts_with('-') {
            index += 1;
            continue;
        }
        if base.starts_with("python")
            || base == "vllm"
            || base == "serve"
            || base == "-m"
            || word == "vllm.entrypoints.cli.main"
            || word == "mlx_vlm.server"
            || word == "mlx_vlm.server.cli"
        {
            index += 1;
            continue;
        }
        break;
    }
    if provider == ProviderId::Vllm {
        if let Some(word) = words.get(index).filter(|word| !word.starts_with('-')) {
            result.model = Some(word.clone());
            index += 1;
        }
    }
    let mut extra = Vec::new();
    while index < words.len() {
        let word = &words[index];
        index += 1;
        if !word.starts_with("--") {
            result.unrecognized.push(word.clone());
            continue;
        }
        let (name, inline) = match word.split_once('=') {
            Some((name, value)) => (name.to_owned(), Some(value.to_owned())),
            None => (word.clone(), None),
        };
        // `--max_model_len` is `--max-model-len` to vLLM; dotted JSON keys
        // stay raw arguments so they are reviewed rather than merged.
        let name = if name.contains('.') {
            name
        } else {
            canonical_flag(provider, &name)
        };
        let take_value = |index: &mut usize| -> Option<String> {
            if let Some(value) = &inline {
                return Some(value.clone());
            }
            let next = words.get(*index)?;
            if next.starts_with("--") {
                return None;
            }
            *index += 1;
            Some(next.clone())
        };
        if name == "--model" {
            result.model = take_value(&mut index);
            continue;
        }
        if app_managed_flags(provider).contains(&name.as_str()) {
            let value = take_value(&mut index);
            result.managed.push(match value {
                Some(value) if name != "--api-key" => format!("{name} {value}"),
                _ => name.clone(),
            });
            continue;
        }
        let negated = name.strip_prefix("--no-").map(|rest| format!("--{rest}"));
        let spec = specs.iter().find(|spec| {
            spec.flag == Some(name.as_str())
                || (spec.kind == OptionKind::Toggle && negated.as_deref() == spec.flag)
        });
        match spec {
            Some(spec) if matches!(spec.kind, OptionKind::Flag | OptionKind::Toggle) => {
                let enabled = negated.as_deref() != spec.flag;
                if spec.kind == OptionKind::Flag && !enabled {
                    result.unrecognized.push(word.clone());
                } else {
                    result
                        .options
                        .insert(spec.key.to_owned(), Value::Bool(enabled));
                }
            }
            Some(spec) => match take_value(&mut index) {
                Some(value) => match parse_spec_value(spec, &value) {
                    Some(parsed) => {
                        result.options.insert(spec.key.to_owned(), parsed);
                    }
                    None => result.unrecognized.push(format!("{name} {value}")),
                },
                None => result.unrecognized.push(word.clone()),
            },
            None => {
                // Keep unknown engine flags as raw arguments the user can
                // review; their value is the next word unless it is a flag.
                extra.push(word.clone());
                if inline.is_none() {
                    if let Some(next) = words.get(index).filter(|next| !next.starts_with("--")) {
                        extra.push(next.clone());
                        index += 1;
                    }
                }
            }
        }
    }
    if !extra.is_empty() {
        result.unrecognized.extend(extra.iter().cloned());
        result.options.insert(
            EXTRA_ARGS_KEY.into(),
            Value::Array(extra.into_iter().map(Value::String).collect()),
        );
    }
    Ok(result)
}
