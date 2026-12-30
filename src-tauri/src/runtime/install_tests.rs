use super::*;
use std::collections::HashSet;

#[test]
fn archive_extraction_rejects_path_traversal() {
    let root = test_directory("bundle-traversal");
    let archive = root.join("input.zip");
    let destination = root.join("extracted");
    fs::create_dir_all(&root).expect("create archive test root");
    write_test_archive(&archive, "../outside.dll", b"unsafe");
    let cancel = Arc::new(AtomicBool::new(false));
    let error =
        extract(&archive, &destination, &cancel).expect_err("path traversal must be rejected");
    assert_eq!(error.kind, crate::error::ErrorKind::Validation);
    assert!(error.message.contains("unsafe path") || error.message.contains("escapes"));
    assert!(!root.join("outside.dll").exists());
    let _ = fs::remove_dir_all(root);
}

#[test]
fn archive_extraction_accepts_a_normalized_runtime_root() {
    let root = test_directory("bundle-extract");
    let archive = root.join("input.zip");
    let destination = root.join("extracted");
    fs::create_dir_all(&root).expect("create archive test root");
    write_test_archive(&archive, "pr27342-cpu/llama-server.exe", b"server");
    let cancel = Arc::new(AtomicBool::new(false));
    extract(&archive, &destination, &cancel).expect("safe archive should extract");
    assert_eq!(
        fs::read(destination.join("pr27342-cpu/llama-server.exe")).expect("read extracted"),
        b"server"
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn replacement_succeeds_when_old_backup_cleanup_fails() {
    let root = std::env::temp_dir().join(format!(
        "aiolm-replace-{}-{}",
        std::process::id(),
        Uuid::new_v4().simple()
    ));
    let destination = root.join("runtime");
    let staging = root.join("staging");
    fs::create_dir_all(&destination).expect("create old runtime");
    fs::write(destination.join("version"), b"old").expect("write old runtime");
    fs::create_dir_all(&staging).expect("create new runtime");
    fs::write(staging.join("version"), b"new").expect("write new runtime");

    let result = replace_runtime_with(&staging, &destination, |_| {
        Err("simulated backup cleanup failure".into())
    });

    assert!(result.is_ok());
    assert_eq!(
        fs::read(destination.join("version")).expect("read active runtime"),
        b"new"
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn staged_preflight_allows_more_time_than_an_interactive_probe() {
    // The first launch of a freshly extracted 100-250 MB runtime is
    // dominated by on-access virus scanning; the 8s interactive budget
    // aborts the install before llama-server reaches main().
    assert!(STAGED_PREFLIGHT_TIMEOUT > PROBE_TIMEOUT);
    assert!(STAGED_PREFLIGHT_TIMEOUT >= Duration::from_secs(180));
}

#[tokio::test]
async fn a_complete_partial_archive_skips_the_network_entirely() {
    let root = test_directory("digest-skip");
    fs::create_dir_all(&root).expect("create partial root");
    let path = pending::partial_path(&root, "cpu", "b123", "llama-b123-bin-win-cpu-x64.zip");
    fs::write(&path, b"a fully fetched archive").expect("write partial");
    let digest = sha256_file(&path).expect("hash partial");
    // A bound port that must never be connected to: if the leftover hashes
    // to the published digest, the fetch short-circuits before any request
    // is even built. This also covers an archive left complete when the
    // user cancelled during extraction.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind unused port");
    let url = format!(
        "http://{}/llama-b123-bin-win-cpu-x64.zip",
        listener.local_addr().unwrap()
    );
    let plan = ArchivePlan {
        name: "llama-b123-bin-win-cpu-x64.zip".to_string(),
        url,
        digest,
    };
    fetch_verified_archive(
        &|_, _, _| {},
        "downloading",
        &plan,
        &path,
        &Arc::new(AtomicBool::new(false)),
        |_| {},
    )
    .await
    .expect("a verified leftover needs no transfer");
    assert!(
        tokio::time::timeout(Duration::from_millis(250), listener.accept())
            .await
            .is_err(),
        "the cached digest must short-circuit before the network"
    );
    assert!(
        path.exists(),
        "the reused archive is consumed by extraction later"
    );
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn a_stale_partial_archive_still_fetches() {
    let root = test_directory("digest-stale");
    fs::create_dir_all(&root).expect("create partial root");
    let path = pending::partial_path(&root, "cpu", "b123", "llama-b123.zip");
    fs::write(&path, b"truncated archive").expect("write partial");
    // The URL only fails validation once the digest check has decided the
    // leftover is not the archive, so this error proves the stale partial
    // did not short-circuit the transfer; the resumable download itself
    // has its own coverage in the download tests.
    let error = fetch_verified_archive(
        &|_, _, _| {},
        "downloading",
        &ArchivePlan {
            name: "llama-b123.zip".to_string(),
            url: "http://127.0.0.1/llama-b123.zip".to_string(),
            digest: "0".repeat(64),
        },
        &path,
        &Arc::new(AtomicBool::new(false)),
        |_| {},
    )
    .await
    .unwrap_err();
    assert_eq!(error.kind, crate::error::ErrorKind::Validation);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn pending_runtime_retention_rejects_post_transfer_and_zero_byte_failures() {
    // Packaging/preflight failure after archives were extracted and deleted
    // must not leave a 0 B paused download row.
    assert!(!should_keep_pending_runtime_download(
        &AppError::unavailable("could not package the rocm runtime libraries"),
        true,
        false,
    ));
    assert!(!should_keep_pending_runtime_download(
        &AppError::unavailable("could not package the rocm runtime libraries"),
        true,
        true,
    ));
    // Early network failure before any bytes were written leaves nothing to resume.
    assert!(!should_keep_pending_runtime_download(
        &AppError::unavailable("connection refused"),
        false,
        false,
    ));
    // Mid-transfer cancel or transient failure with partial bytes stays resumable.
    assert!(should_keep_pending_runtime_download(
        &AppError::cancelled("runtime install cancelled"),
        false,
        true,
    ));
    assert!(should_keep_pending_runtime_download(
        &AppError::unavailable("stream reset"),
        false,
        true,
    ));
    // Digest/plan validation errors never keep untrusted partial bytes.
    assert!(!should_keep_pending_runtime_download(
        &AppError::validation("digest mismatch"),
        false,
        true,
    ));
}

#[test]
fn cuda_architectures_prefer_the_gpus_this_pc_actually_has() {
    // One RTX 4090: compile 89 once, not five generations, and keep PTX so
    // a newer card dropped in later still runs the same install.
    assert_eq!(
        cuda_architectures(None, &["8.9".to_string()]),
        "89-real;89-virtual"
    );
    // Two different cards: real code for both, PTX for the newer one.
    assert_eq!(
        cuda_architectures(None, &["8.6".to_string(), "7.5".to_string()]),
        "75-real;86-real;86-virtual"
    );
    // Duplicates are one architecture, not two compiles.
    assert_eq!(
        cuda_architectures(None, &["8.9".to_string(), "8.9".to_string()]),
        "89-real;89-virtual"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn cpu_preflight_accepts_a_machine_without_accelerators() {
    use std::os::unix::fs::PermissionsExt;
    let root = test_directory("cpu-preflight");
    fs::create_dir_all(&root).expect("create staged CPU runtime");
    let server = root.join(server_executable_name());
    let devices_path = root.join("devices.txt");
    fs::write(&devices_path, b"Available devices:\n(none)\n").unwrap();
    fs::write(&server, b"#!/bin/sh\ncase \"$1\" in\n--version) echo 'version: 0.1.0 (123)';;\n--list-devices) /bin/cat \"${0%/*}/devices.txt\";;\n*) echo 'help';;\nesac\n").unwrap();
    fs::set_permissions(&server, fs::Permissions::from_mode(0o755)).unwrap();
    let progress: ProgressSink = &|_, _, _| {};
    let cancel = Arc::new(AtomicBool::new(false));
    // A server-only runtime passes; llama-bench is optional.
    assert!(preflight_staged_runtime(&root, "cpu", progress, &cancel)
        .await
        .is_ok());
    // A present but broken optional helper does not gate activation either.
    let bench = root.join(bench_executable_name());
    fs::write(&bench, b"#!/bin/sh\nexit 1\n").unwrap();
    fs::set_permissions(&bench, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(preflight_staged_runtime(&root, "cpu", progress, &cancel)
        .await
        .is_ok());
    assert!(preflight_staged_runtime(&root, "vulkan", progress, &cancel)
        .await
        .unwrap_err()
        .message
        .contains("no accelerator"));
    // Keep the launched executable immutable while changing reported devices.
    for devices in [
        "warning: HIP backend could not be loaded\nAvailable devices:\n(none)\n",
        "Available devices:\nVulkan0: Synthetic GPU (8192 MiB, 8192 MiB free)\n",
    ] {
        fs::write(&devices_path, devices).unwrap();
        let error = preflight_staged_runtime(&root, "rocm", progress, &cancel)
            .await
            .unwrap_err();
        assert!(
            error.message.contains("no accelerator"),
            "ROCm preflight for {devices:?}: {error}"
        );
    }
    fs::write(
        &devices_path,
        b"Available devices:\nROCm0: Synthetic GPU (8192 MiB, 8192 MiB free)\n",
    )
    .unwrap();
    assert!(preflight_staged_runtime(&root, "rocm", progress, &cancel)
        .await
        .is_ok());
    let _ = fs::remove_dir_all(root);
}

#[test]
fn a_release_install_counts_only_archive_bytes_it_still_has_to_fetch() {
    let root = test_directory("release-space");
    fs::create_dir_all(&root).expect("create download test root");
    let main = pending::partial_path(&root, "cpu", "b1234", "llama-b1234-bin.zip");
    let companion = pending::partial_path(&root, "cpu", "b1234", "cudart-llama-bin.zip");
    // An interrupted install left 300 bytes of the main archive behind.
    fs::write(&main, vec![0_u8; 300]).expect("write partial archive");
    let verified = HashSet::from([main.clone()]);
    assert_eq!(
        release_download_bytes(
            &[(main.clone(), 1_000), (companion.clone(), 500)],
            &verified
        ),
        700 + 500
    );
    // A complete file is reused only after its digest is verified.
    assert_eq!(release_download_bytes(&[(main.clone(), 300)], &verified), 0);
    assert_eq!(
        release_download_bytes(&[(main.clone(), 300)], &HashSet::new()),
        300
    );
    // Oversized files and links are never counted as reusable prefixes.
    assert_eq!(
        release_download_bytes(&[(main.clone(), 200)], &verified),
        200
    );
    assert_eq!(release_download_bytes(&[(companion, 500)], &verified), 500);
    #[cfg(unix)]
    {
        let link = root.join("archive-link");
        std::os::unix::fs::symlink(&main, &link).expect("create archive link");
        assert_eq!(release_download_bytes(&[(link, 1_000)], &verified), 1_000);
    }
    let _ = fs::remove_dir_all(root);
}

#[test]
fn runtime_install_errors_restate_disk_full_failures() {
    let result: Result<(), AppError> = Err(AppError::unavailable("No space left on device"));
    let error = map_runtime_install_error(result).expect_err("disk full error");
    assert!(error
        .message
        .starts_with("not enough free disk space for the runtime installation:"));
}

#[test]
fn a_release_install_is_refused_before_download_when_no_volume_can_hold_it() {
    let root = test_directory("release-space-refused");
    let downloads = root.join("downloads");
    let runtimes = root.join("runtimes");
    fs::create_dir_all(&downloads).expect("create download test root");
    fs::create_dir_all(&runtimes).expect("create runtime test root");
    let archive = pending::partial_path(&downloads, "cpu", "b1234", "llama-b1234-bin.zip");
    if available_bytes(&downloads).is_some() {
        let error = ensure_release_space(
            &downloads,
            &runtimes,
            &[(archive, u64::MAX / 2)],
            &HashSet::new(),
        )
        .expect_err("no volume holds 8 EiB");
        assert!(
            error
                .message
                .starts_with("not enough free disk space for the runtime installation:"),
            "{error}"
        );
    }
    let _ = fs::remove_dir_all(root);
}
