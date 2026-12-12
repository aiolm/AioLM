//! JSON shown to the user: the help document and the result envelope.

use serde_json::{json, Value};
use std::process::ExitCode;

pub(super) fn help_value() -> Value {
    json!({
        "usage":"aiolm-cli <config|models|runtime|server|doctor> [subcommand]",
        "commands":{
            "config get":"print persisted configuration",
            "config set <field> <value>":"change a non-secret typed configuration field",
            "config set provider_options <json>":"replace the provider-keyed option map; the selected runtime's map (llama.cpp, registered or Python engine) must pass its effective option schema, including reviewed help options, confirmed syntax and a saved @option_order record; other vllm/mlx-vlm maps must pass their catalog",
            "models list":"scan model files and snapshots with engine compatibility",
            "models delete <path>":"delete a non-active GGUF/mmproj file, or an app-downloaded snapshot folder (only the files its manifest lists; other files stay)",
            "runtime list":"list built-in and registered external engine installations",
            "runtime discover [folder]":"find current-user local model APIs and entry points in a selected folder without executing candidates",
            "runtime connect <candidate-id> [folder] [--command <word>]... [--engine <engine-id> [--replace]]":"rediscover and inspect one common automatic connection, then save its registration without choosing a model (each model is checked when it first starts); --command words select one documented serving command such as `serve llm`; --engine adds the installation as another version of a connected engine so it shares that engine's profiles; --replace also removes that engine's versions this installation replaced in place (same program path, changed files) and moves settings that named them to the new version",
            "runtime register-manifest <json>":"probe and register a versioned external process adapter; engine files stay external",
            "runtime select <custom.engine> <id>":"select a registered engine without replacing its files",
            "runtime probe <custom.engine> <id>":"probe the exact active model on an external adapter",
            "runtime select <vllm|mlx-vlm> <id>":"select an installed Python engine runtime",
            "runtime register <vllm|mlx-vlm> <python>":"probe and register an existing engine environment",
            "runtime install <vllm|mlx-vlm> [python]":"install the pinned engine in an isolated environment; Ctrl-C cancels and removes the partial environment",
            "runtime remove <vllm|mlx-vlm> <id>":"remove an environment; external Python files are preserved",
            "runtime export <vllm|mlx-vlm> <id> <zip>":"export exact package wheels for offline import on a compatible OS, architecture and Python ABI; destination must be new",
            "runtime import <zip>":"verify a portable Python runtime bundle and recreate a new isolated environment offline; Ctrl-C cancels and cleans up",
            "runtime device":"detect local GPUs and recommended backends",
            "runtime probe <backend> <build>":"run version/help/device preflight and report the optional llama-bench helper",
            "runtime probe <vllm|mlx-vlm> <id>":"re-probe a registered Python engine environment",
            "runtime select <backend> <build>":"save the configured runtime backend and build together",
            "server start":"start the selected provider's server with the active model, without API-key persistence",
            "server status":"read managed process and /health state",
            "server stop|unload":"stop the managed server process tree",
            "server restart":"stop and start the managed server",
            "server logs [lines]":"read the bounded headless server log tail",
            "doctor":"print machine-readable diagnostics for the selected provider and runtime"
        },
        "safety":"headless start intentionally disables API-key auth; use only on a trusted machine/local bind",
    })
}

/// Print a command result: the value as pretty JSON, or `{"ok":false,"error":...}`
/// followed by exit status 1.
pub(super) fn print_result(result: Result<Value, String>) -> ExitCode {
    match result {
        Ok(value) => {
            println!(
                "{}",
                serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".into())
            );
            ExitCode::SUCCESS
        }
        Err(error) => {
            println!("{}", json!({"ok":false,"error":error}));
            ExitCode::FAILURE
        }
    }
}
