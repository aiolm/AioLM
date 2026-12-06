//! Application update IPC: the check behind the startup notification and the
//! settings panel, and the install the user confirms there, which the user
//! can cancel until its installer is about to open.
//! Update validation, missing release/assets, install contention, deadlines
//! and platform/network failures retain their source kinds across IPC.
use crate::state::AppState;
use crate::{app_update, error::AppError};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};

/// The install in flight, by the renderer's operation id, and a cancel that
/// arrived before its install did. The renderer offers cancel as soon as it
/// sends the install, so a cancel can overtake the install command; keeping
/// it makes that install start already called off instead of running on to
/// the installer.
struct UpdateCancels {
    running: Option<(String, Arc<app_update::InstallCancel>)>,
    early: Option<String>,
}

static UPDATE_CANCELS: Mutex<UpdateCancels> = Mutex::new(UpdateCancels {
    running: None,
    early: None,
});

fn update_cancels() -> std::sync::MutexGuard<'static, UpdateCancels> {
    UPDATE_CANCELS
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

fn begin_update_operation(operation_id: &str) -> Arc<app_update::InstallCancel> {
    let cancel = Arc::new(app_update::InstallCancel::default());
    let mut cancels = update_cancels();
    if cancels.early.as_deref() == Some(operation_id) {
        cancels.early = None;
        let _ = cancel.cancel();
    }
    // A second install while one runs is refused as busy by the install
    // latch; it must not take over the running install's cancel.
    if cancels.running.is_none() {
        cancels.running = Some((operation_id.to_string(), cancel.clone()));
    }
    cancel
}

fn end_update_operation(operation_id: &str) {
    let mut cancels = update_cancels();
    if cancels
        .running
        .as_ref()
        .is_some_and(|(running, _)| running == operation_id)
    {
        cancels.running = None;
    }
}

struct UpdateOperationGuard {
    operation_id: String,
}

impl Drop for UpdateOperationGuard {
    fn drop(&mut self) {
        end_update_operation(&self.operation_id);
    }
}

fn cancel_update_operation(operation_id: &str) -> Result<(), AppError> {
    let mut cancels = update_cancels();
    match &cancels.running {
        Some((running, cancel)) if running == operation_id => cancel.cancel(),
        _ => {
            cancels.early = Some(operation_id.to_string());
            Ok(())
        }
    }
}

fn valid_operation_id(operation_id: &str) -> Result<(), AppError> {
    if operation_id.is_empty() || operation_id.len() > 128 {
        return Err(AppError::validation("invalid update operation id"));
    }
    Ok(())
}

/// Call off the update install `operation_id` names. Refused once its
/// installer is about to open, because the app is then already shutting down.
#[tauri::command]
pub(crate) fn cancel_app_update(operation_id: String) -> Result<(), AppError> {
    valid_operation_id(&operation_id)?;
    cancel_update_operation(&operation_id)
}

#[tauri::command]
pub(crate) async fn check_app_update() -> Result<app_update::UpdateStatus, AppError> {
    app_update::check(env!("CARGO_PKG_VERSION")).await
}

/// Block new managed starts before the pre-launch cleanup. Managed server and
/// job starts already refuse to run while `exiting` is set, so without this a
/// queued or manual start could create a new process in the window between the
/// cleanup and the installer spawn. Returns the previous flag so a failed
/// spawn can restore it. No lock is held across the synchronous cleanup.
fn gate_update_exiting(state: &AppState) -> bool {
    state.exiting.swap(true, Ordering::AcqRel)
}

/// Restore the update gate after a failed installer spawn. Keeps the gate
/// when the app was already exiting beforehand or a genuine exit began while
/// the installer was being fetched; only then must new starts stay blocked.
fn release_update_gate(state: &AppState, was_exiting: bool) {
    let normal_exit = state
        .normal_exit
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if !was_exiting && !*normal_exit {
        crate::procutil::resume_transient_processes();
        state.exiting.store(false, Ordering::Release);
    }
}

#[tauri::command]
pub(crate) async fn install_app_update(
    app: tauri::AppHandle,
    version: String,
    operation_id: String,
) -> Result<(), AppError> {
    valid_operation_id(&operation_id)?;
    let cancel = begin_update_operation(&operation_id);
    let operation_guard = UpdateOperationGuard {
        operation_id: operation_id.clone(),
    };
    let progress = app.clone();
    let shutdown = app.clone();
    // After the installer is verified and before it spawns, gate new starts
    // and stop the managed servers and jobs deterministically: the
    // installer's running-app check can force-kill this process as soon as it
    // spawns, which may be before the exit handler runs. A failed download or
    // hash returns before this hook, leaving sessions untouched; a failed
    // spawn restores the gate (unless a genuine exit began) and leaves the
    // app open with an error.
    let was_exiting = Arc::new(AtomicBool::new(false));
    let hook_ran = Arc::new(AtomicBool::new(false));
    let shutdown_was_exiting = was_exiting.clone();
    let shutdown_hook_ran = hook_ran.clone();
    let before_launch = move || {
        if let Some(state) = shutdown.try_state::<AppState>() {
            shutdown_was_exiting.store(gate_update_exiting(&state), Ordering::Release);
            shutdown_hook_ran.store(true, Ordering::Release);
            crate::shutdown_managed_processes(&state);
        }
    };
    let result = app_update::install(
        &move |phase, downloaded, total| {
            let _ = progress.emit(
                "app-update-progress",
                serde_json::json!({
                    "phase": phase,
                    "downloaded": downloaded,
                    "total": total
                }),
            );
        },
        &version,
        env!("CARGO_PKG_VERSION"),
        Some(Box::new(before_launch)),
        &cancel,
    )
    .await;
    drop(operation_guard);
    if let Err(error) = result {
        // The hook runs only after verification, immediately before the
        // spawn, so a failure with the hook run is a failed spawn: hand the
        // gate back unless the app is genuinely exiting.
        if hook_ran.load(Ordering::Acquire) {
            if let Some(state) = app.try_state::<AppState>() {
                release_update_gate(&state, was_exiting.load(Ordering::Acquire));
            }
        }
        return Err(error);
    }
    // The installer replaces files this process holds open, so exit through
    // the normal exit path, which repeats the same managed cleanup
    // idempotently. The gate above already blocks new starts, and the UI tells
    // the user the app closes, so exit as soon as the reply is queued rather
    // than waiting out a fixed delay while the installer can force-kill us.
    let exiting = app.clone();
    tauri::async_runtime::spawn(async move {
        exiting.exit(0);
    });
    Ok(())
}

/// Open this project's release page for the builds that cannot install an
/// update themselves: an unsupported platform, or a copy that is not a
/// registered Windows installation. It takes no argument, so the renderer
/// cannot steer where the browser goes.
#[tauri::command]
pub(crate) async fn open_app_update_release() -> Result<(), AppError> {
    tokio::task::spawn_blocking(|| open::that(app_update::RELEASE_PAGE_URL))
        .await
        .map_err(|_| AppError::internal("the release page could not be opened"))?
        .map_err(|error| {
            AppError::unavailable(format!("the release page could not be opened: {error}"))
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The cancel registry is process-wide, as it is in the app.
    fn cancel_registry() -> std::sync::MutexGuard<'static, ()> {
        static ORDER: Mutex<()> = Mutex::new(());
        let order = ORDER.lock().unwrap_or_else(|error| error.into_inner());
        *update_cancels() = UpdateCancels {
            running: None,
            early: None,
        };
        order
    }

    #[test]
    fn a_cancel_reaches_the_install_it_names() {
        let _order = cancel_registry();
        let cancel = begin_update_operation("update-a");
        cancel_update_operation("update-a").unwrap();
        assert!(
            cancel.commit_launch().is_err(),
            "the install was called off"
        );
        end_update_operation("update-a");
        assert!(update_cancels().running.is_none());
    }

    #[test]
    fn a_cancel_that_overtakes_its_install_still_calls_it_off() {
        let _order = cancel_registry();
        cancel_update_operation("update-early").unwrap();
        let other = begin_update_operation("update-other");
        assert!(
            other.commit_launch().is_ok(),
            "another install is unaffected"
        );
        end_update_operation("update-other");
        let cancel = begin_update_operation("update-early");
        assert!(
            cancel.commit_launch().is_err(),
            "the install starts called off"
        );
        end_update_operation("update-early");
        // The early cancel was used once; a later install with a fresh id runs.
        let next = begin_update_operation("update-next");
        assert!(next.commit_launch().is_ok());
        end_update_operation("update-next");
    }

    #[test]
    fn dropping_update_guard_releases_running_operation() {
        let _order = cancel_registry();
        let _cancel = begin_update_operation("update-guard");
        let guard = UpdateOperationGuard {
            operation_id: "update-guard".into(),
        };
        assert!(update_cancels().running.is_some());
        drop(guard);
        assert!(update_cancels().running.is_none());
    }

    #[test]
    fn a_refused_second_install_cannot_take_over_the_running_install_cancel() {
        let _order = cancel_registry();
        let running = begin_update_operation("update-running");
        let _refused = begin_update_operation("update-second");
        end_update_operation("update-second");
        cancel_update_operation("update-running").unwrap();
        assert!(running.commit_launch().is_err());
        end_update_operation("update-running");
    }

    #[test]
    fn a_launching_install_refuses_its_cancel() {
        let _order = cancel_registry();
        let cancel = begin_update_operation("update-launching");
        cancel.commit_launch().unwrap();
        let error = cancel_update_operation("update-launching").unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::Busy);
        end_update_operation("update-launching");
    }

    #[test]
    fn update_operation_ids_are_bounded() {
        assert!(cancel_app_update(String::new()).is_err());
        assert!(cancel_app_update("x".repeat(129)).is_err());
    }

    #[test]
    fn the_update_gate_stays_closed_once_the_installer_has_spawned() {
        let state = AppState::default();
        assert!(!state.exiting.load(Ordering::Acquire));
        let was_exiting = gate_update_exiting(&state);
        assert!(!was_exiting);
        // The success path restores nothing: the app is on its way out and
        // new starts must stay blocked until the process is gone.
        assert!(state.exiting.load(Ordering::Acquire));
    }

    #[test]
    fn a_failed_spawn_hands_the_gate_back_to_a_running_app() {
        let state = AppState::default();
        let was_exiting = gate_update_exiting(&state);
        release_update_gate(&state, was_exiting);
        assert!(!state.exiting.load(Ordering::Acquire));
    }

    #[test]
    fn a_failed_spawn_never_clears_a_genuine_exit() {
        // The app was already exiting before the update gate ran.
        let state = AppState::default();
        state.exiting.store(true, Ordering::Release);
        let was_exiting = gate_update_exiting(&state);
        assert!(was_exiting);
        release_update_gate(&state, was_exiting);
        assert!(state.exiting.load(Ordering::Acquire));

        // A genuine exit began while the installer was being fetched: the
        // exit handler marks it, so restoring must keep new starts blocked.
        let state = AppState::default();
        let was_exiting = gate_update_exiting(&state);
        state.begin_normal_exit();
        release_update_gate(&state, was_exiting);
        assert!(state.exiting.load(Ordering::Acquire));
    }
}
