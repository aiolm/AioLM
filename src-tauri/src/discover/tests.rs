use super::*;

#[test]
fn hub_redirect_hosts_include_cdn_and_xet_but_not_lookalike_domains() {
    for host in [
        "huggingface.co",
        "hf.co",
        "cdn-lfs.huggingface.co",
        "cas-bridge.xethub.hf.co",
    ] {
        assert!(trusted_hf_host(host), "{host}");
    }
    for host in [
        "huggingface.co.example.com",
        "evilhf.co",
        "localhost",
        "127.0.0.1",
    ] {
        assert!(!trusted_hf_host(host), "{host}");
    }
}

fn model_file(path: &str, size_bytes: u64) -> HfFile {
    HfFile {
        path: path.into(),
        size_bytes,
        oid: None,
        is_mmproj: false,
        download_url: "https://example.invalid/unused".into(),
        companions_available: false,
    }
}

#[test]
fn split_model_download_resolves_every_part_in_order_in_the_selected_directory() {
    let files: Vec<_> = (1..=33)
        .rev()
        .map(|part| model_file(&format!("Q4/model-{part:05}-of-00033.gguf"), part))
        .chain([model_file("Q8/model-00001-of-00033.gguf", 999)])
        .collect();
    let plan = model_download_plan(&files, "Q4/model-00017-of-00033.gguf").unwrap();
    assert_eq!(plan.len(), 33);
    assert_eq!(plan[0].path, "Q4/model-00001-of-00033.gguf");
    assert_eq!(plan[32].path, "Q4/model-00033-of-00033.gguf");
    assert_eq!(plan.iter().map(|file| file.size_bytes).sum::<u64>(), 561);
}

#[test]
fn incomplete_repository_shard_sets_are_rejected_before_a_transfer_starts() {
    let files = [
        model_file("Q4/model-00001-of-00002.gguf", 10),
        model_file("Q8/model-00002-of-00002.gguf", 10),
        model_file("mmproj.gguf", 20),
    ];
    let error = model_download_plan(&files, "Q4/model-00001-of-00002.gguf").unwrap_err();
    assert_eq!(error.kind, ErrorKind::NotFound);
    assert!(error.message.contains("Q4/model-00002-of-00002.gguf"));
    assert_eq!(model_download_plan(&files, "mmproj.gguf").unwrap().len(), 1);
}

#[tokio::test]
async fn completed_shards_are_reused_and_cancellation_is_preserved_between_parts() {
    let root = installed_fixture();
    let first = model_file("model-00001-of-00002.gguf", 3);
    let second = model_file("model-00002-of-00002.gguf", 3);
    write_repo_file(&root, &first.path, b"one");
    let cancel = AtomicBool::new(false);
    let done = download_file(
        "owner/model",
        &first,
        root.to_str().unwrap(),
        &cancel,
        |_, _, _| panic!("size-matched existing file needs no network stream"),
    )
    .await
    .unwrap();
    assert_eq!(done.size_bytes, 3);
    assert!(done.path.ends_with(&first.path));
    cancel.store(true, Ordering::Release);
    let error = download_file(
        "owner/model",
        &second,
        root.to_str().unwrap(),
        &cancel,
        |_, _, _| panic!("cancelled shard must not start a stream"),
    )
    .await
    .unwrap_err();
    assert_eq!(error, AppError::cancelled(DOWNLOAD_CANCELLED));
    assert!(cancel.load(Ordering::Acquire));
    assert_eq!(fs::read(done.path).unwrap(), b"one");
    assert!(
        !target_path(root.to_str().unwrap(), "owner/model", &second.path)
            .unwrap()
            .exists()
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn download_urls_encode_filenames_and_pin_the_verified_revision() {
    let revision = "a".repeat(40);
    let url = download_url_at("owner/model", "Q4/a #?.gguf", &revision);
    assert!(url.contains(&format!("/resolve/{revision}/Q4/a%20%23%3F.gguf")));
    assert!(!url.contains("/resolve/main/"));
}

#[test]
fn pagination_stays_in_the_exact_repository_and_revision() {
    let headers = |url: &str| {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert("link", format!("<{url}>; rel=\"next\"").parse().unwrap());
        headers
    };
    assert!(tree_next_page(
        &headers("https://huggingface.co/api/models/owner/model/tree/main?cursor=next"),
        "owner/model",
        "main"
    )
    .unwrap()
    .is_some());
    for url in [
        "https://other.example/api/models/owner/model/tree/main",
        "https://huggingface.co/api/models/owner/model/tree/main-evil",
        "https://huggingface.co/api/models/other/model/tree/main",
        "https://huggingface.co/api/models/owner/model/tree/another",
        "http://huggingface.co/api/models/owner/model/tree/main",
    ] {
        assert!(
            tree_next_page(&headers(url), "owner/model", "main").is_err(),
            "{url}"
        );
    }
}
use tokio::io::AsyncReadExt;

async fn download_response(
    body: Vec<u8>,
    content_length: usize,
    stall_after_body: bool,
) -> (reqwest::Response, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind download fixture");
    let address = listener.local_addr().expect("download fixture address");
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.expect("accept download request");
        let mut request = Vec::new();
        let mut buffer = [0_u8; 1024];
        while !request.windows(4).any(|window| window == b"\r\n\r\n") {
            let read = socket.read(&mut buffer).await.expect("read request");
            assert!(read > 0, "request ended before its headers");
            request.extend_from_slice(&buffer[..read]);
        }
        socket
            .write_all(
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {content_length}\r\nConnection: close\r\n\r\n"
                )
                .as_bytes(),
            )
            .await
            .expect("write download headers");
        for chunk in body.chunks(4093) {
            socket.write_all(chunk).await.expect("write download body");
            tokio::task::yield_now().await;
        }
        if stall_after_body {
            std::future::pending::<()>().await;
        }
    });
    let response = reqwest::Client::builder()
        .no_proxy()
        .build()
        .expect("download test client")
        .get(format!("http://{address}/model.gguf"))
        .send()
        .await
        .expect("request test download");
    (response, server)
}

fn download_staging_fixture() -> (PathBuf, PathBuf) {
    let root = std::env::temp_dir().join(format!("aiolm-stream-{}", Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create download fixture directory");
    let root = root.canonicalize().expect("resolve download fixture");
    let part = root.join("model.part");
    (root, part)
}

#[tokio::test]
async fn download_stream_preserves_bytes_and_flushes_the_final_buffer() {
    let body: Vec<u8> = (0..DOWNLOAD_BUFFER_BYTES * 2 + 17)
        .map(|index| (index % 251) as u8)
        .collect();
    let total = body.len() as u64;
    let expected = format!("{:x}", Sha256::digest(&body));
    let (response, server) = download_response(body.clone(), body.len(), false).await;
    let (root, part) = download_staging_fixture();
    let mut updates = Vec::new();
    let started = std::time::Instant::now();
    let received = receive_download(
        response,
        &part,
        total,
        Some(expected.as_str()),
        &AtomicBool::new(false),
        |phase, received, total| updates.push((phase, received, total)),
    )
    .await
    .expect("download verified stream");
    assert_eq!(received, total);
    assert_eq!(fs::read(&part).expect("read complete download"), body);
    assert_eq!(updates.last(), Some(&("downloading", total, total)));
    let max_updates = started.elapsed().as_millis() / DOWNLOAD_UPDATE_INTERVAL.as_millis() + 2;
    assert!(updates.len() as u128 <= max_updates);
    server.await.expect("download server finished");
    fs::remove_dir_all(root).expect("remove download fixture");
}

#[tokio::test]
async fn checksum_mismatch_removes_the_staged_download() {
    let body = b"corrupted model".to_vec();
    let total = body.len() as u64;
    let expected = format!("{:x}", Sha256::digest(b"expected model"));
    let (response, server) = download_response(body, total as usize, false).await;
    let (root, part) = download_staging_fixture();
    let error = receive_download(
        response,
        &part,
        total,
        Some(expected.as_str()),
        &AtomicBool::new(false),
        |_, _, _| {},
    )
    .await
    .expect_err("reject a checksum mismatch");
    assert!(error.message.contains("checksum does not match"), "{error}");
    assert!(!part.exists(), "corrupt staging file must be removed");
    server.await.expect("download server finished");
    fs::remove_dir_all(root).expect("remove download fixture");
}

#[tokio::test]
async fn interrupted_response_removes_the_staged_download() {
    let (response, server) = download_response(b"partial".to_vec(), 100, false).await;
    let (root, part) = download_staging_fixture();
    let error = receive_download(
        response,
        &part,
        100,
        Some("0000000000000000000000000000000000000000000000000000000000000000"),
        &AtomicBool::new(false),
        |_, _, _| {},
    )
    .await
    .expect_err("reject an interrupted response");
    assert!(
        error.message.contains("model download stream failed"),
        "{error}"
    );
    assert!(!part.exists(), "partial staging file must be removed");
    server.await.expect("download server finished");
    fs::remove_dir_all(root).expect("remove download fixture");
}

#[tokio::test]
async fn stalled_download_cancels_promptly_and_removes_the_staging_file() {
    let (response, server) = download_response(b"partial".to_vec(), 100, true).await;
    let (root, part) = download_staging_fixture();
    let cancel = Arc::new(AtomicBool::new(false));
    let cancel_after_stall = cancel.clone();
    let cancel_task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(150)).await;
        cancel_after_stall.store(true, Ordering::Release);
    });
    let mut updates = Vec::new();
    let error = tokio::time::timeout(
        Duration::from_secs(2),
        receive_download(
            response,
            &part,
            100,
            Some("0000000000000000000000000000000000000000000000000000000000000000"),
            &cancel,
            |phase, received, total| updates.push((phase, received, total)),
        ),
    )
    .await
    .expect("cancellation must not wait for another response chunk")
    .expect_err("cancel stalled transfer");
    assert_eq!(error, AppError::cancelled(DOWNLOAD_CANCELLED));
    assert_eq!(updates.last(), Some(&("cancelled", 7, 100)));
    assert!(!part.exists(), "cancelled staging file must be removed");
    cancel_task.await.expect("cancel task finished");
    server.abort();
    fs::remove_dir_all(root).expect("remove download fixture");
}

#[test]
fn rejects_repo_and_file_traversal() {
    assert!(validate_repo_id("org/model").is_ok());
    assert!(validate_repo_id("https://huggingface.co/org/model").is_err());
    assert!(validate_repo_id("org/../model").is_err());
    assert!(validate_repo_path("Q4/model.gguf").is_ok());
    assert!(validate_repo_path("../model.gguf").is_err());
    assert!(validate_repo_path("Q4\\model.gguf").is_err());
    assert!(validate_repo_path("README.md").is_err());
}

#[test]
fn target_is_nested_under_the_selected_models_root() {
    let root = std::env::temp_dir().join(format!("aiolm-discover-{}", uuid::Uuid::new_v4()));
    let path =
        target_path(&root.to_string_lossy(), "org/model", "Q4/model.gguf").expect("safe target");
    let canonical_root = root.canonicalize().expect("canonical root");
    assert!(path.starts_with(canonical_root.join("hf").join("org").join("model")));
    assert!(path.ends_with(Path::new("Q4").join("model.gguf")));
    let _ = fs::remove_dir_all(root);
}

#[test]
fn repository_names_that_share_a_slug_get_distinct_directories() {
    let root = std::env::temp_dir().join(format!("aiolm-discover-{}", uuid::Uuid::new_v4()));
    let first = target_path(&root.to_string_lossy(), "a--b/c", "model.gguf").unwrap();
    let second = target_path(&root.to_string_lossy(), "a/b--c", "model.gguf").unwrap();
    assert_ne!(first, second);
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn activation_is_no_replace_and_cleans_the_staging_file() {
    let root = std::env::temp_dir().join(format!("aiolm-activation-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create activation directory");
    let root = root
        .canonicalize()
        .expect("canonicalize activation directory");
    let part = root.join("model.part");
    let target = root.join("model.gguf");
    fs::write(&part, b"downloaded").expect("write staged model");
    activate_download(&part, &target)
        .await
        .expect("activate staged model");
    assert_eq!(
        fs::read(&target).expect("read activated model"),
        b"downloaded"
    );
    assert!(!part.exists());
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn activation_rejects_an_existing_destination_without_overwrite() {
    let root = std::env::temp_dir().join(format!("aiolm-activation-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create activation directory");
    let root = root
        .canonicalize()
        .expect("canonicalize activation directory");
    let part = root.join("model.part");
    let target = root.join("model.gguf");
    fs::write(&part, b"downloaded").expect("write staged model");
    fs::write(&target, b"existing").expect("write existing model");
    assert!(activate_download(&part, &target).await.is_err());
    assert_eq!(fs::read(&target).expect("read existing model"), b"existing");
    let _ = fs::remove_dir_all(root);
}

#[test]
fn accepts_only_sha256_oids_for_verification() {
    assert_eq!(
        expected_sha256(Some(
            "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        )),
        Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into())
    );
    assert_eq!(expected_sha256(Some("git-oid")), None);
}

#[test]
fn prefers_lfs_oid_over_git_blob_oid() {
    // HF tree entries carry the 40-char git blob SHA in `oid` and the
    // real file SHA-256 in `lfs.oid`.
    let entry: ApiTreeEntry = serde_json::from_value(serde_json::json!({
        "path": "model.Q4_K_M.gguf",
        "size": 123,
        "oid": "d283a4ea95d085fc82b6d743a816830c66ab050a",
        "lfs": { "oid": "849856e1e7eff8ea7425a2a4cee50f3d547165194f50ea3112c9fc07cb08daad" },
        "type": "file",
    }))
    .expect("parse LFS tree entry");
    let file = listed_gguf_files("owner/model", &"a".repeat(40), &[entry])
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(
        expected_sha256(file.oid.as_deref()),
        Some("849856e1e7eff8ea7425a2a4cee50f3d547165194f50ea3112c9fc07cb08daad".to_string())
    );
}

#[test]
fn one_repository_tree_preserves_file_metadata_and_companion_scope() {
    let entries: Vec<ApiTreeEntry> = serde_json::from_value(serde_json::json!([
        {"type":"file", "path":"config.json", "size":2},
        {"type":"file", "path":"tokenizer.json", "size":3},
        {"type":"file", "path":"Q4/model.GGUF", "size":42, "oid":"git-blob-model"},
        {"type":"file", "path":"local/config.json", "size":4},
        {"type":"file", "path":"local/model.gguf", "size":43},
        {"type":"file", "path":"Q4/mmproj.gguf", "size":44},
        {"type":"file", "path":"Q4/model-00001-of-00002.gguf", "size":45},
        {"type":"directory", "path":"not-a-file.gguf"},
        {"type":"file", "path":"model.safetensors", "size":46}
    ]))
    .unwrap();
    let revision = "b".repeat(40);
    let files = listed_gguf_files("owner/model", &revision, &entries).unwrap();
    assert_eq!(
        files
            .iter()
            .map(|file| (
                file.path.as_str(),
                file.size_bytes,
                file.companions_available
            ))
            .collect::<Vec<_>>(),
        [
            ("Q4/model.GGUF", 42, true),
            ("local/model.gguf", 43, false),
            ("Q4/mmproj.gguf", 44, false),
            ("Q4/model-00001-of-00002.gguf", 45, false),
        ]
    );
    assert_eq!(files[0].oid.as_deref(), Some("git-blob-model"));
    assert!(files[2].is_mmproj);
    for file in &files {
        assert!(file.download_url.contains(&format!("/resolve/{revision}/")));
    }
    let companions = snapshots::gguf_companion_plan(&entries, &files[0].path).unwrap();
    assert_eq!(
        companions
            .iter()
            .map(|file| (file.path.as_str(), file.size))
            .collect::<Vec<_>>(),
        [("config.json", 2), ("tokenizer.json", 3)]
    );
    let unsafe_entry =
        serde_json::from_value(serde_json::json!({"type":"file", "path":"../escape.gguf"}))
            .unwrap();
    assert!(listed_gguf_files("owner/model", &revision, &[unsafe_entry]).is_err());
}

fn installed_fixture() -> PathBuf {
    let root = std::env::temp_dir().join(format!("aiolm-installed-{}", Uuid::new_v4()));
    fs::create_dir_all(root.join("hf").join("owner").join("model"))
        .expect("create installed fixture directory");
    root
}

fn write_repo_file(root: &Path, name: &str, bytes: &[u8]) {
    fs::write(
        root.join("hf").join("owner").join("model").join(name),
        bytes,
    )
    .expect("write installed fixture file");
}

#[cfg(any(unix, windows))]
fn link_installed_directory(target: &Path, link: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).expect("create fixture directory link");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // A junction exercises native directory redirection without
        // requiring Developer Mode, elevation or system setting changes.
        let output = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .creation_flags(0x08000000)
            .output()
            .expect("create fixture junction");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

#[cfg(any(unix, windows))]
fn unlink_installed_directory(link: &Path) {
    // A Unix symlink is a file entry while a Windows junction is a
    // directory entry; either removal leaves the link target intact.
    #[cfg(unix)]
    fs::remove_file(link).expect("remove fixture directory link");
    #[cfg(windows)]
    fs::remove_dir(link).expect("remove fixture junction");
}

#[cfg(any(unix, windows))]
#[test]
fn installed_lookup_excludes_a_repository_link_outside_the_selected_library() {
    let fixture = std::env::temp_dir().join(format!("aiolm installed links-{}", Uuid::new_v4()));
    let models = fixture.join("models");
    let outside = fixture.join("outside models");
    fs::create_dir_all(models.join("hf/owner/model")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    write_repo_file(&models, "plain.gguf", b"plain");
    fs::write(outside.join("other.gguf"), b"outside").unwrap();
    let link = models.join("hf/owner/model/linked folder");
    link_installed_directory(&outside, &link);
    assert!(target_path(
        models.to_str().unwrap(),
        "owner/model",
        "linked folder/other.gguf"
    )
    .is_err());
    let result = installed_files(
        models.to_str().unwrap(),
        "owner/model",
        &["plain.gguf".into(), "linked folder/other.gguf".into()],
    );
    unlink_installed_directory(&link);
    assert_eq!(fs::read(outside.join("other.gguf")).unwrap(), b"outside");
    fs::remove_dir_all(&fixture).unwrap();
    let installed = result.unwrap();
    assert_eq!(installed.len(), 1);
    assert_eq!(installed[0].path, "plain.gguf");
    assert_eq!(installed[0].size_bytes, 5);
}

#[cfg(any(unix, windows))]
#[test]
fn installed_lookup_preserves_selected_root_links_and_contained_repository_links() {
    let fixture = std::env::temp_dir().join(format!("aiolm installed aliases-{}", Uuid::new_v4()));
    let models = fixture.join("models");
    let cache = models.join("cached model");
    fs::create_dir_all(models.join("hf/owner/model")).unwrap();
    fs::create_dir_all(&cache).unwrap();
    fs::write(cache.join("big-00001-of-00002.gguf"), b"one").unwrap();
    let root_link = fixture.join("selected library link");
    let cache_link = models.join("hf/owner/model/cache link");
    link_installed_directory(&models, &root_link);
    link_installed_directory(&cache, &cache_link);
    let relative = "cache link/big-00001-of-00002.gguf";
    let result = installed_files(
        root_link.to_str().unwrap(),
        "owner/model",
        &[relative.into()],
    );
    unlink_installed_directory(&root_link);
    unlink_installed_directory(&cache_link);
    assert_eq!(
        fs::read(cache.join("big-00001-of-00002.gguf")).unwrap(),
        b"one"
    );
    fs::remove_dir_all(&fixture).unwrap();
    let installed = result.unwrap();
    assert_eq!(installed.len(), 1);
    assert_eq!(
        installed[0].local_path,
        root_link
            .join("hf")
            .join("owner")
            .join("model")
            .join("cache link")
            .join("big-00001-of-00002.gguf")
            .to_string_lossy()
    );
    assert_eq!(installed[0].missing_shards, ["big-00002-of-00002.gguf"]);
}

#[cfg(any(unix, windows))]
#[test]
fn installed_lookup_never_recreates_the_missing_target_of_a_selected_root_link() {
    let fixture = std::env::temp_dir().join(format!("aiolm installed missing-{}", Uuid::new_v4()));
    let models = fixture.join("models");
    let link = fixture.join("selected library link");
    fs::create_dir_all(&models).unwrap();
    link_installed_directory(&models, &link);
    fs::remove_dir(&models).unwrap();
    let result = installed_files(
        link.to_str().unwrap(),
        "owner/model",
        &["model.gguf".into()],
    );
    let recreated = models.exists();
    unlink_installed_directory(&link);
    fs::remove_dir(&fixture).unwrap();
    assert!(result.unwrap().is_empty());
    assert!(!recreated);
}

#[test]
fn installed_split_groups_preserve_row_order_and_refresh_between_queries() {
    let root = installed_fixture();
    let base = root.join("hf").join("owner").join("model");
    fs::create_dir(base.join("Q4")).unwrap();
    fs::create_dir(base.join("Q8")).unwrap();
    let requested = [
        "Q8/big-00002-of-00003.gguf",
        "Q4/big-00003-of-00003.gguf",
        "Q4/big-00001-of-00003.gguf",
        "Q8/big-00001-of-00003.gguf",
        "Q4/big-00003-of-00003.gguf",
        "Q4/big-00001-of-00002.GGUF",
    ];
    for name in requested {
        write_repo_file(&root, name, b"ok");
    }
    let files = requested.map(str::to_owned);
    let first = installed_files(root.to_str().unwrap(), "owner/model", &files).unwrap();
    assert_eq!(
        first
            .iter()
            .map(|row| row.path.as_str())
            .collect::<Vec<_>>(),
        requested
    );
    for row in &first {
        assert_eq!(row.size_bytes, 2);
        assert_eq!(
            Path::new(&row.local_path),
            base.join(relative_path(&row.path))
        );
    }
    assert_eq!(first[0].missing_shards, ["big-00003-of-00003.gguf"]);
    assert_eq!(first[1].missing_shards, ["big-00002-of-00003.gguf"]);
    assert_eq!(first[2].missing_shards, first[1].missing_shards);
    assert_eq!(first[3].missing_shards, first[0].missing_shards);
    assert_eq!(first[4].missing_shards, first[1].missing_shards);
    assert_eq!(first[5].missing_shards, ["big-00002-of-00002.GGUF"]);
    fs::remove_file(base.join("Q8").join("big-00002-of-00003.gguf")).unwrap();
    write_repo_file(&root, "Q4/big-00002-of-00003.gguf", b"new");
    let second = installed_files(root.to_str().unwrap(), "owner/model", &files).unwrap();
    assert_eq!(
        second
            .iter()
            .map(|row| row.path.as_str())
            .collect::<Vec<_>>(),
        requested[1..]
    );
    assert!(second[0].missing_shards.is_empty());
    assert!(second[1].missing_shards.is_empty());
    assert_eq!(
        second[2].missing_shards,
        ["big-00002-of-00003.gguf", "big-00003-of-00003.gguf"]
    );
    assert!(second[3].missing_shards.is_empty());
    assert_eq!(second[4].missing_shards, ["big-00002-of-00002.GGUF"]);
    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn search_rejects_a_sort_order_the_api_does_not_accept() {
    let rejected = tokio::runtime::Builder::new_current_thread()
        .build()
        .expect("build test runtime")
        .block_on(search_format("qwen", 5, "popularity", "gguf"));
    assert_eq!(
        rejected.err(),
        Some(AppError::validation("model sort order is not supported"))
    );
}

fn filters_in(url: &reqwest::Url) -> Vec<String> {
    url.query_pairs()
        .filter(|(key, _)| key == "filter")
        .map(|(_, value)| value.into_owned())
        .collect()
}

#[test]
fn the_default_search_lists_every_repository_without_a_hub_filter() {
    let url = search_url(" qwen ", 30, DEFAULT_SORT, DEFAULT_SEARCH_FORMAT).unwrap();
    assert!(filters_in(&url).is_empty(), "{url}");
    let pairs: Vec<(String, String)> = url.query_pairs().into_owned().collect();
    for expected in [
        ("search", "qwen"),
        ("sort", "trendingScore"),
        ("direction", "-1"),
        ("limit", "30"),
    ] {
        assert!(
            pairs.contains(&(expected.0.into(), expected.1.into())),
            "{url}"
        );
    }
    let catalog = search_url("", 500, "trendingScore", "all").unwrap();
    assert!(filters_in(&catalog).is_empty(), "{catalog}");
    assert!(!catalog.query_pairs().any(|(key, _)| key == "search"));
    assert!(catalog
        .query_pairs()
        .any(|(key, value)| key == "limit" && value == "50"));
}

#[test]
fn explicit_format_filters_keep_their_hub_tags() {
    for (format, expected) in [
        ("gguf", vec!["gguf"]),
        ("safetensors", vec!["safetensors"]),
        ("mlx", vec!["safetensors", "mlx"]),
    ] {
        let url = search_url("", 30, "downloads", format).unwrap();
        assert_eq!(filters_in(&url), expected, "{format}");
    }
    for format in ["", "ALL", "onnx", "bin"] {
        assert_eq!(
            search_url("", 30, "downloads", format).unwrap_err(),
            AppError::validation("unsupported model format")
        );
    }
    let long = "q".repeat(MAX_QUERY_LENGTH + 1);
    assert!(search_url(&long, 30, "downloads", "all").is_err());
    assert!(search_url("a\u{0}b", 30, "downloads", "all").is_err());
}

#[test]
fn repository_inspection_reports_downloadable_formats_from_actual_file_paths() {
    let inspect = |paths: serde_json::Value| {
        let entries: Vec<ApiTreeEntry> = serde_json::from_value(paths).unwrap();
        inspect_repository("owner/model", "main", &entries).unwrap()
    };
    // ONNX and PyTorch-only repositories stay searchable but offer neither
    // a GGUF row nor a safetensors snapshot.
    let other = inspect(serde_json::json!([
        {"type":"file", "path":"config.json", "size":2},
        {"type":"file", "path":"tokenizer.json", "size":3},
        {"type":"file", "path":"model.onnx", "size":4},
        {"type":"file", "path":"onnx/model.onnx", "size":4},
        {"type":"file", "path":"pytorch_model.bin", "size":5},
        {"type":"file", "path":"README.md", "size":6}
    ]));
    assert!(other.gguf_files.is_empty());
    assert!(!other.has_root_safetensors);
    assert!(other.safetensors_files.is_empty());
    // Nested weights, a directory with the extension and a different case
    // are not root weights the snapshot planner would accept.
    let nested = inspect(serde_json::json!([
        {"type":"file", "path":"config.json", "size":2},
        {"type":"file", "path":"sub/model.safetensors", "size":7},
        {"type":"directory", "path":"weights.safetensors"},
        {"type":"file", "path":"MODEL.SAFETENSORS", "size":8}
    ]));
    assert!(!nested.has_root_safetensors);
    assert_eq!(
        nested
            .safetensors_files
            .iter()
            .map(|file| (file.path.as_str(), file.size_bytes))
            .collect::<Vec<_>>(),
        [("sub/model.safetensors", 7)]
    );
    let snapshot = inspect(serde_json::json!([
        {"type":"file", "path":"config.json", "size":2},
        {"type":"file", "path":"model-00001-of-00002.safetensors", "size":9}
    ]));
    assert!(snapshot.has_root_safetensors);
    assert!(snapshot.gguf_files.is_empty());
    assert_eq!(
        snapshot.safetensors_files[0].path,
        "model-00001-of-00002.safetensors"
    );
    let mixed = inspect(serde_json::json!([
        {"type":"file", "path":"model.safetensors", "size":9},
        {"type":"file", "path":"Q4/model.Q4_K_M.gguf", "size":10},
        {"type":"file", "path":"mmproj-model-f16.gguf", "size":11}
    ]));
    assert!(mixed.has_root_safetensors);
    assert_eq!(
        mixed
            .gguf_files
            .iter()
            .map(|file| (file.path.as_str(), file.is_mmproj))
            .collect::<Vec<_>>(),
        [
            ("Q4/model.Q4_K_M.gguf", false),
            ("mmproj-model-f16.gguf", true),
        ]
    );
    let safe_only = inspect(serde_json::json!([
        {"type":"file", "path":"../escape.safetensors", "size":1},
        {"type":"file", "path":"sub/CON.safetensors", "size":1},
        {"type":"file", "path":".aiolm-secret/weight.safetensors", "size":1},
        {"type":"file", "path":"q4/model.safetensors", "size":17, "lfs":{"oid":"sha256:abc"}}
    ]));
    assert_eq!(safe_only.safetensors_files.len(), 1);
    assert_eq!(safe_only.safetensors_files[0].path, "q4/model.safetensors");
    assert_eq!(
        safe_only.safetensors_files[0].oid.as_deref(),
        Some("sha256:abc")
    );
    let unsafe_entry =
        serde_json::from_value(serde_json::json!({"type":"file", "path":"../escape.gguf"}))
            .unwrap();
    assert!(inspect_repository("owner/model", "main", &[unsafe_entry]).is_err());
}

#[test]
fn a_gated_repository_is_read_from_either_spelling_the_hub_uses() {
    let parse = |value: serde_json::Value| {
        serde_json::from_value::<ApiModel>(
            serde_json::json!({ "id": "owner/model", "gated": value }),
        )
        .expect("parse listing entry")
        .gated
    };
    assert!(parse(serde_json::json!("manual")));
    assert!(parse(serde_json::json!("auto")));
    assert!(!parse(serde_json::json!(false)));
    assert!(parse(serde_json::json!(true)));
    assert!(!parse(serde_json::json!("false")));
    // A listing that omits the property must still parse.
    assert!(
        !serde_json::from_value::<ApiModel>(serde_json::json!({ "id": "owner/model" }))
            .expect("parse listing entry without access control")
            .gated
    );
}

#[test]
fn the_listing_asks_for_every_property_it_reports() {
    for field in [
        "author",
        "gated",
        "downloads",
        "likes",
        "lastModified",
        "pipeline_tag",
        "tags",
    ] {
        assert!(EXPAND_FIELDS.contains(&field), "{field}");
    }
}

#[test]
fn every_offered_sort_order_is_one_the_api_documents() {
    assert!(SORT_KEYS.contains(&DEFAULT_SORT));
    assert_eq!(
        SORT_KEYS,
        ["downloads", "likes", "lastModified", "trendingScore"]
    );
}

#[test]
fn only_files_present_under_the_configured_destination_count_as_installed() {
    let root = installed_fixture();
    write_repo_file(&root, "model.Q4_K_M.gguf", b"present");
    // Same file name directly in the library, not under this repository's
    // destination: a different copy, and not this repository's download.
    fs::write(root.join("model.Q8_0.gguf"), b"elsewhere").expect("write library file");
    let installed = installed_files(
        root.to_str().expect("fixture path"),
        "owner/model",
        &[
            "model.Q4_K_M.gguf".to_string(),
            "model.Q8_0.gguf".to_string(),
        ],
    )
    .expect("inspect installed files");
    assert_eq!(installed.len(), 1);
    assert_eq!(installed[0].path, "model.Q4_K_M.gguf");
    assert_eq!(installed[0].size_bytes, 7);
    assert!(installed[0].missing_shards.is_empty());
    fs::remove_dir_all(root).expect("remove installed fixture");
}

#[test]
fn an_incomplete_split_model_reports_the_parts_that_are_still_missing() {
    let root = installed_fixture();
    write_repo_file(&root, "big-00001-of-00003.gguf", b"one");
    write_repo_file(&root, "big-00003-of-00003.gguf", b"three");
    let installed = installed_files(
        root.to_str().expect("fixture path"),
        "owner/model",
        &[
            "big-00001-of-00003.gguf".to_string(),
            "big-00002-of-00003.gguf".to_string(),
            "big-00003-of-00003.gguf".to_string(),
        ],
    )
    .expect("inspect split model");
    assert_eq!(installed.len(), 2);
    for entry in &installed {
        assert_eq!(entry.missing_shards, vec!["big-00002-of-00003.gguf"]);
    }
    write_repo_file(&root, "big-00002-of-00003.gguf", b"two");
    let complete = installed_files(
        root.to_str().expect("fixture path"),
        "owner/model",
        &["big-00002-of-00003.gguf".to_string()],
    )
    .expect("inspect completed split model");
    assert!(complete[0].missing_shards.is_empty());
    fs::remove_dir_all(root).expect("remove installed fixture");
}

#[test]
fn inspecting_installed_files_never_creates_the_models_directory() {
    let root = std::env::temp_dir().join(format!("aiolm-absent-{}", Uuid::new_v4()));
    let installed = installed_files(
        root.to_str().expect("fixture path"),
        "owner/model",
        &["model.gguf".to_string()],
    )
    .expect("inspect an absent library");
    assert!(installed.is_empty());
    assert!(!root.exists());
}

#[test]
fn installed_lookup_refuses_unsafe_repositories_and_skips_unsafe_paths() {
    let root = installed_fixture();
    assert!(installed_files(root.to_str().expect("fixture path"), "owner", &[]).is_err());
    assert!(installed_files("   ", "owner/model", &[]).is_err());
    let skipped = installed_files(
        root.to_str().expect("fixture path"),
        "owner/model",
        &["../escape.gguf".to_string()],
    )
    .expect("skip an unsafe path rather than failing the lookup");
    assert!(skipped.is_empty());
    fs::remove_dir_all(root).expect("remove installed fixture");
}

#[test]
fn only_standard_shard_suffixes_form_a_group() {
    assert_eq!(
        shard_group("big-00002-of-00003.gguf").map(Iterator::collect::<Vec<_>>),
        Some(vec![
            "big-00001-of-00003.gguf".to_string(),
            "big-00002-of-00003.gguf".to_string(),
            "big-00003-of-00003.gguf".to_string(),
        ])
    );
    for name in [
        "model.gguf",
        "big-1-of-3.gguf",
        "big-00000-of-00003.gguf",
        "big-00004-of-00003.gguf",
        "big-00001-of-00001.gguf",
        "big-00001-of-00002.bin",
    ] {
        assert!(shard_group(name).is_none(), "{name}");
    }
}

#[tokio::test]
async fn download_without_checksum_still_verifies_size() {
    let body = b"tiny model".to_vec();
    let total = body.len() as u64;
    let (response, server) = download_response(body.clone(), body.len(), false).await;
    let (root, part) = download_staging_fixture();
    let received = receive_download(
        response,
        &part,
        total,
        None,
        &AtomicBool::new(false),
        |_, _, _| {},
    )
    .await
    .expect("size-checked download succeeds without LFS digest");
    assert_eq!(received, total);
    assert_eq!(fs::read(&part).expect("read size-checked download"), body);
    server.await.expect("download server finished");
    fs::remove_dir_all(root).expect("remove download fixture");
}

#[test]
fn token_check_reports_the_account_name_of_an_accepted_token() {
    let check = classify_token_check(
        reqwest::StatusCode::OK,
        br#"{"type":"user","name":"synthetic-user"}"#,
    )
    .unwrap();
    assert_eq!(
        check,
        HfTokenCheck {
            valid: true,
            account: Some("synthetic-user".into())
        }
    );
}

#[test]
fn token_check_accepts_a_token_the_hub_names_no_account_for() {
    for body in [&br#"{"type":"user"}"#[..], br#"{"name":"  "}"#] {
        assert_eq!(
            classify_token_check(reqwest::StatusCode::OK, body).unwrap(),
            HfTokenCheck {
                valid: true,
                account: None
            }
        );
    }
    assert!(classify_token_check(reqwest::StatusCode::OK, b"not json").is_err());
}

#[test]
fn token_check_rejects_on_unauthorized_and_forbidden() {
    for status in [
        reqwest::StatusCode::UNAUTHORIZED,
        reqwest::StatusCode::FORBIDDEN,
    ] {
        assert_eq!(
            classify_token_check(status, br#"{"error":"Invalid credentials"}"#).unwrap(),
            HfTokenCheck {
                valid: false,
                account: None
            }
        );
    }
}

#[test]
fn token_check_reports_other_statuses_as_errors_not_verdicts() {
    for (status, kind) in [
        (reqwest::StatusCode::TOO_MANY_REQUESTS, ErrorKind::Busy),
        (
            reqwest::StatusCode::INTERNAL_SERVER_ERROR,
            ErrorKind::Unavailable,
        ),
        (reqwest::StatusCode::NOT_FOUND, ErrorKind::NotFound),
        (reqwest::StatusCode::NO_CONTENT, ErrorKind::Unavailable),
    ] {
        let error = classify_token_check(status, b"").unwrap_err();
        assert_eq!(error.kind, kind, "{status}");
    }
}

#[test]
fn hf_token_persistence_validates_bounds_and_auth_host_scope() {
    let dir = std::env::temp_dir().join(format!("aiolm-hf-token-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let token_path = dir.join(HF_TOKEN_FILE);
    assert!(load_hf_token_from(&token_path).unwrap().is_none());

    assert!(write_hf_token_to(&token_path, "   ").is_err());
    assert!(write_hf_token_to(&token_path, "short").is_err());
    assert!(write_hf_token_to(&token_path, "hf_bad\ntoken_123456").is_err());

    write_hf_token_to(&token_path, "  hf_synthetic_token_123456  ").unwrap();
    assert_eq!(
        load_hf_token_from(&token_path).unwrap().as_deref(),
        Some("hf_synthetic_token_123456")
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&token_path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    clear_hf_token_at(&token_path).unwrap();
    assert!(load_hf_token_from(&token_path).unwrap().is_none());

    assert!(should_send_hf_auth(
        &reqwest::Url::parse("https://huggingface.co/api/models").unwrap()
    ));
    assert!(should_send_hf_auth(
        &reqwest::Url::parse("https://hf.co/org/model/resolve/main/file.gguf").unwrap()
    ));
    for url in [
        "http://huggingface.co/api/models",
        "https://cdn-lfs.huggingface.co/blob",
        "https://cas-bridge.xethub.hf.co/blob",
        "https://example.com/file.gguf",
    ] {
        assert!(
            !should_send_hf_auth(&reqwest::Url::parse(url).unwrap()),
            "{url}"
        );
    }
    assert!(
        auth_failure_message(reqwest::StatusCode::UNAUTHORIZED, false)
            .contains("add a Hugging Face access token in Settings")
    );
    assert!(auth_failure_message(reqwest::StatusCode::FORBIDDEN, true)
        .contains("Accept the model license"));

    fs::remove_dir_all(dir).unwrap();
}
