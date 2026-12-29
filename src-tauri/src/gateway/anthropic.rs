use super::*;

pub(super) async fn handle_messages(
    stream: &mut TcpStream,
    ctx: &Ctx,
    request: Request,
) -> Handled {
    if !request.headers.contains_key("anthropic-version") {
        return Err(ApiError::new(
            400,
            "invalid_request",
            "anthropic-version header is required",
        )
        .into());
    }
    let body: Value = serde_json::from_slice(&request.body).map_err(|error| {
        ApiError::new(
            400,
            "invalid_request",
            format!("invalid Anthropic JSON: {error}"),
        )
    })?;
    let mut openai_request = anthropic_to_openai(&body)
        .map_err(|message| ApiError::new(400, "invalid_request", message))?;
    let stream_requested = openai_request
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    // The lease counts this request as active on its model until the handler
    // returns, however the answer ends, so the model cannot be unloaded or
    // replaced underneath a response that is still being delivered.
    let max_tokens = extract_max_tokens(&body);
    let lease = acquire_model(ctx, requested_model(&body)?).await?;
    let mut tap = GatewayTelemetryTap::new_with_max_tokens(
        ctx.telemetry.as_ref(),
        &lease,
        "/v1/messages",
        max_tokens,
    );
    let Ok(response) = send_chat_with_stream_options_fallback(
        stream,
        &lease,
        &mut openai_request,
        stream_requested,
        None,
    )
    .await?
    else {
        return Ok(());
    };
    if !response.status().is_success() {
        let status = response.status().as_u16();
        tap.record_upstream_error(status);
        let text = bounded_upstream_text(response).await;
        write_json_response(stream, status, json!({"type":"error","error":{"type":"api_error","message":text.chars().take(2000).collect::<String>()}})).await?;
        return Ok(());
    }
    if stream_requested {
        stream_response(stream, &lease, response, &body, &mut tap).await?;
    } else {
        let value = unless_client_or_unloaded(stream, &lease, bounded_upstream_json(response))
            .await?
            .map_err(|message| ApiError::new(502, "bad_upstream_response", message))?;
        tap.observe_value(&value, false);
        write_json_response(stream, 200, openai_to_anthropic(&value)).await?;
        tap.finish();
    }
    Ok(())
}

async fn stream_response(
    stream: &mut TcpStream,
    lease: &Lease,
    response: reqwest::Response,
    request: &Value,
    tap: &mut GatewayTelemetryTap,
) -> Result<(), String> {
    write_stream_head(stream, 200, "text/event-stream", None).await?;
    let message_id = format!("msg_{}", uuid::Uuid::new_v4().simple());
    write_event(stream, "message_start", json!({"type":"message_start","message":{"id":message_id,"type":"message","role":"assistant","model":request.get("model").and_then(Value::as_str).unwrap_or("local-model"),"content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0}}})).await?;
    let mut parser = OpenAiStream::default();
    let mut pending = Vec::new();
    let mut pending_cursor = 0;
    let mut pending_scan_from = 0;
    let mut body_stream = response.bytes_stream();
    while let Some(chunk) = unless_stream_ended(stream, lease, body_stream.next()).await? {
        let chunk = chunk.map_err(|error| format!("upstream SSE read failed: {error}"))?;
        pending.extend_from_slice(&chunk);
        while let Some(line) = take_sse_line(&pending, &mut pending_cursor, &mut pending_scan_from)
        {
            if let Some(value) = parse_sse_value(line) {
                tap.observe_value(&value, true);
                write_events(stream, parser.apply(&value)).await?;
            }
        }
        if pending_cursor > 0 {
            pending.drain(..pending_cursor);
            pending_scan_from = pending_scan_from.saturating_sub(pending_cursor);
            pending_cursor = 0;
        }
    }
    if let Some(value) = parse_sse_value(&pending) {
        tap.observe_value(&value, true);
        write_events(stream, parser.apply(&value)).await?;
    }
    write_events(stream, parser.finish()).await?;
    if !lease.is_cancelled() {
        tap.finish();
    }
    stream
        .shutdown()
        .await
        .map_err(|error| format!("gateway SSE shutdown failed: {error}"))
}

#[derive(Default)]
pub(super) struct OpenAiStream {
    open_block: Option<(&'static str, u32)>,
    next_index: u32,
    tools: Vec<AnthropicStreamTool>,
    finish_reason: Option<String>,
    usage: Option<Value>,
}

struct AnthropicStreamTool {
    upstream_index: u64,
    id: String,
    name: Value,
    fragments: Vec<String>,
}

pub(super) fn tool_call_id(call: &Value) -> String {
    call.get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("call_{}", uuid::Uuid::new_v4().simple()))
}

impl OpenAiStream {
    fn close_block(&mut self, events: &mut Vec<Value>) {
        if let Some((_, index)) = self.open_block.take() {
            events.push(json!({"type":"content_block_stop","index":index}));
        }
    }

    fn begin_block(&mut self, kind: &'static str, block: Value, events: &mut Vec<Value>) -> u32 {
        self.close_block(events);
        let index = self.next_index;
        self.next_index += 1;
        self.open_block = Some((kind, index));
        events.push(json!({"type":"content_block_start","index":index,"content_block":block}));
        index
    }

    pub(super) fn apply(&mut self, value: &Value) -> Vec<Value> {
        let mut events = Vec::new();
        if let Some(usage) = value.get("usage").filter(|usage| usage.is_object()) {
            self.usage = Some(usage.clone());
        }
        let Some(choice) = value
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|items| items.first())
        else {
            return events;
        };
        if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
            self.finish_reason = Some(reason.to_string());
        }
        let Some(delta) = choice.get("delta") else {
            return events;
        };
        for (kind, text) in [
            (
                "thinking",
                delta
                    .get("reasoning_content")
                    .or_else(|| delta.get("reasoning")),
            ),
            ("text", delta.get("content")),
        ] {
            if let Some(text) = text.and_then(Value::as_str).filter(|text| !text.is_empty()) {
                let index = match self.open_block {
                    Some((open_kind, index)) if open_kind == kind => index,
                    _ => self.begin_block(
                        kind,
                        if kind == "thinking" {
                            json!({"type":"thinking","thinking":""})
                        } else {
                            json!({"type":"text","text":""})
                        },
                        &mut events,
                    ),
                };
                let delta = if kind == "thinking" {
                    json!({"type":"thinking_delta","thinking":text})
                } else {
                    json!({"type":"text_delta","text":text})
                };
                events.push(json!({"type":"content_block_delta","index":index,"delta":delta}));
            }
        }
        if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
            for call in calls {
                let upstream_index = call.get("index").and_then(Value::as_u64).unwrap_or(0);
                let index = match self
                    .tools
                    .iter()
                    .position(|tool| tool.upstream_index == upstream_index)
                {
                    Some(index) => index,
                    None => {
                        self.tools.push(AnthropicStreamTool {
                            upstream_index,
                            id: tool_call_id(call),
                            name: Value::String(String::new()),
                            fragments: Vec::new(),
                        });
                        self.tools.len() - 1
                    }
                };
                let tool = &mut self.tools[index];
                if let Some(id) = call
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty())
                {
                    id.clone_into(&mut tool.id);
                }
                if let Some(function) = call.get("function") {
                    if let Some(name) = function
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|name| !name.is_empty())
                    {
                        tool.name = json!(name);
                    }
                    if let Some(arguments) = function
                        .get("arguments")
                        .and_then(Value::as_str)
                        .filter(|arguments| !arguments.is_empty())
                    {
                        tool.fragments.push(arguments.to_owned());
                    }
                }
            }
        }
        events
    }

    pub(super) fn finish(&mut self) -> Vec<Value> {
        let mut events = Vec::new();
        let tools = std::mem::take(&mut self.tools);
        let had_tools = !tools.is_empty();
        // Parallel OpenAI calls may interleave fragments. Buffer tool blocks until
        // generation ends so Anthropic blocks never overlap or reopen after stop.
        for tool in tools {
            let index = self.begin_block(
                "tool_use",
                json!({
                    "type":"tool_use","id":tool.id,"name":tool.name,"input":{}
                }),
                &mut events,
            );
            for fragment in tool.fragments {
                events.push(json!({"type":"content_block_delta","index":index,
                    "delta":{"type":"input_json_delta","partial_json":fragment}}));
            }
        }
        self.close_block(&mut events);
        let stop_reason = match self.finish_reason.as_deref() {
            Some("length") => "max_tokens",
            Some("tool_calls") | Some("function_call") => "tool_use",
            Some("content_filter") => "refusal",
            _ if had_tools => "tool_use",
            _ => "end_turn",
        };
        let input_tokens = self
            .usage
            .as_ref()
            .and_then(|usage| usage.get("prompt_tokens"))
            .and_then(Value::as_u64);
        let output_tokens = self
            .usage
            .as_ref()
            .and_then(|usage| usage.get("completion_tokens"))
            .and_then(Value::as_u64);
        if let (Some(input_tokens), Some(output_tokens)) = (input_tokens, output_tokens) {
            events.push(json!({"type":"message_delta","delta":{"stop_reason":stop_reason,"stop_sequence":null},"usage":{"input_tokens":input_tokens,"output_tokens":output_tokens}}));
            events.push(json!({"type":"message_stop"}));
        } else {
            // Anthropic completion requires token counts; character counts
            // cannot replace an engine's missing usage report.
            events.push(json!({"type":"error","error":{"type":"api_error","message":"The inference engine did not report token usage for this streamed response."}}));
        }
        events
    }
}

pub(super) fn anthropic_to_openai(request: &Value) -> Result<Value, String> {
    let messages = request
        .get("messages")
        .and_then(Value::as_array)
        .ok_or_else(|| "messages must be an array".to_string())?;
    let mut converted = Vec::new();
    match request.get("system") {
        None | Some(Value::Null) => {}
        Some(Value::String(text)) => {
            if !text.is_empty() {
                converted.push(json!({"role":"system","content":text}));
            }
        }
        Some(blocks) if blocks.is_array() => match content_blocks_to_openai(blocks)? {
            Value::String(text) => {
                if !text.is_empty() {
                    converted.push(json!({"role":"system","content":text}));
                }
            }
            _ => return Err("Anthropic system blocks must contain text".into()),
        },
        Some(_) => return Err("system must be a string or array of content blocks".into()),
    }
    for message in messages {
        let role = message
            .get("role")
            .and_then(Value::as_str)
            .ok_or_else(|| "message role is required".to_string())?;
        let content = message
            .get("content")
            .cloned()
            .unwrap_or(Value::String(String::new()));
        if let Some(blocks) = content.as_array() {
            let tool_results = blocks
                .iter()
                .filter(|block| block.get("type").and_then(Value::as_str) == Some("tool_result"));
            let mut had_tool_result = false;
            for block in tool_results {
                had_tool_result = true;
                let tool_use_id = block
                    .get("tool_use_id")
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| "tool_result block requires a string tool_use_id".to_string())?;
                let result_content = match block.get("content") {
                    None | Some(Value::Null) => Value::String(String::new()),
                    Some(value) => content_blocks_to_openai(value)?,
                };
                converted.push(json!({
                    "role": "tool",
                    "tool_call_id": tool_use_id,
                    "content": result_content
                }));
            }
            let tool_calls: Vec<Value> = blocks
                .iter()
                .filter(|block| block.get("type").and_then(Value::as_str) == Some("tool_use"))
                .map(|block| {
                    let id = block
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|id| !id.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("call_{}", uuid::Uuid::new_v4().simple()));
                    let name = block
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("tool");
                    json!({
                        "id": id,
                        "type": "function",
                        "function": {
                            "name": name,
                            "arguments": serde_json::to_string(block.get("input").unwrap_or(&Value::Object(Map::new()))).unwrap_or_else(|_| "{}".into())
                        }
                    })
                })
                .collect();
            let (remaining, thinking) = split_anthropic_blocks(&content)?;
            if !tool_calls.is_empty() {
                let mut msg =
                    json!({"role":"assistant","content":remaining,"tool_calls":tool_calls});
                if role == "assistant" && !thinking.is_empty() {
                    msg["reasoning_content"] = Value::String(thinking);
                }
                converted.push(msg);
            } else if !had_tool_result
                || remaining.as_str().is_none_or(|text| !text.is_empty())
                || (role == "assistant" && !thinking.is_empty())
            {
                let mut msg = json!({"role":role,"content":remaining});
                if role == "assistant" && !thinking.is_empty() {
                    msg["reasoning_content"] = Value::String(thinking);
                }
                converted.push(msg);
            }
        } else {
            converted.push(json!({"role":role,"content":content_blocks_to_openai(&content)?}));
        }
    }
    let mut body = Map::new();
    let model = request
        .get("model")
        .filter(|value| !value.is_null())
        .cloned()
        .unwrap_or_else(|| Value::String("local-model".into()));
    body.insert("model".into(), model);
    body.insert("messages".into(), Value::Array(converted));
    let stream = match request.get("stream") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(enabled)) => *enabled,
        Some(_) => return Err("stream must be a boolean".into()),
    };
    body.insert("stream".into(), Value::Bool(stream));
    for field in ["temperature", "top_p", "max_tokens", "top_k"] {
        if let Some(value) = request.get(field).filter(|value| !value.is_null()) {
            body.insert(field.into(), value.clone());
        }
    }
    if let Some(stop_sequences) = request
        .get("stop_sequences")
        .filter(|value| !value.is_null())
    {
        let stop_sequences = stop_sequences
            .as_array()
            .ok_or_else(|| "stop_sequences must be an array".to_string())?;
        if !stop_sequences.is_empty() {
            body.insert("stop".into(), Value::Array(stop_sequences.clone()));
        }
    } else if let Some(stop) = request.get("stop").filter(|value| !value.is_null()) {
        body.insert("stop".into(), stop.clone());
    }
    let mut empty_tools_list = false;
    if let Some(tools) = request.get("tools").filter(|value| !value.is_null()) {
        let tools = tools
            .as_array()
            .ok_or_else(|| "tools must be an array".to_string())?;
        if tools.is_empty() {
            empty_tools_list = true;
        } else {
            let mut converted_tools = Vec::with_capacity(tools.len());
            for tool in tools {
                let name = tool
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|name| !name.is_empty())
                    .ok_or_else(|| "Anthropic tool requires a string name".to_string())?;
                let mut function = Map::new();
                function.insert("name".into(), Value::String(name.to_owned()));
                if let Some(description) = tool.get("description").filter(|value| !value.is_null())
                {
                    function.insert("description".into(), description.clone());
                }
                let parameters = tool
                    .get("input_schema")
                    .filter(|value| !value.is_null())
                    .cloned()
                    .unwrap_or_else(|| json!({"type":"object","properties":{}}));
                function.insert("parameters".into(), parameters);
                converted_tools.push(json!({"type":"function","function":function}));
            }
            body.insert("tools".into(), Value::Array(converted_tools));
        }
    }
    if let Some(choice) = request.get("tool_choice").filter(|value| !value.is_null()) {
        let mut parallel_tool_calls_false = false;
        let converted_choice = if let Some(text) = choice.as_str() {
            match text {
                "auto" | "none" | "required" => Value::String(text.to_owned()),
                "any" => Value::String("required".into()),
                other => return Err(format!("Anthropic tool_choice `{other}` is not supported")),
            }
        } else if let Some(obj) = choice.as_object() {
            if obj
                .get("disable_parallel_tool_use")
                .and_then(Value::as_bool)
                == Some(true)
            {
                parallel_tool_calls_false = true;
            }
            match obj.get("type").and_then(Value::as_str).unwrap_or("") {
                "auto" => Value::String("auto".into()),
                "any" => Value::String("required".into()),
                "none" => Value::String("none".into()),
                "tool" => {
                    let name = obj
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|name| !name.is_empty())
                        .ok_or_else(|| {
                            "Anthropic tool_choice `tool` requires a string name".to_string()
                        })?;
                    json!({"type":"function","function":{"name":name}})
                }
                other => {
                    return Err(format!(
                        "Anthropic tool_choice type {other} is not supported"
                    ))
                }
            }
        } else {
            return Err("tool_choice must be a string or object".into());
        };
        if !empty_tools_list || converted_choice.as_str() == Some("none") {
            body.insert("tool_choice".into(), converted_choice);
            if parallel_tool_calls_false {
                body.insert("parallel_tool_calls".into(), Value::Bool(false));
            }
        }
    }
    if let Some(effort) = request
        .pointer("/output_config/effort")
        .and_then(Value::as_str)
        .filter(|effort| matches!(*effort, "low" | "medium" | "high"))
    {
        body.insert("reasoning_effort".into(), Value::String(effort.to_owned()));
    }
    Ok(Value::Object(body))
}

fn push_segment(target: &mut String, piece: &str) {
    if !target.is_empty() && !piece.is_empty() {
        target.push('\n');
    }
    target.push_str(piece);
}

fn split_anthropic_blocks(value: &Value) -> Result<(Value, String), String> {
    if value.is_null() {
        return Ok((Value::String(String::new()), String::new()));
    }
    if value.is_string() {
        return Ok((value.clone(), String::new()));
    }
    let Some(blocks) = value.as_array() else {
        return Ok((Value::String(value.to_string()), String::new()));
    };
    let mut output = Vec::new();
    let mut text = String::new();
    let mut thinking = String::new();
    for block in blocks {
        match block.get("type").and_then(Value::as_str).unwrap_or_default() {
            "text" => {
                if let Some(piece) = block.get("text").and_then(Value::as_str) {
                    push_segment(&mut text, piece);
                }
            }
            "thinking" => {
                if let Some(piece) = block.get("thinking").and_then(Value::as_str) {
                    push_segment(&mut thinking, piece);
                }
            }
            "redacted_thinking" => {}
            "document" => {
                let source = block.get("source");
                let source_type = source
                    .and_then(|s| s.get("type"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if source_type == "text" {
                    let doc = source
                        .and_then(|s| s.get("data"))
                        .and_then(Value::as_str)
                        .ok_or_else(|| "Anthropic text document requires source.data".to_string())?;
                    push_segment(&mut text, doc);
                } else {
                    return Err(format!(
                        "Anthropic document source type {source_type} cannot be represented by this adapter"
                    ));
                }
            }
            "image" => {
                let source = block.get("source");
                let url = if let Some(data) =
                    source.and_then(|s| s.get("data")).and_then(Value::as_str)
                {
                    let media_type = source
                        .and_then(|s| s.get("media_type"))
                        .and_then(Value::as_str)
                        .unwrap_or("image/png");
                    format!("data:{media_type};base64,{data}")
                } else if let Some(url) = source.and_then(|s| s.get("url")).and_then(Value::as_str)
                {
                    url.to_owned()
                } else {
                    return Err("Anthropic image block requires source.data or source.url".into());
                };
                // Text read so far stays ahead of this image: vision models
                // read parts in order, so moving a question in front of the
                // image it follows changes the answer.
                if !text.is_empty() {
                    output.push(json!({"type":"text","text":std::mem::take(&mut text)}));
                }
                output.push(json!({"type":"image_url","image_url":{"url":url}}));
            }
            // These blocks are translated to separate OpenAI tool messages above.
            "tool_use" | "tool_result" => {}
            kind => return Err(format!("Anthropic input type {kind} cannot be represented by this adapter; use /v1/chat/completions for supported audio and video input")),
        }
    }
    let converted = if output.is_empty() {
        Value::String(text)
    } else {
        if !text.is_empty() {
            output.push(json!({"type":"text","text":text}));
        }
        Value::Array(output)
    };
    Ok((converted, thinking))
}

pub(super) fn content_blocks_to_openai(value: &Value) -> Result<Value, String> {
    split_anthropic_blocks(value).map(|(converted, _)| converted)
}

pub(super) fn openai_to_anthropic(value: &Value) -> Value {
    let choice = value
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .cloned()
        .unwrap_or(Value::Null);
    let message = choice.get("message").cloned().unwrap_or(Value::Null);
    let mut content = Vec::new();
    if let Some(thinking) = message
        .get("reasoning_content")
        .or_else(|| message.get("reasoning"))
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        content.push(json!({"type":"thinking","thinking":thinking}));
    }
    let calls = message.get("tool_calls").and_then(Value::as_array);
    let had_tools = calls.is_some_and(|calls| !calls.is_empty());
    if let Some(text) = message.get("content").and_then(Value::as_str) {
        if !text.is_empty() || !had_tools {
            content.push(json!({"type":"text","text":text}));
        }
    }
    if let Some(calls) = calls {
        for call in calls {
            let function = call.get("function").cloned().unwrap_or(Value::Null);
            let input = function
                .get("arguments")
                .and_then(Value::as_str)
                .and_then(|value| serde_json::from_str::<Value>(value).ok())
                .unwrap_or_else(|| json!({}));
            content.push(json!({"type":"tool_use","id":tool_call_id(call),"name":function.get("name"),"input":input}));
        }
    }
    let finish = match choice.get("finish_reason").and_then(Value::as_str) {
        Some("tool_calls") | Some("function_call") => "tool_use",
        Some("length") => "max_tokens",
        Some("content_filter") => "refusal",
        _ if had_tools => "tool_use",
        _ => "end_turn",
    };
    json!({"id":value.get("id").cloned().unwrap_or(Value::String(format!("msg_{}", uuid::Uuid::new_v4().simple()))),"type":"message","role":"assistant","model":value.get("model").cloned().unwrap_or(Value::String("local-model".into())),"content":content,"stop_reason":finish,"stop_sequence":null,"usage":{"input_tokens":value.get("usage").and_then(|usage| usage.get("prompt_tokens")).and_then(Value::as_u64).unwrap_or(0),"output_tokens":value.get("usage").and_then(|usage| usage.get("completion_tokens")).and_then(Value::as_u64).unwrap_or(0)}})
}
