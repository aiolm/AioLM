use super::*;
use serde_json::json;

#[test]
fn public_identity_requires_all_six_nullable_safe_labels() {
    let unknown = PublicEngine::default();
    let value = serde_json::to_value(&unknown).unwrap();
    assert_eq!(value.as_object().unwrap().len(), 6);
    assert_eq!(
        serde_json::from_value::<PublicEngine>(value.clone()).unwrap(),
        unknown
    );
    for field in [
        "name",
        "version",
        "backend",
        "build",
        "variant",
        "plugin_version",
    ] {
        let mut missing = value.clone();
        missing.as_object_mut().unwrap().remove(field);
        assert!(serde_json::from_value::<PublicEngine>(missing).is_err());
        let mut bounded = value.clone();
        bounded[field] = "界".repeat(256).into();
        assert!(serde_json::from_value::<PublicEngine>(bounded.clone()).is_ok());
        bounded[field] = "界".repeat(257).into();
        assert!(serde_json::from_value::<PublicEngine>(bounded).is_err());
    }
}

#[test]
fn compute_ownership_maps_only_observed_owned_compute_to_memory() {
    use super::super::artifacts::ArtifactFormat;
    for ownership in [
        ComputeOwnership::Direct,
        ComputeOwnership::Descendant,
        ComputeOwnership::Attached,
        ComputeOwnership::Unknown,
    ] {
        let metadata = ServingMetadata::from_observations(
            PublicEngine::default(),
            ArtifactFormat::Unknown,
            ownership,
        );
        let (topology, scope) = match ownership {
            ComputeOwnership::Direct | ComputeOwnership::Descendant => {
                (ServingTopology::Owned, ServingMemoryScope::OwnedProcessTree)
            }
            ComputeOwnership::Attached => {
                (ServingTopology::Attached, ServingMemoryScope::Unavailable)
            }
            ComputeOwnership::Unknown => {
                (ServingTopology::Unknown, ServingMemoryScope::Unavailable)
            }
        };
        assert_eq!(metadata.topology, topology);
        assert_eq!(metadata.memory_scope, scope);
        assert_eq!(metadata.runtime, PublicEngine::default());
    }
}

fn info(provider: ProviderId, modalities: Modalities) -> EngineInfo {
    EngineInfo {
        provider,
        runtime_id: "managed-x".into(),
        runtime_variant: String::new(),
        speech_model_type: None,
        upstream_model: "/models/qwen-vl".into(),
        modalities,
        tasks: vec!["generate".into()],
        chat_supported: None,
        serving_metadata: None,
        stream_usage_supported: None,
        request_option_keys: Vec::new(),
        request_fields: json!({"temperature": 0.3}).as_object().unwrap().clone(),
        request_lora: None,
        embedding_model: Some("/models/embedding".into()),
        embedding_namespace: None,
        tools_auto: true,
        tool_parser: true,
    }
}

#[test]
fn omitting_saved_defaults_preserves_routing_and_request_validation() {
    for provider in [
        ProviderId::Vllm,
        ProviderId::parse("custom.synthetic").unwrap(),
    ] {
        let mut engine = info(provider, Modalities::text_only());
        engine.request_fields.insert("top_p".into(), json!(0.8));
        let common = json!({
            "model": "public-alias",
            "messages": [{"role": "user", "content": "synthetic"}],
            "temperature": 0,
            "max_tokens": 128,
            "stream": true
        });
        let mut applied = common.clone();
        adapt_request(
            &engine,
            "chat/completions",
            &mut applied,
            RequestDefaultsPolicy::Apply,
        )
        .unwrap();
        assert_eq!(applied["top_p"], 0.8);
        assert_eq!(applied["temperature"], 0);

        let mut omitted = common.clone();
        adapt_request(
            &engine,
            "chat/completions",
            &mut omitted,
            RequestDefaultsPolicy::Omit,
        )
        .unwrap();
        assert_eq!(omitted["model"], "/models/qwen-vl");
        assert!(omitted.get("top_p").is_none());
        assert_eq!(omitted["temperature"], 0);
        assert_eq!(omitted["max_tokens"], 128);
        engine.request_lora = Some("style".into());
        adapt_request(
            &engine,
            "chat/completions",
            &mut omitted,
            RequestDefaultsPolicy::Omit,
        )
        .unwrap();
        assert_eq!(omitted["model"], "style");

        let mut image = chat(
            json!({"type":"image_url","image_url":{"url":"https://example.com/synthetic.png"}}),
        );
        let error = adapt_request(
            &engine,
            "chat/completions",
            &mut image,
            RequestDefaultsPolicy::Omit,
        )
        .unwrap_err();
        assert_eq!(error.code, "unsupported_input");
        engine.chat_supported = Some(false);
        let error = adapt_request(
            &engine,
            "chat/completions",
            &mut omitted,
            RequestDefaultsPolicy::Omit,
        )
        .unwrap_err();
        assert_eq!(error.code, "chat_template_required");
    }
}

#[test]
fn generation_request_options_pass_through_without_usage_requirements() {
    for provider in [
        ProviderId::Llama,
        ProviderId::Vllm,
        ProviderId::parse("custom.synthetic").unwrap(),
    ] {
        let mut engine = info(provider, Modalities::text_only());
        engine.request_option_keys = vec!["ignore_eos".into(), "min_tokens".into()];
        for defaults in [RequestDefaultsPolicy::Apply, RequestDefaultsPolicy::Omit] {
            let mut body = json!({
                "messages": [{"role": "user", "content": "synthetic"}],
                "max_tokens": 128,
                "ignore_eos": true,
                "min_tokens": 7
            });
            adapt_request(&engine, "chat/completions", &mut body, defaults).unwrap();
            assert_eq!(body["ignore_eos"], true);
            assert_eq!(body["min_tokens"], 7);
            assert_eq!(body["max_tokens"], 128);
        }
    }
}

#[test]
fn external_requests_keep_declared_fields_and_refuse_unsupported_tools_and_local_paths() {
    let mut engine = info(
        ProviderId::parse("custom.synthetic").unwrap(),
        Modalities::text_only(),
    );
    engine.request_option_keys = vec!["custom_sampling".into()];
    engine.tools_auto = false;
    engine.tool_parser = false;
    let mut body = json!({"model":"public-alias","messages":[{"role":"user","content":"synthetic"}],"custom_sampling":0.4,"stream":true});
    adapt_request(
        &engine,
        "chat/completions",
        &mut body,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(body["model"], engine.upstream_model);
    assert_eq!(body["custom_sampling"], 0.4);
    assert_eq!(body["messages"][0]["content"], "synthetic");
    let mut paths = json!({"messages":[],"adapter_path":"/synthetic/unowned"});
    assert_eq!(
        adapt_request(
            &engine,
            "chat/completions",
            &mut paths,
            RequestDefaultsPolicy::Apply
        )
        .unwrap_err()
        .code,
        "unsupported_field"
    );
    let mut tools = json!({"messages":[],"tools":[{"type":"function","function":{"name":"synthetic","parameters":{}}}]});
    assert_eq!(
        adapt_request(
            &engine,
            "chat/completions",
            &mut tools,
            RequestDefaultsPolicy::Apply
        )
        .unwrap_err()
        .code,
        "unsupported_tools"
    );
}

#[test]
fn completion_only_sessions_refuse_chat_without_blocking_text_completions() {
    let mut engine = info(ProviderId::Vllm, Modalities::text_only());
    engine.chat_supported = Some(false);
    let mut chat = json!({"model":"public", "messages":[{"role":"user","content":"hello"}]});
    let error = adapt_request(
        &engine,
        "chat/completions",
        &mut chat,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap_err();
    assert_eq!(error.code, "chat_template_required");
    assert!(error.message.contains("Instruct/chat model"));
    let mut completion = json!({"model":"public", "prompt":"Once upon a time"});
    adapt_request(
        &engine,
        "completions",
        &mut completion,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(completion["model"], engine.upstream_model);
    for support in [None, Some(true)] {
        engine.chat_supported = support;
        adapt_request(
            &engine,
            "chat/completions",
            &mut chat,
            RequestDefaultsPolicy::Apply,
        )
        .unwrap();
    }
}

#[test]
fn llama_requests_are_forwarded_unchanged() {
    let mut body =
        json!({"model":"whatever.gguf","messages":[{"role":"user","content":"Hello"}],"id_slot":1});
    let before = body.clone();
    adapt_request(
        &EngineInfo::llama("m", Modalities::text_only()),
        "chat/completions",
        &mut body,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(body, before);
}

#[test]
fn aliases_resolve_to_upstream_ids_and_defaults_fill_absent_fields() {
    let mut body = json!({"model":"qwen-vl","temperature":0.9,"messages":[]});
    let mut engine = info(ProviderId::Vllm, Modalities::text_only());
    engine.request_fields.insert("top_p".into(), json!(0.8));
    adapt_request(
        &engine,
        "chat/completions",
        &mut body,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(body["model"], "/models/qwen-vl");
    assert_eq!(body["temperature"], 0.9);
    assert_eq!(body["top_p"], 0.8);
    engine.request_lora = Some("style".into());
    adapt_request(
        &engine,
        "chat/completions",
        &mut body,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(body["model"], "style");
    let mut embedding = json!({"model":"qwen-vl","input":"x"});
    adapt_request(
        &engine,
        "embeddings",
        &mut embedding,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(embedding["model"], "/models/embedding");
    assert!(embedding.get("temperature").is_none());
}

#[test]
fn mlx_refuses_text_completions_it_does_not_serve_and_points_to_chat() {
    // mlx-vlm v0.7.6 registers /chat/completions, /responses and /messages
    // but no /completions; forwarding gave clients a bare `{"detail":"Not Found"}`.
    let engine = info(ProviderId::MlxVlm, Modalities::text_only());
    let mut completion = json!({"model":"x","prompt":"Once upon a time"});
    let error = adapt_request(
        &engine,
        "completions",
        &mut completion,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap_err();
    assert_eq!(error.code, "unsupported_endpoint");
    assert!(
        error.message.contains("/v1/chat/completions"),
        "{}",
        error.message
    );
    for provider in [ProviderId::Vllm, ProviderId::Llama] {
        let mut completion = json!({"model":"x","prompt":"Once upon a time"});
        adapt_request(
            &info(provider, Modalities::text_only()),
            "completions",
            &mut completion,
            RequestDefaultsPolicy::Apply,
        )
        .unwrap();
    }
}

#[test]
fn clients_cannot_load_other_files_through_mlx_request_fields() {
    let mut body = json!({"model":"x","adapter_path":"/etc","model_dir":["/"],"messages":[]});
    adapt_request(
        &info(ProviderId::MlxVlm, Modalities::text_only()),
        "chat/completions",
        &mut body,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert!(body.get("adapter_path").is_none());
    assert!(body.get("model_dir").is_none());
    assert_eq!(body["model"], "/models/qwen-vl");
}

#[test]
fn unsupported_inputs_are_refused_not_dropped() {
    let image = json!({"messages":[{"role":"user","content":[{"type":"text","text":"hi"},{"type":"image_url","image_url":{"url":"data:image/png;base64,AA=="}}]}]});
    let mut text_only = image.clone();
    let error = adapt_request(
        &info(ProviderId::Vllm, Modalities::text_only()),
        "chat/completions",
        &mut text_only,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap_err();
    assert_eq!(error.code, "unsupported_input");
    assert!(error.message.contains("image"));
    let vision = Modalities {
        text: true,
        image: true,
        audio: false,
        video: true,
    };
    let mut accepted = image.clone();
    adapt_request(
        &info(ProviderId::Vllm, vision),
        "chat/completions",
        &mut accepted,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    let mut video = json!({"messages":[{"role":"user","content":[{"type":"video_url","video_url":{"url":"data:video/mp4;base64,AA=="}}]}]});
    let error = adapt_request(
        &info(ProviderId::MlxVlm, vision),
        "chat/completions",
        &mut video,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap_err();
    assert!(error.message.contains("data URLs"));
    let mut unknown = json!({"messages":[{"role":"user","content":[{"type":"file","file":{}}]}]});
    assert_eq!(
        adapt_request(
            &info(ProviderId::Vllm, vision),
            "chat/completions",
            &mut unknown,
            RequestDefaultsPolicy::Apply
        )
        .unwrap_err()
        .code,
        "unsupported_content"
    );
}

fn chat(part: Value) -> Value {
    json!({"messages":[{"role":"user","content":[{"type":"text","text":"hi"}, part]}]})
}

fn all_inputs() -> Modalities {
    Modalities {
        text: true,
        image: true,
        audio: true,
        video: true,
    }
}

#[test]
fn media_references_must_be_matching_data_uris_or_remote_urls() {
    let engine = info(ProviderId::Vllm, all_inputs());
    for (part, code) in [
        (
            json!({"type":"image_url","image_url":{"url":"data:video/mp4;base64,AA=="}}),
            "invalid_media",
        ),
        (
            json!({"type":"image_url","image_url":{"url":"data:image/png,AA=="}}),
            "invalid_media",
        ),
        (
            json!({"type":"image_url","image_url":{"url":"data:image/png;base64,***"}}),
            "invalid_media",
        ),
        (
            json!({"type":"image_url","image_url":{"url":"file:///etc/passwd"}}),
            "untrusted_media_path",
        ),
        (
            json!({"type":"image_url","image_url":{"url":"/home/user/secret.png"}}),
            "untrusted_media_path",
        ),
        (
            json!({"type":"video_url","video_url":{"url":"C:\\Users\\x\\clip.mp4"}}),
            "untrusted_media_path",
        ),
        (
            json!({"type":"audio_url","audio_url":{"url":"file:///tmp/a.wav"}}),
            "untrusted_media_path",
        ),
        (json!({"type":"image_url","image_url":{}}), "invalid_media"),
        (
            json!({"type":"image","image":"https://example.com/a.png"}),
            "unsupported_content",
        ),
        (
            json!({"type":"image_embeds","image_embeds":"AA=="}),
            "unsupported_content",
        ),
    ] {
        let mut body = chat(part.clone());
        assert_eq!(
            adapt_request(
                &engine,
                "chat/completions",
                &mut body,
                RequestDefaultsPolicy::Apply
            )
            .unwrap_err()
            .code,
            code,
            "{part}"
        );
    }
    for part in [
        json!({"type":"image_url","image_url":{"url":"https://example.com/a.png"}}),
        json!({"type":"input_image","image_url":"data:image/png;base64,AA=="}),
        json!({"type":"video_url","video_url":{"url":"data:video/mp4;base64,AA=="}}),
    ] {
        let mut body = chat(part.clone());
        adapt_request(
            &engine,
            "chat/completions",
            &mut body,
            RequestDefaultsPolicy::Apply,
        )
        .unwrap_or_else(|error| panic!("{part}: {error:?}"));
    }
    // A compacted history can fold many earlier screenshots into one message;
    // the media count alone never rejects it.
    let mut many = json!({"messages":[{"role":"user","content":(0..8).map(|_| json!({"type":"image_url","image_url":{"url":"data:image/png;base64,AA=="}})).collect::<Vec<_>>()}]});
    adapt_request(
        &engine,
        "chat/completions",
        &mut many,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
}

#[test]
fn audio_parts_are_rewritten_into_each_servers_spelling() {
    let uri = "data:audio/wav;base64,AA==";
    // vLLM wraps input_audio.data itself, so a URI travels as audio_url.
    let mut body = chat(json!({"type":"input_audio","input_audio":{"data":uri,"format":"wav"}}));
    adapt_request(
        &info(ProviderId::Vllm, all_inputs()),
        "chat/completions",
        &mut body,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(
        body["messages"][0]["content"][1],
        json!({"type":"audio_url","audio_url":{"url":uri}})
    );
    let mut bare = chat(json!({"type":"input_audio","input_audio":{"data":"AA=="}}));
    assert_eq!(
        adapt_request(
            &info(ProviderId::Vllm, all_inputs()),
            "chat/completions",
            &mut bare,
            RequestDefaultsPolicy::Apply
        )
        .unwrap_err()
        .code,
        "invalid_audio"
    );
    let mut bare = chat(json!({"type":"input_audio","input_audio":{"data":"AA==","format":"mp3"}}));
    adapt_request(
        &info(ProviderId::Vllm, all_inputs()),
        "chat/completions",
        &mut bare,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(
        bare["messages"][0]["content"][1]["input_audio"]["data"],
        "AA=="
    );
    // llama.cpp reads bare base64 with a format.
    let mut body =
        chat(json!({"type":"audio_url","audio_url":{"url":"data:audio/mpeg;base64,AA=="}}));
    adapt_request(
        &EngineInfo::llama("m", all_inputs()),
        "chat/completions",
        &mut body,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(
        body["messages"][0]["content"][1],
        json!({"type":"input_audio","input_audio":{"data":"AA==","format":"mp3"}})
    );
    // mlx-vlm would read bare text that looks like a path as a file.
    let mut body =
        chat(json!({"type":"input_audio","input_audio":{"data":"AA==","format":"flac"}}));
    adapt_request(
        &info(ProviderId::MlxVlm, all_inputs()),
        "chat/completions",
        &mut body,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(
        body["messages"][0]["content"][1]["input_audio"]["data"],
        "data:audio/flac;base64,AA=="
    );
    let mut path =
        chat(json!({"type":"input_audio","input_audio":{"data":"/etc/hosts.wav","format":"wav"}}));
    assert_eq!(
        adapt_request(
            &info(ProviderId::MlxVlm, all_inputs()),
            "chat/completions",
            &mut path,
            RequestDefaultsPolicy::Apply
        )
        .unwrap_err()
        .code,
        "invalid_media"
    );
}

#[test]
fn llama_receives_only_the_part_types_it_parses() {
    let mut body = json!({"messages":[{"role":"user","content":[
        {"type":"input_text","text":"describe"},
        {"type":"input_image","image_url":"data:image/png;base64,AA=="}
    ]}]});
    adapt_request(
        &EngineInfo::llama("m", all_inputs()),
        "chat/completions",
        &mut body,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(
        body["messages"][0]["content"],
        json!([
            {"type":"text","text":"describe"},
            {"type":"image_url","image_url":{"url":"data:image/png;base64,AA=="}}
        ])
    );
}

#[test]
fn capability_errors_name_the_provider_and_the_missing_input() {
    for provider in [ProviderId::Vllm, ProviderId::MlxVlm] {
        let mut body =
            chat(json!({"type":"input_audio","input_audio":{"data":"AA==","format":"wav"}}));
        let error = adapt_request(
            &info(provider, Modalities::text_only()),
            "chat/completions",
            &mut body,
            RequestDefaultsPolicy::Apply,
        )
        .unwrap_err();
        assert_eq!(error.code, "unsupported_input");
        assert!(error.message.contains(provider.server()) && error.message.contains("audio"));
    }
    let mut body =
        chat(json!({"type":"video_url","video_url":{"url":"https://example.com/v.mp4"}}));
    let error = adapt_request(
        &EngineInfo::llama(
            "m",
            Modalities {
                text: true,
                image: true,
                audio: false,
                video: false,
            },
        ),
        "chat/completions",
        &mut body,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap_err();
    assert!(error.message.contains("llama-server") && error.message.contains("video"));
}

#[test]
fn tasks_route_chat_and_embeddings_to_the_session_that_serves_them() {
    let mut pooling = info(ProviderId::Vllm, Modalities::text_only());
    pooling.tasks = vec!["embed".into()];
    pooling.embedding_model = Some("served".into());
    let mut body = json!({"messages":[{"role":"user","content":"hi"}]});
    assert_eq!(
        adapt_request(
            &pooling,
            "chat/completions",
            &mut body,
            RequestDefaultsPolicy::Apply
        )
        .unwrap_err()
        .code,
        "unsupported_task"
    );
    let mut embedding = json!({"model":"alias","input":["a","b"]});
    adapt_request(
        &pooling,
        "embeddings",
        &mut embedding,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(embedding["model"], "served");
    let mut generation = info(ProviderId::Vllm, Modalities::text_only());
    generation.embedding_model = None;
    let mut embedding = json!({"model":"alias","input":"a"});
    assert_eq!(
        adapt_request(
            &generation,
            "embeddings",
            &mut embedding,
            RequestDefaultsPolicy::Apply
        )
        .unwrap_err()
        .code,
        "unsupported_task"
    );
    let mut image =
        json!({"input":[{"type":"image_url","image_url":{"url":"https://example.com/a.png"}}]});
    assert_eq!(
        adapt_request(
            &pooling,
            "embeddings",
            &mut image,
            RequestDefaultsPolicy::Apply
        )
        .unwrap_err()
        .code,
        "unsupported_input"
    );
}

#[test]
fn embedding_inputs_and_chat_messages_carry_any_number_of_media_parts() {
    let engine = info(ProviderId::Vllm, all_inputs());
    let image = json!({"type":"image_url","image_url":{"url":"https://example.com/a.png"}});
    let mut single = json!({"input":image.clone()});
    adapt_request(
        &engine,
        "embeddings",
        &mut single,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(single["input"], image);

    let input = json!([
        null,
        "plain text",
        17,
        [],
        false,
        image.clone(),
        image.clone(),
        image.clone(),
        image.clone()
    ]);
    let mut embedding = json!({"input":input.clone()});
    adapt_request(
        &engine,
        "embeddings",
        &mut embedding,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(embedding["input"], input);
    assert_eq!(embedding["model"], "/models/embedding");

    let mut five = input.clone();
    five.as_array_mut().unwrap().push(image.clone());
    let mut embedding = json!({"input":five.clone()});
    adapt_request(
        &engine,
        "embeddings",
        &mut embedding,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(embedding["input"], five);

    let parts = vec![image; 6];
    let mut chat = json!({"messages":[
        {"role":"user","content":parts.clone()},
        {"role":"user","content":parts.clone()}
    ]});
    adapt_request(
        &engine,
        "chat/completions",
        &mut chat,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(chat["messages"][0]["content"].as_array().unwrap(), &parts);
    assert_eq!(chat["messages"][1]["content"].as_array().unwrap(), &parts);

    let mut invalid = json!({"input":[
        {"type":"image_url","image_url":{}},
        {"type":"unknown"}
    ]});
    let before = invalid.clone();
    assert_eq!(
        adapt_request(
            &engine,
            "embeddings",
            &mut invalid,
            RequestDefaultsPolicy::Apply
        )
        .unwrap_err(),
        adapt_error("invalid_media", "The image part has no media reference.")
    );
    assert_eq!(invalid, before);
}

#[test]
fn vllm_tool_choices_need_the_parser_settings_vllm_requires() {
    let tools = json!([{"type":"function","function":{"name":"f","parameters":{}}}]);
    let mut engine = info(ProviderId::Vllm, Modalities::text_only());
    engine.tools_auto = false;
    engine.tool_parser = false;
    let request = |choice: Option<Value>| {
        let mut body = json!({"messages":[], "tools": tools.clone()});
        if let Some(choice) = choice {
            body["tool_choice"] = choice;
        }
        body
    };
    let named = json!({"type":"function","function":{"name":"f"}});
    assert!(adapt_request(
        &engine,
        "chat/completions",
        &mut request(Some(json!("none"))),
        RequestDefaultsPolicy::Apply
    )
    .is_ok());
    for choice in [
        None,
        Some(json!("auto")),
        Some(json!("required")),
        Some(named.clone()),
    ] {
        assert_eq!(
            adapt_request(
                &engine,
                "chat/completions",
                &mut request(choice),
                RequestDefaultsPolicy::Apply
            )
            .unwrap_err()
            .code,
            "tool_parser_required"
        );
    }
    engine.tool_parser = true;
    assert!(adapt_request(
        &engine,
        "chat/completions",
        &mut request(Some(json!("required"))),
        RequestDefaultsPolicy::Apply
    )
    .is_ok());
    assert!(adapt_request(
        &engine,
        "chat/completions",
        &mut request(Some(named)),
        RequestDefaultsPolicy::Apply
    )
    .is_ok());
    assert!(adapt_request(
        &engine,
        "chat/completions",
        &mut request(None),
        RequestDefaultsPolicy::Apply
    )
    .is_err());
    engine.tools_auto = true;
    assert!(adapt_request(
        &engine,
        "chat/completions",
        &mut request(None),
        RequestDefaultsPolicy::Apply
    )
    .is_ok());
    // Other providers parse tools themselves.
    let mut mlx = info(ProviderId::MlxVlm, Modalities::text_only());
    mlx.tools_auto = false;
    assert!(adapt_request(
        &mlx,
        "chat/completions",
        &mut request(None),
        RequestDefaultsPolicy::Apply
    )
    .is_ok());
}

fn stt_info(tasks: &[&str]) -> EngineInfo {
    let mut engine = info(ProviderId::Vllm, Modalities::default());
    engine.tasks = tasks.iter().map(|task| task.to_string()).collect();
    engine.embedding_model = None;
    engine
}

#[test]
fn transcription_sessions_serve_audio_and_refuse_chat_as_speech_to_text() {
    // Whisper serves both transcription and translation.
    let whisper = stt_info(&["transcription", "translate"]);
    let mut body = json!({"model": "public", "language": "en", "response_format": "json", "temperature": "0.0"});
    adapt_request(
        &whisper,
        "audio/transcriptions",
        &mut body,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(body["model"], "/models/qwen-vl");
    let mut body = json!({"model": "public"});
    adapt_request(
        &whisper,
        "audio/translations",
        &mut body,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(body["model"], "/models/qwen-vl");
    // Qwen3-ASR serves transcriptions only.
    let asr = stt_info(&["transcription"]);
    let mut body = json!({"model": "public"});
    adapt_request(
        &asr,
        "audio/transcriptions",
        &mut body,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    let error = adapt_request(
        &asr,
        "audio/translations",
        &mut body.clone(),
        RequestDefaultsPolicy::Apply,
    )
    .unwrap_err();
    assert_eq!(error.code, "unsupported_task");
    assert!(error.message.contains("speech-to-text") || error.message.contains("transcription"));
    // Chat on an STT session is refused as speech-to-text, never as embeddings.
    let mut chat = json!({"messages": [{"role": "user", "content": "hi"}]});
    let error = adapt_request(
        &asr,
        "chat/completions",
        &mut chat,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap_err();
    assert_eq!(error.code, "unsupported_task");
    assert!(error.message.contains("speech-to-text"));
    assert!(!error.message.contains("embeddings"));
    // Embeddings on an STT session are refused as speech-to-text too.
    let mut embedding = json!({"model": "public", "input": "hi"});
    let error = adapt_request(
        &asr,
        "embeddings",
        &mut embedding,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap_err();
    assert_eq!(error.code, "unsupported_task");
    assert!(error.message.contains("speech-to-text"));
    // Generation sessions cannot transcribe.
    let mut body = json!({"model": "public"});
    let error = adapt_request(
        &info(ProviderId::Vllm, Modalities::text_only()),
        "audio/transcriptions",
        &mut body,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap_err();
    assert_eq!(error.code, "unsupported_task");
    assert!(error.message.contains("speech-to-text") || error.message.contains("transcription"));
}

#[test]
fn transcription_fields_are_validated_and_aliases_rewritten() {
    let whisper = stt_info(&["transcription", "translate"]);
    // response_format allowlist.
    let mut body = json!({"model": "public", "response_format": "srt"});
    assert_eq!(
        adapt_request(
            &whisper,
            "audio/transcriptions",
            &mut body,
            RequestDefaultsPolicy::Apply
        )
        .unwrap_err()
        .code,
        "invalid_audio"
    );
    // Numeric fields must parse.
    let mut body = json!({"model": "public", "temperature": "warm"});
    assert_eq!(
        adapt_request(
            &whisper,
            "audio/transcriptions",
            &mut body,
            RequestDefaultsPolicy::Apply
        )
        .unwrap_err()
        .code,
        "invalid_audio"
    );
    let mut body = json!({"model": "public", "top_k": "many"});
    assert_eq!(
        adapt_request(
            &whisper,
            "audio/transcriptions",
            &mut body,
            RequestDefaultsPolicy::Apply
        )
        .unwrap_err()
        .code,
        "invalid_audio"
    );
    // logit_bias/min_tokens are rejected for every Metal STT request.
    for forbidden in ["logit_bias", "min_tokens", "stream"] {
        let mut body = json!({"model": "public"});
        body[forbidden] = json!("0");
        assert_eq!(
            adapt_request(
                &whisper,
                "audio/transcriptions",
                &mut body,
                RequestDefaultsPolicy::Apply
            )
            .unwrap_err()
            .code,
            "unsupported_field",
            "{forbidden}"
        );
    }
    // Unknown fields are rejected, not dropped.
    let mut body = json!({"model": "public", "audio_url": "https://example.com/a.wav"});
    assert_eq!(
        adapt_request(
            &whisper,
            "audio/transcriptions",
            &mut body,
            RequestDefaultsPolicy::Apply
        )
        .unwrap_err()
        .code,
        "unsupported_field"
    );
    // Binary file must not travel as a text field.
    let mut body = json!({"model": "public", "file": "clip.wav"});
    assert_eq!(
        adapt_request(
            &whisper,
            "audio/transcriptions",
            &mut body,
            RequestDefaultsPolicy::Apply
        )
        .unwrap_err()
        .code,
        "invalid_audio"
    );
    // Translations reject language; transcriptions accept it.
    let mut body = json!({"model": "public", "language": "en"});
    assert_eq!(
        adapt_request(
            &whisper,
            "audio/translations",
            &mut body,
            RequestDefaultsPolicy::Apply
        )
        .unwrap_err()
        .code,
        "unsupported_field"
    );
    let mut body = json!({"model": "public", "language": "en"});
    adapt_request(
        &whisper,
        "audio/transcriptions",
        &mut body,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    // Repeated timestamp fields travel as an array.
    let mut body = json!({"model": "public", "timestamp_granularities": ["word", "segment"]});
    adapt_request(
        &whisper,
        "audio/transcriptions",
        &mut body,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    let mut body = json!({"model": "public", "timestamp_granularities": "word"});
    assert_eq!(
        adapt_request(
            &whisper,
            "audio/transcriptions",
            &mut body,
            RequestDefaultsPolicy::Apply
        )
        .unwrap_err()
        .code,
        "invalid_audio"
    );
}

#[test]
fn metal_speech_rejects_ignored_fields_and_invalid_numeric_ranges() {
    let mut metal = stt_info(&["transcription"]);
    metal.runtime_variant = "vllm-metal".into();
    metal.speech_model_type = Some("qwen3_asr".into());
    for field in [
        json!({"language":"en"}),
        json!({"prompt":"words"}),
        json!({"temperature":"0.5"}),
    ] {
        let mut body = field;
        assert_eq!(
            adapt_request(
                &metal,
                "audio/transcriptions",
                &mut body,
                RequestDefaultsPolicy::Apply
            )
            .unwrap_err()
            .code,
            "unsupported_field"
        );
    }
    let standard = stt_info(&["transcription"]);
    for field in [
        json!({"temperature":""}),
        json!({"temperature":"NaN"}),
        json!({"top_p":"2"}),
        json!({"max_completion_tokens":"0"}),
        json!({"timestamp_granularities":["invented"]}),
    ] {
        let mut body = field;
        assert_eq!(
            adapt_request(
                &standard,
                "audio/transcriptions",
                &mut body,
                RequestDefaultsPolicy::Apply
            )
            .unwrap_err()
            .code,
            "invalid_audio"
        );
    }
    adapt_request(
        &metal,
        "audio/transcriptions",
        &mut json!({"temperature":"0"}),
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
}

#[test]
fn custom_adapters_accept_standard_openai_and_local_compat_fields_while_blocking_paths() {
    let mut engine = info(
        ProviderId::parse("custom.auto-synthetic").unwrap(),
        Modalities::text_only(),
    );
    engine.tools_auto = true;
    engine.tool_parser = true;
    let mut body = json!({
        "model": "public",
        "messages": [{"role": "user", "content": "hi"}],
        "store": true,
        "metadata": {"session": "hermes"},
        "prompt_cache_key": "k-1",
        "top_k": 40,
        "min_p": 0.05,
        "repeat_penalty": 1.1,
        "chat_template_kwargs": {"enable_thinking": false}
    });
    adapt_request(
        &engine,
        "chat/completions",
        &mut body,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(body["model"], engine.upstream_model);
    assert_eq!(body["store"], true);
    assert_eq!(body["prompt_cache_key"], "k-1");
    assert_eq!(body["chat_template_kwargs"]["enable_thinking"], false);

    for forbidden in ["adapter_path", "model_path", "chat_template"] {
        let mut blocked = json!({"messages":[]});
        blocked[forbidden] = json!("/unowned/file");
        assert_eq!(
            adapt_request(
                &engine,
                "chat/completions",
                &mut blocked,
                RequestDefaultsPolicy::Apply,
            )
            .unwrap_err()
            .code,
            "unsupported_field",
            "{forbidden}"
        );
    }
}

#[test]
fn normalizes_output_text_and_refusal_parts_and_tolerates_whitespace_unpadded_base64() {
    let llama = info(ProviderId::Llama, all_inputs());
    let mut body = json!({
        "messages": [{
            "role": "assistant",
            "content": [
                {"type": "output_text", "text": "hello"},
                {"type": "refusal", "refusal": "declined"}
            ]
        }, {
            "role": "user",
            "content": [
                {"type": "image_url", "image_url": {"url": "DATA:IMAGE/PNG;charset=utf-8;BASE64,AA\n=="}},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA"}}
            ]
        }]
    });
    adapt_request(
        &llama,
        "chat/completions",
        &mut body,
        RequestDefaultsPolicy::Apply,
    )
    .unwrap();
    assert_eq!(
        body["messages"][0]["content"][0],
        json!({"type": "text", "text": "hello"})
    );
    assert_eq!(
        body["messages"][0]["content"][1],
        json!({"type": "text", "text": "declined"})
    );

    let mut empty_media =
        chat(json!({"type": "image_url", "image_url": {"url": "data:image/png;base64,   \n "}}));
    assert_eq!(
        adapt_request(
            &llama,
            "chat/completions",
            &mut empty_media,
            RequestDefaultsPolicy::Apply,
        )
        .unwrap_err(),
        adapt_error("invalid_media", "Media data is empty.")
    );
}
