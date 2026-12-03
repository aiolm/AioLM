//! Loopback API listener owned by the app, independent of any model process.
//!
//! One listener serves the OpenAI routes, the Anthropic `/v1/messages` route
//! and the Responses routes. It authenticates callers with an app-lifetime key
//! that is unrelated to the private key of any model process, and resolves the
//! model process for every request at request time (see `routing`), so models
//! can be loaded, unloaded or replaced while the listener keeps running.
#[cfg(test)]
mod api_tests;
mod http;
mod multipart;
mod anthropic;
mod responses;
mod routing;

use anthropic::{handle_messages, tool_call_id};
use responses::{chrono_like_timestamp, handle_responses};
#[cfg(test)]
use anthropic::{anthropic_to_openai, content_blocks_to_openai, openai_to_anthropic, OpenAiStream};
#[cfg(test)]
use responses::{
    openai_assistant_message, openai_to_responses, response_content_to_openai, response_value,
    responses_input_to_openai, responses_to_openai, ResponseStreamState,
};

pub use routing::ModelSource;

use crate::error::AppError;
use futures_util::StreamExt;
#[cfg(test)]
use http::read_request;
use http::{
    allowed_origin, discard_unread, read_body, read_head, with_cors_origin, write_api_error,
    write_event, write_json_response, write_preflight, write_stream_head, Api, ApiError, Head,
    Request,
};
use routing::{Lease, RouteError};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
#[cfg(test)]
use tokio::task::JoinHandle;
use tokio::{
    io::AsyncWriteExt,
    net::{TcpListener, TcpStream},
    sync::{watch, Notify, Semaphore},
    task::JoinSet,
};

const MAX_UPSTREAM_JSON_BYTES: usize = 8 * 1024 * 1024;
const MAX_CONNECTIONS: usize = 64;
const MAX_STREAM_PENDING_BYTES: usize = 4 * 1024 * 1024;
/// A non-streaming generation sends nothing until it finishes, so this idle
/// bound has to outlast the longest request a model process accepts (its own
/// `--timeout` defaults to one hour).
const UPSTREAM_READ_TIMEOUT: Duration = Duration::from_secs(3600);

fn upstream_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| build_upstream_client(UPSTREAM_READ_TIMEOUT))
}

fn build_upstream_client(read_timeout: Duration) -> reqwest::Client {
    // This gateway targets the managed loopback server. Preserve connection pooling
    // and bound stalled reads without limiting the duration of an active stream.
    reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(read_timeout)
        .build()
        .expect("static gateway client configuration must be valid")
}

async fn bounded_upstream_bytes(
    response: reqwest::Response,
    limit: usize,
) -> Result<Vec<u8>, AppError> {
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(AppError::unavailable(format!(
            "OpenAI upstream response exceeds the {limit} byte limit"
        )));
    }
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| {
            let message = format!("OpenAI upstream response read failed: {error}");
            if error.is_timeout() {
                AppError::timeout(message)
            } else {
                AppError::unavailable(message)
            }
        })?;
        if bytes.len().saturating_add(chunk.len()) > limit {
            return Err(AppError::unavailable(format!(
                "OpenAI upstream response exceeds the {limit} byte limit"
            )));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn bounded_upstream_text(response: reqwest::Response) -> String {
    bounded_upstream_bytes(response, 2 * 1024 * 1024)
        .await
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        .unwrap_or_else(|_| "upstream returned an oversized or unreadable error".into())
}

async fn bounded_upstream_json(response: reqwest::Response) -> Result<Value, String> {
    let bytes = bounded_upstream_bytes(response, MAX_UPSTREAM_JSON_BYTES).await?;
    serde_json::from_slice(&bytes)
        .map_err(|error| format!("invalid OpenAI upstream response: {error}"))
}

/// A running API listener. Stopping it closes the socket and every open
/// connection; it never touches a model process.
pub struct GatewayHandle {
    pub port: u16,
    shutdown: Arc<Notify>,
    task: crate::procutil::OwnedTask<()>,
}

impl GatewayHandle {
    pub fn is_running(&self) -> bool {
        !self.task.is_finished()
    }

    /// Drop the listener and its connections without waiting, for the exit path.
    pub fn abort(&self) {
        self.task.abort();
    }
}

const MAX_RESPONSES: usize = 128;

/// Return one complete SSE line and advance both the line start (`cursor`) and
/// newline search cursor (`scan_from`) without rescanning bytes already known
/// to contain no newline. The caller compacts the consumed prefix once per
/// chunk and shifts `scan_from` by the drained length.
fn take_sse_line<'a>(
    pending: &'a [u8],
    cursor: &mut usize,
    scan_from: &mut usize,
) -> Option<&'a [u8]> {
    let start = (*scan_from).max(*cursor);
    let Some(relative) = pending[start..].iter().position(|byte| *byte == b'\n') else {
        *scan_from = pending.len();
        return None;
    };
    let end = start + relative;
    let line = pending[*cursor..end]
        .strip_suffix(b"\r")
        .unwrap_or(&pending[*cursor..end]);
    *cursor = end + 1;
    *scan_from = *cursor;
    Some(line)
}

fn parse_sse_value(line: &[u8]) -> Option<Value> {
    let line = String::from_utf8_lossy(line);
    let data = line.trim().strip_prefix("data:")?.trim();
    serde_json::from_str(data).ok()
}

struct HistoryNode {
    parent: Option<Arc<HistoryNode>>,
    turn: Vec<Value>,
}

impl HistoryNode {
    fn append(
        parent: Option<Arc<HistoryNode>>,
        mut turn: Vec<Value>,
        assistant: Value,
    ) -> Arc<Self> {
        turn.push(assistant);
        Arc::new(Self { parent, turn })
    }

    fn flatten(&self) -> Vec<Value> {
        let mut nodes = Vec::new();
        let mut current = Some(self);
        let mut capacity = 0;
        while let Some(node) = current {
            capacity += node.turn.len();
            nodes.push(node);
            current = node.parent.as_deref();
        }
        let mut messages = Vec::with_capacity(capacity);
        for node in nodes.into_iter().rev() {
            messages.extend(node.turn.iter().cloned());
        }
        messages
    }
}

impl Drop for HistoryNode {
    fn drop(&mut self) {
        let mut parent = self.parent.take();
        // Detach unique ancestors before each node drops so a deep chain does
        // not recurse through Arc's field destructor. `into_inner` consumes a
        // non-unique Arc without a separate failed-unwrapping drop race.
        while let Some(node) = parent {
            match Arc::into_inner(node) {
                Some(mut owned) => parent = owned.parent.take(),
                None => break,
            }
        }
    }
}

#[derive(Clone)]
struct StoredResponse {
    response: Value,
    history: Arc<HistoryNode>,
}

#[derive(Default)]
struct ResponseStore {
    entries: HashMap<String, StoredResponse>,
    order: VecDeque<String>,
}

impl ResponseStore {
    fn get(&self, id: &str) -> Option<&StoredResponse> {
        self.entries.get(id)
    }

    fn insert(&mut self, id: String, value: StoredResponse) {
        if self.entries.contains_key(&id) {
            self.order.retain(|existing| existing != &id);
        }
        self.order.push_back(id.clone());
        self.entries.insert(id, value);
        while self.entries.len() > MAX_RESPONSES {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            self.entries.remove(&oldest);
        }
    }

    fn remove(&mut self, id: &str) -> Option<StoredResponse> {
        let removed = self.entries.remove(id);
        if removed.is_some() {
            self.order.retain(|existing| existing != id);
        }
        removed
    }
}

struct ActiveResponseGuard {
    active: Arc<std::sync::Mutex<HashMap<String, watch::Sender<bool>>>>,
    id: String,
    armed: bool,
}

impl ActiveResponseGuard {
    fn register(
        active: &Arc<std::sync::Mutex<HashMap<String, watch::Sender<bool>>>>,
        id: &str,
        tx: watch::Sender<bool>,
    ) -> Self {
        active
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(id.to_owned(), tx);
        Self {
            active: Arc::clone(active),
            id: id.to_owned(),
            armed: true,
        }
    }

    fn disarm(&mut self) {
        if self.armed {
            self.armed = false;
            self.active
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .remove(&self.id);
        }
    }
}

impl Drop for ActiveResponseGuard {
    fn drop(&mut self) {
        self.disarm();
    }
}

/// Shared external API key read on every incoming request. Replacing the
/// inner key updates any running listener immediately without rebinding.
#[derive(Clone)]
pub struct ApiKey(Arc<std::sync::RwLock<Arc<str>>>);

impl ApiKey {
    pub fn new(value: Arc<str>) -> Self {
        Self(Arc::new(std::sync::RwLock::new(value)))
    }

    pub fn current(&self) -> Arc<str> {
        self.0
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    pub fn replace(&self, next: Arc<str>) {
        *self.0.write().unwrap_or_else(|error| error.into_inner()) = next;
    }
}

impl From<Arc<str>> for ApiKey {
    fn from(value: Arc<str>) -> Self {
        Self::new(value)
    }
}

impl From<&str> for ApiKey {
    fn from(value: &str) -> Self {
        Self::new(Arc::from(value))
    }
}

struct Ctx {
    models: ModelSource,
    api_key: ApiKey,
    responses: Arc<tokio::sync::Mutex<ResponseStore>>,
    active_responses: Arc<std::sync::Mutex<HashMap<String, watch::Sender<bool>>>>,
}

/// Bind `127.0.0.1:port` (`0` picks a free port) and serve until stopped.
/// `api_key` is what clients must present; it is never logged.
pub async fn start(
    models: ModelSource,
    api_key: impl Into<ApiKey>,
    port: u16,
) -> Result<GatewayHandle, AppError> {
    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|error| {
            AppError::unavailable(format!(
                "cannot listen on 127.0.0.1:{port}: {error}. Choose another API port in Settings or close the program using it."
            ))
        })?;
    let port = listener
        .local_addr()
        .map_err(|error| {
            AppError::unavailable(format!("cannot inspect the API listener address: {error}"))
        })?
        .port();
    let shutdown = Arc::new(Notify::new());
    let ctx = Arc::new(Ctx {
        models,
        api_key: api_key.into(),
        responses: Arc::new(tokio::sync::Mutex::new(ResponseStore::default())),
        active_responses: Arc::new(std::sync::Mutex::new(HashMap::new())),
    });
    let task = tokio::spawn(run(listener, ctx, Arc::clone(&shutdown)));
    Ok(GatewayHandle {
        port,
        shutdown,
        task: task.into(),
    })
}

pub async fn stop(handle: GatewayHandle) {
    handle.shutdown.notify_one();
    let _ = handle.task.await;
}

async fn run(listener: TcpListener, ctx: Arc<Ctx>, shutdown: Arc<Notify>) {
    let mut connections = JoinSet::new();
    let permits = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    loop {
        tokio::select! {
            _ = shutdown.notified() => break,
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) => {
                    if let Ok(permit) = Arc::clone(&permits).try_acquire_owned() {
                        let ctx = Arc::clone(&ctx);
                        connections.spawn(async move {
                            let _permit = permit;
                            handle_connection(stream, ctx).await;
                        });
                    }
                }
                // Out of descriptors and the like: back off instead of spinning.
                Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            },
            Some(_) = connections.join_next(), if !connections.is_empty() => {}
        }
    }
    drop(listener);
    // Aborting drops each connection's model lease, so nothing keeps counting
    // as an active request once the listener is gone.
    connections.abort_all();
    while connections.join_next().await.is_some() {}
}

enum Failure {
    /// Nothing has been written yet; the caller renders this to the client.
    Api(ApiError),
    /// The connection failed or a stream broke after its head was sent, so
    /// there is nobody left to tell.
    Connection,
}

impl From<ApiError> for Failure {
    fn from(error: ApiError) -> Self {
        Self::Api(error)
    }
}

impl From<String> for Failure {
    fn from(_: String) -> Self {
        Self::Connection
    }
}

type Handled = Result<(), Failure>;

async fn handle_connection(mut stream: TcpStream, ctx: Arc<Ctx>) {
    let _ = stream.set_nodelay(true);
    let head = match read_head(&mut stream).await {
        Ok(head) => head,
        Err(error) => {
            let _ = write_api_error(&mut stream, Api::OpenAi, &error).await;
            discard_unread(&mut stream).await;
            return;
        }
    };
    if !head
        .headers
        .get("host")
        .is_some_and(|host| is_loopback_host(host))
    {
        let error = ApiError::new(
            421,
            "misdirected_request",
            "Host must name a loopback address",
        );
        let _ = write_api_error(&mut stream, Api::OpenAi, &error).await;
        discard_unread(&mut stream).await;
        return;
    }
    if head.method == "OPTIONS" && head.headers.contains_key("access-control-request-method") {
        let _ = write_preflight(&mut stream, &head.headers).await;
        return;
    }
    let origin = allowed_origin(&head.headers);
    with_cors_origin(origin, serve(stream, ctx, head)).await;
}

async fn serve(mut stream: TcpStream, ctx: Arc<Ctx>, head: Head) {
    let api = if head.path == "/v1/messages" || head.path.starts_with("/v1/messages/") {
        Api::Anthropic
    } else {
        Api::OpenAi
    };
    // Authenticate before reading the body, so a caller without the key cannot
    // make the app buffer what it sends.
    let expected_key = ctx.api_key.current();
    if !authorized(&head.headers, &expected_key) {
        let error = ApiError::new(
            401,
            "invalid_api_key",
            "missing or invalid API key; send it as `Authorization: Bearer <key>` or `x-api-key`",
        );
        let _ = write_api_error(&mut stream, api, &error).await;
        discard_unread(&mut stream).await;
        return;
    }
    let request = match read_body(&mut stream, head).await {
        Ok(request) => request,
        Err(error) => {
            let _ = write_api_error(&mut stream, api, &error).await;
            return;
        }
    };
    if let Err(Failure::Api(error)) = route(&mut stream, &ctx, request).await {
        let _ = write_api_error(&mut stream, api, &error).await;
    }
}

fn is_loopback_host(value: &str) -> bool {
    let allowed = |host: &str| {
        host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost") || host == "[::1]"
    };
    allowed(value)
        || value.rsplit_once(':').is_some_and(|(host, port)| {
            allowed(host)
                && !port.is_empty()
                && port.bytes().all(|byte| byte.is_ascii_digit())
                && port.parse::<u16>().is_ok()
        })
}

fn constant_time_eq(left: &str, right: &str) -> bool {
    let mut difference = left.len() ^ right.len();
    for (index, byte) in right.bytes().enumerate() {
        difference |= usize::from(byte ^ left.as_bytes().get(index).copied().unwrap_or(0));
    }
    difference == 0
}

/// The app-lifetime key, presented as a Bearer token (OpenAI style) or as
/// `x-api-key` (Anthropic style). While the key is empty the user has removed
/// it on purpose, so every request is admitted: with any value, or without
/// either header.
fn authorized(headers: &HashMap<String, String>, key: &str) -> bool {
    if key.is_empty() {
        return true;
    }
    let bearer = headers.get("authorization").and_then(|value| {
        let (scheme, token) = value.split_once(' ')?;
        scheme.eq_ignore_ascii_case("bearer").then(|| token.trim())
    });
    [bearer, headers.get("x-api-key").map(String::as_str)]
        .into_iter()
        .flatten()
        .any(|presented| constant_time_eq(presented, key))
}

/// Resolves once the client has closed its side of the connection. The request
/// has been read in full and every response ends the connection, so nothing
/// more is expected from the client; stray bytes are ignored.
async fn client_left(client: &TcpStream) {
    let mut probe = [0_u8; 1];
    loop {
        match client.peek(&mut probe).await {
            Ok(0) | Err(_) => return,
            Ok(_) => tokio::time::sleep(Duration::from_millis(250)).await,
        }
    }
}

fn model_unloaded_error() -> ApiError {
    ApiError::new(
        503,
        "model_unloaded",
        "the model was unloaded before the response finished",
    )
}

/// Wait for `work` unless the client disconnects first or the model is
/// manually unloaded before response headers are written.
async fn unless_client_or_unloaded<F: std::future::Future>(
    client: &TcpStream,
    lease: &Lease,
    work: F,
) -> Result<F::Output, Failure> {
    tokio::select! {
        biased;
        _ = lease.wait_cancelled() => Err(model_unloaded_error().into()),
        output = work => Ok(output),
        _ = client_left(client) => Err(Failure::Connection),
    }
}

/// Wait for streamed chunks unless the client disconnects or the model unloads.
async fn unless_stream_ended<F: std::future::Future>(
    client: &TcpStream,
    lease: &Lease,
    work: F,
) -> Result<F::Output, String> {
    tokio::select! {
        biased;
        _ = lease.wait_cancelled() => Err("the model was unloaded before the response finished".into()),
        output = work => Ok(output),
        _ = client_left(client) => Err("the client disconnected before the response finished".into()),
    }
}

async fn route(stream: &mut TcpStream, ctx: &Ctx, request: Request) -> Handled {
    let method = request.method.clone();
    let path = request.path.clone();
    match (method.as_str(), path.as_str()) {
        ("GET", "/v1/models") => list_models(stream, ctx).await,
        ("GET", path) if path.starts_with("/v1/models/") => {
            get_model(stream, ctx, &path["/v1/models/".len()..]).await
        }
        ("POST", "/v1/chat/completions") => {
            proxy_openai(stream, ctx, request, "chat/completions").await
        }
        ("POST", "/v1/completions") => proxy_openai(stream, ctx, request, "completions").await,
        ("POST", "/v1/embeddings") => proxy_openai(stream, ctx, request, "embeddings").await,
        ("POST", "/v1/audio/transcriptions") => {
            proxy_audio(stream, ctx, request, "audio/transcriptions").await
        }
        ("POST", "/v1/audio/translations") => {
            proxy_audio(stream, ctx, request, "audio/translations").await
        }
        ("POST", "/v1/messages") => handle_messages(stream, ctx, request).await,
        (_, "/v1/responses") => handle_responses(stream, ctx, request).await,
        (_, path) if path.starts_with("/v1/responses/") => {
            handle_responses(stream, ctx, request).await
        }
        (_, path) if path.starts_with("/v1/models/") => Err(ApiError::new(
            405,
            "method_not_allowed",
            format!("{path} does not support {method}"),
        )
        .into()),
        (
            _,
            "/v1/models"
            | "/v1/chat/completions"
            | "/v1/completions"
            | "/v1/embeddings"
            | "/v1/audio/transcriptions"
            | "/v1/audio/translations"
            | "/v1/messages",
        ) => Err(ApiError::new(
            405,
            "method_not_allowed",
            format!("{path} does not support {method}"),
        )
        .into()),
        _ => Err(ApiError::new(404, "not_found", format!("unknown route {method} {path}")).into()),
    }
}

fn requested_model(body: &Value) -> Result<Option<&str>, ApiError> {
    let Some(object) = body.as_object() else {
        return Err(ApiError::new(
            400,
            "invalid_request",
            "request body must be a JSON object",
        ));
    };
    match object.get("model") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(name)) => Ok(Some(name)),
        Some(_) => Err(
            ApiError::new(400, "invalid_request", "`model` must be a string").with_param("model"),
        ),
    }
}

fn upstream_post(lease: &Lease, endpoint: &str) -> reqwest::RequestBuilder {
    upstream_client()
        .post(format!(
            "{}/{endpoint}",
            lease.upstream().trim_end_matches('/')
        ))
        .header("Authorization", format!("Bearer {}", lease.upstream_key()))
}

/// Report a model process that could not be reached without naming its
/// private loopback port.
fn upstream_failure(error: reqwest::Error) -> ApiError {
    let error = error.without_url();
    if error.is_timeout() {
        ApiError::new(
            504,
            "upstream_timeout",
            "the model process did not answer in time",
        )
    } else {
        ApiError::new(
            502,
            "upstream_unavailable",
            format!("the model process could not be reached: {error}"),
        )
    }
}

fn percent_decode(raw: &str) -> Result<String, ApiError> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(ApiError::new(
                    400,
                    "invalid_request",
                    "malformed percent-encoding in model path",
                ));
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).map_err(|_| {
                ApiError::new(
                    400,
                    "invalid_request",
                    "malformed percent-encoding in model path",
                )
            })?;
            let byte = u8::from_str_radix(hex, 16).map_err(|_| {
                ApiError::new(
                    400,
                    "invalid_request",
                    "malformed percent-encoding in model path",
                )
            })?;
            out.push(byte);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| {
        ApiError::new(
            400,
            "invalid_request",
            "model path must decode to valid UTF-8",
        )
    })
}

async fn list_models(stream: &mut TcpStream, ctx: &Ctx) -> Handled {
    let created = chrono_like_timestamp();
    let data: Vec<Value> = ctx
        .models
        .snapshot()
        .ready
        .iter()
        .map(|candidate| {
            json!({"id":candidate.advertised,"object":"model","created":created,"owned_by":"aiolm"})
        })
        .collect();
    write_json_response(stream, 200, json!({"object":"list","data":data})).await?;
    Ok(())
}

async fn get_model(stream: &mut TcpStream, ctx: &Ctx, raw_id: &str) -> Handled {
    let model_id = percent_decode(raw_id)?;
    let catalog = ctx.models.snapshot();
    if let Some(candidate) = catalog
        .ready
        .iter()
        .find(|candidate| !model_id.is_empty() && candidate.advertised == model_id)
    {
        write_json_response(
            stream,
            200,
            json!({
                "id": candidate.advertised,
                "object": "model",
                "created": chrono_like_timestamp(),
                "owned_by": "aiolm"
            }),
        )
        .await?;
        return Ok(());
    }
    Err(ApiError::new(
        404,
        "model_not_found",
        format!("the model `{model_id}` is not loaded"),
    )
    .with_param("model")
    .into())
}

/// Relay an OpenAI request untouched to the model it names and relay the
/// answer back as it arrives: status, body and SSE chunks all pass through,
/// including the model process's own error responses.
async fn proxy_openai(
    stream: &mut TcpStream,
    ctx: &Ctx,
    request: Request,
    endpoint: &str,
) -> Handled {
    let mut parsed: Value = serde_json::from_slice(&request.body).map_err(|error| {
        ApiError::new(
            400,
            "invalid_json",
            format!("request body is not valid JSON: {error}"),
        )
    })?;
    // The lease counts this request as active on its model until the handler
    // returns, however the answer ends, so the model cannot be unloaded or
    // replaced underneath a response that is still being delivered.
    let lease = ctx
        .models
        .acquire(requested_model(&parsed)?)
        .map_err(RouteError::into_api_error)?;
    let response = unless_client_or_unloaded(
        stream,
        &lease,
        upstream_post(&lease, endpoint)
            .header("Content-Type", "application/json")
            .json({
                lease.adapt(endpoint, &mut parsed)?;
                &parsed
            })
            .send(),
    )
    .await?
    .map_err(upstream_failure)?;
    relay_openai_response(stream, &lease, response).await
}

async fn proxy_audio(
    stream: &mut TcpStream,
    ctx: &Ctx,
    request: Request,
    endpoint: &str,
) -> Handled {
    let content_type = request
        .headers
        .get("content-type")
        .map(String::as_str)
        .unwrap_or_default();
    let mut form = multipart::AudioForm::parse(content_type, &request.body)
        .map_err(|error| ApiError::new(400, "invalid_audio_form", error))?;
    let mut fields = Value::Object(std::mem::take(&mut form.fields));
    let lease = ctx
        .models
        .acquire(requested_model(&fields)?)
        .map_err(RouteError::into_api_error)?;
    lease.adapt(endpoint, &mut fields)?;
    let fields = match fields {
        Value::Object(fields) => fields,
        _ => {
            return Err(ApiError::new(
                400,
                "invalid_audio_form",
                "audio fields must remain an object",
            )
            .into())
        }
    };
    form.fields = fields;
    form.ensure_safe_boundary();
    let body = form
        .encode()
        .map_err(|error| ApiError::new(400, "invalid_audio_form", error))?;
    let response = unless_client_or_unloaded(
        stream,
        &lease,
        upstream_post(&lease, endpoint)
            .header("Content-Type", form.content_type())
            .body(body)
            .send(),
    )
    .await?
    .map_err(upstream_failure)?;
    relay_openai_response(stream, &lease, response).await
}

async fn relay_openai_response(
    stream: &mut TcpStream,
    lease: &Lease,
    response: reqwest::Response,
) -> Handled {
    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| {
            !value.is_empty()
                && !value
                    .bytes()
                    .any(|byte| byte == 0x7f || (byte < 0x20 && byte != b'\t'))
        })
        .unwrap_or("application/json")
        .to_string();
    write_stream_head(stream, status, &content_type, response.content_length()).await?;
    let mut body = response.bytes_stream();
    while let Some(chunk) = unless_stream_ended(stream, lease, body.next()).await? {
        let chunk = chunk
            .map_err(|error| format!("upstream response read failed: {}", error.without_url()))?;
        stream
            .write_all(&chunk)
            .await
            .map_err(|error| format!("gateway response write failed: {error}"))?;
    }
    stream
        .shutdown()
        .await
        .map_err(|error| format!("gateway shutdown failed: {error}"))?;
    Ok(())
}

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Transcription {
    pub text: String,
    pub session_id: String,
    pub model: String,
}

/// Local attachment transcription uses the same selected-session lease and
/// protocol adapter as the public API, with no caller-controlled URL or key.
pub(crate) async fn transcribe_audio(
    models: ModelSource,
    session_id: String,
    audio: crate::media::OwnedAudio,
    cancel: Arc<std::sync::atomic::AtomicBool>,
) -> Result<Transcription, AppError> {
    let lease = models
        .acquire_session(&session_id)
        .map_err(|error| match error.code {
            "transcription_session_unavailable" => AppError::not_found(error.message),
            "model_changed" => AppError::busy(error.message),
            _ => AppError::internal(error.message),
        })?;
    let mut form = multipart::AudioForm::from_audio(audio);
    let mut fields = json!({"response_format":"json"});
    lease
        .adapt("audio/transcriptions", &mut fields)
        .map_err(|error| AppError::validation(error.message))?;
    let fields = match fields {
        Value::Object(fields) => fields,
        _ => {
            return Err(AppError::validation(
                "transcription fields must be an object",
            ))
        }
    };
    let model = fields
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    form.fields = fields;
    let body = form.encode()?;
    let work = async {
        let response = upstream_post(&lease, "audio/transcriptions")
            .header("Content-Type", form.content_type())
            .body(body)
            .send()
            .await
            .map_err(|error| {
                let timed_out = error.is_timeout();
                let message = upstream_failure(error).message;
                if timed_out {
                    AppError::timeout(message)
                } else {
                    AppError::unavailable(message)
                }
            })?;
        if !response.status().is_success() {
            return Err(AppError::unavailable(format!(
                "transcription failed (HTTP {}): {}",
                response.status().as_u16(),
                bounded_upstream_text(response).await
            )));
        }
        let bytes = bounded_upstream_bytes(response, 1024 * 1024).await?;
        let response: Value = serde_json::from_slice(&bytes).map_err(|error| {
            AppError::unavailable(format!("invalid transcription response: {error}"))
        })?;
        let text = response
            .get("text")
            .and_then(Value::as_str)
            .filter(|text| !text.trim().is_empty() && text.len() <= 64 * 1024)
            .ok_or_else(|| AppError::unavailable("transcription returned empty or oversized text"))?
            .to_owned();
        Ok(Transcription {
            text,
            session_id,
            model,
        })
    };
    let cancelled = async {
        loop {
            if cancel.load(std::sync::atomic::Ordering::Acquire) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    };
    if cancel.load(std::sync::atomic::Ordering::Acquire) {
        return Err(AppError::cancelled("media preparation cancelled"));
    }
    tokio::select! {
        biased;
        _ = lease.wait_cancelled() => Err(AppError::cancelled("model unloaded")),
        result = work => result,
        _ = cancelled => Err(AppError::cancelled("media preparation cancelled")),
        _ = tokio::time::sleep(Duration::from_secs(600)) => Err(AppError::timeout("transcription did not finish within ten minutes")),
    }
}

struct Cancelled;

async fn wait_cancelled(rx: &mut watch::Receiver<bool>) {
    let _ = rx.wait_for(|cancelled| *cancelled).await;
}

fn empty_response_usage() -> Value {
    json!({"input_tokens":0,"output_tokens":0,"total_tokens":0})
}

async fn send_chat_with_stream_options_fallback(
    stream: &TcpStream,
    lease: &Lease,
    openai_request: &mut Value,
    stream_requested: bool,
    mut cancel_rx: Option<&mut watch::Receiver<bool>>,
) -> Result<Result<reqwest::Response, Cancelled>, Failure> {
    let inject_stream_options = stream_requested && lease.stream_usage_supported() != Some(false);
    if inject_stream_options {
        if let Some(obj) = openai_request.as_object_mut() {
            obj.insert("stream_options".into(), json!({"include_usage": true}));
        }
    }
    lease.adapt("chat/completions", openai_request)?;

    let mut retried = false;
    loop {
        let mut request_builder = upstream_post(lease, "chat/completions").json(&openai_request);
        if stream_requested {
            request_builder = request_builder.header("Accept", "text/event-stream");
        }
        let send_future = request_builder.send();
        let response = if let Some(rx) = cancel_rx.as_deref_mut() {
            tokio::select! {
                biased;
                _ = lease.wait_cancelled() => return Ok(Err(Cancelled)),
                result = send_future => result.map_err(upstream_failure)?,
                _ = client_left(stream) => return Err(Failure::Connection),
                _ = wait_cancelled(rx) => return Ok(Err(Cancelled)),
            }
        } else {
            unless_client_or_unloaded(stream, lease, send_future)
                .await?
                .map_err(upstream_failure)?
        };
        if !retried
            && inject_stream_options
            && lease.stream_usage_supported().is_none()
            && matches!(response.status().as_u16(), 400 | 422)
        {
            retried = true;
            drop(response);
            if let Some(obj) = openai_request.as_object_mut() {
                obj.remove("stream_options");
            }
            continue;
        }
        return Ok(Ok(response));
    }
}

async fn write_events(stream: &mut TcpStream, events: Vec<Value>) -> Result<(), String> {
    for event in events {
        let kind = event
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("error")
            .to_owned();
        write_event(stream, &kind, event).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
