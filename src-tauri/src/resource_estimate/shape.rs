use super::*;

/// Dimensions used by attention caches and Qwen's gated delta-net state.
#[derive(Debug)]
pub(super) struct Shape {
    /// `block_count`, including any next-token prediction layers.
    pub(super) n_layer: usize,
    /// Layers that own a cache in the main context: the trunk, without the
    /// next-token prediction layers a separate context caches.
    pub(super) kv_layers: usize,
    pub(super) n_embd: u64,
    pub(super) n_vocab: Option<u64>,
    pub(super) n_head: u64,
    pub(super) head_v: u64,
    /// `n_embd_k_gqa(il)` and `n_embd_v_gqa(il)`.
    pub(super) k_dims: Vec<u64>,
    pub(super) v_dims: Vec<u64>,
    /// Layers whose cache holds only the sliding window, and its width.
    pub(super) swa_layers: Vec<bool>,
    pub(super) n_swa: u64,
    /// F32 recurrent state bytes per sequence, indexed by layer; zero on
    /// full-attention layers. Includes optional Qwen4 PLE convolution history.
    pub(super) recurrent_bytes: Vec<u64>,
    pub(super) indexer_dim: u64,
    pub(super) activation_width: u64,
    /// The widest per-token FFN activation, dense or routed.
    pub(super) n_ff: u64,
    pub(super) n_ctx_train: Option<u64>,
    pub(super) tensors: TensorBytes,
    /// `Approximate` when part of the layout is assumed (an unknown sliding
    /// window pattern); `Rough` for [`generic_shape`].
    pub(super) accuracy: Accuracy,
}

/// Sliding-window layers and the window width, as llama.cpp's `load_hparams`
/// sets them: the header's per-layer flags (`get_key_or_arr`), or the fixed
/// period an architecture passes to `set_swa_pattern` (the last layer of each
/// period uses full attention). The flag is `false` when a window is declared
/// without a layout this estimate knows; every layer is then treated as full
/// attention, which overstates the cache instead of understating it.
pub(super) fn swa_layout(facts: &ModelFacts, n_layer: usize) -> (Vec<bool>, u64, bool) {
    let none = || vec![false; n_layer];
    let Some(window) = facts
        .sliding_window
        .filter(|window| (1..=MAX_DIM).contains(window))
    else {
        return (none(), 0, true);
    };
    let period = |n: usize| -> Vec<bool> { (0..n_layer).map(|il| il % n < n - 1).collect() };
    let layers = match &facts.sliding_window_pattern {
        Some(PerLayer::Layers(flags)) if flags.len() >= n_layer => {
            Some(flags[..n_layer].iter().map(|flag| *flag != 0).collect())
        }
        Some(PerLayer::Layers(_)) => None,
        Some(PerLayer::Uniform(flag)) => Some(vec![*flag != 0; n_layer]),
        None => match facts.architecture.as_deref() {
            Some("gemma2" | "gpt-oss") => Some(period(2)),
            Some("cohere2") => Some(period(4)),
            Some("gemma3") => Some(period(6)),
            _ => None,
        },
    };
    match layers {
        Some(layers) => (layers, window, true),
        None => (none(), 0, false),
    }
}

/// The widest per-token FFN activation, dense or routed.
pub(super) fn ffn_width(facts: &ModelFacts, n_embd: u64) -> u64 {
    let dense = facts.feed_forward_length.as_ref().map_or(0, |ff| ff.max());
    let routed = facts
        .expert_feed_forward_length
        .as_ref()
        .map_or(0, |ff| ff.max())
        .saturating_mul(
            facts
                .expert_used_count
                .as_ref()
                .map_or(0, |used| used.max()),
        )
        .saturating_add(facts.expert_shared_feed_forward_length.unwrap_or(0));
    match dense.max(routed).min(MAX_DIM) {
        0 => n_embd.saturating_mul(4),
        width => width,
    }
}

pub(super) fn shape(model: &FoundModel) -> Result<Shape, EstimateNote> {
    let facts = &model.facts;
    let architecture = facts.architecture.as_deref().unwrap_or_default();
    let qwen_hybrid = matches!(
        architecture,
        "qwen3next" | "qwen35" | "qwen35moe" | "qwen4exp"
    );
    if UNSUPPORTED_ARCHITECTURES.contains(&architecture)
        || ((facts.recurrent_state || facts.recurrent_layers.is_some()) && !qwen_hybrid)
        || facts.kv_lora_rank.is_some()
    {
        return Err(EstimateNote::UnsupportedArchitecture);
    }
    let n_layer = facts
        .block_count
        .and_then(|count| usize::try_from(count).ok())
        .filter(|count| (1..=gguf::MAX_MODEL_LAYERS).contains(count))
        .ok_or(EstimateNote::MissingMetadata)?;
    let n_embd = facts
        .embedding_length
        .filter(|value| *value > 0)
        .ok_or(EstimateNote::MissingMetadata)?;
    let nextn = facts.nextn_layers.unwrap_or(0);
    if nextn >= n_layer as u64 {
        return Err(EstimateNote::MissingMetadata);
    }
    let kv_layers = n_layer - nextn as usize;
    let (recurrent_bytes, indexer_dim, activation_width) =
        hybrid_dimensions(facts, n_layer, kv_layers, n_embd, qwen_hybrid)?;
    let heads = facts
        .head_count
        .as_ref()
        .ok_or(EstimateNote::MissingMetadata)?;
    let tensors = model.tensors.clone().ok_or(EstimateNote::MissingMetadata)?;
    // Header dimensions are untrusted sizes, not allocations to honour. An
    // incomplete layer array or implausible shape takes the generic path
    // instead of manufacturing an MHA fallback or overflowing arithmetic.
    if n_embd > MAX_DIM
        || tensors.layers.len() != n_layer
        || tensors.layers.iter().any(|layer| layer.total() == 0)
        || (0..n_layer).any(|il| {
            heads
                .at(il)
                .is_none_or(|n| (n == 0 && recurrent_bytes[il] == 0) || n > MAX_DIM)
        })
        || facts.head_count_kv.as_ref().is_some_and(|kv| {
            (0..n_layer).any(|il| {
                kv.at(il)
                    .is_none_or(|n| (n == 0 && recurrent_bytes[il] == 0) || n > MAX_DIM)
            })
        })
        || tensors
            .vocab
            .or(facts.vocab_size)
            .is_some_and(|n| n == 0 || n > MAX_DIM)
    {
        return Err(EstimateNote::MissingMetadata);
    }
    // `llama_model::load_hparams`: head sizes default to n_embd / n_head().
    let default_head = heads
        .at(0)
        .filter(|heads| *heads > 0)
        .map(|heads| n_embd / heads);
    let head_k = facts
        .key_length
        .or(default_head)
        .ok_or(EstimateNote::MissingMetadata)?;
    let head_v = facts
        .value_length
        .or(default_head)
        .ok_or(EstimateNote::MissingMetadata)?;
    if head_k == 0 || head_v == 0 || head_k > MAX_DIM || head_v > MAX_DIM {
        return Err(EstimateNote::MissingMetadata);
    }
    let kv_heads = |il: usize| {
        facts
            .head_count_kv
            .as_ref()
            .and_then(|kv| kv.at(il))
            .or_else(|| heads.at(il))
            .unwrap_or(0)
    };
    let k_dims = (0..n_layer)
        .map(|il| head_k.saturating_mul(kv_heads(il)))
        .collect();
    let v_dims = (0..n_layer)
        .map(|il| head_v.saturating_mul(kv_heads(il)))
        .collect();
    let (swa_layers, n_swa, swa_known) = swa_layout(facts, n_layer);
    Ok(Shape {
        n_layer,
        kv_layers,
        n_embd,
        n_vocab: tensors.vocab.or(facts.vocab_size),
        n_head: heads.max().max(1),
        head_v,
        k_dims,
        v_dims,
        swa_layers,
        n_swa,
        recurrent_bytes,
        indexer_dim,
        activation_width,
        n_ff: ffn_width(facts, n_embd),
        n_ctx_train: facts.context_length.filter(|value| *value > 0),
        tensors,
        accuracy: if swa_known {
            Accuracy::Standard
        } else {
            Accuracy::Approximate
        },
    })
}

/// A full-attention stand-in for layouts [`shape`] does not model: header
/// values where they are plausible, generic defaults otherwise. Weights keep
/// their measured bytes, or the file size when the tensor table is
/// unreadable, spread evenly over the declared layer count (looped models
/// declare more layers than they store). Every layer with attention heads
/// gets a cache, so other recurrent, shared-KV and looped layouts overstate
/// rather than understate it. MLA layers cache the latent rank plus the
/// rotary dimensions, as llama.cpp's MLA path does.
pub(super) fn generic_shape(model: &FoundModel, file_bytes: u64) -> Shape {
    let facts = &model.facts;
    let plausible = |value: Option<u64>| value.filter(|n| (1..=MAX_DIM).contains(n));
    let measured = model
        .tensors
        .as_ref()
        .map_or(0, |tensors| tensors.layers.len());
    let n_layer = facts
        .block_count
        .and_then(|count| usize::try_from(count).ok())
        .filter(|count| (1..=gguf::MAX_MODEL_LAYERS).contains(count))
        .or((measured > 0).then_some(measured))
        .unwrap_or(GENERIC_LAYERS);
    let tensors = match &model.tensors {
        Some(tensors) if tensors.total() > 0 => spread_layers(tensors, n_layer),
        _ => file_tensors(file_bytes, n_layer),
    };
    let n_embd = plausible(facts.embedding_length).unwrap_or(GENERIC_EMBD);
    let kv_layers = match facts.nextn_layers {
        Some(nextn) if nextn < n_layer as u64 => n_layer - nextn as usize,
        _ => n_layer,
    };
    let qwen_hybrid = matches!(
        facts.architecture.as_deref(),
        Some("qwen3next" | "qwen35" | "qwen35moe" | "qwen4exp")
    );
    let (recurrent_bytes, indexer_dim, activation_width) =
        hybrid_dimensions(facts, n_layer, kv_layers, n_embd, qwen_hybrid)
            .unwrap_or_else(|_| (vec![0; n_layer], 0, n_embd));
    let heads_at = |il: usize| {
        facts
            .head_count
            .as_ref()
            .and_then(|heads| heads.at(il))
            .filter(|n| *n <= MAX_DIM)
    };
    let first_heads = plausible(heads_at(0)).unwrap_or((n_embd / GENERIC_HEAD).max(1));
    let head_k = plausible(facts.key_length).unwrap_or((n_embd / first_heads).max(1));
    let head_v = plausible(facts.value_length).unwrap_or(head_k);
    let kv_heads = |il: usize| {
        facts
            .head_count_kv
            .as_ref()
            .and_then(|kv| kv.at(il))
            .filter(|n| *n <= MAX_DIM)
            .or_else(|| heads_at(il))
            .unwrap_or(first_heads)
    };
    let (k_dims, v_dims): (Vec<u64>, Vec<u64>) = match plausible(facts.kv_lora_rank) {
        Some(rank) => {
            let rope = plausible(facts.rope_dimension_count).unwrap_or(GENERIC_ROPE);
            (0..n_layer)
                .map(|il| {
                    if kv_heads(il) == 0 {
                        (0, 0)
                    } else {
                        (rank.saturating_add(rope), rank)
                    }
                })
                .unzip()
        }
        None => (0..n_layer)
            .map(|il| {
                let n = kv_heads(il);
                (head_k.saturating_mul(n), head_v.saturating_mul(n))
            })
            .unzip(),
    };
    let (swa_layers, n_swa, _) = swa_layout(facts, n_layer);
    let n_head = (0..n_layer)
        .filter_map(|il| plausible(heads_at(il)))
        .max()
        .unwrap_or(first_heads);
    Shape {
        n_layer,
        kv_layers,
        n_embd,
        n_vocab: plausible(tensors.vocab.or(facts.vocab_size)),
        n_head,
        head_v,
        k_dims,
        v_dims,
        swa_layers,
        n_swa,
        recurrent_bytes,
        indexer_dim,
        activation_width,
        n_ff: ffn_width(facts, n_embd),
        n_ctx_train: facts.context_length.filter(|value| *value > 0),
        tensors,
        accuracy: Accuracy::Rough,
    }
}

/// Spreads `bytes` evenly over `n` values, the remainder on the first.
pub(super) fn spread(bytes: u64, n: usize) -> impl Iterator<Item = u64> {
    let n = n.max(1) as u64;
    let (each, rest) = (bytes / n, bytes % n);
    (0..n).map(move |index| if index == 0 { each + rest } else { each })
}

/// The same tensors with their repeating-layer bytes spread over `n_layer`
/// layers, so placement can follow `n_gpu_layers` over the declared count.
pub(super) fn spread_layers(tensors: &TensorBytes, n_layer: usize) -> TensorBytes {
    if tensors.layers.len() == n_layer && tensors.layers.iter().all(|layer| layer.total() > 0) {
        return tensors.clone();
    }
    let sum = |part: fn(&LayerBytes) -> u64| {
        tensors
            .layers
            .iter()
            .fold(0u64, |total, layer| total.saturating_add(part(layer)))
    };
    let experts = spread(sum(|layer| layer.experts), n_layer);
    let dense = spread(sum(|layer| layer.dense_ffn), n_layer);
    let other = spread(sum(|layer| layer.other), n_layer);
    TensorBytes {
        layers: experts
            .zip(dense)
            .zip(other)
            .map(|((experts, dense_ffn), other)| LayerBytes {
                experts,
                dense_ffn,
                other,
            })
            .collect(),
        ..tensors.clone()
    }
}

/// Repeating layers that together hold `bytes`, for files whose tensor table
/// could not be read.
pub(super) fn file_tensors(bytes: u64, n_layer: usize) -> TensorBytes {
    TensorBytes {
        layers: spread(bytes, n_layer)
            .map(|other| LayerBytes {
                other,
                ..LayerBytes::default()
            })
            .collect(),
        ..TensorBytes::default()
    }
}

/// llama-hparams.cpp::n_embd_r/n_embd_s and llama-memory-recurrent.cpp
/// allocate F32 convolution and delta-net state per sequence. Qwen4 also
/// keeps a key-only indexer cache on each full-attention layer.
pub(super) fn hybrid_dimensions(
    facts: &ModelFacts,
    n_layer: usize,
    trunk: usize,
    n_embd: u64,
    hybrid: bool,
) -> Result<(Vec<u64>, u64, u64), EstimateNote> {
    if !hybrid {
        return Ok((vec![0; n_layer], 0, n_embd));
    }
    let dim = |value: Option<u64>| {
        value
            .filter(|n| (1..=1 << 24).contains(n))
            .ok_or(EstimateNote::MissingMetadata)
    };
    let conv = dim(facts.ssm_conv_kernel)?;
    let inner = dim(facts.ssm_inner_size)?;
    let state = dim(facts.ssm_state_size)?;
    let groups = dim(facts.ssm_group_count)?;
    let interval = dim(Some(facts.full_attention_interval.unwrap_or(4)))?;
    let qwen4 = facts.architecture.as_deref() == Some("qwen4exp");
    let hc = if qwen4 {
        dim(facts.hyper_connections)?
    } else {
        1
    };
    let indexer = if qwen4 {
        dim(facts.indexer_key_length)?
    } else {
        0
    };
    let ple = if facts.ple_layers.is_empty() {
        0
    } else {
        dim(facts.ple_conv_kernel)?
            .saturating_sub(1)
            .saturating_mul(dim(facts.ple_ngram_size)?)
            .saturating_mul(hc)
            .saturating_mul(n_embd)
            .saturating_mul(4)
    };
    let base = conv
        .saturating_sub(1)
        .saturating_mul(inner.saturating_add(2u64.saturating_mul(groups).saturating_mul(state)))
        .saturating_add(state.saturating_mul(inner))
        .saturating_mul(4);
    let mut bytes = Vec::with_capacity(n_layer);
    for il in 0..n_layer {
        let recurrent = match &facts.recurrent_layers {
            Some(layers) => match layers.at(il) {
                Some(0) => false,
                Some(1) => true,
                _ => return Err(EstimateNote::MissingMetadata),
            },
            None => il < trunk && !(il as u64 + 1).is_multiple_of(interval),
        };
        let has_ple = facts.ple_layers.contains(&(il as u64));
        if has_ple && (!recurrent || il >= trunk) {
            return Err(EstimateNote::MissingMetadata);
        }
        bytes.push(if recurrent {
            base.saturating_add(if has_ple { ple } else { 0 })
        } else {
            0
        });
    }
    if facts.ple_layers.iter().any(|il| *il >= trunk as u64) {
        return Err(EstimateNote::MissingMetadata);
    }
    Ok((bytes, indexer, n_embd.saturating_mul(hc)))
}
