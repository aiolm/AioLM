//! Entry-point registrations: user drafts and help-derived provisional
//! manifests turned into manifest v1.

use super::store::path;
use super::types::{
    ArgBinding, AuthBinding, BoundArgument, BridgeCommand, LaunchBindings, ModelBinding, Platform,
    ProcessSpec, RuntimeManifest, ServingProtocol, VERSION,
};
use super::validation::{validate_manifest, validate_process};
use crate::providers::{
    launch_resources, runtime_command, runtime_metadata, runtime_options, runtime_schema,
    ProviderId,
};
use std::collections::BTreeMap;

/// Everything an entry-point registration needs, chosen explicitly by the
/// user. Turned into a manifest v1 without adding any value of its own.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EntrypointDraft {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_layout: Option<runtime_command::CommandLayout>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options_separator: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch_resources: Option<launch_resources::Request>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<ModelBinding>,
    pub engine_id: ProviderId,
    pub runtime_id: String,
    pub display_name: String,
    /// The user-selected executable or interpreter.
    pub program: String,
    /// Exact tokens before the bindings: interpreter flags, script or
    /// module, subcommand and static options, verbatim.
    #[serde(default)]
    pub prefix: Vec<String>,
    #[serde(default)]
    pub working_directory: Option<String>,
    /// Files whose bytes define this engine (scripts, adapter code). Their
    /// hashes are checked before every probe and launch.
    #[serde(default)]
    pub artifacts: Vec<String>,
    /// Literal, non-secret environment values.
    #[serde(default)]
    pub environment: BTreeMap<String, String>,
    pub model: ArgBinding,
    pub port: ArgBinding,
    #[serde(default)]
    pub host: Option<ArgBinding>,
    #[serde(default)]
    pub served_model: Option<ArgBinding>,
    pub auth: AuthBinding,
    pub protocol: ServingProtocol,
    /// The separate model probe that prints the probe JSON contract.
    pub probe: ProcessSpec,
    pub health_path: String,
    #[serde(default)]
    pub health_authenticated: bool,
    pub model_formats: Vec<String>,
    /// The help discovery the bindings were checked against, if any. Help is
    /// not required to register; when given, every binding flag must be one
    /// the help documents.
    #[serde(default)]
    pub help: Option<DraftHelp>,
    /// Explicit adapter option facts, part of the help identity like the
    /// entry itself; omitted from earlier drafts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub option_metadata: Option<runtime_metadata::OptionMetadata>,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DraftHelp {
    pub fingerprint: String,
    pub request: runtime_schema::HelpRequest,
}

pub(super) fn binding_tokens(
    binding: &ArgBinding,
    placeholder: &str,
) -> Result<Vec<String>, String> {
    match binding {
        ArgBinding::Positional => Ok(vec![placeholder.into()]),
        ArgBinding::Flag { flag, equals } => {
            let body = flag.trim_start_matches('-');
            if !flag.starts_with('-')
                || body.is_empty()
                || flag.len() > 128
                || !body
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b))
            {
                return Err(format!("binding flag {flag:?} is not a single option name"));
            }
            Ok(if *equals {
                vec![format!("{flag}={placeholder}")]
            } else {
                vec![flag.clone(), placeholder.into()]
            })
        }
    }
}

/// Launch program, prefix and declared artifacts of an entry point. A bridge
/// serves HTTP and drives the engine, which stays a hash-checked artifact.
struct EntryLaunch {
    pub(super) program: String,
    pub(super) prefix: Vec<String>,
    pub(super) artifacts: Vec<String>,
    pub(super) bridge_command: Option<BridgeCommand>,
}

fn entry_launch(
    program: &str,
    prefix: &[String],
    artifacts: &[String],
    environment: &BTreeMap<String, String>,
    protocol: &ServingProtocol,
) -> Result<EntryLaunch, String> {
    if prefix
        .iter()
        .chain(environment.values())
        .any(|token| token.contains('{'))
    {
        return Err("entry prefix and literal environment cannot contain {bindings}".into());
    }
    let mut artifacts = artifacts.to_vec();
    let (launch_program, launch_prefix, bridge_command) = match protocol {
        ServingProtocol::OpenaiHttp => (program.to_owned(), prefix.to_vec(), None),
        ServingProtocol::Bridge {
            program: bridge,
            prefix: bridge_prefix,
            engine_argv_env,
        } => {
            if bridge_prefix.iter().any(|token| token.contains('{')) {
                return Err("bridge prefix cannot contain {bindings}".into());
            }
            artifacts.push(program.to_owned());
            if engine_argv_env.is_none() && !prefix.is_empty() {
                return Err("bridge must explicitly receive the engine entry point through a JSON argv environment variable".into());
            }
            let link = engine_argv_env.as_ref().map(|name| BridgeCommand {
                version: 1,
                environment_variable: name.clone(),
                argv: std::iter::once(program.to_owned())
                    .chain(prefix.iter().cloned())
                    .collect(),
            });
            (bridge.clone(), bridge_prefix.clone(), link)
        }
    };
    artifacts.sort();
    artifacts.dedup();
    Ok(EntryLaunch {
        program: launch_program,
        prefix: launch_prefix,
        artifacts,
        bridge_command,
    })
}

/// The part of an entry point help discovery depends on, before any binding
/// is chosen.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EntrypointHelp {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_layout: Option<runtime_command::CommandLayout>,
    pub engine_id: ProviderId,
    pub runtime_id: String,
    pub program: String,
    #[serde(default)]
    pub prefix: Vec<String>,
    #[serde(default)]
    pub working_directory: Option<String>,
    #[serde(default)]
    pub artifacts: Vec<String>,
    #[serde(default)]
    pub environment: BTreeMap<String, String>,
    pub protocol: ServingProtocol,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub option_metadata: Option<runtime_metadata::OptionMetadata>,
}

/// A manifest-shaped description of an entry point before registration, used
/// only to derive the same help command the registered engine will have.
pub fn provisional_manifest(entry: &EntrypointHelp) -> Result<RuntimeManifest, String> {
    if !entry.engine_id.is_custom() {
        return Err("entry-point registration requires a custom.* engine ID".into());
    }
    path(entry.engine_id, &entry.runtime_id)?;
    if let Some(metadata) = &entry.option_metadata {
        metadata.validate(entry.engine_id)?;
    }
    let EntryLaunch {
        program,
        prefix: mut args,
        artifacts,
        bridge_command,
    } = entry_launch(
        &entry.program,
        &entry.prefix,
        &entry.artifacts,
        &entry.environment,
        &entry.protocol,
    )?;
    if let Some(layout) = &entry.command_layout {
        layout.validate(&args)?;
    }
    // Bindings follow the prefix in the registered manifest as well, so the
    // entry prefix derived from both is identical.
    let launch_bindings = LaunchBindings {
        version: 1,
        options_separator: None,
        prefix_len: args.len(),
        bindings: vec![BoundArgument {
            name: "model".into(),
            argument: ArgBinding::Positional,
        }],
    };
    args.push("{model}".into());
    let process = ProcessSpec {
        program,
        args,
        env: entry.environment.clone(),
        working_directory: entry.working_directory.clone(),
    };
    validate_process(&process)?;
    Ok(RuntimeManifest {
        command_layout: entry.command_layout.clone(),
        schema_version: VERSION,
        adapter_version: VERSION,
        engine_id: entry.engine_id,
        runtime_id: entry.runtime_id.clone(),
        display_name: entry.runtime_id.clone(),
        public_engine: None,
        compute_ownership: None,
        platforms: Vec::new(),
        protocol: "openai-v1".into(),
        probe: process.clone(),
        launch: process,
        launch_bindings: Some(launch_bindings),
        bridge_command,
        option_metadata: entry.option_metadata.clone(),
        launch_resources: None,
        options: Vec::new(),
        model_formats: Vec::new(),
        models: Vec::new(),
        artifacts,
        health_path: "/".into(),
        health_authenticated: false,
    })
}

/// Build the manifest an entry-point draft describes, exactly: launch is
/// program + prefix + the chosen bindings; the credential goes to the chosen
/// environment variable; the probe is the user's explicit probe command.
pub fn manifest_from_draft(draft: &EntrypointDraft) -> Result<RuntimeManifest, String> {
    if !draft.engine_id.is_custom() {
        return Err("entry-point registration requires a custom.* engine ID".into());
    }
    let EntryLaunch {
        program,
        prefix: mut args,
        artifacts,
        bridge_command,
    } = entry_launch(
        &draft.program,
        &draft.prefix,
        &draft.artifacts,
        &draft.environment,
        &draft.protocol,
    )?;
    let mut launch_bindings = LaunchBindings {
        version: 1,
        options_separator: draft.options_separator.clone(),
        prefix_len: args.len(),
        bindings: vec![BoundArgument {
            name: "model".into(),
            argument: draft.model.clone(),
        }],
    };
    args.extend(binding_tokens(&draft.model, "{model}")?);
    if let Some(host) = &draft.host {
        launch_bindings.bindings.push(BoundArgument {
            name: "host".into(),
            argument: host.clone(),
        });
        args.extend(binding_tokens(host, "{host}")?);
    }
    launch_bindings.bindings.push(BoundArgument {
        name: "port".into(),
        argument: draft.port.clone(),
    });
    args.extend(binding_tokens(&draft.port, "{port}")?);
    if let Some(alias) = &draft.served_model {
        launch_bindings.bindings.push(BoundArgument {
            name: "model_alias".into(),
            argument: alias.clone(),
        });
        args.extend(binding_tokens(alias, "{model_alias}")?);
    }
    if let Some(separator) = &draft.options_separator {
        args.push(separator.clone());
    }
    let mut env = draft.environment.clone();
    if let AuthBinding::Env { name } = &draft.auth {
        if env.insert(name.clone(), "{api_key}".into()).is_some() {
            return Err(format!("{name} is both a literal value and the credential"));
        }
    }
    let manifest = RuntimeManifest {
        command_layout: draft.command_layout.clone(),
        schema_version: VERSION,
        adapter_version: VERSION,
        engine_id: draft.engine_id,
        runtime_id: draft.runtime_id.clone(),
        display_name: draft.display_name.clone(),
        public_engine: None,
        compute_ownership: None,
        // Registration happens on, and declares, this machine only.
        platforms: vec![Platform {
            os: std::env::consts::OS.into(),
            arch: std::env::consts::ARCH.into(),
        }],
        protocol: "openai-v1".into(),
        probe: draft.probe.clone(),
        launch: ProcessSpec {
            program,
            args,
            env,
            working_directory: draft.working_directory.clone(),
        },
        options: Vec::new(),
        model_formats: draft.model_formats.clone(),
        launch_bindings: Some(launch_bindings),
        bridge_command,
        option_metadata: draft.option_metadata.clone(),
        launch_resources: draft.launch_resources.clone(),
        models: draft.models.clone(),
        artifacts,
        health_path: draft.health_path.clone(),
        health_authenticated: draft.health_authenticated,
    };
    validate_manifest(&manifest)?;
    Ok(manifest)
}

/// Every binding flag must be an option the discovered help documents, so a
/// typo or a guessed spelling cannot become the model/port/host binding.
pub fn check_draft_against_help(
    draft: &EntrypointDraft,
    schema: &runtime_options::OptionSchema,
) -> Result<(), String> {
    for (name, binding) in [
        ("model", Some(&draft.model)),
        ("port", Some(&draft.port)),
        ("host", draft.host.as_ref()),
        ("served model", draft.served_model.as_ref()),
    ] {
        match binding {
            Some(ArgBinding::Flag { flag, .. }) => {
                let option = schema
                    .options
                    .iter()
                    .find(|option| option.spellings.iter().any(|s| s.flag == *flag))
                    .ok_or_else(|| format!(
                        "the {name} binding {flag} is not an option the discovered help documents"
                    ))?;
                if option.arity.supported().is_some_and(|arity| {
                    arity.min > 1 || arity.max.is_some_and(|max| max < 1)
                }) {
                    return Err(format!(
                        "the {name} binding {flag} supplies one value but the discovered help documents an incompatible value count"
                    ));
                }
            }
            Some(ArgBinding::Positional)
                if !schema.options.iter().any(|option| option.position.is_some()) =>
            {
                return Err(format!(
                    "the {name} binding is positional but the discovered help documents no positional argument"
                ))
            }
            _ => {}
        }
    }
    Ok(())
}
