//! Loopback API listener owned by the app, independent of any model process.
//!
//! One listener serves the OpenAI routes, the Anthropic `/v1/messages` route
//! and the Responses routes. It authenticates callers with an app-lifetime key
//! that is unrelated to the private key of any model process, and resolves the
//! model process for every request at request time (see `routing`), so models
//! can be loaded, unloaded or replaced while the listener keeps running.
mod anthropic;
#[cfg(test)]
mod api_tests;
mod http;
mod multipart;
mod responses;
mod routing;

#[cfg(test)]
use anthropic::{anthropic_to_openai, content_blocks_to_openai, openai_to_anthropic, OpenAiStream};
use anthropic::{handle_messages, tool_call_id};
use responses::{chrono_like_timestamp, handle_responses};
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
use routing::Lease;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
#[cfg(test)]
use tokio::task::JoinHandle;
use tokio::{
    io::AsyncWriteExt,
    net::{TcpListener, TcpStream},
    sync::{watch, Notify},
    task::JoinSet,
};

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

/// Read a whole upstream response. `limit` bounds only error bodies, which
/// are quoted back to the caller; a model's own output is read in full.
async fn bounded_upstream_bytes(
    response: reqwest::Response,
    limit: Option<usize>,
) -> Result<Vec<u8>, AppError> {
    let limit = limit.unwrap_or(usize::MAX);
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
    bounded_upstream_bytes(response, Some(2 * 1024 * 1024))
        .await
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        .unwrap_or_else(|_| "upstream returned an oversized or unreadable error".into())
}

async fn bounded_upstream_json(response: reqwest::Response) -> Result<Value, String> {
    let bytes = bounded_upstream_bytes(response, None).await?;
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

    #[cfg(test)]
    pub(crate) fn task_abort_handle(&self) -> tokio::task::AbortHandle {
        self.task.abort_handle()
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
    telemetry: Option<Arc<crate::telemetry::TelemetryHub>>,
}

/// Bind `127.0.0.1:port` (`0` picks a free port) and serve until stopped.
/// `api_key` is what clients must present; it is never logged.
#[cfg(test)]
pub async fn start(
    models: ModelSource,
    api_key: impl Into<ApiKey>,
    port: u16,
) -> Result<GatewayHandle, AppError> {
    start_with_telemetry(models, api_key, port, None).await
}

pub async fn start_with_telemetry(
    models: ModelSource,
    api_key: impl Into<ApiKey>,
    port: u16,
    telemetry: Option<Arc<crate::telemetry::TelemetryHub>>,
) -> Result<GatewayHandle, AppError> {
    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|error| {
            let app_error = AppError::unavailable(format!(
                "cannot listen on 127.0.0.1:{port}: {error}. Choose another API port in Settings or close the program using it."
            ));
            if error.kind() == std::io::ErrorKind::AddrInUse {
                app_error.with_code("port_conflict")
            } else {
                app_error
            }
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
        telemetry,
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
    // Every accepted connection is served: how many requests run at once is
    // for the model process to schedule, not for the listener to refuse.
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            _ = shutdown.notified() => break,
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) => {
                    let ctx = Arc::clone(&ctx);
                    connections.spawn(handle_connection(stream, ctx));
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

/// One entry of `GET /v1/models`. `loaded` is an AioLM extension that
/// OpenAI clients ignore: it tells a listed model that only appears because
/// the user chose to list it apart from one that can answer right now.
fn model_object(id: &str, created: u64, loaded: bool) -> Value {
    json!({"id":id,"object":"model","created":created,"owned_by":"aiolm","loaded":loaded})
}

/// Every model the API lists: the ready sessions, then the models the user
/// chose to list that none of them serves, as `(id, loaded)`.
async fn listed_models(ctx: &Ctx) -> Vec<(String, bool)> {
    let (mut models, served): (Vec<(String, bool)>, Vec<String>) = {
        let catalog = ctx.models.snapshot();
        (
            catalog
                .ready
                .iter()
                .map(|candidate| (candidate.advertised.clone(), true))
                .collect(),
            catalog
                .ready
                .iter()
                .map(|candidate| candidate.model_id.clone())
                .collect(),
        )
    };
    for id in ctx.models.listed_ids().await {
        if !served.contains(&id) && !models.iter().any(|(listed, _)| *listed == id) {
            models.push((id, false));
        }
    }
    models
}

async fn list_models(stream: &mut TcpStream, ctx: &Ctx) -> Handled {
    let created = chrono_like_timestamp();
    let data: Vec<Value> = listed_models(ctx)
        .await
        .iter()
        .map(|(id, loaded)| model_object(id, created, *loaded))
        .collect();
    write_json_response(stream, 200, json!({"object":"list","data":data})).await?;
    Ok(())
}

async fn get_model(stream: &mut TcpStream, ctx: &Ctx, raw_id: &str) -> Handled {
    let model_id = percent_decode(raw_id)?;
    if !model_id.is_empty() {
        let wanted = routing::requested_model_id(&model_id);
        if let Some((id, loaded)) = listed_models(ctx)
            .await
            .into_iter()
            .find(|(id, _)| *id == wanted)
        {
            let body = model_object(&id, chrono_like_timestamp(), loaded);
            write_json_response(stream, 200, body).await?;
            return Ok(());
        }
    }
    Err(ApiError::new(
        404,
        "model_not_found",
        format!("the model `{model_id}` is not loaded"),
    )
    .with_param("model")
    .into())
}

/// Lease the model a request names. A model the user chose to list but has
/// not loaded is reported as not loaded, the way a client reads it in
/// `GET /v1/models`, rather than as an unknown model.
async fn acquire_model(ctx: &Ctx, requested: Option<&str>) -> Result<Lease, ApiError> {
    let error = match ctx.models.acquire(requested) {
        Ok(lease) => return Ok(lease),
        Err(error) => error,
    };
    let name = requested.map(str::trim).filter(|name| !name.is_empty());
    if let Some(name) = name.filter(|_| error.is_missing_model()) {
        let wanted = routing::requested_model_id(name);
        if ctx.models.listed_ids().await.contains(&wanted) {
            return Err(ApiError::new(
                503,
                "model_not_loaded",
                format!("the model `{name}` is not loaded; load it in AioLM and retry"),
            )
            .with_param("model"));
        }
    }
    Err(error.into_api_error())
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
    let max_tokens = extract_max_tokens(&parsed);
    let lease = acquire_model(ctx, requested_model(&parsed)?).await?;
    let tap = GatewayTelemetryTap::new_with_max_tokens(
        ctx.telemetry.as_ref(),
        &lease,
        endpoint,
        max_tokens,
    );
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
    relay_openai_response(stream, &lease, response, tap).await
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
    let lease = acquire_model(ctx, requested_model(&fields)?).await?;
    let tap = GatewayTelemetryTap::new(ctx.telemetry.as_ref(), &lease, endpoint);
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
    relay_openai_response(stream, &lease, response, tap).await
}

const MAX_SSE_TAP_SCRATCH_BYTES: usize = 64 * 1024;
const MAX_JSON_TAP_BYTES: usize = 512 * 1024;
const TELEMETRY_LIVE_INTERVAL: Duration = Duration::from_millis(250);

fn normalize_gateway_endpoint(endpoint: &str) -> String {
    let trimmed = endpoint.trim();
    if trimmed.is_empty() {
        "/v1".to_owned()
    } else if trimmed.starts_with('/') {
        trimmed.to_owned()
    } else {
        format!("/v1/{trimmed}")
    }
}

fn extract_max_tokens(body: &Value) -> Option<u64> {
    ["max_tokens", "max_completion_tokens", "max_output_tokens"]
        .into_iter()
        .find_map(|key| body.get(key).and_then(Value::as_u64).filter(|&n| n > 0))
}

struct GatewayTelemetryTap {
    telemetry: Option<Arc<crate::telemetry::TelemetryHub>>,
    request_guard: Option<crate::telemetry::requests::TrackedRequestGuard>,
    session_id: String,
    model_id: String,
    endpoint: String,
    started_at: std::time::Instant,
    first_token_ms: Option<f64>,
    last_token_ms: Option<f64>,
    reported_ttft_ms: Option<f64>,
    output_bytes: u64,
    streamed_token_chunks: u64,
    multiple_choices: bool,
    last_live_report_at: Option<std::time::Instant>,
    last_guard_update_at: Option<std::time::Instant>,
    last_prompt_progress_at: Option<std::time::Instant>,
    prompt_tps: Option<f64>,
    decode_tps: Option<f64>,
    prompt_tokens: Option<u64>,
    processed_prompt_tokens: Option<u64>,
    decode_tokens: Option<u64>,
    context_tokens: Option<u64>,
    sse_pending: Vec<u8>,
    sse_cursor: usize,
    sse_scan_from: usize,
    sse_drop_until_newline: bool,
    sse_overflowed: bool,
    json_buf: Vec<u8>,
    json_overflowed: bool,
    finished: bool,
}

impl GatewayTelemetryTap {
    fn new(
        telemetry: Option<&Arc<crate::telemetry::TelemetryHub>>,
        lease: &Lease,
        endpoint: &str,
    ) -> Self {
        Self::new_with_max_tokens(telemetry, lease, endpoint, None)
    }

    fn new_with_max_tokens(
        telemetry: Option<&Arc<crate::telemetry::TelemetryHub>>,
        lease: &Lease,
        endpoint: &str,
        max_tokens: Option<u64>,
    ) -> Self {
        Self::for_session_with_max_tokens(
            telemetry.cloned(),
            lease.session_id().to_owned(),
            lease.model_id().to_owned(),
            endpoint,
            max_tokens,
        )
    }

    #[cfg(test)]
    fn for_session(
        telemetry: Option<Arc<crate::telemetry::TelemetryHub>>,
        session_id: String,
        model_id: String,
        endpoint: &str,
    ) -> Self {
        Self::for_session_with_max_tokens(telemetry, session_id, model_id, endpoint, None)
    }

    fn for_session_with_max_tokens(
        telemetry: Option<Arc<crate::telemetry::TelemetryHub>>,
        session_id: String,
        model_id: String,
        endpoint: &str,
        max_tokens: Option<u64>,
    ) -> Self {
        let endpoint = normalize_gateway_endpoint(endpoint);
        let initial_phase = if matches!(
            endpoint.as_str(),
            "/v1/chat/completions" | "/v1/completions" | "/v1/messages" | "/v1/responses"
        ) {
            "prefill"
        } else {
            "processing"
        };
        let request_guard = telemetry.as_ref().map(|hub| {
            hub.requests
                .register_guard(crate::telemetry::requests::NewRequest {
                    id: uuid::Uuid::new_v4().to_string(),
                    session_id: session_id.clone(),
                    model: Some(model_id.clone()),
                    source: "api".to_owned(),
                    endpoint: endpoint.clone(),
                    phase: initial_phase.to_owned(),
                    max_tokens,
                })
        });
        Self {
            telemetry,
            request_guard,
            session_id,
            model_id,
            endpoint,
            started_at: std::time::Instant::now(),
            first_token_ms: None,
            last_token_ms: None,
            reported_ttft_ms: None,
            output_bytes: 0,
            streamed_token_chunks: 0,
            multiple_choices: false,
            last_live_report_at: None,
            last_guard_update_at: None,
            last_prompt_progress_at: None,
            prompt_tps: None,
            decode_tps: None,
            prompt_tokens: None,
            processed_prompt_tokens: None,
            decode_tokens: None,
            context_tokens: None,
            sse_pending: Vec::new(),
            sse_cursor: 0,
            sse_scan_from: 0,
            sse_drop_until_newline: false,
            sse_overflowed: false,
            json_buf: Vec::new(),
            json_overflowed: false,
            finished: false,
        }
    }

    fn observe_output(&mut self, value: &Value, streaming: bool, elapsed_ms: f64) {
        let Some(choices) = value.get("choices").and_then(Value::as_array) else {
            return;
        };
        self.multiple_choices |= choices.len() > 1;
        for choice in choices {
            self.multiple_choices |= choice
                .get("index")
                .is_some_and(|index| index.as_u64() != Some(0));
            let output = &choice[if streaming { "delta" } else { "message" }];
            let reasoning = output["reasoning_content"]
                .as_str()
                .or_else(|| output["reasoning"].as_str());
            let bytes: usize = [
                choice["text"].as_str(),
                output["content"].as_str(),
                reasoning,
            ]
            .into_iter()
            .flatten()
            .map(str::len)
            .sum();
            self.output_bytes = self.output_bytes.saturating_add(bytes as u64);
            let has_tools = output["tool_calls"].as_array().is_some_and(|calls| {
                calls.iter().any(|call| {
                    let function = &call["function"];
                    ["name", "arguments"]
                        .into_iter()
                        .any(|key| function[key].as_str().is_some_and(|text| !text.is_empty()))
                })
            });
            if streaming && (bytes > 0 || has_tools) {
                self.first_token_ms.get_or_insert(elapsed_ms);
                self.last_token_ms = Some(elapsed_ms);
                self.streamed_token_chunks = self.streamed_token_chunks.saturating_add(1);
            }
        }
    }

    fn observe_value(&mut self, value: &Value, streaming: bool) {
        if self.finished {
            return;
        }
        let had_first_token = self.first_token_ms.is_some();
        let elapsed_ms = self.started_at.elapsed().as_secs_f64() * 1000.0;
        self.observe_output(value, streaming, elapsed_ms);
        let transitioned_to_decoding = !had_first_token && self.first_token_ms.is_some();
        let extracted = crate::telemetry::throughput::extract_timings_from_json(value);
        if extracted.reported_ttft_ms.is_some() {
            self.reported_ttft_ms = extracted.reported_ttft_ms;
        }
        if extracted.prompt_tps.is_some() {
            self.prompt_tps = extracted.prompt_tps;
        }
        if extracted.decode_tps.is_some() {
            self.decode_tps = extracted.decode_tps;
        }
        if extracted.prompt_tokens.is_some() {
            self.prompt_tokens = extracted.prompt_tokens;
        }
        if extracted.processed_prompt_tokens.is_some() {
            self.processed_prompt_tokens = extracted.processed_prompt_tokens;
        }
        if extracted.decode_tokens.is_some() {
            self.decode_tokens = extracted.decode_tokens;
        }
        if extracted.context_tokens.is_some() {
            self.context_tokens = extracted.context_tokens;
        }

        // An already-complete JSON body supplies the final event's metrics.
        if !streaming {
            return;
        }
        let now = std::time::Instant::now();
        if let Some(pp) = value.get("prompt_progress").and_then(Value::as_object) {
            let total = pp.get("total").and_then(Value::as_u64).filter(|&n| n > 0);
            let processed = pp.get("processed").and_then(Value::as_u64);
            let cached = pp.get("cache").and_then(Value::as_u64);
            let pp_due = self
                .last_prompt_progress_at
                .is_none_or(|prev| now.duration_since(prev) >= TELEMETRY_LIVE_INTERVAL);
            if total.is_some() && pp_due {
                self.last_prompt_progress_at = Some(now);
                if let Some(guard) = self.request_guard.as_ref() {
                    guard.update(crate::telemetry::requests::RequestUpdate {
                        phase: self.first_token_ms.is_none().then(|| "prefill".to_owned()),
                        prompt_tokens_processed: processed,
                        prompt_tokens_total: total,
                        prompt_tokens_cached: cached,
                        ..crate::telemetry::requests::RequestUpdate::default()
                    });
                }
            }
        }
        if transitioned_to_decoding {
            if let Some(guard) = self.request_guard.as_ref() {
                guard.update(crate::telemetry::requests::RequestUpdate {
                    phase: Some("decoding".to_owned()),
                    decoded_tokens: self
                        .decode_tokens
                        .or((self.streamed_token_chunks > 0).then_some(self.streamed_token_chunks)),
                    ..crate::telemetry::requests::RequestUpdate::default()
                });
            }
            self.last_guard_update_at = Some(now);
        } else if self.first_token_ms.is_some() {
            let guard_due = self
                .last_guard_update_at
                .is_none_or(|prev| now.duration_since(prev) >= TELEMETRY_LIVE_INTERVAL);
            if guard_due {
                self.last_guard_update_at = Some(now);
                if let Some(guard) = self.request_guard.as_ref() {
                    guard.update(crate::telemetry::requests::RequestUpdate {
                        decoded_tokens: self
                            .decode_tokens
                            .or((self.streamed_token_chunks > 0)
                                .then_some(self.streamed_token_chunks)),
                        live_tps: self.decode_tps,
                        ..crate::telemetry::requests::RequestUpdate::default()
                    });
                }
            }
        }
        let Some(telemetry) = self.telemetry.as_ref() else {
            return;
        };
        if self.prompt_tps.is_none() && self.decode_tps.is_none() {
            return;
        }
        let due = self
            .last_live_report_at
            .is_none_or(|prev| now.duration_since(prev) >= TELEMETRY_LIVE_INTERVAL);
        if due {
            self.last_live_report_at = Some(now);
            if let Some(guard) = self.request_guard.as_ref() {
                guard.update(crate::telemetry::requests::RequestUpdate {
                    decoded_tokens: self
                        .decode_tokens
                        .or((self.streamed_token_chunks > 0).then_some(self.streamed_token_chunks)),
                    live_tps: self.decode_tps,
                    ..crate::telemetry::requests::RequestUpdate::default()
                });
            }
            telemetry.record_inference(crate::telemetry::throughput::InferenceReport {
                session_id: self.session_id.clone(),
                source: "api".to_owned(),
                phase: "live".to_owned(),
                prompt_tps: self.prompt_tps,
                decode_tps: self.decode_tps,
                prompt_tokens: self.processed_prompt_tokens.or(self.prompt_tokens),
                decode_tokens: self.decode_tokens,
                ttft_ms: self.first_token_ms,
                context_tokens: self.context_tokens,
            });
        }
    }

    fn observe_sse_bytes(&mut self, chunk: &[u8]) {
        if self.finished || self.telemetry.is_none() {
            return;
        }
        let mut rest = chunk;
        while !rest.is_empty() {
            if self.sse_drop_until_newline {
                if let Some(pos) = rest.iter().position(|&b| b == b'\n') {
                    rest = &rest[pos + 1..];
                    self.sse_drop_until_newline = false;
                    continue;
                }
                return;
            }
            let unread = self.sse_pending.len().saturating_sub(self.sse_cursor);
            let avail = MAX_SSE_TAP_SCRATCH_BYTES.saturating_sub(unread);
            if avail == 0 {
                self.sse_pending.clear();
                self.sse_cursor = 0;
                self.sse_scan_from = 0;
                self.sse_drop_until_newline = true;
                self.sse_overflowed = true;
                continue;
            }
            let take = rest.len().min(avail);
            self.sse_pending.extend_from_slice(&rest[..take]);
            rest = &rest[take..];

            let mut values = Vec::new();
            while let Some(line) = take_sse_line(
                &self.sse_pending,
                &mut self.sse_cursor,
                &mut self.sse_scan_from,
            ) {
                if let Some(value) = parse_sse_value(line) {
                    values.push(value);
                }
            }
            if self.sse_cursor > 0
                && (self.sse_cursor == self.sse_pending.len() || self.sse_cursor >= 4096)
            {
                self.sse_pending.drain(..self.sse_cursor);
                self.sse_scan_from = self.sse_scan_from.saturating_sub(self.sse_cursor);
                self.sse_cursor = 0;
            }
            for value in values {
                self.observe_value(&value, true);
            }
            if self.sse_pending.len().saturating_sub(self.sse_cursor) >= MAX_SSE_TAP_SCRATCH_BYTES {
                self.sse_pending.clear();
                self.sse_cursor = 0;
                self.sse_scan_from = 0;
                self.sse_drop_until_newline = true;
                self.sse_overflowed = true;
            }
        }
    }

    fn flush_sse(&mut self) {
        if self.finished || self.telemetry.is_none() {
            return;
        }
        if !self.sse_drop_until_newline && self.sse_cursor < self.sse_pending.len() {
            if let Some(value) = parse_sse_value(&self.sse_pending[self.sse_cursor..]) {
                self.observe_value(&value, true);
            }
        }
        self.sse_pending.clear();
        self.sse_cursor = 0;
        self.sse_scan_from = 0;
        self.sse_drop_until_newline = false;
    }

    fn observe_json_bytes(&mut self, chunk: &[u8]) {
        if self.finished || self.telemetry.is_none() || self.json_overflowed {
            return;
        }
        if self.json_buf.len().saturating_add(chunk.len()) > MAX_JSON_TAP_BYTES {
            self.json_buf.clear();
            self.json_buf.shrink_to_fit();
            self.json_overflowed = true;
            return;
        }
        self.json_buf.extend_from_slice(chunk);
    }

    fn finish_json(&mut self) {
        if !self.finished
            && self.telemetry.is_some()
            && !self.json_overflowed
            && !self.json_buf.is_empty()
        {
            if let Ok(value) = serde_json::from_slice::<Value>(&self.json_buf) {
                self.observe_value(&value, false);
            }
        }
        self.json_buf.clear();
        self.finish();
    }

    fn record_upstream_error(&mut self, status: u16) {
        if self.finished {
            return;
        }
        self.finished = true;
        if let Some(mut guard) = self.request_guard.take() {
            guard.finish();
        }
        let Some(telemetry) = self.telemetry.as_ref() else {
            return;
        };
        telemetry.record_event(
            "error",
            "api",
            Some(&self.session_id),
            format!("API {} · {} · HTTP {status}", self.endpoint, self.model_id),
        );
    }

    fn finish(&mut self) {
        if self.finished {
            return;
        }
        self.finished = true;
        if let Some(mut guard) = self.request_guard.take() {
            guard.finish();
        }
        let Some(telemetry) = self.telemetry.as_ref() else {
            return;
        };
        let mut report = crate::telemetry::throughput::InferenceReport {
            session_id: self.session_id.clone(),
            source: "api".to_owned(),
            phase: "complete".to_owned(),
            prompt_tps: self.prompt_tps,
            decode_tps: self.decode_tps,
            prompt_tokens: self.processed_prompt_tokens.or(self.prompt_tokens),
            decode_tokens: self.decode_tokens,
            ttft_ms: self
                .first_token_ms
                .filter(|_| !self.sse_overflowed)
                .or(self.reported_ttft_ms),
            context_tokens: self.context_tokens,
        };
        let observed = crate::telemetry::throughput::InferenceObservation {
            request_ms: Some(self.started_at.elapsed().as_secs_f64() * 1000.0),
            output_span_ms: if self.multiple_choices || self.sse_overflowed {
                None
            } else {
                self.first_token_ms
                    .zip(self.last_token_ms)
                    .map(|(first, last)| last - first)
            },
            output_bytes: (!self.sse_overflowed).then_some(self.output_bytes),
        };
        let text_generation = matches!(
            self.endpoint.as_str(),
            "/v1/chat/completions" | "/v1/completions" | "/v1/messages" | "/v1/responses"
        );
        let details =
            crate::telemetry::logs::inference_event_details(&report, observed, text_generation);
        report.decode_tps = report
            .decode_tps
            .or_else(|| observed.decode_tps(report.decode_tokens));
        telemetry.record_inference(report);
        telemetry.events.record_with_inference_rates(
            "info",
            "api",
            Some(&self.session_id),
            format!(
                "API {} · {} · {}",
                self.endpoint, self.model_id, details.message
            ),
            details.inference_rates,
        );
    }
}

async fn relay_openai_response(
    stream: &mut TcpStream,
    lease: &Lease,
    response: reqwest::Response,
    mut tap: GatewayTelemetryTap,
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
    let content_type_lower = content_type.to_ascii_lowercase();
    let is_sse = status < 400 && content_type_lower.contains("text/event-stream");
    let tap_json = status < 400
        && !is_sse
        && (content_type_lower.is_empty() || content_type_lower.contains("json"));
    if status >= 400 {
        tap.record_upstream_error(status);
    }
    write_stream_head(stream, status, &content_type, response.content_length()).await?;
    let mut body = response.bytes_stream();
    while let Some(chunk) = unless_stream_ended(stream, lease, body.next()).await? {
        let chunk = chunk
            .map_err(|error| format!("upstream response read failed: {}", error.without_url()))?;
        if is_sse {
            tap.observe_sse_bytes(&chunk);
        } else if tap_json {
            tap.observe_json_bytes(&chunk);
        }
        stream
            .write_all(&chunk)
            .await
            .map_err(|error| format!("gateway response write failed: {error}"))?;
    }
    if status < 400 && !lease.is_cancelled() {
        if is_sse {
            tap.flush_sse();
            tap.finish();
        } else if tap_json {
            tap.finish_json();
        } else {
            tap.finish();
        }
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
        let bytes = bounded_upstream_bytes(response, None).await?;
        let response: Value = serde_json::from_slice(&bytes).map_err(|error| {
            AppError::unavailable(format!("invalid transcription response: {error}"))
        })?;
        let text = response
            .get("text")
            .and_then(Value::as_str)
            .filter(|text| !text.trim().is_empty())
            .ok_or_else(|| AppError::unavailable("transcription returned empty text"))?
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
mod telemetry_tap_tests {
    use super::*;

    #[test]
    fn gateway_telemetry_tap_records_sse_and_events() {
        let telemetry = Arc::new(crate::telemetry::TelemetryHub::default());
        let mut tap = GatewayTelemetryTap::for_session(
            Some(telemetry.clone()),
            "default".to_owned(),
            "qwen-test".to_owned(),
            "chat/completions",
        );

        tap.observe_sse_bytes(b"data: {\"choices\":[{\"delta\":{\"content\":\"Hi\"}}]}\n\n");
        tap.observe_sse_bytes(
            b"data: {\"choices\":[],\"timings\":{\"prompt_n\":32,\"prompt_per_second\":320.0,\"predicted_n\":16,\"predicted_per_second\":64.0}}\n\n",
        );
        tap.observe_sse_bytes(b"data: [DONE]\n\n");
        tap.flush_sse();
        assert!(telemetry.events.list(None, None).is_empty());
        let live = telemetry.throughput.session_stats("default");
        assert_eq!(live.live_pp_tps, Some(320.0));
        assert_eq!(live.live_tg_tps, Some(64.0));
        tap.finish();

        let (stats, _models, history) = telemetry.throughput.aggregate(&["default".to_owned()]);
        assert_eq!(stats.completed_requests, 1);
        assert_eq!(stats.total_prompt_tokens, 32);
        assert_eq!(stats.total_decode_tokens, 16);
        assert_eq!(stats.last_pp_tps, Some(320.0));
        assert_eq!(stats.last_tg_tps, Some(64.0));
        assert!(history.iter().any(|point| point.source == "api"));

        let events = telemetry.events.list(None, None);
        assert_eq!(events.len(), 1);
        let completed = &events[0];
        assert_eq!(completed.category, "api");
        assert_eq!(completed.level, "info");
        assert!(completed.message.contains("/v1/chat/completions"));
        assert!(completed.message.contains("qwen-test"));
        assert!(completed
            .message
            .ends_with("pp 320.0 tok/s · tg 64.0 tok/s"));
    }

    #[test]
    fn gateway_event_includes_prefill_when_decode_is_unavailable() {
        let telemetry = Arc::new(crate::telemetry::TelemetryHub::default());
        let mut tap = GatewayTelemetryTap::for_session(
            Some(telemetry.clone()),
            "default".to_owned(),
            "test-model".to_owned(),
            "chat/completions",
        );
        tap.observe_value(
            &serde_json::json!({"timings":{"prompt_per_second":320.0}}),
            true,
        );
        tap.finish();

        let events = telemetry.events.list(None, None);
        assert_eq!(events.len(), 1);
        assert!(events[0]
            .message
            .ends_with("pp 320.0 tok/s · tg unavailable"));
    }

    #[test]
    fn gateway_event_estimates_both_rates_using_the_observed_output_window_and_usage() {
        let telemetry = Arc::new(crate::telemetry::TelemetryHub::default());
        let mut tap = GatewayTelemetryTap::for_session(
            Some(telemetry.clone()),
            "default".into(),
            "test-model".into(),
            "chat/completions",
        );
        tap.started_at = std::time::Instant::now() - Duration::from_millis(100);
        tap.observe_sse_bytes(b"data: {\"choices\":[{\"delta\":{\"content\":\"Hi\"}}]}\n\n");
        tap.started_at = std::time::Instant::now() - Duration::from_millis(300);
        tap.observe_sse_bytes(b"data: {\"choices\":[{\"delta\":{\"content\":\"!\"}}]}\n\n");
        let first = tap.first_token_ms.unwrap();
        let span = tap.last_token_ms.unwrap() - first;
        tap.started_at = std::time::Instant::now() - Duration::from_secs(2);
        tap.observe_sse_bytes(b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":100,\"prompt_tokens_details\":{\"cached_tokens\":40},\"completion_tokens\":5}}\n\n");
        tap.finish();

        let events = telemetry.events.list(None, None);
        assert_eq!(events.len(), 1);
        let prefill = 60_000.0 / first;
        let decode = 4000.0 / span;
        assert!(events[0].message.ends_with(&format!(
            "5 tok · pp ~{prefill:.1} tok/s · tg ~{decode:.1} tok/s"
        )));
    }

    #[test]
    fn gateway_event_can_estimate_prefill_from_a_server_reported_first_output_time() {
        let telemetry = Arc::new(crate::telemetry::TelemetryHub::default());
        let mut tap = GatewayTelemetryTap::for_session(
            Some(telemetry.clone()),
            "default".into(),
            "test-model".into(),
            "chat/completions",
        );
        tap.started_at = std::time::Instant::now() - Duration::from_millis(300);
        tap.observe_json_bytes(br#"{"usage":{"prompt_tokens":50,"completion_tokens":6},"metrics":{"time_to_first_token_ms":100.0,"generation_time_ms":100.0}}"#);
        tap.finish_json();

        let events = telemetry.events.list(None, None);
        assert_eq!(events.len(), 1);
        assert!(events[0]
            .message
            .ends_with("first output 100 ms · 6 tok · pp ~500.0 tok/s · tg 50.0 tok/s"));
    }

    #[test]
    fn gateway_event_keeps_full_cache_reuse_when_a_later_chunk_reports_total_input() {
        let telemetry = Arc::new(crate::telemetry::TelemetryHub::default());
        let mut tap = GatewayTelemetryTap::for_session(
            Some(telemetry.clone()),
            "default".into(),
            "test-model".into(),
            "chat/completions",
        );
        tap.started_at = std::time::Instant::now() - Duration::from_millis(100);
        tap.observe_value(&json!({"choices":[{"delta":{"content":"Hi"}}]}), true);
        tap.observe_value(
            &json!({"timings":{"prompt_n":0,"cache_n":100,"predicted_per_second":64.0}}),
            true,
        );
        tap.observe_value(
            &json!({"usage":{"prompt_tokens":100,"completion_tokens":6}}),
            true,
        );
        tap.finish();

        let events = telemetry.events.list(None, None);
        assert_eq!(events.len(), 1);
        assert!(events[0]
            .message
            .ends_with("pp fully cached · tg 64.0 tok/s"));
    }

    #[test]
    fn gateway_event_reports_bytes_for_a_nonstreamed_reply_with_no_usage() {
        let telemetry = Arc::new(crate::telemetry::TelemetryHub::default());
        let mut tap = GatewayTelemetryTap::for_session(
            Some(telemetry.clone()),
            "default".into(),
            "test-model".into(),
            "chat/completions",
        );
        tap.started_at = std::time::Instant::now() - Duration::from_millis(200);
        tap.observe_json_bytes("{\"choices\":[{\"message\":{\"content\":\"안녕\"}}]}".as_bytes());
        tap.finish_json();

        let events = telemetry.events.list(None, None);
        assert_eq!(events.len(), 1);
        assert!(events[0].message.contains("tg unavailable · output 6 B ("));
        assert!(events[0].message.ends_with("B/s over request)"));
        assert!(tap.first_token_ms.is_none());
    }

    #[test]
    fn gateway_telemetry_tap_bounds_oversized_sse_lines() {
        let telemetry = Arc::new(crate::telemetry::TelemetryHub::default());
        let mut tap = GatewayTelemetryTap::for_session(
            Some(telemetry.clone()),
            "default".to_owned(),
            "embed-model".to_owned(),
            "embeddings",
        );
        let huge = vec![b'x'; MAX_SSE_TAP_SCRATCH_BYTES + 2048];
        tap.observe_sse_bytes(&huge);
        assert!(tap.sse_pending.len() <= MAX_SSE_TAP_SCRATCH_BYTES);
        assert!(tap.sse_overflowed);
        tap.observe_sse_bytes(
            b"\ndata: {\"usage\":{\"prompt_tokens\":12,\"completion_tokens\":4},\"timings\":{\"prompt_n\":12,\"prompt_per_second\":240.0,\"predicted_n\":4,\"predicted_per_second\":40.0}}\n\n",
        );
        tap.flush_sse();
        tap.finish();

        let (stats, _, _) = telemetry.throughput.aggregate(&["default".to_owned()]);
        assert_eq!(stats.completed_requests, 1);
        assert_eq!(stats.total_prompt_tokens, 12);
        assert_eq!(stats.total_decode_tokens, 4);
    }

    #[test]
    fn gateway_telemetry_tap_tracks_prompt_progress_decoding_and_drop_cleanup() {
        let telemetry = Arc::new(crate::telemetry::TelemetryHub::default());
        {
            let mut tap = GatewayTelemetryTap::for_session_with_max_tokens(
                Some(telemetry.clone()),
                "default".to_owned(),
                "qwen-test".to_owned(),
                "chat/completions",
                Some(256),
            );
            let initial = telemetry.requests.snapshot_for_session("default");
            assert_eq!(initial.len(), 1);
            assert_eq!(initial[0].phase, "prefill");
            assert_eq!(initial[0].max_tokens, Some(256));

            tap.observe_value(
                &json!({"prompt_progress":{"total":1000,"processed":600,"cache":200}}),
                true,
            );
            let prefill = telemetry.requests.snapshot_for_session("default");
            assert_eq!(prefill[0].prompt_tokens_total, Some(1000));
            assert_eq!(prefill[0].prompt_tokens_processed, Some(600));
            assert_eq!(prefill[0].prompt_tokens_cached, Some(200));

            tap.observe_value(&json!({"choices":[{"delta":{"content":"Hi"}}]}), true);
            let decoding = telemetry.requests.snapshot_for_session("default");
            assert_eq!(decoding[0].phase, "decoding");
            assert_eq!(decoding[0].decoded_tokens, Some(1));
        }
        // Dropping tap releases the RAII guard even without calling finish().
        assert!(telemetry.requests.snapshot().is_empty());
    }

    #[test]
    fn gateway_telemetry_tap_counts_streamed_chunks_without_timings() {
        let telemetry = Arc::new(crate::telemetry::TelemetryHub::default());
        let mut tap = GatewayTelemetryTap::for_session_with_max_tokens(
            Some(telemetry.clone()),
            "default".to_owned(),
            "qwen-test".to_owned(),
            "chat/completions",
            None,
        );
        tap.observe_value(&json!({"choices":[{"delta":{"content":"Hel"}}]}), true);
        tap.last_guard_update_at = Some(
            std::time::Instant::now()
                - TELEMETRY_LIVE_INTERVAL
                - std::time::Duration::from_millis(5),
        );
        tap.observe_value(&json!({"choices":[{"delta":{"content":"lo"}}]}), true);
        let snap = telemetry.requests.snapshot_for_session("default");
        assert_eq!(snap[0].phase, "decoding");
        assert_eq!(snap[0].decoded_tokens, Some(2));
        tap.finish();
        assert!(telemetry.requests.snapshot().is_empty());
    }
}

#[cfg(test)]
mod tests;
