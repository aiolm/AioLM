//! The chat's web tools: searching the web and reading a page.
//!
//! Whether they run is decided here, not by the webview: the setting is
//! kept in `chat-web.json`, off by default because addresses and queries
//! leave this computer, and a call made while it is off is refused. Reading
//! a page needs nothing else; searching also needs a provider with an official
//! API and the user's key for it. Keys live in the platform credential store;
//! the settings file only records which providers have one.

pub(crate) mod extract;
pub(crate) mod net;
pub(crate) mod search;

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Deserializer, Serialize};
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
    /// The search provider; without one only pages can be read.
    #[serde(deserialize_with = "known_provider")]
    pub(crate) provider: Option<Provider>,
    /// Providers with a key in the credential store.
    pub(crate) keys: Vec<String>,
    /// A provider chosen in an earlier version and since removed, kept until
    /// the user has been told or has chosen another.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) removed_provider: Option<String>,
}

/// Providers earlier versions offered.
const REMOVED_PROVIDERS: [&str; 2] = ["duckduckgo", "searxng"];

/// Settings as saved, with a removed provider noted instead of dropped.
fn read_settings(bytes: &[u8]) -> Option<WebSettings> {
    let stored: Value = serde_json::from_slice(bytes).ok()?;
    let mut settings = WebSettings::deserialize(&stored).ok()?;
    settings
        .keys
        .retain(|name| Provider::from_id(name).is_some());
    settings.removed_provider = settings
        .removed_provider
        .or_else(|| stored.get("provider")?.as_str().map(str::to_owned))
        .filter(|name| settings.provider.is_none() && REMOVED_PROVIDERS.contains(&name.as_str()));
    Some(settings)
}

/// A provider this version does not offer, such as the removed DuckDuckGo and
/// SearXNG, reads as none so the other settings and saved keys are kept.
fn known_provider<'de, D: Deserializer<'de>>(source: D) -> Result<Option<Provider>, D::Error> {
    let stored = Option::<String>::deserialize(source)?;
    Ok(stored.as_deref().and_then(Provider::from_id))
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

fn vault_error(error: vault::VaultError) -> AppError {
    AppError::unavailable(error.to_string())
}

impl WebStore {
    pub(crate) fn open(home: PathBuf) -> Self {
        let state = std::fs::read(home.join(SETTINGS_FILE))
            .ok()
            .and_then(|bytes| read_settings(&bytes))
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
        provider: Option<Provider>,
    ) -> Result<WebSettings, AppError> {
        self.change(|settings| {
            settings.enabled = enabled;
            settings.provider = provider;
            if provider.is_some() {
                settings.removed_provider = None;
            }
        })
    }

    /// The user has seen that the provider they had chosen is gone.
    pub(crate) fn acknowledge_removed(&self) -> Result<WebSettings, AppError> {
        self.change(|settings| settings.removed_provider = None)
    }

    pub(crate) fn set_key(&self, provider: Provider, key: &str) -> Result<WebSettings, AppError> {
        let name = provider.id();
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
        let name = provider.id();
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

/// Run one web tool call. Refused while web access is turned off.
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
            "web access is turned off; ask the user to turn on Web access in the + menu beside the message box",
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
            let provider = settings.provider.ok_or_else(|| {
                AppError::validation(
                    "no search provider is set up; add an API key in Web access settings under the + menu",
                )
                .with_code("web_search_key_missing")
            })?;
            let key = if settings.keys.iter().any(|stored| stored == provider.id()) {
                tokio::task::spawn_blocking(move || {
                    vault::get_text_secret(KEY_SERVICE, provider.id())
                })
                .await
                .map_err(|error| AppError::internal(format!("key lookup failed: {error}")))?
                .map_err(vault_error)?
            } else {
                None
            };
            let key = key.ok_or_else(|| {
                AppError::validation(format!(
                    "add a {} API key in Web access settings under the + menu",
                    provider.label()
                ))
                .with_code("web_search_key_missing")
            })?;
            let results = cancel
                .guard(search::search(provider, &key, query, limit))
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
    fn web_access_starts_off_without_a_provider_and_survives_a_restart() {
        let home = home();
        let store = WebStore::open(home.clone());
        assert_eq!(store.settings(), WebSettings::default());
        assert!(!store.settings().enabled);
        assert_eq!(store.settings().provider, None);
        store.update(true, Some(Provider::Tavily)).unwrap();
        let reopened = WebStore::open(home.clone());
        assert_eq!(reopened.settings().provider, Some(Provider::Tavily));
        assert!(reopened.settings().enabled);
        reopened.update(true, None).unwrap();
        assert_eq!(WebStore::open(home.clone()).settings().provider, None);
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn a_removed_provider_reads_as_none_and_keeps_the_switch_and_saved_keys() {
        let home = home();
        for removed in ["duckduckgo", "searxng"] {
            std::fs::write(
                home.join(SETTINGS_FILE),
                format!(
                    r#"{{"enabled":true,"provider":"{removed}","searxngUrl":"https://search.example/","keys":["brave","other"]}}"#
                ),
            )
            .unwrap();
            let store = WebStore::open(home.clone());
            assert_eq!(
                store.settings(),
                WebSettings {
                    enabled: true,
                    provider: None,
                    keys: vec!["brave".to_owned()],
                    removed_provider: Some(removed.to_owned()),
                }
            );
            // Switching web access on or off does not count as having been told.
            store.update(false, None).unwrap();
            let reopened = WebStore::open(home.clone());
            assert_eq!(
                reopened.settings().removed_provider.as_deref(),
                Some(removed)
            );
            reopened.acknowledge_removed().unwrap();
            assert_eq!(
                WebStore::open(home.clone()).settings().removed_provider,
                None
            );
            // Choosing another provider rewrites the file without the old one.
            store.update(true, Some(Provider::Brave)).unwrap();
            let saved = std::fs::read_to_string(home.join(SETTINGS_FILE)).unwrap();
            assert!(!saved.contains("searxng") && !saved.contains("duckduckgo"));
        }
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn an_unusable_key_is_refused() {
        let home = home();
        let store = WebStore::open(home.clone());
        assert!(store.set_key(Provider::Brave, "  ").is_err());
        assert!(store.settings().keys.is_empty());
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
    #[ignore = "reaches example.com"]
    async fn live_web_page_read() {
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
