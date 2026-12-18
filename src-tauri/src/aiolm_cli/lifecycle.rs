//! `server status`, `server start` and `server stop`.

use super::logs::spawn_log_collector;
use super::process::{
    log_collector_is_alive, owned_server_executable, process_is_alive, process_is_llama_server,
    state_process_is_managed, terminate_pid, wait_for_log_collector, wait_for_process_exit,
};
use super::state::{
    acquire_claims_lock, acquire_lifecycle_lock, configured_server_url, log_path, read_state,
    recorded_server_port, remove_intent, remove_state, state_path, write_intent, write_state,
    HeadlessFileBindings, HeadlessLaunchIntent, HeadlessState,
};
use aiolm_lib::{config, server, validate_launch_config};
use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(windows)]
use super::process::HEADLESS_CREATION_FLAGS;

// Launch metadata describes the running engine; saved settings describe its successor.
// Legacy/unusable metadata retains the established saved-selection resolver.
pub(super) fn status_health_path(
    engine: Option<&Value>,
    cfg: &config::AppConfig,
    manifest_health_path: impl Fn(aiolm_lib::providers::ProviderId, &str) -> Result<String, String>,
) -> Result<String, String> {
    use aiolm_lib::providers::{provider_of, ProviderId};
    let recorded = engine.and_then(|engine| {
        let name = engine.get("provider")?.as_str()?;
        let provider = ProviderId::parse(name).filter(|provider| provider.as_str() == name)?;
        let runtime = engine.get("runtime_id")?.as_str()?;
        if runtime.is_empty()
            || !runtime
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        {
            return None;
        }
        if provider.is_custom() {
            manifest_health_path(provider, runtime).ok()
        } else {
            Some("/health".into())
        }
    });
    if let Some(path) = recorded {
        return Ok(path);
    }
    let provider = provider_of(cfg);
    if provider.is_custom() {
        manifest_health_path(provider, &cfg.active_runtime)
    } else {
        Ok("/health".into())
    }
}

pub(super) async fn server_status() -> Result<Value, String> {
    let Some(state) = read_state()? else {
        return Ok(json!({"state":"stopped","managed":false}));
    };
    let cfg = config::load_result()?;
    let port = recorded_server_port(&state.url);
    if port.is_err() {
        if !log_collector_is_alive(&state) {
            remove_state();
        }
        return Ok(
            json!({"state":"crashed","managed":false,"error":"invalid headless state endpoint"}),
        );
    }
    let port = port?;
    let alive = state_process_is_managed(&state);
    let health = if alive {
        reqwest::Client::new()
            .get(format!(
                "http://127.0.0.1:{port}{}",
                status_health_path(state.engine.as_ref(), &cfg, |provider, runtime| {
                    aiolm_lib::providers::registry::manifest(provider, runtime)
                        .map(|manifest| manifest.health_path)
                        .map_err(Into::into)
                })?
            ))
            .timeout(std::time::Duration::from_secs(2))
            .send()
            .await
            .map(|response| response.status().is_success())
            .unwrap_or(false)
    } else {
        false
    };
    if !alive && !log_collector_is_alive(&state) {
        remove_state();
    }
    Ok(json!({
        "state": if health { "running" } else if alive { "starting_or_unhealthy" } else { "crashed" },
        "managed": true,
        "pid": state.pid,
        "url": state.url,
        "model": state.model,
        "engine": state.engine,
        "health": health,
        "started_at": state.started_at,
        "log_path": log_path(),
        "auth": "disabled in explicit headless mode",
    }))
}

pub(super) async fn server_start_unlocked() -> Result<Value, String> {
    if let Some(existing) = read_state()? {
        if state_process_is_managed(&existing) {
            return Err(format!(
                "headless server is already running with pid {}",
                existing.pid
            ));
        }
        if process_is_alive(existing.pid) && process_is_llama_server(existing.pid) {
            return Err("an unmanaged llama-server process matches the headless state PID; refusing to replace it".into());
        }
        wait_for_log_collector(&existing).await?;
        if let Some(id) = &existing.launch_resources {
            aiolm_lib::providers::launch_resources::cleanup(id, existing.pid)?;
        }
        remove_state();
    }
    let mut cfg = config::load_result()?;
    cfg.normalize();
    let resolved_gpu = validate_launch_config(&mut cfg).await?;
    if cfg.active_model.trim().is_empty() {
        return Err(
            "active_model is empty; select a compatible model file or snapshot first".into(),
        );
    }
    if !Path::new(&cfg.active_model).exists() {
        return Err(format!("active model does not exist: {}", cfg.active_model));
    }
    let bin = server::server_bin(&cfg)?;
    let provider = aiolm_lib::providers::provider_of(&cfg);
    let plan =
        aiolm_lib::providers::adapter::resolve(&cfg).launch(&cfg, cfg.port, "", &resolved_gpu)?;
    let args = plan.args;
    let mut environment = plan.env;
    let resources = aiolm_lib::providers::launch_resources::prepare(
        aiolm_lib::providers::adapter::resolve(&cfg).launch_resources(&cfg)?,
        &mut environment,
    )?;
    let resource_id = resources.as_ref().map(|value| value.id().to_owned());
    let working_directory = plan.working_directory;
    let file_bindings = HeadlessFileBindings::capture(&cfg, working_directory.as_deref())?;
    // Before the probe and the process open anything, record what this start
    // uses. A deletion or runtime removal finishing first leaves this start
    // to fail on the missing file; one checking after sees this record.
    let _intent = {
        let _claims = acquire_claims_lock()?;
        write_intent(&HeadlessLaunchIntent {
            pid: std::process::id(),
            model: cfg.active_model.clone(),
            file_bindings: file_bindings.clone(),
            provider: provider.as_str().to_owned(),
            runtime_id: aiolm_lib::providers::runtime_id_of(&cfg),
        })
        .inspect_err(|_| remove_intent())?;
        IntentRecord
    };
    let engine_info = aiolm_lib::providers::execution::probed_info(&cfg).await?;
    let log_file_path = log_path();
    if let Some(parent) = log_file_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("cannot create headless log directory: {error}"))?;
    }
    if fs::symlink_metadata(&log_file_path)
        .is_ok_and(|metadata| metadata.file_type().is_symlink() || !metadata.is_file())
    {
        return Err("headless log is not a regular file".into());
    }
    let log_file = fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .open(&log_file_path)
        .map_err(|error| {
            format!(
                "cannot open headless log {}: {error}",
                log_file_path.display()
            )
        })?;
    drop(log_file);
    let (mut collector, collector_identity, stdout, stderr) = spawn_log_collector()?;
    let mut child = {
        let mut command = Command::new(&bin);
        command.env_clear().envs(environment);
        if let Some(cwd) = working_directory {
            command.current_dir(cwd);
        }
        command
            .args(&args)
            .stdin(Stdio::null())
            .stdout(stdout)
            .stderr(stderr);
        // Own the tree until its state is persisted. Readiness accepts only
        // a listener started by this server or one of its descendants.
        #[cfg(windows)]
        let spawned =
            server::Child::spawn_with_creation_flags(&mut command, HEADLESS_CREATION_FLAGS);
        #[cfg(not(windows))]
        let spawned = aiolm_lib::OwnedChild::spawn(&mut command).map(server::Child::from);
        spawned.map_err(|error| format!("failed to spawn {}: {error}", provider.server()))?
        // Drop Command's copies of the pipe writers before waiting on the
        // server; only the server should keep the collector's input open.
    };
    let pid = child.id();
    child.attach_launch_resources(resources)?;
    let url = configured_server_url(cfg.port);
    let shared = Arc::new(Mutex::new(server::ServerState::new()));
    if let Ok(mut state) = shared.lock() {
        state.child = Some(child);
        state.url = url.clone();
        state.model = cfg.active_model.clone();
        state.lifecycle = server::Lifecycle::Starting;
        state.engine = Some(engine_info.clone());
    }
    let err = Arc::new(server::ErrBuf::default());
    if let Err(error) = server::wait_ready(
        Arc::clone(&shared),
        &url,
        "",
        server::SERVER_START_TIMEOUT_SECS,
        &err,
        plan.readiness,
    )
    .await
    {
        if let Ok(mut state) = shared.lock() {
            server::kill(&mut state.child, Some(Arc::clone(&err)));
        }
        return Err(error.into());
    }
    let engine_info = shared
        .lock()
        .map_err(|_| "server state lock was poisoned")?
        .engine
        .clone()
        .ok_or("runtime task verification did not produce engine information")?;
    if collector
        .0
        .as_mut()
        .expect("pending log collector")
        .try_wait()
        .map_err(|error| error.to_string())?
        .is_some()
    {
        return Err("headless log collector exited during server startup".into());
    }
    let executable = {
        let mut owned = shared.lock().unwrap_or_else(|error| error.into_inner());
        let result = owned
            .child
            .as_mut()
            .ok_or_else(|| "headless server ownership was lost before transfer".to_string())
            .and_then(owned_server_executable);
        match result {
            Ok(executable) => executable,
            Err(error) => {
                server::kill(&mut owned.child, Some(Arc::clone(&err)));
                return Err(error);
            }
        }
    };
    let state = HeadlessState {
        launch_resources: resource_id,
        pid,
        url: url.clone(),
        model: cfg.active_model.clone(),
        file_bindings: Some(file_bindings),
        started_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_secs())
            .unwrap_or_default(),
        executable,
        log_path: log_file_path.to_string_lossy().into_owned(),
        log_collector: Some(collector_identity),
        engine: Some(serde_json::to_value(engine_info).map_err(|error| error.to_string())?),
    };
    if let Err(error) = write_state(&state) {
        // Ownership has not transferred: terminate this exact child/job and its resources.
        let mut owned = shared.lock().unwrap_or_else(|error| error.into_inner());
        server::kill(&mut owned.child, Some(Arc::clone(&err)));
        drop(owned);
        // PendingLogCollector still owns and kills/waits its exact child on return.
        return Err(error);
    }
    // The persistent collector exits at pipe EOF. Release it before the server:
    // if either handoff fails, the still-owned server closes its pipe writers.
    if let Some(child) = collector.0.take() {
        if let Err(error) = child.release() {
            remove_state();
            return Err(format!(
                "cannot hand the headless log collector over: {error}"
            ));
        }
    }
    // Headless mode deliberately transfers ownership to its persisted state;
    // desktop and benchmark children retain their automatic teardown owner.
    // If the job cannot hand the tree over, the failed release terminates it.
    if let Some(child) = shared
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .child
        .take()
    {
        if let Err(error) = child.release() {
            remove_state();
            return Err(format!("cannot hand the headless server over: {error}"));
        }
    }
    // The server now owns the log pipe. EOF terminates this independent
    // collector, and persisted identity lets stop/restart wait for its drain.
    Ok(json!({
        "state":"running",
        "pid":pid,
        "url":url,
        "model":cfg.active_model,
        "auth":"disabled in explicit headless mode",
        "state_file":state_path(),
        "log_path":log_file_path,
    }))
}

/// Removes the start record when the start ends: by then the state file
/// describes the running server, or nothing was started.
struct IntentRecord;

impl Drop for IntentRecord {
    fn drop(&mut self) {
        remove_intent();
    }
}

pub(super) async fn server_start() -> Result<Value, String> {
    let _lifecycle_lock = acquire_lifecycle_lock()?;
    server_start_unlocked().await
}

pub(super) async fn server_stop_unlocked() -> Result<Value, String> {
    // Callers hold the lifecycle lock, so no start is in progress: a start
    // record left by a CLI that exited mid-start describes nothing.
    remove_intent();
    let Some(state) = read_state()? else {
        return Ok(json!({"state":"stopped","managed":false}));
    };
    recorded_server_port(&state.url)?;
    if process_is_alive(state.pid) && !state_process_is_managed(&state) {
        return Err(
            "headless state does not identify the current process; refusing to stop it".into(),
        );
    }
    // File handles can outlive taskkill's root process. Cleanup shares this
    // existing shutdown budget instead of adding a new retry timeout.
    let cleanup_deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    if state_process_is_managed(&state) {
        terminate_pid(state.pid)?;
        // Sending SIGTERM only requests shutdown. Keep the state and command
        // lock until the server exits so restart cannot race its bound port.
        wait_for_process_exit(
            state.pid,
            Path::new(&state.executable),
            std::time::Duration::from_secs(10),
        )
        .await?;
    }
    wait_for_log_collector(&state).await?;
    if let Some(id) = &state.launch_resources {
        aiolm_lib::providers::launch_resources::cleanup_stopped_until(
            id,
            state.pid,
            cleanup_deadline,
        )
        .await?;
    }
    remove_state();
    Ok(json!({"state":"stopped","pid":state.pid,"model":state.model}))
}

pub(super) async fn server_stop() -> Result<Value, String> {
    let _lifecycle_lock = acquire_lifecycle_lock()?;
    server_stop_unlocked().await
}
