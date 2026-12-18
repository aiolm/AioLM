//! IPC for the common automatic connection journey.
//! Busy gates and provider failures use typed `AppError` kinds without
//! changing the messages shown by the connection journey.
use crate::{
    providers::{runtime_auto as auto, runtime_discovery},
    state::AppState,
};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::State;

static BUSY: AtomicBool = AtomicBool::new(false);
struct Operation;
impl Operation {
    fn acquire() -> Result<Self, crate::error::AppError> {
        BUSY.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| crate::error::AppError::busy("automatic connection is already running"))?;
        auto::cancellation().store(false, Ordering::Release);
        Ok(Self)
    }
}
impl Drop for Operation {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::Release);
    }
}

#[tauri::command]
pub(crate) async fn runtime_auto_discover(
    folder: Option<String>,
) -> Result<runtime_discovery::DiscoveryReport, crate::error::AppError> {
    let _operation = Operation::acquire()?;
    auto::discover(folder.as_deref().map(std::path::Path::new)).await
}

#[tauri::command]
pub(crate) async fn runtime_auto_inspect(
    candidate: runtime_discovery::RuntimeCandidate,
    command: Option<Vec<String>>,
) -> Result<auto::PreparedConnection, crate::error::AppError> {
    let _operation = Operation::acquire()?;
    auto::inspect(&candidate, command).await
}

/// Connecting registers the engine without choosing a model; sessions pick
/// any library model later and each is checked when it first starts. With
/// `engine`, it is added as another version of that connected engine; with
/// `replace` too, the versions it replaced in place are removed and the
/// settings and profiles that named them use the new version.
#[tauri::command]
pub(crate) async fn runtime_auto_connect(
    state: State<'_, AppState>,
    prepared: auto::PreparedConnection,
    engine: Option<crate::providers::ProviderId>,
    replace: Option<bool>,
) -> Result<auto::ConnectedRuntime, crate::error::AppError> {
    let _operation = Operation::acquire()?;
    let mut busy = super::runtimes::RuntimeBusyGuard::acquire(&state)?;
    // Connecting adds a runtime no model uses. Replacing removes versions of
    // `engine` in place, so only models on that engine hold it back.
    let replaces = engine
        .filter(|_| replace.unwrap_or(false))
        .map(|engine| crate::state::RuntimeScope::AnyOf(engine.as_str().to_lowercase()));
    if let Some(target) = &replaces {
        busy.write(target.clone());
    }
    {
        let _mutation = super::runtimes::runtime_change_gate(&state)?;
        if let Some(target) = &replaces {
            super::runtimes::ensure_runtime_unused(
                &state,
                target,
                "unload models using this engine before replacing its runtime",
            )?;
        }
    }
    let connected = auto::connect(
        &prepared,
        engine,
        replace.unwrap_or(false),
        auto::cancellation(),
    )
    .await?;
    if !connected.replaced.is_empty() {
        let config_write = state.lock_config().await?;
        let file_lock = config_write.file_lock();
        let (engine, runtime, replaced) = (
            connected.engine_id,
            connected.runtime_id.clone(),
            connected.replaced.clone(),
        );
        tokio::task::spawn_blocking(move || {
            let mut cfg = crate::config::load_result_locked(&file_lock)?;
            let mut changed = false;
            for old in &replaced {
                changed |= crate::config::profiles::replace_provider_runtime(
                    &mut cfg, engine, old, &runtime,
                );
            }
            if changed {
                crate::config::save(&cfg)?;
            }
            Ok::<(), String>(())
        })
        .await
        .map_err(|error| format!("runtime profile update task failed: {error}"))??;
    }
    Ok(connected)
}

#[tauri::command]
pub(crate) fn runtime_auto_cancel() -> bool {
    auto::cancel();
    true
}
