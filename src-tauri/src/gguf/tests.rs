use super::*;
use std::io::{Cursor, Write};

fn string(value: &str) -> Vec<u8> {
    raw_string(value.as_bytes())
}

fn raw_string(value: &[u8]) -> Vec<u8> {
    let mut out = (value.len() as u64).to_le_bytes().to_vec();
    out.extend_from_slice(value);
    out
}

fn header(entries: &[(&str, u32, Vec<u8>)]) -> Vec<u8> {
    let mut out = b"GGUF".to_vec();
    out.extend_from_slice(&3u32.to_le_bytes());
    out.extend_from_slice(&0u64.to_le_bytes());
    out.extend_from_slice(&(entries.len() as u64).to_le_bytes());
    for (key, kind, value) in entries {
        out.extend_from_slice(&string(key));
        out.extend_from_slice(&kind.to_le_bytes());
        out.extend_from_slice(value);
    }
    out
}

fn raw_header(entries: &[(Vec<u8>, u32, Vec<u8>)]) -> Vec<u8> {
    let mut out = b"GGUF".to_vec();
    out.extend_from_slice(&3u32.to_le_bytes());
    out.extend_from_slice(&0u64.to_le_bytes());
    out.extend_from_slice(&(entries.len() as u64).to_le_bytes());
    for (key, kind, value) in entries {
        out.extend_from_slice(&raw_string(key));
        out.extend_from_slice(&kind.to_le_bytes());
        out.extend_from_slice(value);
    }
    out
}

fn in_temporary_file<T>(bytes: &[u8], read: impl Fn(&Path) -> T) -> T {
    let directory = std::env::temp_dir().join(format!("aiolm-gguf-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&directory).unwrap();
    let path = directory.join("model.gguf");
    File::create(&path).unwrap().write_all(bytes).unwrap();
    let result = read(&path);
    std::fs::remove_file(&path).unwrap();
    std::fs::remove_dir(&directory).unwrap();
    result
}

fn read(bytes: &[u8]) -> Result<ModelMetadata, String> {
    in_temporary_file(bytes, read_metadata)
}

fn descriptor(bytes: &[u8]) -> Result<ModelDescriptor, String> {
    in_temporary_file(bytes, read_descriptor)
}

#[test]
fn reads_the_trained_context_past_entries_it_does_not_understand() {
    // Real headers put unrelated scalars, strings and arrays in front of the
    // value wanted here; stepping over them is most of the job.
    let metadata = read(&header(&[
        ("general.architecture", 8, string("qwen3moe")),
        ("general.name", 8, string("Qwen3")),
        ("qwen3moe.block_count", 4, 48u32.to_le_bytes().to_vec()),
        (
            "qwen3moe.context_length",
            4,
            262_144u32.to_le_bytes().to_vec(),
        ),
    ]))
    .unwrap();
    assert_eq!(metadata.context_length, Some(262_144));
    assert_eq!(metadata.architecture.as_deref(), Some("qwen3moe"));
}

#[test]
fn steps_over_arrays_including_the_string_arrays_that_carry_a_vocabulary() {
    let mut floats = 4u32.to_le_bytes().to_vec();
    floats.extend_from_slice(&0u64.to_le_bytes());
    let mut vocabulary = 8u32.to_le_bytes().to_vec();
    vocabulary.extend_from_slice(&2u64.to_le_bytes());
    vocabulary.extend_from_slice(&string("hello"));
    vocabulary.extend_from_slice(&string("world"));
    let metadata = read(&header(&[
        ("tokenizer.ggml.tokens", 9, vocabulary),
        ("tokenizer.ggml.scores", 9, floats),
        ("general.architecture", 8, string("llama")),
        ("llama.context_length", 10, 8_192u64.to_le_bytes().to_vec()),
    ]))
    .unwrap();
    assert_eq!(metadata.context_length, Some(8_192));
}

#[test]
fn projector_modalities_come_from_the_clip_encoder_flags() {
    let both = in_temporary_file(
        &header(&[
            ("general.architecture", 8, string("clip")),
            ("clip.has_vision_encoder", 7, vec![1]),
            ("clip.has_audio_encoder", 7, vec![1]),
        ]),
        read_projector_modalities,
    )
    .unwrap();
    assert_eq!(
        both,
        ProjectorModalities {
            vision: Some(true),
            audio: Some(true)
        }
    );
    let vision = in_temporary_file(
        &header(&[
            ("clip.has_vision_encoder", 7, vec![1]),
            ("clip.has_audio_encoder", 7, vec![0]),
        ]),
        read_projector_modalities,
    )
    .unwrap();
    assert_eq!(
        vision,
        ProjectorModalities {
            vision: Some(true),
            audio: Some(false)
        }
    );
    let unstated = in_temporary_file(
        &header(&[("general.architecture", 8, string("clip"))]),
        read_projector_modalities,
    )
    .unwrap();
    assert_eq!(unstated, ProjectorModalities::default());
}

#[test]
fn reports_a_header_that_is_not_gguf_rather_than_guessing() {
    assert!(read(b"NOPE").is_err());
    assert!(read_metadata(Path::new("does-not-exist.gguf")).is_err());
}

#[test]
fn leaves_the_context_unknown_when_the_header_does_not_state_one() {
    let metadata = read(&header(&[("general.architecture", 8, string("llama"))])).unwrap();
    assert_eq!(metadata.context_length, None);
}

#[test]
fn exposes_declared_architecture_and_tags_after_context_without_name_inference() {
    let mut tags = 8u32.to_le_bytes().to_vec();
    tags.extend_from_slice(&3u64.to_le_bytes());
    for value in ["reasoning", "custom-model-tag", "text-generation"] {
        tags.extend_from_slice(&string(value));
    }
    let mut languages = 8u32.to_le_bytes().to_vec();
    languages.extend_from_slice(&2u64.to_le_bytes());
    languages.extend_from_slice(&string("en"));
    languages.extend_from_slice(&string("ko"));
    let metadata = read(&header(&[
        (
            "qwen4exp.context_length",
            4,
            262_144u32.to_le_bytes().to_vec(),
        ),
        ("general.name", 8, string("Example Flash Next")),
        ("general.architecture", 8, string("qwen4exp")),
        ("unrelated.context_length", 4, 128u32.to_le_bytes().to_vec()),
        ("general.tags", 9, tags),
        ("general.languages", 9, languages),
        ("general.size_label", 8, string("30B-A3B")),
        ("general.file_type", 4, 15u32.to_le_bytes().to_vec()),
        ("general.type", 8, string("model")),
        ("general.finetune", 8, string("Instruct")),
        ("general.license", 8, string("apache-2.0")),
        ("general.author", 8, string("Example Authors")),
        ("general.organization", 8, string("Example Research")),
        ("general.quantized_by", 8, string("Example Quantizer")),
        (
            "general.repo_url",
            8,
            string("https://huggingface.co/example-publisher/example-model"),
        ),
        ("qwen4exp.expert_count", 4, 128u32.to_le_bytes().to_vec()),
        ("qwen4exp.expert_used_count", 4, 8u32.to_le_bytes().to_vec()),
    ]))
    .unwrap();
    assert_eq!(metadata.architecture.as_deref(), Some("qwen4exp"));
    assert_eq!(metadata.context_length, Some(262_144));
    assert_eq!(metadata.size_label.as_deref(), Some("30B-A3B"));
    assert_eq!(metadata.quantization.as_deref(), Some("Q4_K_M"));
    assert_eq!(
        metadata.tags,
        ["reasoning", "custom-model-tag", "text-generation"]
    );
    assert_eq!(metadata.languages, ["en", "ko"]);
    assert_eq!(metadata.model_type.as_deref(), Some("model"));
    assert_eq!(metadata.finetune.as_deref(), Some("Instruct"));
    assert_eq!(metadata.license.as_deref(), Some("apache-2.0"));
    assert_eq!(metadata.author.as_deref(), Some("Example Authors"));
    assert_eq!(metadata.organization.as_deref(), Some("Example Research"));
    assert_eq!(metadata.quantized_by.as_deref(), Some("Example Quantizer"));
    assert_eq!(
        metadata.repo_url.as_deref(),
        Some("https://huggingface.co/example-publisher/example-model")
    );
    assert_eq!(metadata.expert_count, Some(128));
    assert_eq!(metadata.expert_used_count, Some(8));
}

#[test]
fn metadata_strings_preserve_ascii_unicode_and_lossy_bytes() {
    let metadata = read(&raw_header(&[
        (b"general.architecture".to_vec(), 8, raw_string(b"llama")),
        (
            b"general.organization".to_vec(),
            8,
            raw_string("Synthetic \u{D55C}\u{AE00}".as_bytes()),
        ),
        (
            b"general.author".to_vec(),
            8,
            raw_string(&[b'A', 0xff, b'B', 0xc3]),
        ),
        (vec![0xff, b'k', 0xfe], 4, 7u32.to_le_bytes().to_vec()),
    ]))
    .unwrap();
    assert_eq!(metadata.architecture.as_deref(), Some("llama"));
    assert_eq!(
        metadata.organization.as_deref(),
        Some("Synthetic \u{D55C}\u{AE00}")
    );
    assert_eq!(metadata.author.as_deref(), Some("A\u{FFFD}B\u{FFFD}"));
}

#[test]
fn metadata_string_budget_accepts_exact_payload_and_rejects_one_more() {
    fn entries(extra_key_bytes: usize) -> Vec<(String, fixture::Value)> {
        let mut entries = (0..1_953)
            .map(|index| {
                (
                    format!("synthetic-{index:04}-{}", "k".repeat(1_009)),
                    fixture::Value::U32(index as u32),
                )
            })
            .collect::<Vec<_>>();
        entries.push(("x".repeat(128 + extra_key_bytes), fixture::Value::U32(0)));
        entries
    }

    assert!(read(&fixture::file(&entries(0), &[])).is_ok());
    assert_eq!(
        read(&fixture::file(&entries(1), &[])).unwrap_err(),
        "GGUF header declares implausible string data"
    );
}

#[test]
fn skips_wrong_tag_types_and_rejects_unbounded_tag_arrays() {
    let wrong = read(&header(&[("general.tags", 4, 2u32.to_le_bytes().to_vec())])).unwrap();
    assert!(wrong.tags.is_empty());
    let mut oversized = 8u32.to_le_bytes().to_vec();
    oversized.extend_from_slice(&u64::MAX.to_le_bytes());
    assert!(read(&header(&[("general.tags", 9, oversized)])).is_err());
}

#[test]
fn refuses_a_header_that_declares_more_than_a_header_can_hold() {
    let mut bytes = b"GGUF".to_vec();
    bytes.extend_from_slice(&3u32.to_le_bytes());
    bytes.extend_from_slice(&0u64.to_le_bytes());
    bytes.extend_from_slice(&u64::MAX.to_le_bytes());
    assert!(read(&bytes).is_err());
}

#[test]
fn describes_how_a_model_was_packaged_from_the_general_block() {
    let described = descriptor(&header(&[
        ("general.architecture", 8, string("llama")),
        ("general.name", 8, string("Synthetic 7B")),
        ("general.size_label", 8, string("7B")),
        ("general.file_type", 4, 15u32.to_le_bytes().to_vec()),
        ("general.quantized_by", 8, string("synthetic-quantizer")),
        (
            "general.repo_url",
            8,
            string("https://huggingface.co/synthetic-org/synthetic-model"),
        ),
        ("general.base_model.count", 4, 2u32.to_le_bytes().to_vec()),
        // Written out of order, and with a third entry the count excludes.
        (
            "general.base_model.1.repo_url",
            8,
            string("https://huggingface.co/synthetic-base/second"),
        ),
        (
            "general.base_model.0.repo_url",
            8,
            string("https://huggingface.co/synthetic-base/first"),
        ),
        (
            "general.base_model.2.repo_url",
            8,
            string("https://huggingface.co/synthetic-base/stale"),
        ),
    ]))
    .unwrap();
    assert_eq!(described.name.as_deref(), Some("Synthetic 7B"));
    assert_eq!(described.architecture.as_deref(), Some("llama"));
    assert_eq!(described.size_label.as_deref(), Some("7B"));
    assert_eq!(described.file_type, Some(15));
    assert_eq!(
        described.quantized_by.as_deref(),
        Some("synthetic-quantizer")
    );
    assert_eq!(
        described.base_model_repo_urls,
        vec![
            "https://huggingface.co/synthetic-base/first".to_string(),
            "https://huggingface.co/synthetic-base/second".to_string(),
        ]
    );
}

#[test]
fn a_general_key_behind_the_tokenizer_is_still_read() {
    // Nothing in the format fixes the order of keys, so the scan cannot
    // stop at the first key it does not recognise.
    let mut vocabulary = 8u32.to_le_bytes().to_vec();
    vocabulary.extend_from_slice(&2u64.to_le_bytes());
    vocabulary.extend_from_slice(&string("hello"));
    vocabulary.extend_from_slice(&string("world"));
    let described = descriptor(&header(&[
        ("general.architecture", 8, string("llama")),
        ("tokenizer.ggml.tokens", 9, vocabulary),
        ("general.size_label", 8, string("7B")),
    ]))
    .unwrap();
    assert_eq!(described.size_label.as_deref(), Some("7B"));
    assert!(!described.is_empty());
    assert!(descriptor(&header(&[(
        "llama.block_count",
        4,
        32u32.to_le_bytes().to_vec()
    )]))
    .unwrap()
    .is_empty());
}

#[test]
fn only_a_file_type_the_runtime_enum_defines_names_a_quantisation() {
    assert_eq!(file_type_label(0), Some("F32"));
    assert_eq!(file_type_label(15), Some("Q4_K_M"));
    assert_eq!(file_type_label(38), Some("MXFP4_MOE"));
    // Values the enum leaves out: withdrawn types, a gap, the placeholder
    // for a type that was never recorded, and anything newer than this
    // build knows about.
    for unknown in [4, 5, 6, 33, 34, 35, 42, 1024] {
        assert_eq!(file_type_label(unknown), None, "{unknown}");
    }
}

#[test]
fn a_truncated_value_is_an_error_not_a_silent_zero() {
    let mut cursor = Reader {
        inner: Cursor::new(vec![0u8; 2]),
        consumed: 0,
        strings: 0,
        string_entries: 0,
    };
    assert!(cursor.u32().is_err());
}

#[test]
fn a_hostile_length_cannot_seek_backwards_into_the_header() {
    // `count as i64` would wrap this past the start of the file; the
    // bounded reader refuses it instead.
    let mut cursor = Reader {
        inner: Cursor::new(vec![0u8; 16]),
        consumed: 0,
        strings: 0,
        string_entries: 0,
    };
    assert!(cursor.skip(u64::MAX).is_err());
    assert!(cursor.skip(128 * 1024 * 1024 + 1).is_err());
}

#[test]
fn a_declared_base_model_outside_its_own_count_is_not_reported() {
    // Index 99 with count 1 is stale data left by an earlier edit, not a
    // first base model. Truncating the vector would have kept it.
    let described = descriptor(&header(&[
        ("general.architecture", 8, string("llama")),
        ("general.base_model.count", 4, 1u32.to_le_bytes().to_vec()),
        (
            "general.base_model.99.repo_url",
            8,
            string("https://huggingface.co/synthetic-base/stale"),
        ),
    ]))
    .unwrap();
    assert!(described.base_model_repo_urls.is_empty());
}

#[test]
fn skipped_string_arrays_share_one_operation_budget() {
    let mut bytes = 8u32.to_le_bytes().to_vec();
    bytes.extend_from_slice(&2u64.to_le_bytes());
    let mut reader = Reader {
        inner: Cursor::new(bytes),
        consumed: 0,
        strings: 0,
        string_entries: MAX_STRING_ENTRIES - 1,
    };
    // Reject before attempting even the first string length in the array.
    assert!(skip_value(&mut reader, 9)
        .unwrap_err()
        .contains("string entry budget"));
    assert_eq!(reader.consumed, 12);
}

fn tensor(name: &str, shape: &[u64], bytes: u64) -> (String, Vec<u64>, u64) {
    (name.into(), shape.to_vec(), bytes)
}

#[test]
fn model_facts_size_tensors_by_the_layer_llama_cpp_places_them_on() {
    use fixture::Value;
    let values = vec![
        ("general.architecture".to_string(), Value::Str("qwen3moe")),
        ("qwen3moe.block_count".to_string(), Value::U32(2)),
        ("qwen3moe.context_length".to_string(), Value::U32(32_768)),
        ("qwen3moe.attention.head_count".to_string(), Value::U32(8)),
        (
            "qwen3moe.attention.head_count_kv".to_string(),
            Value::U32s(vec![2, 4]),
        ),
        ("qwen3moe.attention.key_length".to_string(), Value::U32(128)),
        ("qwen3moe.expert_used_count".to_string(), Value::U32(8)),
    ];
    let tensors = vec![
        tensor("token_embd.weight", &[256, 1_000], 4_096),
        tensor("blk.0.attn_q.weight", &[256, 256], 1_024),
        tensor("blk.0.ffn_up_exps.weight", &[256, 64, 8], 8_192),
        tensor("blk.0.ffn_gate_up_exps.weight", &[256, 128, 8], 2_048),
        tensor("blk.0.ffn_up_shexp.weight", &[256, 64], 512),
        tensor("blk.1.ffn_up.weight", &[256, 512], 2_048),
        tensor("blk.1.ffn_down.bias", &[256], 32),
        tensor("output_norm.weight", &[256], 32),
        tensor("position_embd.weight", &[256, 64], 64),
        tensor("token_embd_norm.weight", &[256], 32),
    ];
    let facts = in_temporary_file(&fixture::file(&values, &tensors), read_model_facts).unwrap();
    assert_eq!(facts.block_count, Some(2));
    assert_eq!(facts.context_length, Some(32_768));
    assert_eq!(facts.head_count_kv, Some(PerLayer::Layers(vec![2, 4])));
    assert_eq!(facts.key_length, Some(128));
    assert_eq!(facts.expert_used_count, Some(PerLayer::Uniform(8)));
    assert!(!facts.recurrent_state);
    let bytes = facts.tensors.unwrap();
    assert_eq!(bytes.token_embd, 4_096);
    assert_eq!(bytes.input, 64);
    // The norm tensors are tiny and ride with the output layer.
    assert_eq!(bytes.output, 64);
    assert!(!bytes.has_output_weight);
    assert_eq!(bytes.vocab, Some(1_000));
    assert_eq!(
        bytes.layers,
        vec![
            LayerBytes {
                experts: 10_240,
                dense_ffn: 0,
                other: 1_536,
            },
            LayerBytes {
                experts: 0,
                dense_ffn: 2_080,
                other: 0,
            },
        ]
    );
    assert_eq!(bytes.total(), 18_080);
}

#[test]
fn model_facts_mark_recurrent_keys_and_refuse_an_implausible_tensor_table() {
    use fixture::Value;
    let recurrent = fixture::file(
        &[
            ("general.architecture".to_string(), Value::Str("newhybrid")),
            ("newhybrid.ssm.state_size".to_string(), Value::U32(16)),
        ],
        &[],
    );
    assert!(
        in_temporary_file(&recurrent, read_model_facts)
            .unwrap()
            .recurrent_state
    );
    let long_name = "x".repeat(300);
    let refused = fixture::file(&[], &[tensor(&long_name, &[1], 32)]);
    assert!(in_temporary_file(&refused, read_model_facts).is_err());
    // Data that stops short of a declared tensor leaves sizes unknown
    // instead of guessing them.
    let mut truncated = fixture::file(&[], &[tensor("blk.0.attn_q.weight", &[8], 64)]);
    truncated.truncate(truncated.len() - 64);
    assert_eq!(
        in_temporary_file(&truncated, read_model_facts)
            .unwrap()
            .tensors,
        None
    );
}

#[test]
fn a_metadata_only_first_split_has_known_empty_tensor_sizes() {
    use fixture::Value;
    // `gguf-split --no-tensor-first-split` writes a first file with no
    // tensors that ends right after its header, short of the alignment.
    let mut first = fixture::file(
        &[("general.architecture".to_string(), Value::Str("qwen3"))],
        &[],
    );
    while first.last() == Some(&0) {
        first.pop();
    }
    assert_ne!(first.len() % 32, 0);
    let tensors = in_temporary_file(&first, read_model_facts)
        .unwrap()
        .tensors
        .expect("a split's metadata file must not make the model's sizes unknown");
    assert_eq!(tensors.total(), 0);
}

#[test]
fn per_tensor_type_evidence_rejects_truncation_and_malformed_dimensions() {
    let mut bytes = fixture::file(&[], &[("blk.0.attn_q.weight".into(), vec![32, 32], 4096)]);
    let path =
        std::env::temp_dir().join(format!("aiolm-tensor-types-{}.gguf", uuid::Uuid::new_v4()));
    std::fs::write(&path, &bytes).unwrap();
    assert_eq!(
        read_tensor_types(&path).unwrap(),
        vec![("blk.0.attn_q.weight".into(), 0)]
    );
    let name = b"blk.0.attn_q.weight";
    let start = bytes
        .windows(name.len())
        .position(|window| window == name)
        .unwrap();
    bytes[start + name.len()..start + name.len() + 4].copy_from_slice(&5u32.to_le_bytes());
    std::fs::write(&path, &bytes).unwrap();
    assert!(read_tensor_types(&path).is_err());
    std::fs::write(&path, &bytes[..40]).unwrap();
    assert!(read_tensor_types(&path).is_err());
    std::fs::remove_file(path).unwrap();
}

#[test]
fn combined_facts_and_tensor_types_match_the_public_scans() {
    use fixture::Value;
    let values = vec![
        ("qwen3.context_length".to_string(), Value::U32(32_768)),
        (
            "qwen3.feed_forward_length".to_string(),
            Value::U32s(vec![8, 16]),
        ),
        (
            "qwen3.expert_feed_forward_length".to_string(),
            Value::U32s(vec![4, 12]),
        ),
        (
            "qwen3.expert_used_count".to_string(),
            Value::U32s(vec![2, 3]),
        ),
        (
            "qwen3.attention.head_count".to_string(),
            Value::U32s(vec![8, 12]),
        ),
        (
            "qwen3.attention.head_count_kv".to_string(),
            Value::U32s(vec![2, 4]),
        ),
        (
            "qwen3.attention.recurrent_layers".to_string(),
            Value::U32s(vec![0, 1]),
        ),
        ("qwen3.ple.layers".to_string(), Value::U32s(vec![1, 0])),
        // Array-valued scalar metadata is absent, and other architecture
        // prefixes must not replace the selected architecture's facts.
        (
            "qwen3.attention.key_length".to_string(),
            Value::U32s(vec![64, 128]),
        ),
        (
            "foreign.attention.head_count_kv".to_string(),
            Value::U32s(vec![99]),
        ),
        ("general.architecture".to_string(), Value::Str("qwen3")),
    ];
    let tensors = vec![
        tensor("token_embd.weight", &[256, 1_000], 4_096),
        tensor("blk.0.attn_q.weight", &[256, 256], 1_024),
        tensor("output_norm.weight", &[256], 32),
    ];
    in_temporary_file(&fixture::file(&values, &tensors), |path| {
        let expected_facts = read_model_facts(path).unwrap();
        assert_eq!(expected_facts.context_length, Some(32_768));
        assert_eq!(
            expected_facts.feed_forward_length,
            Some(PerLayer::Layers(vec![8, 16]))
        );
        assert_eq!(
            expected_facts.expert_feed_forward_length,
            Some(PerLayer::Layers(vec![4, 12]))
        );
        assert_eq!(
            expected_facts.expert_used_count,
            Some(PerLayer::Layers(vec![2, 3]))
        );
        assert_eq!(
            expected_facts.head_count,
            Some(PerLayer::Layers(vec![8, 12]))
        );
        assert_eq!(
            expected_facts.head_count_kv,
            Some(PerLayer::Layers(vec![2, 4]))
        );
        assert_eq!(
            expected_facts.recurrent_layers,
            Some(PerLayer::Layers(vec![0, 1]))
        );
        assert_eq!(expected_facts.ple_layers, vec![1, 0]);
        assert_eq!(expected_facts.key_length, None);
        let expected_types = read_tensor_types(path).unwrap();
        let (facts, tensor_types) = read_model_facts_and_tensor_types(path).unwrap();
        assert_eq!(facts, expected_facts);
        assert_eq!(tensor_types.unwrap(), expected_types);
    });
}

#[test]
fn tensor_type_names_keep_the_strict_string_budget() {
    let tensors = (0..9_000)
        .map(|index| {
            (
                format!("tensor-{index:05}-{}", "x".repeat(230)),
                vec![1],
                32,
            )
        })
        .collect::<Vec<_>>();
    let error =
        in_temporary_file(&fixture::file(&[], &tensors), read_tensor_types).unwrap_err();
    assert_eq!(error, "GGUF header declares implausible string data");
}

#[test]
fn strict_type_budget_does_not_count_skipped_string_values_as_tensor_names() {
    use fixture::Value;
    let long_value = "a".repeat(1_024);
    let values = (0..1_900)
        .map(|_| {
            (
                "general.architecture".to_string(),
                Value::String(long_value.clone()),
            )
        })
        .collect::<Vec<_>>();
    let tensors = (0..400)
        .map(|index| {
            (
                format!("tensor-{index:03}-{}", "x".repeat(230)),
                vec![1],
                32,
            )
        })
        .collect::<Vec<_>>();
    assert!(in_temporary_file(&fixture::file(&values, &tensors), read_tensor_types).is_ok());
}

#[test]
fn invalid_offsets_precede_deferred_strict_tensor_errors() {
    let mut bytes = fixture::file(&[], &[("blk.0.attn_q.weight".into(), vec![1, 1], 64)]);
    let name = b"blk.0.attn_q.weight";
    let start = bytes
        .windows(name.len())
        .position(|window| window == name)
        .unwrap();
    let dimensions = start + name.len();
    bytes[dimensions..dimensions + 4].copy_from_slice(&0u32.to_le_bytes());
    bytes[dimensions + 4 + 8..dimensions + 4 + 16].copy_from_slice(&u64::MAX.to_le_bytes());
    let error = in_temporary_file(&bytes, read_tensor_types).unwrap_err();
    assert_eq!(
        error,
        "GGUF tensor table extends beyond the file or has invalid offsets"
    );
}
