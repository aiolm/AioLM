//! Command handlers and the dispatcher that runs a parsed `CliCommand`.

use super::args::{parse_command, CliCommand};
use super::configure::{config_set_value, config_value, redact_config};
use super::lifecycle::{
    server_start, server_start_unlocked, server_status, server_stop, server_stop_unlocked,
};
use super::logs::read_bounded_log;
use super::output::help_value;
use super::process::state_process_is_managed;
use super::state::{
    acquire_claims_lock, acquire_lifecycle_lock, acquire_runtime_lock, log_path, read_intent,
    read_state, state_path, HeadlessFileBindings,
};
use aiolm_lib::{
    backends, config, deletable_model_path, delete_owned_model_file, delete_owned_snapshot,
    hardware, runtime, server,
};
use serde_json::{json, Value};
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// What a managed headless server, running or starting, holds: the files its
/// launch named and the runtime it runs from, as `(engine, runtime id)`;
/// `None` when its record does not say, so it may use any runtime.
pub(super) struct HeadlessUse {
    pub(super) model: String,
    pub(super) bindings: Option<HeadlessFileBindings>,
    pub(super) runtime: Option<(String, String)>,
}

impl HeadlessUse {
    /// Whether this server reads the runtime `runtime` of `engine`. Runtime
    /// directories are matched without regard to case, as the app does.
    pub(super) fn uses_runtime(&self, engine: &str, runtime: Option<&str>) -> bool {
        self.runtime
            .as_ref()
            .is_none_or(|(used_engine, used_runtime)| {
                used_engine.eq_ignore_ascii_case(engine)
                    && runtime.is_none_or(|runtime| used_runtime.eq_ignore_ascii_case(runtime))
            })
    }

    /// Whether this server reads anything inside the canonical snapshot
    /// `directory`. `Err` when its record predates the option paths that
    /// decide it.
    pub(super) fn uses_snapshot(&self, directory: &Path) -> Result<bool, String> {
        let Some(bindings) = &self.bindings else {
            return Err(OLD_LAUNCH_RECORD.into());
        };
        let Some(option_paths) = &bindings.option_paths else {
            return Err(OLD_LAUNCH_RECORD.into());
        };
        let inside = |path: &Path| {
            path.starts_with(directory)
                || fs::canonicalize(path).is_ok_and(|path| path.starts_with(directory))
        };
        Ok(inside(&bindings.model(&self.model))
            || bindings.model_target.as_deref().is_some_and(inside)
            || bindings
                .auxiliary
                .iter()
                .chain(option_paths)
                .any(|path| inside(Path::new(path))))
    }
}

const OLD_LAUNCH_RECORD: &str = "stop and start the headless server once before deleting files: this older launch did not record its configured file references";

/// The running server, from the state file, and a start in progress, from its
/// record. Callers hold the claims lock, so neither changes meanwhile.
fn headless_uses() -> Result<Vec<HeadlessUse>, String> {
    let mut uses = Vec::new();
    if let Some(state) = read_state()?.filter(state_process_is_managed) {
        let runtime = state.engine.as_ref().and_then(|engine| {
            Some((
                engine.get("provider")?.as_str()?.to_owned(),
                engine.get("runtime_id")?.as_str()?.to_owned(),
            ))
        });
        uses.push(HeadlessUse {
            model: state.model,
            bindings: state.file_bindings,
            runtime,
        });
    }
    if let Some(intent) = read_intent()? {
        uses.push(HeadlessUse {
            model: intent.model,
            bindings: Some(intent.file_bindings),
            runtime: Some((intent.provider, intent.runtime_id)),
        });
    }
    Ok(uses)
}

fn runtime_select_value(backend: &str, build: &str) -> Result<Value, String> {
    let provider = aiolm_lib::providers::ProviderId::parse(backend)
        .filter(|provider| *provider != aiolm_lib::providers::ProviderId::Llama);
    if provider.is_none() {
        runtime::validate_runtime_identifiers(backend, build)?;
    }
    // The selection describes the next launch; a running headless server
    // keeps its own. Runtime commands stay exclusive with each other.
    let _runtime_lock = acquire_runtime_lock()?;
    let config_lock = config::concurrent::lock(config::concurrent::CLI_WAIT)?;
    let mut cfg = config::load_result_locked(&config_lock)?;
    // First-time selection must validate and save both fields as one change.
    if let Some(provider) = provider {
        cfg.active_provider = provider.as_str().into();
        cfg.active_runtime = build.into();
        if provider.is_custom() {
            aiolm_lib::providers::registry::manifest(provider, build)?;
        } else {
            aiolm_lib::providers::selected_python_runtime(&cfg)?;
        }
    } else {
        cfg.active_provider = "llama.cpp".into();
        cfg.active_runtime.clear();
        cfg.active_backend = backend.into();
        cfg.active_build = build.into();
    }
    cfg.normalize();
    cfg.validate()?;
    let saved = config::save(&cfg)?;
    Ok(json!({
        "ok": true,
        "config": redact_config(&saved)?,
    }))
}

fn delete_model_value(path: &str) -> Result<Value, String> {
    // Held through the removal, so a headless start cannot begin using the
    // file in between, and a start already recorded is checked below.
    let _claims = acquire_claims_lock()?;
    // Held through the removal, so the app cannot select the model in between.
    let config_lock = config::concurrent::lock(config::concurrent::CLI_WAIT)?;
    let cfg = config::load_result_locked(&config_lock)?;
    let root = Path::new(&cfg.models_dir);
    let requested = Path::new(path);
    let candidate = if requested.is_absolute() {
        requested.to_path_buf()
    } else {
        root.join(requested)
    };
    let uses = headless_uses()?;
    if candidate.is_dir() {
        // The server's model, draft, embedding and LoRA bindings were fixed
        // when it started and may differ from the saved configuration now, so
        // its own record decides; a snapshot it does not read is deletable.
        let directory = fs::canonicalize(&candidate)
            .map_err(|error| format!("cannot resolve snapshot path: {error}"))?;
        for used in &uses {
            if used.uses_snapshot(&directory)? {
                return Err(
                    "stop the headless server before deleting a snapshot it is using".into(),
                );
            }
        }
        let deleted = delete_owned_snapshot(&cfg, &candidate)?;
        let preserved = deleted.exists();
        return Ok(
            json!({"ok":true,"deleted":deleted,"kind":"snapshot","unlisted_files_preserved":preserved,"models_dir":root}),
        );
    }
    let safe = deletable_model_path(
        root,
        &candidate,
        &cfg.active_model,
        &cfg.mmproj,
        &cfg.spec_draft_model,
    )?;
    for used in &uses {
        let Some(bindings) = used.bindings.as_ref() else {
            // Preserve the primary/shard guard for legacy records before refusing unknown files.
            deletable_model_path(root, &safe, &used.model, "", "")?;
            return Err(OLD_LAUNCH_RECORD.into());
        };
        if !bindings.working_directory.is_absolute()
            || bindings
                .model_target
                .as_ref()
                .is_some_and(|path| !path.is_absolute())
            || bindings
                .auxiliary
                .iter()
                .any(|path| !Path::new(path).is_absolute())
        {
            return Err("stop the headless server before deleting files: select absolute paths and restart to replace invalid launch references".into());
        }
        let model = bindings.model(&used.model);
        if !model.is_absolute() {
            return Err("stop the headless server before deleting files: select absolute paths and restart to replace unresolved launch references".into());
        }
        let model = model
            .to_str()
            .ok_or("cannot resolve the recorded model path")?;
        deletable_model_path(root, &safe, model, "", "")?;
        if let Some(target) = &bindings.model_target {
            let target = target
                .to_str()
                .ok_or("cannot resolve the recorded model target")?;
            deletable_model_path(root, &safe, target, "", "")?;
        }
        for binding in bindings
            .auxiliary
            .iter()
            .chain(bindings.option_paths.iter().flatten())
        {
            deletable_model_path(root, &safe, binding, "", "")?;
        }
    }
    if cfg.lora_adapters.iter().any(|adapter| {
        adapter.enabled
            && fs::canonicalize(&adapter.path)
                .ok()
                .is_some_and(|adapter_path| adapter_path == safe)
    }) {
        return Err("select another configuration before deleting an enabled LoRA adapter".into());
    }
    delete_owned_model_file(&safe)?;
    Ok(json!({"ok":true,"deleted":safe,"models_dir":root}))
}

async fn runtime_probe_value(backend: &str, build: &str) -> Result<Value, String> {
    if let Some(provider) =
        aiolm_lib::providers::ProviderId::parse(backend).filter(|p| p.is_custom())
    {
        let _lock = acquire_runtime_lock()?;
        let mut cfg = config::load_result()?;
        cfg.active_provider = provider.as_str().into();
        cfg.active_runtime = build.into();
        aiolm_lib::providers::registry::refresh(&cfg, None).await?;
        return serde_json::to_value(aiolm_lib::providers::execution::info(&cfg)?)
            .map_err(|e| e.to_string());
    }
    if let Some(provider) =
        aiolm_lib::providers::ProviderId::parse(backend).filter(|provider| provider.is_python())
    {
        return serde_json::to_value(
            aiolm_lib::providers::python_env::reprobe(provider, build).await?,
        )
        .map_err(|error| error.to_string());
    }
    let capabilities = runtime::probe(backend, build).await?;
    serde_json::to_value(capabilities)
        .map_err(|error| format!("cannot serialize runtime probe: {error}"))
}

fn server_logs_value(lines: usize) -> Result<Value, String> {
    let path = log_path();
    let content = match read_bounded_log(&path) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => {
            return Err(format!(
                "cannot read headless log {}: {error}",
                path.display()
            ))
        }
    };
    let mut selected = content
        .lines()
        .rev()
        .take(lines)
        .map(str::to_owned)
        .collect::<Vec<_>>();
    selected.reverse();
    let count = selected.len();
    Ok(json!({"log_path":path,"lines":selected,"count":count}))
}

fn models_value() -> Result<Value, String> {
    let cfg = config::load_result()?;
    let catalog = aiolm_lib::scan_model_catalog(
        &cfg.models_dir,
        &std::sync::atomic::AtomicBool::new(false),
        Some((
            aiolm_lib::providers::provider_of(&cfg),
            aiolm_lib::providers::runtime_id_of(&cfg),
        )),
    )?;
    Ok(
        json!({ "models": catalog.models.into_iter().map(|model| json!({ "name":model.artifact.name, "path":model.artifact.path, "size_mb":model.artifact.size_bytes as f64 / 1048576.0,
        "is_vision":model.artifact.role == aiolm_lib::providers::artifacts::ArtifactRole::Projector, "artifact":model.artifact, "compatibility":model.compatibility, "shards":model.shards })).collect::<Vec<_>>(), "truncated":catalog.truncated }),
    )
}

fn device_value() -> Result<Value, String> {
    let profile = hardware::detect();
    let mut recommended = backends::recommend(&profile);
    aiolm_lib::runtime::annotate_backend_prerequisites(&mut recommended);
    serde_json::to_value(serde_json::json!({ "profile": profile, "backends": recommended }))
        .map_err(|error| format!("cannot serialize device profile: {error}"))
}

fn runtimes_value() -> Result<Value, String> {
    serde_json::to_value(aiolm_lib::providers::list_runtime_instances())
        .map_err(|error| format!("cannot serialize runtime list: {error}"))
}

async fn doctor_value() -> Value {
    use aiolm_lib::providers::{provider_of, runtime_id_of, ProviderId};
    let cfg = config::load_result().ok();
    let provider = cfg.as_ref().map(provider_of);
    let runtime = match &cfg {
        Some(cfg) => Some(
            match aiolm_lib::providers::adapter::refresh(cfg, None).await {
                Ok(_) => server::server_bin(cfg),
                Err(error) => Err(error.to_string()),
            },
        ),
        None => None,
    };
    let runtimes = aiolm_lib::providers::list_runtime_instances();
    let mut ids = ProviderId::ALL.to_vec();
    ids.extend(runtimes.iter().map(|runtime| runtime.provider));
    ids.sort();
    ids.dedup();
    let counts = ids
        .into_iter()
        .map(|provider| {
            let count = runtimes
                .iter()
                .filter(|runtime| runtime.provider == provider)
                .count();
            (provider.as_str().to_owned(), json!(count))
        })
        .collect::<serde_json::Map<_, _>>();
    json!({
        "config_loaded": cfg.is_some(),
        "provider": provider,
        "server": provider.map(ProviderId::server),
        "runtime": cfg.as_ref().map(runtime_id_of),
        "server_executable": runtime.as_ref().and_then(|value| value.as_ref().ok()),
        "runtime_ready": runtime.as_ref().is_some_and(Result::is_ok),
        "readiness_source": if provider.is_some_and(ProviderId::is_custom) { "live-adapter-model-probe" } else if provider.is_some_and(ProviderId::is_python) { "live-python-probe" } else { "executable-presence" },
        "runtime_problem": runtime.and_then(Result::err),
        "runtime_count": runtimes.len(),
        "runtime_counts": counts,
        "state_file": state_path(),
        "credentials": "not persisted or emitted by this CLI",
    })
}

pub(super) async fn run(args: &[String]) -> Result<Value, String> {
    match parse_command(args)? {
        CliCommand::Help => Ok(help_value()),
        CliCommand::ConfigGet => config_value(),
        CliCommand::ConfigSet { key, value } => config_set_value(&key, &value),
        CliCommand::ModelsList => models_value(),
        CliCommand::ModelsDelete { path } => delete_model_value(&path),
        CliCommand::RuntimesList => runtimes_value(),
        CliCommand::RuntimeDiscover { folder } => {
            // Discovery only reads, so it needs no lock.
            let cancel = aiolm_lib::providers::runtime_auto::cancellation();
            cancel.store(false, Ordering::Release);
            let discover =
                aiolm_lib::providers::runtime_auto::discover(folder.as_deref().map(Path::new));
            let report = run_interruptible(discover, tokio::signal::ctrl_c(), &cancel).await?;
            Ok(
                json!({"candidates": report.candidates.into_iter().map(|candidate| json!({
                "id": candidate.id, "display_name": candidate.display_name, "source": candidate.source,
                "entrypoint_kind": candidate.entrypoint_kind, "endpoints": candidate.endpoints, "state": candidate.state,
            })).collect::<Vec<_>>(), "warnings": report.warnings, "truncated": report.truncated}),
            )
        }
        CliCommand::RuntimeConnect {
            candidate,
            folder,
            command,
            engine,
            replace,
        } => {
            let engine = engine
                .map(|id| {
                    aiolm_lib::providers::ProviderId::parse(&id)
                        .filter(|id| id.is_custom())
                        .ok_or_else(|| format!("unknown connected engine: {id}"))
                })
                .transpose()?;
            let _lock = acquire_runtime_lock()?;
            let cancel = aiolm_lib::providers::runtime_auto::cancellation();
            cancel.store(false, Ordering::Release);
            let work = async {
                use aiolm_lib::providers::runtime_auto;
                let report = runtime_auto::discover(folder.as_deref().map(Path::new)).await?;
                let candidate = report
                    .candidates
                    .into_iter()
                    .find(|value| value.id == candidate)
                    .ok_or(
                        "the candidate changed or is unavailable; discover the installation again",
                    )?;
                let prepared =
                    runtime_auto::inspect(&candidate, (!command.is_empty()).then_some(command))
                        .await?;
                if prepared.kind == "choose_command" {
                    let choices = prepared
                        .commands
                        .iter()
                        .map(|choice| {
                            let words = choice
                                .path
                                .iter()
                                .map(|word| format!("--command {word}"))
                                .collect::<Vec<_>>()
                                .join(" ");
                            format!("{words} ({})", choice.summary)
                        })
                        .collect::<Vec<_>>()
                        .join("; ");
                    return Err(format!(
                        "this program documents several commands that can serve a model; repeat with one of: {choices}"
                    ));
                }
                // Connecting adds a runtime no model uses. Replacing removes
                // versions of `engine` in place, so only a headless server on
                // that engine holds it back, and no start may begin meanwhile.
                let _claims = match engine.filter(|_| replace) {
                    Some(engine) => {
                        let claims = acquire_claims_lock()?;
                        if headless_uses()?
                            .iter()
                            .any(|used| used.uses_runtime(engine.as_str(), None))
                        {
                            return Err("stop the headless server using this engine before replacing its runtime".to_string());
                        }
                        Some(claims)
                    }
                    None => None,
                };
                runtime_auto::connect(&prepared, engine, replace, cancel.clone())
                    .await
                    .map_err(Into::into)
            };
            let connected = run_interruptible(work, tokio::signal::ctrl_c(), &cancel).await?;
            // The replaced versions are gone; settings that named them use
            // the new version of the same engine.
            if !connected.replaced.is_empty() {
                let config_lock = config::concurrent::lock(config::concurrent::CLI_WAIT)?;
                let mut cfg = config::load_result_locked(&config_lock)?;
                let mut changed = false;
                for old in &connected.replaced {
                    changed |= config::profiles::replace_provider_runtime(
                        &mut cfg,
                        connected.engine_id,
                        old,
                        &connected.runtime_id,
                    );
                }
                if changed {
                    config::save(&cfg)?;
                }
            }
            serde_json::to_value(connected).map_err(|error| error.to_string())
        }
        CliCommand::DeviceProfile => device_value(),
        CliCommand::RuntimeProbe { backend, build } => runtime_probe_value(&backend, &build).await,
        CliCommand::RuntimeSelect { backend, build } => runtime_select_value(&backend, &build),
        CliCommand::RuntimeAdapterRegister { manifest } => {
            // Registration refuses to replace an existing runtime ID, so it
            // never touches a runtime the headless server uses.
            let _lock = acquire_runtime_lock()?;
            let cancel = Arc::new(AtomicBool::new(false));
            let register = aiolm_lib::providers::registry::register(
                Path::new(&manifest),
                Some(cancel.clone()),
            );
            let registered = run_interruptible(register, tokio::signal::ctrl_c(), &cancel).await?;
            Ok(
                json!({"engine_id":registered.engine_id,"runtime_id":registered.runtime_id,"display_name":registered.display_name}),
            )
        }
        CliCommand::RuntimeRegister { provider, python } => {
            let provider = aiolm_lib::providers::ProviderId::parse(&provider)
                .filter(|provider| provider.is_python())
                .ok_or("select vllm or mlx-vlm")?;
            let _lock = acquire_runtime_lock()?;
            serde_json::to_value(
                aiolm_lib::providers::python_env::register_external(provider, Path::new(&python))
                    .await?,
            )
            .map_err(|error| error.to_string())
        }
        CliCommand::RuntimeInstall { provider, python } => {
            let provider = aiolm_lib::providers::ProviderId::parse(&provider)
                .filter(|provider| provider.is_python())
                .ok_or("select vllm or mlx-vlm")?;
            let _lock = acquire_runtime_lock()?;
            let cancel = Arc::new(AtomicBool::new(false));
            let install = aiolm_lib::providers::python_env::install_managed(
                provider,
                python.map(PathBuf::from),
                None,
                cancel.clone(),
                |progress| eprintln!("{}", progress.line),
            );
            serde_json::to_value(
                run_interruptible(install, tokio::signal::ctrl_c(), &cancel).await?,
            )
            .map_err(|error| error.to_string())
        }
        CliCommand::RuntimeRemove { provider, runtime } => {
            let provider = aiolm_lib::providers::ProviderId::parse(&provider)
                .filter(|provider| *provider != aiolm_lib::providers::ProviderId::Llama)
                .ok_or("select vllm or mlx-vlm")?;
            let _lock = acquire_runtime_lock()?;
            // Held through the removal: no headless start begins on this
            // runtime, and no settings save selects it, in between.
            let _claims = acquire_claims_lock()?;
            let config_lock = config::concurrent::lock(config::concurrent::CLI_WAIT)?;
            let cfg = config::load_result_locked(&config_lock)?;
            if aiolm_lib::providers::provider_of(&cfg) == provider
                && cfg.active_runtime == runtime
                && !provider.is_custom()
            {
                return Err("select another runtime before removing this environment".into());
            }
            if headless_uses()?
                .iter()
                .any(|used| used.uses_runtime(provider.as_str(), Some(&runtime)))
            {
                return Err(
                    "stop the headless server using this runtime before removing it".into(),
                );
            }
            if provider.is_custom() {
                aiolm_lib::providers::registry::remove(provider, &runtime)?;
            } else {
                aiolm_lib::providers::python_env::remove(provider, &runtime)?;
            }
            Ok(json!({"ok":true,"provider":provider,"runtime":runtime}))
        }
        CliCommand::RuntimeExport {
            provider,
            runtime,
            path,
        } => {
            let provider = aiolm_lib::providers::ProviderId::parse(&provider)
                .filter(|provider| provider.is_python())
                .ok_or("select vllm or mlx-vlm")?;
            // Exporting only reads the environment, which may keep serving.
            let _lock = acquire_runtime_lock()?;
            let destination = PathBuf::from(path);
            if destination.exists() {
                return Err("portable export destination already exists; choose a new file".into());
            }
            let cancel = Arc::new(AtomicBool::new(false));
            let export = aiolm_lib::providers::portable::export_bundle(
                provider,
                &runtime,
                &destination,
                cancel.clone(),
                |progress| eprintln!("{}", progress.line),
            );
            serde_json::to_value(run_interruptible(export, tokio::signal::ctrl_c(), &cancel).await?)
                .map_err(|error| error.to_string())
        }
        CliCommand::RuntimeImport { path } => {
            // An import creates a new `portable-*` runtime no server uses.
            let _lock = acquire_runtime_lock()?;
            let archive = PathBuf::from(path);
            let cancel = Arc::new(AtomicBool::new(false));
            let import = aiolm_lib::providers::portable::import_bundle(
                &archive,
                cancel.clone(),
                |progress| eprintln!("{}", progress.line),
            );
            serde_json::to_value(run_interruptible(import, tokio::signal::ctrl_c(), &cancel).await?)
                .map_err(|error| error.to_string())
        }
        CliCommand::Doctor => Ok(doctor_value().await),
        CliCommand::ServerStart => server_start().await,
        CliCommand::ServerStatus => server_status().await,
        CliCommand::ServerStop => server_stop().await,
        CliCommand::ServerRestart => {
            let _lifecycle_lock = acquire_lifecycle_lock()?;
            let _ = server_stop_unlocked().await?;
            server_start_unlocked().await
        }
        CliCommand::ServerLogs { lines } => server_logs_value(lines),
    }
}

/// Run `work` to completion. When `interrupt` (Ctrl-C) fires first, raise
/// `cancel` and keep waiting, so the work can stop its child processes and
/// remove what it staged before the CLI exits.
pub(super) async fn run_interruptible<T, E: Into<String> + std::fmt::Display>(
    work: impl Future<Output = Result<T, E>>,
    interrupt: impl Future<Output = std::io::Result<()>>,
    cancel: &AtomicBool,
) -> Result<T, String> {
    tokio::pin!(work);
    tokio::select! {
        result = &mut work => result.map_err(Into::into),
        Ok(()) = interrupt => {
            cancel.store(true, Ordering::Release);
            eprintln!("cancelling; waiting for the runtime operation to stop and clean up");
            // Work that finished as the interrupt arrived is kept and reported.
            work.await.map_err(|error| format!("runtime operation cancelled: {error}"))
        }
    }
}
