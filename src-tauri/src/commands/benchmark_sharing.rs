//! Anonymous benchmark publishing IPC: owner keys, verification and recovery.
//!
//! Parameter envelopes follow existing Tauri conventions: camelCase JS input
//! maps to the snake_case arguments below, responses use snake_case JSON
//! keys. Failures reject with structured `{code,message,status?,retry_after?}`
//! objects using only the shared spec codes. Owner secrets and upload
//! permits never cross this boundary: the vault, the recovery strings and
//! the permit store stay in native code.
//!
//! Every command that reaches the vault, the network, the clipboard or the
//! browser snapshots the sharing generation first and re-checks it before
//! each subsequent side effect, so work overlapping a user cancel or a
//! measurement start is abandoned instead of completed.

use crate::benchmark::sharing::{
    config,
    errors::{self, SharingError},
    guard, permits, public_body,
    recovery::{self, OWNER_SECRET_LEN},
    registry, transport,
    vault::{self, Vault},
};
use crate::state::AppState;
use serde::Serialize;
use std::future::Future;
use std::path::PathBuf;
use tauri::State;

use futures_util::future::{AbortHandle, Abortable};

fn benchmarks_root() -> Result<PathBuf, SharingError> {
    crate::benchmark::data_root().map_err(|_| {
        SharingError::vault_unavailable_msg("The local benchmark storage is unavailable.")
    })
}

/// Configured service origin, failing closed with a structured error.
fn service_origin() -> Result<(reqwest::Url, String), SharingError> {
    let base = config::service_base_url().ok_or_else(SharingError::configuration_missing)?;
    let origin = config::origin_of(&base);
    Ok((base, origin))
}

fn valid_submission_id(submission_id: &str) -> Result<(), SharingError> {
    recovery::validate_submission_id(submission_id).map_err(|_| {
        SharingError::binding_conflict_msg("The submission id is not a valid identifier.")
    })
}

/// Generation snapshot: global epoch plus per-submission generation.
#[derive(Clone, Copy)]
struct LiveGuard {
    epoch: u64,
    generation: u64,
}

fn snapshot_live(submission_id: &str) -> LiveGuard {
    LiveGuard {
        epoch: permits::epoch(),
        generation: permits::generation(submission_id),
    }
}

/// Re-check before every subsequent side effect. A bumped generation means
/// user cancel; a bumped epoch or active measurement means benchmark work
/// started. Stale completions must not start new work.
fn ensure_generation_live(submission_id: &str, live: &LiveGuard) -> Result<(), SharingError> {
    if permits::epoch() != live.epoch || permits::generation(submission_id) != live.generation {
        permits::clear_permit(submission_id);
        return Err(SharingError::cancelled());
    }
    Ok(())
}

fn ensure_epoch_live(epoch: u64) -> Result<(), SharingError> {
    if permits::epoch() != epoch {
        return Err(SharingError::measurement_active());
    }
    Ok(())
}

fn ensure_live(
    state: &AppState,
    submission_id: &str,
    live: &LiveGuard,
) -> Result<(), SharingError> {
    ensure_generation_live(submission_id, live)?;
    if guard::measurement_active(state) {
        permits::clear_permit(submission_id);
        return Err(SharingError::measurement_active());
    }
    Ok(())
}

/// Run an HTTP future under the submission's abort handle so user cancel or
/// measurement start drops the pending request instead of waiting out the
/// full timeout for a result that would then be discarded. Registration
/// checks the generation atomically: when already stale the future is never
/// polled, so no request reaches the wire after a cancel or measurement
/// start.
async fn abortable_request<T>(
    submission_id: &str,
    guard: &LiveGuard,
    future: impl Future<Output = Result<T, SharingError>>,
) -> Result<T, SharingError> {
    let (abort, registration) = AbortHandle::new_pair();
    let Some(token) =
        permits::track_request_if_live(submission_id, guard.epoch, guard.generation, abort)
    else {
        permits::clear_permit(submission_id);
        return Err(SharingError::cancelled());
    };
    let result = Abortable::new(future, registration).await;
    permits::untrack_request(submission_id, token);
    match result {
        Ok(outcome) => outcome,
        Err(_) => {
            permits::clear_permit(submission_id);
            Err(SharingError::cancelled())
        }
    }
}

fn join_error() -> SharingError {
    SharingError::vault_unavailable_msg("A local sharing task failed.")
}

/// Run one short privileged filesystem/vault operation off the async runtime.
/// The operation gate is added here rather than around a whole command so
/// dialogs and network requests remain cancellable and non-blocking to the
/// benchmark entry point.
async fn spawn_privileged_blocking<T, F>(state: &AppState, work: F) -> Result<T, SharingError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, SharingError> + Send + 'static,
{
    let gate = guard::try_privileged_operation(state)?;
    tokio::task::spawn_blocking(move || {
        let _gate = gate;
        work()
    })
    .await
    .map_err(|_| join_error())?
}

#[derive(Debug, Serialize)]
pub(crate) struct SharingConfiguration {
    pub base_url: Option<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct PrepareResponse {
    pub credential_ref: String,
    pub body_sha256: String,
    pub destination: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct BeginResponse {
    pub session_id: String,
    pub verification_url: String,
    pub expires_at: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct PollResponse {
    pub status: String,
    pub expires_at: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct SubmitResponse {
    pub status: u16,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after: Option<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct ImportResponse {
    pub submission_id: String,
    pub credential_ref: String,
    pub destination: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct OwnedListResponse {
    pub items: Vec<registry::OwnedItem>,
    pub next_cursor: Option<String>,
}

/// Service origin for the WebView to display; read natively, never from JS
/// env. Canonical root origin without trailing slash, or null when
/// unconfigured.
#[tauri::command]
pub(crate) async fn benchmark_sharing_configuration() -> Result<SharingConfiguration, SharingError>
{
    Ok(SharingConfiguration {
        base_url: config::service_base_url().map(|url| config::origin_of(&url)),
    })
}

#[derive(Debug, PartialEq, Eq)]
struct Prepared {
    credential_ref: String,
    body_sha256: String,
    destination: String,
}

/// Bounded structural probe: only a wrapper naming the requested UUID is valid.
/// Full public-schema validation stays server-side; native privacy checks reject
/// fields excluded from the public projection. Original bytes define the hash.
fn probe_body_submission(bytes: &[u8], submission_id: &str) -> Result<(), SharingError> {
    const NOT_A_REQUEST: &str = "The publication body is not a valid publication request.";
    const MISMATCH: &str = "The publication body does not match the requested submission.";
    let value =
        public_body::parse(bytes).map_err(|_| SharingError::binding_conflict_msg(NOT_A_REQUEST))?;
    let root = value
        .as_object()
        .ok_or_else(|| SharingError::binding_conflict_msg(NOT_A_REQUEST))?;
    let bound = root
        .get("benchmark")
        .and_then(|benchmark| benchmark.get("submission_id"))
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| SharingError::binding_conflict_msg(MISMATCH))?;
    if bound != submission_id {
        return Err(SharingError::binding_conflict_msg(MISMATCH));
    }
    public_body::validate(&value)?;
    Ok(())
}

/// Complete the binding once a record exists: adopt recovery-restored
/// placeholders or verify the frozen body, then prove vault ownership.
/// Callers hold the per-submission lock.
fn complete_bound(
    vault: &dyn Vault,
    benchmarks: &std::path::Path,
    submission_id: &str,
    body_sha256: &str,
    destination: &str,
) -> Result<Prepared, SharingError> {
    let binding = registry::read_binding(benchmarks, submission_id)?.ok_or_else(|| {
        SharingError::vault_unavailable_msg("The ownership registry is unavailable.")
    })?;
    if binding.body_sha256 == registry::UNKNOWN_BODY {
        // The owner key arrived via a recovery import; the first prepare
        // with the frozen body adopts the binding. The key can only exist
        // after a validated import or a completed intent, so adoption is safe.
        vault
            .get_secret(submission_id)
            .map_err(|error| errors::from_vault(&error))?;
        let adopted = registry::adopt_body_hash(benchmarks, submission_id, body_sha256)?;
        Ok(Prepared {
            credential_ref: adopted.credential_ref,
            body_sha256: body_sha256.into(),
            destination: destination.into(),
        })
    } else {
        if binding.body_sha256 != body_sha256 || binding.destination != destination {
            return Err(SharingError::binding_conflict_msg(
                "This submission is already bound to different data.",
            ));
        }
        vault
            .get_secret(submission_id)
            .map_err(|error| errors::from_vault(&error))?;
        Ok(Prepared {
            credential_ref: binding.credential_ref,
            body_sha256: body_sha256.into(),
            destination: destination.into(),
        })
    }
}

/// Ensure a record exists for a first-time submission, completing a staged
/// crash intent instead of minting a second key. Never replaces a lost key
/// for an already bound submission, and never adopts a foreign vault key:
/// a key without any intent must be re-imported explicitly. Callers hold the
/// per-submission lock across the vault read/generation/set and the commit.
fn ensure_record(
    vault: &dyn Vault,
    benchmarks: &std::path::Path,
    origin: &str,
    submission_id: &str,
    body_sha256: &str,
    destination: &str,
) -> Result<(), SharingError> {
    if registry::read_binding(benchmarks, submission_id)?.is_some() {
        return Ok(());
    }
    let pending = registry::read_pending(benchmarks, submission_id)?;
    match vault.get_secret(submission_id) {
        Ok(_) if pending.is_none() => Err(SharingError::binding_conflict_msg(
            "An owner key already exists without saved ownership.",
        )),
        Ok(_) => {
            // A staged intent plus its key: finish the interrupted commit
            // with the intent's own values, never a replacement key.
            let intent = pending.expect("pending intent observed");
            if intent.origin() != origin {
                return Err(SharingError::binding_conflict_msg(
                    "This submission is bound to a different service.",
                ));
            }
            registry::commit_pending(benchmarks, submission_id)?;
            Ok(())
        }
        Err(vault::VaultError::Missing) => {
            let intent = registry::Record::stage(
                submission_id,
                body_sha256,
                destination,
                origin,
                registry::now_ms()?,
            );
            registry::write_pending(benchmarks, &intent, submission_id)?;
            let secret = vault::random_owner_secret().map_err(|_| {
                SharingError::vault_unavailable_msg("The owner key could not be generated.")
            })?;
            if let Err(error) = vault.set_secret(submission_id, &secret) {
                // The intent survives: the next attempt completes the commit
                // with this same pending authority instead of orphaning a key.
                return Err(errors::from_vault(&error));
            }
            registry::commit_pending(benchmarks, submission_id)?;
            Ok(())
        }
        Err(other) => Err(errors::from_vault(&other)),
    }
}

/// Bind (or reaffirm) the owner key for one exact publication body.
/// Idempotent for the same binding; never mints a replacement key when a
/// binding already exists but its vault key is gone.
fn prepare_inner(
    vault: &dyn Vault,
    benchmarks: &std::path::Path,
    origin: &str,
    submission_id: &str,
    body: &str,
) -> Result<Prepared, SharingError> {
    valid_submission_id(submission_id)?;
    let bytes = transport::submission_bytes(body)?;
    probe_body_submission(bytes, submission_id)?;
    let body_sha256 = transport::body_sha256_hex(bytes);
    let destination = config::submit_endpoint_for_origin(origin);
    let _lock = registry::submission_lock(benchmarks, submission_id)?;
    ensure_record(
        vault,
        benchmarks,
        origin,
        submission_id,
        &body_sha256,
        &destination,
    )?;
    complete_bound(vault, benchmarks, submission_id, &body_sha256, &destination)
}

#[tauri::command]
pub(crate) async fn benchmark_sharing_prepare(
    state: State<'_, AppState>,
    submission_id: String,
    body: String,
) -> Result<PrepareResponse, SharingError> {
    guard::ensure_idle(&state).map_err(|_| SharingError::measurement_active())?;
    let live = snapshot_live(&submission_id);
    let (_, origin) = service_origin()?;
    let benchmarks = benchmarks_root()?;
    let prepared_submission = submission_id.clone();
    let prepared = spawn_privileged_blocking(&state, move || {
        ensure_generation_live(&submission_id, &live)?;
        prepare_inner(&vault::OsVault, &benchmarks, &origin, &submission_id, &body).map(
            |prepared| PrepareResponse {
                credential_ref: prepared.credential_ref,
                body_sha256: prepared.body_sha256,
                destination: prepared.destination,
            },
        )
    })
    .await?;
    ensure_live(&state, &prepared_submission, &live)?;
    Ok(prepared)
}

fn load_bound_secret(
    vault: &dyn Vault,
    benchmarks: &std::path::Path,
    origin: &str,
    submission_id: &str,
    body: Option<&str>,
) -> Result<([u8; OWNER_SECRET_LEN], registry::OwnerBinding), SharingError> {
    valid_submission_id(submission_id)?;
    let binding = registry::read_binding(benchmarks, submission_id)?.ok_or_else(|| {
        SharingError::binding_conflict_msg("This submission has no saved ownership.")
    })?;
    if binding.origin != origin {
        return Err(SharingError::binding_conflict_msg(
            "This submission is bound to a different service.",
        ));
    }
    if let Some(body) = body {
        let bytes = transport::submission_bytes(body)?;
        probe_body_submission(bytes, submission_id)?;
        if binding.body_sha256 == registry::UNKNOWN_BODY {
            return Err(SharingError::binding_conflict_msg(
                "This submission was restored from a backup.",
            ));
        }
        if transport::body_sha256_hex(bytes) != binding.body_sha256 {
            return Err(SharingError::binding_conflict_msg(
                "This submission is already bound to different data.",
            ));
        }
    }
    let secret = vault
        .get_secret(submission_id)
        .map_err(|error| errors::from_vault(&error))?;
    Ok((secret, binding))
}

fn open_browser(url: &str) -> Result<(), SharingError> {
    open::that(url)
        .map_err(|_| SharingError::vault_unavailable_msg("The system browser could not be opened."))
}

async fn open_browser_async(
    state: &AppState,
    submission_id: &str,
    live: &LiveGuard,
    url: String,
) -> Result<(), SharingError> {
    open_browser_async_with(state, submission_id, live, url, open_browser).await
}

async fn open_browser_async_with<F>(
    state: &AppState,
    submission_id: &str,
    live: &LiveGuard,
    url: String,
    opener: F,
) -> Result<(), SharingError>
where
    F: FnOnce(&str) -> Result<(), SharingError> + Send + 'static,
{
    let submission_id = submission_id.to_owned();
    let live = *live;
    spawn_privileged_blocking(state, move || {
        ensure_generation_live(&submission_id, &live)?;
        opener(&url)
    })
    .await
}

#[tauri::command]
pub(crate) async fn benchmark_sharing_begin_verification(
    state: State<'_, AppState>,
    submission_id: String,
) -> Result<BeginResponse, SharingError> {
    guard::ensure_idle(&state).map_err(|_| SharingError::measurement_active())?;
    let live = snapshot_live(&submission_id);
    let (base, origin) = service_origin()?;
    let benchmarks = benchmarks_root()?;
    let secret_submission = submission_id.clone();
    let (secret, binding) = spawn_privileged_blocking(&state, move || {
        ensure_generation_live(&secret_submission, &live)?;
        load_bound_secret(
            &vault::OsVault,
            &benchmarks,
            &origin,
            &secret_submission,
            None,
        )
    })
    .await?;
    if binding.body_sha256 == registry::UNKNOWN_BODY {
        return Err(SharingError::binding_conflict_msg(
            "This submission was restored from a backup.",
        ));
    }
    ensure_live(&state, &submission_id, &live)?;
    let client = transport::shared_client()?;
    let created = abortable_request(
        &submission_id,
        &live,
        transport::create_upload_session(
            &client,
            &base,
            &secret,
            &submission_id,
            &binding.body_sha256,
        ),
    )
    .await?;
    ensure_live(&state, &submission_id, &live)?;
    let response = BeginResponse {
        session_id: created.session_id.clone(),
        verification_url: created.verification_url.clone(),
        expires_at: created.expires_at,
    };
    // The challenge page completes the Turnstile check; only the exact
    // configured verification URL is ever opened.
    ensure_live(&state, &submission_id, &live)?;
    open_browser_async(
        &state,
        &submission_id,
        &live,
        created.verification_url.clone(),
    )
    .await?;
    Ok(response)
}

#[tauri::command]
pub(crate) async fn benchmark_sharing_poll_verification(
    state: State<'_, AppState>,
    submission_id: String,
    session_id: String,
) -> Result<PollResponse, SharingError> {
    guard::ensure_idle(&state).map_err(|_| SharingError::measurement_active())?;
    let live = snapshot_live(&submission_id);
    let (base, origin) = service_origin()?;
    let benchmarks = benchmarks_root()?;
    let secret_submission = submission_id.clone();
    let (secret, _) = spawn_privileged_blocking(&state, move || {
        ensure_generation_live(&secret_submission, &live)?;
        load_bound_secret(
            &vault::OsVault,
            &benchmarks,
            &origin,
            &secret_submission,
            None,
        )
    })
    .await?;
    ensure_live(&state, &submission_id, &live)?;
    let client = transport::shared_client()?;
    let outcome = abortable_request(
        &submission_id,
        &live,
        transport::poll_upload_session(&client, &base, &secret, &session_id),
    )
    .await?;
    ensure_live(&state, &submission_id, &live)?;
    if outcome.status == "expired" {
        permits::clear_permit(&submission_id);
    }
    if outcome.status == "verified" {
        if let Some(permit) = outcome.permit {
            permits::store_permit(&submission_id, &session_id, &permit);
        }
    }
    Ok(PollResponse {
        status: outcome.status,
        expires_at: outcome.expires_at,
    })
}

#[tauri::command]
pub(crate) async fn benchmark_sharing_submit(
    state: State<'_, AppState>,
    submission_id: String,
    body: String,
) -> Result<SubmitResponse, SharingError> {
    guard::ensure_idle(&state).map_err(|_| SharingError::measurement_active())?;
    let live = snapshot_live(&submission_id);
    let (base, origin) = service_origin()?;
    let benchmarks = benchmarks_root()?;
    let submission = submission_id.clone();
    let (secret, body) = spawn_privileged_blocking(&state, move || {
        ensure_generation_live(&submission, &live)?;
        let (secret, _) = load_bound_secret(
            &vault::OsVault,
            &benchmarks,
            &origin,
            &submission,
            Some(&body),
        )?;
        Ok((secret, body))
    })
    .await?;
    ensure_live(&state, &submission_id, &live)?;
    // Accepted replays may submit without a live permit; the server returns
    // the existing receipt. A missing permit is never an error here.
    let permit = permits::live_permit(&submission_id).map(|(permit, _)| permit);
    transport::submission_bytes(&body)?;
    let client = transport::shared_client()?;
    let outcome = abortable_request(
        &submission_id,
        &live,
        transport::submit_benchmark_run(
            &client,
            &base,
            &secret,
            permit.as_deref(),
            &submission_id,
            body.into_bytes(),
        ),
    )
    .await?;
    ensure_live(&state, &submission_id, &live)?;
    Ok(SubmitResponse {
        status: outcome.status,
        body: outcome.body,
        retry_after: outcome.retry_after,
    })
}

/// Cancel pending sharing work for one submission: abort its tracked
/// requests and forget its permit. Later attempts start clean and are never
/// blocked by this cancel. Works while a measurement is active.
#[tauri::command]
pub(crate) async fn benchmark_sharing_cancel(submission_id: String) -> Result<(), SharingError> {
    valid_submission_id(&submission_id)?;
    permits::cancel_submission(&submission_id);
    Ok(())
}

/// Paginated nonsecret ownership records without opening the OS vault,
/// independent of queue/history cache. Reads never mutate storage.
#[tauri::command]
pub(crate) async fn benchmark_sharing_owned_list(
    after: Option<String>,
    limit: Option<i64>,
) -> Result<OwnedListResponse, SharingError> {
    let limit = match limit {
        None => registry::DEFAULT_LIST_LIMIT,
        Some(value) => value.clamp(1, 100) as usize,
    };
    let benchmarks = benchmarks_root()?;
    let (items, next_cursor) = tokio::task::spawn_blocking(move || {
        registry::list_owned(&benchmarks, after.as_deref(), limit)
    })
    .await
    .map_err(|_| join_error())??;
    Ok(OwnedListResponse { items, next_cursor })
}

fn export_bytes(
    vault: &dyn Vault,
    benchmarks: &std::path::Path,
    origin: &str,
    submission_id: &str,
) -> Result<String, SharingError> {
    let (secret, _) = load_bound_secret(vault, benchmarks, origin, submission_id, None)?;
    Ok(recovery::encode_recovery(origin, submission_id, &secret))
}

fn write_recovery_file(path: &std::path::Path, contents: &str) -> Result<(), SharingError> {
    // Atomic temp-plus-rename write so a crash cannot leave a half-written
    // backup; restrictive permissions on unix (Windows relies on the
    // per-user profile directory ACL).
    crate::config::atomic_write(path, contents.as_bytes()).map_err(|_| {
        SharingError::vault_unavailable_msg("The recovery file could not be written.")
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn default_recovery_name(submission_id: &str) -> String {
    format!("aiolm-recovery-{submission_id}.txt")
}

#[tauri::command]
pub(crate) async fn benchmark_sharing_recovery_export(
    state: State<'_, AppState>,
    submission_id: String,
) -> Result<bool, SharingError> {
    guard::ensure_idle(&state).map_err(|_| SharingError::measurement_active())?;
    let live = snapshot_live(&submission_id);
    let (_, origin) = service_origin()?;
    let benchmarks = benchmarks_root()?;
    let export_submission = submission_id.clone();
    let contents = spawn_privileged_blocking(&state, move || {
        ensure_generation_live(&export_submission, &live)?;
        export_bytes(&vault::OsVault, &benchmarks, &origin, &export_submission)
    })
    .await?;
    ensure_live(&state, &submission_id, &live)?;
    let path = rfd::AsyncFileDialog::new()
        .set_file_name(default_recovery_name(&submission_id))
        .add_filter("Text", &["txt"])
        .save_file()
        .await
        .map(|handle| handle.path().to_path_buf());
    let Some(path) = path else { return Ok(false) };
    // The dialog may have outlived a cancel or measurement start: never
    // write a stale backup.
    ensure_live(&state, &submission_id, &live)?;
    spawn_privileged_blocking(&state, move || {
        ensure_generation_live(&submission_id, &live)?;
        write_recovery_file(&path, &contents)
    })
    .await?;
    Ok(true)
}

/// Validate and apply a recovery file at an explicit path (dialogs stay in
/// the command). Restores a lost vault key; never overwrites a different
/// existing credential. On a fresh device the binding is recorded with an
/// unknown body that the first prepare adopts; the vault key is authoritative.
/// Callers hold the per-submission lock across vault and record work.
fn import_path_inner(
    vault: &dyn Vault,
    benchmarks: &std::path::Path,
    origin: &str,
    path: &std::path::Path,
) -> Result<ImportResponse, SharingError> {
    let bytes = std::fs::read(path)
        .map_err(|_| SharingError::vault_unavailable_msg("The recovery file could not be read."))?;
    let owner = recovery::decode_recovery_file(&bytes)
        .map_err(|_| SharingError::binding_conflict_msg("The recovery file is invalid."))?;
    if owner.origin != origin {
        return Err(SharingError::binding_conflict_msg(
            "The recovery file belongs to a different service.",
        ));
    }
    let _lock = registry::submission_lock(benchmarks, &owner.submission_id)?;
    match vault.get_secret(&owner.submission_id) {
        Ok(existing) => {
            if existing != owner.secret {
                return Err(SharingError::binding_conflict_msg(
                    "The vault already holds a different owner key.",
                ));
            }
        }
        Err(vault::VaultError::Missing) => {
            vault
                .set_secret(&owner.submission_id, &owner.secret)
                .map_err(|error| errors::from_vault(&error))?;
        }
        Err(other) => return Err(errors::from_vault(&other)),
    }
    match registry::read_binding(benchmarks, &owner.submission_id)? {
        Some(binding) => {
            if binding.origin != owner.origin {
                return Err(SharingError::binding_conflict_msg(
                    "The recovery file belongs to a different service.",
                ));
            }
            // A staged intent left beside a committed record is stale crash
            // debris; the record is authoritative.
            let _ = registry::clear_pending(benchmarks, &owner.submission_id);
            Ok(ImportResponse {
                submission_id: owner.submission_id,
                credential_ref: binding.credential_ref,
                destination: binding.destination,
            })
        }
        None => {
            // The import carries its own authority: supersede any staged
            // intent that never minted a key, then record the binding.
            let _ = registry::clear_pending(benchmarks, &owner.submission_id);
            let destination = config::submit_endpoint_for_origin(&owner.origin);
            match registry::insert_binding(
                benchmarks,
                &owner.submission_id,
                registry::UNKNOWN_BODY,
                &destination,
                &owner.origin,
                registry::now_ms()?,
            ) {
                Ok(_) => {}
                Err(error) => {
                    // A concurrent prepare/import won the race; defer to it
                    // when the vault key agrees (checked above).
                    let _ = error;
                    registry::read_binding(benchmarks, &owner.submission_id)?.ok_or_else(|| {
                        SharingError::vault_unavailable_msg(
                            "The ownership registry is unavailable.",
                        )
                    })?;
                }
            }
            let binding =
                registry::read_binding(benchmarks, &owner.submission_id)?.ok_or_else(|| {
                    SharingError::vault_unavailable_msg("The ownership registry is unavailable.")
                })?;
            if binding.origin != owner.origin {
                return Err(SharingError::binding_conflict_msg(
                    "The recovery file belongs to a different service.",
                ));
            }
            Ok(ImportResponse {
                submission_id: owner.submission_id,
                credential_ref: binding.credential_ref,
                destination: binding.destination,
            })
        }
    }
}

#[tauri::command]
pub(crate) async fn benchmark_sharing_recovery_import(
    state: State<'_, AppState>,
) -> Result<Option<ImportResponse>, SharingError> {
    guard::ensure_idle(&state).map_err(|_| SharingError::measurement_active())?;
    let dialog_epoch = permits::epoch();
    let (_, origin) = service_origin()?;
    let path = rfd::AsyncFileDialog::new()
        .add_filter("Text", &["txt"])
        .add_filter("All files", &["*"])
        .pick_file()
        .await
        .map(|handle| handle.path().to_path_buf());
    let Some(path) = path else { return Ok(None) };
    let benchmarks = benchmarks_root()?;
    // Vault and registry writes are privileged: re-check liveness after the
    // dialog before touching them.
    guard::ensure_idle(&state).map_err(|_| SharingError::measurement_active())?;
    ensure_epoch_live(dialog_epoch)?;
    spawn_privileged_blocking(&state, move || {
        ensure_epoch_live(dialog_epoch)?;
        import_path_inner(&vault::OsVault, &benchmarks, &origin, &path).map(Some)
    })
    .await
}

/// Copy the recovery string to the OS clipboard without handing the key to JS.
#[tauri::command]
pub(crate) async fn benchmark_sharing_recovery_copy(
    state: State<'_, AppState>,
    submission_id: String,
) -> Result<bool, SharingError> {
    guard::ensure_idle(&state).map_err(|_| SharingError::measurement_active())?;
    let live = snapshot_live(&submission_id);
    let (_, origin) = service_origin()?;
    let benchmarks = benchmarks_root()?;
    let export_submission = submission_id.clone();
    let contents = spawn_privileged_blocking(&state, move || {
        ensure_generation_live(&export_submission, &live)?;
        export_bytes(&vault::OsVault, &benchmarks, &origin, &export_submission)
    })
    .await?;
    ensure_live(&state, &submission_id, &live)?;
    spawn_privileged_blocking(&state, move || {
        ensure_generation_live(&submission_id, &live)?;
        let mut clipboard = arboard::Clipboard::new().map_err(|_| {
            SharingError::vault_unavailable_msg("The system clipboard is unavailable.")
        })?;
        let (ready, copied) = std::sync::mpsc::sync_channel(1);
        std::thread::Builder::new()
            .name("recovery-clipboard-expiry".into())
            .spawn(move || {
                let result = ensure_generation_live(&submission_id, &live).and_then(|_| {
                    clipboard.set_text(contents.as_str()).map_err(|_| {
                        SharingError::vault_unavailable_msg("The system clipboard is unavailable.")
                    })
                });
                let succeeded = result.is_ok();
                let _ = ready.send(result);
                if !succeeded {
                    return;
                }
                // Keep ownership alive on clipboard systems that require it.
                // Expiry is independent of sharing cancellation/measurement.
                std::thread::sleep(std::time::Duration::from_secs(60));
                if clipboard
                    .get_text()
                    .is_ok_and(|current| current == contents)
                {
                    let _ = clipboard.clear();
                }
            })
            .map_err(|_| {
                SharingError::vault_unavailable_msg("Clipboard expiry could not be scheduled.")
            })?;
        copied
            .recv()
            .map_err(|_| SharingError::vault_unavailable_msg("The clipboard task failed."))??;
        Ok::<_, SharingError>(true)
    })
    .await
}

/// Exchange the owner proof for a one-time ticket and open the bound
/// origin's management page with it. The ticket and the page URL stay in
/// native code; the WebView only learns success or a structured failure,
/// and no page opens on any failure. `base` is the configured origin the
/// caller already matched against the saved ownership binding.
#[cfg(test)]
async fn open_management_with(
    state: &AppState,
    client: &reqwest::Client,
    base: &reqwest::Url,
    submission_id: &str,
    live: &LiveGuard,
    secret: &[u8; OWNER_SECRET_LEN],
    open: impl FnOnce(&str) -> Result<(), SharingError>,
) -> Result<(), SharingError> {
    let url = create_management_url(state, client, base, submission_id, live, secret).await?;
    open(&url)
}

async fn create_management_url(
    state: &AppState,
    client: &reqwest::Client,
    base: &reqwest::Url,
    submission_id: &str,
    live: &LiveGuard,
    secret: &[u8; OWNER_SECRET_LEN],
) -> Result<String, SharingError> {
    ensure_live(state, submission_id, live)?;
    let handoff = abortable_request(
        submission_id,
        live,
        transport::create_management_handoff(client, base, secret, submission_id),
    )
    .await?;
    let url = config::management_handoff_url(
        &config::origin_of(base),
        &handoff.handoff_id,
        &handoff.handoff_token,
    )
    .map_err(|_| SharingError::invalid_response())?;
    // A cancel or measurement start during the request must not still
    // open a page carrying a live ticket.
    ensure_live(state, submission_id, live)?;
    Ok(url)
}

#[tauri::command]
pub(crate) async fn benchmark_sharing_open_management(
    state: State<'_, AppState>,
    submission_id: String,
) -> Result<(), SharingError> {
    guard::ensure_idle(&state).map_err(|_| SharingError::measurement_active())?;
    let live = snapshot_live(&submission_id);
    let (base, origin) = service_origin()?;
    let benchmarks = benchmarks_root()?;
    // Ownership records restored from a backup have no known body but still
    // carry full owner authority, so management does not require one.
    let management_submission = submission_id.clone();
    let (secret, _) = spawn_privileged_blocking(&state, move || {
        ensure_generation_live(&management_submission, &live)?;
        load_bound_secret(
            &vault::OsVault,
            &benchmarks,
            &origin,
            &management_submission,
            None,
        )
    })
    .await?;
    let client = transport::shared_client()?;
    let url = create_management_url(&state, &client, &base, &submission_id, &live, &secret).await?;
    open_browser_async(&state, &submission_id, &live, url).await
}

#[cfg(test)]
#[path = "benchmark_sharing_tests.rs"]
mod tests;
