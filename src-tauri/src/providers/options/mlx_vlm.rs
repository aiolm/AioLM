//! MLX-VLM option catalog.

use super::spec::{launch, request, OptionKind, OptionSpec, I32};

const MLX_KV_SCHEMES: &[&str] = &["uniform", "turboquant"];
const MLX_DRAFT_KINDS: &[&str] = &["dflash", "eagle3", "mtp"];

pub const MLX_VLM_OPTIONS: &[OptionSpec] = &[
    launch(
        "embedding_model",
        "--embedding-model",
        OptionKind::Path,
        "model",
        None,
    ),
    launch(
        "max_tokens",
        "--max-tokens",
        OptionKind::Integer {
            min: 1,
            max: I32,
            choices: None,
            sentinel_values: None,
        },
        "context",
        None,
    ),
    launch(
        "max_kv_size",
        "--max-kv-size",
        OptionKind::Integer {
            min: 1,
            max: I32,
            choices: None,
            sentinel_values: None,
        },
        "context",
        None,
    ),
    launch(
        "prefill_step_size",
        "--prefill-step-size",
        OptionKind::Integer {
            min: 1,
            max: 1_048_576,
            choices: None,
            sentinel_values: None,
        },
        "memory",
        None,
    ),
    launch(
        "kv_bits",
        "--kv-bits",
        OptionKind::Number {
            min: 1.0,
            max: 16.0,
            min_exclusive: false,
            max_exclusive: false,
        },
        "memory",
        None,
    ),
    launch(
        "kv_quant_scheme",
        "--kv-quant-scheme",
        OptionKind::Choice {
            choices: MLX_KV_SCHEMES,
        },
        "memory",
        None,
    ),
    launch(
        "kv_group_size",
        "--kv-group-size",
        OptionKind::Integer {
            min: 1,
            max: 4096,
            choices: None,
            sentinel_values: None,
        },
        "memory",
        None,
    ),
    launch(
        "quantized_kv_start",
        "--quantized-kv-start",
        OptionKind::Integer {
            min: 0,
            max: I32,
            choices: None,
            sentinel_values: None,
        },
        "memory",
        None,
    ),
    launch(
        "vision_cache_size",
        "--vision-cache-size",
        OptionKind::Integer {
            min: 0,
            max: 10_000,
            choices: None,
            sentinel_values: None,
        },
        "multimodal",
        Some("20"),
    ),
    launch(
        "max_num_seqs",
        "--max-num-seqs",
        OptionKind::Integer {
            min: 1,
            max: 65_536,
            choices: None,
            sentinel_values: None,
        },
        "parallel",
        None,
    ),
    launch(
        "enable_thinking",
        "--enable-thinking",
        OptionKind::Flag,
        "reasoning",
        None,
    ),
    launch(
        "thinking_budget",
        "--thinking-budget",
        OptionKind::Integer {
            min: 0,
            max: I32,
            choices: None,
            sentinel_values: None,
        },
        "reasoning",
        None,
    ),
    launch(
        "draft_kind",
        "--draft-kind",
        OptionKind::Choice {
            choices: MLX_DRAFT_KINDS,
        },
        "speculative",
        None,
    ),
    launch(
        "draft_block_size",
        "--draft-block-size",
        OptionKind::Integer {
            min: 1,
            max: 4096,
            choices: None,
            sentinel_values: None,
        },
        "speculative",
        None,
    ),
    request(
        "temperature",
        OptionKind::Number {
            min: 0.0,
            max: 100.0,
            min_exclusive: false,
            max_exclusive: false,
        },
        "sampling",
        None,
    ),
    request(
        "top_p",
        OptionKind::Number {
            min: 0.0,
            max: 1.0,
            min_exclusive: false,
            max_exclusive: false,
        },
        "sampling",
        None,
    ),
    request(
        "top_k",
        OptionKind::Integer {
            min: 0,
            max: I32,
            choices: None,
            sentinel_values: None,
        },
        "sampling",
        Some("0"),
    ),
    request(
        "min_p",
        OptionKind::Number {
            min: 0.0,
            max: 1.0,
            min_exclusive: false,
            max_exclusive: false,
        },
        "sampling",
        Some("0"),
    ),
    request(
        "repetition_penalty",
        OptionKind::Number {
            min: 0.0,
            max: 100.0,
            min_exclusive: false,
            max_exclusive: false,
        },
        "sampling",
        None,
    ),
    request(
        "presence_penalty",
        OptionKind::Number {
            min: -2.0,
            max: 2.0,
            min_exclusive: false,
            max_exclusive: false,
        },
        "sampling",
        None,
    ),
    request(
        "frequency_penalty",
        OptionKind::Number {
            min: -2.0,
            max: 2.0,
            min_exclusive: false,
            max_exclusive: false,
        },
        "sampling",
        None,
    ),
    request(
        "seed",
        OptionKind::Integer {
            min: 0,
            max: I32,
            choices: None,
            sentinel_values: None,
        },
        "sampling",
        None,
    ),
];
