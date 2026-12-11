use super::*;
use crate::providers::ProviderId;
use serde::Deserialize;
use serde_json::{json, Map, Value};

#[test]
fn windows_argument_quoting_preserves_paths_empty_values_and_literals() {
    #[derive(Deserialize)]
    struct Case {
        input: String,
        argv: Vec<String>,
    }
    // The corpus also runs against a separately compiled native MSVC
    // wmain fixture; these are argument rules, not shell evaluation.
    let cases: Vec<Case> = serde_json::from_str(include_str!(
        "../../../tests/fixtures/windows-command-import.json"
    ))
    .unwrap();
    for case in cases {
        assert_eq!(
            split_command_with_syntax(&case.input, CommandSyntax::Windows).unwrap(),
            case.argv,
            "{:?}",
            case.input
        );
    }
    assert!(split_command_with_syntax("x\0y", CommandSyntax::Windows).is_err());
    assert!(split_command_with_syntax("", CommandSyntax::Windows)
        .unwrap()
        .is_empty());
}

#[test]
fn powershell_lines_split_into_literal_arguments() {
    let split = |text: &str| split_command_with_syntax(text, CommandSyntax::PowerShell);
    let words = |items: &[&str]| items.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    // The app's own copied form: call operator, single quotes, bare words.
    assert_eq!(
        split("& 'C:\\Engines\\synthetic engine\\serve.exe' --port 8080 '' '--chat-template={x}' '$HOME' 'a,b' 'it''s' 'say \"hi\"' '8080'").unwrap(),
        words(&["C:\\Engines\\synthetic engine\\serve.exe", "--port", "8080", "", "--chat-template={x}", "$HOME", "a,b", "it's", "say \"hi\"", "8080"])
    );
    // Hand-written forms: double quotes keep backslashes, adjacent parts
    // join, backticks escape and continue lines (LF and CRLF).
    assert_eq!(
        split(
            "serve.exe --dir \"C:\\dir\\\" --name=\"a b\"'c' x`\"y \"q`\"\"\"\" `\n --t `\r\n end"
        )
        .unwrap(),
        words(&[
            "serve.exe",
            "--dir",
            "C:\\dir\\",
            "--name=a bc",
            "x\"y",
            "q\"\"",
            "--t",
            "end"
        ])
    );
    assert_eq!(split("a\tb\nc").unwrap(), words(&["a", "b", "c"]));
    assert_eq!(split("\"`t\"").unwrap(), words(&["\t"]));
    // Stop-parsing hands the rest to the C runtime rules.
    assert_eq!(
        split("engine --% --raw \"a b\" $x").unwrap(),
        words(&["engine", "--raw", "a b", "$x"])
    );
    assert_eq!(split("--%x").unwrap(), words(&["--%x"]));
    // The app's Windows PowerShell 5.1 form: values 5.1 would drop or
    // break follow --% with C runtime quoting and doubled quotes.
    assert_eq!(
        split("& 'C:\\Engines\\synthetic engine\\serve.exe' --% --empty \"\" --say \"say \"\"hi\"\"\" --dir \"C:\\dir with space\\\\\" --pipe \"a|b\" --plain x").unwrap(),
        words(&["C:\\Engines\\synthetic engine\\serve.exe", "--empty", "", "--say", "say \"hi\"", "--dir", "C:\\dir with space\\", "--pipe", "a|b", "--plain", "x"])
    );
    assert_eq!(
        split("serve --% \"a\\\\\"\"b\"").unwrap(),
        words(&["serve", "a\\\"b"])
    );
    // A quoted ampersand is an argument, not the call operator.
    assert_eq!(split("'&' x").unwrap(), words(&["&", "x"]));
    assert_eq!(
        split("&'C:\\x y\\serve.exe' --port 1").unwrap(),
        words(&["C:\\x y\\serve.exe", "--port", "1"])
    );
    assert_eq!(split("  & serve a&b").unwrap(), words(&["serve", "a&b"]));
    // The app's form for values Windows PowerShell 5.1 would break; it
    // runs the same in 5.1 and every PowerShell 7 argument-passing mode.
    assert_eq!(
        split(r#"Start-Process -FilePath 'C:\Engines\synthetic engine\serve.exe' -ArgumentList '--empty "" --say "say \"hi\"" --dir "C:\dir with space\\" --pipe a|b --env %PATH% it''s x' -NoNewWindow -Wait"#).unwrap(),
        words(&["C:\\Engines\\synthetic engine\\serve.exe", "--empty", "", "--say", "say \"hi\"", "--dir", "C:\\dir with space\\", "--pipe", "a|b", "--env", "%PATH%", "it's", "x"])
    );
    assert_eq!(
        split("start serve.exe 'a \"b c\"'").unwrap(),
        words(&["serve.exe", "a", "b c"])
    );
    assert_eq!(split("Start-Process -FilePath x").unwrap(), words(&["x"]));
    // The app's one-option-per-line form.
    assert_eq!(
        split("C:\\Engines\\gufo.exe serve llm `\n  --model 'C:\\models\\m one.gguf' `\r\n  --top-k '20' `\n  --flag").unwrap(),
        words(&["C:\\Engines\\gufo.exe", "serve", "llm", "--model", "C:\\models\\m one.gguf", "--top-k", "20", "--flag"])
    );
    assert!(split("Start-Process -FilePath x -Verb RunAs").is_err());
    assert!(split("Start-Process -ArgumentList 'a'").is_err());
    assert!(split("'open").is_err());
    assert!(split("\"open").is_err());
    assert!(split("x`").is_err());
    assert!(split("x`0").is_err());
    assert!(split("").unwrap().is_empty());
    assert_eq!(
        serde_json::from_value::<CommandSyntax>(json!("powershell")).unwrap(),
        CommandSyntax::PowerShell
    );
}

#[test]
fn posix_lines_round_trip_the_copied_form() {
    assert_eq!(
        split_command(
            "/opt/engine --name 'it'\\''s $HOME' '--chat-template={x}' '' '=x' \\\n  --port 8080"
        )
        .unwrap(),
        [
            "/opt/engine",
            "--name",
            "it's $HOME",
            "--chat-template={x}",
            "",
            "=x",
            "--port",
            "8080"
        ]
        .map(String::from)
    );
    // Control characters are copied as bash/zsh $'…' escapes.
    assert_eq!(
        split_command(
            r#"/opt/engine --prompt $'line one\r\nline two\tend' $'it\'s \\ \x1b' $'é\101\q'"#
        )
        .unwrap(),
        [
            "/opt/engine",
            "--prompt",
            "line one\r\nline two\tend",
            "it's \\ \u{1b}",
            "\u{e9}A\\q"
        ]
        .map(String::from)
    );
    assert!(split_command("$'open").is_err());
    assert!(split_command(r"$'\x00'").is_err());
    assert_eq!(
        split_command("a$b '$'").unwrap(),
        ["a$b", "$"].map(String::from)
    );
    // The copied cmd.exe form splits back by the C runtime rules.
    assert_eq!(
        split_command_with_syntax(
            "\"C:\\dir with space\\serve.exe\" \"say \\\"hi\\\"\" \"a&b\" \"C:\\dir with space\\\\\" \"\"",
            CommandSyntax::Windows
        )
        .unwrap(),
        ["C:\\dir with space\\serve.exe", "say \"hi\"", "a&b", "C:\\dir with space\\", ""]
            .map(String::from)
    );
}

fn map(value: Value) -> Map<String, Value> {
    value.as_object().unwrap().clone()
}

#[test]
fn llama_has_no_schema_entries_and_engines_do_not_share_flags_by_name() {
    assert!(schema(ProviderId::Llama).is_empty());
    for provider in [ProviderId::Vllm, ProviderId::MlxVlm] {
        let mut keys = std::collections::HashSet::new();
        for spec in schema(provider) {
            assert!(keys.insert(spec.key), "{} duplicated", spec.key);
            if let Some(flag) = spec.flag {
                assert!(flag.starts_with("--"));
                assert!(!app_managed_flags(provider).contains(&flag), "{flag}");
            }
            assert_eq!(spec.target == OptionTarget::Launch, spec.flag.is_some());
        }
    }
    // llama.cpp spellings are not vLLM options.
    let issues = validate(ProviderId::Vllm, &map(json!({"ctx_size": 4096, "ngl": 99})));
    assert_eq!(issues.len(), 2);
    assert!(issues.iter().all(|issue| issue.code == "unknown"));
}

#[test]
fn validation_reports_every_problem_without_repairing_it() {
    let options = map(json!({
        "gpu_memory_utilization": 1.5,
        "dtype": "fp4",
        "max_model_len": "big",
        "enable_prefix_caching": false,
        "limit_mm_per_prompt": {"image": 2},
        "extra_args": ["--port", "9000", "--disable-log-stats"]
    }));
    let issues = validate(ProviderId::Vllm, &options);
    let codes = issues
        .iter()
        .map(|issue| (issue.key.as_str(), issue.code))
        .collect::<Vec<_>>();
    assert!(codes.contains(&("gpu_memory_utilization", "range")));
    assert!(codes.contains(&("dtype", "choice")));
    assert!(codes.contains(&("max_model_len", "type")));
    assert!(codes.contains(&("extra_args", "managed")));
    assert_eq!(issues.len(), 4);
    assert_eq!(options.len(), 6, "validation never removes values");
}

#[test]
fn context_auto_sentinel_imports_and_launches_without_admitting_zero() {
    for value in [-1, 1, 4096] {
        let command = format!("vllm serve synthetic/model --max-model-len {value}");
        let imported = import_command(ProviderId::Vllm, &command).unwrap();
        assert_eq!(imported.options["max_model_len"], json!(value));
        assert!(validate(ProviderId::Vllm, &imported.options).is_empty());
        assert_eq!(
            launch_args(ProviderId::Vllm, &imported.options),
            ["--max-model-len".to_owned(), value.to_string()]
        );
    }
    for value in [-2, 0] {
        let values = map(json!({"max_model_len": value}));
        let before = values.clone();
        assert_eq!(validate(ProviderId::Vllm, &values)[0].code, "range");
        assert_eq!(values, before);
    }
}

#[test]
fn provider_sampling_boundaries_preserve_engine_specific_disabled_values() {
    for disabled in [-1, 0] {
        let values = map(json!({
            "temperature": 25, "top_k": disabled, "top_p": 0.000001,
            "min_p": 0, "repetition_penalty": 40, "max_tokens": 1,
            "presence_penalty": -2, "frequency_penalty": 2,
        }));
        assert!(validate(ProviderId::Vllm, &values).is_empty());
        assert_eq!(request_fields(ProviderId::Vllm, &values), values);
    }
    // vLLM refuses only a negative temperature; the app no longer adds a ceiling.
    for (key, value) in [
        ("temperature", json!(-0.01)),
        ("top_p", json!(0)),
        ("repetition_penalty", json!(0)),
        ("top_k", json!(-2)),
        ("min_p", json!(1.01)),
        ("max_tokens", json!(0)),
    ] {
        let values = Map::from_iter([(key.to_owned(), value)]);
        let before = values.clone();
        assert_eq!(validate(ProviderId::Vllm, &values)[0].key, key);
        assert_eq!(
            values, before,
            "invalid saved values remain available for correction"
        );
    }
    let mlx = map(json!({"temperature": 1.5, "top_p": 0, "top_k": 0, "repetition_penalty": 0}));
    assert!(validate(ProviderId::MlxVlm, &mlx).is_empty());
    assert_eq!(request_fields(ProviderId::MlxVlm, &mlx), mlx);
}

#[test]
fn gpu_utilization_accepts_positive_fractions_without_an_arbitrary_floor() {
    let imported = import_command(
        ProviderId::Vllm,
        "vllm serve synthetic/model --gpu-memory-utilization 0.005",
    )
    .unwrap();
    assert!(validate(ProviderId::Vllm, &imported.options).is_empty());
    assert_eq!(
        launch_args(ProviderId::Vllm, &imported.options),
        ["--gpu-memory-utilization", "0.005"]
    );
    for value in [0.0, -0.001, 1.001] {
        assert_eq!(
            validate(
                ProviderId::Vllm,
                &map(json!({"gpu_memory_utilization": value}))
            )[0]
            .code,
            "range"
        );
    }
    assert!(validate(ProviderId::Vllm, &map(json!({"gpu_memory_utilization": 1}))).is_empty());
}

#[test]
fn launch_arguments_are_deterministic_and_omit_inherited_defaults() {
    let options = map(json!({
        "enable_prefix_caching": false,
        "max_model_len": 8192,
        "gpu_memory_utilization": 0.85,
        "enforce_eager": true,
        "trust_remote_code": false,
        "limit_mm_per_prompt": {"image": 2, "video": 0},
        "temperature": 0.2,
        "extra_args": ["--disable-log-stats"]
    }));
    assert!(validate(ProviderId::Vllm, &options).is_empty());
    let args = launch_args(ProviderId::Vllm, &options);
    assert_eq!(
        args,
        vec![
            "--max-model-len",
            "8192",
            "--gpu-memory-utilization",
            "0.85",
            "--enforce-eager",
            "--no-enable-prefix-caching",
            "--limit-mm-per-prompt",
            "{\"image\":2,\"video\":0}",
            "--disable-log-stats",
        ]
    );
    assert!(launch_args(ProviderId::Vllm, &Map::new()).is_empty());
    let request = request_fields(ProviderId::Vllm, &options);
    assert_eq!(request.len(), 1);
    assert_eq!(request["temperature"], json!(0.2));
}

#[test]
fn pasted_commands_import_only_the_providers_own_flags() {
    let imported = import_command(
        ProviderId::Vllm,
        "VLLM_LOGGING_LEVEL=INFO vllm serve /models/qwen --host 0.0.0.0 --port 8000 \\\n --max-model-len=32768 --no-enable-prefix-caching --api-key secret --ctx-size 4096 --disable-log-stats",
    )
    .unwrap();
    assert_eq!(imported.model.as_deref(), Some("/models/qwen"));
    assert_eq!(imported.options["max_model_len"], json!(32768));
    assert_eq!(imported.options["enable_prefix_caching"], json!(false));
    assert_eq!(
        imported.managed,
        vec!["--host 0.0.0.0", "--port 8000", "--api-key"]
    );
    assert!(imported.unrecognized.contains(&"--ctx-size".to_string()));
    assert_eq!(
        imported.options[EXTRA_ARGS_KEY],
        json!(["--ctx-size", "4096", "--disable-log-stats"])
    );
    let mlx = import_command(
        ProviderId::MlxVlm,
        "python -m mlx_vlm.server --model mlx-community/x --kv-bits 3.5 --kv-quant-scheme turboquant --enable-thinking",
    )
    .unwrap();
    assert_eq!(mlx.model.as_deref(), Some("mlx-community/x"));
    assert_eq!(mlx.options["kv_bits"], json!(3.5));
    assert_eq!(mlx.options["kv_quant_scheme"], json!("turboquant"));
    assert_eq!(mlx.options["enable_thinking"], json!(true));
    assert!(validate(ProviderId::MlxVlm, &mlx.options).is_empty());
}

#[test]
fn shell_splitting_handles_quotes_escapes_and_continuations() {
    assert_eq!(
        split_command("a 'b c' \"d \\\"e\\\"\" f\\ g \\\n h").unwrap(),
        vec!["a", "b c", "d \"e\"", "f g", "h"]
    );
    assert_eq!(
        split_command("--x '{\"a\": 1}'").unwrap(),
        vec!["--x", "{\"a\": 1}"]
    );
    assert!(split_command("'open").is_err());
    assert_eq!(split_command("''").unwrap(), vec![""]);
}

#[test]
fn remote_code_is_never_enabled_through_options_or_imports() {
    for provider in [ProviderId::Vllm, ProviderId::MlxVlm] {
        assert!(!schema(provider)
            .iter()
            .any(|spec| spec.key == TRUST_REMOTE_CODE_KEY));
        let issues = validate(provider, &map(json!({"trust_remote_code": true})));
        assert_eq!(issues[0].code, "managed");
        assert!(validate(provider, &map(json!({"trust_remote_code": false}))).is_empty());
        let issues = validate(
            provider,
            &map(json!({"extra_args": ["--trust-remote-code"]})),
        );
        assert_eq!(issues[0].code, "managed");
        assert!(launch_args(provider, &map(json!({"trust_remote_code": true}))).is_empty());
    }
    let imported = import_command(
        ProviderId::Vllm,
        "vllm serve /m --trust-remote-code --max-model-len 4",
    )
    .unwrap();
    assert!(imported
        .managed
        .contains(&"--trust-remote-code".to_string()));
    assert!(!imported.options.contains_key(TRUST_REMOTE_CODE_KEY));
    assert_eq!(imported.options["max_model_len"], json!(4));
}

#[test]
fn raw_arguments_cannot_reach_dedicated_settings_by_another_spelling() {
    let codes = |provider: ProviderId, arguments: Value| {
        validate(provider, &map(json!({"extra_args": arguments})))
            .into_iter()
            .map(|issue| issue.code)
            .collect::<Vec<_>>()
    };
    // vLLM v0.31.0: `_` spelling, dotted JSON keys and `--config` files.
    assert_eq!(
        codes(ProviderId::Vllm, json!(["--max_model_len", "8"])),
        vec!["managed"]
    );
    assert_eq!(
        codes(ProviderId::Vllm, json!(["--served_model_name=x"])),
        vec!["managed"]
    );
    assert_eq!(
        codes(
            ProviderId::Vllm,
            json!(["--speculative-config.method", "ngram"])
        ),
        vec!["managed"]
    );
    assert_eq!(
        codes(
            ProviderId::Vllm,
            json!(["--limit-mm-per-prompt.image+", "1"])
        ),
        vec!["managed"]
    );
    assert_eq!(
        codes(ProviderId::Vllm, json!(["--config", "serve.yaml"])),
        vec!["managed"]
    );
    // argparse abbreviations (`allow_abbrev`) in both servers.
    assert_eq!(
        codes(ProviderId::Vllm, json!(["--hos", "0.0.0.0"])),
        vec!["managed"]
    );
    assert_eq!(
        codes(ProviderId::MlxVlm, json!(["--trust"])),
        vec!["managed"]
    );
    assert_eq!(
        codes(ProviderId::MlxVlm, json!(["--adapter", "/a"])),
        vec!["managed"]
    );
    // Short aliases such as -tp, -sc and -O3 hide which option they set.
    assert_eq!(codes(ProviderId::Vllm, json!(["-tp", "2"])), vec!["short"]);
    assert_eq!(codes(ProviderId::Vllm, json!(["-O3"])), vec!["short"]);
    assert_eq!(codes(ProviderId::Vllm, json!(["--"])), vec!["type"]);
    // Unmanaged flags and their values, negative numbers included, pass.
    assert!(codes(
        ProviderId::Vllm,
        json!(["--disable-log-stats", "--swap-space", "4", "--x", "-1.5"])
    )
    .is_empty());
    // mlx-vlm does not rewrite `_`, so the dedicated check is exact there.
    assert!(codes(ProviderId::MlxVlm, json!(["--log_level", "DEBUG"])).is_empty());
}

#[test]
fn option_values_starting_with_a_dash_are_not_passed_to_argparse() {
    let issues = validate(
        ProviderId::Vllm,
        &map(
            json!({"tool_call_parser": "--port", "chat_template": "-x.jinja", "quantization": "fp8"}),
        ),
    );
    let keys = issues
        .iter()
        .map(|issue| (issue.key.as_str(), issue.code))
        .collect::<Vec<_>>();
    assert_eq!(keys.len(), 2);
    assert!(
        keys.contains(&("tool_call_parser", "range")) && keys.contains(&("chat_template", "range"))
    );
    assert!(launch_args(
        ProviderId::Vllm,
        &map(json!({"tool_call_parser": "--port"}))
    )
    .is_empty());
    let imported = import_command(
        ProviderId::Vllm,
        "vllm serve /m --max_model_len 8 --tool-call-parser -x --no-enable_prefix_caching",
    )
    .unwrap();
    assert_eq!(imported.options["max_model_len"], json!(8));
    assert_eq!(imported.options["enable_prefix_caching"], json!(false));
    assert!(!imported.options.contains_key("tool_call_parser"));
    assert!(imported
        .unrecognized
        .contains(&"--tool-call-parser -x".to_string()));
}
