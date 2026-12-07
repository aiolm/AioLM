//! Request-time model resolution for the external API.
//!
//! The listener never caches an upstream: every request re-reads the live
//! session registry, so loading, unloading or replacing a model needs no
//! coordination with the listener beyond the per-session request lease.
use super::http::ApiError;
use crate::server::{self, ErrBuf, Lifecycle, ServerState};
use crate::session::{SessionManager, DEFAULT_SESSION_ID};
use std::sync::{Arc, Mutex, MutexGuard};

/// Reads the model paths the API lists even while they are not loaded. It is
/// called for each request that needs them, so a change saved in the app, or
/// written by the command-line tool, applies without restarting the listener.
pub type ListedModels = Arc<dyn Fn() -> Vec<String> + Send + Sync>;

/// Read access to every model session the API can route to.
#[derive(Clone)]
pub struct ModelSource {
    default: Arc<Mutex<ServerState>>,
    default_err: Arc<ErrBuf>,
    sessions: Arc<SessionManager>,
    listed: ListedModels,
}

impl ModelSource {
    pub fn new(
        default: Arc<Mutex<ServerState>>,
        default_err: Arc<ErrBuf>,
        sessions: Arc<SessionManager>,
    ) -> Self {
        Self {
            default,
            default_err,
            sessions,
            listed: Arc::new(Vec::new),
        }
    }

    /// List these models in `GET /v1/models` whether or not they are loaded.
    pub fn with_listed(mut self, listed: ListedModels) -> Self {
        self.listed = listed;
        self
    }

    /// The ids of the listed models, each the name the model is advertised
    /// under once it is loaded, in their configured order and without
    /// repeats. A loaded model therefore never appears twice, and a client can
    /// keep using the same id before and after it loads.
    pub(super) async fn listed_ids(&self) -> Vec<String> {
        let listed = self.listed.clone();
        // Reading the configuration and resolving snapshot names touch disk.
        tokio::task::spawn_blocking(move || {
            let mut ids: Vec<String> = Vec::new();
            for path in listed() {
                let id = api_model_id(crate::model_names::resolve_display_name(&path));
                if !id.is_empty() && !ids.contains(&id) {
                    ids.push(id);
                }
            }
            ids
        })
        .await
        .unwrap_or_default()
    }

    /// Snapshot every session that can serve a request right now.
    pub(super) fn snapshot(&self) -> Catalog {
        let mut targets = vec![(
            DEFAULT_SESSION_ID.to_string(),
            self.default.clone(),
            self.default_err.clone(),
        )];
        targets.extend(
            self.sessions
                .entries()
                .into_iter()
                .map(|entry| (entry.id.clone(), entry.state.clone(), entry.err.clone())),
        );
        let mut ready = Vec::new();
        let mut loading = 0;
        let mut loading_models: Vec<(String, String)> = Vec::new();
        for (session_id, target, err) in targets {
            let teardown;
            let mut state = lock(&target);
            // A crashed worker must stop being advertised as soon as it is
            // noticed, not only when the desktop UI next polls its status. A
            // session with no tracked process is left alone: requests to it
            // fail as upstream errors instead of being second-guessed here.
            teardown = if state.child.is_some() {
                server::reap_if_exited(&mut state, &err)
            } else {
                None
            };
            // The model is read, and its label resolved from disk, only after
            // the session lock is released.
            let (ready_model, starting_model) = match state.lifecycle {
                Lifecycle::Ready if !state.url.is_empty() && !state.api_key.is_empty() => (
                    Some((
                        state.url.clone(),
                        state.api_key.clone(),
                        loaded_model(&state),
                    )),
                    None,
                ),
                Lifecycle::Starting => {
                    loading += 1;
                    let model = (!state.model.trim().is_empty()).then(|| state.model.clone());
                    (None, Some(model))
                }
                _ => (None, None),
            };
            drop(state);
            drop(teardown);
            if let Some(Some(model)) = starting_model {
                let model_id = api_model_id(crate::model_names::resolve_display_name(&model));
                if !model_id.is_empty() {
                    loading_models.push((session_id.clone(), model_id));
                }
            }
            if let Some((url, key, model)) = ready_model {
                let resolved = api_model_id(crate::model_names::resolve_display_name(&model));
                let model_id = if resolved.is_empty() {
                    session_id.clone()
                } else {
                    resolved
                };
                ready.push(Candidate {
                    url,
                    key,
                    advertised: model_id.clone(),
                    model_id,
                    session_id,
                    target: target.clone(),
                });
            }
        }
        // A load the app accepted but has not spawned yet (queued, validating
        // or stopping the model it replaces) is loading too, not missing.
        let pending = self.sessions.pending_launches();
        loading += pending.len();
        for (session_id, launch) in pending {
            if !launch.model.trim().is_empty() {
                let model_id =
                    api_model_id(crate::model_names::resolve_display_name(&launch.model));
                if !model_id.is_empty() {
                    loading_models.push((session_id, model_id));
                }
            }
        }
        ready.sort_by(|a, b| (&a.model_id, &a.session_id).cmp(&(&b.model_id, &b.session_id)));
        // Two sessions serving the same file must stay individually
        // addressable, so each is advertised with its session id appended.
        for index in 0..ready.len() {
            let shared = (index > 0 && ready[index - 1].model_id == ready[index].model_id)
                || (index + 1 < ready.len() && ready[index + 1].model_id == ready[index].model_id);
            if shared {
                ready[index].advertised =
                    format!("{}@{}", ready[index].model_id, ready[index].session_id);
            }
        }
        Catalog {
            ready,
            loading,
            loading_models,
        }
    }

    /// Resolve `requested` against the sessions ready right now and lease the
    /// winner for the lifetime of the returned guard.
    pub(super) fn acquire(&self, requested: Option<&str>) -> Result<Lease, RouteError> {
        // A session can be stopped or replaced between the snapshot and the
        // lease. The lease then refuses, and a fresh snapshot decides again.
        for _ in 0..4 {
            let catalog = self.snapshot();
            let candidate = catalog.select(requested)?;
            if let Some(lease) = Lease::begin(candidate) {
                return Ok(lease);
            }
        }
        Err(RouteError::Changed)
    }

    /// Attachment preprocessing chooses a session explicitly, so an unloaded
    /// target never falls back to a different model with the same file name.
    pub(super) fn acquire_session(&self, session_id: &str) -> Result<Lease, ApiError> {
        for _ in 0..4 {
            let catalog = self.snapshot();
            let target = catalog
                .ready
                .iter()
                .find(|candidate| candidate.session_id == session_id)
                .ok_or_else(|| {
                    ApiError::new(
                        400,
                        "transcription_session_unavailable",
                        "the selected transcription session is not running",
                    )
                })?;
            if let Some(lease) = Lease::begin(target) {
                return Ok(lease);
            }
        }
        Err(ApiError::new(
            503,
            "model_changed",
            "the transcription session changed; retry",
        ))
    }
}

/// The id the API gives a model: its display name without the `.gguf`
/// extension, which external apps would otherwise show as part of the name.
/// Safetensors names keep theirs, since a bare stem there usually names a
/// directory-based snapshot model instead.
pub(super) fn api_model_id(display: String) -> String {
    let len = display.len();
    if len > 5
        && display.is_char_boundary(len - 5)
        && display[len - 5..].eq_ignore_ascii_case(".gguf")
    {
        display[..len - 5].to_owned()
    } else {
        display
    }
}

/// A model name from a request, in the form the API lists it. Clients set up
/// while ids still carried `.gguf` may keep sending it, on the bare name or
/// before an `@session` suffix.
pub(super) fn requested_model_id(name: &str) -> String {
    let name = api_model_id(name.to_owned());
    match name.rsplit_once('@') {
        Some((model, session)) if !model.is_empty() && !session.is_empty() => {
            format!("{}@{session}", api_model_id(model.to_owned()))
        }
        _ => name,
    }
}

/// The model file a ready session loaded. Readiness replaces `state.model`
/// with the id the runtime itself reports (a registered runtime's served name
/// or a llama.cpp alias, often without the `.gguf` extension), so the API
/// names the session after the launched file instead. That keeps a loaded
/// model on the same id it is listed under while unloaded, so it is listed
/// once and a client's configured id keeps working after the model loads.
fn loaded_model(state: &ServerState) -> String {
    state
        .execution
        .as_ref()
        .map(|execution| execution.active_model.trim())
        .filter(|model| !model.is_empty())
        .map_or_else(|| state.model.clone(), str::to_owned)
}

fn lock(target: &Mutex<ServerState>) -> MutexGuard<'_, ServerState> {
    target.lock().unwrap_or_else(|error| error.into_inner())
}

pub(super) struct Candidate {
    pub session_id: String,
    /// Display name of the loaded model: no directory, revision hash or
    /// split-part suffix.
    pub model_id: String,
    /// The id `GET /v1/models` lists; unique among ready sessions.
    pub advertised: String,
    target: Arc<Mutex<ServerState>>,
    url: String,
    key: String,
}

pub(super) struct Catalog {
    pub ready: Vec<Candidate>,
    loading: usize,
    loading_models: Vec<(String, String)>,
}

pub(super) enum RouteError {
    NoModel {
        loading: bool,
    },
    Loading {
        requested: String,
    },
    Required {
        available: Vec<String>,
    },
    NotFound {
        requested: String,
        available: Vec<String>,
    },
    Ambiguous {
        requested: String,
        candidates: Vec<String>,
    },
    Changed,
}

impl RouteError {
    /// Whether no ready session serves the model a request named, and no
    /// load is under way that might be serving it shortly.
    pub(super) fn is_missing_model(&self) -> bool {
        matches!(
            self,
            Self::NotFound { .. } | Self::NoModel { loading: false }
        )
    }

    pub(super) fn into_api_error(self) -> ApiError {
        match self {
            Self::NoModel { loading: true } => ApiError::new(
                503,
                "model_loading",
                "a model is still loading; retry when it is ready",
            ),
            Self::Loading { requested } => ApiError::new(
                503,
                "model_loading",
                format!("the model `{requested}` is still loading; retry when it is ready"),
            )
            .with_param("model"),
            Self::NoModel { loading: false } => ApiError::new(
                503,
                "model_not_loaded",
                "no model is loaded; load a model in AioLM and retry",
            ),
            Self::Required { available } => ApiError::new(
                400,
                "model_required",
                format!(
                    "several models are loaded, so `model` is required; available: {}",
                    available.join(", ")
                ),
            )
            .with_param("model"),
            Self::NotFound {
                requested,
                available,
            } => ApiError::new(
                404,
                "model_not_found",
                format!(
                    "the model `{requested}` is not loaded; available: {}",
                    available.join(", ")
                ),
            )
            .with_param("model"),
            Self::Ambiguous {
                requested,
                candidates,
            } => ApiError::new(
                400,
                "ambiguous_model",
                format!(
                    "the model `{requested}` matches several loaded sessions; use one of: {}",
                    candidates.join(", ")
                ),
            )
            .with_param("model"),
            Self::Changed => ApiError::new(
                503,
                "model_changed",
                "the model changed while the request was being routed; retry",
            ),
        }
    }
}

impl Catalog {
    fn advertised(&self) -> Vec<String> {
        self.ready
            .iter()
            .map(|candidate| candidate.advertised.clone())
            .collect()
    }

    /// Pick the session for `requested`. A name that matches several sessions
    /// is an error rather than a guess; a request without a model goes to the
    /// default session, or to the only loaded one.
    pub(super) fn select(&self, requested: Option<&str>) -> Result<&Candidate, RouteError> {
        if self.ready.is_empty() {
            return Err(RouteError::NoModel {
                loading: self.loading > 0,
            });
        }
        let Some(name) = requested
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(requested_model_id)
        else {
            if let Some(default) = self
                .ready
                .iter()
                .find(|candidate| candidate.session_id == DEFAULT_SESSION_ID)
            {
                return Ok(default);
            }
            return match self.ready.as_slice() {
                [only] => Ok(only),
                _ => Err(RouteError::Required {
                    available: self.advertised(),
                }),
            };
        };
        let exact: Vec<&Candidate> = self
            .ready
            .iter()
            .filter(|candidate| candidate.advertised == name)
            .collect();
        if let [only] = exact.as_slice() {
            return Ok(only);
        }
        // A bare file name that several sessions share is advertised only in
        // its disambiguated form, so it matches nothing exactly.
        let candidates = if exact.is_empty() {
            self.ready
                .iter()
                .filter(|candidate| candidate.model_id == name)
                .collect()
        } else {
            exact
        };
        if candidates.len() > 1 {
            return Err(RouteError::Ambiguous {
                requested: name.to_string(),
                candidates: candidates
                    .iter()
                    .map(|candidate| candidate.advertised.clone())
                    .collect(),
            });
        }
        if self.loading_models.iter().any(|(session_id, model_id)| {
            *model_id == name || format!("{model_id}@{session_id}") == name
        }) {
            return Err(RouteError::Loading {
                requested: name.to_string(),
            });
        }
        Err(RouteError::NotFound {
            requested: name.to_string(),
            available: self.advertised(),
        })
    }
}

/// One in-flight external request against one model process.
///
/// Holding a lease counts as an active request on the session, which keeps
/// idle auto-unload and model replacement away while active. Manual unload
/// signals `cancel` so in-flight gateway waits abort immediately and dropping
/// the lease releases the count without mutating a replacement launch.
pub(super) struct Lease {
    target: Arc<Mutex<ServerState>>,
    session_id: String,
    model_id: String,
    upstream: String,
    key: String,
    engine: Option<crate::providers::protocol::EngineInfo>,
    cancel: tokio::sync::watch::Receiver<bool>,
}

impl Lease {
    pub(super) fn session_id(&self) -> &str {
        &self.session_id
    }

    pub(super) fn model_id(&self) -> &str {
        &self.model_id
    }
}

impl Lease {
    /// Count the request only if the session is still the launch the snapshot
    /// saw. The check and the increment share one lock, so a concurrent
    /// replacement either sees the request or makes this refuse.
    fn begin(candidate: &Candidate) -> Option<Self> {
        let mut state = lock(&candidate.target);
        if state.lifecycle != Lifecycle::Ready || state.api_key != candidate.key {
            return None;
        }
        let cancel = state.subscribe_request_cancel();
        state.begin_request();
        Some(Self {
            target: candidate.target.clone(),
            session_id: candidate.session_id.clone(),
            model_id: candidate.advertised.clone(),
            upstream: candidate.url.clone(),
            key: candidate.key.clone(),
            engine: state.engine.clone(),
            cancel,
        })
    }

    pub(super) async fn wait_cancelled(&self) {
        let mut rx = self.cancel.clone();
        let _ = rx.wait_for(|cancelled| *cancelled).await;
    }

    pub(super) fn is_cancelled(&self) -> bool {
        *self.cancel.borrow()
    }

    /// Base URL of the model process, ending in `/v1`.
    pub(super) fn upstream(&self) -> &str {
        &self.upstream
    }

    /// The private key of this model process. It never leaves the app.
    pub(super) fn upstream_key(&self) -> &str {
        &self.key
    }

    /// Whether the leased engine is known to accept `stream_options.include_usage`.
    pub(super) fn stream_usage_supported(&self) -> Option<bool> {
        self.engine
            .as_ref()
            .and_then(|engine| engine.stream_usage_supported)
    }

    pub(super) fn adapt(
        &self,
        endpoint: &str,
        body: &mut serde_json::Value,
    ) -> Result<(), ApiError> {
        if let Some(engine) = &self.engine {
            crate::providers::protocol::adapt_request(
                engine,
                endpoint,
                body,
                crate::providers::protocol::RequestDefaultsPolicy::Apply,
            )
            .map_err(|error| ApiError::new(400, error.code, error.message))?;
        } else if endpoint.starts_with("audio/") {
            return Err(ApiError::new(
                400,
                "unsupported_task",
                "this session has no verified audio transcription capability",
            ));
        }
        Ok(())
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        let mut state = lock(&self.target);
        // Stopping or replacing a session clears its request count and
        // rotates the private key, so a key mismatch means this request was
        // already discarded and must not be subtracted from a newer launch.
        if state.api_key == self.key {
            state.end_request();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ready(target: &Arc<Mutex<ServerState>>, url: &str, key: &str, model: &str) {
        let mut state = target.lock().unwrap();
        state.lifecycle = Lifecycle::Ready;
        state.url = url.into();
        state.api_key = key.into();
        state.model = model.into();
    }

    fn source() -> (ModelSource, Arc<Mutex<ServerState>>, Arc<SessionManager>) {
        let default = Arc::new(Mutex::new(ServerState::new()));
        let sessions = Arc::new(SessionManager::new());
        let source = ModelSource::new(
            default.clone(),
            Arc::new(ErrBuf::default()),
            sessions.clone(),
        );
        (source, default, sessions)
    }

    fn add_named(sessions: &SessionManager, id: &str, model: &str) -> Arc<Mutex<ServerState>> {
        let entry = sessions.get_or_create(id, model).unwrap();
        ready(
            &entry.state,
            &format!("http://127.0.0.1:1/{id}/v1"),
            &format!("key-{id}"),
            model,
        );
        entry.state.clone()
    }

    fn active(target: &Arc<Mutex<ServerState>>) -> u32 {
        target.lock().unwrap().active_requests
    }

    fn resolved(source: &ModelSource, requested: Option<&str>) -> Result<String, String> {
        let catalog = source.snapshot();
        catalog
            .select(requested)
            .map(|candidate| candidate.session_id.clone())
            .map_err(|error| error.into_api_error().code.to_string())
    }

    #[test]
    fn model_ids_are_display_names_from_either_path_style() {
        use crate::model_names::display_name;
        assert_eq!(display_name("C:\\models\\qwen.gguf"), "qwen.gguf");
        assert_eq!(display_name("/home/u/models/qwen.gguf"), "qwen.gguf");
        assert_eq!(display_name("qwen.gguf"), "qwen.gguf");
    }

    #[test]
    fn split_models_and_snapshots_are_advertised_by_display_name() {
        let (source, default, sessions) = source();
        ready(
            &default,
            "http://127.0.0.1:1/v1",
            "key-d",
            "C:\\models\\qwen-00001-of-00004.gguf",
        );
        add_named(&sessions, "s1", "/models/llama-0001-of-0003.gguf");
        let revision = "a".repeat(40);
        add_named(
            &sessions,
            "s2",
            &format!("/models/hf/owner/gemma/snapshots/{revision}"),
        );
        let ids: Vec<String> = source
            .snapshot()
            .ready
            .iter()
            .map(|candidate| candidate.advertised.clone())
            .collect();
        assert_eq!(ids, ["gemma", "llama", "qwen"]);
        assert_eq!(resolved(&source, Some("qwen")), Ok("default".into()));
        // A client still configured with the extension reaches the same model.
        assert_eq!(resolved(&source, Some("qwen.gguf")), Ok("default".into()));
        assert_eq!(resolved(&source, Some("llama.gguf")), Ok("s1".into()));
        assert_eq!(resolved(&source, Some("gemma")), Ok("s2".into()));
        // The raw part name is not advertised.
        assert_eq!(
            resolved(&source, Some("qwen-00001-of-00004.gguf")),
            Err("model_not_found".into())
        );
    }

    #[test]
    fn a_split_model_loaded_twice_is_disambiguated_by_session() {
        let (source, default, sessions) = source();
        ready(
            &default,
            "http://127.0.0.1:1/v1",
            "key-d",
            "/a/qwen-00001-of-00002.gguf",
        );
        add_named(&sessions, "s1", "/b/qwen-0001-of-0002.gguf");
        let ids: Vec<String> = source
            .snapshot()
            .ready
            .iter()
            .map(|candidate| candidate.advertised.clone())
            .collect();
        assert_eq!(ids, ["qwen@default", "qwen@s1"]);
        assert_eq!(
            resolved(&source, Some("qwen.gguf")),
            Err("ambiguous_model".into())
        );
    }

    #[test]
    fn nothing_ready_is_no_model_and_a_starting_session_is_loading() {
        let (source, default, _) = source();
        assert_eq!(resolved(&source, None), Err("model_not_loaded".into()));
        default.lock().unwrap().lifecycle = Lifecycle::Starting;
        assert_eq!(resolved(&source, None), Err("model_loading".into()));
        assert_eq!(
            resolved(&source, Some("anything")),
            Err("model_loading".into())
        );
        default.lock().unwrap().lifecycle = Lifecycle::Failed;
        assert_eq!(resolved(&source, None), Err("model_not_loaded".into()));
    }

    #[test]
    fn an_accepted_load_without_a_process_yet_is_loading_not_missing() {
        let (source, default, sessions) = source();
        default.lock().unwrap().lifecycle = Lifecycle::Failed;
        let queued = sessions
            .begin_pending_launch(
                "named",
                crate::session::PendingLaunch::new("models/queued.gguf", None),
            )
            .unwrap();
        assert_eq!(resolved(&source, None), Err("model_loading".into()));
        sessions.cancel_pending_start("named");
        assert_eq!(resolved(&source, None), Err("model_not_loaded".into()));
        drop(queued);
        assert_eq!(resolved(&source, None), Err("model_not_loaded".into()));
    }

    #[test]
    fn requests_route_by_file_name_and_unknown_names_are_not_guessed() {
        let (source, default, sessions) = source();
        ready(
            &default,
            "http://127.0.0.1:1/v1",
            "key-d",
            "C:\\m\\alpha.gguf",
        );
        add_named(&sessions, "s1", "/m/beta.gguf");
        assert_eq!(resolved(&source, Some("alpha.gguf")), Ok("default".into()));
        assert_eq!(resolved(&source, Some("beta.gguf")), Ok("s1".into()));
        assert_eq!(
            resolved(&source, Some("gamma.gguf")),
            Err("model_not_found".into())
        );
        // Even with one candidate left, an unadvertised name is refused.
        default.lock().unwrap().lifecycle = Lifecycle::Stopped;
        assert_eq!(
            resolved(&source, Some("alpha.gguf")),
            Err("model_not_found".into())
        );
        assert_eq!(resolved(&source, Some("beta.gguf")), Ok("s1".into()));
    }

    #[test]
    fn a_missing_model_prefers_the_default_session_then_the_only_one() {
        let (source, default, sessions) = source();
        add_named(&sessions, "s1", "beta.gguf");
        assert_eq!(resolved(&source, None), Ok("s1".into()));
        add_named(&sessions, "s2", "gamma.gguf");
        assert_eq!(resolved(&source, None), Err("model_required".into()));
        ready(&default, "http://127.0.0.1:1/v1", "key-d", "alpha.gguf");
        assert_eq!(resolved(&source, Some("  ")), Ok("default".into()));
    }

    #[test]
    fn a_file_loaded_twice_is_ambiguous_until_addressed_by_session() {
        let (source, default, sessions) = source();
        ready(&default, "http://127.0.0.1:1/v1", "key-d", "/a/same.gguf");
        add_named(&sessions, "s1", "/b/same.gguf");
        add_named(&sessions, "s2", "other.gguf");
        let catalog = source.snapshot();
        let ids: Vec<&str> = catalog
            .ready
            .iter()
            .map(|c| c.advertised.as_str())
            .collect();
        assert_eq!(ids, ["other", "same@default", "same@s1"]);
        assert_eq!(
            resolved(&source, Some("same.gguf")),
            Err("ambiguous_model".into())
        );
        assert_eq!(resolved(&source, Some("same@s1")), Ok("s1".into()));
        assert_eq!(resolved(&source, Some("same.gguf@s1")), Ok("s1".into()));
        assert_eq!(
            resolved(&source, Some("same.gguf@default")),
            Ok("default".into())
        );
        let message = catalog
            .select(Some("same.gguf"))
            .err()
            .unwrap()
            .into_api_error()
            .message;
        assert!(message.contains("same@default") && message.contains("same@s1"));
        // Once the duplicate goes away the plain name works again.
        sessions.get("s1").unwrap().state.lock().unwrap().lifecycle = Lifecycle::Stopped;
        assert_eq!(resolved(&source, Some("same.gguf")), Ok("default".into()));
    }

    #[test]
    fn sorted_catalogs_preserve_unique_and_duplicate_advertisements() {
        let (source, default, sessions) = source();
        ready(
            &default,
            "http://127.0.0.1:1/v1",
            "key-d",
            r"C:\models\shared.gguf",
        );
        add_named(&sessions, "s3", "/models/unique-b.gguf");
        add_named(&sessions, "s1", r"C:\models\unique-a.gguf");
        add_named(&sessions, "s2", "/models/shared.gguf");
        add_named(&sessions, "s4", r"D:\models\unique-a.gguf");

        let catalog = source.snapshot();
        let actual: Vec<(&str, &str, &str)> = catalog
            .ready
            .iter()
            .map(|candidate| {
                (
                    candidate.model_id.as_str(),
                    candidate.session_id.as_str(),
                    candidate.advertised.as_str(),
                )
            })
            .collect();
        assert_eq!(
            actual,
            vec![
                ("shared", "default", "shared@default"),
                ("shared", "s2", "shared@s2"),
                ("unique-a", "s1", "unique-a@s1"),
                ("unique-a", "s4", "unique-a@s4"),
                ("unique-b", "s3", "unique-b"),
            ]
        );
        assert_eq!(catalog.select(None).ok().unwrap().session_id, "default");
        assert!(matches!(
            catalog.select(Some("shared.gguf")),
            Err(RouteError::Ambiguous { .. })
        ));
        assert_eq!(
            catalog
                .select(Some("unique-a.gguf@s4"))
                .ok()
                .unwrap()
                .session_id,
            "s4"
        );
        assert_eq!(
            catalog
                .select(Some("unique-b.gguf"))
                .ok()
                .unwrap()
                .session_id,
            "s3"
        );
    }

    #[test]
    fn a_lease_counts_as_an_active_request_until_dropped() {
        let (source, default, _) = source();
        ready(&default, "http://127.0.0.1:1/v1", "key-d", "alpha.gguf");
        let lease = source.acquire(Some("alpha.gguf")).ok().unwrap();
        assert_eq!(lease.upstream(), "http://127.0.0.1:1/v1");
        assert_eq!(lease.upstream_key(), "key-d");
        assert_eq!(active(&default), 1);
        let second = source.acquire(None).ok().unwrap();
        assert_eq!(active(&default), 2);
        drop(lease);
        assert_eq!(active(&default), 1);
        drop(second);
        assert_eq!(active(&default), 0);
    }

    #[test]
    fn a_stale_lease_never_subtracts_from_a_replacement_launch() {
        let (source, default, _) = source();
        ready(&default, "http://127.0.0.1:1/v1", "key-old", "alpha.gguf");
        let stale = source.acquire(None).ok().unwrap();
        // What stopping and relaunching the session does to its state.
        {
            let mut state = default.lock().unwrap();
            state.lifecycle = Lifecycle::Stopped;
            state.api_key.clear();
            state.active_requests = 0;
        }
        ready(&default, "http://127.0.0.1:2/v1", "key-new", "beta.gguf");
        let current = source.acquire(None).ok().unwrap();
        assert_eq!(current.upstream(), "http://127.0.0.1:2/v1");
        assert_eq!(active(&default), 1);
        drop(stale);
        assert_eq!(active(&default), 1, "the old request was already discarded");
        drop(current);
        assert_eq!(active(&default), 0);
    }

    #[test]
    fn a_worker_that_exited_is_no_longer_advertised() {
        let (source, default, _) = source();
        let child = if cfg!(windows) {
            std::process::Command::new("cmd")
                .args(["/C", "exit", "0"])
                .spawn()
                .unwrap()
        } else {
            std::process::Command::new("sh")
                .args(["-c", "exit 0"])
                .spawn()
                .unwrap()
        };
        {
            let mut state = default.lock().unwrap();
            state.attach_starting(
                child,
                "http://127.0.0.1:1/v1".into(),
                "key-d".into(),
                "alpha.gguf".into(),
                String::new(),
                String::new(),
            );
            state.lifecycle = Lifecycle::Ready;
        }
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !source.snapshot().ready.is_empty() {
            assert!(
                std::time::Instant::now() < deadline,
                "exit was never noticed"
            );
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert_eq!(default.lock().unwrap().lifecycle, Lifecycle::Crashed);
        assert!(matches!(
            source.acquire(None),
            Err(RouteError::NoModel { .. })
        ));
    }

    #[test]
    fn a_session_that_stops_before_the_lease_is_never_leased() {
        let (source, default, _) = source();
        ready(&default, "http://127.0.0.1:1/v1", "key-d", "alpha.gguf");
        let catalog = source.snapshot();
        let candidate = catalog.select(None).ok().unwrap();
        default.lock().unwrap().lifecycle = Lifecycle::Stopping;
        assert!(Lease::begin(candidate).is_none());
        assert_eq!(active(&default), 0);
        assert!(matches!(
            source.acquire(None),
            Err(RouteError::NoModel { .. })
        ));
    }

    #[test]
    fn a_loading_model_is_reported_as_loading_even_while_another_model_is_ready() {
        let (source, default, sessions) = source();
        ready(&default, "http://127.0.0.1:1/v1", "key-d", "alpha.gguf");
        let _pending = sessions
            .begin_pending_launch(
                "s1",
                crate::session::PendingLaunch::new("models/beta.gguf", None),
            )
            .unwrap();
        let starting = sessions.get_or_create("s2", "Starting").unwrap();
        {
            let mut state = starting.state.lock().unwrap();
            state.lifecycle = Lifecycle::Starting;
            state.model = "models/gamma.gguf".into();
        }
        assert_eq!(resolved(&source, Some("alpha.gguf")), Ok("default".into()));
        assert_eq!(
            resolved(&source, Some("beta.gguf")),
            Err("model_loading".into())
        );
        assert_eq!(
            resolved(&source, Some("beta.gguf@s1")),
            Err("model_loading".into())
        );
        assert_eq!(
            resolved(&source, Some("gamma.gguf")),
            Err("model_loading".into())
        );
        assert_eq!(
            resolved(&source, Some("unloaded.gguf")),
            Err("model_not_found".into())
        );
    }
}
