//! Launch commands built from a registration: placeholder expansion, command
//! previews, compatibility, launch fingerprints and bound launch flags.

use super::inventory::info;
use super::store::{cached_probe, manifest, read_registration, root};
use super::types::{bridge_environment, ArgBinding, RuntimeManifest};
use super::validation::manifest_keys;
use crate::config::AppConfig;
use crate::error::AppError;
use crate::providers::artifacts::Modalities;
use crate::providers::launch::{EngineCommand, Readiness};
use crate::providers::{
    artifacts, compat, execution_context, options, provider_of, runtime_auto, runtime_schema,
    ProviderId,
};
use serde_json::Map;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::PathBuf;

pub(super) fn expand(
    text: &str,
    cfg: &AppConfig,
    port: u16,
    key: &str,
    model_alias: &str,
) -> Result<String, String> {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find('{') {
        out.push_str(&rest[..start]);
        let end = rest[start..].find('}').ok_or("unclosed adapter binding")? + start;
        let name = &rest[start + 1..end];
        let value = match name {
            "host" => "127.0.0.1".into(),
            "port" => port.to_string(),
            "model" => crate::verbatim_path::strip_windows_verbatim_prefix_str(&cfg.active_model)
                .into_owned(),
            "model_alias" => model_alias.into(),
            "api_key" => key.into(),
            "options_json" => {
                let empty = Map::new();
                let values = cfg
                    .provider_options
                    .get(&cfg.active_provider)
                    .unwrap_or(&empty);
                serde_json::to_string(values).map_err(|e| e.to_string())?
            }
            "ctx_size" => cfg.ctx_size.to_string(),
            "parallel" => cfg.parallel.max(1).to_string(),
            _ => return Err(format!("unknown adapter binding: {name}")),
        };
        out.push_str(&value);
        rest = &rest[end + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

pub fn command(cfg: &AppConfig, port: u16, key: &str) -> Result<EngineCommand, AppError> {
    let upstream = info(cfg)?.upstream_model;
    command_with_alias(cfg, port, key, upstream)
}

/// The launch command as configured, for display only. Launch still requires
/// a probe that matches the current model and launch options, but changing an
/// option must not hide the command it produces: the model alias comes from
/// the last matching probe, or the selected model when none matches. The
/// reason launch would refuse is returned beside the command.
pub fn preview_command(cfg: &AppConfig, port: u16) -> Result<PreviewCommand, AppError> {
    let (upstream, blocked) = match info(cfg) {
        Ok(info) => (info.upstream_model, None),
        Err(error) => (
            read_registration(provider_of(cfg), &cfg.active_runtime)?
                .probe
                .filter(|probe| {
                    crate::verbatim_path::same_verbatim_stripped_path(
                        &probe.model,
                        &cfg.active_model,
                    ) && !probe.served_model.is_empty()
                })
                .map(|probe| probe.served_model)
                .unwrap_or_else(|| {
                    crate::verbatim_path::strip_windows_verbatim_prefix_str(&cfg.active_model)
                        .into_owned()
                }),
            Some(error.message),
        ),
    };
    let launch = command_with_alias(cfg, port, "", upstream)?;
    let manifest = manifest(provider_of(cfg), &cfg.active_runtime)?;
    let engine = runtime_auto::engine_command_preview(&root(), cfg, &manifest, port)?;
    Ok(PreviewCommand {
        launch,
        engine,
        launch_blocked: blocked,
    })
}

/// A registered runtime's launch command for display, with the engine's own
/// command when AioLM starts the engine through its helper.
pub struct PreviewCommand {
    pub launch: EngineCommand,
    pub engine: Option<Vec<String>>,
    pub launch_blocked: Option<String>,
}

fn command_validation(error: String) -> AppError {
    AppError::validation(error).with_code("configuration_invalid")
}

fn command_with_alias(
    cfg: &AppConfig,
    port: u16,
    key: &str,
    upstream_model: String,
) -> Result<EngineCommand, AppError> {
    let m = manifest(provider_of(cfg), &cfg.active_runtime)?;
    let mut args = m
        .launch
        .args
        .iter()
        .map(|a| {
            let expanded =
                expand(a, cfg, port, key, &upstream_model).map_err(command_validation)?;
            Ok::<_, AppError>(
                crate::verbatim_path::strip_windows_verbatim_prefix_arg(&expanded).into_owned(),
            )
        })
        .collect::<Result<Vec<_>, _>>()?;
    // Manifest options and options only the runtime's accepted help
    // describes resolve together through the common schema; unknown keys block
    // launch with their values retained.
    if let Some(tail) = runtime_auto::resolved_option_transport(&root(), cfg, &m)? {
        args.extend(tail);
    } else {
        if m.command_layout.is_some() {
            args = runtime_schema::assemble_registered_arguments(&root(), cfg, &m, &args)?;
        } else {
            args = runtime_schema::registered_arguments(&root(), cfg, &m, &args)?;
        }
        args.extend(runtime_schema::additional_launch_args(&root(), cfg)?);
    }
    let mut env = m
        .launch
        .env
        .iter()
        .filter(|(_, value)| !(key.is_empty() && value.as_str() == "{api_key}"))
        .map(|(k, v)| Ok((k.into(), expand(v, cfg, port, key, &upstream_model)?.into())))
        .collect::<Result<Vec<_>, String>>()
        .map_err(command_validation)?;
    if let Some((name, value)) = bridge_environment(&m).map_err(command_validation)? {
        env.push((name.into(), value.into()));
    }
    Ok(EngineCommand {
        program: crate::verbatim_path::strip_windows_verbatim_prefix(PathBuf::from(
            m.launch.program,
        )),
        args,
        env,
        working_directory: execution_context::directory(
            cfg,
            m.launch
                .working_directory
                .map(|dir| crate::verbatim_path::strip_windows_verbatim_prefix(PathBuf::from(dir))),
        )?,
        upstream_model: upstream_model.clone(),
        readiness: Readiness {
            health_path: m.health_path,
            health_authenticated: m.health_authenticated,
            expected_model: upstream_model,
            expected_model_aliases: Vec::new(),
        },
    })
}

pub fn compatibility(cfg: &AppConfig) -> Result<compat::ModelCompatibility, AppError> {
    let registration = read_registration(provider_of(cfg), &cfg.active_runtime)?;
    let probe = cached_probe(&registration, cfg)?
        .map(|cached| cached.result)
        .transpose()?
        .or(registration.probe);
    if probe.as_ref().is_some_and(|probe| {
        crate::verbatim_path::same_verbatim_stripped_path(&probe.model, &cfg.active_model)
            && !probe.model_supported
    }) {
        return Ok(compat::ModelCompatibility {
            provider: registration.manifest.engine_id,
            status: compat::CompatStatus::Unsupported,
            tasks: vec![],
            modalities: Modalities::default(),
            reasons: vec![compat::CompatReason {
                code: "adapter-model-unsupported",
                detail: "The installed adapter reports this model is unsupported.".into(),
            }],
            limitations: vec![],
            readiness: vec![],
            evidence: "adapter-model-probe",
        });
    }
    let info = info(cfg)?;
    let tasks = info
        .tasks
        .iter()
        .filter_map(|t| match t.as_str() {
            "generate" => Some("generate"),
            "embed" => Some("embed"),
            "transcription" => Some("transcription"),
            "translate" => Some("translate"),
            _ => None,
        })
        .collect();
    Ok(compat::ModelCompatibility {
        provider: info.provider,
        status: compat::CompatStatus::Supported,
        tasks,
        modalities: info.modalities,
        reasons: vec![],
        limitations: vec![],
        readiness: vec![],
        evidence: "adapter-model-probe",
    })
}
pub fn assess(
    artifact: &artifacts::ModelArtifact,
    engine: ProviderId,
) -> compat::ModelCompatibility {
    // Container formats do not establish architecture/tokenizer/deployment
    // support. Only the selected model/runtime probe can establish those facts.
    compat::ModelCompatibility {
        provider: engine,
        status: compat::CompatStatus::Unknown,
        tasks: vec![],
        modalities: Modalities::default(),
        reasons: vec![],
        limitations: vec!["Model compatibility is unverified. Select a binding and run a fresh model-specific adapter probe; file format alone does not establish support.".into()],
        readiness: artifact.missing.iter().map(|file| compat::CompatReason {
            code: "model_file_missing",
            detail: format!("missing {file}"),
        }).collect(),
        evidence: "adapter-manifest",
    }
}

/// Explicit option scopes alter command placement. Omitted legacy scopes
/// add nothing to existing help and model-probe identities.
pub fn option_scope_digest(manifest: &RuntimeManifest) -> Option<String> {
    let scoped = manifest
        .options
        .iter()
        .filter(|option| option.scope.is_some())
        .collect::<Vec<_>>();
    (!scoped.is_empty()).then(|| {
        format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&scoped).expect("serializable option scopes"))
        )
    })
}

pub(super) fn launch_fingerprint(manifest: &RuntimeManifest, cfg: &AppConfig) -> String {
    let empty = Map::new();
    let values = cfg
        .provider_options
        .get(&cfg.active_provider)
        .unwrap_or(&empty)
        .iter()
        .filter(|(key, _)| {
            manifest
                .options
                .iter()
                .any(|option| option.key == key.as_str() && option.target == "launch")
        })
        .collect::<BTreeMap<_, _>>();
    let templates = manifest
        .launch
        .args
        .iter()
        .chain(manifest.launch.env.values())
        .cloned()
        .collect::<Vec<_>>()
        .join(" ");
    let help = runtime_schema::launch_identity(&root(), cfg, &manifest_keys(manifest));
    let mut binding = serde_json::json!({"options":values,"help":help,"context":templates.contains("{ctx_size}").then_some(cfg.ctx_size),"parallel":templates.contains("{parallel}").then_some(cfg.parallel)});
    if let Some(raw) = cfg
        .provider_options
        .get(&cfg.active_provider)
        .and_then(|values| values.get(options::EXTRA_ARGS_KEY))
    {
        binding["extra_args"] = raw.clone();
    }
    if let Some(launch_bindings) = &manifest.launch_bindings {
        binding["launch_bindings"] =
            serde_json::to_value(launch_bindings).expect("serializable bindings");
    }
    if let Some(digest) = option_scope_digest(manifest) {
        binding["option_scopes"] = digest.into();
    }
    if let Some(layout) = &manifest.command_layout {
        binding["command_layout"] = serde_json::to_value(layout).expect("serializable layout");
    }
    if let Some(bridge) = &manifest.bridge_command {
        binding["bridge_command"] = serde_json::to_value(bridge).expect("serializable bridge");
    }
    if let Some(resources) = &manifest.launch_resources {
        binding["launch_resources"] =
            serde_json::to_value(resources).expect("serializable resources");
    }
    // Declared option facts change what saved values mean; a model probe
    // made under other metadata is not reused.
    if let Some(metadata) = &manifest.option_metadata {
        binding["option_metadata"] = metadata.digest().into();
    }
    format!("{:x}", Sha256::digest(binding.to_string().as_bytes()))
}

/// The exact launch tokens before the first app-owned binding: interpreter
/// flags (`-I`, `-u`), a script or `-m module`, a subcommand and any static
/// options, kept verbatim. The boundary is the first binding placeholder (or
/// the flag that introduces it), never a guess at the first dash. Help for
/// the launch program must be asked through this same prefix.
pub fn launch_prefix(manifest: &RuntimeManifest) -> Vec<String> {
    if let Some(bindings) = &manifest.launch_bindings {
        return manifest
            .launch
            .args
            .iter()
            .take(bindings.prefix_len)
            .cloned()
            .collect();
    }
    let args = &manifest.launch.args;
    let Some(binding) = args.iter().position(|arg| arg.contains('{')) else {
        return args.clone();
    };
    let boundary = match binding.checked_sub(1) {
        Some(flag)
            if !args[binding].starts_with('-')
                && args[flag].starts_with('-')
                && !args[flag].contains('{') =>
        {
            flag
        }
        _ => binding,
    };
    args[..boundary].to_vec()
}

/// Flags and positional slots the launch template fills from app-owned
/// bindings (`{model}`, `{port}`, ...). Generic options must never set them,
/// whatever spelling help documents for them.
/// Returns (flag, binding name) pairs and whether any binding is positional.
pub fn bound_launch_flags(manifest: &RuntimeManifest) -> (Vec<(String, String)>, bool) {
    if let Some(bindings) = &manifest.launch_bindings {
        let flags = bindings
            .bindings
            .iter()
            .filter_map(|bound| match &bound.argument {
                ArgBinding::Flag { flag, .. } => Some((flag.clone(), bound.name.clone())),
                ArgBinding::Positional => None,
            })
            .collect();
        return (
            flags,
            bindings
                .bindings
                .iter()
                .any(|bound| matches!(bound.argument, ArgBinding::Positional)),
        );
    }
    let args = &manifest.launch.args;
    let mut flags = Vec::new();
    let mut positional = false;
    for (index, arg) in args.iter().enumerate() {
        let Some(binding) = arg
            .split_once('{')
            .and_then(|(_, rest)| rest.split_once('}'))
            .map(|(name, _)| name.to_owned())
        else {
            continue;
        };
        if arg.starts_with('-') {
            if let Some((flag, _)) = arg.split_once('=') {
                flags.push((flag.to_owned(), binding));
                continue;
            }
        }
        match index.checked_sub(1).map(|i| &args[i]) {
            Some(previous) if previous.starts_with('-') && !previous.contains('{') => {
                flags.push((previous.clone(), binding));
            }
            _ => positional = true,
        }
    }
    (flags, positional)
}
