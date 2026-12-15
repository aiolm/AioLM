//! The chat's web tools: searching the web and reading a page.
//!
//! Whether they run is decided here, not by the webview: the setting is
//! kept in `chat-web.json`, off by default because queries leave this
//! computer, and a call made while it is off is refused. API keys for
//! search providers live in the platform credential store; the settings
//! file only records which providers have one.

pub(crate) mod extract;
pub(crate) mod net;
pub(crate) mod search;

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::benchmark::sharing::vault;
use crate::error::AppError;
use search::Provider;

const SETTINGS_FILE: &str = "chat-web.json";
/// Non-secret service name the provider keys are stored under.
const KEY_SERVICE: &str = "aiolm-web-search";
const MAX_KEY_LEN: usize = 512;
const MAX_QUERY_CHARS: usize = 500;
pub(crate) const DEFAULT_PAGE_CHARS: usize = 20_000;
pub(crate) const MAX_PAGE_CHARS: usize = 100_000;

pub(crate) const SEARCH_TOOL: &str = "aiolm_web_search";
pub(crate) const FETCH_TOOL: &str = "aiolm_web_fetch";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct WebSettings {
    pub(crate) enabled: bool,
    pub(crate) provider: Provider,
    pub(crate) searxng_url: Option<String>,
    /// Providers with a key in the credential store.
    pub(crate) keys: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct WebLink {
    pub(crate) title: String,
    pub(crate) url: String,
}

/// A finished web call: what the model reads and the pages it touched.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct WebOutcome {
    pub(crate) content: String,
    pub(crate) links: Vec<WebLink>,
}

pub(crate) struct WebStore {
    home: PathBuf,
    state: Mutex<WebSettings>,
}

fn valid_searxng(url: &str) -> Result<String, AppError> {
    let parsed = reqwest::Url::parse(url.trim())
        .map_err(|_| AppError::validation("the SearXNG address is not a valid URL"))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(AppError::validation(
            "the SearXNG address must be an http or https URL",
        ));
    }
    let mut text = parsed.to_string();
    // Joining `search` keeps the instance's own path only with a trailing slash.
    if !text.ends_with('/') {
        text.push('/');
    }
    Ok(text)
}

fn key_name(provider: Provider) -> Result<&'static str, AppError> {
    provider.key_name().ok_or_else(|| {
        AppError::validation(format!("{} does not use an API key", provider.label()))
    })
}

fn vault_error(error: vault::VaultError) -> AppError {
    AppError::unavailable(error.to_string())
}

impl WebStore {
    pub(crate) fn open(home: PathBuf) -> Self {
        let state = std::fs::read(home.join(SETTINGS_FILE))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<WebSettings>(&bytes).ok())
            .map(|mut settings| {
                settings.searxng_url = settings
                    .searxng_url
                    .and_then(|url| valid_searxng(&url).ok());
                settings
                    .keys
                    .retain(|name| name == "brave" || name == "tavily");
                settings
            })
            .unwrap_or_default();
        Self {
            home,
            state: Mutex::new(state),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, WebSettings> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub(crate) fn settings(&self) -> WebSettings {
        self.lock().clone()
    }

    fn save(&self, settings: &WebSettings) -> Result<(), AppError> {
        std::fs::create_dir_all(&self.home)
            .map_err(|error| AppError::io("cannot create the app folder", &error))?;
        let bytes = serde_json::to_vec_pretty(settings)
            .map_err(|error| AppError::internal(format!("cannot encode web settings: {error}")))?;
        let path = self.home.join(SETTINGS_FILE);
        let temporary = self
            .home
            .join(format!("{SETTINGS_FILE}.{}.tmp", uuid::Uuid::new_v4()));
        std::fs::write(&temporary, bytes)
            .and_then(|()| std::fs::rename(&temporary, &path))
            .map_err(|error| {
                let _ = std::fs::remove_file(&temporary);
                AppError::io("cannot save web settings", &error)
            })
    }

    fn change(&self, edit: impl FnOnce(&mut WebSettings)) -> Result<WebSettings, AppError> {
        let mut state = self.lock();
        let mut next = state.clone();
        edit(&mut next);
        self.save(&next)?;
        *state = next.clone();
        Ok(next)
    }

    pub(crate) fn update(
        &self,
        enabled: bool,
        provider: Provider,
        searxng_url: Option<String>,
    ) -> Result<WebSettings, AppError> {
        let searxng_url = match searxng_url.as_deref().map(str::trim) {
            Some("") | None => None,
            Some(url) => Some(valid_searxng(url)?),
        };
        self.change(|settings| {
            settings.enabled = enabled;
            settings.provider = provider;
            settings.searxng_url = searxng_url;
        })
    }

    pub(crate) fn set_key(&self, provider: Provider, key: &str) -> Result<WebSettings, AppError> {
        let name = key_name(provider)?;
        let key = key.trim();
        if key.is_empty() || key.len() > MAX_KEY_LEN || key.chars().any(char::is_control) {
            return Err(AppError::validation("the API key is not valid"));
        }
        vault::set_text_secret(KEY_SERVICE, name, key).map_err(vault_error)?;
        self.change(|settings| {
            if !settings.keys.iter().any(|stored| stored == name) {
                settings.keys.push(name.to_owned());
            }
        })
    }

    pub(crate) fn clear_key(&self, provider: Provider) -> Result<WebSettings, AppError> {
        let name = key_name(provider)?;
        vault::delete_text_secret(KEY_SERVICE, name).map_err(vault_error)?;
        self.change(|settings| settings.keys.retain(|stored| stored != name))
    }
}

/// The app's store, opened on first use so an unused chat reads nothing.
pub(crate) fn store() -> Result<&'static WebStore, AppError> {
    static STORE: OnceLock<WebStore> = OnceLock::new();
    if let Some(store) = STORE.get() {
        return Ok(store);
    }
    let home = crate::home::resolve_aiolm_home().map_err(AppError::validation)?;
    Ok(STORE.get_or_init(|| WebStore::open(home)))
}

fn string_arg<'a>(arguments: &'a Value, key: &str) -> Option<&'a str> {
    arguments
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn count_arg(arguments: &Value, key: &str) -> Option<usize> {
    arguments
        .get(key)
        .and_then(Value::as_u64)
        .map(|value| value.min(usize::MAX as u64) as usize)
}

/// Characters `[offset, offset + limit)` of `text`, and whether more follow.
pub(crate) fn char_window(text: &str, offset: usize, limit: usize) -> (&str, bool) {
    let mut indices = text
        .char_indices()
        .map(|(at, _)| at)
        .chain(std::iter::once(text.len()));
    let start = indices.nth(offset).unwrap_or(text.len());
    let end = indices.nth(limit.saturating_sub(1)).unwrap_or(text.len());
    (&text[start..end.max(start)], end < text.len())
}

fn page_text(page: &net::Page) -> Result<(Option<String>, String), AppError> {
    let media = page
        .content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let html = media.is_empty() || media == "text/html" || media == "application/xhtml+xml";
    if html {
        let extracted = extract::html_to_markdown(&extract::decode(&page.content_type, &page.body));
        return Ok((extracted.title, extracted.text));
    }
    let textual = media.starts_with("text/")
        || media.ends_with("+json")
        || media.ends_with("+xml")
        || matches!(
            media.as_str(),
            "application/json" | "application/xml" | "application/javascript"
        );
    if !textual {
        return Err(AppError::validation(format!(
            "{media} content cannot be read as text"
        )));
    }
    Ok((
        None,
        extract::decode(&page.content_type, &page.body)
            .trim()
            .to_owned(),
    ))
}

/// What the model reads for a page, one window of it at a time.
pub(crate) fn describe_page(
    url: &str,
    title: Option<&str>,
    text: &str,
    offset: usize,
    limit: usize,
    cut: bool,
) -> String {
    let (window, more) = char_window(text, offset, limit);
    let mut out = String::new();
    if let Some(title) = title {
        out.push_str(&format!("Title: {title}\n"));
    }
    out.push_str(&format!("URL: {url}\n\n"));
    if window.is_empty() {
        out.push_str(if offset > 0 {
            "(nothing past this offset)"
        } else {
            "(the page has no readable text)"
        });
    } else {
        out.push_str(window);
    }
    if more {
        let next = offset + window.chars().count();
        out.push_str(&format!(
            "\n\n[Shown up to character {next} of {}. Call again with offset {next} to read more.]",
            text.chars().count()
        ));
    } else if cut {
        out.push_str("\n\n[The page was larger than 2 MB; only its start was read.]");
    }
    out
}

/// Run one web tool call. Refused while web search is turned off.
pub(crate) async fn call(
    name: &str,
    arguments: Value,
    call_id: &str,
) -> Result<WebOutcome, AppError> {
    let (_registration, mut cancel) = crate::mcp::register_tool_call(call_id)?;
    let web = store()?;
    let settings = web.settings();
    if !settings.enabled {
        return Err(AppError::denied(
            "web search is turned off; ask the user to turn on Web search in the + menu beside the message box",
        )
        .with_code("web_search_disabled"));
    }
    match name {
        SEARCH_TOOL => {
            let query = string_arg(&arguments, "query")
                .ok_or_else(|| AppError::validation("query is required"))?;
            if query.chars().count() > MAX_QUERY_CHARS {
                return Err(AppError::validation(format!(
                    "the query is longer than {MAX_QUERY_CHARS} characters"
                )));
            }
            let limit = count_arg(&arguments, "max_results").unwrap_or(5);
            let provider = settings.provider;
            let key = match provider.key_name() {
                Some(name) if settings.keys.iter().any(|stored| stored == name) => {
                    let name = name.to_owned();
                    tokio::task::spawn_blocking(move || vault::get_text_secret(KEY_SERVICE, &name))
                        .await
                        .map_err(|error| AppError::internal(format!("key lookup failed: {error}")))?
                        .map_err(vault_error)?
                }
                _ => None,
            };
            let results = cancel
                .guard(search::search(
                    provider,
                    key.as_deref(),
                    settings.searxng_url.as_deref(),
                    query,
                    limit,
                ))
                .await??;
            Ok(WebOutcome {
                content: search::describe(provider, query, &results),
                links: results
                    .into_iter()
                    .map(|item| WebLink {
                        title: item.title,
                        url: item.url,
                    })
                    .collect(),
            })
        }
        FETCH_TOOL => {
            let url = string_arg(&arguments, "url")
                .ok_or_else(|| AppError::validation("url is required"))?;
            let offset = count_arg(&arguments, "offset").unwrap_or(0);
            let limit = count_arg(&arguments, "max_chars")
                .unwrap_or(DEFAULT_PAGE_CHARS)
                .clamp(1_000, MAX_PAGE_CHARS);
            let page = net::fetch_public(url, &mut cancel).await?;
            let (page, (title, text)) = tokio::task::spawn_blocking(move || {
                let read = page_text(&page);
                read.map(|read| (page, read))
            })
            .await
            .map_err(|error| AppError::internal(format!("page reading failed: {error}")))??;
            let content = describe_page(
                &page.url,
                title.as_deref(),
                &text,
                offset,
                limit,
                page.truncated,
            );
            Ok(WebOutcome {
                content,
                links: vec![WebLink {
                    title: title.unwrap_or_else(|| page.url.clone()),
                    url: page.url,
                }],
            })
        }
        _ => Err(AppError::not_found(format!("unknown web tool: {name}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home() -> PathBuf {
        let home = std::env::temp_dir().join(format!("aiolm-chat-web-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&home).unwrap();
        home
    }

    #[test]
    fn web_search_starts_off_and_its_settings_survive_a_restart() {
        let home = home();
        let store = WebStore::open(home.clone());
        assert_eq!(store.settings(), WebSettings::default());
        assert!(!store.settings().enabled);
        store
            .update(
                true,
                Provider::Searxng,
                Some("https://search.example/instance".into()),
            )
            .unwrap();
        let reopened = WebStore::open(home.clone());
        assert_eq!(reopened.settings().provider, Provider::Searxng);
        assert_eq!(
            reopened.settings().searxng_url.as_deref(),
            Some("https://search.example/instance/")
        );
        assert!(reopened.settings().enabled);
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn unusable_settings_are_refused_or_dropped() {
        let home = home();
        let store = WebStore::open(home.clone());
        assert!(store
            .update(true, Provider::Searxng, Some("file:///etc".into()))
            .is_err());
        assert!(
            !store.settings().enabled,
            "a refused update changes nothing"
        );
        assert!(store.set_key(Provider::Duckduckgo, "key").is_err());
        assert!(store.set_key(Provider::Brave, "  ").is_err());
        std::fs::write(
            home.join(SETTINGS_FILE),
            r#"{"enabled":true,"searxngUrl":"ftp://x","keys":["brave","other"]}"#,
        )
        .unwrap();
        let reopened = WebStore::open(home.clone());
        assert_eq!(reopened.settings().searxng_url, None);
        assert_eq!(reopened.settings().keys, vec!["brave".to_owned()]);
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn pages_are_read_a_window_at_a_time() {
        assert_eq!(char_window("가나다라마", 1, 2), ("나다", true));
        assert_eq!(char_window("가나다", 1, 10), ("나다", false));
        assert_eq!(char_window("가나", 5, 3), ("", false));
        let text = describe_page("https://r.example/", Some("River"), "abcdef", 0, 4, false);
        assert_eq!(text, "Title: River\nURL: https://r.example/\n\nabcd\n\n[Shown up to character 4 of 6. Call again with offset 4 to read more.]");
        assert!(describe_page("https://r.example/", None, "ab", 0, 4, true)
            .ends_with("only its start was read.]"));
    }

    #[test]
    fn binary_pages_are_refused_and_text_is_kept() {
        let page = |content_type: &str, body: &[u8]| net::Page {
            url: "https://x.example/".into(),
            content_type: content_type.into(),
            body: body.to_vec(),
            truncated: false,
        };
        assert!(page_text(&page("image/png", b"\x89PNG")).is_err());
        assert_eq!(
            page_text(&page("application/json", b" {\"a\":1} "))
                .unwrap()
                .1,
            "{\"a\":1}"
        );
        assert_eq!(
            page_text(&page("text/html", b"<title>T</title><p>Body</p>")).unwrap(),
            (Some("T".into()), "Body".into())
        );
    }

    /// Real network: run with `cargo test --lib live_web -- --ignored`.
    #[tokio::test]
    #[ignore = "reaches DuckDuckGo and example.com"]
    async fn live_web_search_and_read() {
        let results = search::search(
            Provider::Duckduckgo,
            None,
            None,
            "rust programming language",
            5,
        )
        .await
        .unwrap();
        assert!(
            !results.is_empty(),
            "DuckDuckGo returned no parsable results"
        );
        assert!(results.iter().all(|item| item.url.starts_with("http")));
        let (_registration, mut cancel) =
            crate::mcp::register_tool_call(&uuid::Uuid::new_v4().to_string()).unwrap();
        let page = net::fetch_public("https://example.com/", &mut cancel)
            .await
            .unwrap();
        let (title, text) = page_text(&page).unwrap();
        assert_eq!(title.as_deref(), Some("Example Domain"));
        assert!(text.contains("documentation"), "{text}");
    }
}
