use super::*;
use sha2::{Digest, Sha256};

#[test]
fn engine_exit_names_windows_loader_failures_and_keeps_other_statuses() {
    let missing_dll = engine_exit_message(Some(0xC000_0135_u32 as i32));
    assert!(missing_dll.contains("status 0xC0000135"), "{missing_dll}");
    assert!(
        missing_dll.contains("DLL the engine needs was not found"),
        "{missing_dll}"
    );
    assert_eq!(
        engine_exit_message(Some(3)),
        "discovered entry point exited with status 3 before serving a model API; see the engine diagnostics"
    );
    assert!(engine_exit_message(None).contains("with a signal"));
}

#[tokio::test]
async fn cancelled_inspection_does_not_revalidate_a_stale_process() {
    let candidate = discovery::RuntimeCandidate {
        id: "synthetic-cancelled-process".into(),
        source: discovery::DiscoverySource::LocalProcess,
        display_name: "Synthetic stopped service".into(),
        entrypoint_path: None,
        entrypoint_fingerprint: None,
        command: None,
        endpoints: vec![],
        entrypoint_kind: discovery::EntrypointKind::Attached,
        state: discovery::DiscoveryState::NeedsConfiguration,
        pid: None,
        process_identity: None,
        reasons: vec![],
    };
    inventory()
        .lock()
        .unwrap()
        .candidates
        .insert(candidate.id.clone(), candidate.clone());
    cancellation().store(true, Ordering::Release);
    let result = inspect(&candidate, None).await;
    cancellation().store(false, Ordering::Release);
    inventory().lock().unwrap().candidates.remove(&candidate.id);
    let error = result.unwrap_err();
    assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
    assert_eq!(error.message, "runtime discovery cancelled");

    let prepared = PreparedConnection {
        kind: "attached".into(),
        models: vec![ModelChoice {
            id: "synthetic-model".into(),
            name: "Synthetic model".into(),
        }],
        candidate,
        detail: String::new(),
        base_url: Some("http://127.0.0.1:43121/v1".into()),
        plan: "synthetic-cancelled-plan".into(),
        command: vec![],
        commands: vec![],
        engines: vec![],
        version: None,
    };
    inventory().lock().unwrap().preparations.insert(
        prepared.plan.clone(),
        (
            Instant::now(),
            prepared.clone(),
            Target::Attached {
                base_url: prepared.base_url.clone().unwrap(),
            },
        ),
    );
    let result = connect(&prepared, None, false, Arc::new(AtomicBool::new(true))).await;
    inventory()
        .lock()
        .unwrap()
        .preparations
        .remove(&prepared.plan);
    let error = result.unwrap_err();
    assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
    assert_eq!(error.message, "runtime discovery cancelled");
}

struct Area(PathBuf);
impl Area {
    fn new() -> Self {
        let path = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("aiolm-auto-contract-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        fs::write(
            path.join(".test-owner"),
            b"synthetic automatic connection fixture",
        )
        .unwrap();
        Self(path)
    }
}
impl Drop for Area {
    fn drop(&mut self) {
        if fs::read(self.0.join(".test-owner"))
            .is_ok_and(|bytes| bytes == b"synthetic automatic connection fixture")
        {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
}

#[tokio::test]
async fn captured_candidate_and_preparation_reject_changed_renderer_fields() {
    let candidate = discovery::RuntimeCandidate {
        id: "synthetic-immutable-candidate".into(),
        source: discovery::DiscoverySource::LocalProcess,
        display_name: "Synthetic service".into(),
        entrypoint_path: Some("/synthetic/entry".into()),
        entrypoint_fingerprint: Some("captured-stamp".into()),
        command: Some(discovery::ObservedCommand {
            program: "/synthetic/entry".into(),
            args: vec!["first".into(), "second".into()],
            working_directory: Some("/synthetic".into()),
            argv_source: discovery::ArgvSource::OsArguments,
        }),
        endpoints: vec![discovery::LocalEndpoint {
            host: "127.0.0.1".into(),
            port: 43121,
        }],
        entrypoint_kind: discovery::EntrypointKind::Attached,
        state: discovery::DiscoveryState::NeedsConfiguration,
        pid: Some(12345),
        process_identity: Some("captured-creation".into()),
        reasons: vec!["captured-evidence".into()],
    };
    inventory()
        .lock()
        .unwrap()
        .candidates
        .insert(candidate.id.clone(), candidate.clone());
    assert!(known_candidate(&candidate).is_ok());
    let changes: Vec<fn(&mut discovery::RuntimeCandidate)> = vec![
        |c| c.source = discovery::DiscoverySource::SelectedFolder,
        |c| c.display_name.push('!'),
        |c| c.entrypoint_path = None,
        |c| c.entrypoint_fingerprint = None,
        |c| c.command.as_mut().unwrap().program.push('!'),
        |c| c.command.as_mut().unwrap().args.reverse(),
        |c| c.command.as_mut().unwrap().working_directory = None,
        |c| c.command.as_mut().unwrap().argv_source = discovery::ArgvSource::Shebang,
        |c| c.endpoints[0].host = "::1".into(),
        |c| c.endpoints[0].port += 1,
        |c| c.entrypoint_kind = discovery::EntrypointKind::Unknown,
        |c| c.pid = None,
        |c| c.process_identity = None,
        |c| c.reasons.clear(),
    ];
    for change in changes {
        let mut changed = candidate.clone();
        change(&mut changed);
        assert_eq!(
            known_candidate(&changed).unwrap_err().message,
            "discovered installation changed; find it again"
        );
    }
    inventory().lock().unwrap().candidates.remove(&candidate.id);
    let prepared = PreparedConnection {
        kind: "attached".into(),
        models: vec![
            ModelChoice {
                id: "model-a".into(),
                name: "Model A".into(),
            },
            ModelChoice {
                id: "model-b".into(),
                name: "Model B".into(),
            },
        ],
        candidate,
        detail: "Captured detail".into(),
        base_url: Some("http://127.0.0.1:43121/v1".into()),
        plan: "synthetic-immutable-plan".into(),
        command: vec![],
        commands: vec![],
        engines: vec![],
        version: None,
    };
    inventory().lock().unwrap().preparations.insert(
        prepared.plan.clone(),
        (
            Instant::now(),
            prepared.clone(),
            Target::Attached {
                base_url: prepared.base_url.clone().unwrap(),
            },
        ),
    );
    let changes: Vec<fn(&mut PreparedConnection)> = vec![
        |p| p.kind = "managed".into(),
        |p| p.models[0].id.push('!'),
        |p| p.models[0].name.push('!'),
        |p| p.models.reverse(),
        |p| p.candidate.command.as_mut().unwrap().args.reverse(),
        |p| p.detail.clear(),
        |p| p.base_url = None,
    ];
    for change in changes {
        let mut changed = prepared.clone();
        change(&mut changed);
        assert_eq!(
            connect(&changed, None, false, Arc::new(AtomicBool::new(true)))
                .await
                .unwrap_err()
                .message,
            "connection changed; inspect it again"
        );
    }
    inventory()
        .lock()
        .unwrap()
        .preparations
        .remove(&prepared.plan);
}

#[test]
fn model_paths_and_literal_braces_are_expanded_once_only() {
    let model = "/synthetic/{port}/모델 {model_alias}=weights.gguf";
    assert_eq!(
        expand("{model}", model, 3210, "selected-alias").unwrap(),
        model
    );
    assert_eq!(
        expand("--model={model}", model, 3210, "selected-alias").unwrap(),
        format!("--model={model}")
    );
    for literal in [
        "/synthetic/{model_alias}/entry",
        "prefix{model}",
        "--literal=prefix{port}",
        "name={host}",
    ] {
        assert_eq!(
            expand(literal, model, 3210, "selected-alias").unwrap(),
            literal
        );
        assert!(!has_binding(literal, "{model_alias}"));
    }
    assert_eq!(
        expand("{port}", model, 3210, "selected-alias").unwrap(),
        "3210"
    );
    assert_eq!(
        expand("--host={host}", model, 3210, "selected-alias").unwrap(),
        "--host=127.0.0.1"
    );
    assert!(has_binding("--alias={model_alias}", "{model_alias}"));
    assert!(has_binding("{model_alias}", "{model_alias}"));
}

#[test]
fn metadata_addresses_preserve_unicode_braces_and_equals_without_templates() {
    let area = Area::new();
    let path = area
        .0
        .join("한글 {model} {api_key}=data")
        .join("connection.json");
    let encoded = encoded_spec_path(&path).unwrap();
    assert!(!encoded.contains(['{', '}', '=', '/', '\\']));
    assert_eq!(decoded_spec_path(&encoded).unwrap(), path);
    assert!(encoded.is_ascii());
}

#[test]
fn malformed_or_unbounded_metadata_addresses_are_rejected() {
    for invalid in ["", "%%%", "YWJj=", "not/a/base64/address"] {
        assert!(decoded_spec_path(invalid).is_err());
    }
    let encode = |bytes: &[u8]| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
    assert!(decoded_spec_path(&encode(b"relative/connection.json")).is_err());
    assert!(decoded_spec_path(&encode(b"/synthetic/\0connection.json")).is_err());
    assert!(decoded_spec_path(&encode(&[0xff, 0xfe])).is_err());
    assert!(decoded_spec_path(&"a".repeat(43_692)).is_err());
    assert!(encoded_spec_path(Path::new("relative/connection.json")).is_err());
}

#[test]
fn managed_connections_serve_the_library_display_name() {
    assert_eq!(
        readable_served_alias("Qwen3.8-Flash-Next-UD-Q4_K_XL.gguf").as_deref(),
        Some("Qwen3.8-Flash-Next-UD-Q4_K_XL")
    );
    assert_eq!(
        readable_served_alias("My Model:v1.GGUF").as_deref(),
        Some("My-Model-v1")
    );
    // Degenerate names keep the legacy connection-scoped identifier.
    assert_eq!(
        readable_served_alias("Qwen-Q4_K_M-0001-of-0004.gguf").as_deref(),
        Some("Qwen-Q4_K_M")
    );
    assert_eq!(
        readable_served_alias("Qwen-Q4_K_M-00001-of-00004.gguf").as_deref(),
        Some("Qwen-Q4_K_M")
    );
    assert_eq!(readable_served_alias("model.gguf"), None);
    assert_eq!(readable_served_alias(".gguf"), None);
    assert_eq!(readable_served_alias("---"), None);
    assert_eq!(readable_served_alias(""), None);
}

#[test]
fn legacy_connection_specs_without_a_served_alias_still_parse() {
    let legacy = serde_json::json!({
        "version": 1,
        "engine_id": "custom.auto-0123456789abcdef",
        "runtime_id": "connection-0123456789abcdef",
        "target": {"kind": "attached", "base_url": "http://127.0.0.1:43121/v1"},
        "model_path": "/synthetic/model-reference.json",
        "upstream_model": "synthetic-model"
    });
    let spec: ConnectionSpec = serde_json::from_value(legacy).unwrap();
    assert_eq!(spec.served_alias, None);
}

fn managed_spec(model_path: &str, served_alias: Option<&str>) -> ConnectionSpec {
    ConnectionSpec {
        target: Target::Managed {
            launch: registry::ProcessSpec {
                program: "/synthetic/engine".into(),
                args: vec![
                    "--model".into(),
                    "{model}".into(),
                    "--port={port}".into(),
                    "--host={host}".into(),
                ],
                env: BTreeMap::new(),
                working_directory: None,
            },
            artifacts: vec![],
        },
        model_path: model_path.into(),
        upstream_model: None,
        served_alias: served_alias.map(Into::into),
        ..attached_spec(Path::new("/synthetic"))
    }
}

#[test]
fn managed_connections_serve_any_model_under_its_own_name() {
    let first = "/synthetic/models/First-Model-00001-of-00002.gguf";
    let other = "/synthetic/models/Other Model:v2.gguf";
    // A connection made before engines stopped binding a model keeps the
    // name it was verified with for that model only.
    let older = managed_spec(first, Some("First-Model"));
    assert_eq!(older.managed_alias(first), "First-Model");
    assert_eq!(older.managed_alias(other), "Other-Model-v2");
    let legacy = managed_spec(first, None);
    assert_eq!(
        legacy.managed_alias(first),
        "aiolm-connection-0123456789abcdef"
    );
    let unbound = managed_spec("", None);
    assert_eq!(unbound.managed_alias(first), "First-Model");
    assert_eq!(unbound.managed_alias(other), "Other-Model-v2");
    assert_eq!(
        unbound.managed_alias("/synthetic/models/model.gguf"),
        "aiolm-connection-0123456789abcdef"
    );
}

#[test]
fn only_managed_connections_may_omit_a_model() {
    let area = Area::new();
    let path = area.0.join("connection.json");
    let unbound = managed_spec("", None);
    fs::write(&path, serde_json::to_vec(&unbound).unwrap()).unwrap();
    assert_eq!(read_spec(&path).unwrap().model_path, "");
    let mut attached_list = unbound.clone();
    attached_list.attached_models = vec![AttachedModel {
        reference: "/synthetic/model-reference.json".into(),
        model: "synthetic-model".into(),
    }];
    fs::write(&path, serde_json::to_vec(&attached_list).unwrap()).unwrap();
    assert!(read_spec(&path).is_err());
    let mut attached = attached_spec(&area.0);
    attached.model_path.clear();
    fs::write(&path, serde_json::to_vec(&attached).unwrap()).unwrap();
    assert!(read_spec(&path).is_err());
}

#[tokio::test]
async fn attached_connections_route_each_listed_model_and_refuse_others() {
    let directory = Path::new("/synthetic/connection");
    let mut spec = attached_spec(directory);
    spec.attached_models = ["synthetic-model", "second-model"]
        .iter()
        .enumerate()
        .map(|(index, model)| AttachedModel {
            reference: attached_reference(directory, index)
                .to_string_lossy()
                .into_owned(),
            model: (*model).into(),
        })
        .collect();
    for entry in spec.attached_models.clone() {
        let (url, model, child) = upstream(&spec, &entry.reference, None).await.unwrap();
        assert_eq!(url, "http://127.0.0.1:43121/v1");
        assert_eq!(model, entry.model);
        assert!(child.is_none());
    }
    let unknown = attached_reference(directory, 2);
    assert!(upstream(&spec, &unknown.to_string_lossy(), None)
        .await
        .is_err());
    assert!(upstream(&spec, "", None).await.is_err());
    // An older single-model connection keeps serving its one model.
    let legacy = attached_spec(directory);
    let (_, model, _) = upstream(&legacy, &legacy.model_path, None).await.unwrap();
    assert_eq!(model, "synthetic-model");
    assert_eq!(bounded_model_name(&"가".repeat(200)).len(), 255);
}

#[test]
fn invalid_served_aliases_are_rejected_when_reading_a_connection() {
    let directory = std::env::temp_dir().join(format!("aiolm-auto-alias-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&directory).unwrap();
    let path = directory.join("connection.json");
    let mut spec = attached_spec(&directory);
    for invalid in ["", "-leading", ".leading", &"a".repeat(97), "bad\u{0}name"] {
        spec.served_alias = Some(invalid.into());
        fs::write(&path, serde_json::to_vec(&spec).unwrap()).unwrap();
        assert!(read_spec(&path).is_err(), "{invalid:?}");
    }
    spec.served_alias = Some("Qwen3.8-Flash-Next-UD-Q4_K_XL".into());
    fs::write(&path, serde_json::to_vec(&spec).unwrap()).unwrap();
    assert_eq!(
        read_spec(&path).unwrap().served_alias.as_deref(),
        Some("Qwen3.8-Flash-Next-UD-Q4_K_XL")
    );
    let _ = fs::remove_dir_all(&directory);
}

fn attached_spec(directory: &Path) -> ConnectionSpec {
    ConnectionSpec {
        version: 1,
        engine_id: ProviderId::parse("custom.auto-0123456789abcdef").unwrap(),
        runtime_id: "connection-0123456789abcdef".into(),
        target: Target::Attached {
            base_url: "http://127.0.0.1:43121/v1".into(),
        },
        model_path: directory
            .join("model-reference.json")
            .to_string_lossy()
            .into_owned(),
        upstream_model: Some("synthetic-model".into()),
        served_alias: None,
        attached_models: vec![],
    }
}

#[test]
fn automatic_helpers_attribute_compute_without_exposing_connection_identity() {
    use super::super::{
        artifacts::ArtifactFormat,
        protocol::{PublicEngine, ServingMemoryScope, ServingMetadata, ServingTopology},
    };
    let mut spec = attached_spec(Path::new("/synthetic"));
    assert_eq!(
        spec.compute_ownership(),
        super::super::protocol::ComputeOwnership::Attached
    );
    let attached = ServingMetadata::from_observations(
        PublicEngine::default(),
        ArtifactFormat::Unknown,
        spec.compute_ownership(),
    );
    assert_eq!(attached.topology, ServingTopology::Attached);
    assert_eq!(attached.memory_scope, ServingMemoryScope::Unavailable);
    assert_eq!(attached.model_format, ArtifactFormat::Unknown);
    let public = serde_json::to_string(&attached).unwrap();
    assert!(
        !public.contains("auto-") && !public.contains("connection-") && !public.contains("43121")
    );
    spec.target = Target::Managed {
        launch: registry::ProcessSpec {
            program: "/synthetic/engine".into(),
            args: vec![],
            env: BTreeMap::new(),
            working_directory: None,
        },
        artifacts: vec![],
    };
    assert_eq!(
        spec.compute_ownership(),
        super::super::protocol::ComputeOwnership::Descendant
    );
    let metadata = ServingMetadata::from_observations(
        PublicEngine::default(),
        ArtifactFormat::Unknown,
        spec.compute_ownership(),
    );
    assert_eq!(metadata.memory_scope, ServingMemoryScope::OwnedProcessTree);
}

#[test]
fn connection_metadata_is_bounded_versioned_and_strictly_parsed() {
    let area = Area::new();
    let path = area.0.join("connection.json");
    let spec = attached_spec(&area.0);
    fs::write(&path, serde_json::to_vec(&spec).unwrap()).unwrap();
    assert_eq!(read_spec(&path).unwrap().runtime_id, spec.runtime_id);
    let mut unknown = serde_json::to_value(&spec).unwrap();
    unknown["unrecognized"] = serde_json::json!(true);
    fs::write(&path, serde_json::to_vec(&unknown).unwrap()).unwrap();
    assert!(read_spec(&path).is_err());
    let mut invalid = spec.clone();
    invalid.version = 2;
    fs::write(&path, serde_json::to_vec(&invalid).unwrap()).unwrap();
    assert!(read_spec(&path).is_err());
    invalid = spec.clone();
    invalid.engine_id = ProviderId::Llama;
    fs::write(&path, serde_json::to_vec(&invalid).unwrap()).unwrap();
    assert!(read_spec(&path).is_err());
    invalid = spec;
    invalid.model_path.clear();
    fs::write(&path, serde_json::to_vec(&invalid).unwrap()).unwrap();
    assert!(read_spec(&path).is_err());
    fs::write(&path, vec![b' '; SPEC_LIMIT as usize + 1]).unwrap();
    assert!(read_spec(&path).unwrap_err().message.contains("exceeds"));
}

fn manifest_for(spec: &ConnectionSpec, helper: &Path) -> registry::RuntimeManifest {
    let path = registry::root()
        .join(spec.engine_id.as_str())
        .join(&spec.runtime_id)
        .join("connection.json");
    let address = encoded_spec_path(&path).unwrap();
    registry::RuntimeManifest {
        schema_version: 1,
        adapter_version: 1,
        engine_id: spec.engine_id,
        runtime_id: spec.runtime_id.clone(),
        display_name: "Synthetic engine".into(),
        public_engine: None,
        compute_ownership: Some(spec.compute_ownership()),
        platforms: vec![registry::Platform {
            os: std::env::consts::OS.into(),
            arch: std::env::consts::ARCH.into(),
        }],
        protocol: "openai-v1".into(),
        probe: registry::ProcessSpec {
            program: helper.to_string_lossy().into_owned(),
            args: vec![
                INTERNAL.into(),
                "probe".into(),
                address.clone(),
                "{model}".into(),
            ],
            env: BTreeMap::new(),
            working_directory: None,
        },
        launch: registry::ProcessSpec {
            program: helper.to_string_lossy().into_owned(),
            args: vec![
                INTERNAL.into(),
                "serve".into(),
                address,
                "{model}".into(),
                "{port}".into(),
            ],
            env: BTreeMap::from([(KEY_ENV.into(), "{api_key}".into())]),
            working_directory: None,
        },
        command_layout: None,
        launch_bindings: None,
        bridge_command: None,
        launch_resources: None,
        option_metadata: None,
        options: vec![],
        model_formats: vec!["unknown".into()],
        models: vec![registry::ModelBinding {
            path: spec.model_path.clone(),
            name: "Synthetic model".into(),
        }],
        artifacts: vec![path.to_string_lossy().into_owned()],
        health_path: "/health".into(),
        health_authenticated: false,
    }
}

fn record_bytes(manifest: &registry::RuntimeManifest) -> Vec<u8> {
    let hash = |path: &str| format!("{:x}", Sha256::digest(fs::read(path).unwrap()));
    let artifacts = manifest
        .artifacts
        .iter()
        .map(|path| (path.clone(), hash(path)))
        .collect::<BTreeMap<_, _>>();
    serde_json::to_vec_pretty(&serde_json::json!({
        "manifest":manifest,"executable_sha256":hash(&manifest.launch.program),"probe_sha256":hash(&manifest.probe.program),"artifacts_sha256":artifacts,
        "probe":null,"model_fingerprint":"","launch_fingerprint":"","error":null
    })).unwrap()
}

#[test]
fn owned_helper_migration_requires_the_complete_generated_contract_and_preserves_existing_data() {
    const CHILD: &str = "AIOLM_AUTO_CONTRACT_FIXTURE";
    const FILTER: &str = "providers::runtime_auto::tests::owned_helper_migration_requires_the_complete_generated_contract_and_preserves_existing_data";
    if std::env::var_os(CHILD).is_none() {
        let original = std::env::var_os("AIOLM_HOME");
        let area = Area::new();
        // Keep the process-global environment unchanged in the test runner.
        let mut command = crate::procutil::std_command(std::env::current_exe().unwrap());
        command
            .args(["--exact", FILTER, "--nocapture", "--test-threads=1"])
            .env(CHILD, &area.0)
            .env("AIOLM_HOME", area.0.join("한글 {model}=home"));
        let output = crate::procutil::capture_output_cancellable(
            &mut command,
            Duration::from_secs(45),
            256 * 1024,
            None,
        )
        .unwrap();
        assert_eq!(std::env::var_os("AIOLM_HOME"), original);
        assert!(
            output.status.success(),
            "isolated automatic contract fixture failed:\n{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed; 0 failed"));
        return;
    }
    let area = PathBuf::from(std::env::var_os(CHILD).unwrap());
    assert_eq!(
        fs::read(area.join(".test-owner")).unwrap(),
        b"synthetic automatic connection fixture"
    );
    assert_eq!(
        PathBuf::from(std::env::var_os("AIOLM_HOME").unwrap()),
        area.join("한글 {model}=home")
    );
    let directory = registry::root()
        .join("custom.auto-0123456789abcdef")
        .join("connection-0123456789abcdef");
    fs::create_dir_all(&directory).unwrap();
    let spec_path = directory.join("connection.json");
    let registration_path = directory.join("registration.json");
    let helper = area.join("previous-app-build");
    fs::write(&helper, b"synthetic previous helper identity").unwrap();
    let attached = attached_spec(&directory);
    fs::write(&attached.model_path, b"synthetic model reference").unwrap();
    fs::write(&spec_path, serde_json::to_vec(&attached).unwrap()).unwrap();
    let manifest = manifest_for(&attached, &helper);
    assert!(is_owned_manifest(&manifest));
    // Moving an old trusted helper does not make its generated contract a
    // third-party adapter; refresh still rechecks all external hashes.
    fs::remove_file(&helper).unwrap();
    assert!(is_owned_manifest(&manifest));
    fs::write(&helper, b"synthetic previous helper identity").unwrap();

    type Mutation = fn(&mut registry::RuntimeManifest);
    let mutations: &[Mutation] = &[
        |m| m.schema_version = 2,
        |m| m.adapter_version = 2,
        |m| m.protocol = "other".into(),
        |m| m.health_path = "/different".into(),
        |m| m.health_authenticated = true,
        |m| m.model_formats = vec!["gguf".into()],
        |m| m.platforms.clear(),
        |m| m.probe.args.push("extra".into()),
        |m| m.launch.args[1] = "other".into(),
        |m| {
            m.probe.env.insert("EXTRA".into(), "value".into());
        },
        |m| m.launch.env.clear(),
        |m| m.models.clear(),
        |m| m.artifacts.clear(),
        |m| m.artifacts.push(m.artifacts[0].clone()),
        |m| m.launch.working_directory = Some(std::env::temp_dir().to_string_lossy().into_owned()),
    ];
    for mutate in mutations {
        let mut changed = manifest.clone();
        mutate(&mut changed);
        assert!(!is_owned_manifest(&changed));
    }
    for base_url in [
        "http://example.invalid/v1",
        "http://127.0.0.1:43121/v1?credential=synthetic",
    ] {
        let mut changed = attached.clone();
        changed.target = Target::Attached {
            base_url: base_url.into(),
        };
        fs::write(&spec_path, serde_json::to_vec(&changed).unwrap()).unwrap();
        assert!(!is_owned_manifest(&manifest));
    }
    let mut changed = attached.clone();
    changed.upstream_model = None;
    fs::write(&spec_path, serde_json::to_vec(&changed).unwrap()).unwrap();
    assert!(!is_owned_manifest(&manifest));

    // A server listing several models registers each under its own
    // app-owned reference, in order, without a model choice.
    let mut several = attached.clone();
    several.attached_models = ["synthetic-model", "second-model"]
        .iter()
        .enumerate()
        .map(|(index, model)| AttachedModel {
            reference: attached_reference(&directory, index)
                .to_string_lossy()
                .into_owned(),
            model: (*model).into(),
        })
        .collect();
    fs::write(&spec_path, serde_json::to_vec(&several).unwrap()).unwrap();
    let mut several_manifest = manifest.clone();
    several_manifest.models.push(registry::ModelBinding {
        path: several.attached_models[1].reference.clone(),
        name: "second-model".into(),
    });
    assert!(is_owned_manifest(&several_manifest));
    // The library list must match the served list exactly.
    assert!(!is_owned_manifest(&manifest));
    let mut reordered = several_manifest.clone();
    reordered.models.reverse();
    assert!(!is_owned_manifest(&reordered));
    let mut duplicate = several.clone();
    duplicate.attached_models[1].model = "synthetic-model".into();
    fs::write(&spec_path, serde_json::to_vec(&duplicate).unwrap()).unwrap();
    assert!(!is_owned_manifest(&several_manifest));
    let mut first_differs = several.clone();
    first_differs.upstream_model = Some("second-model".into());
    fs::write(&spec_path, serde_json::to_vec(&first_differs).unwrap()).unwrap();
    assert!(!is_owned_manifest(&several_manifest));
    fs::write(&spec_path, serde_json::to_vec(&attached).unwrap()).unwrap();

    let runtime = tokio::runtime::Runtime::new().unwrap();
    let cfg = crate::config::AppConfig {
        active_provider: attached.engine_id.as_str().into(),
        active_runtime: attached.runtime_id.clone(),
        active_model: attached.model_path.clone(),
        ..Default::default()
    };
    let record = record_bytes(&manifest);
    fs::write(&registration_path, &record).unwrap();
    let mut changed = fs::read(&spec_path).unwrap();
    changed.push(b' ');
    fs::write(&spec_path, changed).unwrap();
    let error = runtime.block_on(registry::refresh(&cfg, None)).unwrap_err();
    assert!(error.message.contains("artifact changed"), "{error}");
    assert_eq!(fs::read(&registration_path).unwrap(), record);
    fs::write(&spec_path, serde_json::to_vec(&attached).unwrap()).unwrap();
    let mut incomplete: serde_json::Value = serde_json::from_slice(&record).unwrap();
    incomplete["artifacts_sha256"] = serde_json::json!({});
    let incomplete = serde_json::to_vec(&incomplete).unwrap();
    fs::write(&registration_path, &incomplete).unwrap();
    let error = runtime.block_on(registry::refresh(&cfg, None)).unwrap_err();
    assert!(error.message.contains("incomplete"), "{error}");
    assert_eq!(fs::read(&registration_path).unwrap(), incomplete);

    let engine = area.join("external-engine");
    let script = area.join("external-entry-script");
    let model = area.join("selected-model.gguf");
    fs::write(&engine, b"synthetic engine identity").unwrap();
    fs::write(&script, b"synthetic entry script identity").unwrap();
    fs::write(&model, b"synthetic model data").unwrap();
    let mut managed = attached.clone();
    managed.model_path = model.to_string_lossy().into_owned();
    managed.upstream_model = None;
    managed.target = Target::Managed {
        launch: registry::ProcessSpec {
            program: engine.to_string_lossy().into_owned(),
            args: vec![
                script.to_string_lossy().into_owned(),
                "serve".into(),
                "llm".into(),
                "--model".into(),
                "{model}".into(),
                "--port={port}".into(),
                "--host={host}".into(),
                "--alias".into(),
                "{model_alias}".into(),
            ],
            env: BTreeMap::new(),
            working_directory: Some(area.to_string_lossy().into_owned()),
        },
        artifacts: vec![script.to_string_lossy().into_owned()],
    };
    fs::write(&spec_path, serde_json::to_vec(&managed).unwrap()).unwrap();
    let mut managed_manifest = manifest_for(&managed, &helper);
    managed_manifest.artifacts.extend([
        engine.to_string_lossy().into_owned(),
        script.to_string_lossy().into_owned(),
    ]);
    assert!(is_owned_manifest(&managed_manifest));
    let mut public_bind = managed.clone();
    if let Target::Managed { launch, .. } = &mut public_bind.target {
        launch.args.retain(|arg| !has_binding(arg, "{host}"));
    }
    fs::write(&spec_path, serde_json::to_vec(&public_bind).unwrap()).unwrap();
    assert!(!is_owned_manifest(&managed_manifest));
    // A new managed connection binds no model at all; it may not list one
    // in the library either.
    let mut unbound = managed.clone();
    unbound.model_path.clear();
    unbound.served_alias = None;
    fs::write(&spec_path, serde_json::to_vec(&unbound).unwrap()).unwrap();
    let mut unbound_manifest = managed_manifest.clone();
    assert!(!is_owned_manifest(&unbound_manifest));
    unbound_manifest.models.clear();
    assert!(is_owned_manifest(&unbound_manifest));
    fs::write(&spec_path, serde_json::to_vec(&managed).unwrap()).unwrap();
    assert!(!is_owned_manifest(&unbound_manifest));
    for missing in [&engine, &script] {
        let mut changed = managed_manifest.clone();
        changed.artifacts.retain(|path| Path::new(path) != missing);
        assert!(!is_owned_manifest(&changed));
    }
    let managed_record = record_bytes(&managed_manifest);
    fs::write(&registration_path, &managed_record).unwrap();
    // A legacy spec (launch/artifacts only) derives the real scoped help
    // head, never the AioLM proxy's internal command.
    let mut options_cfg = crate::config::AppConfig {
        active_model: managed.model_path.clone(),
        ..cfg.clone()
    };
    let root = registry::root();
    let target = super::super::runtime_schema::help_target(&root, &options_cfg).unwrap();
    assert_eq!(target.program, engine.to_string_lossy());
    assert_eq!(
        target.prefix,
        [
            script.to_string_lossy().into_owned(),
            "serve".into(),
            "llm".into()
        ]
    );
    assert_eq!(target.request.scope, ["serve", "llm"]);
    let expected_engine =
        crate::verbatim_path::strip_windows_verbatim_prefix_str(engine.to_string_lossy().as_ref())
            .into_owned();
    let expected_script =
        crate::verbatim_path::strip_windows_verbatim_prefix_str(script.to_string_lossy().as_ref())
            .into_owned();
    let expected_model =
        crate::verbatim_path::strip_windows_verbatim_prefix_str(&managed.model_path).into_owned();
    assert_eq!(
        connection_presentation(&managed_manifest),
        Some(("serve llm".into(), expected_engine.clone()))
    );
    let help =
        super::super::runtime_schema::manifest_help_command(&managed_manifest, &target.request)
            .unwrap();
    let identity = help.identity(&AtomicBool::new(false)).unwrap();
    let output = |text: &str| super::super::runtime_help::TextOutput {
        text: text.into(),
        clean_text: text.into(),
        encoding: "utf-8".into(),
        decoding_loss: false,
        truncated: false,
        read_error: None,
        raw_bytes_base64: None,
    };
    let report = super::super::runtime_help::HelpReport {
        identity, scope: vec!["serve".into(), "llm".into()],
        stdout: output("Options:\n  -m, --model PATH  model path\n  -p, --port PORT  listening port\n  --host HOST  bind address\n  -a, --alias NAME  served model name\n  --fresh-label TEXT  literal label\n  --fresh-count N  worker count\n"),
        stderr: output(""), exit_code: Some(0), success: true,
        cancelled: false, timed_out: false, error: None, elapsed_ms: 1,
    };
    let schema = super::super::runtime_help::parse::parse_help_report(
        &report,
        super::super::runtime_options::SchemaBinding {
            engine: managed.engine_id.as_str().into(),
            runtime: managed.runtime_id.clone(),
            fingerprint: report.identity.fingerprint.clone(),
        },
    )
    .unwrap();
    super::super::runtime_help::store::save_snapshot(
        &root,
        managed.engine_id.as_str(),
        &managed.runtime_id,
        &super::super::runtime_help::store::HelpSnapshot {
            report: report.clone(),
            schema,
        },
    )
    .unwrap();
    super::super::runtime_schema::accept(
        &root,
        &options_cfg,
        &report.identity.fingerprint,
        &target.request,
    )
    .unwrap();
    let effective = super::super::runtime_schema::effective(&root, &options_cfg, true).unwrap();
    assert!(effective.supports_launch_args);
    let label_key = effective
        .schema
        .options
        .iter()
        .find(|option| option.spellings.iter().any(|s| s.flag == "--fresh-label"))
        .unwrap()
        .key
        .clone();
    let alias = effective
        .schema
        .options
        .iter()
        .find(|option| option.spellings.iter().any(|s| s.flag == "-a"))
        .unwrap();
    assert_eq!(
        alias.managed,
        Some(super::super::runtime_options::ManagedBinding::Model)
    );
    options_cfg.provider_options.insert(
        managed.engine_id.as_str().into(),
        serde_json::json!({label_key: "{port}", "extra_args": ["--unlisted", "{model}"]})
            .as_object()
            .unwrap()
            .clone(),
    );
    let tail = resolved_option_transport(&root, &options_cfg, &managed_manifest)
        .unwrap()
        .unwrap();
    assert_eq!(&tail[..2], ["--", ARGV_HEADER]);
    let transport: OptionTransport = serde_json::from_str(&tail[2]).unwrap();
    let Target::Managed { launch, .. } = &managed.target else {
        unreachable!()
    };
    let actual = transported_arguments(
        launch,
        Some(&transport),
        &managed.model_path,
        43123,
        "owned-alias",
    )
    .unwrap();
    assert!(!actual.iter().any(|arg| arg.contains(r"\\?\")));
    assert_eq!(
        actual,
        [
            expected_script.clone(),
            "serve".into(),
            "llm".into(),
            "--model".into(),
            expected_model.clone(),
            "--port=43123".into(),
            "--host=127.0.0.1".into(),
            "--alias".into(),
            "owned-alias".into(),
            "--fresh-label".into(),
            "{port}".into(),
            "--unlisted".into(),
            "{model}".into(),
        ]
    );
    // The preview's engine command is the program the helper starts with
    // the same arguments, without the helper or its transport header.
    let engine_preview = engine_command_preview(&root, &options_cfg, &managed_manifest, 43123)
        .unwrap()
        .unwrap();
    let spec = owned_spec(&managed_manifest).unwrap();
    let legacy_alias = format!("aiolm-{}", spec.runtime_id);
    let served = spec.served_alias.as_deref().unwrap_or(&legacy_alias);
    let mut expected = vec![expected_engine.clone()];
    expected.extend(
        transported_arguments(
            launch,
            Some(&transport),
            &options_cfg.active_model,
            43123,
            served,
        )
        .unwrap(),
    );
    assert_eq!(engine_preview, expected);
    assert!(!engine_preview.iter().any(|arg| arg.contains(r"\\?\")));
    assert!(engine_preview.contains(&"--fresh-label".to_string()));
    assert!(engine_preview.contains(&"--port=43123".to_string()));
    assert!(!engine_preview
        .iter()
        .any(|arg| arg == ARGV_HEADER || arg == "--"));
    let mut invalid: OptionTransport = serde_json::from_str(&tail[2]).unwrap();
    invalid.bindings.clear();
    assert!(transported_arguments(
        launch,
        Some(&invalid),
        &managed.model_path,
        43123,
        "owned-alias"
    )
    .is_err());
    options_cfg
        .provider_options
        .get_mut(managed.engine_id.as_str())
        .unwrap()
        .insert(alias.key.clone(), serde_json::json!("not-owned"));
    assert!(resolved_option_transport(&root, &options_cfg, &managed_manifest).is_err());
    options_cfg.provider_options.insert(
        managed.engine_id.as_str().into(),
        serde_json::json!({"extra_args":["-anot-owned"]})
            .as_object()
            .unwrap()
            .clone(),
    );
    let values = &options_cfg.provider_options[managed.engine_id.as_str()];
    let issues = super::super::runtime_schema::saved_issues(
        &root,
        &options_cfg,
        values,
        &std::collections::BTreeSet::new(),
    );
    assert!(issues.iter().any(|issue| issue.key == "extra_args"));
    assert!(super::super::runtime_schema::additional_launch_args(&root, &options_cfg).is_err());
    // An app update replaces the helper (AioLM itself). The inventory keeps
    // offering the connection; the next probe adopts the running build.
    // Changed engine-side files still make it unusable.
    fs::write(&helper, b"synthetic updated app build").unwrap();
    let reports = |problem: &str| {
        registry::runtime_instances().iter().any(|instance| {
            instance.id == managed.runtime_id
                && instance.problems.iter().any(|text| text.contains(problem))
        })
    };
    assert!(!reports("changed"));
    fs::write(&script, b"updated external entry script").unwrap();
    assert!(reports("artifact changed"));
    let managed_cfg = crate::config::AppConfig {
        active_model: managed.model_path.clone(),
        ..cfg.clone()
    };
    let error = runtime
        .block_on(registry::refresh(&managed_cfg, None))
        .unwrap_err();
    assert!(error.message.contains("artifact changed"), "{error}");
    assert_eq!(fs::read(&registration_path).unwrap(), managed_record);
    assert_eq!(fs::read(&engine).unwrap(), b"synthetic engine identity");
    assert_eq!(fs::read(&model).unwrap(), b"synthetic model data");
    assert_eq!(
        fs::read(&attached.model_path).unwrap(),
        b"synthetic model reference"
    );
}

#[tokio::test]
async fn automatic_helper_rejects_malformed_transport_before_opening_metadata() {
    for (args, error) in [
        (
            vec![INTERNAL, "probe", "not-an-address", "model", "extra"],
            "invalid automatic option transport header",
        ),
        (
            vec![INTERNAL, "serve", "not-an-address", "model"],
            "invalid internal automatic connection header",
        ),
        (
            vec![INTERNAL, "serve", "not-an-address", "model", "not-a-port"],
            "invalid assigned port",
        ),
        (
            vec![
                INTERNAL,
                "probe",
                "not-an-address",
                "model",
                "--",
                ARGV_HEADER,
                "{}",
            ],
            "invalid automatic option transport",
        ),
        (
            vec![
                INTERNAL,
                "probe",
                "not-an-address",
                "model",
                "--",
                ARGV_HEADER,
                r#"{"version":2,"argv":[],"bindings":{}}"#,
            ],
            "unsupported automatic option transport version",
        ),
    ] {
        let args = args.into_iter().map(str::to_owned).collect::<Vec<_>>();
        assert_eq!(run_internal(&args).await.unwrap_err().message, error);
    }
}

#[test]
fn preview_and_launch_args_strip_windows_verbatim_prefixes_for_models_and_sidecars() {
    let verbatim_program = r"\\?\C:\한글 엔진\bin dir\synthetic-engine.exe";
    let verbatim_script = r"\\?\C:\한글 스크립트\entry point.py";
    let verbatim_model = r"\\?\C:\한글 모델\sub dir\primary.gguf";
    let verbatim_unc_model = r"\\?\UNC\fileserver\models\한글 공유\unc-model.gguf";
    let verbatim_mmproj = r"\\?\C:\한글 모델\mmproj-vision.gguf";
    let verbatim_draft = r"\\?\UNC\fileserver\models\한글 공유\draft model.gguf";
    let verbatim_mtp = r"\\?\C:\한글 모델\mtp head.gguf";

    let launch = registry::ProcessSpec {
        program: verbatim_program.into(),
        args: vec![
            verbatim_script.into(),
            "serve".into(),
            "--model".into(),
            "{model}".into(),
            "--port={port}".into(),
            "--host={host}".into(),
        ],
        env: BTreeMap::new(),
        working_directory: None,
    };
    let transport = OptionTransport {
        version: 1,
        argv: vec![
            verbatim_script.into(),
            "serve".into(),
            "--model".into(),
            "{model}".into(),
            "--port={port}".into(),
            "--host={host}".into(),
            "--mmproj".into(),
            verbatim_mmproj.into(),
            format!("--model-draft={verbatim_draft}"),
            "--mtp-model".into(),
            verbatim_mtp.into(),
        ],
        bindings: BTreeMap::from([
            (3, "{model}".into()),
            (4, "--port={port}".into()),
            (5, "--host={host}".into()),
        ]),
    };

    let drive_args = transported_arguments(
        &launch,
        Some(&transport),
        verbatim_model,
        8080,
        "synthetic-alias",
    )
    .unwrap();
    assert_eq!(
        drive_args,
        [
            r"C:\한글 스크립트\entry point.py",
            "serve",
            "--model",
            r"C:\한글 모델\sub dir\primary.gguf",
            "--port=8080",
            "--host=127.0.0.1",
            "--mmproj",
            r"C:\한글 모델\mmproj-vision.gguf",
            r"--model-draft=\\fileserver\models\한글 공유\draft model.gguf",
            "--mtp-model",
            r"C:\한글 모델\mtp head.gguf",
        ]
    );
    assert!(drive_args
        .iter()
        .all(|arg| !arg.contains(r"\\?\") && !arg.contains('?')));

    let unc_args = transported_arguments(
        &launch,
        Some(&transport),
        verbatim_unc_model,
        8080,
        "synthetic-alias",
    )
    .unwrap();
    assert_eq!(unc_args[3], r"\\fileserver\models\한글 공유\unc-model.gguf");
    assert!(unc_args
        .iter()
        .all(|arg| !arg.contains(r"\\?\") && !arg.contains('?')));

    assert!(crate::verbatim_path::same_verbatim_stripped_path(
        r"C:\한글 모델\sub dir\primary.gguf",
        verbatim_model
    ));
    assert!(crate::verbatim_path::same_verbatim_stripped_path(
        r"\\fileserver\models\한글 공유\unc-model.gguf",
        verbatim_unc_model
    ));
}

#[cfg(windows)]
#[test]
fn command_preview_and_engine_preview_omit_windows_verbatim_prefixes_end_to_end() {
    const CHILD: &str = "AIOLM_AUTO_VERBATIM_PREVIEW_FIXTURE";
    const FILTER: &str = "providers::runtime_auto::tests::command_preview_and_engine_preview_omit_windows_verbatim_prefixes_end_to_end";
    if std::env::var_os(CHILD).is_none() {
        let area = Area::new();
        let mut command = crate::procutil::std_command(std::env::current_exe().unwrap());
        command
            .args(["--exact", FILTER, "--nocapture", "--test-threads=1"])
            .env(CHILD, &area.0)
            .env("AIOLM_HOME", area.0.join("aiolm home"));
        let output = crate::procutil::capture_output_cancellable(
            &mut command,
            Duration::from_secs(45),
            256 * 1024,
            None,
        )
        .unwrap();
        assert!(
            output.status.success(),
            "isolated verbatim preview fixture failed:\n{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed; 0 failed"));
        return;
    }
    let area = PathBuf::from(std::env::var_os(CHILD).unwrap());
    let engine_dir = area.join("한글 엔진 dir");
    fs::create_dir_all(&engine_dir).unwrap();
    let engine = engine_dir.join("synthetic-engine.exe");
    let model = engine_dir.join("한글 primary.gguf");
    let mmproj = engine_dir.join("한글 mmproj.gguf");
    let draft = engine_dir.join("한글 draft.gguf");
    let mtp = engine_dir.join("한글 mtp.gguf");
    for file in [&engine, &model, &mmproj, &draft, &mtp] {
        fs::write(file, b"synthetic bytes").unwrap();
    }
    let engine_id = ProviderId::parse("custom.auto-fedcba9876543210").unwrap();
    let runtime_id = "connection-fedcba9876543210".to_string();
    let directory = registry::root().join(engine_id.as_str()).join(&runtime_id);
    fs::create_dir_all(&directory).unwrap();
    let spec_path = directory.join("connection.json");
    let registration_path = directory.join("registration.json");
    let helper = std::env::current_exe().unwrap();
    let verbatim = |path: &Path| {
        let text = path.to_string_lossy();
        if text.starts_with(r"\\?\") {
            text.into_owned()
        } else {
            format!(r"\\?\{text}")
        }
    };
    let verbatim_model = verbatim(&model);
    let verbatim_engine = verbatim(&engine);
    let spec = ConnectionSpec {
        version: 1,
        engine_id,
        runtime_id: runtime_id.clone(),
        target: Target::Managed {
            launch: registry::ProcessSpec {
                program: verbatim_engine.clone(),
                args: vec![
                    "serve".into(),
                    "--model".into(),
                    "{model}".into(),
                    "--port={port}".into(),
                    "--host={host}".into(),
                ],
                env: BTreeMap::new(),
                working_directory: Some(verbatim(&engine_dir)),
            },
            artifacts: vec![],
        },
        model_path: verbatim_model.clone(),
        upstream_model: None,
        served_alias: Some("synthetic-model".into()),
        attached_models: vec![],
    };
    fs::write(&spec_path, serde_json::to_vec(&spec).unwrap()).unwrap();
    let mut manifest = manifest_for(&spec, &helper);
    manifest.artifacts.push(verbatim_engine.clone());
    fs::write(&registration_path, record_bytes(&manifest)).unwrap();

    let clean_model = crate::verbatim_path::strip_windows_verbatim_prefix(model)
        .to_string_lossy()
        .into_owned();
    let mut cfg = crate::config::AppConfig {
        active_provider: engine_id.as_str().into(),
        active_runtime: runtime_id.clone(),
        active_model: clean_model.clone(),
        port: 43125,
        ..Default::default()
    };
    let root = registry::root();
    let target = super::super::runtime_schema::help_target(&root, &cfg).unwrap();
    let help =
        super::super::runtime_schema::manifest_help_command(&manifest, &target.request).unwrap();
    let identity = help.identity(&AtomicBool::new(false)).unwrap();
    let output = |text: &str| super::super::runtime_help::TextOutput {
        text: text.into(),
        clean_text: text.into(),
        encoding: "utf-8".into(),
        decoding_loss: false,
        truncated: false,
        read_error: None,
        raw_bytes_base64: None,
    };
    let report = super::super::runtime_help::HelpReport {
        identity,
        scope: target.request.scope.clone(),
        stdout: output("Options:\n  -m, --model PATH  model path\n  -p, --port PORT  listening port\n  --host HOST  bind address\n  --mmproj PATH  multimodal projector\n  --model-draft PATH  draft model\n"),
        stderr: output(""),
        exit_code: Some(0),
        success: true,
        cancelled: false,
        timed_out: false,
        error: None,
        elapsed_ms: 1,
    };
    let schema = super::super::runtime_help::parse::parse_help_report(
        &report,
        super::super::runtime_options::SchemaBinding {
            engine: engine_id.as_str().into(),
            runtime: runtime_id.clone(),
            fingerprint: report.identity.fingerprint.clone(),
        },
    )
    .unwrap();
    super::super::runtime_help::store::save_snapshot(
        &root,
        engine_id.as_str(),
        &runtime_id,
        &super::super::runtime_help::store::HelpSnapshot {
            report: report.clone(),
            schema,
        },
    )
    .unwrap();
    super::super::runtime_schema::accept(
        &root,
        &cfg,
        &report.identity.fingerprint,
        &target.request,
    )
    .unwrap();
    let effective = super::super::runtime_schema::effective(&root, &cfg, true).unwrap();
    let key_for = |flag: &str| {
        effective
            .schema
            .options
            .iter()
            .find(|option| option.spellings.iter().any(|s| s.flag == flag))
            .unwrap()
            .key
            .clone()
    };
    let mmproj_key = key_for("--mmproj");
    let draft_key = key_for("--model-draft");
    cfg.provider_options.insert(
        engine_id.as_str().into(),
        serde_json::json!({
            mmproj_key: verbatim(&mmproj),
            draft_key: verbatim(&draft),
            "extra_args": [format!("--mtp-model={}", verbatim(&mtp))],
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    let preview = super::super::command_preview(&cfg).unwrap();
    let engine_argv = preview
        .engine_argv
        .expect("managed external engine preview");
    assert!(
        engine_argv
            .iter()
            .all(|arg| !arg.contains(r"\\?\") && !arg.contains('?')),
        "{engine_argv:?}"
    );
    assert!(
        preview
            .argv
            .iter()
            .all(|arg| !arg.contains(r"\\?\") && !arg.contains('?')),
        "{:?}",
        preview.argv
    );
    assert!(
        engine_argv
            .windows(2)
            .any(|pair| pair == ["--model", clean_model.as_str()]),
        "{engine_argv:?}"
    );
    assert!(
        engine_argv.windows(2).any(|pair| pair
            == [
                "--mmproj",
                crate::verbatim_path::strip_windows_verbatim_prefix(mmproj.clone())
                    .to_string_lossy()
                    .as_ref()
            ]),
        "{engine_argv:?}"
    );
    assert!(
        engine_argv.windows(2).any(|pair| pair
            == [
                "--model-draft",
                crate::verbatim_path::strip_windows_verbatim_prefix(draft.clone())
                    .to_string_lossy()
                    .as_ref()
            ]),
        "{engine_argv:?}"
    );
    assert!(
        engine_argv.contains(&format!(
            "--mtp-model={}",
            crate::verbatim_path::strip_windows_verbatim_prefix(mtp).to_string_lossy()
        )),
        "{engine_argv:?}"
    );
}

#[test]
fn engine_command_from_helper_argv_reconstructs_managed_and_rejects_untrusted_specs() {
    let area = Area::new();
    let registry_root = area.0.join("adapters");
    let engine_dir = area.0.join("한글 엔진 dir");
    fs::create_dir_all(&engine_dir).unwrap();
    let engine = engine_dir.join("synthetic-engine.exe");
    let model = engine_dir.join("한글 model.gguf");
    fs::write(&engine, b"synthetic engine").unwrap();
    fs::write(&model, b"synthetic model").unwrap();

    let clean_path = |path: &Path| {
        crate::verbatim_path::strip_windows_verbatim_prefix(path.to_path_buf())
            .to_string_lossy()
            .into_owned()
    };
    let clean_engine = clean_path(&engine);
    let clean_model = clean_path(&model);
    #[cfg(windows)]
    let stored_engine = format!(r"\\?\{clean_engine}");
    #[cfg(not(windows))]
    let stored_engine = clean_engine.clone();
    #[cfg(windows)]
    let stored_model = format!(r"\\?\{clean_model}");
    #[cfg(not(windows))]
    let stored_model = clean_model.clone();

    let engine_id = ProviderId::parse("custom.auto-0123456789abcdef").unwrap();
    let runtime_id = "connection-0123456789abcdef".to_string();
    let conn_dir = registry_root.join(engine_id.as_str()).join(&runtime_id);
    fs::create_dir_all(&conn_dir).unwrap();
    let spec_path = conn_dir.join("connection.json");
    let launch_spec = registry::ProcessSpec {
        program: stored_engine,
        args: vec![
            "serve".into(),
            "--model".into(),
            "{model}".into(),
            "--port={port}".into(),
            "--host={host}".into(),
            "--alias".into(),
            "{model_alias}".into(),
        ],
        env: BTreeMap::new(),
        working_directory: None,
    };
    let spec = ConnectionSpec {
        version: 1,
        engine_id,
        runtime_id: runtime_id.clone(),
        target: Target::Managed {
            launch: launch_spec.clone(),
            artifacts: vec![],
        },
        model_path: stored_model.clone(),
        upstream_model: None,
        served_alias: Some("synthetic-served-model".into()),
        attached_models: vec![],
    };
    fs::write(&spec_path, serde_json::to_vec(&spec).unwrap()).unwrap();

    // Record accepted help with a schema-marked sensitive option in the same registry root.
    let mut help_schema = super::super::runtime_options::OptionSchema {
        schema_version: super::super::runtime_options::SCHEMA_VERSION,
        binding: super::super::runtime_options::SchemaBinding {
            engine: engine_id.as_str().into(),
            runtime: runtime_id.clone(),
            fingerprint: "a".repeat(64),
        },
        options: vec![super::super::runtime_options::OptionDefinition {
            key: "secret_token".into(),
            scope: vec!["serve".into()],
            spellings: vec![
                super::super::runtime_options::Spelling {
                    flag: "--secret-token".into(),
                    style: super::super::runtime_options::ValueStyle::Separate,
                    polarity: None,
                },
                super::super::runtime_options::Spelling {
                    flag: "-st".into(),
                    style: super::super::runtime_options::ValueStyle::Separate,
                    polarity: None,
                },
            ],
            position: None,
            kind: super::super::runtime_options::Fact {
                value: Some(super::super::runtime_options::ValueKind::Text),
                certainty: super::super::runtime_options::Certainty::Verified,
                source: Some(super::super::runtime_options::Source::Adapter {
                    id: "synthetic".into(),
                    revision: "1".into(),
                }),
            },
            arity: super::super::runtime_options::Fact {
                value: Some(super::super::runtime_options::Arity {
                    min: 1,
                    max: Some(1),
                }),
                certainty: super::super::runtime_options::Certainty::Verified,
                source: Some(super::super::runtime_options::Source::Adapter {
                    id: "synthetic".into(),
                    revision: "1".into(),
                }),
            },
            repeatable: super::super::runtime_options::Fact::default(),
            choices: super::super::runtime_options::Fact::default(),
            range: super::super::runtime_options::Fact::default(),
            unit: super::super::runtime_options::Fact::default(),
            runtime_default: super::super::runtime_options::Fact::default(),
            group: "options".into(),
            help: String::new(),
            target: super::super::runtime_options::Target::Launch,
            request_field: super::super::runtime_options::Fact::default(),
            restart_required: super::super::runtime_options::Fact::default(),
            sensitive: super::super::runtime_options::Fact {
                value: Some(true),
                certainty: super::super::runtime_options::Certainty::Verified,
                source: Some(super::super::runtime_options::Source::Adapter {
                    id: "synthetic".into(),
                    revision: "1".into(),
                }),
            },
            local_path: super::super::runtime_options::Fact::default(),
            benchmark_public: super::super::runtime_options::Fact::default(),
            benchmark_name: super::super::runtime_options::Fact::default(),
            benchmark_role: super::super::runtime_options::Fact::default(),
            managed: None,
            raw_spans: vec![],
        }],
        constraints: vec![],
        raw_help: vec![],
        end_of_options: super::super::runtime_options::Fact::default(),
    };
    let mut temp_report = super::super::runtime_help::HelpReport {
        identity: super::super::runtime_help::Identity {
            fingerprint: "a".repeat(64),
            executable_sha256: "b".repeat(64),
            artifacts_sha256: BTreeMap::new(),
            parser_version: super::super::runtime_help::PARSER_VERSION,
        },
        scope: vec!["serve".into()],
        stdout: super::super::runtime_help::TextOutput {
            text: "Options:".into(),
            clean_text: "Options:".into(),
            encoding: "utf-8".into(),
            decoding_loss: false,
            truncated: false,
            read_error: None,
            raw_bytes_base64: None,
        },
        stderr: super::super::runtime_help::TextOutput {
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
    };
    help_schema.constraints.clear();
    temp_report.scope = vec!["serve".into()];
    super::super::runtime_help::store::save_snapshot(
        &registry_root,
        engine_id.as_str(),
        &runtime_id,
        &super::super::runtime_help::store::HelpSnapshot {
            report: temp_report,
            schema: help_schema,
        },
    )
    .unwrap();
    let help_dir = super::super::runtime_help::store::snapshot_root(
        &registry_root,
        engine_id.as_str(),
        &runtime_id,
    )
    .unwrap();
    let accepted = super::super::runtime_schema::AcceptedHelp {
        version: super::super::runtime_schema::ACCEPTED_VERSION,
        working_directory: None,
        fingerprint: "a".repeat(64),
        request: super::super::runtime_schema::HelpRequest {
            encoding: None,
            locale: None,
            working_directory: None,
            program: None,
            args: vec!["serve".into(), "--help".into()],
            scope: vec!["serve".into()],
        },
    };
    fs::write(
        help_dir.join("accepted.json"),
        serde_json::to_vec(&accepted).unwrap(),
    )
    .unwrap();

    let encoded = encoded_spec_path(&spec_path).unwrap();
    // 1. Without option transport tail, full executable argv.
    let basic_args = vec![
        r"C:\synthetic\aiolm.exe".into(),
        INTERNAL.into(),
        "serve".into(),
        encoded.clone(),
        clean_model.clone(),
        "43210".into(),
    ];
    let basic = engine_command_from_helper_argv(&registry_root, &basic_args)
        .expect("managed spec reconstructs without option transport");
    assert_eq!(
        basic,
        [
            clean_engine.as_str(),
            "serve",
            "--model",
            clean_model.as_str(),
            "--port={port}",
            "--host=127.0.0.1",
            "--alias",
            "synthetic-served-model",
        ]
    );
    assert!(basic.iter().all(|arg| !arg.contains("43210")));
    assert!(basic.iter().all(|arg| !arg.contains(r"\\?\")));

    // 2. With option transport tail and leading INTERNAL (cli-style slice), masking --api-key and schema-sensitive flags.
    let mut transport_argv = launch_spec.args.clone();
    transport_argv.extend([
        "--api-key".into(),
        "SYNTHETIC-API-KEY".into(),
        "--secret-token".into(),
        "-leading-dash-secret".into(),
        "-st=INLINE-SECRET".into(),
        "--ctx-size".into(),
        "4096".into(),
    ]);
    let transport = OptionTransport {
        version: 1,
        argv: transport_argv,
        bindings: BTreeMap::from([
            (2, "{model}".into()),
            (3, "--port={port}".into()),
            (4, "--host={host}".into()),
            (6, "{model_alias}".into()),
        ]),
    };
    let transport_args = vec![
        INTERNAL.into(),
        "serve".into(),
        encoded.clone(),
        stored_model,
        "43210".into(),
        "--".into(),
        ARGV_HEADER.into(),
        serde_json::to_string(&transport).unwrap(),
    ];
    let with_transport = engine_command_from_helper_argv(&registry_root, &transport_args)
        .expect("managed spec with transport reconstructs and masks secrets");
    assert_eq!(
        with_transport,
        [
            clean_engine.as_str(),
            "serve",
            "--model",
            clean_model.as_str(),
            "--port={port}",
            "--host=127.0.0.1",
            "--alias",
            "synthetic-served-model",
            "--api-key",
            "[redacted]",
            "--secret-token",
            "[redacted]",
            "-st=[redacted]",
            "--ctx-size",
            "4096",
        ]
    );

    // 3. A connection is not bound to one model: another library model is
    // reconstructed with its own readable served name.
    let other = engine_dir.join("Other Model-00001-of-00002.gguf");
    let mut other_model = basic_args.clone();
    other_model[4] = other.to_string_lossy().into_owned();
    let rebuilt = engine_command_from_helper_argv(&registry_root, &other_model).unwrap();
    assert!(rebuilt.contains(&clean_path(&other)));
    assert_eq!(rebuilt.last().map(String::as_str), Some("Other-Model"));

    // 4. Rejections: missing model, malformed transport, probe subcommand, non-numeric port, non-helper args.
    let mut no_model = basic_args.clone();
    no_model[4] = String::new();
    assert!(engine_command_from_helper_argv(&registry_root, &no_model).is_none());

    let mut bad_transport = transport_args.clone();
    bad_transport[7] = "{not-json".into();
    assert!(engine_command_from_helper_argv(&registry_root, &bad_transport).is_none());

    let mut probe_args = basic_args.clone();
    probe_args[2] = "probe".into();
    assert!(engine_command_from_helper_argv(&registry_root, &probe_args).is_none());

    let mut bad_port = basic_args.clone();
    bad_port[5] = "{port}".into();
    assert!(engine_command_from_helper_argv(&registry_root, &bad_port).is_none());

    assert!(engine_command_from_helper_argv(
        &registry_root,
        &[
            "/synthetic/llama-server".into(),
            "--model".into(),
            clean_model.clone()
        ]
    )
    .is_none());

    // 4. Reject foreign connection.json paths outside registry_root even with identical directory structure.
    let foreign_root = area.0.join("foreign-adapters");
    let foreign_spec_path = foreign_root
        .join(engine_id.as_str())
        .join(&runtime_id)
        .join("connection.json");
    fs::create_dir_all(foreign_spec_path.parent().unwrap()).unwrap();
    fs::write(&foreign_spec_path, serde_json::to_vec(&spec).unwrap()).unwrap();
    let foreign_args = vec![
        r"C:\synthetic\aiolm.exe".into(),
        INTERNAL.into(),
        "serve".into(),
        encoded_spec_path(&foreign_spec_path).unwrap(),
        clean_model.clone(),
        "43210".into(),
    ];
    assert!(engine_command_from_helper_argv(&registry_root, &foreign_args).is_none());

    // 5. Reject Attached connections (even when inside registry_root).
    let attached_engine = ProviderId::parse("custom.auto-fedcba9876543210").unwrap();
    let attached_runtime = "connection-fedcba9876543210".to_string();
    let attached_dir = registry_root
        .join(attached_engine.as_str())
        .join(&attached_runtime);
    fs::create_dir_all(&attached_dir).unwrap();
    let attached_spec_path = attached_dir.join("connection.json");
    let model_ref = attached_dir
        .join("model-reference.json")
        .to_string_lossy()
        .into_owned();
    let attached_spec = ConnectionSpec {
        version: 1,
        engine_id: attached_engine,
        runtime_id: attached_runtime,
        target: Target::Attached {
            base_url: "http://127.0.0.1:43121/v1".into(),
        },
        model_path: model_ref.clone(),
        upstream_model: Some("synthetic-upstream".into()),
        served_alias: None,
        attached_models: vec![],
    };
    fs::write(
        &attached_spec_path,
        serde_json::to_vec(&attached_spec).unwrap(),
    )
    .unwrap();
    let attached_args = vec![
        r"C:\synthetic\aiolm.exe".into(),
        INTERNAL.into(),
        "serve".into(),
        encoded_spec_path(&attached_spec_path).unwrap(),
        model_ref,
        "43210".into(),
    ];
    assert!(engine_command_from_helper_argv(&registry_root, &attached_args).is_none());

    // 6. Reject removed connection.json.
    fs::remove_file(&spec_path).unwrap();
    assert!(engine_command_from_helper_argv(&registry_root, &basic_args).is_none());
}

#[test]
fn another_version_keeps_the_engine_identity_with_its_own_runtime() {
    let engine = ProviderId::parse("custom.auto-0123456789abcdef").unwrap();
    // The first connection repeats the engine suffix; a later version has its own.
    assert!(allocated_identity(engine, "connection-0123456789abcdef"));
    assert!(allocated_identity(engine, "connection-fedcba9876543210"));
    for runtime in [
        "connection-not-hex-identity",
        "connection-0123456789ABCDEF",
        "connection-0123456789abcde",
        "build-0123456789abcdef",
    ] {
        assert!(!allocated_identity(engine, runtime), "{runtime}");
    }
    let custom = ProviderId::parse("custom.example").unwrap();
    assert!(!allocated_identity(custom, "connection-0123456789abcdef"));
}

#[test]
fn version_choices_group_connections_by_engine_and_suggest_only_a_matching_program() {
    let engine = ProviderId::parse("custom.auto-0123456789abcdef").unwrap();
    let other = ProviderId::parse("custom.auto-fedcba9876543210").unwrap();
    let version = |engine_id, kind, location: &str, command: Option<&str>| ConnectedVersion {
        engine_id,
        runtime_id: format!("connection-{}", location.len()),
        display_name: "Synthetic engine".into(),
        kind,
        location: location.into(),
        command: command.map(Into::into),
        replaceable: false,
    };
    let versions = || {
        vec![
            version(engine, "attached", "http://127.0.0.1:43121/v1", None),
            version(engine, "attached", "http://127.0.0.1:43122/v1", None),
            version(other, "managed", "/synthetic/v1/engine", Some("serve llm")),
        ]
    };
    let candidate = |display_name: &str, entrypoint: Option<&str>| discovery::RuntimeCandidate {
        id: "synthetic-version".into(),
        source: discovery::DiscoverySource::LocalProcess,
        display_name: display_name.into(),
        entrypoint_path: entrypoint.map(Into::into),
        entrypoint_fingerprint: None,
        command: None,
        endpoints: vec![],
        entrypoint_kind: discovery::EntrypointKind::Attached,
        state: discovery::DiscoveryState::NeedsConfiguration,
        pid: None,
        process_identity: None,
        reasons: vec![],
    };
    let same = candidate("synthetic ENGINE", Some("/synthetic/v2/Synthetic engine"));
    assert_eq!(
        rank_engine_choices(versions(), &same, "attached", &[]),
        [EngineChoice {
            engine_id: engine,
            display_name: "Synthetic engine".into(),
            locations: vec![
                "http://127.0.0.1:43121/v1".into(),
                "http://127.0.0.1:43122/v1".into()
            ],
            suggested: true,
            replaces: vec![],
        }]
    );
    // Another program can still join explicitly, but is not suggested; a
    // listener with no known program is never suggested.
    for unrelated in [
        candidate("other-server", Some("/synthetic/other")),
        candidate("Synthetic engine", None),
    ] {
        let choices = rank_engine_choices(versions(), &unrelated, "attached", &[]);
        assert_eq!(choices.len(), 1);
        assert!(!choices[0].suggested);
    }
    // A launched engine is suggested only for the same serving command, and
    // running servers and launched engines never mix under one engine.
    let serve = ["serve".to_string(), "llm".to_string()];
    let launched = rank_engine_choices(versions(), &same, "managed", &serve);
    assert_eq!(launched.len(), 1);
    assert_eq!(launched[0].engine_id, other);
    assert!(launched[0].suggested);
    assert!(!rank_engine_choices(versions(), &same, "managed", &["serve".into()])[0].suggested);
    assert!(rank_engine_choices(versions(), &same, "choose_command", &[]).is_empty());
    // A version whose program path this installation reuses and whose files
    // changed was reinstalled in place: it is suggested whatever its name or
    // command, and offered for replacement. Current versions are kept.
    let reinstalled = || {
        let mut stale = version(other, "managed", "/synthetic/v1/engine", Some("serve"));
        stale.runtime_id = "connection-1111111111111111".into();
        stale.replaceable = true;
        let mut current = version(other, "managed", "/synthetic/v1/engine", Some("serve"));
        current.runtime_id = "connection-2222222222222222".into();
        vec![stale, current]
    };
    let renamed = candidate("renamed-build", Some("/synthetic/v1/engine"));
    let choices = rank_engine_choices(reinstalled(), &renamed, "managed", &serve);
    assert_eq!(choices.len(), 1);
    assert!(choices[0].suggested);
    assert_eq!(choices[0].replaces, ["connection-1111111111111111"]);
    assert_eq!(choices[0].locations, ["/synthetic/v1/engine"]);
}
