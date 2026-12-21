//! Hugging Face model discovery and download IPC.
//! Failures preserve source error kinds, including cancellation through transfers.
use crate::{config, discover, download_jobs, error::AppError, state::AppState};
use std::path::Path;
use std::sync::atomic::Ordering;
use tauri::State;

/// Resolve empty library directory inputs against saved configuration before
/// computing target paths for concurrent download isolation.
fn resolve_models_dir(models_dir: String) -> Result<String, AppError> {
    if models_dir.trim().is_empty() {
        Ok(config::load_result()?.models_dir)
    } else {
        Ok(models_dir)
    }
}

fn normalize_transfer_id(download_id: Option<String>) -> String {
    download_id
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string())
}

/// Start one tracked transfer for a new model. Downloads need no session
/// gate: they stage bytes outside final paths and never replace existing
/// files, so they run beside loaded models.
fn begin_download(
    state: &AppState,
    download_id: Option<String>,
    targets: Vec<String>,
) -> Result<(String, download_jobs::DownloadLease), AppError> {
    if state.exiting.load(Ordering::Acquire) {
        return Err(AppError::busy("application is exiting"));
    }
    let id = normalize_transfer_id(download_id);
    let lease = state.download_jobs.begin(&id, targets)?;
    Ok((id, lease))
}

struct UpdateLease {
    lease: download_jobs::DownloadLease,
}

impl UpdateLease {
    fn cancel_flag(&self) -> std::sync::Arc<std::sync::atomic::AtomicBool> {
        self.lease.cancel_flag()
    }
}

/// Register one model update lease without holding `state.operation` across
/// the transfer. The gate is held only long enough to keep a benchmark from
/// starting between the checks below; model loads do not hold it. The lease is
/// registered before sessions and accepted loads are checked, while loads
/// register first and check for update leases after, so of an update and a
/// load of the same files that overlap, at least one refuses.
fn begin_update(
    state: &AppState,
    path: &str,
    download_id: Option<String>,
    targets: Vec<String>,
    include_companions: bool,
) -> Result<(String, UpdateLease), AppError> {
    let _operation = state
        .operation
        .try_lock()
        .map_err(|_| AppError::busy("wait for the benchmark to finish before updating a model"))?;
    if state.exiting.load(Ordering::Acquire) {
        return Err(AppError::busy("application is exiting"));
    }
    let local = Path::new(path.trim());
    let mut files = vec![local.to_path_buf()];
    if !local.is_dir() {
        if let (Some(parent), Some(name)) = (
            local.parent(),
            local.file_name().and_then(|value| value.to_str()),
        ) {
            if let Some(shards) = discover::shard_group(name) {
                for shard in shards {
                    let sibling = parent.join(shard);
                    if !files.contains(&sibling) {
                        files.push(sibling);
                    }
                }
            }
        }
    }
    let id = normalize_transfer_id(download_id);
    let lease = state.download_jobs.begin_update(&id, targets)?;
    // Refusing drops the lease again.
    if super::models::model_in_use_by(state, local, &files, include_companions)?.is_some() {
        return Err(AppError::busy(
            "stop sessions using this model before updating it",
        ));
    }
    Ok((id, UpdateLease { lease }))
}

#[tauri::command]
pub(crate) async fn hf_installed_snapshots(
    repo_id: String,
    models_dir: String,
) -> Result<Vec<crate::providers::artifacts::ModelArtifact>, AppError> {
    tokio::task::spawn_blocking(move || {
        let root = if models_dir.trim().is_empty() {
            config::load_result()?.models_dir
        } else {
            models_dir
        };
        discover::installed_snapshots(&root, &repo_id)
    })
    .await
    .map_err(AppError::from)?
}

#[tauri::command]
pub(crate) async fn hf_download_snapshot(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    repo_id: String,
    models_dir: String,
    file_path: Option<String>,
    revision: Option<String>,
    download_id: Option<String>,
) -> Result<crate::providers::artifacts::ModelArtifact, AppError> {
    let root = resolve_models_dir(models_dir)?;
    let targets = download_jobs::snapshot_target_keys(&repo_id, &root, file_path.as_deref())?;
    let (id, lease) = begin_download(&state, download_id, targets)?;
    discover::download_snapshot(
        app,
        &id,
        &repo_id,
        &root,
        file_path.as_deref(),
        revision.as_deref(),
        &lease.cancel_flag(),
    )
    .await
}

#[tauri::command]
pub(crate) async fn hf_check_model_updates(
    paths: Vec<String>,
    models_dir: String,
) -> Result<Vec<discover::ModelUpdateStatus>, AppError> {
    let root = if models_dir.trim().is_empty() {
        config::load_result()?.models_dir
    } else {
        models_dir
    };
    // A read-only check must never reset or share an active transfer's cancel flag.
    let cancel = std::sync::atomic::AtomicBool::new(false);
    discover::check_model_updates(&paths, &root, &cancel).await
}

#[tauri::command]
pub(crate) async fn hf_update_model(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    path: String,
    models_dir: String,
    expected_revision: String,
    download_id: Option<String>,
) -> Result<discover::ModelUpdateResult, AppError> {
    let root = resolve_models_dir(models_dir)?;
    let include_companions = discover::gguf_update_uses_companions(Path::new(path.trim()));
    let targets = download_jobs::update_target_keys(&path, &root, include_companions)?;
    let (id, lease) = begin_update(&state, &path, download_id, targets, include_companions)?;
    discover::update_model(
        app,
        &id,
        &path,
        &root,
        &expected_revision,
        &lease.cancel_flag(),
    )
    .await
}

/// Open only validated Hugging Face repositories in the system browser.
#[tauri::command]
pub(crate) async fn hf_open_model_card(repo_id: String) -> Result<(), AppError> {
    discover::validate_repo_id(&repo_id)?;
    let url = format!("https://huggingface.co/{}", repo_id.trim());
    tokio::task::spawn_blocking(move || open::that(url))
        .await
        .map_err(|_| AppError::internal("The model card could not be opened."))?
        .map_err(|error| {
            AppError::unavailable(format!("The model card could not be opened: {error}"))
        })
}

/// Discover's listing. `query` may be empty — the panel opens on the catalog
/// before anything is typed — and `sort` picks the order the API ranks it in.
/// Without a `format` the listing covers every model repository.
#[tauri::command]
pub(crate) async fn hf_search_models(
    query: String,
    limit: u32,
    sort: Option<String>,
    format: Option<String>,
) -> Result<Vec<discover::HfModel>, AppError> {
    discover::search_format(
        &query,
        limit,
        sort.as_deref().unwrap_or(discover::DEFAULT_SORT),
        format.as_deref().unwrap_or(discover::DEFAULT_SEARCH_FORMAT),
    )
    .await
}

/// Which repository files this machine already holds, so Discover can mark
/// them installed instead of offering a download that would refuse to
/// overwrite. Resolving and checking local paths runs off the UI thread.
#[tauri::command]
pub(crate) async fn hf_installed_files(
    repo_id: String,
    files: Vec<String>,
    models_dir: String,
) -> Result<Vec<discover::InstalledHfFile>, AppError> {
    tokio::task::spawn_blocking(move || {
        let root = if models_dir.trim().is_empty() {
            config::load_result()?.models_dir
        } else {
            models_dir
        };
        discover::installed_files(&root, &repo_id, &files)
    })
    .await
    .map_err(AppError::from)?
}

/// One read of the selected repository's file tree: its GGUF files and whether
/// it has root safetensors weights a snapshot download could plan from.
#[tauri::command]
pub(crate) async fn hf_model_files(
    repo_id: String,
) -> Result<discover::HfRepositoryInspection, AppError> {
    discover::files(&repo_id).await
}

#[tauri::command]
pub(crate) async fn hf_token_status() -> Result<discover::HfTokenStatus, AppError> {
    tokio::task::spawn_blocking(discover::token_status)
        .await
        .map_err(AppError::from)?
}

#[tauri::command]
pub(crate) async fn hf_set_token(token: String) -> Result<discover::HfTokenStatus, AppError> {
    tokio::task::spawn_blocking(move || discover::set_token(&token))
        .await
        .map_err(AppError::from)?
}

#[tauri::command]
pub(crate) async fn hf_clear_token() -> Result<discover::HfTokenStatus, AppError> {
    tokio::task::spawn_blocking(discover::clear_token)
        .await
        .map_err(AppError::from)?
}

/// Asks Hugging Face whether the saved token is accepted. Only an explicit
/// user request reaches the network; saving the token does not.
#[tauri::command]
pub(crate) async fn hf_check_token() -> Result<discover::HfTokenCheck, AppError> {
    discover::check_token().await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn hf_download_model(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    repo_id: String,
    file_path: String,
    models_dir: String,
    include_companions: Option<bool>,
    revision: Option<String>,
    download_id: Option<String>,
) -> Result<discover::DownloadedModel, AppError> {
    let companions = include_companions.unwrap_or(false);
    let root = resolve_models_dir(models_dir)?;
    let targets = download_jobs::gguf_target_keys(&repo_id, &file_path, &root, companions)?;
    let (id, lease) = begin_download(&state, download_id, targets)?;
    discover::download(
        app,
        &id,
        &repo_id,
        &file_path,
        &root,
        lease.cancel_flag(),
        companions,
        revision.as_deref(),
    )
    .await
}

#[tauri::command]
pub(crate) fn hf_cancel_download(state: State<'_, AppState>, download_id: Option<String>) {
    state.download_jobs.cancel(download_id.as_deref());
}

/// Downloads that stopped before finishing (excluding transfers currently in
/// progress), with the bytes already on disk.
#[tauri::command]
pub(crate) async fn hf_pending_downloads(
    state: State<'_, AppState>,
) -> Result<Vec<discover::PendingDownload>, AppError> {
    let entries = tokio::task::spawn_blocking(discover::pending_downloads)
        .await
        .map_err(AppError::from)?;
    Ok(entries
        .into_iter()
        .filter(|entry| !state.download_jobs.is_pending_active(entry))
        .collect())
}

/// Forget an interrupted download and delete its staged bytes. Refused when an
/// active download transfers to the same target files.
#[tauri::command]
pub(crate) async fn hf_discard_download(
    state: State<'_, AppState>,
    id: String,
) -> Result<(), AppError> {
    let lookup_id = id.clone();
    let pending = tokio::task::spawn_blocking(move || discover::find_pending_download(&lookup_id))
        .await
        .map_err(AppError::from)?;
    let _discard_guard = if let Some(entry) = pending.as_ref() {
        Some(state.download_jobs.try_discard_pending(entry)?)
    } else {
        None
    };
    tokio::task::spawn_blocking(move || discover::discard_pending_download(&id))
        .await
        .map_err(AppError::from)?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_models_dir() -> String {
        std::env::temp_dir()
            .join(format!("aiolm-cmd-dl-{}", uuid::Uuid::new_v4()))
            .to_string_lossy()
            .into_owned()
    }

    #[test]
    fn concurrent_downloads_can_cancel_independently_while_duplicates_reject() {
        let state = AppState::default();
        let root = test_models_dir();
        let targets_a =
            download_jobs::gguf_target_keys("owner/alpha", "alpha.gguf", &root, false).unwrap();
        let targets_b =
            download_jobs::gguf_target_keys("owner/beta", "beta.gguf", &root, false).unwrap();

        let (id_a, lease_a) =
            begin_download(&state, Some("dl-a".into()), targets_a.clone()).unwrap();
        let (id_b, lease_b) = begin_download(&state, Some("dl-b".into()), targets_b).unwrap();
        assert_eq!(id_a, "dl-a");
        assert_eq!(id_b, "dl-b");

        assert_eq!(
            begin_download(&state, Some("dl-dup".into()), targets_a)
                .err()
                .expect("duplicate target download must be blocked")
                .kind,
            crate::error::ErrorKind::Busy,
        );

        state.download_jobs.cancel(Some("dl-a"));
        assert!(lease_a.cancel_flag().load(Ordering::Acquire));
        assert!(!lease_b.cancel_flag().load(Ordering::Acquire));

        drop(lease_a);
        drop(lease_b);
        // Transfers never claim the shared `operation` gate, so model
        // sessions stay manageable for the whole download.
        assert!(state.operation.try_lock().is_ok());
    }

    #[test]
    fn loaded_models_block_only_matching_updates_and_never_block_new_downloads() {
        let state = AppState::default();
        let root = test_models_dir();
        let alpha = std::path::Path::new(&root).join("hf/owner/alpha/alpha.gguf");
        let beta = std::path::Path::new(&root).join("hf/owner/beta/beta.gguf");
        std::fs::create_dir_all(alpha.parent().unwrap()).unwrap();
        std::fs::create_dir_all(beta.parent().unwrap()).unwrap();
        std::fs::write(&alpha, b"alpha").unwrap();
        std::fs::write(&beta, b"beta").unwrap();
        let alpha_path = alpha.to_string_lossy().into_owned();
        let beta_path = beta.to_string_lossy().into_owned();

        {
            let mut server = state.server.lock().unwrap();
            server.lifecycle = crate::server::Lifecycle::Ready;
            server.model = beta_path.clone();
        }

        let alpha_targets = download_jobs::update_target_keys(&alpha_path, &root, false).unwrap();
        let (_id, unrelated_update) = begin_update(&state, &alpha_path, None, alpha_targets, false)
            .expect("a loaded unrelated model must not block updating another model");
        drop(unrelated_update);

        let beta_targets = download_jobs::update_target_keys(&beta_path, &root, false).unwrap();
        let error = begin_update(&state, &beta_path, None, beta_targets, false)
            .err()
            .expect("an update replacing loaded files must be blocked");
        assert_eq!(error.kind, crate::error::ErrorKind::Busy);

        let dl_targets =
            download_jobs::gguf_target_keys("owner/beta", "beta.gguf", &root, false).unwrap();
        let (_id, lease) = begin_download(&state, None, dl_targets)
            .expect("a loaded model must not block new downloads");
        drop(lease);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn named_and_pending_sessions_block_only_their_target_update_and_exit_blocks_transfers() {
        let state = AppState::default();
        let root = test_models_dir();
        let alpha = std::path::Path::new(&root).join("hf/owner/alpha/alpha.gguf");
        let beta = std::path::Path::new(&root).join("hf/owner/beta/beta.gguf");
        std::fs::create_dir_all(alpha.parent().unwrap()).unwrap();
        std::fs::create_dir_all(beta.parent().unwrap()).unwrap();
        std::fs::write(&alpha, b"alpha").unwrap();
        std::fs::write(&beta, b"beta").unwrap();
        let alpha_path = alpha.to_string_lossy().into_owned();
        let beta_path = beta.to_string_lossy().into_owned();
        let alpha_upd = download_jobs::update_target_keys(&alpha_path, &root, false).unwrap();
        let beta_upd = download_jobs::update_target_keys(&beta_path, &root, false).unwrap();
        let alpha_dl =
            download_jobs::gguf_target_keys("owner/alpha", "alpha.gguf", &root, false).unwrap();

        let named = state
            .sessions
            .get_or_create("synthetic-session", "Synthetic session")
            .unwrap();
        {
            let mut server = named.state.lock().unwrap();
            server.lifecycle = crate::server::Lifecycle::Ready;
            server.model = alpha_path.clone();
        }
        let error = begin_update(&state, &alpha_path, None, alpha_upd.clone(), false)
            .err()
            .expect("an update must wait for the named session using it");
        assert_eq!(error.kind, crate::error::ErrorKind::Busy);
        let (_id, beta_lease) = begin_update(&state, &beta_path, None, beta_upd.clone(), false)
            .expect("a named session on alpha must allow updating beta");
        drop(beta_lease);

        let (_id, lease) = begin_download(&state, None, alpha_dl.clone())
            .expect("a named session must not block new downloads");
        drop(lease);

        named.state.lock().unwrap().lifecycle = crate::server::Lifecycle::Stopped;
        let pending = state
            .sessions
            .begin_pending_launch(
                "synthetic-session",
                crate::session::PendingLaunch::new(&alpha_path, None),
            )
            .unwrap();
        assert_eq!(
            begin_update(&state, &alpha_path, None, alpha_upd.clone(), false)
                .err()
                .expect("a pending launch on alpha must block updating alpha")
                .kind,
            crate::error::ErrorKind::Busy
        );
        let (_id, beta_lease) = begin_update(&state, &beta_path, None, beta_upd.clone(), false)
            .expect("a pending launch on alpha must allow updating beta");
        drop(beta_lease);
        drop(pending);

        state.exiting.store(true, Ordering::Release);
        assert_eq!(
            begin_download(&state, None, alpha_dl.clone())
                .err()
                .expect("download must be blocked")
                .kind,
            crate::error::ErrorKind::Busy,
        );
        assert_eq!(
            begin_update(&state, &alpha_path, None, alpha_upd, false)
                .err()
                .expect("update must be blocked on exit")
                .kind,
            crate::error::ErrorKind::Busy,
        );
        state.exiting.store(false, Ordering::Release);
        let (_id, download) = begin_download(&state, None, alpha_dl).unwrap();
        drop(download);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn runtime_changes_claim_the_free_gate_beside_a_download_but_reject_other_operations() {
        let state = AppState::default();
        let root = test_models_dir();
        let targets =
            download_jobs::gguf_target_keys("owner/alpha", "alpha.gguf", &root, false).unwrap();
        let (_id, download) = begin_download(&state, None, targets).unwrap();
        // The download never holds the gate, so a runtime change acquires it
        // normally while the transfer continues.
        let gate = super::super::runtimes::runtime_change_gate(&state)
            .expect("a runtime change must proceed beside a model download");
        assert!(gate.is_some());
        drop(gate);
        drop(download);

        // A benchmark run holding the gate rejects the change at once instead
        // of leaving it queued until the run ends.
        let operation = state.operation.lock().await;
        let error = super::super::runtimes::runtime_change_gate(&state).unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::Busy);
        drop(operation);
        assert!(super::super::runtimes::runtime_change_gate(&state)
            .unwrap()
            .is_some());
    }

    #[tokio::test]
    async fn updates_release_operation_gate_run_concurrently_and_protect_non_llama_companions() {
        let state = AppState::default();
        let root = test_models_dir();
        let alpha_q4 = std::path::Path::new(&root).join("hf/owner/alpha/Q4.gguf");
        let alpha_q8 = std::path::Path::new(&root).join("hf/owner/alpha/Q8.gguf");
        let beta = std::path::Path::new(&root).join("hf/owner/beta/beta.gguf");
        std::fs::create_dir_all(alpha_q4.parent().unwrap()).unwrap();
        std::fs::create_dir_all(beta.parent().unwrap()).unwrap();
        std::fs::write(&alpha_q4, b"q4").unwrap();
        std::fs::write(&alpha_q8, b"q8").unwrap();
        std::fs::write(&beta, b"beta").unwrap();

        let q4_path = alpha_q4.to_string_lossy().into_owned();
        let q8_path = alpha_q8.to_string_lossy().into_owned();
        let beta_path = beta.to_string_lossy().into_owned();
        let q4_targets = download_jobs::update_target_keys(&q4_path, &root, false).unwrap();
        let q8_targets = download_jobs::update_target_keys(&q8_path, &root, false).unwrap();
        let beta_targets = download_jobs::update_target_keys(&beta_path, &root, true).unwrap();

        // A benchmark holding `operation` still blocks starting an update.
        let operation = state.operation.lock().await;
        let blocked = begin_update(&state, &q4_path, None, q4_targets.clone(), false)
            .err()
            .expect("update must be rejected while a benchmark holds the gate");
        assert_eq!(blocked.kind, crate::error::ErrorKind::Busy);
        drop(operation);
        // A load of another model queues on `launches` and leaves updates free.
        let _loading = state.launches.lock().await;

        let (_id, upd_q4) = begin_update(
            &state,
            &q4_path,
            Some("upd-q4".into()),
            q4_targets.clone(),
            false,
        )
        .unwrap();
        // Once registered, the update does not hold `operation`, so concurrent updates,
        // runtime changes, and unrelated operations proceed normally.
        assert!(state.operation.try_lock().is_ok());
        assert!(super::super::runtimes::runtime_change_gate(&state).is_ok());

        let (_id2, upd_beta) = begin_update(
            &state,
            &beta_path,
            Some("upd-beta".into()),
            beta_targets,
            true,
        )
        .unwrap();
        let (_id3, upd_q8) =
            begin_update(&state, &q8_path, Some("upd-q8".into()), q8_targets, false).unwrap();

        // Same-file duplicate update is rejected.
        assert_eq!(
            begin_update(&state, &q4_path, Some("upd-dup".into()), q4_targets, false)
                .err()
                .expect("duplicate update must be rejected")
                .kind,
            crate::error::ErrorKind::Busy
        );

        // Same-folder companion update is rejected when another companion update runs in beta's folder.
        let beta_q8 = std::path::Path::new(&root)
            .join("hf/owner/beta/beta-q8.gguf")
            .to_string_lossy()
            .into_owned();
        let beta_q8_targets = download_jobs::update_target_keys(&beta_q8, &root, true).unwrap();
        assert_eq!(
            begin_update(&state, &beta_q8, None, beta_q8_targets, true)
                .err()
                .expect("concurrent companion update in same folder must conflict")
                .kind,
            crate::error::ErrorKind::Busy
        );

        drop((upd_q4, upd_beta, upd_q8));

        // Running llama.cpp session on Q4 allows a companion-owning update on Q8 in the same folder;
        // running non-llama.cpp session (vllm) on Q4 blocks a companion-owning update on Q8.
        let q8_comp_targets = download_jobs::update_target_keys(&q8_path, &root, true).unwrap();
        {
            let mut server = state.server.lock().unwrap();
            server.lifecycle = crate::server::Lifecycle::Ready;
            server.model = q4_path.clone();
            server.execution = Some(config::AppConfig {
                active_provider: "llama.cpp".into(),
                active_model: q4_path.clone(),
                ..Default::default()
            });
        }
        let (_id, llama_ok) = begin_update(&state, &q8_path, None, q8_comp_targets.clone(), true)
            .expect("llama.cpp sibling quantization must not block Q8 companion update");
        drop(llama_ok);

        {
            let mut server = state.server.lock().unwrap();
            server.execution = Some(config::AppConfig {
                active_provider: "vllm".into(),
                active_model: q4_path,
                ..Default::default()
            });
        }
        let vllm_blocked = begin_update(&state, &q8_path, None, q8_comp_targets, true)
            .err()
            .expect("non-llama sibling quantization must block companion-owning update");
        assert_eq!(vllm_blocked.kind, crate::error::ErrorKind::Busy);

        let _ = std::fs::remove_dir_all(&root);
    }
}
