//! Web search through a provider's official API, with a key the user added:
//! Brave Search or Tavily. Search result pages are never scraped.

use std::sync::OnceLock;
use std::time::Duration;

use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::extract::fragment_text;
use super::net::USER_AGENT;
use crate::error::AppError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Provider {
    Brave,
    Tavily,
}

impl Provider {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Brave => "Brave Search",
            Self::Tavily => "Tavily",
        }
    }

    /// The provider's name in the settings file and the credential store.
    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::Brave => "brave",
            Self::Tavily => "tavily",
        }
    }

    pub(crate) fn from_id(id: &str) -> Option<Self> {
        [Self::Brave, Self::Tavily]
            .into_iter()
            .find(|provider| provider.id() == id)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct SearchResult {
    pub(crate) title: String,
    pub(crate) url: String,
    pub(crate) snippet: String,
}

pub(crate) const MAX_RESULTS: usize = 10;
const SEARCH_TIMEOUT: Duration = Duration::from_secs(20);

/// Built on the first search, so an unused chat starts no HTTP client.
fn client() -> Result<&'static reqwest::Client, AppError> {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client);
    }
    let client = reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .timeout(SEARCH_TIMEOUT)
        .build()
        .map_err(|error| AppError::internal(format!("cannot start web search: {error}")))?;
    Ok(CLIENT.get_or_init(|| client))
}

fn web_link(raw: &str) -> Option<String> {
    let url = Url::parse(raw).ok()?;
    matches!(url.scheme(), "http" | "https").then(|| url.to_string())
}

fn result(title: &str, url: &str, snippet: &str) -> Option<SearchResult> {
    let url = web_link(url.trim())?;
    let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
    Some(SearchResult {
        title: if title.is_empty() { url.clone() } else { title },
        url,
        snippet: fragment_text(snippet),
    })
}

fn json_results(value: &Value, list: &str, text: &str, limit: usize) -> Vec<SearchResult> {
    let items = list
        .split('.')
        .try_fold(value, |node, key| node.get(key))
        .and_then(Value::as_array);
    items
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let field = |key: &str| item.get(key).and_then(Value::as_str).unwrap_or("");
            result(field("title"), field("url"), field(text))
        })
        .take(limit)
        .collect()
}

pub(crate) fn parse_brave(value: &Value, limit: usize) -> Vec<SearchResult> {
    json_results(value, "web.results", "description", limit)
}

pub(crate) fn parse_tavily(value: &Value, limit: usize) -> Vec<SearchResult> {
    json_results(value, "results", "content", limit)
}

fn http_error(provider: Provider, status: reqwest::StatusCode) -> AppError {
    match status.as_u16() {
        401 | 403 => AppError::denied(format!(
            "{} refused the API key; check it in Web access settings under the + menu",
            provider.label()
        ))
        .with_code("web_search_key_refused"),
        429 => AppError::busy(format!(
            "{} is rate limiting searches; try again later or choose another provider in Web access settings under the + menu",
            provider.label()
        ))
        .with_code("web_search_rate_limited"),
        code => AppError::unavailable(format!("{} answered HTTP {code}", provider.label())),
    }
}

async fn send_json(
    provider: Provider,
    request: reqwest::RequestBuilder,
) -> Result<Value, AppError> {
    let response = request.send().await.map_err(|error| {
        AppError::unavailable(format!("cannot reach {}: {error}", provider.label()))
    })?;
    if !response.status().is_success() {
        return Err(http_error(provider, response.status()));
    }
    response.json().await.map_err(|error| {
        AppError::unavailable(format!(
            "{} sent an unreadable answer: {error}",
            provider.label()
        ))
    })
}

/// Search with the chosen provider and the user's API key for it.
pub(crate) async fn search(
    provider: Provider,
    key: &str,
    query: &str,
    limit: usize,
) -> Result<Vec<SearchResult>, AppError> {
    let limit = limit.clamp(1, MAX_RESULTS);
    let client = client()?;
    match provider {
        Provider::Brave => {
            let request = client
                .get("https://api.search.brave.com/res/v1/web/search")
                .query(&[("q", query), ("count", &limit.to_string())])
                .header("X-Subscription-Token", key)
                .header(reqwest::header::ACCEPT, "application/json");
            Ok(parse_brave(&send_json(provider, request).await?, limit))
        }
        Provider::Tavily => {
            let request = client
                .post("https://api.tavily.com/search")
                .bearer_auth(key)
                .json(&json!({ "query": query, "max_results": limit, "search_depth": "basic" }));
            Ok(parse_tavily(&send_json(provider, request).await?, limit))
        }
    }
}

/// What the model reads for a search.
pub(crate) fn describe(provider: Provider, query: &str, results: &[SearchResult]) -> String {
    if results.is_empty() {
        return format!("{} found nothing for \"{query}\".", provider.label());
    }
    let mut text = format!("{} results for \"{query}\":\n", provider.label());
    for (index, item) in results.iter().enumerate() {
        text.push_str(&format!(
            "\n{}. {}\n   {}\n",
            index + 1,
            item.title,
            item.url
        ));
        if !item.snippet.is_empty() {
            text.push_str(&format!("   {}\n", item.snippet));
        }
    }
    text.push_str(
        "\nRead a page with aiolm_web_fetch before relying on it, and cite the URLs you use.",
    );
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_results_are_read_from_each_providers_shape() {
        let brave = json!({ "web": { "results": [
            { "title": "A", "url": "https://a.example/", "description": "about <strong>a</strong>" },
            { "title": "No link", "url": "ftp://b.example/" },
        ] } });
        assert_eq!(
            parse_brave(&brave, 5),
            vec![SearchResult {
                title: "A".into(),
                url: "https://a.example/".into(),
                snippet: "about a".into()
            }]
        );
        let tavily = json!({ "results": [{ "title": "T", "url": "https://t.example/x", "content": "body" }] });
        assert_eq!(parse_tavily(&tavily, 5)[0].snippet, "body");
        let untitled =
            json!({ "results": [{ "title": "", "url": "https://s.example/", "content": "" }] });
        assert_eq!(parse_tavily(&untitled, 5)[0].title, "https://s.example/");
        assert!(parse_brave(&json!({}), 5).is_empty());
    }

    #[test]
    fn the_model_reads_numbered_results() {
        let text = describe(
            Provider::Tavily,
            "river",
            &[SearchResult {
                title: "R".into(),
                url: "https://r.example/".into(),
                snippet: "s".into(),
            }],
        );
        assert!(
            text.starts_with(
                "Tavily results for \"river\":\n\n1. R\n   https://r.example/\n   s\n"
            ),
            "{text}"
        );
        assert_eq!(
            describe(Provider::Brave, "x", &[]),
            "Brave Search found nothing for \"x\"."
        );
    }

    #[test]
    fn http_errors_use_plus_menu_wording_and_codes() {
        let key_refused = http_error(Provider::Brave, reqwest::StatusCode::UNAUTHORIZED);
        assert_eq!(key_refused.kind, crate::error::ErrorKind::Denied);
        assert_eq!(key_refused.code, Some("web_search_key_refused"));
        assert!(key_refused
            .message
            .contains("Web access settings under the + menu"));

        let rate_limited = http_error(Provider::Tavily, reqwest::StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(rate_limited.kind, crate::error::ErrorKind::Busy);
        assert_eq!(rate_limited.code, Some("web_search_rate_limited"));
        assert!(rate_limited
            .message
            .contains("Web access settings under the + menu"));
    }
}
