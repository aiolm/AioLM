//! Fetching a page the model asked for without letting it reach this
//! computer or its network. Every hop, redirects included, is resolved
//! first and refused when any address is loopback, private, link-local or
//! otherwise not public; the request then connects only to the addresses
//! that were checked, so a second DNS answer cannot point it elsewhere.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;

use reqwest::Url;

use crate::error::AppError;
use crate::mcp::CallCancel;

/// Redirects followed before giving up.
pub(crate) const MAX_REDIRECTS: usize = 5;
/// The most of a response that is read.
pub(crate) const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
/// The whole fetch, redirects included.
pub(crate) const FETCH_TIMEOUT: Duration = Duration::from_secs(20);

pub(crate) const USER_AGENT: &str = concat!(
    "Mozilla/5.0 (compatible; AioLM/",
    env!("CARGO_PKG_VERSION"),
    ")"
);

fn blocked_v4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    ip.is_unspecified()
        || ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_multicast()
        || a == 0
        // Shared address space (carrier-grade NAT).
        || (a == 100 && (64..128).contains(&b))
        // IETF protocol assignments.
        || (a == 192 && b == 0 && ip.octets()[2] == 0)
        // Benchmarking.
        || (a == 198 && (b == 18 || b == 19))
        // Reserved.
        || a >= 240
}

/// Whether an address is anything but a public internet host.
pub(crate) fn blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => blocked_v4(ip),
        IpAddr::V6(ip) => {
            if let Some(mapped) = ip.to_ipv4_mapped() {
                return blocked_v4(mapped);
            }
            let segments = ip.segments();
            // NAT64 carries an IPv4 address in its last 32 bits.
            if segments[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
                let [.., high, low] = segments;
                return blocked_v4(Ipv4Addr::from(((high as u32) << 16) | low as u32));
            }
            ip.is_unspecified()
                || ip.is_loopback()
                || ip.is_multicast()
                // Unique local fc00::/7.
                || (segments[0] & 0xfe00) == 0xfc00
                // Link-local fe80::/10 and the retired site-local fec0::/10.
                || (segments[0] & 0xffc0) == 0xfe80
                || (segments[0] & 0xffc0) == 0xfec0
                // Documentation 2001:db8::/32.
                || (segments[0] == 0x2001 && segments[1] == 0x0db8)
                // IPv4-compatible ::a.b.c.d (deprecated).
                || (segments[..6] == [0; 6] && blocked_v4(Ipv4Addr::from(ip.to_bits() as u32)))
        }
    }
}

/// A URL the model may ask to read: http or https, no embedded credentials.
pub(crate) fn parse_public_url(raw: &str) -> Result<Url, AppError> {
    let url = Url::parse(raw.trim())
        .map_err(|_| AppError::validation(format!("not a valid URL: {raw}")))?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(AppError::validation(
            "only http and https pages can be read",
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(AppError::validation("URLs with credentials are not read"));
    }
    if url.host().is_none() {
        return Err(AppError::validation("the URL has no host"));
    }
    Ok(url)
}

/// The addresses a URL's host resolves to, refused if any is not public.
async fn resolve_public(url: &Url) -> Result<Vec<SocketAddr>, AppError> {
    let port = url.port_or_known_default().unwrap_or(443);
    let host = url.host_str().unwrap_or_default();
    // An IPv6 literal keeps its brackets in the URL.
    let literal = host.trim_start_matches('[').trim_end_matches(']');
    let addresses: Vec<SocketAddr> = match literal.parse::<IpAddr>() {
        Ok(ip) => vec![SocketAddr::new(ip, port)],
        Err(_) => tokio::net::lookup_host((host, port))
            .await
            .map_err(|error| AppError::unavailable(format!("cannot resolve {host}: {error}")))?
            .collect(),
    };
    if addresses.is_empty() {
        return Err(AppError::unavailable("the host has no address"));
    }
    if addresses.iter().any(|address| blocked_ip(address.ip())) {
        return Err(AppError::denied(
            "pages on this computer or a private network cannot be read",
        ));
    }
    Ok(addresses)
}

pub(crate) struct Page {
    pub(crate) url: String,
    pub(crate) content_type: String,
    pub(crate) body: Vec<u8>,
    /// More bytes followed than were read.
    pub(crate) truncated: bool,
}

async fn fetch_hops(start: Url) -> Result<Page, AppError> {
    let mut url = start;
    for _ in 0..=MAX_REDIRECTS {
        let addresses = resolve_public(&url).await?;
        let host = url.host_str().unwrap_or_default().to_owned();
        // A fresh client per hop: it may connect only to what was checked,
        // and never through a proxy that would resolve the name again.
        let client = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .resolve_to_addrs(&host, &addresses)
            .build()
            .map_err(|error| AppError::internal(format!("cannot start the request: {error}")))?;
        let mut response = client
            .get(url.clone())
            .header(
                reqwest::header::ACCEPT,
                "text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.5",
            )
            .send()
            .await
            .map_err(|error| AppError::unavailable(format!("cannot read {url}: {error}")))?;
        let status = response.status();
        if status.is_redirection() {
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or_else(|| {
                    AppError::unavailable(format!("{url} redirected without a location"))
                })?;
            let next = url
                .join(location)
                .map_err(|_| AppError::unavailable("the page redirected to an invalid URL"))?;
            url = parse_public_url(next.as_str())?;
            continue;
        }
        if !status.is_success() {
            return Err(AppError::unavailable(format!(
                "{url} answered HTTP {}",
                status.as_u16()
            )));
        }
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_owned();
        let mut body = Vec::new();
        let mut truncated = false;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| AppError::unavailable(format!("reading {url} failed: {error}")))?
        {
            let room = MAX_BODY_BYTES - body.len();
            if chunk.len() > room {
                body.extend_from_slice(&chunk[..room]);
                truncated = true;
                break;
            }
            body.extend_from_slice(&chunk);
        }
        return Ok(Page {
            url: url.to_string(),
            content_type,
            body,
            truncated,
        });
    }
    Err(AppError::unavailable(format!(
        "more than {MAX_REDIRECTS} redirects"
    )))
}

/// Fetch a public page, stopping early when the call is cancelled.
pub(crate) async fn fetch_public(raw: &str, cancel: &mut CallCancel) -> Result<Page, AppError> {
    let url = parse_public_url(raw)?;
    cancel
        .guard(tokio::time::timeout(FETCH_TIMEOUT, fetch_hops(url)))
        .await?
        .map_err(|_| AppError::timeout("the page took too long to load"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_and_local_addresses_are_blocked() {
        for blocked in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.10",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "198.18.0.1",
            "255.255.255.255",
            "224.0.0.1",
            "::1",
            "::",
            "fd00::1",
            "fe80::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "64:ff9b::a00:1",
            "2001:db8::1",
        ] {
            assert!(
                blocked_ip(blocked.parse().unwrap()),
                "{blocked} should be blocked"
            );
        }
        for public in [
            "93.184.216.34",
            "1.1.1.1",
            "2606:4700:4700::1111",
            "::ffff:8.8.8.8",
        ] {
            assert!(
                !blocked_ip(public.parse().unwrap()),
                "{public} should be allowed"
            );
        }
    }

    #[test]
    fn only_plain_web_urls_are_read() {
        assert!(parse_public_url("https://example.com/a?b=1").is_ok());
        for refused in [
            "file:///etc/passwd",
            "ftp://example.com",
            "https://user:pw@example.com",
            "javascript:alert(1)",
            "nonsense",
        ] {
            assert!(
                parse_public_url(refused).is_err(),
                "{refused} should be refused"
            );
        }
    }

    #[tokio::test]
    async fn local_hosts_are_refused_before_any_request() {
        let (_registration, mut cancel) =
            crate::mcp::register_tool_call(&uuid::Uuid::new_v4().to_string()).unwrap();
        for url in [
            "http://127.0.0.1:9/",
            "http://localhost:9/",
            "http://[::1]:9/",
            "http://169.254.169.254/latest/meta-data",
        ] {
            let error = fetch_public(url, &mut cancel).await.err().expect("refused");
            assert_eq!(
                error.kind,
                crate::error::ErrorKind::Denied,
                "{url}: {error:?}"
            );
        }
    }
}
