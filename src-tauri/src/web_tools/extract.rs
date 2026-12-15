//! Turning a fetched page into text a model can read.

use dom_query::Document;

/// Elements that carry no reading content, removed before conversion.
const NOISE: &str = "script, style, noscript, template, svg, canvas, iframe, form, nav, header, footer, aside, button, select, dialog";

pub(crate) struct Extracted {
    pub(crate) title: Option<String>,
    pub(crate) text: String,
}

fn charset_label(content_type: &str, body: &[u8]) -> Option<String> {
    let from_header = content_type
        .split(';')
        .skip(1)
        .filter_map(|part| part.split_once('='))
        .find(|(name, _)| name.trim().eq_ignore_ascii_case("charset"))
        .map(|(_, value)| value.trim().trim_matches(['"', '\'']).trim().to_owned())
        .filter(|label| !label.is_empty());
    if from_header.is_some() {
        return from_header;
    }
    // A <meta charset> or http-equiv declaration sits near the start of the page.
    let head = String::from_utf8_lossy(&body[..body.len().min(2048)]).to_ascii_lowercase();
    let at = head.find("charset=")? + "charset=".len();
    let label: String = head[at..]
        .trim_start_matches(['"', '\''])
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    (!label.is_empty()).then_some(label)
}

/// The body as text, honoring a byte-order mark, then the declared charset.
pub(crate) fn decode(content_type: &str, body: &[u8]) -> String {
    if let Some((encoding, bom)) = encoding_rs::Encoding::for_bom(body) {
        return encoding
            .decode_without_bom_handling(&body[bom..])
            .0
            .into_owned();
    }
    let encoding = charset_label(content_type, body)
        .and_then(|label| encoding_rs::Encoding::for_label(label.as_bytes()))
        .unwrap_or(encoding_rs::UTF_8);
    encoding.decode_without_bom_handling(body).0.into_owned()
}

/// Collapse the blank runs a converter leaves behind.
fn tidy(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut blank = 0;
    for line in text.lines() {
        let line = line.trim_end();
        if line.trim().is_empty() {
            blank += 1;
            if blank > 1 {
                continue;
            }
        } else {
            blank = 0;
        }
        out.push_str(line);
        out.push('\n');
    }
    out.trim().to_owned()
}

/// A page's title and main content as Markdown, without navigation and scripts.
pub(crate) fn html_to_markdown(html: &str) -> Extracted {
    let document = Document::from(html);
    let title = document.select("title").first().text().trim().to_owned();
    document.select(NOISE).remove();
    let main = ["main", "article", "[role=main]"]
        .iter()
        .map(|selector| document.select(selector).first())
        .find(|selection| !selection.is_empty() && !selection.text().trim().is_empty());
    let markdown = match main
        .as_ref()
        .and_then(|selection| selection.nodes().first())
    {
        Some(node) => node.md(None).to_string(),
        None => document.md(None).to_string(),
    };
    Extracted {
        title: (!title.is_empty()).then(|| title.split_whitespace().collect::<Vec<_>>().join(" ")),
        text: tidy(&markdown),
    }
}

/// Plain text of an HTML fragment, such as a search snippet with highlights.
pub(crate) fn fragment_text(html: &str) -> String {
    let document = Document::fragment(html);
    document
        .text()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn main_content_is_kept_and_chrome_dropped() {
        let page = r#"<html><head><title> River  notes </title><script>track()</script></head>
            <body><nav><a href="/">Home</a></nav>
            <main><h1>Flood levels</h1><p>The river rose <b>3 m</b>.</p><ul><li>North</li><li>South</li></ul></main>
            <footer>Copyright</footer></body></html>"#;
        let page = html_to_markdown(page);
        assert_eq!(page.title.as_deref(), Some("River notes"));
        assert!(page.text.contains("# Flood levels"), "{}", page.text);
        assert!(
            page.text.contains("The river rose **3 m**"),
            "{}",
            page.text
        );
        assert!(page.text.contains("North"));
        for gone in ["track()", "Home", "Copyright"] {
            assert!(
                !page.text.contains(gone),
                "{gone} should be removed: {}",
                page.text
            );
        }
    }

    #[test]
    fn a_page_without_main_converts_its_body() {
        let page = html_to_markdown("<body><p>One</p><p>Two</p></body>");
        assert!(page.text.contains("One") && page.text.contains("Two"));
        assert_eq!(page.title, None);
    }

    #[test]
    fn declared_charsets_are_honored() {
        let (bytes, _, _) = encoding_rs::EUC_KR.encode("강물");
        assert_eq!(decode("text/html; charset=euc-kr", &bytes), "강물");
        assert_eq!(decode("text/html; CHARSET=\"EUC-KR\"", &bytes), "강물");
        let (sjis, _, _) = encoding_rs::SHIFT_JIS.encode("川");
        assert_eq!(decode("text/html; Charset = 'shift_jis'", &sjis), "川");
        let mut page = b"<meta charset=\"shift_jis\">".to_vec();
        page.extend_from_slice(&sjis);
        assert!(decode("text/html", &page).ends_with('川'));
        assert_eq!(decode("", "plain".as_bytes()), "plain");
    }

    #[test]
    fn snippets_lose_their_markup() {
        assert_eq!(
            fragment_text("The <strong>river</strong>\n rose"),
            "The river rose"
        );
    }
}
