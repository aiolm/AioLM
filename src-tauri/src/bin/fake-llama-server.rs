//! Deterministic stand-in for `llama-server`, used only by
//! `tests/smoke_fake.rs` so the process-spawn / `/health` polling / SSE
//! streaming path in `server.rs` gets real, always-on integration coverage
//! without needing a multi-GB model or `AIOLM_SMOKE=1`.
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};

static REQUEST_LOG_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

// Opt-in by the integration test's private copied executable name. No ambient
// variable can change existing fake-server consumers or production binaries.
fn automatic_options_fixture() -> bool {
    std::env::current_exe()
        .ok()
        .as_deref()
        .and_then(std::path::Path::file_stem)
        .is_some_and(|name| name == "aiolm-auto-options-fixture")
}

fn automatic_options_help(arguments: &[String]) -> bool {
    if !automatic_options_fixture() || !arguments.iter().any(|arg| arg == "--help") {
        return false;
    }
    let words: Vec<&str> = arguments
        .iter()
        .skip(1)
        .map(String::as_str)
        .take_while(|arg| *arg != "--help")
        .collect();
    match words.as_slice() {
        [] => println!("Usage: synthetic <COMMAND>\n\nCommands:\n  serve  Start a server\n"),
        ["serve"] => println!("Usage: synthetic serve <COMMAND>\n\nCommands:\n  llm  Serve a model\n"),
        ["serve", "llm"] => println!("Usage: synthetic serve llm [OPTIONS]\n\nOptions:\n  --model PATH  selected model\n  --host HOST  bind address\n  -p, --port PORT  listening port\n  -a, --served-model-name NAME  model identifier exposed by the API\n  --fresh-label TEXT  literal label\n  --fresh-count N  worker count\n"),
        _ => panic!("unexpected automatic help scope"),
    }
    true
}

fn port_arg() -> u16 {
    let args: Vec<String> = std::env::args().collect();
    args.iter()
        .position(|arg| arg == "--port")
        .and_then(|index| args.get(index + 1))
        .and_then(|value| value.parse().ok())
        .unwrap_or(0)
}

// Native b12001 accumulates trimmed, nonempty comma aliases across both
// spellings and advertises the first alias in its ordered set.
fn native_aliases(args: &[String]) -> std::collections::BTreeSet<String> {
    let mut aliases = std::collections::BTreeSet::new();
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--alias" | "-a" => {
                if let Some(value) = args.get(index + 1) {
                    aliases.extend(
                        value
                            .split(',')
                            .map(|value| {
                                value.trim_matches(|character| {
                                    matches!(
                                        character,
                                        ' ' | '\t' | '\n' | '\r' | '\u{b}' | '\u{c}'
                                    )
                                })
                            })
                            .filter(|alias| !alias.is_empty())
                            .map(str::to_owned),
                    );
                }
                index += 2;
            }
            "--chat-template" => index += 2,
            "--control-vector-layer-range" => index += 3,
            _ => index += 1,
        }
    }
    aliases
}

fn respond(stream: &mut TcpStream, status: &str, content_type: &str, body: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Authorization, Content-Type\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn respond_standard_stream(stream: &mut TcpStream, body: &str) {
    let headers = format!(
        "HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Authorization, Content-Type\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.set_nodelay(true);
    let _ = stream.write_all(headers.as_bytes());
    let split = body.find("\n\n").map_or(body.len(), |index| index + 2);
    let _ = stream.write_all(&body.as_bytes()[..split]);
    let _ = stream.flush();
    if split < body.len() {
        // Keep the first output and completion observably separate, like a
        // generating engine rather than a fully buffered HTTP response.
        std::thread::sleep(std::time::Duration::from_millis(50));
        let _ = stream.write_all(&body.as_bytes()[split..]);
        let _ = stream.flush();
    }
}

fn benchmark_request(request: &serde_json::Value) -> bool {
    request
        .pointer("/messages/0/content")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|text| {
            text.len() >= 66
                && (text.as_bytes()[0].is_ascii_alphanumeric()
                    || matches!(text.as_bytes()[0], b'-' | b'_'))
                && text.as_bytes()[1..65]
                    .iter()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(byte))
                && text.as_bytes()[65] == b'\n'
        })
}

/// The unmeasured warm-up input: `~`, a 64-hex digest and a newline, then corpus text.
fn warmup_request(request: &serde_json::Value) -> bool {
    request
        .pointer("/messages/0/content")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|text| {
            text.len() >= 66
                && text.as_bytes()[0] == b'~'
                && text.as_bytes()[1..65]
                    .iter()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(byte))
                && text.as_bytes()[65] == b'\n'
        })
}

/// Standard streaming observations may finish early or omit token usage.
fn standard_stream(
    request: &serde_json::Value,
    call: usize,
    arguments: &[String],
) -> Option<String> {
    if !benchmark_request(request) {
        return None;
    }
    let fields = request.as_object().expect("standard benchmark object");
    // Standard OpenAI streamed usage is the only optional field.
    let usage_requested = fields.contains_key("stream_options");
    if usage_requested {
        assert_eq!(
            request["stream_options"],
            serde_json::json!({"include_usage": true})
        );
    }
    assert_eq!(
        fields.len(),
        5 + usize::from(usage_requested),
        "only standard chat fields may reach an engine"
    );
    for field in ["model", "messages", "temperature", "max_tokens", "stream"] {
        assert!(fields.contains_key(field), "missing standard field {field}");
    }
    assert_eq!(request["max_tokens"], 128);
    assert_eq!(request["temperature"], 0);
    assert_eq!(request["stream"], true);
    let fault_after = arguments
        .iter()
        .position(|arg| arg == "--benchmark-fault-after")
        .and_then(|index| arguments.get(index + 1))
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(0);
    let flag = |name: &str| call >= fault_after && arguments.iter().any(|arg| arg == name);
    if flag("--benchmark-done-only") {
        return Some("data: [DONE]\n\n".into());
    }
    let early = flag("--benchmark-early-eos");
    // A generating engine streams several output deltas; the first and last are
    // sent apart, so a completed response has a positive decode span.
    let mut body = String::new();
    for content in if early {
        &["x"][..]
    } else {
        &["short ", "output"][..]
    } {
        body.push_str(&format!(
            "data: {}\n\n",
            serde_json::json!({"choices":[{"delta":{"content":content}}]})
        ));
    }
    body.push_str(&format!(
        "data: {}\n\n",
        serde_json::json!({"choices":[{"delta":{},"finish_reason":"stop"}]})
    ));
    if !flag("--benchmark-missing-usage") {
        let count = if flag("--benchmark-unequal-counts") {
            if call.is_multiple_of(2) {
                127
            } else {
                129
            }
        } else if early {
            1
        } else if usage_requested {
            2
        } else {
            0
        };
        if count != 0 {
            body.push_str(&format!(
                "data: {}\n\n",
                serde_json::json!({"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":count}})
            ));
        }
    }
    body.push_str("data: [DONE]\n\n");
    Some(body)
}

fn handle(mut stream: TcpStream) {
    let mut reader = match stream.try_clone() {
        Ok(clone) => BufReader::new(clone),
        Err(_) => return,
    };
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }
    let mut authorization = false;
    let mut content_length = 0usize;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, value)) = trimmed.split_once(':') {
            authorization |= name.eq_ignore_ascii_case("authorization");
            if name.eq_ignore_ascii_case("content-length") {
                content_length = value.trim().parse().unwrap_or(0);
            }
        }
    }
    let mut slow = false;
    let mut body = vec![0_u8; content_length];
    if content_length > 0 {
        let _ = reader.read_exact(&mut body);
        slow = String::from_utf8_lossy(&body).contains("slow");
    }

    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");

    // Only the finite synthetic status cases supply this private-home path.
    if let Some(record) = std::env::var_os("FAKE_STATUS_REQUEST_RECORD") {
        let mut record = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(record)
            .expect("synthetic HTTP request log");
        writeln!(record, "{method} {path}").expect("record synthetic request");
    }
    let arguments: Vec<String> = std::env::args().collect();
    let receipt_path = arguments
        .iter()
        .position(|arg| arg == "--benchmark-receipt")
        .and_then(|index| arguments.get(index + 1))
        .map(std::path::PathBuf::from)
        .or_else(|| {
            automatic_options_fixture().then(|| {
                std::env::current_exe()
                    .unwrap()
                    .parent()
                    .unwrap()
                    .join("automatic-http-requests.jsonl")
            })
        });
    if let Some(log_path) = receipt_path {
        let _guard = REQUEST_LOG_LOCK.lock().unwrap();
        let mut log = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(log_path)
            .unwrap();
        writeln!(
            log,
            "{}",
            serde_json::json!({"method":method,"path":path,"pid":std::process::id(),
            "port":stream.local_addr().unwrap().port(),
            "body":serde_json::from_slice::<serde_json::Value>(&body).ok()})
        )
        .unwrap();
    }
    if matches!(path, "/health" | "/round72-origin-health")
        && authorization
        && std::env::args().any(|arg| arg == "--adapter-no-health-auth")
    {
        respond(
            &mut stream,
            "400 Bad Request",
            "text/plain",
            "Health endpoint must not receive credentials",
        );
        return;
    }
    if automatic_options_fixture() {
        let model = arguments
            .iter()
            .position(|arg| arg == "--served-model-name")
            .and_then(|index| arguments.get(index + 1))
            .expect("automatic model alias");
        if method == "GET" && path == "/v1/models" {
            respond(
                &mut stream,
                "200 OK",
                "application/json",
                &serde_json::json!({"data":[{"id":model,"object":"model"}]}).to_string(),
            );
            return;
        }
        if method == "POST" && path == "/v1/chat/completions" {
            let request: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(request["model"], model.as_str());
            if let Some(payload) = standard_stream(&request, 0, &arguments) {
                let _guard = REQUEST_LOG_LOCK.lock().unwrap();
                let log_path = std::env::current_exe()
                    .unwrap()
                    .parent()
                    .unwrap()
                    .join("automatic-benchmark-requests.jsonl");
                let mut log = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(log_path)
                    .unwrap();
                writeln!(log, "{request}").unwrap();
                respond_standard_stream(&mut stream, &payload);
                return;
            }
            if request["stream"] == true {
                let payload = format!(
                    "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
                    serde_json::json!({"model":model,"choices":[{"delta":{"role":"assistant","content":"5"},"finish_reason":null}]}),
                    serde_json::json!({"model":model,"choices":[{"delta":{},"finish_reason":"stop"}]})
                );
                respond(&mut stream, "200 OK", "text/event-stream", &payload);
            } else {
                respond(&mut stream, "200 OK", "application/json",
                    &serde_json::json!({"model":model,"choices":[{"message":{"role":"assistant","content":"5"},"finish_reason":"stop"}]}).to_string());
            }
            return;
        }
    }
    match (method, path) {
        ("POST", "/completion") => {
            if std::env::args().any(|arg| arg == "--fake-no-generation") {
                respond(
                    &mut stream,
                    "500 Internal Server Error",
                    "application/json",
                    r#"{"error":{"type":"server_error","message":"context has no logits"}}"#,
                );
            } else {
                respond(
                    &mut stream,
                    "200 OK",
                    "application/json",
                    r#"{"content":"a","tokens_evaluated":1,"tokens_predicted":1}"#,
                );
            }
        }
        ("OPTIONS", _) => respond(&mut stream, "200 OK", "text/plain", ""),
        ("GET", "/health" | "/round72-origin-health") => {
            let loaded_model = arguments
                .iter()
                .position(|arg| arg == "--model")
                .and_then(|index| arguments.get(index + 1));
            let body = serde_json::json!({"status":"ok","loaded_model":loaded_model}).to_string();
            respond(&mut stream, "200 OK", "application/json", &body);
        }
        ("GET", "/v1/models") => {
            let args: Vec<String> = std::env::args().collect();
            let aliases = native_aliases(&args);
            let alias = if args.iter().any(|arg| arg == "--fake-native-alias-last") {
                aliases.last()
            } else {
                aliases.first()
            };
            let model = alias.map(String::as_str).unwrap_or_else(|| {
                args.iter()
                    .position(|arg| arg == "--served-model-name")
                    .or_else(|| args.iter().position(|arg| arg == "--model"))
                    .or_else(|| args.iter().position(|arg| arg == "-m"))
                    .and_then(|index| args.get(index + 1))
                    .map(String::as_str)
                    .unwrap_or("fake-model")
            });
            // The decoy ID precedes the selected model to exercise exact
            // launch-plan matching instead of accepting the first model.
            let body = serde_json::json!({"data":[
                {"id":"fake-model","object":"model"},
                {"id":model,"object":"model"}
            ]})
            .to_string();
            respond(&mut stream, "200 OK", "application/json", &body);
        }
        ("POST", "/v1/rerank") => {
            if std::env::args().any(|arg| arg == "--fake-unverified-task-api") {
                respond(
                    &mut stream,
                    "404 Not Found",
                    "application/json",
                    r#"{"error":{"type":"unknown_endpoint"}}"#,
                );
            } else if std::env::args().any(|arg| arg == "--fake-rerank-mode") {
                respond(
                    &mut stream,
                    "400 Bad Request",
                    "application/json",
                    r#"{"error":{"type":"invalid_request_error","message":"\"documents\" must be a non-empty string array"}}"#,
                );
            } else {
                respond(
                    &mut stream,
                    "501 Not Implemented",
                    "application/json",
                    r#"{"error":{"type":"not_supported_error"}}"#,
                );
            }
        }
        ("POST", "/v1/embeddings") => {
            if !authorization && !std::env::args().any(|arg| arg == "--native-auxiliary-fixture") {
                respond(
                    &mut stream,
                    "401 Unauthorized",
                    "application/json",
                    r#"{"error":{"type":"unauthorized"}}"#,
                );
            } else if std::env::args().any(|arg| arg == "--fake-embedding-mode") {
                respond(
                    &mut stream,
                    "200 OK",
                    "application/json",
                    r#"{"data":[{"embedding":[0.1,0.2]}]}"#,
                );
            } else if std::env::args().any(|arg| arg == "--fake-invalid-pooling") {
                respond(
                    &mut stream,
                    "400 Bad Request",
                    "application/json",
                    r#"{"error":{"type":"invalid_request_error","message":"pooling required"}}"#,
                );
            } else {
                respond(
                    &mut stream,
                    "501 Not Implemented",
                    "application/json",
                    r#"{"error":{"type":"not_supported_error"}}"#,
                );
            }
        }
        ("POST", "/v1/chat/completions") => {
            let aliases = native_aliases(&arguments);
            if !aliases.is_empty()
                && !serde_json::from_slice::<serde_json::Value>(&body)
                    .ok()
                    .and_then(|body| {
                        body.get("model")
                            .and_then(|model| model.as_str())
                            .map(str::to_owned)
                    })
                    .is_some_and(|model| aliases.contains(&model))
            {
                respond(
                    &mut stream,
                    "400 Bad Request",
                    "application/json",
                    r#"{"error":{"message":"request did not route the selected native alias"}}"#,
                );
                return;
            }
            let request: serde_json::Value = serde_json::from_slice(&body).unwrap();
            // The warm-up is not a numbered call, so fault flags keep addressing
            // measured batches; receipts still record it.
            if warmup_request(&request) {
                respond_standard_stream(
                    &mut stream,
                    &format!(
                        "data: {}\n\ndata: [DONE]\n\n",
                        serde_json::json!({"choices":[{"delta":{"content":"warm"}}]})
                    ),
                );
                return;
            }
            static CHAT_CALLS: std::sync::atomic::AtomicUsize =
                std::sync::atomic::AtomicUsize::new(0);
            let call = CHAT_CALLS.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
            if benchmark_request(&request)
                && request.get("stream_options").is_some()
                && (arguments
                    .iter()
                    .any(|arg| arg == "--benchmark-reject-usage")
                    || (call > 0
                        && arguments
                            .iter()
                            .any(|arg| arg == "--benchmark-late-reject-usage"))
                    || (request
                        .pointer("/messages/0/content")
                        .and_then(serde_json::Value::as_str)
                        .is_some_and(|text| text.starts_with('B'))
                        && arguments.iter().any(|arg| arg == "--benchmark-mixed-usage")))
            {
                respond(
                    &mut stream,
                    "400 Bad Request",
                    "application/json",
                    r#"{"error":{"message":"optional stream_options unsupported"}}"#,
                );
                return;
            }
            if call > 0 && arguments.iter().any(|arg| arg == "--benchmark-second-eof") {
                respond(&mut stream, "200 OK", "text/event-stream",
                    "data: {\"choices\":[{\"delta\":{\"content\":\"discard this partial batch\"}}]}\n\n");
                return;
            }
            if call > 0
                && arguments
                    .iter()
                    .any(|arg| arg == "--benchmark-second-error")
            {
                respond(
                    &mut stream,
                    "200 OK",
                    "text/event-stream",
                    "data: {\"error\":{\"message\":\"synthetic stream failure\"}}\n\n",
                );
                return;
            }
            if call > 0
                && arguments
                    .iter()
                    .any(|arg| arg == "--benchmark-second-stall")
            {
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"discard this partial batch\"}}]}\n\n");
                let _ = stream.flush();
                std::thread::sleep(std::time::Duration::from_secs(60));
                return;
            }
            if slow {
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n");
                for _ in 0..20 {
                    if stream
                        .write_all(b"data: {\"choices\":[{\"delta\":{\"content\":\"OK \"}}]}\n\n")
                        .is_err()
                    {
                        return;
                    }
                    let _ = stream.flush();
                    std::thread::sleep(std::time::Duration::from_millis(200));
                }
                let _ = stream.write_all(b"data: [DONE]\n\n");
                return;
            }
            if let Some(payload) = serde_json::from_slice::<serde_json::Value>(&body)
                .ok()
                .and_then(|request| standard_stream(&request, call, &arguments))
            {
                respond_standard_stream(&mut stream, &payload);
                return;
            }
            if std::env::args().any(|arg| arg == "--adapter-engine") {
                respond(&mut stream, "200 OK", "text/event-stream", "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"}}]}\n\ndata: {\"choices\":[],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":1}}\n\ndata: [DONE]\n\n");
                return;
            }
            let body = "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"}}]}\n\ndata: [DONE]\n\n";
            respond(&mut stream, "200 OK", "text/event-stream", body);
        }
        _ => respond(&mut stream, "404 Not Found", "text/plain", "not found"),
    }
}

// Synthetic interpreter transport for the portable inventory cancellation test.
// It validates the real command text, but never executes Python or an engine.
fn portable_inventory_fixture(arguments: &[String]) -> bool {
    let probe_shape = arguments.len() == 4 && arguments[1] == "-B" && arguments[2] == "-c";
    let inventory_shape = arguments.len() == 5
        && arguments[1] == "-I"
        && arguments[2] == "-c"
        && arguments[4] == "vllm";
    if !probe_shape && !inventory_shape {
        return false;
    }
    let executable = std::env::current_exe().expect("synthetic interpreter executable");
    if executable.file_stem() != Some(std::ffi::OsStr::new("aiolm-portable-inventory-fixture")) {
        return false;
    }
    let expected_source = if probe_shape {
        format!(
            "{}\n{}\n{}\n{}\nprint('AIOLM_PROBE=' + json.dumps(out))\n",
            include_str!("../providers/python/portable_source_probe.py"),
            include_str!("../providers/python/vllm_probe.py"),
            include_str!("../providers/python/vllm_speech_capabilities.py"),
            include_str!("../providers/python/metal_capabilities.py"),
        )
    } else {
        format!(
            "{}\n{}",
            include_str!("../providers/python/portable_source_probe.py"),
            include_str!("../providers/python/portable_inventory.py"),
        )
    };
    assert_eq!(
        arguments[3], expected_source,
        "exact production interpreter source"
    );
    let descriptor = executable.with_extension("aiolm-portable-inventory-fixture");
    let metadata = std::fs::metadata(&descriptor).expect("owned fixture descriptor");
    assert!(metadata.is_file() && metadata.len() <= 256);
    let descriptor = std::fs::read_to_string(descriptor).expect("owned fixture descriptor");
    let mut lines = descriptor.lines();
    assert_eq!(lines.next(), Some("AIOLM_PORTABLE_INVENTORY_FIXTURE_V1"));
    let address: std::net::SocketAddr = lines.next().expect("owned endpoint").parse().unwrap();
    assert!(address.ip().is_loopback() && address.port() != 0);
    assert!(lines.next().is_none());

    let phase = if probe_shape { b'P' } else { b'I' };
    let mut controller = TcpStream::connect(address).expect("owned loopback controller");
    controller.write_all(&[phase, b'\n']).unwrap();
    controller.flush().unwrap();
    let mut action = [0u8; 1];
    if controller.read_exact(&mut action).is_err() {
        // Closing the owned controller also releases a fixture during unwinding.
        // This process creates no descendants or other lifetime owners.
        return true;
    }
    if phase == b'P' {
        assert_eq!(action[0], b'P');
        // An explicitly failed probe reaches inventory, then the real export
        // readiness check refuses it. No healthy engine or help flags are faked.
        println!(
            "AIOLM_PROBE={{\"version\":\"\",\"variant\":\"standard\",\"errors\":[\"synthetic inventory fixture intentionally has no engine\"]}}"
        );
    } else {
        assert_eq!(action[0], b'S');
        println!(
            "synthetic transport noise\nAIOLM_FREEZE=[{{\"name\":\"synthetic_pkg\",\"version\":\"1.0\",\"direct_url\":null}}]"
        );
    }
    std::io::stdout().flush().unwrap();
    true
}

// Explicit fixture mode: record the exact native command and the finite bytes it consumed.
// Read handles close before serving, so deletion cannot pass through a sharing error.
fn auxiliary_fixture_runtime() -> bool {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|p| p.join(".auxiliary-native-fixture")))
        .is_some_and(|p| p.is_file())
}

fn native_auxiliary_receipt(arguments: &[String]) {
    let Some(index) = arguments
        .iter()
        .position(|arg| arg == "--native-auxiliary-fixture")
    else {
        return;
    };
    let record = arguments.get(index + 1).expect("owned native receipt path");
    let mut files = Vec::new();
    for flag in ["--model", "--mmproj", "--spec-draft-model", "--lora"] {
        let matches = arguments
            .iter()
            .enumerate()
            .filter(|(_, arg)| arg.as_str() == flag)
            .collect::<Vec<_>>();
        assert!(matches.len() <= 1, "duplicate native binding flag");
        if let Some((index, _)) = matches.first() {
            let value = arguments.get(index + 1).expect("native binding value");
            for path in value.split(',') {
                let bytes = std::fs::read(path).expect("read native synthetic binding");
                assert!(
                    bytes.len() <= 4096 && bytes.starts_with(b"GGUF"),
                    "finite GGUF fixture only"
                );
                files.push(serde_json::json!({"flag":flag,"path":path,"bytes":bytes}));
            }
        }
    }
    assert!(
        files.iter().any(|file| file["flag"] == "--model"),
        "native primary binding required"
    );
    // Explicit fault injection after launch but before CLI state publication.
    // The harness owns this new sentinel directory and must report it separately.
    if let Some(index) = arguments
        .iter()
        .position(|arg| arg == "--native-state-directory-fixture")
    {
        std::fs::create_dir(arguments.get(index + 1).expect("owned state sentinel path"))
            .expect("create new state publication sentinel");
    }
    let receipt = serde_json::to_vec(&serde_json::json!({
        "pid": std::process::id(), "cwd": std::env::current_dir().unwrap(), "argv": &arguments[1..], "files": files
    })).unwrap();
    let record = std::path::Path::new(record);
    assert!(
        !record.exists(),
        "native receipt destination must be absent"
    );
    let staged = record.with_extension(format!("{}.receipt", std::process::id()));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&staged)
        .expect("exclusive native receipt staging");
    file.write_all(&receipt)
        .expect("write finite native receipt");
    drop(file);
    std::fs::rename(staged, record).expect("publish complete native receipt");
    if let Some(index) = arguments
        .iter()
        .position(|arg| arg == "--native-ack-fixture")
    {
        let ack = std::path::Path::new(arguments.get(index + 1).expect("owned ack path"));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !ack.is_file() {
            assert!(
                std::time::Instant::now() < deadline,
                "native receipt not acknowledged"
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
}

fn main() {
    let arguments = std::env::args().collect::<Vec<_>>();
    if automatic_options_help(&arguments) {
        return;
    }
    if automatic_options_fixture() {
        assert_eq!(&arguments[1..3], ["serve", "llm"]);
        let log = std::env::current_exe()
            .unwrap()
            .parent()
            .unwrap()
            .join("automatic-launches.jsonl");
        let mut log = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(log)
            .unwrap();
        writeln!(log, "{}", serde_json::to_string(&arguments[1..]).unwrap()).unwrap();
    }
    if portable_inventory_fixture(&arguments) {
        return;
    }
    if arguments
        .iter()
        .any(|arg| arg == "--adapter-launcher-fixture")
    {
        // Like a venv `python.exe` redirector: run the real server as a child
        // with the remaining argv, wait for it and exit with its status, so
        // the HTTP listener is a descendant rather than the launched process.
        let mut command = std::process::Command::new(std::env::current_exe().unwrap());
        command.args(
            arguments[1..]
                .iter()
                .filter(|arg| *arg != "--adapter-launcher-fixture"),
        );
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        let mut child = command.spawn().expect("spawn synthetic launcher child");
        if let Ok(path) = std::env::var("FAKE_LAUNCHER_RECORD") {
            std::fs::write(
                path,
                serde_json::json!({"launcher": std::process::id(), "server": child.id()})
                    .to_string(),
            )
            .expect("record synthetic launcher identities");
        }
        let status = child.wait().expect("wait for synthetic launcher child");
        std::process::exit(status.code().unwrap_or(1));
    }
    if arguments
        .iter()
        .any(|arg| arg == "--adapter-context-contract-fixture")
    {
        let result = (|| -> Result<serde_json::Value, String> {
            use aiolm_lib::providers::{adapter, registry, runtime_schema};
            let cfg = aiolm_lib::config::load_result()?;
            let target = runtime_schema::help_target(&registry::root(), &cfg)?;
            let command = runtime_schema::help_command(&cfg, &target.request)?;
            let identity = command.identity(&std::sync::atomic::AtomicBool::new(false))?;
            let plan = adapter::resolve(&cfg).launch(&cfg, cfg.port, "", &Default::default())?;
            let mut process = std::process::Command::new(&plan.program);
            process.args(&plan.args).env_clear().envs(plan.env);
            if let Some(cwd) = &plan.working_directory {
                process.current_dir(cwd);
            }
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                process.creation_flags(0x08000000);
            }
            let output = process.output().map_err(|e| e.to_string())?;
            if !output.status.success() {
                return Err(String::from_utf8_lossy(&output.stderr).into_owned());
            }
            let actual: serde_json::Value =
                serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())?;
            Ok(
                serde_json::json!({"help": identity.fingerprint, "help_cwd": command.working_directory,
                "launch_cwd": plan.working_directory, "actual": actual}),
            )
        })();
        println!(
            "{}",
            result.unwrap_or_else(|error| serde_json::json!({"error":error}))
        );
        return;
    }
    if let Some(index) = arguments
        .iter()
        .position(|arg| arg == "--adapter-setup-fixture")
    {
        let draft = arguments.get(index + 1).expect("synthetic draft file");
        if let Some(index) = arguments
            .iter()
            .position(|arg| arg == "--adapter-setup-slow")
        {
            let marker = arguments.get(index + 1).expect("synthetic marker path");
            std::fs::write(marker, std::process::id().to_string()).unwrap();
            std::thread::sleep(std::time::Duration::from_secs(20));
        }
        print!("{}", std::fs::read_to_string(draft).unwrap());
        return;
    }
    if arguments
        .iter()
        .any(|arg| arg == "--adapter-resource-fixture")
        && !arguments
            .iter()
            .any(|arg| matches!(arg.as_str(), "--help" | "--adapter-probe"))
    {
        let directory = std::env::var_os("SYNTHETIC_LAUNCH_DIRECTORY").expect("owned directory");
        let directory = std::path::PathBuf::from(directory);
        std::fs::write(
            directory.join("effective-config.json"),
            b"synthetic configuration",
        )
        .unwrap();
        std::fs::write(
            std::env::var_os("FAKE_RESOURCE_RECORD").expect("resource evidence"),
            directory.to_string_lossy().as_bytes(),
        )
        .unwrap();
    }
    if arguments
        .iter()
        .any(|arg| arg == "--adapter-staging-log-fixture")
    {
        // Like a native engine under a bridge: a separate descendant without
        // the server's output pipes holds its log in the launch directory,
        // refusing deletion.
        let directory = std::env::var_os("SYNTHETIC_LAUNCH_DIRECTORY").expect("owned directory");
        let log = std::path::Path::new(&directory).join("engine.log");
        let holder = std::process::Command::new(std::env::current_exe().unwrap())
            .arg("--adapter-log-holder")
            .arg(&log)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn synthetic log holder");
        // It lives as long as this server; the owner's teardown ends both.
        std::mem::forget(holder);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !log.is_file() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    if let Some(index) = arguments
        .iter()
        .position(|arg| arg == "--adapter-log-holder")
    {
        let mut options = std::fs::OpenOptions::new();
        options.create(true).append(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(0x1); // FILE_SHARE_READ only
        }
        let mut log = options
            .open(arguments.get(index + 1).expect("log path"))
            .expect("open synthetic engine log");
        writeln!(log, "synthetic engine ready").unwrap();
        std::thread::sleep(std::time::Duration::from_secs(120));
        return;
    }
    if arguments
        .iter()
        .any(|arg| arg == "--native-stderr-help-fixture")
    {
        // A native build that, like the pinned Strata engine, documents its
        // options on stderr only and exits 0.
        eprint!("native-engine generate [options]\n\n  --fresh-native N      synthetic native setting\n  --fresh-device LIST   synthetic device selection a deployment owns\n");
        return;
    }
    if arguments
        .iter()
        .any(|arg| arg == "--bridge-engine-argv-fixture")
    {
        // A separate, short-lived synthetic engine receives exact tokens
        // from the bridge. This is argv evidence, not inference evidence.
        std::fs::write(
            std::env::var("FAKE_BRIDGE_CHILD_ARGV_FILE").expect("bridge child argv path"),
            serde_json::to_vec(&arguments[1..]).unwrap(),
        )
        .unwrap();
        return;
    }
    if arguments
        .iter()
        .any(|arg| arg == "--adapter-bridge-fixture")
    {
        let engine: Vec<String> = serde_json::from_str(
            &std::env::var("SYNTHETIC_ENGINE_ARGV").expect("explicit bridge engine argv"),
        )
        .expect("bridge engine JSON argv");
        let phase = if arguments.iter().any(|arg| arg == "--help") {
            "help"
        } else if arguments.iter().any(|arg| arg == "--adapter-probe") {
            "probe"
        } else {
            "launch"
        };
        let path = std::env::var("FAKE_BRIDGE_LINK_FILE").expect("bridge evidence path");
        let mut evidence: serde_json::Value = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_else(|| serde_json::json!({}));
        evidence[phase] = serde_json::json!(engine);
        std::fs::write(path, serde_json::to_vec(&evidence).unwrap()).unwrap();
        if let Ok(streams) = std::env::var("FAKE_BRIDGE_NATIVE_HELP") {
            if phase == "help" {
                // The bridge documents its own bindings on stdout, then the
                // native help: "merged" gives the native child the same
                // stdout pipe for both streams, "separate" leaves its stderr.
                use std::io::Write;
                print!("bridge bindings:\n  --model MODEL   selected model\n  --port PORT     owned bind port\n\nnative engine options:\n");
                std::io::stdout().flush().unwrap();
                let mut native = std::process::Command::new(&engine[0]);
                native.arg("--native-stderr-help-fixture");
                if streams == "merged" {
                    native.stderr(std::io::stdout());
                }
                assert!(native.status().expect("native help").success());
                return;
            }
        }
        if phase == "launch" {
            let forwarded = arguments[1..].iter().filter(|arg| {
                !matches!(
                    arg.as_str(),
                    "--adapter-bridge-fixture" | "--adapter-engine" | "--adapter-no-health-auth"
                )
            });
            let status = std::process::Command::new(&engine[0])
                .args(&engine[1..])
                .args(forwarded)
                .status()
                .expect("spawn synthetic bridge engine");
            assert!(status.success(), "synthetic bridge engine failed");
        }
    }
    if let Some(index) = arguments.iter().position(|arg| arg == "--adapter-probe") {
        let engine = arguments.get(index + 1).expect("adapter engine ID");
        let runtime = arguments.get(index + 2).expect("adapter runtime ID");
        let model = arguments.get(index + 3).expect("adapter model binding");
        // Lets a test prove whether registration reached the probe at all.
        if let Ok(path) = std::env::var("FAKE_PROBE_MARKER") {
            std::fs::write(path, b"probed").expect("record probe marker");
        }
        if let Ok(path) = std::env::var("FAKE_PROBE_CWD_RECORD") {
            std::fs::write(
                path,
                serde_json::to_vec(&std::env::current_dir().unwrap()).unwrap(),
            )
            .unwrap();
        }
        if arguments.iter().any(|arg| arg == "--adapter-probe-jitter")
            && model.contains("slow-model")
        {
            std::thread::sleep(std::time::Duration::from_millis(300));
        }
        if arguments.iter().any(|arg| arg == "--adapter-probe-slow") {
            std::thread::sleep(std::time::Duration::from_secs(20));
        }
        if arguments.iter().any(|arg| arg == "--adapter-probe-fail") {
            eprintln!("synthetic probe: selected loader dependency is missing");
            std::process::exit(7);
        }
        let probe = serde_json::json!({"schema_version":1,"engine_id":engine,"runtime_id":runtime,"version":"synthetic-adapter-1","accelerator":"cpu","model":model,"served_model":"fake-model","model_supported":model.is_empty() || std::path::Path::new(model).is_file(),"capabilities":{"tasks":["generate"],"modalities":{"text":true,"image":false,"audio":false,"video":false},"chat":true,"tools":false}});
        println!("{probe}");
        return;
    }
    if arguments.iter().any(|arg| arg == "--adapter-help-fixture") {
        // Synthetic help for the help-to-launch journey. Option names are
        // fresh so no catalog or app code can know them in advance.
        let mode = std::env::var("FAKE_ENGINE_HELP").unwrap_or_default();
        if mode == "cp949" || mode == "cp949-broken" {
            // A localized Windows build writing help in code page 949
            // ("모델 이름 표시"), and the locale this child actually received.
            use std::io::Write;
            let mut out = std::io::stdout();
            out.write_all(b"usage: fake-engine [options]\n\noptions:\n  --model MODEL         model path\n  -p, --port PORT       bind port\n  --fresh-label TEXT    ").unwrap();
            out.write_all(&[
                0xb8, 0xf0, 0xb5, 0xa8, 0x20, 0xc0, 0xcc, 0xb8, 0xa7, 0x20, 0xc7, 0xa5, 0xbd, 0xc3,
            ])
            .unwrap();
            let locale = std::env::var("LC_ALL").unwrap_or_default();
            out.write_all(
                format!("\n  --fresh-locale VALUE  received LC_ALL={locale}\n").as_bytes(),
            )
            .unwrap();
            if mode == "cp949-broken" {
                out.write_all(&[0x81]).unwrap(); // unfinished CP949 lead byte
            }
            std::io::stderr()
                .write_all(&[
                    0xb8, 0xf0, 0xb5, 0xa8, 0x20, 0xc0, 0xcc, 0xb8, 0xa7, 0x20, 0xc7, 0xa5, 0xbd,
                    0xc3, b'\n',
                ])
                .unwrap();
            return;
        }
        let extra = match mode.as_str() {
            "binding-arity" => "  --fresh-optional [VALUE]      synthetic optional value\n  --fresh-files FILE [FILE ...]  synthetic one-or-more values\n  --fresh-any [VALUE ...]       synthetic zero-or-more values\n  -i X, --fresh-items X Y       synthetic aliases with unknown count\n",
            "v2" => "  --fresh-extra VALUE   synthetic option added by build two\n",
            // An alias for per-occurrence spelling, and aliases that disagree
            // on the value count so help leaves that count unknown.
            "order" => "  -t TAG, --fresh-tag TAG   synthetic tag with an alias\n  -i X, --fresh-items X Y   synthetic items whose aliases disagree\n",
            // A rebuilt engine that now documents the item count.
            "order2" => "  -t TAG, --fresh-tag TAG   synthetic tag with an alias\n  --fresh-items X Y   synthetic items, two per occurrence\n",
            // Options whose type, unit, secrecy and choices only explicit
            // adapter metadata can describe; help shows syntax alone.
            // The shapes a two-layer serving entry point documents (engine
            // selector, config file, lifecycle and tool switches).
            "server" => "  --engine {mock,strata}\n  --config CONFIG       engine config file\n  --api-key API_KEY     require this key\n  --mcp-config MCP_CONFIG  tool servers file\n  --lazy                start unloaded\n  --idle-unload SECONDS  unload when idle\n  --before-load BEFORE_LOAD  run before loading\n  --fit-max-tokens      clamp max tokens\n",
            "metadata" => "  --fresh-secret TOKEN  synthetic credential-like value\n  --fresh-cache N       synthetic cache size\n  --fresh-mode {fast,safe}  synthetic mode with documented choices\n  --fresh-amber VALUE   synthetic value only explicit metadata calls secret\n",
            _ => "",
        };
        println!(
            "usage: fake-engine [options] [TARGET]\n\npositional arguments:\n  TARGET                entry to serve\n\noptions:\n  -h, --help            show this help message and exit\n  --model MODEL         model path\n  --host HOST           bind address\n  -p, --port PORT       bind port\n  --fresh-count N       synthetic count, zero is meaningful\n  --fresh-label TEXT    synthetic label, empty is meaningful\n  --fresh-pair A B      synthetic fixed pair\n  --fresh-switch        synthetic switch\n{extra}"
        );
        return;
    }
    if arguments
        .get(1)
        .is_some_and(|arg| arg == "--adapter-command-contract-fixture")
    {
        let result = (|| -> Result<serde_json::Value, String> {
            let mut parsed = serde_json::json!({"pairs":[]});
            let mut stage = 0;
            let mut index = 3; // fixture mode and one fixed script token
            while index < arguments.len() {
                let token = &arguments[index];
                index += 1;
                if (stage == 0 && token == "serve") || (stage == 1 && token == "api") {
                    stage += 1;
                    continue;
                }
                // The leaf scope's documented TARGET positional, once.
                if stage == 2 && !token.starts_with('-') && parsed.get("target").is_none() {
                    parsed["target"] = token.clone().into();
                    continue;
                }
                let key = match (stage, token.as_str()) {
                    (0, "--label") => "label",
                    (0, "--global-name") => "global",
                    (1, "--worker-mode") => "worker",
                    (2, "--model") => "model",
                    (2, "--port") => "port",
                    (2, "--fresh-count") => "count",
                    (2, "--fresh-pair") => "pairs",
                    _ => return Err(format!("unexpected {token} in scope {stage}")),
                };
                let value = arguments.get(index).ok_or("missing option value")?.clone();
                index += 1;
                if key == "pairs" {
                    let second = arguments.get(index).ok_or("missing tuple member")?.clone();
                    index += 1;
                    parsed[key]
                        .as_array_mut()
                        .unwrap()
                        .push(serde_json::json!([value, second]));
                } else if key == "count" {
                    parsed[key] = value.parse::<u64>().map_err(|e| e.to_string())?.into();
                } else {
                    parsed[key] = value.into();
                }
            }
            if stage != 2
                || parsed["model"]
                    .as_str()
                    .is_none_or(|model| !std::path::Path::new(model).is_file())
                || parsed["port"]
                    .as_str()
                    .is_none_or(|port| port.parse::<u16>().is_err())
            {
                return Err("incomplete command contract".into());
            }
            Ok(serde_json::json!({"argv":&arguments[1..],"parsed":parsed}))
        })();
        match result {
            Ok(value) => println!("{value}"),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(2);
            }
        }
        return;
    }
    if arguments
        .iter()
        .any(|arg| arg == "--adapter-observe-context-fixture")
    {
        println!(
            "{}",
            serde_json::json!({"argv": &arguments[1..], "cwd": std::env::current_dir().unwrap()})
        );
        return;
    }
    if arguments.iter().any(|arg| arg == "--adapter-engine") {
        if let Ok(path) = std::env::var("FAKE_ENGINE_ARGV_FILE") {
            std::fs::write(path, serde_json::to_vec(&arguments[1..]).unwrap())
                .expect("record fixture argv");
        }
    }
    if std::env::args().any(|arg| arg == "--version" || arg == "--help") {
        if auxiliary_fixture_runtime() {
            println!("llama-server test fixture b1\n--model MODEL   model path\n--port PORT   server port\n--api-key KEY   credential\n--api-key-file FILE   credential file\n--ctx-size N   context size\n--threads N   worker count\n--temp N   sampling temperature\n--top-p N   sampling probability\n--top-k N   sampling count\n--fixture-native-value TEXT   synthetic native option\n--mmproj FILE   synthetic projector\n--lora FILES   synthetic adapters\n--spec-type TYPE   synthetic speculation\n--spec-draft-model FILE   synthetic draft");
        } else {
            println!("llama-server test fixture b1\n--model MODEL   model path\n--port PORT   server port\n--api-key KEY   credential\n--api-key-file FILE   credential file\n--ctx-size N   context size\n--threads N   worker count\n--temp N   sampling temperature\n--top-p N   sampling probability\n--top-k N   sampling count\n--fixture-native-value TEXT   synthetic native option");
        }
        return;
    }
    // CPU fixture has no accelerator devices; this probe must exit rather than bind port zero.
    if auxiliary_fixture_runtime() && arguments.iter().any(|arg| arg == "--list-devices") {
        return;
    }
    if std::env::args().any(|arg| arg == "--fake-startup-failure") {
        let args = std::env::args().collect::<Vec<_>>();
        let key = args
            .iter()
            .position(|arg| arg == "--api-key-file")
            .and_then(|index| args.get(index + 1))
            .map(|path| std::fs::read_to_string(path).expect("read fixture credential"))
            .unwrap_or_default();
        let mut output = std::io::stdout().lock();
        output.write_all(&vec![b'x'; 65536]).unwrap();
        writeln!(
            output,
            "\nengine core: synthetic allocation failed 🙂; credential={}",
            key.trim()
        )
        .unwrap();
        output.flush().unwrap();
        drop(output);
        let mut errors = std::io::stderr().lock();
        errors.write_all(&vec![b'y'; 65536]).unwrap();
        writeln!(
            errors,
            "\nAPI wrapper: engine initialization failed; see engine core output above."
        )
        .unwrap();
        errors.flush().unwrap();
        std::process::exit(7);
    }
    if arguments.iter().any(|arg| arg == "--adapter-hold-fixture") {
        // A live managed tree that never listens, so only an unrelated
        // process can answer on the configured port. Bounded if leaked.
        std::thread::sleep(std::time::Duration::from_secs(120));
        return;
    }
    let port = port_arg();
    let listener = TcpListener::bind(("127.0.0.1", port)).expect("bind fake llama-server port");
    native_auxiliary_receipt(&arguments);
    for incoming in listener.incoming() {
        match incoming {
            Ok(stream) => handle(stream),
            Err(_) => continue,
        }
    }
}
