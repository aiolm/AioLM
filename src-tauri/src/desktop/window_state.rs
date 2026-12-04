//! Persist and restore the main desktop window size across launches.
//!
//! Only dimensions (`width`, `height`) and `maximized` are stored in
//! `window-state.json` inside `aiolm_home()`. Restoring never forces
//! maximization on fresh installs, and saved dimensions are clamped to the
//! active monitor's work area so a smaller display never opens off-screen.
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{LogicalSize, Manager, PhysicalSize, Size, Window, WindowEvent};

pub(crate) const DEFAULT_WIDTH: u32 = 1280;
pub(crate) const DEFAULT_HEIGHT: u32 = 800;
pub(crate) const MIN_WIDTH: u32 = 360;
pub(crate) const MIN_HEIGHT: u32 = 520;
pub(crate) const MAX_DIMENSION: u32 = 16_384;
const MAX_STATE_BYTES: u64 = 16 * 1024;
const STATE_FILE: &str = "window-state.json";
const SAVE_DEBOUNCE: Duration = Duration::from_millis(500);

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct WindowSizeState {
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub maximized: bool,
}

impl Default for WindowSizeState {
    fn default() -> Self {
        Self {
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            maximized: false,
        }
    }
}

pub fn state_path() -> PathBuf {
    crate::home::aiolm_home().join(STATE_FILE)
}

fn is_valid_dimensions(width: u32, height: u32) -> bool {
    (MIN_WIDTH..=MAX_DIMENSION).contains(&width) && (MIN_HEIGHT..=MAX_DIMENSION).contains(&height)
}

pub fn load_from_path(path: &Path) -> Option<WindowSizeState> {
    let meta = fs::symlink_metadata(path).ok()?;
    if crate::branding::is_link(&meta) || !meta.is_file() || meta.len() > MAX_STATE_BYTES {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    let parsed: WindowSizeState = serde_json::from_slice(&bytes).ok()?;
    is_valid_dimensions(parsed.width, parsed.height).then_some(parsed)
}

pub fn save_to_path(state: WindowSizeState, path: &Path) -> Result<(), String> {
    if !is_valid_dimensions(state.width, state.height) {
        return Err(format!(
            "refusing to save out-of-range window dimensions: {}x{}",
            state.width, state.height
        ));
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("could not create window state directory: {error}"))?;
    }
    if let Ok(meta) = fs::symlink_metadata(path) {
        if crate::branding::is_link(&meta) {
            return Err("refusing to write window state through a symbolic link".to_owned());
        }
    }
    let bytes = serde_json::to_vec_pretty(&state)
        .map_err(|error| format!("could not serialize window state: {error}"))?;
    crate::config::atomic_write(path, &bytes).map_err(|error| error.to_string())
}

pub fn clamp_to_work_area(
    mut state: WindowSizeState,
    work_area: Option<(u32, u32)>,
) -> WindowSizeState {
    state.width = state.width.max(MIN_WIDTH);
    state.height = state.height.max(MIN_HEIGHT);
    if let Some((max_w, max_h)) = work_area {
        if max_w >= MIN_WIDTH {
            state.width = state.width.min(max_w);
        }
        if max_h >= MIN_HEIGHT {
            state.height = state.height.min(max_h);
        }
    }
    state
}

pub fn logical_dimensions(
    physical_width: u32,
    physical_height: u32,
    scale_factor: f64,
) -> Option<(u32, u32)> {
    if !scale_factor.is_finite() || scale_factor <= 0.0 {
        return None;
    }
    let width = (f64::from(physical_width) / scale_factor).round();
    let height = (f64::from(physical_height) / scale_factor).round();
    if !width.is_finite() || !height.is_finite() || width < 0.0 || height < 0.0 {
        return None;
    }
    let width = width as u32;
    let height = height as u32;
    is_valid_dimensions(width, height).then_some((width, height))
}

#[derive(Debug, Default)]
struct TrackerInner {
    restored: bool,
    can_persist: bool,
    pending_maximize: bool,
    current: WindowSizeState,
    last_saved: Option<WindowSizeState>,
}

/// Tracks live window dimensions in memory so maximizing retains the last
/// restored size and disk writes never happen before startup migration completes.
#[derive(Default)]
pub struct WindowStateTracker {
    inner: Mutex<TrackerInner>,
    save_generation: AtomicU64,
}

impl WindowStateTracker {
    pub fn mark_restored(
        &self,
        effective: WindowSizeState,
        loaded_from_disk: Option<WindowSizeState>,
        pending_maximize: bool,
    ) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.restored = true;
        inner.pending_maximize = pending_maximize;
        inner.current = effective;
        inner.last_saved = loaded_from_disk;
    }

    pub fn enable_persistence(&self) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.can_persist = true;
    }

    pub fn take_pending_maximize(&self) -> bool {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::replace(&mut inner.pending_maximize, false)
    }

    pub fn record_resize(
        &self,
        logical_size: Option<(u32, u32)>,
        maximized: bool,
        minimized: bool,
        fullscreen: bool,
    ) -> bool {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !inner.restored || minimized || fullscreen {
            return false;
        }
        let next = if maximized {
            WindowSizeState {
                width: inner.current.width,
                height: inner.current.height,
                maximized: true,
            }
        } else {
            let Some((width, height)) = logical_size else {
                return false;
            };
            WindowSizeState {
                width,
                height,
                maximized: false,
            }
        };
        if next == inner.current {
            return false;
        }
        inner.current = next;
        true
    }

    pub fn flush_to_path(&self, path: &Path) {
        let state = {
            let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if !inner.restored || !inner.can_persist || inner.last_saved == Some(inner.current) {
                return;
            }
            inner.current
        };
        if let Err(error) = save_to_path(state, path) {
            eprintln!("could not save window state: {error}");
            return;
        }
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.current == state {
            inner.last_saved = Some(state);
        }
    }
}

fn work_area_logical(window: &tauri::WebviewWindow) -> Option<(u32, u32)> {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())?;
    let scale = monitor.scale_factor();
    let size = monitor.work_area().size;
    logical_dimensions(size.width, size.height, scale)
}

fn capture_window_resize(
    window: &Window,
    tracker: &WindowStateTracker,
    size: Option<PhysicalSize<u32>>,
) -> bool {
    let minimized = window.is_minimized().unwrap_or(false);
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    let maximized = window.is_maximized().unwrap_or(false);
    let logical_size = if maximized || minimized || fullscreen {
        None
    } else {
        let physical = match size {
            Some(size) => Some(size),
            None => window.inner_size().ok(),
        };
        let scale = window.scale_factor().ok();
        match (physical, scale) {
            (Some(physical), Some(scale)) => {
                logical_dimensions(physical.width, physical.height, scale)
            }
            _ => None,
        }
    };
    tracker.record_resize(logical_size, maximized, minimized, fullscreen)
}

pub(crate) fn restore_main_window(window: &tauri::WebviewWindow, start_minimized: bool) {
    let loaded = load_from_path(&state_path());
    let work_area = work_area_logical(window);
    let effective = clamp_to_work_area(loaded.unwrap_or_default(), work_area);

    let _ = window.set_size(Size::Logical(LogicalSize::new(
        f64::from(effective.width),
        f64::from(effective.height),
    )));
    let _ = window.center();

    if effective.maximized && !start_minimized {
        if let Err(error) = window.maximize() {
            eprintln!("could not restore maximized window state: {error}");
        }
    }

    let pending_maximize = effective.maximized && start_minimized;
    if let Some(tracker) = window.app_handle().try_state::<WindowStateTracker>() {
        tracker.mark_restored(effective, loaded, pending_maximize);
    }
}

pub(crate) fn apply_pending_maximize<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    let Some(tracker) = window.app_handle().try_state::<WindowStateTracker>() else {
        return;
    };
    if tracker.take_pending_maximize() {
        if let Err(error) = window.maximize() {
            eprintln!("could not restore maximized window state: {error}");
        }
    }
}

pub(crate) fn enable_persistence(app: &tauri::AppHandle) {
    if let Some(tracker) = app.try_state::<WindowStateTracker>() {
        tracker.enable_persistence();
    }
}

pub(crate) fn flush(app: &tauri::AppHandle) {
    if let Some(tracker) = app.try_state::<WindowStateTracker>() {
        tracker.flush_to_path(&state_path());
    }
}

pub(crate) fn on_window_event(window: &Window, event: &WindowEvent) {
    if window.label() != "main" {
        return;
    }
    let Some(tracker) = window.app_handle().try_state::<WindowStateTracker>() else {
        return;
    };
    match event {
        WindowEvent::Resized(size) => {
            if capture_window_resize(window, &tracker, Some(*size)) {
                let generation = tracker.save_generation.fetch_add(1, Ordering::AcqRel) + 1;
                let handle = window.app_handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(SAVE_DEBOUNCE).await;
                    if let Some(tracker) = handle.try_state::<WindowStateTracker>() {
                        if tracker.save_generation.load(Ordering::Acquire) == generation {
                            tracker.flush_to_path(&state_path());
                        }
                    }
                });
            }
        }
        WindowEvent::CloseRequested { .. } => {
            let _ = capture_window_resize(window, &tracker, None);
            tracker.flush_to_path(&state_path());
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("aiolm-window-state-{}", Uuid::new_v4()));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn missing_file_returns_none_and_defaults_to_unmaximized_1280x800() {
        let dir = TempDir::new();
        let path = dir.0.join(STATE_FILE);
        assert_eq!(load_from_path(&path), None);
        assert_eq!(
            WindowSizeState::default(),
            WindowSizeState {
                width: 1280,
                height: 800,
                maximized: false,
            }
        );
    }

    #[test]
    fn save_and_load_round_trip_preserves_dimensions_and_maximized_flag() {
        let dir = TempDir::new();
        let path = dir.0.join(STATE_FILE);
        let state = WindowSizeState {
            width: 1040,
            height: 740,
            maximized: true,
        };
        save_to_path(state, &path).unwrap();
        assert_eq!(load_from_path(&path), Some(state));
    }

    #[test]
    fn rejects_corrupt_or_out_of_bounds_state_files() {
        let dir = TempDir::new();
        let path = dir.0.join(STATE_FILE);

        fs::write(&path, b"{not valid json").unwrap();
        assert_eq!(load_from_path(&path), None);

        fs::write(&path, br#"{"width":0,"height":0,"maximized":false}"#).unwrap();
        assert_eq!(load_from_path(&path), None);

        fs::write(&path, br#"{"width":359,"height":520,"maximized":false}"#).unwrap();
        assert_eq!(load_from_path(&path), None);

        fs::write(&path, br#"{"width":32000,"height":900,"maximized":false}"#).unwrap();
        assert_eq!(load_from_path(&path), None);
    }

    #[test]
    fn clamps_oversized_dimensions_to_work_area_and_minimum_bounds() {
        let clamped = clamp_to_work_area(
            WindowSizeState {
                width: 1600,
                height: 1000,
                maximized: true,
            },
            Some((1200, 720)),
        );
        assert_eq!(
            clamped,
            WindowSizeState {
                width: 1200,
                height: 720,
                maximized: true,
            }
        );

        let raised = clamp_to_work_area(
            WindowSizeState {
                width: 200,
                height: 300,
                maximized: false,
            },
            Some((1920, 1080)),
        );
        assert_eq!(
            raised,
            WindowSizeState {
                width: MIN_WIDTH,
                height: MIN_HEIGHT,
                maximized: false,
            }
        );
    }

    #[test]
    fn tracker_ignores_pre_restore_minimized_and_fullscreen_and_preserves_restored_size() {
        let dir = TempDir::new();
        let path = dir.0.join(STATE_FILE);
        let tracker = WindowStateTracker::default();

        // Resizes before initial restore completes are ignored.
        assert!(!tracker.record_resize(Some((900, 600)), false, false, false));

        tracker.mark_restored(WindowSizeState::default(), None, false);
        assert!(tracker.record_resize(Some((1080, 760)), false, false, false));

        // Minimizing and fullscreen keep the normal restored dimensions untouched.
        assert!(!tracker.record_resize(None, false, true, false));
        assert!(!tracker.record_resize(Some((1920, 1080)), false, false, true));

        // Maximizing sets `maximized = true` while keeping 1080x760.
        assert!(tracker.record_resize(None, true, false, false));

        // Persistence is blocked until startup migration enables it.
        tracker.flush_to_path(&path);
        assert!(!path.exists());

        tracker.enable_persistence();
        tracker.flush_to_path(&path);
        assert_eq!(
            load_from_path(&path),
            Some(WindowSizeState {
                width: 1080,
                height: 760,
                maximized: true,
            })
        );

        // Unmaximizing and resizing updates dimensions and clears `maximized`.
        assert!(tracker.record_resize(Some((960, 680)), false, false, false));
        tracker.flush_to_path(&path);
        assert_eq!(
            load_from_path(&path),
            Some(WindowSizeState {
                width: 960,
                height: 680,
                maximized: false,
            })
        );
    }
}
