pub(crate) mod app_origin;
pub(crate) mod attachment_drop;
#[cfg(target_os = "linux")]
pub(crate) mod desktop_notifications;
pub(crate) mod native_confirm;
pub(crate) mod prompt_text;
#[cfg(windows)]
pub(crate) mod startup;
pub(crate) mod tray;
pub(crate) mod webview_recovery;
pub mod window_appearance;
pub(crate) mod window_state;
