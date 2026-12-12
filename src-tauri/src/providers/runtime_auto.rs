//! Application-owned automatic connection. Discovery is evidence, not readiness.
//! A running service is attached through an owned proxy; its process is never
//! adopted or stopped. All executable languages use the same process contract.
use super::{registry, runtime_auto_probe as probe, runtime_discovery as discovery, ProviderId};
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

pub const INTERNAL: &str = "--internal-runtime-auto";
const KEY_ENV: &str = "AIO_CONNECT_KEY";
const SPEC_LIMIT: u64 = 262_144;
/// Probe version of a connection whose engine version is not known.
const UNKNOWN_VERSION: &str = "OpenAI v1; binary version unknown";
/// Display-only record of what the engine printed for `--version` when it was
/// connected. Kept beside `connection.json` rather than in it, so builds that
/// predate it still read the connection.
const VERSION_FILE: &str = "engine-version.json";
/// The registry's model-binding limit for one runtime registration.
const MAX_ATTACHED_MODELS: usize = 128;
/// Loading a large local model can take minutes. Readiness plus verification
/// fits the 600 s that session start waits for the helper it launches.
const MANAGED_READY_SECS: u64 = 420;
/// The app-owned probe launches the engine, waits for it and verifies it.
pub(crate) const OWNED_PROBE_TIMEOUT: Duration =
    Duration::from_secs(MANAGED_READY_SECS + probe::VERIFY_SECS + 60);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelChoice {
    pub id: String,
    pub name: String,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreparedConnection {
    pub kind: String,
    pub models: Vec<ModelChoice>,
    pub candidate: discovery::RuntimeCandidate,
    pub detail: String,
    pub base_url: Option<String>,
    /// Opaque application-owned preparation token, never executable metadata.
    pub plan: String,
    /// Documented command path of a managed launch (`serve llm`); empty for
    /// the entry point itself and for attached servers.
    #[serde(default)]
    pub command: Vec<String>,
    /// With kind `choose_command`, the documented commands that can serve a
    /// model. The user selects one and inspects again.
    #[serde(default)]
    pub commands: Vec<super::runtime_auto_plan::LaunchCommand>,
    /// Connected engines of the same kind this connection can join as another
    /// version, so it shares their profiles and option values. Empty while a
    /// command is still to be chosen.
    #[serde(default)]
    pub engines: Vec<EngineChoice>,
    /// The engine's own `--version` text, for an engine AioLM launches whose
    /// help documents that option.
    #[serde(default)]
    pub version: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EngineChoice {
    pub engine_id: ProviderId,
    pub display_name: String,
    /// Installations already connected under this engine: program paths for
    /// engines AioLM launches, API addresses for running servers.
    pub locations: Vec<String>,
    /// Same program name (and, for launched engines, the same serving command)
    /// as this connection. Only a suggestion: the user chooses.
    pub suggested: bool,
    /// Runtime IDs of this engine's versions that were connected from the
    /// same program path and whose files have changed since: a reinstall in
    /// place. Joining this engine can replace them.
    #[serde(default)]
    pub replaces: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ConnectedRuntime {
    pub engine_id: ProviderId,
    pub runtime_id: String,
    pub display_name: String,
    pub mode: String,
    pub checks: Vec<String>,
    #[serde(default)]
    pub version: Option<String>,
    /// Earlier versions this connection replaced, now removed. References to
    /// them in settings and profiles move to this connection.
    #[serde(default)]
    pub replaced: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Target {
    Attached {
        base_url: String,
    },
    Managed {
        launch: registry::ProcessSpec,
        artifacts: Vec<String>,
    },
}
/// One model a running server lists, bound to the app-owned reference file
/// that stands for it in the model library.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct AttachedModel {
    reference: String,
    model: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ConnectionSpec {
    version: u32,
    engine_id: ProviderId,
    runtime_id: String,
    target: Target,
    /// Managed connections are not bound to one model: new ones leave this
    /// empty and launch whichever library model is selected. Older managed
    /// connections keep the model they were first verified with here, which
    /// only decides that model's served alias. Attached connections hold the
    /// first model reference.
    #[serde(default)]
    model_path: String,
    upstream_model: Option<String>,
    /// Readable served-model name of `model_path` for older managed
    /// connections. Registrations without it keep the connection-scoped
    /// `aiolm-<runtime id>` identifier for that model.
    #[serde(default)]
    served_alias: Option<String>,
    /// Every model an attached server listed when it was connected, in
    /// order; the first repeats `model_path` and `upstream_model`. Older
    /// attached connections leave it empty and serve only `upstream_model`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    attached_models: Vec<AttachedModel>,
}

impl ConnectionSpec {
    /// The (reference, upstream model) pairs an attached connection serves.
    fn attached_models(&self) -> Vec<AttachedModel> {
        if !self.attached_models.is_empty() {
            return self.attached_models.clone();
        }
        self.upstream_model
            .iter()
            .map(|model| AttachedModel {
                reference: self.model_path.clone(),
                model: model.clone(),
            })
            .collect()
    }
    /// Served model name for a managed launch of `model`. The model an older
    /// connection was verified with keeps its stored name; any other model is
    /// served under its own readable file name.
    fn managed_alias(&self, model: &str) -> String {
        let legacy = || format!("aiolm-{}", self.runtime_id);
        if !self.model_path.is_empty()
            && crate::verbatim_path::same_verbatim_stripped_path(model, &self.model_path)
        {
            return self.served_alias.clone().unwrap_or_else(legacy);
        }
        let clean = crate::verbatim_path::strip_windows_verbatim_prefix_str(model);
        Path::new(clean.as_ref())
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(readable_served_alias)
            .unwrap_or_else(legacy)
    }
    fn compute_ownership(&self) -> super::protocol::ComputeOwnership {
        match self.target {
            Target::Attached { .. } => super::protocol::ComputeOwnership::Attached,
            // The owned helper is a proxy; the compute it launches is below it.
            Target::Managed { .. } => super::protocol::ComputeOwnership::Descendant,
        }
    }
}
#[derive(Default)]
struct Inventory {
    candidates: BTreeMap<String, discovery::RuntimeCandidate>,
    preparations: BTreeMap<String, (Instant, PreparedConnection, Target)>,
}
static INVENTORY: OnceLock<Mutex<Inventory>> = OnceLock::new();
static CANCEL: OnceLock<Arc<AtomicBool>> = OnceLock::new();
fn inventory() -> &'static Mutex<Inventory> {
    INVENTORY.get_or_init(Mutex::default)
}
pub fn cancellation() -> Arc<AtomicBool> {
    CANCEL
        .get_or_init(|| Arc::new(AtomicBool::new(false)))
        .clone()
}
pub fn cancel() {
    cancellation().store(true, Ordering::Release);
}
fn check_cancel() -> Result<(), crate::error::AppError> {
    if cancellation().load(Ordering::Acquire) {
        Err(crate::error::AppError::cancelled(
            "automatic connection cancelled",
        ))
    } else {
        Ok(())
    }
}

pub async fn discover(
    folder: Option<&Path>,
) -> Result<discovery::DiscoveryReport, crate::error::AppError> {
    let cancel = cancellation();
    let folder = folder.map(Path::to_path_buf);
    let worker_cancel = cancel.clone();
    let mut report =
        tokio::task::spawn_blocking(move || discovery::discover(folder.as_deref(), &worker_cancel))
            .await
            .map_err(crate::error::AppError::from)??;
    // A general TCP listener is not a model server. Only an actual standard
    // model-list response is offered as a running connection candidate.
    use futures_util::{stream, StreamExt};
    let candidates = std::mem::take(&mut report.candidates);
    let inspector = candidates
        .iter()
        .any(|candidate| {
            candidate.pid != Some(std::process::id()) && !candidate.endpoints.is_empty()
        })
        .then(probe::EndpointInspector::new)
        .and_then(Result::ok);
    let inspector = inspector.as_ref();
    report.candidates = stream::iter(candidates)
        .map(|candidate| async move {
            // The application's own API is already managed here; attaching it
            // as an external engine would create a circular connection.
            if candidate.pid == Some(std::process::id()) {
                return None;
            }
            if candidate.endpoints.is_empty() {
                return Some(candidate);
            }
            for endpoint in &candidate.endpoints {
                if cancellation().load(Ordering::Acquire) {
                    return None;
                }
                let host = if endpoint.host.contains(':') {
                    format!("[{}]", endpoint.host)
                } else {
                    endpoint.host.clone()
                };
                let Some(inspector) = inspector else {
                    continue;
                };
                if inspector
                    .inspect(&format!("http://{host}:{}/v1", endpoint.port), None)
                    .await
                    .is_ok()
                {
                    return Some(candidate);
                }
            }
            None
        })
        .buffered(8)
        .filter_map(|candidate| async move { candidate })
        .collect()
        .await;
    check_cancel()?;
    let mut state = inventory()
        .lock()
        .map_err(|_| crate::error::AppError::internal("automatic discovery lock poisoned"))?;
    state.candidates = report
        .candidates
        .iter()
        .cloned()
        .map(|candidate| (candidate.id.clone(), candidate))
        .collect();
    state.preparations.clear();
    Ok(report)
}

fn known_candidate(
    candidate: &discovery::RuntimeCandidate,
) -> Result<discovery::RuntimeCandidate, crate::error::AppError> {
    let state = inventory()
        .lock()
        .map_err(|_| crate::error::AppError::internal("automatic discovery lock poisoned"))?;
    let known = state.candidates.get(&candidate.id).ok_or_else(|| {
        crate::error::AppError::not_found("find the installation again before connecting")
    })?;
    // The renderer cannot replace captured argv, PID, endpoint or file evidence.
    if known != candidate {
        return Err(crate::error::AppError::validation(
            "discovered installation changed; find it again",
        ));
    }
    Ok(known.clone())
}

/// The engine is connected without choosing a model. A managed launch serves
/// whichever library model a session selects; an attached server's own model
/// list is shown for review and every listed model is registered.
pub async fn inspect(
    candidate: &discovery::RuntimeCandidate,
    command: Option<Vec<String>>,
) -> Result<PreparedConnection, crate::error::AppError> {
    let candidate = known_candidate(candidate)?;
    discovery::revalidate_with_cancel(&candidate, &cancellation())?;
    let mut found = Vec::new();
    let inspector = (!candidate.endpoints.is_empty())
        .then(probe::EndpointInspector::new)
        .and_then(Result::ok);
    for endpoint in &candidate.endpoints {
        check_cancel()?;
        let base = format!(
            "http://{}:{}/v1",
            if endpoint.host.contains(':') {
                format!("[{}]", endpoint.host)
            } else {
                endpoint.host.clone()
            },
            endpoint.port
        );
        let Some(inspector) = inspector.as_ref() else {
            continue;
        };
        if let Ok(info) = inspector.inspect(&base, None).await {
            found.push(info);
        }
    }
    check_cancel()?;
    // A dual-stack listener can expose the same API on IPv4 and IPv6. Keep
    // distinct ports/identities separate, but do not reject this ordinary case.
    let mut seen = std::collections::BTreeSet::new();
    found.retain(|info| {
        let port = reqwest::Url::parse(&info.base_url)
            .ok()
            .and_then(|url| url.port_or_known_default());
        let models = info
            .models
            .iter()
            .map(|model| model.id.clone())
            .collect::<std::collections::BTreeSet<_>>();
        seen.insert((port, models))
    });
    if found.len() > 1 {
        return Err(crate::error::AppError::validation(
            "more than one model API belongs to this process; select a single server installation",
        ));
    }
    let mut version = None;
    let (kind, models, detail, base_url, target, command) = if let Some(endpoint) = found.pop() {
        let mut unique = std::collections::BTreeSet::new();
        let models = endpoint
            .models
            .into_iter()
            .filter(|model| valid_upstream_model(&model.id) && unique.insert(model.id.clone()))
            .map(|model| ModelChoice {
                name: model.id.clone(),
                id: model.id,
            })
            .collect();
        (
            "attached",
            models,
            "The running server stays under your control. AioLM disconnects without stopping it.",
            Some(endpoint.base_url.clone()),
            Target::Attached {
                base_url: endpoint.base_url,
            },
            vec![],
        )
    } else {
        match super::runtime_auto_plan::plan_with_cancel(
            &candidate,
            &cancellation(),
            command.as_deref(),
        )? {
            super::runtime_auto_plan::PlanOutcome::Choose(commands) => {
                return Ok(PreparedConnection {
                    kind: "choose_command".into(),
                    models: vec![],
                    candidate,
                    detail: "This program documents several commands that can serve a model. Choose the one to launch.".into(),
                    base_url: None,
                    plan: String::new(),
                    command: vec![],
                    commands,
                    engines: vec![],
                    version: None,
                });
            }
            super::runtime_auto_plan::PlanOutcome::Ready { plan, command } => {
                let launch = plan.launch()?;
                version = plan.version.clone();
                ("managed",vec![],"AioLM manages its own serving process and launches whichever library model you start; each model is checked when it first starts.",None,Target::Managed {launch,artifacts:plan.artifacts.clone()},command.path)
            }
        }
    };
    let engines = engine_choices(&candidate, kind, &command, target_location(&target));
    let prepared = PreparedConnection {
        kind: kind.into(),
        models,
        candidate,
        detail: detail.into(),
        base_url,
        plan: uuid::Uuid::new_v4().to_string(),
        command,
        commands: vec![],
        engines,
        version,
    };
    let mut state = inventory()
        .lock()
        .map_err(|_| crate::error::AppError::internal("automatic discovery lock poisoned"))?;
    if state.preparations.len() >= 128 {
        if let Some(oldest) = state
            .preparations
            .iter()
            .min_by_key(|(_, (inserted, _, _))| *inserted)
            .map(|(token, _)| token.clone())
        {
            state.preparations.remove(&oldest);
        }
    }
    state.preparations.insert(
        prepared.plan.clone(),
        (Instant::now(), prepared.clone(), target),
    );
    Ok(prepared)
}

fn read_spec(path: &Path) -> Result<ConnectionSpec, crate::error::AppError> {
    let file = fs::File::open(path).map_err(|e| {
        crate::error::AppError::new(
            crate::error::AppError::io_kind(&e),
            format!("cannot read automatic connection: {e}"),
        )
    })?;
    let mut bytes = Vec::new();
    file.take(SPEC_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| crate::error::AppError::from_io(&e))?;
    if bytes.len() as u64 > SPEC_LIMIT {
        return Err(crate::error::AppError::validation(
            "automatic connection exceeds its limit",
        ));
    }
    let spec: ConnectionSpec = serde_json::from_slice(&bytes)
        .map_err(|e| crate::error::AppError::validation(e.to_string()))?;
    let managed = matches!(spec.target, Target::Managed { .. });
    if spec.version != 1
        || !spec.engine_id.is_custom()
        // Only a managed connection may be unbound from any model.
        || (spec.model_path.is_empty() && !managed)
        || (managed && !spec.attached_models.is_empty())
        || spec.attached_models.len() > MAX_ATTACHED_MODELS
    {
        return Err(crate::error::AppError::validation(
            "invalid automatic connection",
        ));
    }
    if let Some(alias) = &spec.served_alias {
        if alias.is_empty()
            || alias.len() > 96
            || alias.starts_with(['-', '.'])
            || alias.chars().any(char::is_control)
        {
            return Err(crate::error::AppError::validation(
                "invalid automatic connection served alias",
            ));
        }
    }
    Ok(spec)
}

fn encoded_spec_path(path: &Path) -> Result<String, crate::error::AppError> {
    let text = path.to_str().ok_or_else(|| {
        crate::error::AppError::validation("automatic connection path must be Unicode")
    })?;
    if !path.is_absolute() || text.is_empty() || text.len() > 32768 || text.contains('\0') {
        return Err(crate::error::AppError::validation(
            "invalid automatic connection path",
        ));
    }
    // Registry argv templates reserve braces. Encode the literal metadata path
    // so Unicode, braces and equals signs are never interpreted as bindings.
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(text.as_bytes()))
}

fn decoded_spec_path(encoded: &str) -> Result<PathBuf, crate::error::AppError> {
    if encoded.len() > 43_691 {
        return Err(crate::error::AppError::validation(
            "automatic connection address exceeds its limit",
        ));
    }
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| crate::error::AppError::validation("invalid automatic connection address"))?;
    let text = String::from_utf8(bytes)
        .map_err(|_| crate::error::AppError::validation("invalid automatic connection path"))?;
    let path = PathBuf::from(text);
    encoded_spec_path(&path)?;
    Ok(path)
}

/// The random 16-hex suffix of an app-allocated connection identity.
fn allocated_suffix<'a>(id: &'a str, prefix: &str) -> Option<&'a str> {
    let suffix = id.strip_prefix(prefix)?;
    (suffix.len() == 16
        && suffix
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
    .then_some(suffix)
}

/// An automatic engine holds one or more connections. The first one's runtime
/// repeats the engine suffix; another version added to the same engine, so it
/// shares the engine's profiles, has its own random runtime suffix.
fn allocated_identity(engine: ProviderId, runtime: &str) -> bool {
    allocated_suffix(engine.as_str(), "custom.auto-").is_some()
        && allocated_suffix(runtime, "connection-").is_some()
}

/// Recognize only the complete app-generated helper contract. This also lets
/// a later trusted app/CLI build revalidate its own helper without changing
/// the external installation or its captured file hashes.
fn owned_spec(manifest: &registry::RuntimeManifest) -> Option<ConnectionSpec> {
    if !allocated_identity(manifest.engine_id, &manifest.runtime_id)
        || registry::validate_manifest(manifest).is_err()
        || manifest.schema_version != 1
        || manifest.adapter_version != 1
        || manifest.protocol != "openai-v1"
        || manifest.model_formats != ["unknown"]
        || manifest.health_path != "/health"
        || manifest.health_authenticated
        || manifest.platforms
            != [registry::Platform {
                os: std::env::consts::OS.into(),
                arch: std::env::consts::ARCH.into(),
            }]
    {
        return None;
    }
    let directory = registry::root()
        .join(manifest.engine_id.as_str())
        .join(&manifest.runtime_id);
    let expected = directory
        .join("connection.json")
        .to_string_lossy()
        .into_owned();
    let Ok(address) = encoded_spec_path(Path::new(&expected)) else {
        return None;
    };
    let probe = vec![
        INTERNAL.to_owned(),
        "probe".into(),
        address.clone(),
        "{model}".into(),
    ];
    let launch = vec![
        INTERNAL.to_owned(),
        "serve".into(),
        address,
        "{model}".into(),
        "{port}".into(),
    ];
    if manifest.probe.args != probe
        || manifest.launch.args != launch
        || manifest.probe.program != manifest.launch.program
        || !manifest.probe.env.is_empty()
        || manifest.probe.working_directory.is_some()
        || manifest.launch.env != BTreeMap::from([(KEY_ENV.into(), "{api_key}".into())])
        || manifest.launch.working_directory.is_some()
        || !manifest.artifacts.contains(&expected)
        || !manifest.options.is_empty()
        || manifest.command_layout.is_some()
        || manifest.launch_bindings.is_some()
        || manifest.bridge_command.is_some()
        || manifest.launch_resources.is_some()
        || manifest.option_metadata.is_some()
    {
        return None;
    }
    let Ok(spec) = read_spec(Path::new(&expected)) else {
        return None;
    };
    if spec.engine_id != manifest.engine_id || spec.runtime_id != manifest.runtime_id {
        return None;
    }
    let mut expected_artifacts = std::collections::BTreeSet::from([expected.as_str()]);
    match &spec.target {
        Target::Attached { base_url } => {
            let served = spec.attached_models();
            // The first listed model is the legacy single-model contract.
            if probe::normalize_base_url(base_url).as_ref() != Ok(base_url)
                || served.is_empty()
                || served[0].reference != spec.model_path
                || spec.upstream_model.as_ref() != Some(&served[0].model)
                || manifest.models.len() != served.len()
                || served.iter().enumerate().any(|(index, entry)| {
                    entry.reference != attached_reference(&directory, index).to_string_lossy()
                        || manifest.models[index].path != entry.reference
                        || !valid_upstream_model(&entry.model)
                })
                || served
                    .iter()
                    .map(|entry| &entry.model)
                    .collect::<std::collections::BTreeSet<_>>()
                    .len()
                    != served.len()
            {
                return None;
            }
        }
        Target::Managed { launch, artifacts } => {
            // New managed connections bind no model; an older one lists the
            // model it was first verified with, which every launch may vary.
            let bound = if spec.model_path.is_empty() {
                manifest.models.is_empty()
            } else {
                manifest.models.len() == 1 && manifest.models[0].path == spec.model_path
            };
            if !bound
                || !valid_managed_launch(&spec, launch)
                || artifacts.len() > 256
                || artifacts.iter().any(|path| !Path::new(path).is_absolute())
            {
                return None;
            }
            expected_artifacts.insert(&launch.program);
            expected_artifacts.extend(artifacts.iter().map(String::as_str));
        }
    }
    let actual_artifacts = manifest
        .artifacts
        .iter()
        .map(String::as_str)
        .collect::<std::collections::BTreeSet<_>>();
    // A missing source hash must never become trusted merely because a helper
    // was migrated. Additional or duplicate artifacts are not our contract.
    if actual_artifacts.len() != manifest.artifacts.len() || actual_artifacts != expected_artifacts
    {
        return None;
    }
    Some(spec)
}

fn valid_upstream_model(model: &str) -> bool {
    !model.trim().is_empty() && model.len() <= 2048 && !model.chars().any(char::is_control)
}

/// Library display name for an upstream model ID, within the registry's
/// 256-byte name limit.
fn bounded_model_name(model: &str) -> String {
    let mut name = String::new();
    for character in model.chars() {
        if name.len() + character.len_utf8() > 256 {
            break;
        }
        name.push(character);
    }
    name
}

/// App-owned library stand-in for the `index`th model of an attached server.
/// The first keeps the single-model connection's file name.
fn attached_reference(directory: &Path, index: usize) -> PathBuf {
    if index == 0 {
        directory.join("model-reference.json")
    } else {
        directory.join(format!("model-reference-{index}.json"))
    }
}

fn valid_managed_launch(spec: &ConnectionSpec, launch: &registry::ProcessSpec) -> bool {
    spec.upstream_model.is_none()
        && spec.attached_models.is_empty()
        && Path::new(&launch.program).is_absolute()
        && launch.env.is_empty()
        && launch.args.iter().any(|arg| has_binding(arg, "{model}"))
        && launch.args.iter().any(|arg| has_binding(arg, "{port}"))
        && launch.args.iter().any(|arg| has_binding(arg, "{host}"))
}

#[path = "runtime_auto_options.rs"]
mod options;
pub(crate) use options::{
    connection_presentation, engine_command_from_helper_argv, engine_command_preview,
    engine_command_record, is_owned_manifest, option_manifest, resolved_option_transport,
    supports_launch_args,
};
use options::{transported_arguments, OptionTransport, ARGV_HEADER};

fn target_kind(target: &Target) -> &'static str {
    match target {
        Target::Attached { .. } => "attached",
        Target::Managed { .. } => "managed",
    }
}

/// Program path of an engine AioLM launches; a running server has none.
fn target_location(target: &Target) -> Option<&str> {
    match target {
        Target::Attached { .. } => None,
        Target::Managed { launch, .. } => Some(&launch.program),
    }
}

/// One saved automatic connection, as far as joining its engine is concerned.
struct ConnectedVersion {
    engine_id: ProviderId,
    runtime_id: String,
    display_name: String,
    kind: &'static str,
    /// Program path of a launched engine, API address of a running server.
    location: String,
    /// Documented serving command of a launched engine (`serve llm`).
    command: Option<String>,
    /// Connected from the inspected program's path, whose files have changed
    /// since: the inspected installation replaced it in place.
    replaceable: bool,
}

/// Connected engines an inspected connection of `kind` can join as another
/// version. Only engines AioLM allocated itself qualify: profiles, option
/// values and recent choices are keyed by the engine ID, so a version added
/// under it uses them as they are.
fn engine_choices(
    candidate: &discovery::RuntimeCandidate,
    kind: &str,
    command: &[String],
    location: Option<&str>,
) -> Vec<EngineChoice> {
    let versions = registry::registered_manifests()
        .into_iter()
        .filter_map(|manifest| {
            let spec = owned_spec(&manifest)?;
            // Hashing is limited to versions at the inspected location.
            let replaceable = match (&spec.target, location) {
                (Target::Managed { launch, .. }, Some(location)) => {
                    crate::verbatim_path::same_verbatim_stripped_path(&launch.program, location)
                        && !registry::registration_files_current(
                            manifest.engine_id,
                            &manifest.runtime_id,
                        )
                }
                _ => false,
            };
            let (location, command) = match &spec.target {
                Target::Attached { base_url } => (base_url.clone(), None),
                Target::Managed { launch, .. } => (
                    crate::verbatim_path::strip_windows_verbatim_prefix_str(&launch.program)
                        .into_owned(),
                    Some(
                        connection_presentation(&manifest)
                            .map_or_else(String::new, |(label, _)| label),
                    ),
                ),
            };
            Some(ConnectedVersion {
                engine_id: manifest.engine_id,
                runtime_id: manifest.runtime_id,
                kind: target_kind(&spec.target),
                display_name: manifest.display_name,
                location,
                command,
                replaceable,
            })
        });
    rank_engine_choices(versions, candidate, kind, command)
}

/// Groups connected versions by engine and marks the ones that look like the
/// inspected installation: the same program name and, for a launched engine,
/// the same serving command. Running servers and launched engines never mix.
fn rank_engine_choices(
    versions: impl IntoIterator<Item = ConnectedVersion>,
    candidate: &discovery::RuntimeCandidate,
    kind: &str,
    command: &[String],
) -> Vec<EngineChoice> {
    // A listener whose program is unknown has no name to compare.
    let named = candidate.entrypoint_path.is_some();
    let command = command.join(" ");
    let mut engines = BTreeMap::<ProviderId, EngineChoice>::new();
    for version in versions {
        if version.kind != kind {
            continue;
        }
        let same_command = version
            .command
            .as_ref()
            .is_none_or(|label| *label == command);
        let choice = engines
            .entry(version.engine_id)
            .or_insert_with(|| EngineChoice {
                engine_id: version.engine_id,
                display_name: version.display_name.clone(),
                locations: vec![],
                suggested: false,
                replaces: vec![],
            });
        // A version this installation replaced in place is certainly it.
        choice.suggested |= version.replaceable
            || (named
                && same_command
                && version
                    .display_name
                    .eq_ignore_ascii_case(&candidate.display_name));
        if version.replaceable {
            choice.replaces.push(version.runtime_id);
        }
        if !choice.locations.contains(&version.location) {
            choice.locations.push(version.location);
        }
    }
    let mut choices = engines.into_values().collect::<Vec<_>>();
    choices.sort_by(|a, b| {
        b.suggested
            .cmp(&a.suggested)
            .then_with(|| a.display_name.cmp(&b.display_name))
            .then_with(|| a.engine_id.cmp(&b.engine_id))
    });
    choices
}

/// Registers the inspected engine without binding it to a model. Each model is
/// checked (identity, chat and streaming) when a session first starts it.
/// With `engine`, the connection is saved as another version of that
/// connected engine instead of a new engine, so it shares its profiles. With
/// `replace` as well, that engine's versions this installation replaced in
/// place (same program path, changed files) are removed once the new
/// connection is saved; callers move settings that named them to it.
pub async fn connect(
    prepared: &PreparedConnection,
    engine: Option<ProviderId>,
    replace: bool,
    cancel: Arc<AtomicBool>,
) -> Result<ConnectedRuntime, crate::error::AppError> {
    let (_, known, target) = inventory()
        .lock()
        .map_err(|_| crate::error::AppError::internal("automatic discovery lock poisoned"))?
        .preparations
        .get(&prepared.plan)
        .cloned()
        .ok_or_else(|| {
            crate::error::AppError::not_found("find the installation again before connecting")
        })?;
    if known != *prepared {
        return Err(crate::error::AppError::validation(
            "connection changed; inspect it again",
        ));
    }
    let attached = matches!(target, Target::Attached { .. });
    if attached && known.models.is_empty() {
        return Err(crate::error::AppError::validation(
            "the running server lists no models to connect",
        ));
    }
    if known.models.len() > MAX_ATTACHED_MODELS {
        return Err(crate::error::AppError::validation(format!(
            "the running server lists more than {MAX_ATTACHED_MODELS} models; serve fewer models and try again"
        )));
    }
    check_cancel()?;
    discovery::revalidate_with_cancel(&known.candidate, &cancel)?;
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let mut replaces = vec![];
    let engine = match engine {
        // Judged again now: the engine may have been removed since inspection.
        Some(chosen) => {
            let choice = engine_choices(
                &known.candidate,
                &known.kind,
                &known.command,
                target_location(&target),
            )
            .into_iter()
            .find(|choice| choice.engine_id == chosen)
            .ok_or_else(|| {
                crate::error::AppError::validation(
                    "the engine chosen for this version is not a connected engine of the same kind; inspect the installation again",
                )
            })?;
            if replace {
                replaces = choice.replaces;
            }
            chosen
        }
        None => ProviderId::parse(&format!("custom.auto-{}", &suffix[..16])).ok_or_else(|| {
            crate::error::AppError::internal("cannot allocate connection identity")
        })?,
    };
    let runtime = format!("connection-{}", &suffix[..16]);
    let directory = registry::root().join(engine.as_str()).join(&runtime);
    fs::create_dir_all(directory.parent().unwrap())
        .map_err(|e| crate::error::AppError::from_io(&e))?;
    // Refuse collisions instead of opening or cleaning an older registration.
    fs::create_dir(&directory).map_err(|e| crate::error::AppError::from_io(&e))?;
    let spec_path = directory.join("connection.json");
    let version_path = directory.join(VERSION_FILE);
    let version = known.version.clone().filter(|_| !attached);
    // An attached server's models each get an app-owned library reference. A
    // managed engine binds none: sessions launch it with any library model,
    // served under that model's readable name.
    let attached_models = if attached {
        known
            .models
            .iter()
            .enumerate()
            .map(|(index, model)| AttachedModel {
                reference: attached_reference(&directory, index)
                    .to_string_lossy()
                    .into_owned(),
                model: model.id.clone(),
            })
            .collect::<Vec<_>>()
    } else {
        vec![]
    };
    let spec = ConnectionSpec {
        version: 1,
        engine_id: engine,
        runtime_id: runtime.clone(),
        target,
        model_path: attached_models
            .first()
            .map(|entry| entry.reference.clone())
            .unwrap_or_default(),
        upstream_model: attached_models.first().map(|entry| entry.model.clone()),
        served_alias: None,
        // A single model is fully described by the legacy fields, which keeps
        // the file readable by builds that predate multi-model connections.
        attached_models: if attached_models.len() > 1 {
            attached_models.clone()
        } else {
            vec![]
        },
    };
    let result = async {
        for entry in &attached_models {
            crate::config::atomic_write(
                Path::new(&entry.reference),
                &serde_json::to_vec(
                    &serde_json::json!({"kind":"external-model-reference","model":entry.model}),
                )
                .map_err(|e| crate::error::AppError::internal(e.to_string()))?,
            )?;
        }
        crate::config::atomic_write(
            &spec_path,
            &serde_json::to_vec(&spec)
                .map_err(|e| crate::error::AppError::internal(e.to_string()))?,
        )?;
        // Written before registration so the registration probe reports it.
        if let Some(version) = &version {
            crate::config::atomic_write(
                &version_path,
                &serde_json::to_vec(&serde_json::json!({ "version": version }))
                    .map_err(|e| crate::error::AppError::internal(e.to_string()))?,
            )?;
        }
        let helper = std::env::current_exe()
            .map_err(|e| crate::error::AppError::from_io(&e))?
            .to_string_lossy()
            .into_owned();
        let base_args = vec![
            INTERNAL.into(),
            "probe".into(),
            encoded_spec_path(&spec_path)?,
            "{model}".into(),
        ];
        let mut artifacts = vec![spec_path.to_string_lossy().into_owned()];
        if let Target::Managed {
            launch,
            artifacts: source_artifacts,
        } = &spec.target
        {
            artifacts.push(launch.program.clone());
            artifacts.extend(source_artifacts.iter().cloned());
        }
        artifacts.sort();
        artifacts.dedup();
        let manifest = registry::RuntimeManifest {
            schema_version: 1,
            adapter_version: 1,
            engine_id: engine,
            runtime_id: runtime.clone(),
            display_name: known.candidate.display_name.clone(),
            public_engine: None,
            compute_ownership: Some(spec.compute_ownership()),
            platforms: vec![registry::Platform {
                os: std::env::consts::OS.into(),
                arch: std::env::consts::ARCH.into(),
            }],
            protocol: "openai-v1".into(),
            probe: registry::ProcessSpec {
                program: helper.clone(),
                args: base_args,
                env: BTreeMap::new(),
                working_directory: None,
            },
            launch: registry::ProcessSpec {
                program: helper,
                args: vec![
                    INTERNAL.into(),
                    "serve".into(),
                    encoded_spec_path(&spec_path)?,
                    "{model}".into(),
                    "{port}".into(),
                ],
                env: BTreeMap::from([(KEY_ENV.into(), "{api_key}".into())]),
                working_directory: None,
            },
            command_layout: None,
            launch_bindings: None,
            bridge_command: None,
            launch_resources: None,
            option_metadata: None,
            options: vec![],
            model_formats: vec!["unknown".into()],
            models: attached_models
                .iter()
                .map(|entry| registry::ModelBinding {
                    path: entry.reference.clone(),
                    name: bounded_model_name(&entry.model),
                })
                .collect(),
            artifacts,
            health_path: "/health".into(),
            health_authenticated: false,
        };
        registry::register_manifest(manifest.clone(), Some(cancel.clone())).await?;
        let cfg = crate::config::AppConfig {
            active_provider: engine.as_str().into(),
            active_runtime: runtime.clone(),
            ..Default::default()
        };
        super::runtime_schema::ensure_automatic_help(&registry::root(), &cfg, &manifest, &cancel)?;
        check_cancel()?;
        // Rechecked now: only files that still differ from their registration
        // make an older version replaceable.
        let replaced = replaces
            .iter()
            .filter(|old| {
                !registry::registration_files_current(engine, old)
                    && registry::remove(engine, old).is_ok()
            })
            .cloned()
            .collect();
        Ok(ConnectedRuntime {
            engine_id: engine,
            runtime_id: runtime.clone(),
            display_name: known.candidate.display_name.clone(),
            mode: known.kind.clone(),
            checks: if attached {
                vec!["model-list".into()]
            } else {
                vec!["launch-command".into()]
            },
            version: version.clone(),
            replaced,
        })
    }
    .await;
    if result.is_err() {
        // Delete only this attempt's freshly allocated metadata, never engine files.
        let _ = registry::remove(engine, &runtime);
        let _ = fs::remove_file(&spec_path);
        let _ = fs::remove_file(&version_path);
        for entry in &attached_models {
            let _ = fs::remove_file(&entry.reference);
        }
        let _ = fs::remove_dir(&directory);
        let _ = fs::remove_dir(directory.parent().unwrap());
    }
    result
}

struct ChildGuard {
    child: crate::procutil::OwnedChild,
}
impl ChildGuard {
    fn spawn(command: &mut std::process::Command) -> Result<Self, crate::error::AppError> {
        #[cfg(unix)]
        let child = crate::procutil::OwnedChild::spawn_inherited_process_group(command);
        #[cfg(not(unix))]
        let child = crate::procutil::OwnedChild::spawn(command);
        child.map(|child| Self { child }).map_err(|e| {
            crate::error::AppError::new(
                crate::error::AppError::io_kind(&e),
                format!("cannot start discovered entry point: {e}"),
            )
        })
    }
    fn try_wait(&mut self) -> Result<Option<std::process::ExitStatus>, crate::error::AppError> {
        self.child
            .try_wait()
            .map_err(|e| crate::error::AppError::from_io(&e))
    }
    fn owns_listener(&self, port: u16) -> bool {
        crate::server::listener_owned_by_child(self.child.id(), port, self.child.process_handle())
    }
}

fn has_binding(value: &str, token: &str) -> bool {
    value == token
        || value
            .split_once('=')
            .is_some_and(|(flag, binding)| flag.starts_with('-') && binding == token)
}

fn expand(
    value: &str,
    model: &str,
    port: u16,
    alias: &str,
) -> Result<String, crate::error::AppError> {
    expand_with_port(value, model, &port.to_string(), alias)
}

fn expand_with_port(
    value: &str,
    model: &str,
    port: &str,
    alias: &str,
) -> Result<String, crate::error::AppError> {
    let model = crate::verbatim_path::strip_windows_verbatim_prefix_str(model);
    let binding = |token: &str| match token {
        "{model}" => Some(model.as_ref().to_owned()),
        "{port}" => Some(port.to_owned()),
        "{host}" => Some("127.0.0.1".into()),
        "{model_alias}" => Some(alias.into()),
        _ => None,
    };
    if let Some(expanded) = binding(value) {
        return Ok(expanded);
    }
    if let Some((flag, token)) = value.split_once('=') {
        if flag.starts_with('-') {
            if let Some(expanded) = binding(token) {
                return Ok(format!("{flag}={expanded}"));
            }
        }
    }
    Ok(value.into())
}
/// Readable served-model identifier for a managed connection: the library
/// display name (split GGUF shards already merged) without its file extension,
/// sanitized like the built-in engines' served names. `None` keeps the legacy
/// connection-scoped identifier when no usable model name remains.
fn readable_served_alias(display_name: &str) -> Option<String> {
    let cleaned = crate::model_names::strip_shard_suffix(display_name);
    let stem = match cleaned.rsplit_once('.') {
        Some((stem, extension))
            if extension.eq_ignore_ascii_case("gguf")
                || extension.eq_ignore_ascii_case("safetensors") =>
        {
            stem
        }
        _ => cleaned.as_str(),
    };
    let alias = super::launch::served_model_name(stem);
    // `model` is the sanitizer's degenerate fallback, not a real model name.
    if alias == "model" {
        None
    } else {
        Some(alias)
    }
}

async fn upstream(
    spec: &ConnectionSpec,
    model: &str,
    transport: Option<&OptionTransport>,
) -> Result<(String, String, Option<ChildGuard>), crate::error::AppError> {
    if model.is_empty() {
        return Err(crate::error::AppError::validation(
            "select a model to start with this engine",
        ));
    }
    match &spec.target {
        Target::Attached { base_url } => {
            let served = spec
                .attached_models()
                .into_iter()
                .find(|entry| {
                    crate::verbatim_path::same_verbatim_stripped_path(model, &entry.reference)
                })
                .ok_or_else(|| {
                    crate::error::AppError::validation(
                        "the selected model is not one this running server listed when it was connected",
                    )
                })?;
            Ok((base_url.clone(), served.model, None))
        }
        Target::Managed { launch, .. } => {
            let socket = std::net::TcpListener::bind(("127.0.0.1", 0))
                .map_err(|e| crate::error::AppError::from_io(&e))?;
            let port = socket
                .local_addr()
                .map_err(|e| crate::error::AppError::from_io(&e))?
                .port();
            drop(socket);
            // Any library model may be launched; it is served under its own
            // readable name (older connections keep theirs for their model).
            let alias = spec.managed_alias(model);
            let alias = alias.as_str();
            let aliased = launch
                .args
                .iter()
                .chain(launch.env.values())
                .any(|arg| has_binding(arg, "{model_alias}"));
            let program = crate::verbatim_path::strip_windows_verbatim_prefix_str(&launch.program);
            let mut command = crate::procutil::std_command(program.as_ref());
            command
                .args(transported_arguments(
                    launch, transport, model, port, alias,
                )?)
                .env_clear()
                .envs(crate::runtime::child_environment());
            for (name, value) in &launch.env {
                command.env(name, expand(value, model, port, alias)?);
            }
            if let Some(cwd) = &launch.working_directory {
                command.current_dir(
                    crate::verbatim_path::strip_windows_verbatim_prefix_str(cwd).as_ref(),
                );
            }
            command
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::inherit());
            // Keep the engine in the helper's group for outer-owner SIGKILL.
            // Normal guard drop walks only the engine's own descendant tree.
            let mut child = ChildGuard::spawn(&mut command)?;
            let url = format!("http://127.0.0.1:{port}/v1");
            let deadline = Instant::now() + Duration::from_secs(MANAGED_READY_SECS);
            loop {
                if let Some(status) = child.try_wait()? {
                    return Err(crate::error::AppError::unavailable(engine_exit_message(
                        status.code(),
                    )));
                }
                if let Ok(info) = probe::inspect_endpoint(&url, None).await {
                    if !child.owns_listener(port) {
                        return Err(crate::error::AppError::validation(
                            "model API listener does not belong to the started process",
                        ));
                    }
                    if info.models.len() != 1 {
                        return Err(crate::error::AppError::validation("automatic launch requires exactly one served model; its model identity is ambiguous"));
                    }
                    let clean_model =
                        crate::verbatim_path::strip_windows_verbatim_prefix_str(model);
                    let expected = if aliased { alias } else { clean_model.as_ref() };
                    if info.models[0].id != expected {
                        return Err(crate::error::AppError::validation("the model API did not confirm the selected launch identity; automatic connection remains unverified"));
                    }
                    return Ok((url, info.models[0].id.clone(), Some(child)));
                }
                if Instant::now() >= deadline {
                    return Err(crate::error::AppError::timeout(
                        "discovered entry point did not expose a verified model API in time",
                    ));
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        }
    }
}

/// Why the managed engine ended before serving.
fn engine_exit_message(code: Option<i32>) -> String {
    let status = code.map_or_else(
        || "a signal".into(),
        |code| format!("status {}", crate::procutil::exit_code_label(code)),
    );
    match code.and_then(crate::procutil::loader_failure) {
        Some(cause) => format!("discovered entry point exited with {status} before serving a model API: {cause}"),
        None => format!("discovered entry point exited with {status} before serving a model API; see the engine diagnostics"),
    }
}

/// The engine version recorded beside a managed connection, if any. It only
/// labels the connection; a missing or unreadable record leaves it unknown.
fn recorded_version(spec_path: &Path) -> Option<String> {
    let mut bytes = Vec::new();
    fs::File::open(spec_path.with_file_name(VERSION_FILE))
        .ok()?
        .take(4096)
        .read_to_end(&mut bytes)
        .ok()?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let version = super::runtime_auto_plan::display_version(value.get("version")?.as_str()?)?;
    (version != UNKNOWN_VERSION).then_some(version)
}

/// The engine version of an automatic connection's probe, when one was
/// recorded, for display beside the connection.
pub(crate) fn known_version(probe_version: &str) -> Option<&str> {
    (probe_version != UNKNOWN_VERSION && !probe_version.is_empty()).then_some(probe_version)
}

pub fn is_internal(args: &[String]) -> bool {
    args.first().is_some_and(|arg| arg == INTERNAL)
}
pub async fn run_internal(args: &[String]) -> Result<(), crate::error::AppError> {
    if !is_internal(args) || args.len() < 4 {
        return Err(crate::error::AppError::validation(
            "invalid internal automatic connection command",
        ));
    }
    let header = match args[1].as_str() {
        "probe" => 4,
        "serve" => 5,
        _ => {
            return Err(crate::error::AppError::validation(
                "unknown internal connection operation",
            ))
        }
    };
    if args.len() < header {
        return Err(crate::error::AppError::validation(
            "invalid internal automatic connection header",
        ));
    }
    let assigned_port = if header == 5 {
        Some(
            args[4]
                .parse::<u16>()
                .map_err(|_| crate::error::AppError::validation("invalid assigned port"))?,
        )
    } else {
        None
    };
    let transport = match &args[header..] {
        [] => None,
        [separator, tag, payload] if separator == "--" && tag == ARGV_HEADER => Some(
            serde_json::from_str::<OptionTransport>(payload).map_err(|_| {
                crate::error::AppError::validation("invalid automatic option transport")
            })?,
        ),
        _ => {
            return Err(crate::error::AppError::validation(
                "invalid automatic option transport header",
            ))
        }
    };
    if transport
        .as_ref()
        .is_some_and(|transport| transport.version != 1)
    {
        return Err(crate::error::AppError::validation(
            "unsupported automatic option transport version",
        ));
    }
    let spec_path = decoded_spec_path(&args[2])?;
    let spec = read_spec(&spec_path)?;
    let version = recorded_version(&spec_path).unwrap_or_else(|| UNKNOWN_VERSION.into());
    if matches!(spec.target, Target::Attached { .. }) && transport.is_some() {
        return Err(crate::error::AppError::validation(
            "attached services do not accept launch arguments",
        ));
    }
    let model = &args[3];
    if args[1] == "probe" && model.is_empty() {
        let result = registry::ProbeResult {
            public_engine: None,
            compute_ownership: Some(spec.compute_ownership()),
            model_format: Some(super::artifacts::ArtifactFormat::Unknown),
            schema_version: 1,
            engine_id: spec.engine_id,
            runtime_id: spec.runtime_id,
            version: version.clone(),
            accelerator: "unverified".into(),
            model: String::new(),
            model_supported: false,
            served_model: "unselected".into(),
            capabilities: registry::Capabilities {
                tasks: vec![],
                modalities: super::artifacts::Modalities::default(),
                chat: false,
                tools: false,
                stream_usage_supported: None,
            },
        };
        println!(
            "{}",
            serde_json::to_string(&result).map_err(|e| e.to_string())?
        );
        return Ok(());
    }
    let (url, upstream_model, mut child) = upstream(&spec, model, transport.as_ref()).await?;
    probe::verify(probe::ProbeRequest {
        base_url: url.clone(),
        model: upstream_model.clone(),
        api_key: None,
    })
    .await?;
    if args[1] == "probe" {
        let result = registry::ProbeResult {
            public_engine: None,
            compute_ownership: Some(spec.compute_ownership()),
            model_format: Some(super::artifacts::ArtifactFormat::Unknown),
            schema_version: 1,
            engine_id: spec.engine_id,
            runtime_id: spec.runtime_id,
            version,
            accelerator: "unverified".into(),
            model: model.clone(),
            model_supported: true,
            served_model: upstream_model,
            capabilities: registry::Capabilities {
                tasks: vec!["generate".into()],
                modalities: super::artifacts::Modalities {
                    text: true,
                    image: false,
                    audio: false,
                    video: false,
                },
                chat: true,
                tools: true,
                // Core API verification proves no request control.
                stream_usage_supported: None,
            },
        };
        println!(
            "{}",
            serde_json::to_string(&result).map_err(|e| e.to_string())?
        );
        return Ok(());
    }
    let port =
        assigned_port.ok_or_else(|| crate::error::AppError::validation("missing assigned port"))?;
    // The existing headless CLI uses a private loopback listener without a
    // credential. GUI launches supply their nonempty app-owned key.
    let key = std::env::var(KEY_ENV).unwrap_or_default();
    let serving = super::runtime_auto_proxy::run(super::runtime_auto_proxy::ProxyConfig {
        upstream_base: url,
        model: upstream_model,
        port,
        api_key: key,
        upstream_api_key: None,
    });
    tokio::pin!(serving);
    loop {
        tokio::select! { result=&mut serving=>return result.map_err(Into::into), _=tokio::time::sleep(Duration::from_millis(200))=>{
            if let Some(child)=child.as_mut() {if child.try_wait()?.is_some() {return Err(crate::error::AppError::unavailable("connected engine exited"));}}
        }}
    }
}

#[cfg(test)]
#[path = "runtime_auto_tests.rs"]
mod tests;
