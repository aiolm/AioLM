use super::*;

#[tokio::test]
async fn async_download_writer_writes_chunks_without_sync_file_calls() {
    let path = std::env::temp_dir().join(format!(
        "aiolm-runtime-download-{}-{}.part",
        std::process::id(),
        Uuid::new_v4().simple()
    ));
    let mut file = tokio::fs::File::create(&path)
        .await
        .expect("create temp file");
    write_download_chunk(&mut file, b"runtime")
        .await
        .expect("write chunk");
    file.flush().await.expect("flush chunk");
    drop(file);
    assert_eq!(fs::read(&path).expect("read temp file"), b"runtime");
    let _ = fs::remove_file(path);
}

#[test]
fn release_asset_filename_must_be_a_safe_supported_archive_basename() {
    assert!(validate_asset_file_name("llama-b10603-bin-win-vulkan-x64.zip").is_ok());
    assert!(validate_asset_file_name("llama-b123-bin-ubuntu-rocm-10.0-x64.tar.gz").is_ok());
    let error = validate_asset_file_name("../runtime.zip").unwrap_err();
    assert_eq!(error.kind, crate::error::ErrorKind::Validation);
    assert!(validate_asset_file_name("runtime.tar.gz").is_ok());
    assert!(validate_asset_file_name("runtime.tar").is_err());
    assert!(validate_asset_file_name("runtime file.zip").is_err());
}

#[test]
fn runtime_download_inputs_keep_validation_errors() {
    for url in [
        "not a URL",
        "http://github.com/runtime.zip",
        "https://example.invalid/runtime.zip",
    ] {
        assert_eq!(
            validate_download_url(url).unwrap_err().kind,
            crate::error::ErrorKind::Validation
        );
    }
    assert_eq!(
        normalize_digest("not a digest").unwrap_err().kind,
        crate::error::ErrorKind::Validation
    );
}

#[tokio::test]
async fn cancelled_runtime_download_keeps_its_kind_without_contacting_the_network() {
    let path = test_directory("cancelled-download").join("runtime.zip");
    let error = download_to_file(
        &|_, _, _| {},
        "downloading",
        "https://github.com/runtime.zip",
        &path,
        &Arc::new(AtomicBool::new(true)),
    )
    .await
    .unwrap_err();
    assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
    assert_eq!(error.message, "runtime install cancelled");
    assert!(!path.exists());
}

#[tokio::test]
async fn stalled_runtime_download_cancels_during_headers_and_body_reads() {
    use tokio::io::AsyncReadExt;
    use tokio::net::TcpListener;

    for send_chunk in [false, true] {
        let root = test_directory("stalled-download");
        fs::create_dir_all(&root).unwrap();
        let path = root.join("runtime.zip");
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let url = format!("http://{}/runtime.zip", listener.local_addr().unwrap());
        let (request_seen, request_received) = tokio::sync::oneshot::channel();
        let (stop_server, server_stopped) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                let mut byte = [0_u8; 1];
                socket.read_exact(&mut byte).await.unwrap();
                request.extend_from_slice(&byte);
            }
            if send_chunk {
                socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\nruntime\r\n",
                    )
                    .await
                    .unwrap();
                socket.flush().await.unwrap();
            }
            request_seen.send(()).unwrap();
            let _ = server_stopped.await;
        });
        let cancel = Arc::new(AtomicBool::new(false));
        let (chunk_written, chunk_received) = tokio::sync::watch::channel(false);
        let updates = Mutex::new(Vec::new());
        let progress = |phase: &str, received, total| {
            updates
                .lock()
                .unwrap()
                .push((phase.to_owned(), received, total));
            chunk_written.send_replace(true);
        };
        let download = download_request_to_file(
            &progress,
            "downloading",
            download_http().get(&url),
            &path,
            &cancel,
            |url| {
                assert_eq!(
                    reqwest::Url::parse(url).unwrap().host_str(),
                    Some("127.0.0.1")
                );
                Ok(())
            },
        );
        let stop = async {
            request_received.await.unwrap();
            if send_chunk {
                let mut chunk_received = chunk_received;
                timeout(
                    Duration::from_secs(5),
                    chunk_received.wait_for(|written| *written),
                )
                .await
                .expect("first chunk must reach the progress callback")
                .unwrap();
            }
            let started = Instant::now();
            cancel.store(true, Ordering::Release);
            started
        };
        let (result, cancelled_at) = timeout(Duration::from_secs(10), async {
            tokio::join!(download, stop)
        })
        .await
        .expect("cancellation must not wait for the 60 second read timeout");
        assert!(cancelled_at.elapsed() < Duration::from_secs(2));
        assert_eq!(
            result.unwrap_err(),
            AppError::cancelled("runtime install cancelled")
        );
        if send_chunk {
            assert_eq!(
                *updates.lock().unwrap(),
                [("downloading".to_owned(), 7.0, 0.0)]
            );
        } else {
            assert!(!path.exists());
            assert!(updates.lock().unwrap().is_empty());
        }
        stop_server.send(()).unwrap();
        server.await.unwrap();
        let _ = fs::remove_dir_all(root);
    }
}

#[tokio::test]
async fn runtime_download_throttles_progress_events_and_reports_final_bytes() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let root = test_directory("throttled-download");
    fs::create_dir_all(&root).unwrap();
    let path = root.join("runtime.zip");
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}/runtime.zip", listener.local_addr().unwrap());

    const CHUNK_COUNT: usize = 200;
    const CHUNK_LEN: usize = 4096;
    const TOTAL_BYTES: usize = CHUNK_COUNT * CHUNK_LEN;
    let payload = vec![b'a'; CHUNK_LEN];
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            let mut byte = [0_u8; 1];
            socket.read_exact(&mut byte).await.unwrap();
            request.extend_from_slice(&byte);
        }
        let headers = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {TOTAL_BYTES}\r\nConnection: close\r\n\r\n"
        );
        socket.write_all(headers.as_bytes()).await.unwrap();
        for _ in 0..CHUNK_COUNT {
            socket.write_all(&payload).await.unwrap();
        }
        socket.flush().await.unwrap();
        socket.shutdown().await.unwrap();
    });

    let cancel = Arc::new(AtomicBool::new(false));
    let updates = Mutex::new(Vec::new());
    let progress = |phase: &str, received, total| {
        updates
            .lock()
            .unwrap()
            .push((phase.to_owned(), received, total));
    };

    download_request_to_file_with_interval(
        &progress,
        "downloading",
        download_http().get(&url),
        &path,
        &cancel,
        |resolved| {
            assert_eq!(
                reqwest::Url::parse(resolved).unwrap().host_str(),
                Some("127.0.0.1")
            );
            Ok(())
        },
        Duration::from_secs(60),
    )
    .await
    .unwrap();

    server.await.unwrap();
    assert_eq!(fs::metadata(&path).unwrap().len(), TOTAL_BYTES as u64);
    let recorded = updates.lock().unwrap().clone();
    assert!(
        recorded.len() <= 3,
        "expected throttled updates (first + final), got {} events",
        recorded.len()
    );
    assert_eq!(
        recorded.last().cloned(),
        Some((
            "downloading".to_owned(),
            TOTAL_BYTES as f64,
            TOTAL_BYTES as f64
        ))
    );
    let _ = fs::remove_dir_all(root);
}

/// Read one HTTP request's headers, returning them as text.
async fn request_headers(socket: &mut tokio::net::TcpStream) -> String {
    use tokio::io::AsyncReadExt;
    let mut request = Vec::new();
    let mut byte = [0_u8; 1];
    while !request.ends_with(b"\r\n\r\n") {
        let read = socket.read(&mut byte).await.expect("request byte");
        assert_ne!(
            read, 0,
            "HTTP request headers ended before their terminator"
        );
        request.push(byte[0]);
    }
    String::from_utf8(request).expect("ASCII request headers")
}

fn localhost_only(url: &str) -> Result<(), AppError> {
    assert_eq!(
        reqwest::Url::parse(url).unwrap().host_str(),
        Some("127.0.0.1"),
        "redirects must stay on the test server"
    );
    Ok(())
}

#[tokio::test]
async fn resumed_runtime_download_appends_and_reports_cumulative_bytes() {
    use tokio::io::AsyncWriteExt;
    use tokio::net::TcpListener;

    let root = test_directory("resumed-download");
    fs::create_dir_all(&root).unwrap();
    let path = root.join(".cpu-b123-llama-b123-bin-win-cpu-x64.zip");
    fs::write(&path, b"abc").unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!(
        "http://{}/llama-b123-bin-win-cpu-x64.zip",
        listener.local_addr().unwrap()
    );
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let request = request_headers(&mut socket).await;
        assert!(
            request.to_ascii_lowercase().contains("range: bytes=3-"),
            "{request}"
        );
        socket
            .write_all(
                b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 3-9/10\r\nContent-Length: 7\r\nConnection: close\r\n\r\ndefghij",
            )
            .await
            .unwrap();
    });
    let cancel = Arc::new(AtomicBool::new(false));
    let updates = Mutex::new(Vec::new());
    let totals = Mutex::new(Vec::new());
    let size = download_resumable_request_to_file(
        &|phase, received, total| {
            updates
                .lock()
                .unwrap()
                .push((phase.to_owned(), received, total))
        },
        "downloading",
        &mut || download_http().get(&url),
        &path,
        &cancel,
        localhost_only,
        Some(&|total| totals.lock().unwrap().push(total)),
    )
    .await
    .unwrap();
    server.await.unwrap();
    assert_eq!(size, 10);
    assert_eq!(fs::read(&path).unwrap(), b"abcdefghij");
    // Response headers reveal the whole-file size the moment they arrive,
    // so an interrupted transfer can still list a meaningful total later.
    assert_eq!(*totals.lock().unwrap(), vec![10]);
    // Progress counts the pre-existing bytes too and ends complete, so the
    // UI sees one continuous file rather than a restart at three bytes.
    assert_eq!(
        updates.lock().unwrap().last().cloned(),
        Some(("downloading".to_owned(), 10.0, 10.0))
    );
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn a_range_reply_that_skips_the_flushed_bytes_restarts_the_file_from_zero() {
    use tokio::io::AsyncWriteExt;
    use tokio::net::TcpListener;

    let root = test_directory("resumed-wrong-start");
    fs::create_dir_all(&root).unwrap();
    let path = root.join(".cpu-b123-llama-b123-bin-win-cpu-x64.zip");
    fs::write(&path, b"abc").unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!(
        "http://{}/llama-b123-bin-win-cpu-x64.zip",
        listener.local_addr().unwrap()
    );
    let server = tokio::spawn(async move {
        // First attempt: a 206 whose range does not continue at byte 3 -
        // appending those bytes could only produce a corrupt archive.
        let (mut socket, _) = listener.accept().await.unwrap();
        let request = request_headers(&mut socket).await;
        assert!(
            request.to_ascii_lowercase().contains("range: bytes=3-"),
            "{request}"
        );
        socket
            .write_all(
                b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-9/10\r\nContent-Length: 10\r\nConnection: close\r\n\r\nAAAAAAAAAA",
            )
            .await
            .unwrap();
        // Second attempt: the restart is a plain GET with no range at all.
        let (mut socket, _) = listener.accept().await.unwrap();
        let request = request_headers(&mut socket).await;
        assert!(
            !request.to_ascii_lowercase().contains("range:"),
            "{request}"
        );
        socket
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\n0123456789",
            )
            .await
            .unwrap();
    });
    let cancel = Arc::new(AtomicBool::new(false));
    let size = download_resumable_request_to_file(
        &|_, _, _| {},
        "downloading",
        &mut || download_http().get(&url),
        &path,
        &cancel,
        localhost_only,
        None,
    )
    .await
    .unwrap();
    server.await.unwrap();
    assert_eq!(size, 10);
    assert_eq!(fs::read(&path).unwrap(), b"0123456789");
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn a_full_reply_to_a_range_request_truncates_and_restarts_at_zero() {
    use tokio::io::AsyncWriteExt;
    use tokio::net::TcpListener;

    let root = test_directory("resumed-ignored-range");
    fs::create_dir_all(&root).unwrap();
    let path = root.join(".cpu-b123-llama-b123-bin-win-cpu-x64.zip");
    fs::write(&path, b"abc").unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!(
        "http://{}/llama-b123-bin-win-cpu-x64.zip",
        listener.local_addr().unwrap()
    );
    let server = tokio::spawn(async move {
        // The server ignores the range: its body starts at byte 0, so the
        // leftover is overwritten by the same response, not appended to.
        let (mut socket, _) = listener.accept().await.unwrap();
        let request = request_headers(&mut socket).await;
        assert!(
            request.to_ascii_lowercase().contains("range: bytes=3-"),
            "{request}"
        );
        socket
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\n0123456789",
            )
            .await
            .unwrap();
    });
    let cancel = Arc::new(AtomicBool::new(false));
    let updates = Mutex::new(Vec::new());
    let size = download_resumable_request_to_file(
        &|phase, received, total| {
            updates
                .lock()
                .unwrap()
                .push((phase.to_owned(), received, total))
        },
        "downloading",
        &mut || download_http().get(&url),
        &path,
        &cancel,
        localhost_only,
        None,
    )
    .await
    .unwrap();
    server.await.unwrap();
    assert_eq!(size, 10);
    assert_eq!(fs::read(&path).unwrap(), b"0123456789");
    assert_eq!(
        updates.lock().unwrap().last().cloned(),
        Some(("downloading".to_owned(), 10.0, 10.0))
    );
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn a_range_past_the_end_of_the_remote_file_discards_the_partial_and_refetches() {
    use tokio::io::AsyncWriteExt;
    use tokio::net::TcpListener;

    let root = test_directory("resumed-range-416");
    fs::create_dir_all(&root).unwrap();
    let path = root.join(".cpu-b123-llama-b123-bin-win-cpu-x64.zip");
    // Longer than the remote file: these bytes can never complete it.
    fs::write(&path, b"abc").unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!(
        "http://{}/llama-b123-bin-win-cpu-x64.zip",
        listener.local_addr().unwrap()
    );
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let request = request_headers(&mut socket).await;
        assert!(
            request.to_ascii_lowercase().contains("range: bytes=3-"),
            "{request}"
        );
        socket
            .write_all(b"HTTP/1.1 416 Range Not Satisfiable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        let (mut socket, _) = listener.accept().await.unwrap();
        let request = request_headers(&mut socket).await;
        assert!(
            !request.to_ascii_lowercase().contains("range:"),
            "{request}"
        );
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nxyz")
            .await
            .unwrap();
    });
    let cancel = Arc::new(AtomicBool::new(false));
    let size = download_resumable_request_to_file(
        &|_, _, _| {},
        "downloading",
        &mut || download_http().get(&url),
        &path,
        &cancel,
        localhost_only,
        None,
    )
    .await
    .unwrap();
    server.await.unwrap();
    assert_eq!(size, 3);
    assert_eq!(fs::read(&path).unwrap(), b"xyz");
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn cancelling_a_resumed_runtime_download_keeps_the_bytes_on_disk() {
    use tokio::io::AsyncWriteExt;
    use tokio::net::TcpListener;

    let root = test_directory("cancelled-resume");
    fs::create_dir_all(&root).unwrap();
    let path = root.join(".cpu-b123-llama-b123-bin-win-cpu-x64.zip");
    fs::write(&path, b"abc").unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!(
        "http://{}/llama-b123-bin-win-cpu-x64.zip",
        listener.local_addr().unwrap()
    );
    let (stop_server, server_stopped) = tokio::sync::oneshot::channel::<()>();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let _ = request_headers(&mut socket).await;
        // One chunk, then silence: the rest of the archive never arrives.
        socket
            .write_all(
                b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 3-102/103\r\nContent-Length: 100\r\n\r\nDEFG",
            )
            .await
            .unwrap();
        socket.flush().await.unwrap();
        let _ = server_stopped.await;
    });
    let cancel = Arc::new(AtomicBool::new(false));
    let (reached, mut progress_reached) = tokio::sync::watch::channel(false);
    let progress = move |_: &str, _, _| {
        reached.send_replace(true);
    };
    let mut make_request = || download_http().get(&url);
    let (result, _) = timeout(Duration::from_secs(10), async {
        tokio::join!(
            download_resumable_request_to_file(
                &progress,
                "downloading",
                &mut make_request,
                &path,
                &cancel,
                localhost_only,
                None,
            ),
            async {
                timeout(
                    Duration::from_secs(5),
                    progress_reached.wait_for(|seen| *seen),
                )
                .await
                .expect("streamed bytes must reach the progress callback")
                .unwrap();
                cancel.store(true, Ordering::Release);
            }
        )
    })
    .await
    .expect("cancellation must not wait for the stalled server");
    assert_eq!(
        result.unwrap_err(),
        AppError::cancelled("runtime install cancelled")
    );
    stop_server.send(()).unwrap();
    server.await.unwrap();
    // The resumed transfer's bytes stay for the next attempt; cancelling
    // never deletes what is on disk, whatever was still in the write buffer.
    let bytes = fs::read(&path).unwrap();
    assert!(
        bytes.starts_with(b"abc"),
        "cancelled bytes must stay for the next attempt: {bytes:?}"
    );
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn a_cancelled_verification_download_stops_before_the_request_and_removes_its_partial() {
    let directory = std::env::temp_dir().join(format!(
        "aiolm-verification-download-{}-{}",
        std::process::id(),
        Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&directory).expect("create temp directory");
    let path = directory.join("canary.gguf");
    let partial = path.with_extension("part");
    fs::write(&partial, b"left by an earlier attempt").expect("seed partial file");
    // Already set, so the request is never sent: no network is used.
    let cancel = AtomicBool::new(true);
    let error = download_verified(
        crate::verify::CANARY.url,
        &path,
        crate::verify::CANARY.sha256,
        crate::verify::CANARY.bytes,
        Some(&cancel),
    )
    .await
    .expect_err("a cancelled download must not complete");
    assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
    assert!(!partial.exists(), "the partial file is removed");
    assert!(!path.exists());
    let _ = fs::remove_dir_all(directory);
}

#[tokio::test]
async fn verification_download_failures_remove_partial_files() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    for (status_line, body, expected_bytes, expected_sha256) in [
        ("HTTP/1.1 404 Not Found", b"".as_slice(), 5_u64, "unused"),
        ("HTTP/1.1 200 OK", b"abc".as_slice(), 5_u64, "unused"),
        (
            "HTTP/1.1 200 OK",
            b"hello".as_slice(),
            5_u64,
            "0000000000000000000000000000000000000000000000000000000000000000",
        ),
    ] {
        let directory = test_directory("verified-cleanup");
        fs::create_dir_all(&directory).expect("create temp directory");
        let path = directory.join("canary.gguf");
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let url = format!("http://{}/canary.gguf", listener.local_addr().unwrap());
        let response_bytes = body.to_vec();
        let header = format!(
            "{status_line}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            response_bytes.len()
        );
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                let mut byte = [0_u8; 1];
                if socket.read_exact(&mut byte).await.is_err() {
                    break;
                }
                request.extend_from_slice(&byte);
            }
            socket.write_all(header.as_bytes()).await.unwrap();
            if !response_bytes.is_empty() {
                socket.write_all(&response_bytes).await.unwrap();
            }
        });
        let error = download::download_verified_with_policy(
            &url,
            &path,
            expected_sha256,
            expected_bytes,
            None,
            false,
        )
        .await
        .expect_err("invalid verification response must fail");
        assert_ne!(error.kind, crate::error::ErrorKind::Cancelled);
        server.await.unwrap();
        let leftovers: Vec<_> = fs::read_dir(&directory)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            leftovers.is_empty(),
            "failed verification download left files behind: {leftovers:?}"
        );
        let _ = fs::remove_dir_all(directory);
    }
}
