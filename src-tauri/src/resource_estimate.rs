//! Pre-load estimate of the RAM, VRAM and disk a launch configuration needs.
//!
//! Nothing is loaded and no runtime is started. Model files contribute their
//! size on disk and the bounded GGUF header facts from
//! [`gguf::read_model_facts`]; the configuration contributes the values
//! `server::build_args` would launch with. The public figures are one planning
//! allocation for VRAM, RAM offload and disk-backed offload. Working-buffer
//! bounds stay internal; their midpoint supplies the planning allowance.
//!
//! The model is placed the way llama.cpp's `llama_model::load_tensors`
//! (`src/llama-model.cpp`) places it:
//! - the input layer (`token_embd` and the other `LLM_TENSOR_LAYER_INPUT`
//!   tensors) stays on the CPU;
//! - `n_gpu_layers = N` offloads the output layer first and then the last
//!   `N - 1` repeating layers (`i_gpu_start = n_layer + 1 - N`, since
//!   llama.cpp #18148). Earlier runtimes offloaded the last `N` repeating
//!   layers and the output layer only once `N > n_layer`; the preview uses the
//!   current output-first convention, not an envelope over runtime versions;
//! - `--cpu-moe`, `--n-cpu-moe` and `--n-cpu-ffn` keep the matching expert or
//!   dense FFN tensors of offloaded layers on the CPU (`common/common.h`);
//! - a model without `output.weight` loads `token_embd` again for its output
//!   layer (`TENSOR_DUPLICATED`);
//! - LoRA tensors follow the tensor they adapt (`src/llama-adapter.cpp`).
//!
//! The KV cache follows `llama_kv_cache` (`src/llama-kv-cache.cpp`) for plain
//! attention models: every trunk layer holds K of `n_embd_head_k *
//! n_head_kv(il)` and V of `n_embd_head_v * n_head_kv(il)` elements per cell
//! (V uses the widest layer when flash attention is off, because V is then
//! stored transposed), at the configured cache types, on the device of its
//! layer unless KV offload is disabled. The context is the total for the
//! server, padded to 256 cells, and is split into per-sequence streams of
//! `pad256(n_ctx / n_seq)` cells unless the cache is unified
//! (`src/llama-context.cpp`); it is not multiplied by the slot count.
//! `--ctx-size 0` means the trained context, which current runtimes multiply
//! by the slot count while earlier ones do not (`common/fit.cpp`).
//! Attention input masks add n_kv_per_stream * n_ubatch elements on the host
//! and receiving devices (F16 with flash attention, otherwise F32). Eligible
//! CUDA/ROCm multi-GPU layer pipelines keep four copies per backend.
//!
//! Qwen3-Next, Qwen3.5 and Qwen4 hybrids cache only full-attention layers;
//! recurrent layers hold F32 convolution and delta-net state per sequence.
//! Qwen4 also holds an indexer key cache and optional PLE convolution state.
//! Sliding-window layers keep `min(cells, pad256(n_swa * streams + n_ubatch))`
//! cells per stream as `llama_kv_cache_iswa` does, unless `--swa-full`.
//!
//! An estimate is always produced once the main model's files are on disk.
//! What the formulas above cannot follow lowers [`Accuracy`] instead of
//! removing the figures: ignored advanced options and auxiliary models sized
//! from their files are `Approximate`; a main model whose layout is not
//! modeled (other recurrent, MLA, shared-KV or looped layouts, or incomplete
//! metadata) uses a generic full-attention shape and is `Rough`.
//! Model files on disk are shown separately from SSD offload. Offload is the
//! model/cache working set left outside VRAM; fixed host process memory and
//! the runtime's always-host token embedding are excluded. Capacity overflow
//! describes required offload and does not silently change launch settings.

use crate::config::{AppConfig, SplitMode};
use crate::gguf::{self, LayerBytes, ModelFacts, PerLayer, TensorBytes};
use crate::hardware::{self, GpuVendor};
use crate::tuning_defaults;
use serde::Serialize;
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::SystemTime;

const MIB: u64 = 1024 * 1024;

/// llama-server's own process: code, tokenizer tables, HTTP and slot state.
const RAM_BASE: ResourceRange = ResourceRange::new(160 * MIB, 640 * MIB);
/// Host memory a GPU runtime keeps for its driver and math libraries.
const GPU_HOST_RUNTIME: ResourceRange = ResourceRange::new(64 * MIB, 512 * MIB);
/// Device memory a GPU runtime reserves on each device before the first
/// buffer: context, library workspaces and memory pools.
const GPU_DEVICE_RUNTIME: ResourceRange = ResourceRange::new(128 * MIB, 640 * MIB);
/// Working memory a multimodal projector needs to encode media, beyond its
/// weights; it depends on image size limits the file does not state.
const PROJECTOR_COMPUTE: ResourceRange = ResourceRange::new(32 * MIB, 1024 * MIB);
/// llama.cpp's own batch sizes (`common/common.h`), used only to size the
/// compute heuristic when the runtime's defaults were not verified.
const UPSTREAM_BATCH: u64 = 2048;
const UPSTREAM_UBATCH: u64 = 512;
/// llama-server's automatic slot count (`tools/server/server.cpp`).
const AUTO_SLOTS: u64 = 4;
/// Vocabulary bounds for the logits buffer when no tensor states one.
const VOCAB_BOUNDS: (u64, u64) = (32_000, 262_144);
/// Bounds on configuration-supplied lists; the app never produces more.
const MAX_ADAPTERS: usize = 32;
const MAX_SERVER_ARGS: usize = 512;
const MAX_SHARDS: usize = 1_024;
const MAX_CACHED_FACTS: usize = 64;
/// Generic-shape defaults when a header does not state a dimension.
const GENERIC_LAYERS: usize = 32;
const GENERIC_EMBD: u64 = 4_096;
const GENERIC_HEAD: u64 = 128;
const GENERIC_CTX: u64 = 4_096;
const GENERIC_ROPE: u64 = 64;
/// Largest header dimension used as a size.
const MAX_DIM: u64 = 1 << 24;

mod args;
mod capacity;
mod shape;

use args::{launch_settings, pad256, KvType, Launch};
#[cfg(test)]
use args::{parse_server_args, LazyMode};
use shape::{file_tensors, generic_shape, shape, Shape};

/// A lower and upper bound, in bytes.
#[derive(Serialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ResourceRange {
    pub min_bytes: u64,
    pub max_bytes: u64,
}

impl ResourceRange {
    const fn new(min_bytes: u64, max_bytes: u64) -> Self {
        Self {
            min_bytes,
            max_bytes,
        }
    }

    const fn exact(bytes: u64) -> Self {
        Self::new(bytes, bytes)
    }

    fn add(self, other: Self) -> Self {
        Self::new(
            self.min_bytes.saturating_add(other.min_bytes),
            self.max_bytes.saturating_add(other.max_bytes),
        )
    }

    fn planned(self) -> u64 {
        self.min_bytes
            .saturating_add(self.max_bytes.saturating_sub(self.min_bytes) / 2)
    }
}

/// Why an estimate is shaped the way it is. Serialized as the snake_case
/// codes the interface explains.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum EstimateNote {
    /// Working buffers and runtime overhead are bounded, not measured.
    Approximate,
    /// A value that changes the estimate is left to the runtime.
    Automatic,
    /// A header lacks a value the estimate needs.
    MissingMetadata,
    /// The architecture keeps memory this estimate does not model.
    UnsupportedArchitecture,
    /// A configured file is not on disk.
    MissingFiles,
    /// A projector, adapter or draft model is included.
    Auxiliary,
    /// A selected GPU shares system memory, so VRAM overlaps RAM.
    SharedMemory,
    /// Advanced server arguments the estimate cannot account for.
    AdvancedOptions,
    CapacityUnknown,
    PlacementAdjustment,
    DiskOffload,
    /// Eligible PLE weights are explicitly read on demand from disk.
    LazyOffload,
    /// Prompt caches or context checkpoints grow at runtime, outside the load.
    RuntimeCache,
    /// A draft model or adapter is sized from its files with a generic layout.
    AuxiliaryFallback,
}

/// How closely the figures follow the configured launch.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum Accuracy {
    /// Every setting that moves memory is modeled.
    Standard,
    /// The main model is modeled; some options or auxiliary files are not.
    Approximate,
    /// The main model uses a generic shape or its file size.
    Rough,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct ResourceEstimate {
    pub vram_bytes: Option<u64>,
    pub ram_offload_bytes: Option<u64>,
    pub ssd_offload_bytes: Option<u64>,
    pub required_vram_bytes: Option<u64>,
    pub host_memory_bytes: Option<u64>,
    pub vram_capacity_bytes: Option<u64>,
    pub ram_capacity_bytes: Option<u64>,
    pub disk_bytes: u64,
    pub disk_complete: bool,
    pub model_bytes: u64,
    pub auxiliary_bytes: u64,
    pub kv_bytes: Option<u64>,
    /// `None` only when there are no memory figures (no main model on disk).
    pub accuracy: Option<Accuracy>,
    pub notes: Vec<EstimateNote>,
}

/// Internal working-buffer uncertainty for a single configured placement.
#[derive(Clone, Debug, PartialEq)]
struct MemoryEstimate {
    pub ram: Option<ResourceRange>,
    pub vram: Option<ResourceRange>,
    pub disk_bytes: u64,
    pub disk_complete: bool,
    pub model_bytes: u64,
    pub auxiliary_bytes: u64,
    pub kv_bytes: Option<u64>,
    pub ram_capacity_bytes: Option<u64>,
    pub notes: Vec<EstimateNote>,
    pub cpu_offload_bytes: Option<u64>,
    pub lazy_offload_bytes: u64,
    pub accuracy: Option<Accuracy>,
}

/// Which devices the selected runtime can place weights on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Accelerator {
    /// A CPU-only runtime.
    Cpu,
    /// GPU devices the runtime will use.
    Gpu { devices: usize },
    /// No runtime is selected, or its devices were not found.
    Unknown { devices: usize },
}

/// Facts about the machine, gathered outside the estimate so that the
/// estimate itself stays a pure function of files and configuration.
#[derive(Clone, Debug)]
pub struct Environment {
    pub ram_capacity_bytes: Option<u64>,
    pub vram_capacity_bytes: Option<u64>,
    pub accelerator: Accelerator,
    /// A GPU the runtime would use is integrated and shares system memory.
    pub shared_memory: bool,
}

impl Environment {
    pub fn detect(cfg: &AppConfig, runtime_devices: &[String]) -> Self {
        let ram_capacity_bytes = crate::hardware::memory::system_memory_bytes();
        let gpus = (cfg.active_backend != "cpu")
            .then(hardware::detect_gpu_devices)
            .unwrap_or_default();
        let mut env = Self::from_gpus(cfg, ram_capacity_bytes, &gpus);
        // A possible integrated adapter in the machine is not proof that the
        // selected runtime device shares RAM. Only resolved selection may use
        // RAM as GPU capacity.
        env.shared_memory = false;
        if let Some(capacity) = capacity::gpu_capacity(cfg, &gpus, runtime_devices) {
            env.vram_capacity_bytes = Some(capacity.dedicated_bytes);
            env.shared_memory = capacity.shared;
            env.accelerator = Accelerator::Gpu {
                devices: capacity.devices,
            };
        }
        env
    }

    fn from_gpus(
        cfg: &AppConfig,
        ram_capacity_bytes: Option<u64>,
        gpus: &[hardware::GpuDevice],
    ) -> Self {
        let device_count = |count: usize| {
            if cfg.gpu.split_mode == SplitMode::Single {
                1
            } else {
                count.max(1)
            }
        };
        let selected = device_count(cfg.gpu.gpu_ids.len());
        let vendor = match cfg.active_backend.trim().to_ascii_lowercase().as_str() {
            "cpu" => {
                return Self {
                    ram_capacity_bytes,
                    vram_capacity_bytes: Some(0),
                    accelerator: Accelerator::Cpu,
                    shared_memory: false,
                }
            }
            "cuda" => Some(GpuVendor::Nvidia),
            "rocm" => Some(GpuVendor::Amd),
            "sycl" | "openvino" => Some(GpuVendor::Intel),
            "vulkan" => None,
            _ => {
                return Self {
                    ram_capacity_bytes,
                    vram_capacity_bytes: None,
                    accelerator: Accelerator::Unknown { devices: selected },
                    shared_memory: false,
                }
            }
        };
        let eligible: Vec<_> = gpus
            .iter()
            .filter(|gpu| gpu.vendor != GpuVendor::Unknown)
            .filter(|gpu| vendor.is_none_or(|vendor| gpu.vendor == vendor))
            .collect();
        // The settings editor stores identifiers from the runtime's device list,
        // which are not hardware PCI identifiers. No runtime needs to be spawned
        // again for each edit to honour that declared GPU selection.
        let scope = format!("runtime:{}:", cfg.active_backend);
        let runtime_selection = !cfg.gpu.gpu_ids.is_empty()
            && cfg
                .gpu
                .gpu_ids
                .iter()
                .all(|id| id.strip_prefix(&scope).is_some_and(|id| !id.is_empty()));
        if runtime_selection {
            return Self {
                ram_capacity_bytes,
                vram_capacity_bytes: None,
                accelerator: Accelerator::Gpu { devices: selected },
                shared_memory: eligible.is_empty() || eligible.iter().any(|gpu| gpu.integrated),
            };
        }
        let gpus: Vec<_> = eligible
            .into_iter()
            .filter(|gpu| cfg.gpu.gpu_ids.is_empty() || cfg.gpu.gpu_ids.contains(&gpu.stable_id))
            .collect();
        Self {
            ram_capacity_bytes,
            vram_capacity_bytes: None,
            accelerator: if gpus.is_empty() {
                Accelerator::Unknown { devices: selected }
            } else {
                Accelerator::Gpu {
                    devices: device_count(gpus.len()),
                }
            },
            shared_memory: gpus.iter().any(|gpu| gpu.integrated),
        }
    }
}

/// A model file and its shards, as found on disk.
struct FoundModel {
    facts: Arc<ModelFacts>,
    /// Tensor bytes over every shard; `None` when one of them is unreadable.
    tensors: Option<TensorBytes>,
}

enum Loaded {
    Ready(FoundModel),
    Missing,
    /// No architecture could be read; whatever the header did state is kept
    /// for a generic estimate.
    Unreadable(FoundModel),
}

/// Unique files counted once towards disk use.
#[derive(Default)]
struct Disk {
    seen: HashSet<PathBuf>,
    model: u64,
    auxiliary: u64,
    complete: bool,
}

impl Disk {
    /// Counts a file once and returns its canonical path, size and
    /// modification time, or `None` when it is not a readable file.
    fn count(
        &mut self,
        path: &Path,
        auxiliary: bool,
    ) -> Option<(PathBuf, u64, Option<SystemTime>)> {
        let found = std::fs::canonicalize(path).ok().and_then(|canonical| {
            let metadata = std::fs::metadata(&canonical).ok()?;
            metadata
                .is_file()
                .then(|| (canonical, metadata.len(), metadata.modified().ok()))
        });
        let Some((canonical, len, modified)) = found else {
            self.complete = false;
            return None;
        };
        if self.seen.insert(canonical.clone()) {
            let bucket = if auxiliary {
                &mut self.auxiliary
            } else {
                &mut self.model
            };
            *bucket = bucket.saturating_add(len);
        }
        Some((canonical, len, modified))
    }
}

/// Every file of a model: all shards when the name follows llama.cpp's
/// `-00001-of-00003.gguf` convention (`llama_split_path`), otherwise the file
/// itself. Headers live in the first shard.
fn model_files(path: &Path) -> Option<Vec<PathBuf>> {
    let name = path.file_name().and_then(|name| name.to_str());
    let Some(parts) = name.and_then(crate::model_names::parse_gguf_shard) else {
        return Some(vec![path.to_path_buf()]);
    };
    if parts.total > MAX_SHARDS {
        return None;
    }
    let parent = path.parent().unwrap_or(Path::new(""));
    Some(
        (1..=parts.total)
            .map(|index| parent.join(parts.format_part(index)))
            .collect(),
    )
}

struct CachedFacts {
    len: u64,
    modified: Option<SystemTime>,
    facts: Result<Arc<ModelFacts>, String>,
}

#[derive(Default)]
struct FactsCache {
    entries: HashMap<PathBuf, CachedFacts>,
    order: VecDeque<PathBuf>,
}

/// Header facts by canonical path. An entry is reused only while the file
/// keeps its size and modification time, so a replaced model is read again.
static FACTS: LazyLock<Mutex<FactsCache>> = LazyLock::new(|| Mutex::new(FactsCache::default()));

fn touch_facts(cache: &mut FactsCache, canonical: &Path) {
    if cache.order.back().is_some_and(|path| path == canonical) {
        return;
    }
    if let Some(position) = cache.order.iter().position(|path| path == canonical) {
        let path = cache
            .order
            .remove(position)
            .expect("cache order position exists");
        cache.order.push_back(path);
    } else {
        cache.order.push_back(canonical.to_path_buf());
    }
}

impl FactsCache {
    fn hit(
        &mut self,
        canonical: &Path,
        len: u64,
        modified: Option<SystemTime>,
    ) -> Option<Result<Arc<ModelFacts>, String>> {
        let hit = self.entries.get(canonical).and_then(|entry| {
            (entry.len == len && entry.modified == modified).then(|| entry.facts.clone())
        });
        if hit.is_some() {
            touch_facts(self, canonical);
        }
        hit
    }

    fn insert(
        &mut self,
        canonical: &Path,
        len: u64,
        modified: Option<SystemTime>,
        facts: Result<Arc<ModelFacts>, String>,
    ) {
        if self.entries.len() >= MAX_CACHED_FACTS && !self.entries.contains_key(canonical) {
            if let Some(oldest) = self.order.pop_front() {
                self.entries.remove(&oldest);
            }
        }
        self.entries.insert(
            canonical.to_path_buf(),
            CachedFacts {
                len,
                modified,
                facts,
            },
        );
        touch_facts(self, canonical);
    }
}

fn cached_facts_in(
    cache: &Mutex<FactsCache>,
    canonical: &Path,
    len: u64,
    modified: Option<SystemTime>,
) -> Result<Arc<ModelFacts>, String> {
    if let Ok(mut cache) = cache.lock() {
        let hit = cache.hit(canonical, len, modified);
        if let Some(facts) = hit {
            return facts;
        }
    }
    let facts = gguf::read_model_facts(canonical).map(Arc::new);
    if let Ok(mut cache) = cache.lock() {
        cache.insert(canonical, len, modified, facts.clone());
    }
    facts
}

fn cached_facts(
    canonical: &Path,
    len: u64,
    modified: Option<SystemTime>,
) -> Result<Arc<ModelFacts>, String> {
    cached_facts_in(&FACTS, canonical, len, modified)
}

fn load_model(path: &str, disk: &mut Disk, auxiliary: bool) -> Loaded {
    let Some(files) = model_files(Path::new(path.trim())) else {
        disk.complete = false;
        return Loaded::Missing;
    };
    let shards = files.len() as u64;
    let mut first = None;
    let mut tensors = Some(TensorBytes::default());
    let mut missing = false;
    for file in files {
        let Some((canonical, len, modified)) = disk.count(&file, auxiliary) else {
            missing = true;
            continue;
        };
        match cached_facts(&canonical, len, modified) {
            Ok(facts) => {
                match (&mut tensors, &facts.tensors) {
                    (Some(total), Some(shard)) => total.absorb(shard),
                    _ => tensors = None,
                }
                first.get_or_insert(facts);
            }
            Err(_) => {
                tensors = None;
                first.get_or_insert_with(|| Arc::new(ModelFacts::default()));
            }
        }
    }
    // A header naming more parts than the file names reach cannot be loaded
    // either; llama.cpp finds the other parts by the same naming convention.
    if first
        .as_ref()
        .and_then(|facts| facts.split_count)
        .is_some_and(|count| count > 1 && count != shards)
    {
        disk.complete = false;
        missing = true;
    }
    match first {
        _ if missing => Loaded::Missing,
        Some(facts) if facts.architecture.is_some() => Loaded::Ready(FoundModel { facts, tensors }),
        facts => Loaded::Unreadable(FoundModel {
            facts: facts.unwrap_or_default(),
            tensors,
        }),
    }
}

/// `llm_arch_is_recurrent` and `llm_arch_is_hybrid` in `src/llama-arch.cpp`,
/// plus architectures with their own cache types (`llama_model::create_memory`
/// in `src/llama-model.cpp`), KV sharing between layers, encoder-decoder or
/// non-causal models, and the projector placeholder.
const UNSUPPORTED_ARCHITECTURES: &[&str] = &[
    "mamba",
    "mamba2",
    "rwkv6",
    "rwkv6qwen2",
    "rwkv7",
    "arwkv7",
    "jamba",
    "falcon-h1",
    "plamo2",
    "granitehybrid",
    "lfm2",
    "lfm2moe",
    "nemotron_h",
    "nemotron_h_moe",
    "kimi-linear",
    "bailingmoe3",
    "kimi-k3",
    "deepseek4",
    "minimax-01",
    "minimax-m3",
    "glm-dsa",
    "deepseek32",
    "hy_v4",
    "dots3note",
    "dflash",
    "gemma3n",
    "gemma4",
    "gemma4-assistant",
    "t5",
    "t5encoder",
    "bert",
    "jina-bert-v2",
    "jina-bert-v3",
    "nomic-bert",
    "nomic-bert-moe",
    "neo-bert",
    "eurobert",
    "wavtokenizer-dec",
    "modern-bert",
    "gemma-embedding",
    "dream",
    "llada",
    "llada-moe",
    "rnd1",
    "clip",
];

/// How a runtime counts `n_gpu_layers`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Offload {
    /// The output layer first, then repeating layers (llama.cpp #18148).
    OutputFirst,
    /// Repeating layers first, the output layer once all of them are offloaded.
    #[cfg(test)]
    RepeatingFirst,
}

/// CPU overrides for offloaded layers.
#[derive(Clone, Copy, Default)]
struct Overrides {
    cpu_moe: bool,
    n_cpu_moe: u64,
    n_cpu_ffn: u64,
}

#[derive(Debug, Default)]
struct Placement {
    cpu: u64,
    gpu: u64,
    layer_gpu: Vec<bool>,
    output_gpu: bool,
    /// Weight bytes of the heaviest layer left on the CPU; with op offload a
    /// GPU may copy it in to process a large batch.
    largest_cpu_layer: u64,
}

fn place(
    tensors: &TensorBytes,
    n_layer: usize,
    gpu: bool,
    ngl: u64,
    offload: Offload,
    overrides: Overrides,
    duplicate_tied_output: bool,
) -> Placement {
    let layers = n_layer as u64;
    let (first_gpu_layer, output_gpu) = match (gpu, offload) {
        (false, _) => (layers, false),
        (true, Offload::OutputFirst) => {
            let offloaded = ngl.min(layers + 1);
            (layers + 1 - offloaded, offloaded > 0)
        }
        #[cfg(test)]
        (true, Offload::RepeatingFirst) => (layers.saturating_sub(ngl), ngl > layers),
    };
    let mut placement = Placement {
        cpu: tensors.input.saturating_add(tensors.token_embd),
        output_gpu,
        layer_gpu: (0..layers).map(|il| il >= first_gpu_layer).collect(),
        ..Placement::default()
    };
    let mut output = tensors.output;
    if duplicate_tied_output && !tensors.has_output_weight && output_gpu {
        output = output.saturating_add(tensors.token_embd);
    }
    if output_gpu {
        placement.gpu = output;
    } else {
        placement.cpu = placement.cpu.saturating_add(output);
    }
    for (il, bytes) in tensors.layers.iter().enumerate() {
        let on_gpu = placement.layer_gpu.get(il).copied().unwrap_or(false);
        let (gpu_bytes, cpu_bytes) =
            if on_gpu {
                let il = il as u64;
                let experts_cpu = overrides.cpu_moe || il < overrides.n_cpu_moe;
                let dense_cpu = il < overrides.n_cpu_ffn;
                let cpu = if experts_cpu { bytes.experts } else { 0 }
                    .saturating_add(if dense_cpu { bytes.dense_ffn } else { 0 });
                (bytes.total().saturating_sub(cpu), cpu)
            } else {
                (0, bytes.total())
            };
        placement.gpu = placement.gpu.saturating_add(gpu_bytes);
        placement.cpu = placement.cpu.saturating_add(cpu_bytes);
        placement.largest_cpu_layer = placement.largest_cpu_layer.max(cpu_bytes);
    }
    placement
}

/// One combination of the choices a launch leaves open.
#[derive(Clone, Copy, Debug)]
struct Scenario {
    gpu: bool,
    offload: Offload,
    flash_attn: bool,
    n_seq: u64,
    unified: bool,
    n_ctx: u64,
}

/// Cells per stream and number of streams (`llama_context` and
/// `llama_kv_cache` constructors).
fn kv_cells(n_ctx: u64, n_seq: u64, unified: bool) -> (u64, u64) {
    let n_ctx = pad256(n_ctx);
    if unified || n_seq <= 1 {
        (n_ctx, 1)
    } else {
        (pad256(n_ctx / n_seq).max(256), n_seq)
    }
}

/// Cache cells over every stream for full-attention and sliding-window layers.
#[derive(Clone, Copy, Debug)]
struct Cells {
    full: u64,
    swa: u64,
}

/// `llama_kv_cache_iswa`: a sliding-window cache keeps
/// `pad256(n_swa * (unified ? n_seq : 1) + n_ubatch)` cells per stream, never
/// more than the full cache, unless `--swa-full` keeps the whole context.
fn cache_cells(shape: &Shape, scenario: &Scenario, launch: &Launch) -> (u64, Cells) {
    let (per_stream, streams) = kv_cells(scenario.n_ctx, scenario.n_seq, scenario.unified);
    let swa_per_stream = if shape.n_swa == 0 || launch.args.swa_full {
        per_stream
    } else {
        let sequences = if scenario.unified { scenario.n_seq } else { 1 };
        per_stream.min(pad256(
            shape
                .n_swa
                .saturating_mul(sequences)
                .saturating_add(launch.ubatch),
        ))
    };
    (
        per_stream,
        Cells {
            full: per_stream.saturating_mul(streams),
            swa: swa_per_stream.saturating_mul(streams),
        },
    )
}

/// KV bytes of layers `from..to` as (CPU, GPU).
#[allow(clippy::too_many_arguments)]
fn kv_bytes(
    shape: &Shape,
    layers: std::ops::Range<usize>,
    cells: Cells,
    type_k: KvType,
    type_v: KvType,
    flash_attn: bool,
    placement: &Placement,
    offload: bool,
) -> (u64, u64) {
    let widest_v = shape.v_dims.iter().copied().max().unwrap_or(0);
    let (mut cpu, mut gpu) = (0u64, 0u64);
    for il in layers {
        if shape.recurrent_bytes[il] > 0 {
            continue;
        }
        let v_dim = if flash_attn {
            shape.v_dims[il]
        } else {
            widest_v
        };
        let cells = if shape.swa_layers[il] {
            cells.swa
        } else {
            cells.full
        };
        let bytes = type_k
            .row_bytes(shape.k_dims[il])
            .saturating_add(type_v.row_bytes(v_dim))
            .saturating_add(type_k.row_bytes(shape.indexer_dim))
            .saturating_mul(cells);
        if offload && placement.layer_gpu.get(il).copied().unwrap_or(false) {
            gpu = gpu.saturating_add(bytes);
        } else {
            cpu = cpu.saturating_add(bytes);
        }
    }
    (cpu, gpu)
}

/// Heuristic peak of one device's compute buffer for a physical batch:
/// residual activations, the widest of the FFN and attention intermediates,
/// and the logits when the device holds the output layer. Attention without
/// flash attention materialises the `n_kv x n_ubatch x n_head` score matrix
/// once or, around the softmax, twice; flash attention only needs quantized
/// caches converted to f16 on some backends.
#[allow(clippy::too_many_arguments)]
fn compute_buffer(
    shape: &Shape,
    ubatch: u64,
    n_seq: u64,
    kv_per_stream: u64,
    flash_attn: bool,
    quantized: bool,
    layers: bool,
    output: bool,
) -> ResourceRange {
    let f32s = |count: u64| count.saturating_mul(4);
    let act = f32s(
        ubatch
            .saturating_mul(shape.activation_width)
            .saturating_mul(4),
    );
    let ffn = f32s(ubatch.saturating_mul(shape.n_ff).saturating_mul(3));
    let attention = if flash_attn {
        let min = f32s(
            ubatch
                .saturating_mul(shape.n_head)
                .saturating_mul(shape.head_v)
                .saturating_mul(2),
        );
        let conversion = if quantized {
            let widest = |dims: &[u64]| dims.iter().copied().max().unwrap_or(0);
            kv_per_stream
                .saturating_mul(widest(&shape.k_dims).saturating_add(widest(&shape.v_dims)))
                .saturating_mul(2)
        } else {
            0
        };
        ResourceRange::new(min, min.saturating_add(conversion))
    } else {
        let scores = f32s(
            kv_per_stream
                .saturating_mul(ubatch)
                .saturating_mul(shape.n_head),
        );
        ResourceRange::new(scores, scores.saturating_mul(2))
    };
    // Chunked delta-net prefill retains intermediate recurrent states in
    // addition to its persistent state. Bound backend/chunking differences.
    let recurrent = shape
        .recurrent_bytes
        .iter()
        .copied()
        .max()
        .unwrap_or(0)
        .saturating_mul(ubatch.div_ceil(64).saturating_add(n_seq))
        .saturating_mul(2);
    let layer = ResourceRange::new(
        act.saturating_add(ffn.max(attention.min_bytes)),
        act.saturating_add(ffn.max(attention.max_bytes).max(recurrent)),
    );
    // Current servers reserve logits for one output per slot, earlier ones
    // for every token of the physical batch.
    let logits = ResourceRange::new(
        f32s(
            shape
                .n_vocab
                .unwrap_or(VOCAB_BOUNDS.0)
                .saturating_mul(n_seq.min(ubatch)),
        ),
        f32s(
            shape
                .n_vocab
                .unwrap_or(VOCAB_BOUNDS.1)
                .saturating_mul(ubatch),
        ),
    );
    let out = ResourceRange::exact(act).add(logits);
    let mut peak = ResourceRange::default();
    if layers {
        peak = layer;
    }
    if output {
        peak = ResourceRange::new(
            peak.min_bytes.max(out.min_bytes),
            peak.max_bytes.max(out.max_bytes),
        );
    }
    peak
}

/// llama-graph.cpp::build_attn_inp_kq_mask reserves [KV cells per stream,
/// tokens / streams, 1, streams]. Flash attention still needs this input;
/// only its element type changes (f16 instead of f32). It is shared across
/// attention layers, not multiplied by layer/head count or cache precision.
fn attention_mask_bytes(kv_per_stream: u64, tokens: u64, flash_attn: bool) -> u64 {
    kv_per_stream
        .saturating_mul(tokens)
        .saturating_mul(if flash_attn { 2 } else { 4 })
}

/// One model with its context: the main model or a draft model.
struct ContextPlan<'a> {
    shape: &'a Shape,
    ngl: u64,
    on_gpu: bool,
    overrides: Overrides,
    type_k: Option<KvType>,
    type_v: Option<KvType>,
    /// Extra rollback rows reserved by speculative decoding.
    recurrent_copies: Option<u64>,
}

/// Memory of one model and its context in one scenario, as (RAM, VRAM, KV).
fn context_memory(
    plan: &ContextPlan,
    scenario: &Scenario,
    launch: &Launch,
    gpu_devices: u64,
) -> (ResourceRange, ResourceRange, u64, Placement, u64) {
    let gpu = scenario.gpu && plan.on_gpu;
    let placement = place(
        &plan.shape.tensors,
        plan.shape.n_layer,
        gpu,
        plan.ngl,
        scenario.offload,
        plan.overrides,
        true,
    );
    // A verified runtime default arrives resolved from the editor. Otherwise
    // use llama.cpp's f16 baseline and identify the assumption in the notes.
    let pick = |known: Option<KvType>| known.unwrap_or(KvType::F16);
    let (type_k, type_v) = (pick(plan.type_k), pick(plan.type_v));
    let (per_stream, cells) = cache_cells(plan.shape, scenario, launch);
    let (kv_cpu, kv_gpu) = kv_bytes(
        plan.shape,
        0..plan.shape.kv_layers,
        cells,
        type_k,
        type_v,
        scenario.flash_attn,
        &placement,
        launch.args.kv_offload,
    );
    let (mut state_cpu, mut state_gpu) = (0u64, 0u64);
    for (il, bytes) in plan
        .shape
        .recurrent_bytes
        .iter()
        .take(plan.shape.kv_layers)
        .enumerate()
    {
        let copies = plan.recurrent_copies.unwrap_or(4);
        let bytes = bytes.saturating_mul(scenario.n_seq).saturating_mul(copies);
        if launch.args.kv_offload && placement.layer_gpu[il] {
            state_gpu = state_gpu.saturating_add(bytes);
        } else {
            state_cpu = state_cpu.saturating_add(bytes);
        }
    }
    let quantized = type_k.quantized() || type_v.quantized();
    let any_gpu_layer = placement.layer_gpu.iter().any(|on| *on);
    let any_cpu_layer =
        placement.layer_gpu.iter().any(|on| !*on) || placement.largest_cpu_layer > 0;
    // llama-context.cpp enables pipelining only for full layer offload without
    // tensor overrides. ggml-backend.cpp keeps GGML_SCHED_MAX_COPIES (4) input
    // tensors on both the originating host and each receiving GPU. Backends
    // may disable pipelining when allocation or async/event support is absent.
    let input_copies = if gpu
        && launch.pipeline_backend
        && gpu_devices > 1
        && plan.ngl > plan.shape.n_layer as u64
        && launch.args.kv_offload
        && !plan.overrides.cpu_moe
        && plan.overrides.n_cpu_moe == 0
        && plan.overrides.n_cpu_ffn == 0
    {
        4
    } else {
        1
    };
    let attention_layers = (0..plan.shape.kv_layers)
        .filter(|&il| plan.shape.k_dims[il] > 0 && plan.shape.recurrent_bytes[il] == 0)
        .collect::<Vec<_>>();
    let mask = if attention_layers.is_empty() {
        0
    } else {
        attention_mask_bytes(
            per_stream,
            launch.ubatch.min(scenario.n_ctx),
            scenario.flash_attn,
        )
        .saturating_mul(input_copies)
    };
    let mask_devices = if launch.args.kv_offload {
        gpu_devices.min(
            attention_layers
                .iter()
                .filter(|&&il| placement.layer_gpu[il])
                .count() as u64,
        )
    } else {
        0
    };
    let buffer = |layers, output| {
        compute_buffer(
            plan.shape,
            launch.ubatch,
            scenario.n_seq,
            per_stream,
            scenario.flash_attn,
            quantized,
            layers,
            output,
        )
    };
    // The CPU always embeds the batch and stages its outputs.
    let staging = launch
        .ubatch
        .saturating_mul(plan.shape.n_embd)
        .saturating_mul(4);
    let cpu_compute = buffer(any_cpu_layer, !placement.output_gpu)
        .add(ResourceRange::exact(staging.saturating_add(mask)));
    let mut ram = ResourceRange::exact(
        placement
            .cpu
            .saturating_add(kv_cpu)
            .saturating_add(state_cpu),
    )
    .add(cpu_compute);
    let mut vram = ResourceRange::default();
    if gpu {
        let device = buffer(any_gpu_layer, placement.output_gpu);
        // Every device holding layers has its own buffer.
        let mut gpu_compute = ResourceRange::new(
            device.min_bytes,
            device.max_bytes.saturating_mul(gpu_devices),
        )
        .add(ResourceRange::exact(mask.saturating_mul(mask_devices)));
        if launch.args.op_offload && placement.largest_cpu_layer > 0 {
            gpu_compute.max_bytes = gpu_compute
                .max_bytes
                .saturating_add(placement.largest_cpu_layer);
        }
        vram = ResourceRange::exact(
            placement
                .gpu
                .saturating_add(kv_gpu)
                .saturating_add(state_gpu),
        )
        .add(gpu_compute);
    }
    // Host copy of the outputs (`llama_context::output_reserve`).
    let host_outputs = ResourceRange::new(
        plan.shape
            .n_vocab
            .unwrap_or(VOCAB_BOUNDS.0)
            .saturating_mul(scenario.n_seq)
            .saturating_mul(4),
        plan.shape
            .n_vocab
            .unwrap_or(VOCAB_BOUNDS.1)
            .saturating_mul(launch.ubatch)
            .saturating_mul(4),
    );
    ram = ram.add(host_outputs);
    (
        ram,
        vram,
        kv_cpu.saturating_add(kv_gpu),
        placement,
        kv_cpu.saturating_add(state_cpu),
    )
}

/// One current-runtime placement. Unknown defaults use documented baselines,
/// never a fictional CPU-only branch or all-experts-on-CPU lower bound.
/// The flag is set when the trained context was requested but the header does
/// not state it, and a generic context stands in.
fn scenario(launch: &Launch, main: &Shape, accelerator: Accelerator) -> (Scenario, bool) {
    let n_seq = launch.parallel.unwrap_or(AUTO_SLOTS);
    let trained = (launch.ctx == 0).then_some(main.n_ctx_train);
    let n_ctx = match trained {
        None => launch.ctx,
        Some(trained) => trained.unwrap_or(GENERIC_CTX).saturating_mul(n_seq),
    };
    (
        Scenario {
            gpu: !matches!(accelerator, Accelerator::Cpu),
            offload: Offload::OutputFirst,
            flash_attn: launch.flash_attn.unwrap_or(true),
            n_seq,
            unified: launch.args.kv_unified.unwrap_or(launch.parallel.is_none()),
            n_ctx,
        },
        trained.is_some_and(|trained| trained.is_none()),
    )
}

/// Parses `--spec-draft-ngl`: `auto` and `all` offload every layer
/// (`llama_model::n_gpu_layers` treats a negative count as all of them).
fn draft_layers(cfg: &AppConfig) -> u64 {
    if cfg.active_backend == "cpu" {
        return 0;
    }
    if tuning_defaults::inherited(cfg, "spec_draft_ngl") {
        return u64::MAX;
    }
    cfg.spec_draft_ngl.trim().parse::<u64>().unwrap_or(u64::MAX)
}

/// Python providers (vLLM, MLX; either can also load a single GGUF) manage
/// their own placement and caches. Without llama.cpp's formulas the weights
/// are their stored size, on the selected accelerator, plus the fixed runtime
/// allowances; caches the engine sizes for itself are not counted.
fn provider_memory(cfg: &AppConfig, env: &Environment) -> MemoryEstimate {
    let path = Path::new(&cfg.active_model);
    let artifact = crate::providers::execution::inspect(path)
        .unwrap_or_else(|_| crate::providers::artifacts::inspect_snapshot(path));
    let weights = artifact.size_bytes;
    let mut notes = vec![
        EstimateNote::UnsupportedArchitecture,
        EstimateNote::Automatic,
    ];
    if !artifact.ready_files() {
        notes.push(EstimateNote::MissingFiles);
    }
    let gpu = !matches!(env.accelerator, Accelerator::Cpu);
    let (ram, vram, cpu_offload) = if weights == 0 {
        (None, None, None)
    } else if gpu {
        (
            Some(RAM_BASE.add(GPU_HOST_RUNTIME)),
            Some(ResourceRange::exact(weights).add(GPU_DEVICE_RUNTIME)),
            Some(0),
        )
    } else {
        (
            Some(RAM_BASE.add(ResourceRange::exact(weights))),
            Some(ResourceRange::default()),
            Some(weights),
        )
    };
    MemoryEstimate {
        accuracy: ram.map(|_| Accuracy::Rough),
        ram,
        vram,
        disk_bytes: weights,
        disk_complete: artifact.ready_files(),
        model_bytes: weights,
        auxiliary_bytes: 0,
        kv_bytes: None,
        ram_capacity_bytes: env.ram_capacity_bytes,
        notes,
        cpu_offload_bytes: cpu_offload,
        lazy_offload_bytes: 0,
    }
}

pub fn estimate(cfg: &AppConfig, env: &Environment) -> ResourceEstimate {
    let memory = if crate::providers::provider_of(cfg) == crate::providers::ProviderId::Llama {
        estimate_memory(cfg, env)
    } else {
        provider_memory(cfg, env)
    };
    let mut notes: BTreeSet<_> = memory.notes.iter().copied().collect();
    let required_vram_bytes = memory.vram.map(ResourceRange::planned);
    let host_memory_bytes = memory
        .ram
        .zip(memory.cpu_offload_bytes)
        .map(|(ram, offload)| ram.planned().saturating_sub(offload));
    let mut vram_bytes = required_vram_bytes;
    let mut ram_offload_bytes = memory.cpu_offload_bytes;
    let mut ssd_offload_bytes = None;
    if let (Some(required), Some(cpu), Some(host)) = (
        required_vram_bytes,
        memory.cpu_offload_bytes,
        host_memory_bytes,
    ) {
        let gpu_budget = if matches!(env.accelerator, Accelerator::Cpu) {
            Some(0)
        } else if env.shared_memory {
            // Unified memory has one physical pool. Reserve fixed host memory
            // before putting the remaining working set on that shared device.
            env.ram_capacity_bytes.map(|ram| {
                ram.saturating_sub(host)
                    .saturating_add(env.vram_capacity_bytes.unwrap_or(0))
            })
        } else {
            env.vram_capacity_bytes
        };
        let on_gpu = gpu_budget.map_or(required, |budget| required.min(budget));
        let overflow = required.saturating_sub(on_gpu);
        let offload = cpu.saturating_add(overflow);
        vram_bytes = Some(on_gpu);
        if overflow > 0 {
            notes.insert(EstimateNote::PlacementAdjustment);
        }
        if gpu_budget.is_none() && required > 0 {
            notes.insert(EstimateNote::CapacityUnknown);
        }
        let shared_gpu = if env.shared_memory {
            on_gpu.saturating_sub(env.vram_capacity_bytes.unwrap_or(0))
        } else {
            0
        };
        let ram_budget = env
            .ram_capacity_bytes
            .map(|ram| ram.saturating_sub(host).saturating_sub(shared_gpu));
        if offload == 0 {
            ram_offload_bytes = Some(0);
            ssd_offload_bytes = Some(memory.lazy_offload_bytes);
        } else if let Some(budget) = ram_budget {
            let in_ram = offload.min(budget);
            let on_disk = offload.saturating_sub(in_ram);
            ram_offload_bytes = Some(in_ram);
            ssd_offload_bytes = Some(on_disk.saturating_add(memory.lazy_offload_bytes));
            if on_disk > 0 {
                notes.insert(EstimateNote::DiskOffload);
            }
        } else {
            // Without a RAM budget nothing is known to spill to disk: show the
            // whole offload as RAM and say the split is uncertain.
            ram_offload_bytes = Some(offload);
            ssd_offload_bytes = Some(memory.lazy_offload_bytes);
            notes.insert(EstimateNote::CapacityUnknown);
        }
    }
    ResourceEstimate {
        vram_bytes,
        ram_offload_bytes,
        ssd_offload_bytes,
        required_vram_bytes,
        host_memory_bytes,
        vram_capacity_bytes: if env.shared_memory {
            env.ram_capacity_bytes
                .map(|ram| ram.saturating_add(env.vram_capacity_bytes.unwrap_or(0)))
        } else {
            env.vram_capacity_bytes
        },
        ram_capacity_bytes: env.ram_capacity_bytes,
        disk_bytes: memory.disk_bytes,
        disk_complete: memory.disk_complete,
        model_bytes: memory.model_bytes,
        auxiliary_bytes: memory.auxiliary_bytes,
        kv_bytes: memory.kv_bytes,
        accuracy: memory.accuracy,
        notes: notes.into_iter().collect(),
    }
}

fn estimate_memory(cfg: &AppConfig, env: &Environment) -> MemoryEstimate {
    let mut notes = BTreeSet::new();
    let mut disk = Disk {
        complete: true,
        ..Disk::default()
    };
    let launch = launch_settings(cfg);
    let mut accuracy = Accuracy::Standard;
    let lower = |accuracy: &mut Accuracy, to: Accuracy| *accuracy = (*accuracy).max(to);

    // Only a main model that is not on disk leaves no figures: everything
    // else the formulas cannot follow lowers the accuracy instead.
    let main = if cfg.active_model.trim().is_empty() {
        disk.complete = false;
        None
    } else {
        let before = disk.model;
        match load_model(&cfg.active_model, &mut disk, false) {
            Loaded::Ready(model) => Some(match shape(&model) {
                Ok(shape) => {
                    if shape.accuracy > Accuracy::Standard {
                        notes.insert(EstimateNote::UnsupportedArchitecture);
                    }
                    lower(&mut accuracy, shape.accuracy);
                    shape
                }
                Err(note) => {
                    notes.insert(note);
                    lower(&mut accuracy, Accuracy::Rough);
                    generic_shape(&model, disk.model.saturating_sub(before))
                }
            }),
            Loaded::Missing => None,
            Loaded::Unreadable(model) => {
                notes.insert(EstimateNote::MissingMetadata);
                lower(&mut accuracy, Accuracy::Rough);
                Some(generic_shape(&model, disk.model.saturating_sub(before)))
            }
        }
    };

    // Projector: its weights go where `--mmproj-offload` sends them.
    let mut projector = None;
    if !cfg.mmproj.trim().is_empty() {
        notes.insert(EstimateNote::Auxiliary);
        if let Some(files) = model_files(Path::new(cfg.mmproj.trim())) {
            let shards = files.len() as u64;
            let mut bytes = 0u64;
            for path in files {
                if let Some((canonical, len, modified)) = disk.count(&path, true) {
                    bytes = bytes.saturating_add(len);
                    if let Ok(facts) = cached_facts(&canonical, len, modified) {
                        if facts.split_count.is_some_and(|count| count != shards) {
                            disk.complete = false;
                        }
                    }
                }
            }
            projector = Some(bytes);
        } else {
            disk.complete = false;
        }
    }

    // Enabled adapters follow the layers they adapt. One without a readable
    // tensor table keeps its file size, spread over the main model's layers.
    let mut adapters: Vec<Result<TensorBytes, u64>> = Vec::new();
    if cfg
        .lora_adapters
        .iter()
        .filter(|adapter| adapter.enabled)
        .count()
        > MAX_ADAPTERS
    {
        disk.complete = false;
    }
    for adapter in cfg
        .lora_adapters
        .iter()
        .filter(|adapter| adapter.enabled)
        .take(MAX_ADAPTERS)
    {
        notes.insert(EstimateNote::Auxiliary);
        let before = disk.auxiliary;
        match load_model(&adapter.path, &mut disk, true) {
            Loaded::Ready(FoundModel {
                tensors: Some(tensors),
                ..
            }) => adapters.push(Ok(tensors)),
            Loaded::Missing => {}
            _ => {
                notes.insert(EstimateNote::AuxiliaryFallback);
                lower(&mut accuracy, Accuracy::Approximate);
                adapters.push(Err(disk.auxiliary.saturating_sub(before)));
            }
        }
    }

    // A draft model gets its own context of the same size. One whose layout
    // is not modeled uses the generic shape.
    let speculative = tuning_defaults::speculative_enabled(cfg);
    let mut draft = None;
    if speculative && !cfg.spec_draft_model.trim().is_empty() {
        notes.insert(EstimateNote::Auxiliary);
        let before = disk.auxiliary;
        let model = match load_model(&cfg.spec_draft_model, &mut disk, true) {
            Loaded::Ready(model) | Loaded::Unreadable(model) => Some(model),
            Loaded::Missing => None,
        };
        if let Some(model) = model {
            let modeled = model
                .facts
                .architecture
                .as_ref()
                .and_then(|_| shape(&model).ok())
                .filter(|shape| shape.accuracy == Accuracy::Standard);
            draft = Some(modeled.unwrap_or_else(|| {
                notes.insert(EstimateNote::AuxiliaryFallback);
                lower(&mut accuracy, Accuracy::Approximate);
                generic_shape(&model, disk.auxiliary.saturating_sub(before))
            }));
        }
    }
    // Multi-token prediction drafts from the model's own next-token layers.
    let mtp =
        speculative && cfg.spec_type.contains("mtp") && cfg.spec_draft_model.trim().is_empty();

    if !disk.complete {
        notes.insert(EstimateNote::MissingFiles);
        lower(&mut accuracy, Accuracy::Approximate);
    }
    if launch.args.unmodeled
        || launch.args.unknown
        || (!tuning_defaults::inherited(cfg, "cache_type_k") && launch.type_k.is_none())
        || (!tuning_defaults::inherited(cfg, "cache_type_v") && launch.type_v.is_none())
        || matches!(cfg.gpu.split_mode, SplitMode::Row | SplitMode::Tensor)
    {
        // Unfollowed options keep the configured placement and an f16 cache
        // baseline; row/tensor splitting spreads the same bytes over devices.
        notes.insert(EstimateNote::AdvancedOptions);
        lower(&mut accuracy, Accuracy::Approximate);
    }
    if launch.args.runtime_cache {
        notes.insert(EstimateNote::RuntimeCache);
    }
    // build_args always supplies n_gpu_layers (including the app default).
    // Upstream fit.cpp does not redistribute experts once it is explicit.

    let draft_types = (launch.args.draft_type_k, launch.args.draft_type_v);
    let draft_open =
        (draft.is_some() || mtp) && (draft_types.0.is_none() || draft_types.1.is_none());
    let rollback = speculative
        && ["mtp", "eagle", "dflash", "dspark"]
            .iter()
            .any(|kind| cfg.spec_type.contains(kind));
    let recurrent_copies = if !rollback {
        Some(1)
    } else if tuning_defaults::inherited(cfg, "spec_draft_n_max") {
        None
    } else {
        Some(1 + u64::from(cfg.spec_draft_n_max))
    };
    let mut ram: Option<ResourceRange> = None;
    let mut vram: Option<ResourceRange> = None;
    let mut cpu_offload_bytes = None;
    let mut lazy_offload_bytes = 0u64;
    let mut kv_total = None;
    let open = main.as_ref().map(|shape| {
        let (scenario, assumed_ctx) = scenario(&launch, shape, env.accelerator);
        if assumed_ctx {
            notes.insert(EstimateNote::MissingMetadata);
            lower(&mut accuracy, Accuracy::Rough);
        }
        (shape, scenario)
    });
    if let Some((shape, scenario)) = open {
        let gpu_devices = match env.accelerator {
            Accelerator::Gpu { devices } | Accelerator::Unknown { devices } => {
                devices.max(1) as u64
            }
            Accelerator::Cpu => 1,
        };
        let main_plan = ContextPlan {
            shape,
            ngl: launch.ngl,
            on_gpu: true,
            overrides: Overrides {
                cpu_moe: launch.args.cpu_moe,
                n_cpu_moe: launch.n_cpu_moe,
                n_cpu_ffn: launch.args.n_cpu_ffn,
            },
            type_k: launch.type_k,
            type_v: launch.type_v,
            recurrent_copies,
        };
        let draft_plan = draft.as_ref().map(|draft| ContextPlan {
            shape: draft,
            ngl: draft_layers(cfg),
            on_gpu: cfg.active_backend != "cpu" && cfg.spec_draft_device.trim() != "none",
            overrides: Overrides {
                cpu_moe: launch.args.draft_cpu_moe,
                n_cpu_moe: launch.args.draft_n_cpu_moe,
                n_cpu_ffn: 0,
            },
            type_k: draft_types.0,
            type_v: draft_types.1,
            recurrent_copies: Some(1),
        });
        {
            let scenario = &scenario;
            let (mut ram_here, mut vram_here, mut kv, placement, cpu_cache) =
                context_memory(&main_plan, scenario, &launch, gpu_devices);
            let host_embedding = if scenario.gpu {
                shape.tensors.token_embd
            } else {
                0
            };
            let mut offload_here = placement
                .cpu
                .saturating_sub(host_embedding)
                .saturating_add(cpu_cache);
            let lazy = launch.args.lazy_mode.disk_bytes(&shape.tensors);
            lazy_offload_bytes = lazy_offload_bytes.saturating_add(lazy);
            offload_here = offload_here.saturating_sub(lazy);
            ram_here = ResourceRange::new(
                ram_here.min_bytes.saturating_sub(lazy),
                ram_here.max_bytes.saturating_sub(lazy),
            );
            ram_here = ram_here.add(RAM_BASE);
            if scenario.gpu {
                ram_here = ram_here.add(GPU_HOST_RUNTIME);
                vram_here = vram_here.add(ResourceRange::new(
                    GPU_DEVICE_RUNTIME.min_bytes,
                    GPU_DEVICE_RUNTIME.max_bytes.saturating_mul(gpu_devices),
                ));
            }
            if let Some(bytes) = projector {
                let projector = ResourceRange::exact(bytes).add(PROJECTOR_COMPUTE);
                if scenario.gpu && launch.args.mmproj_offload {
                    vram_here = vram_here.add(projector);
                } else {
                    ram_here = ram_here.add(projector);
                    offload_here = offload_here.saturating_add(bytes);
                }
            }
            for adapter in &adapters {
                let sized;
                let tensors = match adapter {
                    Ok(tensors) => tensors,
                    Err(bytes) => {
                        sized = file_tensors(*bytes, shape.n_layer);
                        &sized
                    }
                };
                let adapted = place(
                    tensors,
                    shape.n_layer,
                    scenario.gpu,
                    launch.ngl,
                    scenario.offload,
                    main_plan.overrides,
                    false,
                );
                ram_here = ram_here.add(ResourceRange::exact(adapted.cpu));
                vram_here = vram_here.add(ResourceRange::exact(adapted.gpu));
                offload_here = offload_here.saturating_add(adapted.cpu);
            }
            if let Some(plan) = &draft_plan {
                let (draft_ram, draft_vram, draft_kv, placement, cpu_cache) =
                    context_memory(plan, scenario, &launch, gpu_devices);
                ram_here = ram_here.add(draft_ram);
                vram_here = vram_here.add(draft_vram);
                kv = kv.saturating_add(draft_kv);
                let host_embedding = if scenario.gpu && plan.on_gpu {
                    plan.shape.tensors.token_embd
                } else {
                    0
                };
                offload_here = offload_here
                    .saturating_add(placement.cpu.saturating_sub(host_embedding))
                    .saturating_add(cpu_cache);
                let lazy = launch.args.lazy_mode.disk_bytes(&plan.shape.tensors);
                lazy_offload_bytes = lazy_offload_bytes.saturating_add(lazy);
                offload_here = offload_here.saturating_sub(lazy);
                ram_here = ResourceRange::new(
                    ram_here.min_bytes.saturating_sub(lazy),
                    ram_here.max_bytes.saturating_sub(lazy),
                );
            }
            if mtp && shape.kv_layers < shape.n_layer {
                notes.insert(EstimateNote::Auxiliary);
                let pick = |known: Option<KvType>| known.unwrap_or(KvType::F16);
                let (_, cells) = cache_cells(shape, scenario, &launch);
                let (cpu, gpu) = kv_bytes(
                    shape,
                    shape.kv_layers..shape.n_layer,
                    cells,
                    pick(draft_types.0),
                    pick(draft_types.1),
                    scenario.flash_attn,
                    &placement,
                    launch.args.kv_offload,
                );
                ram_here = ram_here.add(ResourceRange::exact(cpu));
                vram_here = vram_here.add(ResourceRange::exact(gpu));
                kv = kv.saturating_add(cpu).saturating_add(gpu);
                offload_here = offload_here.saturating_add(cpu);
            }
            kv_total = Some(kv);
            ram = Some(ram_here);
            vram = Some(vram_here);
            cpu_offload_bytes = Some(offload_here);
        }
        notes.insert(EstimateNote::Approximate);
        if lazy_offload_bytes > 0 {
            notes.insert(EstimateNote::LazyOffload);
        }
        if env.shared_memory && scenario.gpu {
            notes.insert(EstimateNote::SharedMemory);
        }
        if launch.automatic
            || draft_open
            || recurrent_copies.is_none()
            || launch.flash_attn.is_none()
            || launch.parallel.is_none()
            || launch.ctx == 0
            || matches!(env.accelerator, Accelerator::Unknown { .. })
            || (draft_plan.is_some() && draft_layers(cfg) == u64::MAX)
        {
            notes.insert(EstimateNote::Automatic);
        }
    }
    MemoryEstimate {
        accuracy: ram.map(|_| accuracy),
        ram,
        vram,
        disk_bytes: disk.model.saturating_add(disk.auxiliary),
        disk_complete: disk.complete,
        model_bytes: disk.model,
        auxiliary_bytes: disk.auxiliary,
        kv_bytes: kv_total,
        ram_capacity_bytes: env.ram_capacity_bytes,
        notes: notes.into_iter().collect(),
        cpu_offload_bytes,
        lazy_offload_bytes,
    }
}

#[cfg(test)]
mod tests;
