use super::args::{parse_command, CliCommand};
use super::commands::run_interruptible;
use super::commands::HeadlessUse;
use super::configure::apply_config_override;
use super::lifecycle::status_health_path;
use super::logs::{append_log_chunk, read_bounded_log, MAX_HEADLESS_LOG_BYTES};
use super::output::help_value;
use super::process::{
    process_image_path, process_is_alive, process_is_llama_server, process_matches_executable,
};
use super::redact::redact_json;
use super::state::{
    configured_server_url, read_first_state, recorded_server_port, serialized_state,
    state_paths_for, validate_state_url, CommandLock, HeadlessFileBindings, HeadlessState,
};
use aiolm_lib::config;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::{env, fs};

#[cfg(windows)]
use super::isolate_standard_handles;
#[cfg(any(windows, unix))]
use super::process::terminate_pid;
#[cfg(unix)]
use super::process::wait_for_process_exit;
#[cfg(windows)]
use super::process::HEADLESS_CREATION_FLAGS;
#[cfg(target_os = "linux")]
use super::process::{owned_server_executable, state_process_is_managed};
#[cfg(target_os = "linux")]
use aiolm_lib::server;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(target_os = "linux")]
use std::path::Path;
#[cfg(any(windows, target_os = "linux"))]
use std::process::Command;
#[cfg(any(windows, unix))]
use std::process::Stdio;

#[cfg(windows)]
#[test]
fn detached_child_does_not_retain_cli_output() {
    let path = env::temp_dir().join(format!("aiolm-stdio-{}.pid", uuid::Uuid::new_v4()));
    let mut command = Command::new(env::current_exe().unwrap());
    command
        .args(["--ignored", "--exact", "tests::detached_stdio_fixture"])
        .env("AIOLM_STDIO_FIXTURE_PID", &path);
    let (send, receive) = std::sync::mpsc::channel();
    let reader = std::thread::spawn(move || {
        let _ = send.send(command.output());
    });
    let result = receive.recv_timeout(std::time::Duration::from_secs(3));
    if let Ok(pid) = fs::read_to_string(&path) {
        let _ = terminate_pid(pid.trim().parse().unwrap());
    }
    let _ = fs::remove_file(path);
    reader.join().unwrap();
    assert!(result
        .expect("detached child retained CLI output")
        .unwrap()
        .status
        .success());
}

#[cfg(windows)]
#[test]
#[ignore = "subprocess fixture for detached CLI output"]
fn detached_stdio_fixture() {
    let Some(path) = env::var_os("AIOLM_STDIO_FIXTURE_PID") else {
        return;
    };
    isolate_standard_handles().unwrap();
    let child = Command::new("cmd")
        .args(["/D", "/C", "ping -n 11 127.0.0.1 > nul"])
        .creation_flags(HEADLESS_CREATION_FLAGS)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    fs::write(path, child.id().to_string()).unwrap();
    drop(child);
}

#[test]
fn provider_options_round_trip_typed_vllm_and_mlx_maps() {
    // Paths need not exist and no engine is probed: settings for an engine
    // this host cannot run remain editable.
    let options = json!({
        "vllm": {
            "runner": "generate", "max_model_len": 32768, "gpu_memory_utilization": 0.85,
            "enable_prefix_caching": false, "limit_mm_per_prompt": {"image": 2},
            "enable_auto_tool_choice": true, "tool_call_parser": "hermes", "temperature": 0.7,
            "lora_adapters": [{"name": "style", "path": "/synthetic/adapters/style"}],
            "request_lora": "style", "max_lora_rank": 32,
            "extra_args": ["--disable-log-requests"], "trust_remote_code": false
        },
        "mlx-vlm": {
            "embedding_model": "/synthetic/models/embedder", "kv_bits": 4, "kv_quant_scheme": "uniform",
            "draft_model": "/synthetic/models/draft", "draft_kind": "mtp", "enable_thinking": true,
            "lora_adapters": [{"name": "solo", "path": "/synthetic/adapters/solo"}]
        }
    });
    let mut cfg = config::AppConfig::default();
    apply_config_override(&mut cfg, "provider_options", &options.to_string())
        .expect("schema-valid options should be accepted");
    let saved = serde_json::to_value(&cfg).unwrap();
    assert_eq!(saved["provider_options"], options);
    let reloaded: config::AppConfig = serde_json::from_value(saved).unwrap();
    assert_eq!(
        serde_json::to_value(&reloaded.provider_options).unwrap(),
        options
    );

    // An empty map clears every provider's options.
    apply_config_override(&mut cfg, "provider_options", "{}").unwrap();
    assert!(cfg.provider_options.is_empty());
}

#[test]
fn provider_options_reject_invalid_maps_without_partial_changes() {
    let mut cfg = config::AppConfig::default();
    apply_config_override(
        &mut cfg,
        "provider_options",
        r#"{"vllm":{"max_num_seqs":8}}"#,
    )
    .unwrap();
    let before = serde_json::to_value(&cfg).unwrap();
    for value in [
        "{not json",
        r#"["vllm"]"#,
        r#"{"vllm":[1]}"#,
        r#"{"sglang":{}}"#,
        r#"{"llama.cpp":{"ctx_size":4096}}"#,
        r#"{" vllm":{}}"#,
        r#"{"vllm":{"max_num_seqs":16},"mlx-vlm":{"no_such_option":1}}"#,
        r#"{"vllm":{"max_model_len":"long"}}"#,
        r#"{"vllm":{"gpu_memory_utilization":2}}"#,
        r#"{"vllm":{"runner":"train"}}"#,
        r#"{"vllm":{"trust_remote_code":true}}"#,
        r#"{"vllm":{"extra_args":["--port=9000"]}}"#,
        r#"{"vllm":{"extra_args":["--max-model-len=4"]}}"#,
        r#"{"vllm":{"draft_model":"/synthetic/draft"}}"#,
        r#"{"vllm":{"request_lora":"missing"}}"#,
        r#"{"vllm":{"enable_auto_tool_choice":true}}"#,
        r#"{"mlx-vlm":{"lora_adapters":[{"name":"a","path":"/x"},{"name":"b","path":"/y"}]}}"#,
        r#"{"mlx-vlm":{"lora_adapters":[{"name":"bad name","path":"/x"}]}}"#,
    ] {
        assert!(
            apply_config_override(&mut cfg, "provider_options", value).is_err(),
            "{value} must be rejected"
        );
        assert_eq!(
            serde_json::to_value(&cfg).unwrap(),
            before,
            "{value} changed the configuration"
        );
    }
}

#[test]
fn config_set_preserves_keep_all_and_disabled_top_k() {
    let mut cfg = config::AppConfig::default();
    apply_config_override(&mut cfg, "keep", "-1").unwrap();
    apply_config_override(&mut cfg, "top_k", "0").unwrap();
    apply_config_override(&mut cfg, "temperature", "1.5").unwrap();
    cfg.normalize();
    cfg.validate().unwrap();
    assert_eq!(cfg.keep, -1);
    assert_eq!(cfg.top_k, 0);
    assert_eq!(cfg.temperature, 1.5);
}

#[test]
fn config_set_context_and_batches_reject_values_that_would_be_silently_replaced() {
    let mut cfg = config::AppConfig::default();
    assert!(apply_config_override(&mut cfg, "ctx_size", "256").is_err());
    apply_config_override(&mut cfg, "ctx_size", "0").unwrap();
    assert_eq!(cfg.ctx_size, 0);
    apply_config_override(&mut cfg, "ctx_size", "512").unwrap();
    assert_eq!(cfg.ctx_size, 512);
    assert!(apply_config_override(&mut cfg, "ubatch_size", "4096").is_err());
    assert_eq!(cfg.ubatch_size, 512);
    assert!(apply_config_override(&mut cfg, "batch_size", "128").is_err());
    assert_eq!(cfg.batch_size, 2048);
    cfg.runtime_defaults = vec!["ubatch_size".into()];
    apply_config_override(&mut cfg, "batch_size", "128").unwrap();
    assert_eq!(cfg.batch_size, 128);
    assert_eq!(cfg.ubatch_size, 512);
    assert_eq!(cfg.runtime_defaults, vec!["ubatch_size"]);
    cfg.runtime_defaults = vec!["batch_size".into()];
    apply_config_override(&mut cfg, "ubatch_size", "1024").unwrap();
    assert_eq!(cfg.batch_size, 128);
    assert_eq!(cfg.ubatch_size, 1024);
    assert_eq!(cfg.runtime_defaults, vec!["batch_size"]);
}

#[test]
fn config_set_rejects_zero_idle_sleep_without_rewriting_saved_values() {
    let mut cfg = config::AppConfig {
        sleep_idle_seconds: 0,
        ..Default::default()
    };
    assert!(apply_config_override(&mut cfg, "sleep_idle_seconds", "0").is_err());
    assert_eq!(cfg.sleep_idle_seconds, 0);
    assert!(apply_config_override(&mut cfg, "sleep_idle_seconds", "-2").is_err());
    apply_config_override(&mut cfg, "sleep_idle_seconds", "1").unwrap();
    assert_eq!(cfg.sleep_idle_seconds, 1);
    apply_config_override(&mut cfg, "sleep_idle_seconds", "-1").unwrap();
    assert_eq!(cfg.sleep_idle_seconds, -1);
}

#[test]
fn config_set_accepts_safe_typed_fields() {
    let mut cfg = config::AppConfig::default();
    apply_config_override(&mut cfg, "ctx_size", "8192").expect("context should parse");
    apply_config_override(&mut cfg, "batch_size", "1024").expect("batch should parse");
    apply_config_override(&mut cfg, "ubatch_size", "256").expect("micro batch should parse");
    apply_config_override(&mut cfg, "keep", "64").expect("keep should parse");
    apply_config_override(&mut cfg, "cache_type_k", "q8_0").expect("key cache type should parse");
    apply_config_override(&mut cfg, "cache_type_v", "q8_0").expect("value cache type should parse");
    apply_config_override(&mut cfg, "active_model", "C:/models/model.gguf")
        .expect("model path should parse");
    apply_config_override(&mut cfg, "chat_options", r#"{"min_p":0.1}"#)
        .expect("chat JSON should parse");
    assert_eq!(cfg.ctx_size, 8192);
    assert_eq!(cfg.batch_size, 1024);
    assert_eq!(cfg.ubatch_size, 256);
    assert_eq!(cfg.keep, 64);
    assert_eq!(cfg.cache_type_k, "q8_0");
    assert_eq!(cfg.cache_type_v, "q8_0");
    assert_eq!(cfg.active_model, "C:/models/model.gguf");
    assert_eq!(
        cfg.chat_options.get("min_p").and_then(Value::as_f64),
        Some(0.1)
    );
}

#[test]
fn config_set_rejects_credentials_and_invalid_values() {
    let mut cfg = config::AppConfig::default();
    assert!(apply_config_override(&mut cfg, "api_key", "secret").is_err());
    assert!(apply_config_override(&mut cfg, "ctx_size", "not-a-number").is_err());
    assert!(apply_config_override(&mut cfg, "unknown", "value").is_err());
}

#[test]
fn parser_recognizes_mutating_and_diagnostic_commands() {
    let config = parse_command(
        &vec!["config", "set", "ctx_size", "8192"]
            .into_iter()
            .map(String::from)
            .collect::<Vec<_>>(),
    )
    .expect("config set should parse");
    assert_eq!(
        config,
        CliCommand::ConfigSet {
            key: "ctx_size".into(),
            value: "8192".into()
        }
    );
    assert_eq!(
        parse_command(
            &["server", "restart"]
                .iter()
                .map(|value| (*value).into())
                .collect::<Vec<_>>()
        ),
        Ok(CliCommand::ServerRestart)
    );
    assert_eq!(
        parse_command(
            &["server", "logs", "20"]
                .iter()
                .map(|value| (*value).into())
                .collect::<Vec<_>>()
        ),
        Ok(CliCommand::ServerLogs { lines: 20 })
    );
    assert!(parse_command(
        &["runtime", "probe", "vulkan"]
            .iter()
            .map(|value| (*value).into())
            .collect::<Vec<_>>()
    )
    .is_err());
}

#[test]
fn parser_keeps_runtime_syntax_and_adds_python_engine_lifecycle() {
    let parse = |args: &[&str]| {
        parse_command(
            &args
                .iter()
                .map(|value| (*value).into())
                .collect::<Vec<String>>(),
        )
    };
    assert_eq!(
        parse(&["runtime", "select", "cpu", "b1234"]),
        Ok(CliCommand::RuntimeSelect {
            backend: "cpu".into(),
            build: "b1234".into()
        })
    );
    assert_eq!(parse(&["runtimes", "list"]), Ok(CliCommand::RuntimesList));
    assert_eq!(
        parse(&["runtime", "discover", "folder with spaces"]),
        Ok(CliCommand::RuntimeDiscover {
            folder: Some("folder with spaces".into())
        })
    );
    // Connecting never names a model; sessions choose one later.
    assert_eq!(
        parse(&["runtime", "connect", "opaque-id"]),
        Ok(CliCommand::RuntimeConnect {
            candidate: "opaque-id".into(),
            folder: None,
            command: vec![],
            engine: None,
            replace: false,
        })
    );
    assert_eq!(
        parse(&["runtime", "connect", "opaque-id", "folder with spaces 눈길"]),
        Ok(CliCommand::RuntimeConnect {
            candidate: "opaque-id".into(),
            folder: Some("folder with spaces 눈길".into()),
            command: vec![],
            engine: None,
            replace: false,
        })
    );
    assert_eq!(
        parse(&[
            "runtime",
            "connect",
            "opaque-id",
            "--command",
            "serve",
            "folder",
            "--command",
            "text"
        ]),
        Ok(CliCommand::RuntimeConnect {
            candidate: "opaque-id".into(),
            folder: Some("folder".into()),
            command: vec!["serve".into(), "text".into()],
            engine: None,
            replace: false,
        })
    );
    // Another version of a connected engine shares that engine's profiles.
    assert_eq!(
        parse(&[
            "runtime",
            "connect",
            "opaque-id",
            "--engine",
            "custom.auto-0123456789abcdef",
        ]),
        Ok(CliCommand::RuntimeConnect {
            candidate: "opaque-id".into(),
            folder: None,
            command: vec![],
            engine: Some("custom.auto-0123456789abcdef".into()),
            replace: false,
        })
    );
    // Replacing in-place reinstalls applies only to an engine being joined.
    assert_eq!(
        parse(&[
            "runtime",
            "connect",
            "opaque-id",
            "--replace",
            "--engine",
            "custom.auto-0123456789abcdef",
        ]),
        Ok(CliCommand::RuntimeConnect {
            candidate: "opaque-id".into(),
            folder: None,
            command: vec![],
            engine: Some("custom.auto-0123456789abcdef".into()),
            replace: true,
        })
    );
    for invalid in [
        &["runtime", "connect", "opaque-id", "--replace"][..],
        &[
            "runtime",
            "connect",
            "opaque-id",
            "--engine",
            "a",
            "--replace",
            "--replace",
        ][..],
        &["runtime", "connect", "opaque-id", "--command"][..],
        &["runtime", "connect", "opaque-id", "a", "b"][..],
        &["runtime", "connect", "opaque-id", "--engine"][..],
        &[
            "runtime",
            "connect",
            "opaque-id",
            "--engine",
            "a",
            "--engine",
            "b",
        ][..],
    ] {
        assert!(parse(invalid).is_err(), "{invalid:?}");
    }
    assert!(parse(&["runtime", "connect"]).is_err());
    assert_eq!(
        parse(&[
            "runtime",
            "export",
            "vllm",
            "portable-1",
            "bundle with spaces.zip"
        ]),
        Ok(CliCommand::RuntimeExport {
            provider: "vllm".into(),
            runtime: "portable-1".into(),
            path: "bundle with spaces.zip".into()
        })
    );
    assert_eq!(
        parse(&["runtime", "import", "bundle with spaces.zip"]),
        Ok(CliCommand::RuntimeImport {
            path: "bundle with spaces.zip".into()
        })
    );
    assert!(parse(&["runtime", "export", "vllm", "portable-1"]).is_err());
    assert!(parse(&["runtime", "import"]).is_err());
    assert_eq!(
        parse(&["runtime", "install", "vllm"]),
        Ok(CliCommand::RuntimeInstall {
            provider: "vllm".into(),
            python: None
        })
    );
    assert_eq!(
        parse(&["runtime", "install", "mlx-vlm", "python3"]),
        Ok(CliCommand::RuntimeInstall {
            provider: "mlx-vlm".into(),
            python: Some("python3".into())
        })
    );
    assert_eq!(
        parse(&["runtime", "remove", "vllm", "managed-1"]),
        Ok(CliCommand::RuntimeRemove {
            provider: "vllm".into(),
            runtime: "managed-1".into()
        })
    );
    assert_eq!(
        parse(&["models", "delete", "hf/example/model"]),
        Ok(CliCommand::ModelsDelete {
            path: "hf/example/model".into()
        })
    );
    assert!(parse(&["runtime", "remove", "vllm"])
        .unwrap_err()
        .contains("remove <vllm|mlx-vlm> <id>"));
    assert!(parse(&["runtime", "install"]).is_err());
    let help = help_value();
    assert!(help["commands"]["models delete <path>"]
        .as_str()
        .unwrap()
        .contains("snapshot"));
    assert!(help["commands"]["runtime install <vllm|mlx-vlm> [python]"]
        .as_str()
        .unwrap()
        .contains("Ctrl-C"));
}

#[tokio::test]
async fn interrupt_cancels_work_and_waits_for_its_cleanup() {
    let cancel = AtomicBool::new(false);
    let cleaned = AtomicBool::new(false);
    let work = async {
        while !cancel.load(Ordering::Acquire) {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        cleaned.store(true, Ordering::Release);
        Err::<(), String>("staged environment removed".into())
    };
    let error = run_interruptible(work, async { Ok(()) }, &cancel)
        .await
        .unwrap_err();
    assert!(error.contains("cancelled") && error.contains("staged environment removed"));
    assert!(
        cleaned.load(Ordering::Acquire),
        "the CLI returns only after cleanup finished"
    );

    // Work that completed as the interrupt arrived is not reported as cancelled.
    let cancel = AtomicBool::new(false);
    let finished = async {
        while !cancel.load(Ordering::Acquire) {
            tokio::task::yield_now().await;
        }
        Ok::<_, String>(7)
    };
    assert_eq!(
        run_interruptible(finished, async { Ok(()) }, &cancel).await,
        Ok(7)
    );

    // A handler that cannot be installed does not cancel anything.
    let cancel = AtomicBool::new(false);
    let unavailable = async { Err(std::io::Error::other("no console")) };
    let slow = async {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        Ok::<_, String>(1)
    };
    assert_eq!(run_interruptible(slow, unavailable, &cancel).await, Ok(1));
    assert!(!cancel.load(Ordering::Acquire));
}

#[test]
fn status_health_route_prefers_canonical_recorded_engine() {
    use aiolm_lib::providers::ProviderId;
    let cfg = config::AppConfig {
        active_provider: "custom.example".into(),
        active_runtime: "next-1".into(),
        ..Default::default()
    };
    let original =
        json!({"provider":"custom.example","runtime_id":"origin-1","extra":{"unchanged":true}});
    let before = original.clone();
    assert_eq!(
        status_health_path(Some(&original), &cfg, |provider, runtime| {
            assert_eq!(provider.as_str(), "custom.example");
            assert_eq!(runtime, "origin-1");
            Ok("/origin-ready".into())
        }),
        Ok("/origin-ready".into())
    );
    assert_eq!(original, before);
    for provider in ProviderId::ALL {
        let engine = json!({"provider":provider,"runtime_id":"build-1"});
        assert_eq!(
            status_health_path(Some(&engine), &cfg, |_, _| panic!(
                "native route does not read saved custom registration"
            )),
            Ok("/health".into())
        );
    }
}

#[test]
fn status_health_route_preserves_legacy_fallback_and_errors() {
    let cfg = config::AppConfig {
        active_provider: "custom.example".into(),
        active_runtime: "next-1".into(),
        ..Default::default()
    };
    let malformed = [
        Value::Null,
        json!({}),
        json!([]),
        json!("engine"),
        json!({"provider":5,"runtime_id":"build-1"}),
        json!({"provider":"","runtime_id":"build-1"}),
        json!({"provider":" llama.cpp ","runtime_id":"build-1"}),
        json!({"provider":"unknown","runtime_id":"build-1"}),
        json!({"provider":"llama.cpp","runtime_id":null}),
        json!({"provider":"llama.cpp","runtime_id":""}),
        json!({"provider":"llama.cpp","runtime_id":"../build-1"}),
        json!({"provider":"custom.example","runtime_id":" origin-1 "}),
    ];
    for engine in std::iter::once(None).chain(malformed.iter().map(Some)) {
        assert_eq!(
            status_health_path(engine, &cfg, |provider, runtime| {
                assert_eq!(provider.as_str(), "custom.example");
                assert_eq!(runtime, "next-1");
                Ok("/next-ready".into())
            }),
            Ok("/next-ready".into())
        );
        assert_eq!(
            status_health_path(engine, &cfg, |_, _| Err("saved registration error".into())),
            Err("saved registration error".into())
        );
    }
    let original = json!({"provider":"custom.example","runtime_id":"origin-1"});
    let calls = std::cell::RefCell::new(Vec::new());
    assert_eq!(
        status_health_path(Some(&original), &cfg, |_, runtime| {
            calls.borrow_mut().push(runtime.to_owned());
            if runtime == "origin-1" {
                Err("original unavailable or invalid".into())
            } else {
                Ok("/next-ready".into())
            }
        }),
        Ok("/next-ready".into())
    );
    assert_eq!(*calls.borrow(), ["origin-1", "next-1"]);
    assert_eq!(
        status_health_path(Some(&original), &cfg, |_, runtime| Err(format!(
            "unavailable {runtime}"
        ))),
        Err("unavailable next-1".into())
    );
    let native = config::AppConfig::default();
    assert_eq!(
        status_health_path(Some(&original), &native, |_, _| Err(
            "original unavailable".into()
        )),
        Ok("/health".into())
    );
}

#[test]
fn explicit_http80_roundtrips_without_opening_a_socket() {
    let mut cfg = config::AppConfig {
        port: 80,
        ..Default::default()
    };
    cfg.normalize();
    assert_eq!(cfg.port, 80);
    let url = configured_server_url(cfg.port);
    assert_eq!(url, "http://127.0.0.1:80/v1");
    let parsed = reqwest::Url::parse(&url).unwrap();
    assert_eq!(
        parsed.port(),
        None,
        "locked Rust parser prerequisite: HTTP80 is normalized"
    );
    assert_eq!(parsed.port_or_known_default(), Some(80));
    assert!(validate_state_url(&url, 80).is_ok());
    assert_eq!(recorded_server_port(&url), Ok(80));
    assert_eq!(recorded_server_port("http://127.0.0.1:8080/v1"), Ok(8080));
    assert!(validate_state_url(&url, 8080).is_err());
    for invalid in [
        "http://127.0.0.1/v1",
        "https://127.0.0.1:80/v1",
        "http://localhost:80/v1",
        "http://127.0.0.1:080/v1",
        "http://127.0.0.1:80/v1?next=1",
        "http://127.0.0.1:80/v1#next",
        "http://user@127.0.0.1:80/v1",
        "http://127.0.0.1:80/v1/extra",
        "http://192.0.2.1:80/v1",
    ] {
        assert!(recorded_server_port(invalid).is_err(), "{invalid}");
    }
}

#[test]
fn headless_state_accepts_only_the_configured_loopback_url() {
    assert!(validate_state_url("http://127.0.0.1:8080/v1", 8080).is_ok());
    assert!(validate_state_url("http://localhost:8080/v1", 8080).is_err());
    assert!(validate_state_url("http://192.168.1.20:8080/v1", 8080).is_err());
    assert!(validate_state_url("http://127.0.0.1:8081/v1", 8080).is_err());
}

#[test]
fn native_process_identity_matches_current_executable() {
    let executable = env::current_exe().expect("test executable should be discoverable");
    assert!(process_matches_executable(std::process::id(), &executable));
    assert!(process_is_alive(std::process::id()));
    assert!(!process_matches_executable(
        std::process::id(),
        &executable.with_file_name("different-synthetic-program")
    ));
}

#[test]
fn invalid_process_ids_are_not_treated_as_headless_servers() {
    for pid in [0, u32::MAX] {
        assert!(!process_is_alive(pid));
        assert!(!process_is_llama_server(pid));
        assert!(process_image_path(pid).is_none());
    }
}

#[cfg(unix)]
#[tokio::test]
async fn stopping_waits_for_sigterm_cleanup_before_reporting_exit() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
    use tokio::time::{timeout, Duration};

    // The shell acknowledges SIGTERM but keeps its process alive until
    // stdin releases cleanup, just as a server can retain its socket.
    let mut child = tokio::process::Command::new("sh")
        .args([
            "-c",
            "trap 'read release; exit 0' TERM; printf 'ready\\n'; while :; do read input; done",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let pid = child.id().unwrap();
    let mut stdout = tokio::io::BufReader::new(child.stdout.take().unwrap());
    let mut ready = String::new();
    timeout(Duration::from_secs(5), stdout.read_line(&mut ready))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(ready, "ready\n");
    let executable = process_image_path(pid).unwrap();

    terminate_pid(pid).unwrap();
    let error = wait_for_process_exit(pid, &executable, Duration::from_millis(100))
        .await
        .unwrap_err();
    assert!(error.contains("state was retained"), "{error}");
    assert!(child.try_wait().unwrap().is_none());

    child
        .stdin
        .take()
        .unwrap()
        .write_all(b"release\n")
        .await
        .unwrap();
    let (exited, reaped) = tokio::join!(
        wait_for_process_exit(pid, &executable, Duration::from_secs(5)),
        timeout(Duration::from_secs(5), child.wait()),
    );
    exited.unwrap();
    assert!(reaped.unwrap().unwrap().success());
}

#[test]
fn config_json_redaction_covers_nested_values_and_sensitive_argv_pairs() {
    let value = json!({
        "chat_options": {"authorization": "secret-value", "temperature": 0.2},
        "server_args": ["--api-key", "secret-value", "--api-key=inline-secret", "--jinja"],
        "safe": "visible"
    });
    let redacted = redact_json(value);
    assert_eq!(redacted["chat_options"]["authorization"], "[REDACTED]");
    assert_eq!(redacted["server_args"][1], "[REDACTED]");
    assert_eq!(redacted["server_args"][2], "--api-key=[REDACTED]");
    assert_eq!(redacted["safe"], "visible");
}

#[test]
fn config_set_rejects_nested_credentials_in_advanced_fields() {
    let mut cfg = config::AppConfig::default();
    assert!(
        apply_config_override(&mut cfg, "server_args", r#"["--api-key", "secret-value"]"#).is_err()
    );
    assert!(apply_config_override(
        &mut cfg,
        "chat_options",
        r#"{"headers":{"authorization":"secret-value"}}"#
    )
    .is_err());
}

#[test]
fn headless_log_retention_compacts_only_above_the_high_water_mark() {
    let root = env::temp_dir().join(format!("aiolm-log-retention-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let path = root.join("headless-server.log");
    append_log_chunk(&path, b"old").unwrap();
    append_log_chunk(&path, &vec![b'x'; MAX_HEADLESS_LOG_BYTES]).unwrap();
    assert_eq!(
        fs::metadata(&path).unwrap().len(),
        (MAX_HEADLESS_LOG_BYTES + 3) as u64
    );
    assert!(fs::read(&path).unwrap().starts_with(b"old"));
    assert_eq!(
        read_bounded_log(&path).unwrap(),
        vec![b'x'; MAX_HEADLESS_LOG_BYTES]
    );
    append_log_chunk(&path, &vec![b'y'; MAX_HEADLESS_LOG_BYTES]).unwrap();
    assert_eq!(fs::read(&path).unwrap(), vec![b'y'; MAX_HEADLESS_LOG_BYTES]);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn command_lock_excludes_other_handles_and_releases_without_removing_the_file() {
    let root = env::temp_dir().join(format!("aiolm-command-lock-{}", uuid::Uuid::new_v4()));
    let path = root.join("headless-state.lock");
    let busy = "another headless server start or stop is already running";
    let first = CommandLock::acquire(&path, busy).unwrap();
    assert_eq!(CommandLock::acquire(&path, busy).err().unwrap(), busy);
    // A server start or stop holds only its own lock: runtime commands and
    // the short claims sections use other files and never wait for it.
    let runtime =
        CommandLock::acquire(&root.join("headless-runtime.lock"), "runtime busy").unwrap();
    let claims = CommandLock::wait(&root.join("headless-claims.lock")).unwrap();
    drop((claims, runtime));
    drop(first);
    assert!(path.is_file());
    let second = CommandLock::acquire(&path, busy).unwrap();
    drop(second);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn a_headless_server_holds_back_only_the_runtime_and_snapshots_it_reads() {
    let root = env::temp_dir().join(format!("aiolm-headless-use-{}", uuid::Uuid::new_v4()));
    let used_snapshot = root.join("models/used");
    let other_snapshot = root.join("models/other");
    for directory in [&used_snapshot, &other_snapshot] {
        fs::create_dir_all(directory).unwrap();
        fs::write(directory.join("model.safetensors"), b"weights").unwrap();
    }
    let root = fs::canonicalize(&root).unwrap();
    let used_snapshot = fs::canonicalize(&used_snapshot).unwrap();
    let other_snapshot = fs::canonicalize(&other_snapshot).unwrap();
    let mut cfg = config::AppConfig {
        active_provider: "vllm".into(),
        active_runtime: "env-1".into(),
        active_model: used_snapshot.to_string_lossy().into_owned(),
        ..Default::default()
    };
    // An option naming an existing folder is kept; free text is not.
    cfg.provider_options.insert(
        "vllm".into(),
        serde_json::Map::from_iter([
            ("dtype".to_string(), json!("auto")),
            (
                "embedding_model".to_string(),
                json!(other_snapshot.join("model.safetensors")),
            ),
        ]),
    );
    let bindings = HeadlessFileBindings::capture(&cfg, Some(&root)).unwrap();
    let options = bindings.option_paths.clone().unwrap();
    assert!(options
        .iter()
        .any(|path| PathBuf::from(path).starts_with(&other_snapshot)));
    assert!(!options.iter().any(|path| path.ends_with("auto")));
    let server = HeadlessUse {
        model: cfg.active_model.clone(),
        bindings: Some(bindings.clone()),
        runtime: Some(("vllm".into(), "env-1".into())),
    };
    assert!(server.uses_snapshot(&used_snapshot).unwrap());
    assert!(server.uses_snapshot(&other_snapshot).unwrap());
    let unrelated = root.join("models/unrelated");
    fs::create_dir_all(&unrelated).unwrap();
    assert!(!server
        .uses_snapshot(&fs::canonicalize(&unrelated).unwrap())
        .unwrap());
    // A record from before option paths were kept cannot clear a snapshot.
    let older = HeadlessUse {
        bindings: Some(HeadlessFileBindings {
            option_paths: None,
            ..bindings
        }),
        ..server
    };
    assert!(older
        .uses_snapshot(&fs::canonicalize(&unrelated).unwrap())
        .is_err());

    // Runtime directories match without regard to case; another runtime or
    // engine is free, and a record that names no runtime holds every one.
    assert!(older.uses_runtime("vllm", Some("ENV-1")));
    assert!(older.uses_runtime("vllm", None));
    assert!(!older.uses_runtime("vllm", Some("env-2")));
    assert!(!older.uses_runtime("mlx-vlm", None));
    let unknown = HeadlessUse {
        runtime: None,
        ..older
    };
    assert!(unknown.uses_runtime("mlx-vlm", Some("env-3")));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn headless_state_serialization_obeys_reader_size_limit() {
    for (bytes, accepted) in [(65535, true), (65536, true), (65537, false)] {
        let mut state: HeadlessState = serde_json::from_value(json!({
            "pid": 0, "url": "http://127.0.0.1:1/v1", "model": "",
            "started_at": 1, "executable": "synthetic", "log_path": ""
        }))
        .unwrap();
        let overhead = serde_json::to_vec_pretty(&state).unwrap().len();
        state.model = "x".repeat(bytes - overhead);
        assert_eq!(serde_json::to_vec_pretty(&state).unwrap().len(), bytes);
        let result = serialized_state(&state);
        if accepted {
            assert_eq!(result.unwrap().len(), bytes);
        } else {
            assert_eq!(result.unwrap_err(), "headless state exceeds 65536 bytes");
        }
    }
}

#[cfg(target_os = "linux")]
#[test]
fn headless_exec_child() {
    let Some(ready) = std::env::var_os("AIOLM_HEADLESS_EXEC_READY") else {
        return;
    };
    fs::write(ready, b"executed").unwrap();
    std::thread::sleep(std::time::Duration::from_secs(60));
}

#[cfg(target_os = "linux")]
#[test]
fn an_exec_entrypoint_retains_the_owned_running_image_for_status_and_stop() {
    let root = env::temp_dir().join(format!("aiolm-exec-image-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let ready = root.join("ready");
    let image = env::current_exe().unwrap().canonicalize().unwrap();
    let launcher = which::which("sh").unwrap();
    let mut child = server::Child::from(
        Command::new(&launcher)
            .args(["-c", "exec \"$@\"", "aiolm-exec-fixture"])
            .arg(&image)
            .args(["--exact", "tests::headless_exec_child", "--nocapture"])
            .env("AIOLM_HEADLESS_EXEC_READY", &ready)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while !ready.exists() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert!(
        ready.exists(),
        "the child must actually exec before inspection"
    );
    let executable = owned_server_executable(&mut child).unwrap();
    assert_eq!(Path::new(&executable), image);
    let mut state: HeadlessState = serde_json::from_value(json!({
        "pid":child.id(),"url":"http://127.0.0.1:1/v1","model":"",
        "started_at":1,"executable":executable
    }))
    .unwrap();
    assert!(state_process_is_managed(&state));
    state.executable = launcher.to_string_lossy().into_owned();
    assert!(
        !state_process_is_managed(&state),
        "a different image is still refused"
    );
    child.terminate();
    assert!(owned_server_executable(&mut child).is_err());
    drop(child);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn a_server_started_before_the_data_folder_moved_is_still_found() {
    let root = env::temp_dir().join(format!("aiolm-cli-state-{}", uuid::Uuid::new_v4()));
    let current = root.join("home").join("cli").join("headless-state.json");
    let previous = root.join("Local").join("aiolm").join("headless-state.json");
    let state = |pid| HeadlessState {
        launch_resources: None,
        pid,
        url: "http://127.0.0.1:8080/v1".into(),
        model: "model.gguf".into(),
        file_bindings: None,
        started_at: 1,
        executable: String::new(),
        log_path: String::new(),
        log_collector: None,
        engine: None,
    };
    let paths = [current.clone(), previous.clone()];
    assert!(read_first_state(&paths).unwrap().is_none());

    fs::create_dir_all(previous.parent().unwrap()).unwrap();
    fs::write(&previous, serde_json::to_vec(&state(7)).unwrap()).unwrap();
    assert_eq!(read_first_state(&paths).unwrap().unwrap().pid, 7);

    fs::create_dir_all(current.parent().unwrap()).unwrap();
    fs::write(&current, serde_json::to_vec(&state(9)).unwrap()).unwrap();
    assert_eq!(read_first_state(&paths).unwrap().unwrap().pid, 9);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn isolated_cli_state_paths_omit_legacy_fallback_when_skipped() {
    let current = PathBuf::from("dev-home")
        .join("cli")
        .join("headless-state.json");
    let local = Some(std::ffi::OsString::from("local-app-data"));
    assert_eq!(
        state_paths_for(current.clone(), local.clone(), true),
        vec![current.clone()]
    );
    assert_eq!(
        state_paths_for(current.clone(), local, false),
        vec![
            current.clone(),
            PathBuf::from("local-app-data")
                .join("aiolm")
                .join("headless-state.json")
        ]
    );
    assert_eq!(
        state_paths_for(current.clone(), Some(std::ffi::OsString::new()), false),
        vec![current]
    );
}
