//! External API listener lifecycle IPC.
//!
//! The listener belongs to the app, not to any model process. These commands
//! never take the global model `operation` mutex, so the API stays
//! controllable while a model is loading, and stopping the API never unloads a
//! model. The legacy Anthropic gateway commands remain as aliases of the same
//! listener.
//! Exit gates report `busy`, listener bind failures `unavailable`, and poisoned
//! state locks `internal`; configuration errors retain their original kind.
use crate::{config, error::AppError, gateway, state::AppState};
use serde::Serialize;
use std::sync::atomic::Ordering;
use tauri::State;

#[derive(Serialize, Clone, PartialEq)]
pub(crate) struct ApiServerStatus {
    pub running: bool,
    /// OpenAI-style base URL, ending in `/v1`. Present only while running.
    pub url: Option<String>,
    /// Persistent local API key clients must present. Available even while
    /// stopped so callers can copy or reset it in advance.
    pub api_key: Option<String>,
    /// The bound port while running, otherwise the port the next start uses.
    pub port: u16,
}

impl std::fmt::Debug for ApiServerStatus {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ApiServerStatus")
            .field("running", &self.running)
            .field("url", &self.url)
            .field("api_key", &self.api_key.as_ref().map(|_| "[REDACTED]"))
            .field("port", &self.port)
            .finish()
    }
}

fn api_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/v1")
}

/// The port saved in the settings, or the product default when the settings
/// cannot be read.
fn configured_port() -> u16 {
    config::load_result()
        .map(|cfg| cfg.port)
        .unwrap_or_else(|_| config::AppConfig::default().port)
}

fn status_of(
    state: &AppState,
    configured_port: impl FnOnce() -> u16,
) -> Result<ApiServerStatus, AppError> {
    let gateway = state
        .gateway
        .lock()
        .map_err(|_| "gateway state lock was poisoned".to_string())?;
    Ok(
        match gateway.as_ref().filter(|handle| handle.is_running()) {
            Some(handle) => ApiServerStatus {
                running: true,
                url: Some(api_url(handle.port)),
                api_key: Some(state.current_api_key().to_string()),
                port: handle.port,
            },
            None => ApiServerStatus {
                running: false,
                url: None,
                api_key: Some(state.current_api_key().to_string()),
                port: configured_port(),
            },
        },
    )
}

/// Start the listener on `port` unless it is already running, in which case
/// the running listener is reported unchanged.
async fn start_api(state: &AppState, port: u16) -> Result<ApiServerStatus, AppError> {
    let _control = state.api_control.lock().await;
    if state.exiting.load(Ordering::Acquire) {
        return Err(AppError::busy("application is exiting"));
    }
    let running = state
        .gateway
        .lock()
        .map_err(|_| "gateway state lock was poisoned".to_string())?
        .as_ref()
        .is_some_and(|handle| handle.is_running());
    if !running {
        let handle = gateway::start_with_telemetry(
            state.model_source(),
            state.api_key.clone(),
            port,
            Some(state.telemetry.clone()),
        )
        .await?;
        publish(state, handle).await?;
        state.telemetry.record_event(
            "info",
            "api",
            None,
            format!("API server listening on 127.0.0.1:{port}"),
        );
    }
    status_of(state, || port)
}

/// Make a freshly started listener the running one, unless the application
/// began exiting in the meantime. Shutdown raises `exiting` before it takes the
/// listener under the same lock, so checking under that lock means shutdown
/// either sees this listener and stops it, or this refuses and stops it here.
async fn publish(state: &AppState, handle: gateway::GatewayHandle) -> Result<(), AppError> {
    let refused = {
        // A poisoned lock still holds a usable slot; refusing to publish would
        // leave a running listener that nothing can stop.
        let mut slot = state
            .gateway
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if state.exiting.load(Ordering::Acquire) {
            Some(handle)
        } else {
            slot.replace(handle);
            None
        }
    };
    match refused {
        Some(handle) => {
            gateway::stop(handle).await;
            Err(AppError::busy("application is exiting"))
        }
        None => Ok(()),
    }
}

/// Stop the listener and its open connections. Model processes are untouched.
async fn stop_api(state: &AppState) -> Result<(), AppError> {
    let _control = state.api_control.lock().await;
    let handle = state
        .gateway
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .take();
    if let Some(handle) = handle {
        gateway::stop(handle).await;
        state
            .telemetry
            .record_event("info", "api", None, "API server stopped");
    }
    Ok(())
}

/// Start the listener at application launch when the saved settings ask for
/// it, on the saved port. Reports `None` when the setting is off. It goes
/// through the same control lock and exit gate as the IPC start, so a start
/// from the API page during launch is not doubled and an exit that began
/// first is not undone.
pub(crate) async fn start_api_at_launch(
    state: &AppState,
    cfg: &config::AppConfig,
) -> Result<Option<ApiServerStatus>, AppError> {
    if !cfg.start_api_on_launch {
        return Ok(None);
    }
    start_api(state, cfg.port).await.map(Some)
}

#[tauri::command]
pub(crate) async fn start_api_server(
    state: State<'_, AppState>,
) -> Result<ApiServerStatus, AppError> {
    start_api(&state, config::load_result()?.port).await
}

#[tauri::command]
pub(crate) async fn stop_api_server(state: State<'_, AppState>) -> Result<(), AppError> {
    stop_api(&state).await
}

#[tauri::command]
pub(crate) fn api_server_status(state: State<'_, AppState>) -> Result<ApiServerStatus, AppError> {
    status_of(&state, configured_port)
}

async fn save_key(
    state: &AppState,
    key: &str,
    configured_port: impl FnOnce() -> u16,
) -> Result<ApiServerStatus, AppError> {
    let _control = state.api_control.lock().await;
    if state.exiting.load(Ordering::Acquire) {
        return Err(AppError::busy("application is exiting"));
    }
    state.set_api_key(key)?;
    status_of(state, configured_port)
}

/// Store the user's API key. An empty key removes it: the listener then
/// accepts requests with any value, or none. Surrounding whitespace is
/// trimmed; keys with inner whitespace, non-ASCII bytes, or more than 256
/// characters are refused, because a client could not send them as one
/// `Authorization` header value.
#[tauri::command]
pub(crate) async fn set_api_key(
    state: State<'_, AppState>,
    key: String,
) -> Result<ApiServerStatus, AppError> {
    let next = crate::state::normalize_api_key(&key).ok_or_else(|| {
        AppError::validation(
            "the API key must be empty, or at most 256 printable ASCII characters without spaces",
        )
    })?;
    save_key(&state, &next, configured_port).await
}

/// Tear the listener down without waiting, for the process-exit path. Model
/// processes are stopped separately.
pub(crate) fn abort_gateway_now(state: &AppState) {
    let handle = state
        .gateway
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .take();
    if let Some(handle) = handle {
        handle.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::Lifecycle;
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    fn client() -> reqwest::Client {
        reqwest::Client::builder().no_proxy().build().unwrap()
    }

    /// Starts the API on a port this test just released. Parallel tests that
    /// start processes can briefly keep a copy of the closed listener, so only
    /// "unavailable" refusals are retried, for a bounded time.
    async fn start_api_on_released_port(state: &AppState, port: u16) -> ApiServerStatus {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            match start_api(state, port).await {
                Ok(status) => return status,
                Err(error)
                    if error.kind == crate::error::ErrorKind::Unavailable
                        && tokio::time::Instant::now() < deadline =>
                {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                Err(error) => panic!("port {port} was not released: {error}"),
            }
        }
    }

    async fn models_status(client: &reqwest::Client, status: &ApiServerStatus) -> u16 {
        client
            .get(format!("{}/models", status.url.as_ref().unwrap()))
            .bearer_auth(status.api_key.as_ref().unwrap())
            .send()
            .await
            .unwrap()
            .status()
            .as_u16()
    }

    fn mark_ready(state: &AppState, url: &str, key: &str, model: &str) {
        let mut server = state.server.lock().unwrap();
        server.lifecycle = Lifecycle::Ready;
        server.url = url.into();
        server.api_key = key.into();
        server.model = model.into();
    }

    fn poison_gateway_slot(state: &AppState) {
        let gateway = state.gateway.clone();
        let result = std::thread::spawn(move || {
            let _slot = gateway.lock().unwrap();
            panic!("synthetic gateway slot poison");
        })
        .join();
        assert!(result.is_err());
    }

    #[test]
    fn a_poisoned_status_slot_reports_internal_without_exposing_a_key() {
        let state = AppState::default();
        poison_gateway_slot(&state);
        let error = status_of(&state, || 8080).unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::Internal);
        assert_eq!(error.message, "gateway state lock was poisoned");
    }

    #[tokio::test]
    async fn a_stopped_api_reports_no_url_with_the_persistent_key_and_configured_port() {
        let state = AppState::default();
        let expected_key = state.current_api_key().to_string();
        let status = status_of(&state, || 8080).unwrap();
        assert_eq!(
            status,
            ApiServerStatus {
                running: false,
                url: None,
                api_key: Some(expected_key.clone()),
                port: 8080,
            }
        );
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(
            json,
            serde_json::json!({"running":false,"url":null,"api_key":expected_key,"port":8080})
        );
    }

    /// Set only for the isolated child run of the zero-model start test.
    const ZERO_MODELS_CHILD: &str = "AIOLM_TEST_GATEWAY_ZERO_MODELS_CHILD";

    /// `/models` also lists the models saved in the settings file, so the
    /// zero-model contract runs in a child test with an empty `AIOLM_HOME`
    /// instead of depending on the developer's own settings. The `_child_only`
    /// suffix marks a test that returns immediately unless the child
    /// environment variable above is set; it is not a normal test case.
    #[test]
    fn the_api_starts_with_zero_models_and_start_is_idempotent() {
        let home = std::env::temp_dir().join(format!(
            "aiolm-gateway-zero-models-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir(&home).unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "commands::gateway::tests::the_api_starts_with_zero_models_child_only",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(ZERO_MODELS_CHILD, "1")
            .env("AIOLM_HOME", &home)
            .output();
        let _ = std::fs::remove_dir_all(&home);
        let output = output.unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success(),
            "{stdout}\n{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            stdout.contains("GATEWAY_ZERO_MODELS_CHILD_DONE"),
            "the isolated child test did not run:\n{stdout}"
        );
    }

    #[tokio::test]
    async fn the_api_starts_with_zero_models_child_only() {
        if std::env::var_os(ZERO_MODELS_CHILD).is_none() {
            return;
        }
        let state = AppState::default();
        let started = start_api(&state, 0).await.unwrap();
        assert!(started.running);
        assert_ne!(started.port, 0);
        assert_eq!(
            started.url.as_deref(),
            Some(format!("http://127.0.0.1:{}/v1", started.port).as_str())
        );
        assert_eq!(started.api_key.as_deref(), Some(&*state.current_api_key()));
        let again = start_api(&state, 0).await.unwrap();
        assert_eq!(again, started, "a second start must not rebind");
        assert_eq!(status_of(&state, || 0).unwrap(), started);
        let models = client()
            .get(format!("{}/models", started.url.as_ref().unwrap()))
            .bearer_auth(&*state.current_api_key())
            .send()
            .await
            .unwrap();
        assert_eq!(models.status(), 200);
        let body: serde_json::Value = models.json().await.unwrap();
        assert_eq!(body, serde_json::json!({"object":"list","data":[]}));
        stop_api(&state).await.unwrap();
        println!("GATEWAY_ZERO_MODELS_CHILD_DONE");
    }

    #[tokio::test]
    async fn stopping_the_api_frees_the_port_and_leaves_models_loaded() {
        let state = AppState::default();
        mark_ready(&state, "http://127.0.0.1:9/v1", "worker-key", "m.gguf");
        let started = start_api(&state, 0).await.unwrap();
        stop_api(&state).await.unwrap();
        stop_api(&state).await.unwrap();
        let stopped = status_of(&state, || 4321).unwrap();
        assert!(!stopped.running && stopped.url.is_none());
        assert_eq!(stopped.api_key.as_deref(), Some(&*state.current_api_key()));
        assert_eq!(stopped.port, 4321);
        {
            let server = state.server.lock().unwrap();
            assert_eq!(server.lifecycle, Lifecycle::Ready);
            assert_eq!(server.model, "m.gguf");
            assert_eq!(server.api_key, "worker-key");
        }
        // The same port can be taken again once the listener is released.
        let restarted = start_api_on_released_port(&state, started.port).await;
        assert_eq!(restarted.port, started.port);
        stop_api(&state).await.unwrap();
    }

    #[tokio::test]
    async fn the_external_key_survives_model_replacement_and_api_restart() {
        let state = AppState::default();
        let first = start_api(&state, 0).await.unwrap();
        let client = client();
        assert_eq!(models_status(&client, &first).await, 200);

        mark_ready(&state, "http://127.0.0.1:9/v1", "worker-key-1", "a.gguf");
        assert_eq!(models_status(&client, &first).await, 200);
        // Replacing the model rotates the private worker key only.
        mark_ready(&state, "http://127.0.0.1:10/v1", "worker-key-2", "b.gguf");
        assert_eq!(models_status(&client, &first).await, 200);

        stop_api(&state).await.unwrap();
        let second = start_api(&state, 0).await.unwrap();
        assert_eq!(second.api_key, first.api_key);
        assert_eq!(models_status(&client, &second).await, 200);

        let private = client
            .get(format!("{}/models", second.url.as_ref().unwrap()))
            .bearer_auth("worker-key-2")
            .send()
            .await
            .unwrap();
        assert_eq!(private.status(), 401, "a worker key must not open the API");
        stop_api(&state).await.unwrap();
    }

    #[tokio::test]
    async fn a_port_that_is_taken_is_reported_and_leaves_the_api_stopped() {
        let state = AppState::default();
        let occupied = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = occupied.local_addr().unwrap().port();
        let error = start_api(&state, port).await.unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::Unavailable);
        assert_eq!(error.code, Some("port_conflict"));
        assert!(
            error.message.contains(&format!("127.0.0.1:{port}")),
            "{error}"
        );
        assert!(!status_of(&state, || port).unwrap().running);
        drop(occupied);
        assert!(start_api_on_released_port(&state, port).await.running);
        stop_api(&state).await.unwrap();
    }

    #[tokio::test]
    async fn the_api_stays_controllable_while_a_model_operation_holds_the_global_lock() {
        let state = AppState::default();
        let _model_operation = state.operation.lock().await;
        let started = tokio::time::timeout(Duration::from_secs(5), start_api(&state, 0))
            .await
            .expect("start must not wait for the model operation")
            .unwrap();
        assert!(started.running);
        tokio::time::timeout(Duration::from_secs(5), stop_api(&state))
            .await
            .expect("stop must not wait for the model operation")
            .unwrap();
    }

    #[tokio::test]
    async fn a_listener_that_finishes_starting_after_exit_began_is_stopped_not_kept() {
        let state = AppState::default();
        let handle = gateway::start(state.model_source(), state.api_key.clone(), 0)
            .await
            .unwrap();
        let listener_task = handle.task_abort_handle();
        // Exit begins between "listener started" and "listener published".
        state.begin_normal_exit();
        let error = publish(&state, handle).await.unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::Busy);
        assert_eq!(error.message, "application is exiting");
        assert!(state.gateway.lock().unwrap().is_none());
        assert!(
            listener_task.is_finished(),
            "the refused listener remained active"
        );
    }

    #[tokio::test]
    async fn launch_leaves_the_api_stopped_unless_the_setting_is_on() {
        let state = AppState::default();
        let off = config::AppConfig {
            port: 0,
            ..Default::default()
        };
        assert_eq!(start_api_at_launch(&state, &off).await.unwrap(), None);
        assert!(!status_of(&state, || 0).unwrap().running);

        let on = config::AppConfig {
            port: 0,
            start_api_on_launch: true,
            ..Default::default()
        };
        let started = start_api_at_launch(&state, &on).await.unwrap().unwrap();
        assert!(started.running);
        assert_eq!(status_of(&state, || 0).unwrap(), started);
        stop_api(&state).await.unwrap();
    }

    #[tokio::test]
    async fn a_launch_start_on_a_taken_port_reports_it_and_leaves_the_api_stopped() {
        let state = AppState::default();
        let occupied = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = occupied.local_addr().unwrap().port();
        let cfg = config::AppConfig {
            port,
            start_api_on_launch: true,
            ..Default::default()
        };
        let error = start_api_at_launch(&state, &cfg).await.unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::Unavailable);
        assert!(!status_of(&state, || port).unwrap().running);
    }

    #[tokio::test]
    async fn a_launch_start_after_exit_began_is_refused() {
        let state = AppState::default();
        state.begin_normal_exit();
        let cfg = config::AppConfig {
            port: 0,
            start_api_on_launch: true,
            ..Default::default()
        };
        let error = start_api_at_launch(&state, &cfg).await.unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::Busy);
        assert!(!status_of(&state, || 0).unwrap().running);
    }

    #[tokio::test]
    async fn a_start_after_exit_began_is_refused() {
        let state = AppState::default();
        state.begin_normal_exit();
        let error = start_api(&state, 0).await.unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::Busy);
        assert_eq!(error.message, "application is exiting");
        assert!(!status_of(&state, || 0).unwrap().running);
    }

    #[tokio::test]
    async fn the_exit_path_drops_the_listener_without_waiting() {
        let state = AppState::default();
        start_api(&state, 0).await.unwrap();
        let listener_task = state
            .gateway
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .task_abort_handle();
        abort_gateway_now(&state);
        assert!(!status_of(&state, || 0).unwrap().running);
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !listener_task.is_finished() {
            assert!(std::time::Instant::now() < deadline, "listener lingered");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    #[tokio::test]
    async fn stopping_recovers_a_poisoned_gateway_slot_and_closes_owned_connections() {
        let state = AppState::default();
        let started = start_api(&state, 0).await.unwrap();
        let listener_task = state
            .gateway
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .task_abort_handle();
        let mut connection = TcpStream::connect(("127.0.0.1", started.port))
            .await
            .unwrap();
        connection
            .write_all(b"GET /v1/models HTTP/1.1\r\n")
            .await
            .unwrap();
        poison_gateway_slot(&state);

        stop_api(&state).await.unwrap();

        let mut byte = [0_u8; 1];
        let closed = tokio::time::timeout(Duration::from_secs(5), connection.read(&mut byte))
            .await
            .unwrap();
        assert!(matches!(closed, Ok(0) | Err(_)), "connection remained open");
        // The OS can reassign the released port to an unrelated listener.
        assert!(
            listener_task.is_finished(),
            "gateway listener remained active"
        );
        assert!(state
            .gateway
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .is_none());
    }

    #[tokio::test]
    async fn aborting_recovers_a_poisoned_gateway_slot_and_releases_its_port() {
        let state = AppState::default();
        let started = start_api(&state, 0).await.unwrap();
        let port = started.port;
        poison_gateway_slot(&state);

        abort_gateway_now(&state);

        assert!(state
            .gateway
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .is_none());
        let listener = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(listener) = TcpListener::bind(("127.0.0.1", port)).await {
                    break listener;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        drop(listener);
    }

    #[test]
    fn debug_output_never_contains_the_api_key() {
        let status = ApiServerStatus {
            running: true,
            url: Some("http://127.0.0.1:8080/v1".into()),
            api_key: Some("sk-secret-value".into()),
            port: 8080,
        };
        let rendered = format!("{status:?}");
        assert!(!rendered.contains("sk-secret-value"));
        assert!(rendered.contains("[REDACTED]"));
    }

    #[tokio::test]
    async fn saving_an_api_key_takes_effect_on_a_running_listener_immediately_and_persists_across_restarts(
    ) {
        let dir = std::env::temp_dir().join(format!("aiolm-gw-save-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let state1 = AppState::default();
        let initial_key = state1.init_api_key_in(&dir).unwrap();
        let started = start_api(&state1, 0).await.unwrap();
        assert_eq!(started.api_key.as_deref(), Some(&*initial_key));
        let client = client();
        let url = format!("{}/models", started.url.as_ref().unwrap());
        assert_eq!(models_status(&client, &started).await, 200);

        let saved_status = save_key(&state1, "typed-replacement-key", || started.port)
            .await
            .unwrap();
        assert!(saved_status.running);
        assert_eq!(saved_status.port, started.port);
        let new_key = saved_status.api_key.clone().unwrap();
        assert_eq!(new_key, "typed-replacement-key");

        // Old key is refused immediately without restarting the listener.
        let stale = client
            .get(&url)
            .bearer_auth(&*initial_key)
            .send()
            .await
            .unwrap();
        assert_eq!(stale.status(), 401);
        assert_eq!(models_status(&client, &saved_status).await, 200);

        stop_api(&state1).await.unwrap();

        let state2 = AppState::default();
        assert_eq!(&*state2.init_api_key_in(&dir).unwrap(), new_key);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn deleting_the_api_key_admits_any_value_and_no_value_at_all() {
        let dir = std::env::temp_dir().join(format!("aiolm-gw-nokey-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let state = AppState::default();
        let initial_key = state.init_api_key_in(&dir).unwrap();
        let started = start_api(&state, 0).await.unwrap();
        let client = client();
        let url = format!("{}/models", started.url.as_ref().unwrap());

        let saved = save_key(&state, "", || started.port).await.unwrap();
        assert_eq!(saved.api_key.as_deref(), Some(""));

        let no_header = client.get(&url).send().await.unwrap();
        assert_eq!(no_header.status(), 200);
        let any_header = client
            .get(&url)
            .bearer_auth("some-arbitrary-value")
            .send()
            .await
            .unwrap();
        assert_eq!(any_header.status(), 200);

        // While a key is set again, a missing header goes back to being refused.
        save_key(&state, &initial_key, || started.port)
            .await
            .unwrap();
        assert_eq!(client.get(&url).send().await.unwrap().status(), 401);

        stop_api(&state).await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn saving_the_api_key_while_stopped_persists_for_the_next_start() {
        let dir =
            std::env::temp_dir().join(format!("aiolm-gw-save-stopped-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let state = AppState::default();
        let initial_key = state.init_api_key_in(&dir).unwrap();
        let saved_status = save_key(&state, "stored-while-stopped", || 8080)
            .await
            .unwrap();
        assert!(!saved_status.running);
        let stored = saved_status.api_key.unwrap();
        assert_ne!(stored, &*initial_key);

        let started = start_api(&state, 0).await.unwrap();
        assert_eq!(started.api_key.as_deref(), Some(stored.as_str()));
        assert_eq!(models_status(&client(), &started).await, 200);

        stop_api(&state).await.unwrap();
        let state2 = AppState::default();
        assert_eq!(&*state2.init_api_key_in(&dir).unwrap(), stored);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_save_after_exit_began_is_refused() {
        let state = AppState::default();
        let before = state.current_api_key();
        state.begin_normal_exit();
        let error = save_key(&state, "whatever", || 0).await.unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::Busy);
        assert_eq!(error.message, "application is exiting");
        assert_eq!(state.current_api_key(), before);
    }
}
