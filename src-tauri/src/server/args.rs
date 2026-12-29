use super::*;

/// Resolve the managed runtime executable. Only runtimes installed in AioLM
/// are used for built-in engines; external adapters use the explicitly
/// registered executable. System PATH and WinGet copies are never substituted.
pub fn server_bin(cfg: &AppConfig) -> Result<String, String> {
    crate::providers::adapter::resolve(cfg)
        .executable(cfg)
        .map_err(Into::into)
}

/// Build the llama-server command line with no GPU placement resolved,
/// exactly as before GPU placement existed. Kept as the public entry point
/// so every existing caller and test is unaffected; the launch validation path
/// resolves a real `gpu::ResolvedGpu` against runtime-reported devices and
/// passes it to [`build_args_with_gpu`] before spawning.
pub fn build_args(cfg: &AppConfig, api_key: &str) -> Vec<String> {
    build_args_with_gpu(cfg, api_key, &crate::gpu::ResolvedGpu::default())
}

/// Build the llama-server command line, including GPU placement flags
/// already resolved to backend-specific device names (see `gpu::resolve`).
/// `build_args` remains the pure, hardware-independent entry point for
/// everything else; production launch paths pass their validated mapping here.
pub fn build_args_with_gpu(
    cfg: &AppConfig,
    _api_key: &str,
    gpu: &crate::gpu::ResolvedGpu,
) -> Vec<String> {
    let mut args = vec![
        "--model".into(),
        crate::verbatim_path::strip_windows_verbatim_prefix_str(&cfg.active_model).into_owned(),
        "--host".into(),
        "127.0.0.1".into(),
        "--port".into(),
        cfg.port.to_string(),
        "--n-gpu-layers".into(),
        cfg.ngl.to_string(),
        "--ctx-size".into(),
        cfg.ctx_size.to_string(),
        "--batch-size".into(),
        cfg.batch_size.to_string(),
        "--ubatch-size".into(),
        cfg.ubatch_size.to_string(),
        "--keep".into(),
        cfg.keep.to_string(),
        "--cache-type-k".into(),
        cfg.cache_type_k.clone(),
        "--cache-type-v".into(),
        cfg.cache_type_v.clone(),
        "--flash-attn".into(),
        cfg.flash_attn.clone(),
    ];
    if let Some(devices) = &gpu.device_flag {
        args.push("--device".into());
        args.push(devices.clone());
    }
    if let Some(index) = gpu.main_gpu_index {
        args.push("--main-gpu".into());
        args.push(index.to_string());
    }
    if let Some(mode) = gpu.split_mode {
        args.push("--split-mode".into());
        args.push(mode.into());
    }
    if !gpu.tensor_split.is_empty() {
        args.push("--tensor-split".into());
        args.push(
            gpu.tensor_split
                .iter()
                .map(f32::to_string)
                .collect::<Vec<_>>()
                .join(","),
        );
    }
    if !cfg.mmproj.trim().is_empty() {
        args.push("--mmproj".into());
        args.push(
            crate::verbatim_path::strip_windows_verbatim_prefix_str(&cfg.mmproj).into_owned(),
        );
    }
    if cfg.parallel > 0 {
        args.push("--parallel".into());
        args.push(cfg.parallel.to_string());
    }
    if cfg.request_timeout_seconds != 3600 {
        args.push("--timeout".into());
        args.push(cfg.request_timeout_seconds.to_string());
    }
    if cfg.sleep_idle_seconds >= 0 {
        args.push("--sleep-idle-seconds".into());
        args.push(cfg.sleep_idle_seconds.to_string());
    }
    let lora_plain = cfg
        .lora_adapters
        .iter()
        .filter(|adapter| adapter.enabled && (adapter.scale - 1.0).abs() < f32::EPSILON)
        .map(|adapter| {
            crate::verbatim_path::strip_windows_verbatim_prefix_str(&adapter.path).into_owned()
        })
        .collect::<Vec<_>>();
    if !lora_plain.is_empty() {
        args.push("--lora".into());
        args.push(lora_plain.join(","));
    }
    let lora_scaled = cfg
        .lora_adapters
        .iter()
        .filter(|adapter| adapter.enabled && (adapter.scale - 1.0).abs() >= f32::EPSILON)
        .map(|adapter| {
            format!(
                "{}:{}",
                crate::verbatim_path::strip_windows_verbatim_prefix_str(&adapter.path),
                adapter.scale
            )
        })
        .collect::<Vec<_>>();
    if !lora_scaled.is_empty() {
        args.push("--lora-scaled".into());
        args.push(lora_scaled.join(","));
    }
    if cfg.n_cpu_moe > 0 {
        args.push("--n-cpu-moe".into());
        args.push(cfg.n_cpu_moe.to_string());
    }
    if cfg.threads > 0 {
        args.push("--threads".into());
        args.push(cfg.threads.to_string());
    }
    if crate::tuning_defaults::speculative_enabled(cfg) {
        args.push("--spec-type".into());
        args.push(cfg.spec_type.clone());
        if cfg.spec_draft_n_max != 3 {
            args.push("--spec-draft-n-max".into());
            args.push(cfg.spec_draft_n_max.to_string());
        }
        if cfg.spec_draft_n_min != 0 {
            args.push("--spec-draft-n-min".into());
            args.push(cfg.spec_draft_n_min.to_string());
        }
        if cfg.spec_draft_p_min != 0.0 {
            args.push("--spec-draft-p-min".into());
            args.push(cfg.spec_draft_p_min.to_string());
        }
        if cfg.spec_draft_p_split != 0.1 {
            args.push("--spec-draft-p-split".into());
            args.push(cfg.spec_draft_p_split.to_string());
        }
        if cfg.spec_draft_ngl != "auto" && !cfg.spec_draft_ngl.trim().is_empty() {
            args.push("--spec-draft-ngl".into());
            args.push(cfg.spec_draft_ngl.clone());
        }
        // The free-text field is the long-standing way to pin the draft
        // model's device and always wins when set; the stable-id-based
        // `gpu.draft_gpu_id` (already resolved to the same kind of value by
        // `gpu::resolve`) is only a fallback for a session that configured
        // GPU placement structurally instead.
        if !cfg.spec_draft_device.trim().is_empty() {
            args.push("--spec-draft-device".into());
            args.push(cfg.spec_draft_device.clone());
        } else if let Some(device) = &gpu.draft_device {
            args.push("--spec-draft-device".into());
            args.push(device.clone());
        }
        if !cfg.spec_draft_model.trim().is_empty() {
            args.push("--spec-draft-model".into());
            args.push(
                crate::verbatim_path::strip_windows_verbatim_prefix_str(&cfg.spec_draft_model)
                    .into_owned(),
            );
        }
    }
    if cfg.reasoning != "auto" {
        args.push("--reasoning".into());
        args.push(cfg.reasoning.clone());
    }
    if cfg.reasoning_format != "auto" {
        args.push("--reasoning-format".into());
        args.push(cfg.reasoning_format.clone());
    }
    // `none` is an OpenAI-compatible per-request value; the llama-server
    // CLI accepts template effort levels but not `--reasoning-effort none`.
    if cfg.reasoning_effort != "default" && cfg.reasoning_effort != "none" {
        args.push("--reasoning-effort".into());
        args.push(cfg.reasoning_effort.clone());
    }
    if cfg.reasoning_budget != -1 {
        args.push("--reasoning-budget".into());
        args.push(cfg.reasoning_budget.to_string());
    }
    if !cfg.reasoning_budget_message.trim().is_empty() {
        args.push("--reasoning-budget-message".into());
        args.push(cfg.reasoning_budget_message.clone());
    }
    match cfg.reasoning_preserve.as_str() {
        "on" => args.push("--reasoning-preserve".into()),
        "off" => args.push("--no-reasoning-preserve".into()),
        _ => {}
    }
    if !has_flag(
        &cfg.server_args,
        &["--cont-batching", "-cb", "--no-cont-batching", "-nocb"],
    ) {
        args.push("--cont-batching".into());
    }
    if !has_flag(
        &cfg.server_args,
        &["--webui", "--ui", "--no-webui", "--no-ui"],
    ) {
        args.push("--no-webui".into());
    }
    if !has_flag(&cfg.server_args, &["--metrics"]) {
        args.push("--metrics".into());
    }
    // Runtime-default markers apply to dedicated controls. Explicit raw/catalog
    // overrides (e.g. --top-p) must survive even when the request control inherits.
    let mut args = crate::tuning_defaults::filter_args(cfg, args);
    append_unmanaged_server_args(&mut args, &cfg.server_args);
    if cfg.active_backend == "cpu" {
        crate::inference_args::force_cpu_server(
            &mut args,
            crate::tuning_defaults::speculative_enabled(cfg),
        );
    }
    args
}

/// Keep legacy/current raw config values from creating a second copy of an
/// app-managed option. Normally config validation rejects these values; the
/// defensive filter also keeps direct builder callers deterministic while an
/// older config is being migrated.
fn append_unmanaged_server_args(output: &mut Vec<String>, raw: &[String]) {
    let mut index = 0;
    while index < raw.len() {
        let argument = &raw[index];
        let name = argument
            .split_once('=')
            .map_or(argument.as_str(), |(name, _)| name)
            .trim();
        if APP_MANAGED_SERVER_ARGS.contains(&name) {
            if app_managed_option_consumes_next(raw, index) {
                index += 1;
            }
        } else {
            output.push(
                crate::verbatim_path::strip_windows_verbatim_prefix_arg(argument).into_owned(),
            );
        }
        index += 1;
    }
}

fn app_managed_option_consumes_next(args: &[String], index: usize) -> bool {
    let Some(argument) = args.get(index) else {
        return false;
    };
    if argument.contains('=') {
        return false;
    }
    if matches!(
        argument
            .split_once('=')
            .map_or(argument.as_str(), |(name, _)| name)
            .trim(),
        "--no-api-key"
            | "--mmproj-auto"
            | "--no-mmproj"
            | "--no-mmproj-auto"
            | "--no-reasoning-preserve"
    ) {
        return false;
    }
    args.get(index + 1)
        .is_some_and(|value| !value.trim().starts_with('-') || value.trim().parse::<f64>().is_ok())
}

fn has_flag(args: &[String], names: &[&str]) -> bool {
    args.iter().any(|argument| {
        let name = argument
            .split_once('=')
            .map_or(argument.as_str(), |(name, _)| name);
        names.contains(&name)
    })
}
