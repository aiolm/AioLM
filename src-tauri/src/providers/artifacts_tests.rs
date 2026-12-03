use super::*;
use serde_json::json;

#[test]
fn unreadable_gguf_does_not_claim_model_capabilities() {
    let dir = temp_dir("unreadable-gguf-facts");
    for name in ["unreadable.gguf", "mmproj-unreadable.gguf"] {
        let bytes = b"not a GGUF file";
        write(&dir, name, bytes);
        let artifact = inspect_gguf(&dir.join(name), bytes.len() as u64, &[]);
        assert_eq!(artifact.format, ArtifactFormat::Unknown);
        assert!(!artifact.notes.is_empty());
        assert_eq!(
            (
                artifact.modalities,
                artifact.has_tokenizer,
                artifact.has_processor,
                artifact.has_chat_template,
            ),
            (Modalities::default(), false, false, false),
            "{name}"
        );
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn incomplete_gguf_metadata_cannot_publish_early_projector_facts() {
    let dir = temp_dir("incomplete-projector-facts");
    let path = dir.join("mmproj-truncated.gguf");
    let mut bytes = b"GGUF".to_vec();
    bytes.extend_from_slice(&3u32.to_le_bytes());
    bytes.extend_from_slice(&0u64.to_le_bytes());
    bytes.extend_from_slice(&3u64.to_le_bytes());
    for (key, value) in [
        ("clip.has_vision_encoder", 1u8),
        ("clip.has_audio_encoder", 0u8),
    ] {
        bytes.extend_from_slice(&(key.len() as u64).to_le_bytes());
        bytes.extend_from_slice(key.as_bytes());
        bytes.extend_from_slice(&7u32.to_le_bytes());
        bytes.push(value);
    }
    fs::write(&path, &bytes).unwrap();
    // The specialized reader finishes before the missing third field.
    assert!(crate::gguf::read_metadata(&path).is_err());
    assert_eq!(
        crate::gguf::read_projector_modalities(&path).unwrap(),
        crate::gguf::ProjectorModalities {
            vision: Some(true),
            audio: Some(false),
        }
    );
    let artifact = inspect_gguf(&path, bytes.len() as u64, &[]);
    assert_eq!(artifact.format, ArtifactFormat::Unknown);
    assert_eq!(artifact.modalities, Modalities::default());
    assert!(!artifact.has_tokenizer && !artifact.has_processor && !artifact.has_chat_template);
    assert!(!artifact.notes.is_empty());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn tokenizer_chat_templates_require_nonempty_template_contents() {
    let dir = temp_dir("chat-template");
    for (template, expected) in [
        (json!(null), false),
        (json!("  "), false),
        (json!([]), false),
        (json!({}), false),
        (json!("{{ messages }}"), true),
        (
            json!([{"name":"default", "template":"{{ messages }}"}]),
            true,
        ),
        (json!({"default":"{{ messages }}"}), true),
    ] {
        write(
            &dir,
            "tokenizer_config.json",
            json!({"chat_template":template}).to_string().as_bytes(),
        );
        assert_eq!(inspect_snapshot(&dir).has_chat_template, expected);
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn metal_gguf_requires_dense_tensor_evidence_and_matching_local_companions() {
    use crate::gguf::fixture::{file, Value as GgufValue};
    let dir = temp_dir("metal-gguf");
    let path = dir.join("weights.gguf");
    let tensors = vec![
        ("token_embd.weight".into(), vec![32, 32], 4096),
        ("output_norm.weight".into(), vec![32], 128),
        ("blk.0.attn_q.weight".into(), vec![32, 32], 4096),
    ];
    let bytes = file(
        &[("general.architecture".into(), GgufValue::Str("qwen3"))],
        &tensors,
    );
    fs::write(&path, &bytes).unwrap();
    let model = inspect_gguf(&path, bytes.len() as u64, &[]);
    assert!(metal_gguf_problem(&model).unwrap().contains("config.json"));
    write(&dir, "config.json", br#"{"model_type":"qwen3"}"#);
    assert!(metal_gguf_problem(&model).unwrap().contains("tokenizer"));
    write(&dir, "tokenizer.json", b"{}");
    assert!(metal_gguf_problem(&model).is_none());
    let mut truncated = bytes.clone();
    truncated.truncate(truncated.len() - 4_096);
    fs::write(&path, truncated).unwrap();
    write(&dir, "config.json", br#"{"model_type":"llama"}"#);
    assert!(metal_gguf_problem(&model).unwrap().contains("match"));
    fs::write(&path, &bytes).unwrap();
    write(&dir, "config.json", br#"{"model_type":"qwen3"}"#);
    assert!(super::super::compat::assess_for_platform(
        &model,
        super::super::ProviderId::Vllm,
        None,
        "macos"
    )
    .loadable());
    for kind in [2u32, 3, 8, 30] {
        let mut changed = bytes.clone();
        let name = b"blk.0.attn_q.weight";
        let start = changed
            .windows(name.len())
            .position(|window| window == name)
            .unwrap();
        let type_start = start + name.len() + 4 + 2 * 8;
        changed[type_start..type_start + 4].copy_from_slice(&kind.to_le_bytes());
        fs::write(&path, changed).unwrap();
        assert!(metal_gguf_problem(&model).is_none());
    }
    let mut k_quant = bytes.clone();
    let name = b"blk.0.attn_q.weight";
    let start = k_quant
        .windows(name.len())
        .position(|window| window == name)
        .unwrap();
    let type_start = start + name.len() + 4 + 2 * 8;
    k_quant[type_start..type_start + 4].copy_from_slice(&12u32.to_le_bytes());
    fs::write(&path, k_quant).unwrap();
    assert!(metal_gguf_problem(&model)
        .unwrap()
        .contains("tensor type 12"));
    fs::write(&path, &bytes).unwrap();
    write(&dir, "config.json", br#"{"model_type":"llama"}"#);
    assert!(metal_gguf_problem(&model).unwrap().contains("match"));
    let mut shard = model.clone();
    shard.path = dir
        .join("weights-00001-of-00002.gguf")
        .to_string_lossy()
        .into_owned();
    shard.name = "weights.gguf".into();
    assert!(metal_gguf_problem(&shard).unwrap().contains("sharded"));
    let moe = file(
        &[("general.architecture".into(), GgufValue::Str("qwen3"))],
        &[("blk.0.ffn_up_exps.weight".into(), vec![32, 32], 4096)],
    );
    write(&dir, "config.json", br#"{"model_type":"qwen3"}"#);
    fs::write(&path, moe).unwrap();
    assert!(metal_gguf_problem(&model).unwrap().contains("MoE"));
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn metal_awq_accepts_only_the_pinned_repack_layout() {
    let dir = temp_dir("metal-awq");
    write(&dir, "config.json", br#"{"quantization_config":{"quant_method":"awq","w_bit":4,"q_group_size":128,"version":"GEMM"}}"#);
    assert!(metal_awq_problem(&dir).is_none());
    write(&dir, "config.json", br#"{"quantization_config":{"quant_method":"awq","bits":4,"group_size":128,"version":"gemv"}}"#);
    assert!(metal_awq_problem(&dir).is_some());
    fs::remove_dir_all(dir).unwrap();
}

fn temp_dir(label: &str) -> PathBuf {
    let dir =
        std::env::temp_dir().join(format!("aiolm-artifact-{label}-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn write(dir: &Path, name: &str, contents: &[u8]) {
    fs::write(dir.join(name), contents).unwrap();
}

fn selected_fixture(dir: &Path, selected: &str, weights: &[&str]) -> SnapshotManifest {
    write(dir, "config.json", br#"{"model_type":"llama"}"#);
    write(dir, "tokenizer.json", b"{}");
    for (index, weight) in weights.iter().enumerate() {
        let mut tensors = serde_json::Map::new();
        tensors.insert(
            format!("weight{index}"),
            json!({"dtype":"F32","shape":[1],"data_offsets":[0,4]}),
        );
        let mut header = serde_json::to_vec(&tensors).unwrap();
        header.resize(header.len().div_ceil(8) * 8, b' ');
        let mut bytes = (header.len() as u64).to_le_bytes().to_vec();
        bytes.extend_from_slice(&header);
        bytes.extend_from_slice(&1f32.to_le_bytes());
        write(dir, weight, &bytes);
    }
    let files = ["config.json", "tokenizer.json"]
        .into_iter()
        .chain(weights.iter().copied())
        .map(|path| SnapshotFile {
            path: path.into(),
            remote_path: Some(if path == "model.safetensors" {
                selected.into()
            } else {
                format!("nested/{path}")
            }),
            size: fs::metadata(dir.join(path)).unwrap().len(),
            oid: None,
        })
        .collect();
    let manifest = SnapshotManifest {
        format: 2,
        repository: "org/model".into(),
        revision: "a".repeat(40),
        selected_file: Some(selected.into()),
        files,
        complete: true,
    };
    write(
        dir,
        SNAPSHOT_MANIFEST,
        &serde_json::to_vec(&manifest).unwrap(),
    );
    manifest
}

#[test]
fn whole_snapshot_display_metadata_preserves_repository_and_card_precedence() {
    let root = temp_dir("whole-display-metadata");
    let external = root.join("snapshots").join("a".repeat(40));
    fs::create_dir_all(&external).unwrap();
    write(&external, "README.md", b"# example/declared-model\n");
    assert_eq!(
        snapshot_display_name(&external),
        Some(SnapshotDisplayName {
            name: "declared-model".into(),
            selected: false,
        })
    );
    let mut manifest = selected_fixture(
        &external,
        "nested/weights.safetensors",
        &["model.safetensors"],
    );
    manifest.format = 1;
    manifest.selected_file = None;
    for file in &mut manifest.files {
        file.remote_path = None;
    }
    write(
        &external,
        SNAPSHOT_MANIFEST,
        &serde_json::to_vec(&manifest).unwrap(),
    );
    fs::remove_file(external.join("model.safetensors")).unwrap();
    assert_eq!(
        snapshot_display_name(&external),
        Some(SnapshotDisplayName {
            name: "model".into(),
            selected: false,
        })
    );
    let cache = root
        .join("models--publisher--cache-model")
        .join("snapshots")
        .join("b".repeat(40));
    fs::create_dir_all(&cache).unwrap();
    write(&cache, "README.md", b"# example/different-card-title\n");
    assert_eq!(
        snapshot_display_name(&cache),
        Some(SnapshotDisplayName {
            name: "cache-model".into(),
            selected: false,
        })
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn selected_display_names_distinguish_variants_without_opening_weights() {
    let dir = temp_dir("selected-display-names");
    for (selected, expected) in [
        ("nested/fp16.safetensors", "model · nested/fp16.safetensors"),
        ("nested/q4.safetensors", "model · nested/q4.safetensors"),
        (
            "nested/q4/model.safetensors",
            "model · nested/q4/model.safetensors",
        ),
    ] {
        selected_fixture(&dir, selected, &["model.safetensors"]);
        // Missing payloads cannot prevent display metadata resolution.
        fs::remove_file(dir.join("model.safetensors")).unwrap();
        let display = snapshot_display_name(&dir).unwrap();
        assert!(display.selected);
        assert_eq!(display.name, expected);
        assert_eq!(inspect_snapshot(&dir).name, expected);
    }
    let parts = [
        "model-00001-of-00002.safetensors",
        "model-00002-of-00002.safetensors",
    ];
    let mut manifest =
        selected_fixture(&dir, "nested/model-00001-of-00002.safetensors", &parts);
    for complete in [true, false] {
        manifest.complete = complete;
        write(
            &dir,
            SNAPSHOT_MANIFEST,
            &serde_json::to_vec(&manifest).unwrap(),
        );
        let display = snapshot_display_name(&dir).unwrap();
        assert!(display.selected);
        assert_eq!(display.name, "model · nested/model.safetensors");
        assert_eq!(
            inspect_snapshot(&dir).name,
            "model · nested/model.safetensors"
        );
    }
    let four_digit_parts = [
        "model-0001-of-0004.safetensors",
        "model-0002-of-0004.safetensors",
    ];
    manifest = selected_fixture(
        &dir,
        "nested/model-0001-of-0004.safetensors",
        &four_digit_parts,
    );
    manifest.complete = true;
    write(
        &dir,
        SNAPSHOT_MANIFEST,
        &serde_json::to_vec(&manifest).unwrap(),
    );
    let four_digit_display = snapshot_display_name(&dir).unwrap();
    assert!(four_digit_display.selected);
    assert_eq!(four_digit_display.name, "model · nested/model.safetensors");
    assert_eq!(
        inspect_snapshot(&dir).name,
        "model · nested/model.safetensors"
    );
    manifest.format = 1;
    manifest.selected_file = None;
    for file in &mut manifest.files {
        file.remote_path = None;
    }
    write(
        &dir,
        SNAPSHOT_MANIFEST,
        &serde_json::to_vec(&manifest).unwrap(),
    );
    assert_eq!(
        snapshot_display_name(&dir),
        Some(SnapshotDisplayName {
            name: "model".into(),
            selected: false
        })
    );
    assert_eq!(
        inspect_snapshot(&dir).name,
        dir.file_name().unwrap().to_string_lossy()
    );
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn selected_native_tensors_do_not_become_hf_weights_when_renamed() {
    let dir = temp_dir("native-tensor-layout");
    for (tensor, native) in [
        ("tok_embeddings.weight", true),
        ("layers.0.attention.wq.weight", true),
        ("model.embed_tokens.weight", false),
        ("model.layers.0.self_attn.q_proj.weight", false),
        ("model.layers.0.self_attn.q_proj.scales", false),
    ] {
        let mut manifest =
            selected_fixture(&dir, "nested/arbitrary.safetensors", &["model.safetensors"]);
        let header = serde_json::to_vec(&json!({
            (tensor): {"dtype":"F32","shape":[1],"data_offsets":[0,4]}
        }))
        .unwrap();
        let mut bytes = (header.len() as u64).to_le_bytes().to_vec();
        bytes.extend_from_slice(&header);
        bytes.extend_from_slice(&1f32.to_le_bytes());
        write(&dir, "model.safetensors", &bytes);
        manifest.files[2].size = bytes.len() as u64;
        write(
            &dir,
            SNAPSHOT_MANIFEST,
            &serde_json::to_vec(&manifest).unwrap(),
        );
        let before = fs::read(dir.join(SNAPSHOT_MANIFEST)).unwrap();
        let artifact = inspect_snapshot(&dir);
        assert!(artifact.ready_files(), "{:?}", artifact.notes);
        assert_eq!(
            artifact.format == ArtifactFormat::Unknown,
            native,
            "{tensor}"
        );
        for provider in [
            super::super::ProviderId::MlxVlm,
            super::super::ProviderId::Vllm,
        ] {
            if native {
                assert!(!super::super::compat::assess(&artifact, provider, None).loadable());
            }
        }
        assert_eq!(fs::read(dir.join("model.safetensors")).unwrap(), bytes);
        assert_eq!(fs::read(dir.join(SNAPSHOT_MANIFEST)).unwrap(), before);
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn selected_large_tokenizer_and_vocabulary_assets_are_ready_only_when_valid() {
    let dir = temp_dir("selected-large-loading-json");
    let mut manifest =
        selected_fixture(&dir, "nested/variant.safetensors", &["model.safetensors"]);
    let mut bytes = br#"{"model":{"vocab":{"#.to_vec();
    bytes.push(b'"');
    bytes.resize(5 * 1024 * 1024, b'a');
    bytes.extend_from_slice(br#"":0}}}"#);
    for name in ["tokenizer.json", "vocab.json", "tokenizer_config.json"] {
        write(&dir, name, &bytes);
        if let Some(file) = manifest.files.iter_mut().find(|file| file.path == name) {
            file.size = bytes.len() as u64;
        } else {
            manifest.files.push(SnapshotFile {
                path: name.into(),
                remote_path: Some(format!("nested/{name}")),
                size: bytes.len() as u64,
                oid: None,
            });
        }
    }
    write(
        &dir,
        SNAPSHOT_MANIFEST,
        &serde_json::to_vec(&manifest).unwrap(),
    );
    let artifact = inspect_snapshot(&dir);
    assert!(
        artifact.ready_files(),
        "{:?}: {:?}",
        artifact.missing,
        artifact.notes
    );
    let last = bytes.len() - 1;
    bytes[last] = b'x';
    write(&dir, "tokenizer.json", &bytes);
    let malformed = inspect_snapshot(&dir);
    assert!(!malformed.ready_files());
    assert!(malformed
        .missing
        .contains(&"tokenizer.json (invalid loading JSON)".into()));
    // A matching download size does not make malformed or trailing JSON valid.
    for contents in [b"{broken".as_slice(), b"{} {}".as_slice(), b"[]".as_slice()] {
        write(&dir, "tokenizer.json", contents);
        manifest
            .files
            .iter_mut()
            .find(|file| file.path == "tokenizer.json")
            .unwrap()
            .size = contents.len() as u64;
        write(
            &dir,
            SNAPSHOT_MANIFEST,
            &serde_json::to_vec(&manifest).unwrap(),
        );
        let artifact = inspect_snapshot(&dir);
        assert!(!artifact.ready_files());
        assert!(artifact
            .missing
            .contains(&"tokenizer.json (invalid loading JSON)".into()));
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn selected_loading_json_validates_nested_unicode_and_finite_numbers() {
    let dir = temp_dir("selected-strict-loading-json");
    for name in ["tokenizer.json", "vocab.json"] {
        let mut manifest =
            selected_fixture(&dir, "nested/variant.safetensors", &["model.safetensors"]);
        if !manifest.files.iter().any(|file| file.path == name) {
            manifest.files.push(SnapshotFile {
                path: name.into(),
                remote_path: Some(format!("nested/{name}")),
                size: 0,
                oid: None,
            });
        }
        for (json, ready) in [
            (r#"{"model":{"vocab":{"\uD800":0}}}"#, false),
            (r#"{"nested":["\uDC00"]}"#, false),
            (r#"{"nested":{"value":"\uD800"}}"#, false),
            (r#"{"nested":[1e999]}"#, false),
            (r#"{"nested":{"value":-1e999}}"#, false),
            (
                r#"{"nested":[null,true,false,-9223372036854775808,18446744073709551615,1.5,"\uD83D\uDE00"]}"#,
                true,
            ),
        ] {
            write(&dir, name, json.as_bytes());
            manifest
                .files
                .iter_mut()
                .find(|file| file.path == name)
                .unwrap()
                .size = json.len() as u64;
            write(
                &dir,
                SNAPSHOT_MANIFEST,
                &serde_json::to_vec(&manifest).unwrap(),
            );
            let artifact = inspect_snapshot(&dir);
            assert_eq!(
                artifact.ready_files(),
                ready,
                "{name}: {json}: {:?}",
                artifact.notes
            );
            if !ready {
                assert!(artifact
                    .missing
                    .contains(&format!("{name} (invalid loading JSON)")));
            }
        }
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn selected_loading_json_enforces_asset_config_and_index_size_boundaries() {
    use std::io::Write;

    let dir = temp_dir("selected-loading-json-limits");
    for (name, json, limit) in [
        ("tokenizer.json", "{}", MAX_LOADING_ASSET_BYTES),
        ("config.json", r#"{"model_type":"llama"}"#, MAX_CONFIG_BYTES),
        (
            "model.safetensors.index.json",
            r#"{"weight_map":{"weight0":"model.safetensors"}}"#,
            MAX_INDEX_BYTES,
        ),
    ] {
        let mut manifest =
            selected_fixture(&dir, "nested/model.safetensors", &["model.safetensors"]);
        let path = dir.join(name);
        let mut file = fs::File::create(&path).unwrap();
        file.write_all(json.as_bytes()).unwrap();
        let padding = [b' '; 64 * 1024];
        let mut remaining = limit - json.len() as u64;
        while remaining > 0 {
            let count = remaining.min(padding.len() as u64) as usize;
            file.write_all(&padding[..count]).unwrap();
            remaining -= count as u64;
        }
        drop(file);
        if let Some(file) = manifest.files.iter_mut().find(|file| file.path == name) {
            file.size = limit;
        } else {
            manifest.files.push(SnapshotFile {
                path: name.into(),
                remote_path: Some(format!("nested/{name}")),
                size: limit,
                oid: None,
            });
        }
        write(
            &dir,
            SNAPSHOT_MANIFEST,
            &serde_json::to_vec(&manifest).unwrap(),
        );
        let at_limit = inspect_snapshot(&dir);
        assert!(
            at_limit.ready_files(),
            "{name}: {:?}: {:?}",
            at_limit.missing,
            at_limit.notes
        );
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(limit + 1)
            .unwrap();
        manifest
            .files
            .iter_mut()
            .find(|file| file.path == name)
            .unwrap()
            .size = limit + 1;
        write(
            &dir,
            SNAPSHOT_MANIFEST,
            &serde_json::to_vec(&manifest).unwrap(),
        );
        let over_limit = inspect_snapshot(&dir);
        assert!(!over_limit.ready_files(), "{name}");
        assert!(
            over_limit
                .notes
                .iter()
                .any(|note| note.contains("too large")),
            "{name}"
        );
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn selected_indexed_metadata_is_canonical_scoped_and_preserved_when_partial() {
    let dir = temp_dir("selected-indexed-metadata");
    let first = "model-a.safetensors";
    let second = "model-z.safetensors";
    // Old valid manifests may retain the originally requested later member.
    let mut manifest = selected_fixture(&dir, "nested/model-z.safetensors", &[second, first]);
    let index =
        br#"{"weight_map":{"weight0":"model-z.safetensors","weight1":"model-a.safetensors"}}"#;
    write(&dir, "model.safetensors.index.json", index);
    manifest.files.push(SnapshotFile {
        path: "model.safetensors.index.json".into(),
        remote_path: Some("nested/model.safetensors.index.json".into()),
        size: index.len() as u64,
        oid: None,
    });
    write(&dir, "unrelated.safetensors", b"unrelated external model");
    for complete in [true, false] {
        manifest.complete = complete;
        write(
            &dir,
            SNAPSHOT_MANIFEST,
            &serde_json::to_vec(&manifest).unwrap(),
        );
        if !complete {
            fs::remove_file(dir.join(first)).unwrap();
        }
        let artifact = inspect_snapshot(&dir);
        assert_eq!(artifact.ready_files(), complete, "{:?}", artifact.notes);
        assert_eq!(artifact.name, "model · nested/model.safetensors");
        let display = snapshot_display_name(&dir).unwrap();
        assert!(display.selected);
        assert_eq!(display.name, artifact.name);
        assert_eq!(
            artifact.selected_file.as_deref(),
            Some("nested/model-a.safetensors")
        );
        assert_eq!(
            artifact.selected_weight_files,
            Some(vec![
                "nested/model-a.safetensors".into(),
                "nested/model-z.safetensors".into(),
            ])
        );
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn selected_identity_bindings_use_original_local_paths_without_remote_mappings() {
    let dir = temp_dir("selected-identity-bindings");
    let mut manifest =
        selected_fixture(&dir, "nested/variant.safetensors", &["model.safetensors"]);
    manifest.selected_file = Some("model.safetensors".into());
    for file in &mut manifest.files {
        file.remote_path = None;
    }
    write(
        &dir,
        SNAPSHOT_MANIFEST,
        &serde_json::to_vec(&manifest).unwrap(),
    );
    let artifact = inspect_snapshot(&dir);
    assert!(artifact.ready_files(), "{:?}", artifact.notes);
    assert_eq!(artifact.selected_file.as_deref(), Some("model.safetensors"));
    assert_eq!(
        artifact.selected_weight_files,
        Some(vec!["model.safetensors".into()])
    );
    fs::remove_file(dir.join(SNAPSHOT_MANIFEST)).unwrap();
    let external = inspect_snapshot(&dir);
    assert!(external.ready_files());
    assert_eq!(external.selected_file, None);
    assert_eq!(external.selected_weight_files, None);
    assert!(serde_json::to_value(&external)
        .unwrap()
        .get("selected_weight_files")
        .is_none());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn snapshot_manifest_versions_preserve_only_supported_provenance_and_readiness() {
    let dir = temp_dir("selected-provenance");
    let selected = selected_fixture(&dir, "nested/variant.safetensors", &["model.safetensors"]);
    let artifact = inspect_snapshot(&dir);
    assert!(artifact.ready_files(), "{:?}", artifact.notes);
    assert_eq!(artifact.ownership, "app");
    assert_eq!(artifact.repository.as_deref(), Some("org/model"));
    assert_eq!(artifact.revision.as_deref(), Some("a".repeat(40).as_str()));
    assert_eq!(
        artifact.selected_file.as_deref(),
        Some("nested/variant.safetensors")
    );
    assert_eq!(
        artifact.selected_weight_files,
        Some(vec!["nested/variant.safetensors".into()])
    );
    // The old on-disk format has neither selection nor remote-path fields.
    let legacy = json!({
        "format": 1, "repository": "org/model", "revision": "a".repeat(40),
        "complete": true,
        "files": [{"path":"model.safetensors",
            "size":fs::metadata(dir.join("model.safetensors")).unwrap().len()}]
    });
    write(
        &dir,
        SNAPSHOT_MANIFEST,
        &serde_json::to_vec(&legacy).unwrap(),
    );
    let whole = inspect_snapshot(&dir);
    assert!(whole.ready_files());
    assert_eq!(whole.ownership, "app");
    assert_eq!(whole.selected_file, None);
    assert_eq!(whole.selected_weight_files, None);
    assert!(serde_json::to_value(&whole)
        .unwrap()
        .get("selected_weight_files")
        .is_none());
    assert_eq!(whole.repository.as_deref(), Some("org/model"));
    assert_eq!(whole.revision.as_deref(), Some("a".repeat(40).as_str()));

    let selected = serde_json::to_value(selected).unwrap();
    let mut legacy_selection = legacy.clone();
    legacy_selection["selected_file"] = json!("model.safetensors");
    let mut legacy_mapping = legacy.clone();
    legacy_mapping["files"][0]["remote_path"] = json!("nested/variant.safetensors");
    let mut legacy_selected_mapping = selected.clone();
    legacy_selected_mapping["format"] = json!(1);
    let mut unselected = legacy.clone();
    unselected["format"] = json!(2);
    let mut unselected_mapping = selected.clone();
    unselected_mapping
        .as_object_mut()
        .unwrap()
        .remove("selected_file");
    let mut invalid_manifests = vec![
        legacy_selection,
        legacy_mapping,
        legacy_selected_mapping,
        unselected,
        unselected_mapping,
    ];
    for format in [0, 3, u32::MAX] {
        for supported in [&legacy, &selected] {
            let mut unsupported = supported.clone();
            unsupported["format"] = json!(format);
            invalid_manifests.push(unsupported);
        }
    }
    for invalid in invalid_manifests {
        write(
            &dir,
            SNAPSHOT_MANIFEST,
            &serde_json::to_vec(&invalid).unwrap(),
        );
        let artifact = inspect_snapshot(&dir);
        assert!(!artifact.ready_files(), "{invalid}");
        assert!(artifact.incomplete, "{invalid}");
        assert_eq!(artifact.ownership, "external", "{invalid}");
        assert_eq!(artifact.repository, None, "{invalid}");
        assert_eq!(artifact.revision, None, "{invalid}");
        assert_eq!(artifact.selected_file, None, "{invalid}");
        assert_eq!(artifact.selected_weight_files, None, "{invalid}");
        assert!(!artifact.notes.is_empty(), "{invalid}");
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn selected_split_snapshot_requires_every_valid_shard_and_index_dependency() {
    let dir = temp_dir("selected-shards");
    let first = "model-00001-of-00002.safetensors";
    let second = "model-00002-of-00002.safetensors";
    let manifest = selected_fixture(
        &dir,
        "nested/model-00001-of-00002.safetensors",
        &[first, second],
    );
    assert!(inspect_snapshot(&dir).ready_files());
    let bytes = fs::read(dir.join(second)).unwrap();
    fs::remove_file(dir.join(second)).unwrap();
    let missing = inspect_snapshot(&dir);
    assert!(!missing.ready_files());
    assert!(missing.missing.contains(&second.to_string()));
    let mut malformed = bytes.clone();
    malformed[..8].copy_from_slice(&u64::MAX.to_le_bytes());
    write(&dir, second, &malformed);
    let malformed = inspect_snapshot(&dir);
    assert!(!malformed.ready_files());
    assert!(malformed.missing.iter().any(|name| name.contains(second)));
    write(&dir, second, &bytes);
    write(
        &dir,
        "model.safetensors.index.json",
        br#"{"weight_map":{"a":"model-00001-of-00002.safetensors","b":"missing.safetensors"}}"#,
    );
    assert!(!inspect_snapshot(&dir).ready_files());
    write(&dir, "model.safetensors.index.json", b"{broken");
    assert!(!inspect_snapshot(&dir).ready_files());
    fs::remove_file(dir.join("model.safetensors.index.json")).unwrap();
    // Even a forged complete manifest cannot hide an absent split part.
    let mut shortened = manifest;
    shortened.files.retain(|file| file.path != second);
    write(
        &dir,
        SNAPSHOT_MANIFEST,
        &serde_json::to_vec(&shortened).unwrap(),
    );
    fs::remove_file(dir.join(second)).unwrap();
    assert!(!inspect_snapshot(&dir).ready_files());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn selected_loading_json_must_be_valid_even_when_downloaded_sizes_match() {
    let dir = temp_dir("selected-loading-json");
    selected_fixture(&dir, "nested/variant.safetensors", &["model.safetensors"]);
    for name in ["config.json", "tokenizer.json"] {
        let original = fs::read(dir.join(name)).unwrap();
        write(&dir, name, &vec![b' '; original.len()]);
        let artifact = inspect_snapshot(&dir);
        assert!(!artifact.ready_files(), "{name}");
        assert!(artifact.missing.iter().any(|file| file.contains(name)));
        write(&dir, name, &original);
    }
    write(&dir, "tokenizer.json", b"[]");
    assert!(!inspect_snapshot(&dir).ready_files());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn selected_index_must_reference_exactly_the_owned_weight_set() {
    let dir = temp_dir("selected-index-set");
    let first = "model-00001-of-00002.safetensors";
    let second = "model-00002-of-00002.safetensors";
    let manifest = selected_fixture(
        &dir,
        "nested/model-00001-of-00002.safetensors",
        &[first, second],
    );
    for (index, ready) in [
        (
            json!({"weight_map":{"weight0":first,"weight1":second}}),
            true,
        ),
        (json!({"weight_map":{"weight0":first}}), false),
        (
            json!({"weight_map":{"weight0":second,"weight1":first}}),
            false,
        ),
    ] {
        let bytes = serde_json::to_vec(&index).unwrap();
        write(&dir, "model.safetensors.index.json", &bytes);
        let mut indexed = manifest.clone();
        indexed.files.push(SnapshotFile {
            path: "model.safetensors.index.json".into(),
            remote_path: Some("nested/model.safetensors.index.json".into()),
            size: bytes.len() as u64,
            oid: None,
        });
        write(
            &dir,
            SNAPSHOT_MANIFEST,
            &serde_json::to_vec(&indexed).unwrap(),
        );
        let artifact = inspect_snapshot(&dir);
        assert_eq!(artifact.ready_files(), ready, "{:?}", artifact.notes);
        if !ready {
            assert!(artifact.missing.iter().any(|name| {
                name.contains("weight_map") || name.contains("invalid Safetensors header")
            }));
        }
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn invalid_selected_mapping_metadata_never_grants_provenance_or_readiness() {
    let dir = temp_dir("selected-invalid-mapping");
    let manifest = selected_fixture(&dir, "nested/variant.safetensors", &["model.safetensors"]);
    let mut variants = Vec::new();
    let mut unsafe_remote = manifest.clone();
    unsafe_remote.files[0].remote_path = Some("../config.json".into());
    variants.push(unsafe_remote);
    let mut unbound = manifest.clone();
    unbound.selected_file = Some("nested/other.safetensors".into());
    variants.push(unbound);
    let mut duplicate_remote = manifest.clone();
    duplicate_remote.files[1].remote_path = duplicate_remote.files[0].remote_path.clone();
    variants.push(duplicate_remote);
    let mut unscoped = manifest;
    unscoped.selected_file = None;
    variants.push(unscoped);
    for invalid in variants {
        write(
            &dir,
            SNAPSHOT_MANIFEST,
            &serde_json::to_vec(&invalid).unwrap(),
        );
        let artifact = inspect_snapshot(&dir);
        assert!(!artifact.ready_files());
        assert_eq!(artifact.selected_file, None);
        assert_eq!(artifact.repository, None);
        assert_eq!(artifact.revision, None);
        assert_ne!(artifact.ownership, "app");
        assert!(!artifact.notes.is_empty());
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn external_revision_uses_its_declared_card_name_without_repository_provenance() {
    let root = temp_dir("declared-card-name");
    let dir = root.join("snapshots").join("a".repeat(40));
    fs::create_dir_all(&dir).unwrap();
    write(&dir, "config.json", br#"{"model_type":"synthetic"}"#);
    write(&dir, "model.safetensors", b"synthetic");
    write(&dir, "tokenizer.json", b"{}");
    let before = inspect_snapshot(&dir);
    write(&dir, "README.md", b"---\nbase_model: original/base-model\n---\n\n# example/converted-model-4bit\n\nModel card.\n");
    let after = inspect_snapshot(&dir);
    assert_eq!(after.name, "converted-model-4bit");
    assert_eq!(after.path, before.path);
    assert_eq!(after.repository, None);
    assert_eq!(after.revision, before.revision);
    assert_eq!(after.ownership, "external");
    assert_eq!(after.format, before.format);
    assert_eq!(after.modalities, before.modalities);
    assert_eq!(after.missing, before.missing);
    assert_eq!(after.incomplete, before.incomplete);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn card_examples_and_invalid_titles_do_not_rename_local_snapshots() {
    let root = temp_dir("card-name-fallback");
    let dir = root.join("snapshots").join("b".repeat(40));
    fs::create_dir_all(&dir).unwrap();
    for text in [
        "---\nbase_model: original/base-model\n---\nNo declared title.",
        "```markdown\n# example/from-code\n```\nNo declared title.",
        "# Model card\n# example/a-later-section",
        "    # example/from-indented-code",
        "````markdown\n```\n# example/from-nested-fence\n```\n````",
        "---\n# example/unclosed-frontmatter",
        "# <script>example/model</script>",
        "# example/../other",
        "# example/model extra text",
    ] {
        write(&dir, "README.md", text.as_bytes());
        assert_eq!(inspect_snapshot(&dir).name, "b".repeat(40));
    }
    write(&dir, "README.md", &vec![b'x'; 64 * 1024 + 1]);
    assert_eq!(inspect_snapshot(&dir).name, "b".repeat(40));
    write(&dir, "README.md", b"# example/a-valid-title\n");
    let ordinary = root.join("user-selected-name");
    fs::rename(&dir, &ordinary).unwrap();
    assert_eq!(inspect_snapshot(&ordinary).name, "user-selected-name");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn tokenizer_alternatives_match_complete_snapshot_downloads() {
    let dir = temp_dir("tokenizers");
    write(
        &dir,
        "config.json",
        br#"{"model_type":"bert","architectures":["BertModel"]}"#,
    );
    write(&dir, "model.safetensors", b"synthetic");
    for name in [
        "tokenizer.json",
        "tokenizer.model",
        "tiktoken.model",
        "spiece.model",
        "sentencepiece.bpe.model",
        "vocab.txt",
    ] {
        write(&dir, name, b"synthetic");
        assert!(inspect_snapshot(&dir).ready_files(), "{name}");
        fs::remove_file(dir.join(name)).unwrap();
    }
    write(&dir, "vocab.json", b"{}");
    assert!(
        !inspect_snapshot(&dir).ready_files(),
        "BPE needs merges alongside vocabulary"
    );
    write(&dir, "merges.txt", b"synthetic");
    write(&dir, "chat_template.jinja", b"{{messages}}");
    let artifact = inspect_snapshot(&dir);
    assert!(artifact.ready_files() && artifact.has_chat_template);
    assert!(
        !artifact.has_processor,
        "processors stay optional for text snapshots"
    );
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn indexed_snapshot_membership_preserves_exact_names_and_fresh_readiness() {
    let dir = temp_dir("indexed-membership");
    let config = br#"{"model_type":"llama"}"#;
    write(&dir, "config.json", config);
    write(&dir, "tokenizer.json", b"{}");
    for name in ["z.safetensors", "B.safetensors", "a.safetensors"] {
        write(&dir, name, b"x");
    }
    write(&dir, "zero.safetensors", b"");
    let cases: [(Value, &[&str], bool); 3] = [
        (
            json!({"weight_map":{"z":"z.safetensors","b":"B.safetensors",
                "a":"a.safetensors","duplicate":"B.safetensors"}}),
            &[],
            false,
        ),
        (
            json!({"weight_map":{"present":"B.safetensors","case":"b.safetensors",
                "zero":"zero.safetensors","duplicate":"b.safetensors",
                "composed":"\u{e9}.safetensors","decomposed":"e\u{301}.safetensors"}}),
            &[
                "b.safetensors",
                "e\u{301}.safetensors",
                "zero.safetensors",
                "\u{e9}.safetensors",
            ],
            true,
        ),
        (
            json!({"weight_map":{"present":"B.safetensors","invalid":42,
                "path":"../escape.safetensors","missing":"b.safetensors",
                "duplicate":"b.safetensors"}}),
            &[
                "../escape.safetensors",
                "b.safetensors",
                "model.safetensors.index.json (invalid weight_map)",
            ],
            false,
        ),
    ];
    for (index, expected_missing, partial) in cases {
        let bytes = serde_json::to_vec(&index).unwrap();
        write(&dir, "model.safetensors.index.json", &bytes);
        if partial {
            write(&dir, "pending.safetensors.aiolm-part", b"x");
        }
        let artifact = inspect_snapshot(&dir);
        assert_eq!(artifact.missing, expected_missing.to_vec());
        assert_eq!(artifact.incomplete, partial);
        assert_eq!(
            artifact.ready_files(),
            expected_missing.is_empty() && !partial
        );
        assert_eq!(artifact.format, ArtifactFormat::HfSafetensors);
        assert_eq!(artifact.model_type.as_deref(), Some("llama"));
        assert!(artifact.has_tokenizer && artifact.notes.is_empty());
        assert_eq!(artifact.ownership, "external");
        assert_eq!(artifact.selected_file, None);
        assert_eq!(artifact.selected_weight_files, None);
        assert_eq!(artifact.file_count, 7);
        assert_eq!(
            artifact.size_bytes,
            (config.len() + 2 + 3 + bytes.len()) as u64
        );
        if partial {
            fs::remove_file(dir.join("pending.safetensors.aiolm-part")).unwrap();
        }
    }
    write(
        &dir,
        "model.safetensors.index.json",
        br#"{"weight_map":{"one":"z.safetensors","two":"z.safetensors"}}"#,
    );
    assert!(inspect_snapshot(&dir).ready_files());
    write(&dir, "z.safetensors", b"");
    let truncated = inspect_snapshot(&dir);
    assert_eq!(truncated.missing, vec!["z.safetensors"]);
    assert!(!truncated.incomplete && !truncated.ready_files());
    write(&dir, "z.safetensors", b"x");
    assert!(inspect_snapshot(&dir).ready_files());
    for name in [
        "config.json",
        "tokenizer.json",
        "z.safetensors",
        "B.safetensors",
        "a.safetensors",
        "zero.safetensors",
        "model.safetensors.index.json",
    ] {
        fs::remove_file(dir.join(name)).unwrap();
    }
    fs::remove_dir(dir).unwrap();
}

#[test]
fn malformed_weight_indexes_and_empty_weights_cannot_be_ready() {
    let dir = temp_dir("invalid-index");
    write(&dir, "config.json", br#"{"model_type":"llama"}"#);
    write(&dir, "tokenizer.json", b"{}");
    write(&dir, "model.safetensors", b"synthetic");
    for index in [
        "{broken",
        "{}",
        r#"{"weight_map":{}}"#,
        r#"{"weight_map":{"weight":42}}"#,
        r#"{"weight_map":{"weight":"../model.safetensors"}}"#,
        r#"{"weight_map":{"weight":"C:\\model.safetensors"}}"#,
        r#"{"weight_map":{"weight":"model.bin"}}"#,
    ] {
        write(&dir, "model.safetensors.index.json", index.as_bytes());
        let artifact = inspect_snapshot(&dir);
        assert!(!artifact.ready_files(), "{index}");
        assert!(artifact
            .missing
            .iter()
            .any(|name| name.contains("model.safetensors.index.json")));
    }
    write(
        &dir,
        "model.safetensors.index.json",
        br#"{"weight_map":{"weight":"model.safetensors"}}"#,
    );
    assert!(inspect_snapshot(&dir).ready_files());
    write(&dir, "model.safetensors", b"");
    assert!(!inspect_snapshot(&dir).ready_files());
    fs::remove_file(dir.join("model.safetensors.index.json")).unwrap();
    assert!(!inspect_snapshot(&dir).ready_files());
    write(&dir, "model.safetensors", b"synthetic");
    for config in ["{broken", "[]", "null"] {
        write(&dir, "config.json", config.as_bytes());
        let artifact = inspect_snapshot(&dir);
        assert!(!artifact.ready_files());
        assert_eq!(artifact.format, ArtifactFormat::Unknown);
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn hf_snapshot_with_sharded_weights_reports_missing_shards_and_vision() {
    let dir = temp_dir("hf");
    write(
        &dir,
        "config.json",
        json!({"architectures":["Qwen2_5_VLForConditionalGeneration"],"model_type":"qwen2_5_vl","vision_config":{},"video_token_id":5})
            .to_string()
            .as_bytes(),
    );
    write(
        &dir,
        "model.safetensors.index.json",
        json!({"weight_map":{"a":"model-00001-of-00002.safetensors","b":"model-00002-of-00002.safetensors"}})
            .to_string()
            .as_bytes(),
    );
    write(&dir, "model-00001-of-00002.safetensors", b"x");
    write(&dir, "tokenizer.json", b"{}");
    write(&dir, "preprocessor_config.json", b"{}");
    assert!(is_snapshot_dir(&dir));
    let artifact = inspect_snapshot(&dir);
    assert_eq!(artifact.format, ArtifactFormat::HfSafetensors);
    assert_eq!(artifact.missing, vec!["model-00002-of-00002.safetensors"]);
    assert!(!artifact.ready_files());
    assert!(
        artifact.modalities.image && artifact.modalities.video && !artifact.modalities.audio
    );
    assert_eq!(
        artifact.architectures,
        vec!["Qwen2_5_VLForConditionalGeneration"]
    );
    write(&dir, "model-00002-of-00002.safetensors", b"x");
    assert!(inspect_snapshot(&dir).ready_files());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn mlx_conversions_are_recognised_by_their_quantization_block() {
    let dir = temp_dir("mlx");
    write(
        &dir,
        "config.json",
        json!({"model_type":"llama","architectures":["LlamaForCausalLM"],"quantization":{"group_size":64,"bits":4}})
            .to_string()
            .as_bytes(),
    );
    write(&dir, "model.safetensors", b"x");
    write(&dir, "tokenizer.json", b"{}");
    let artifact = inspect_snapshot(&dir);
    assert_eq!(artifact.format, ArtifactFormat::Mlx);
    assert_eq!(artifact.quantization.as_deref(), Some("mlx 4-bit g64"));
    assert_eq!(artifact.modalities, Modalities::text_only());
    assert!(artifact.ready_files());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn interrupted_downloads_and_missing_tokenizers_are_readiness_problems() {
    let dir = temp_dir("partial");
    write(
        &dir,
        "config.json",
        json!({"model_type":"llama","architectures":["LlamaForCausalLM"]})
            .to_string()
            .as_bytes(),
    );
    write(&dir, "model.safetensors.aiolm-part", b"x");
    let artifact = inspect_snapshot(&dir);
    assert!(artifact.incomplete);
    assert!(artifact.missing.contains(&"*.safetensors".to_string()));
    assert!(artifact.missing.contains(&"tokenizer.json".to_string()));
    let manifest = SnapshotManifest {
        format: 1,
        repository: "org/model".into(),
        revision: "a".repeat(40),
        selected_file: None,
        files: vec![SnapshotFile {
            path: "model.safetensors".into(),
            remote_path: None,
            size: 2,
            oid: None,
        }],
        complete: false,
    };
    write(
        &dir,
        SNAPSHOT_MANIFEST,
        &serde_json::to_vec(&manifest).unwrap(),
    );
    let artifact = inspect_snapshot(&dir);
    assert_eq!(artifact.ownership, "app");
    assert_eq!(artifact.repository.as_deref(), Some("org/model"));
    assert!(artifact.incomplete);
    assert_eq!(artifact.selected_file, None);
    assert_eq!(artifact.selected_weight_files, None);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn unreadable_configuration_keeps_the_artifact_visible_as_unknown() {
    let dir = temp_dir("broken");
    write(&dir, "config.json", b"{not json");
    write(&dir, "model.safetensors", b"x");
    let artifact = inspect_snapshot(&dir);
    assert_eq!(artifact.format, ArtifactFormat::Unknown);
    assert!(!artifact.notes.is_empty());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn hf_cache_snapshots_are_identified_by_their_revision_directory() {
    let root = temp_dir("cache");
    let dir = root
        .join("models--org--name")
        .join("snapshots")
        .join("0123456789abcdef0123456789abcdef01234567");
    fs::create_dir_all(&dir).unwrap();
    write(
        &dir,
        "config.json",
        json!({"model_type":"llama","architectures":["LlamaForCausalLM"]})
            .to_string()
            .as_bytes(),
    );
    write(&dir, "model.safetensors", b"x");
    write(&dir, "tokenizer.json", b"{}");
    let artifact = inspect_snapshot(&dir);
    assert_eq!(artifact.name, "name");
    assert_eq!(artifact.ownership, "hf-cache");
    assert_eq!(artifact.repository.as_deref(), Some("org/name"));
    assert_eq!(
        artifact.revision.as_deref(),
        Some("0123456789abcdef0123456789abcdef01234567")
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn embedding_snapshots_are_text_only_embedding_artifacts() {
    let dir = temp_dir("embed");
    write(
        &dir,
        "config.json",
        json!({"model_type":"bert","architectures":["BertModel"]})
            .to_string()
            .as_bytes(),
    );
    write(&dir, "model.safetensors", b"x");
    write(&dir, "tokenizer.json", b"{}");
    write(&dir, "modules.json", b"[]");
    let artifact = inspect_snapshot(&dir);
    assert_eq!(artifact.role, ArtifactRole::Embedding);
    fs::remove_dir_all(dir).unwrap();
}
