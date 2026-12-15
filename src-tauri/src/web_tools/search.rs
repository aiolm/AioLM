//! Web search through DuckDuckGo's HTML page (no key) or a provider API
//! the user configured: Brave Search, Tavily or a SearXNG instance.

use std::sync::OnceLock;
use std::time::Duration;

use dom_query::Document;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::extract::fragment_text;
use super::net::USER_AGENT;
use crate::error::AppError;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Provider {
    #[default]
    Duckduckgo,
    Brave,
    Tavily,
    Searxng,
}

impl Provider {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Duckduckgo => "DuckDuckGo",
            Self::Brave => "Brave Search",
            Self::Tavily => "Tavily",
            Self::Searxng => "SearXNG",
        }
    }

    /// The providers that need an API key, named as the key is stored.
    pub(crate) fn key_name(self) -> Option<&'static str> {
        match self {
            Self::Brave => Some("brave"),
            Self::Tavily => Some("tavily"),
            Self::Duckduckgo | Self::Searxng => None,
        }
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

/// DuckDuckGo links through a redirect that carries the target in `uddg`.
fn duckduckgo_target(href: &str) -> Option<String> {
    let absolute = if href.starts_with("//") {
        format!("https:{href}")
    } else {
        href.to_owned()
    };
    let url = Url::parse(&absolute).ok()?;
    if url
        .host_str()
        .is_some_and(|host| host.ends_with("duckduckgo.com"))
        && url.path().starts_with("/l/")
    {
        return url
            .query_pairs()
            .find(|(key, _)| key == "uddg")
            .map(|(_, value)| value.into_owned());
    }
    Some(absolute)
}

pub(crate) fn duckduckgo_results(
    status: reqwest::StatusCode,
    html: &str,
    limit: usize,
) -> Result<Vec<SearchResult>, AppError> {
    let results = parse_duckduckgo(html, limit);
    if results.is_empty()
        && (status == reqwest::StatusCode::ACCEPTED
            || html.to_ascii_lowercase().contains("anomaly"))
    {
        return Err(AppError::unavailable(
            "DuckDuckGo refused the automated search; try again later or choose another provider in Web search settings under the + menu",
        )
        .with_code("web_search_duckduckgo_refused"));
    }
    Ok(results)
}

pub(crate) fn parse_duckduckgo(html: &str, limit: usize) -> Vec<SearchResult> {
    let document = Document::from(html);
    document
        .select(".result")
        .iter()
        .filter(|item| !item.has_class("result--ad"))
        .filter_map(|item| {
            let anchor = item.select("a.result__a").first();
            let href = anchor.attr("href")?;
            let target = duckduckgo_target(&href)?;
            // Sponsored links point back into DuckDuckGo's ad redirect.
            if target.contains("duckduckgo.com/y.js") {
                return None;
            }
            result(
                &anchor.text(),
                &target,
                &item.select(".result__snippet").first().inner_html(),
            )
        })
        .take(limit)
        .collect()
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

pub(crate) fn parse_searxng(value: &Value, limit: usize) -> Vec<SearchResult> {
    json_results(value, "results", "content", limit)
}

fn http_error(provider: Provider, status: reqwest::StatusCode) -> AppError {
    match status.as_u16() {
        401 | 403 => AppError::denied(format!(
            "{} refused the API key; check it in Web search settings under the + menu",
            provider.label()
        ))
        .with_code("web_search_key_refused"),
        429 => AppError::busy(format!(
            "{} is rate limiting searches; try again later or choose another provider in Web search settings under the + menu",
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

/// Search with the chosen provider. `key` is the provider's API key and
/// `searxng` the instance URL, when the provider needs them.
pub(crate) async fn search(
    provider: Provider,
    key: Option<&str>,
    searxng: Option<&str>,
    query: &str,
    limit: usize,
) -> Result<Vec<SearchResult>, AppError> {
    let limit = limit.clamp(1, MAX_RESULTS);
    let client = client()?;
    let missing_key = || {
        AppError::validation(format!(
            "add a {} API key in Web search settings under the + menu",
            provider.label()
        ))
        .with_code("web_search_key_missing")
    };
    match provider {
        Provider::Duckduckgo => {
            let response = client
                .post("https://html.duckduckgo.com/html/")
                .form(&[("q", query)])
                .send()
                .await
                .map_err(|error| {
                    AppError::unavailable(format!("cannot reach DuckDuckGo: {error}"))
                })?;
            let status = response.status();
            if !status.is_success() {
                return Err(http_error(provider, status));
            }
            let html = response.text().await.map_err(|error| {
                AppError::unavailable(format!("reading DuckDuckGo failed: {error}"))
            })?;
            duckduckgo_results(status, &html, limit)
        }
        Provider::Brave => {
            let key = key.ok_or_else(missing_key)?;
            let request = client
                .get("https://api.search.brave.com/res/v1/web/search")
                .query(&[("q", query), ("count", &limit.to_string())])
                .header("X-Subscription-Token", key)
                .header(reqwest::header::ACCEPT, "application/json");
            Ok(parse_brave(&send_json(provider, request).await?, limit))
        }
        Provider::Tavily => {
            let key = key.ok_or_else(missing_key)?;
            let request = client
                .post("https://api.tavily.com/search")
                .bearer_auth(key)
                .json(&json!({ "query": query, "max_results": limit, "search_depth": "basic" }));
            Ok(parse_tavily(&send_json(provider, request).await?, limit))
        }
        Provider::Searxng => {
            let base = searxng
                .and_then(|url| Url::parse(url).ok())
                .ok_or_else(|| {
                    AppError::validation(
                        "set the SearXNG address in Web search settings under the + menu",
                    )
                    .with_code("web_search_searxng_missing")
                })?;
            let endpoint = base
                .join("search")
                .map_err(|_| AppError::validation("the SearXNG address is not a valid URL"))?;
            let request = client
                .get(endpoint)
                .query(&[("q", query), ("format", "json")]);
            Ok(parse_searxng(&send_json(provider, request).await?, limit))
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

    const DUCKDUCKGO: &str = r##"<div class="results">
      <div class="result results_links result--ad"><a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Ad</a></div>
      <div class="result results_links">
        <h2><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Friver%3Fa%3D1&amp;rut=x">River <b>levels</b></a></h2>
        <a class="result__snippet" href="#">Daily <b>river</b> readings.</a>
      </div>
      <div class="result results_links">
        <h2><a class="result__a" href="https://example.net/direct">Direct</a></h2>
      </div>
      <div class="result"><a class="result__a" href="javascript:void(0)">Bad</a></div>
    </div>"##;

    #[test]
    fn duckduckgo_results_follow_their_redirect_and_skip_ads() {
        let results = parse_duckduckgo(DUCKDUCKGO, 10);
        assert_eq!(
            results,
            vec![
                SearchResult {
                    title: "River levels".into(),
                    url: "https://example.org/river?a=1".into(),
                    snippet: "Daily river readings.".into()
                },
                SearchResult {
                    title: "Direct".into(),
                    url: "https://example.net/direct".into(),
                    snippet: String::new()
                },
            ]
        );
        assert_eq!(parse_duckduckgo(DUCKDUCKGO, 1).len(), 1);
    }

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
        let searxng =
            json!({ "results": [{ "title": "", "url": "https://s.example/", "content": "" }] });
        assert_eq!(parse_searxng(&searxng, 5)[0].title, "https://s.example/");
        assert!(parse_brave(&json!({}), 5).is_empty());
    }

    #[test]
    fn the_model_reads_numbered_results() {
        let text = describe(
            Provider::Duckduckgo,
            "river",
            &[SearchResult {
                title: "R".into(),
                url: "https://r.example/".into(),
                snippet: "s".into(),
            }],
        );
        assert!(
            text.starts_with(
                "DuckDuckGo results for \"river\":\n\n1. R\n   https://r.example/\n   s\n"
            ),
            "{text}"
        );
        assert_eq!(
            describe(Provider::Brave, "x", &[]),
            "Brave Search found nothing for \"x\"."
        );
    }

    #[test]
    fn duckduckgo_challenge_and_http_errors_use_plus_menu_wording_and_codes() {
        let accepted =
            duckduckgo_results(reqwest::StatusCode::ACCEPTED, "<html>challenge</html>", 5)
                .expect_err("202 challenge without results must error");
        assert_eq!(accepted.kind, crate::error::ErrorKind::Unavailable);
        assert_eq!(accepted.code, Some("web_search_duckduckgo_refused"));
        assert!(accepted
            .message
            .contains("Web search settings under the + menu"));
        assert!(!accepted.message.contains("Tools menu"));

        let anomaly = duckduckgo_results(
            reqwest::StatusCode::OK,
            "<div class=\"ANOMALY-modal\"></div>",
            5,
        )
        .expect_err("anomaly modal must error case-insensitively");
        assert_eq!(anomaly.kind, crate::error::ErrorKind::Unavailable);
        assert_eq!(anomaly.code, Some("web_search_duckduckgo_refused"));

        assert_eq!(
            duckduckgo_results(reqwest::StatusCode::OK, DUCKDUCKGO, 5)
                .unwrap()
                .len(),
            2
        );

        let key_refused = http_error(Provider::Brave, reqwest::StatusCode::UNAUTHORIZED);
        assert_eq!(key_refused.kind, crate::error::ErrorKind::Denied);
        assert_eq!(key_refused.code, Some("web_search_key_refused"));
        assert!(key_refused
            .message
            .contains("Web search settings under the + menu"));

        let rate_limited = http_error(Provider::Tavily, reqwest::StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(rate_limited.kind, crate::error::ErrorKind::Busy);
        assert_eq!(rate_limited.code, Some("web_search_rate_limited"));
        assert!(rate_limited
            .message
            .contains("Web search settings under the + menu"));
    }
}
