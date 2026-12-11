use super::*;
use std::io::Write;

const HELP_CHILD: &str = "AIOLM_PYTHON_HELP_TEST_CHILD";
const HELP_CHILD_NAME: &str = "providers::python_env::tests::server_option_probe_child";

fn help_command(mode: &str) -> std::process::Command {
    let mut command = crate::procutil::std_command(std::env::current_exe().unwrap());
    command
        .env_clear()
        .envs(engine_environment())
        .env(HELP_CHILD, mode)
        .args(["--exact", HELP_CHILD_NAME, "--nocapture"]);
    command
}

fn capture_help(mode: &str, cap: usize) -> crate::procutil::CaptureReport {
    crate::procutil::capture_help_cancellable(
        &mut help_command(mode),
        Duration::from_secs(5),
        cap,
        None,
    )
    .unwrap()
}

#[test]
#[ignore = "set AIOLM_TEST_PYTHON to a Python 3 executable and run with --ignored"]
fn real_python_server_help_uses_utf8_and_preserves_interpreter_isolation() {
    let python = std::env::var_os("AIOLM_TEST_PYTHON")
        .expect("AIOLM_TEST_PYTHON names the Python 3 executable to run");
    // ASCII source also runs in the deliberately non-UTF-8 controls.
    let script = "import json,sys;print('STATE='+json.dumps([sys.flags.isolated,sys.flags.ignore_environment,sys.flags.utf8_mode,sys.stdout.encoding,sys.stderr.encoding]));print('--model caf\\u00e9');print('warning na\\u00efve',file=sys.stderr)";
    let command = |kind| {
        let mut command = crate::procutil::std_command(&python);
        command
            .env_clear()
            .envs(engine_environment())
            .env("LC_ALL", "C")
            .env("PYTHONUTF8", "0")
            .env("PYTHONCOERCECLOCALE", "0")
            .env("PYTHONIOENCODING", "latin-1")
            .args(interpreter_flags(kind));
        command
    };
    let capture = |command: &mut std::process::Command| {
        crate::procutil::capture_help_cancellable(command, Duration::from_secs(10), 4096, None)
            .unwrap()
    };
    let legacy = || {
        let mut command = command(InstallationKind::External);
        command.args(["-c", script]);
        let output = capture(&mut command);
        assert!(output.status.as_ref().unwrap().success());
        assert!(std::str::from_utf8(&output.stdout.bytes).is_err());
        assert!(std::str::from_utf8(&output.stderr.bytes).is_err());
        let mut record = ProbeRecord::default();
        record_server_options(&mut record, output).unwrap();
        assert!(record.server_flags.is_empty());
        assert!(record.errors[0].contains("was not valid UTF-8"));
    };
    legacy();
    for kind in [InstallationKind::Managed, InstallationKind::External] {
        let mut command = command(kind);
        configure_server_help_output(&mut command);
        command.args(["-c", script]);
        let output = capture(&mut command);
        assert!(output.status.as_ref().unwrap().success());
        let stdout = std::str::from_utf8(&output.stdout.bytes).unwrap();
        let stderr = std::str::from_utf8(&output.stderr.bytes).unwrap();
        assert!(stdout.contains("--model café"));
        assert!(stderr.contains("warning naïve"));
        let state: serde_json::Value = serde_json::from_str(
            stdout
                .lines()
                .find_map(|line| line.strip_prefix("STATE="))
                .unwrap(),
        )
        .unwrap();
        let isolated = i32::from(kind == InstallationKind::Managed);
        assert_eq!(
            state,
            serde_json::json!([isolated, isolated, 1, "utf-8", "utf-8"])
        );
        let mut record = ProbeRecord::default();
        record_server_options(&mut record, output).unwrap();
        assert_eq!(record.server_flags, ["--model"]);
        assert!(record.errors.is_empty());
    }
    // Configuring captured help does not alter a later normal child.
    legacy();
}

#[test]
fn server_option_probe_child() {
    let Ok(mode) = std::env::var(HELP_CHILD) else {
        return;
    };
    match mode.as_str() {
        "success" => {
            println!("usage: synthetic --model MODEL --host HOST --model MODEL");
            eprintln!("synthetic initialization warning; --stderr-only is not an option");
        }
        "failure" => {
            println!("--unverified-option VALUE");
            eprintln!("RuntimeError: Failed to infer device type");
            std::process::exit(9);
        }
        "private-failure" => {
            eprintln!("{}", "한".repeat(1600));
            eprintln!("\u{1b}[31mAuthorization: Bearer synthetic-auth-value\u{1b}[0m");
            eprintln!("HOME=synthetic-environment-value");
            eprintln!("https://synthetic-user:synthetic-value@example.invalid");
            eprintln!("to\0ken=synthetic-control-value");
            eprintln!("RuntimeError: Failed to infer device type");
            std::process::exit(9);
        }
        "stdout-overflow" | "stderr-overflow" => {
            println!("--incomplete-option VALUE");
            if mode == "stdout-overflow" {
                std::io::stdout().write_all(&vec![b'x'; 65536]).unwrap();
            } else {
                std::io::stderr().write_all(&vec![b'y'; 65536]).unwrap();
            }
        }
        "stdout-encoding" | "stderr-encoding" => {
            println!("--incomplete-option VALUE");
            if mode == "stdout-encoding" {
                std::io::stdout().write_all(&[0xff]).unwrap();
            } else {
                std::io::stderr().write_all(&[0xff]).unwrap();
            }
        }
        "fork" => {
            // The descendant holds both captured pipes open for a minute.
            // A prompt return from capture must therefore reclaim it too.
            let mut child = help_command("wait")
                .stdout(std::process::Stdio::inherit())
                .stderr(std::process::Stdio::inherit())
                .spawn()
                .unwrap();
            println!("--partial-option VALUE");
            eprintln!("synthetic initialization pending");
            std::io::stdout().flush().unwrap();
            std::io::stderr().flush().unwrap();
            fs::write(std::env::var("AIOLM_HELP_READY_FILE").unwrap(), b"ready").unwrap();
            child.wait().unwrap();
        }
        "wait" => std::thread::sleep(Duration::from_secs(60)),
        _ => panic!("unknown synthetic help mode"),
    }
}

#[test]
fn failed_server_help_keeps_the_real_child_diagnostic_without_accepting_flags() {
    let mut record = ProbeRecord::default();
    record_server_options(&mut record, capture_help("failure", 4096)).unwrap();
    assert!(record.server_flags.is_empty());
    assert_eq!(record.errors.len(), 1);
    assert!(record.errors[0].contains("RuntimeError: Failed to infer device type"));
    assert!(record.errors[0].contains("stderr:"));
    assert!(record.errors[0].contains('9'));
}

#[test]
fn complete_server_help_keeps_stdout_flags_and_allows_stderr_warnings() {
    let mut record = ProbeRecord::default();
    record_server_options(&mut record, capture_help("success", 4096)).unwrap();
    assert_eq!(record.server_flags, ["--host", "--model"]);
    assert!(record.errors.is_empty());
}

#[test]
fn failed_server_help_diagnostic_is_bounded_cleaned_and_conservatively_redacted() {
    let mut record = ProbeRecord::default();
    record_server_options(&mut record, capture_help("private-failure", 16384)).unwrap();
    let error = &record.errors[0];
    assert!(error.contains("RuntimeError: Failed to infer device type"));
    assert!(error.contains("[REDACTED]"));
    assert!(error.chars().count() <= HELP_DIAGNOSTIC_CHARS + 150);
    for private in [
        "synthetic-auth-value",
        "synthetic-environment-value",
        "synthetic-user",
        "synthetic-value",
        "synthetic-control-value",
        "\u{1b}",
        "\0",
    ] {
        assert!(!error.contains(private), "{private}");
    }
}

#[test]
fn truncated_server_help_drains_both_streams_and_never_establishes_options() {
    for (mode, stream) in [("stdout-overflow", "stdout"), ("stderr-overflow", "stderr")] {
        let output = capture_help(mode, 256);
        assert!(output.status.as_ref().unwrap().success());
        assert!(output.stdout.bytes.len() <= 256);
        assert!(output.stderr.bytes.len() <= 256);
        assert!(output.stdout.truncated || output.stderr.truncated);
        let mut record = ProbeRecord::default();
        record_server_options(&mut record, output).unwrap();
        assert!(record.server_flags.is_empty());
        assert!(record.errors[0].contains(&format!("{stream} was truncated")));
    }
}

#[test]
fn invalid_encoding_or_read_failure_in_either_help_stream_rejects_options() {
    for (mode, stream) in [("stdout-encoding", "stdout"), ("stderr-encoding", "stderr")] {
        let mut record = ProbeRecord::default();
        record_server_options(&mut record, capture_help(mode, 4096)).unwrap();
        assert!(record.server_flags.is_empty());
        assert!(record.errors[0].contains(&format!("{stream} was not valid UTF-8")));
    }
    // An OS pipe read error cannot be induced portably. Inject that state
    // into a real otherwise successful capture to cover the same boundary.
    for stdout in [true, false] {
        let mut output = capture_help("success", 4096);
        let stream = if stdout {
            &mut output.stdout
        } else {
            &mut output.stderr
        };
        stream.read_error = Some("synthetic pipe read failure".into());
        let mut record = ProbeRecord::default();
        record_server_options(&mut record, output).unwrap();
        assert!(record.server_flags.is_empty());
        assert!(record.errors[0].contains("could not be read completely"));
    }
}

#[test]
fn server_help_timeout_and_cancellation_reclaim_inherited_pipes_and_reject_flags() {
    for cancellation in [false, true] {
        let root = std::env::temp_dir().join(format!("aiolm-python-help-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let ready = root.join("ready");
        let mut command = help_command("fork");
        command.env("AIOLM_HELP_READY_FILE", &ready);
        let cancel = Arc::new(AtomicBool::new(false));
        let child_cancel = cancel.clone();
        let before = std::time::Instant::now();
        let capture = std::thread::spawn(move || {
            crate::procutil::capture_help_cancellable(
                &mut command,
                if cancellation {
                    Duration::from_secs(5)
                } else {
                    Duration::from_millis(500)
                },
                4096,
                Some(&child_cancel),
            )
            .unwrap()
        });
        if cancellation {
            let deadline = before + Duration::from_secs(4);
            while !ready.exists() && std::time::Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
            cancel.store(true, Ordering::Release);
        }
        let output = capture.join().unwrap();
        assert!(before.elapsed() < Duration::from_secs(5));
        assert!(
            ready.exists(),
            "the actual help child must run before interruption"
        );
        let kind = output.status.as_ref().unwrap_err().kind();
        assert_eq!(
            kind,
            if cancellation {
                std::io::ErrorKind::Interrupted
            } else {
                std::io::ErrorKind::TimedOut
            }
        );
        let mut record = ProbeRecord::default();
        let error = record_server_options(&mut record, output).unwrap_err();
        assert_eq!(
            error.kind,
            if cancellation {
                ErrorKind::Cancelled
            } else {
                ErrorKind::Timeout
            }
        );
        assert!(error.message.contains(if cancellation {
            "cancelled"
        } else {
            "timed out"
        }));
        assert!(error.message.contains("synthetic initialization pending"));
        assert!(record.server_flags.is_empty());
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn already_cancelled_server_help_never_starts_a_child() {
    let mut command = crate::procutil::std_command("synthetic-absent-interpreter");
    let output = crate::procutil::capture_help_cancellable(
        &mut command,
        Duration::from_secs(1),
        4096,
        Some(&AtomicBool::new(true)),
    )
    .unwrap();
    let mut record = ProbeRecord::default();
    assert!(record_server_options(&mut record, output)
        .unwrap_err()
        .message
        .contains("cancelled"));
    assert!(record.server_flags.is_empty());
}

#[test]
fn managed_installs_require_a_healthy_platform_and_server_option_probe() {
    for provider in [ProviderId::Vllm, ProviderId::MlxVlm] {
        let mut record = ProbeRecord {
            version: "synthetic".into(),
            ..Default::default()
        };
        assert!(validate_installed_probe(provider, &record, false).is_ok());
        record
            .errors
            .push("the installed server did not report any supported options".into());
        assert!(validate_installed_probe(provider, &record, false)
            .unwrap_err()
            .contains("supported options"));
        record.errors.clear();
        record.version.clear();
        assert!(validate_installed_probe(provider, &record, false).is_err());
    }
}

#[tokio::test]
async fn cancelled_reprobe_never_reads_a_registration_or_starts_an_interpreter() {
    let cancel = Arc::new(AtomicBool::new(true));
    let error = reprobe_cancellable(
        ProviderId::Vllm,
        "synthetic-absent-registration",
        Some(cancel),
    )
    .await
    .unwrap_err();
    assert_eq!(error.kind, ErrorKind::Cancelled);
    assert!(error.message.contains("cancelled"));
}

#[test]
fn probe_output_is_read_from_the_marked_line_only() {
    let stdout = "INFO import warning\nAIOLM_PROBE={\"version\":\"0.31.0\",\"python_version\":\"3.12.4\",\"accelerator\":\"cuda\",\"architectures\":[\"LlamaForCausalLM\"],\"errors\":[]}\n";
    let record = parse_probe_output(stdout).unwrap();
    assert_eq!(record.version, "0.31.0");
    assert_eq!(record.accelerator, "cuda");
    assert_eq!(record.architectures, vec!["LlamaForCausalLM"]);
    assert!(record.probed_at > 0);
    assert!(parse_probe_output("no marker").is_err());
    assert!(parse_probe_output("AIOLM_PROBE={not json").is_err());
}

#[test]
fn ids_are_stable_and_path_safe() {
    assert_eq!(managed_id("0.31.0"), "managed-0-31-0");
    assert_eq!(managed_id("0.7.6+metal"), "managed-0-7-6-metal");
    assert!(validate_id("managed-0-31-0").is_ok());
    for bad in ["", "../x", "A", "-x", "x/y", &"a".repeat(65)] {
        assert!(validate_id(bad).is_err(), "{bad}");
    }
    let id = external_id(Path::new("/opt/env/bin/python"));
    assert!(validate_id(&id).is_ok());
    assert_eq!(id, external_id(Path::new("/opt/env/bin/python")));
    assert_ne!(id, external_id(Path::new("/opt/other/bin/python")));
}

#[test]
fn python_requirements_match_package_metadata() {
    assert!(python_supported(ProviderId::Vllm, 3, 10));
    assert!(python_supported(ProviderId::Vllm, 3, 14));
    assert!(!python_supported(ProviderId::Vllm, 3, 15));
    assert!(!python_supported(ProviderId::Vllm, 3, 9));
    assert!(python_supported(ProviderId::MlxVlm, 3, 13));
    assert!(!python_supported(ProviderId::MlxVlm, 2, 7));
    assert_eq!(parse_python_version("Python 3.12.1"), Some((3, 12)));
    assert_eq!(parse_python_version("3.11"), Some((3, 11)));
}

#[test]
fn readiness_problems_separate_missing_files_from_unprobed_packages() {
    let manifest = PythonRuntimeManifest {
        format: MANIFEST_FORMAT,
        provider: ProviderId::Vllm,
        id: "external-00000000".into(),
        kind: InstallationKind::External,
        python: std::env::temp_dir()
            .join(format!("aiolm-missing-python-{}", uuid::Uuid::new_v4()))
            .to_string_lossy()
            .into_owned(),
        requested_version: None,
        probe: None,
    };
    let problems = manifest.problems();
    assert_eq!(problems.len(), 2);
    assert!(problems[0].contains("interpreter is missing"));
    assert!(problems[1].contains("not been probed"));
}

#[test]
fn engine_environment_never_lets_an_engine_download_models() {
    let environment = engine_environment();
    assert!(environment
        .iter()
        .any(|(key, value)| key == "HF_HUB_OFFLINE" && value == "1"));
    assert!(!environment.iter().any(|(key, _)| key == "PYTHONPATH"));
}

#[test]
fn parent_plugin_controls_cannot_override_the_selected_runtime() {
    let environment = engine_environment_from(vec![
        ("VLLM_PLUGINS".into(), "foreign".into()),
        ("VLLM_MLX_DEVICE".into(), "cpu".into()),
        ("MLX_METAL_PATH".into(), "synthetic-library".into()),
        ("PYTHONPATH".into(), "synthetic-module".into()),
        ("CUDA_VISIBLE_DEVICES".into(), "0".into()),
    ]);
    assert!(!environment.iter().any(|(key, _)| {
        let key = key.to_string_lossy();
        key.starts_with("VLLM_") || key.starts_with("MLX_") || key == "PYTHONPATH"
    }));
    assert!(environment
        .iter()
        .any(|(key, value)| key == "CUDA_VISIBLE_DEVICES" && value == "0"));
}

#[test]
fn installer_output_is_split_across_reads_and_bounded_per_line() {
    let mut lines = LineSplitter::default();
    assert!(lines.push(b"Collecting vl").is_empty());
    assert_eq!(
        lines.push(b"lm\r\nDownloading 10%\r20%\rdone\n"),
        vec!["Collecting vllm", "Downloading 10%", "20%", "done"]
    );
    let long = vec![b'x'; MAX_OUTPUT_LINE * 3];
    assert!(lines.push(&long).is_empty());
    assert_eq!(lines.pending.len(), MAX_OUTPUT_LINE, "memory stays bounded");
    let cut = lines.push(b"\n");
    assert_eq!(cut.len(), 1);
    assert!(
        cut[0].ends_with(" [truncated]") && cut[0].len() == MAX_OUTPUT_LINE + " [truncated]".len()
    );
    assert!(lines.push(b"tail without newline").is_empty());
    assert_eq!(lines.finish().as_deref(), Some("tail without newline"));
    assert_eq!(lines.finish(), None);
    for eof in [false, true] {
        assert!(lines.push(&[0xff; MAX_OUTPUT_LINE]).is_empty());
        let output = if eof {
            lines.finish().unwrap()
        } else {
            lines.push(b"\n").pop().unwrap()
        };
        assert!(output.len() <= MAX_OUTPUT_LINE + " [truncated]".len());
        let content = output.strip_suffix(" [truncated]").unwrap();
        assert!(!content.is_empty());
        assert!(content.chars().all(|ch| ch == '\u{fffd}'));
    }
}

#[test]
fn probe_records_keep_task_and_modality_lists_and_accept_older_records() {
    let stdout = "AIOLM_PROBE={\"version\":\"0.7.6\",\"model_types\":[\"gemma3n\",\"bert\",\"qwen_image\"],\"audio_model_types\":[\"gemma3n\"],\"embedding_model_types\":[\"bert\"],\"image_generation_model_types\":[\"qwen_image\"],\"package_scan\":1,\"errors\":[]}";
    let record = parse_probe_output(stdout).unwrap();
    assert_eq!(record.audio_model_types, vec!["gemma3n"]);
    assert_eq!(record.embedding_model_types, vec!["bert"]);
    assert_eq!(record.image_generation_model_types, vec!["qwen_image"]);
    assert_eq!(record.package_scan, 1);
    let older = parse_probe_output("AIOLM_PROBE={\"version\":\"0.7.6\",\"errors\":[]}").unwrap();
    assert!(older.audio_model_types.is_empty() && older.embedding_model_types.is_empty());
    assert_eq!(older.package_scan, 0);
}

#[test]
fn the_mlx_probe_reads_package_sources_without_importing_them() {
    // The scan must not import model packages: only `mlx_vlm.models`
    // itself is imported, and each package is opened as text.
    let start = MLX_VLM_PROBE
        .find("# Package sources are read as text")
        .unwrap();
    let scan = &MLX_VLM_PROBE[start..];
    for forbidden in ["import_module", "__import__", "exec(", "eval(", "importlib"] {
        assert!(!scan.contains(forbidden), "{forbidden}");
    }
    assert!(scan.contains("out[\"package_scan\"] = 1"));
}

#[test]
fn managed_metal_plan_never_resolves_a_pypi_plugin_or_collides_with_linux() {
    let args = install_arguments(
        ProviderId::Vllm,
        "0.30.0",
        true,
        Path::new("synthetic-constraints.txt"),
    )
    .unwrap();
    assert!(args.contains(&metal_env::CORE_WHEEL.into()));
    assert!(args.contains(&format!(
        "vllm-metal[gguf,stt] @ {}",
        metal_env::PLUGIN_WHEEL
    )));
    assert!(!args
        .iter()
        .any(|arg| arg == "vllm-metal==0.30.0" || arg.contains("latest")));
    assert!(install_arguments(
        ProviderId::Vllm,
        "0.31.0",
        true,
        Path::new("constraints.txt")
    )
    .is_err());
    let metal = managed_variant_id("0.30.0", metal_env::VARIANT);
    assert_ne!(metal, managed_id("0.30.0"));
    validate_id(&format!("{metal}-0123456789ab")).unwrap();
    let linux = install_arguments(ProviderId::Vllm, "0.31.0", false, Path::new("unused")).unwrap();
    assert_eq!(linux.last().unwrap(), "vllm==0.31.0");
    assert!(linux.iter().any(|arg| arg == "--only-binary=:all:"));
    let mlx = install_arguments(ProviderId::MlxVlm, "0.7.6", false, Path::new("unused")).unwrap();
    assert_eq!(mlx.last().unwrap(), "mlx-vlm==0.7.6");
    assert!(mlx.iter().any(|arg| arg == "--only-binary=:all:"));
}

#[test]
fn old_manifest_probe_provenance_defaults_survive_round_trip() {
    let manifest: PythonRuntimeManifest = serde_json::from_str(r#"{"format":1,"provider":"vllm","id":"external-old","kind":"external","python":"synthetic-python","probe":{"version":"0.31.0","accelerator":"cuda"}}"#).unwrap();
    let probe = manifest.probe.as_ref().unwrap();
    assert_eq!(probe.variant, "");
    assert_eq!(probe.metal_registry_scan, 0);
    assert!(!probe.metal_native_importable);
    let round_trip: PythonRuntimeManifest =
        serde_json::from_slice(&serde_json::to_vec(&manifest).unwrap()).unwrap();
    assert_eq!(round_trip, manifest);
}

#[test]
fn missing_wheel_errors_name_the_package_and_explain_source_build_policy() {
    for line in [
        "ERROR: Could not find a version that satisfies the requirement synthetic-dependency[extra]>=2 (from vllm) (from versions: none)",
        "ERROR: No matching distribution found for synthetic-dependency>=2",
    ] {
        assert_eq!(
            missing_wheel_message(line).as_deref(),
            Some("No compatible binary wheel is available for synthetic-dependency. Source builds are disabled for safety.")
        );
    }
    assert!(missing_wheel_message("ERROR: Connection refused").is_none());
    assert_eq!(
        missing_wheel_message("ERROR: No matching distribution found for <invalid>").as_deref(),
        Some("A dependency has no compatible binary wheel. Source builds are disabled for safety.")
    );
}

#[cfg(unix)]
#[tokio::test]
async fn binary_only_install_failure_surfaces_the_missing_dependency() {
    let error = run_logged(
        Path::new("/bin/sh"),
        &[
            "-c",
            "printf '%s\\n' 'ERROR: No matching distribution found for synthetic-dependency>=2' >&2; exit 1",
            "install",
            "--only-binary=:all:",
        ],
        &Arc::new(AtomicBool::new(false)),
        |_| {},
        LoggedOperation::ManagedInstall,
    )
    .await
    .unwrap_err();
    assert_eq!(error.kind, ErrorKind::Unavailable);
    assert!(error
        .message
        .contains("No compatible binary wheel is available for synthetic-dependency."));
    assert!(error
        .message
        .contains("Source builds are disabled for safety."));
}

#[tokio::test]
async fn cancelled_installer_never_starts_a_child() {
    let cancel = Arc::new(AtomicBool::new(true));
    let error = run_logged(
        Path::new("synthetic-nonexistent-installer"),
        &[],
        &cancel,
        |_| {},
        LoggedOperation::ManagedInstall,
    )
    .await
    .unwrap_err();
    assert_eq!(error, AppError::cancelled("runtime installation cancelled"));
}

#[test]
#[ignore = "subprocess fixture invoked by the cancellation test"]
fn synthetic_installer_waits_for_cancellation() {
    println!("AIOLM_SYNTHETIC_INSTALLER_STARTED={}", std::process::id());
    std::thread::sleep(Duration::from_secs(30));
}

#[tokio::test]
async fn cancelled_running_installer_cleans_owned_staging_without_publication() {
    let root = std::env::temp_dir().join(format!("aiolm-metal-cancel-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(root.join("venv")).unwrap();
    fs::write(root.join("venv").join("synthetic-package"), "partial").unwrap();
    let cleanup = StagingCleanup(root.clone());
    let cancel = Arc::new(AtomicBool::new(false));
    let runner = std::env::current_exe().unwrap();
    let mut installer_pid = None;
    #[cfg(windows)]
    let mut exit_probe = None;
    let result = run_logged(
        &runner,
        &[
            "--exact",
            "providers::python_env::tests::synthetic_installer_waits_for_cancellation",
            "--ignored",
            "--nocapture",
        ],
        &cancel,
        |line| {
            if let Some((_, pid)) = line.split_once("AIOLM_SYNTHETIC_INSTALLER_STARTED=") {
                let pid = pid.parse::<u32>().unwrap();
                installer_pid = Some(pid);
                #[cfg(windows)]
                {
                    exit_probe = crate::procutil::ProcessExitProbe::open(pid);
                }
                cancel.store(true, Ordering::Release);
            }
        },
        LoggedOperation::ManagedInstall,
    )
    .await;
    assert_eq!(
        result.unwrap_err(),
        AppError::cancelled("runtime installation cancelled")
    );
    assert!(installer_pid.is_some(), "installer did not report its PID");
    #[cfg(unix)]
    {
        // ECHILD proves the runner has already reaped its direct child.
        let result = unsafe {
            libc::waitpid(
                installer_pid.unwrap() as i32,
                std::ptr::null_mut(),
                libc::WNOHANG,
            )
        };
        assert_eq!(result, -1, "installer was not reaped before return");
        assert_eq!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(libc::ECHILD)
        );
    }
    #[cfg(windows)]
    assert!(exit_probe
        .expect("retained installer process handle")
        .exited());
    assert!(!root.join(MANIFEST).exists());
    drop(cleanup);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::fs::try_exists(&root).await.unwrap() && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(!root.exists());
}

#[test]
fn failed_staging_cleanup_preserves_separate_external_environment() {
    let root = std::env::temp_dir().join(format!("aiolm-metal-cleanup-{}", uuid::Uuid::new_v4()));
    let staging = root.join("owned");
    let external = root.join("external");
    fs::create_dir_all(&staging).unwrap();
    fs::create_dir_all(&external).unwrap();
    fs::write(external.join("python"), "synthetic external interpreter").unwrap();
    {
        let _cleanup = StagingCleanup(staging.clone());
    }
    assert!(!staging.exists());
    assert!(external.join("python").is_file());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn forgetting_external_metal_registration_preserves_selected_environment() {
    let root = std::env::temp_dir().join(format!("aiolm-metal-external-{}", uuid::Uuid::new_v4()));
    let registration = root.join("registration");
    let external = root.join("user-environment");
    fs::create_dir_all(&external).unwrap();
    let python = external.join("python");
    fs::write(&python, "synthetic interpreter").unwrap();
    let manifest = PythonRuntimeManifest {
        format: MANIFEST_FORMAT,
        provider: ProviderId::Vllm,
        id: "external-metal-synthetic".into(),
        kind: InstallationKind::External,
        python: python.to_string_lossy().into_owned(),
        requested_version: None,
        probe: Some(ProbeRecord {
            variant: metal_env::VARIANT.into(),
            ..Default::default()
        }),
    };
    write(&manifest, &registration).unwrap();
    remove_registration_at(&manifest, &registration).unwrap();
    assert!(!registration.exists());
    assert_eq!(
        fs::read_to_string(&python).unwrap(),
        "synthetic interpreter"
    );
    fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[test]
fn synthetic_installer_continues_output_to_natural_exit() -> std::io::Result<()> {
    use std::io::Write;

    let stdout = std::io::stdout();
    let mut output = stdout.lock();
    writeln!(output)?;
    writeln!(output, "AIOLM_OUTPUT_START={}", std::process::id())?;
    writeln!(output, "AIOLM_OUTPUT_CANCEL_POINT")?;
    output.flush()?;
    for sequence in 0..200 {
        for part in 0..8 {
            writeln!(output, "AIOLM_OUTPUT_TICK={sequence}:{part}")?;
        }
        output.flush()?;
        std::thread::sleep(Duration::from_millis(10));
    }
    writeln!(output, "AIOLM_OUTPUT_NATURAL_COMPLETION")?;
    output.flush()
}

#[cfg(windows)]
#[derive(Debug, Default)]
struct ContinuingOutputObservation {
    result: Option<Result<(), AppError>>,
    outer_elapsed: bool,
    starts: usize,
    cancel_points: usize,
    cancelled_by_progress: bool,
    ticks: usize,
    ticks_after_cancel: usize,
    natural_completion_lines: usize,
    maximum_progress_gap: Duration,
    progress_to_return: Option<Duration>,
    exit_code: Option<u32>,
    forced_cleanup: bool,
    errors: Vec<String>,
}

#[cfg(windows)]
fn observe_continuing_installer(
    cancel_at_progress: bool,
) -> Result<ContinuingOutputObservation, String> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::{
        Foundation::WAIT_OBJECT_0,
        System::Threading::{
            GetExitCodeProcess, OpenProcess, TerminateProcess, WaitForSingleObject,
            PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
        },
    };

    let root = std::env::temp_dir().join(format!(
        "aiolm-python-continuing-output-{}",
        uuid::Uuid::new_v4()
    ));
    fs::create_dir(&root).map_err(|error| error.to_string())?;
    let cleanup = StagingCleanup(root.clone());
    let execution = (|| -> Result<ContinuingOutputObservation, String> {
        fs::create_dir(root.join("venv")).map_err(|error| error.to_string())?;
        fs::write(root.join("venv/synthetic-package"), "partial")
            .map_err(|error| error.to_string())?;
        let runner = std::env::current_exe().map_err(|error| error.to_string())?;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|error| error.to_string())?;
        let cancel = Arc::new(AtomicBool::new(false));
        let mut observed = ContinuingOutputObservation::default();
        let mut process: Option<OwnedHandle> = None;
        let mut first_progress = None;
        let mut last_progress = None;
        let result = runtime.block_on(async {
            let work = run_logged(
                &runner,
                &[
                    "--exact",
                    "providers::python_env::tests::synthetic_installer_continues_output_to_natural_exit",
                    "--nocapture",
                    "--test-threads=1",
                ],
                &cancel,
                |line| {
                    if !line.starts_with("AIOLM_OUTPUT_") {
                        return;
                    }
                    let now = std::time::Instant::now();
                    first_progress.get_or_insert(now);
                    if let Some(previous) = last_progress.replace(now) {
                        observed.maximum_progress_gap =
                            observed.maximum_progress_gap.max(now.duration_since(previous));
                    }
                    if let Some(pid) = line.strip_prefix("AIOLM_OUTPUT_START=") {
                        observed.starts += 1;
                        match pid.parse::<u32>() {
                            Ok(pid) if process.is_none() => {
                                let handle = unsafe {
                                    OpenProcess(
                                        PROCESS_SYNCHRONIZE
                                            | PROCESS_QUERY_LIMITED_INFORMATION
                                            | PROCESS_TERMINATE,
                                        0,
                                        pid,
                                    )
                                };
                                if handle.is_null() {
                                    observed.errors.push(std::io::Error::last_os_error().to_string());
                                } else {
                                    process = Some(unsafe { OwnedHandle::from_raw_handle(handle) });
                                }
                            }
                            _ => observed.errors.push("invalid or repeated helper PID".into()),
                        }
                    } else if line == "AIOLM_OUTPUT_CANCEL_POINT" {
                        observed.cancel_points += 1;
                        if cancel_at_progress {
                            cancel.store(true, Ordering::Release);
                            observed.cancelled_by_progress = true;
                        }
                    } else if line.starts_with("AIOLM_OUTPUT_TICK=") {
                        observed.ticks += 1;
                        observed.ticks_after_cancel += usize::from(observed.cancelled_by_progress);
                    } else if line == "AIOLM_OUTPUT_NATURAL_COMPLETION" {
                        observed.natural_completion_lines += 1;
                    }
                },
                LoggedOperation::ManagedInstall,
            );
            // A failing baseline still runs a finite producer; this bound
            // drops work and its process-tree owner on a fixture failure.
            tokio::time::timeout(Duration::from_secs(8), work).await
        });
        observed.progress_to_return = first_progress.map(|instant| instant.elapsed());
        match result {
            Ok(result) => observed.result = Some(result),
            Err(_) => observed.outer_elapsed = true,
        }
        // Own the runtime explicitly: all detached stream futures are
        // cancelled before process synchronization and filesystem cleanup.
        drop(runtime);
        if let Some(process) = process {
            let handle = process.as_raw_handle();
            let mut wait = unsafe { WaitForSingleObject(handle, 5000) };
            if wait != WAIT_OBJECT_0 {
                observed.forced_cleanup = true;
                if unsafe { TerminateProcess(handle, 1) } == 0 {
                    observed
                        .errors
                        .push(std::io::Error::last_os_error().to_string());
                }
                wait = unsafe { WaitForSingleObject(handle, 5000) };
            }
            if wait != WAIT_OBJECT_0 {
                observed
                    .errors
                    .push(format!("helper exit was not observed: {wait}"));
            } else {
                let mut code = 0;
                if unsafe { GetExitCodeProcess(handle, &mut code) } == 0 {
                    observed
                        .errors
                        .push(std::io::Error::last_os_error().to_string());
                } else {
                    observed.exit_code = Some(code);
                }
            }
        } else {
            observed
                .errors
                .push("no retained helper process handle".into());
        }
        Ok(observed)
    })();
    // Neither expected RED nor a setup/control error asserts before this
    // owned path's removal has been attempted and its result recorded.
    let manifest_absent = !root.join(MANIFEST).exists();
    let removal = match fs::remove_dir_all(&root) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    };
    drop(cleanup);
    let remaining = root.exists();
    let mut observed = execution.map_err(|error| {
        format!("setup failed: {error}; cleanup={removal:?}; path_remaining={remaining}")
    })?;
    if !manifest_absent || removal.is_err() || remaining {
        observed.errors.push(format!(
            "manifest_absent={manifest_absent}; cleanup={removal:?}; path_remaining={remaining}"
        ));
    }
    Ok(observed)
}

#[cfg(windows)]
#[test]
fn installer_cancels_continuing_output_before_natural_completion() -> Result<(), String> {
    let normal = observe_continuing_installer(false)?;
    let cancelled = observe_continuing_installer(true)?;
    // Both cases have disposed their runtime, synchronized their retained
    // process handle and attempted checked staging cleanup before assertions.
    eprintln!("normal: {normal:#?}\ncancelled: {cancelled:#?}");
    assert!(normal.errors.is_empty(), "{normal:#?}");
    assert!(
        !normal.outer_elapsed && !normal.forced_cleanup,
        "{normal:#?}"
    );
    assert_eq!(normal.result, Some(Ok(())), "{normal:#?}");
    assert_eq!(normal.starts, 1, "{normal:#?}");
    assert_eq!(normal.cancel_points, 1, "{normal:#?}");
    assert!(normal.ticks > 0, "{normal:#?}");
    assert_eq!(normal.exit_code, Some(0), "{normal:#?}");
    assert!(cancelled.errors.is_empty(), "{cancelled:#?}");
    assert!(
        !cancelled.outer_elapsed && !cancelled.forced_cleanup,
        "{cancelled:#?}"
    );
    assert_eq!(cancelled.starts, 1, "{cancelled:#?}");
    assert_eq!(cancelled.cancel_points, 1, "{cancelled:#?}");
    assert!(cancelled.cancelled_by_progress, "{cancelled:#?}");
    assert_eq!(
        cancelled.result,
        Some(Err(AppError::cancelled("runtime installation cancelled"))),
        "{cancelled:#?}"
    );
    assert_ne!(
        cancelled.exit_code,
        Some(0),
        "cancellation waited for natural helper completion: {cancelled:#?}"
    );
    assert_eq!(cancelled.natural_completion_lines, 0, "{cancelled:#?}");
    Ok(())
}

#[test]
fn launch_probe_cache_tracks_healthy_manifests_and_invalidates_on_edits_or_removal() {
    const WORKER_ENV: &str = "AIOLM_PYTHON_LAUNCH_CACHE_WORKER";
    struct TempHome(PathBuf);
    impl Drop for TempHome {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let home =
        TempHome(std::env::temp_dir().join(format!("aiolm-py-cache-{}", uuid::Uuid::new_v4())));
    fs::create_dir_all(&home.0).unwrap();
    let output =
        crate::procutil::std_command(std::env::current_exe().expect("current test executable"))
            .args([
                "--exact",
                "providers::python_env::tests::isolated_python_launch_cache_worker",
                "--nocapture",
                "--test-threads=1",
            ])
            .env("AIOLM_HOME", &home.0)
            .env(WORKER_ENV, "1")
            .output()
            .expect("spawn python launch cache worker");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "worker failed ({:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        output.status
    );
    assert!(
        stdout.contains("test result: ok. 1 passed"),
        "worker did not run exact test:\n{stdout}"
    );
}

#[test]
fn isolated_python_launch_cache_worker() {
    if std::env::var_os("AIOLM_PYTHON_LAUNCH_CACHE_WORKER").is_none() {
        return;
    }
    let home = PathBuf::from(std::env::var_os("AIOLM_HOME").expect("isolated AIOLM_HOME"));
    assert_eq!(crate::home::aiolm_home(), home);

    let id = "managed-0-31-0";
    let python = home.join("fake-python.exe");
    fs::write(&python, b"python v1").unwrap();
    let dir = runtime_dir(ProviderId::Vllm, id).unwrap();
    let mut manifest = PythonRuntimeManifest {
        format: MANIFEST_FORMAT,
        provider: ProviderId::Vllm,
        id: id.into(),
        kind: InstallationKind::Managed,
        python: python.to_string_lossy().into_owned(),
        requested_version: Some("0.31.0".into()),
        probe: Some(ProbeRecord {
            version: "0.31.0".into(),
            ..Default::default()
        }),
    };
    write(&manifest, &dir).unwrap();
    assert!(!is_launch_probe_fresh(ProviderId::Vllm, id));

    record_launch_probe_fresh(ProviderId::Vllm, id, &manifest);
    assert!(is_launch_probe_fresh(ProviderId::Vllm, id));

    // Modifying the interpreter binary invalidates the cache.
    fs::write(&python, b"python v2 (changed size)").unwrap();
    assert!(!is_launch_probe_fresh(ProviderId::Vllm, id));

    record_launch_probe_fresh(ProviderId::Vllm, id, &manifest);
    assert!(is_launch_probe_fresh(ProviderId::Vllm, id));

    // Rewriting the manifest invalidates the cache, and unhealthy probes are not cached.
    manifest
        .probe
        .as_mut()
        .unwrap()
        .errors
        .push("missing package".into());
    write(&manifest, &dir).unwrap();
    assert!(!is_launch_probe_fresh(ProviderId::Vllm, id));
    record_launch_probe_fresh(ProviderId::Vllm, id, &manifest);
    assert!(!is_launch_probe_fresh(ProviderId::Vllm, id));

    // Healthy again, then removed.
    manifest.probe.as_mut().unwrap().errors.clear();
    write(&manifest, &dir).unwrap();
    record_launch_probe_fresh(ProviderId::Vllm, id, &manifest);
    assert!(is_launch_probe_fresh(ProviderId::Vllm, id));
    remove_registration_at(&manifest, &dir).unwrap();
    assert!(!is_launch_probe_fresh(ProviderId::Vllm, id));
}

#[cfg(not(windows))]
#[test]
fn interpreter_search_reaches_standard_installs_an_app_opened_from_finder_does_not_inherit() {
    let path = std::env::join_paths(["/synthetic/bin", "/usr/local/bin"]).unwrap();
    let search = super::interpreter_search_path_from(Some(path), None).unwrap();
    let directories: Vec<_> = std::env::split_paths(&search).collect();
    // The user's PATH keeps its precedence; standard locations follow once.
    assert_eq!(directories[0], std::path::PathBuf::from("/synthetic/bin"));
    assert_eq!(directories[1], std::path::PathBuf::from("/usr/local/bin"));
    assert!(directories.contains(&std::path::PathBuf::from("/opt/homebrew/bin")));
    assert_eq!(
        directories
            .iter()
            .filter(|directory| directory.as_path() == std::path::Path::new("/usr/local/bin"))
            .count(),
        1
    );
    let empty = super::interpreter_search_path_from(None, None).unwrap();
    assert!(std::env::split_paths(&empty)
        .any(|directory| directory.as_path() == std::path::Path::new("/opt/homebrew/bin")));
}
