use super::*;
use std::cell::Cell;

const CHILD_MODE: &str = "AIOLM_CANARY_CANCEL_PUBLIC_FIXTURE";
const CHILD_TEST: &str =
    "verify::canary_cancel_public_flow_tests::isolated_public_canary_cancellation_fixture";

thread_local! {
    static OBSERVING: Cell<bool> = const { Cell::new(false) };
    static CANCEL_NEXT_MEASUREMENT: Cell<bool> = const { Cell::new(false) };
    static MEASUREMENT_STARTS: Cell<usize> = const { Cell::new(0) };
    static RUNTIME_IDENTITY_REQUESTS: Cell<usize> = const { Cell::new(0) };
}

// Each observation is followed unconditionally by the real runtime file
// inventory. No identity, metadata or cache result is substituted.
pub(super) fn runtime_identity_requested() {
    if OBSERVING.get() {
        RUNTIME_IDENTITY_REQUESTS.set(RUNTIME_IDENTITY_REQUESTS.get() + 1);
    }
}

// This only observes actual measurement entry and raises the same flag the
// public caller passed. It does not return a fake Record or bypass a cache,
// model digest, runner, error, persistence step or cancellation check.
pub(super) fn measurement_started(cancel: Option<&Arc<AtomicBool>>) {
    if !OBSERVING.get() {
        return;
    }
    MEASUREMENT_STARTS.set(MEASUREMENT_STARTS.get() + 1);
    if CANCEL_NEXT_MEASUREMENT.replace(false) {
        cancel
            .expect("public canary fixture must pass its cancellation flag")
            .store(true, Ordering::Release);
    }
}

struct Observation;

impl Observation {
    fn begin() -> Self {
        assert!(!OBSERVING.get(), "canary observation is already installed");
        MEASUREMENT_STARTS.set(0);
        RUNTIME_IDENTITY_REQUESTS.set(0);
        CANCEL_NEXT_MEASUREMENT.set(true);
        OBSERVING.set(true);
        Self
    }

    fn count(&self) -> usize {
        MEASUREMENT_STARTS.get()
    }

    fn take_identity_requests(&self) -> usize {
        RUNTIME_IDENTITY_REQUESTS.replace(0)
    }
}

impl Drop for Observation {
    fn drop(&mut self) {
        OBSERVING.set(false);
        CANCEL_NEXT_MEASUREMENT.set(false);
        MEASUREMENT_STARTS.set(0);
        RUNTIME_IDENTITY_REQUESTS.set(0);
    }
}

// Follows the existing runtime_schema isolated-child fixture convention:
// the parent process never changes AIOLM_HOME or reads the user's cache.
struct OwnedHome {
    base: PathBuf,
    path: PathBuf,
}

impl OwnedHome {
    fn new() -> Self {
        let base = std::env::temp_dir()
            .canonicalize()
            .expect("resolve temp root");
        let path = base.join(format!("aiolm-canary-cancel-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path).expect("create owned canary fixture home");
        let path = path.canonicalize().expect("resolve created fixture home");
        assert_eq!(path.parent(), Some(base.as_path()));
        Self { base, path }
    }
}

impl Drop for OwnedHome {
    fn drop(&mut self) {
        let owned = self.path.canonicalize().expect("owned fixture home exists");
        assert_eq!(owned, self.path, "fixture root changed before cleanup");
        assert_eq!(owned.parent(), Some(self.base.as_path()));
        fs::remove_dir_all(owned).expect("remove only the owned canary fixture home");
    }
}

#[test]
fn cancelled_canary_is_not_cached_and_the_same_key_can_be_retried() {
    run_child(CHILD_TEST, "cancel-then-retry");
}

fn run_child(test: &str, mode: &str) {
    let parent_home = std::env::var_os("AIOLM_HOME");
    let home = OwnedHome::new();
    let output =
        crate::procutil::std_command(std::env::current_exe().expect("current test executable"))
            .args(["--exact", test, "--nocapture", "--test-threads=1"])
            .env("AIOLM_HOME", &home.path)
            .env(CHILD_MODE, mode)
            .output()
            .expect("spawn isolated public canary fixture");
    assert_eq!(
        std::env::var_os("AIOLM_HOME"),
        parent_home,
        "the parent environment must remain unchanged"
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "public canary fixture failed ({:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        output.status
    );
    print!("{stdout}");
    assert!(
        stdout.contains("test result: ok. 1 passed"),
        "the exact child filter must actually run one fixture:\n{stdout}"
    );
}

#[test]
fn verification_reuses_one_runtime_inventory_and_refreshes_the_next_request() {
    run_child(
        "verify::canary_cancel_public_flow_tests::isolated_public_runtime_identity_fixture",
        "identity-refresh",
    );
}

#[tokio::test(flavor = "current_thread")]
async fn isolated_public_runtime_identity_fixture() {
    let Ok(mode) = std::env::var(CHILD_MODE) else {
        return;
    };
    assert_eq!(mode, "identity-refresh");
    let home = PathBuf::from(std::env::var_os("AIOLM_HOME").expect("isolated home"));
    assert_eq!(crate::home::aiolm_home(), home);
    let cfg = AppConfig {
        active_backend: "vulkan".into(),
        active_build: "b424242".into(),
        active_model: home
            .join("synthetic-model.gguf")
            .to_string_lossy()
            .into_owned(),
        ngl: 99,
        ..Default::default()
    };
    let placement = ResolvedGpu {
        device_flag: Some("Vulkan0".into()),
        ..Default::default()
    };
    let devices = vec!["Vulkan0: Synthetic identity fixture (1024 MiB)".into()];
    let hardware = "synthetic-identity-hardware";
    let root = runtime::runtime_dir(&cfg.active_backend, &cfg.active_build).unwrap();
    let vendor = root.join(".kpack").join("synthetic-kernel.dat");
    fs::create_dir_all(vendor.parent().unwrap()).unwrap();
    fs::write(&vendor, b"first synthetic kernel").unwrap();
    fs::write(
        &cfg.active_model,
        b"synthetic metadata only, not model weights",
    )
    .unwrap();
    assert!(
        !runtime::perplexity_bin_for(&cfg.active_backend, &cfg.active_build)
            .unwrap()
            .exists()
    );
    let missing_binary = run_deep(&cfg, &placement, hardware, &devices, None)
        .await
        .unwrap_err();
    assert_eq!(missing_binary.kind, crate::error::ErrorKind::NotFound);
    assert_eq!(
        missing_binary.message,
        format!(
            "this runtime does not ship {}",
            runtime::perplexity_bin_for(&cfg.active_backend, &cfg.active_build)
                .unwrap()
                .display()
        )
    );
    let old_key = cache_key(&cfg, &placement, hardware, &devices);
    let old_deep = deep_key(&cfg, &placement, hardware, &devices);
    // Preserve the original public key's exact byte composition, separately
    // from the implementation's deep-key composition helper.
    let mut original = Sha256::new();
    original.update(b"deep\0");
    original.update(old_key.as_bytes());
    original.update([0]);
    original.update(model_identity(&cfg.active_model).as_bytes());
    original.update([0]);
    original.update(cfg.ngl.to_string().as_bytes());
    assert_eq!(old_deep, format!("{:x}", original.finalize()));

    let observation = Observation::begin();
    CANCEL_NEXT_MEASUREMENT.set(false);
    let first = ensure_verified(&cfg, &placement, hardware, &devices, None)
        .await
        .unwrap_err();
    let first_reads = observation.take_identity_requests();
    let cached = ensure_verified(&cfg, &placement, hardware, &devices, None)
        .await
        .unwrap_err();
    let cached_reads = observation.take_identity_requests();
    assert_eq!(first.message, cached.message);
    assert_eq!(first.kind, crate::error::ErrorKind::NotFound);
    assert_eq!(cached.kind, crate::error::ErrorKind::Validation);
    assert_eq!(observation.count(), 1);

    // A deterministic size change avoids mtime granularity and sleeping.
    fs::write(&vendor, b"second, longer synthetic kernel payload").unwrap();
    let new_key = cache_key(&cfg, &placement, hardware, &devices);
    let new_deep = deep_key(&cfg, &placement, hardware, &devices);
    let direct_reads = observation.take_identity_requests();
    assert_ne!(old_key, new_key);
    assert_ne!(old_deep, new_deep);
    let refreshed = ensure_verified(&cfg, &placement, hardware, &devices, None)
        .await
        .unwrap_err();
    let refreshed_reads = observation.take_identity_requests();
    assert_eq!(observation.count(), 2);
    let cache = load_cache().unwrap();
    assert_eq!(cache.entries.len(), 2);
    assert_eq!(cache.entries[&old_key].verdict, Verdict::Unsupported);
    assert_eq!(cache.entries[&new_key].verdict, Verdict::Unsupported);
    assert_eq!(
        first.message,
        refusal(&old_key, &cache.entries[&old_key]).message
    );
    assert_eq!(
        refreshed.message,
        refusal(&new_key, &cache.entries[&new_key]).message
    );
    assert_eq!(refreshed.kind, crate::error::ErrorKind::NotFound);

    fs::write(&cfg.active_model, b"changed synthetic model metadata").unwrap();
    let changed_weights = deep_key(&cfg, &placement, hardware, &devices);
    assert_ne!(new_deep, changed_weights);
    assert_eq!(new_key, cache_key(&cfg, &placement, hardware, &devices));
    let mut shallower = cfg.clone();
    shallower.ngl = 50;
    assert_eq!(
        new_key,
        cache_key(&shallower, &placement, hardware, &devices)
    );
    assert_ne!(
        changed_weights,
        deep_key(&shallower, &placement, hardware, &devices)
    );
    let deep_failure = record(Verdict::Fail, None, "synthetic cached deep failure");
    store_deep(&changed_weights, deep_failure.clone()).unwrap();
    observation.take_identity_requests();
    let deep_refusal = ensure_verified(&cfg, &placement, hardware, &devices, None)
        .await
        .unwrap_err();
    let deep_reads = observation.take_identity_requests();
    assert_eq!(deep_refusal.kind, crate::error::ErrorKind::Validation);
    assert_eq!(deep_refusal, refusal(&changed_weights, &deep_failure));
    allow_override(&new_key).unwrap();
    assert!(ensure_verified(&cfg, &placement, hardware, &devices, None)
        .await
        .is_ok());
    let override_reads = observation.take_identity_requests();
    let mut host = cfg.clone();
    host.ngl = 0;
    assert!(ensure_verified(&host, &placement, hardware, &devices, None)
        .await
        .is_ok());
    let host_reads = observation.take_identity_requests();
    assert_eq!(observation.count(), 2);
    assert!(!home.join("verification").exists());
    println!("RUNTIME_IDENTITY_PUBLIC_FLOW reads=[{first_reads},{cached_reads},{refreshed_reads},{deep_reads},{override_reads},{host_reads}] direct_reads={direct_reads} measurement_starts={} old_key={old_key} new_key={new_key} old_deep={old_deep} new_deep={new_deep} first={first:?} cached={cached:?} refreshed={refreshed:?} deep_refusal={deep_refusal:?}", observation.count());
    assert_eq!(direct_reads, 2, "standalone public keys remain fresh");
    assert_eq!(
        [
            first_reads,
            cached_reads,
            refreshed_reads,
            deep_reads,
            override_reads,
            host_reads
        ],
        [1, 1, 1, 1, 1, 0],
        "one current runtime inventory per public verification request"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn isolated_public_canary_cancellation_fixture() {
    let Ok(mode) = std::env::var(CHILD_MODE) else {
        return;
    };
    assert_eq!(mode, "cancel-then-retry");
    let home = PathBuf::from(std::env::var_os("AIOLM_HOME").expect("isolated home"));
    assert!(home.is_absolute() && home.is_dir());
    assert_eq!(crate::home::aiolm_home(), home);
    assert!(!home.join("verification.json").exists());
    assert!(!home.join("verification").exists());
    assert!(!home.join("runtimes").exists());

    let cfg = AppConfig {
        active_backend: "vulkan".into(),
        active_build: "b424242".into(),
        active_model: home
            .join("synthetic-model.gguf")
            .to_string_lossy()
            .into_owned(),
        ngl: 99,
        ..Default::default()
    };
    let placement = ResolvedGpu {
        device_flag: Some("Vulkan0".into()),
        ..Default::default()
    };
    let devices = vec!["Vulkan0: Synthetic canary fixture (1024 MiB)".into()];
    let hardware = "synthetic-canary-hardware";
    let key = cache_key(&cfg, &placement, hardware, &devices);
    assert_eq!(key.len(), 64);
    assert!(!cfg.active_model.is_empty());
    assert!(!Path::new(&cfg.active_model).exists());
    assert!(
        !runtime::perplexity_bin_for(&cfg.active_backend, &cfg.active_build)
            .unwrap()
            .exists()
    );

    let cancel = Arc::new(AtomicBool::new(false));
    let observation = Observation::begin();
    let cancelled_error = ensure_verified(&cfg, &placement, hardware, &devices, Some(&cancel))
        .await
        .expect_err("a cancelled/unverified launch must not be accepted");
    assert!(cancel.load(Ordering::Acquire));
    let starts_after_cancel = observation.count();
    let after_cancel = load_cache().unwrap();
    let cancelled_entry = after_cancel.entries.get(&key).cloned();
    let cache_after_cancel = fs::read_to_string(home.join("verification.json")).ok();

    // Complete both retries before checking persistence so a failure retains
    // evidence about the same-key cache path.
    cancel.store(false, Ordering::Release);
    assert_eq!(key, cache_key(&cfg, &placement, hardware, &devices));
    let retry_error = ensure_verified(&cfg, &placement, hardware, &devices, Some(&cancel))
        .await
        .expect_err("missing synthetic tool remains a completed Unsupported result");
    let starts_after_retry = observation.count();
    let after_retry = load_cache().unwrap();
    let retry_entry = after_retry.entries.get(&key).cloned();

    // A completed Unsupported result retains its existing caching policy.
    // A third identical call must use it, and must not measure again.
    let cached_error = ensure_verified(&cfg, &placement, hardware, &devices, Some(&cancel))
        .await
        .expect_err("cached Unsupported must still refuse the launch");
    let starts_after_cached_call = observation.count();
    println!(
        "CANARY_CANCEL_PUBLIC_FLOW cancelled_persisted={} starts=[{starts_after_cancel},{starts_after_retry},{starts_after_cached_call}] cancelled_error={cancelled_error:?} retry_error={retry_error:?} cached_error={cached_error:?} cache_after_cancel={cache_after_cancel:?}",
        cancelled_entry.is_some()
    );

    assert_eq!(
        starts_after_cancel, 1,
        "public path must enter real measure"
    );
    assert!(
        cancelled_entry.is_none(),
        "cancellation must not persist a numerical verdict: {cancelled_entry:?}"
    );
    assert!(
        cache_after_cancel.is_none(),
        "an empty isolated cache must stay unwritten after cancellation"
    );
    assert_eq!(cancelled_error.kind, crate::error::ErrorKind::Cancelled);
    assert_eq!(cancelled_error.message, "server start cancelled");
    assert_eq!(
        starts_after_retry, 2,
        "same-key retry must reach measure again"
    );
    let retry_entry = retry_entry.expect("completed Unsupported remains cached");
    assert_eq!(retry_entry.verdict, Verdict::Unsupported);
    assert!(retry_entry.detail.contains("does not ship"));
    assert_eq!(starts_after_cached_call, 2);
    assert_eq!(retry_error.message, cached_error.message);
    assert_eq!(retry_error.kind, crate::error::ErrorKind::NotFound);
    assert_eq!(cached_error.kind, crate::error::ErrorKind::Validation);
    assert_eq!(key, cache_key(&cfg, &placement, hardware, &devices));
    assert!(!cancel.load(Ordering::Acquire));
    assert!(
        !home.join("verification").exists(),
        "no canary download/probe text"
    );
    assert!(
        !home.join("runtimes").exists(),
        "runtime lookup stays read-only"
    );
    assert!(!Path::new(&cfg.active_model).exists());
}

#[test]
fn launch_refusal_skips_automatic_canary_and_honors_deep_failures_and_overrides() {
    run_child(
        "verify::canary_cancel_public_flow_tests::isolated_public_launch_refusal_fixture",
        "launch-refusal",
    );
}

#[tokio::test(flavor = "current_thread")]
async fn isolated_public_launch_refusal_fixture() {
    let Ok(mode) = std::env::var(CHILD_MODE) else {
        return;
    };
    assert_eq!(mode, "launch-refusal");
    let home = PathBuf::from(std::env::var_os("AIOLM_HOME").expect("isolated home"));
    assert_eq!(crate::home::aiolm_home(), home);

    let model = home.join("synthetic-model.gguf");
    fs::write(&model, b"synthetic metadata only").unwrap();
    let cfg = AppConfig {
        active_backend: "vulkan".into(),
        active_build: "b424242".into(),
        active_model: model.to_string_lossy().into_owned(),
        ngl: 99,
        ..Default::default()
    };
    let placement = ResolvedGpu {
        device_flag: Some("Vulkan0".into()),
        ..Default::default()
    };
    let placement_alt = ResolvedGpu {
        device_flag: Some("Vulkan1".into()),
        ..Default::default()
    };
    let devices = vec![
        "Vulkan0: Synthetic GPU 0 (1024 MiB)".into(),
        "Vulkan1: Synthetic GPU 1 (1024 MiB)".into(),
    ];
    let hardware = "synthetic-launch-refusal-hardware";

    let observation = Observation::begin();
    assert!(launch_refusal(&cfg, &placement, hardware, &devices).is_ok());
    assert_eq!(observation.take_identity_requests(), 0);
    assert_eq!(observation.count(), 0);
    assert!(!home.join("verification.json").exists());
    assert!(!home.join("verification").exists());

    let key = cache_key(&cfg, &placement, hardware, &devices);
    let deep = deep_key(&cfg, &placement, hardware, &devices);
    let key_alt = cache_key(&cfg, &placement_alt, hardware, &devices);
    let deep_alt = deep_key(&cfg, &placement_alt, hardware, &devices);
    observation.take_identity_requests();

    // Canary failures/unsupported records alone do not block or trigger measurement.
    store(
        &key,
        record(Verdict::Fail, Some(25.0), "synthetic canary fail"),
    )
    .unwrap();
    store(
        &key_alt,
        record(Verdict::Unsupported, None, "synthetic canary unsupported"),
    )
    .unwrap();
    assert!(launch_refusal(&cfg, &placement, hardware, &devices).is_ok());
    assert!(launch_refusal(&cfg, &placement_alt, hardware, &devices).is_ok());
    assert_eq!(observation.take_identity_requests(), 0);
    assert_eq!(observation.count(), 0);

    // Stored deep failures refuse launch unless overridden by deep or canary key,
    // including when consuming a matching preflight handoff without re-probing.
    let deep_failure = record(Verdict::Fail, None, "synthetic deep failure");
    store_deep(&deep, deep_failure.clone()).unwrap();
    let err = launch_refusal(&cfg, &placement, hardware, &devices).unwrap_err();
    assert_eq!(err.kind, crate::error::ErrorKind::Validation);
    assert_eq!(err, refusal(&deep, &deep_failure));
    assert_eq!(observation.count(), 0);

    let handoff_state = crate::state::AppState::default();
    let mut normalized = cfg.clone();
    normalized.normalize();
    let handoff_caps = crate::runtime::RuntimeCapabilities {
        backend: cfg.active_backend.clone(),
        build: cfg.active_build.clone(),
        executable: "llama-server".into(),
        state: "available".into(),
        version: "test".into(),
        flags: vec!["--model".into()],
        server_help: "--model FILE".into(),
        supports_dflash: false,
        devices: devices.clone(),
        diagnostics: vec![],
        bench_available: false,
    };
    handoff_state
        .launch_jobs
        .store_handoff(
            "handoff-deep-fail",
            crate::launch_jobs::PreflightHandoff {
                execution: crate::config::execution::snapshot(&normalized),
                gpu: placement.clone(),
                capabilities: Some(handoff_caps.clone()),
                hardware_fingerprint: Some(hardware.to_owned()),
                completed_at: std::time::Instant::now(),
                lease: None,
            },
        )
        .unwrap();
    let cancel = Arc::new(AtomicBool::new(false));
    let handoff_err = crate::commands::server::prepare_launch_for_operation(
        &handoff_state,
        cfg.clone(),
        false,
        &cancel,
        Some("handoff-deep-fail"),
    )
    .await
    .err()
    .expect("matching handoff must still honor stored Llama deep failure");
    assert_eq!(handoff_err, refusal(&deep, &deep_failure));
    assert_eq!(observation.count(), 0);

    // Host-only launch still skips deep check without inspecting runtime files.
    let mut host = cfg.clone();
    host.ngl = 0;
    observation.take_identity_requests();
    assert!(launch_refusal(&host, &placement, hardware, &devices).is_ok());
    assert_eq!(observation.take_identity_requests(), 0);

    allow_override(&deep).unwrap();
    assert!(launch_refusal(&cfg, &placement, hardware, &devices).is_ok());
    handoff_state
        .launch_jobs
        .store_handoff(
            "handoff-deep-overridden",
            crate::launch_jobs::PreflightHandoff {
                execution: crate::config::execution::snapshot(&normalized),
                gpu: placement.clone(),
                capabilities: Some(handoff_caps),
                hardware_fingerprint: Some(hardware.to_owned()),
                completed_at: std::time::Instant::now(),
                lease: None,
            },
        )
        .unwrap();
    let prepared = crate::commands::server::prepare_launch_for_operation(
        &handoff_state,
        cfg.clone(),
        false,
        &cancel,
        Some("handoff-deep-overridden"),
    )
    .await
    .expect("overridden matching handoff must succeed without re-probing");
    assert_eq!(prepared.gpu, placement);
    assert_eq!(observation.count(), 0);

    let deep_alt_failure = record(Verdict::Fail, None, "synthetic alt deep failure");
    store_deep(&deep_alt, deep_alt_failure.clone()).unwrap();
    let alt_err = launch_refusal(&cfg, &placement_alt, hardware, &devices).unwrap_err();
    assert_eq!(alt_err.kind, crate::error::ErrorKind::Validation);
    assert_eq!(alt_err, refusal(&deep_alt, &deep_alt_failure));
    allow_override(&key_alt).unwrap();
    assert!(launch_refusal(&cfg, &placement_alt, hardware, &devices).is_ok());
    assert_eq!(observation.count(), 0);
}
