//! Secret redaction for JSON output and the headless server log.

use serde_json::Value;

fn sensitive_name(name: &str) -> bool {
    let normalized = name.to_ascii_lowercase().replace(['-', ' '], "_");
    [
        "api_key",
        "authorization",
        "connection_string",
        "credential",
        "password",
        "private_key",
        "secret",
        "token",
    ]
    .iter()
    .any(|needle| normalized.contains(needle))
}

fn sensitive_flag(value: &str) -> bool {
    let normalized = value.to_ascii_lowercase();
    [
        "--api-key",
        "--authorization",
        "--password",
        "--private-key",
        "--secret",
        "--token",
    ]
    .iter()
    .any(|needle| normalized == *needle || normalized.starts_with(&format!("{needle}=")))
}

pub(super) fn redact_json(value: Value) -> Value {
    match value {
        Value::Object(mut object) => {
            for (key, value) in &mut object {
                if sensitive_name(key) {
                    *value = Value::String("[REDACTED]".into());
                } else {
                    *value = redact_json(std::mem::take(value));
                }
            }
            Value::Object(object)
        }
        Value::Array(mut items) => {
            let mut redact_next = false;
            for item in &mut items {
                if redact_next {
                    *item = Value::String("[REDACTED]".into());
                    redact_next = false;
                    continue;
                }
                if let Value::String(text) = item {
                    if sensitive_flag(text) && text.contains('=') {
                        let flag_end = text.find('=').unwrap_or(text.len());
                        *item = Value::String(format!("{}=[REDACTED]", &text[..flag_end]));
                        redact_next = false;
                    } else {
                        redact_next = sensitive_flag(text);
                    }
                } else {
                    *item = redact_json(std::mem::take(item));
                }
            }
            Value::Array(items)
        }
        other => other,
    }
}
pub(super) fn redact_log_text(text: &str) -> String {
    let mut output = text.to_string();
    for marker in [
        "--api-key ",
        "--authorization ",
        "--password ",
        "--secret ",
        "--token ",
        "--api-key=",
        "--authorization=",
        "--password=",
        "--secret=",
        "--token=",
        "api_key=",
        "authorization=",
        "password=",
        "secret=",
        "token=",
    ] {
        let mut cursor = 0;
        while let Some(relative) = output[cursor..].find(marker) {
            let start = cursor + relative + marker.len();
            let end = output[start..]
                .find(char::is_whitespace)
                .map(|offset| start + offset)
                .unwrap_or(output.len());
            output.replace_range(start..end, "[REDACTED]");
            cursor = start + "[REDACTED]".len();
        }
    }
    output
}
