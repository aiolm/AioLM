use super::*;

#[test]
fn responses_stream_tool_indices_follow_reasoning_and_text_items() {
    let mut state = ResponseStreamState::default();
    let events = state.apply(&json!({"choices":[{"delta":{
        "reasoning":"think","content":"Checking","tool_calls":[
            {"index":7,"id":"call_a","function":{"name":"lookup","arguments":"{}"}}
        ]
    }}]}));
    assert_eq!(events[0]["item"]["type"], "reasoning");
    assert_eq!(events[2]["item"]["type"], "message");
    assert_eq!(events[4]["item"]["type"], "function_call");
    assert_eq!(events[4]["output_index"], 2);
    assert_eq!(events[5]["output_index"], 2);
    let done = state.finish();
    assert_eq!(done[2]["type"], "response.function_call_arguments.done");
    assert_eq!(done[2]["item_id"], events[4]["item"]["id"]);
    assert_eq!(state.output[0]["summary"][0]["text"], "think");
    assert_eq!(state.output[1]["content"][0]["text"], "Checking");
    let completed = response_value(
        "resp_mixed",
        "m",
        &state.text,
        state.output.clone(),
        json!({}),
        "completed",
    );
    assert_eq!(completed["output"][2], done[3]["item"]);
}

#[test]
fn non_stream_responses_history_keeps_assistant_tool_calls_for_follow_up() {
    let upstream = json!({"choices":[{"message":{"role":"assistant","content":null,"tool_calls":[
        {"id":"call_a","type":"function","function":{"name":"lookup","arguments":"{}"}}
    ]}}]});
    let history = HistoryNode::append(None, Vec::new(), openai_assistant_message(&upstream));
    let mut messages = history.flatten();
    messages.extend(
        responses_input_to_openai(&json!({
            "previous_response_id":"resp_parent",
            "input":[{"type":"function_call_output","call_id":"call_a","output":"found"}]
        }))
        .unwrap(),
    );
    let request = responses_to_openai(&json!({}), messages).unwrap();
    assert_eq!(request["messages"][0]["tool_calls"][0]["id"], "call_a");
    assert_eq!(
        request["messages"][1],
        json!({"role":"tool","tool_call_id":"call_a","content":"found"})
    );
}

#[test]
fn anthropic_stream_serializes_text_and_interleaved_tool_argument_fragments() {
    let mut state = OpenAiStream::default();
    let mut events = state.apply(&json!({"choices":[{"delta":{"content":"Checking"}}]}));
    events.extend(state.apply(&json!({"choices":[{"delta":{"tool_calls":[
        {"index":0,"id":"call_a","function":{"name":"lookup","arguments":"{\"q\":"}},
        {"index":1,"id":"call_b","function":{"name":"next","arguments":"{"}}
    ]}}]})));
    events.extend(state.apply(&json!({"choices":[{"delta":{"tool_calls":[
        {"index":1,"id":"","function":{"name":"","arguments":"}"}},
        {"index":0,"id":"","function":{"name":null,"arguments":"1}"}}
    ]},"finish_reason":"tool_calls"}]})));
    events.extend(
        state.apply(&json!({"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4}})),
    );
    events.extend(state.finish());
    assert_eq!(
        events,
        vec![
            json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Checking"}}),
            json!({"type":"content_block_stop","index":0}),
            json!({"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"call_a","name":"lookup","input":{}}}),
            json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"q\":"}}),
            json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"1}"}}),
            json!({"type":"content_block_stop","index":1}),
            json!({"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"call_b","name":"next","input":{}}}),
            json!({"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{"}}),
            json!({"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"}"}}),
            json!({"type":"content_block_stop","index":2}),
            json!({"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"input_tokens":3,"output_tokens":4}}),
            json!({"type":"message_stop"}),
        ]
    );
}

#[test]
fn anthropic_stream_closes_thinking_before_text_and_preserves_missing_usage_error() {
    let mut state = OpenAiStream::default();
    let mut events =
        state.apply(&json!({"choices":[{"delta":{"reasoning":"think","content":"answer"}}]}));
    events.extend(state.finish());
    assert_eq!(
        events
            .iter()
            .map(|event| event["type"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec![
            "content_block_start",
            "content_block_delta",
            "content_block_stop",
            "content_block_start",
            "content_block_delta",
            "content_block_stop",
            "error",
        ]
    );
    assert_eq!(events[3]["index"], 1);
    let mut state = OpenAiStream::default();
    state.apply(&json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"lookup","arguments":"{}"}}]}}]}));
    let events = state.finish();
    assert!(events[0]["content_block"]["id"]
        .as_str()
        .unwrap()
        .starts_with("call_"));
    let non_stream = openai_to_anthropic(
        &json!({"choices":[{"message":{"tool_calls":[{"function":{"name":"lookup","arguments":"{}"}}]}}]}),
    );
    assert!(non_stream["content"][0]["id"]
        .as_str()
        .unwrap()
        .starts_with("call_"));
}

#[test]
fn responses_outputs_include_function_calls_without_empty_assistant_messages() {
    let upstream = json!({"choices":[{"message":{"role":"assistant","content":null,"tool_calls":[
        {"id":"call_a","type":"function","function":{"name":"lookup","arguments":"{\"q\":1}"}},
        {"id":"call_b","type":"function","function":{"name":"next","arguments":"{}"}}
    ]}}]});
    let response = openai_to_responses(&upstream, &json!({"model":"m"}), "resp_test");
    let items = response["output"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert!(items[0]["id"].as_str().unwrap().starts_with("fc_"));
    assert_eq!(items[0]["type"], "function_call");
    assert_eq!(items[0]["call_id"], "call_a");
    assert_eq!(items[0]["name"], "lookup");
    assert_eq!(items[0]["arguments"], "{\"q\":1}");
    assert_eq!(items[0]["status"], "completed");
    assert_eq!(items[1]["call_id"], "call_b");
    let mut with_text = upstream;
    with_text["choices"][0]["message"]["content"] = json!("Checking");
    let response = openai_to_responses(&with_text, &json!({}), "resp_text");
    assert_eq!(response["output"][0]["type"], "message");
    assert_eq!(response["output"][1]["type"], "function_call");
}

#[test]
fn responses_stream_tracks_parallel_tools_with_stable_items_and_history() {
    let mut state = ResponseStreamState::default();
    let mut events = state.apply(&json!({"choices":[{"delta":{"tool_calls":[
        {"index":0,"id":"call_a","function":{"name":"lookup","arguments":"{\"q\":"}},
        {"index":1,"id":"call_b","function":{"name":"next","arguments":"{"}}
    ]}}]}));
    events.extend(state.apply(&json!({"choices":[{"delta":{"tool_calls":[
        {"index":1,"id":"","function":{"name":"","arguments":"}"}},
        {"index":0,"id":"","function":{"name":null,"arguments":"1}"}}
    ]}}]})));
    events.extend(state.finish());
    assert_eq!(
        events
            .iter()
            .map(|event| event["type"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec![
            "response.output_item.added",
            "response.function_call_arguments.delta",
            "response.output_item.added",
            "response.function_call_arguments.delta",
            "response.function_call_arguments.delta",
            "response.function_call_arguments.delta",
            "response.function_call_arguments.done",
            "response.output_item.done",
            "response.function_call_arguments.done",
            "response.output_item.done",
        ]
    );
    for (sequence, event) in events.iter().enumerate() {
        assert_eq!(event["sequence_number"], sequence + 1);
    }
    assert_eq!(events[0]["output_index"], 0);
    assert_eq!(events[2]["output_index"], 1);
    assert_eq!(events[1]["item_id"], events[0]["item"]["id"]);
    assert_eq!(events[4]["item_id"], events[2]["item"]["id"]);
    assert_eq!(events[6]["arguments"], "{\"q\":1}");
    assert_eq!(events[8]["arguments"], "{}");
    let completed = response_value(
        "resp_tool",
        "m",
        &state.text,
        state.output.clone(),
        json!({}),
        "completed",
    );
    assert_eq!(completed["output"][0], events[7]["item"]);
    assert_eq!(completed["output"][1], events[9]["item"]);
    let parent = HistoryNode::append(
        None,
        vec![json!({"role":"user","content":"check"})],
        state.assistant_message(),
    );
    let mut next = parent.flatten();
    next.extend(
        responses_input_to_openai(&json!({
            "previous_response_id":"resp_tool",
            "input":[
                {"type":"function_call_output","call_id":"call_a","output":"one"},
                {"type":"function_call_output","call_id":"call_b","output":"two"}
            ]
        }))
        .unwrap(),
    );
    assert_eq!(
        next[1]["tool_calls"],
        json!([
            {"id":"call_a","type":"function","function":{"name":"lookup","arguments":"{\"q\":1}"}},
            {"id":"call_b","type":"function","function":{"name":"next","arguments":"{}"}}
        ])
    );
    assert_eq!(
        next[2],
        json!({"role":"tool","tool_call_id":"call_a","content":"one"})
    );
    assert_eq!(
        next[3],
        json!({"role":"tool","tool_call_id":"call_b","content":"two"})
    );
}

#[test]
fn sse_lines_preserve_utf8_at_every_network_split_and_unterminated_tail() {
    let wire = "data: {\"choices\":[{\"delta\":{\"content\":\"한글🙂\"}}]}\r\n";
    for split in 0..=wire.len() {
        let mut pending = Vec::new();
        let mut parsed = Vec::new();
        let mut cursor = 0;
        let mut scan_from = 0;
        for chunk in [&wire.as_bytes()[..split], &wire.as_bytes()[split..]] {
            pending.extend_from_slice(chunk);
            while let Some(line) = take_sse_line(&pending, &mut cursor, &mut scan_from) {
                parsed.push(parse_sse_value(line).unwrap());
            }
            pending.drain(..cursor);
            scan_from = scan_from.saturating_sub(cursor);
            cursor = 0;
        }
        assert!(pending.is_empty());
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0]["choices"][0]["delta"]["content"], "한글🙂");
        let mut anthropic = OpenAiStream::default();
        let anthropic_events = anthropic.apply(&parsed[0]);
        assert_eq!(anthropic_events[1]["delta"]["text"], "한글🙂");
        let mut responses = ResponseStreamState::default();
        let response_events = responses.apply(&parsed[0]);
        assert_eq!(response_events[1]["delta"], "한글🙂");
        assert_eq!(
            parse_sse_value(wire.trim_end().as_bytes()).unwrap(),
            parsed[0]
        );
    }
}

#[test]
fn responses_function_tools_and_choices_use_chat_completion_shapes() {
    let request = json!({
        "tools":[{"type":"function","name":"lookup","description":"Find a value",
            "parameters":{"type":"object"},"strict":true}],
        "tool_choice":{"type":"function","name":"lookup"}
    });
    let converted = responses_to_openai(&request, Vec::new()).unwrap();
    assert_eq!(
        converted["tools"],
        json!([{"type":"function","function":{
            "name":"lookup","description":"Find a value","parameters":{"type":"object"},"strict":true
        }}])
    );
    assert_eq!(
        converted["tool_choice"],
        json!({"type":"function","function":{"name":"lookup"}})
    );
    for choice in ["auto", "none", "required"] {
        assert_eq!(
            responses_to_openai(&json!({"tool_choice":choice}), Vec::new()).unwrap()["tool_choice"],
            choice
        );
    }
    for request in [
        json!({"tools":[{"type":"web_search"}]}),
        json!({"tool_choice":{"type":"web_search"}}),
    ] {
        assert!(responses_to_openai(&request, Vec::new())
            .unwrap_err()
            .contains("web_search"));
    }
}

#[test]
fn responses_function_items_merge_assistant_calls_and_preserve_tool_results() {
    let messages = responses_input_to_openai(&json!({"input":[
        {"role":"assistant","content":[{"type":"output_text","text":"Checking"}]},
        {"type":"function_call","call_id":"call_a","name":"lookup","arguments":"{\"q\":1}"},
        {"type":"function_call","call_id":"call_b","name":"lookup","arguments":"{\"q\":2}"},
        {"type":"function_call_output","call_id":"call_a","output":"one"},
        {"type":"function_call_output","call_id":"call_b","output":[{"type":"input_text","text":"two"}]},
        {"type":"function_call","call_id":"call_c","name":"done","arguments":"{}"}
    ]})).unwrap();
    assert_eq!(
        messages,
        vec![
            json!({"role":"assistant","content":"Checking","tool_calls":[
                {"id":"call_a","type":"function","function":{"name":"lookup","arguments":"{\"q\":1}"}},
                {"id":"call_b","type":"function","function":{"name":"lookup","arguments":"{\"q\":2}"}}
            ]}),
            json!({"role":"tool","tool_call_id":"call_a","content":"one"}),
            json!({"role":"tool","tool_call_id":"call_b","content":"two"}),
            json!({"role":"assistant","content":null,"tool_calls":[
                {"id":"call_c","type":"function","function":{"name":"done","arguments":"{}"}}
            ]}),
        ]
    );
}

#[test]
fn streamed_tool_calls_generate_and_retain_ids_for_empty_upstream_ids() {
    let first = json!({"choices":[{"delta":{"tool_calls":[
        {"index":0,"id":"","function":{"name":"lookup","arguments":"{"}}
    ]}}]});
    let continuation = json!({"choices":[{"delta":{"tool_calls":[
        {"index":0,"id":null,"function":{"name":null,"arguments":"}"}}
    ]}}]});
    let mut anthropic = OpenAiStream::default();
    let _ = anthropic.apply(&first);
    let _ = anthropic.apply(&continuation);
    let events = anthropic.finish();
    let block = &events[0]["content_block"];
    assert!(!block["id"].as_str().unwrap().is_empty());
    assert_eq!(block["name"], "lookup");

    let mut responses = ResponseStreamState::default();
    let events = responses.apply(&first);
    let announced_id = events[0]["item"]["call_id"].as_str().unwrap();
    assert!(!announced_id.is_empty());
    let _ = responses.apply(&continuation);
    let _ = responses.finish();
    let assistant = responses.assistant_message();
    assert_eq!(assistant["tool_calls"][0]["id"], announced_id);
    assert_eq!(assistant["tool_calls"][0]["function"]["name"], "lookup");
    assert_eq!(assistant["tool_calls"][0]["function"]["arguments"], "{}");
}

#[test]
fn responses_reasoning_and_function_output_round_trip_as_assistant_turns() {
    for streamed in [false, true] {
        for text in ["", "Checking"] {
            let upstream = json!({"choices":[{"message":{
                "role":"assistant","content":text,"reasoning_content":"Need lookup",
                "tool_calls":[{"id":"call_a","type":"function","function":{"name":"lookup","arguments":"{}"}}]
            }}]});
            let output = if streamed {
                let mut state = ResponseStreamState::default();
                let _ =
                    state.apply(&json!({"choices":[{"delta":upstream["choices"][0]["message"]}]}));
                let _ = state.finish();
                Value::Array(state.output)
            } else {
                let mut response = openai_to_responses(&upstream, &json!({}), "resp_round_trip");
                response["output"].take()
            };
            let Value::Array(output) = output else {
                panic!("response output must be an array")
            };
            let mut input = vec![json!({"role":"user","content":"Find it"})];
            input.extend(output);
            input.push(json!({"type":"function_call_output","call_id":"call_a","output":"found"}));
            let messages = responses_input_to_openai(&json!({"input":input})).unwrap();
            let content = if text.is_empty() {
                Value::Null
            } else {
                json!(text)
            };
            assert_eq!(
                messages,
                vec![
                    json!({"role":"user","content":"Find it"}),
                    json!({"role":"assistant","content":content,"reasoning_content":"Need lookup",
                    "tool_calls":[{"id":"call_a","type":"function","function":{"name":"lookup","arguments":"{}"}}]}),
                    json!({"role":"tool","tool_call_id":"call_a","content":"found"}),
                ],
                "streamed={streamed}, text={text:?}"
            );
        }
    }
}

#[test]
fn history_nodes_flatten_in_order_and_share_branch_ancestors() {
    let root = HistoryNode::append(
        None,
        vec![json!({"role":"user","content":"one"})],
        json!({"role":"assistant","content":"one answer"}),
    );
    let left = HistoryNode::append(
        Some(Arc::clone(&root)),
        vec![json!({"role":"user","content":"left"})],
        json!({"role":"assistant","content":"left answer"}),
    );
    let right = HistoryNode::append(
        Some(Arc::clone(&root)),
        vec![json!({"role":"user","content":"right"})],
        json!({"role":"assistant","content":"right answer"}),
    );

    assert_eq!(Arc::strong_count(&root), 3);
    assert_eq!(
        left.flatten(),
        vec![
            json!({"role":"user","content":"one"}),
            json!({"role":"assistant","content":"one answer"}),
            json!({"role":"user","content":"left"}),
            json!({"role":"assistant","content":"left answer"}),
        ]
    );
    assert_eq!(
        right.flatten(),
        vec![
            json!({"role":"user","content":"one"}),
            json!({"role":"assistant","content":"one answer"}),
            json!({"role":"user","content":"right"}),
            json!({"role":"assistant","content":"right answer"}),
        ]
    );
    drop(right);
    assert_eq!(Arc::strong_count(&root), 2);
    drop(left);
    assert_eq!(Arc::strong_count(&root), 1);
}

#[test]
fn dropping_a_deep_history_chain_does_not_recurse_through_parents() {
    let mut history = None;
    for index in 0..(MAX_RESPONSES * 64) {
        history = Some(HistoryNode::append(
            history,
            vec![json!({"role":"user","content":index})],
            json!({"role":"assistant","content":index}),
        ));
    }
    let history = history.unwrap();
    assert_eq!(history.flatten().len(), MAX_RESPONSES * 64 * 2);
    drop(history);
}

#[test]
fn a_descendant_keeps_history_after_its_parent_entry_is_removed() {
    let parent = HistoryNode::append(
        None,
        vec![json!({"role":"user","content":"parent"})],
        json!({"role":"assistant","content":"answer"}),
    );
    let descendant = HistoryNode::append(
        Some(Arc::clone(&parent)),
        vec![json!({"role":"user","content":"next"})],
        json!({"role":"assistant","content":"next answer"}),
    );
    drop(parent);
    assert_eq!(
        descendant.flatten(),
        vec![
            json!({"role":"user","content":"parent"}),
            json!({"role":"assistant","content":"answer"}),
            json!({"role":"user","content":"next"}),
            json!({"role":"assistant","content":"next answer"}),
        ]
    );
}

#[test]
fn concurrent_deep_branch_owner_drops_are_bounded() {
    const DEPTH: usize = MAX_RESPONSES * 4;
    let mut shared = None;
    for index in 0..DEPTH {
        shared = Some(HistoryNode::append(
            shared,
            vec![json!({"role":"user","content":index})],
            json!({"role":"assistant","content":index}),
        ));
    }
    let shared = shared.unwrap();
    let branches = (0..3)
        .map(|index| {
            HistoryNode::append(
                Some(Arc::clone(&shared)),
                vec![json!({"role":"user","content":format!("branch-{index}")})],
                json!({"role":"assistant","content":format!("answer-{index}")}),
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(Arc::strong_count(&shared), 4);

    let barrier = Arc::new(std::sync::Barrier::new(branches.len() + 1));
    let owners = branches
        .into_iter()
        .map(|branch| {
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                barrier.wait();
                drop(branch);
            })
        })
        .collect::<Vec<_>>();
    barrier.wait();
    drop(shared);
    for owner in owners {
        owner.join().unwrap();
    }
}

#[tokio::test]
async fn active_stream_can_outlive_the_idle_read_timeout() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request(&mut socket).await.unwrap();
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        for _ in 0..8 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            socket.write_all(b"x").await.unwrap();
        }
    });
    let client = build_upstream_client(Duration::from_millis(500));
    let received = tokio::time::timeout(Duration::from_secs(5), async {
        client
            .get(format!("http://{address}/stream"))
            .header(reqwest::header::CONTENT_LENGTH, "0")
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap()
    })
    .await
    .unwrap();
    assert_eq!(&received[..], b"xxxxxxxx");
    server.await.unwrap();
}

#[test]
fn translates_anthropic_text_and_tools_to_openai() {
    let request = json!({"model":"m","max_tokens":32,"messages":[{"role":"user","content":[{"type":"text","text":"hello"}]}],"tools":[{"name":"search","input_schema":{"type":"object"}}]});
    let output = anthropic_to_openai(&request).unwrap();
    assert_eq!(output["messages"][0]["content"], "hello");
    assert_eq!(output["tools"][0]["function"]["name"], "search");
}

#[test]
fn anthropic_image_and_text_blocks_keep_their_order() {
    // Vision models read parts in sequence: SmolVLM on mlx-vlm answered an
    // image-then-question message correctly but returned "1" once the adapter
    // moved the question ahead of the image.
    let image = json!({"type":"image","source":{"type":"base64","media_type":"image/png","data":"iVBORw0KGgo="}});
    let output = content_blocks_to_openai(&json!([
        image,
        {"type":"text","text":"What color"},
        {"type":"text","text":"is the shape?"},
        image,
        {"type":"text","text":"And this one?"}
    ]))
    .unwrap();
    let kinds: Vec<_> = output
        .as_array()
        .unwrap()
        .iter()
        .map(|part| part["type"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["image_url", "text", "image_url", "text"]);
    assert_eq!(
        output[0]["image_url"]["url"],
        "data:image/png;base64,iVBORw0KGgo="
    );
    assert_eq!(output[1]["text"], "What color\nis the shape?");
    assert_eq!(output[3]["text"], "And this one?");

    let text_first =
        content_blocks_to_openai(&json!([{"type":"text","text":"Describe"}, image])).unwrap();
    assert_eq!(text_first[0]["type"], "text");
    assert_eq!(text_first[1]["type"], "image_url");
}

#[test]
fn wire_adapters_refuse_unrepresentable_media_instead_of_dropping_it() {
    for kind in ["input_audio", "input_video", "future_media"] {
        let content = json!([{"type":"text","text":"describe"},{"type":kind}]);
        assert!(response_content_to_openai(&content)
            .unwrap_err()
            .contains(kind));
        assert!(content_blocks_to_openai(&content)
            .unwrap_err()
            .contains(kind));
    }
    assert!(response_content_to_openai(&json!([{"type":"input_image"}])).is_err());
    // A tool result must not suppress validation of other blocks in the same message.
    assert!(
        anthropic_to_openai(&json!({"messages":[{"role":"user","content":[
            {"type":"tool_result","tool_use_id":"call","content":"done"},
            {"type":"input_audio"}
        ]}]}))
        .is_err()
    );
}

#[test]
fn anthropic_tool_results_preserve_other_user_content() {
    let output = anthropic_to_openai(&json!({"messages":[{"role":"user","content":[
        {"type":"tool_result","tool_use_id":"call","content":[{"type":"text","text":"done"}]},
        {"type":"text","text":"next question"}
    ]}]}))
    .unwrap();
    assert_eq!(output["messages"][0]["content"], "done");
    assert_eq!(output["messages"][1]["content"], "next question");
}

#[test]
fn translates_openai_stop_and_usage_to_anthropic() {
    let response = json!({"id":"chatcmpl-1","model":"m","choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}});
    let output = openai_to_anthropic(&response);
    assert_eq!(output["content"][0]["text"], "ok");
    assert_eq!(output["usage"]["input_tokens"], 3);
    assert_eq!(output["stop_reason"], "end_turn");
}

#[test]
fn translates_anthropic_tool_result_and_tool_use_without_empty_duplicate_messages() {
    let request = json!({
        "model": "m",
        "max_tokens": 32,
        "messages": [
            {"role":"assistant","content":[{"type":"tool_use","id":"call-1","name":"search","input":{"q":"llama"}}]},
            {"role":"user","content":[{"type":"tool_result","tool_use_id":"call-1","content":"found"}]}
        ]
    });
    let output = anthropic_to_openai(&request).unwrap();
    assert_eq!(output["messages"].as_array().unwrap().len(), 2);
    assert_eq!(
        output["messages"][0]["tool_calls"][0]["function"]["name"],
        "search"
    );
    assert_eq!(output["messages"][1]["role"], "tool");
}

#[test]
fn translates_responses_input_and_preserves_previous_turn_shape() {
    let request = json!({
        "model": "m",
        "instructions": "Be concise.",
        "input": [{"role":"user","content":[{"type":"input_text","text":"hello"}]}],
        "max_output_tokens": 24,
        "stream": true
    });
    let messages = responses_input_to_openai(&request).unwrap();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0]["role"], "system");
    assert_eq!(messages[1]["content"], "hello");
    let output = responses_to_openai(&request, messages).unwrap();
    assert_eq!(output["max_tokens"], 24);
    assert_eq!(output["stream"], true);
}

#[test]
fn converts_openai_response_to_stateful_responses_shape() {
    let request = json!({"model":"m"});
    let response = json!({"model":"m","choices":[{"message":{"role":"assistant","content":"done","reasoning":"think"}}],"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}});
    let output = openai_to_responses(&response, &request, "resp_test");
    assert_eq!(output["object"], "response");
    assert_eq!(output["id"], "resp_test");
    assert_eq!(output["output_text"], "done");
    assert_eq!(output["usage"]["total_tokens"], 6);
    assert_eq!(output["output"][0]["type"], "reasoning");
    assert_eq!(output["output"][1]["content"][0]["type"], "output_text");
}
