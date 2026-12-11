//! Provider option schemas.
//!
//! A schema is the single description of what an engine accepts: the UI
//! renders it, saved values are validated against it, launch arguments and
//! request fields are generated from it, and a pasted command line is imported
//! through it. Absent options normally inherit the engine's own documented
//! default. The launcher enables supported vLLM tokenizer/cache details and
//! per-request timing for chat when they are absent; explicit false still opts
//! out. That application policy requires the selected installation's probe.
//!
//! Flags and request fields were checked against upstream source:
//! vLLM v0.31.0 (`vllm/engine/arg_utils.py`, `vllm/entrypoints/launchers/cli_args.py`,
//! `vllm/config/{cache,model,scheduler}.py`, `vllm/sampling_params.py`) and
//! mlx-vlm v0.7.6 (`mlx_vlm/server/{cli,schemas}.py`, `mlx_vlm/sample_utils.py`). llama.cpp keeps its
//! typed configuration fields and server-help driven catalog, so it has no
//! entries here; options never cross from one provider to another.

mod import;
mod mlx_vlm;
mod shell;
mod spec;
mod values;
mod vllm;

use super::ProviderId;

pub use import::{import_command, import_command_with_syntax, ImportedCommand};
pub use mlx_vlm::MLX_VLM_OPTIONS;
pub use shell::{split_command, split_command_with_syntax, CommandSyntax};
pub use spec::{OptionKind, OptionSpec, OptionTarget};
pub use values::{canonical_flag, launch_args, request_fields, validate, OptionIssue};
pub(super) use values::{valid_manifest_value, validate_entries};
pub use vllm::VLLM_OPTIONS;

/// Raw additional arguments, validated against `app_managed_flags`.
pub const EXTRA_ARGS_KEY: &str = "extra_args";
/// Saved by earlier versions. AioLM never executes code shipped inside a
/// model repository, so only an explicit `false` is accepted.
pub const TRUST_REMOTE_CODE_KEY: &str = "trust_remote_code";
const MAX_EXTRA_ARGS: usize = 128;
const MAX_JSON_BYTES: usize = 65_536;

pub fn schema(provider: ProviderId) -> &'static [OptionSpec] {
    match provider {
        ProviderId::Llama | ProviderId::Custom(_) => &[],
        ProviderId::Vllm => VLLM_OPTIONS,
        ProviderId::MlxVlm => MLX_VLM_OPTIONS,
    }
}

/// Flags whose value the application owns: model identity, network binding,
/// credentials and bindings that have dedicated controls. Accepting them as
/// raw arguments would let a saved option silently override the selection.
pub fn app_managed_flags(provider: ProviderId) -> &'static [&'static str] {
    match provider {
        ProviderId::Custom(_) => &[
            "--model",
            "--host",
            "--port",
            "--api-key",
            "--served-model-name",
        ],
        ProviderId::Llama => {
            static FLAGS: std::sync::OnceLock<Vec<&'static str>> = std::sync::OnceLock::new();
            FLAGS
                .get_or_init(|| {
                    crate::config::APP_MANAGED_SERVER_ARGS
                        .iter()
                        .chain(super::adapter::NATIVE_MODEL_SOURCE_FLAGS)
                        .copied()
                        .collect()
                })
                .as_slice()
        }
        ProviderId::Vllm => &[
            "--model",
            "--host",
            "--port",
            "--uds",
            "--api-key",
            "--served-model-name",
            "--lora-modules",
            "--allowed-local-media-path",
            "--ssl-keyfile",
            "--ssl-certfile",
            "--root-path",
            "--headless",
            "--convert",
            "--trust-remote-code",
            // Reads further arguments, managed ones included, from a file.
            "--config",
            // Prints help and exits instead of serving.
            "-h",
            "--help",
        ],
        ProviderId::MlxVlm => &[
            "--model",
            "--host",
            "--port",
            "--api-key",
            "--adapter-path",
            "--draft-model",
            "--model-dir",
            "--image-model",
            "--tts-model",
            "--stt-model",
            "--decision-model",
            "--reranker-model",
            "--reload",
            "--trust-remote-code",
            // Prints help and exits instead of serving.
            "-h",
            "--help",
        ],
    }
}

#[cfg(test)]
mod tests;
