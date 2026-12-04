use super::*;

pub(super) async fn handle_responses(
    stream: &mut TcpStream,
    ctx: &Ctx,
    request: Request,
) -> Handled {
    let responses = &ctx.responses;
    let method = request.method.as_str();
    let path = request.path.as_str();
    if let Some(id) = path.strip_prefix("/v1/responses/") {
        if let Some(cancel_id) = id.strip_suffix("/cancel") {
            if cancel_id.is_empty() || cancel_id.contains('/') || method != "POST" {
                return Err(ApiError::new(
                    405,
                    "method_not_allowed",
                    "use POST /v1/responses/{id}/cancel",
                )
                .into());
            }
            // Signal cancellation while holding `active_responses` so finalization
            // cannot observe a removed guard before `cancel_rx` turns `true`.
            let cancelled_active = {
                let mut active = ctx
                    .active_responses
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                if let Some(tx) = active.remove(cancel_id) {
                    let _ = tx.send(true);
                    true
                } else {
                    false
                }
            };
            if cancelled_active {
                let _ = responses.lock().await.remove(cancel_id);
                write_json_response(
                    stream,
                    200,
                    json!({"id":cancel_id,"object":"response","status":"cancelled"}),
                )
                .await?;
            } else {
                let removed = responses.lock().await.remove(cancel_id).is_some();
                if removed {
                    write_json_response(
                        stream,
                        200,
                        json!({"id":cancel_id,"object":"response","status":"cancelled"}),
                    )
                    .await?;
                } else {
                    return Err(ApiError::new(404, "not_found", "response was not found").into());
                }
            }
            return Ok(());
        }
        if id.is_empty() || id.contains('/') {
            return Err(ApiError::new(404, "not_found", "response id is invalid").into());
        }
        match method {
            "GET" => {
                let stored = responses.lock().await.get(id).cloned();
                if let Some(stored) = stored {
                    write_json_response(stream, 200, stored.response).await?;
                } else {
                    return Err(ApiError::new(404, "not_found", "response was not found").into());
                }
            }
            "DELETE" => {
                let removed = responses.lock().await.remove(id).is_some();
                write_json_response(
                    stream,
                    if removed { 200 } else { 404 },
                    json!({"id":id,"object":"response","deleted":removed}),
                )
                .await?;
            }
            _ => {
                return Err(ApiError::new(
                    405,
                    "method_not_allowed",
                    "use GET or DELETE for a response id",
                )
                .into());
            }
        }
        return Ok(());
    }

    if path != "/v1/responses" {
        return Err(ApiError::new(
            404,
            "not_found",
            "supported response route is POST /v1/responses",
        )
        .into());
    }
    if method != "POST" {
        return Err(ApiError::new(
            405,
            "method_not_allowed",
            format!("{path} does not support {method}"),
        )
        .into());
    }
    let body: Value = serde_json::from_slice(&request.body).map_err(|error| {
        ApiError::new(
            400,
            "invalid_request",
            format!("invalid Responses JSON: {error}"),
        )
    })?;
    let store_response = match body.get("store") {
        None | Some(Value::Null) => true,
        Some(Value::Bool(enabled)) => *enabled,
        Some(_) => {
            return Err(
                ApiError::new(400, "invalid_request", "`store` must be a boolean")
                    .with_param("store")
                    .into(),
            );
        }
    };
    let previous_id = match body.get("previous_response_id") {
        None | Some(Value::Null) => None,
        Some(Value::String(id)) if !id.is_empty() => Some(id.as_str()),
        Some(Value::String(_)) => {
            return Err(
                ApiError::new(404, "not_found", "previous_response_id was not found")
                    .with_param("previous_response_id")
                    .into(),
            );
        }
        Some(_) => {
            return Err(ApiError::new(
                400,
                "invalid_request",
                "`previous_response_id` must be a string",
            )
            .with_param("previous_response_id")
            .into());
        }
    };
    let response_id = format!("resp_{}", uuid::Uuid::new_v4().simple());
    let parent_history = if let Some(previous_id) = previous_id {
        let history = responses
            .lock()
            .await
            .get(previous_id)
            .map(|stored| Arc::clone(&stored.history));
        let Some(history) = history else {
            return Err(ApiError::new(
                404,
                "not_found",
                format!("previous_response_id {previous_id} was not found"),
            )
            .with_param("previous_response_id")
            .into());
        };
        Some(history)
    } else {
        None
    };
    let turn_messages = responses_input_to_openai(&body)
        .map_err(|message| ApiError::new(400, "invalid_request", message))?;
    let mut request_messages = parent_history
        .as_deref()
        .map(HistoryNode::flatten)
        .unwrap_or_default();
    request_messages.extend(turn_messages.iter().cloned());
    let mut openai_request = responses_to_openai(&body, request_messages)
        .map_err(|message| ApiError::new(400, "invalid_request", message))?;
    let stream_requested = openai_request
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("local-model");
    // The lease counts this request as active on its model until the handler
    // returns, however the answer ends, so the model cannot be unloaded or
    // replaced underneath a response that is still being delivered.
    let lease = ctx
        .models
        .acquire(requested_model(&body)?)
        .map_err(RouteError::into_api_error)?;
    let mut tap = GatewayTelemetryTap::new(ctx.telemetry.as_ref(), &lease, "/v1/responses");
    let (cancel_tx, mut cancel_rx) = watch::channel(false);
    let mut active_guard =
        ActiveResponseGuard::register(&ctx.active_responses, &response_id, cancel_tx);
    let response = match send_chat_with_stream_options_fallback(
        stream,
        &lease,
        &mut openai_request,
        stream_requested,
        Some(&mut cancel_rx),
    )
    .await?
    {
        Ok(response) => response,
        Err(Cancelled) => {
            write_json_response(
                stream,
                200,
                response_value(
                    &response_id,
                    model,
                    "",
                    Vec::new(),
                    empty_response_usage(),
                    "cancelled",
                ),
            )
            .await?;
            return Ok(());
        }
    };
    if !response.status().is_success() {
        let status = response.status().as_u16();
        tap.record_upstream_error(status);
        let text = bounded_upstream_text(response).await;
        write_json_response(stream, status, json!({"error":{"type":"api_error","message":text.chars().take(2000).collect::<String>()}})).await?;
        return Ok(());
    }
    if stream_requested {
        stream_responses(
            stream,
            &lease,
            response,
            &body,
            response_id,
            parent_history,
            turn_messages,
            Arc::clone(responses),
            store_response,
            cancel_rx,
            &mut active_guard,
            &mut tap,
        )
        .await?;
    } else {
        let value = tokio::select! {
            biased;
            _ = lease.wait_cancelled() => {
                write_json_response(
                    stream,
                    200,
                    response_value(&response_id, model, "", Vec::new(), empty_response_usage(), "cancelled"),
                )
                .await?;
                return Ok(());
            }
            _ = wait_cancelled(&mut cancel_rx) => {
                write_json_response(
                    stream,
                    200,
                    response_value(&response_id, model, "", Vec::new(), empty_response_usage(), "cancelled"),
                )
                .await?;
                return Ok(());
            }
            result = bounded_upstream_json(response) => {
                result.map_err(|message| ApiError::new(502, "bad_upstream_response", message))?
            }
            _ = client_left(stream) => return Err(Failure::Connection),
        };
        let completed = {
            let mut store = responses.lock().await;
            active_guard.disarm();
            if *cancel_rx.borrow() || lease.is_cancelled() {
                drop(store);
                write_json_response(
                    stream,
                    200,
                    response_value(
                        &response_id,
                        model,
                        "",
                        Vec::new(),
                        empty_response_usage(),
                        "cancelled",
                    ),
                )
                .await?;
                return Ok(());
            }
            tap.observe_value(&value);
            let completed = openai_to_responses(&value, &body, &response_id);
            if store_response {
                let assistant = openai_assistant_message(&value);
                let history = HistoryNode::append(parent_history, turn_messages, assistant);
                remember_response(&mut store, response_id, completed.clone(), history);
            }
            completed
        };
        write_json_response(stream, 200, completed).await?;
        tap.finish();
    }
    Ok(())
}

pub(super) fn responses_input_to_openai(request: &Value) -> Result<Vec<Value>, String> {
    let mut messages = Vec::new();
    if let Some(instructions) = request.get("instructions") {
        if !instructions.is_null() {
            let content = response_content_to_openai(instructions)?;
            let is_empty = content.as_str().is_some_and(str::is_empty);
            if !is_empty {
                messages.push(json!({"role":"system","content":content}));
            }
        }
    }
    let Some(input) = request.get("input") else {
        return Err("input is required for a Responses request".into());
    };
    if let Some(text) = input.as_str() {
        messages.push(json!({"role":"user","content":text}));
        return Ok(messages);
    }
    let items = input
        .as_array()
        .ok_or_else(|| "input must be a string or array".to_string())?;
    let mut pending_reasoning = String::new();
    for item in items {
        if let Some(text) = item.as_str() {
            pending_reasoning.clear();
            messages.push(json!({"role":"user","content":text}));
            continue;
        }
        match item.get("type").and_then(Value::as_str) {
            Some("reasoning") => {
                if let Some(summary) = item.get("summary").and_then(Value::as_array) {
                    for text in summary
                        .iter()
                        .filter_map(|part| part.get("text").and_then(Value::as_str))
                        .filter(|text| !text.is_empty())
                    {
                        if !pending_reasoning.is_empty() {
                            pending_reasoning.push('\n');
                        }
                        pending_reasoning.push_str(text);
                    }
                }
                continue;
            }
            Some("function_call") => {
                let call_id = item
                    .get("call_id")
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("call_{}", uuid::Uuid::new_v4().simple()));
                let arguments = match item.get("arguments") {
                    None | Some(Value::Null) => Value::String("{}".into()),
                    Some(Value::String(s)) => Value::String(s.clone()),
                    Some(other) => Value::String(other.to_string()),
                };
                let call = json!({
                    "id": call_id,
                    "type": "function",
                    "function": {"name": item.get("name"), "arguments": arguments}
                });
                if messages
                    .last()
                    .and_then(|message| message.get("role"))
                    .and_then(Value::as_str)
                    != Some("assistant")
                {
                    messages.push(json!({"role":"assistant","content":null,"tool_calls":[]}));
                }
                let assistant = messages.last_mut().unwrap().as_object_mut().unwrap();
                if !pending_reasoning.is_empty() {
                    assistant.insert(
                        "reasoning_content".into(),
                        Value::String(std::mem::take(&mut pending_reasoning)),
                    );
                }
                assistant
                    .entry("tool_calls")
                    .or_insert_with(|| json!([]))
                    .as_array_mut()
                    .unwrap()
                    .push(call);
                continue;
            }
            Some("function_call_output") => {
                pending_reasoning.clear();
                let output = match item.get("output") {
                    None | Some(Value::Null) => Value::String(String::new()),
                    Some(value) => response_content_to_openai(value)?,
                };
                messages.push(json!({
                    "role": "tool",
                    "tool_call_id": item.get("call_id"),
                    "content": output
                }));
                continue;
            }
            _ => {}
        }
        let raw_role = item.get("role").and_then(Value::as_str).unwrap_or("user");
        let role = if raw_role == "developer" {
            "system"
        } else {
            raw_role
        };
        let empty_content = Value::String(String::new());
        let content = item
            .get("content")
            .or_else(|| item.get("output"))
            .unwrap_or(&empty_content);
        let mut message = json!({"role":role,"content":response_content_to_openai(content)?});
        if role == "assistant" && !pending_reasoning.is_empty() {
            message["reasoning_content"] = Value::String(std::mem::take(&mut pending_reasoning));
        } else {
            pending_reasoning.clear();
        }
        messages.push(message);
    }
    Ok(messages)
}

pub(super) fn response_content_to_openai(value: &Value) -> Result<Value, String> {
    if value.is_null() {
        return Ok(Value::String(String::new()));
    }
    if value.is_string() {
        return Ok(value.clone());
    }
    let Some(blocks) = value.as_array() else {
        return Ok(Value::String(value.to_string()));
    };
    let mut output = Vec::new();
    for block in blocks {
        let kind = block
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("input_text");
        match kind {
            "input_text" | "output_text" | "text" => {
                let text = block
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                output.push(json!({"type":"text","text":text}));
            }
            "refusal" => {
                let text = block
                    .get("refusal")
                    .or_else(|| block.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                output.push(json!({"type":"text","text":text}));
            }
            "input_image" | "image" => {
                let image = block.get("image_url").or_else(|| block.get("url")).cloned().unwrap_or(Value::Null);
                let url = image.as_str().map(str::to_owned).or_else(|| block.get("image_url").and_then(|value| value.get("url")).and_then(Value::as_str).map(str::to_owned));
                let url = url.ok_or_else(|| "Responses image input requires an image URL or data URI".to_string())?;
                output.push(json!({"type":"image_url","image_url":{"url":url}}));
            }
            _ => return Err(format!("Responses input type {kind} cannot be represented by this adapter; use /v1/chat/completions for supported audio and video input")),
        }
    }
    if output.is_empty() {
        return Ok(Value::String(String::new()));
    }
    if output
        .iter()
        .all(|item| item.get("type").and_then(Value::as_str) == Some("text"))
    {
        let mut joined = String::new();
        for item in output {
            let text = item.get("text").and_then(Value::as_str).unwrap_or("");
            if !joined.is_empty() && !text.is_empty() {
                joined.push('\n');
            }
            joined.push_str(text);
        }
        return Ok(Value::String(joined));
    }
    Ok(Value::Array(output))
}

pub(super) fn responses_to_openai(request: &Value, messages: Vec<Value>) -> Result<Value, String> {
    let mut body = Map::new();
    let model = request
        .get("model")
        .filter(|value| !value.is_null())
        .cloned()
        .unwrap_or_else(|| Value::String("local-model".into()));
    body.insert("model".into(), model);
    body.insert("messages".into(), Value::Array(messages));
    let stream = match request.get("stream") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(enabled)) => *enabled,
        Some(_) => return Err("stream must be a boolean".into()),
    };
    body.insert("stream".into(), Value::Bool(stream));
    for (source, target) in [
        ("temperature", "temperature"),
        ("top_p", "top_p"),
        ("max_output_tokens", "max_tokens"),
        ("stop", "stop"),
        ("response_format", "response_format"),
        ("parallel_tool_calls", "parallel_tool_calls"),
        ("seed", "seed"),
        ("user", "user"),
    ] {
        if let Some(value) = request.get(source).filter(|value| !value.is_null()) {
            body.insert(target.into(), value.clone());
        }
    }
    if !body.contains_key("response_format") {
        if let Some(format) = request
            .get("text")
            .filter(|value| !value.is_null())
            .and_then(|text| text.as_object())
            .and_then(|text| text.get("format"))
            .filter(|value| !value.is_null())
            .and_then(Value::as_object)
        {
            match format.get("type").and_then(Value::as_str).unwrap_or("") {
                "text" | "" => {}
                "json_object" => {
                    body.insert("response_format".into(), json!({"type":"json_object"}));
                }
                "json_schema" => {
                    let mut schema = Map::new();
                    for field in ["name", "schema", "description", "strict"] {
                        if let Some(value) = format.get(field).filter(|value| !value.is_null()) {
                            schema.insert(field.into(), value.clone());
                        }
                    }
                    body.insert(
                        "response_format".into(),
                        json!({"type":"json_schema","json_schema":schema}),
                    );
                }
                kind => {
                    return Err(format!(
                        "Responses text.format type {kind} cannot be represented by this adapter"
                    ));
                }
            }
        }
    }
    let mut empty_tools_list = false;
    if let Some(tools) = request.get("tools").filter(|value| !value.is_null()) {
        let tools = tools
            .as_array()
            .ok_or_else(|| "tools must be an array".to_string())?;
        if tools.is_empty() {
            empty_tools_list = true;
        } else {
            let mut converted = Vec::with_capacity(tools.len());
            for tool in tools {
                let kind = tool.get("type").and_then(Value::as_str).unwrap_or("");
                if kind != "function" {
                    return Err(format!(
                        "Responses tool type {kind} cannot be represented by this adapter"
                    ));
                }
                let mut function = Map::new();
                for field in ["name", "description", "parameters", "strict"] {
                    if let Some(value) = tool.get(field).filter(|value| !value.is_null()) {
                        function.insert(field.into(), value.clone());
                    }
                }
                converted.push(json!({"type":"function","function":function}));
            }
            body.insert("tools".into(), Value::Array(converted));
        }
    }
    if let Some(choice) = request.get("tool_choice").filter(|value| !value.is_null()) {
        let converted = if choice.is_string() {
            choice.clone()
        } else {
            let kind = choice.get("type").and_then(Value::as_str).unwrap_or("");
            if kind != "function" {
                return Err(format!(
                    "Responses tool choice type {kind} cannot be represented by this adapter"
                ));
            }
            let name = choice.get("name").and_then(Value::as_str).ok_or_else(|| {
                "Responses tool_choice function requires a string name".to_string()
            })?;
            json!({"type":"function","function":{"name":name}})
        };
        if !empty_tools_list || converted.as_str() == Some("none") {
            body.insert("tool_choice".into(), converted);
        }
    }
    if let Some(effort) = request
        .get("reasoning")
        .filter(|value| !value.is_null())
        .and_then(|reasoning| reasoning.get("effort"))
        .and_then(Value::as_str)
        .filter(|effort| !effort.is_empty() && *effort != "default")
    {
        body.insert("reasoning_effort".into(), Value::String(effort.to_owned()));
    }
    Ok(Value::Object(body))
}

pub(super) fn openai_assistant_message(value: &Value) -> Value {
    value
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .and_then(|choice| choice.get("message"))
        .cloned()
        .unwrap_or_else(|| json!({"role":"assistant","content":""}))
}

fn response_usage(value: &Value) -> Value {
    let usage = value.get("usage").cloned().unwrap_or_else(|| json!({}));
    json!({
        "input_tokens": usage.get("prompt_tokens").and_then(Value::as_u64).unwrap_or(0),
        "output_tokens": usage.get("completion_tokens").and_then(Value::as_u64).unwrap_or(0),
        "total_tokens": usage.get("total_tokens").and_then(Value::as_u64).unwrap_or(0)
    })
}

pub(super) fn openai_to_responses(value: &Value, request: &Value, response_id: &str) -> Value {
    let message = openai_assistant_message(value);
    let text = message.get("content").and_then(Value::as_str).unwrap_or("");
    let reasoning = message
        .get("reasoning_content")
        .or_else(|| message.get("reasoning"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut output = Vec::new();
    if !reasoning.is_empty() {
        output.push(reasoning_item(reasoning, "completed"));
    }
    let calls = message.get("tool_calls").and_then(Value::as_array);
    if !text.is_empty() || calls.is_none_or(Vec::is_empty) {
        output.push(message_item(text, "completed"));
    }
    if let Some(calls) = calls {
        for call in calls {
            output.push(function_call_item(call, "completed"));
        }
    }
    response_value(
        response_id,
        request
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("local-model"),
        text,
        output,
        response_usage(value),
        "completed",
    )
}

fn reasoning_item(text: &str, status: &str) -> Value {
    json!({"id":format!("rs_{}", uuid::Uuid::new_v4().simple()),"type":"reasoning","status":status,"summary":[{"type":"summary_text","text":text}]})
}

fn message_item(text: &str, status: &str) -> Value {
    json!({"id":format!("msg_{}", uuid::Uuid::new_v4().simple()),"type":"message","status":status,"role":"assistant","content":[{"type":"output_text","text":text,"annotations":[]}]})
}

fn function_call_item(call: &Value, status: &str) -> Value {
    json!({
        "id":format!("fc_{}", uuid::Uuid::new_v4().simple()),
        "type":"function_call","call_id":call.get("id"),
        "name":call.get("function").and_then(|function| function.get("name")),
        "arguments":call.get("function").and_then(|function| function.get("arguments")).and_then(Value::as_str).unwrap_or(""),
        "status":status
    })
}

pub(super) fn response_value(
    id: &str,
    model: &str,
    text: &str,
    output: Vec<Value>,
    usage: Value,
    status: &str,
) -> Value {
    json!({"id":id,"object":"response","created_at":chrono_like_timestamp(),"status":status,"model":model,"output":output,"output_text":text,"usage":usage})
}

pub(super) fn chrono_like_timestamp() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or(0)
}

fn remember_response(
    store: &mut ResponseStore,
    id: String,
    response: Value,
    history: Arc<HistoryNode>,
) {
    store.insert(id, StoredResponse { response, history });
}

fn send_cancelled_sse<'a>(
    stream: &'a mut TcpStream,
    state: &'a mut ResponseStreamState,
    response_id: &'a str,
    model: &'a str,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
    Box::pin(async move {
        let cancelled = response_value(
            response_id,
            model,
            &state.text,
            std::mem::take(&mut state.output),
            state.usage.take().unwrap_or_else(empty_response_usage),
            "cancelled",
        );
        let event = state.event(json!({"type":"response.incomplete","response":cancelled}));
        write_events(stream, vec![event]).await?;
        stream
            .shutdown()
            .await
            .map_err(|error| format!("Responses SSE shutdown failed: {error}"))
    })
}

#[allow(clippy::too_many_arguments)]
async fn stream_responses(
    stream: &mut TcpStream,
    lease: &Lease,
    response: reqwest::Response,
    request: &Value,
    response_id: String,
    parent_history: Option<Arc<HistoryNode>>,
    turn_messages: Vec<Value>,
    responses: Arc<tokio::sync::Mutex<ResponseStore>>,
    store_response: bool,
    mut cancel_rx: watch::Receiver<bool>,
    active_guard: &mut ActiveResponseGuard,
    tap: &mut GatewayTelemetryTap,
) -> Result<(), String> {
    write_stream_head(stream, 200, "text/event-stream", None).await?;
    let model = request
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("local-model");
    let created = response_value(
        &response_id,
        model,
        "",
        Vec::new(),
        empty_response_usage(),
        "in_progress",
    );
    write_event(
        stream,
        "response.created",
        json!({"type":"response.created","response":created,"sequence_number":0}),
    )
    .await?;
    let mut state = ResponseStreamState::default();
    let mut pending = Vec::new();
    let mut pending_cursor = 0;
    let mut pending_scan_from = 0;
    let mut body_stream = response.bytes_stream();
    loop {
        let next = tokio::select! {
            biased;
            _ = lease.wait_cancelled() => {
                drop(body_stream);
                return send_cancelled_sse(stream, &mut state, &response_id, model).await;
            }
            _ = wait_cancelled(&mut cancel_rx) => {
                drop(body_stream);
                return send_cancelled_sse(stream, &mut state, &response_id, model).await;
            }
            chunk = body_stream.next() => chunk,
            _ = client_left(stream) => return Err("the client disconnected before the response finished".into()),
        };
        let Some(chunk) = next else { break };
        let chunk =
            chunk.map_err(|error| format!("Responses upstream SSE read failed: {error}"))?;
        pending.extend_from_slice(&chunk);
        if pending.len() > MAX_STREAM_PENDING_BYTES {
            return Err("upstream SSE line exceeded the 4 MiB limit".into());
        }
        while let Some(line) = take_sse_line(&pending, &mut pending_cursor, &mut pending_scan_from)
        {
            if let Some(value) = parse_sse_value(line) {
                tap.observe_value(&value);
                write_events(stream, state.apply(&value)).await?;
            }
        }
        if pending_cursor > 0 {
            pending.drain(..pending_cursor);
            pending_scan_from = pending_scan_from.saturating_sub(pending_cursor);
            pending_cursor = 0;
        }
    }
    if let Some(value) = parse_sse_value(&pending) {
        if !*cancel_rx.borrow() && !lease.is_cancelled() {
            tap.observe_value(&value);
            write_events(stream, state.apply(&value)).await?;
        }
    }
    // Atomically check whether `/cancel` already claimed this ID before storing
    // or emitting `"completed"`, preventing `200 cancelled` + stored `"completed"`.
    let (finish_events, completed) = {
        let mut store = responses.lock().await;
        active_guard.disarm();
        if *cancel_rx.borrow() || lease.is_cancelled() {
            drop(store);
            return send_cancelled_sse(stream, &mut state, &response_id, model).await;
        }
        let finish_events = state.finish();
        let assistant = store_response.then(|| state.assistant_message());
        let completed = response_value(
            &response_id,
            model,
            &state.text,
            std::mem::take(&mut state.output),
            state.usage.take().unwrap_or_else(empty_response_usage),
            "completed",
        );
        if let Some(assistant) = assistant {
            let history = HistoryNode::append(parent_history, turn_messages, assistant);
            remember_response(&mut store, response_id, completed.clone(), history);
        }
        (finish_events, completed)
    };
    write_events(stream, finish_events).await?;
    let event = state.event(json!({"type":"response.completed","response":completed}));
    write_events(stream, vec![event]).await?;
    tap.finish();
    stream
        .shutdown()
        .await
        .map_err(|error| format!("Responses SSE shutdown failed: {error}"))
}

#[derive(Default)]
pub(super) struct ResponseStreamState {
    pub(super) text: String,
    reasoning: String,
    usage: Option<Value>,
    pub(super) output: Vec<Value>,
    text_index: Option<usize>,
    reasoning_index: Option<usize>,
    tool_indices: Vec<(u64, usize)>,
    sequence_number: u64,
}

impl ResponseStreamState {
    fn event(&mut self, mut event: Value) -> Value {
        self.sequence_number += 1;
        event["sequence_number"] = json!(self.sequence_number);
        event
    }

    fn add_item(&mut self, item: Value, events: &mut Vec<Value>) -> usize {
        let index = self.output.len();
        events.push(
            self.event(
                json!({"type":"response.output_item.added","output_index":index,"item":item}),
            ),
        );
        self.output.push(item);
        index
    }

    pub(super) fn apply(&mut self, value: &Value) -> Vec<Value> {
        let mut events = Vec::new();
        if value.get("usage").is_some_and(Value::is_object) {
            self.usage = Some(response_usage(value));
        }
        let Some(delta) = value
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|items| items.first())
            .and_then(|choice| choice.get("delta"))
        else {
            return events;
        };
        if let Some(text) = delta
            .get("reasoning_content")
            .or_else(|| delta.get("reasoning"))
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
        {
            let index = match self.reasoning_index {
                Some(index) => index,
                None => {
                    let index = self.add_item(reasoning_item("", "in_progress"), &mut events);
                    self.reasoning_index = Some(index);
                    index
                }
            };
            self.reasoning.push_str(text);
            if let Value::String(summary) = &mut self.output[index]["summary"][0]["text"] {
                summary.push_str(text);
            }
            events.push(self.event(json!({"type":"response.reasoning_summary_text.delta",
                "item_id":self.output[index]["id"],"output_index":index,"summary_index":0,"delta":text})));
        }
        if let Some(text) = delta
            .get("content")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
        {
            let index = match self.text_index {
                Some(index) => index,
                None => {
                    let index = self.add_item(message_item("", "in_progress"), &mut events);
                    self.text_index = Some(index);
                    index
                }
            };
            self.text.push_str(text);
            if let Value::String(content) = &mut self.output[index]["content"][0]["text"] {
                content.push_str(text);
            }
            events.push(self.event(json!({"type":"response.output_text.delta",
                "item_id":self.output[index]["id"],"output_index":index,"content_index":0,"delta":text})));
        }
        if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
            for call in calls {
                let upstream_index = call.get("index").and_then(Value::as_u64).unwrap_or(0);
                let index = if let Some((_, index)) = self
                    .tool_indices
                    .iter()
                    .find(|(key, _)| *key == upstream_index)
                {
                    *index
                } else {
                    let initial = json!({"id":tool_call_id(call),"function":{
                        "name":call.get("function").and_then(|function| function.get("name")).and_then(Value::as_str).unwrap_or(""),
                        "arguments":""
                    }});
                    let index =
                        self.add_item(function_call_item(&initial, "in_progress"), &mut events);
                    self.tool_indices.push((upstream_index, index));
                    index
                };
                if let Some(id) = call
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty())
                {
                    self.output[index]["call_id"] = json!(id);
                }
                if let Some(name) = call
                    .get("function")
                    .and_then(|function| function.get("name"))
                    .and_then(Value::as_str)
                    .filter(|name| !name.is_empty())
                {
                    self.output[index]["name"] = json!(name);
                }
                if let Some(arguments) = call
                    .get("function")
                    .and_then(|function| function.get("arguments"))
                    .and_then(Value::as_str)
                    .filter(|arguments| !arguments.is_empty())
                {
                    if let Value::String(full) = &mut self.output[index]["arguments"] {
                        full.push_str(arguments);
                    }
                    events.push(self.event(json!({"type":"response.function_call_arguments.delta",
                        "item_id":self.output[index]["id"],"output_index":index,"delta":arguments})));
                }
            }
        }
        events
    }

    pub(super) fn finish(&mut self) -> Vec<Value> {
        let mut events = Vec::new();
        if self.text_index.is_none() && self.tool_indices.is_empty() {
            let index = self.add_item(message_item("", "in_progress"), &mut events);
            self.text_index = Some(index);
        }
        for index in 0..self.output.len() {
            self.output[index]["status"] = json!("completed");
            if self.output[index]["type"] == "function_call" {
                events.push(self.event(json!({"type":"response.function_call_arguments.done",
                    "item_id":self.output[index]["id"],"output_index":index,
                    "name":self.output[index]["name"],"arguments":self.output[index]["arguments"]})));
            }
            events.push(self.event(json!({"type":"response.output_item.done","output_index":index,"item":self.output[index]})));
        }
        events
    }

    pub(super) fn assistant_message(&self) -> Value {
        let mut assistant = json!({"role":"assistant","content":self.text});
        if !self.reasoning.is_empty() {
            assistant["reasoning_content"] = Value::String(self.reasoning.clone());
        }
        let calls: Vec<Value> = self
            .output
            .iter()
            .filter(|item| item["type"] == "function_call")
            .map(|item| {
                json!({"id":item["call_id"],"type":"function",
                "function":{"name":item["name"],"arguments":item["arguments"]}})
            })
            .collect();
        if !calls.is_empty() {
            assistant["tool_calls"] = Value::Array(calls);
        }
        assistant
    }
}
