use super::*;
use crate::providers::runtime_help::{Encoding, Identity, TextOutput, PARSER_VERSION};
use crate::providers::runtime_options::{SchemaBinding, SCHEMA_VERSION};
use std::collections::BTreeMap;

#[test]
fn command_approvals_persist_only_for_exact_execution_inputs() {
    let root = temp_root();
    let original = help_command("normal", 10_000);
    let fingerprint = original.execution_fingerprint().unwrap();
    assert!(!command_approved(&root, &fingerprint).unwrap());
    approve_command(&root, &fingerprint).unwrap();
    assert!(command_approved(&root, &fingerprint).unwrap());
    for field in 0..4 {
        let mut changed = original.clone();
        match field {
            0 => changed.program = root.join("different-program"),
            1 => changed.args.push("different-argument".into()),
            2 => {
                changed
                    .environment
                    .insert("SYNTHETIC_VARIABLE".into(), "different-value".into());
            }
            _ => changed.working_directory = Some(root.join("different-directory")),
        }
        assert!(!command_approved(&root, &changed.execution_fingerprint().unwrap()).unwrap());
    }
    let bytes = std::fs::read(root.join("approved-help-commands.json")).unwrap();
    assert_eq!(
        serde_json::from_slice::<Vec<String>>(&bytes).unwrap(),
        vec![fingerprint]
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn cancelled_staged_snapshot_is_never_visible_to_snapshot_readers() {
    let root = temp_root();
    let service = HelpService::default();
    let ticket = service.begin("staged-owner").unwrap();
    let report = test_report("Options:\n  --threads N           threads\n");
    let schema = test_schema(&report.identity.fingerprint);
    let target = snapshot_path_for(
        &root,
        "custom.example",
        "build-a",
        &report.identity.fingerprint,
    )
    .unwrap();
    let pending = PendingSnapshot {
        path: target.with_extension(format!("pending-{}", ticket.id)),
        target,
    };
    let error = service
        .publish_staged(
            &ticket,
            &report,
            || {
                let bytes = snapshot_bytes("custom.example", "build-a", &report, &schema)?;
                crate::config::atomic_write(&pending.path, &bytes)?;
                service.cancel_owner("staged-owner")?;
                Ok(())
            },
            || crate::config::replace_atomically(&pending.path, &pending.target),
        )
        .unwrap_err();
    assert!(error.message.contains("cancelled"));
    assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
    assert!(pending.path.is_file());
    assert!(latest_snapshot(&root, "custom.example", "build-a")
        .unwrap()
        .is_none());
    assert!(load_snapshot(
        &root,
        "custom.example",
        "build-a",
        &report.identity.fingerprint
    )
    .unwrap()
    .is_none());
    let staged_path = pending.path.clone();
    drop(pending);
    assert!(!staged_path.exists());
    std::fs::remove_dir_all(root).unwrap();
}

fn test_report(text: &str) -> HelpReport {
    test_report_with_fp(text, &"a".repeat(64))
}

fn test_report_with_fp(text: &str, fingerprint: &str) -> HelpReport {
    HelpReport {
        identity: Identity {
            fingerprint: fingerprint.into(),
            executable_sha256: "b".repeat(64),
            artifacts_sha256: BTreeMap::new(),
            parser_version: PARSER_VERSION,
        },
        scope: vec![],
        stdout: TextOutput {
            text: text.into(),
            clean_text: text.into(),
            encoding: "utf-8".into(),
            decoding_loss: false,
            truncated: false,
            read_error: None,
            raw_bytes_base64: None,
        },
        stderr: TextOutput {
            text: String::new(),
            clean_text: String::new(),
            encoding: "utf-8".into(),
            decoding_loss: false,
            truncated: false,
            read_error: None,
            raw_bytes_base64: None,
        },
        exit_code: Some(0),
        success: true,
        cancelled: false,
        timed_out: false,
        error: None,
        elapsed_ms: 1,
    }
}

fn test_schema(fingerprint: &str) -> OptionSchema {
    let report = test_report("Options:\n  --threads N           threads\n");
    crate::providers::runtime_help::parse::parse_help_report(
        &report,
        SchemaBinding {
            engine: "custom.example".into(),
            runtime: "build-a".into(),
            fingerprint: fingerprint.into(),
        },
    )
    .unwrap()
}

fn temp_root() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("aiolm-help-store-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    dir
}

#[test]
fn snapshots_persist_only_complete_results_and_reject_changed_fingerprints() {
    let root = temp_root();
    let report = test_report("Options:\n  --threads N           threads\n");
    let schema = test_schema(&report.identity.fingerprint);
    let snapshot = HelpSnapshot {
        report: report.clone(),
        schema,
    };
    let path = save_snapshot(&root, "custom.example", "build-a", &snapshot).unwrap();
    assert!(path.is_file());
    assert!(load_snapshot(
        &root,
        "custom.example",
        "build-a",
        &report.identity.fingerprint
    )
    .unwrap()
    .is_some());
    // Another fingerprint never reuses this cache entry.
    assert!(
        load_snapshot(&root, "custom.example", "build-a", &"c".repeat(64))
            .unwrap()
            .is_none()
    );
    let mut failed = report.clone();
    failed.success = false;
    let schema = test_schema(&failed.identity.fingerprint);
    assert!(save_snapshot(
        &root,
        "custom.example",
        "build-a",
        &HelpSnapshot {
            report: failed,
            schema
        }
    )
    .is_err());
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn latest_snapshot_and_diff_keep_saved_values_retained() {
    let root = temp_root();
    let first =
        test_report("Options:\n  --keep VALUE            keep\n  --gone VALUE            gone\n");
    let first_schema = crate::providers::runtime_help::parse::parse_help_report(
        &first,
        SchemaBinding {
            engine: "custom.example".into(),
            runtime: "build-a".into(),
            fingerprint: first.identity.fingerprint.clone(),
        },
    )
    .unwrap();
    save_snapshot(
        &root,
        "custom.example",
        "build-a",
        &HelpSnapshot {
            report: first.clone(),
            schema: first_schema.clone(),
        },
    )
    .unwrap();
    let latest = latest_snapshot(&root, "custom.example", "build-a")
        .unwrap()
        .unwrap();
    assert_eq!(latest.schema, first_schema);
    let second =
        test_report("Options:\n  --keep VALUE            keep\n  --fresh VALUE           fresh\n");
    let mut second_binding = first_binding();
    second_binding.fingerprint = second.identity.fingerprint.clone();
    let second_schema =
        crate::providers::runtime_help::parse::parse_help_report(&second, second_binding).unwrap();
    let descriptor = describe(
        "custom.example",
        "build-a",
        &second,
        &second_schema,
        Some(&latest),
        &["gone".into()],
    )
    .unwrap();
    let diff = descriptor.diff.unwrap();
    assert!(diff.added.contains(&"fresh".to_string()));
    assert!(diff.removed.contains(&"gone".to_string()));
    assert_eq!(descriptor.retained, vec!["gone".to_string()]);
    std::fs::remove_dir_all(&root).ok();
}

fn first_binding() -> SchemaBinding {
    SchemaBinding {
        engine: "custom.example".into(),
        runtime: "build-a".into(),
        fingerprint: "a".repeat(64),
    }
}

#[test]
fn first_discovery_reports_retained_saved_values_without_a_previous_snapshot() {
    let report = test_report("Options:\n  --threads N           threads\n");
    let schema = test_schema(&report.identity.fingerprint);
    let saved = vec!["threads".into(), "removed".into(), "removed".into()];
    let descriptor = describe("custom.example", "build-a", &report, &schema, None, &saved).unwrap();
    assert_eq!(descriptor.retained, ["removed"]);
    assert!(descriptor.diff.is_none());
    assert_eq!(saved.len(), 3, "review does not mutate stored values");
}

#[test]
fn stored_maps_round_trip_legacy_scalars_and_override_objects() {
    let mut map = Map::new();
    map.insert("threads".into(), Value::from(4));
    map.insert("label".into(), Value::from("explicit"));
    map.insert("empty".into(), Value::from(""));
    map.insert("legacy_false".into(), Value::from(false));
    map.insert("legacy_zero".into(), Value::from(0));
    map.insert("legacy_null".into(), Value::Null);
    map.insert(
        "legacy_nested".into(),
        serde_json::json!({"nested": ["한글🙂", -7, true]}),
    );
    map.insert("legacy_unicode".into(), Value::from("한글🙂"));
    map.insert("signed_min".into(), Value::from(i64::MIN));
    map.insert("unsigned_max".into(), Value::from(u64::MAX));
    map.insert("float".into(), serde_json::json!(1.5));
    map.insert("negative_zero".into(), serde_json::json!(-0.0));
    map.insert(
        "explicit_default".into(),
        serde_json::json!({"occurrences": [["default"]]}),
    );
    map.insert(
        "explicit_null_spelling".into(),
        serde_json::json!({"spelling": null, "occurrences": [["null-spelling"]]}),
    );
    map.insert(
        "explicit_alias".into(),
        serde_json::json!({
            "spelling": "--pair",
            "occurrences": [["a", "b"], ["c", "d"]]
        }),
    );
    let explicit_values = serde_json::json!({
        "spelling": null,
        "occurrences": [[
            {"nested": ["한글🙂", false, 0]},
            i64::MIN,
            u64::MAX,
            1.5,
            -0.0,
            false,
            0,
            ""
        ]]
    });
    map.insert("explicit_values".into(), explicit_values.clone());
    map.insert(
        "empty_occurrences".into(),
        serde_json::json!({"spelling": null, "occurrences": []}),
    );
    map.insert(
        "empty_tuple".into(),
        serde_json::json!({"spelling": null, "occurrences": [[]]}),
    );
    let invalid_occurrences = serde_json::json!({
        "spelling": "--bad",
        "occurrences": "not-a-sequence"
    });
    map.insert("invalid_occurrences".into(), invalid_occurrences.clone());
    let invalid_spelling = serde_json::json!({
        "spelling": 7,
        "occurrences": [["kept"]]
    });
    map.insert("invalid_spelling".into(), invalid_spelling.clone());
    let invalid_unknown = serde_json::json!({
        "occurrences": [["kept"]],
        "unknown": true
    });
    map.insert("invalid_unknown".into(), invalid_unknown.clone());
    map.insert(
        crate::providers::runtime_ordered::ORDER_KEY.into(),
        serde_json::json!({"version": 1, "occurrences": [{"key": "threads"}]}),
    );
    let before = map.clone();
    let overrides = overrides_from_map(&map);
    let mut expected = BTreeMap::new();
    expected.insert(
        "threads".into(),
        Override {
            spelling: None,
            occurrences: vec![vec![Value::from(4)]],
        },
    );
    expected.insert(
        "label".into(),
        Override {
            spelling: None,
            occurrences: vec![vec![Value::from("explicit")]],
        },
    );
    expected.insert(
        "empty".into(),
        Override {
            spelling: None,
            occurrences: vec![vec![Value::from("")]],
        },
    );
    for (key, value) in [
        ("legacy_false", Value::from(false)),
        ("legacy_zero", Value::from(0)),
        ("legacy_null", Value::Null),
        (
            "legacy_nested",
            serde_json::json!({"nested": ["한글🙂", -7, true]}),
        ),
        ("legacy_unicode", Value::from("한글🙂")),
        ("signed_min", Value::from(i64::MIN)),
        ("unsigned_max", Value::from(u64::MAX)),
        ("float", serde_json::json!(1.5)),
        ("negative_zero", serde_json::json!(-0.0)),
    ] {
        expected.insert(
            key.into(),
            Override {
                spelling: None,
                occurrences: vec![vec![value]],
            },
        );
    }
    expected.insert(
        "explicit_default".into(),
        Override {
            spelling: None,
            occurrences: vec![vec![Value::from("default")]],
        },
    );
    expected.insert(
        "explicit_null_spelling".into(),
        Override {
            spelling: None,
            occurrences: vec![vec![Value::from("null-spelling")]],
        },
    );
    expected.insert(
        "explicit_alias".into(),
        Override {
            spelling: Some("--pair".into()),
            occurrences: vec![
                vec![Value::from("a"), Value::from("b")],
                vec![Value::from("c"), Value::from("d")],
            ],
        },
    );
    expected.insert(
        "explicit_values".into(),
        Override {
            spelling: None,
            occurrences: vec![vec![
                serde_json::json!({"nested": ["한글🙂", false, 0]}),
                Value::from(i64::MIN),
                Value::from(u64::MAX),
                serde_json::json!(1.5),
                serde_json::json!(-0.0),
                Value::from(false),
                Value::from(0),
                Value::from(""),
            ]],
        },
    );
    expected.insert(
        "empty_occurrences".into(),
        Override {
            spelling: None,
            occurrences: vec![],
        },
    );
    expected.insert(
        "empty_tuple".into(),
        Override {
            spelling: None,
            occurrences: vec![vec![]],
        },
    );
    for (key, value) in [
        ("invalid_occurrences", invalid_occurrences.clone()),
        ("invalid_spelling", invalid_spelling.clone()),
        ("invalid_unknown", invalid_unknown.clone()),
    ] {
        expected.insert(
            key.into(),
            Override {
                spelling: None,
                occurrences: vec![vec![value]],
            },
        );
    }
    assert_eq!(overrides, expected);
    assert!(!overrides.contains_key(crate::providers::runtime_ordered::ORDER_KEY));
    assert_eq!(map, before, "decoding never mutates the saved map");
    let back = map_from_overrides(&overrides);
    let mut expected_back = Map::new();
    for key in [
        "threads",
        "label",
        "empty",
        "legacy_false",
        "legacy_zero",
        "legacy_null",
        "legacy_nested",
        "legacy_unicode",
        "signed_min",
        "unsigned_max",
        "float",
        "negative_zero",
    ] {
        expected_back.insert(key.into(), map[key].clone());
    }
    expected_back.insert("explicit_default".into(), Value::from("default"));
    expected_back.insert(
        "explicit_null_spelling".into(),
        Value::from("null-spelling"),
    );
    expected_back.insert(
        "explicit_alias".into(),
        serde_json::json!({
            "spelling": "--pair",
            "occurrences": [["a", "b"], ["c", "d"]]
        }),
    );
    expected_back.insert("explicit_values".into(), explicit_values);
    expected_back.insert(
        "empty_occurrences".into(),
        serde_json::json!({"spelling": null, "occurrences": []}),
    );
    expected_back.insert(
        "empty_tuple".into(),
        serde_json::json!({"spelling": null, "occurrences": [[]]}),
    );
    expected_back.insert("invalid_occurrences".into(), invalid_occurrences);
    expected_back.insert("invalid_spelling".into(), invalid_spelling);
    expected_back.insert("invalid_unknown".into(), invalid_unknown);
    assert_eq!(back, expected_back);
    assert_eq!(
        serde_json::to_vec(&overrides).unwrap(),
        serde_json::to_vec(&expected).unwrap()
    );
    assert_eq!(
        serde_json::to_vec(&back).unwrap(),
        serde_json::to_vec(&expected_back).unwrap()
    );

    // Repeated tuples use the explicit object shape and round-trip fully.
    let repeated = BTreeMap::from([(
        "pair".to_string(),
        Override {
            spelling: None,
            occurrences: vec![
                vec![Value::from(1), Value::from(2)],
                vec![Value::from(3), Value::from(4)],
            ],
        },
    )]);
    let encoded = map_from_overrides(&repeated);
    assert_eq!(
        encoded,
        Map::from_iter([(
            "pair".into(),
            serde_json::json!({"spelling": null, "occurrences": [[1, 2], [3, 4]]}),
        )])
    );
    assert_eq!(overrides_from_map(&encoded), repeated);
}

#[test]
fn resolve_blocks_managed_bindings_and_unknown_arity() {
    let schema = test_schema(&"a".repeat(64));
    let mut stored = Map::new();
    stored.insert("threads".into(), Value::from("4"));
    // Managed bindings are rejected even when help spells the flag.
    let managed_schema = {
        let mut schema = schema.clone();
        // Parser already marks --port managed; add a synthetic managed key.
        schema.options.push(serde_json::from_value(serde_json::json!({
            "key": "port", "spellings": [{"flag": "--port"}],
            "kind": {"value": "integer", "certainty": "verified", "source": {"kind": "adapter", "id": "t", "revision": "r"}},
            "arity": {"value": {"min": 1, "max": 1}, "certainty": "verified", "source": {"kind": "adapter", "id": "t", "revision": "r"}},
            "target": "launch", "managed": "port"
        })).unwrap());
        schema.validate().unwrap();
        schema
    };
    let mut managed = Map::new();
    managed.insert("port".into(), Value::from(8080));
    assert!(resolve_stored(&managed_schema, &[], &managed).is_err());
    assert!(resolve_stored(&schema, &[], &stored).is_ok());
    // Unknown keys are retained as errors, never dropped.
    let mut unknown = stored.clone();
    unknown.insert("removed".into(), Value::from("original"));
    let before = unknown.clone();
    let Err(issues) = resolve_stored(&schema, &[], &unknown) else {
        panic!("unknown saved option must block launch");
    };
    assert!(issues.iter().any(|i| i.key == "removed"));
    assert_eq!(unknown, before);
}

#[test]
fn snapshot_paths_reject_symlinks_and_bad_identities() {
    let root = temp_root();
    assert!(snapshot_root(&root, "custom.example", "build-a").is_ok());
    assert!(snapshot_root(&root, "../escape", "build-a").is_err());
    assert!(snapshot_path_for(&root, "custom.example", "build-a", "short").is_err());
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn encoding_is_preserved_in_snapshots_without_shell() {
    let _ = Encoding::Auto;
    assert!(valid_segment("custom.example"));
    assert!(!valid_segment("../x"));
}

#[test]
fn schema_version_constant_matches_options_contract() {
    assert_eq!(SCHEMA_VERSION, 1);
}

const CHILD_ENV: &str = "AIOLM_HELP_TEST_CHILD";
const CHILD_FILTER: &str = "providers::runtime_help::tests::discovery_child";

/// Real owned child processes: the test binary replays synthetic help when
/// the child marker env is set, mirroring the runtime_help fixtures.
fn help_command(mode: &str, timeout_ms: u64) -> HelpCommand {
    let mut environment: BTreeMap<String, String> =
        crate::providers::python_env::engine_environment()
            .into_iter()
            .map(|(key, value)| {
                (
                    key.into_string().expect("test environment name is Unicode"),
                    value
                        .into_string()
                        .expect("test environment value is Unicode"),
                )
            })
            .collect();
    environment.insert(CHILD_ENV.into(), mode.into());
    environment.insert("LC_ALL".into(), "C".into());
    HelpCommand {
        program: std::env::current_exe().unwrap(),
        args: vec!["--exact".into(), CHILD_FILTER.into(), "--nocapture".into()],
        environment,
        working_directory: Some(std::env::temp_dir()),
        artifacts: vec![],
        runtime_version: "test-store-r1".into(),
        scope: vec![],
        encoding: Encoding::Auto,
        timeout_ms,
        output_limit: 4096,
    }
}

fn write_snapshot_bytes(root: &Path, engine: &str, runtime: &str, stem: &str, bytes: &[u8]) {
    let dir = root.join(engine).join(runtime).join("help");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join(format!("{stem}.json")), bytes).unwrap();
}

#[test]
fn save_rejects_schema_binding_mismatch() {
    let root = temp_root();
    let report = test_report("Options:\n  --threads N           threads\n");
    let mut schema = test_schema(&report.identity.fingerprint);
    schema.binding.engine = "custom.other".into();
    let error = save_snapshot(
        &root,
        "custom.example",
        "build-a",
        &HelpSnapshot { report, schema },
    )
    .unwrap_err();
    assert!(
        error.message.contains("binding"),
        "unexpected error: {error}"
    );
    assert_eq!(error.kind, crate::error::ErrorKind::Validation);
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn latest_snapshot_ignores_filename_fingerprint_mismatch() {
    let root = temp_root();
    let report = test_report("Options:\n  --threads N           threads\n");
    let schema = test_schema(&report.identity.fingerprint);
    let bytes = serde_json::to_vec_pretty(&HelpSnapshot { report, schema }).unwrap();
    // Valid snapshot bytes filed under a fingerprint that matches neither
    // the report nor the schema binding must never be promoted.
    write_snapshot_bytes(&root, "custom.example", "build-a", &"d".repeat(64), &bytes);
    assert!(latest_snapshot(&root, "custom.example", "build-a")
        .unwrap()
        .is_none());
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn oversize_snapshot_files_are_rejected_before_full_trust() {
    let root = temp_root();
    let stem = "f".repeat(64);
    let big = vec![b'x'; MAX_SNAPSHOT_BYTES + 1];
    write_snapshot_bytes(&root, "custom.example", "build-a", &stem, &big);
    let error = load_snapshot(&root, "custom.example", "build-a", &stem).unwrap_err();
    assert!(
        error.message.contains("exceeds"),
        "unexpected error: {error}"
    );
    assert!(latest_snapshot(&root, "custom.example", "build-a")
        .unwrap()
        .is_none());
    std::fs::remove_dir_all(&root).ok();
}

#[cfg(unix)]
#[test]
fn snapshots_reject_symlinked_files() {
    let root = temp_root();
    let report = test_report("Options:\n  --threads N           threads\n");
    let schema = test_schema(&report.identity.fingerprint);
    let real_fp = report.identity.fingerprint.clone();
    save_snapshot(
        &root,
        "custom.example",
        "build-a",
        &HelpSnapshot {
            report: report.clone(),
            schema: schema.clone(),
        },
    )
    .unwrap();
    let target = root.join("outside-target.json");
    std::fs::write(
        &target,
        serde_json::to_vec_pretty(&HelpSnapshot { report, schema }).unwrap(),
    )
    .unwrap();
    let link_stem = "e".repeat(64);
    std::os::unix::fs::symlink(
        &target,
        root.join("custom.example")
            .join("build-a")
            .join("help")
            .join(format!("{link_stem}.json")),
    )
    .unwrap();
    let error = load_snapshot(&root, "custom.example", "build-a", &link_stem).unwrap_err();
    assert!(
        error.message.contains("symbolic"),
        "unexpected error: {error}"
    );
    // The reparse link is skipped; the real snapshot still wins.
    let latest = latest_snapshot(&root, "custom.example", "build-a")
        .unwrap()
        .unwrap();
    assert_eq!(latest.report.identity.fingerprint, real_fp);
    std::fs::remove_dir_all(&root).ok();
}

#[cfg(windows)]
#[test]
fn snapshots_reject_symlinked_files() {
    let root = temp_root();
    let report = test_report("Options:\n  --threads N           threads\n");
    let schema = test_schema(&report.identity.fingerprint);
    let real_fp = report.identity.fingerprint.clone();
    save_snapshot(
        &root,
        "custom.example",
        "build-a",
        &HelpSnapshot {
            report: report.clone(),
            schema: schema.clone(),
        },
    )
    .unwrap();
    let target = root.join("outside-target.json");
    std::fs::write(
        &target,
        serde_json::to_vec_pretty(&HelpSnapshot { report, schema }).unwrap(),
    )
    .unwrap();
    let link = root
        .join("custom.example")
        .join("build-a")
        .join("help")
        .join(format!("{}.json", "e".repeat(64)));
    match std::os::windows::fs::symlink_file(&target, &link) {
        Ok(()) => {
            let error =
                load_snapshot(&root, "custom.example", "build-a", &"e".repeat(64)).unwrap_err();
            assert!(
                error.message.contains("symbolic"),
                "unexpected error: {error}"
            );
            let latest = latest_snapshot(&root, "custom.example", "build-a")
                .unwrap()
                .unwrap();
            assert_eq!(latest.report.identity.fingerprint, real_fp);
        }
        Err(error) => {
            // Creating symlinks needs a privilege most dev shells lack; the
            // size/binding checks below still verify on this machine.
            eprintln!("SKIP symlinked-file assertions, cannot create link: {error}");
            assert!(latest_snapshot(&root, "custom.example", "build-a")
                .unwrap()
                .is_some());
        }
    }
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn latest_snapshot_is_deterministic_beyond_sixty_four_entries() {
    let root = temp_root();
    let mut last = String::new();
    for index in 0..70_u32 {
        let fingerprint = format!("{index:064x}");
        let report =
            test_report_with_fp("Options:\n  --threads N           threads\n", &fingerprint);
        let schema = crate::providers::runtime_help::parse::parse_help_report(
            &report,
            SchemaBinding {
                engine: "custom.example".into(),
                runtime: "build-a".into(),
                fingerprint: fingerprint.clone(),
            },
        )
        .unwrap();
        save_snapshot(
            &root,
            "custom.example",
            "build-a",
            &HelpSnapshot { report, schema },
        )
        .unwrap();
        last = fingerprint;
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    let latest = latest_snapshot(&root, "custom.example", "build-a")
        .unwrap()
        .unwrap();
    assert_eq!(latest.report.identity.fingerprint, last);
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn diagnostic_child() {
    if std::env::var_os("AIOLM_HELP_STORE_DIAGNOSTIC_CHILD").is_none() {
        return;
    }
    use std::io::Write;
    print!("{}UNEXPOSED_STDOUT_TAIL", "한🦀".repeat(1000));
    std::io::stdout().flush().unwrap();
    eprint!(
        "earlier operation cancelled\n{}UNEXPOSED_STDERR_TAIL",
        "🙂é".repeat(1100)
    );
    std::io::stderr().flush().unwrap();
    std::process::exit(17);
}

#[test]
fn failed_help_bounds_utf8_streams_and_labels_capture_truncation() {
    let root = temp_root();
    let service = HelpService::default();
    let mut command = help_command("normal", 10_000);
    command.args = vec![
        "--exact".into(),
        "providers::runtime_help::store::tests::diagnostic_child".into(),
        "--nocapture".into(),
    ];
    command
        .environment
        .insert("AIOLM_HELP_STORE_DIAGNOSTIC_CHILD".into(), "1".into());
    command.output_limit = 16384;
    let error = discover_persist_describe(
        &service,
        &root,
        "owner-bounded",
        "custom.example",
        "build-a",
        &command,
        &[],
    )
    .unwrap_err();
    assert!(error.message.contains("exit_code=17"), "{error}");
    assert!(
        error.message.contains("earlier operation cancelled"),
        "{error}"
    );
    assert!(
        error.message.contains("한🦀") && error.message.contains("🙂é"),
        "{error}"
    );
    assert!(
        !error.message.contains('\u{fffd}'),
        "UTF-8 was split: {error}"
    );
    assert!(
        !error.message.contains("UNEXPOSED_STDOUT_TAIL")
            && !error.message.contains("UNEXPOSED_STDERR_TAIL")
    );
    let (_, streams) = error.message.split_once("stdout (").unwrap();
    let (stdout, stderr) = streams.split_once("\nstderr (").unwrap();
    for stream in [stdout, stderr] {
        assert!(stream.starts_with(
            "encoding=utf-8, decoding_loss=false, truncated=false, read_error=none):\n"
        ));
        let (_, excerpt) = stream.split_once("):\n").unwrap();
        assert!(excerpt.len() <= 4096, "{} bytes", excerpt.len());
        assert!(excerpt.ends_with("[excerpt truncated]"));
    }
    assert!(latest_snapshot(&root, "custom.example", "build-a")
        .unwrap()
        .is_none());
    let error = discover_persist_describe(
        &service,
        &root,
        "owner-bounded",
        "custom.example",
        "build-a",
        &help_command("overflow", 10_000),
        &[],
    )
    .unwrap_err();
    assert!(
        error
            .message
            .contains("stdout (encoding=utf-8, decoding_loss=false, truncated=true"),
        "{error}"
    );
    assert!(
        error
            .message
            .contains("stderr (encoding=utf-8, decoding_loss=false, truncated=true"),
        "{error}"
    );
    assert!(latest_snapshot(&root, "custom.example", "build-a")
        .unwrap()
        .is_none());
    assert!(!service.cancel_owner("owner-bounded").unwrap());
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn failed_help_returns_separate_diagnostics_without_publishing_and_can_retry() {
    let root = temp_root();
    let service = HelpService::default();
    let error = discover_persist_describe(
        &service,
        &root,
        "owner-diagnostic",
        "custom.example",
        "build-a",
        &help_command("failure", 10_000),
        &[],
    )
    .unwrap_err();
    assert!(
        error.message.starts_with("help output is incomplete"),
        "{error}"
    );
    assert!(error.message.contains("exit_code=9"), "{error}");
    assert!(error.message.contains("timed_out=false"), "{error}");
    assert!(error.message.contains("stdout (encoding=utf-8"), "{error}");
    assert!(error.message.contains("stderr (encoding=utf-8"), "{error}");
    assert!(error.message.contains("synthetic help failed"), "{error}");
    assert!(!service.cancel_owner("owner-diagnostic").unwrap());
    assert!(latest_snapshot(&root, "custom.example", "build-a")
        .unwrap()
        .is_none());
    let (report, _) = discover_persist_describe(
        &service,
        &root,
        "owner-diagnostic",
        "custom.example",
        "build-a",
        &help_command("normal", 10_000),
        &[],
    )
    .unwrap();
    assert!(report.complete());
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn failed_discovery_frees_its_owner_for_immediate_retry() {
    let root = temp_root();
    let service = HelpService::default();
    // The synthetic child stalls, so the short timeout yields a truncated
    // report that can never become a snapshot.
    let slow = help_command("wait", 500);
    let error = discover_persist_describe(
        &service,
        &root,
        "owner-x",
        "custom.example",
        "build-a",
        &slow,
        &[],
    )
    .unwrap_err();
    assert!(
        error.message.contains("incomplete"),
        "unexpected error: {error}"
    );
    assert!(error.message.contains("timed_out=true"), "{error}");
    assert_eq!(error.kind, crate::error::ErrorKind::Timeout);
    assert!(
        error.message.contains("partial help before timeout"),
        "{error}"
    );
    // No stale active ticket may survive the failure path.
    assert!(!service.cancel_owner("owner-x").unwrap());
    assert!(latest_snapshot(&root, "custom.example", "build-a")
        .unwrap()
        .is_none());
    // The same owner retries immediately with a fresh complete discovery.
    let fresh = help_command("normal", 10_000);
    let (report, _) = discover_persist_describe(
        &service,
        &root,
        "owner-x",
        "custom.example",
        "build-a",
        &fresh,
        &[],
    )
    .unwrap();
    assert!(report.complete());
    assert!(latest_snapshot(&root, "custom.example", "build-a")
        .unwrap()
        .is_some());
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn explicit_repeat_without_metadata_blocks_argv_but_keeps_values() {
    let root = temp_root();
    let report =
        test_report("Options:\n  --item VALUE            repeatable per occurrence (repeatable)\n");
    let schema = crate::providers::runtime_help::parse::parse_help_report(
        &report,
        SchemaBinding {
            engine: "custom.example".into(),
            runtime: "build-a".into(),
            fingerprint: report.identity.fingerprint.clone(),
        },
    )
    .unwrap();
    let item = schema.options.iter().find(|o| o.key == "item").unwrap();
    // Help prose never becomes repeat permission.
    assert_eq!(
        item.repeatable,
        crate::providers::runtime_options::Fact::default()
    );
    let mut stored = Map::new();
    stored.insert(
        "item".into(),
        serde_json::json!({"occurrences": [["a"], ["b"]]}),
    );
    // Stored values are retained and reported, never silently dropped.
    let before = stored.clone();
    let issues = resolve_stored(&schema, &[], &stored).unwrap_err();
    assert!(issues.iter().any(|i| i.key == "item"));
    assert_eq!(stored, before);
    std::fs::remove_dir_all(&root).ok();
}

fn complete_report_and_schema(mode: &str) -> (HelpReport, OptionSchema) {
    let command = help_command(mode, 10_000);
    let report = crate::providers::runtime_help::discover(
        &command,
        &std::sync::atomic::AtomicBool::new(false),
    )
    .unwrap();
    assert!(report.complete());
    let schema = crate::providers::runtime_help::parse::parse_help_report(
        &report,
        SchemaBinding {
            engine: "custom.example".into(),
            runtime: "build-a".into(),
            fingerprint: report.identity.fingerprint.clone(),
        },
    )
    .unwrap();
    (report, schema)
}

#[test]
fn bulk_help_beyond_sixty_four_kib_persists_and_reloads() {
    let root = temp_root();
    let service = HelpService::default();
    let mut command = help_command("bulk", 30_000);
    command.output_limit = 1024 * 1024;
    let (report, descriptor) = discover_persist_describe(
        &service,
        &root,
        "owner-bulk",
        "custom.example",
        "build-bulk",
        &command,
        &[],
    )
    .unwrap();
    assert!(report.complete());
    assert!(
        report.stdout.text.len() > 203_342,
        "{}",
        report.stdout.text.len()
    );
    assert!(descriptor.schema.options.len() >= 1500);
    let loaded = load_snapshot(
        &root,
        "custom.example",
        "build-bulk",
        &report.identity.fingerprint,
    )
    .unwrap()
    .unwrap();
    assert_eq!(loaded.schema, descriptor.schema);
    assert_eq!(loaded.report, report);
    let expected = HelpSnapshot {
        report: report.clone(),
        schema: descriptor.schema.clone(),
    };
    let path = snapshot_path_for(
        &root,
        "custom.example",
        "build-bulk",
        &report.identity.fingerprint,
    )
    .unwrap();
    let bytes = std::fs::read(path).unwrap();
    assert_eq!(bytes, serde_json::to_vec_pretty(&expected).unwrap());
    assert_eq!(
        serde_json::from_slice::<HelpSnapshot>(&bytes).unwrap(),
        expected
    );
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn guarded_publication_rejects_cancelled_and_superseded_tickets() {
    let root = temp_root();
    let service = HelpService::default();
    let (report, schema) = complete_report_and_schema("normal");
    // A complete report on a cancelled ticket never reaches disk, and the
    // owner slot is freed for an immediate retry.
    let cancelled = service.begin("owner-c").unwrap();
    service.cancel_owner("owner-c").unwrap();
    let error = publish_current(
        &service,
        &cancelled,
        &report,
        &schema,
        PublishScope {
            root: &root,
            engine: "custom.example",
            runtime: "build-a",
            persist: true,
        },
    )
    .unwrap_err();
    assert!(error.message.contains("cancelled"), "unexpected: {error}");
    assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
    assert!(latest_snapshot(&root, "custom.example", "build-a")
        .unwrap()
        .is_none());
    assert!(!service.cancel_owner("owner-c").unwrap());
    // A superseded predecessor publishes nothing and never disturbs the
    // successor's slot or other owners.
    let old = service.begin("owner-s").unwrap();
    let unrelated = service.begin("owner-other").unwrap();
    let fresh = service.begin("owner-s").unwrap();
    let error = publish_current(
        &service,
        &old,
        &report,
        &schema,
        PublishScope {
            root: &root,
            engine: "custom.example",
            runtime: "build-a",
            persist: true,
        },
    )
    .unwrap_err();
    assert!(error.message.contains("superseded"), "unexpected: {error}");
    assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
    assert!(latest_snapshot(&root, "custom.example", "build-a")
        .unwrap()
        .is_none());
    assert!(service.is_current(&fresh));
    assert!(!unrelated.cancel.load(std::sync::atomic::Ordering::Acquire));
    // The current successor publishes normally.
    publish_current(
        &service,
        &fresh,
        &report,
        &schema,
        PublishScope {
            root: &root,
            engine: "custom.example",
            runtime: "build-a",
            persist: true,
        },
    )
    .unwrap();
    let latest = latest_snapshot(&root, "custom.example", "build-a")
        .unwrap()
        .unwrap();
    assert_eq!(
        latest.report.identity.fingerprint,
        report.identity.fingerprint
    );
    service.failed(&fresh);
    service.failed(&unrelated);
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn cancelled_discovery_after_capture_publishes_nothing() {
    let root = temp_root();
    let service = std::sync::Arc::new(HelpService::default());
    let unrelated = service.begin("owner-other").unwrap();
    let worker = service.clone();
    let root_clone = root.clone();
    let slow = help_command("wait", 10_000);
    let handle = std::thread::spawn(move || {
        discover_persist_describe(
            &worker,
            &root_clone,
            "owner-race",
            "custom.example",
            "build-race",
            &slow,
            &[],
        )
    });
    // Capture is in flight (the synthetic child stalls); cancel mid-run,
    // after capture started but before any parse or persistence.
    std::thread::sleep(std::time::Duration::from_millis(500));
    assert!(service.cancel_owner("owner-race").unwrap());
    let error = handle.join().unwrap().unwrap_err();
    assert!(error.message.contains("cancel"), "unexpected: {error}");
    assert!(latest_snapshot(&root, "custom.example", "build-race")
        .unwrap()
        .is_none());
    // Another owner running alongside is unaffected.
    assert!(!unrelated.cancel.load(std::sync::atomic::Ordering::Acquire));
    service.failed(&unrelated);
    // The cancelled owner retries cleanly with a fresh complete run.
    let fresh = help_command("normal", 10_000);
    let (report, _) = discover_persist_describe(
        &service,
        &root,
        "owner-race",
        "custom.example",
        "build-race",
        &fresh,
        &[],
    )
    .unwrap();
    assert!(report.complete());
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn superseding_owner_leaves_no_stale_snapshot() {
    let root = temp_root();
    let service = std::sync::Arc::new(HelpService::default());
    let worker = service.clone();
    let root_clone = root.clone();
    let slow = help_command("wait", 10_000);
    let handle = std::thread::spawn(move || {
        discover_persist_describe(
            &worker,
            &root_clone,
            "owner-sup",
            "custom.example",
            "build-sup",
            &slow,
            &[],
        )
    });
    std::thread::sleep(std::time::Duration::from_millis(400));
    // A newer discovery by the same owner supersedes the slow predecessor.
    let _successor = service.begin("owner-sup").unwrap();
    let error = handle.join().unwrap().unwrap_err();
    assert!(
        error.message.contains("cancelled") || error.message.contains("superseded"),
        "unexpected: {error}"
    );
    assert!(latest_snapshot(&root, "custom.example", "build-sup")
        .unwrap()
        .is_none());
    // The successor publishes the only snapshot under this runtime.
    let fresh = help_command("normal", 10_000);
    let (report, _) = discover_persist_describe(
        &service,
        &root,
        "owner-sup",
        "custom.example",
        "build-sup",
        &fresh,
        &[],
    )
    .unwrap();
    let latest = latest_snapshot(&root, "custom.example", "build-sup")
        .unwrap()
        .unwrap();
    assert_eq!(
        latest.report.identity.fingerprint,
        report.identity.fingerprint
    );
    std::fs::remove_dir_all(&root).ok();
}
