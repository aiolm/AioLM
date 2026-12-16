//! App-owned verification for discovered local HTTP servers. This module reads
//! models and exercises the public protocol; it never starts, stops or claims
//! ownership of the server process and never infers capabilities from a name.
use crate::providers::sse::Framer;
#[cfg(test)]
use crate::providers::sse::EVENT_LIMIT;
use reqwest::{Client, Response, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    net::IpAddr,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const RESPONSE_LIMIT: usize = 2 * 1024 * 1024;
const MODEL_LIMIT: usize = 256;
const OUTPUT_LIMIT: usize = 4096;
const INSPECT_TIMEOUT: Duration = Duration::from_secs(2);
pub(crate) const MIN_CONTEXT_LENGTH: u64 = 256;
pub(crate) const MAX_CONTEXT_LENGTH: u64 = u32::MAX as u64;
const MODEL_CONTEXT_FIELDS: &[&str] = &[
    "max_model_len",
    "context_length",
    "max_context_length",
    "loaded_context_length",
    "context_window",
];
/// Both verification requests share this budget. Reasoning models think
/// before answering, so it covers two full sample budgets on modest hardware.
pub(crate) const VERIFY_SECS: u64 = 180;
const VERIFY_TIMEOUT: Duration = Duration::from_secs(VERIFY_SECS);
/// Reasoning models spend completion tokens before the visible answer; a
/// small cap ends them mid-thought with an empty reply.
const SAMPLE_MAX_TOKENS: u32 = 1024;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Model {
    pub id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct EndpointInfo {
    /// Canonical API root, including /v1. It contains no credentials or query.
    pub base_url: String,
    pub models: Vec<Model>,
}

// Do not derive Debug/Serialize: API keys are transient request data, not logs
// or registration metadata.
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProbeRequest {
    pub base_url: String,
    pub model: String,
    #[serde(default)]
    pub api_key: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct VerifiedCapabilities {
    pub text_generation: bool,
    pub streaming: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Verification {
    pub base_url: String,
    pub model: String,
    pub verified_at_unix_ms: u64,
    pub capabilities: VerifiedCapabilities,
    /// A protocol/sample check does not measure model quality, performance or
    /// image, audio, tools, embeddings or hardware compatibility.
    pub checks: Vec<String>,
}

/// Automatic discovery is limited to local services. Redirects and proxy use
/// are disabled too, so a local candidate cannot move this probe elsewhere.
/// An explicit remote connection belongs to the existing advanced flow.
pub fn normalize_base_url(base_url: &str) -> Result<String, crate::error::AppError> {
    if base_url.len() > 4096 || base_url.chars().any(char::is_control) {
        return Err(crate::error::AppError::validation(
            "invalid local server URL",
        ));
    }
    let mut url = Url::parse(base_url)
        .map_err(|_| crate::error::AppError::validation("invalid local server URL"))?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(crate::error::AppError::validation(
            "local server URL must be HTTP(S) without credentials, query or fragment",
        ));
    }
    let host = url.host_str().unwrap_or_default();
    let local = host.eq_ignore_ascii_case("localhost")
        || host
            .trim_matches(['[', ']'])
            .parse::<IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
    if !local {
        return Err(crate::error::AppError::validation(
            "automatic connection only inspects loopback servers",
        ));
    }
    let path = url.path().trim_end_matches('/');
    if path.ends_with("/models") || path.ends_with("/chat/completions") {
        return Err(crate::error::AppError::validation(
            "use the server or /v1 URL, not an individual API endpoint",
        ));
    }
    let api_path = if path.ends_with("/v1") {
        path.to_string()
    } else {
        format!("{path}/v1")
    };
    url.set_path(&api_path);
    Ok(url.to_string().trim_end_matches('/').to_string())
}

fn client() -> Result<Client, crate::error::AppError> {
    client_builder().build().map_err(|_| {
        crate::error::AppError::unavailable("could not create local verification client")
    })
}

fn client_builder() -> reqwest::ClientBuilder {
    Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_millis(750))
}

fn authenticated(
    request: reqwest::RequestBuilder,
    api_key: Option<&str>,
) -> Result<reqwest::RequestBuilder, crate::error::AppError> {
    match api_key.filter(|key| !key.is_empty()) {
        Some(key) if key.len() <= 16_384 && !key.chars().any(char::is_control) => {
            Ok(request.bearer_auth(key))
        }
        Some(_) => Err(crate::error::AppError::validation(
            "invalid server credential",
        )),
        None => Ok(request),
    }
}

async fn body(mut response: Response) -> Result<Vec<u8>, crate::error::AppError> {
    if !response.status().is_success() {
        return Err(crate::error::AppError::unavailable(format!(
            "local server returned HTTP {}; connection is unverified",
            response.status().as_u16()
        )));
    }
    if response
        .content_length()
        .is_some_and(|size| size > RESPONSE_LIMIT as u64)
    {
        return Err(crate::error::AppError::validation(
            "local verification response exceeds 2 MiB",
        ));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| {
        crate::error::AppError::unavailable("local verification response was interrupted")
    })? {
        if bytes.len().saturating_add(chunk.len()) > RESPONSE_LIMIT {
            return Err(crate::error::AppError::validation(
                "local verification response exceeds 2 MiB",
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn valid_model_id(id: &str) -> bool {
    !id.trim().is_empty() && id.len() <= 2048 && !id.chars().any(char::is_control)
}

pub(crate) fn valid_context_length(size: u64) -> Option<u64> {
    (MIN_CONTEXT_LENGTH..=MAX_CONTEXT_LENGTH)
        .contains(&size)
        .then_some(size)
}

fn json_context_length(value: Option<&Value>) -> Option<u64> {
    value.and_then(Value::as_u64).and_then(valid_context_length)
}

fn pick_entry<'a>(
    list: Option<&'a Value>,
    model: &str,
    keys: &[&str],
) -> Option<&'a serde_json::Map<String, Value>> {
    let entries: Vec<_> = list?
        .as_array()?
        .iter()
        .filter_map(Value::as_object)
        .collect();
    entries
        .iter()
        .copied()
        .find(|entry| {
            keys.iter()
                .any(|key| entry.get(*key).and_then(Value::as_str) == Some(model))
        })
        .or_else(|| (entries.len() == 1).then(|| entries[0]))
}

fn props_context_length(value: &Value) -> Option<u64> {
    json_context_length(value.pointer("/default_generation_settings/n_ctx"))
        .or_else(|| json_context_length(value.get("n_ctx")))
}

fn models_context_length(value: &Value, model: &str) -> Option<u64> {
    let listed = pick_entry(value.get("data"), model, &["id"])?;
    // Ignore trained maximums (e.g. meta.n_ctx_train): the engine may run less.
    MODEL_CONTEXT_FIELDS
        .iter()
        .find_map(|field| json_context_length(listed.get(*field)))
}

fn ps_context_length(value: &Value, model: &str) -> Option<u64> {
    let loaded = pick_entry(value.get("models"), model, &["model", "name"])?;
    json_context_length(loaded.get("context_length"))
}

async fn optional_json(client: &Client, url: &str, api_key: Option<&str>) -> Option<Value> {
    let request = authenticated(client.get(url), api_key).ok()?;
    let bytes = tokio::time::timeout(INSPECT_TIMEOUT, async {
        let response = request
            .send()
            .await
            .map_err(|_| crate::error::AppError::unavailable("context probe failed"))?;
        body(response).await
    })
    .await
    .ok()?
    .ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Probe the running upstream engine's configured context size, or `None`
/// when it does not report one. Never fails startup on missing or invalid data.
pub async fn context_length(base_url: &str, model: &str, api_key: Option<&str>) -> Option<u64> {
    let base_url = normalize_base_url(base_url).ok()?;
    if !valid_model_id(model) {
        return None;
    }
    let client = client().ok()?;
    let origin = base_url.strip_suffix("/v1").unwrap_or(&base_url);
    if let Some(props) = optional_json(&client, &format!("{origin}/props"), api_key).await {
        if let Some(size) = props_context_length(&props) {
            return Some(size);
        }
    }
    if let Some(listed) = optional_json(&client, &format!("{base_url}/models"), api_key).await {
        if let Some(size) = models_context_length(&listed, model) {
            return Some(size);
        }
    }
    let loaded = optional_json(&client, &format!("{origin}/api/ps"), api_key).await?;
    ps_context_length(&loaded, model)
}

fn parse_models(bytes: &[u8]) -> Result<Vec<Model>, crate::error::AppError> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| {
        crate::error::AppError::validation("local server did not return a JSON model list")
    })?;
    let data = value.get("data").and_then(Value::as_array).ok_or_else(|| {
        crate::error::AppError::validation("local server did not return an OpenAI model list")
    })?;
    if data.len() > MODEL_LIMIT {
        return Err(crate::error::AppError::validation(
            "local server model list exceeds 256 entries",
        ));
    }
    let mut seen = BTreeSet::new();
    let mut models = Vec::new();
    for item in data {
        let id = item
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| valid_model_id(id))
            .ok_or_else(|| {
                crate::error::AppError::validation(
                    "local server returned an invalid model identifier",
                )
            })?;
        if seen.insert(id.to_string()) {
            models.push(Model { id: id.to_string() });
        }
    }
    Ok(models)
}

async fn models(
    client: &Client,
    base_url: &str,
    api_key: Option<&str>,
) -> Result<Vec<Model>, crate::error::AppError> {
    let response = authenticated(client.get(format!("{base_url}/models")), api_key)?
        .send()
        .await
        .map_err(|error| {
            crate::error::AppError::new(
                if error.is_timeout() {
                    crate::error::ErrorKind::Timeout
                } else {
                    crate::error::ErrorKind::Unavailable
                },
                "local server did not answer model discovery",
            )
        })?;
    parse_models(&body(response).await?)
}

/// Listing models establishes a candidate only. An empty list is permitted and
/// must remain unverified until the user loads/selects an actual model.
pub async fn inspect_endpoint(
    base_url: &str,
    api_key: Option<&str>,
) -> Result<EndpointInfo, crate::error::AppError> {
    let base_url = normalize_base_url(base_url)?;
    let client = client()?;
    inspect_normalized_endpoint(&client, base_url, api_key).await
}

/// A single discovery/inspection operation may examine several listeners.
/// Share only its transport configuration; every endpoint still gets a fresh
/// bounded model request and no result survives the operation.
pub(super) struct EndpointInspector(Client);

impl EndpointInspector {
    pub(super) fn new() -> Result<Self, crate::error::AppError> {
        // Previously every inspection dropped its client and idle sockets.
        // Retain that boundary even when several inspections share a builder's
        // result: a later request must connect to the current listener.
        client_builder()
            .pool_max_idle_per_host(0)
            .build()
            .map(Self)
            .map_err(|_| {
                crate::error::AppError::unavailable("could not create local verification client")
            })
    }

    pub(super) async fn inspect(
        &self,
        base_url: &str,
        api_key: Option<&str>,
    ) -> Result<EndpointInfo, crate::error::AppError> {
        let base_url = normalize_base_url(base_url)?;
        inspect_normalized_endpoint(&self.0, base_url, api_key).await
    }
}

async fn inspect_normalized_endpoint(
    client: &Client,
    base_url: String,
    api_key: Option<&str>,
) -> Result<EndpointInfo, crate::error::AppError> {
    let models = tokio::time::timeout(INSPECT_TIMEOUT, models(client, &base_url, api_key))
        .await
        .map_err(|_| crate::error::AppError::timeout("local model discovery timed out"))??;
    Ok(EndpointInfo { base_url, models })
}

fn completion_text(bytes: &[u8], model: &str) -> Result<String, crate::error::AppError> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| {
        crate::error::AppError::validation("local server returned invalid completion JSON")
    })?;
    if value.get("model").and_then(Value::as_str) != Some(model) {
        return Err(crate::error::AppError::validation(
            "completion did not confirm the selected model identity",
        ));
    }
    let choices = value
        .get("choices")
        .and_then(Value::as_array)
        .filter(|choices| choices.len() == 1)
        .ok_or_else(|| {
            crate::error::AppError::validation("local completion did not contain one choice")
        })?;
    let choice = &choices[0];
    if choice.pointer("/message/role").and_then(Value::as_str) != Some("assistant")
        || !choice
            .get("finish_reason")
            .and_then(Value::as_str)
            .is_some_and(|reason| !reason.is_empty())
    {
        return Err(crate::error::AppError::validation(
            "local completion was not a finished assistant message",
        ));
    }
    let text = choice
        .pointer("/message/content")
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty() && text.len() <= OUTPUT_LIMIT)
        .ok_or_else(|| {
            crate::error::AppError::validation("local completion did not generate bounded text")
        })?;
    if value
        .pointer("/usage/completion_tokens")
        .and_then(Value::as_u64)
        == Some(0)
    {
        return Err(crate::error::AppError::validation(
            "local completion reported no generated tokens",
        ));
    }
    Ok(text.to_string())
}

#[derive(Default)]
struct StreamCheck {
    framing: Framer,
    output: String,
    reported_completion_tokens: Option<u64>,
    finished: bool,
    done: bool,
}

impl StreamCheck {
    fn event(
        &mut self,
        data: &str,
        event_type: Option<&str>,
        model: &str,
    ) -> Result<bool, crate::error::AppError> {
        if event_type == Some("error") {
            return Err(crate::error::AppError::validation(
                "local stream returned an SSE error event",
            ));
        }
        if data == "[DONE]" {
            if !self.finished || self.output.trim().is_empty() {
                return Err(crate::error::AppError::validation(
                    "local stream ended before completed text generation",
                ));
            }
            if self.reported_completion_tokens == Some(0) {
                return Err(crate::error::AppError::validation(
                    "local stream reported no generated tokens",
                ));
            }
            self.done = true;
            return Ok(true);
        }
        let value: Value = serde_json::from_str(data).map_err(|_| {
            crate::error::AppError::validation("local stream contained invalid completion JSON")
        })?;
        if value.get("model").and_then(Value::as_str) != Some(model) {
            return Err(crate::error::AppError::validation(
                "local stream did not confirm the selected model identity",
            ));
        }
        if let Some(tokens) = value
            .pointer("/usage/completion_tokens")
            .and_then(Value::as_u64)
        {
            self.reported_completion_tokens = Some(tokens);
        }
        let choices = value
            .get("choices")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                crate::error::AppError::validation(
                    "local stream did not contain completion choices",
                )
            })?;
        if choices.is_empty() {
            // An optional final usage frame is metadata, never generated text.
            return Ok(false);
        }
        if choices.len() != 1 || self.finished {
            return Err(crate::error::AppError::validation(
                "local stream contained unexpected completion choices",
            ));
        }
        let choice = &choices[0];
        if let Some(role) = choice.pointer("/delta/role") {
            if role.as_str() != Some("assistant") {
                return Err(crate::error::AppError::validation(
                    "local stream did not generate an assistant message",
                ));
            }
        }
        if let Some(content) = choice.pointer("/delta/content").filter(|v| !v.is_null()) {
            let content = content.as_str().ok_or_else(|| {
                crate::error::AppError::validation("local stream generated non-text content")
            })?;
            if self.output.len().saturating_add(content.len()) > OUTPUT_LIMIT {
                return Err(crate::error::AppError::validation(
                    "local verification stream generated too much text",
                ));
            }
            self.output.push_str(content);
        }
        if choice.get("finish_reason").is_some_and(|v| !v.is_null()) {
            if !choice
                .get("finish_reason")
                .and_then(Value::as_str)
                .is_some_and(|reason| !reason.is_empty())
            {
                return Err(crate::error::AppError::validation(
                    "local stream returned an invalid finish reason",
                ));
            }
            self.finished = true;
        }
        Ok(false)
    }

    fn push(&mut self, chunk: &[u8], model: &str) -> Result<(), crate::error::AppError> {
        // Keep semantic verification stricter than benchmark measurement, but
        // share the exact UTF-8, event framing and resource limits.
        let mut framing = std::mem::take(&mut self.framing);
        let result = framing.push(chunk, RESPONSE_LIMIT, |data, kind| {
            self.event(data, kind, model).map_err(|error| error.message)
        });
        self.framing = framing;
        result
            .map(|_| ())
            .map_err(crate::error::AppError::validation)
    }

    fn complete(self) -> Result<String, crate::error::AppError> {
        if !self.done {
            return Err(crate::error::AppError::unavailable(
                "local stream was interrupted before its terminator",
            ));
        }
        Ok(self.output)
    }
}

async fn stream(mut response: Response, model: &str) -> Result<String, crate::error::AppError> {
    if !response.status().is_success() {
        return Err(crate::error::AppError::unavailable(format!(
            "local streaming request returned HTTP {}; connection is unverified",
            response.status().as_u16()
        )));
    }
    if !response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.split(';')
                .next()
                .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("text/event-stream"))
        })
    {
        return Err(crate::error::AppError::validation(
            "local server did not return an event stream",
        ));
    }
    let mut check = StreamCheck::default();
    while let Some(chunk) = response.chunk().await.map_err(|_| {
        crate::error::AppError::unavailable("local completion stream was interrupted")
    })? {
        check.push(&chunk, model)?;
        // [DONE] is the application-level end. Drop the response here rather
        // than waiting forever for an otherwise valid keep-alive connection.
        if check.done {
            break;
        }
    }
    check.complete()
}

fn request_body(model: &str, streaming: bool) -> Value {
    json!({
        "model": model,
        "messages": [{"role":"user", "content":"What is 2 + 3? Reply with only the digit."}],
        "temperature": 0,
        "max_tokens": SAMPLE_MAX_TOKENS,
        "stream": streaming
    })
}

/// Verify the selected, currently loaded model with two bounded inference
/// requests. All checks must succeed; callers must never turn an error into a
/// ready registration. Cancelling/dropping this future closes its HTTP work.
pub async fn verify(request: ProbeRequest) -> Result<Verification, crate::error::AppError> {
    let base_url = normalize_base_url(&request.base_url)?;
    if !valid_model_id(&request.model) {
        return Err(crate::error::AppError::validation(
            "select a valid discovered model before verification",
        ));
    }
    let client = client()?;
    tokio::time::timeout(VERIFY_TIMEOUT, async {
        let available = models(&client, &base_url, request.api_key.as_deref()).await?;
        if !available.iter().any(|model| model.id == request.model) {
            return Err(crate::error::AppError::not_found(
                "selected model is no longer listed by this server",
            ));
        }
        let endpoint = format!("{base_url}/chat/completions");
        let response = authenticated(
            client
                .post(&endpoint)
                .json(&request_body(&request.model, false)),
            request.api_key.as_deref(),
        )?
        .send()
        .await
        .map_err(|error| {
            crate::error::AppError::new(
                if error.is_timeout() {
                    crate::error::ErrorKind::Timeout
                } else {
                    crate::error::ErrorKind::Unavailable
                },
                "local server did not answer text verification",
            )
        })?;
        let text = completion_text(&body(response).await?, &request.model)?;
        if text.trim() != "5" {
            return Err(crate::error::AppError::validation(
                "local model did not pass the short text sample; connection remains unverified",
            ));
        }
        let response = authenticated(
            client
                .post(&endpoint)
                .json(&request_body(&request.model, true)),
            request.api_key.as_deref(),
        )?
        .send()
        .await
        .map_err(|error| {
            crate::error::AppError::new(
                if error.is_timeout() {
                    crate::error::ErrorKind::Timeout
                } else {
                    crate::error::ErrorKind::Unavailable
                },
                "local server did not answer streaming verification",
            )
        })?;
        let text = stream(response, &request.model).await?;
        if text.trim() != "5" {
            return Err(crate::error::AppError::validation(
                "local model did not pass the streaming text sample; connection remains unverified",
            ));
        }
        Ok(Verification {
            base_url,
            model: request.model,
            verified_at_unix_ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|_| {
                    crate::error::AppError::internal("system clock is before the Unix epoch")
                })?
                .as_millis()
                .try_into()
                .map_err(|_| {
                    crate::error::AppError::internal(
                        "system clock exceeds verification timestamp range",
                    )
                })?,
            capabilities: VerifiedCapabilities {
                text_generation: true,
                streaming: true,
            },
            checks: vec![
                "model-listed".into(),
                "model-identity".into(),
                "text-sample".into(),
                "completed-event-stream".into(),
            ],
        })
    })
    .await
    .map_err(|_| {
        crate::error::AppError::timeout(
            "local inference verification timed out; connection remains unverified",
        )
    })?
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
        task::JoinHandle,
    };

    const MODEL: &str = "synthetic-model";

    fn model_list() -> String {
        json!({"data":[{"id":MODEL}]}).to_string()
    }

    fn completion(model: &str, text: &str) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "model":model,
            "choices":[{"message":{"role":"assistant","content":text},"finish_reason":"stop"}],
            "usage":{"completion_tokens":1}
        }))
        .unwrap()
    }

    fn events(model: &str) -> String {
        format!(
            "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
            json!({"model":model,"choices":[{"delta":{"role":"assistant","content":"5"},"finish_reason":null}]}),
            json!({"model":model,"choices":[{"delta":{},"finish_reason":"stop"}]})
        )
    }

    fn response(status: &str, kind: &str, data: &str) -> Vec<u8> {
        format!(
            "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{data}",
            data.len()
        )
        .into_bytes()
    }

    // Drain the complete request before checking for client EOF: one TCP read
    // can stop within the headers and leave request bytes on the socket.
    async fn read_request(socket: &mut TcpStream) -> Vec<u8> {
        let mut request = Vec::new();
        let mut chunk = [0_u8; 4096];
        loop {
            let n = socket.read(&mut chunk).await.unwrap();
            assert_ne!(n, 0, "incomplete fixture request");
            request.extend_from_slice(&chunk[..n]);
            assert!(request.len() <= 64 * 1024);
            if let Some(headers_end) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&request[..headers_end]);
                let length: usize = headers
                    .lines()
                    .find_map(|line| {
                        line.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .map(|v| v.trim().parse().unwrap())
                    })
                    .unwrap_or(0);
                if request.len() >= headers_end + 4 + length {
                    break;
                }
            }
        }
        request
    }

    async fn server(responses: Vec<Vec<u8>>) -> (String, JoinHandle<Vec<Vec<u8>>>) {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let mut requests = Vec::new();
            for response in responses {
                let (mut socket, _) = listener.accept().await.unwrap();
                let request = read_request(&mut socket).await;
                let optional_usage = request
                    .windows(4)
                    .position(|part| part == b"\r\n\r\n")
                    .and_then(|end| serde_json::from_slice::<Value>(&request[end + 4..]).ok())
                    .is_some_and(|body| body.get("stream_options").is_some());
                requests.push(request);
                if optional_usage {
                    socket
                        .write_all(&response_for_unsupported_usage())
                        .await
                        .unwrap();
                } else {
                    socket.write_all(&response).await.unwrap();
                }
                socket.shutdown().await.unwrap();
            }
            requests
        });
        (url, task)
    }

    fn response_for_unsupported_usage() -> Vec<u8> {
        response(
            "400 Bad Request",
            "application/json",
            "{\"error\":\"stream_options is unsupported\"}",
        )
    }

    #[tokio::test]
    async fn inspection_operations_reconnect_and_observe_live_endpoint_changes() {
        let inspector = EndpointInspector::new().unwrap();
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        let url = format!("http://{address}");
        let serving = tokio::spawn(async move {
            for count in [1, MODEL_LIMIT] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let request = String::from_utf8(read_request(&mut socket).await).unwrap();
                assert!(request.starts_with("GET /v1/models HTTP/1.1\r\n"));
                assert!(request.contains("authorization: Bearer synthetic-key\r\n"));
                let data = json!({"data": (0..count).map(|n| json!({"id":format!("model-{n}")})).collect::<Vec<_>>()}).to_string();
                socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{data}", data.len()).as_bytes()).await.unwrap();
                // A new operation-local request must not retain the old
                // listener's idle socket, even if the peer allows keep-alive.
                let mut byte = [0];
                assert_eq!(
                    tokio::time::timeout(Duration::from_secs(1), socket.read(&mut byte))
                        .await
                        .unwrap()
                        .unwrap(),
                    0
                );
            }
            // Keep ownership of the port across handler phases: releasing it
            // would let another parallel fixture claim it before replacement.
            listener
        });
        assert_eq!(
            inspector
                .inspect(&url, Some("synthetic-key"))
                .await
                .unwrap()
                .models
                .len(),
            1
        );
        assert_eq!(
            inspector
                .inspect(&url, Some("synthetic-key"))
                .await
                .unwrap()
                .models
                .len(),
            MODEL_LIMIT
        );
        let replacement = serving.await.unwrap();
        let task = tokio::spawn(async move {
            let (mut socket, _) = replacement.accept().await.unwrap();
            let request = read_request(&mut socket).await;
            assert!(request.starts_with(b"GET /v1/models HTTP/1.1\r\n"));
            socket
                .write_all(b"this listener is not HTTP\r\n")
                .await
                .unwrap();
        });
        assert!(inspector.inspect(&url, None).await.is_err());
        task.await.unwrap();
    }

    #[tokio::test]
    async fn dropping_inspection_closes_silent_work_and_allows_fresh_retry() {
        let inspector = EndpointInspector::new().unwrap();
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (accepted, started) = tokio::sync::oneshot::channel();
        let serving = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_request(&mut socket).await;
            assert!(request.starts_with(b"GET /v1/models HTTP/1.1\r\n"));
            accepted.send(()).unwrap();
            let mut byte = [0];
            assert_eq!(
                tokio::time::timeout(Duration::from_secs(1), socket.read(&mut byte))
                    .await
                    .unwrap()
                    .unwrap(),
                0
            );
            let (mut retry, _) = listener.accept().await.unwrap();
            let request = read_request(&mut retry).await;
            assert!(request.starts_with(b"GET /v1/models HTTP/1.1\r\n"));
            retry
                .write_all(&response("200 OK", "application/json", &model_list()))
                .await
                .unwrap();
        });
        {
            let operation = inspector.inspect(&url, None);
            tokio::pin!(operation);
            tokio::select! {
                _ = started => {},
                result = &mut operation => panic!("silent inspection unexpectedly settled: {result:?}"),
            }
        }
        assert_eq!(
            inspector.inspect(&url, None).await.unwrap().models[0].id,
            MODEL
        );
        serving.await.unwrap();
    }

    #[test]
    fn automatic_urls_are_loopback_without_credentials_or_redirect_targets() {
        for valid in [
            "http://127.0.0.1:3210",
            "http://[::1]:3210/v1/",
            "https://localhost:3210/api/",
        ] {
            assert!(normalize_base_url(valid).unwrap().ends_with("/v1"));
        }
        for invalid in [
            "http://example.invalid:3210",
            "http://192.0.2.1:3210",
            "http://localhost.example.invalid",
            "file:///tmp/model",
            "http://user:password@localhost",
            "http://localhost?token=secret",
            "http://localhost/#fragment",
            "http://localhost/v1/models",
            "http://localhost/v1/chat/completions",
        ] {
            assert!(normalize_base_url(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn discovered_model_ids_are_opaque_deduplicated_and_bounded() {
        assert_eq!(
            parse_models(br#"{"data":[{"id":"unfamiliar/model"},{"id":"unfamiliar/model"},{"id":"another"}]}"#).unwrap(),
            vec![Model { id:"unfamiliar/model".into() }, Model { id:"another".into() }]
        );
        assert!(parse_models(br#"{"data":[]}"#).unwrap().is_empty());
        assert!(parse_models(br#"{"data":[{"id":""}]}"#).is_err());
        assert!(parse_models(br#"{"data":[{"id":"a\nb"}]}"#).is_err());
        assert!(parse_models(br#"{"models":["unsupported-shape"]}"#).is_err());
        assert!(parse_models(
            &serde_json::to_vec(&json!({"data":vec![json!({"id":"x"});MODEL_LIMIT+1]})).unwrap()
        )
        .is_err());
    }

    #[test]
    fn completion_confirms_model_finished_text_and_nonzero_reported_usage() {
        assert_eq!(
            completion_text(&completion(MODEL, "5"), MODEL).unwrap(),
            "5"
        );
        assert!(completion_text(&completion("other-model", "5"), MODEL).is_err());
        assert!(completion_text(&completion(MODEL, ""), MODEL).is_err());
        let mut value: Value = serde_json::from_slice(&completion(MODEL, "5")).unwrap();
        value["usage"]["completion_tokens"] = json!(0);
        assert!(completion_text(&serde_json::to_vec(&value).unwrap(), MODEL).is_err());
        value["usage"]["completion_tokens"] = json!(1);
        value["choices"][0]["finish_reason"] = Value::Null;
        assert!(completion_text(&serde_json::to_vec(&value).unwrap(), MODEL).is_err());
    }

    #[test]
    fn stream_handles_every_byte_boundary_and_all_sse_line_endings() {
        for ending in ["\n", "\r\n", "\r"] {
            let data =
                format!("\u{feff}: keepalive\n{}", events("모델-unknown")).replace('\n', ending);
            let mut check = StreamCheck::default();
            for byte in data.as_bytes() {
                check.push(&[*byte], "모델-unknown").unwrap();
            }
            assert_eq!(check.complete().unwrap(), "5");
        }
    }

    #[test]
    fn stream_requires_finished_generation_then_terminator() {
        for invalid in [
            events(MODEL).trim_end_matches('\n').to_owned(),
            events(MODEL).strip_suffix('\n').unwrap().to_owned(),
            events(MODEL).replace("data: [DONE]\n\n", ""),
            "data: [DONE]\n\n".into(),
            format!(
                "data: {}\n\ndata: [DONE]\n\n",
                json!({"model":MODEL,"choices":[{"delta":{"content":"5"},"finish_reason":null}]})
            ),
            events("wrong-model"),
            "data: {\"error\":\"unavailable\"}\n\n".into(),
        ] {
            let mut check = StreamCheck::default();
            let result = check
                .push(invalid.as_bytes(), MODEL)
                .and_then(|()| check.complete());
            assert!(result.is_err());
        }
    }

    #[test]
    fn stream_does_not_treat_reasoning_or_tool_arguments_as_text() {
        let mut check = StreamCheck::default();
        let data = format!(
            "data: {}\n\ndata: [DONE]\n\n",
            json!({"model":MODEL,"choices":[{"delta":{"reasoning_content":"5","tool_calls":[{"function":{"arguments":"5"}}]},"finish_reason":"tool_calls"}]})
        );
        assert!(check.push(data.as_bytes(), MODEL).is_err());
    }

    #[test]
    fn stream_limits_unterminated_lines_events_and_output() {
        assert!(StreamCheck::default()
            .push(&vec![b'x'; EVENT_LIMIT + 1], MODEL)
            .is_err());
        let mut check = StreamCheck::default();
        let huge = format!(
            "data: {}\n\n",
            json!({"model":MODEL,"choices":[{"delta":{"content":"x".repeat(OUTPUT_LIMIT+1)}}]})
        );
        assert!(check.push(huge.as_bytes(), MODEL).is_err());
        let mut check = StreamCheck::default();
        let multiline = format!(
            "data: {}\ndata: {}\n",
            "x".repeat(EVENT_LIMIT / 2),
            "y".repeat(EVENT_LIMIT / 2 + 1)
        );
        assert!(check.push(multiline.as_bytes(), MODEL).is_err());
    }

    #[tokio::test]
    async fn inspection_lists_models_without_sending_an_inference_request() {
        let (url, task) = server(vec![response("200 OK", "application/json", &model_list())]).await;
        let info = inspect_endpoint(&url, None).await.unwrap();
        assert_eq!(info.models, vec![Model { id: MODEL.into() }]);
        let requests = task.await.unwrap();
        assert_eq!(requests.len(), 1);
        assert!(requests[0].starts_with(b"GET /v1/models HTTP/1.1"));
    }

    #[tokio::test]
    async fn verification_exercises_both_core_forms_when_optional_usage_is_rejected() {
        let (url, task) = server(vec![
            response("200 OK", "application/json", &model_list()),
            response(
                "200 OK",
                "application/json",
                std::str::from_utf8(&completion(MODEL, "5")).unwrap(),
            ),
            response("200 OK", "text/event-stream; charset=utf-8", &events(MODEL)),
        ])
        .await;
        let result = verify(ProbeRequest {
            base_url: url,
            model: MODEL.into(),
            api_key: Some("synthetic-credential".into()),
        })
        .await
        .unwrap();
        assert!(result.capabilities.text_generation && result.capabilities.streaming);
        assert_eq!(result.model, MODEL);
        assert!(result.verified_at_unix_ms > 0);
        let serialized = serde_json::to_string(&result).unwrap();
        assert!(!serialized.contains("synthetic-credential"));
        assert!(!serialized.contains("vision"));
        let requests = task.await.unwrap();
        for (index, request) in requests.iter().enumerate() {
            let request = std::str::from_utf8(request).unwrap();
            assert!(request
                .to_ascii_lowercase()
                .contains("authorization: bearer synthetic-credential"));
            if index > 0 {
                let body: Value =
                    serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
                assert_eq!(body["model"], MODEL);
                assert_eq!(body["stream"], index == 2);
                assert!(body.get("stream_options").is_none());
                assert!(!body.as_object().unwrap().contains_key("tools"));
            }
        }
    }

    /// A thinking model spends completion tokens on reasoning before its
    /// visible answer; a cap below that leaves the answer empty (`length`).
    #[tokio::test]
    async fn a_reasoning_model_gets_enough_budget_to_answer_after_thinking() {
        const REASONING_TOKENS: u64 = 200;
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let request = read_request(&mut socket).await;
                let body = request
                    .windows(4)
                    .position(|part| part == b"\r\n\r\n")
                    .and_then(|end| serde_json::from_slice::<Value>(&request[end + 4..]).ok());
                let reply = match body {
                    None => response("200 OK", "application/json", &model_list()),
                    Some(body) => {
                        let answers = body["max_tokens"].as_u64().unwrap() > REASONING_TOKENS;
                        let (content, finish) = if answers {
                            ("5", "stop")
                        } else {
                            ("", "length")
                        };
                        if body["stream"] == true {
                            let events = format!(
                                "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
                                json!({"model":MODEL,"choices":[{"delta":{"role":"assistant","reasoning_content":"Two plus three."},"finish_reason":null}]}),
                                json!({"model":MODEL,"choices":[{"delta":{"content":content},"finish_reason":finish}]})
                            );
                            response("200 OK", "text/event-stream", &events)
                        } else {
                            let completion = json!({
                                "model":MODEL,
                                "choices":[{"message":{"role":"assistant","reasoning_content":"Two plus three.","content":content},"finish_reason":finish}],
                                "usage":{"completion_tokens":REASONING_TOKENS + 1}
                            });
                            response("200 OK", "application/json", &completion.to_string())
                        }
                    }
                };
                socket.write_all(&reply).await.unwrap();
                socket.shutdown().await.unwrap();
            }
        });
        verify(ProbeRequest {
            base_url: url,
            model: MODEL.into(),
            api_key: None,
        })
        .await
        .unwrap();
        task.await.unwrap();
    }

    #[tokio::test]
    async fn missing_selected_model_stops_before_inference() {
        let (url, task) = server(vec![response(
            "200 OK",
            "application/json",
            "{\"data\":[]}",
        )])
        .await;
        let error = verify(ProbeRequest {
            base_url: url,
            model: MODEL.into(),
            api_key: None,
        })
        .await
        .unwrap_err();
        assert!(error.message.contains("no longer listed"));
        assert_eq!(error.kind, crate::error::ErrorKind::NotFound);
        assert_eq!(task.await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn incorrect_text_sample_never_becomes_verified() {
        let (url, task) = server(vec![
            response("200 OK", "application/json", &model_list()),
            response(
                "200 OK",
                "application/json",
                std::str::from_utf8(&completion(MODEL, "not 5")).unwrap(),
            ),
        ])
        .await;
        assert!(verify(ProbeRequest {
            base_url: url,
            model: MODEL.into(),
            api_key: None
        })
        .await
        .unwrap_err()
        .message
        .contains("sample"));
        assert_eq!(task.await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn local_redirect_is_not_followed() {
        let (url, task) = server(vec![b"HTTP/1.1 302 Found\r\nLocation: http://example.invalid/v1/models\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()]).await;
        assert!(inspect_endpoint(&url, None)
            .await
            .unwrap_err()
            .message
            .contains("HTTP 302"));
        task.await.unwrap();
    }

    #[tokio::test]
    async fn oversized_content_length_stops_without_reading_the_body() {
        let (url, task) = server(vec![format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", RESPONSE_LIMIT+1).into_bytes()]).await;
        assert!(inspect_endpoint(&url, None)
            .await
            .unwrap_err()
            .message
            .contains("exceeds"));
        task.await.unwrap();
    }

    #[tokio::test]
    async fn discovery_deadline_covers_a_response_body_that_never_finishes() {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let fixture = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buffer = [0; 4096];
            assert!(socket.read(&mut buffer).await.unwrap() > 0);
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{").await.unwrap();
            tokio::time::sleep(Duration::from_secs(10)).await;
        });
        let error = inspect_endpoint(&url, None).await.unwrap_err();
        assert!(error.message.contains("timed out"));
        assert_eq!(error.kind, crate::error::ErrorKind::Timeout);
        fixture.abort();
    }

    #[tokio::test]
    async fn a_valid_done_event_does_not_wait_for_socket_close() {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let fixture = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buffer = [0; 4096];
            assert!(socket.read(&mut buffer).await.unwrap() > 0);
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n").await.unwrap();
            let data = events(MODEL);
            socket
                .write_all(format!("{:x}\r\n{data}\r\n", data.len()).as_bytes())
                .await
                .unwrap();
            // Leave the HTTP body open: [DONE] is the completion boundary.
            tokio::time::sleep(Duration::from_secs(10)).await;
        });
        let response = client().unwrap().get(url).send().await.unwrap();
        let text = tokio::time::timeout(Duration::from_secs(1), stream(response, MODEL))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(text, "5");
        fixture.abort();
    }

    #[tokio::test]
    async fn context_length_prefers_props_and_stops_probing_early() {
        let (url, task) = server(vec![response(
            "200 OK",
            "application/json",
            &json!({"default_generation_settings":{"n_ctx":524_288},"n_ctx":16_384}).to_string(),
        )])
        .await;
        assert_eq!(
            context_length(&url, MODEL, Some("synthetic-key")).await,
            Some(524_288)
        );
        let requests = task.await.unwrap();
        assert_eq!(requests.len(), 1);
        let head = String::from_utf8(requests[0].clone()).unwrap();
        assert!(head.starts_with("GET /props HTTP/1.1\r\n"));
        assert!(head.contains("authorization: Bearer synthetic-key\r\n"));

        let (url, task) = server(vec![response(
            "200 OK",
            "application/json",
            &json!({"n_ctx":32_768}).to_string(),
        )])
        .await;
        assert_eq!(context_length(&url, MODEL, None).await, Some(32_768));
        assert_eq!(task.await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn context_length_falls_back_to_matching_models_entry_and_ignores_trained_max() {
        for (field, expected) in [
            ("max_model_len", 8192_u64),
            ("context_length", 16_384),
            ("max_context_length", 32_768),
            ("loaded_context_length", 65_536),
            ("context_window", 131_072),
        ] {
            let mut match_entry = serde_json::Map::from_iter([("id".into(), json!(MODEL))]);
            match_entry.insert(field.into(), json!(expected));
            let models_body = json!({
                "data": [
                    {"id": "other-model", "max_model_len": 1024},
                    Value::Object(match_entry),
                ]
            })
            .to_string();
            let (url, task) = server(vec![
                response("404 Not Found", "text/plain", "not found"),
                response("200 OK", "application/json", &models_body),
            ])
            .await;
            assert_eq!(context_length(&url, MODEL, None).await, Some(expected));
            let requests = task.await.unwrap();
            assert_eq!(requests.len(), 2);
            assert!(requests[1].starts_with(b"GET /v1/models HTTP/1.1\r\n"));
        }

        // Invalid /props values fall through, and meta.n_ctx_train is ignored.
        let (url, task) = server(vec![
            response(
                "200 OK",
                "application/json",
                &json!({"default_generation_settings":{"n_ctx":128},"n_ctx":0}).to_string(),
            ),
            response(
                "200 OK",
                "application/json",
                &json!({"data":[{"id":MODEL,"meta":{"n_ctx_train":131_072}}]}).to_string(),
            ),
            response("404 Not Found", "text/plain", "not found"),
        ])
        .await;
        assert_eq!(context_length(&url, MODEL, None).await, None);
        assert_eq!(task.await.unwrap().len(), 3);
    }

    #[tokio::test]
    async fn context_length_falls_back_to_api_ps_and_rejects_bad_inputs_or_responses() {
        let (url, task) = server(vec![
            response("404 Not Found", "text/plain", "not found"),
            response(
                "200 OK",
                "application/json",
                &json!({"data":[{"id":MODEL}]}).to_string(),
            ),
            response(
                "200 OK",
                "application/json",
                &json!({
                    "models": [
                        {"name": "other-model", "model": "other-model", "context_length": 4096},
                        {"name": MODEL, "model": "alias", "context_length": 24_576},
                    ]
                })
                .to_string(),
            ),
        ])
        .await;
        assert_eq!(context_length(&url, MODEL, None).await, Some(24_576));
        let requests = task.await.unwrap();
        assert_eq!(requests.len(), 3);
        assert!(requests[2].starts_with(b"GET /api/ps HTTP/1.1\r\n"));

        // Redirects and out-of-range values yield None.
        let (url, task) = server(vec![
            b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1/props\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec(),
            response(
                "200 OK",
                "application/json",
                &json!({"data":[{"id":MODEL,"context_length":u64::MAX}]}).to_string(),
            ),
            response(
                "200 OK",
                "application/json",
                &json!({"models":[{"model":MODEL,"context_length":100}]}).to_string(),
            ),
        ])
        .await;
        assert_eq!(context_length(&url, MODEL, None).await, None);
        assert_eq!(task.await.unwrap().len(), 3);

        // Non-loopback URLs and unreachable ports return None without erroring.
        assert_eq!(
            context_length("https://example.invalid/v1", MODEL, None).await,
            None
        );
        let closed_listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let closed_url = format!("http://{}/v1", closed_listener.local_addr().unwrap());
        drop(closed_listener);
        assert_eq!(context_length(&closed_url, MODEL, None).await, None);
    }
}
