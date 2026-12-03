//! Model artifact inspection.
//!
//! A model is identified by what its files say, not by its file extension: a
//! GGUF header, or a snapshot directory's `config.json`, weight index,
//! tokenizer and processor files. Missing or partially downloaded files are
//! reported as readiness problems of the artifact; whether an engine can load
//! it is decided separately in `compat`.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};

/// Manifest written next to a snapshot AioLM downloaded. Its presence is what
/// makes a directory app-owned; its `complete` flag is what makes it whole.
pub const SNAPSHOT_MANIFEST: &str = ".aiolm-snapshot.json";
const MAX_CONFIG_BYTES: u64 = 4 * 1024 * 1024;
// Vocabulary/tokenizer payloads routinely exceed config sizes. Validate their
// syntax without materializing the JSON tree, but still bound disk work.
const MAX_LOADING_ASSET_BYTES: u64 = 128 * 1024 * 1024;

/// A cache namespace changes when local weights or tokenizer/config files
/// change, including edits to a previously downloaded immutable revision.
pub fn local_fingerprint(dir: &Path, revision: Option<&str>) -> String {
    use sha2::{Digest, Sha256};
    let mut digest = Sha256::new();
    digest.update(revision.unwrap_or("local").as_bytes());
    let mut pending = vec![(dir.to_path_buf(), 0)];
    let mut files = Vec::new();
    while let Some((path, depth)) = pending.pop() {
        let Ok(entries) = fs::read_dir(path) else {
            continue;
        };
        for entry in entries
            .flatten()
            .take(100_000usize.saturating_sub(files.len()))
        {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() && depth < 8 {
                pending.push((entry.path(), depth + 1));
            } else if kind.is_file() || (kind.is_symlink() && entry.path().is_file()) {
                files.push(entry.path());
            }
        }
        if files.len() >= 100_000 {
            break;
        }
    }
    files.sort();
    for path in files {
        digest.update(
            path.strip_prefix(dir)
                .unwrap_or(&path)
                .to_string_lossy()
                .as_bytes(),
        );
        if let Ok(metadata) = fs::metadata(&path) {
            digest.update(metadata.len().to_le_bytes());
            if let Ok(modified) = metadata.modified().and_then(|time| {
                time.duration_since(std::time::UNIX_EPOCH)
                    .map_err(std::io::Error::other)
            }) {
                digest.update(modified.as_nanos().to_le_bytes());
            }
            if path.extension().is_some_and(|value| value == "json")
                && metadata.len() <= MAX_CONFIG_BYTES
            {
                if let Ok(bytes) = fs::read(&path) {
                    digest.update(bytes);
                }
            }
        }
    }
    format!("{:x}", digest.finalize())
}
const MAX_INDEX_BYTES: u64 = 32 * 1024 * 1024;
const PARTIAL_SUFFIXES: &[&str] = &[".part", ".incomplete", ".aiolm-part", ".tmp"];

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "kebab-case")]
pub enum ArtifactFormat {
    Gguf,
    /// Hugging Face Transformers layout with safetensors weights.
    HfSafetensors,
    /// An MLX conversion (mlx-community layout, `quantization` in config.json).
    Mlx,
    Unknown,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ArtifactRole {
    Model,
    /// A llama.cpp multimodal projector (`mmproj`).
    Projector,
    Embedding,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Modalities {
    pub text: bool,
    pub image: bool,
    pub audio: bool,
    pub video: bool,
}

impl Modalities {
    pub fn text_only() -> Self {
        Self {
            text: true,
            ..Self::default()
        }
    }

    pub fn intersect(self, other: Self) -> Self {
        Self {
            text: self.text && other.text,
            image: self.image && other.image,
            audio: self.audio && other.audio,
            video: self.video && other.video,
        }
    }

    pub fn names(self) -> Vec<&'static str> {
        [
            ("text", self.text),
            ("image", self.image),
            ("audio", self.audio),
            ("video", self.video),
        ]
        .into_iter()
        .filter_map(|(name, present)| present.then_some(name))
        .collect()
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct SnapshotFile {
    pub path: String,
    /// Original repository path when a selected model is normalized locally.
    /// Permitted only in format 2; format 1 uses `path` unchanged remotely.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_path: Option<String>,
    pub size: u64,
    /// Hugging Face LFS sha256 or git blob id, as the hub reported it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oid: Option<String>,
}

impl SnapshotFile {
    pub fn repository_path(&self) -> &str {
        self.remote_path.as_deref().unwrap_or(&self.path)
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct SnapshotManifest {
    /// Format 1 is a whole-repository snapshot without selection or mappings.
    /// Format 2 is a selected snapshot with validated local-to-remote bindings.
    pub format: u32,
    pub repository: String,
    /// Commit the files were resolved at; never a moving branch name.
    pub revision: String,
    /// Original repository-relative selected weight entrypoint, if scoped.
    /// Required in format 2 and forbidden in format 1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_file: Option<String>,
    pub files: Vec<SnapshotFile>,
    pub complete: bool,
}

impl SnapshotManifest {
    pub fn weight_members(&self) -> impl Iterator<Item = &SnapshotFile> {
        self.files
            .iter()
            .filter(|file| file.repository_path().ends_with(".safetensors"))
    }

    /// Canonical original entrypoint, including planned but absent members.
    pub fn selected_entrypoint(&self) -> Option<&str> {
        if self.format != 2 || self.selected_file.is_none() {
            return None;
        }
        self.weight_members()
            .map(SnapshotFile::repository_path)
            .min()
    }
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct ModelArtifact {
    /// Stable identity: the canonical path of the GGUF file (first shard) or
    /// snapshot directory. Profiles and sessions refer to this path.
    pub path: String,
    pub name: String,
    pub format: ArtifactFormat,
    pub role: ArtifactRole,
    pub size_bytes: u64,
    pub file_count: usize,
    pub architectures: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quantization: Option<String>,
    pub has_tokenizer: bool,
    pub has_processor: bool,
    pub has_chat_template: bool,
    /// What the model itself accepts, inferred from its configuration. The
    /// usable set is the intersection with the runtime (see `compat`).
    pub modalities: Modalities,
    /// Required files that are absent, relative to the artifact.
    pub missing: Vec<String>,
    /// A download did not finish: partial files or an incomplete manifest.
    pub incomplete: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    /// Canonical original selected entrypoint from a validated app-owned manifest.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_file: Option<String>,
    /// Sorted original weight members of this selected bundle, even if incomplete.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_weight_files: Option<Vec<String>>,
    /// `app` (downloaded and owned by AioLM), `hf-cache` (files are links into
    /// a shared Hugging Face cache) or `external`.
    pub ownership: &'static str,
    /// Things the inspection could not read; never silently dropped.
    pub notes: Vec<String>,
}

impl ModelArtifact {
    pub fn ready_files(&self) -> bool {
        self.missing.is_empty() && !self.incomplete
    }
}

fn read_json(path: &Path, limit: u64) -> Option<Result<Value, String>> {
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    if metadata.len() > limit {
        return Some(Err(format!("{} is too large to inspect", path.display())));
    }
    Some(
        fs::read(path)
            .map_err(|error| format!("cannot read {}: {error}", path.display()))
            .and_then(|bytes| {
                serde_json::from_slice(&bytes)
                    .map_err(|error| format!("{} is not valid JSON: {error}", path.display()))
            }),
    )
}

/// Validate loading assets without allocating their potentially large vocabularies.
/// Configs and indexes retain their separate, tighter inspection limits.
fn validate_loading_json(path: &Path, name: &str) -> Result<(), String> {
    use serde::de::{DeserializeSeed, MapAccess, SeqAccess, Visitor};

    // IgnoredAny skips some checks (including surrogate validity and numeric
    // overflow). Visit every token normally, discarding values immediately
    // rather than retaining the vocabulary tree or copying parsed strings.
    struct JsonValue;
    struct JsonKey;

    impl<'de> DeserializeSeed<'de> for JsonValue {
        type Value = ();

        fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
            deserializer.deserialize_any(self)
        }
    }

    impl<'de> DeserializeSeed<'de> for JsonKey {
        type Value = ();

        fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
            deserializer.deserialize_str(JsonValue)
        }
    }

    impl<'de> Visitor<'de> for JsonValue {
        type Value = ();

        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str("a valid JSON value")
        }

        fn visit_unit<E: serde::de::Error>(self) -> Result<(), E> {
            Ok(())
        }

        fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<(), E> {
            Ok(())
        }

        fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<(), E> {
            Ok(())
        }

        fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<(), E> {
            Ok(())
        }

        fn visit_f64<E: serde::de::Error>(self, value: f64) -> Result<(), E> {
            if value.is_finite() {
                Ok(())
            } else {
                Err(E::custom("JSON number is not finite"))
            }
        }

        fn visit_str<E: serde::de::Error>(self, _: &str) -> Result<(), E> {
            Ok(())
        }

        fn visit_seq<A: SeqAccess<'de>>(self, mut sequence: A) -> Result<(), A::Error> {
            while sequence.next_element_seed(JsonValue)?.is_some() {}
            Ok(())
        }

        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
            while map.next_key_seed(JsonKey)?.is_some() {
                map.next_value_seed(JsonValue)?;
            }
            Ok(())
        }
    }

    let limit = if name.ends_with(".safetensors.index.json") {
        MAX_INDEX_BYTES
    } else if name == "config.json"
        || (name.ends_with("_config.json") && name != "tokenizer_config.json")
    {
        MAX_CONFIG_BYTES
    } else {
        MAX_LOADING_ASSET_BYTES
    };
    let invalid = |error| format!("{} is not valid loading JSON: {error}", path.display());
    let file = fs::File::open(path).map_err(|error| invalid(error.to_string()))?;
    let size = file
        .metadata()
        .map_err(|error| invalid(error.to_string()))?
        .len();
    if size > limit {
        return Err(format!("{} is too large to inspect", path.display()));
    }
    // One extra byte detects a growing file even when the bounded prefix is
    // itself valid JSON. end() rejects trailing garbage and truncated input.
    let mut reader = BufReader::new(file.take(limit + 1));
    {
        let mut deserializer = serde_json::Deserializer::from_reader(&mut reader);
        if matches!(name, "config.json" | "tokenizer.json") || name.ends_with("_config.json") {
            serde::Deserializer::deserialize_map(&mut deserializer, JsonValue)
                .map_err(|error| invalid(error.to_string()))?;
        } else {
            JsonValue
                .deserialize(&mut deserializer)
                .map_err(|error| invalid(error.to_string()))?;
        }
        deserializer
            .end()
            .map_err(|error| invalid(error.to_string()))?;
    }
    if reader.get_ref().limit() == 0 {
        return Err(format!("{} is too large to inspect", path.display()));
    }
    Ok(())
}

/// A download manifest identifies a snapshot even before its configuration
/// arrives. Unmarked directories need a configuration and weights or an index.
pub fn is_snapshot_dir(dir: &Path) -> bool {
    if dir.join(SNAPSHOT_MANIFEST).is_file() {
        return true;
    }
    if !dir.join("config.json").is_file() {
        return false;
    }
    if dir.join("model.safetensors.index.json").is_file() {
        return true;
    }
    fs::read_dir(dir).is_ok_and(|entries| {
        entries.flatten().any(|entry| {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            name.ends_with(".safetensors")
                || PARTIAL_SUFFIXES
                    .iter()
                    .any(|suffix| name.ends_with(&format!(".safetensors{suffix}")))
        })
    })
}

fn has_any(dir: &Path, names: &[&str]) -> bool {
    names.iter().any(|name| dir.join(name).is_file())
}

/// vllm-metal v0.30.0 quant/awq_config.py: affine 4-bit GEMM AWQ only.
pub fn metal_awq_problem(dir: &Path) -> Option<String> {
    let config = match read_json(&dir.join("config.json"), MAX_CONFIG_BYTES) {
        Some(Ok(config)) => config,
        _ => return Some("cannot establish the local AWQ quantization configuration".into()),
    };
    let Some(quant) = config.get("quantization_config") else {
        return Some("AWQ checkpoint is missing quantization_config".into());
    };
    let bits = quant
        .get("bits")
        .or_else(|| quant.get("w_bit"))
        .and_then(Value::as_u64);
    let group = quant
        .get("group_size")
        .or_else(|| quant.get("q_group_size"))
        .and_then(Value::as_u64);
    let version = quant
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or("gemm");
    (bits != Some(4)
        || group != Some(128)
        || quant
            .get("zero_point")
            .is_some_and(|value| value != &Value::Bool(true))
        || !version.eq_ignore_ascii_case("gemm"))
    .then(|| {
        "vllm-metal AWQ requires bits=4, group_size=128, zero_point=true and version=gemm".into()
    })
}

/// The exact pinned mlx-lm loader repacks NVFP4 compressed tensors.
pub fn metal_compressed_tensors_problem(dir: &Path) -> Option<String> {
    match read_json(&dir.join("config.json"), MAX_CONFIG_BYTES) {
        Some(Ok(config)) if config.get("quantization_config")
            .and_then(|q| q.get("format")).and_then(Value::as_str) == Some("nvfp4-pack-quantized") => None,
        _ => Some("Metal compressed-tensors loading requires an evidenced nvfp4-pack-quantized configuration".into()),
    }
}

/// An adjacent config/tokenizer is the only GGUF companion binding the app
/// offers on Metal. Embedded GGUF tokens alone do not satisfy its MLX loader.
pub fn metal_gguf_problem(artifact: &ModelArtifact) -> Option<String> {
    let path = Path::new(&artifact.path);
    let check = || -> Result<(), String> {
        if path.extension().is_none_or(|extension| extension != "gguf") {
            return Err("vllm-metal requires a local file with the .gguf extension".into());
        }
        if path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| crate::model_names::parse_gguf_shard(name).is_some())
        {
            return Err(
                "vllm-metal does not load sharded GGUF files; merge the shards first".into(),
            );
        }
        let (facts, tensor_types) = crate::gguf::read_model_facts_and_tensor_types(path)?;
        if facts.split_count.is_some_and(|count| count > 1) {
            return Err("vllm-metal does not load sharded GGUF files".into());
        }
        let arch = artifact
            .architectures
            .first()
            .map(String::as_str)
            .unwrap_or("");
        if !["qwen2", "qwen3", "llama"].contains(&arch) {
            return Err(format!("vllm-metal GGUF supports only dense qwen2/qwen3/llama architectures, found '{arch}'"));
        }
        let dir = path.parent().ok_or("GGUF has no companion directory")?;
        let config = read_json(&dir.join("config.json"), MAX_CONFIG_BYTES)
            .ok_or("Metal GGUF requires matching config.json beside the weights")??;
        let model_type = config
            .get("model_type")
            .and_then(Value::as_str)
            .unwrap_or("");
        let companion_arch = if model_type == "mistral" {
            "llama"
        } else {
            model_type
        };
        if companion_arch != arch
            || object_has(
                &config,
                &[
                    "vision_config",
                    "audio_config",
                    "num_local_experts",
                    "num_experts",
                ],
            )
        {
            return Err("Metal GGUF companion config must match the dense weights architecture and contain no vision/audio/MoE model".into());
        }
        if !has_any(dir, &["tokenizer.json", "tokenizer.model", "spiece.model"])
            && !(dir.join("vocab.json").is_file() && dir.join("merges.txt").is_file())
        {
            return Err("Metal GGUF requires a matching local tokenizer beside the weights".into());
        }
        let tensors = tensor_types?;
        let mut names = BTreeSet::new();
        for (name, kind) in &tensors {
            if !names.insert(name.as_str()) {
                return Err(format!("duplicate GGUF tensor '{name}'"));
            }
            if [
                "attn_qkv",
                "ssm_",
                "_exps",
                "ffn_gate_inp",
                "mmproj",
                "mm.",
                "v.blk",
                "v.patch",
            ]
            .iter()
            .any(|marker| name.contains(marker))
            {
                return Err(format!(
                    "Metal GGUF rejects fused-QKV/SSM/MoE/vision tensor '{name}'"
                ));
            }
            // GGML tensor types, not the unrelated general.file_type enum.
            if ![0, 1, 2, 3, 8, 30].contains(kind)
                || (name.ends_with(".bias") && ![0, 1, 30].contains(kind))
            {
                return Err(format!("Metal GGUF rejects tensor type {kind} on '{name}'; supported: F32/F16/BF16/Q4_0/Q4_1/Q8_0"));
            }
        }
        if !names.contains("token_embd.weight")
            || !names.contains("output_norm.weight")
            || !names.iter().any(|name| name.starts_with("blk."))
        {
            return Err("Metal GGUF requires a complete dense decoder tensor table".into());
        }
        Ok(())
    };
    check().err()
}

fn object_has(config: &Value, keys: &[&str]) -> bool {
    keys.iter()
        .any(|key| config.get(*key).is_some_and(|value| !value.is_null()))
}

/// The modalities a Transformers-style configuration declares. Multimodal
/// configurations carry a sub-configuration or a placeholder token for each
/// input they encode; text-only configurations carry neither.
pub fn modalities_from_config(config: &Value, dir: Option<&Path>) -> Modalities {
    let text_config = config.get("text_config").unwrap_or(&Value::Null);
    let image = object_has(
        config,
        &[
            "vision_config",
            "vision_tower",
            "mm_vision_tower",
            "image_token_id",
            "image_token_index",
            "vision_feature_layer",
        ],
    ) || object_has(text_config, &["image_token_id", "image_token_index"]);
    // Omni models nest their encoders under `thinker_config`.
    let thinker = config.get("thinker_config").unwrap_or(&Value::Null);
    let audio = object_has(
        config,
        &[
            "audio_config",
            "audio_token_id",
            "audio_token_index",
            "audio_tower",
        ],
    ) || object_has(thinker, &["audio_config", "audio_token_index"]);
    let image = image || object_has(thinker, &["vision_config", "image_token_index"]);
    let video = object_has(config, &["video_token_id", "video_token_index"])
        || dir.is_some_and(|dir| dir.join("video_preprocessor_config.json").is_file());
    Modalities {
        text: true,
        image,
        audio,
        video,
    }
}

fn quantization_label(config: &Value) -> (ArtifactFormat, Option<String>) {
    if let Some(mlx) = config.get("quantization").filter(|value| value.is_object()) {
        let bits = mlx.get("bits").and_then(Value::as_u64);
        let group = mlx.get("group_size").and_then(Value::as_u64);
        let mode = mlx.get("mode").and_then(Value::as_str);
        let mut label = String::from("mlx");
        if let Some(bits) = bits {
            label.push_str(&format!(" {bits}-bit"));
        }
        if let Some(group) = group {
            label.push_str(&format!(" g{group}"));
        }
        if let Some(mode) = mode {
            label.push_str(&format!(" {mode}"));
        }
        return (ArtifactFormat::Mlx, Some(label));
    }
    let method = config
        .get("quantization_config")
        .and_then(|value| value.get("quant_method"))
        .and_then(Value::as_str)
        .map(str::to_ascii_lowercase);
    (ArtifactFormat::HfSafetensors, method)
}

/// Safetensors files present, total bytes, file count and whether any partial
/// download file is present.
fn weight_files(dir: &Path) -> (Vec<String>, u64, usize, bool) {
    let mut present = Vec::new();
    let mut partial = false;
    let mut size = 0;
    let mut count = 0;
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let lower = name.to_ascii_lowercase();
            if PARTIAL_SUFFIXES
                .iter()
                .any(|suffix| lower.ends_with(suffix))
            {
                partial = true;
                continue;
            }
            // Follow links: a Hugging Face cache snapshot is links into blobs.
            let Ok(metadata) = fs::metadata(entry.path()) else {
                continue;
            };
            if metadata.is_file() {
                count += 1;
                size += metadata.len();
                if lower.ends_with(".safetensors") && metadata.len() > 0 {
                    present.push(name);
                }
            }
        }
    }
    present.sort();
    (present, size, count, partial)
}

/// Inspect only Safetensors metadata, never tensor payloads or whole-file
/// digests. Download/update paths verify digests before publishing readiness.
fn inspect_safetensors_header(
    path: &Path,
    required_tensors: Option<&BTreeSet<String>>,
) -> Result<bool, String> {
    use std::io::Read;
    let mut file = fs::File::open(path).map_err(|error| error.to_string())?;
    let size = file.metadata().map_err(|error| error.to_string())?.len();
    let mut prefix = [0; 8];
    file.read_exact(&mut prefix)
        .map_err(|error| error.to_string())?;
    let length = safetensors_header_length(prefix, size)?;
    let mut bytes = vec![0; length];
    file.read_exact(&mut bytes)
        .map_err(|error| error.to_string())?;
    inspect_safetensors_metadata(&bytes, size, required_tensors)
}

pub(crate) fn safetensors_header_length(prefix: [u8; 8], size: u64) -> Result<usize, String> {
    let length = u64::from_le_bytes(prefix);
    if length == 0 || length > MAX_INDEX_BYTES || length > size.saturating_sub(8) {
        return Err("invalid or excessive Safetensors header length".into());
    }
    Ok(length as usize)
}

/// Validate bounded metadata against the declared file size, without reading
/// payloads. Native Mistral/Llama tensor names require a real conversion:
/// mlx-lm 9e6acca's llama sanitizer does not remap them, and the HF Mistral
/// converter also permutes q/k tensors for its RoPE layout.
pub(crate) fn inspect_safetensors_metadata(
    bytes: &[u8],
    size: u64,
    required_tensors: Option<&BTreeSet<String>>,
) -> Result<bool, String> {
    safetensors_header_length((bytes.len() as u64).to_le_bytes(), size)?;
    let header: Value = serde_json::from_slice(bytes).map_err(|error| error.to_string())?;
    let tensors = header
        .as_object()
        .ok_or("Safetensors header is not an object")?;
    let payload = size - 8 - bytes.len() as u64;
    let mut spans = Vec::with_capacity(tensors.len());
    for (name, tensor) in tensors {
        if name == "__metadata__" {
            if !tensor
                .as_object()
                .is_some_and(|values| values.values().all(Value::is_string))
            {
                return Err("invalid Safetensors metadata".into());
            }
            continue;
        }
        let bits: u64 = match tensor.get("dtype").and_then(Value::as_str) {
            Some(
                "BOOL" | "U8" | "I8" | "F8_E4M3" | "F8_E5M2" | "F8_E8M0" | "F8_E4M3FNUZ"
                | "F8_E5M2FNUZ",
            ) => 8,
            Some("U16" | "I16" | "F16" | "BF16") => 16,
            Some("U32" | "I32" | "F32") => 32,
            Some("U64" | "I64" | "F64") => 64,
            Some("F4") => 4,
            _ => return Err("invalid Safetensors tensor dtype".into()),
        };
        let elements = tensor
            .get("shape")
            .and_then(Value::as_array)
            .and_then(|shape| {
                shape
                    .iter()
                    .try_fold(1u64, |count, dim| count.checked_mul(dim.as_u64()?))
            })
            .ok_or("invalid Safetensors tensor shape")?;
        let expected = elements
            .checked_mul(bits)
            .filter(|bits| bits % 8 == 0)
            .map(|bits| bits / 8)
            .ok_or("invalid Safetensors tensor size")?;
        let offsets = tensor
            .get("data_offsets")
            .and_then(Value::as_array)
            .filter(|offsets| offsets.len() == 2)
            .ok_or("invalid Safetensors tensor offsets")?;
        let start = offsets[0]
            .as_u64()
            .ok_or("invalid Safetensors tensor offset")?;
        let end = offsets[1]
            .as_u64()
            .ok_or("invalid Safetensors tensor offset")?;
        if end > payload || end.checked_sub(start) != Some(expected) {
            return Err("Safetensors tensor data is truncated or malformed".into());
        }
        spans.push((start, end));
    }
    if spans.is_empty() {
        return Err("Safetensors header contains no tensors".into());
    }
    if required_tensors.is_some_and(|required| {
        required.len() != spans.len() || required.iter().any(|name| !tensors.contains_key(name))
    }) {
        return Err("Safetensors shard tensors do not match the weight index".into());
    }
    spans.sort_unstable();
    let mut end = 0;
    for (start, next) in spans {
        if start != end {
            return Err("Safetensors tensor offsets overlap or contain gaps".into());
        }
        end = next;
    }
    if end != payload {
        return Err("Safetensors tensor payload length is invalid".into());
    }
    Ok(tensors.keys().any(|name| {
        name == "tok_embeddings.weight"
            || name.strip_prefix("layers.").is_some_and(|rest| {
                rest.split_once('.').is_some_and(|(layer, parameter)| {
                    !layer.is_empty()
                        && layer.bytes().all(|byte| byte.is_ascii_digit())
                        && matches!(
                            parameter,
                            "attention.wq.weight"
                                | "attention.wk.weight"
                                | "attention.wv.weight"
                                | "attention.wo.weight"
                                | "attention_norm.weight"
                                | "ffn_norm.weight"
                                | "feed_forward.w1.weight"
                                | "feed_forward.w2.weight"
                                | "feed_forward.w3.weight"
                        )
                })
            })
    }))
}

fn missing_split_parts(present: &[String], missing: &mut Vec<String>) {
    let mut checked = BTreeSet::new();
    for name in present {
        let Some(parts) = crate::model_names::parse_safetensors_shard_raw(name) else {
            continue;
        };
        if parts.index == 0 || parts.index > parts.total || parts.total > 50_000 {
            missing.push(format!("{name} (invalid split weight group)"));
            continue;
        }
        if checked.insert((parts.base, parts.total, parts.width)) {
            for part in 1..=parts.total {
                let required = parts.format_part(part);
                if present.binary_search(&required).is_err() {
                    missing.push(required);
                }
            }
        }
    }
}

fn hf_cache_revision(dir: &Path) -> Option<(String, String)> {
    let revision = dir.file_name()?.to_str()?;
    if revision.len() != 40 || !revision.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let snapshots = dir.parent()?;
    if snapshots.file_name()? != "snapshots" {
        return None;
    }
    let repo = snapshots.parent()?.file_name()?.to_str()?;
    let repository = repo.strip_prefix("models--")?.replacen("--", "/", 1);
    Some((revision.to_owned(), repository))
}

/// A card title is a display label only. It never grants repository provenance,
/// ownership, revision, loader support or readiness to a local snapshot.
fn declared_snapshot_name(dir: &Path) -> Option<String> {
    use std::io::Read;
    const LIMIT: u64 = 64 * 1024;
    let file = fs::File::open(dir.join("README.md")).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(LIMIT + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > LIMIT {
        return None;
    }
    let text = std::str::from_utf8(&bytes)
        .ok()?
        .trim_start_matches('\u{feff}');
    let mut frontmatter = false;
    let mut fence: Option<(u8, usize)> = None;
    for (index, line) in text.lines().enumerate() {
        // Indented code examples cannot declare the model card's heading.
        if line.starts_with("    ") || line.starts_with('\t') {
            continue;
        }
        let line = line.trim();
        if index == 0 && line == "---" {
            frontmatter = true;
            continue;
        }
        if frontmatter {
            if line == "---" || line == "..." {
                frontmatter = false;
            }
            continue;
        }
        let delimiter = line
            .as_bytes()
            .first()
            .copied()
            .filter(|byte| matches!(byte, b'`' | b'~'));
        let count = delimiter.map_or(0, |byte| {
            line.bytes().take_while(|next| *next == byte).count()
        });
        if let Some((byte, length)) = fence {
            if delimiter == Some(byte) && count >= length && line[count..].trim().is_empty() {
                fence = None;
            }
            continue;
        }
        if count >= 3 {
            fence = Some((delimiter?, count));
            continue;
        }
        let Some(title) = line.strip_prefix("# ") else {
            continue;
        };
        let (publisher, model) = title.trim().split_once('/')?;
        let component = |part: &str| {
            !part.is_empty()
                && part.len() <= 128
                && part.starts_with(|first: char| first.is_ascii_alphanumeric())
                && !part.contains("..")
                && part
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || "._-".contains(ch))
        };
        return (component(publisher) && component(model)).then(|| model.to_owned());
    }
    None
}

/// Display-only identity for a selected group. Source paths, not normalized
/// local filenames, keep alternatives and variant folders distinguishable.
fn selected_display_name(manifest: &SnapshotManifest) -> Option<String> {
    let selected = manifest.selected_entrypoint()?;
    let group = manifest
        .files
        .iter()
        .find(|file| file.repository_path().ends_with(".safetensors.index.json"))
        .map(|file| file.repository_path().strip_suffix(".index.json").unwrap())
        .unwrap_or(selected);
    let identity = crate::model_names::strip_shard_suffix(group);
    let base = manifest.repository.rsplit('/').next()?;
    Some(format!("{base} · {identity}"))
}

pub(crate) fn has_opaque_snapshot_name(dir: &Path) -> bool {
    dir.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.len() == 40 && name.bytes().all(|byte| byte.is_ascii_hexdigit()))
        && dir
            .parent()
            .and_then(Path::file_name)
            .is_some_and(|part| part == "snapshots")
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct SnapshotDisplayName {
    pub name: String,
    pub selected: bool,
}

/// Resolve display metadata only. This path deliberately never opens weights;
/// session/topbar labels must not trigger tensor validation or digest work.
pub fn snapshot_display_name(dir: &Path) -> Option<SnapshotDisplayName> {
    if let Ok(Some(manifest)) =
        crate::discover::read_snapshot_manifest_for_inspection(&dir.join(SNAPSHOT_MANIFEST))
    {
        if let Some(name) = selected_display_name(&manifest) {
            return Some(SnapshotDisplayName {
                name,
                selected: true,
            });
        }
        return manifest
            .repository
            .rsplit('/')
            .next()
            .map(|name| SnapshotDisplayName {
                name: name.to_owned(),
                selected: false,
            });
    }
    if let Some((_, repository)) = hf_cache_revision(dir) {
        return repository
            .rsplit('/')
            .next()
            .map(|name| SnapshotDisplayName {
                name: name.to_owned(),
                selected: false,
            });
    }
    has_opaque_snapshot_name(dir)
        .then(|| declared_snapshot_name(dir))
        .flatten()
        .map(|name| SnapshotDisplayName {
            name,
            selected: false,
        })
}

/// Inspect a snapshot directory. Never fails: unreadable parts become notes
/// and missing files, so an unknown artifact stays visible in the library.
pub fn inspect_snapshot(dir: &Path) -> ModelArtifact {
    let mut notes = Vec::new();
    let mut missing = Vec::new();
    let snapshot_manifest =
        crate::discover::read_snapshot_manifest_for_inspection(&dir.join(SNAPSHOT_MANIFEST));
    let selected = snapshot_manifest
        .as_ref()
        .ok()
        .and_then(|manifest| manifest.as_ref())
        .is_some_and(|manifest| manifest.selected_file.is_some());
    let name = dir
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_default();
    let config = match read_json(&dir.join("config.json"), MAX_CONFIG_BYTES) {
        Some(Ok(value)) if value.is_object() => value,
        Some(Ok(_)) => {
            missing.push("config.json (expected a JSON object)".into());
            Value::Null
        }
        Some(Err(error)) => {
            notes.push(error);
            missing.push("config.json (invalid JSON)".into());
            Value::Null
        }
        None => {
            missing.push("config.json".into());
            Value::Null
        }
    };
    let (mut format, quantization) = if config.is_null() {
        (ArtifactFormat::Unknown, None)
    } else {
        quantization_label(&config)
    };
    let architectures: Vec<String> = config
        .get("architectures")
        .and_then(Value::as_array)
        .map(|values| {
            values
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let model_type = config
        .get("model_type")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let (present, size, file_count, partial) = weight_files(dir);
    let mut incomplete = partial;
    let mut indexed_weights = None;
    match read_json(&dir.join("model.safetensors.index.json"), MAX_INDEX_BYTES) {
        Some(Ok(index)) => {
            let required = index
                .get("weight_map")
                .and_then(Value::as_object)
                .map(|map| {
                    map.values()
                        .filter_map(Value::as_str)
                        .collect::<BTreeSet<&str>>()
                })
                .unwrap_or_default();
            let valid = index
                .get("weight_map")
                .and_then(Value::as_object)
                .is_some_and(|map| {
                    !map.is_empty()
                        && map.values().all(|value| {
                            value.as_str().is_some_and(|name| {
                                !name.is_empty()
                                    && name.ends_with(".safetensors")
                                    && !name.contains(['/', '\\', '\0', ':'])
                                    && name != "."
                                    && name != ".."
                            })
                        })
                });
            if !valid {
                missing.push("model.safetensors.index.json (invalid weight_map)".into());
            }
            if selected {
                let mut weights: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
                if let Some(map) = index.get("weight_map").and_then(Value::as_object) {
                    for (tensor, file) in map {
                        if let Some(file) = file.as_str() {
                            weights
                                .entry(file.to_owned())
                                .or_default()
                                .insert(tensor.clone());
                        }
                    }
                }
                indexed_weights = Some(weights);
            }
            for file in required {
                if present
                    .binary_search_by(|name| name.as_str().cmp(file))
                    .is_err()
                {
                    missing.push(file.to_owned());
                }
            }
        }
        Some(Err(error)) => {
            notes.push(error);
            missing.push("model.safetensors.index.json (invalid JSON)".into());
        }
        None if present.is_empty() => missing.push("*.safetensors".into()),
        None => {}
    }
    let has_tokenizer = has_any(
        dir,
        &[
            "tokenizer.json",
            "tokenizer.model",
            "tiktoken.model",
            "spiece.model",
            "sentencepiece.bpe.model",
            "vocab.txt",
        ],
    ) || (dir.join("vocab.json").is_file() && dir.join("merges.txt").is_file());
    if !has_tokenizer && !config.is_null() {
        missing.push("tokenizer.json".into());
    }
    let has_processor = has_any(
        dir,
        &[
            "preprocessor_config.json",
            "processor_config.json",
            "video_preprocessor_config.json",
        ],
    );
    let has_chat_template = has_any(dir, &["chat_template.json", "chat_template.jinja"])
        || read_json(&dir.join("tokenizer_config.json"), MAX_CONFIG_BYTES)
            .and_then(Result::ok)
            .is_some_and(|value| {
                let Some(template) = value.get("chat_template") else {
                    return false;
                };
                match template {
                    Value::String(text) => !text.trim().is_empty(),
                    Value::Array(templates) => templates.iter().any(|item| {
                        item.get("template")
                            .and_then(Value::as_str)
                            .is_some_and(|text| !text.trim().is_empty())
                    }),
                    Value::Object(templates) => templates
                        .values()
                        .any(|item| item.as_str().is_some_and(|text| !text.trim().is_empty())),
                    _ => false,
                }
            });
    let mut modalities = if config.is_null() {
        Modalities::default()
    } else {
        modalities_from_config(&config, Some(dir))
    };
    if (modalities.image || modalities.video || modalities.audio) && !has_processor {
        notes.push(
            "the configuration declares non-text inputs but no processor configuration is present"
                .into(),
        );
    }
    let embedding = has_any(dir, &["sentence_bert_config.json", "modules.json"])
        || model_type
            .as_deref()
            .is_some_and(|kind| kind.contains("embedding"))
        || architectures
            .iter()
            .any(|architecture| architecture.to_lowercase().contains("embedding"));
    if embedding {
        modalities = Modalities::text_only();
    }
    let mut revision = None;
    let mut repository = None;
    let mut selected_file = None;
    let mut selected_weight_files = None;
    let mut selected_name = None;
    let mut ownership = "external";
    if let Some((rev, repo)) = hf_cache_revision(dir) {
        revision = Some(rev);
        repository = Some(repo);
        ownership = "hf-cache";
    }
    match snapshot_manifest {
        Ok(Some(manifest)) => {
            ownership = "app";
            selected_name = selected_display_name(&manifest);
            incomplete |= !manifest.complete;
            let root = dir.canonicalize().ok();
            for file in &manifest.files {
                let path = crate::relative_path::join_relative(dir, &file.path);
                let contained = root.as_ref().is_some_and(|root| {
                    path.canonicalize()
                        .is_ok_and(|resolved| resolved.starts_with(root))
                });
                match fs::symlink_metadata(&path) {
                    Ok(metadata)
                        if metadata.is_file() && contained && metadata.len() == file.size =>
                    {
                        if selected && file.path.ends_with(".safetensors") {
                            let tensors = indexed_weights
                                .as_ref()
                                .and_then(|weights| weights.get(&file.path));
                            match inspect_safetensors_header(&path, tensors) {
                                Ok(true) => {
                                    format = ArtifactFormat::Unknown;
                                    notes.push(format!("{} uses native Mistral/Llama tensors; convert the tensor names, q/k RoPE layout and configuration to Hugging Face/MLX before loading", file.repository_path()));
                                }
                                Ok(false) => {}
                                Err(error) => {
                                    incomplete = true;
                                    missing.push(format!(
                                        "{} (invalid Safetensors header)",
                                        file.path
                                    ));
                                    notes.push(format!("{}: {error}", file.path));
                                }
                            }
                        }
                        if selected && file.path.ends_with(".json") {
                            if let Err(error) = validate_loading_json(&path, &file.path) {
                                missing.push(format!("{} (invalid loading JSON)", file.path));
                                notes.push(error);
                            }
                        }
                    }
                    Ok(_) => {
                        incomplete = true;
                        missing.push(file.path.clone());
                        notes.push(format!(
                            "{} is not a contained regular file with the downloaded size",
                            file.path
                        ));
                    }
                    Err(_) => missing.push(file.path.clone()),
                }
            }
            if selected {
                missing_split_parts(&present, &mut missing);
                if let Some(required) = &indexed_weights {
                    let weights: BTreeSet<&str> = manifest
                        .files
                        .iter()
                        .filter(|file| file.path.ends_with(".safetensors"))
                        .map(|file| file.path.as_str())
                        .collect();
                    if required.len() != weights.len()
                        || !required.keys().all(|name| weights.contains(name.as_str()))
                    {
                        missing.push("model.safetensors.index.json (weight_map does not match selected weights)".into());
                    }
                }
            }
            selected_file = manifest.selected_entrypoint().map(str::to_owned);
            if selected {
                let mut members: Vec<String> = manifest
                    .weight_members()
                    .map(|file| file.repository_path().to_owned())
                    .collect();
                members.sort_unstable();
                selected_weight_files = Some(members);
            }
            revision = Some(manifest.revision);
            repository = Some(manifest.repository);
        }
        Err(error) => {
            incomplete = true;
            notes.push(error.message);
        }
        Ok(None) => {}
    }
    // Preserve user-chosen folder names and established repository naming. Only
    // an otherwise opaque revision label may use the repository the manifest or
    // HF cache layout records, or an explicitly declared title.
    let name = if let Some(selected_name) = selected_name {
        selected_name
    } else if has_opaque_snapshot_name(dir) {
        match &repository {
            Some(repository) => {
                crate::model_names::repository_display_name(repository).unwrap_or(name)
            }
            None => declared_snapshot_name(dir).unwrap_or(name),
        }
    } else {
        name
    };
    missing.sort();
    missing.dedup();
    if format == ArtifactFormat::HfSafetensors && architectures.is_empty() && model_type.is_none() {
        format = ArtifactFormat::Unknown;
    }
    ModelArtifact {
        path: dir.to_string_lossy().into_owned(),
        name,
        format,
        role: if embedding {
            ArtifactRole::Embedding
        } else {
            ArtifactRole::Model
        },
        size_bytes: size,
        file_count,
        architectures,
        model_type,
        quantization,
        has_tokenizer,
        has_processor,
        has_chat_template,
        modalities,
        missing,
        incomplete,
        revision,
        repository,
        selected_file,
        selected_weight_files,
        ownership,
        notes,
    }
}

/// Inspect a GGUF file. Projector files describe the modalities they encode.
pub fn inspect_gguf(path: &Path, size_bytes: u64, missing_shards: &[usize]) -> ModelArtifact {
    // A split model is listed once, by its first shard; its name omits the
    // `-00001-of-00004` part. The path still selects the first shard.
    let file_name = path
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_default();
    let name = crate::model_names::strip_shard_suffix(&file_name);
    let mut notes = Vec::new();
    let metadata = crate::gguf::read_metadata(path)
        .map_err(|error| notes.push(error))
        .ok();
    let identified = metadata.is_some();
    let architecture = metadata
        .as_ref()
        .and_then(|value| value.architecture.clone());
    let projector =
        architecture.as_deref() == Some("clip") || name.to_ascii_lowercase().contains("mmproj");
    let mut modalities = if identified {
        Modalities::text_only()
    } else {
        Modalities::default()
    };
    if identified && projector {
        modalities = match crate::gguf::read_projector_modalities(path) {
            Ok(found) => Modalities {
                text: false,
                image: found.vision.unwrap_or(found.audio.is_none()),
                audio: found.audio.unwrap_or(false),
                video: false,
            },
            Err(error) => {
                notes.push(error);
                Modalities::default()
            }
        };
    }
    ModelArtifact {
        path: path.to_string_lossy().into_owned(),
        name,
        format: if identified {
            ArtifactFormat::Gguf
        } else {
            ArtifactFormat::Unknown
        },
        role: if projector {
            ArtifactRole::Projector
        } else {
            ArtifactRole::Model
        },
        size_bytes,
        file_count: 1,
        architectures: architecture.into_iter().collect(),
        model_type: metadata.as_ref().and_then(|value| value.model_type.clone()),
        quantization: metadata.and_then(|value| value.quantization),
        has_tokenizer: identified,
        has_processor: identified && projector,
        has_chat_template: identified,
        modalities,
        missing: missing_shards
            .iter()
            .map(|index| format!("shard {index}"))
            .collect(),
        incomplete: false,
        revision: None,
        repository: None,
        selected_file: None,
        selected_weight_files: None,
        ownership: "external",
        notes,
    }
}

/// Every file a snapshot directory owns, for deletion. Links into a shared
/// cache are listed as links; their targets are never included.
pub fn snapshot_files(dir: &Path) -> Vec<PathBuf> {
    fs::read_dir(dir)
        .map(|entries| entries.flatten().map(|entry| entry.path()).collect())
        .unwrap_or_default()
}

#[cfg(test)]
#[path = "artifacts_tests.rs"]
mod tests;
