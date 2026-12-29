use super::*;
use std::collections::HashSet;

pub async fn install(
    app: AppHandle,
    backend: &str,
    build: &str,
    cancel: Arc<AtomicBool>,
) -> Result<InstalledRuntime, AppError> {
    install_with(
        &|phase, received, total| emit(&app, backend, build, phase, received, total),
        backend,
        build,
        cancel,
    )
    .await
}

/// One archive an install will fetch. The name is the validated asset
/// basename, the digest the normalized SHA-256 its bytes must hash to.
/// `pub(super)` so it rides the `use install::*` re-export in `runtime.rs`
/// down into the mounted test modules, like the other helpers here.
pub(super) struct ArchivePlan {
    pub(super) name: String,
    pub(super) url: String,
    pub(super) digest: String,
}

pub async fn install_with(
    progress: ProgressSink<'_>,
    backend: &str,
    build: &str,
    cancel: Arc<AtomicBool>,
) -> Result<InstalledRuntime, AppError> {
    if cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled("runtime install cancelled"));
    }
    validate_runtime_identifiers(backend, build)?;
    let info = latest_for(backend).await?;
    if info.build != build {
        return Err(AppError::validation(format!(
            "requested {build} but latest is {}",
            info.build
        )));
    }
    validate_asset_file_name(&info.file_name)?;
    let expected = normalize_digest(info.digest.as_deref().ok_or_else(|| {
        AppError::validation("release asset has no SHA-256 digest; refusing unverified install")
    })?)?;
    validate_download_url(&info.url)?;
    #[cfg(windows)]
    if backend == "rocm" {
        let version_hint = release_rocm_version_hint(&info.file_name);
        tokio::task::spawn_blocking(move || {
            check_windows_rocm_release_sdk_ready(version_hint.as_deref())
        })
        .await
        .map_err(|error| format!("runtime SDK preflight task failed: {error}"))??;
    }
    let companions = companion_assets(build, &info.file_name).await?;
    // Resolve and validate every archive - asset name, digest, host - before
    // any byte moves, so the sidecar entry and the deterministic partial
    // paths can only ever describe files this module can re-derive and
    // safely remove, and a bad companion cannot waste the main archive.
    let mut archives = vec![ArchivePlan {
        name: info.file_name.clone(),
        url: info.url.clone(),
        digest: expected,
    }];
    let mut archive_bytes = vec![info.bytes];
    for companion in &companions {
        validate_asset_file_name(&companion.name)?;
        let digest = normalize_digest(companion.digest.as_deref().ok_or_else(|| {
            AppError::validation(format!(
                "{} has no SHA-256 digest; refusing unverified install",
                companion.name
            ))
        })?)?;
        validate_download_url(&companion.browser_download_url)?;
        archives.push(ArchivePlan {
            name: companion.name.clone(),
            url: companion.browser_download_url.clone(),
            digest,
        });
        archive_bytes.push(companion.size);
    }
    let root = runtimes_root();
    let download_root = crate::home::aiolm_home().join("downloads");
    // Refuse a volume that cannot hold what is still to come before the
    // resume entry exists, so a refused install leaves nothing listed.
    let partials = archives
        .iter()
        .zip(archive_bytes)
        .map(|(archive, bytes)| {
            (
                pending::partial_path(&download_root, backend, build, &archive.name),
                bytes,
            )
        })
        .collect::<Vec<_>>();
    let mut verified_archives = HashSet::new();
    for (archive, (path, bytes)) in archives.iter().zip(&partials) {
        let complete = tokio::fs::symlink_metadata(path)
            .await
            .is_ok_and(|metadata| metadata.is_file() && metadata.len() == *bytes);
        if complete && partial_matches_digest(path, &archive.digest, &cancel).await {
            verified_archives.insert(path.clone());
        }
    }
    tokio::task::spawn_blocking({
        let root = root.clone();
        let download_root = download_root.clone();
        move || {
            fs::create_dir_all(&root).map_err(|error| AppError::from_io(&error))?;
            fs::create_dir_all(&download_root).map_err(|error| AppError::from_io(&error))?;
            ensure_release_space(&download_root, &root, &partials, &verified_archives)
        }
    })
    .await
    .map_err(|error| format!("runtime directory task failed: {error}"))??;
    // The resume entry exists from the moment the plan is known: cancelling,
    // failing, or quitting at any point after this leaves a listing that
    // says which archives were interrupted and where their bytes are.
    let entry = PendingRuntimeDownload::new(
        "release",
        backend,
        build,
        None,
        None,
        &info.file_name,
        archives
            .iter()
            .map(|archive| PendingRuntimeFile {
                name: archive.name.clone(),
                total: None,
            })
            .collect(),
    );
    let pending_id = entry.id.clone();
    pending::remember(entry);

    let nonce = short_nonce();
    // Archive partials carry the transfer identity in their names rather
    // than a per-attempt nonce, so the next install of this runtime finds
    // and resumes the bytes an interrupted one left behind (see `pending`).
    // The staging directory keeps its nonce: two installs never share one.
    let archive_path = pending::partial_path(&download_root, backend, build, &info.file_name);
    let staging = root.join(format!(".{build}-{backend}.staging-{nonce}"));
    let mut cleanup = InstallCleanup::new(archive_path.clone(), staging.clone());
    // Interrupted installs retain their archive bytes by default: the plan
    // may run from `Drop` when the whole install future is dropped -
    // quitting the app mid-download - and that is exactly when the next
    // install wants to resume. A failure that invalidates the bytes clears
    // this below before the plan is allowed to run.
    cleanup.retain_archives = true;

    let mut transfer_complete = false;
    let result = async {
        progress("downloading", 0.0, 0.0);
        let main = &archives[0];
        fetch_verified_archive(
            progress,
            "downloading",
            main,
            &archive_path,
            &cancel,
            |total| pending::note_total(&pending_id, &main.name, total),
        )
        .await?;
        progress("verified", 1.0, 1.0);

        progress("extracting", 0.0, 0.0);
        let extract_archive = archive_path.clone();
        let extract_staging = staging.clone();
        let extract_cancel = cancel.clone();
        tokio::task::spawn_blocking(move || {
            if extract_staging.exists() {
                fs::remove_dir_all(&extract_staging).map_err(|error| AppError::from_io(&error))?;
            }
            archive::extract_release(&extract_archive, &extract_staging, &extract_cancel)?;
            verify_runtime_files(&extract_staging)
        })
        .await
        .map_err(|error| format!("runtime extraction task failed: {error}"))??;
        // A consumed archive is deleted as soon as it has been extracted, so
        // a later listing's `received` reflects only bytes that genuinely
        // still await their transfer.
        let _ = tokio::fs::remove_file(&archive_path).await;

        // Vendor sidecars (currently only the CUDA runtime) land in the same
        // staging directory so the preflight below sees a complete runtime.
        for planned in archives.iter().skip(1) {
            if cancel.load(Ordering::Acquire) {
                return Err(AppError::cancelled("runtime install cancelled"));
            }
            let companion_path =
                pending::partial_path(&download_root, backend, build, &planned.name);
            cleanup.track_archive(companion_path.clone());
            progress("downloading", 0.0, 0.0);
            fetch_verified_archive(
                progress,
                "downloading",
                planned,
                &companion_path,
                &cancel,
                |total| pending::note_total(&pending_id, &planned.name, total),
            )
            .await?;
            let extract_companion = companion_path.clone();
            let extract_staging = staging.clone();
            let extract_cancel = cancel.clone();
            tokio::task::spawn_blocking(move || {
                archive::extract_release(&extract_companion, &extract_staging, &extract_cancel)
            })
            .await
            .map_err(|error| format!("runtime extraction task failed: {error}"))??;
            let _ = tokio::fs::remove_file(&companion_path).await;
        }
        // Every release archive has been verified, extracted, and consumed, so
        // nothing remains to resume if packaging, preflight, or activation
        // fails or is cancelled.
        transfer_complete = true;
        pending::forget(&pending_id);

        // Upstream Windows ROCm archives can omit redistributable BLAS DLLs
        // and architecture kernel data. Package them from the detected local
        // SDK before the isolated preflight, just as source-built runtimes do.
        let dependency_backend = backend.to_string();
        let dependency_staging = staging.clone();
        let dependency_cancel = cancel.clone();
        tokio::task::spawn_blocking(move || {
            copy_backend_runtime_dependencies_with_context(
                &dependency_backend,
                &dependency_staging,
                &dependency_cancel,
                DependencyPackagingContext::Release,
            )
        })
        .await
        .map_err(|error| format!("runtime dependency packaging task failed: {error}"))??;

        if cancel.load(Ordering::Acquire) {
            return Err(AppError::cancelled("runtime install cancelled"));
        }
        let size_staging = staging.clone();
        let size_mb = tokio::task::spawn_blocking(move || dir_size(&size_staging))
            .await
            .map_err(|error| format!("runtime size task failed: {error}"))?;
        let version = preflight_staged_runtime(&staging, backend, progress, &cancel).await?;
        if let Some(version) = version.as_ref() {
            let manifest_staging = staging.clone();
            let version = version.clone();
            tokio::task::spawn_blocking(move || {
                write_version_manifest(&manifest_staging, &version)
            })
            .await
            .map_err(|error| format!("runtime manifest task failed: {error}"))?;
        }
        if cancel.load(Ordering::Acquire) {
            return Err(AppError::cancelled("runtime install cancelled"));
        }
        let destination = runtime_dir(backend, build)?;
        let replace_staging = staging.clone();
        tokio::task::spawn_blocking(move || replace_runtime(&replace_staging, &destination))
            .await
            .map_err(|error| format!("runtime activation task failed: {error}"))??;
        progress("installed", 1.0, 1.0);
        let dest = runtime_dir(backend, build)?;
        let installed = InstalledRuntime {
            build: build.into(),
            backend: backend.into(),
            dir: dest.to_string_lossy().into_owned(),
            size_mb,
            version,
            source: None,
            replaced: None,
        };
        cleanup.commit();
        Ok(installed)
    }
    .await;
    let has_partial_bytes = if transfer_complete || result.is_ok() {
        false
    } else {
        let names = archives
            .iter()
            .map(|archive| archive.name.clone())
            .collect::<Vec<_>>();
        let download_root = download_root.clone();
        let backend = backend.to_owned();
        let build = build.to_owned();
        tokio::task::spawn_blocking(move || {
            pending::has_partial_bytes(&download_root, &backend, &build, &names)
        })
        .await
        .unwrap_or(false)
    };
    // Decide what survives the attempt before the cleanup plan runs.
    match &result {
        // Success: every partial was removed as it was consumed, and the
        // resume entry has served its purpose.
        Ok(_) => pending::forget(&pending_id),
        // Cancelled, or a transient transfer failure while partial bytes remain
        // on disk: keep the partial archives and the sidecar entry so the next
        // install resumes from them instead of refetching.
        Err(error)
            if should_keep_pending_runtime_download(
                error,
                transfer_complete,
                has_partial_bytes,
            ) => {}
        // Either all archives were already extracted/removed (post-transfer
        // packaging/preflight failure), no bytes were staged (0 B), or the plan
        // / bytes are invalid: forget the resume state and drop any partials.
        Err(_) => {
            pending::forget(&pending_id);
            cleanup.retain_archives = false;
        }
    }
    cleanup.finish().await;
    map_runtime_install_error(result)
}

/// Archive bytes a release install still has to fetch: each archive's
/// published size less the partial bytes an interrupted install left at its
/// deterministic partial path, which the next transfer continues from.
/// Only a strict partial prefix or a digest-verified complete file is
/// subtracted. Complete or oversized unverified files are removed so they do
/// not deadlock a tight disk; links are not followed.
pub(super) fn release_download_bytes(
    partials: &[(PathBuf, u64)],
    verified: &HashSet<PathBuf>,
) -> u64 {
    remaining_transfer_bytes(partials.iter().map(|(partial, bytes)| {
        let staged = fs::symlink_metadata(partial)
            .ok()
            .filter(fs::Metadata::is_file)
            .map(|metadata| metadata.len())
            .unwrap_or(0);
        let reusable = if staged > 0
            && (staged < *bytes || (staged == *bytes && verified.contains(partial)))
        {
            staged
        } else {
            if staged >= *bytes && !verified.contains(partial) {
                let _ = fs::remove_file(partial);
            }
            0
        };
        (*bytes, reusable)
    }))
}

/// Estimated extraction space for prebuilt runtime archives (avoiding the
/// multi-GiB source-build reserve on small prebuilt downloads).
fn estimated_extracted_bytes(partials: &[(PathBuf, u64)], verified: &HashSet<PathBuf>) -> u64 {
    partials.iter().fold(0_u64, |sum, (path, bytes)| {
        let extracted = if verified.contains(path) {
            zip_file_declared_bytes(path).unwrap_or_else(|| bytes.saturating_mul(3))
        } else {
            bytes.saturating_mul(3)
        };
        sum.saturating_add(extracted)
    })
}

/// The archives land in `download_root` and the extracted runtime in `root`;
/// each volume is checked for its share, or for both when they are one disk.
pub(super) fn ensure_release_space(
    download_root: &Path,
    root: &Path,
    partials: &[(PathBuf, u64)],
    verified: &HashSet<PathBuf>,
) -> Result<(), AppError> {
    let download_needed = release_download_bytes(partials, verified);
    let install_needed = estimated_extracted_bytes(partials, verified);
    for (path, bytes) in volume_requirements(
        (download_root, download_needed),
        (root, install_needed),
        same_volume(download_root, root),
    ) {
        if bytes == 0 {
            continue;
        }
        ensure_free_space("runtime installation", path, bytes)?;
    }
    Ok(())
}

/// Build a pull request locally with the user's installed CMake/toolchain and
/// place the resulting server, with any optional tools the build produced, in
/// the same managed-runtime layout as release archives.
pub async fn install_pr(
    app: AppHandle,
    backend: &str,
    source: &str,
    confirmed_commit: &str,
    cancel: Arc<AtomicBool>,
) -> Result<InstalledRuntime, AppError> {
    let build = pull_request_build_id(source)?;
    install_pr_with(
        &|phase, received, total| emit(&app, backend, &build, phase, received, total),
        backend,
        source,
        confirmed_commit,
        cancel,
    )
    .await
}

async fn install_pr_artifact_with(
    progress: ProgressSink<'_>,
    backend: &str,
    source: &RuntimeSource,
    artifact: PullRequestArtifact,
    cancel: Arc<AtomicBool>,
) -> Result<InstalledRuntime, AppError> {
    let build = format!("pr{}", source.pull_request);
    let root = runtimes_root();
    let download_root = crate::home::aiolm_home().join("downloads");
    let archive_path = pending::partial_path(&download_root, backend, &build, &artifact.name);
    let mut verified_archives = HashSet::new();
    let complete = tokio::fs::symlink_metadata(&archive_path)
        .await
        .is_ok_and(|metadata| metadata.is_file() && metadata.len() == artifact.bytes);
    let already_verified = complete && partial_matches_digest(&archive_path, &artifact.sha256, &cancel).await;
    if already_verified {
        verified_archives.insert(archive_path.clone());
    }
    let partials = [(archive_path.clone(), artifact.bytes)];
    let download_root = tokio::task::spawn_blocking(move || {
        fs::create_dir_all(&root).map_err(|error| AppError::from_io(&error))?;
        fs::create_dir_all(&download_root).map_err(|error| AppError::from_io(&error))?;
        ensure_release_space(&download_root, &root, &partials, &verified_archives)?;
        Ok::<_, AppError>(download_root)
    })
    .await
    .map_err(|error| format!("runtime directory task failed: {error}"))??;
    // The same resume treatment release archives get: a deterministic
    // partial name the next attempt at this PR finds, retained on cancel or
    // a transient failure and dropped on success or an integrity failure.
    // The artifact's published digest is what makes leftover bytes
    // trustworthy again, exactly as for a release archive.
    let entry = PendingRuntimeDownload::new(
        "pr",
        backend,
        &build,
        Some(&format!("#{}", source.pull_request)),
        Some(&source.commit),
        &artifact.name,
        vec![PendingRuntimeFile {
            name: artifact.name.clone(),
            total: Some(artifact.bytes),
        }],
    );
    let pending_id = entry.id.clone();
    pending::remember(entry);
    let mut download_complete = false;
    let result = async {
        progress("resolving", 1.0, 1.0);
        progress("downloading", 0.0, artifact.bytes as f64);
        // A complete archive left by an interrupted import needs no network
        // at all; `import_bundle_with_digest` below re-checks the digest and
        // the embedded manifest, so the same hash answers "skip the fetch".
        if !already_verified {
            download_to_file_resumable(
                progress,
                "downloading",
                &artifact.url,
                &archive_path,
                &cancel,
                |_| {},
            )
            .await?;
        }
        download_complete = true;
        import_bundle_with_digest(
            &archive_path,
            Some(&artifact.sha256),
            Some(backend),
            Some(source),
            progress,
            cancel,
        )
        .await
    }
    .await;
    let has_partial_bytes = if result.is_ok() {
        false
    } else {
        let download_root = download_root.clone();
        let backend = backend.to_owned();
        let build = build.clone();
        let name = artifact.name.clone();
        tokio::task::spawn_blocking(move || {
            pending::has_partial_bytes(&download_root, &backend, &build, &[name])
        })
        .await
        .unwrap_or(false)
    };
    // Cancel and transient transfer failures with staged bytes leave the
    // partial archive and sidecar entry for the next attempt; post-download
    // packaging/preflight failures, 0 B failures, and integrity errors drop
    // the entry and its bytes.
    let keep_pending = match &result {
        Ok(_) => false,
        Err(error) => {
            has_partial_bytes
                && ((!download_complete && interrupted_archive_is_resumable(error))
                    || (download_complete && error.kind == crate::error::ErrorKind::Cancelled))
        }
    };
    if !keep_pending {
        let _ = tokio::task::spawn_blocking({
            let path = archive_path.clone();
            move || fs::remove_file(&path)
        })
        .await;
        pending::forget(&pending_id);
    }
    map_runtime_install_error(result)
}

/// Whether a leftover partial archive is already exactly the bytes this
/// install needs. This covers a complete archive left behind when a cancel
/// or an app quit interrupted extraction or import: hashing a few hundred MB
/// is far cheaper than fetching the same bytes again, and the published
/// digest is what makes the leftover trustworthy either way. Any read or
/// hash failure simply means "download it"; the transfer or the digest check
/// after it reports the real problem.
async fn partial_matches_digest(
    path: &Path,
    expected: &str,
    cancel: &Arc<AtomicBool>,
) -> bool {
    if !tokio::fs::symlink_metadata(path)
        .await
        .is_ok_and(|metadata| metadata.is_file())
    {
        return false;
    }
    let hash_path = path.to_path_buf();
    let expected = expected.to_owned();
    let cancel = Arc::clone(cancel);
    tokio::task::spawn_blocking(move || {
        use sha2::{Digest, Sha256};
        use std::io::Read;

        let mut file = fs::File::open(&hash_path).ok()?;
        let mut hasher = Sha256::new();
        let mut buffer = [0_u8; 64 * 1024];
        loop {
            if cancel.load(Ordering::Relaxed) {
                return None;
            }
            let read = file.read(&mut buffer).ok()?;
            if read == 0 {
                break;
            }
            hasher.update(&buffer[..read]);
        }
        Some(format!("{:x}", hasher.finalize()) == expected)
    })
    .await
    .ok()
    .flatten()
    .unwrap_or(false)
}

/// Fetch one release archive to its deterministic partial path, first
/// reusing bytes an interrupted attempt already left there, and verify the
/// completed file against its published digest.
///
/// Downloading and verification are one step because leftover bytes can
/// only become trustworthy through that digest: the transfer resumes byte-
/// wise with an HTTP range, and the whole file is hashed at the end exactly
/// as a fresh one would be. On mismatch the caller's cleanup deletes the
/// archive - bytes that failed the digest cannot be resumed into anything.
pub(super) async fn fetch_verified_archive(
    progress: ProgressSink<'_>,
    phase: &str,
    plan: &ArchivePlan,
    path: &Path,
    cancel: &Arc<AtomicBool>,
    note_total: impl Fn(u64) + Send + Sync,
) -> Result<(), AppError> {
    if partial_matches_digest(path, &plan.digest, cancel).await {
        return Ok(());
    }
    download_to_file_resumable(progress, phase, &plan.url, path, cancel, note_total).await?;
    let hash_path = path.to_path_buf();
    let expected = plan.digest.clone();
    let actual = tokio::task::spawn_blocking(move || sha256_file(&hash_path))
        .await
        .map_err(|error| format!("runtime hash task failed: {error}"))??;
    if actual != expected {
        return Err(AppError::validation(format!(
            "{} digest mismatch: expected {expected}, got {actual}",
            plan.name
        )));
    }
    Ok(())
}

/// Whether an interrupted install's archive bytes can be continued later.
///
/// Cancellation and transient transport/environment failures leave a partial
/// archive exactly where a byte-level resume can pick it up, so both it and
/// the sidecar entry survive. `Validation`/`NotFound` failures mean this
/// archive - these bytes, or this plan - is wrong, so nothing is carried
/// into the next attempt; `io` failures classify as
/// `Internal` (`AppError::io_kind`) and stay with the resumable group.
fn interrupted_archive_is_resumable(error: &AppError) -> bool {
    matches!(
        error.kind,
        crate::error::ErrorKind::Cancelled
            | crate::error::ErrorKind::Unavailable
            | crate::error::ErrorKind::Timeout
            | crate::error::ErrorKind::Internal
    )
}

pub(super) fn should_keep_pending_runtime_download(
    error: &AppError,
    transfer_complete: bool,
    has_partial_bytes: bool,
) -> bool {
    !transfer_complete && has_partial_bytes && interrupted_archive_is_resumable(error)
}

/// Refuse a build whose head no longer matches what the user was shown.
///
/// The preview the user confirmed named one commit. Between that dialog and
/// this call the branch can be force-pushed, or a new commit pushed onto it -
/// which is exactly how an approved-looking PR turns into unreviewed code. The
/// confirmation is therefore for a *commit*, not for a PR number, and this is
/// where that is enforced. The frontend cannot skip it: the check runs here,
/// on data re-fetched from GitHub, not on anything the caller supplied.
pub(super) fn confirm_pull_request_head(
    confirmed: &str,
    resolved: &RuntimeSource,
) -> Result<(), AppError> {
    let confirmed = confirmed.trim().to_ascii_lowercase();
    validate_commit_sha(&confirmed).map_err(|_| {
        AppError::validation("this build was not confirmed against a head commit; review the pull request details and confirm again")
    })?;
    if confirmed != resolved.commit {
        return Err(AppError::validation(format!(
            "pull request #{} moved after you confirmed it: you approved commit {}, but its head is now {}. Review the new changes and confirm again before building them.",
            resolved.pull_request, confirmed, resolved.commit
        )));
    }
    Ok(())
}

pub(super) fn map_runtime_install_error<T>(result: Result<T, AppError>) -> Result<T, AppError> {
    result.map_err(|error| {
        disk_full_error("runtime installation", error)
    })
}

pub async fn install_pr_with(
    progress: ProgressSink<'_>,
    backend: &str,
    source: &str,
    confirmed_commit: &str,
    cancel: Arc<AtomicBool>,
) -> Result<InstalledRuntime, AppError> {
    if cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled("runtime install cancelled"));
    }
    let mut origin = resolve_pull_request(source).await?.source;
    // Re-fetched from GitHub a moment ago, then matched against what the user
    // actually approved. Everything after this point is pinned to that commit.
    confirm_pull_request_head(confirmed_commit, &origin)?;
    let build = format!("pr{}", origin.pull_request);
    validate_runtime_identifiers(backend, &build)?;
    // Prefer a repository-produced artifact for this exact PR/backend when it
    // exists. This is the path used on normal end-user PCs: no CMake,
    // compiler, SDK, or source checkout is needed. The embedded manifest is
    // still checked against the freshly resolved commit before activation.
    let artifact_lookup_error = match find_pull_request_artifact(&origin, backend).await {
        Ok(Some(artifact)) => {
            return install_pr_artifact_with(progress, backend, &origin, artifact, cancel).await;
        }
        Ok(None) => None,
        Err(error) => Some(error),
    };
    // No artifact is available, so this is the developer/source-build path.
    // Refuse a missing local toolchain before downloading a multi-hundred-MB
    // source archive.
    let cmake = source_build_preflight(backend).await.map_err(|build_error| {
        let message = if let Some(artifact_error) = artifact_lookup_error {
            format!(
                "prebuilt PR artifact lookup failed: {artifact_error}; local source build is unavailable: {build_error}"
            )
        } else {
            format!(
                "no compatible prebuilt PR artifact is published for this PC, and local source build is unavailable: {build_error}"
            )
        };
        AppError::new(build_error.kind, message)
    })?;

    // Short on purpose: nested Windows build paths still encounter MAX_PATH.
    let nonce = short_nonce();
    let root = runtimes_root();
    let download_root = crate::home::aiolm_home().join("downloads");
    let workspace = download_root.join(format!(".{nonce}-{build}-{backend}"));
    let required_bytes = required_build_bytes(backend);
    let (root, workspace) = tokio::task::spawn_blocking(move || {
        fs::create_dir_all(&root).map_err(|error| AppError::from_io(&error))?;
        fs::create_dir_all(&download_root).map_err(|error| AppError::from_io(&error))?;
        // Check before downloading, and account for a shared or separate runtime volume:
        // activation needs space for the staged runtime and outgoing backup.
        for (path, bytes) in volume_requirements(
            (&download_root, required_bytes),
            (&root, INSTALLED_RUNTIME_BYTES),
            same_volume(&download_root, &root),
        ) {
            if bytes == 0 {
                continue;
            }
            ensure_free_space("PR source build", path, bytes)?;
        }
        fs::create_dir(&workspace).map_err(|error| AppError::from_io(&error))?;
        Ok::<_, AppError>((root, workspace))
    })
    .await
    .map_err(|error| format!("runtime workspace task failed: {error}"))??;
    let archive_path = workspace.join("source.zip");
    let source_extract = workspace.join("source");
    let build_root = workspace.join("build");
    let staging = root.join(format!(".{build}-{backend}.staging-{nonce}"));
    let mut cleanup = InstallCleanup::new(archive_path.clone(), staging.clone());
    cleanup.track_directory(workspace.clone());

    let result = async {
        let archive_url = source_archive_url(&origin)?;
        progress("resolving", 1.0, 1.0);
        progress("downloading source", 0.0, 0.0);
        download_to_file(
            progress,
            "downloading source",
            &archive_url,
            &archive_path,
            &cancel,
        )
        .await?;
        let hash_path = archive_path.clone();
        // GitHub publishes no digest for a source archive, so this hash is
        // computed here from the bytes we received. It records what was built;
        // it cannot confirm that those bytes were the right ones. The real
        // check is the commit id carried by the extracted tree, below.
        origin.archive_sha256 = tokio::task::spawn_blocking(move || sha256_file(&hash_path))
            .await
            .map_err(|error| format!("runtime source hash task failed: {error}"))??;
        progress("recorded source digest", 1.0, 1.0);

        if cancel.load(Ordering::Acquire) {
            return Err(AppError::cancelled("runtime install cancelled"));
        }
        progress("extracting source", 0.0, 0.0);
        let extract_archive = archive_path.clone();
        let extract_destination = source_extract.clone();
        let extract_cancel = cancel.clone();
        tokio::task::spawn_blocking(move || {
            extract(&extract_archive, &extract_destination, &extract_cancel)
        })
        .await
        .map_err(|error| format!("runtime source extraction task failed: {error}"))??;
        let extracted_root = source_extract.clone();
        let source_root = tokio::task::spawn_blocking(move || find_source_root(&extracted_root))
            .await
            .map_err(|error| format!("runtime source inspection task failed: {error}"))??;
        // The one genuine integrity check available here: GitHub names a
        // source archive's top-level directory after the ref it was asked for,
        // and we asked by commit id. A tree that carries a different commit is
        // not the one the user approved, so it is refused rather than built.
        origin.commit_check = match archive_commit_check(&source_root, &origin.commit) {
            ArchiveCommitCheck::Matches => COMMIT_CHECK_MATCHED.to_string(),
            ArchiveCommitCheck::Unknown => {
                return Err(AppError::validation(format!(
                    "{COMMIT_CHECK_UNKNOWN}: the downloaded source does not expose a recognised commit directory, so aiolm refused to build it. Retry the pull request or inspect the archive manually; no runtime was activated."
                )));
            }
            ArchiveCommitCheck::Mismatch(found) => {
                return Err(AppError::validation(format!(
                    "the downloaded source is not the commit you confirmed: the archive contains {found}, not {}. The download was not used.",
                    origin.commit
                )));
            }
        };

        // Only asked for a CUDA build, and only after the source is on disk,
        // so a machine with no NVIDIA driver never pays for the probe.
        let architectures = if backend == "cuda" {
            cuda_architectures(
                crate::branding::env_var(CUDA_ARCHITECTURES_OVERRIDE).ok().as_deref(),
                &detected_cuda_capabilities().await,
            )
        } else {
            String::new()
        };
        let mut configure_args =
            source_build_configure_args(backend, &source_root, &build_root, &architectures)?;
        configure_args.push(reviewed_commit_define(&origin.commit)?);
        progress("configuring", 0.0, 0.0);
        run_cmake_command(
            &cmake,
            backend,
            progress,
            "configuring",
            &configure_args,
            &workspace,
            &cancel,
        )
        .await?;

        let build_args = source_build_args(&build_root);
        progress("building", 0.0, 0.0);
        run_cmake_command(
            &cmake,
            backend,
            progress,
            "building",
            &build_args,
            &workspace,
            &cancel,
        )
        .await?;

        if cancel.load(Ordering::Acquire) {
            return Err(AppError::cancelled("runtime install cancelled"));
        }
        progress("packaging", 0.0, 0.0);
        let build_root_for_find = build_root.clone();
        let binary_root =
            tokio::task::spawn_blocking(move || find_built_runtime_dir(&build_root_for_find))
                .await
                .map_err(|error| format!("runtime output inspection task failed: {error}"))??;
        let copy_source = binary_root.clone();
        let copy_destination = staging.clone();
        let copy_cancel = cancel.clone();
        let copy_backend = backend.to_string();
        tokio::task::spawn_blocking(move || {
            copy_runtime_tree(&copy_source, &copy_destination, &copy_cancel)?;
            copy_backend_runtime_dependencies_with_context(
                &copy_backend,
                &copy_destination,
                &copy_cancel,
                DependencyPackagingContext::PullRequest,
            )?;
            copy_msvc_runtime_dependencies(&copy_destination, &copy_cancel)?;
            verify_runtime_files(&copy_destination)
        })
        .await
        .map_err(|error| format!("runtime packaging task failed: {error}"))??;

        let size_staging = staging.clone();
        let size_mb = tokio::task::spawn_blocking(move || dir_size(&size_staging))
            .await
            .map_err(|error| format!("runtime size task failed: {error}"))?;
        let version = preflight_staged_runtime(&staging, backend, progress, &cancel).await?;
        if let Some(version) = version.as_ref() {
            reported_commit_matches_source(version, &origin.commit)?;
        }
        if cancel.load(Ordering::Acquire) {
            return Err(AppError::cancelled("runtime install cancelled"));
        }
        let destination = runtime_dir(backend, &build)?;
        let replace_staging = staging.clone();
        let manifest_version = version.clone();
        let manifest_source = origin.clone();
        let replaced = tokio::task::spawn_blocking(move || {
            if let Some(version) = manifest_version.as_ref() {
                write_version_manifest(&replace_staging, version);
            }
            // Provenance must be recorded before the staged bytes activate.
            write_source_manifest(&replace_staging, &manifest_source)?;
            // Read before the swap, while the outgoing manifest still exists.
            let replaced = runtime_replacement(
                read_source_manifest(&destination).as_ref(),
                &manifest_source,
            );
            replace_runtime(&replace_staging, &destination)?;
            Ok::<_, AppError>(replaced)
        })
        .await
        .map_err(|error| format!("runtime activation task failed: {error}"))??;
        progress("installed", 1.0, 1.0);
        let dest = runtime_dir(backend, &build)?;
        let installed = InstalledRuntime {
            build: build.clone(),
            backend: backend.into(),
            dir: dest.to_string_lossy().into_owned(),
            size_mb,
            version,
            source: Some(origin.clone()),
            replaced,
        };
        cleanup.commit();
        Ok(installed)
    }
    .await;
    // A PR build leaves the largest mess in the app: the extracted source and
    // the CMake build tree together run to several GB. Awaiting the blocking
    // handoff keeps the removal off the runtime and off the next install.
    progress("cleaning up", 0.0, 0.0);
    cleanup.finish().await;
    map_runtime_install_error(result)
}

/// A runtime requires llama-server. Optional tools such as llama-bench may be
/// absent; when an archive includes them, its manifest/hash checks still cover
/// those files like every other entry.
pub(super) fn verify_runtime_files(staging: &Path) -> Result<(), AppError> {
    if !staging.join(server_executable_name()).is_file() {
        return Err(AppError::not_found(format!(
            "runtime archive is missing {}",
            server_executable_name()
        )));
    }
    Ok(())
}

pub(super) async fn preflight_staged_runtime(
    staging: &Path,
    backend: &str,
    progress: ProgressSink<'_>,
    cancel: &Arc<AtomicBool>,
) -> Result<Option<RuntimeVersion>, AppError> {
    // Only llama-server gates activation. The optional llama-bench helper is
    // probed later as a diagnostic and never blocks an otherwise valid runtime.
    let checks: [(&str, &[&str], &str); 3] = [
        (
            server_executable_name(),
            &["--version"],
            "llama-server --version",
        ),
        (server_executable_name(), &["--help"], "llama-server --help"),
        (
            server_executable_name(),
            &["--list-devices"],
            "llama-server --list-devices",
        ),
    ];
    let total = checks.len() as f64;
    let mut version = None;
    // Do not let a build host's CUDA/ROCm/Vulkan SDK or PATH hide a missing
    // sidecar. This makes the preflight answer the question that matters:
    // would the activated runtime work on a fresh PC with only its host GPU
    // driver installed?
    let environment = staged_runtime_environment(staging);
    for (index, (name, args, label)) in checks.into_iter().enumerate() {
        if cancel.load(Ordering::Acquire) {
            return Err(AppError::cancelled("runtime install cancelled"));
        }
        progress("preflight", index as f64, total);
        let executable = staging.join(name);
        let result = run_probe_with_cancel_and_environment(
            &executable,
            args,
            STAGED_PREFLIGHT_TIMEOUT,
            Some(cancel),
            &environment,
        )
        .await;
        if !result.success {
            let diagnostic = result
                .diagnostic
                .unwrap_or_else(|| "probe returned a non-success status".into());
            return Err(AppError::new(
                diagnostic.kind,
                format!("staged runtime preflight failed for {label}: {diagnostic}"),
            ));
        }
        let no_devices = if matches!(backend, "cuda" | "rocm" | "vulkan" | "sycl" | "metal") {
            crate::gpu::select_all_runtime_devices(backend, &probe_devices(&result.text)).is_empty()
        } else {
            result
                .text
                .lines()
                .map(str::trim)
                .all(|line| line.is_empty() || line == "Available devices:" || line == "(none)")
        };
        if backend != "cpu" && args == ["--list-devices"] && no_devices {
            return Err(AppError::unavailable(format!(
                "staged runtime preflight failed for {label}: runtime reported no accelerator devices"
            )));
        }
        if args == ["--version"] {
            version = parse_runtime_version(&result.text);
        }
    }
    progress("preflight", total, total);
    Ok(version)
}

pub(super) fn replace_runtime(staging: &Path, destination: &Path) -> Result<(), AppError> {
    replace_runtime_with(staging, destination, remove_tree_bounded)
}

pub(super) fn replace_runtime_with<F>(
    staging: &Path,
    destination: &Path,
    cleanup_backup: F,
) -> Result<(), AppError>
where
    F: FnOnce(&Path) -> Result<(), String>,
{
    let parent = destination
        .parent()
        .ok_or_else(|| "runtime destination has no parent".to_string())?;
    fs::create_dir_all(parent).map_err(|error| AppError::from_io(&error))?;
    let backup = parent.join(format!(
        ".{}.backup-{}",
        destination
            .file_name()
            .unwrap_or_default()
            .to_string_lossy(),
        Uuid::new_v4().simple()
    ));
    let had_old = destination.exists();
    if had_old {
        fs::rename(destination, &backup)
            .map_err(|error| AppError::io("failed to stage old runtime", &error))?;
    }
    if let Err(error) = fs::rename(staging, destination) {
        if had_old {
            if let Err(rollback) = fs::rename(&backup, destination) {
                return Err(AppError::new(
                    AppError::io_kind(&error),
                    format!(
                        "failed to activate runtime: {error}; rollback also failed: {rollback}"
                    ),
                ));
            }
        }
        return Err(AppError::io("failed to activate runtime", &error));
    }
    if had_old {
        let _ = cleanup_backup(&backup);
    }
    invalidate_probe_cache_for_dir(destination);
    Ok(())
}

pub(super) fn extract(path: &Path, dest: &Path, cancel: &Arc<AtomicBool>) -> Result<(), AppError> {
    archive::extract(path, dest, cancel)
}
