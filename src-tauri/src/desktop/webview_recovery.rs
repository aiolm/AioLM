//! Main window WebView lifecycle recovery and tray memory/visibility control.
//!
//! When WebView2's browser or renderer process terminates unexpectedly (for
//! example after `ERROR_COMMITMENT_LIMIT` / `create-file-mapping|1455` during
//! long-running sessions), the host window otherwise turns into a blank white
//! frame that stays broken across close-to-tray and single-instance reopens.
//! This module coordinates bounded reload/recreation of the `"main"` window
//! while preserving running model sessions in `AppState`, and pauses frontend
//! visibility-gated work plus trims WebView2 memory while hidden in the tray.

use std::collections::VecDeque;
#[cfg(windows)]
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::Manager;

const MAIN_LABEL: &str = "main";
const RETRY_WINDOW: Duration = Duration::from_secs(60);
const RECREATE_BACKOFFS: [Duration; 3] = [
    Duration::from_millis(1_000),
    Duration::from_millis(2_500),
    Duration::from_millis(5_000),
];
#[cfg_attr(not(any(windows, target_os = "macos")), allow(dead_code))]
const RELOAD_BACKOFFS: [Duration; 3] = [
    Duration::from_millis(250),
    Duration::from_millis(1_000),
    Duration::from_millis(3_000),
];
const DESTROY_SETTLE_DELAY: Duration = Duration::from_millis(50);
#[cfg(windows)]
const OLD_BROWSER_EXIT_POLL_INTERVAL: Duration = Duration::from_millis(50);
#[cfg(windows)]
const OLD_BROWSER_EXIT_WAIT_MAX: Duration = Duration::from_secs(3);

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FailureKind {
    BrowserExited,
    RenderExited,
    NonFatal,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RecoveryPhase {
    Healthy,
    PendingOnRestore {
        destroy_in_progress: bool,
    },
    Recreating {
        show_after: bool,
        destroy_in_progress: bool,
        pending_delay: Duration,
    },
}

#[cfg_attr(not(any(windows, target_os = "macos")), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BrowserFailurePlan {
    Ignore,
    DeferUntilRestore { destroy_window: bool },
    Recreate { destroy_window: bool },
}

#[cfg_attr(not(any(windows, target_os = "macos")), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RenderFailurePlan {
    Ignore,
    DeferReloadUntilRestore,
    ReloadAfter { delay: Duration, generation: u64 },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DestroyedPlan {
    NormalExit,
    StayHiddenPendingRestore,
    ScheduleRecreate {
        delay: Duration,
        old_browser_pid: Option<u32>,
        recovery_seq: u64,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RestorePlan {
    Ignore,
    WaitForPendingRecreate,
    TriggerRecreate {
        destroy_window: bool,
        old_browser_pid: Option<u32>,
        recovery_seq: u64,
    },
    ShowExisting {
        reload_first: bool,
    },
}

#[derive(Debug)]
struct RecoveryTracker {
    generation: u64,
    recovery_seq: u64,
    phase: RecoveryPhase,
    hidden_to_tray: bool,
    reload_on_restore: bool,
    browser_pid: Option<u32>,
    recreate_attempts: VecDeque<Instant>,
    reload_attempts: VecDeque<Instant>,
}

impl Default for RecoveryTracker {
    fn default() -> Self {
        Self {
            generation: 0,
            recovery_seq: 0,
            phase: RecoveryPhase::Healthy,
            hidden_to_tray: false,
            reload_on_restore: false,
            browser_pid: None,
            recreate_attempts: VecDeque::new(),
            reload_attempts: VecDeque::new(),
        }
    }
}

fn prune_attempts(attempts: &mut VecDeque<Instant>, now: Instant) {
    while let Some(&oldest) = attempts.front() {
        if now.saturating_duration_since(oldest) >= RETRY_WINDOW {
            attempts.pop_front();
        } else {
            break;
        }
    }
}

impl RecoveryTracker {
    fn begin_window_configuration(&mut self, hidden_to_tray: bool) -> u64 {
        self.generation = self.generation.saturating_add(1);
        self.hidden_to_tray = hidden_to_tray;
        self.browser_pid = None;
        self.generation
    }

    fn finish_window_configuration(&mut self, generation: u64, hidden_to_tray: bool) {
        if self.generation == generation {
            self.phase = RecoveryPhase::Healthy;
            self.hidden_to_tray = hidden_to_tray;
            self.reload_on_restore = false;
        }
    }

    #[cfg(any(windows, test))]
    fn record_browser_pid(&mut self, generation: u64, pid: u32) {
        if self.generation == generation && pid != 0 {
            self.browser_pid = Some(pid);
        }
    }

    fn mark_hidden_to_tray(&mut self) {
        self.hidden_to_tray = true;
    }

    #[cfg_attr(not(any(windows, target_os = "macos")), allow(dead_code))]
    fn on_browser_failure(
        &mut self,
        generation: Option<u64>,
        exited_pid: Option<u32>,
        exiting: bool,
        now: Instant,
    ) -> BrowserFailurePlan {
        if exiting {
            return BrowserFailurePlan::Ignore;
        }
        if generation.is_some_and(|gen| gen != self.generation) {
            return BrowserFailurePlan::Ignore;
        }
        if exited_pid.is_some_and(|pid| self.browser_pid.is_some_and(|expected| pid != expected)) {
            return BrowserFailurePlan::Ignore;
        }
        if !matches!(self.phase, RecoveryPhase::Healthy) {
            return BrowserFailurePlan::Ignore;
        }

        if self.hidden_to_tray {
            self.phase = RecoveryPhase::PendingOnRestore {
                destroy_in_progress: true,
            };
            self.recovery_seq = self.recovery_seq.saturating_add(1);
            return BrowserFailurePlan::DeferUntilRestore {
                destroy_window: true,
            };
        }

        prune_attempts(&mut self.recreate_attempts, now);
        if self.recreate_attempts.len() >= RECREATE_BACKOFFS.len() {
            self.phase = RecoveryPhase::PendingOnRestore {
                destroy_in_progress: true,
            };
            self.recovery_seq = self.recovery_seq.saturating_add(1);
            return BrowserFailurePlan::DeferUntilRestore {
                destroy_window: true,
            };
        }

        let delay = RECREATE_BACKOFFS[self.recreate_attempts.len()];
        self.recreate_attempts.push_back(now);
        self.recovery_seq = self.recovery_seq.saturating_add(1);
        self.phase = RecoveryPhase::Recreating {
            show_after: true,
            destroy_in_progress: true,
            pending_delay: delay,
        };
        BrowserFailurePlan::Recreate {
            destroy_window: true,
        }
    }

    #[cfg_attr(not(any(windows, target_os = "macos")), allow(dead_code))]
    fn on_render_failure(
        &mut self,
        generation: Option<u64>,
        exiting: bool,
        now: Instant,
    ) -> RenderFailurePlan {
        if exiting
            || generation.is_some_and(|gen| gen != self.generation)
            || !matches!(self.phase, RecoveryPhase::Healthy)
        {
            return RenderFailurePlan::Ignore;
        }
        if self.hidden_to_tray {
            self.reload_on_restore = true;
            return RenderFailurePlan::DeferReloadUntilRestore;
        }

        prune_attempts(&mut self.reload_attempts, now);
        if self.reload_attempts.len() >= RELOAD_BACKOFFS.len() {
            self.reload_on_restore = true;
            return RenderFailurePlan::DeferReloadUntilRestore;
        }

        let delay = RELOAD_BACKOFFS[self.reload_attempts.len()];
        self.reload_attempts.push_back(now);
        RenderFailurePlan::ReloadAfter {
            delay,
            generation: self.generation,
        }
    }

    fn on_main_window_destroyed(&mut self, exiting: bool) -> DestroyedPlan {
        if exiting {
            return DestroyedPlan::NormalExit;
        }
        match self.phase {
            RecoveryPhase::Healthy => DestroyedPlan::NormalExit,
            RecoveryPhase::PendingOnRestore { .. } => {
                self.phase = RecoveryPhase::PendingOnRestore {
                    destroy_in_progress: false,
                };
                DestroyedPlan::StayHiddenPendingRestore
            }
            RecoveryPhase::Recreating {
                show_after,
                pending_delay,
                ..
            } => {
                self.phase = RecoveryPhase::Recreating {
                    show_after,
                    destroy_in_progress: false,
                    pending_delay: Duration::ZERO,
                };
                DestroyedPlan::ScheduleRecreate {
                    delay: pending_delay,
                    old_browser_pid: self.browser_pid.take(),
                    recovery_seq: self.recovery_seq,
                }
            }
        }
    }

    fn finish_missing_window_destroy(&mut self, exiting: bool) -> Option<DestroyedPlan> {
        if exiting || matches!(self.phase, RecoveryPhase::Healthy) {
            return None;
        }
        Some(self.on_main_window_destroyed(exiting))
    }

    fn should_prevent_exit(&self, exiting: bool) -> bool {
        !exiting && !matches!(self.phase, RecoveryPhase::Healthy)
    }

    fn plan_restore(
        &mut self,
        has_window: bool,
        webview_alive: bool,
        exiting: bool,
    ) -> RestorePlan {
        if exiting {
            return RestorePlan::Ignore;
        }
        match self.phase {
            RecoveryPhase::Recreating {
                ref mut show_after, ..
            } => {
                *show_after = true;
                RestorePlan::WaitForPendingRecreate
            }
            RecoveryPhase::PendingOnRestore {
                destroy_in_progress,
            } => {
                self.recreate_attempts.clear();
                self.reload_attempts.clear();
                self.reload_on_restore = false;
                self.recovery_seq = self.recovery_seq.saturating_add(1);
                if destroy_in_progress {
                    self.phase = RecoveryPhase::Recreating {
                        show_after: true,
                        destroy_in_progress: true,
                        pending_delay: Duration::ZERO,
                    };
                    RestorePlan::WaitForPendingRecreate
                } else if has_window {
                    self.phase = RecoveryPhase::Recreating {
                        show_after: true,
                        destroy_in_progress: true,
                        pending_delay: Duration::ZERO,
                    };
                    RestorePlan::TriggerRecreate {
                        destroy_window: true,
                        old_browser_pid: None,
                        recovery_seq: self.recovery_seq,
                    }
                } else {
                    self.phase = RecoveryPhase::Recreating {
                        show_after: true,
                        destroy_in_progress: false,
                        pending_delay: Duration::ZERO,
                    };
                    RestorePlan::TriggerRecreate {
                        destroy_window: false,
                        old_browser_pid: self.browser_pid.take(),
                        recovery_seq: self.recovery_seq,
                    }
                }
            }
            RecoveryPhase::Healthy => {
                if !has_window || !webview_alive {
                    self.recreate_attempts.clear();
                    self.reload_attempts.clear();
                    self.reload_on_restore = false;
                    self.recovery_seq = self.recovery_seq.saturating_add(1);
                    self.phase = RecoveryPhase::Recreating {
                        show_after: true,
                        destroy_in_progress: has_window,
                        pending_delay: Duration::ZERO,
                    };
                    RestorePlan::TriggerRecreate {
                        destroy_window: has_window,
                        old_browser_pid: if has_window {
                            None
                        } else {
                            self.browser_pid.take()
                        },
                        recovery_seq: self.recovery_seq,
                    }
                } else {
                    self.hidden_to_tray = false;
                    let reload_first = std::mem::replace(&mut self.reload_on_restore, false);
                    RestorePlan::ShowExisting { reload_first }
                }
            }
        }
    }

    fn escalate_reload_failure(&mut self, has_window: bool, exiting: bool) -> Option<RestorePlan> {
        if exiting {
            return None;
        }
        self.recreate_attempts.clear();
        self.reload_attempts.clear();
        self.reload_on_restore = false;
        self.hidden_to_tray = false;
        self.recovery_seq = self.recovery_seq.saturating_add(1);
        self.phase = RecoveryPhase::Recreating {
            show_after: true,
            destroy_in_progress: has_window,
            pending_delay: Duration::ZERO,
        };
        Some(RestorePlan::TriggerRecreate {
            destroy_window: has_window,
            old_browser_pid: if has_window {
                None
            } else {
                self.browser_pid.take()
            },
            recovery_seq: self.recovery_seq,
        })
    }

    fn recreate_target(&self, recovery_seq: u64) -> Option<bool> {
        match self.phase {
            RecoveryPhase::Recreating {
                show_after,
                destroy_in_progress: false,
                ..
            } if self.recovery_seq == recovery_seq => Some(show_after),
            _ => None,
        }
    }

    fn fail_recreate(
        &mut self,
        recovery_seq: u64,
        destroy_window: bool,
        exiting: bool,
        now: Instant,
    ) -> Option<(Duration, u64)> {
        if exiting || self.recovery_seq != recovery_seq {
            return None;
        }
        let show_after = match self.phase {
            RecoveryPhase::Recreating { show_after, .. } => show_after,
            _ => return None,
        };
        prune_attempts(&mut self.recreate_attempts, now);
        if self.recreate_attempts.len() >= RECREATE_BACKOFFS.len() {
            self.phase = RecoveryPhase::PendingOnRestore {
                destroy_in_progress: destroy_window,
            };
            return None;
        }
        let delay = RECREATE_BACKOFFS[self.recreate_attempts.len()];
        self.recreate_attempts.push_back(now);
        self.recovery_seq = self.recovery_seq.saturating_add(1);
        self.phase = RecoveryPhase::Recreating {
            show_after,
            destroy_in_progress: destroy_window,
            pending_delay: if destroy_window {
                delay
            } else {
                Duration::ZERO
            },
        };
        Some((delay, self.recovery_seq))
    }
}

#[derive(Default)]
pub(crate) struct MainWindowHealth {
    tracker: Mutex<RecoveryTracker>,
}

impl MainWindowHealth {
    fn lock(&self) -> std::sync::MutexGuard<'_, RecoveryTracker> {
        self.tracker.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(any(windows, test))]
fn classify_process_failed_kind(raw_kind: i32) -> FailureKind {
    match raw_kind {
        // COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED
        0 => FailureKind::BrowserExited,
        // COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED |
        // COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED
        1 | 3 => FailureKind::RenderExited,
        _ => FailureKind::NonFatal,
    }
}

#[cfg(any(windows, test))]
fn classify_browser_exit_kind(raw_kind: i32) -> FailureKind {
    match raw_kind {
        // COREWEBVIEW2_BROWSER_PROCESS_EXIT_KIND_FAILED
        1 => FailureKind::BrowserExited,
        _ => FailureKind::NonFatal,
    }
}

fn app_exiting(app: &tauri::AppHandle) -> bool {
    app.try_state::<crate::state::AppState>()
        .is_some_and(|state| state.exiting.load(Ordering::Acquire))
}

fn clear_frontend_activity(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<crate::state::AppState>() {
        crate::commands::server::clear_frontend_activity(&state);
    }
}

fn record_telemetry(app: &tauri::AppHandle, level: &str, message: &str) {
    if let Some(state) = app.try_state::<crate::state::AppState>() {
        state.telemetry.record_event(level, "app", None, message);
    }
}

#[cfg(windows)]
fn is_process_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ACCESS_DENIED, STILL_ACTIVE,
    };
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    if pid == 0 {
        return false;
    }
    // SAFETY: `OpenProcess` returns a handle we own and close unconditionally below.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return unsafe { GetLastError() } == ERROR_ACCESS_DENIED;
    }
    let mut exit_code: u32 = 0;
    // SAFETY: `handle` is valid and `exit_code` points to a local `u32`.
    let ok = unsafe { GetExitCodeProcess(handle, &mut exit_code) };
    // SAFETY: `handle` is closed exactly once before returning.
    unsafe { CloseHandle(handle) };
    ok != 0 && exit_code == STILL_ACTIVE as u32
}

#[cfg(windows)]
fn is_webview_alive(window: &tauri::WebviewWindow) -> bool {
    use std::sync::Arc;

    let alive = Arc::new(AtomicBool::new(false));
    let flag = alive.clone();
    let result = window.with_webview(move |webview| {
        let controller = webview.controller();
        // SAFETY: Called synchronously on the main UI thread with a live WebView2 controller.
        let Ok(core) = (unsafe { controller.CoreWebView2() }) else {
            return;
        };
        let mut pid = 0u32;
        if unsafe { core.BrowserProcessId(&mut pid) }.is_ok() && is_process_alive(pid) {
            flag.store(true, Ordering::Release);
        }
    });
    result.is_ok() && alive.load(Ordering::Acquire)
}

#[cfg(not(windows))]
fn is_webview_alive(_window: &tauri::WebviewWindow) -> bool {
    true
}

#[cfg(windows)]
fn set_webview_memory_level(window: &tauri::WebviewWindow, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows_core::Interface;

    let _ = window.with_webview(move |webview| {
        let controller = webview.controller();
        // SAFETY: Called on the main UI thread; cast checks `ICoreWebView2_19` support.
        let Ok(core) = (unsafe { controller.CoreWebView2() }) else {
            return;
        };
        let Ok(core19) = core.cast::<ICoreWebView2_19>() else {
            return;
        };
        let level = if low {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
        } else {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
        };
        let _ = unsafe { core19.SetMemoryUsageTargetLevel(level) };
    });
}

#[cfg(windows)]
fn attach_windows_handlers(window: &tauri::WebviewWindow, generation: u64) -> bool {
    use std::sync::Arc;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment5, COREWEBVIEW2_BROWSER_PROCESS_EXIT_KIND,
        COREWEBVIEW2_PROCESS_FAILED_KIND,
    };
    use webview2_com::{BrowserProcessExitedEventHandler, ProcessFailedEventHandler};
    use windows_core::Interface;

    let attached = Arc::new(AtomicBool::new(false));
    let flag = attached.clone();
    let app = window.app_handle().clone();
    let result = window.with_webview(move |webview| {
        let controller = webview.controller();
        // SAFETY: Runs on the main UI thread inside Tauri's `with_webview`.
        let Ok(core) = (unsafe { controller.CoreWebView2() }) else {
            return;
        };

        let mut pid = 0u32;
        if unsafe { core.BrowserProcessId(&mut pid) }.is_ok() && pid != 0 {
            if let Some(health) = app.try_state::<MainWindowHealth>() {
                health.lock().record_browser_pid(generation, pid);
            }
        }

        let app_for_pf = app.clone();
        let pf_handler = ProcessFailedEventHandler::create(Box::new(move |_sender, args| {
            let Some(args) = args else {
                return Ok(());
            };
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
            if unsafe { args.ProcessFailedKind(&mut kind) }.is_ok() {
                on_process_failed(
                    &app_for_pf,
                    Some(generation),
                    None,
                    classify_process_failed_kind(kind.0),
                );
            }
            Ok(())
        }));
        let mut pf_token = 0i64;
        if unsafe { core.add_ProcessFailed(&pf_handler, &mut pf_token) }.is_err() {
            return;
        }

        if let Ok(env5) = webview.environment().cast::<ICoreWebView2Environment5>() {
            let app_for_exit = app.clone();
            let exit_handler =
                BrowserProcessExitedEventHandler::create(Box::new(move |_sender, args| {
                    let Some(args) = args else {
                        return Ok(());
                    };
                    let mut kind = COREWEBVIEW2_BROWSER_PROCESS_EXIT_KIND::default();
                    if unsafe { args.BrowserProcessExitKind(&mut kind) }.is_ok() {
                        let failure = classify_browser_exit_kind(kind.0);
                        if failure != FailureKind::NonFatal {
                            let mut exited_pid = 0u32;
                            let exited_pid = unsafe { args.BrowserProcessId(&mut exited_pid) }
                                .ok()
                                .map(|()| exited_pid)
                                .filter(|&id| id != 0);
                            on_process_failed(&app_for_exit, Some(generation), exited_pid, failure);
                        }
                    }
                    Ok(())
                }));
            let mut exit_token = 0i64;
            let _ = unsafe { env5.add_BrowserProcessExited(&exit_handler, &mut exit_token) };
        }

        flag.store(true, Ordering::Release);
    });
    result.is_ok() && attached.load(Ordering::Acquire)
}

#[cfg(not(windows))]
fn attach_windows_handlers(_window: &tauri::WebviewWindow, _generation: u64) -> bool {
    true
}

/// Apply framing, size restoration, failure observers, and optional visibility
/// to a newly created `"main"` window.
pub(crate) fn configure_main_window(window: &tauri::WebviewWindow, start_hidden: bool) -> bool {
    let app = window.app_handle();
    #[cfg(any(windows, target_os = "linux"))]
    if let Err(error) = window.set_decorations(false) {
        eprintln!("could not remove the native title bar: {error}");
    }
    super::window_state::restore_main_window(window, start_hidden);

    let generation = app
        .try_state::<MainWindowHealth>()
        .map(|health| health.lock().begin_window_configuration(start_hidden));

    let attached = generation.is_some_and(|gen| attach_windows_handlers(window, gen));
    if !attached {
        eprintln!("could not attach WebView recovery handlers to the main window");
        return false;
    }

    if let (Some(health), Some(gen)) = (app.try_state::<MainWindowHealth>(), generation) {
        health.lock().finish_window_configuration(gen, start_hidden);
    }

    if !start_hidden {
        let _ = window.show();
        let _ = window.set_focus();
    }
    true
}

/// Hide the main window to the tray while signalling WebView2 to pause
/// visibility-gated polling and lower its memory target.
pub(crate) fn hide_main_window_to_tray(app: &tauri::AppHandle) {
    if let Some(health) = app.try_state::<MainWindowHealth>() {
        health.lock().mark_hidden_to_tray();
    }
    if let Some(window) = app.get_webview_window(MAIN_LABEL) {
        let _ = window.hide();
        #[cfg(windows)]
        {
            let _ = window.as_ref().hide();
            set_webview_memory_level(&window, true);
        }
    }
}

/// Bring the main window back from the tray or single-instance activation,
/// automatically recreating the window if its WebView process already died.
pub(crate) fn restore_main_window(app: &tauri::AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        restore_main_window_on_main_thread(&handle);
    });
}

fn restore_main_window_on_main_thread(app: &tauri::AppHandle) {
    let exiting = app_exiting(app);
    if exiting {
        return;
    }
    let Some(health) = app.try_state::<MainWindowHealth>() else {
        if let Some(window) = app.get_webview_window(MAIN_LABEL) {
            show_existing_window(&window);
        }
        return;
    };

    let existing = app.get_webview_window(MAIN_LABEL);
    let webview_alive = existing.as_ref().is_some_and(is_webview_alive);
    let plan = health
        .lock()
        .plan_restore(existing.is_some(), webview_alive, exiting);

    match plan {
        RestorePlan::Ignore | RestorePlan::WaitForPendingRecreate => {}
        RestorePlan::TriggerRecreate {
            destroy_window,
            old_browser_pid,
            recovery_seq,
        } => {
            if existing.is_some() && !webview_alive {
                eprintln!("main window WebView process is gone; recreating window on restore");
                record_telemetry(
                    app,
                    "warn",
                    "Main window WebView process exited; recreating window",
                );
            }
            trigger_recreate_from_restore(
                app,
                existing,
                destroy_window,
                old_browser_pid,
                recovery_seq,
            );
        }
        RestorePlan::ShowExisting { reload_first } => {
            let Some(window) = existing else {
                return;
            };
            #[cfg(windows)]
            {
                set_webview_memory_level(&window, false);
                let _ = window.as_ref().show();
            }
            if reload_first {
                clear_frontend_activity(app);
                if window.reload().is_err() {
                    let plan = health
                        .lock()
                        .escalate_reload_failure(true, app_exiting(app));
                    if let Some(RestorePlan::TriggerRecreate {
                        destroy_window,
                        old_browser_pid,
                        recovery_seq,
                    }) = plan
                    {
                        trigger_recreate_from_restore(
                            app,
                            Some(window),
                            destroy_window,
                            old_browser_pid,
                            recovery_seq,
                        );
                    }
                    return;
                }
            }
            show_existing_window(&window);
        }
    }
}

fn trigger_recreate_from_restore(
    app: &tauri::AppHandle,
    existing: Option<tauri::WebviewWindow>,
    destroy_window: bool,
    old_browser_pid: Option<u32>,
    recovery_seq: u64,
) {
    clear_frontend_activity(app);
    super::window_state::flush(app);
    if destroy_window {
        if let Some(window) = existing {
            if window.destroy().is_ok() {
                return;
            }
        }
        if let Some(health) = app.try_state::<MainWindowHealth>() {
            let plan = health
                .lock()
                .finish_missing_window_destroy(app_exiting(app));
            if let Some(DestroyedPlan::ScheduleRecreate {
                delay,
                old_browser_pid,
                recovery_seq,
            }) = plan
            {
                schedule_recreate(app.clone(), delay, old_browser_pid, recovery_seq);
            }
        }
    } else {
        schedule_recreate(app.clone(), Duration::ZERO, old_browser_pid, recovery_seq);
    }
}

fn show_existing_window(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::GtkWindowExt;
        if let Ok(native) = window.gtk_window() {
            native.present_with_time(gtk::current_event_time());
        }
        super::window_state::apply_pending_maximize(window);
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        super::window_state::apply_pending_maximize(window);
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn on_web_content_terminated(app: &tauri::AppHandle) {
    on_process_failed(app, None, None, FailureKind::RenderExited);
}

#[cfg(any(windows, target_os = "macos"))]
fn on_process_failed(
    app: &tauri::AppHandle,
    generation: Option<u64>,
    exited_pid: Option<u32>,
    kind: FailureKind,
) {
    let exiting = app_exiting(app);
    if exiting {
        return;
    }
    let Some(health) = app.try_state::<MainWindowHealth>() else {
        return;
    };

    match kind {
        FailureKind::NonFatal => {}
        FailureKind::RenderExited => {
            let plan = health
                .lock()
                .on_render_failure(generation, exiting, Instant::now());
            match plan {
                RenderFailurePlan::Ignore => {}
                RenderFailurePlan::DeferReloadUntilRestore => {
                    clear_frontend_activity(app);
                    record_telemetry(
                        app,
                        "warn",
                        "Main window renderer process exited while hidden; reload deferred",
                    );
                }
                RenderFailurePlan::ReloadAfter { delay, generation } => {
                    clear_frontend_activity(app);
                    record_telemetry(
                        app,
                        "warn",
                        "Main window renderer process exited; reloading UI",
                    );
                    schedule_render_reload(app.clone(), delay, generation);
                }
            }
        }
        FailureKind::BrowserExited => {
            let plan =
                health
                    .lock()
                    .on_browser_failure(generation, exited_pid, exiting, Instant::now());
            match plan {
                BrowserFailurePlan::Ignore => {}
                BrowserFailurePlan::DeferUntilRestore { destroy_window }
                | BrowserFailurePlan::Recreate { destroy_window } => {
                    eprintln!("main window WebView process exited; recovering window");
                    clear_frontend_activity(app);
                    super::window_state::flush(app);
                    record_telemetry(
                        app,
                        "error",
                        "Main window WebView process exited; recovering window",
                    );
                    if destroy_window {
                        if let Some(window) = app.get_webview_window(MAIN_LABEL) {
                            if window.destroy().is_ok() {
                                return;
                            }
                        }
                    }
                    let missing = health
                        .lock()
                        .finish_missing_window_destroy(app_exiting(app));
                    if let Some(DestroyedPlan::ScheduleRecreate {
                        delay,
                        old_browser_pid,
                        recovery_seq,
                    }) = missing
                    {
                        schedule_recreate(app.clone(), delay, old_browser_pid, recovery_seq);
                    }
                }
            }
        }
    }
}

#[cfg(any(windows, target_os = "macos"))]
fn schedule_render_reload(app: tauri::AppHandle, delay: Duration, generation: u64) {
    tauri::async_runtime::spawn(async move {
        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }
        if app_exiting(&app) {
            return;
        }
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if app_exiting(&handle) {
                return;
            }
            let Some(health) = handle.try_state::<MainWindowHealth>() else {
                return;
            };
            let should_reload = {
                let guard = health.lock();
                guard.generation == generation
                    && !guard.hidden_to_tray
                    && matches!(guard.phase, RecoveryPhase::Healthy)
            };
            if !should_reload {
                return;
            }
            let Some(window) = handle.get_webview_window(MAIN_LABEL) else {
                return;
            };
            if window.reload().is_err() {
                on_process_failed(&handle, Some(generation), None, FailureKind::BrowserExited);
            }
        });
    });
}

/// Handle `WindowEvent::Destroyed` on `"main"`.
///
/// Returns `true` when recovery owns the destruction (so the app must stay
/// running rather than exiting while model sessions or tray recovery remain active).
pub(crate) fn on_main_window_destroyed(app: &tauri::AppHandle) -> bool {
    let exiting = app_exiting(app);
    let Some(health) = app.try_state::<MainWindowHealth>() else {
        return false;
    };
    let plan = health.lock().on_main_window_destroyed(exiting);
    match plan {
        DestroyedPlan::NormalExit => false,
        DestroyedPlan::StayHiddenPendingRestore => true,
        DestroyedPlan::ScheduleRecreate {
            delay,
            old_browser_pid,
            recovery_seq,
        } => {
            schedule_recreate(app.clone(), delay, old_browser_pid, recovery_seq);
            true
        }
    }
}

/// Whether `RunEvent::ExitRequested { code: None, .. }` should be prevented
/// because the main window is temporarily absent during recovery.
pub(crate) fn should_prevent_exit(app: &tauri::AppHandle) -> bool {
    let exiting = app_exiting(app);
    app.try_state::<MainWindowHealth>()
        .is_some_and(|health| health.lock().should_prevent_exit(exiting))
}

fn schedule_recreate(
    app: tauri::AppHandle,
    delay: Duration,
    old_browser_pid: Option<u32>,
    recovery_seq: u64,
) {
    tauri::async_runtime::spawn(async move {
        let initial_wait = delay.max(DESTROY_SETTLE_DELAY);
        tokio::time::sleep(initial_wait).await;

        #[cfg(windows)]
        if let Some(pid) = old_browser_pid {
            let started = Instant::now();
            while !app_exiting(&app)
                && is_process_alive(pid)
                && started.elapsed() < OLD_BROWSER_EXIT_WAIT_MAX
            {
                tokio::time::sleep(OLD_BROWSER_EXIT_POLL_INTERVAL).await;
            }
        }
        #[cfg(not(windows))]
        let _ = old_browser_pid;

        if app_exiting(&app) {
            return;
        }
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            attempt_recreate_on_main_thread(&handle, recovery_seq);
        });
    });
}

fn attempt_recreate_on_main_thread(app: &tauri::AppHandle, recovery_seq: u64) {
    let exiting = app_exiting(app);
    if exiting {
        return;
    }
    let Some(health) = app.try_state::<MainWindowHealth>() else {
        return;
    };
    let Some(show_after) = health.lock().recreate_target(recovery_seq) else {
        return;
    };
    if app.get_webview_window(MAIN_LABEL).is_some() {
        return;
    }

    let config = app.config();
    let Some(main_config) = config
        .app
        .windows
        .iter()
        .find(|window| window.label == MAIN_LABEL)
        .or_else(|| config.app.windows.first())
        .cloned()
    else {
        eprintln!("could not recreate the main window: missing window configuration");
        return;
    };

    match tauri::WebviewWindowBuilder::from_config(app, &main_config)
        .and_then(|builder| builder.build())
    {
        Ok(window) => {
            if configure_main_window(&window, !show_after) {
                record_telemetry(app, "info", "Main window recovered");
                return;
            }
            let retry =
                health
                    .lock()
                    .fail_recreate(recovery_seq, true, app_exiting(app), Instant::now());
            if window.destroy().is_err() {
                let missing = health
                    .lock()
                    .finish_missing_window_destroy(app_exiting(app));
                if let Some(DestroyedPlan::ScheduleRecreate {
                    delay,
                    old_browser_pid,
                    recovery_seq,
                }) = missing
                {
                    schedule_recreate(app.clone(), delay, old_browser_pid, recovery_seq);
                } else if let Some((delay, next_seq)) = retry {
                    schedule_recreate(app.clone(), delay, None, next_seq);
                }
            }
        }
        Err(error) => {
            eprintln!("could not recreate the main window: {error}");
            let retry =
                health
                    .lock()
                    .fail_recreate(recovery_seq, false, app_exiting(app), Instant::now());
            if let Some((delay, next_seq)) = retry {
                schedule_recreate(app.clone(), delay, None, next_seq);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn process_failure_classification_maps_browser_renderer_and_non_fatal_kinds() {
        assert_eq!(classify_process_failed_kind(0), FailureKind::BrowserExited);
        assert_eq!(classify_process_failed_kind(1), FailureKind::RenderExited);
        assert_eq!(classify_process_failed_kind(3), FailureKind::RenderExited);
        assert_eq!(classify_process_failed_kind(2), FailureKind::NonFatal);
        assert_eq!(classify_process_failed_kind(6), FailureKind::NonFatal);
        assert_eq!(classify_process_failed_kind(99), FailureKind::NonFatal);

        assert_eq!(classify_browser_exit_kind(1), FailureKind::BrowserExited);
        assert_eq!(classify_browser_exit_kind(0), FailureKind::NonFatal);
        assert_eq!(classify_browser_exit_kind(99), FailureKind::NonFatal);

        #[cfg(windows)]
        {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                COREWEBVIEW2_BROWSER_PROCESS_EXIT_KIND_FAILED,
                COREWEBVIEW2_BROWSER_PROCESS_EXIT_KIND_NORMAL,
                COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
                COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED,
                COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED,
                COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
                COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
            };
            assert_eq!(
                classify_process_failed_kind(
                    COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED.0
                ),
                FailureKind::BrowserExited
            );
            assert_eq!(
                classify_process_failed_kind(
                    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED.0
                ),
                FailureKind::RenderExited
            );
            assert_eq!(
                classify_process_failed_kind(
                    COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED.0
                ),
                FailureKind::RenderExited
            );
            assert_eq!(
                classify_process_failed_kind(COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED.0),
                FailureKind::NonFatal
            );
            assert_eq!(
                classify_process_failed_kind(
                    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE.0
                ),
                FailureKind::NonFatal
            );
            assert_eq!(
                classify_browser_exit_kind(COREWEBVIEW2_BROWSER_PROCESS_EXIT_KIND_FAILED.0),
                FailureKind::BrowserExited
            );
            assert_eq!(
                classify_browser_exit_kind(COREWEBVIEW2_BROWSER_PROCESS_EXIT_KIND_NORMAL.0),
                FailureKind::NonFatal
            );
        }
    }

    #[test]
    fn browser_failure_deduplicates_same_crash_and_ignores_stale_or_exiting() {
        let now = Instant::now();
        let mut tracker = RecoveryTracker::default();
        let g1 = tracker.begin_window_configuration(false);
        tracker.record_browser_pid(g1, 4242);
        tracker.finish_window_configuration(g1, false);

        assert_eq!(
            tracker.on_browser_failure(Some(g1), Some(4242), true, now),
            BrowserFailurePlan::Ignore
        );
        assert_eq!(
            tracker.on_browser_failure(Some(g1 + 1), Some(4242), false, now),
            BrowserFailurePlan::Ignore
        );
        assert_eq!(
            tracker.on_browser_failure(Some(g1), Some(9999), false, now),
            BrowserFailurePlan::Ignore
        );

        let first = tracker.on_browser_failure(Some(g1), Some(4242), false, now);
        assert_eq!(
            first,
            BrowserFailurePlan::Recreate {
                destroy_window: true,
            }
        );
        // Duplicate callback (e.g. BrowserProcessExited right after ProcessFailed) is ignored.
        assert_eq!(
            tracker.on_browser_failure(Some(g1), Some(4242), false, now),
            BrowserFailurePlan::Ignore
        );
        // Stale generation never affects a newer window either.
        let destroyed = tracker.on_main_window_destroyed(false);
        assert_eq!(
            destroyed,
            DestroyedPlan::ScheduleRecreate {
                delay: RECREATE_BACKOFFS[0],
                old_browser_pid: Some(4242),
                recovery_seq: 1,
            }
        );
        assert_eq!(tracker.recreate_target(1), Some(true));
        let g2 = tracker.begin_window_configuration(false);
        tracker.finish_window_configuration(g2, false);
        assert_eq!(
            tracker.on_browser_failure(Some(g1), Some(4242), false, now),
            BrowserFailurePlan::Ignore
        );
    }

    #[test]
    fn hidden_tray_crash_defers_recreation_until_user_restores() {
        let now = Instant::now();
        let mut tracker = RecoveryTracker::default();
        let g1 = tracker.begin_window_configuration(false);
        tracker.record_browser_pid(g1, 1234);
        tracker.finish_window_configuration(g1, false);
        tracker.mark_hidden_to_tray();

        assert_eq!(
            tracker.on_browser_failure(Some(g1), None, false, now),
            BrowserFailurePlan::DeferUntilRestore {
                destroy_window: true,
            }
        );
        assert!(tracker.should_prevent_exit(false));
        assert!(!tracker.should_prevent_exit(true));

        assert_eq!(
            tracker.on_main_window_destroyed(false),
            DestroyedPlan::StayHiddenPendingRestore
        );
        assert!(tracker.should_prevent_exit(false));

        assert_eq!(
            tracker.plan_restore(false, false, false),
            RestorePlan::TriggerRecreate {
                destroy_window: false,
                old_browser_pid: Some(1234),
                recovery_seq: 2,
            }
        );
        assert_eq!(tracker.recreate_target(2), Some(true));
    }

    #[test]
    fn restore_before_destroy_completes_upgrades_deferred_crash_to_immediate_recreate() {
        let now = Instant::now();
        let mut tracker = RecoveryTracker::default();
        let g1 = tracker.begin_window_configuration(false);
        tracker.record_browser_pid(g1, 5678);
        tracker.finish_window_configuration(g1, false);
        tracker.mark_hidden_to_tray();

        assert_eq!(
            tracker.on_browser_failure(Some(g1), None, false, now),
            BrowserFailurePlan::DeferUntilRestore {
                destroy_window: true,
            }
        );
        assert_eq!(
            tracker.plan_restore(true, false, false),
            RestorePlan::WaitForPendingRecreate
        );
        assert_eq!(
            tracker.on_main_window_destroyed(false),
            DestroyedPlan::ScheduleRecreate {
                delay: Duration::ZERO,
                old_browser_pid: Some(5678),
                recovery_seq: 2,
            }
        );
        assert_eq!(tracker.recreate_target(2), Some(true));
    }

    #[test]
    fn visible_crash_uses_bounded_backoff_and_resets_after_window_or_restore() {
        let start = Instant::now();
        let mut tracker = RecoveryTracker::default();

        for (idx, expected_delay) in RECREATE_BACKOFFS.iter().enumerate() {
            let gen = tracker.begin_window_configuration(false);
            tracker.finish_window_configuration(gen, false);
            assert_eq!(
                tracker.on_browser_failure(
                    Some(gen),
                    None,
                    false,
                    start + Duration::from_secs(idx as u64)
                ),
                BrowserFailurePlan::Recreate {
                    destroy_window: true,
                }
            );
            assert_eq!(
                tracker.on_main_window_destroyed(false),
                DestroyedPlan::ScheduleRecreate {
                    delay: *expected_delay,
                    old_browser_pid: None,
                    recovery_seq: (idx + 1) as u64,
                }
            );
            assert_eq!(tracker.recreate_target((idx + 1) as u64), Some(true));
        }

        // Fourth crash within 60s parks in PendingOnRestore instead of looping forever.
        let g4 = tracker.begin_window_configuration(false);
        tracker.finish_window_configuration(g4, false);
        assert_eq!(
            tracker.on_browser_failure(Some(g4), None, false, start + Duration::from_secs(10)),
            BrowserFailurePlan::DeferUntilRestore {
                destroy_window: true,
            }
        );
        assert_eq!(
            tracker.on_main_window_destroyed(false),
            DestroyedPlan::StayHiddenPendingRestore
        );

        // User restore clears the budget and schedules immediate recreate.
        assert_eq!(
            tracker.plan_restore(false, false, false),
            RestorePlan::TriggerRecreate {
                destroy_window: false,
                old_browser_pid: None,
                recovery_seq: 5,
            }
        );
        let g5 = tracker.begin_window_configuration(false);
        tracker.finish_window_configuration(g5, false);
        assert_eq!(
            tracker.on_browser_failure(
                Some(g5),
                None,
                false,
                start + Duration::from_secs(11) + RETRY_WINDOW
            ),
            BrowserFailurePlan::Recreate {
                destroy_window: true,
            }
        );
        assert_eq!(
            tracker.on_main_window_destroyed(false),
            DestroyedPlan::ScheduleRecreate {
                delay: RECREATE_BACKOFFS[0],
                old_browser_pid: None,
                recovery_seq: 6,
            }
        );
    }

    #[test]
    fn render_failure_defers_while_hidden_and_bounds_visible_reloads() {
        let start = Instant::now();
        let mut tracker = RecoveryTracker::default();
        let g1 = tracker.begin_window_configuration(false);
        tracker.finish_window_configuration(g1, false);
        tracker.mark_hidden_to_tray();

        assert_eq!(
            tracker.on_render_failure(Some(g1), false, start),
            RenderFailurePlan::DeferReloadUntilRestore
        );
        assert_eq!(
            tracker.plan_restore(true, true, false),
            RestorePlan::ShowExisting { reload_first: true }
        );
        // Consumed once on restore.
        assert_eq!(
            tracker.plan_restore(true, true, false),
            RestorePlan::ShowExisting {
                reload_first: false
            }
        );

        for (idx, expected_delay) in RELOAD_BACKOFFS.iter().enumerate() {
            assert_eq!(
                tracker.on_render_failure(
                    Some(g1),
                    false,
                    start + Duration::from_secs(idx as u64 + 1)
                ),
                RenderFailurePlan::ReloadAfter {
                    delay: *expected_delay,
                    generation: g1,
                }
            );
        }
        assert_eq!(
            tracker.on_render_failure(Some(g1), false, start + Duration::from_secs(5)),
            RenderFailurePlan::DeferReloadUntilRestore
        );
    }

    #[test]
    fn healthy_close_exits_normally_and_zombie_restore_triggers_recreate() {
        let mut tracker = RecoveryTracker::default();
        let g1 = tracker.begin_window_configuration(false);
        tracker.record_browser_pid(g1, 7777);
        tracker.finish_window_configuration(g1, false);

        assert!(!tracker.should_prevent_exit(false));
        assert_eq!(
            tracker.on_main_window_destroyed(false),
            DestroyedPlan::NormalExit
        );

        // Zombie window discovered on restore when no failure event was received yet.
        assert_eq!(
            tracker.plan_restore(true, false, false),
            RestorePlan::TriggerRecreate {
                destroy_window: true,
                old_browser_pid: None,
                recovery_seq: 1,
            }
        );
        assert_eq!(
            tracker.on_main_window_destroyed(false),
            DestroyedPlan::ScheduleRecreate {
                delay: Duration::ZERO,
                old_browser_pid: Some(7777),
                recovery_seq: 1,
            }
        );
        assert_eq!(tracker.recreate_target(1), Some(true));
    }

    #[cfg(windows)]
    #[test]
    fn windows_process_liveness_distinguishes_live_pid_zero_and_exited_child() {
        assert!(!is_process_alive(0));
        assert!(is_process_alive(std::process::id()));

        let mut child = std::process::Command::new("cmd")
            .args(["/C", "exit", "0"])
            .spawn()
            .expect("spawn short-lived cmd");
        let child_pid = child.id();
        let _ = child.wait().expect("wait for cmd exit");
        drop(child);
        assert!(!is_process_alive(child_pid));
    }
}
