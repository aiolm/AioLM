use super::*;
use tauri::Emitter;
use tokio::io::BufWriter;

pub(super) fn emit_progress(
    app: &AppHandle,
    download_id: &str,
    repo_id: &str,
    file_path: &str,
    phase: &str,
    received: u64,
    total: u64,
) {
    let _ = app.emit(
        "model-download-progress",
        serde_json::json!({
            "download_id": download_id,
            "repo_id": repo_id,
            "file_path": file_path,
            "phase": phase,
            "received": received,
            "total": total,
        }),
    );
}

/// Hash each chunk as it is written, avoiding a second read of a multi-GiB
/// model. Buffer small network chunks and bound UI updates independently of
/// throughput; the timer also notices cancellation while the server is silent.
pub(super) async fn receive_download<F>(
    mut response: reqwest::Response,
    part: &Path,
    total: u64,
    expected: Option<&str>,
    cancel: &AtomicBool,
    mut progress: F,
) -> Result<u64, AppError>
where
    F: FnMut(&'static str, u64, u64),
{
    let output = create_staging_file(part).await?;
    let mut received = 0_u64;
    let result = async {
        // Keep the writer inside this scope so errors close it before the
        // staging file is removed, including on Windows.
        let mut output = BufWriter::with_capacity(DOWNLOAD_BUFFER_BYTES, output);
        let mut hasher = expected
            .map(|oid| digests::FileDigest::new(oid, total))
            .transpose()?;
        let mut updates = tokio::time::interval(DOWNLOAD_UPDATE_INTERVAL);
        updates.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut reported = 0_u64;
        loop {
            if cancel.load(Ordering::Acquire) {
                return Err(AppError::cancelled(DOWNLOAD_CANCELLED));
            }
            let chunk = tokio::select! {
                biased;
                _ = updates.tick() => {
                    if received != reported {
                        progress("downloading", received, total);
                        reported = received;
                    }
                    continue;
                }
                chunk = response.chunk() => chunk
                    .map_err(|error| network_error(&error, format!("model download stream failed: {error}")))?,
            };
            let Some(chunk) = chunk else {
                break;
            };
            received = received.saturating_add(chunk.len() as u64);
            if received > MAX_MODEL_BYTES || received > total {
                return Err(AppError::validation("model download reported an unsafe size"));
            }
            output
                .write_all(&chunk)
                .await.map_err(|error| io_error(&error, format!("cannot write model download: {error}")))?;
            if let Some(hasher) = &mut hasher {
                hasher.update(&chunk);
            }
        }
        output
            .flush()
            .await.map_err(|error| io_error(&error, format!("cannot flush model download: {error}")))?;
        if received != total {
            return Err(AppError::unavailable(format!("model download ended at {received} bytes; expected {total}")));
        }
        if hasher.is_some_and(|hasher| !hasher.matches()) {
            return Err(AppError::validation("downloaded model checksum does not match Hugging Face metadata"));
        }
        if cancel.load(Ordering::Acquire) {
            return Err(AppError::cancelled(DOWNLOAD_CANCELLED));
        }
        if received != reported {
            progress("downloading", received, total);
        }
        Ok(received)
    }
    .await;
    if let Err(error) = &result {
        let _ = tokio::fs::remove_file(part).await;
        if error.kind == ErrorKind::Cancelled {
            progress("cancelled", received, total);
        }
    }
    result
}

/// Resolve every shard from one immutable tree before downloading any bytes.
/// A request for any part selects the same complete model and first entrypoint.
pub(super) fn model_download_plan(
    files: &[HfFile],
    file_path: &str,
) -> Result<Vec<HfFile>, AppError> {
    let (directory, name) = file_path.rsplit_once('/').unwrap_or(("", file_path));
    let paths: Vec<_> = shard_group(name)
        .map(Iterator::collect)
        .unwrap_or_else(|| vec![name.to_owned()]);
    let indexed: std::collections::HashMap<_, _> = files
        .iter()
        .map(|file| (file.path.as_str(), file))
        .collect();
    paths
        .into_iter()
        .map(|name| {
            let path = if directory.is_empty() {
                name
            } else {
                format!("{directory}/{name}")
            };
            indexed
                .get(path.as_str())
                .map(|file| (*file).clone())
                .ok_or_else(|| {
                    AppError::not_found(format!(
                        "GGUF model file was not found in the repository tree: {path}"
                    ))
                })
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
pub async fn download(
    app: AppHandle,
    download_id: &str,
    repo_id: &str,
    file_path: &str,
    models_dir: &str,
    cancel: Arc<AtomicBool>,
    include_companions: bool,
    revision: Option<&str>,
) -> Result<DownloadedModel, AppError> {
    validate_repo_id(repo_id)?;
    validate_repo_path(file_path)?;
    let revision = download_revision(revision, immutable_revision(repo_id, &cancel)).await?;
    let entries = repository_tree(repo_id, &revision, &cancel).await?;
    let files = listed_gguf_files(repo_id, &revision, &entries)?;
    let plan = model_download_plan(&files, file_path)?;
    drop(files);
    if plan.iter().any(|file| file.size_bytes > MAX_MODEL_BYTES) {
        return Err(AppError::validation(
            "model file exceeds the 512 GiB safety limit",
        ));
    }
    let total = plan.iter().try_fold(0_u64, |total, file| {
        total
            .checked_add(file.size_bytes)
            .ok_or_else(|| AppError::validation("model download size overflow"))
    })?;
    let entrypoint = plan
        .first()
        .ok_or_else(|| AppError::validation("model download has no files"))?
        .path
        .clone();
    let label = crate::model_names::strip_shard_suffix(&entrypoint);
    let companions = if include_companions {
        if cancel.load(Ordering::Acquire) {
            return Err(AppError::cancelled(DOWNLOAD_CANCELLED));
        }
        Some(snapshots::gguf_companion_plan(&entries, file_path)?)
    } else {
        None
    };
    let target = target_path(models_dir, repo_id, file_path)?;
    let directory = target
        .parent()
        .ok_or_else(|| AppError::validation("model has no destination directory"))?;
    let mut pending_files = plan
        .iter()
        .map(|file| {
            target_path(models_dir, repo_id, &file.path).map(|path| pending::PendingFile {
                path: path.to_string_lossy().into_owned(),
                size: file.size_bytes,
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    if let Some(files) = &companions {
        pending_files.extend(snapshots::pending_gguf_companions(directory, files)?);
    }
    // Model files and companions are staged and activated in `directory`;
    // what is already complete or resumable there is not needed again.
    let digests = plan
        .iter()
        .map(|file| file.oid.as_deref())
        .chain(companions.iter().flatten().map(|file| file.oid.as_deref()));
    let files_to_check = pending_files
        .iter()
        .zip(digests)
        .map(|(file, oid)| {
            (
                PathBuf::from(&file.path),
                file.size,
                oid.map(str::to_owned),
            )
        })
        .collect::<Vec<_>>();
    resume::ensure_room("model download", directory, files_to_check, cancel.as_ref()).await?;
    // Both plans are known before any transfer, including flattened companions.
    let pending = pending::PendingDownload::new(
        (repo_id, &revision),
        Some(file_path),
        false,
        models_dir,
        include_companions,
        &label,
        pending_files,
    );
    let pending_id = pending.id.clone();
    pending::remember(pending);
    // Both plans use the same verified revision. Release its full tree before
    // transferring loading assets or model bytes instead of fetching it again.
    drop(entries);
    if let Some(plan) = &companions {
        let target = target_path(models_dir, repo_id, file_path)?;
        snapshots::download_gguf_companions(
            &app,
            download_id,
            repo_id,
            &revision,
            target
                .parent()
                .ok_or_else(|| AppError::validation("model has no destination directory"))?,
            plan,
            &cancel,
        )
        .await?;
    }
    let mut completed = 0_u64;
    let mut downloaded = None;
    for file in &plan {
        let part = download_file(repo_id, file, models_dir, &cancel, |phase, received, _| {
            emit_progress(
                &app,
                download_id,
                repo_id,
                &label,
                phase,
                completed.saturating_add(received),
                total,
            );
        })
        .await?;
        completed = completed.saturating_add(part.size_bytes);
        if downloaded.is_none() {
            downloaded = Some(part);
        }
    }
    let mut downloaded =
        downloaded.ok_or_else(|| AppError::validation("model download has no files"))?;
    downloaded.size_bytes = completed;
    if include_companions {
        snapshots::validate_gguf_companions(Path::new(&downloaded.path))?;
    }
    // Metadata is written only for digest-proven files. Older repositories
    // without digests still download, but never gain ownership by size alone.
    if plan
        .iter()
        .all(|file| digests::valid_oid(file.oid.as_deref()))
        && companions.as_ref().is_none_or(|files| {
            files
                .iter()
                .all(|file| digests::valid_oid(file.oid.as_deref()))
        })
    {
        updates::record_gguf_manifest(
            Path::new(&downloaded.path),
            repo_id,
            &revision,
            &plan,
            companions.as_deref(),
            &cancel,
        )
        .await?;
    }
    pending::forget(&pending_id);
    emit_progress(
        &app,
        download_id,
        repo_id,
        &label,
        "complete",
        downloaded.size_bytes,
        downloaded.size_bytes,
    );
    Ok(downloaded)
}

pub(super) async fn download_file<F>(
    repo_id: &str,
    file: &HfFile,
    models_dir: &str,
    cancel: &AtomicBool,
    mut progress: F,
) -> Result<DownloadedModel, AppError>
where
    F: FnMut(&'static str, u64, u64),
{
    if cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled(DOWNLOAD_CANCELLED));
    }
    let file_path = file.path.as_str();
    let target = target_path(models_dir, repo_id, file_path)?;
    let total = file.size_bytes;
    if total > MAX_MODEL_BYTES {
        return Err(AppError::validation(
            "model file exceeds the 512 GiB safety limit",
        ));
    }
    let oid = file
        .oid
        .as_deref()
        .filter(|oid| digests::valid_oid(Some(oid)));
    match tokio::fs::symlink_metadata(&target).await {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            return Err(AppError::validation(
                "model destination must not be a symbolic link",
            ));
        }
        Ok(metadata) if !metadata.is_file() => {
            return Err(AppError::validation(
                "model destination is not a regular file",
            ));
        }
        Ok(metadata) => {
            if let Some(oid) = oid {
                // A file this application already proved against the same
                // digest, and that has not changed since, is not hashed again.
                if !verified_before(crate::benchmark::data_root().ok().as_deref(), &target, oid) {
                    let identity = crate::providers::artifacts::SnapshotFile {
                        remote_path: None,
                        path: file.path.clone(),
                        size: total,
                        oid: Some(oid.to_owned()),
                    };
                    digests::verify_file_digest_with_progress(&target, &identity, cancel, |read| {
                        progress("verifying", read, total)
                    })
                    .await?;
                }
                note_download(&target, repo_id, file_path, Some(oid));
                return Ok(DownloadedModel {
                    repo_id: repo_id.to_owned(),
                    file_path: file_path.to_owned(),
                    path: target.to_string_lossy().into_owned(),
                    size_bytes: total,
                });
            }
            if metadata.len() == total {
                // The repository published no digest, so a file of the same
                // length is only plausibly the same file. Reuse it rather than
                // transfer it again, but record no provenance for it: nothing
                // here shows these bytes came from this repository.
                return Ok(DownloadedModel {
                    repo_id: repo_id.to_owned(),
                    file_path: file_path.to_owned(),
                    path: target.to_string_lossy().into_owned(),
                    size_bytes: total,
                });
            }
            return Err(AppError::busy(
                "a different model already exists at the download destination",
            ));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(io_error(
                &error,
                format!("cannot inspect existing model destination: {error}"),
            ));
        }
    }
    let part = resume::fetch(
        &file.download_url,
        &target,
        total,
        oid,
        cancel,
        &mut progress,
    )
    .await
    .map_err(|error| crate::runtime::disk_full_error("model download", error))?;
    if cancel.load(Ordering::Acquire) {
        // The complete, verified bytes stay staged; the next attempt only
        // re-reads them before activating.
        progress("cancelled", total, total);
        return Err(AppError::cancelled(DOWNLOAD_CANCELLED));
    }
    if let Err(error) = activate_download(&part, &target).await {
        let _ = tokio::fs::remove_file(&part).await;
        return Err(crate::runtime::disk_full_error("model download", error));
    }
    note_download(&target, repo_id, file_path, oid);
    Ok(DownloadedModel {
        repo_id: repo_id.to_owned(),
        file_path: file_path.to_owned(),
        path: target.to_string_lossy().into_owned(),
        size_bytes: total,
    })
}
