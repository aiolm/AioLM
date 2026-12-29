//! Registered runtimes as inventory: availability, runtime instances, catalog
//! entries, engine info and registered models.

use super::command::launch_fingerprint;
use super::register::fingerprint;
use super::store::{
    cached_probe, check_inventory_files, read_registration, registrations, Registration,
};
use super::types::{ProbeResult, RuntimeManifest};
use super::validation::saved_option_issues;
use crate::config::AppConfig;
use crate::error::AppError;
use crate::providers::artifacts::Modalities;
use crate::providers::protocol::{ComputeOwnership, EngineInfo, ServingMetadata};
use crate::providers::{
    artifacts, execution, provider_of, runtime_auto, Availability, ProviderId, RuntimeInstance,
};
use serde_json::{Map, Value};
use std::fs;
use std::path::Path;

pub fn availability(engine: ProviderId, os: &str, arch: &str) -> Availability {
    availability_in_inventory(&registrations(), engine, os, arch)
}

fn availability_in_inventory(
    inventory: &[Registration],
    engine: ProviderId,
    os: &str,
    arch: &str,
) -> Availability {
    let supported = inventory.iter().any(|r| {
        r.manifest.engine_id == engine
            && r.manifest
                .platforms
                .iter()
                .any(|p| p.os == os && p.arch == arch)
    });
    Availability {
        supported,
        reason: (!supported).then_some("external-runtime-unavailable"),
        detail: if supported {
            String::new()
        } else {
            "Register this external engine for the current OS/architecture before running it. Saved selections remain preserved.".into()
        },
    }
}
pub fn runtime_instances() -> Vec<RuntimeInstance> {
    registrations()
        .into_iter()
        .map(|r| {
            let mut problems = Vec::new();
            if let Err(e) = check_inventory_files(&r) {
                problems.push(e.message);
            }
            if let Some(e) = r.error {
                problems.push(e);
            }
            if !r
                .manifest
                .platforms
                .iter()
                .any(|p| p.os == std::env::consts::OS && p.arch == std::env::consts::ARCH)
            {
                problems.push("unsupported OS/architecture".into());
            }
            let presentation = runtime_auto::connection_presentation(&r.manifest);
            RuntimeInstance {
                provider: r.manifest.engine_id,
                id: r.manifest.runtime_id,
                engine: "external",
                server: "openai-v1",
                version: r.probe.as_ref().map(|p| p.version.clone()),
                variant: None,
                plugin_version: None,
                // A recorded engine version tells versions of one engine apart,
                // even when a reinstall reused the same program path.
                connection_label: presentation.as_ref().map(|(label, _)| {
                    match r
                        .probe
                        .as_ref()
                        .and_then(|p| runtime_auto::known_version(&p.version))
                    {
                        Some(version) if label.is_empty() => version.into(),
                        Some(version) => format!("{version} · {label}"),
                        None => label.clone(),
                    }
                }),
                accelerator: r
                    .probe
                    .as_ref()
                    .map(|p| p.accelerator.clone())
                    .unwrap_or_default(),
                installation: "external",
                location: presentation.map_or(r.manifest.launch.program, |(_, location)| location),
                available: problems.is_empty() && r.probe.is_some(),
                problems,
                backend: None,
                build: None,
                server_flags: None,
            }
        })
        .collect()
}
pub fn catalog() -> Vec<Value> {
    let benchmark = format!(
        "openai-chat-serving@{}",
        crate::performance_bench::METHOD_VERSION
    );
    let inventory = registrations();
    let mut seen = std::collections::BTreeSet::new();
    inventory.iter().filter(|r| seen.insert(r.manifest.engine_id)).map(|r| {
        // All adapters expose the common benchmark; model-specific chat
        // support and configuration are checked by read-only admission.
        serde_json::json!({"id":r.manifest.engine_id,"engine":r.manifest.display_name,"server":"openai-v1","availability":availability_in_inventory(&inventory, r.manifest.engine_id, std::env::consts::OS, std::env::consts::ARCH),"options":r.manifest.options,"managed_version":null,"kind":"external-process","capabilities":{"benchmark":benchmark,"portable":"unsupported"}})
    }).collect()
}
/// Probe identity (including explicit nulls) and ownership (including unknown)
/// are authoritative. Supported formats never identify the selected weights.
pub fn serving_metadata(manifest: &RuntimeManifest, probe: &ProbeResult) -> ServingMetadata {
    ServingMetadata::from_observations(
        probe
            .public_engine
            .as_ref()
            .or(manifest.public_engine.as_ref())
            .cloned()
            .unwrap_or_default(),
        probe
            .model_format
            .unwrap_or(artifacts::ArtifactFormat::Unknown),
        probe
            .compute_ownership
            .or(manifest.compute_ownership)
            .unwrap_or(ComputeOwnership::Unknown),
    )
}

pub fn info(cfg: &AppConfig) -> Result<EngineInfo, AppError> {
    let r = read_registration(provider_of(cfg), &cfg.active_runtime)?;
    // Generated helpers follow the app build; engine-side artifacts stay pinned.
    // This read-only path must agree with inventory before launch refreshes them.
    check_inventory_files(&r)?;
    let (p, model_fingerprint) = match cached_probe(&r, cfg)? {
        Some(cached) => (cached.result?, cached.fingerprint),
        None => {
            if let Some(error) = &r.error {
                return Err(AppError::internal(error.clone()));
            }
            // Automatic helpers verify these settings on the actual serving
            // process before readiness. This metadata is prior model evidence,
            // not a claim that changed launch options have already run.
            if !runtime_auto::is_owned_manifest(&r.manifest)
                && r.launch_fingerprint != launch_fingerprint(&r.manifest, cfg)
            {
                return Err(
                    AppError::validation("selected model requires a fresh adapter probe")
                        .with_code("connection_verification_failed"),
                );
            }
            (
                r.probe.clone().ok_or_else(|| {
                    AppError::unavailable("probe this runtime before running it")
                        .with_code("connection_verification_failed")
                })?,
                r.model_fingerprint.clone(),
            )
        }
    };
    if !p.model_supported {
        return Err(AppError::validation(
            "The selected model is unsupported by this registered runtime.",
        )
        .with_code("model_incompatible"));
    }
    if !crate::verbatim_path::same_verbatim_stripped_path(&p.model, &cfg.active_model)
        || model_fingerprint != fingerprint(&cfg.active_model)
    {
        return Err(
            AppError::validation("selected model requires a successful adapter probe")
                .with_code("connection_verification_failed"),
        );
    }
    // Validate every saved option without copying launch values that the
    // returned engine metadata does not own.
    let empty = Map::new();
    let values = cfg
        .provider_options
        .get(&cfg.active_provider)
        .unwrap_or(&empty);
    let issues = saved_option_issues(cfg, &r.manifest, values);
    if !issues.is_empty() {
        return Err(AppError::validation(
            issues
                .iter()
                .map(|i| i.message.as_str())
                .collect::<Vec<_>>()
                .join("; "),
        )
        .with_code("configuration_invalid"));
    }
    let embedding = p.capabilities.tasks.iter().any(|t| t == "embed");
    let upstream = p.served_model.clone();
    let tools = p.capabilities.tools || runtime_auto::is_owned_manifest(&r.manifest);
    Ok(EngineInfo {
        provider: p.engine_id,
        runtime_id: p.runtime_id.clone(),
        runtime_variant: "external-process".into(),
        speech_model_type: None,
        serving_metadata: Some(serving_metadata(&r.manifest, &p)),
        stream_usage_supported: p.capabilities.stream_usage_supported,
        upstream_model: upstream.clone(),
        modalities: with_launched_projector(p.capabilities.modalities, &r, cfg),
        tasks: p.capabilities.tasks,
        chat_supported: Some(p.capabilities.chat),
        request_option_keys: r
            .manifest
            .options
            .iter()
            .filter(|s| s.target == "request")
            .map(|s| s.key.clone())
            .collect(),
        request_fields: values
            .iter()
            .filter(|(key, _)| {
                r.manifest
                    .options
                    .iter()
                    .any(|s| s.key == key.as_str() && s.target == "request")
            })
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect(),
        request_lora: None,
        embedding_model: embedding.then_some(upstream),
        embedding_namespace: embedding.then(|| {
            format!(
                "{}:{}:{}:{}:{}:{}",
                p.engine_id.as_str(),
                p.runtime_id,
                p.version,
                r.executable_sha256,
                model_fingerprint,
                launch_fingerprint(&r.manifest, cfg)
            )
        }),
        tools_auto: tools,
        tool_parser: tools,
    })
}

/// The automatic helper's model probe checks text chat only, so it reports no
/// image input. A projector given to the managed engine through llama.cpp's
/// `-mm`/`--mmproj` adds the inputs its own GGUF header declares, the same
/// evidence the built-in llama.cpp runtime uses. Without a readable projector
/// the probed inputs stand unchanged.
fn with_launched_projector(
    mut modalities: Modalities,
    registration: &Registration,
    cfg: &AppConfig,
) -> Modalities {
    let Ok(Some(argv)) =
        runtime_auto::engine_command_record(&super::root(), cfg, &registration.manifest)
    else {
        return modalities;
    };
    let Some(path) = launched_projector(argv.get(1..).unwrap_or_default()) else {
        return modalities;
    };
    let Ok(projector) = execution::inspect(Path::new(path)) else {
        return modalities;
    };
    if projector.role != artifacts::ArtifactRole::Projector {
        return modalities;
    }
    modalities.image |= projector.modalities.image;
    modalities.audio |= projector.modalities.audio;
    modalities
}

/// The projector path in an engine command line. llama.cpp keeps the last
/// value of a repeated option.
fn launched_projector(args: &[String]) -> Option<&str> {
    let mut projector = None;
    for (index, argument) in args.iter().enumerate() {
        if let Some(value) = argument
            .strip_prefix("--mmproj=")
            .or_else(|| argument.strip_prefix("-mm="))
        {
            projector = Some(value);
        } else if argument == "--mmproj" || argument == "-mm" {
            projector = args.get(index + 1).map(String::as_str);
        }
    }
    projector.filter(|value| !value.trim().is_empty())
}

pub fn registered_models() -> Vec<artifacts::ModelArtifact> {
    model_bindings(registrations().into_iter().map(|r| r.manifest), None)
}

pub fn registered_models_for(engine: ProviderId, runtime: &str) -> Vec<artifacts::ModelArtifact> {
    model_bindings(
        registrations().into_iter().map(|r| r.manifest),
        Some((engine, runtime)),
    )
}

/// Every registered manifest, ordered by engine and runtime ID.
pub fn registered_manifests() -> Vec<RuntimeManifest> {
    registrations().into_iter().map(|r| r.manifest).collect()
}

/// Whether a registration's engine-side files are still the ones it was
/// registered from. A reinstall in place changes them, which leaves the
/// registration unusable until it is replaced.
pub fn registration_files_current(engine: ProviderId, runtime: &str) -> bool {
    read_registration(engine, runtime).is_ok_and(|r| check_inventory_files(&r).is_ok())
}

pub fn registered_provider_ids() -> Vec<ProviderId> {
    registrations()
        .into_iter()
        .map(|r| r.manifest.engine_id)
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect()
}

pub(super) fn model_bindings(
    manifests: impl IntoIterator<Item = RuntimeManifest>,
    selection: Option<(ProviderId, &str)>,
) -> Vec<artifacts::ModelArtifact> {
    let mut models = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    for manifest in manifests {
        if selection.is_some_and(|(engine, runtime)| {
            manifest.engine_id != engine || manifest.runtime_id != runtime
        }) {
            continue;
        }
        for model in manifest.models {
            if !seen.insert(model.path.clone()) {
                continue;
            }
            let path = Path::new(&model.path);
            if let Ok(mut artifact) = execution::inspect(path) {
                if artifact.format != artifacts::ArtifactFormat::Unknown {
                    artifact.name = crate::model_names::strip_shard_suffix(&model.name);
                    models.push(artifact);
                    continue;
                }
            }
            let metadata = fs::metadata(path).ok();
            models.push(artifacts::ModelArtifact { path:model.path, name:crate::model_names::strip_shard_suffix(&model.name), format:artifacts::ArtifactFormat::Unknown, role:artifacts::ArtifactRole::Model, size_bytes:0, file_count:usize::from(metadata.is_some()), architectures:vec![], model_type:None, quantization:None, has_tokenizer:false, has_processor:false, has_chat_template:false, modalities:Modalities::default(), missing:if metadata.is_some() { vec![] } else { vec!["registered model binding is missing".into()] }, incomplete:false, revision:None, repository:None, selected_file:None, selected_weight_files:None, ownership:"external", notes:vec!["Opaque adapter model binding; weight size is unknown. Loader/tasks/inputs are checked by the model-specific probe.".into()] });
        }
    }
    models
}

#[cfg(test)]
mod projector_tests {
    use super::launched_projector;

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn launched_projector_reads_every_spelling_and_keeps_the_last_value() {
        assert_eq!(
            launched_projector(&args(&["--model", "m.gguf", "--mmproj", "a.gguf"])),
            Some("a.gguf")
        );
        assert_eq!(
            launched_projector(&args(&["-mm", "b.gguf"])),
            Some("b.gguf")
        );
        assert_eq!(
            launched_projector(&args(&["--mmproj=c.gguf", "-mm=d.gguf"])),
            Some("d.gguf")
        );
        assert_eq!(launched_projector(&args(&["--model", "m.gguf"])), None);
        assert_eq!(launched_projector(&args(&["--mmproj", " "])), None);
        assert_eq!(launched_projector(&args(&["--mmproj"])), None);
        assert_eq!(launched_projector(&args(&["--mmproj-offload"])), None);
    }
}
