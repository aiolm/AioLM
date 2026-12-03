use super::*;

/// A KV cache element type llama-server accepts from this app.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum KvType {
    F32,
    F16,
    Bf16,
    Q8_0,
    Q5_0,
    Q5_1,
    Q4_0,
    Q4_1,
    Iq4Nl,
}

impl KvType {
    pub(super) fn parse(value: &str) -> Option<Self> {
        Some(match value.trim() {
            "f32" => Self::F32,
            "f16" => Self::F16,
            "bf16" => Self::Bf16,
            "q8_0" => Self::Q8_0,
            "q5_0" => Self::Q5_0,
            "q5_1" => Self::Q5_1,
            "q4_0" => Self::Q4_0,
            "q4_1" => Self::Q4_1,
            "iq4_nl" => Self::Iq4Nl,
            _ => return None,
        })
    }

    /// Elements per block and bytes per block, from `type_traits` in
    /// `ggml/src/ggml.c` and the block layouts in `ggml/src/ggml-common.h`.
    pub(super) fn block(self) -> (u64, u64) {
        match self {
            Self::F32 => (1, 4),
            Self::F16 | Self::Bf16 => (1, 2),
            Self::Q8_0 => (32, 34),
            Self::Q5_0 => (32, 22),
            Self::Q5_1 => (32, 24),
            Self::Q4_0 | Self::Iq4Nl => (32, 18),
            Self::Q4_1 => (32, 20),
        }
    }

    /// `ggml_row_size`.
    pub(super) fn row_bytes(self, elements: u64) -> u64 {
        let (block, bytes) = self.block();
        elements.div_ceil(block).saturating_mul(bytes)
    }

    pub(super) fn quantized(self) -> bool {
        self.block().0 > 1
    }
}

pub(super) fn pad256(value: u64) -> u64 {
    value.div_ceil(256).saturating_mul(256)
}

/// Advanced server arguments, read the way llama.cpp's `common/arg.cpp`
/// reads them. Only arguments that move or add memory are interpreted.
#[derive(Debug)]
pub(super) struct ServerArgs {
    pub(super) cpu_moe: bool,
    pub(super) n_cpu_ffn: u64,
    pub(super) kv_offload: bool,
    pub(super) kv_unified: Option<bool>,
    pub(super) fit: bool,
    pub(super) fit_ctx: Option<u64>,
    pub(super) mmproj_offload: bool,
    pub(super) op_offload: bool,
    pub(super) lazy_mode: LazyMode,
    pub(super) draft_type_k: Option<KvType>,
    pub(super) draft_type_v: Option<KvType>,
    pub(super) draft_cpu_moe: bool,
    pub(super) draft_n_cpu_moe: u64,
    /// `--swa-full`: sliding-window layers keep the whole context.
    pub(super) swa_full: bool,
    /// A prompt cache or context checkpoints that grow after loading.
    pub(super) runtime_cache: bool,
    /// An argument moves or adds memory in a way the estimate cannot follow.
    pub(super) unmodeled: bool,
    /// An argument this estimate does not recognise.
    pub(super) unknown: bool,
}

impl Default for ServerArgs {
    fn default() -> Self {
        Self {
            cpu_moe: false,
            n_cpu_ffn: 0,
            kv_offload: true,
            kv_unified: None,
            fit: true,
            fit_ctx: None,
            mmproj_offload: true,
            op_offload: true,
            lazy_mode: LazyMode::Auto,
            draft_type_k: None,
            draft_type_v: None,
            draft_cpu_moe: false,
            draft_n_cpu_moe: 0,
            swa_full: false,
            runtime_cache: false,
            unmodeled: false,
            unknown: false,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) enum LazyMode {
    Off,
    Auto,
    On,
}

impl LazyMode {
    // llama_model_loader::lazy_read::add: the decision is independent of
    // --load-mode. Only tensors marked TENSOR_READ_LAZY qualify; mmap alone
    // does not assign all model weights to disk.
    pub(super) fn disk_bytes(self, tensors: &TensorBytes) -> u64 {
        let bytes = tensors.per_layer_token_embd;
        match self {
            Self::On => bytes,
            Self::Auto if bytes > 4 * 1024 * MIB => bytes,
            _ => 0,
        }
    }
}

/// Arguments that change nothing this estimate measures: sampling, chat
/// templates, networking, logging and threading. `--no-` spellings are matched
/// by their positive form; allocation-changing overrides are handled separately.
const NEUTRAL_ARGS: &[&str] = &[
    "-tb",
    "--threads-batch",
    "-C",
    "-Cr",
    "-Cb",
    "-Crb",
    "-n",
    "--predict",
    "--n-predict",
    "-cms",
    "--checkpoint-min-step",
    "--context-shift",
    "--perf",
    "--show-timings",
    "-sp",
    "--special",
    "--warmup",
    "--spm-infill",
    "--samplers",
    "-s",
    "--seed",
    "--sampler-seq",
    "--sampling-seq",
    "--ignore-eos",
    "--temp",
    "--temperature",
    "--top-k",
    "--top-p",
    "--min-p",
    "--top-nsigma",
    "--top-n-sigma",
    "--typical",
    "--typical-p",
    "--repeat-last-n",
    "--repeat-penalty",
    "--presence-penalty",
    "--frequency-penalty",
    "--adaptive-target",
    "--adaptive-decay",
    "--dynatemp-range",
    "--dynatemp-exp",
    "-l",
    "--logit-bias",
    "--grammar",
    "--grammar-file",
    "-j",
    "--json-schema",
    "-jf",
    "--json-schema-file",
    "-bs",
    "--backend-sampling",
    "--attention",
    "-gan",
    "--grp-attn-n",
    "-gaw",
    "--grp-attn-w",
    "-dt",
    "--defrag-thold",
    "-cb",
    "--cont-batching",
    "-nocb",
    "--numa",
    "--check-tensors",
    "--lora-init-without-apply",
    "-a",
    "--alias",
    "--tags",
    "--reuse-port",
    "--path",
    "--api-prefix",
    "--tools",
    "--tools-runtime",
    "-ag",
    "--agent",
    "--ui",
    "--webui",
    "--threads-http",
    "--cache-prompt",
    "--cache-reuse",
    "--metrics",
    "--props",
    "--slots",
    "--slot-save-path",
    "--media-path",
    "--jinja",
    "--skip-chat-parsing",
    "--prefill-assistant",
    "-sps",
    "--slot-prompt-similarity",
    "--sse-ping-interval",
    "-v",
    "--verbose",
    "-lv",
    "--verbosity",
    "--offline",
    "-co",
    "--color",
    "-e",
    "--escape",
    "-fitt",
    "--fit-target",
    "-fitp",
    "--fit-print",
    "--models-dir",
    "--models-max",
    "--models-autoload",
    "-td",
    "-tbd",
    "-Cd",
    "-Crd",
    "-Cbd",
    "-Crbd",
    "--draft",
    "--draft-n",
    "--draft-max",
    "--draft-min",
    "--draft-n-min",
];

/// Prefixes of argument families that are all neutral in the same sense.
const NEUTRAL_PREFIXES: &[&str] = &[
    "--cpu-",
    "--prio",
    "--poll",
    "--dry-",
    "--xtc-",
    "--mirostat",
    "--rope-",
    "--yarn-",
    "--log-",
    "--cors-",
    "--ssl-",
    "--chat-template",
    "--ui-",
    "--webui-",
    "--mcp-",
    "--video-",
    "--spec-ngram-",
    "--spec-synth-",
    "--spec-draft-threads",
    "--spec-draft-cpu-",
    "--spec-draft-prio",
    "--spec-draft-poll",
    "--spec-draft-backend-sampling",
    "--spec-draft-n-max",
    "--spec-draft-n-min",
    "--spec-draft-p-",
    "--draft-p-",
];

/// Arguments that load other files or move memory in ways a header cannot
/// predict: tensor overrides, metadata overrides, remote devices, downloads
/// and presets that pick their own models, and pooled output modes.
const UNMODELED_ARGS: &[&str] = &[
    // These can change resident weight copies. The estimate still runs and
    // reports that the override was not followed.
    "--load-mode",
    "-lm",
    "--lazy-mode",
    "-lzm",
    "--mmap",
    "--mlock",
    "--direct-io",
    "-dio",
    "--no-host",
    "--repack",
    "-nr",
    "--image-min-tokens",
    "--image-max-tokens",
    "--mtmd-batch-max-tokens",
    "-ot",
    "--override-tensor",
    "-otd",
    "--override-tensor-draft",
    "--spec-draft-override-tensor",
    "--override-kv",
    "-mu",
    "--model-url",
    "-hf",
    "-hfr",
    "--hf-repo",
    "-hff",
    "--hf-file",
    "--spec-draft-hf",
    "-hfd",
    "-hfrd",
    "--hf-repo-draft",
    "--rpc",
    "--kv-unified-per-slot",
    "--embedding",
    "--embeddings",
    "--rerank",
    "--reranking",
    "--pooling",
    "--mtp",
    "--dflash",
    "--eagle3",
    "--spec-default",
    "--models-preset",
];

pub(super) fn is_neutral(name: &str) -> bool {
    let neutral = |name: &str| {
        NEUTRAL_ARGS.contains(&name)
            || NEUTRAL_PREFIXES
                .iter()
                .any(|prefix| name.starts_with(prefix))
    };
    neutral(name)
        || name
            .strip_prefix("--no-")
            .is_some_and(|rest| neutral(&format!("--{rest}")))
}

pub(super) fn is_unmodeled(name: &str) -> bool {
    UNMODELED_ARGS.contains(&name)
        || name.strip_prefix("--no-").is_some_and(|rest| UNMODELED_ARGS.contains(&format!("--{rest}").as_str()))
        // Presets such as `--gpt-oss-20b-default` download and select a model.
        || (name.ends_with("-default") || name.ends_with("-spec"))
            && ["--fim-", "--gpt-oss-", "--vision-", "--embd-"]
                .iter()
                .any(|prefix| name.starts_with(prefix))
}

pub(super) fn parse_server_args(raw: &[String]) -> ServerArgs {
    let mut args = ServerArgs::default();
    let raw = &raw[..raw.len().min(MAX_SERVER_ARGS)];
    let mut index = 0;
    while index < raw.len() {
        let token = raw[index].trim();
        index += 1;
        let (name, inline) = match token.split_once('=') {
            Some((name, value)) => (name.trim(), Some(value.trim())),
            None => (token, None),
        };
        // `config::option_value`'s rule: a following token is a value unless
        // it looks like another option.
        let next = raw
            .get(index)
            .map(|value| value.trim())
            .filter(|value| !value.starts_with('-') || value.parse::<f64>().is_ok());
        let mut value = || match inline {
            Some(value) => Some(value),
            None => {
                let value = next;
                if value.is_some() {
                    index += 1;
                }
                value
            }
        };
        let count = |value: Option<&str>| value.and_then(|value| value.parse::<u64>().ok());
        match name {
            "-cmoe" | "--cpu-moe" => args.cpu_moe = true,
            "-ncffn" | "--n-cpu-ffn" => args.n_cpu_ffn = count(value()).unwrap_or(0),
            "-kvo" | "--kv-offload" => args.kv_offload = true,
            "-nkvo" | "--no-kv-offload" => args.kv_offload = false,
            "-kvu" | "--kv-unified" => args.kv_unified = Some(true),
            "-no-kvu" | "--no-kv-unified" => args.kv_unified = Some(false),
            "-fit" | "--fit" => args.fit = value() != Some("off"),
            "-fitc" | "--fit-ctx" => args.fit_ctx = count(value()),
            "--mmproj-offload" => args.mmproj_offload = true,
            "--no-mmproj-offload" => args.mmproj_offload = false,
            "-mmdev" | "--mmproj-device" => args.mmproj_offload = value() != Some("none"),
            "-swafull" | "--swa-full" => args.swa_full = true,
            "--no-swa-full" => args.swa_full = false,
            // Prompt caches and checkpoints fill while serving, so they are
            // outside a load estimate. A zero limit disables them.
            "-cram" | "--cache-ram" | "-ctxcp" | "--ctx-checkpoints" | "--swa-checkpoints" => {
                args.runtime_cache |= count(value()) != Some(0);
            }
            "--cache-idle-slots" => {
                args.runtime_cache = true;
                value();
            }
            "--no-cache-idle-slots" => {}
            "--op-offload" => args.op_offload = true,
            "--no-op-offload" => args.op_offload = false,
            "-lzm" | "--lazy-mode" => match value() {
                Some("off") => args.lazy_mode = LazyMode::Off,
                Some("auto") => args.lazy_mode = LazyMode::Auto,
                Some("on") => args.lazy_mode = LazyMode::On,
                _ => args.unmodeled = true,
            },
            // These modes keep the same weight placement. File-backed page
            // residency is deliberately not counted as a second RAM copy.
            "-lm" | "--load-mode" => {
                args.unmodeled |= !matches!(value(), Some("none" | "auto" | "mmap"));
            }
            "-ot" | "--override-tensor" => {
                // Input embeddings are already placed on the CPU. Restrict
                // recognition to these literal names; arbitrary regex/device
                // overrides still need an explanation instead of a false fit.
                args.unmodeled |= value().is_none_or(|overrides| {
                    overrides.split(',').any(|entry| {
                        !matches!(
                            entry.trim(),
                            "per_layer_token_embd=CPU"
                                | "per_layer_token_embd.weight=CPU"
                                | "token_embd=CPU"
                                | "token_embd.weight=CPU"
                        )
                    })
                });
            }
            "--spec-draft-type-k" | "-ctkd" | "--cache-type-k-draft" => {
                args.draft_type_k = value().and_then(KvType::parse)
            }
            "--spec-draft-type-v" | "-ctvd" | "--cache-type-v-draft" => {
                args.draft_type_v = value().and_then(KvType::parse)
            }
            "--spec-draft-cpu-moe" | "-cmoed" | "--cpu-moe-draft" => args.draft_cpu_moe = true,
            "--spec-draft-n-cpu-moe" | "--spec-draft-ncmoe" | "-ncmoed" | "--n-cpu-moe-draft" => {
                args.draft_n_cpu_moe = count(value()).unwrap_or(0)
            }
            _ if crate::config::APP_MANAGED_SERVER_ARGS.contains(&name) => {
                // `server::build_args` drops these in favour of the typed
                // settings, and so does this estimate.
                value();
            }
            _ => {
                if is_unmodeled(name) {
                    args.unmodeled = true;
                } else if !is_neutral(name) {
                    args.unknown = true;
                }
                value();
            }
        }
    }
    args
}

/// The settings `server::build_args` launches with, resolved the way it
/// resolves them.
pub(super) struct Launch {
    pub(super) ngl: u64,
    /// `0` asks for the model's trained context.
    pub(super) ctx: u64,
    pub(super) ubatch: u64,
    /// CUDA/ROCm layer splitting can keep four scheduler input copies.
    pub(super) pipeline_backend: bool,
    /// `None` when the runtime chooses (an unverified runtime default) or the
    /// value is not a cache type this estimate knows.
    pub(super) type_k: Option<KvType>,
    pub(super) type_v: Option<KvType>,
    /// `None` for `auto`.
    pub(super) flash_attn: Option<bool>,
    pub(super) n_cpu_moe: u64,
    /// `None` for the runtime's automatic slot count.
    pub(super) parallel: Option<u64>,
    pub(super) args: ServerArgs,
    /// A resource value is left to the runtime.
    pub(super) automatic: bool,
}

pub(super) fn launch_settings(cfg: &AppConfig) -> Launch {
    let inherited = |key: &str| tuning_defaults::inherited(cfg, key);
    let mut automatic = false;
    // `tuning_defaults::filter_args` launches the app's own defaults for these
    // two even when they are marked as runtime defaults.
    let ngl = if cfg.active_backend == "cpu" {
        0
    } else if inherited("ngl") {
        tuning_defaults::app_default_u32("ngl")
    } else {
        cfg.ngl
    };
    let ctx = if inherited("ctx_size") {
        tuning_defaults::app_default_u32("ctx_size")
    } else {
        cfg.ctx_size
    };
    let mut known = |key: &str, value: u64| {
        if inherited(key) {
            automatic = true;
            None
        } else {
            Some(value)
        }
    };
    let batch = known("batch_size", u64::from(cfg.batch_size)).unwrap_or(UPSTREAM_BATCH);
    let ubatch = known("ubatch_size", u64::from(cfg.ubatch_size)).unwrap_or(UPSTREAM_UBATCH);
    let mut cache_type = |key: &str, value: &str| {
        let parsed = (!inherited(key)).then(|| KvType::parse(value)).flatten();
        automatic |= parsed.is_none();
        parsed
    };
    let type_k = cache_type("cache_type_k", &cfg.cache_type_k);
    let type_v = cache_type("cache_type_v", &cfg.cache_type_v);
    let flash_attn = if inherited("flash_attn") {
        automatic = true;
        None
    } else {
        match cfg.flash_attn.as_str() {
            "on" => Some(true),
            "off" => Some(false),
            _ => None,
        }
    };
    // An inherited count omits the flag. Auto fitting may then move experts;
    // estimate() brackets both placements instead of assuming this placeholder.
    let n_cpu_moe = if inherited("n_cpu_moe") {
        0
    } else {
        u64::from(cfg.n_cpu_moe)
    };
    let parallel = (!inherited("parallel") && cfg.parallel > 0).then_some(u64::from(cfg.parallel));
    let args = if cfg.active_backend == "cpu" {
        let mut effective = cfg.server_args.clone();
        crate::inference_args::force_cpu(&mut effective);
        let mut parsed = parse_server_args(&effective);
        parsed.kv_offload = false;
        parsed.op_offload = false;
        parsed.mmproj_offload = false;
        parsed
    } else {
        parse_server_args(&cfg.server_args)
    };
    Launch {
        ngl: u64::from(ngl),
        ctx: u64::from(ctx),
        // llama.cpp never runs a physical batch larger than the logical one.
        ubatch: ubatch.clamp(1, batch.max(1)),
        pipeline_backend: matches!(cfg.active_backend.as_str(), "cuda" | "rocm")
            && matches!(cfg.gpu.split_mode, SplitMode::None | SplitMode::Layer),
        type_k,
        type_v,
        flash_attn,
        n_cpu_moe,
        parallel,
        args,
        automatic,
    }
}
