#[test]
fn catalog_options_reach_the_server_without_request_defaults_removing_them() {
    let cfg = crate::config::AppConfig {
        server_args: vec![
            "--no-mmap".into(),
            "--mlock".into(),
            "--threads-batch".into(),
            "12".into(),
            "--top-p".into(),
            "0.8".into(),
            "--cache-ram".into(),
            "-1".into(),
        ],
        runtime_defaults: vec!["top_p".into()],
        cache_type_k: "iq4_nl".into(),
        ..Default::default()
    };
    let mut roundtrip: crate::config::AppConfig =
        serde_json::from_str(&serde_json::to_string(&cfg).unwrap()).unwrap();
    roundtrip.normalize();
    assert_eq!(roundtrip.cache_type_k, "iq4_nl");
    let args = super::build_args(&roundtrip, "secret");
    assert!(args.ends_with(&cfg.server_args));
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--cache-type-k", "iq4_nl"]));
}
use super::*;

#[test]
fn build_args_binds_loopback_without_exposing_supplied_token() {
    let cfg = AppConfig {
        active_model: "model.gguf".into(),
        reasoning_effort: "xhigh".into(),
        server_args: vec!["--jinja".into()],
        ..AppConfig::default()
    };
    let args = build_args(&cfg, "per-process-token");
    assert!(args.windows(2).any(|pair| pair == ["--host", "127.0.0.1"]));
    assert!(!args.iter().any(|arg| arg.contains("per-process-token")));
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--reasoning-effort", "xhigh"]));
    assert!(args.iter().any(|arg| arg == "--jinja"));
}

#[test]
fn build_args_omits_gpu_placement_flags_when_unresolved() {
    let cfg = AppConfig {
        active_model: "model.gguf".into(),
        ..AppConfig::default()
    };
    let args = build_args(&cfg, "token");
    for flag in ["--device", "--main-gpu", "--split-mode", "--tensor-split"] {
        assert!(
            !args.iter().any(|arg| arg == flag),
            "{flag} must stay out when not configured"
        );
    }
}

#[test]
fn cpu_backend_uses_host_for_main_draft_and_projector_without_changing_saved_tuning() {
    let cfg = AppConfig {
        active_backend: "cpu".into(),
        active_model: "model.gguf".into(),
        ngl: 99,
        runtime_defaults: vec!["ngl".into(), "spec_draft_ngl".into()],
        mmproj: "projector.gguf".into(),
        spec_type: "draft".into(),
        spec_draft_model: "draft.gguf".into(),
        spec_draft_ngl: "all".into(),
        spec_draft_device: "MTL0".into(),
        server_args: vec![
            "--op-offload".into(),
            "--mmproj-offload".into(),
            "--override-tensor".into(),
            "blk.*=MTL0".into(),
            "--no-mmap".into(),
        ],
        ..AppConfig::default()
    };
    let before = serde_json::to_value(&cfg).unwrap();
    let resolved = crate::gpu::ResolvedGpu {
        device_flag: Some("MTL0".into()),
        draft_device: Some("MTL0".into()),
        ..crate::gpu::ResolvedGpu::default()
    };
    let args = build_args_with_gpu(&cfg, "", &resolved);
    for pair in [
        ["--device", "none"],
        ["--n-gpu-layers", "0"],
        ["--spec-draft-device", "none"],
        ["--spec-draft-ngl", "0"],
        ["--mmproj", "projector.gguf"],
        ["--spec-draft-model", "draft.gguf"],
    ] {
        assert!(args.windows(2).any(|actual| actual == pair));
    }
    for flag in [
        "--no-kv-offload",
        "--no-op-offload",
        "--no-mmproj-offload",
        "--no-mmap",
    ] {
        assert!(args.iter().any(|arg| arg == flag));
    }
    assert!(!args.iter().any(|arg| arg.contains("MTL0")));
    assert_eq!(serde_json::to_value(&cfg).unwrap(), before);
}

#[test]
fn build_args_with_gpu_emits_every_resolved_placement_flag() {
    let cfg = AppConfig {
        active_model: "model.gguf".into(),
        ..AppConfig::default()
    };
    let resolved = crate::gpu::ResolvedGpu {
        device_flag: Some("CUDA0,CUDA1".into()),
        main_gpu_index: Some(1),
        split_mode: Some("row"),
        tensor_split: vec![0.6, 0.4],
        draft_device: Some("CUDA1".into()),
    };
    let args = build_args_with_gpu(&cfg, "token", &resolved);
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--device", "CUDA0,CUDA1"]));
    assert!(args.windows(2).any(|pair| pair == ["--main-gpu", "1"]));
    assert!(args.windows(2).any(|pair| pair == ["--split-mode", "row"]));
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--tensor-split", "0.6,0.4"]));
    // No speculative decoding was configured, so the resolved draft
    // device must not leak into a --spec-draft-device flag on its own.
    assert!(!args.iter().any(|arg| arg == "--spec-draft-device"));
}

#[test]
fn explicit_spec_draft_device_wins_over_resolved_gpu_draft_device() {
    let cfg = AppConfig {
        active_model: "model.gguf".into(),
        spec_type: "draft".into(),
        spec_draft_model: "draft.gguf".into(),
        spec_draft_device: "Vulkan5".into(),
        ..AppConfig::default()
    };
    let resolved = crate::gpu::ResolvedGpu {
        draft_device: Some("CUDA1".into()),
        ..crate::gpu::ResolvedGpu::default()
    };
    let args = build_args_with_gpu(&cfg, "token", &resolved);
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--spec-draft-device", "Vulkan5"]));
    assert!(!args.iter().any(|arg| arg == "CUDA1"));

    let cfg_without_explicit_device = AppConfig {
        spec_draft_device: String::new(),
        ..cfg
    };
    let args = build_args_with_gpu(&cfg_without_explicit_device, "token", &resolved);
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--spec-draft-device", "CUDA1"]));
}

#[test]
fn explicit_http80_readiness_port_is_recovered_without_a_listener() {
    assert_eq!(port_from_url("http://127.0.0.1:80/v1"), Some(80));
    assert_eq!(port_from_url("http://127.0.0.1:8080/v1"), Some(8080));
    assert_eq!(port_from_url("http://127.0.0.1/v1"), None);
    assert_eq!(port_from_url("not a URL"), None);
}

#[test]
fn netstat_listener_ownership_requires_managed_pid_and_port() {
    let line = "  TCP    127.0.0.1:8080    0.0.0.0:0    LISTENING    24128";
    assert_eq!(netstat_listener_pid(line, 8080), Some(24128));
    assert_eq!(netstat_listener_pid(line, 8081), None);
    let connection = "  TCP    127.0.0.1:8080    127.0.0.1:50013    ESTABLISHED    24128";
    assert_eq!(netstat_listener_pid(connection, 8080), None);
}

/// A venv `python.exe` launcher re-spawns the interpreter that listens, so
/// the listener is a grandchild in the owned job, never the direct child.
#[cfg(windows)]
#[test]
fn windows_listener_in_the_owned_job_counts_and_an_outside_listener_does_not() {
    let free_port = || {
        std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    };
    let listen = |port: u16| {
        format!(
            "$l=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,{port});$l.Start();Start-Sleep 60"
        )
    };
    let (owned_port, outside_port) = (free_port(), free_port());
    let mut launcher = crate::procutil::std_command("cmd");
    launcher
        .args([
            "/c",
            "powershell",
            "-NoProfile",
            "-Command",
            &listen(owned_port),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut owned = crate::procutil::OwnedChild::spawn(&mut launcher).unwrap();
    let mut outside = crate::procutil::std_command("powershell")
        .args(["-NoProfile", "-Command", &listen(outside_port)])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let tree = owned.process_handle();
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut seen = false;
    while Instant::now() < deadline && !seen {
        seen = listener_owned_by_child(owned.id(), owned_port, tree.clone());
        std::thread::sleep(Duration::from_millis(200));
    }
    let exact_pid_only = listener_owned_by_child(owned.id(), owned_port, None);
    let mut outside_seen = false;
    while Instant::now() < deadline && !outside_seen {
        outside_seen = std::net::TcpStream::connect(("127.0.0.1", outside_port)).is_ok();
        std::thread::sleep(Duration::from_millis(200));
    }
    let outside_claimed = listener_owned_by_child(owned.id(), outside_port, tree);
    owned.terminate();
    let _ = outside.kill();
    let _ = outside.wait();
    assert!(seen, "the grandchild listener in the owned job must count");
    assert!(!exact_pid_only, "the launcher PID itself does not listen");
    assert!(outside_seen, "the outside listener must have started");
    assert!(
        !outside_claimed,
        "a listener outside the job must not count"
    );
}

#[test]
fn linux_listener_ownership_reads_inodes_instead_of_reference_counts() {
    let table = concat!(
        "sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n",
        "0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 456789 1 0\n",
        "1: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 987654 2 0\n",
        "2: 0100007F:1F90 0100007F:1234 01 00000000:00000000 00:00000000 00000000 1000 0 222222 1 0\n",
        "3: 0100007F:1F91 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 333333 1 0\n",
        "4: 0100007F:1F90 00000000:0000 0A truncated\n",
    );
    assert_eq!(
        parse_proc_tcp_listener_inodes(table, 8080),
        std::collections::HashSet::from([456789, 987654])
    );
    assert!(parse_proc_tcp_listener_inodes(table, 9000).is_empty());
}

#[cfg(target_os = "linux")]
#[test]
fn linux_listener_ownership_identifies_a_real_socket() {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    assert!(listener_owned_by_child(std::process::id(), port, None));
    assert!(!listener_owned_by_child(0, port, None));
}

#[cfg(unix)]
#[test]
fn readiness_rejects_a_different_process_owning_the_http_listener() {
    use std::io::{BufRead as _, Write as _};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, Ordering};

    let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind dummy HTTP server");
    let port = listener
        .local_addr()
        .expect("read dummy server address")
        .port();
    listener
        .set_nonblocking(true)
        .expect("set dummy server nonblocking");
    let stop = Arc::new(AtomicBool::new(false));
    let server_stop = Arc::clone(&stop);
    let server_thread = std::thread::spawn(move || {
        while !server_stop.load(Ordering::Acquire) {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let _ = stream.set_read_timeout(Some(Duration::from_millis(100)));
                    let mut reader = std::io::BufReader::new(&mut stream);
                    let mut request = String::new();
                    let mut authenticated = false;
                    let _ = reader.read_line(&mut request);
                    loop {
                        let mut header = String::new();
                        if reader.read_line(&mut header).unwrap_or(0) == 0 || header == "\r\n" {
                            break;
                        }
                        authenticated |= header.to_ascii_lowercase().starts_with("authorization:");
                    }
                    drop(reader);
                    let accepted = (request.starts_with("GET /launch-health ") && !authenticated)
                        || (request.starts_with("GET /v1/models ") && authenticated);
                    let status = if accepted { "200 OK" } else { "404 Not Found" };
                    let body = r#"{"data":[{"id":"wrong-model"},{"id":"dummy-model"}]}"#;
                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(response.as_bytes());
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(_) => break,
            }
        }
    });

    let child = Command::new("sh")
        .args(["-c", "exec sleep 30"])
        .spawn()
        .expect("spawn non-listening managed child");
    let shared = Arc::new(Mutex::new(ServerState::default()));
    let url = format!("http://127.0.0.1:{port}/v1");
    shared.lock().expect("server state lock").attach_starting(
        child,
        url.clone(),
        "token".to_string(),
        "model.gguf".to_string(),
        String::new(),
        String::new(),
    );
    let err = Arc::new(ErrBuf::default());
    let result = tokio::runtime::Runtime::new()
        .expect("create test runtime")
        // The fixture must finish two HTTP round trips and the native
        // listener-owner lookup before the deadline, even when parallel
        // tests saturate a hosted runner. Keep the child alive beyond it.
        .block_on(wait_ready(
            shared.clone(),
            &url,
            "token",
            5,
            &err,
            Readiness {
                health_path: "/launch-health".into(),
                health_authenticated: false,
                expected_model: "dummy-model".into(),
                expected_model_aliases: Vec::new(),
            },
        ));

    stop.store(true, Ordering::Release);
    server_thread.join().expect("join dummy HTTP server");
    let child_reaped = {
        let mut state = shared.lock().expect("server state lock");
        let reaped = state.child.is_none();
        if !reaped {
            kill(&mut state.child, None);
        }
        reaped
    };
    assert!(child_reaped);
    let error = result.expect_err("readiness must reject the unrelated HTTP server");
    assert_eq!(error.kind, crate::error::ErrorKind::Timeout);
    assert_eq!(error.code, Some("port_conflict"));
    assert!(
        error
            .message
            .contains("not owned by the managed server process"),
        "expected the listener ownership diagnostic, got: {error}"
    );
}

#[test]
fn build_args_omits_auth_flag_for_explicit_headless_no_auth_mode() {
    let cfg = AppConfig {
        active_model: "model.gguf".into(),
        ..AppConfig::default()
    };
    let args = build_args(&cfg, "");
    assert!(!args.iter().any(|arg| arg == "--api-key"));
    assert!(!args.iter().any(|arg| arg.contains("per-process-token")));
}

#[test]
fn api_key_file_is_removed_after_child_startup() {
    let path = create_api_key_file("per-process-token")
        .expect("key file creation should succeed")
        .expect("non-empty key should create a file");
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        "per-process-token\n"
    );
    cleanup_api_key_file(Some(&path));
    assert!(!path.exists());
}

#[test]
fn build_args_includes_lifecycle_and_lora_controls() {
    let cfg = AppConfig {
        active_model: "model.gguf".into(),
        parallel: 4,
        request_timeout_seconds: 120,
        sleep_idle_seconds: 900,
        lora_adapters: vec![crate::config::LoraAdapterConfig {
            path: "style.gguf".into(),
            scale: 0.65,
            enabled: true,
        }],
        ..AppConfig::default()
    };
    let args = build_args(&cfg, "token");
    assert!(args.windows(2).any(|pair| pair == ["--parallel", "4"]));
    assert!(args.windows(2).any(|pair| pair == ["--timeout", "120"]));
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--sleep-idle-seconds", "900"]));
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--lora-scaled", "style.gguf:0.65"]));
}

#[test]
fn error_tail_redacts_a_secret_after_it_is_cleared_from_public_state() {
    let ring = ErrBuf::default();
    ring.set_secret("local-secret");
    ring.push(b"authentication failed for local-secret");
    assert_eq!(ring.tail(), "authentication failed for [REDACTED]");
}

#[test]
fn wrapped_error_logs_preserve_unicode_decoding_and_secret_redaction() {
    let ring = ErrBuf::default();
    ring.set_secret("session-key");
    let payload = format!("{}session-key", "🙂".repeat(CAP / 4 + 1));
    for chunk in payload.as_bytes().chunks(3) {
        ring.push(chunk);
    }
    let expected = String::from_utf8_lossy(&payload.as_bytes()[payload.len() - CAP..])
        .replace("session-key", "[REDACTED]");
    assert_eq!(ring.tail(), expected);

    ring.clear();
    ring.push(b"next session-key");
    assert_eq!(ring.tail(), "next [REDACTED]");
}

#[test]
fn core_output_survives_wrapper_overflow_and_clears_for_the_next_launch() {
    let ring = ErrBuf::default();
    ring.set_secret("synthetic-session-key");
    let core = "\x1b[31mcore failure 🙂 synthetic-session-key\x1b[0m";
    for chunk in core.as_bytes().chunks(3) {
        ring.push_stdout(chunk);
    }
    ring.push(&vec![b'x'; CAP * 16]);
    ring.push(b"\nwrapper failure synthetic-session-key");
    let log = ring.tail();
    assert!(log.contains("[stdout]\ncore failure 🙂 [REDACTED]"));
    assert!(log.contains("[stderr]\n"));
    assert!(log.contains("wrapper failure [REDACTED]"));
    assert!(!log.contains("synthetic-session-key"));
    assert!(!log.contains('\x1b'));
    assert!(log.len() < CAP * 3);
    ring.clear();
    assert!(ring.tail().is_empty());
    ring.push_stdout(b"new launch synthetic-session-key");
    assert_eq!(ring.tail(), "[stdout]\nnew launch [REDACTED]");
}

#[test]
fn dropping_output_readers_does_not_wait_for_a_live_writer() {
    let mut command = if cfg!(windows) {
        let mut command = crate::procutil::std_command("cmd");
        command.args(["/c", "ping -n 60 127.0.0.1 > nul"]);
        command
    } else {
        let mut command = crate::procutil::std_command("sh");
        command.args(["-c", "sleep 60"]);
        command
    };
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut process = crate::procutil::OwnedChild::spawn(&mut command).unwrap();
    let ring = Arc::new(ErrBuf::default());
    let stdout = OutputReader::attach(process.stdout.take().unwrap(), ring.clone()).unwrap();
    let stderr = OutputReader::attach(process.stderr.take().unwrap(), ring).unwrap();
    let started = Instant::now();
    drop((stdout, stderr));
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "reader teardown must not await pipe EOF"
    );
    assert!(process.try_wait().unwrap().is_none());
    process.terminate();
    assert!(process.try_wait().unwrap().is_some());
}

#[test]
fn lifecycle_activity_blocks_unload_while_a_request_is_active() {
    let mut state = ServerState::new();
    state.last_activity_at = std::time::Instant::now() - Duration::from_secs(20);
    assert!(state.auto_unload_due(10));
    state.begin_request();
    assert_eq!(state.active_requests, 1);
    assert!(!state.auto_unload_due(10));
    state.end_request();
    assert_eq!(state.active_requests, 0);
    assert!(!state.auto_unload_due(10));
    state.last_activity_at = std::time::Instant::now() - Duration::from_secs(20);
    assert!(state.auto_unload_due(10));
}

#[test]
fn stopping_invalidates_the_in_flight_launch_generation() {
    let mut state = ServerState::default();
    let launch = state.begin_launch();
    assert!(state.is_current_launch(launch));

    state.cancel_launch();

    assert!(!state.is_current_launch(launch));
    assert_eq!(state.lifecycle, Lifecycle::Stopped);
}

#[test]
fn memory_estimate_accounts_for_model_projector_adapters_and_slots() {
    let root = std::env::temp_dir().join(format!("aiolm-memory-{}", std::process::id()));
    std::fs::create_dir_all(&root).expect("create memory fixture");
    let model = root.join("model.gguf");
    let projector = root.join("mmproj.gguf");
    let adapter = root.join("style.gguf");
    std::fs::write(&model, vec![0_u8; 2 * 1024 * 1024]).expect("write model fixture");
    std::fs::write(&projector, vec![0_u8; 1024 * 1024]).expect("write projector fixture");
    std::fs::write(&adapter, vec![0_u8; 1024 * 1024]).expect("write adapter fixture");
    let cfg = AppConfig {
        ctx_size: 2048,
        parallel: 2,
        lora_adapters: vec![crate::config::LoraAdapterConfig {
            path: adapter.to_string_lossy().into_owned(),
            scale: 1.0,
            enabled: true,
        }],
        ..AppConfig::default()
    };
    let estimate = estimate_memory(&cfg, &model.to_string_lossy(), &projector.to_string_lossy());
    assert_eq!(estimate.model_mb, 2);
    assert_eq!(estimate.projector_mb, 1);
    assert_eq!(estimate.adapters_mb, 1);
    assert!(estimate.kv_mb > 0);
    assert!(estimate.total_mb > estimate.model_mb);
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn python_file_and_snapshot_sizes_do_not_inherit_llama_allocations() {
    let root = std::env::temp_dir().join(format!("aiolm-python-memory-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&root).unwrap();
    let gguf = root.join("dense.gguf");
    std::fs::File::create(&gguf)
        .unwrap()
        .set_len(2 * 1024 * 1024)
        .unwrap();
    let snapshot = root.join("snapshot");
    std::fs::create_dir(&snapshot).unwrap();
    std::fs::write(snapshot.join("config.json"), b"{}").unwrap();
    std::fs::File::create(snapshot.join("model.safetensors"))
        .unwrap()
        .set_len(3 * 1024 * 1024)
        .unwrap();
    let cfg = AppConfig {
        active_provider: "vllm".into(),
        ctx_size: 32768,
        parallel: 8,
        ..Default::default()
    };
    for (model, size) in [(&gguf, 2), (&snapshot, 4)] {
        let estimate = estimate_memory(&cfg, &model.to_string_lossy(), "unused-projector.gguf");
        assert_eq!(estimate.model_mb, size);
        assert_eq!(
            (estimate.kv_mb, estimate.projector_mb, estimate.total_mb),
            (0, 0, 0)
        );
        assert_eq!(estimate.source, "unknown");
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn status_memory_uses_selected_model_when_stopped_and_loaded_model_when_running() {
    let root = std::env::temp_dir().join(format!("aiolm-status-memory-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&root).unwrap();
    let selected = root.join("selected.gguf");
    let loaded = root.join("loaded.gguf");
    std::fs::File::create(&selected)
        .unwrap()
        .set_len(16 * 1024 * 1024)
        .unwrap();
    std::fs::File::create(&loaded)
        .unwrap()
        .set_len(8 * 1024 * 1024)
        .unwrap();
    let cfg = AppConfig {
        active_model: selected.to_string_lossy().into_owned(),
        ..Default::default()
    };
    let mut state = ServerState::default();
    assert_eq!(estimate_status_memory(&cfg, &state).model_mb, 16);
    assert_eq!(estimate_status_memory(&cfg, &state).source, "filesystem");
    state.model = loaded.to_string_lossy().into_owned();
    state.lifecycle = Lifecycle::Ready;
    assert_eq!(estimate_status_memory(&cfg, &state).model_mb, 8);
    state.lifecycle = Lifecycle::Stopped;
    assert_eq!(estimate_status_memory(&cfg, &state).model_mb, 16);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn build_args_includes_literal_advanced_args_and_honors_flag_overrides() {
    let cfg = AppConfig {
        active_model: "model.gguf".into(),
        server_args: vec![
            "--min-p".into(),
            "0.05".into(),
            "--no-cont-batching".into(),
            "--webui".into(),
        ],
        ..AppConfig::default()
    };
    let args = build_args(&cfg, "token");
    assert!(args.windows(2).any(|pair| pair == ["--min-p", "0.05"]));
    assert!(args.iter().any(|arg| arg == "--no-cont-batching"));
    assert!(args.iter().any(|arg| arg == "--webui"));
    assert!(!args.iter().any(|arg| arg == "--cont-batching"));
    assert!(!args.iter().any(|arg| arg == "--no-webui"));
    assert!(args.iter().any(|arg| arg == "--metrics"));
    assert!(args.ends_with(&cfg.server_args));
}

#[test]
fn build_args_enables_metrics_once() {
    let default_cfg = AppConfig {
        active_model: "model.gguf".into(),
        ..AppConfig::default()
    };
    let default_args = build_args(&default_cfg, "token");
    assert_eq!(
        default_args
            .iter()
            .filter(|arg| arg.as_str() == "--metrics")
            .count(),
        1
    );

    let custom_cfg = AppConfig {
        active_model: "model.gguf".into(),
        server_args: vec!["--metrics".into()],
        ..AppConfig::default()
    };
    let custom_args = build_args(&custom_cfg, "token");
    assert_eq!(
        custom_args
            .iter()
            .filter(|arg| arg.as_str() == "--metrics")
            .count(),
        1
    );
    assert!(custom_args.ends_with(&custom_cfg.server_args));
}

#[test]
fn configured_request_capacity_reads_final_positive_concurrency_flag() {
    use crate::providers::ProviderId;
    let to_args = |items: &[&str]| {
        items
            .iter()
            .map(|item| (*item).to_owned())
            .collect::<Vec<_>>()
    };

    assert_eq!(
        configured_request_capacity(&to_args(&["--parallel", "4"]), ProviderId::Llama),
        Some(4)
    );
    assert_eq!(
        configured_request_capacity(&to_args(&["--parallel", "4", "-np=2"]), ProviderId::Llama),
        Some(2)
    );
    assert_eq!(
        configured_request_capacity(&to_args(&["--parallel", "0"]), ProviderId::Llama),
        None
    );
    assert_eq!(
        configured_request_capacity(&to_args(&["--model", "a.gguf"]), ProviderId::Llama),
        None
    );
    assert_eq!(
        configured_request_capacity(&to_args(&["--max-num-seqs", "32"]), ProviderId::Vllm),
        Some(32)
    );
    assert_eq!(
        configured_request_capacity(&to_args(&["--max-num-seqs=8"]), ProviderId::MlxVlm),
        Some(8)
    );
    assert_eq!(
        configured_request_capacity(&to_args(&["--parallel", "6"]), ProviderId::Vllm),
        None
    );
    assert_eq!(
        configured_request_capacity(
            &to_args(&["--parallel", "2", "--max-num-seqs", "16"]),
            ProviderId::parse("custom.local").unwrap()
        ),
        Some(16)
    );
    assert_eq!(
        configured_request_capacity(
            &to_args(&["--parallel", "3"]),
            ProviderId::parse("custom.local").unwrap()
        ),
        Some(3)
    );
}

#[test]
fn build_args_recognizes_cont_batching_and_webui_aliases() {
    for (batch_alias, webui_alias) in [("-cb", "--ui"), ("-nocb", "--no-ui")] {
        let cfg = AppConfig {
            active_model: "model.gguf".into(),
            server_args: vec![batch_alias.into(), webui_alias.into()],
            ..AppConfig::default()
        };
        let args = build_args(&cfg, "token");
        assert!(args.iter().any(|arg| arg == batch_alias));
        assert!(args.iter().any(|arg| arg == webui_alias));
        assert!(!args.iter().any(|arg| arg == "--cont-batching"));
        assert!(!args.iter().any(|arg| arg == "--no-cont-batching"));
        assert!(!args.iter().any(|arg| arg == "--no-webui"));
    }
}

#[test]
fn build_args_includes_mtp_and_reasoning_controls() {
    let cfg = AppConfig {
        active_model: "model-with-mtp.gguf".into(),
        spec_type: "draft-mtp".into(),
        spec_draft_n_max: 5,
        spec_draft_n_min: 1,
        spec_draft_p_min: 0.75,
        spec_draft_p_split: 0.2,
        spec_draft_ngl: "all".into(),
        spec_draft_device: "Vulkan0".into(),
        reasoning: "on".into(),
        reasoning_format: "deepseek".into(),
        reasoning_effort: "high".into(),
        reasoning_budget: 4096,
        reasoning_preserve: "on".into(),
        ..AppConfig::default()
    };
    let args = build_args(&cfg, "token");
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--spec-type", "draft-mtp"]));
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--spec-draft-n-max", "5"]));
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--spec-draft-n-min", "1"]));
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--spec-draft-p-min", "0.75"]));
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--spec-draft-p-split", "0.2"]));
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--spec-draft-ngl", "all"]));
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--spec-draft-device", "Vulkan0"]));
    assert!(args.windows(2).any(|pair| pair == ["--reasoning", "on"]));
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--reasoning-format", "deepseek"]));
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--reasoning-effort", "high"]));
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--reasoning-budget", "4096"]));
    assert!(args.iter().any(|arg| arg == "--reasoning-preserve"));

    let request_only = AppConfig {
        reasoning_effort: "none".into(),
        ..cfg
    };
    let request_args = build_args(&request_only, "token");
    assert!(!request_args.iter().any(|arg| arg == "--reasoning-effort"));
}

#[test]
fn build_args_includes_multimodal_projector() {
    let cfg = AppConfig {
        active_model: "qwen38.gguf".into(),
        mmproj: "mmproj-Qwen3.8-F32.gguf".into(),
        ..AppConfig::default()
    };
    let args = build_args(&cfg, "token");
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--mmproj", "mmproj-Qwen3.8-F32.gguf"]));
}

#[test]
fn dedicated_arguments_are_emitted_once_and_advanced_values_cannot_win() {
    let cfg = AppConfig {
        active_model: "model.gguf".into(),
        ngl: 77,
        ctx_size: 8192,
        server_args: vec![
            "--min-p".into(),
            "0.05".into(),
            "--ctx-size".into(),
            "999".into(),
        ],
        ..AppConfig::default()
    };
    assert!(cfg.validate().is_err());
    let safe = AppConfig {
        server_args: vec!["--min-p".into(), "0.05".into()],
        ..cfg
    };
    let args = build_args(&safe, "token");
    assert_eq!(
        args.iter()
            .filter(|arg| arg.as_str() == "--ctx-size")
            .count(),
        1
    );
    assert!(args.windows(2).any(|pair| pair == ["--ctx-size", "8192"]));
}

#[test]
fn startup_child_is_tracked_before_readiness() {
    let child = if cfg!(windows) {
        Command::new("cmd")
            .args(["/C", "exit", "0"])
            .spawn()
            .unwrap()
    } else {
        Command::new("sh").args(["-c", "exit 0"]).spawn().unwrap()
    };
    let mut state = ServerState::default();
    state.attach_starting(
        child,
        "http://127.0.0.1:8080/v1".to_string(),
        "token".to_string(),
        "model.gguf".to_string(),
        "mmproj.gguf".to_string(),
        "draft.gguf".to_string(),
    );
    assert_eq!(state.lifecycle, Lifecycle::Starting);
    assert!(state.child.is_some());
    assert_eq!(state.api_key, "token");
    assert_eq!(state.model, "model.gguf");
    assert_eq!(state.mmproj, "mmproj.gguf");
    kill(&mut state.child, None);
}

#[test]
fn readiness_reports_lost_process_tracking_as_cancelled() {
    let shared = Arc::new(Mutex::new(ServerState::default()));
    let err = Arc::new(ErrBuf::default());
    let error = tokio::runtime::Runtime::new()
        .unwrap()
        .block_on(wait_ready(
            shared,
            "http://127.0.0.1:59999/v1",
            "token",
            1,
            &err,
            Readiness {
                health_path: "/health".into(),
                health_authenticated: true,
                expected_model: "model.gguf".into(),
                expected_model_aliases: Vec::new(),
            },
        ))
        .expect_err("an untracked process must cancel readiness");
    assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
    assert_eq!(error.message, "server process tracking was lost");
}

#[test]
fn readiness_reports_an_invalid_server_url_as_validation() {
    let shared = Arc::new(Mutex::new(ServerState::default()));
    let err = Arc::new(ErrBuf::default());
    let error = tokio::runtime::Runtime::new()
        .unwrap()
        .block_on(wait_ready(
            shared,
            "not a server URL",
            "token",
            1,
            &err,
            Readiness {
                health_path: "/health".into(),
                health_authenticated: true,
                expected_model: "model.gguf".into(),
                expected_model_aliases: Vec::new(),
            },
        ))
        .expect_err("an invalid URL must fail readiness");
    assert_eq!(error.kind, crate::error::ErrorKind::Validation);
    assert_eq!(error.message, "server URL has no valid port");
}

#[test]
fn readiness_timeout_reaps_the_tracked_child() {
    let child = if cfg!(windows) {
        Command::new("cmd")
            .args(["/C", "ping 127.0.0.1 -n 8 > NUL"])
            .spawn()
            .unwrap()
    } else {
        Command::new("sh").args(["-c", "sleep 8"]).spawn().unwrap()
    };
    let shared = Arc::new(Mutex::new(ServerState::default()));
    shared.lock().unwrap().attach_starting(
        child,
        "http://127.0.0.1:59999/v1".to_string(),
        "token".to_string(),
        "model.gguf".to_string(),
        String::new(),
        String::new(),
    );
    let err = Arc::new(ErrBuf::default());
    err.push(b"loading model tensors");
    let result = tokio::runtime::Runtime::new().unwrap().block_on(wait_ready(
        shared.clone(),
        "http://127.0.0.1:59999/v1",
        "token",
        1,
        &err,
        Readiness {
            health_path: "/health".into(),
            health_authenticated: true,
            expected_model: "model.gguf".into(),
            expected_model_aliases: Vec::new(),
        },
    ));
    let error = result.expect_err("an unresponsive server must time out");
    assert_eq!(error.kind, crate::error::ErrorKind::Timeout);
    assert_eq!(error.code, Some("startup_timeout"));
    assert!(error.message.contains("server start timed out after 1s"));
    assert!(error.message.contains("loading model tensors"));
    assert!(shared.lock().unwrap().child.is_none());
}

#[test]
fn readiness_reports_process_exit_without_waiting_for_the_start_deadline() {
    let child = if cfg!(windows) {
        Command::new("cmd")
            .args(["/C", "exit", "7"])
            .spawn()
            .unwrap()
    } else {
        Command::new("sh").args(["-c", "exit 7"]).spawn().unwrap()
    };
    let shared = Arc::new(Mutex::new(ServerState::default()));
    let url = "http://127.0.0.1:59999/v1";
    shared.lock().unwrap().attach_starting(
        child,
        url.into(),
        "token".into(),
        "model.gguf".into(),
        String::new(),
        String::new(),
    );
    let err = Arc::new(ErrBuf::default());
    err.push(b"failed to allocate model buffer");
    let result = tokio::runtime::Runtime::new().unwrap().block_on(async {
        tokio::time::timeout(
            Duration::from_secs(10),
            wait_ready(
                shared.clone(),
                url,
                "token",
                SERVER_START_TIMEOUT_SECS,
                &err,
                Readiness {
                    health_path: "/health".into(),
                    health_authenticated: true,
                    expected_model: "model.gguf".into(),
                    expected_model_aliases: Vec::new(),
                },
            ),
        )
        .await
    });
    let child_reaped = {
        let mut state = shared.lock().unwrap();
        let reaped = state.child.is_none();
        kill(&mut state.child, None);
        reaped
    };
    let error = result
        .expect("an exited server must fail promptly")
        .expect_err("a failed process must not become ready");
    assert_eq!(error.kind, crate::error::ErrorKind::Unavailable);
    assert_eq!(error.code, Some("memory_exhausted"));
    assert!(error.message.contains("server exited before ready (7)"));
    assert!(error.message.contains("failed to allocate model buffer"));
    assert!(child_reaped);
}
#[cfg(windows)]
#[test]
fn dropping_a_server_owner_reclaims_process_key_file_and_reader() {
    for _ in 0..3 {
        let mut command = crate::procutil::std_command("cmd");
        command
            .args(["/c", "ping -n 60 127.0.0.1 > nul"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        let mut process = crate::procutil::OwnedChild::spawn(&mut command).unwrap();
        let exit = crate::procutil::ProcessExitProbe::open(process.id()).unwrap();
        let path = create_api_key_file("synthetic-start-token")
            .unwrap()
            .unwrap();
        let reader =
            OutputReader::attach(process.stderr.take().unwrap(), Arc::new(ErrBuf::default()))
                .unwrap();
        let mut owner = Child::from(process);
        owner.cleanup.key_file = Some(ApiKeyFile(path.clone()));
        owner.cleanup.output_readers = vec![reader];
        let started = Instant::now();
        drop(owner);
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "reader teardown must not await pipe EOF"
        );
        assert!(exit.exited());
        assert!(!path.exists());
    }
}

#[cfg(windows)]
#[test]
fn dropping_a_stderr_reader_does_not_require_terminating_its_writer() {
    let mut process = crate::procutil::std_command("cmd")
        .args(["/c", "ping -n 60 127.0.0.1 > nul"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let reader =
        OutputReader::attach(process.stderr.take().unwrap(), Arc::new(ErrBuf::default())).unwrap();
    let started = Instant::now();
    drop(reader);
    let elapsed = started.elapsed();
    let still_running = process.try_wait().unwrap().is_none();
    crate::procutil::terminate_pid(process.id());
    let _ = process.wait();
    assert!(still_running);
    assert!(elapsed < Duration::from_secs(2));
}

#[test]
fn diagnostic_tokens_remain_redacted_when_terminal_sequences_split_them() {
    let secret = "synthetic-token";
    for token in [
        "synthetic-token",
        "synthetic-\x1b[31mtoken\x1b[0m",
        "synthetic-\x1b]0;synthetic-title\x07token",
        "synthetic-\x1b]0;synthetic-title\x1b\\token",
    ] {
        let message = format!("前🙂 \x1b[32mcontext\x1b[0m {token} 終\n");
        for chunk_size in [1, 3, message.len()] {
            let ring = ErrBuf::default();
            ring.set_secret(secret);
            for chunk in message.as_bytes().chunks(chunk_size) {
                ring.push(chunk);
            }
            let tail = ring.tail();
            eprintln!("diagnostic token={token:?} chunk={chunk_size} tail={tail:?}");
            assert_eq!(tail, "前🙂 context [REDACTED] 終\n");
            assert!(!tail.contains(secret));
            assert!(!tail.contains('\x1b'));
        }
    }
}

#[test]
fn diagnostic_redaction_keeps_empty_clear_and_replacement_secret_contracts() {
    let ring = ErrBuf::default();
    ring.push("前🙂 \x1b[32mpublic\x1b[0m synthetic-token".as_bytes());
    assert_eq!(ring.tail(), "前🙂 public synthetic-token");
    ring.clear();
    ring.set_secret("old-token");
    ring.push(b"old-token");
    assert_eq!(ring.tail(), "[REDACTED]");
    ring.clear();
    assert!(ring.tail().is_empty());
    ring.push(b"old-\x1b[31mtoken\x1b[0m");
    assert_eq!(ring.tail(), "[REDACTED]");
    ring.clear();
    ring.set_secret("new-token");
    ring.push(b"old-token new-\x1b]0;title\x07token");
    assert_eq!(ring.tail(), "old-token [REDACTED]");
    ring.clear_secret();
    assert_eq!(ring.tail(), "old-token new-token");
    ring.clear();
    assert!(ring.tail().is_empty());
}

#[test]
fn diagnostic_redaction_preserves_raw_and_visible_escape_containing_secrets() {
    let ring = ErrBuf::default();
    let secret = "synthetic-\x1b[31mtoken\x1b[0m";
    ring.set_secret(secret);
    for token in [secret, "synthetic-token", "synthetic-\x1b[32mtoken\x1b[0m"] {
        ring.clear();
        ring.push(format!("readable {token} 🙂").as_bytes());
        assert_eq!(ring.tail(), "readable [REDACTED] 🙂");
    }
    ring.clear();
    ring.set_secret("\x1b[31m\x1b[0m");
    ring.push(b"visible \x1b[31m\x1b[0m text");
    assert_eq!(ring.tail(), "visible [REDACTED] text");
    ring.clear();
    ring.push(b"visible text");
    assert_eq!(ring.tail(), "visible text");
}

#[test]
fn diagnostic_stream_labels_and_retention_survive_normalized_redaction() {
    // Supplement to the public push/tail cases: stdout is a private helper.
    let ring = ErrBuf::default();
    ring.set_secret("synthetic-token");
    ring.push_stdout(&vec![b'x'; CAP * 16]);
    ring.push_stdout("\ncore 🙂 synthetic-\x1b[31mtoken\x1b[0m".as_bytes());
    ring.push(&vec![b'y'; CAP * 16]);
    ring.push(b"\nwrapper synthetic-\x1b]0;title\x07token");
    let tail = ring.tail();
    eprintln!("diagnostic streams tail={tail:?}");
    assert!(tail.starts_with("[stdout]\n"));
    assert!(tail.contains("core 🙂 [REDACTED]"));
    assert!(tail.contains("\n[stderr]\n"));
    assert!(tail.contains("wrapper [REDACTED]"));
    assert!(!tail.contains("synthetic-token"));
    assert!(!tail.contains('\x1b'));
    assert!(tail.len() < CAP * 3);
    ring.clear();
    assert!(ring.tail().is_empty());
    ring.push_stdout(b"next synthetic-token");
    assert_eq!(ring.tail(), "[stdout]\nnext [REDACTED]");
}

#[test]
fn status_memory_keeps_fallbacks_for_missing_execution_bindings_and_inactive_sessions() {
    // Supplementary fallback coverage; actual readiness is exercised by smoke_fake.
    struct Area(PathBuf);
    impl Drop for Area {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let root = std::env::temp_dir().join(format!("aiolm-memory-fallback-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&root).unwrap();
    let area = Area(root.clone());
    let selected = root.join("selected.gguf");
    let loaded = root.join("loaded.gguf");
    let projector = root.join("projector.gguf");
    for (path, mib) in [(&selected, 16), (&loaded, 8), (&projector, 2)] {
        std::fs::File::create(path)
            .unwrap()
            .set_len(mib * 1024 * 1024)
            .unwrap();
    }
    let cfg = AppConfig {
        active_model: selected.to_string_lossy().into_owned(),
        ctx_size: 1024,
        parallel: 1,
        ..Default::default()
    };
    let mut state = ServerState::new();
    state.model = loaded.to_string_lossy().into_owned();
    state.mmproj = projector.to_string_lossy().into_owned();
    let expected_live =
        serde_json::to_value(estimate_memory(&cfg, &state.model, &state.mmproj)).unwrap();
    let expected_selected =
        serde_json::to_value(estimate_memory(&cfg, &cfg.active_model, &cfg.mmproj)).unwrap();
    let mut observations = Vec::new();
    for lifecycle in [Lifecycle::Starting, Lifecycle::Ready, Lifecycle::Stopping] {
        state.lifecycle = lifecycle;
        for binding in [None, Some(""), Some(" \t ")] {
            state.execution = binding.map(|active_model| AppConfig {
                active_model: active_model.into(),
                ctx_size: 4096,
                parallel: 4,
                ..Default::default()
            });
            observations.push((
                serde_json::to_value(estimate_status_memory(&cfg, &state)).unwrap(),
                expected_live.clone(),
            ));
        }
        state.model.clear();
        observations.push((
            serde_json::to_value(estimate_status_memory(&cfg, &state)).unwrap(),
            expected_selected.clone(),
        ));
        state.model = loaded.to_string_lossy().into_owned();
    }
    state.execution = Some(AppConfig {
        active_model: state.model.clone(),
        ctx_size: 4096,
        parallel: 4,
        ..Default::default()
    });
    for lifecycle in [Lifecycle::Stopped, Lifecycle::Crashed] {
        state.lifecycle = lifecycle;
        observations.push((
            serde_json::to_value(estimate_status_memory(&cfg, &state)).unwrap(),
            expected_selected.clone(),
        ));
    }
    drop(area);
    assert!(
        !root.exists(),
        "owned fallback fixture removed before assertions"
    );
    for (actual, expected) in observations {
        assert_eq!(actual, expected);
    }
}

#[test]
fn build_args_strips_windows_verbatim_prefixes_while_preserving_unicode_and_unc() {
    let cfg = AppConfig {
        active_model: r"\\?\C:\한글 모델\primary dir\model.gguf".into(),
        mmproj: r"\\?\UNC\server\share\한글 폴더\mmproj.gguf".into(),
        spec_type: "draft".into(),
        spec_draft_model: r"\\?\C:\한글 모델\draft dir\draft.gguf".into(),
        lora_adapters: vec![
            crate::config::LoraAdapterConfig {
                path: r"\\?\C:\한글 모델\lora plain.gguf".into(),
                scale: 1.0,
                enabled: true,
            },
            crate::config::LoraAdapterConfig {
                path: r"\\?\UNC\server\share\lora scaled.gguf".into(),
                scale: 0.5,
                enabled: true,
            },
        ],
        server_args: vec![
            "--chat-template-file".into(),
            r"\\?\C:\한글 템플릿\template.jinja".into(),
            r"--mtp-model=\\?\UNC\server\share\mtp.gguf".into(),
        ],
        ..Default::default()
    };
    let args = build_args(&cfg, "");
    assert!(
        args.iter()
            .all(|arg| !arg.contains(r"\\?\") && !arg.contains('?')),
        "verbatim prefix or '?' leaked into llama-server args: {args:?}"
    );
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--model", r"C:\한글 모델\primary dir\model.gguf"]));
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--mmproj", r"\\server\share\한글 폴더\mmproj.gguf"]));
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--spec-draft-model", r"C:\한글 모델\draft dir\draft.gguf"]));
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--lora", r"C:\한글 모델\lora plain.gguf"]));
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--lora-scaled", r"\\server\share\lora scaled.gguf:0.5"]));
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--chat-template-file", r"C:\한글 템플릿\template.jinja"]));
    assert!(args.contains(&r"--mtp-model=\\server\share\mtp.gguf".into()));
}
