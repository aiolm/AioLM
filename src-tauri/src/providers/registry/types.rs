//! Versioned runtime manifest types: process, options, model bindings, launch
//! and credential bindings, capabilities and probe results.

use super::validation::valid_text;
use crate::providers::artifacts::Modalities;
use crate::providers::protocol::{ComputeOwnership, PublicEngine};
use crate::providers::{
    artifacts, launch_resources, runtime_command, runtime_metadata, ProviderId,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;

pub const VERSION: u32 = 1;
pub(super) const LIMIT: u64 = 262_144;
/// Declared files hashed at registration and before every use. A system GPU
/// runtime's library folder alone can hold well over 100 aliases; the 256 KiB
/// manifest and record budgets above still bound the total.
pub(super) const MAX_ARTIFACTS: usize = 256;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Platform {
    pub os: String,
    pub arch: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ProcessSpec {
    pub program: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub working_directory: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ExternalOption {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<Vec<String>>,
    pub key: String,
    #[serde(default)]
    pub flag: Option<String>,
    pub kind: Value,
    pub target: String,
    #[serde(default = "options_group")]
    pub group: String,
    #[serde(default)]
    pub runtime_default: Option<String>,
}
fn options_group() -> String {
    "runtime".into()
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ModelBinding {
    pub path: String,
    pub name: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct RuntimeManifest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_layout: Option<runtime_command::CommandLayout>,
    pub schema_version: u32,
    pub adapter_version: u32,
    pub engine_id: ProviderId,
    pub runtime_id: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_engine: Option<PublicEngine>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compute_ownership: Option<ComputeOwnership>,
    pub platforms: Vec<Platform>,
    /// Both direct engines and out-of-process bridges expose canonical HTTP.
    /// A bridge can translate its engine's own wire format behind this boundary.
    pub protocol: String,
    pub probe: ProcessSpec,
    pub launch: ProcessSpec,
    /// Optional explicit entry-point choices. Legacy manifests without this
    /// field retain their previous template interpretation and serialization.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch_bindings: Option<LaunchBindings>,
    /// Explicit bridge linkage, passed as literal JSON argv after template
    /// expansion. The bridge, not help parsing, defines how it drives this command.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bridge_command: Option<BridgeCommand>,
    /// A bridge may create model/config copies only in this owned launch directory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch_resources: Option<launch_resources::Request>,
    /// Optional explicit option facts from the adapter (secrecy, unit,
    /// restart, types, constraints) for options its help shows. Manifests
    /// without it keep their exact serialization, help identity and launch
    /// fingerprint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub option_metadata: Option<runtime_metadata::OptionMetadata>,
    #[serde(default)]
    pub options: Vec<ExternalOption>,
    pub model_formats: Vec<String>,
    #[serde(default)]
    pub models: Vec<ModelBinding>,
    #[serde(default)]
    pub artifacts: Vec<String>,
    pub health_path: String,
    #[serde(default)]
    pub health_authenticated: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct BridgeCommand {
    pub version: u32,
    pub environment_variable: String,
    pub argv: Vec<String>,
}

/// Literal data: never expand engine paths or tokens as launch templates.
pub fn bridge_environment(m: &RuntimeManifest) -> Result<Option<(String, String)>, String> {
    let Some(link) = &m.bridge_command else {
        return Ok(None);
    };
    let name = &link.environment_variable;
    let canonical_name = name.to_ascii_uppercase();
    if link.version != 1
        || !valid_text(name, 128)
        || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        || canonical_name.starts_with("AIOLM_")
        || canonical_name.starts_with("LLAMA_BOARD_")
        || m.launch.env.len() >= 64
        || m.probe.env.len() >= 64
        || m.launch
            .env
            .keys()
            .chain(m.probe.env.keys())
            .any(|key| key.eq_ignore_ascii_case(name))
        || link.argv.is_empty()
        || link.argv.len() > 129
        || link
            .argv
            .iter()
            .any(|arg| arg.len() > 32768 || arg.contains('\0'))
        || !Path::new(&link.argv[0]).is_absolute()
        || !m.artifacts.contains(&link.argv[0])
    {
        return Err("invalid or conflicting bridge engine argv contract".into());
    }
    let json = serde_json::to_string(&link.argv).map_err(|e| e.to_string())?;
    if json.len() > 32768 {
        return Err("bridge engine argv exceeds environment limits".into());
    }
    Ok(Some((name.clone(), json)))
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Capabilities {
    pub tasks: Vec<String>,
    pub modalities: Modalities,
    pub chat: bool,
    #[serde(default)]
    pub tools: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_usage_supported: Option<bool>,
}

/// The probe must resolve the exact selected model, rather than promote the
/// manifest's format declarations to model support.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ProbeResult {
    pub schema_version: u32,
    pub engine_id: ProviderId,
    pub runtime_id: String,
    pub version: String,
    pub accelerator: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_engine: Option<PublicEngine>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compute_ownership: Option<ComputeOwnership>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_format: Option<artifacts::ArtifactFormat>,
    pub model: String,
    pub model_supported: bool,
    pub served_model: String,
    pub capabilities: Capabilities,
}

/// How a launch argument receives an app-owned value. Every binding is an
/// explicit user choice confirmed against the engine's help; none is guessed.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ArgBinding {
    /// `--flag value`, or `--flag=value` when `equals` is set.
    Flag {
        flag: String,
        #[serde(default)]
        equals: bool,
    },
    /// A positional argument directly after the entry prefix.
    Positional,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LaunchBindings {
    pub version: u32,
    /// An explicit wrapper boundary after all app-owned bindings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options_separator: Option<String>,
    /// Boundary in launch.args; the chosen prefix tokens are stored once.
    pub prefix_len: usize,
    pub bindings: Vec<BoundArgument>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BoundArgument {
    pub name: String,
    pub argument: ArgBinding,
}

/// Where the app's per-session credential goes. Credentials never travel
/// in argv.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum AuthBinding {
    /// The engine accepts no credential; the app gateway still authenticates.
    None,
    /// The engine reads its key from this environment variable.
    Env { name: String },
}

/// The engine itself serves the OpenAI-compatible HTTP API, or a separate
/// bridge program the user selected does and drives the engine.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ServingProtocol {
    OpenaiHttp,
    Bridge {
        program: String,
        #[serde(default)]
        prefix: Vec<String>,
        /// Name consumed by this bridge for a JSON array [engine, ...prefix].
        /// Legacy bridge drafts with no prefix may omit this explicit link.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        engine_argv_env: Option<String>,
    },
}
