use super::*;
use crate::config::SplitMode;

struct CacheArea(PathBuf);

impl CacheArea {
    fn new() -> Self {
        let root =
            std::env::temp_dir().join(format!("aiolm-verification-cache-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        Self(root)
    }

    fn path(&self) -> PathBuf {
        self.0.join("verification.json")
    }
}

impl Drop for CacheArea {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn verification_runs_keep_separate_inputs_and_remove_their_outputs() {
    let area = CacheArea::new();
    let first = RunFiles::new_in(&area.0).unwrap();
    let second = RunFiles::new_in(&area.0).unwrap();
    assert_ne!(first.text(), second.text());
    let first_root = first.0.clone();
    let second_root = second.0.clone();
    for files in [&first, &second] {
        assert_eq!(fs::read_to_string(files.text()).unwrap(), PROBE_TEXT);
        fs::write(files.0.join("baseline.logits"), b"synthetic baseline").unwrap();
        fs::write(
            files.0.join("deep-baseline.logits"),
            b"synthetic deep baseline",
        )
        .unwrap();
    }
    drop(first);
    assert!(!first_root.exists());
    assert!(second.text().exists());
    drop(second);
    assert!(!second_root.exists());
}

#[test]
fn an_unreadable_cache_is_not_replaced_by_a_new_verdict() {
    let area = CacheArea::new();
    let path = area.path();
    fs::create_dir(&path).unwrap();
    assert_eq!(
        read_cache(&path).err().unwrap().kind,
        crate::error::ErrorKind::Internal
    );
    assert!(update_cache(&path, |_| {}).is_err());
    assert!(path.is_dir());
}

#[test]
fn a_malformed_cache_is_preserved_before_verification_can_run_again() {
    let area = CacheArea::new();
    let path = area.path();
    let original = b"{ existing verdict data interrupted";
    fs::write(&path, original).unwrap();
    assert!(read_cache(&path).unwrap().entries.is_empty());
    assert!(!path.exists());
    let backups = fs::read_dir(&area.0)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect::<Vec<_>>();
    assert_eq!(backups.len(), 1);
    assert_eq!(fs::read(&backups[0]).unwrap(), original);
    update_cache(&path, |cache| {
        cache
            .entries
            .insert("new".into(), record(Verdict::Pass, None, "new result"));
    })
    .unwrap();
    assert_eq!(read_cache(&path).unwrap().entries.len(), 1);
    assert_eq!(fs::read(&backups[0]).unwrap(), original);
    for _ in 0..4 {
        fs::write(&path, original).unwrap();
        assert!(read_cache(&path).unwrap().entries.is_empty());
    }
    assert_eq!(fs::read_dir(&area.0).unwrap().count(), 3);
}

#[test]
fn concurrent_cache_updates_preserve_every_verdict_and_override() {
    let area = CacheArea::new();
    let path = Arc::new(area.path());
    let writers = (0..8)
        .map(|index| {
            let path = path.clone();
            std::thread::spawn(move || {
                update_cache(&path, |cache| {
                    let key = format!("synthetic-{index}");
                    cache
                        .entries
                        .insert(key.clone(), record(Verdict::Fail, None, "measured failure"));
                    cache.overrides.push(key);
                })
                .unwrap();
            })
        })
        .collect::<Vec<_>>();
    for writer in writers {
        writer.join().unwrap();
    }
    let cache = read_cache(&path).unwrap();
    assert_eq!(cache.entries.len(), 8);
    assert_eq!(cache.overrides.len(), 8);
    assert!(cache
        .entries
        .values()
        .all(|record| record.verdict == Verdict::Fail));
}

#[test]
fn cancelled_deep_pass_does_not_replace_an_existing_verdict() {
    let cancel = Arc::new(AtomicBool::new(true));
    let original = record(Verdict::Pass, Some(1.0), "Existing measured result");
    let mut stored = original.clone();
    let interrupted = record(Verdict::Unsupported, None, "Host pass interrupted");
    let error = finish_deep(interrupted, Some(&cancel), |outcome| {
        stored = outcome;
        Ok(())
    })
    .unwrap_err();
    assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
    assert_eq!(error.message, "deep verification cancelled");
    assert_eq!(stored.detail, original.detail);
    assert!(matches!(stored.verdict, Verdict::Pass));
    cancel.store(false, Ordering::Release);
    let measured = record(
        Verdict::Unsupported,
        None,
        "Runtime has no comparison backend",
    );
    let completed = finish_deep(measured.clone(), Some(&cancel), |outcome| {
        stored = outcome;
        Ok(())
    })
    .unwrap();
    assert_eq!(completed.detail, measured.detail);
    assert_eq!(stored.detail, measured.detail);
}

#[tokio::test]
async fn deep_verification_requires_a_device_placement_and_a_selected_model() {
    let cfg = AppConfig::default();
    let host = run_deep(&cfg, &placement("none"), "hardware", &[], None)
        .await
        .unwrap_err();
    assert_eq!(host.kind, crate::error::ErrorKind::Validation);
    assert_eq!(host.message, "deep verification compares a device placement against the host, so there is nothing to compare for a host-only configuration");

    let cfg = AppConfig {
        active_backend: "vulkan".into(),
        ngl: 99,
        active_model: String::new(),
        ..Default::default()
    };
    let missing_model = run_deep(&cfg, &placement("Vulkan0"), "hardware", &[], None)
        .await
        .unwrap_err();
    assert_eq!(missing_model.kind, crate::error::ErrorKind::Validation);
    assert_eq!(
        missing_model.message,
        "select a model before running deep verification"
    );
}

fn placement(devices: &str) -> ResolvedGpu {
    ResolvedGpu {
        device_flag: Some(devices.into()),
        ..ResolvedGpu::default()
    }
}

#[test]
fn reads_the_statistics_and_reference_score_from_real_tool_output() {
    // Verbatim from llama-perplexity b11026.
    let output = "====== Perplexity statistics ======\nMean PPL(Q)                   :  45.910556 ±  11.862727\nMean PPL(base)                :  28.622108 ±   6.505030\nMean PPL(Q)/PPL(base)         :   1.604024 ±   0.213186\n\n====== KL divergence statistics ======\nMean    KLD:   1.083187 ±   0.125368\nMedian  KLD:   0.029481\n";
    assert_eq!(parse_ratio(output), Some(1.604024));
    assert_eq!(parse_median_kld(output), Some(0.029481));
    assert_eq!(parse_ratio("nothing to see"), None);
    assert_eq!(parse_median_kld("nothing to see"), None);
    assert_eq!(
        parse_final_ppl("Final estimate: PPL = 35.2426 +/- 8.96873"),
        Some(35.2426)
    );
    assert_eq!(parse_final_ppl("no estimate here"), None);
}

#[test]
fn the_canary_verdict_follows_divergence_not_the_perplexity_ratio() {
    // Measured on the canary: one ROCm device, then two Vulkan devices.
    for healthy in [0.001908, 0.001867] {
        assert_eq!(decide(healthy, 0.99, None), Verdict::Pass, "{healthy}");
    }
    // The two-device ROCm placement already proven to produce wrong text.
    // Its perplexity ratio alone is only 2.687, which the ratio limit of 10
    // would wave through, so the median divergence has to be what decides.
    assert_eq!(decide(0.666306, 2.493472, None), Verdict::Fail);
    assert_eq!(decide(0.001908, 2.493472, None), Verdict::Pass);
    // The large-model blow-up trips either criterion on its own.
    assert_eq!(decide(21.082850, 230_173_867.0, None), Verdict::Fail);
    assert_eq!(decide(0.001, 230_173_867.0, None), Verdict::Fail);
    for broken in [f64::NAN, f64::INFINITY] {
        assert_eq!(decide(broken, 0.99, None), Verdict::Fail);
        assert_eq!(decide(0.001, broken, None), Verdict::Fail);
    }
}

#[test]
fn calibration_tightens_the_limit_without_ever_loosening_it() {
    // This machine's measured single-device drift.
    let drift = Some(0.001908);
    // 20x of it is well under the fixed limit, so calibration tightens.
    assert!(limit_for(drift) < MAX_MEDIAN_KLD);
    // The healthy two-device placement still passes the tighter limit,
    // and the corrupted one fails it by a wide margin.
    assert_eq!(decide(0.001867, 0.99, drift), Verdict::Pass);
    assert_eq!(decide(0.666306, 2.493472, drift), Verdict::Fail);
    // A machine that drifts more is judged more leniently, but never past
    // the fixed ceiling, and a degenerate calibration cannot disable it.
    assert!(limit_for(Some(1.0)) <= MAX_MEDIAN_KLD);
    assert_eq!(limit_for(Some(0.0)), CALIBRATION_FLOOR);
    assert_eq!(limit_for(Some(f64::NAN)), MAX_MEDIAN_KLD);
    assert_eq!(limit_for(None), MAX_MEDIAN_KLD);
}

#[test]
fn a_deep_verdict_is_tied_to_the_weights_it_actually_measured() {
    let cfg = AppConfig {
        active_backend: "rocm".into(),
        active_build: "b11026".into(),
        active_model: "models/a.gguf".into(),
        ngl: 99,
        ..Default::default()
    };
    let devices = vec!["ROCm0: AMD Radeon AI PRO R9700 (32624 MiB)".to_string()];
    let placement = placement("ROCm0,ROCm1");
    let base = deep_key(&cfg, &placement, "fingerprint", &devices);

    // A deep verdict must never be confused with the canary verdict.
    assert_ne!(base, cache_key(&cfg, &placement, "fingerprint", &devices));
    // Different weights are a different measurement...
    let mut other_model = cfg.clone();
    other_model.active_model = "models/b.gguf".into();
    assert_ne!(
        base,
        deep_key(&other_model, &placement, "fingerprint", &devices)
    );
    // ...and so is a different offload depth, which the canary key buckets.
    let mut shallower = cfg.clone();
    shallower.ngl = 20;
    assert_ne!(
        base,
        deep_key(&shallower, &placement, "fingerprint", &devices)
    );
    assert_eq!(
        cache_key(&cfg, &placement, "fingerprint", &devices),
        cache_key(&shallower, &placement, "fingerprint", &devices)
    );
    assert_eq!(base, deep_key(&cfg, &placement, "fingerprint", &devices));
}

#[test]
fn the_deep_pass_mirrors_the_placement_it_is_asked_to_verify() {
    let mut placement = placement("ROCm0,ROCm1");
    placement.split_mode = SplitMode::Row.as_flag_value();
    placement.main_gpu_index = Some(1);
    placement.tensor_split = vec![3.0, 1.0];
    let args = placement_args(&placement);
    for expected in [
        ["--device", "ROCm0,ROCm1"],
        ["--split-mode", "row"],
        ["--main-gpu", "1"],
        ["--tensor-split", "3,1"],
    ] {
        let at = args
            .iter()
            .position(|arg| arg == expected[0])
            .unwrap_or_else(|| panic!("{} missing", expected[0]));
        assert_eq!(args[at + 1], expected[1]);
    }
    assert!(placement_args(&ResolvedGpu::default()).is_empty());
}

#[test]
fn an_override_only_accepts_a_key_this_gate_could_have_printed() {
    // The refusal prints a 64-character hex key. Anything else is a typo or
    // a guess, and silently storing it would leave the user believing they
    // had unblocked a launch that is still going to be refused.
    let key = cache_key(
        &AppConfig {
            active_backend: "rocm".into(),
            active_build: "b11026".into(),
            ngl: 99,
            ..Default::default()
        },
        &placement("ROCm0,ROCm1"),
        "fingerprint",
        &[],
    );
    assert_eq!(key.len(), 64);
    assert!(key.chars().all(|value| value.is_ascii_hexdigit()));
    for rejected in ["", "yes", &key[..63], &format!("{key}0"), &"z".repeat(64)] {
        let error = allow_override(rejected).unwrap_err();
        assert_eq!(
            error.kind,
            crate::error::ErrorKind::Validation,
            "{rejected}"
        );
        assert_eq!(error.message, "that is not a verification override key");
    }
}

#[test]
fn a_runtime_whose_own_host_pass_is_wrong_cannot_be_the_oracle() {
    // Both builds measured scored exactly this on the pinned canary.
    assert!(reference_is_usable(REFERENCE_PPL_EXPECTED));
    // Ample room for another CPU's arithmetic.
    assert!(reference_is_usable(REFERENCE_PPL_EXPECTED * 1.5));
    assert!(reference_is_usable(REFERENCE_PPL_EXPECTED / 1.5));
    // A host path that is actually broken lands nowhere near it.
    assert!(!reference_is_usable(153_092.3));
    assert!(!reference_is_usable(3661.8301));
    assert!(!reference_is_usable(12.0));
    assert!(!reference_is_usable(f64::NAN));
    assert!(!reference_is_usable(0.0));
}

#[test]
fn counts_only_the_devices_that_actually_received_weights() {
    // Verbatim from a two-device load at -lv 5.
    let output = "0.00.669 I load_tensors:   CPU_Mapped model buffer size =     4.94 MiB\n0.00.669 I load_tensors:      Vulkan0 model buffer size =     2.14 MiB\n0.00.669 I load_tensors:      Vulkan1 model buffer size =    10.41 MiB\n";
    assert_eq!(devices_holding_weights(output), vec!["Vulkan0", "Vulkan1"]);
    // A runtime that ignored the second device must not look verified.
    let single = "0.00.669 I load_tensors:      ROCm0 model buffer size =    12.55 MiB\n";
    assert_eq!(devices_holding_weights(single), vec!["ROCm0"]);
    assert!(devices_holding_weights("no load lines here").is_empty());
}

#[test]
fn the_key_separates_every_value_that_changes_the_computation() {
    let cfg = AppConfig {
        active_backend: "rocm".into(),
        active_build: "b11026".into(),
        ngl: 99,
        ..Default::default()
    };
    let devices = vec!["ROCm0: AMD Radeon AI PRO R9700 (32624 MiB)".to_string()];
    let base = cache_key(&cfg, &placement("ROCm0,ROCm1"), "fingerprint", &devices);

    // A different GPU selection is a different measurement.
    assert_ne!(
        base,
        cache_key(&cfg, &placement("ROCm0"), "fingerprint", &devices)
    );
    // So is a different machine, runtime build, or device listing.
    assert_ne!(
        base,
        cache_key(&cfg, &placement("ROCm0,ROCm1"), "other", &devices)
    );
    let mut newer = cfg.clone();
    newer.active_build = "b11028".into();
    assert_ne!(
        base,
        cache_key(&newer, &placement("ROCm0,ROCm1"), "fingerprint", &devices)
    );
    assert_ne!(
        base,
        cache_key(&cfg, &placement("ROCm0,ROCm1"), "fingerprint", &[])
    );
    // And so is a split that moves tensors differently.
    let mut split = placement("ROCm0,ROCm1");
    split.split_mode = SplitMode::Row.as_flag_value();
    assert_ne!(base, cache_key(&cfg, &split, "fingerprint", &devices));
    let mut ratios = placement("ROCm0,ROCm1");
    ratios.tensor_split = vec![3.0, 1.0];
    assert_ne!(base, cache_key(&cfg, &ratios, "fingerprint", &devices));
    // Repeating the same inputs must reuse the same verdict.
    assert_eq!(
        base,
        cache_key(&cfg, &placement("ROCm0,ROCm1"), "fingerprint", &devices)
    );
}

#[test]
fn replacing_vendor_libraries_invalidates_verdicts_for_the_same_engine_build() {
    let cfg = AppConfig::default();
    let placement = placement("ROCm0,ROCm1");
    let before = cache_key_with_runtime_identity(&cfg, &placement, "hardware", &[], "old-vendor");
    let after = cache_key_with_runtime_identity(&cfg, &placement, "hardware", &[], "fixed-vendor");
    assert_ne!(before, after);
    assert_eq!(
        after,
        cache_key_with_runtime_identity(&cfg, &placement, "hardware", &[], "fixed-vendor")
    );
}

#[test]
fn host_only_launches_have_nothing_to_compare() {
    let mut cfg = AppConfig {
        active_backend: "rocm".into(),
        active_build: "b11026".into(),
        ngl: 99,
        ..Default::default()
    };
    assert!(uses_accelerator(&cfg, &placement("ROCm0")));
    assert!(!uses_accelerator(&cfg, &placement("none")));
    cfg.ngl = 0;
    assert!(!uses_accelerator(&cfg, &placement("ROCm0")));
    cfg.ngl = 99;
    cfg.active_backend = "cpu".into();
    assert!(!uses_accelerator(&cfg, &ResolvedGpu::default()));
}

#[test]
fn both_passes_disable_fitting_because_the_tool_aborts_otherwise() {
    let args = common_args("model.gguf", "probe.txt");
    let fit = args
        .iter()
        .position(|arg| *arg == "--fit")
        .expect("fit flag");
    assert_eq!(args.get(fit + 1), Some(&"off"));
}

#[tokio::test]
async fn canary_waiter_honors_cancellation_and_reuses_completed_file() {
    let area = CacheArea::new();
    let canary = area.0.join("canary.gguf");
    let bytes = b"synthetic canary weights";
    let sha256 = {
        let mut hasher = Sha256::new();
        hasher.update(bytes);
        format!("{:x}", hasher.finalize())
    };

    let held = CANARY_DOWNLOAD_LOCK.lock().await;
    let cancel = Arc::new(AtomicBool::new(false));
    let cancel_for_waiter = cancel.clone();
    let path_for_waiter = canary.clone();
    let sha_for_waiter = sha256.clone();
    let cancelled_waiter = tokio::spawn(async move {
        ensure_canary_at(
            "https://huggingface.co/unused",
            &path_for_waiter,
            &sha_for_waiter,
            bytes.len() as u64,
            Some(&cancel_for_waiter),
        )
        .await
    });
    tokio::task::yield_now().await;
    cancel.store(true, Ordering::Release);
    let err = tokio::time::timeout(Duration::from_secs(2), cancelled_waiter)
        .await
        .expect("cancelled waiter must not block on canary lock")
        .unwrap()
        .unwrap_err();
    assert_eq!(err.kind, crate::error::ErrorKind::Cancelled);

    // A non-cancelled waiter unblocks when the first owner writes the verified file
    // and reuses it under the lock instead of starting a second download.
    let path_for_reuse = canary.clone();
    let sha_for_reuse = sha256.clone();
    let reuse_waiter = tokio::spawn(async move {
        ensure_canary_at(
            "http://invalid-host.local/should-not-be-called",
            &path_for_reuse,
            &sha_for_reuse,
            bytes.len() as u64,
            None,
        )
        .await
    });
    tokio::task::yield_now().await;
    fs::write(&canary, bytes).unwrap();
    drop(held);
    reuse_waiter
        .await
        .unwrap()
        .expect("waiter must reuse file created by lock holder");
}
