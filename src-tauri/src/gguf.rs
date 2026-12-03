//! Reading the few GGUF header facts the app needs from a model file.
//!
//! Only the bounded metadata block is read. Unused values, including tokenizer
//! arrays, are skipped; tensors are never read. Metadata order is not assumed,
//! so display tags after context_length remain available to model information UI.
//!
//! [`read_descriptor`] reads the `general.*` block the same bounded way, for
//! describing how a model was packaged. Key names and their meanings follow the
//! GGUF specification (`ggml/docs/gguf.md`).
//!
//! [`read_model_facts`] additionally walks the tensor info table that follows
//! the metadata, for sizing a launch before it happens. Only names, shapes and
//! data offsets are read; tensor data is still never touched.

use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufReader, Read, Seek};
use std::path::Path;

/// A header cannot be trusted to be well formed; these stop a malformed or
/// hostile file from turning into an unbounded read.
const MAX_KEYS: u64 = 4_096;
const MAX_KEY_BYTES: u64 = 1_024;
const MAX_ARRAY_LEN: u64 = 1 << 24;
/// Bound optional metadata inspection, including potentially large vocabularies.
const MAX_HEADER_SPAN: u64 = 128 * 1024 * 1024;
/// Cumulative string payload held across one scan. Keys and the short
/// `general.*` values this reader keeps are tiny; the tokenizer vocabulary
/// behind them is stepped over, not held.
const MAX_STRING_BUDGET: u64 = 2_000_000;
const MAX_STRING_ENTRIES: u64 = 2_000_000;
/// A header may name any number of base models; keep the read bounded and let
/// the caller decide how many of them are worth reporting.
const MAX_BASE_MODELS: usize = 64;

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct ModelMetadata {
    /// Added by the IPC layer only when an unchanged file has a download receipt.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_repository: Option<String>,
    /// Repository inferred from the imported library's publisher/model folders.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub directory_repository: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub organization: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quantized_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo_url: Option<String>,
    /// Context the model was trained for, when the header states it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_length: Option<u64>,
    /// The architecture the header names, for display alongside it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub architecture: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quantization: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finetune: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub languages: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expert_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expert_used_count: Option<u64>,
}

/// The `general.*` block as the header states it, with no interpretation. A
/// header is written by whoever packaged the file, so bounding, normalising and
/// deciding what may leave the machine happen where a descriptor is consumed.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ModelDescriptor {
    pub name: Option<String>,
    pub architecture: Option<String>,
    pub size_label: Option<String>,
    /// `general.file_type`, kept as the number the header carries.
    pub file_type: Option<u64>,
    pub quantized_by: Option<String>,
    pub repo_url: Option<String>,
    /// `general.base_model.{id}.repo_url`, ordered by the id the header gave.
    pub base_model_repo_urls: Vec<String>,
}

impl ModelDescriptor {
    /// Whether the header said anything at all about how it was packaged.
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

struct Reader<R> {
    inner: R,
    /// Bytes consumed from the file so far, reads and skips alike. A hostile
    /// length must not turn the scan into a walk into tensor data.
    consumed: u64,
    /// String payload allocated so far. Many small keys are legitimate; one
    /// unbounded accumulation is not.
    strings: u64,
    string_entries: u64,
}

impl<R: Read + Seek> Reader<R> {
    fn account_strings(&mut self, count: u64) -> Result<(), String> {
        self.string_entries = self
            .string_entries
            .checked_add(count)
            .filter(|count| *count <= MAX_STRING_ENTRIES)
            .ok_or_else(|| "GGUF header exceeds its string entry budget".to_string())?;
        Ok(())
    }

    fn account(&mut self, bytes: u64) -> Result<(), String> {
        self.consumed = self
            .consumed
            .checked_add(bytes)
            .ok_or_else(|| "GGUF header exceeds its bounded metadata span".to_string())?;
        if self.consumed > MAX_HEADER_SPAN {
            return Err("GGUF header exceeds its bounded metadata span".into());
        }
        Ok(())
    }

    fn bytes<const N: usize>(&mut self) -> Result<[u8; N], String> {
        self.account(N as u64)?;
        let mut buffer = [0u8; N];
        self.inner
            .read_exact(&mut buffer)
            .map_err(|error| format!("unreadable GGUF header: {error}"))?;
        Ok(buffer)
    }

    fn u32(&mut self) -> Result<u32, String> {
        Ok(u32::from_le_bytes(self.bytes::<4>()?))
    }

    fn u64(&mut self) -> Result<u64, String> {
        Ok(u64::from_le_bytes(self.bytes::<8>()?))
    }

    fn skip(&mut self, count: u64) -> Result<(), String> {
        // A cast would wrap a hostile length backwards into the header;
        // refuse it and stay inside the bounded metadata span instead.
        // `seek_relative` steps a buffered reader without re-seeking per
        // token the way an absolute seek would.
        let offset = i64::try_from(count)
            .map_err(|_| "GGUF header declares an implausible field length".to_string())?;
        self.account(count)?;
        self.inner
            .seek_relative(offset)
            .map_err(|error| format!("unreadable GGUF header: {error}"))?;
        Ok(())
    }

    fn string(&mut self) -> Result<String, String> {
        let mut type_error = None;
        self.string_with_budget(None, &mut type_error)
    }

    fn string_with_budget(
        &mut self,
        mut budget: Option<&mut StringBudget>,
        type_error: &mut Option<String>,
    ) -> Result<String, String> {
        self.account_strings(1)?;
        let length = self.u64()?;
        if let Some(budget) = budget.as_mut() {
            remember_budget_error(type_error, (**budget).account_entries(1));
        }
        if length > MAX_KEY_BYTES {
            self.skip(length)?;
            return Ok(String::new());
        }
        self.strings = self
            .strings
            .checked_add(length)
            .ok_or_else(|| "GGUF header declares implausible string data".to_string())?;
        if self.strings > MAX_STRING_BUDGET {
            return Err("GGUF header declares implausible string data".into());
        }
        if let Some(budget) = budget.as_mut() {
            remember_budget_error(type_error, (**budget).account_payload(length));
        }
        self.account(length)?;
        let mut buffer = vec![0u8; length as usize];
        self.inner
            .read_exact(&mut buffer)
            .map_err(|error| format!("unreadable GGUF header: {error}"))?;
        Ok(match String::from_utf8(buffer) {
            Ok(value) => value,
            Err(error) => String::from_utf8_lossy(error.as_bytes()).into_owned(),
        })
    }
}

#[derive(Default)]
struct StringBudget {
    strings: u64,
    string_entries: u64,
}

impl StringBudget {
    fn account_entries(&mut self, count: u64) -> Result<(), String> {
        self.string_entries = self
            .string_entries
            .checked_add(count)
            .filter(|count| *count <= MAX_STRING_ENTRIES)
            .ok_or_else(|| "GGUF header exceeds its string entry budget".to_string())?;
        Ok(())
    }

    fn account_payload(&mut self, count: u64) -> Result<(), String> {
        self.strings = self
            .strings
            .checked_add(count)
            .filter(|count| *count <= MAX_STRING_BUDGET)
            .ok_or_else(|| "GGUF header declares implausible string data".to_string())?;
        Ok(())
    }
}

fn remember_budget_error(error: &mut Option<String>, result: Result<(), String>) {
    if error.is_none() {
        if let Err(message) = result {
            *error = Some(message);
        }
    }
}

/// Fixed width of a scalar value type, or `None` for the variable-length ones.
fn scalar_width(kind: u32) -> Option<u64> {
    match kind {
        0 | 1 | 7 => Some(1), // uint8, int8, bool
        2 | 3 => Some(2),     // uint16, int16
        4..=6 => Some(4),     // uint32, int32, float32
        10..=12 => Some(8),   // uint64, int64, float64
        _ => None,
    }
}

fn skip_value<R: Read + Seek>(reader: &mut Reader<R>, kind: u32) -> Result<(), String> {
    let mut type_error = None;
    skip_value_with_budget(reader, kind, None, &mut type_error)
}

fn skip_value_with_budget<R: Read + Seek>(
    reader: &mut Reader<R>,
    kind: u32,
    budget: Option<&mut StringBudget>,
    type_error: &mut Option<String>,
) -> Result<(), String> {
    if let Some(width) = scalar_width(kind) {
        return reader.skip(width);
    }
    match kind {
        8 => {
            let length = reader.u64()?;
            reader.skip(length)
        }
        9 => {
            let element = reader.u32()?;
            let count = reader.u64()?;
            skip_array_body_with_budget(reader, element, count, budget, type_error)
        }
        _ => Err(format!("unsupported GGUF value type {kind}")),
    }
}

/// Steps over the elements of an array whose element type and count were
/// already read.
fn skip_array_body_with_budget<R: Read + Seek>(
    reader: &mut Reader<R>,
    element: u32,
    count: u64,
    budget: Option<&mut StringBudget>,
    type_error: &mut Option<String>,
) -> Result<(), String> {
    if count > MAX_ARRAY_LEN {
        return Err("GGUF header declares an implausible array".into());
    }
    if let Some(width) = scalar_width(element) {
        let bytes = width
            .checked_mul(count)
            .ok_or_else(|| "GGUF header declares an implausible array".to_string())?;
        return reader.skip(bytes);
    }
    if element != 8 {
        return Err(format!("unsupported GGUF array element type {element}"));
    }
    // Strings are individually sized, so the only way past them is
    // through them.
    reader.account_strings(count)?;
    if let Some(budget) = budget {
        remember_budget_error(type_error, budget.account_entries(count));
    }
    for _ in 0..count {
        let length = reader.u64()?;
        reader.skip(length)?;
    }
    Ok(())
}

fn read_unsigned<R: Read + Seek>(reader: &mut Reader<R>, kind: u32) -> Result<Option<u64>, String> {
    Ok(match kind {
        4 => Some(u64::from(reader.u32()?)),
        10 => Some(reader.u64()?),
        5 => {
            let value = i32::from_le_bytes(reader.bytes::<4>()?);
            u64::try_from(value).ok()
        }
        11 => {
            let value = i64::from_le_bytes(reader.bytes::<8>()?);
            u64::try_from(value).ok()
        }
        _ => {
            skip_value(reader, kind)?;
            None
        }
    })
}

/// Opens a model, checks it is a GGUF header this build understands, and
/// returns the reader positioned at the first key with the key count.
#[allow(clippy::type_complexity)]
fn open_header(path: &Path) -> Result<(Reader<BufReader<File>>, u64), String> {
    let (reader, _tensors, keys) = open_header_with_tensors(path)?;
    Ok((reader, keys))
}

/// [`open_header`], also returning how many tensor infos follow the keys.
#[allow(clippy::type_complexity)]
fn open_header_with_tensors(path: &Path) -> Result<(Reader<BufReader<File>>, u64, u64), String> {
    let file = File::open(path).map_err(|error| format!("cannot open the model: {error}"))?;
    read_header(file)
}

#[allow(clippy::type_complexity)]
fn open_header_with_tensors_and_len(
    path: &Path,
) -> Result<(Reader<BufReader<File>>, u64, u64, u64), String> {
    let file = File::open(path).map_err(|error| format!("cannot open the model: {error}"))?;
    let file_len = file
        .metadata()
        .map_err(|error| format!("cannot open the model: {error}"))?
        .len();
    let (reader, tensors, keys) = read_header(file)?;
    Ok((reader, tensors, keys, file_len))
}

#[allow(clippy::type_complexity)]
fn read_header(file: File) -> Result<(Reader<BufReader<File>>, u64, u64), String> {
    let mut reader = Reader {
        inner: BufReader::new(file),
        consumed: 0,
        strings: 0,
        string_entries: 0,
    };
    if &reader.bytes::<4>()? != b"GGUF" {
        return Err("not a GGUF file".into());
    }
    let version = reader.u32()?;
    if !(2..=3).contains(&version) {
        return Err(format!("unsupported GGUF version {version}"));
    }
    let tensors = reader.u64()?;
    let keys = reader.u64()?;
    if keys > MAX_KEYS {
        return Err("GGUF header declares an implausible key count".into());
    }
    Ok((reader, tensors, keys))
}

pub fn read_metadata(path: &Path) -> Result<ModelMetadata, String> {
    let (mut reader, keys) = open_header(path)?;
    let mut metadata = ModelMetadata::default();
    let mut architecture_values = std::collections::HashMap::new();
    for _ in 0..keys {
        let key = reader.string()?;
        let kind = reader.u32()?;
        if matches!(
            key.as_str(),
            "general.architecture"
                | "general.size_label"
                | "general.type"
                | "general.finetune"
                | "general.license"
                | "general.author"
                | "general.organization"
                | "general.quantized_by"
                | "general.repo_url"
        ) {
            if kind == 8 {
                let value = Some(reader.string()?);
                match key.as_str() {
                    "general.architecture" => metadata.architecture = value,
                    "general.size_label" => metadata.size_label = value,
                    "general.type" => metadata.model_type = value,
                    "general.finetune" => metadata.finetune = value,
                    "general.license" => metadata.license = value,
                    "general.author" => metadata.author = value,
                    "general.organization" => metadata.organization = value,
                    "general.quantized_by" => metadata.quantized_by = value,
                    "general.repo_url" => metadata.repo_url = value,
                    _ => unreachable!(),
                }
            } else {
                skip_value(&mut reader, kind)?;
            }
            continue;
        }
        if key == "general.file_type" {
            metadata.quantization = read_unsigned(&mut reader, kind)?
                .and_then(|value| u32::try_from(value).ok())
                .and_then(file_type_label)
                .map(str::to_owned);
            continue;
        }
        if key == "general.tags" || key == "general.languages" {
            let values = read_string_array(&mut reader, kind)?;
            if key == "general.tags" {
                metadata.tags = values;
            } else {
                metadata.languages = values;
            }
            continue;
        }
        if key.ends_with(".context_length")
            || key.ends_with(".expert_count")
            || key.ends_with(".expert_used_count")
        {
            if let Some(value) = read_unsigned(&mut reader, kind)? {
                architecture_values.insert(key, value);
            }
            continue;
        }
        skip_value(&mut reader, kind)?;
    }
    if let Some(architecture) = &metadata.architecture {
        metadata.context_length = architecture_values
            .get(&format!("{architecture}.context_length"))
            .copied()
            .filter(|value| *value > 0);
        metadata.expert_count = architecture_values
            .get(&format!("{architecture}.expert_count"))
            .copied();
        metadata.expert_used_count = architecture_values
            .get(&format!("{architecture}.expert_used_count"))
            .copied();
    }
    Ok(metadata)
}

/// Input modalities a multimodal projector (`mmproj`) file encodes, as its own
/// header states them. Keys are llama.cpp's `KEY_HAS_VISION_ENC` and
/// `KEY_HAS_AUDIO_ENC` from `tools/mtmd/clip-impl.h`. `None` means the header
/// does not say, which is not the same as `false`.
#[derive(Serialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ProjectorModalities {
    pub vision: Option<bool>,
    pub audio: Option<bool>,
}

pub fn read_projector_modalities(path: &Path) -> Result<ProjectorModalities, String> {
    let (mut reader, keys) = open_header(path)?;
    let mut modalities = ProjectorModalities::default();
    for _ in 0..keys {
        let key = reader.string()?;
        let kind = reader.u32()?;
        let slot = match key.as_str() {
            "clip.has_vision_encoder" => Some(&mut modalities.vision),
            "clip.has_audio_encoder" => Some(&mut modalities.audio),
            _ => None,
        };
        match slot {
            Some(slot) if kind == 7 => *slot = Some(reader.bytes::<1>()?[0] != 0),
            _ => skip_value(&mut reader, kind)?,
        }
        if modalities.vision.is_some() && modalities.audio.is_some() {
            break;
        }
    }
    Ok(modalities)
}

fn read_string_array<R: Read + Seek>(
    reader: &mut Reader<R>,
    kind: u32,
) -> Result<Vec<String>, String> {
    if kind != 9 {
        skip_value(reader, kind)?;
        return Ok(Vec::new());
    }
    let element = reader.u32()?;
    let count = reader.u64()?;
    if count > MAX_ARRAY_LEN {
        return Err("GGUF header declares an implausible array".into());
    }
    if let Some(width) = scalar_width(element) {
        reader.skip(count.checked_mul(width).ok_or("GGUF array size overflow")?)?;
        return Ok(Vec::new());
    }
    if element == 9 {
        return Err("unsupported GGUF nested array".into());
    }
    let mut values = Vec::new();
    for _ in 0..count {
        if element == 8 {
            let value = reader.string()?;
            if !value.trim().is_empty() {
                values.push(value);
            }
        } else {
            skip_value(reader, element)?;
        }
    }
    Ok(values)
}

/// The label llama.cpp's `llama_ftype` gives `general.file_type`, without the
/// `MOSTLY_` prefix that only says 1d tensors are excluded. Source of truth is
/// the `llama_ftype` enum in llama.cpp's `include/llama.h`, verified against
/// the current upstream (38 is `MXFP4_MOE`, 39 `NVFP4`, 40 `Q1_0`, 41 `Q2_0`,
/// `GUESSED` is 1024). The `GGML_TYPE` tensor-type numbering is a different
/// enum and is never used here.
///
/// A value the enum does not define — one whose support was removed, one a
/// newer llama.cpp added, or `LLAMA_FTYPE_GUESSED`, which states the type was
/// not recorded — has no label here. The number is reported as the header gave
/// it and the quantisation stays unknown rather than being guessed.
pub fn file_type_label(value: u32) -> Option<&'static str> {
    Some(match value {
        0 => "F32",
        1 => "F16",
        2 => "Q4_0",
        3 => "Q4_1",
        7 => "Q8_0",
        8 => "Q5_0",
        9 => "Q5_1",
        10 => "Q2_K",
        11 => "Q3_K_S",
        12 => "Q3_K_M",
        13 => "Q3_K_L",
        14 => "Q4_K_S",
        15 => "Q4_K_M",
        16 => "Q5_K_S",
        17 => "Q5_K_M",
        18 => "Q6_K",
        19 => "IQ2_XXS",
        20 => "IQ2_XS",
        21 => "Q2_K_S",
        22 => "IQ3_XS",
        23 => "IQ3_XXS",
        24 => "IQ1_S",
        25 => "IQ4_NL",
        26 => "IQ3_S",
        27 => "IQ3_M",
        28 => "IQ2_S",
        29 => "IQ2_M",
        30 => "IQ4_XS",
        31 => "IQ1_M",
        32 => "BF16",
        36 => "TQ1_0",
        37 => "TQ2_0",
        38 => "MXFP4_MOE",
        39 => "NVFP4",
        40 => "Q1_0",
        41 => "Q2_0",
        _ => return None,
    })
}

/// `general.base_model.{id}.repo_url`, or `None` for any other key.
fn base_model_index(key: &str) -> Option<u32> {
    key.strip_prefix("general.base_model.")?
        .strip_suffix(".repo_url")?
        .parse()
        .ok()
}

/// Reads the `general.*` block, stepping over everything else exactly as the
/// context reader does.
///
/// Unlike that reader this one cannot stop early: the specification fixes no
/// order, so a key could sit behind the tokenizer arrays. The cost is therefore
/// one pass over the key table, bounded by [`MAX_KEYS`] and by the per-value
/// limits above. No tensor data is touched, no digest is computed and nothing
/// is inferred from the file's name.
pub fn read_descriptor(path: &Path) -> Result<ModelDescriptor, String> {
    let (mut reader, keys) = open_header(path)?;
    let mut descriptor = ModelDescriptor::default();
    let mut base_models: Vec<(u32, String)> = Vec::new();
    let mut declared_base_models: Option<u64> = None;
    for _ in 0..keys {
        let key = reader.string()?;
        let kind = reader.u32()?;
        let text = |reader: &mut Reader<BufReader<File>>| -> Result<Option<String>, String> {
            if kind == 8 {
                return Ok(Some(reader.string()?));
            }
            skip_value(reader, kind)?;
            Ok(None)
        };
        match key.as_str() {
            "general.name" => descriptor.name = text(&mut reader)?,
            "general.architecture" => descriptor.architecture = text(&mut reader)?,
            "general.size_label" => descriptor.size_label = text(&mut reader)?,
            "general.quantized_by" => descriptor.quantized_by = text(&mut reader)?,
            "general.repo_url" => descriptor.repo_url = text(&mut reader)?,
            "general.file_type" => descriptor.file_type = read_unsigned(&mut reader, kind)?,
            "general.base_model.count" => {
                declared_base_models = read_unsigned(&mut reader, kind)?;
            }
            _ => match base_model_index(&key) {
                Some(index) if base_models.len() < MAX_BASE_MODELS => {
                    if let Some(url) = text(&mut reader)? {
                        base_models.push((index, url));
                    }
                }
                _ => skip_value(&mut reader, kind)?,
            },
        }
    }
    // `general.base_model.count` declares how many entries the header lists,
    // and each entry is only valid when its own index falls inside that
    // count. Truncating the vector would keep a stale `index 99` when the
    // count says `1`; filtering by index refuses it instead.
    base_models.sort_by_key(|(index, _)| *index);
    if let Some(count) = declared_base_models {
        base_models.retain(|(index, _)| (*index as u64) < count);
        base_models.truncate(MAX_BASE_MODELS);
    }
    descriptor.base_model_repo_urls = base_models.into_iter().map(|(_, url)| url).collect();
    Ok(descriptor)
}

/// Tensor infos one header may declare. Real models stay far below this, and
/// the metadata span bound limits the walk as well.
const MAX_TENSORS: u64 = 1 << 20;
/// `GGML_MAX_NAME` is 64 bytes; some slack is left for forks, but a longer
/// name cannot belong to a tensor llama.cpp loads.
const MAX_TENSOR_NAME_BYTES: u64 = 256;
/// `GGML_MAX_DIMS`.
const MAX_TENSOR_DIMS: u32 = 4;
/// Layer indices and per-layer arrays beyond this are not a real model
/// (`LLAMA_MAX_LAYERS` is 512 upstream).
pub const MAX_MODEL_LAYERS: usize = 4_096;
/// `GGUF_DEFAULT_ALIGNMENT`, used when `general.alignment` is absent.
const DEFAULT_ALIGNMENT: u64 = 32;

/// Keys, after the `{arch}.` prefix, whose values size a launch. Names follow
/// `LLM_KV_NAMES` in llama.cpp's `src/llama-arch.cpp`.
const FACT_SUFFIXES: &[&str] = &[
    "block_count",
    "nextn_predict_layers",
    "context_length",
    "embedding_length",
    "vocab_size",
    "feed_forward_length",
    "expert_feed_forward_length",
    "expert_shared_feed_forward_length",
    "expert_used_count",
    "attention.head_count",
    "attention.head_count_kv",
    "attention.key_length",
    "attention.value_length",
    "attention.sliding_window",
    "attention.sliding_window_pattern",
    "attention.kv_lora_rank",
    "rope.dimension_count",
    "attention.recurrent_layers",
    "full_attention_interval",
    "ssm.conv_kernel",
    "ssm.inner_size",
    "ssm.state_size",
    "ssm.group_count",
    "attention.indexer.key_length",
    "hyper_connection.count",
    "ple.layers",
    "ple.conv_kernel",
    "ple.ngram_size",
];

/// Key families only recurrent state carries: `ssm.*` (Mamba-style layers),
/// `wkv.*` and the time-mix sizes (RWKV), `shortconv.*` (LFM2).
const RECURRENT_KEYS: &[&str] = &[
    "ssm.",
    "wkv.",
    "shortconv.",
    "time_mix_extra_dim",
    "time_decay_extra_dim",
];

/// A hyperparameter llama.cpp reads with `get_key_or_arr`: one value shared by
/// every layer, or one value per layer.
#[derive(Clone, Debug, PartialEq)]
pub enum PerLayer {
    Uniform(u64),
    Layers(Vec<u64>),
}

impl PerLayer {
    /// The value for layer `il`, or `None` past the end of a short array.
    pub fn at(&self, il: usize) -> Option<u64> {
        match self {
            Self::Uniform(value) => Some(*value),
            Self::Layers(values) => values.get(il).copied(),
        }
    }

    pub fn max(&self) -> u64 {
        match self {
            Self::Uniform(value) => *value,
            Self::Layers(values) => values.iter().copied().max().unwrap_or(0),
        }
    }
}

/// Weight bytes of one repeating layer (`blk.N.*`), split the way llama.cpp's
/// CPU override flags split it (`common/common.h`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct LayerBytes {
    /// `LLM_FFN_EXPS_REGEX`, `\.ffn_(up|down|gate|gate_up)_(ch|)exps`, which
    /// `--cpu-moe` and `--n-cpu-moe` keep on the CPU.
    pub experts: u64,
    /// `LLM_FFN_DENSE_REGEX`, `\.ffn_(up|down|gate)\.`, which `--n-cpu-ffn`
    /// keeps on the CPU.
    pub dense_ffn: u64,
    pub other: u64,
}

impl LayerBytes {
    pub fn total(&self) -> u64 {
        self.experts
            .saturating_add(self.dense_ffn)
            .saturating_add(self.other)
    }
}

/// Tensor data bytes grouped by the layer llama.cpp assigns them to
/// (`LLM_TENSOR_INFOS` in `src/llama-arch.cpp`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TensorBytes {
    /// Input-layer tensors other than `token_embd.weight`; kept on the CPU.
    pub input: u64,
    /// Subset of `input` eligible for on-demand disk reads in PLE models.
    pub per_layer_token_embd: u64,
    /// `token_embd.weight`, also an input-layer tensor. A model without
    /// `output.weight` loads it a second time as its output
    /// (`TENSOR_DUPLICATED`).
    pub token_embd: u64,
    /// Output-layer tensors, plus the few tiny non-repeating ones (rope
    /// factors, embedding norms) that are placed with them here.
    pub output: u64,
    pub layers: Vec<LayerBytes>,
    pub has_output_weight: bool,
    /// Rows of `token_embd.weight` or `output.weight`: the vocabulary size.
    pub vocab: Option<u64>,
}

impl TensorBytes {
    pub fn total(&self) -> u64 {
        self.layers
            .iter()
            .fold(self.input.saturating_add(self.token_embd), |sum, layer| {
                sum.saturating_add(layer.total())
            })
            .saturating_add(self.output)
    }

    /// Adds the tensors of another shard of the same model.
    pub fn absorb(&mut self, other: &TensorBytes) {
        self.input = self.input.saturating_add(other.input);
        self.per_layer_token_embd = self
            .per_layer_token_embd
            .saturating_add(other.per_layer_token_embd);
        self.token_embd = self.token_embd.saturating_add(other.token_embd);
        self.output = self.output.saturating_add(other.output);
        if self.layers.len() < other.layers.len() {
            self.layers
                .resize(other.layers.len(), LayerBytes::default());
        }
        for (mine, theirs) in self.layers.iter_mut().zip(&other.layers) {
            mine.experts = mine.experts.saturating_add(theirs.experts);
            mine.dense_ffn = mine.dense_ffn.saturating_add(theirs.dense_ffn);
            mine.other = mine.other.saturating_add(theirs.other);
        }
        self.has_output_weight |= other.has_output_weight;
        self.vocab = self.vocab.or(other.vocab);
    }
}

/// What one GGUF header says about the memory a model needs once loaded.
/// Every value is exactly as the header states it; which of them a runtime
/// honours is decided where the facts are consumed.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ModelFacts {
    pub architecture: Option<String>,
    pub block_count: Option<u64>,
    pub nextn_layers: Option<u64>,
    pub context_length: Option<u64>,
    pub embedding_length: Option<u64>,
    pub vocab_size: Option<u64>,
    pub feed_forward_length: Option<PerLayer>,
    pub expert_feed_forward_length: Option<PerLayer>,
    pub expert_shared_feed_forward_length: Option<u64>,
    pub expert_used_count: Option<PerLayer>,
    pub head_count: Option<PerLayer>,
    pub head_count_kv: Option<PerLayer>,
    pub key_length: Option<u64>,
    pub value_length: Option<u64>,
    /// Present on models with sliding-window attention layers.
    pub sliding_window: Option<u64>,
    /// Which layers use the sliding window: one flag per layer, or a single
    /// period for llama.cpp's `set_swa_pattern`.
    pub sliding_window_pattern: Option<PerLayer>,
    /// Present on multi-head latent attention (MLA) models.
    pub kv_lora_rank: Option<u64>,
    /// Rotary dimensions; MLA caches them next to the latent rank.
    pub rope_dimension_count: Option<u64>,
    /// The header carries keys only recurrent layers use.
    pub recurrent_state: bool,
    pub recurrent_layers: Option<PerLayer>,
    pub full_attention_interval: Option<u64>,
    pub ssm_conv_kernel: Option<u64>,
    pub ssm_inner_size: Option<u64>,
    pub ssm_state_size: Option<u64>,
    pub ssm_group_count: Option<u64>,
    pub indexer_key_length: Option<u64>,
    pub hyper_connections: Option<u64>,
    pub ple_layers: Vec<u64>,
    pub ple_conv_kernel: Option<u64>,
    pub ple_ngram_size: Option<u64>,
    /// `split.count`: how many files a sharded model spans.
    pub split_count: Option<u64>,
    /// `None` when the tensor table does not describe the file consistently.
    pub tensors: Option<TensorBytes>,
}

enum RawValue {
    Int(u64),
    Ints(Vec<u64>),
}

/// Reads any integer or boolean scalar. Other types, and negative values,
/// are stepped over and reported as absent.
fn read_integer<R: Read + Seek>(reader: &mut Reader<R>, kind: u32) -> Result<Option<u64>, String> {
    let mut type_error = None;
    read_integer_with_budget(reader, kind, None, &mut type_error)
}

fn read_integer_with_budget<R: Read + Seek>(
    reader: &mut Reader<R>,
    kind: u32,
    budget: Option<&mut StringBudget>,
    type_error: &mut Option<String>,
) -> Result<Option<u64>, String> {
    Ok(match kind {
        0 => Some(u64::from(reader.bytes::<1>()?[0])),
        1 => u64::try_from(i8::from_le_bytes(reader.bytes::<1>()?)).ok(),
        2 => Some(u64::from(u16::from_le_bytes(reader.bytes::<2>()?))),
        3 => u64::try_from(i16::from_le_bytes(reader.bytes::<2>()?)).ok(),
        4 => Some(u64::from(reader.u32()?)),
        5 => u64::try_from(i32::from_le_bytes(reader.bytes::<4>()?)).ok(),
        7 => Some(u64::from(reader.bytes::<1>()?[0] != 0)),
        10 => Some(reader.u64()?),
        11 => u64::try_from(i64::from_le_bytes(reader.bytes::<8>()?)).ok(),
        _ => {
            skip_value_with_budget(reader, kind, budget, type_error)?;
            None
        }
    })
}

fn read_raw<R: Read + Seek>(reader: &mut Reader<R>, kind: u32) -> Result<Option<RawValue>, String> {
    let mut type_error = None;
    read_raw_with_budget(reader, kind, None, &mut type_error)
}

fn read_raw_with_budget<R: Read + Seek>(
    reader: &mut Reader<R>,
    kind: u32,
    budget: Option<&mut StringBudget>,
    type_error: &mut Option<String>,
) -> Result<Option<RawValue>, String> {
    if kind != 9 {
        return Ok(read_integer_with_budget(reader, kind, budget, type_error)?.map(RawValue::Int));
    }
    let element = reader.u32()?;
    let count = reader.u64()?;
    let integer = matches!(element, 0..=5 | 7 | 10 | 11);
    if !integer || count > MAX_MODEL_LAYERS as u64 {
        skip_array_body_with_budget(reader, element, count, budget, type_error)?;
        return Ok(None);
    }
    let mut values = Vec::with_capacity(count as usize);
    for _ in 0..count {
        values.push(read_integer(reader, element)?);
    }
    // A negative entry has no meaning as a size; drop the whole array rather
    // than shift the layers after it.
    let Some(values) = values.into_iter().collect::<Option<Vec<_>>>() else {
        return Ok(None);
    };
    Ok(Some(RawValue::Ints(values)))
}

enum LayerPart {
    Experts,
    DenseFfn,
    Other,
}

enum TensorClass {
    Input,
    TokenEmbd,
    Output,
    Layer(usize, LayerPart),
}

/// Groups a tensor by name the way llama.cpp's tensor table and CPU override
/// patterns do. Repeating tensors are `blk.{il}.*`; the input layer is the
/// set `LLM_TENSOR_INFOS` marks `LLM_TENSOR_LAYER_INPUT`.
fn classify_tensor(name: &str) -> TensorClass {
    if let Some(rest) = name.strip_prefix("blk.") {
        let digits = rest.split('.').next().unwrap_or_default();
        if let Some(il) = digits
            .parse::<usize>()
            .ok()
            .filter(|il| *il < MAX_MODEL_LAYERS)
        {
            let tail = &rest[digits.len()..];
            const EXPERTS: [&str; 8] = [
                ".ffn_up_exps",
                ".ffn_down_exps",
                ".ffn_gate_exps",
                ".ffn_gate_up_exps",
                ".ffn_up_chexps",
                ".ffn_down_chexps",
                ".ffn_gate_chexps",
                ".ffn_gate_up_chexps",
            ];
            const DENSE: [&str; 3] = [".ffn_up.", ".ffn_down.", ".ffn_gate."];
            let part = if EXPERTS.iter().any(|part| tail.starts_with(part)) {
                LayerPart::Experts
            } else if DENSE.iter().any(|part| tail.starts_with(part)) {
                LayerPart::DenseFfn
            } else {
                LayerPart::Other
            };
            return TensorClass::Layer(il, part);
        }
    }
    if name == "token_embd.weight" {
        return TensorClass::TokenEmbd;
    }
    let base = name.split('.').next().unwrap_or_default();
    if matches!(
        base,
        "token_embd"
            | "position_embd"
            | "token_types"
            | "per_layer_token_embd"
            | "masked_embd_centroids"
            | "masked_embd_ordering"
    ) || name.starts_with("hrm.z_l_init")
    {
        TensorClass::Input
    } else {
        TensorClass::Output
    }
}

struct TensorScan {
    bytes: Option<TensorBytes>,
    tensor_types: Option<TensorTypeResult>,
}

type TensorTypeResult = Result<Vec<(String, u32)>, String>;

/// Walks the tensor info table and sizes every tensor from the gap to the
/// next data offset (the last one runs to the end of the file). Sizes include
/// alignment padding, at most `alignment - 1` bytes each, which keeps the
/// result independent of the quantisation types a build knows about.
fn read_tensor_bytes<R: Read + Seek>(
    reader: &mut Reader<R>,
    count: u64,
    alignment: u64,
    file_len: u64,
    collect_tensor_types: bool,
    mut type_budget: Option<&mut StringBudget>,
    type_error: &mut Option<String>,
) -> Result<TensorScan, String> {
    let mut summary = TensorBytes::default();
    let mut entries = Vec::new();
    let mut name = Vec::new();
    let mut tensor_types =
        (collect_tensor_types && type_error.is_none()).then(|| Vec::with_capacity(count as usize));
    if collect_tensor_types && count == 0 {
        if type_error.is_none() {
            *type_error = Some("GGUF has an empty or implausible tensor table".into());
        }
        tensor_types = None;
    }
    for _ in 0..count {
        let length = reader.u64()?;
        if length > MAX_TENSOR_NAME_BYTES {
            return Err("GGUF tensor name is implausibly long".into());
        }
        reader.account(length)?;
        name.resize(length as usize, 0);
        reader
            .inner
            .read_exact(&mut name)
            .map_err(|error| format!("unreadable GGUF header: {error}"))?;
        if let Some(budget) = type_budget.as_mut() {
            remember_budget_error(type_error, (**budget).account_entries(1));
            if length <= MAX_KEY_BYTES {
                remember_budget_error(type_error, (**budget).account_payload(length));
            }
        }
        if type_error.is_some() {
            tensor_types = None;
        }
        let tensor_name = String::from_utf8_lossy(&name);
        let dims = reader.u32()?;
        if dims > MAX_TENSOR_DIMS {
            return Err("GGUF tensor declares too many dimensions".into());
        }
        let mut shape = [1u64; MAX_TENSOR_DIMS as usize];
        let mut has_empty_dimension = false;
        for dim in shape.iter_mut().take(dims as usize) {
            *dim = reader.u64()?;
            has_empty_dimension |= *dim == 0;
        }
        let tensor_type = reader.u32()?;
        let offset = reader.u64()?;
        if tensor_types.is_some() && type_error.is_none() {
            *type_error =
                if tensor_name.is_empty() || tensor_name.len() as u64 > MAX_TENSOR_NAME_BYTES {
                    Some("GGUF tensor name is empty or implausibly long".into())
                } else if dims == 0 {
                    Some("GGUF tensor declares invalid dimensions".into())
                } else if has_empty_dimension {
                    Some("GGUF tensor declares an empty dimension".into())
                } else {
                    None
                };
            if type_error.is_some() {
                tensor_types = None;
            }
        }
        if tensor_name == "output.weight" {
            summary.has_output_weight = true;
        }
        if (tensor_name == "token_embd.weight" || tensor_name == "output.weight") && dims >= 2 {
            summary.vocab.get_or_insert(shape[1]);
        }
        entries.push((
            offset,
            classify_tensor(&tensor_name),
            tensor_name == "per_layer_token_embd.weight",
        ));
        if let Some(types) = tensor_types.as_mut().filter(|_| type_error.is_none()) {
            types.push((tensor_name.into_owned(), tensor_type));
        }
    }
    let data_start = reader
        .consumed
        .div_ceil(alignment)
        .checked_mul(alignment)
        .ok_or_else(|| "GGUF header declares an implausible data offset".to_string())?;
    // A split model's first file can hold only metadata (`gguf-split
    // --no-tensor-first-split`). With no tensors there is no data section to
    // align, so such a file may end before the next alignment boundary.
    let Some(data_len) = file_len
        .checked_sub(data_start)
        .or(entries.is_empty().then_some(0))
    else {
        return Ok(TensorScan {
            bytes: None,
            tensor_types: collect_tensor_types.then(|| {
                Err("GGUF tensor table extends beyond the file or has invalid offsets".into())
            }),
        });
    };
    entries.sort_by_key(|(offset, _, _)| *offset);
    let mut valid_offsets = true;
    for index in 0..entries.len() {
        let offset = entries[index].0;
        let end = entries
            .get(index + 1)
            .map_or(data_len, |(next, _, _)| *next);
        if offset >= data_len || end <= offset {
            valid_offsets = false;
            break;
        }
        let bytes = end - offset;
        if entries[index].2 {
            summary.per_layer_token_embd = summary.per_layer_token_embd.saturating_add(bytes);
        }
        match &entries[index].1 {
            TensorClass::Input => summary.input = summary.input.saturating_add(bytes),
            TensorClass::TokenEmbd => summary.token_embd = summary.token_embd.saturating_add(bytes),
            TensorClass::Output => summary.output = summary.output.saturating_add(bytes),
            TensorClass::Layer(il, part) => {
                if summary.layers.len() <= *il {
                    summary.layers.resize(il + 1, LayerBytes::default());
                }
                let layer = &mut summary.layers[*il];
                let slot = match part {
                    LayerPart::Experts => &mut layer.experts,
                    LayerPart::DenseFfn => &mut layer.dense_ffn,
                    LayerPart::Other => &mut layer.other,
                };
                *slot = slot.saturating_add(bytes);
            }
        }
    }
    let bytes = valid_offsets.then_some(summary);
    if !valid_offsets {
        tensor_types = None;
    }
    let tensor_types = collect_tensor_types.then(|| {
        if !valid_offsets {
            Err("GGUF tensor table extends beyond the file or has invalid offsets".into())
        } else if let Some(error) = type_error.take() {
            Err(error)
        } else {
            Ok(tensor_types.expect("tensor type collection remains available without an error"))
        }
    });
    Ok(TensorScan {
        bytes,
        tensor_types,
    })
}

struct ModelScan {
    facts: ModelFacts,
    tensor_types: Option<TensorTypeResult>,
}

fn scan_model(path: &Path, collect_tensor_types: bool) -> Result<ModelScan, String> {
    let (mut reader, tensors, keys, file_len) = open_header_with_tensors_and_len(path)?;
    if tensors > MAX_TENSORS {
        return Err("GGUF header declares an implausible tensor count".into());
    }
    let mut facts = ModelFacts::default();
    let mut alignment = DEFAULT_ALIGNMENT;
    let mut values = HashMap::new();
    let mut recurrent_prefixes = HashSet::new();
    let mut type_budget = collect_tensor_types.then(StringBudget::default);
    let mut type_error = None;
    for _ in 0..keys {
        let key = match type_budget.as_mut() {
            Some(budget) => reader.string_with_budget(Some(budget), &mut type_error)?,
            None => reader.string()?,
        };
        let kind = reader.u32()?;
        match key.as_str() {
            "general.architecture" if kind == 8 => facts.architecture = Some(reader.string()?),
            "general.alignment" => {
                let value = match type_budget.as_mut() {
                    Some(budget) => {
                        read_integer_with_budget(&mut reader, kind, Some(budget), &mut type_error)?
                    }
                    None => read_integer(&mut reader, kind)?,
                };
                if let Some(value) = value {
                    alignment = value;
                }
            }
            "split.count" => {
                facts.split_count = match type_budget.as_mut() {
                    Some(budget) => {
                        read_integer_with_budget(&mut reader, kind, Some(budget), &mut type_error)?
                    }
                    None => read_integer(&mut reader, kind)?,
                };
            }
            _ => {
                let (prefix, rest) = key.split_once('.').unwrap_or((key.as_str(), ""));
                if RECURRENT_KEYS.iter().any(|marker| rest.starts_with(marker)) {
                    recurrent_prefixes.insert(prefix.to_owned());
                }
                if FACT_SUFFIXES.contains(&rest) {
                    let value = match type_budget.as_mut() {
                        Some(budget) => {
                            read_raw_with_budget(&mut reader, kind, Some(budget), &mut type_error)?
                        }
                        None => read_raw(&mut reader, kind)?,
                    };
                    if let Some(value) = value {
                        values.insert(key, value);
                    }
                    continue;
                }
                match type_budget.as_mut() {
                    Some(budget) => {
                        skip_value_with_budget(&mut reader, kind, Some(budget), &mut type_error)?
                    }
                    None => skip_value(&mut reader, kind)?,
                }
            }
        }
    }
    // gguf.cpp refuses an alignment that is zero or not a power of two.
    if alignment == 0 || !alignment.is_power_of_two() {
        return Err("GGUF header declares an invalid alignment".into());
    }
    let tensor_scan = read_tensor_bytes(
        &mut reader,
        tensors,
        alignment,
        file_len,
        collect_tensor_types,
        type_budget.as_mut(),
        &mut type_error,
    )?;
    facts.tensors = tensor_scan.bytes;

    let Some(architecture) = facts.architecture.as_deref() else {
        return Ok(ModelScan {
            facts,
            tensor_types: tensor_scan.tensor_types,
        });
    };
    facts.recurrent_state = recurrent_prefixes.contains(architecture);
    let value = |suffix: &str| values.get(&format!("{architecture}.{suffix}"));
    let int = |suffix: &str| match value(suffix) {
        Some(RawValue::Int(value)) => Some(*value),
        _ => None,
    };
    facts.block_count = int("block_count");
    facts.nextn_layers = int("nextn_predict_layers");
    facts.context_length = int("context_length");
    facts.embedding_length = int("embedding_length");
    facts.vocab_size = int("vocab_size");
    facts.expert_shared_feed_forward_length = int("expert_shared_feed_forward_length");
    facts.key_length = int("attention.key_length");
    facts.value_length = int("attention.value_length");
    facts.sliding_window = int("attention.sliding_window");
    facts.kv_lora_rank = int("attention.kv_lora_rank");
    facts.rope_dimension_count = int("rope.dimension_count");
    facts.full_attention_interval = int("full_attention_interval");
    facts.ssm_conv_kernel = int("ssm.conv_kernel");
    facts.ssm_inner_size = int("ssm.inner_size");
    facts.ssm_state_size = int("ssm.state_size");
    facts.ssm_group_count = int("ssm.group_count");
    facts.indexer_key_length = int("attention.indexer.key_length");
    facts.hyper_connections = int("hyper_connection.count");
    facts.ple_conv_kernel = int("ple.conv_kernel");
    facts.ple_ngram_size = int("ple.ngram_size");
    // Read scalar metadata first so owned layer arrays can move into the facts.
    let mut per_layer = |suffix: &str| match values.remove(&format!("{architecture}.{suffix}")) {
        Some(RawValue::Int(value)) => Some(PerLayer::Uniform(value)),
        Some(RawValue::Ints(values)) => Some(PerLayer::Layers(values)),
        _ => None,
    };
    facts.feed_forward_length = per_layer("feed_forward_length");
    facts.expert_feed_forward_length = per_layer("expert_feed_forward_length");
    facts.expert_used_count = per_layer("expert_used_count");
    facts.head_count = per_layer("attention.head_count");
    facts.head_count_kv = per_layer("attention.head_count_kv");
    facts.recurrent_layers = per_layer("attention.recurrent_layers");
    facts.sliding_window_pattern = per_layer("attention.sliding_window_pattern");
    if let Some(RawValue::Ints(layers)) = values.remove(&format!("{architecture}.ple.layers")) {
        facts.ple_layers = layers;
    }
    Ok(ModelScan {
        facts,
        tensor_types: tensor_scan.tensor_types,
    })
}

/// Reads the hyperparameters and tensor sizes that decide a model's memory,
/// through the same bounded reader as [`read_metadata`].
pub fn read_model_facts(path: &Path) -> Result<ModelFacts, String> {
    Ok(scan_model(path, false)?.facts)
}

/// Reads facts and tensor type evidence in one bounded header scan. The inner
/// result is deliberately deferred so Metal can preserve its companion/config
/// validation before returning a tensor-table error.
pub(crate) fn read_model_facts_and_tensor_types(
    path: &Path,
) -> Result<(ModelFacts, TensorTypeResult), String> {
    let scan = scan_model(path, true)?;
    match scan.tensor_types {
        Some(tensor_types) => Ok((scan.facts, tensor_types)),
        None => unreachable!("type collection was requested for the GGUF scan"),
    }
}

/// Bounded per-tensor type evidence for loaders with a narrower GGUF scope.
/// `general.file_type` names a predominant type and cannot prove that every
/// tensor is usable. This reads only tensor descriptors, never weight data.
pub fn read_tensor_types(path: &Path) -> Result<Vec<(String, u32)>, String> {
    let (facts, tensor_types) = read_model_facts_and_tensor_types(path)?;
    if facts.tensors.is_none() {
        return Err("GGUF tensor table extends beyond the file or has invalid offsets".into());
    }
    tensor_types
}

/// Synthetic GGUF files for tests: metadata plus a tensor table whose data
/// is zero-filled, so every tensor's size is exactly what the test declares.
#[cfg(test)]
pub(crate) mod fixture {
    pub(crate) enum Value {
        U32(u32),
        Str(&'static str),
        String(String),
        U32s(Vec<u32>),
    }

    fn string(out: &mut Vec<u8>, value: &str) {
        out.extend_from_slice(&(value.len() as u64).to_le_bytes());
        out.extend_from_slice(value.as_bytes());
    }

    /// Tensors are `(name, shape, bytes)`; sizes that are multiples of the
    /// default 32-byte alignment come back exactly.
    pub(crate) fn file(values: &[(String, Value)], tensors: &[(String, Vec<u64>, u64)]) -> Vec<u8> {
        let mut out = b"GGUF".to_vec();
        out.extend_from_slice(&3u32.to_le_bytes());
        out.extend_from_slice(&(tensors.len() as u64).to_le_bytes());
        out.extend_from_slice(&(values.len() as u64).to_le_bytes());
        for (key, value) in values {
            string(&mut out, key);
            match value {
                Value::U32(value) => {
                    out.extend_from_slice(&4u32.to_le_bytes());
                    out.extend_from_slice(&value.to_le_bytes());
                }
                Value::Str(value) => {
                    out.extend_from_slice(&8u32.to_le_bytes());
                    string(&mut out, value);
                }
                Value::String(value) => {
                    out.extend_from_slice(&8u32.to_le_bytes());
                    string(&mut out, value);
                }
                Value::U32s(values) => {
                    out.extend_from_slice(&9u32.to_le_bytes());
                    out.extend_from_slice(&4u32.to_le_bytes());
                    out.extend_from_slice(&(values.len() as u64).to_le_bytes());
                    for value in values {
                        out.extend_from_slice(&value.to_le_bytes());
                    }
                }
            }
        }
        let mut offset = 0u64;
        for (name, shape, bytes) in tensors {
            string(&mut out, name);
            out.extend_from_slice(&(shape.len() as u32).to_le_bytes());
            for dim in shape {
                out.extend_from_slice(&dim.to_le_bytes());
            }
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&offset.to_le_bytes());
            offset += bytes.div_ceil(32) * 32;
        }
        out.resize(out.len().div_ceil(32) * 32, 0);
        out.resize(out.len() + offset as usize, 0);
        out
    }
}

#[cfg(test)]
mod tests;
