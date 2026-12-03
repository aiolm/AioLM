use super::*;
use crate::benchmark::sharing::errors::code;
use crate::benchmark::sharing::vault::MockVault;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Condvar, Mutex,
};

const ORIGIN: &str = "http://127.0.0.1:4317";

fn benchmarks() -> PathBuf {
    let root = std::env::temp_dir().join(format!("aiolm-sharing-cmd-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    root
}

struct BlockingVault {
    inner: MockVault,
    entered: Arc<tokio::sync::Notify>,
    release: Arc<ReleaseGate>,
    block_once: AtomicBool,
}

struct ReleaseGate {
    released: Mutex<bool>,
    changed: Condvar,
}

impl ReleaseGate {
    fn new() -> Self {
        Self {
            released: Mutex::new(false),
            changed: Condvar::new(),
        }
    }

    fn release(&self) {
        *self.released.lock().unwrap() = true;
        self.changed.notify_all();
    }

    fn wait(&self) -> bool {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
        let mut released = self.released.lock().unwrap();
        while !*released {
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            if remaining.is_zero() {
                return false;
            }
            let (next, result) = self.changed.wait_timeout(released, remaining).unwrap();
            released = next;
            if result.timed_out() && !*released {
                return false;
            }
        }
        true
    }
}

impl BlockingVault {
    fn new(entered: Arc<tokio::sync::Notify>, release: Arc<ReleaseGate>) -> Self {
        Self {
            inner: MockVault::open(),
            entered,
            release,
            block_once: AtomicBool::new(true),
        }
    }

    fn successful_sets(&self) -> u64 {
        self.inner.successful_sets()
    }
}

impl Vault for BlockingVault {
    fn get_secret(&self, user: &str) -> Result<[u8; OWNER_SECRET_LEN], vault::VaultError> {
        if self.block_once.swap(false, Ordering::AcqRel) {
            self.entered.notify_one();
            if !self.release.wait() {
                return Err(vault::VaultError::Platform(
                    "test release barrier timed out".into(),
                ));
            }
        }
        self.inner.get_secret(user)
    }

    fn set_secret(
        &self,
        user: &str,
        secret: &[u8; OWNER_SECRET_LEN],
    ) -> Result<(), vault::VaultError> {
        self.inner.set_secret(user, secret)
    }
}

async fn wait_entered(entered: &tokio::sync::Notify, release: &ReleaseGate) {
    if tokio::time::timeout(std::time::Duration::from_secs(1), entered.notified())
        .await
        .is_err()
    {
        release.release();
        panic!("privileged blocking work did not reach its release barrier");
    }
}

async fn wait_completed(completed: &AtomicBool) {
    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        while !completed.load(Ordering::Acquire) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the blocking closure must finish after its release barrier is released");
}

fn submission(tag: u128) -> String {
    format!("123e4567-e89b-42d3-a456-{tag:012}")
}

fn wrapper_body(id: &str) -> String {
    format!(r#"{{"benchmark":{{"submission_id":"{id}"}},"description_md":"hello"}}"#)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn prepare_privileged_work_keeps_operation_gate_until_vault_returns() {
    let state = Arc::new(AppState::default());
    let root = benchmarks();
    let id = submission(900);
    let body = wrapper_body(&id);
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(ReleaseGate::new());
    let completed = Arc::new(AtomicBool::new(false));
    let vault = Arc::new(BlockingVault::new(entered.clone(), release.clone()));
    let task = {
        let state = state.clone();
        let vault = vault.clone();
        let root = root.clone();
        let id = id.clone();
        let body = body.clone();
        let completed = completed.clone();
        tokio::spawn(async move {
            spawn_privileged_blocking(&state, move || {
                let result = prepare_inner(vault.as_ref(), &root, ORIGIN, &id, &body);
                completed.store(true, Ordering::Release);
                result
            })
            .await
        })
    };
    wait_entered(&entered, &release).await;
    let gate_stayed_held = state.operation.clone().try_lock().is_err();
    release.release();
    let prepared = task.await.unwrap().unwrap();
    assert!(
        gate_stayed_held,
        "benchmark entry must fail fast while prepare still owns the gate"
    );
    assert_eq!(prepared.body_sha256.len(), 64);
    wait_completed(&completed).await;
    assert_eq!(vault.successful_sets(), 1);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recovery_import_privileged_work_keeps_operation_gate_until_vault_returns() {
    let state = Arc::new(AppState::default());
    let root = benchmarks();
    let id = submission(901);
    let secret = [23u8; OWNER_SECRET_LEN];
    let path = root.join("recovery.txt");
    std::fs::write(&path, recovery::encode_recovery(ORIGIN, &id, &secret)).unwrap();
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(ReleaseGate::new());
    let completed = Arc::new(AtomicBool::new(false));
    let vault = Arc::new(BlockingVault::new(entered.clone(), release.clone()));
    let task = {
        let state = state.clone();
        let vault = vault.clone();
        let root = root.clone();
        let path = path.clone();
        let completed = completed.clone();
        tokio::spawn(async move {
            spawn_privileged_blocking(&state, move || {
                let result = import_path_inner(vault.as_ref(), &root, ORIGIN, &path);
                completed.store(true, Ordering::Release);
                result
            })
            .await
        })
    };
    wait_entered(&entered, &release).await;
    let gate_stayed_held = state.operation.clone().try_lock().is_err();
    release.release();
    let imported = task.await.unwrap().unwrap();
    assert!(
        gate_stayed_held,
        "benchmark entry must fail fast while recovery import still owns the gate"
    );
    assert_eq!(imported.submission_id, id);
    wait_completed(&completed).await;
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dropping_parent_keeps_privileged_gate_until_blocking_work_finishes() {
    let state = Arc::new(AppState::default());
    let root = benchmarks();
    let id = submission(902);
    let body = wrapper_body(&id);
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(ReleaseGate::new());
    let completed = Arc::new(AtomicBool::new(false));
    let vault = Arc::new(BlockingVault::new(entered.clone(), release.clone()));
    let task = {
        let state = state.clone();
        let vault = vault.clone();
        let root = root.clone();
        let id = id.clone();
        let body = body.clone();
        let completed = completed.clone();
        tokio::spawn(async move {
            spawn_privileged_blocking(&state, move || {
                let result = prepare_inner(vault.as_ref(), &root, ORIGIN, &id, &body);
                completed.store(true, Ordering::Release);
                result
            })
            .await
        })
    };
    wait_entered(&entered, &release).await;
    task.abort();
    assert!(
        task.await.is_err(),
        "the parent task must report cancellation"
    );
    let gate_stayed_held = state.operation.clone().try_lock().is_err();
    release.release();
    wait_completed(&completed).await;
    assert!(
        gate_stayed_held,
        "cancelling the parent future must not release the gate early"
    );
    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        loop {
            if state.operation.clone().try_lock().is_ok() {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the gate must be released after blocking work finishes");
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn operation_owned_by_measurement_rejects_prepare_before_vault_side_effects() {
    let state = Arc::new(AppState::default());
    let operation_lock = state.operation.clone();
    let operation = operation_lock.try_lock().unwrap();
    let root = benchmarks();
    let work_root = root.clone();
    let id = submission(903);
    let body = wrapper_body(&id);
    let vault = Arc::new(MockVault::open());
    let work_vault = vault.clone();
    let work_id = id.clone();
    let result = spawn_privileged_blocking(&state, move || {
        prepare_inner(work_vault.as_ref(), &work_root, ORIGIN, &work_id, &body)
    })
    .await;
    assert_eq!(result.unwrap_err().code, code::MEASUREMENT_ACTIVE);
    assert_eq!(vault.successful_sets(), 0);
    assert!(registry::read_binding(&root, &id).unwrap().is_none());
    drop(operation);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
// Test-only serialization across awaits (see permits.rs): unique
// submissions per test keep the shared generation assertions meaningful.
#[allow(clippy::await_holding_lock)]
async fn queued_browser_open_rechecks_cancel_before_dispatch() {
    let _serial = permits::test_serial();
    let state = AppState::default();
    let id = submission(904);
    let live = snapshot_live(&id);
    permits::cancel_submission(&id);
    let opened = Arc::new(AtomicBool::new(false));
    let marker = opened.clone();
    let result = open_browser_async_with(
        &state,
        &id,
        &live,
        "https://127.0.0.1:4317/verify".to_string(),
        move |_| {
            marker.store(true, Ordering::Release);
            Ok(())
        },
    )
    .await;
    assert_eq!(result.unwrap_err().code, code::CANCELLED);
    assert!(!opened.load(Ordering::Acquire));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
// Test-only serialization across awaits (see permits.rs): unique
// submissions per test keep the shared generation assertions meaningful.
#[allow(clippy::await_holding_lock)]
async fn queued_browser_open_fails_fast_while_measurement_owns_gate() {
    let _serial = permits::test_serial();
    let state = AppState::default();
    let operation = state.operation.try_lock().unwrap();
    let id = submission(905);
    let live = snapshot_live(&id);
    let opened = Arc::new(AtomicBool::new(false));
    let marker = opened.clone();
    let result = open_browser_async_with(
        &state,
        &id,
        &live,
        "https://127.0.0.1:4317/verify".to_string(),
        move |_| {
            marker.store(true, Ordering::Release);
            Ok(())
        },
    )
    .await;
    assert_eq!(result.unwrap_err().code, code::MEASUREMENT_ACTIVE);
    assert!(!opened.load(Ordering::Acquire));
    drop(operation);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
// Test-only serialization across awaits (see permits.rs): unique
// submissions per test keep the shared generation assertions meaningful.
#[allow(clippy::await_holding_lock)]
async fn queued_browser_open_allows_normal_ready_serving() {
    let _serial = permits::test_serial();
    let state = AppState::default();
    state.server.lock().unwrap().lifecycle = crate::server::Lifecycle::Ready;
    let id = submission(906);
    let live = snapshot_live(&id);
    let opened = Arc::new(AtomicBool::new(false));
    let marker = opened.clone();
    open_browser_async_with(
        &state,
        &id,
        &live,
        "https://127.0.0.1:4317/verify".to_string(),
        move |_| {
            marker.store(true, Ordering::Release);
            Ok(())
        },
    )
    .await
    .unwrap();
    assert!(opened.load(Ordering::Acquire));
}

#[test]
fn queued_browser_open_rechecks_cancel_after_enqueue_before_dispatch() {
    let _serial = permits::test_serial();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .max_blocking_threads(1)
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let state = Arc::new(AppState::default());
        let id = submission(907);
        let live = snapshot_live(&id);
        let blocker_started = Arc::new(tokio::sync::Notify::new());
        let blocker_release = Arc::new(ReleaseGate::new());
        let blocker = {
            let blocker_started = blocker_started.clone();
            let blocker_release = blocker_release.clone();
            tokio::task::spawn_blocking(move || {
                blocker_started.notify_one();
                assert!(blocker_release.wait(), "blocking-pool occupier timed out");
            })
        };
        wait_entered(&blocker_started, &blocker_release).await;

        let opened = Arc::new(AtomicBool::new(false));
        let marker = opened.clone();
        let mut open_task = Box::pin(open_browser_async_with(
            state.as_ref(),
            &id,
            &live,
            "https://127.0.0.1:4317/verify".to_string(),
            move |_| {
                marker.store(true, Ordering::Release);
                Ok(())
            },
        ));
        let waker = std::task::Waker::noop();
        let mut context = std::task::Context::from_waker(waker);
        let first_poll = open_task.as_mut().poll(&mut context);
        if !first_poll.is_pending() {
            blocker_release.release();
            tokio::time::timeout(std::time::Duration::from_secs(1), blocker)
                .await
                .expect("blocking-pool occupier must finish after release")
                .expect("blocking-pool occupier must not panic");
            panic!("browser work must remain pending behind the occupier");
        }
        assert!(
            state.operation.clone().try_lock().is_err(),
            "browser work must own the operation gate before dispatch"
        );
        permits::cancel_submission(&id);
        blocker_release.release();

        tokio::time::timeout(std::time::Duration::from_secs(1), blocker)
            .await
            .expect("blocking-pool occupier must finish after release")
            .expect("blocking-pool occupier must not panic");
        let result = tokio::time::timeout(std::time::Duration::from_secs(1), open_task)
            .await
            .expect("queued browser task must finish after the occupier");
        assert_eq!(result.unwrap_err().code, code::CANCELLED);
        assert!(!opened.load(Ordering::Acquire));
        assert!(state.operation.clone().try_lock().is_ok());
    });
}

fn prepare(vault: &dyn Vault, root: &std::path::Path, id: &str, body: &str) -> Prepared {
    prepare_inner(vault, root, ORIGIN, id, body).unwrap()
}

#[test]
fn private_publication_never_creates_ownership_or_loads_an_old_bound_secret() {
    let root = benchmarks();
    let id = submission(700);
    let body = format!(
        r#"{{"benchmark":{{"submission_id":"{id}","model":{{"local_fingerprint":"synthetic"}}}},"description_md":""}}"#
    );
    let vault = MockVault::open();
    assert_eq!(
        prepare_inner(&vault, &root, ORIGIN, &id, &body)
            .unwrap_err()
            .code,
        code::BINDING_CONFLICT
    );
    assert!(registry::read_binding(&root, &id).unwrap().is_none());
    assert!(vault.get_secret(&id).is_err());
    // Ownership saved by an earlier version cannot bypass the upload gate.
    registry::insert_binding(
        &root,
        &id,
        &transport::body_sha256_hex(body.as_bytes()),
        &config::submit_endpoint_for_origin(ORIGIN),
        ORIGIN,
        1,
    )
    .unwrap();
    assert_eq!(
        load_bound_secret(&vault, &root, ORIGIN, &id, Some(&body))
            .unwrap_err()
            .code,
        code::BINDING_CONFLICT
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn first_prepare_restart_locked_and_lost_key() {
    let vault = MockVault::open();
    let root = benchmarks();
    let id = submission(1);
    let body = wrapper_body(&id);
    // First create binds key + registry before any network attempt.
    let first = prepare(&vault, &root, &id, &body);
    assert_eq!(first.credential_ref, registry::credential_ref(&id));
    assert_eq!(first.body_sha256.len(), 64);
    assert!(first.destination.starts_with(ORIGIN));
    let key = vault.get_secret(&id).unwrap();
    // Restart (same vault + registry dir) reaffirms the same binding.
    let second = prepare(&vault, &root, &id, &body);
    assert_eq!(second, first);
    assert_eq!(vault.get_secret(&id).unwrap(), key);
    // A locked vault blocks with a structured code and no fallback.
    vault.set_locked(true);
    let error = prepare_inner(&vault, &root, ORIGIN, &id, &body).unwrap_err();
    assert_eq!(error.code, code::VAULT_LOCKED);
    vault.set_locked(false);
    assert_eq!(vault.get_secret(&id).unwrap(), key);
    // Unlocking retries fine with no restart: the same call succeeds.
    assert_eq!(prepare(&vault, &root, &id, &body), first);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn lost_key_is_never_replaced_with_a_new_one() {
    let root = benchmarks();
    let id = submission(2);
    let vault = MockVault::open();
    let body = wrapper_body(&id);
    prepare(&vault, &root, &id, &body);
    // Simulate key loss: registry binding survives, vault key is gone.
    let wiped = MockVault::open();
    let error = prepare_inner(&wiped, &root, ORIGIN, &id, &body).unwrap_err();
    assert_eq!(error.code, code::OWNERSHIP_MISSING);
    // No replacement key was minted behind the binding.
    assert!(matches!(
        wiped.get_secret(&id),
        Err(vault::VaultError::Missing)
    ));
    // The exact body still binds; a different body drifts.
    assert!(prepare_inner(&vault, &root, ORIGIN, &id, &body).is_ok());
    let other = wrapper_body("123e4567-e89b-42d3-a456-000000000999");
    let error = prepare_inner(&vault, &root, ORIGIN, &id, &other).unwrap_err();
    assert_eq!(error.code, code::BINDING_CONFLICT);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn body_probe_requires_matching_submission_id() {
    let root = benchmarks();
    let id = submission(3);
    let vault = MockVault::open();
    prepare(&vault, &root, &id, &wrapper_body(&id));
    // Mismatched ids, non-objects, missing ids and non-JSON are refused
    // before any key or binding is created.
    let fresh = MockVault::open();
    let decoy = submission(999);
    for (tag, body) in [
        (30, wrapper_body(&decoy)),
        (31, format!(r#"{{"submission_id":"{decoy}"}}"#)),
        (32, r#"{"description_md":"no ids"}"#.to_string()),
        (33, r#"[1,2,3]"#.to_string()),
        (34, "not json at all".to_string()),
        (35, r#"{"benchmark":{}}"#.to_string()),
    ] {
        let other = submission(tag);
        let error = prepare_inner(&fresh, &root, ORIGIN, &other, &body).unwrap_err();
        assert_eq!(error.code, code::BINDING_CONFLICT, "{body}");
        assert!(fresh.get_secret(&other).is_err());
        assert!(registry::read_binding(&root, &other).unwrap().is_none());
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn concurrent_prepares_agree_on_one_key() {
    let root = benchmarks();
    let id = submission(4);
    let body = wrapper_body(&id);
    let vault = MockVault::open();
    std::thread::scope(|scope| {
        let mut handles = Vec::new();
        for _ in 0..8 {
            handles.push(scope.spawn(|| prepare_inner(&vault, &root, ORIGIN, &id, &body)));
        }
        let mut first: Option<Prepared> = None;
        for handle in handles {
            let prepared = handle.join().expect("prepare thread").expect("prepare ok");
            if let Some(expected) = &first {
                assert_eq!(&prepared, expected);
            } else {
                first = Some(prepared);
            }
        }
    });
    // Exactly one vault write won; every thread observed the same binding.
    assert_eq!(vault.successful_sets(), 1);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn fault_injected_vault_write_recovers_without_orphans() {
    let root = benchmarks();
    let id = submission(5);
    let body = wrapper_body(&id);
    let vault = MockVault::open();
    // The vault write fails after the intent is staged.
    vault.inject_set_failure();
    let error = prepare_inner(&vault, &root, ORIGIN, &id, &body).unwrap_err();
    assert_eq!(error.code, code::VAULT_LOCKED);
    assert_eq!(vault.successful_sets(), 0);
    // Retry completes the same intent: exactly one key ever minted.
    let prepared = prepare(&vault, &root, &id, &body);
    assert_eq!(vault.successful_sets(), 1);
    assert_eq!(prepared.body_sha256.len(), 64);
    assert_eq!(prepare(&vault, &root, &id, &body), prepared);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn crash_between_vault_write_and_commit_is_completed() {
    let root = benchmarks();
    let id = submission(6);
    let body = wrapper_body(&id);
    let vault = MockVault::open();
    // Simulate the crash window manually: staged intent plus vault key,
    // no committed record.
    let hash = transport::body_sha256_hex(body.as_bytes());
    let destination = config::submit_endpoint_for_origin(ORIGIN);
    let _lock = registry::submission_lock(&root, &id).unwrap();
    let intent = registry::Record::stage(&id, &hash, &destination, ORIGIN, 4242);
    registry::write_pending(&root, &intent, &id).unwrap();
    let crashed_key = [42u8; OWNER_SECRET_LEN];
    vault.set_secret(&id, &crashed_key).unwrap();
    drop(_lock);
    // The next prepare commits the intent with the original key instead
    // of minting a replacement.
    let prepared = prepare(&vault, &root, &id, &body);
    assert_eq!(vault.get_secret(&id).unwrap(), crashed_key);
    assert_eq!(vault.successful_sets(), 1);
    assert_eq!(prepared.body_sha256, hash);
    let binding = registry::read_binding(&root, &id).unwrap().unwrap();
    assert_eq!(binding.created_at_ms, 4242);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn orphan_key_without_intent_is_never_adopted() {
    let root = benchmarks();
    let id = submission(7);
    let body = wrapper_body(&id);
    let vault = MockVault::open();
    // A foreign key with no staged intent and no record stays untouched.
    vault.set_secret(&id, &[7u8; OWNER_SECRET_LEN]).unwrap();
    let error = prepare_inner(&vault, &root, ORIGIN, &id, &body).unwrap_err();
    assert_eq!(error.code, code::BINDING_CONFLICT);
    assert_eq!(vault.get_secret(&id).unwrap(), [7u8; OWNER_SECRET_LEN]);
    assert!(registry::read_binding(&root, &id).unwrap().is_none());
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn recovery_file_restores_lost_keys_and_rebinds_fresh_devices() {
    let root = benchmarks();
    let id = submission(8);
    let vault = MockVault::open();
    let body = wrapper_body(&id);
    prepare(&vault, &root, &id, &body);
    let contents = export_bytes(&vault, &root, ORIGIN, &id).unwrap();
    // Secret isolation: the file is one prefixed line decoding to exactly
    // the original secret; no destination, permit or extra metadata.
    assert!(contents.starts_with(recovery::RECOVERY_PREFIX));
    assert!(!contents.contains("destination"));
    assert!(!contents.contains("permit"));
    assert!(!contents.contains('\n'));
    let path = root.join("backup.txt");
    std::fs::write(&path, &contents).unwrap();
    // Lost vault key with surviving registry: import restores the key.
    let wiped = MockVault::open();
    let imported = import_path_inner(&wiped, &root, ORIGIN, &path).unwrap();
    assert_eq!(imported.submission_id, id);
    assert_eq!(
        wiped.get_secret(&id).unwrap(),
        vault.get_secret(&id).unwrap()
    );
    assert!(prepare_inner(&wiped, &root, ORIGIN, &id, &body).is_ok());
    // Fresh device (empty registry): import records the binding with an
    // unknown body, then the first prepare adopts the frozen body.
    let fresh_root = benchmarks();
    let fresh_vault = MockVault::open();
    let imported = import_path_inner(&fresh_vault, &fresh_root, ORIGIN, &path).unwrap();
    assert_eq!(imported.submission_id, id);
    let binding = registry::read_binding(&fresh_root, &id).unwrap().unwrap();
    assert_eq!(binding.body_sha256, registry::UNKNOWN_BODY);
    let adopted = prepare_inner(&fresh_vault, &fresh_root, ORIGIN, &id, &body).unwrap();
    assert_eq!(adopted.body_sha256.len(), 64);
    assert_eq!(
        fresh_vault.get_secret(&id).unwrap(),
        vault.get_secret(&id).unwrap()
    );
    std::fs::remove_dir_all(root).unwrap();
    std::fs::remove_dir_all(fresh_root).unwrap();
}

#[test]
fn recovery_import_rejects_wrong_origin_and_never_overwrites() {
    let root = benchmarks();
    let id = submission(9);
    let vault = MockVault::open();
    let body = wrapper_body(&id);
    prepare(&vault, &root, &id, &body);
    let contents = export_bytes(&vault, &root, ORIGIN, &id).unwrap();
    let path = root.join("backup.txt");
    std::fs::write(&path, &contents).unwrap();
    // A different configured service rejects the file; vault untouched.
    let other = config::origin_of(&config::validate_base_url("http://127.0.0.1:9999").unwrap());
    let fresh = MockVault::open();
    let scratch = benchmarks();
    let error = import_path_inner(&fresh, &scratch, &other, &path).unwrap_err();
    assert_eq!(error.code, code::BINDING_CONFLICT);
    assert!(matches!(
        fresh.get_secret(&id),
        Err(vault::VaultError::Missing)
    ));
    // A different existing vault key is never overwritten.
    let rival = MockVault::open();
    rival.set_secret(&id, &[5u8; OWNER_SECRET_LEN]).unwrap();
    let error = import_path_inner(&rival, &root, ORIGIN, &path).unwrap_err();
    assert_eq!(error.code, code::BINDING_CONFLICT);
    assert_eq!(rival.get_secret(&id).unwrap(), [5u8; OWNER_SECRET_LEN]);
    // Oversized and corrupt files are rejected with structured codes.
    std::fs::write(&path, vec![b'z'; recovery::MAX_RECOVERY_FILE_BYTES + 1]).unwrap();
    let error = import_path_inner(&MockVault::open(), &root, ORIGIN, &path).unwrap_err();
    assert_eq!(error.code, code::BINDING_CONFLICT);
    std::fs::remove_dir_all(root).unwrap();
    std::fs::remove_dir_all(scratch).unwrap();
}

#[test]
fn owned_list_pages_without_vault_or_mutation() {
    let root = benchmarks();
    let vault = MockVault::open();
    let mut ids = Vec::new();
    for index in 0..30u32 {
        let id = submission(100 + index as u128);
        prepare(&vault, &root, &id, &wrapper_body(&id));
        ids.push(id);
    }
    // Listing needs no vault: a locked vault still lists.
    vault.set_locked(true);
    let (first, next) = registry::list_owned(&root, None, 25).unwrap();
    assert_eq!(first.len(), 25);
    let cursor = next.expect("second page expected");
    for item in &first {
        assert!(ids.contains(&item.submission_id));
        assert_eq!(item.destination, config::submit_endpoint_for_origin(ORIGIN));
    }
    let (second, next) = registry::list_owned(&root, Some(&cursor), 25).unwrap();
    assert_eq!(second.len(), 5);
    assert_eq!(next, None);
    // Invalid cursors are structured errors, not panics or full scans.
    assert_eq!(
        registry::list_owned(&root, Some("bogus"), 25)
            .unwrap_err()
            .code,
        code::BINDING_CONFLICT
    );
    vault.set_locked(false);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
// Test-only serialization across awaits (see permits.rs): unique
// submissions per test plus abort assertions keep these meaningful.
#[allow(clippy::await_holding_lock)]
async fn cancel_aborts_unresolved_submit_and_retry_succeeds() {
    let _serial = permits::test_serial();
    let root = benchmarks();
    let id = submission(200);
    let vault = MockVault::open();
    let body = wrapper_body(&id);
    prepare(&vault, &root, &id, &body);
    let secret = vault.get_secret(&id).unwrap();
    let _base = config::validate_base_url(ORIGIN).unwrap();
    // An unresolved request is dropped promptly by cancel, not after the
    // 30 s timeout, and the permit is forgotten.
    let hanging = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let hanging_base = format!("http://127.0.0.1:{}", hanging.local_addr().unwrap().port());
    let hanging_url = config::validate_base_url(&hanging_base).unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = hanging.accept().await.unwrap();
        let mut buffer = [0u8; 4096];
        use tokio::io::AsyncReadExt;
        let _ = socket.read(&mut buffer).await;
        tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
    });
    let client = transport::http_client().unwrap();
    let body_bytes = body.into_bytes();
    let live = snapshot_live(&id);
    let canceller = id.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        permits::cancel_submission(&canceller);
    });
    let outcome = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        abortable_request(
            &id,
            &live,
            transport::submit_benchmark_run(
                &client,
                &hanging_url,
                &secret,
                None,
                &id,
                body_bytes.clone(),
            ),
        ),
    )
    .await
    .expect("cancel must abort the pending request promptly");
    assert_eq!(outcome.unwrap_err().code, code::CANCELLED);
    server.abort();
    // A new explicit attempt after the cancel succeeds (replay path).
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let live_base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let live_url = config::validate_base_url(&live_base).unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            if socket.read_exact(&mut byte).await.is_err() {
                return;
            }
            head.push(byte[0]);
        }
        // Consume the request body before responding; closing early
        // would reset the client's upload.
        let head_text = String::from_utf8_lossy(&head).into_owned();
        let length = head_text
            .lines()
            .find_map(|line| {
                line.strip_prefix("Content-Length:")
                    .or_else(|| line.strip_prefix("content-length:"))
                    .and_then(|value| value.trim().parse::<usize>().ok())
            })
            .unwrap_or(0);
        let mut body = vec![0u8; length.min(8 * 1024 * 1024)];
        if !body.is_empty() && socket.read_exact(&mut body).await.is_err() {
            return;
        }
        let response = b"HTTP/1.1 201 Created\r\nContent-Length: 34\r\nConnection: close\r\n\r\n{\"id\":\"pub-1\",\"submission_id\":\"x\"}";
        let _ = socket.write_all(response).await;
    });
    let outcome = abortable_request(
        &id,
        &snapshot_live(&id),
        transport::submit_benchmark_run(&client, &live_url, &secret, None, &id, body_bytes),
    )
    .await
    .unwrap();
    assert_eq!(outcome.status, 201);
    assert!(outcome.body.contains("pub-1"));
    server.await.unwrap();
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn measurement_start_aborts_unresolved_submit() {
    let _serial = permits::test_serial();
    let id = submission(201);
    permits::store_permit(&id, "session", "permit");
    let hanging = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let hanging_base = format!("http://127.0.0.1:{}", hanging.local_addr().unwrap().port());
    let hanging_url = config::validate_base_url(&hanging_base).unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = hanging.accept().await.unwrap();
        let mut buffer = [0u8; 4096];
        use tokio::io::AsyncReadExt;
        let _ = socket.read(&mut buffer).await;
        tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
    });
    let client = transport::http_client().unwrap();
    let live = snapshot_live(&id);
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        // The benchmark-start hook drops in-flight sharing network work
        // and forgets permits so nothing continues into timed work.
        permits::note_measurement_start();
    });
    let secret = [1u8; OWNER_SECRET_LEN];
    let empty = b"{}".to_vec();
    let outcome = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        abortable_request(
            &id,
            &live,
            transport::submit_benchmark_run(
                &client,
                &hanging_url,
                &secret,
                Some("permit"),
                &id,
                empty,
            ),
        ),
    )
    .await
    .expect("measurement start must abort the pending request promptly");
    assert_eq!(outcome.unwrap_err().code, code::CANCELLED);
    assert_eq!(permits::live_permit(&id), None);
    server.abort();
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn stale_registration_never_reaches_the_wire() {
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };

    let _serial = permits::test_serial();
    let id = submission(202);
    // Snapshot, then cancel before any request: registration must refuse
    // atomically and the HTTP future must never be polled.
    let live = snapshot_live(&id);
    permits::cancel_submission(&id);
    let polled = Arc::new(AtomicBool::new(false));
    let probe = {
        let polled = polled.clone();
        async move {
            polled.store(true, Ordering::SeqCst);
            Ok::<_, SharingError>(())
        }
    };
    let outcome = abortable_request(&id, &live, probe).await;
    assert_eq!(outcome.unwrap_err().code, code::CANCELLED);
    assert!(!polled.load(Ordering::SeqCst));
    // A fresh snapshot after the cancel works immediately.
    let polled = Arc::new(AtomicBool::new(false));
    let probe = {
        let polled = polled.clone();
        async move {
            polled.store(true, Ordering::SeqCst);
            Ok::<_, SharingError>(())
        }
    };
    let fresh = snapshot_live(&id);
    assert!(abortable_request(&id, &fresh, probe).await.is_ok());
    assert!(polled.load(Ordering::SeqCst));
}

const HANDOFF_ID: &str = "0b7c5f0e-3d1a-4c2b-9e8f-1a2b3c4d5e6f";
const HANDOFF_TOKEN: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

/// Synthetic loopback service answering one request with `response`,
/// returning the raw request head it received.
async fn serve_once(
    response: Vec<u8>,
) -> (reqwest::Url, tokio::task::JoinHandle<Option<String>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let handle = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.ok()?;
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            socket.read_exact(&mut byte).await.ok()?;
            head.push(byte[0]);
        }
        let head = String::from_utf8_lossy(&head).into_owned();
        let length = head
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().ok())?
            })
            .unwrap_or(0);
        let mut body = vec![0u8; length.min(64 * 1024)];
        socket.read_exact(&mut body).await.ok()?;
        let _ = socket.write_all(&response).await;
        Some(head)
    });
    (config::validate_base_url(&base).unwrap(), handle)
}

fn http_json(status: &str, body: &str) -> Vec<u8> {
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .into_bytes()
}

fn owned_submission(origin: &str, tag: u128) -> (PathBuf, MockVault, String) {
    let root = benchmarks();
    let vault = MockVault::open();
    let id = submission(tag);
    prepare_inner(&vault, &root, origin, &id, &wrapper_body(&id)).unwrap();
    (root, vault, id)
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn management_opens_bound_origin_with_one_time_ticket() {
    let _serial = permits::test_serial();
    let ticket = format!(
        r#"{{"handoff_id":"{HANDOFF_ID}","handoff_token":"{HANDOFF_TOKEN}","expires_at":"2030-01-01T00:05:00Z"}}"#
    );
    let (base, server) = serve_once(http_json("201 Created", &ticket)).await;
    let origin = config::origin_of(&base);
    let (root, vault, id) = owned_submission(&origin, 300);
    // A binding saved for another service never unlocks this origin.
    assert_eq!(
        load_bound_secret(&vault, &root, ORIGIN, &id, None)
            .unwrap_err()
            .code,
        code::BINDING_CONFLICT
    );
    let (secret, _) = load_bound_secret(&vault, &root, &origin, &id, None).unwrap();
    let mut opened = Vec::new();
    open_management_with(
        &AppState::default(),
        &transport::http_client().unwrap(),
        &base,
        &id,
        &snapshot_live(&id),
        &secret,
        |url| {
            opened.push(url.to_string());
            Ok(())
        },
    )
    .await
    .unwrap();
    assert_eq!(
        opened,
        vec![format!(
            "{origin}/manage#handoff={HANDOFF_ID}.{HANDOFF_TOKEN}"
        )]
    );
    let head = server.await.unwrap().unwrap();
    assert!(head.starts_with("POST /v1/management-handoffs HTTP/1.1"));
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn management_failures_never_open_a_page() {
    let _serial = permits::test_serial();
    let secret = [3u8; OWNER_SECRET_LEN];
    let secret_text = {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
        URL_SAFE_NO_PAD.encode(secret)
    };
    let foreign = format!(
        r#"{{"handoff_id":"{HANDOFF_ID}","handoff_token":"{HANDOFF_TOKEN}/../x","expires_at":"2030-01-01T00:05:00Z"}}"#
    );
    for (tag, response, expected) in [
        (
            310,
            http_json(
                "404 Not Found",
                r#"{"error":{"code":"not_found","message":"unpublished"}}"#,
            ),
            code::NETWORK_ERROR,
        ),
        (311, http_json("200 OK", &foreign), code::INVALID_RESPONSE),
    ] {
        let (base, server) = serve_once(response).await;
        let id = submission(tag);
        let mut opened = false;
        let error = open_management_with(
            &AppState::default(),
            &transport::http_client().unwrap(),
            &base,
            &id,
            &snapshot_live(&id),
            &secret,
            |_| {
                opened = true;
                Ok(())
            },
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, expected);
        assert!(!opened);
        let serialized = serde_json::to_string(&error).unwrap();
        assert!(!serialized.contains(HANDOFF_TOKEN));
        assert!(!serialized.contains(&secret_text));
        server.await.unwrap();
    }
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn management_respects_cancel_and_measurement() {
    let _serial = permits::test_serial();
    let secret = [4u8; OWNER_SECRET_LEN];
    // An active measurement blocks before anything reaches the wire.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let idle_base = config::validate_base_url(&format!(
        "http://127.0.0.1:{}",
        listener.local_addr().unwrap().port()
    ))
    .unwrap();
    let state = AppState::default();
    let id = submission(320);
    let held = state.operation.try_lock().unwrap();
    let error = open_management_with(
        &state,
        &transport::http_client().unwrap(),
        &idle_base,
        &id,
        &snapshot_live(&id),
        &secret,
        |_| panic!("no page may open during a measurement"),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, code::MEASUREMENT_ACTIVE);
    drop(held);
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(200), listener.accept())
            .await
            .is_err(),
        "no request may be sent during a measurement"
    );
    // Cancel or measurement start while the request is pending aborts
    // it promptly and opens nothing.
    for (tag, measurement) in [(321, false), (322, true)] {
        let hanging = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = config::validate_base_url(&format!(
            "http://127.0.0.1:{}",
            hanging.local_addr().unwrap().port()
        ))
        .unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = hanging.accept().await.unwrap();
            let mut buffer = [0u8; 4096];
            use tokio::io::AsyncReadExt;
            let _ = socket.read(&mut buffer).await;
            tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
        });
        let id = submission(tag);
        let live = snapshot_live(&id);
        let canceller = id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            if measurement {
                permits::note_measurement_start();
            } else {
                permits::cancel_submission(&canceller);
            }
        });
        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            open_management_with(
                &AppState::default(),
                &transport::http_client().unwrap(),
                &base,
                &id,
                &live,
                &secret,
                |_| panic!("no page may open after a cancel"),
            ),
        )
        .await
        .expect("the pending handoff must abort promptly");
        assert_eq!(outcome.unwrap_err().code, code::CANCELLED);
        server.abort();
    }
}

#[test]
fn fresh_import_is_listable_and_usable_without_prepare() {
    // Fresh device: only a recovery file, no history, no prepared body.
    // The imported ownership must still appear for management.
    let root = benchmarks();
    let id = submission(203);
    let secret = [11u8; OWNER_SECRET_LEN];
    let contents = recovery::encode_recovery(ORIGIN, &id, &secret);
    let path = root.join("backup.txt");
    std::fs::write(&path, &contents).unwrap();
    let vault = MockVault::open();
    let imported = import_path_inner(&vault, &root, ORIGIN, &path).unwrap();
    assert_eq!(imported.submission_id, id);
    let (items, next) = registry::list_owned(&root, None, 25).unwrap();
    assert_eq!(next, None);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].submission_id, id);
    assert_eq!(items[0].credential_ref, registry::credential_ref(&id));
    // Copy/export/manage paths work off the binding without a body.
    let exported = export_bytes(&vault, &root, ORIGIN, &id).unwrap();
    let owner = recovery::decode_recovery(&exported).unwrap();
    assert_eq!(owner.secret, secret);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn sharing_gate_blocks_measurements_but_allows_serving() {
    use crate::server::Lifecycle;
    let state = AppState::default();
    assert!(guard::ensure_idle(&state).is_ok());
    // Normal serving operation still allows sharing.
    state.server.lock().unwrap().lifecycle = Lifecycle::Ready;
    assert!(guard::ensure_idle(&state).is_ok());
    state.server.lock().unwrap().lifecycle = Lifecycle::Stopped;
    // Genuine benchmark entry points block it: the operation lock the
    // benchmark runner holds for the whole run, and tracked processes.
    let _held = state.operation.try_lock().unwrap();
    assert_eq!(
        guard::ensure_idle(&state).unwrap_err().code,
        code::MEASUREMENT_ACTIVE
    );
    drop(_held);
    *state.bench_process.lock().unwrap() =
        Some(crate::procutil::ProcessHandle::empty_for_test());
    assert_eq!(
        guard::ensure_idle(&state).unwrap_err().code,
        code::MEASUREMENT_ACTIVE
    );
    *state.bench_process.lock().unwrap() = None;
    assert!(guard::ensure_idle(&state).is_ok());
}
