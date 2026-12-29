//! Deterministic counterpart to `tests/smoke.rs`: exercises the same
//! process-spawn / `/health` polling / SSE-streaming path in `server.rs`
//! against a tiny fake `llama-server` fixture (`src/bin/fake-llama-server.rs`)
//! instead of a real multi-GB model. Unlike `smoke.rs` and
//! `runtime_install.rs`, this test always runs in the default `cargo test`
//! gate — it needs no environment variable and no network access, so a
//! regression in the spawn/readiness/streaming plumbing fails CI instead of
//! being masked by the gated tests' early-return "pass".

#[path = "support/fake_runtime.rs"]
mod fake_runtime;

use std::fs;
use std::sync::{Arc, Mutex};

use aiolm_lib::{server, AppConfig, ErrBuf};

/// Copies the compiled fake-llama-server fixture into a throwaway managed
/// runtime directory (`{build}-{backend}/llama-server[.exe]` under an
/// isolated data root) so `server::server_bin` resolves it exactly like a
/// real AioLM-installed runtime. Only runtimes installed in AioLM are ever
/// used, so the fixture must not rely on the removed PATH lookup.
fn stage_fake_managed_runtime() -> tempfile_dir::TempDir {
    let dir = tempfile_dir::TempDir::new();
    let runtime_dir = dir.path().join("runtimes").join("local_fake-cpu");
    std::fs::create_dir_all(&runtime_dir).expect("create fake managed runtime dir");
    let staged_name = if cfg!(windows) {
        "llama-server.exe"
    } else {
        "llama-server"
    };
    fake_runtime::stage(&runtime_dir.join(staged_name)).expect("stage fake llama-server fixture");

    // `runtimes_root()` derives from the data folder; point it at the
    // throwaway root. This test binary is single-threaded at the point this
    // runs (no other test in this file spawns threads that read this
    // variable), so there is no data race with the mutation edition 2024's
    // `set_var` guards against.
    unsafe {
        std::env::set_var("AIOLM_HOME", dir.path());
    }
    dir
}

/// Minimal `tempfile`-alike so this test doesn't need a new dependency: a
/// directory under `std::env::temp_dir()` that removes itself on drop.
mod tempfile_dir {
    use std::path::{Path, PathBuf};

    pub struct TempDir(PathBuf);

    impl TempDir {
        pub fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "aiolm-smoke-fake-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|value| value.as_nanos())
                    .unwrap_or_default()
            ));
            std::fs::create_dir_all(&dir).expect("create temp dir for fake server fixture");
            Self(dir)
        }

        pub fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

#[test]
fn smoke_fake_server_spawn_health_and_chat_stream() {
    // Both successful and failed launches share one isolated runtime in this
    // test so no other test races the process-wide data-root override.
    let _dir = stage_fake_managed_runtime();

    let cfg = AppConfig {
        active_model: "fake-model.gguf".to_string(),
        active_backend: "cpu".to_string(),
        active_build: "local_fake".to_string(),
        port: 18099,
        ngl: 0,
        ctx_size: 512,
        flash_attn: "off".into(),
        ..AppConfig::default()
    };

    let ring = Arc::new(ErrBuf::default());
    let api_key = "fake-smoke-token";
    let mut observed_command = None;
    let server::SpawnedServer {
        child,
        url,
        key_file: api_key_file,
        readiness,
        ..
    } = server::spawn(
        &cfg,
        api_key,
        &ring,
        &aiolm_lib::gpu::ResolvedGpu::default(),
        Some(&mut |program, args| {
            assert!(observed_command.is_none(), "capture must run exactly once");
            observed_command = Some((program.to_owned(), args.to_vec()));
        }),
    )
    .unwrap_or_else(|e| panic!("spawn failed: {e}\nstderr: {}", ring.tail()));
    let (program, captured_args) = observed_command.expect("successful spawn must be captured");
    assert_eq!(
        program,
        std::path::PathBuf::from(server::server_bin(&cfg).unwrap())
    );
    let key_path = api_key_file
        .as_ref()
        .expect("native launch owns a key file");
    assert!(
        key_path.is_file(),
        "capture follows launch resource creation"
    );
    assert!(
        captured_args
            .windows(2)
            .any(|pair| { pair[0] == "--api-key-file" && pair[1] == key_path.to_string_lossy() }),
        "capture must include the final app-owned credential binding"
    );
    let invalid = AppConfig {
        active_build: "missing-runtime".into(),
        ..cfg.clone()
    };
    let mut failed_capture = false;
    assert!(server::spawn(
        &invalid,
        api_key,
        &ring,
        &Default::default(),
        Some(&mut |_, _| failed_capture = true),
    )
    .is_err());
    assert!(
        !failed_capture,
        "a failed launch must not publish a command snapshot"
    );
    let shared = Arc::new(Mutex::new(server::ServerState::default()));
    shared.lock().expect("server state lock").attach_starting(
        child,
        url.clone(),
        api_key.to_string(),
        cfg.active_model.clone(),
        cfg.mmproj.clone(),
        cfg.spec_draft_model.clone(),
    );
    shared.lock().unwrap().engine = Some(aiolm_lib::providers::protocol::EngineInfo::llama(
        &cfg.active_model,
        aiolm_lib::providers::artifacts::Modalities::text_only(),
    ));

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let ready = rt.block_on(async {
        server::wait_ready(shared.clone(), &url, api_key, 20, &ring, readiness).await
    });
    server::cleanup_api_key_file(api_key_file.as_deref());
    if let Err(e) = ready {
        panic!("wait_ready failed against fake server: {e}");
    }

    let base = url.replace("/v1", "");
    let client = reqwest::Client::new();
    let body = serde_json::json!({
        "model": "fake-model",
        "messages": [{"role":"user","content":"Reply with exactly: OK"}],
        "stream": true,
    });
    let got = rt.block_on(async {
        let resp = client
            .post(format!("{base}/v1/chat/completions"))
            .bearer_auth(api_key)
            .json(&body)
            .send()
            .await
            .expect("chat request failed");
        assert!(resp.status().is_success(), "chat HTTP {}", resp.status());
        resp.text().await.expect("read chat response body")
    });
    assert!(
        got.contains("data:"),
        "expected SSE 'data:' frames, got: {got}"
    );
    assert!(
        got.contains("[DONE]"),
        "expected SSE completion marker, got: {got}"
    );

    // These expectations come from the real b12001 llama-server /v1/models,
    // including accumulated aliases rather than an assumed last-wins scalar.
    for (raw, expected) in [
        (vec!["--alias", "served-long"], "served-long"),
        (vec!["-a", "served-short"], "served-short"),
        (
            vec!["--alias", "\u{3000}wide\u{3000}"],
            "\u{3000}wide\u{3000}",
        ),
        (vec!["--alias", "a-first", "-a", "z-last"], "a-first"),
        (
            vec!["--alias", "z-first", "-a", " a-last, z-last,,"],
            "a-last",
        ),
        (vec!["--alias", "kept", "-a", ",,"], "kept"),
        (
            vec!["--alias", "a-first,z-last", "--fake-native-alias-last"],
            "z-last",
        ),
        (vec!["--chat-template", "--alias"], "fake-model.gguf"),
        (
            vec![
                "--alias",
                "kept",
                "--control-vector-layer-range",
                "0",
                "--alias",
            ],
            "kept",
        ),
    ] {
        let reservation = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let case = AppConfig {
            port: reservation.local_addr().unwrap().port(),
            server_args: raw.into_iter().map(str::to_owned).collect(),
            ..cfg.clone()
        };
        drop(reservation);
        let server::SpawnedServer {
            child,
            url: case_url,
            key_file,
            readiness,
            ..
        } = server::spawn(&case, api_key, &ring, &Default::default(), None).unwrap();
        let state = Arc::new(Mutex::new(server::ServerState::default()));
        state.lock().unwrap().attach_starting(
            child,
            case_url.clone(),
            api_key.into(),
            case.active_model.clone(),
            String::new(),
            String::new(),
        );
        state.lock().unwrap().engine = Some(aiolm_lib::providers::protocol::EngineInfo::llama(
            &case.active_model,
            aiolm_lib::providers::artifacts::Modalities::text_only(),
        ));
        let outcome = rt.block_on(async {
            server::wait_ready(state.clone(), &case_url, api_key, 20, &ring, readiness).await?;
            let engine = state.lock().unwrap().engine.clone().unwrap();
            let mut request = serde_json::json!({
                "model": engine.upstream_model,
                "messages": [{"role":"user","content":"Reply OK"}],
                "stream": true,
            });
            aiolm_lib::providers::protocol::adapt_request(
                &engine,
                "chat/completions",
                &mut request,
                aiolm_lib::providers::protocol::RequestDefaultsPolicy::Omit,
            )
            .map_err(|error| error.message)?;
            let response = client
                .post(format!("{case_url}/chat/completions"))
                .bearer_auth(api_key)
                .json(&request)
                .send()
                .await
                .map_err(|error| error.to_string())?;
            let status = response.status();
            let body = response.text().await.map_err(|error| error.to_string())?;
            Ok::<_, String>((engine.upstream_model, status, body))
        });
        let served_model = state.lock().unwrap().model.clone();
        server::kill(&mut state.lock().unwrap().child, None);
        server::cleanup_api_key_file(key_file.as_deref());
        let (upstream, status, body) = outcome.expect("native alias readiness and routing");
        assert_eq!(
            served_model, expected,
            "must not select the preceding decoy"
        );
        assert_eq!(upstream, expected);
        assert!(status.is_success(), "{status}: {body}");
        assert!(body.contains("[DONE]"));
        assert!(key_file.is_none_or(|path| !path.exists()));
    }

    // Config-file mode is not present in the app's argv prediction. Resolve it
    // through the owned endpoint and reject unknown/unusable tasks before Ready.
    // The original server remains alive throughout failure cleanup.
    for (flag, expected_error) in [
        ("--fake-embedding-mode", None),
        ("--fake-rerank-mode", Some("--rerank")),
        ("--fake-invalid-pooling", Some("pooling settings")),
        ("--fake-unverified-task-api", Some("no task was certified")),
        ("--fake-no-generation", Some("did not verify generation")),
    ] {
        let reservation = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let case = AppConfig {
            port: reservation.local_addr().unwrap().port(),
            server_args: vec![flag.into()],
            ..cfg.clone()
        };
        drop(reservation);
        let server::SpawnedServer {
            child,
            url: case_url,
            key_file,
            readiness,
            ..
        } = server::spawn(
            &case,
            api_key,
            &ring,
            &aiolm_lib::gpu::ResolvedGpu::default(),
            None,
        )
        .unwrap();
        let state = Arc::new(Mutex::new(server::ServerState::default()));
        state.lock().unwrap().attach_starting(
            child,
            case_url.clone(),
            api_key.into(),
            case.active_model.clone(),
            String::new(),
            String::new(),
        );
        state.lock().unwrap().engine = Some(aiolm_lib::providers::protocol::EngineInfo::llama(
            &case.active_model,
            aiolm_lib::providers::artifacts::Modalities::text_only(),
        ));
        let outcome = rt.block_on(server::wait_ready(
            state.clone(),
            &case_url,
            api_key,
            20,
            &ring,
            readiness,
        ));
        if let Some(message) = expected_error {
            assert!(outcome.unwrap_err().message.contains(message), "{flag}");
            assert!(
                state.lock().unwrap().child.is_none(),
                "failed verification must reap its owned child"
            );
            assert!(
                std::net::TcpListener::bind(("127.0.0.1", case.port)).is_ok(),
                "failed verification must free its port"
            );
        } else {
            outcome.unwrap();
            let engine = state.lock().unwrap().engine.clone().unwrap();
            assert_eq!(engine.tasks, ["embed"]);
            assert_eq!(engine.chat_supported, Some(false));
            assert!(!engine.tools_auto && !engine.tool_parser);
            server::kill(&mut state.lock().unwrap().child, None);
        }
        server::cleanup_api_key_file(key_file.as_deref());
        assert!(key_file.is_none_or(|path| !path.exists()));
        let healthy = rt
            .block_on(client.get(format!("{base}/health")).send())
            .unwrap();
        assert!(
            healthy.status().is_success(),
            "other server protected during {flag}"
        );
    }

    server::kill(
        &mut shared.lock().expect("server state lock").child,
        Some(ring.clone()),
    );

    // Engines may write their core error to stdout and a much longer API
    // wrapper traceback to stderr. The wrapper must not erase that root error.
    let failing_cfg = AppConfig {
        server_args: vec!["--fake-startup-failure".into()],
        ..cfg
    };
    let server::SpawnedServer {
        child,
        url,
        key_file,
        readiness,
        ..
    } = server::spawn(
        &failing_cfg,
        api_key,
        &ring,
        &aiolm_lib::gpu::ResolvedGpu::default(),
        None,
    )
    .expect("spawn failing engine fixture");
    shared.lock().unwrap().attach_starting(
        child,
        url.clone(),
        api_key.into(),
        failing_cfg.active_model,
        String::new(),
        String::new(),
    );
    let failure = rt
        .block_on(async {
            tokio::time::timeout(
                std::time::Duration::from_secs(10),
                server::wait_ready(shared.clone(), &url, api_key, 20, &ring, readiness),
            )
            .await
        })
        .expect("a failed engine must report promptly")
        .expect_err("the engine must not become ready");
    assert!(
        failure.message.contains("server exited before ready (7)"),
        "{failure}"
    );
    assert!(
        failure
            .message
            .contains("engine core: synthetic allocation failed 🙂"),
        "missing core error: {failure}"
    );
    assert!(
        failure
            .message
            .contains("API wrapper: engine initialization failed"),
        "missing wrapper error: {failure}"
    );
    assert!(failure.message.contains("[REDACTED]"));
    assert!(!failure.message.contains(api_key));
    assert!(
        failure.message.len() < 16384,
        "large process output must stay bounded"
    );
    assert!(shared.lock().unwrap().child.is_none());
    assert!(key_file.as_ref().is_none_or(|path| !path.exists()));

    assert_loaded_binding_survives_served_id(_dir.path());
    rt.block_on(assert_common_serving_benchmarks(_dir.path()));
}

// Keep the launched filesystem bindings after readiness reports a served model ID.
// This shares the existing test's isolated home and managed fake runtime.
struct BindingServerOwner {
    shared: Arc<Mutex<server::ServerState>>,
    ring: Arc<ErrBuf>,
    key_file: Option<std::path::PathBuf>,
    stop_deadline: Option<std::sync::mpsc::Sender<()>>,
    deadline: Option<std::thread::JoinHandle<()>>,
}

impl BindingServerOwner {
    fn cleanup(&mut self) {
        server::kill(
            &mut self.shared.lock().unwrap_or_else(|e| e.into_inner()).child,
            Some(self.ring.clone()),
        );
        server::cleanup_api_key_file(self.key_file.as_deref());
        if let Some(stop) = self.stop_deadline.take() {
            let _ = stop.send(());
        }
        if let Some(deadline) = self.deadline.take() {
            let _ = deadline.join();
        }
    }
}

impl Drop for BindingServerOwner {
    fn drop(&mut self) {
        self.cleanup();
    }
}

struct BindingObservation {
    memory: server::MemoryEstimate,
    stopped_memory: server::MemoryEstimate,
    status: serde_json::Value,
    before_model: String,
    after_model: String,
    loaded_path: String,
    saved_before: serde_json::Value,
    saved_after: serde_json::Value,
    expected_saved: serde_json::Value,
    child_removed: bool,
    key_removed: bool,
    port_released: bool,
    ready: Result<(), String>,
    readers_released: bool,
    #[cfg(windows)]
    tree_exited: bool,
}

fn observe_loaded_binding(root: &std::path::Path) -> Result<BindingObservation, String> {
    let model_root = root.join("loaded-binding-models");
    fs::create_dir(&model_root).map_err(|e| e.to_string())?;
    let primary = model_root.join("loaded-00001-of-00002.gguf");
    let second = model_root.join("loaded-00002-of-00002.gguf");
    let projector = model_root.join("projector.gguf");
    let adapter = model_root.join("adapter.gguf");
    let selected = model_root.join("selected.gguf");
    // Minimal synthetic GGUF headers and sparse lengths, never real model data.
    for (path, mib) in [
        (&primary, 8),
        (&second, 4),
        (&projector, 2),
        (&adapter, 1),
        (&selected, 16),
    ] {
        use std::io::Write;
        let mut file = fs::File::create(path).map_err(|e| e.to_string())?;
        file.write_all(b"GGUF\x03\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0")
            .map_err(|e| e.to_string())?;
        file.set_len(mib * 1024 * 1024).map_err(|e| e.to_string())?;
    }
    let reservation = std::net::TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
    let port = reservation.local_addr().map_err(|e| e.to_string())?.port();
    let loaded = AppConfig {
        models_dir: model_root.to_string_lossy().into_owned(),
        active_model: primary.to_string_lossy().into_owned(),
        mmproj: projector.to_string_lossy().into_owned(),
        active_backend: "cpu".into(),
        active_build: "local_fake".into(),
        port,
        ctx_size: 512,
        parallel: 2,
        ngl: 0,
        flash_attn: "off".into(),
        lora_adapters: vec![aiolm_lib::config::LoraAdapterConfig {
            path: adapter.to_string_lossy().into_owned(),
            scale: 1.0,
            enabled: true,
        }],
        ..Default::default()
    };
    loaded.validate()?;
    // This exercises public server helpers, not desktop launch validation or IPC.
    let selected_cfg = AppConfig {
        active_model: selected.to_string_lossy().into_owned(),
        mmproj: String::new(),
        lora_adapters: Vec::new(),
        ctx_size: 1024,
        parallel: 1,
        ..loaded.clone()
    };
    aiolm_lib::config::save(&selected_cfg)?;
    // Complete normal profile recovery before pinning the selected B baseline.
    let recovered = aiolm_lib::config::load_result()?;
    let saved = aiolm_lib::config::save(&recovered)?;
    let expected_saved = serde_json::to_value(&saved).map_err(|e| e.to_string())?;
    let saved_before =
        serde_json::to_value(aiolm_lib::config::load_result()?).map_err(|e| e.to_string())?;
    let ring = Arc::new(ErrBuf::default());
    let key = "synthetic-binding-token";
    drop(reservation);
    let server::SpawnedServer {
        child,
        url,
        key_file,
        readiness,
        ..
    } = server::spawn(&loaded, key, &ring, &Default::default(), None)?;
    let shared = Arc::new(Mutex::new(server::ServerState::new()));
    {
        let mut state = shared.lock().unwrap_or_else(|e| e.into_inner());
        state.attach_starting(
            child,
            url.clone(),
            key.into(),
            loaded.active_model.clone(),
            loaded.mmproj.clone(),
            String::new(),
        );
        state.engine = Some(aiolm_lib::providers::protocol::EngineInfo::llama(
            &loaded.active_model,
            aiolm_lib::providers::artifacts::Modalities::text_only(),
        ));
    }
    let mut owner = BindingServerOwner {
        shared: shared.clone(),
        ring: ring.clone(),
        key_file,
        stop_deadline: None,
        deadline: None,
    };
    let tree = shared
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .child
        .as_ref()
        .and_then(|child| child.process_handle())
        .ok_or("fixture has no process-tree owner")?;
    let deadline_tree = tree.clone();
    let (stop_deadline, deadline_rx) = std::sync::mpsc::channel();
    owner.deadline = Some(
        std::thread::Builder::new()
            .name("binding-fixture-deadline".into())
            .spawn(move || {
                if deadline_rx
                    .recv_timeout(std::time::Duration::from_secs(20))
                    .is_err()
                {
                    deadline_tree.terminate();
                }
            })
            .map_err(|e| e.to_string())?,
    );
    owner.stop_deadline = Some(stop_deadline);
    let before_model = shared
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .model
        .clone();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    let ready = rt.block_on(async {
        tokio::time::timeout(
            std::time::Duration::from_secs(20),
            server::wait_ready(shared.clone(), &url, key, 20, &ring, readiness),
        )
        .await
        .map_err(|_| "fixture readiness exceeded its existing allowance".to_owned())?
    });
    // wait_ready itself does not set Ready/execution. Reproduce the existing
    // successful caller's publication only after the actual readiness Result.
    let (after_model, status, memory, stopped_memory, teardown) = {
        let mut state = shared.lock().unwrap_or_else(|e| e.into_inner());
        let after_model = state.model.clone();
        if ready.is_ok() {
            state.lifecycle = server::Lifecycle::Ready;
            state.execution = Some(loaded.clone());
        }
        let (status, teardown) =
            aiolm_lib::session::build_status("named-A", "loaded A", &mut state, &ring);
        let memory = server::estimate_status_memory(&saved, &state);
        let live = state.lifecycle;
        state.lifecycle = server::Lifecycle::Stopped;
        let stopped_memory = server::estimate_status_memory(&saved, &state);
        state.lifecycle = live;
        (after_model, status, memory, stopped_memory, teardown)
    };
    drop(teardown);
    let status = serde_json::to_value(status).map_err(|e| e.to_string())?;
    let saved_after =
        serde_json::to_value(aiolm_lib::config::load_result()?).map_err(|e| e.to_string())?;
    // Own all cleanup before any regression assertion, including dropped-future failure.
    owner.cleanup();
    drop(rt);
    let readers_released = Arc::strong_count(&ring) == 2;
    #[cfg(windows)]
    let tree_exited = tree.wait_exited(std::time::Duration::from_secs(10));
    let child_removed = shared
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .child
        .is_none();
    let key_removed = owner.key_file.as_ref().is_some_and(|path| !path.exists());
    let port_released = std::net::TcpListener::bind(("127.0.0.1", port)).is_ok();
    Ok(BindingObservation {
        memory,
        stopped_memory,
        status,
        before_model,
        after_model,
        loaded_path: loaded.active_model,
        saved_before,
        saved_after,
        expected_saved,
        child_removed,
        key_removed,
        port_released,
        ready: ready.map_err(Into::into),
        readers_released,
        #[cfg(windows)]
        tree_exited,
    })
}

fn assert_loaded_binding_survives_served_id(root: &std::path::Path) {
    let observed = observe_loaded_binding(root).expect("owned fixture setup and observations");
    assert!(
        observed.child_removed && observed.key_removed && observed.port_released,
        "fixture cleanup before semantic assertions"
    );
    assert!(
        observed.readers_released,
        "both output reader Arc owners released after teardown"
    );
    #[cfg(windows)]
    assert!(
        observed.tree_exited,
        "owned process tree has no live members"
    );
    eprintln!(
        "binding cleanup: child/key/readers/listener released; readiness={:?}",
        observed.ready
    );
    observed
        .ready
        .expect("actual fake-server readiness, ownership and task confirmation");
    assert_eq!(observed.before_model, observed.loaded_path);
    assert_eq!(
        observed.after_model, observed.loaded_path,
        "readiness must select the launch plan model, not the first advertised model"
    );
    assert_eq!(observed.status["state"], "running");
    assert_eq!(
        observed.status["model"], observed.loaded_path,
        "status must publish the model confirmed from the launch plan"
    );
    assert_eq!(
        observed.status["engine"]["upstream_model"],
        observed.loaded_path
    );
    assert_eq!(
        observed.status["execution"]["active_model"],
        observed.loaded_path
    );
    assert_eq!(observed.saved_before, observed.expected_saved);
    assert_eq!(
        observed.saved_after, observed.expected_saved,
        "all selected B settings remain unchanged"
    );
    eprintln!("binding preconditions: actual readiness PASS; before={}, served={}, status={}, saved whole JSON preserved; memory={:?}", observed.before_model, observed.after_model, observed.status, observed.memory);
    assert_eq!(
        observed.memory.model_mb, 8,
        "live A path remains independent of the served ID"
    );
    assert_eq!(observed.memory.projector_mb, 2);
    assert_eq!(observed.memory.adapters_mb, 1);
    assert_eq!(observed.memory.context_mb, 1);
    assert_eq!(observed.memory.kv_mb, 8);
    assert_eq!(observed.memory.total_mb, 21);
    assert_eq!(observed.memory.source, "filesystem");
    assert_eq!(
        observed.stopped_memory.model_mb, 16,
        "stopped status follows selected B"
    );
    assert_eq!(observed.stopped_memory.projector_mb, 0);
    assert_eq!(observed.stopped_memory.adapters_mb, 0);
}

async fn assert_common_serving_benchmarks(root: &std::path::Path) {
    use aiolm_lib::{performance_bench as bench, providers};
    use std::sync::atomic::{AtomicBool, Ordering};
    let model = root.join("serving-fixture.gguf");
    fs::write(&model, b"GGUF\x03\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0").unwrap();
    let receipt = root.join("serving-requests.jsonl");
    let cfg = AppConfig {
        active_model: model.to_string_lossy().into_owned(),
        active_backend: "cpu".into(),
        active_build: "local_fake".into(),
        ctx_size: 8192,
        parallel: 3,
        ngl: 0,
        server_args: vec![
            "--benchmark-receipt".into(),
            receipt.to_string_lossy().into_owned(),
            "-a".into(),
            "native-benchmark-alias".into(),
        ],
        ..Default::default()
    };
    let request = bench::PerformanceBenchRequest {
        run_id: "native-serving".into(),
        method: Default::default(),
        context_profile: "novel_ko".into(),
        prompt_bytes: vec![256, 4096],
        max_output_tokens: 128,
        concurrencies: vec![1, 2],
        repetitions: 1,
        warmup: false,
        request_usage: false,
    };
    let runtime = bench::RuntimeInfo::prepare(&cfg, &request).await.unwrap();
    let process = Arc::new(Mutex::new(None));
    let complete = bench::run(
        cfg.clone(),
        request.clone(),
        Default::default(),
        Arc::new(AtomicBool::new(false)),
        process.clone(),
        Arc::new(|_| {}),
        runtime,
    )
    .await;
    assert_eq!(complete.status, "complete", "{:?}", complete.message);
    assert_eq!(complete.rows.len(), 4);
    // Short, normally completed responses without usage remain measured.
    assert!(complete
        .rows
        .iter()
        .all(|r| r.output_bytes == 12 * u64::from(r.concurrency)
            && r.e2e_ms > 0.0
            && r.reported_prompt_tokens.is_none()
            && r.reported_completion_tokens.is_none()
            && r.prefill_tokens_per_second.is_none()
            && r.decode_tokens_per_second.is_none()
            && r.tpot_ms.is_none()
            && r.input_sha256_by_request.len() == r.concurrency as usize
            && r.usage_status == "missing"
            && r.finish_reasons == vec!["stop"; r.concurrency as usize]));
    assert!(process.lock().unwrap().is_none());
    assert!(complete
        .args
        .windows(2)
        .any(|args| args == ["--ctx-size", "8192"]));
    assert!(complete
        .args
        .windows(2)
        .any(|args| args == ["--parallel", "3"]));
    assert!(complete
        .args
        .windows(2)
        .any(|args| args == ["--api-key-file", "[redacted]"]));
    let frozen = serde_json::to_value(&complete).unwrap();
    assert_eq!(frozen["provenance"]["method"]["version"], 6);
    assert_eq!(
        frozen["provenance"]["workload"]["cache_policy"],
        "cold_prompt"
    );
    assert_eq!(frozen["provenance"]["workload"]["corpus_version"], 2);
    assert_eq!(frozen["provenance"]["workload"]["warmup"], false);
    let nonce = frozen["provenance"]["workload"]["prompt_nonce"]
        .as_str()
        .unwrap();
    assert_eq!(nonce.len(), 32);
    assert!(nonce
        .bytes()
        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)));
    assert_eq!(frozen["provenance"]["workload"]["request_usage"], false);
    let settings = frozen
        .pointer("/provenance/execution/settings")
        .unwrap()
        .as_array()
        .unwrap();
    let requests: Vec<_> = settings
        .iter()
        .filter(|setting| setting["target"] == "request")
        .map(|setting| (setting["name"].as_str().unwrap(), setting["value"].clone()))
        .collect();
    assert_eq!(
        requests,
        [
            ("max_tokens", serde_json::json!(128)),
            ("stream", serde_json::json!(true)),
            ("temperature", serde_json::json!(0)),
        ]
    );
    let context = settings
        .iter()
        .find(|setting| setting["target"] == "launch" && setting["name"] == "ctx-size")
        .unwrap();
    assert_eq!(context["value"], 8192);
    assert_eq!(context["unit"], "tokens");
    assert_eq!(context["role"], "context.total_tokens");
    let capacity = settings
        .iter()
        .find(|setting| setting["target"] == "launch" && setting["name"] == "parallel")
        .unwrap();
    assert_eq!(capacity["value"], 3);
    assert_eq!(capacity["role"], "concurrency.capacity");
    assert!(!settings.iter().any(|setting| [
        "model",
        "host",
        "port",
        "api-key-file",
        "benchmark-receipt"
    ]
    .contains(&setting["name"].as_str().unwrap())));
    let calls: Vec<serde_json::Value> = fs::read_to_string(&receipt)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert!(!calls
        .iter()
        .any(|call| ["/props", "/tokenize", "/slots"].contains(&call["path"].as_str().unwrap())));
    let chats: Vec<_> = calls
        .iter()
        .filter(|call| call["path"] == "/v1/chat/completions")
        .collect();
    assert_eq!(
        chats.len(),
        7,
        "one unmeasured warm-up, then only the measured batches generate benchmark prompts"
    );
    let (warmup, chats) = chats.split_first().unwrap();
    let warmup_text = warmup["body"]["messages"][0]["content"].as_str().unwrap();
    assert_eq!(
        warmup_text.len(),
        4096,
        "the warm-up uses the largest input size"
    );
    assert_eq!(warmup_text.as_bytes()[0], b'~');
    assert_eq!(warmup_text.as_bytes()[65], b'\n');
    assert_eq!(warmup["body"].as_object().unwrap().len(), 5);
    assert_eq!(warmup["body"]["max_tokens"], 128);
    assert!(
        calls.iter().any(|call| call["path"] == "/completion"),
        "ordinary generation readiness remains enabled"
    );
    let pids: std::collections::BTreeSet<_> = chats
        .iter()
        .map(|call| call["pid"].as_u64().unwrap())
        .collect();
    assert_eq!(
        pids.len(),
        1,
        "one model launch serves every measured point"
    );
    let port = chats[0]["port"].as_u64().unwrap() as u16;
    assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_err());
    use sha2::{Digest, Sha256};
    let mut transmitted = std::collections::BTreeMap::new();
    for call in chats {
        let body = call["body"].as_object().unwrap();
        assert_eq!(body.len(), 5, "no saved defaults or vendor-only fields");
        assert_eq!(body["model"], "native-benchmark-alias");
        assert_eq!(body["temperature"], 0);
        assert_eq!(body["max_tokens"], 128);
        assert_eq!(body["stream"], true);
        let text = body["messages"][0]["content"].as_str().unwrap();
        assert!([256, 4096].contains(&text.len()));
        assert!(matches!(text.as_bytes()[0], b'A' | b'B'));
        assert_eq!(text.as_bytes()[65], b'\n');
        assert!(
            transmitted
                .insert(format!("{:x}", Sha256::digest(text.as_bytes())), text)
                .is_none(),
            "every point and slot sends a distinct prompt"
        );
    }
    assert_eq!(transmitted.len(), 6);
    for row in frozen["rows"].as_array().unwrap() {
        let hashes = row["input_sha256_by_request"].as_array().unwrap();
        assert_eq!(hashes.len(), row["concurrency"].as_u64().unwrap() as usize);
        for (slot, hash) in hashes.iter().enumerate() {
            let text = transmitted[hash.as_str().unwrap()];
            assert_eq!(text.len(), row["input_bytes"].as_u64().unwrap() as usize);
            assert_eq!(text.as_bytes()[0], b'A' + slot as u8);
        }
        if row["concurrency"] == 1 && row["repetition"] == 1 {
            let descriptor = frozen["provenance"]["workload"]["inputs"]
                .as_array()
                .unwrap()
                .iter()
                .find(|input| input["bytes"] == row["input_bytes"])
                .unwrap();
            assert_eq!(descriptor["sha256"], hashes[0]);
        }
    }

    // EOF and SSE errors preserve only earlier, fully completed batches.
    let short = bench::PerformanceBenchRequest {
        run_id: "partial-serving".into(),
        prompt_bytes: vec![256],
        concurrencies: vec![1],
        repetitions: 2,
        warmup: false,
        ..request.clone()
    };
    for flag in ["--benchmark-second-eof", "--benchmark-second-error"] {
        let failure_cfg = AppConfig {
            server_args: vec![flag.into()],
            ..cfg.clone()
        };
        let runtime = bench::RuntimeInfo::prepare(&failure_cfg, &short)
            .await
            .unwrap();
        let partial = bench::run(
            failure_cfg,
            short.clone(),
            Default::default(),
            Arc::new(AtomicBool::new(false)),
            process.clone(),
            Arc::new(|_| {}),
            runtime,
        )
        .await;
        assert_eq!(partial.status, "partial", "{flag}: {:?}", partial.message);
        assert_eq!(partial.rows.len(), 1);
        assert_eq!(partial.rows[0].repetition, 1);
        assert_eq!(partial.rows[0].output_bytes, 12);
        assert!(partial.message.as_deref().unwrap().contains("repetition 2"));
        assert!(process.lock().unwrap().is_none());
    }

    // Counts are observations, not proof of the cap; omission and early EOS
    // succeed even when they occur after a previously completed row.
    let scenario = |flags: &[&str], fault_after: usize| AppConfig {
        server_args: flags
            .iter()
            .map(|flag| (*flag).to_owned())
            .chain([
                "--benchmark-fault-after".to_owned(),
                fault_after.to_string(),
            ])
            .collect(),
        ..cfg.clone()
    };
    let unequal_request = bench::PerformanceBenchRequest {
        run_id: "unequal-serving".into(),
        prompt_bytes: vec![256],
        concurrencies: vec![1, 2],
        repetitions: 1,
        warmup: false,
        ..request.clone()
    };
    for (label, server, measured, bytes, count, usage) in [
        (
            "unequal counts",
            scenario(&["--benchmark-unequal-counts"], 1),
            unequal_request.clone(),
            24,
            Some(256),
            "complete",
        ),
        (
            "missing counter",
            scenario(&["--benchmark-missing-usage"], 1),
            short.clone(),
            12,
            None,
            "missing",
        ),
        (
            "early EOS",
            scenario(&["--benchmark-early-eos"], 1),
            short.clone(),
            1,
            Some(1),
            "complete",
        ),
        (
            "DONE without output",
            scenario(&["--benchmark-done-only"], 1),
            short.clone(),
            0,
            None,
            "missing",
        ),
    ] {
        let runtime = bench::RuntimeInfo::prepare(&server, &measured)
            .await
            .unwrap();
        let result = bench::run(
            server,
            measured,
            Default::default(),
            Arc::new(AtomicBool::new(false)),
            process.clone(),
            Arc::new(|_| {}),
            runtime,
        )
        .await;
        assert_eq!(result.status, "complete", "{label}: {:?}", result.message);
        assert_eq!(result.rows.len(), 2, "{label}");
        assert_eq!(result.rows[0].output_bytes, 12, "{label}");
        let row = &result.rows[1];
        assert_eq!(row.output_bytes, bytes, "{label}");
        assert_eq!(row.reported_completion_tokens, count, "{label}");
        assert_eq!(row.usage_status, usage, "{label}");
        if bytes == 0 {
            assert!(row.first_output_ms.is_none());
            assert!(row.prefill_tokens_per_second.is_none());
            assert!(row.decode_tokens_per_second.is_none());
            assert!(row.tpot_ms.is_none());
        } else {
            assert_eq!(row.finish_reasons, vec!["stop"; row.concurrency as usize]);
        }
        assert!(row.e2e_ms > 0.0);
        assert!(process.lock().unwrap().is_none());
    }
    // An engine that accepts the standard usage field reports token counters.
    let usage_request = bench::PerformanceBenchRequest {
        run_id: "usage-serving".into(),
        repetitions: 1,
        request_usage: true,
        ..short.clone()
    };
    let usage_receipt = root.join("usage-serving-requests.jsonl");
    let usage_cfg = AppConfig {
        server_args: vec![
            "--benchmark-receipt".into(),
            usage_receipt.to_string_lossy().into_owned(),
        ],
        ..cfg.clone()
    };
    let runtime = bench::RuntimeInfo::prepare(&usage_cfg, &usage_request)
        .await
        .unwrap();
    let reported = bench::run(
        usage_cfg,
        usage_request,
        Default::default(),
        Arc::new(AtomicBool::new(false)),
        process.clone(),
        Arc::new(|_| {}),
        runtime,
    )
    .await;
    assert_eq!(reported.status, "complete", "{:?}", reported.message);
    let usage_calls: Vec<serde_json::Value> = fs::read_to_string(&usage_receipt)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let usage_chats: Vec<_> = usage_calls
        .iter()
        .filter(|call| call["path"] == "/v1/chat/completions")
        .collect();
    assert_eq!(
        usage_chats.len(),
        2,
        "one unmeasured warm-up, then exactly the measured inference"
    );
    assert!(
        usage_chats[0]["body"].get("stream_options").is_none(),
        "the warm-up never negotiates optional usage"
    );
    assert_eq!(
        usage_chats[0]["body"]["messages"][0]["content"]
            .as_str()
            .unwrap()
            .as_bytes()[0],
        b'~'
    );
    assert_eq!(usage_chats[1]["body"]["max_tokens"], 128);
    assert_eq!(
        usage_chats[1]["body"]["stream_options"]["include_usage"],
        true
    );
    assert_eq!(
        usage_chats[1]["body"]["messages"][0]["content"]
            .as_str()
            .unwrap()
            .as_bytes()[65],
        b'\n'
    );
    let row = &reported.rows[0];
    assert_eq!(row.reported_prompt_tokens, Some(3));
    assert_eq!(row.reported_completion_tokens, Some(2));
    assert_eq!(row.usage_status, "complete");
    assert!(row
        .prefill_tokens_per_second
        .is_some_and(|rate| rate.is_finite() && rate > 0.0));
    assert!(row
        .decode_tokens_per_second
        .is_some_and(|rate| rate.is_finite() && rate > 0.0));
    assert!(row
        .tpot_ms
        .is_some_and(|duration| duration.is_finite() && duration > 0.0));
    // The owned server tree is sampled on every supported desktop platform.
    assert!(row.peak_memory_bytes.is_some_and(|bytes| bytes > 0));
    let frozen = serde_json::to_value(&reported).unwrap();
    assert_eq!(frozen["provenance"]["workload"]["request_usage"], true);
    assert!(frozen["provenance"]["execution"]["settings"]
        .as_array()
        .unwrap()
        .iter()
        .any(
            |setting| setting["name"] == "stream_options.include_usage" && setting["value"] == true
        ));
    // A first measured batch may wholly reject optional usage. The retry
    // keeps exactly those prompts and all later points keep usage disabled.
    let negotiation_request = bench::PerformanceBenchRequest {
        run_id: "negotiated-serving".into(),
        concurrencies: vec![2],
        request_usage: true,
        ..short.clone()
    };
    let negotiation_receipt = root.join("negotiated-serving-requests.jsonl");
    let negotiation_cfg = AppConfig {
        server_args: vec![
            "--benchmark-reject-usage".into(),
            "--benchmark-receipt".into(),
            negotiation_receipt.to_string_lossy().into_owned(),
        ],
        ..cfg.clone()
    };
    let runtime = bench::RuntimeInfo::prepare(&negotiation_cfg, &negotiation_request)
        .await
        .unwrap();
    let negotiated = bench::run(
        negotiation_cfg,
        negotiation_request.clone(),
        Default::default(),
        Arc::new(AtomicBool::new(false)),
        process.clone(),
        Arc::new(|_| {}),
        runtime,
    )
    .await;
    assert_eq!(negotiated.status, "complete", "{:?}", negotiated.message);
    assert_eq!(negotiated.rows.len(), 2);
    let wire: Vec<serde_json::Value> = fs::read_to_string(&negotiation_receipt)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .filter(|call: &serde_json::Value| call["path"] == "/v1/chat/completions")
        .collect();
    assert_eq!(wire.len(), 7);
    let (warmup, wire) = wire.split_first().unwrap();
    assert!(
        warmup["body"].get("stream_options").is_none(),
        "the warm-up is not the usage negotiation"
    );
    assert!(wire[..2]
        .iter()
        .all(|call| call["body"]["stream_options"]["include_usage"] == true));
    assert!(wire[2..]
        .iter()
        .all(|call| call["body"].get("stream_options").is_none()));
    let prompts = |calls: &[serde_json::Value]| {
        calls
            .iter()
            .map(|call| {
                call["body"]["messages"][0]["content"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            })
            .collect::<std::collections::BTreeSet<_>>()
    };
    assert_eq!(
        prompts(&wire[..2]),
        prompts(&wire[2..4]),
        "an entirely rejected optional-field batch retries the same point inputs"
    );
    assert!(prompts(&wire[..2]).is_disjoint(&prompts(&wire[4..])));
    let negotiated_json = serde_json::to_value(&negotiated).unwrap();
    assert_eq!(
        negotiated_json["provenance"]["workload"]["request_usage"],
        false
    );
    assert!(negotiated_json["provenance"]["execution"]["settings"]
        .as_array()
        .unwrap()
        .iter()
        .all(|setting| setting["name"] != "stream_options.include_usage"));
    assert!(process.lock().unwrap().is_none());

    // Mixed acceptance must not duplicate already accepted inference; a
    // later point rejection must not silently renegotiate a frozen policy.
    for (flag, concurrencies, expected_status, expected_rows, expected_calls) in [
        // Each count includes the one unmeasured warm-up.
        ("--benchmark-mixed-usage", vec![2], "failed", 0, 3),
        ("--benchmark-late-reject-usage", vec![1], "partial", 1, 3),
    ] {
        let receipt = root.join(format!("{flag}.jsonl"));
        let server = AppConfig {
            server_args: vec![
                flag.into(),
                "--benchmark-receipt".into(),
                receipt.to_string_lossy().into_owned(),
            ],
            ..cfg.clone()
        };
        let measured = bench::PerformanceBenchRequest {
            concurrencies,
            ..negotiation_request.clone()
        };
        let runtime = bench::RuntimeInfo::prepare(&server, &measured)
            .await
            .unwrap();
        let result = bench::run(
            server,
            measured,
            Default::default(),
            Arc::new(AtomicBool::new(false)),
            process.clone(),
            Arc::new(|_| {}),
            runtime,
        )
        .await;
        assert_eq!(
            result.status, expected_status,
            "{flag}: {:?}",
            result.message
        );
        assert_eq!(result.rows.len(), expected_rows);
        let calls = fs::read_to_string(receipt)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap())
            .filter(|call| call["path"] == "/v1/chat/completions")
            .count();
        assert_eq!(calls, expected_calls, "no retry after accepted inference");
        assert!(process.lock().unwrap().is_none());
    }

    // A second run has a fresh nonce and no workload warmup, even with the
    // same input grid and run label.
    let repeat_receipt = root.join("repeat-serving-requests.jsonl");
    let repeated_cfg = AppConfig {
        server_args: vec![
            "--benchmark-receipt".into(),
            repeat_receipt.to_string_lossy().into_owned(),
        ],
        ..cfg.clone()
    };
    let runtime = bench::RuntimeInfo::prepare(&repeated_cfg, &request)
        .await
        .unwrap();
    let repeated = bench::run(
        repeated_cfg,
        request.clone(),
        Default::default(),
        Arc::new(AtomicBool::new(false)),
        process.clone(),
        Arc::new(|_| {}),
        runtime,
    )
    .await;
    assert_eq!(repeated.status, "complete", "{:?}", repeated.message);
    let repeated_json = serde_json::to_value(&repeated).unwrap();
    assert_ne!(
        repeated_json["provenance"]["workload"]["prompt_nonce"].as_str(),
        Some(nonce)
    );
    for row in repeated_json["rows"].as_array().unwrap() {
        for hash in row["input_sha256_by_request"].as_array().unwrap() {
            assert!(!transmitted.contains_key(hash.as_str().unwrap()));
        }
    }
    assert!(process.lock().unwrap().is_none());

    // Cancel after the second measured request (behind the warm-up) reaches the
    // actual child, not at a phase event.
    let cancel_receipt = root.join("cancel-serving-requests.jsonl");
    let cancel_cfg = AppConfig {
        server_args: vec![
            "--benchmark-second-stall".into(),
            "--benchmark-receipt".into(),
            cancel_receipt.to_string_lossy().into_owned(),
        ],
        ..cfg
    };
    let runtime = bench::RuntimeInfo::prepare(&cancel_cfg, &short)
        .await
        .unwrap();
    let cancel = Arc::new(AtomicBool::new(false));
    let trigger = cancel.clone();
    let canceller = tokio::spawn(async move {
        tokio::time::timeout(std::time::Duration::from_secs(15), async {
            loop {
                let calls = fs::read_to_string(&cancel_receipt).unwrap_or_default();
                if calls
                    .lines()
                    .filter(|line| line.contains("/v1/chat/completions"))
                    .count()
                    >= 3
                {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("second measured request reached the child");
        trigger.store(true, Ordering::Release);
    });
    let cancelled = bench::run(
        cancel_cfg,
        short,
        Default::default(),
        cancel,
        process.clone(),
        Arc::new(|_| {}),
        runtime,
    )
    .await;
    canceller.await.unwrap();
    assert_eq!(cancelled.status, "cancelled", "{:?}", cancelled.message);
    assert_eq!(cancelled.rows.len(), 1);
    assert_eq!(cancelled.rows[0].input_sha256_by_request.len(), 1);
    assert!(process.lock().unwrap().is_none());

    // A synthetic interpreter exercises the real built-in Python launch command.
    // This fixture asserts adapter plumbing, never installed-engine inference.
    let provider = if cfg!(target_os = "macos") {
        providers::ProviderId::MlxVlm
    } else {
        providers::ProviderId::Vllm
    };
    if provider.availability().supported {
        use providers::python_env::{InstallationKind, ProbeRecord, PythonRuntimeManifest};
        let snapshot = root.join("serving-python-model");
        fs::create_dir(&snapshot).unwrap();
        fs::write(
            snapshot.join("config.json"),
            br#"{"model_type":"qwen2","architectures":["Qwen2ForCausalLM"]}"#,
        )
        .unwrap();
        fs::write(snapshot.join("tokenizer.json"), b"{}").unwrap();
        fs::write(
            snapshot.join("tokenizer_config.json"),
            br#"{"chat_template":"{{ messages }}"}"#,
        )
        .unwrap();
        fs::write(snapshot.join("model.safetensors"), b"synthetic weights").unwrap();
        let directory = providers::python_env::providers_root()
            .join(provider.as_str())
            .join("serving-fixture");
        fs::create_dir_all(&directory).unwrap();
        let manifest = PythonRuntimeManifest {
            format: 1,
            provider,
            id: "serving-fixture".into(),
            kind: InstallationKind::External,
            python: env!("CARGO_BIN_EXE_fake-llama-server").into(),
            requested_version: None,
            probe: Some(ProbeRecord {
                // Synthetic installed-version metadata; no real Python engine runs.
                version: "0.31.0".into(),
                accelerator: "cpu".into(),
                architectures: vec!["Qwen2ForCausalLM".into()],
                generation_architectures: vec!["Qwen2ForCausalLM".into()],
                model_types: vec!["qwen2".into()],
                package_scan: 1,
                ..Default::default()
            }),
        };
        fs::write(
            directory.join("aiolm-provider-runtime.json"),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
        let python_cfg = AppConfig {
            active_provider: provider.as_str().into(),
            active_runtime: manifest.id,
            active_model: snapshot.to_string_lossy().into_owned(),
            ..Default::default()
        };
        let python_request = bench::PerformanceBenchRequest {
            run_id: "python-serving".into(),
            prompt_bytes: vec![256],
            concurrencies: vec![1, 2],
            repetitions: 1,
            warmup: false,
            ..request
        };
        let prepared = bench::RuntimeInfo::prepare(&python_cfg, &python_request)
            .await
            .unwrap();
        let result = bench::run(
            python_cfg,
            python_request,
            Default::default(),
            Arc::new(AtomicBool::new(false)),
            process.clone(),
            Arc::new(|_| {}),
            prepared,
        )
        .await;
        assert_eq!(result.status, "complete", "{:?}", result.message);
        assert_eq!(result.rows.len(), 2);
        assert!(result.rows.iter().all(|r| r.usage_status == "missing"
            && r.output_bytes == u64::from(r.concurrency) * 12
            && r.reported_completion_tokens.is_none()
            && r.prefill_tokens_per_second.is_none()
            && r.decode_tokens_per_second.is_none()
            && r.tpot_ms.is_none()
            && r.input_sha256_by_request.len() == r.concurrency as usize
            && r.finish_reasons == vec!["stop"; r.concurrency as usize]));
        let recorded = serde_json::to_value(&result).unwrap();
        assert_eq!(recorded["provenance"]["method"]["version"], 6);
        assert_eq!(recorded["provenance"]["workload"]["request_usage"], false);
        let settings: Vec<_> = recorded["provenance"]["execution"]["settings"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|setting| setting["target"] == "request")
            .map(|setting| (setting["name"].as_str().unwrap(), setting["value"].clone()))
            .collect();
        assert_eq!(
            settings,
            [
                ("max_tokens", serde_json::json!(128)),
                ("stream", serde_json::json!(true)),
                ("temperature", serde_json::json!(0)),
            ]
        );
        assert!(process.lock().unwrap().is_none());
    }
}
