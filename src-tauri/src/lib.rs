//! Backend modules, public client APIs and desktop application startup.
pub mod app_update;
pub mod backends;
mod benchmark;
pub mod branding;
mod chat_tools;
mod commands;
pub mod config;
mod conversations;
mod desktop;
mod discover;
pub mod error;
mod gateway;
pub mod gguf;
pub mod gpu;
pub mod hardware;
pub mod home;
mod inference_args;
mod jobs;
mod launch_validation;
mod legacy_verification;
mod mcp;
pub mod media;
pub mod model_names;
pub mod models;
pub mod performance_bench;
mod personalization;
mod platform;
mod procutil;
pub mod providers;
mod resource_estimate;
pub mod runtime;
pub mod server;
pub mod session;
mod state;
pub(crate) mod telemetry;
pub mod tuning_defaults;
mod web_tools;

#[cfg(target_os = "linux")]
pub(crate) use desktop::desktop_notifications;
#[cfg(windows)]
use desktop::startup;
pub use desktop::window_appearance;
pub(crate) use desktop::{
    app_origin, attachment_drop, native_confirm, tray, webview_recovery, window_state,
};
pub(crate) use jobs::{cancellation, download_jobs, launch_jobs};
pub use performance_bench::memory as performance_memory;
#[cfg(target_os = "macos")]
use platform::launch_path;
pub(crate) use platform::{http_policy, process_output, relative_path, verbatim_path};

pub use commands::models::{
    deletable_model_path, delete_owned_model_file, delete_owned_snapshot, provider_option_strings,
};
pub use commands::providers::inspect_catalog as scan_model_catalog;
pub use config::AppConfig;
pub use launch_validation::validate_launch_config;
pub use procutil::OwnedChild;
pub use server::ErrBuf;

use state::AppState;
use std::sync::atomic::Ordering;
use tauri::{Manager, RunEvent, WindowEvent};
use tauri_plugin_autostart::ManagerExt;

// Inspect the real frame, not the webview's user agent. A failed frame removal
// keeps the native controls; macOS overlays retain AppKit's real traffic lights.
#[tauri::command]
fn window_chrome(window: tauri::WebviewWindow) -> Result<&'static str, error::AppError> {
    if !window
        .is_decorated()
        .map_err(|error| error::AppError::internal(error.to_string()))?
    {
        return Ok("frameless");
    }
    #[cfg(target_os = "macos")]
    if window
        .app_handle()
        .config()
        .app
        .windows
        .iter()
        .any(|config| {
            config.label == window.label()
                && matches!(config.title_bar_style, tauri::TitleBarStyle::Overlay)
        })
    {
        return Ok("overlay");
    }
    Ok("native")
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowIdentity {
    product_name: String,
    isolated_dev: bool,
}

#[tauri::command]
fn window_identity(app: tauri::AppHandle) -> WindowIdentity {
    let config = app.config();
    let product_name = config
        .product_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("AioLM")
        .to_owned();
    WindowIdentity {
        product_name,
        isolated_dev: !home::is_production_identifier(&config.identifier),
    }
}

/// Stop every managed child process and cancel background work, synchronously.
///
/// This is the same cleanup the exit handler runs, minus the `exiting` flag,
/// which each caller sets itself: the exit handler marks a genuine exit while
/// the update installer path gates `exiting` just before calling this, so no
/// new server or job can start between the cleanup and the installer spawn.
/// The update installer replaces files this process holds open and its
/// "application is running" check can force-kill this process, so the llama
/// servers, gateway, benchmark, build and discovery jobs must already be down
/// before the installer starts. It runs after the installer has been verified
/// and just before it is spawned, so a failed download or hash leaves running
/// sessions untouched; if the spawn itself fails the app stays open and usable
/// (servers already stopped) with an error.
pub(crate) fn shutdown_managed_processes(state: &AppState) {
    providers::runtime_auto::cancel();
    state.launch_jobs.cancel_all();
    state.bench_cancel.store(true, Ordering::Release);
    state.runtime_cancel.store(true, Ordering::Release);
    state.download_jobs.cancel_all();
    // Help discoveries publish nothing after this; their children are owned
    // transient trees and are terminated below.
    let _ = commands::runtime_help_cmd::cancel_all_discoveries();
    state.sessions.cancel_all_pending_starts();
    // A window close can end the async build future before it observes
    // runtime_cancel. Kill the tracked CMake process trees while the app is
    // still alive so Ninja/compilers do not remain behind.
    procutil::terminate_transient_processes();
    // Withdraw MCP approval prompts too, so none outlives an update shutdown.
    mcp::cancel_all_tool_calls();
    commands::gateway::abort_gateway_now(state);
    // Bench/model children are already covered by the process-owner registry.
    // Recover poisoned state locks so credentials/readers are still released.
    let mut child = {
        let mut server = state.server.lock().unwrap_or_else(|e| e.into_inner());
        server.cancel_launch();
        server.lifecycle = server::Lifecycle::Stopped;
        server.api_key.clear();
        server.redaction_secret.clear();
        server.child.take()
    };
    server::kill(&mut child, Some(state.err.clone()));
    server::wait_teardowns_blocking(&state.server);
    // Every additional session started alongside the default one is its own
    // untracked-by-the-OS process tree; nothing else in the app kills these
    // once the window is gone.
    for entry in state.sessions.entries() {
        let mut child = {
            let mut server = entry.state.lock().unwrap_or_else(|e| e.into_inner());
            server.cancel_launch();
            server.lifecycle = server::Lifecycle::Stopped;
            server.api_key.clear();
            server.redaction_secret.clear();
            server.child.take()
        };
        server::kill(&mut child, Some(entry.err.clone()));
        server::wait_teardowns_blocking(&entry.state);
    }
}

/// Whether this close should hide the window instead of ending the session.
///
/// The setting is read from the saved configuration at close time rather than
/// cached, so turning it off in Settings takes effect on the very next close.
/// A configuration that cannot be read closes the way the application always
/// has, and so does a build whose tray icon never appeared.
fn closes_to_tray(app: &tauri::AppHandle) -> bool {
    config::load_result().is_ok_and(|cfg| cfg.close_to_tray) && tray::is_present(app)
}

/// Command line carried by the login-startup registration. A sign-in launch
/// starts AioLM hidden in the system tray instead of opening the window; the
/// flag is part of the entry, so a manually started copy still shows it.
const START_MINIMIZED: &str = "--start-minimized";

/// Whether this process was started through the login-startup entry.
fn starts_minimized(args: &[String]) -> bool {
    args.iter().any(|arg| arg == START_MINIMIZED)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    let start_minimized = starts_minimized(&args);
    if providers::runtime_auto::is_internal(&args) {
        let result = tokio::runtime::Runtime::new()
            .expect("initialize automatic connection helper")
            .block_on(providers::runtime_auto::run_internal(&args));
        if let Err(error) = result {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    #[cfg(target_os = "macos")]
    launch_path::extend_for_desktop_launch();
    let context = tauri::tauri_build_context!();
    #[cfg(windows)]
    let instance_startup = startup::InstanceStartupLock::acquire(&context.config().identifier)
        .expect("error coordinating application startup");

    let builder = tauri::Builder::default()
        // Opening AioLM while it is already running - most visibly while its
        // window is hidden in the tray - brings that window back instead of
        // starting a second copy with a tray icon of its own. The new process
        // exits while the application is built, before `run` creates its window
        // and before the tray icon below exists, so it leaves neither behind.
        // It stays the first plugin so that no other plugin sets anything up in
        // a process that is about to exit.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            tray::restore_main_window(app);
        }))
        // Permission calls and non-Linux alerts use the official plugin.
        // Linux submissions retain their bus sender for the app's lifetime.
        .plugin(tauri_plugin_notification::init())
        // Launch at login is set from Settings through `set_launch_at_login`;
        // no plugin command is exposed to the webview. The registered entry
        // carries `--start-minimized`, so a sign-in launch starts in the tray.
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![START_MINIMIZED]),
        ))
        // The tray menu is handled once for the whole process; see
        // `tray::on_menu_event` for why not with each tray icon.
        .on_menu_event(tray::on_menu_event);
    #[cfg(target_os = "linux")]
    let builder = builder.manage(desktop_notifications::NotificationService::default());
    // Native WKWebView acceptance needs an embedded driver on macOS. It is
    // explicitly opted into by CI and can never open an automation endpoint in
    // a release build, even if a caller enables every Cargo feature.
    #[cfg(all(debug_assertions, target_os = "macos", feature = "macos-ui-smoke"))]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(|webview| {
        if webview.label() == "main" {
            webview_recovery::on_web_content_terminated(webview.app_handle());
        }
    });
    let app = builder
        .manage(AppState::default())
        .manage(webview_recovery::MainWindowHealth::default())
        .manage(window_state::WindowStateTracker::default())
        .on_window_event(|window, event| {
            attachment_drop::on_window_event(window, event);
            window_state::on_window_event(window, event);
        })
        .invoke_handler(tauri::generate_handler![
            window_chrome,
            window_identity,
            window_appearance::window_theme,
            commands::notifications::send_desktop_notification,
            commands::providers::provider_catalog,
            commands::providers::runtime_adapter_register,
            commands::providers::pick_runtime_adapter,
            commands::providers::provider_runtimes,
            commands::providers::provider_runtime_options,
            commands::providers::provider_register,
            commands::providers::provider_install,
            commands::providers::provider_remove,
            commands::providers::provider_portable_export,
            commands::providers::provider_portable_import,
            commands::providers::model_artifact,
            commands::models::snapshot_model_name,
            commands::providers::list_model_artifacts,
            commands::providers::provider_import_command,
            commands::providers::provider_command_preview,
            commands::providers::provider_option_issues,
            commands::runtime_help_cmd::runtime_help_resolve,
            commands::runtime_help_cmd::runtime_help_resolve_plan,
            commands::runtime_help_cmd::runtime_help_target,
            commands::runtime_help_cmd::runtime_help_discover_selected,
            commands::runtime_help_cmd::runtime_help_cancel_selected,
            commands::runtime_help_cmd::runtime_help_accept,
            commands::runtime_help_cmd::runtime_help_confirm_syntax,
            commands::runtime_help_cmd::runtime_help_clear_confirmed_syntax,
            commands::runtime_help_cmd::provider_option_schema,
            commands::runtime_help_cmd::runtime_help_import,
            commands::runtime_help_cmd::entrypoint_help_discover,
            commands::runtime_help_cmd::entrypoint_help_cancel,
            commands::runtime_help_cmd::entrypoint_manifest_preview,
            commands::runtime_help_cmd::adapter_setup_import,
            commands::runtime_help_cmd::adapter_setup_prepare,
            commands::runtime_help_cmd::adapter_setup_cancel,
            commands::runtime_auto_cmd::runtime_auto_discover,
            commands::runtime_auto_cmd::runtime_auto_inspect,
            commands::runtime_auto_cmd::runtime_auto_connect,
            commands::runtime_auto_cmd::runtime_auto_cancel,
            commands::providers::runtime_entrypoint_register,
            commands::providers::pick_runtime_path,
            commands::benchmark_explorer::open_aiolm_website,
            commands::benchmark_explorer::open_benchmark_explorer,
            commands::benchmark_explorer::read_public_benchmark,
            commands::app_update::check_app_update,
            commands::app_update::install_app_update,
            commands::app_update::cancel_app_update,
            commands::app_update::open_app_update_release,
            commands::config::migration_paths,
            commands::config::get_config,
            commands::config::save_config,
            commands::config::launch_at_login,
            commands::config::set_launch_at_login,
            commands::config::sync_tray_state,
            commands::conversations::conversations_load,
            commands::conversations::conversation_save,
            commands::conversations::conversation_delete,
            commands::conversations::conversations_import,
            commands::conversations::conversations_clear,
            commands::personalization::chat_personalization,
            commands::personalization::personalization_read_skill,
            commands::personalization::personalization_read_skill_file,
            commands::personalization::personalization_read_agents,
            commands::personalization::personalization_save_agents,
            commands::models::list_models,
            commands::models::model_metadata,
            commands::models::model_context_length,
            commands::models::estimate_model_resources,
            commands::models::cancel_model_scan,
            commands::models::delete_model,
            commands::models::model_deletion_plan,
            commands::models::missing_model_paths,
            commands::model_deletion_journal::model_deletion_journal_begin,
            commands::model_deletion_journal::model_deletion_journal_finish,
            commands::model_deletion_journal::model_deletion_journal_pending,
            commands::models::pick_models_dir,
            commands::models::pick_lora_adapter,
            commands::discover::hf_search_models,
            commands::discover::hf_model_files,
            commands::discover::hf_token_status,
            commands::discover::hf_set_token,
            commands::discover::hf_clear_token,
            commands::discover::hf_check_token,
            commands::discover::hf_open_model_card,
            commands::discover::hf_download_model,
            commands::discover::hf_download_snapshot,
            commands::discover::hf_cancel_download,
            commands::discover::hf_pending_downloads,
            commands::discover::hf_discard_download,
            commands::discover::hf_installed_files,
            commands::discover::hf_installed_snapshots,
            commands::discover::hf_check_model_updates,
            commands::discover::hf_update_model,
            commands::mcp::mcp_list_servers,
            commands::mcp::mcp_save_server,
            commands::mcp::mcp_remove_server,
            commands::mcp::mcp_list_tools,
            commands::mcp::mcp_call_tool,
            commands::mcp::mcp_cancel_tool_call,
            commands::open_targets::open_external_url,
            commands::open_targets::open_path,
            commands::open_targets::reveal_path,
            commands::chat_tools::chat_workspace_info,
            commands::chat_tools::chat_projects,
            commands::chat_tools::chat_project_add,
            commands::chat_tools::chat_project_rename,
            commands::chat_tools::chat_project_set_default_mode,
            commands::chat_tools::chat_new_project_mode,
            commands::chat_tools::chat_set_new_project_mode,
            commands::chat_tools::chat_project_set_instructions,
            commands::chat_tools::chat_project_reorder,
            commands::chat_tools::chat_project_remove,
            commands::chat_tools::chat_workspace_use,
            commands::chat_tools::chat_workspace_set_mode,
            commands::chat_tools::chat_workspace_forget,
            commands::chat_tools::chat_export_markdown,
            commands::chat_tools::chat_export_json,
            commands::chat_tools::chat_tool_call,
            commands::chat_tools::chat_undo_preview,
            commands::chat_tools::chat_file_changes,
            commands::chat_tools::chat_undo,
            commands::chat_tools::chat_web_settings,
            commands::chat_tools::chat_web_update_settings,
            commands::chat_tools::chat_web_acknowledge_removed,
            commands::chat_tools::chat_web_set_key,
            commands::chat_tools::chat_web_clear_key,
            commands::chat_tools::chat_web_call,
            commands::documents::pick_attachment,
            commands::documents::claim_attachment_drop,
            commands::documents::discard_attachment_drop,
            commands::documents::typed_path::list_attachment_directory,
            commands::documents::typed_path::select_typed_attachment,
            commands::documents::read_document_text,
            commands::documents::import_media,
            commands::documents::import_pasted_image,
            commands::documents::resolve_media,
            commands::documents::transcribe_media,
            commands::documents::extract_video_frames,
            commands::documents::cancel_media_operation,
            commands::server::start_server,
            commands::launch::preflight_launch,
            commands::launch::preflight_launch_cancel,
            commands::launch::launch_cancel,
            commands::launch::allow_verification_override,
            commands::server::stop_server,
            commands::server::unload_model,
            commands::sessions::session_list,
            commands::sessions::session_summary_list,
            commands::sessions::session_start,
            commands::sessions::session_stop,
            commands::sessions::session_unload,
            commands::gateway::start_api_server,
            commands::gateway::stop_api_server,
            commands::gateway::api_server_status,
            commands::gateway::set_api_key,
            commands::server::server_activity,
            commands::server::apply_request_settings,
            commands::server::server_status,
            commands::telemetry::dashboard_snapshot,
            commands::telemetry::dashboard_stream,
            commands::telemetry::telemetry_events,
            commands::telemetry::telemetry_clear_events,
            commands::telemetry::telemetry_reset_throughput,
            commands::telemetry::telemetry_terminal_lines,
            commands::telemetry::telemetry_clear_terminal,
            commands::telemetry::telemetry_record_inference,
            commands::telemetry::telemetry_request_start,
            commands::telemetry::telemetry_request_update,
            commands::telemetry::telemetry_request_end,
            commands::benchmark::run_performance_bench,
            commands::benchmark::performance_bench_admission,
            commands::benchmark::bench_cancel,
            commands::benchmark::benchmark_history_list,
            commands::benchmark::benchmark_history_delete,
            commands::benchmark::benchmark_export_csv,
            commands::benchmark::benchmark_export_xlsx,
            commands::benchmark::benchmark_acknowledge_upload,
            commands::benchmark_sharing::benchmark_sharing_configuration,
            commands::benchmark_sharing::benchmark_sharing_prepare,
            commands::benchmark_sharing::benchmark_sharing_begin_verification,
            commands::benchmark_sharing::benchmark_sharing_poll_verification,
            commands::benchmark_sharing::benchmark_sharing_submit,
            commands::benchmark_sharing::benchmark_sharing_cancel,
            commands::benchmark_sharing::benchmark_sharing_owned_list,
            commands::benchmark_sharing::benchmark_sharing_recovery_export,
            commands::benchmark_sharing::benchmark_sharing_recovery_import,
            commands::benchmark_sharing::benchmark_sharing_recovery_copy,
            commands::benchmark_sharing::benchmark_sharing_open_management,
            commands::runtimes::rt_list,
            commands::runtimes::rt_latest,
            commands::runtimes::rt_install,
            commands::runtimes::rt_install_pr,
            commands::runtimes::rt_pr_preview,
            commands::runtimes::rt_export,
            commands::runtimes::rt_import,
            commands::runtimes::rt_cancel,
            commands::runtimes::rt_uninstall,
            commands::runtimes::rt_pending_downloads,
            commands::runtimes::rt_discard_pending_download,
            commands::runtimes::device_profile,
            commands::runtimes::rt_probe
        ])
        // The main window is created hidden (`visible: false` in the
        // configuration) and only shown here, after its webview exists.
        // WebView2 cannot attach to a window that gets minimized while the
        // webview is still being created; the runtime then drops the window but
        // keeps the process, which would leave AioLM running with no window and
        // hand every later launch to that process.
        //
        // On Windows and Linux the app draws its own title bar, so the native
        // frame is removed here, while the window is still hidden, rather than
        // after it appears. The OS keeps resizing from the edges, the Windows
        // drop shadow and rounded corners (`shadow` defaults on), and closing
        // still goes through `CloseRequested`, so the tray setting below keeps
        // working. macOS overlays the webview while retaining its native frame
        // and traffic lights. The frontend reads the actual frame presentation,
        // so failed frame removal keeps native controls without duplicating them.
        .on_page_load(|webview, payload| {
            if webview.label() == "main"
                && matches!(payload.event(), tauri::webview::PageLoadEvent::Started)
            {
                if let Some(state) = webview.app_handle().try_state::<AppState>() {
                    commands::server::clear_frontend_activity(&state);
                }
            }
        })
        .setup(move |app| {
            if let Some(window) = app.get_webview_window("main") {
                if !webview_recovery::configure_main_window(&window, start_minimized)
                    && !start_minimized
                {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            Ok(())
        })
        .build(context)
        .expect("error while building tauri application");

    #[cfg(windows)]
    drop(instance_startup);

    // Entries registered by earlier builds name the executable without the
    // minimized flag, so a user who already turned login-start on would keep
    // seeing the window at sign-in. While login-start is on, rewrite the entry
    // with the current executable path and arguments; it is an idempotent
    // refresh of the same registration.
    if home::is_production_identifier(&app.config().identifier)
        && app.autolaunch().is_enabled().unwrap_or(false)
    {
        if let Err(error) = app.autolaunch().enable() {
            eprintln!("could not refresh the startup registration: {error}");
        }
    }

    // The plugin has now rejected secondary launches. Only the primary may
    // prepare user data; otherwise another launch could stop at a migration
    // error instead of restoring it. Tauri creates the webview in `run`, so
    // this still completes before WebView2 can open the profile being copied.
    while let Err(error) = branding::prepare_desktop_for_identifier(&app.config().identifier) {
        let retry = rfd::MessageDialog::new()
            .set_title("AioLM — Data migration")
            .set_description(format!("{error}\n\nYour original data has been preserved. Resolve the problem and select OK to retry, or Cancel to exit."))
            .set_buttons(rfd::MessageButtons::OkCancel)
            .set_level(rfd::MessageLevel::Error)
            .show();
        if retry != rfd::MessageDialogResult::Ok {
            return;
        }
    }
    if let Err(error) = app.state::<AppState>().init_persistent_api_key() {
        eprintln!("could not initialize persistent API key: {error}");
    }
    window_state::enable_persistence(app.handle());
    // Settle a model deletion the last run left unfinished before anything
    // reads the settings: no command can run yet, and the CLI never does this.
    if let Err(error) = commands::model_deletion_journal::recover() {
        eprintln!("could not settle an unfinished model deletion: {error}");
    }
    // Installers from earlier successful updates outlive the process that
    // launched them; reclaim their staging once no installer can be using it.
    std::thread::spawn(app_update::purge_stale_update_directories);
    // A fresh installation has no model folder yet. Create the one the default
    // configuration points at before the window exists, so the first scan the
    // frontend runs already finds a real (empty) folder rather than a path that
    // does not exist. A folder the user chose themselves is left untouched (see
    // `config::ensure_default_models_dir`), and a folder that cannot be created
    // is not fatal: `list_models` reports why when the models screen asks for
    // it, and the user can still choose another folder. A configuration that
    // cannot be read at all prepares nothing - the frontend's own `get_config`
    // reports that failure rather than this startup quietly standing in for it.
    let startup_config = match config::load_result() {
        Ok(cfg) => {
            if let Err(error) = config::ensure_default_models_dir(&cfg) {
                eprintln!("{error}");
            }
            Some(cfg)
        }
        Err(error) => {
            eprintln!("{error}");
            None
        }
    };

    // Only a configuration that closes to the tray (the default) gets a tray
    // icon, so someone who turned the setting off does not keep one. A
    // minimized login-start launch is the exception: without an icon there
    // would be no way back to the hidden window.
    if let Err(error) = tray::apply(
        app.handle(),
        start_minimized || startup_config.as_ref().is_some_and(|cfg| cfg.close_to_tray),
    ) {
        eprintln!("{error}");
    }
    // A desktop that could not host the tray icon must not leave the login
    // launch invisible with no way to restore it; show the window instead.
    if start_minimized && !tray::is_present(app.handle()) {
        tray::restore_main_window(app.handle());
    }

    // The API listener needs no model and no window, so it starts here rather
    // than from whichever frontend page opens first. It starts after the
    // persistent key above is loaded, so clients keep the key they already
    // have. A port that is taken is logged and leaves the API stopped; the API
    // page shows the stopped state and can start it on another port.
    if let Some(cfg) = startup_config.filter(|cfg| cfg.start_api_on_launch) {
        let handle = app.handle().clone();
        tauri::async_runtime::spawn(async move {
            let state = handle.state::<AppState>();
            if let Err(error) = commands::gateway::start_api_at_launch(&state, &cfg).await {
                eprintln!("could not start the API server at launch: {error}");
            }
        });
    }

    // A force-closed PR build can leave its archive, source tree, CMake tree,
    // staging directory, or activation backup behind. Sweep only exact,
    // age-qualified names, and keep the potentially slow removals off the
    // async runtime so the window can finish starting even if a directory is
    // locked by a compiler or virus scanner.
    tauri::async_runtime::spawn_blocking(runtime::sweep_orphaned_work);
    tauri::async_runtime::spawn(commands::server::idle_watchdog(app.handle().clone()));
    // Status views re-read as soon as a load request is accepted or released,
    // rather than showing no model until their next poll.
    {
        use tauri::Emitter;
        let handle = app.handle().clone();
        app.state::<AppState>()
            .sessions
            .set_launch_listener(std::sync::Arc::new(move || {
                let _ = handle.emit(session::LAUNCH_CHANGED_EVENT, ());
            }));
    }

    app.run(|app_handle, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => tray::restore_main_window(app_handle),
        // Closing the main window hides it to the tray only while the setting
        // says so, and only while there is a tray icon to get it back from: a
        // tray that failed to appear must not swallow the window with no way to
        // restore it. Any other window closes as it always has, and so does the
        // main window whenever the setting is off - the app exits and stops
        // everything it started.
        RunEvent::WindowEvent {
            ref label,
            event: WindowEvent::CloseRequested { ref api, .. },
            ..
        } if label == "main" && closes_to_tray(app_handle) => {
            api.prevent_close();
            webview_recovery::hide_main_window_to_tray(app_handle);
        }
        RunEvent::WindowEvent {
            ref label,
            event: WindowEvent::Destroyed,
            ..
        } if label == "main" => {
            if !webview_recovery::on_main_window_destroyed(app_handle) {
                // A public explorer window must not keep an otherwise closed app alive.
                app_handle.exit(0);
            }
        }
        RunEvent::ExitRequested {
            code: None,
            ref api,
            ..
        } if webview_recovery::should_prevent_exit(app_handle) => {
            api.prevent_exit();
        }
        RunEvent::Exit => {
            window_state::flush(app_handle);
            if let Some(state) = app_handle.try_state::<AppState>() {
                state.begin_normal_exit();
                shutdown_managed_processes(&state);
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::{starts_minimized, START_MINIMIZED};

    #[test]
    fn only_the_login_startup_flag_starts_minimized() {
        assert!(starts_minimized(&[START_MINIMIZED.to_owned()]));
        assert!(starts_minimized(&[
            "C:\\Program Files\\AioLM\\aiolm.exe".to_owned(),
            START_MINIMIZED.to_owned(),
        ]));
        assert!(!starts_minimized(&[]));
        assert!(!starts_minimized(&[
            "--minimized".to_owned(),
            "--start-min=off".to_owned()
        ]));
    }
}
