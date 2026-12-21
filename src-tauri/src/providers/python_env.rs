//! Installation, registration and probing of Python-based engine runtimes.
//!
//! A runtime is either *managed* - an isolated virtual environment AioLM
//! created and owns under its runtimes folder - or *external* - an existing
//! interpreter the user explicitly selected. Nothing here ever runs `pip`
//! against an interpreter AioLM does not own, and a removal of an external
//! runtime forgets the registration without touching the environment.
//!
//! The package versions offered for managed installs are the ones whose
//! command line and HTTP protocol were checked against upstream source:
//! Linux vLLM v0.31.0, macOS vllm-metal v0.30.0 with matching vLLM core,
//! and mlx-vlm v0.7.6. Standard engines accept other installed versions once
//! probed; Metal additionally enforces the checked plugin/core and native ABI.
//! Standard managed installs accept binary wheels only; missing wheels fail
//! explicitly instead of running source-build hooks.
use super::{metal_env, ProviderId};
use crate::error::{AppError, ErrorKind};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime};

pub(crate) const MANIFEST: &str = "aiolm-provider-runtime.json";
pub(crate) const MANIFEST_FORMAT: u32 = 1;
const PROBE_TIMEOUT: Duration = Duration::from_secs(180);
const PROBE_OUTPUT_CAP: usize = 1024 * 1024;
const HELP_DIAGNOSTIC_CHARS: usize = 1024;
const INSTALL_TIMEOUT: Duration = Duration::from_secs(3 * 60 * 60);
const MAX_ID_LEN: usize = 64;
const LAUNCH_PROBE_CACHE_TTL: Duration = Duration::from_secs(300);
const MAX_LAUNCH_PROBE_CACHE_ENTRIES: usize = 32;

#[derive(Clone, PartialEq, Eq)]
struct LaunchProbeSignature {
    manifest_path: PathBuf,
    manifest_meta: (u64, u128),
    python_path: PathBuf,
    python_meta: (u64, u128),
    probed_at: Instant,
}

static LAUNCH_PROBE_CACHE: LazyLock<Mutex<HashMap<(ProviderId, String), LaunchProbeSignature>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn launch_file_meta(path: &Path) -> Option<(u64, u128)> {
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|time| time.as_nanos())
        .unwrap_or_default();
    Some((metadata.len(), modified))
}

pub(crate) fn invalidate_launch_probe_cache(provider: ProviderId, id: &str) {
    if let Ok(mut cache) = LAUNCH_PROBE_CACHE.lock() {
        cache.remove(&(provider, id.to_owned()));
    }
}

pub(crate) fn is_launch_probe_fresh(provider: ProviderId, id: &str) -> bool {
    let Ok(dir) = runtime_dir(provider, id) else {
        return false;
    };
    let manifest_path = dir.join(MANIFEST);
    let Some(manifest_meta) = launch_file_meta(&manifest_path) else {
        invalidate_launch_probe_cache(provider, id);
        return false;
    };
    let (python_path, expected_python_meta) = {
        let Ok(cache) = LAUNCH_PROBE_CACHE.lock() else {
            return false;
        };
        let Some(entry) = cache.get(&(provider, id.to_owned())) else {
            return false;
        };
        if entry.probed_at.elapsed() > LAUNCH_PROBE_CACHE_TTL
            || entry.manifest_path != manifest_path
            || entry.manifest_meta != manifest_meta
        {
            return false;
        }
        (entry.python_path.clone(), entry.python_meta)
    };
    if launch_file_meta(&python_path) != Some(expected_python_meta) {
        invalidate_launch_probe_cache(provider, id);
        return false;
    }
    let Ok(manifest) = read(provider, id) else {
        invalidate_launch_probe_cache(provider, id);
        return false;
    };
    let healthy = Path::new(&manifest.python) == python_path
        && manifest
            .probe
            .as_ref()
            .is_some_and(|probe| !probe.version.trim().is_empty() && probe.errors.is_empty());
    if !healthy {
        invalidate_launch_probe_cache(provider, id);
    }
    healthy
}

pub(crate) fn record_launch_probe_fresh(
    provider: ProviderId,
    id: &str,
    manifest: &PythonRuntimeManifest,
) {
    let healthy = manifest
        .probe
        .as_ref()
        .is_some_and(|probe| !probe.version.trim().is_empty() && probe.errors.is_empty());
    if !healthy {
        invalidate_launch_probe_cache(provider, id);
        return;
    }
    let Ok(dir) = runtime_dir(provider, id) else {
        return;
    };
    let manifest_path = dir.join(MANIFEST);
    let Some(manifest_meta) = launch_file_meta(&manifest_path) else {
        invalidate_launch_probe_cache(provider, id);
        return;
    };
    let python_path = PathBuf::from(&manifest.python);
    let Some(python_meta) = launch_file_meta(&python_path) else {
        invalidate_launch_probe_cache(provider, id);
        return;
    };
    if let Ok(mut cache) = LAUNCH_PROBE_CACHE.lock() {
        cache.retain(|_, entry| entry.probed_at.elapsed() <= LAUNCH_PROBE_CACHE_TTL);
        let key = (provider, id.to_owned());
        if !cache.contains_key(&key) && cache.len() >= MAX_LAUNCH_PROBE_CACHE_ENTRIES {
            if let Some(oldest) = cache
                .iter()
                .min_by_key(|(_, entry)| entry.probed_at)
                .map(|(k, _)| k.clone())
            {
                cache.remove(&oldest);
            }
        }
        cache.insert(
            key,
            LaunchProbeSignature {
                manifest_path,
                manifest_meta,
                python_path,
                python_meta,
                probed_at: Instant::now(),
            },
        );
    }
}

pub const VLLM_PINNED_VERSION: &str = "0.31.0";
pub const MLX_VLM_PINNED_VERSION: &str = "0.7.6";

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum InstallationKind {
    Managed,
    External,
}

impl InstallationKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Managed => "managed",
            Self::External => "external",
        }
    }
}

/// What a probe of the installed package reported. Every list comes from the
/// installed version itself; none of it is inferred from the package name.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct ProbeRecord {
    pub version: String,
    /// Empty in pre-variant manifests; equivalent to `standard`.
    pub variant: String,
    pub metal_version: String,
    pub python_version: String,
    pub python_arch: String,
    pub python_implementation: String,
    pub python_abi: String,
    pub platform_system: String,
    pub macos_version: String,
    pub platform_class: String,
    pub imported_version: String,
    pub imported_metal_version: String,
    pub mlx_version: String,
    pub metal_available: bool,
    pub metal_native_importable: bool,
    pub package_versions: BTreeMap<String, String>,
    pub metal_model_types: Vec<String>,
    pub metal_embedding_model_types: Vec<String>,
    pub metal_multimodal_model_types: Vec<String>,
    pub metal_transcription_model_types: Vec<String>,
    pub metal_translation_model_types: Vec<String>,
    pub metal_transcription_scan: u32,
    pub metal_stt_extras: bool,
    pub metal_ffmpeg: bool,
    /// Installed loader scan; 0 means no Metal capability evidence.
    pub metal_registry_scan: u32,
    pub metal_gguf: bool,
    /// `cuda`, `rocm`, `cpu`, `xpu`, `metal`, ... as the engine reports it.
    pub accelerator: String,
    /// vLLM: `ModelRegistry.get_supported_archs()`.
    pub architectures: Vec<String>,
    pub generation_architectures: Vec<String>,
    pub embedding_architectures: Vec<String>,
    pub multimodal_architectures: Vec<String>,
    pub transcription_architectures: Vec<String>,
    pub transcription_only_architectures: Vec<String>,
    pub translation_architectures: Vec<String>,
    pub transcription_scan: u32,
    /// mlx-vlm: `mlx_vlm.models` package names.
    pub model_types: Vec<String>,
    /// mlx-vlm: `mlx_vlm.utils.MODEL_REMAPPING`.
    pub model_type_aliases: BTreeMap<String, String>,
    pub embedding_model_type_aliases: BTreeMap<String, String>,
    /// mlx-vlm: packages whose `config.py` declares an audio configuration.
    pub audio_model_types: Vec<String>,
    /// mlx-vlm: packages whose sources use `pooling.EmbeddingOutput`.
    pub embedding_model_types: Vec<String>,
    /// mlx-vlm: packages that set `is_image_generation_model = True`.
    pub image_generation_model_types: Vec<String>,
    /// Version of the source scan that filled the three lists above; 0 when
    /// the record predates it, in which case those lists say nothing. Saved
    /// with the manifest so the lists keep their meaning after a reload.
    pub package_scan: u32,
    pub server_flags: Vec<String>,
    pub errors: Vec<String>,
    pub probed_at: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct PythonRuntimeManifest {
    pub format: u32,
    pub provider: ProviderId,
    pub id: String,
    pub kind: InstallationKind,
    /// Interpreter that runs the engine. Managed: the venv interpreter.
    pub python: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub probe: Option<ProbeRecord>,
}

impl PythonRuntimeManifest {
    /// Reasons this runtime cannot be launched as it stands. Missing files and
    /// failed probes are readiness problems, never compatibility verdicts.
    pub fn problems(&self) -> Vec<String> {
        let mut problems = Vec::new();
        if !Path::new(&self.python).is_file() {
            problems.push(format!("Python interpreter is missing: {}", self.python));
        }
        match &self.probe {
            None => problems.push("the runtime has not been probed yet".into()),
            Some(probe) if probe.version.is_empty() => problems.push(format!(
                "{} is not importable from this interpreter{}",
                package_name(self.provider),
                probe
                    .errors
                    .first()
                    .map(|error| format!(": {error}"))
                    .unwrap_or_default()
            )),
            Some(probe) => {
                problems.extend(probe.errors.iter().cloned());
                if self.provider == ProviderId::Vllm {
                    problems.extend(metal_env::probe_problems(probe));
                    if probe.variant == metal_env::VARIANT
                        && !metal_env::eligible(
                            std::env::consts::OS,
                            std::env::consts::ARCH,
                            &super::host_macos_version(),
                        )
                    {
                        problems.push(metal_env::REQUIREMENTS.into());
                    }
                    if cfg!(target_os = "macos") && probe.variant != metal_env::VARIANT {
                        problems.push("macOS vLLM requires a probed vllm-metal runtime".into());
                    }
                }
            }
        }
        problems
    }
}

pub fn package_name(provider: ProviderId) -> &'static str {
    match provider {
        ProviderId::Vllm => "vllm",
        ProviderId::MlxVlm => "mlx-vlm",
        ProviderId::Llama => "llama.cpp",
        ProviderId::Custom(_) => "external",
    }
}

pub fn pinned_version(provider: ProviderId) -> Option<&'static str> {
    match provider {
        ProviderId::Vllm if managed_metal(provider) => Some(metal_env::VERSION),
        ProviderId::Vllm => Some(VLLM_PINNED_VERSION),
        ProviderId::MlxVlm => Some(MLX_VLM_PINNED_VERSION),
        ProviderId::Llama | ProviderId::Custom(_) => None,
    }
}

fn managed_metal(provider: ProviderId) -> bool {
    provider == ProviderId::Vllm && cfg!(target_os = "macos")
}

pub fn providers_root() -> PathBuf {
    crate::runtime::runtimes_root().join("providers")
}

fn provider_root(provider: ProviderId) -> PathBuf {
    providers_root().join(provider.as_str())
}

pub fn validate_id(id: &str) -> Result<(), AppError> {
    if id.is_empty()
        || id.len() > MAX_ID_LEN
        || !id
            .chars()
            .all(|value| value.is_ascii_lowercase() || value.is_ascii_digit() || value == '-')
        || id.starts_with('-')
    {
        return Err(AppError::validation(format!("invalid runtime id: {id}")));
    }
    Ok(())
}

fn runtime_dir(provider: ProviderId, id: &str) -> Result<PathBuf, AppError> {
    validate_id(id)?;
    Ok(provider_root(provider).join(id))
}

pub fn managed_id(version: &str) -> String {
    let slug = version
        .chars()
        .map(|value| {
            if value.is_ascii_alphanumeric() {
                value.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect::<String>();
    let mut id = format!("managed-{}", slug.trim_matches('-'));
    id.truncate(MAX_ID_LEN);
    id
}

pub fn managed_variant_id(version: &str, variant: &str) -> String {
    if variant == metal_env::VARIANT {
        format!("managed-vllm-metal-{}", version.replace('.', "-"))
    } else {
        managed_id(version)
    }
}

/// External ids are derived from the interpreter path so registering the same
/// interpreter twice updates one entry instead of duplicating it.
pub fn external_id(python: &Path) -> String {
    use sha2::{Digest, Sha256};
    let hash = Sha256::digest(python.to_string_lossy().as_bytes());
    format!("external-{:x}", hash)[..57].to_owned()
}

pub fn read(provider: ProviderId, id: &str) -> Result<PythonRuntimeManifest, AppError> {
    let path = runtime_dir(provider, id)?.join(MANIFEST);
    let raw = fs::read_to_string(&path).map_err(|error| {
        AppError::new(
            AppError::from_io(&error).kind,
            format!(
                "{} runtime '{id}' is not installed ({error})",
                provider.server()
            ),
        )
    })?;
    let manifest: PythonRuntimeManifest = serde_json::from_str(&raw).map_err(|error| {
        AppError::validation(format!(
            "runtime manifest {} is invalid: {error}",
            path.display()
        ))
    })?;
    if manifest.provider != provider || manifest.id != id || manifest.format != MANIFEST_FORMAT {
        return Err(AppError::validation(format!(
            "runtime manifest {} does not describe {} runtime '{id}'",
            path.display(),
            provider.server()
        )));
    }
    Ok(manifest)
}

fn write(manifest: &PythonRuntimeManifest, dir: &Path) -> Result<(), AppError> {
    invalidate_launch_probe_cache(manifest.provider, &manifest.id);
    fs::create_dir_all(dir)
        .map_err(|error| format!("failed to create {}: {error}", dir.display()))?;
    let bytes = serde_json::to_vec_pretty(manifest).map_err(|error| error.to_string())?;
    crate::config::atomic_write(&dir.join(MANIFEST), &bytes)
}

pub fn list(provider: ProviderId) -> Vec<PythonRuntimeManifest> {
    let Ok(entries) = fs::read_dir(provider_root(provider)) else {
        return Vec::new();
    };
    let mut out = entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter_map(|entry| {
            let id = entry.file_name().to_string_lossy().into_owned();
            validate_id(&id).ok()?;
            read(provider, &id).ok()
        })
        .collect::<Vec<_>>();
    out.sort_by(|left, right| left.id.cmp(&right.id));
    out
}

pub(super) fn venv_python(venv: &Path) -> PathBuf {
    if cfg!(windows) {
        venv.join("Scripts").join("python.exe")
    } else {
        venv.join("bin").join("python")
    }
}

/// The environment a Python engine process receives: the same cleared base as
/// llama.cpp runtimes, never the user's whole shell environment.
pub fn engine_environment() -> Vec<(OsString, OsString)> {
    engine_environment_from(crate::runtime::child_environment())
}

fn engine_environment_from(
    mut environment: Vec<(OsString, OsString)>,
) -> Vec<(OsString, OsString)> {
    // Keep plugin selection and Metal execution defaults under app control.
    // Prefix filtering also protects this contract if the base allowlist grows.
    environment.retain(|(key, _)| {
        let key = key.to_string_lossy().to_ascii_uppercase();
        !key.starts_with("VLLM_") && !key.starts_with("MLX_")
    });
    for name in [
        "PYTHONPATH",
        "PYTHONHOME",
        "PYTHONSTARTUP",
        "PIP_REQUIRE_VIRTUALENV",
    ] {
        environment.retain(|(key, _)| key != name);
    }
    // Hugging Face downloads by an engine would bypass the app's own model
    // management; models are always given as local directories instead.
    environment.push(("HF_HUB_OFFLINE".into(), "1".into()));
    environment.push(("TRANSFORMERS_OFFLINE".into(), "1".into()));
    environment.push(("PYTHONUNBUFFERED".into(), "1".into()));
    environment
}

fn interpreter_flags(kind: InstallationKind) -> &'static [&'static str] {
    // A managed venv is fully isolated. An external interpreter keeps its own
    // site configuration, which is how the user installed the engine into it.
    match kind {
        InstallationKind::Managed => &["-I"],
        InstallationKind::External => &[],
    }
}

fn configure_server_help_output(command: &mut std::process::Command) {
    // Help is captured as strict UTF-8, including on Windows locale-encoded
    // pipes. -I ignores PYTHON* settings, so managed help needs the flag;
    // external help also needs the stream override if its environment grows.
    command
        .args(["-X", "utf8"])
        .env("PYTHONIOENCODING", "utf-8");
}

const VLLM_PROBE: &str = include_str!("python/vllm_probe.py");

const MLX_VLM_PROBE: &str = include_str!("python/mlx_probe.py");

fn probe_script(provider: ProviderId) -> String {
    match provider {
        ProviderId::Vllm => format!(
            "{}\n{VLLM_PROBE}\n{}\n{}\nprint('AIOLM_PROBE=' + json.dumps(out))\n",
            include_str!("python/portable_source_probe.py"),
            include_str!("python/vllm_speech_capabilities.py"),
            include_str!("python/metal_capabilities.py")
        ),
        _ => MLX_VLM_PROBE.into(),
    }
}

/// Extract the probe record from interpreter output. Engines may print
/// warnings to stdout while importing; only the marked line is trusted.
pub fn parse_probe_output(stdout: &str) -> Result<ProbeRecord, String> {
    let line = stdout
        .lines()
        .rev()
        .find_map(|line| line.trim().strip_prefix("AIOLM_PROBE="))
        .ok_or("the interpreter did not report a probe result")?;
    let mut record: ProbeRecord =
        serde_json::from_str(line).map_err(|error| format!("invalid probe result: {error}"))?;
    record.errors.truncate(16);
    for error in &mut record.errors {
        *error = error.chars().take(500).collect();
    }
    record.probed_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or_default();
    Ok(record)
}

/// Keep a short cause of failed help in the readiness error. Redact before
/// bounding so a cut cannot expose
/// the value of a credential whose label was outside the retained excerpt.
fn server_help_diagnostic(output: &crate::procutil::CaptureReport) -> String {
    let (stream, bytes) = if output.stderr.bytes.is_empty() {
        ("stdout", &output.stdout.bytes)
    } else {
        ("stderr", &output.stderr.bytes)
    };
    let text = crate::process_output::strip_ansi(&String::from_utf8_lossy(bytes));
    let text = text
        .lines()
        .map(|line| {
            let line = line
                .chars()
                .filter(|ch| !ch.is_control())
                .collect::<String>();
            let lower = line.to_ascii_lowercase();
            let credential = [
                "authorization",
                "api-key",
                "api_key",
                "password",
                "secret",
                "token",
                "credential",
                "access_key",
                "private_key",
                "bearer ",
            ]
            .iter()
            .any(|marker| lower.contains(marker));
            let environment = line.split_whitespace().any(|word| {
                word.split_once('=').is_some_and(|(name, _)| {
                    !name.is_empty()
                        && name.bytes().any(|ch| ch.is_ascii_uppercase())
                        && name
                            .bytes()
                            .all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit() || ch == b'_')
                })
            });
            if credential || environment || (line.contains("://") && line.contains('@')) {
                "[REDACTED]".into()
            } else {
                line
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    let mut tail = text
        .chars()
        .rev()
        .take(HELP_DIAGNOSTIC_CHARS)
        .collect::<Vec<_>>();
    tail.reverse();
    let tail = tail.into_iter().collect::<String>();
    if tail.trim().is_empty() {
        String::new()
    } else {
        format!("; {stream}: {}", tail.trim())
    }
}

fn record_server_options(
    record: &mut ProbeRecord,
    output: crate::procutil::CaptureReport,
) -> Result<(), AppError> {
    // A partial or failed help report is diagnostic evidence only.
    record.server_flags.clear();
    let problem = match &output.status {
        Err(error) => {
            let reason = match error.kind() {
                std::io::ErrorKind::TimedOut => "server option probe timed out".to_string(),
                std::io::ErrorKind::Interrupted => "server option probe cancelled".to_string(),
                _ => format!("server option probe failed: {error}"),
            };
            return Err(AppError::new(
                if error.kind() == std::io::ErrorKind::Interrupted {
                    ErrorKind::Cancelled
                } else {
                    AppError::from_io(error).kind
                },
                format!("{reason}{}", server_help_diagnostic(&output)),
            ));
        }
        Ok(status) if !status.success() => Some(format!(
            "the installed engine server could not report its supported options ({status})"
        )),
        Ok(_) => [(&output.stdout, "stdout"), (&output.stderr, "stderr")]
            .into_iter()
            .find_map(|(stream, name)| {
                let reason = if stream.truncated {
                    "was truncated"
                } else if stream.read_error.is_some() {
                    "could not be read completely"
                } else if std::str::from_utf8(&stream.bytes).is_err() {
                    "was not valid UTF-8"
                } else {
                    return None;
                };
                Some(format!("server option probe {name} {reason}"))
            }),
    };
    if let Some(problem) = problem {
        record
            .errors
            .push(format!("{problem}{}", server_help_diagnostic(&output)));
        return Ok(());
    }
    let text = std::str::from_utf8(&output.stdout.bytes).expect("validated help stdout");
    record.server_flags = text
        .split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '-')
        .filter(|word| word.starts_with("--") && word.len() > 2)
        .map(str::to_owned)
        .collect();
    record.server_flags.sort();
    record.server_flags.dedup();
    if record.server_flags.is_empty() {
        record.errors.push(format!(
            "the installed server did not report any supported options{}",
            server_help_diagnostic(&output)
        ));
    }
    Ok(())
}

pub async fn probe_interpreter(
    provider: ProviderId,
    python: &Path,
    kind: InstallationKind,
    cancel: Option<Arc<AtomicBool>>,
) -> Result<ProbeRecord, AppError> {
    let python = python.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let mut command = crate::procutil::std_command(&python);
        command
            .env_clear()
            .envs(engine_environment())
            .args(interpreter_flags(kind))
            .arg("-B")
            .arg("-c")
            .arg(probe_script(provider));
        let output = crate::procutil::capture_stdout_cancellable(
            &mut command,
            PROBE_TIMEOUT,
            PROBE_OUTPUT_CAP,
            cancel.as_deref(),
        )
        .map_err(|error| match error.kind() {
            std::io::ErrorKind::TimedOut => AppError::timeout("runtime probe timed out"),
            std::io::ErrorKind::Interrupted => AppError::cancelled("runtime probe cancelled"),
            _ => AppError::new(
                AppError::from_io(&error).kind,
                crate::procutil::spawn_error(&python, &error),
            ),
        })?;
        let mut record = parse_probe_output(&String::from_utf8_lossy(&output.stdout))
            .map_err(AppError::validation)?;
        if !output.status.success() {
            record
                .errors
                .push("the interpreter probe exited unsuccessfully".into());
        }
        if provider == ProviderId::Vllm {
            let problems = metal_env::probe_problems(&record);
            record.errors.extend(problems);
        }
        if !record.version.is_empty() && record.errors.is_empty() {
            let mut help = crate::procutil::std_command(&python);
            help.env_clear()
                .envs(engine_environment())
                .args(interpreter_flags(kind));
            configure_server_help_output(&mut help);
            match provider {
                ProviderId::Vllm => {
                    help.args(["-m", "vllm.entrypoints.cli.main", "serve", "--help=all"]);
                }
                ProviderId::MlxVlm => {
                    help.args(["-m", "mlx_vlm.server", "--help"]);
                }
                ProviderId::Llama => {
                    return Err(AppError::validation(
                        "llama.cpp uses its native runtime probe",
                    ))
                }
                ProviderId::Custom(_) => {
                    return Err(AppError::validation(
                        "external engines use their registered probe",
                    ))
                }
            }
            let output = crate::procutil::capture_help_cancellable(
                &mut help,
                PROBE_TIMEOUT,
                PROBE_OUTPUT_CAP,
                cancel.as_deref(),
            )
            .map_err(|error| {
                AppError::new(
                    AppError::from_io(&error).kind,
                    format!("server option probe failed: {error}"),
                )
            })?;
            record_server_options(&mut record, output)?;
        }
        Ok(record)
    })
    .await
    .map_err(|error| {
        AppError::new(
            if error.is_cancelled() {
                ErrorKind::Cancelled
            } else {
                ErrorKind::Internal
            },
            format!("runtime probe failed: {error}"),
        )
    })?
}

/// Re-probe a registered runtime and store what it reports now.
pub async fn reprobe(provider: ProviderId, id: &str) -> Result<PythonRuntimeManifest, AppError> {
    reprobe_cancellable(provider, id, None).await
}

pub async fn reprobe_cancellable(
    provider: ProviderId,
    id: &str,
    cancel: Option<Arc<AtomicBool>>,
) -> Result<PythonRuntimeManifest, AppError> {
    if let Some(cancel) = &cancel {
        ensure_not_cancelled(cancel)?;
    }
    let mut manifest = tokio::task::spawn_blocking({
        let id = id.to_owned();
        move || read(provider, &id)
    })
    .await
    .map_err(AppError::from)??;
    let record = probe_interpreter(
        provider,
        Path::new(&manifest.python),
        manifest.kind,
        cancel.clone(),
    )
    .await?;
    if let Some(cancel) = &cancel {
        ensure_not_cancelled(cancel)?;
    }
    manifest.probe = Some(record);
    tokio::task::spawn_blocking(move || {
        write(&manifest, &runtime_dir(provider, &manifest.id)?)?;
        Ok(manifest)
    })
    .await
    .map_err(AppError::from)?
}

/// Register an existing interpreter that already has the engine installed.
pub async fn register_external(
    provider: ProviderId,
    python: &Path,
) -> Result<PythonRuntimeManifest, AppError> {
    let availability = tokio::task::spawn_blocking(move || provider.availability())
        .await
        .map_err(AppError::from)?;
    if !availability.supported {
        return Err(AppError::unavailable(availability.detail));
    }
    // Resolving a venv's symlink changes sys.prefix to the base interpreter.
    // Keep the selected executable path for execution and registration.
    let python = tokio::task::spawn_blocking({
        let python = python.to_path_buf();
        move || {
            let python = std::path::absolute(&python)
                .map_err(|error| format!("cannot open {}: {error}", python.display()))?;
            if !python.is_file() {
                return Err(AppError::not_found(format!(
                    "{} is not an interpreter file",
                    python.display()
                )));
            }
            Ok(python)
        }
    })
    .await
    .map_err(AppError::from)??;
    let record = probe_interpreter(provider, &python, InstallationKind::External, None).await?;
    if provider == ProviderId::Vllm
        && (managed_metal(provider) || record.variant == metal_env::VARIANT)
    {
        let mut problems = record.errors.clone();
        problems.extend(metal_env::probe_problems(&record));
        if !problems.is_empty() {
            return Err(AppError::validation(format!(
                "vllm-metal interpreter is not compatible: {}",
                problems.join("; ")
            )));
        }
    }
    if record.version.is_empty() {
        return Err(AppError::unavailable(format!(
            "{} is not installed for {}{}",
            package_name(provider),
            python.display(),
            record
                .errors
                .first()
                .map(|error| format!(" ({error})"))
                .unwrap_or_default()
        )));
    }
    let id = if record.variant == metal_env::VARIANT {
        external_id(&python).replacen("external-", "external-metal-", 1)
    } else {
        external_id(&python)
    };
    let manifest = PythonRuntimeManifest {
        format: MANIFEST_FORMAT,
        provider,
        id: id.clone(),
        kind: InstallationKind::External,
        python: python.to_string_lossy().into_owned(),
        requested_version: None,
        probe: Some(record),
    };
    tokio::task::spawn_blocking(move || {
        write(&manifest, &runtime_dir(provider, &manifest.id)?)?;
        Ok(manifest)
    })
    .await
    .map_err(AppError::from)?
}

/// Remove a runtime. A managed runtime's directory is deleted; an external
/// runtime only loses its registration.
pub fn remove(provider: ProviderId, id: &str) -> Result<(), AppError> {
    let manifest = read(provider, id)?;
    let dir = runtime_dir(provider, id)?;
    remove_registration_at(&manifest, &dir)
}

fn remove_registration_at(manifest: &PythonRuntimeManifest, dir: &Path) -> Result<(), AppError> {
    invalidate_launch_probe_cache(manifest.provider, &manifest.id);
    match manifest.kind {
        InstallationKind::Managed => fs::remove_dir_all(dir).map_err(|error| {
            AppError::new(
                AppError::from_io(&error).kind,
                format!("failed to remove {}: {error}", dir.display()),
            )
        }),
        InstallationKind::External => fs::remove_file(dir.join(MANIFEST))
            .and_then(|_| fs::remove_dir(dir))
            .map_err(|error| {
                AppError::new(
                    AppError::from_io(&error).kind,
                    format!("failed to forget runtime {}: {error}", manifest.id),
                )
            }),
    }
}

/// General package Python ranges. Managed Metal's narrower cp312 wheel ABI is
/// additionally checked by `interpreter_provenance` before creating its venv.
pub fn python_supported(provider: ProviderId, major: u32, minor: u32) -> bool {
    match provider {
        // vLLM v0.31.0: ">=3.10,<3.15"
        ProviderId::Vllm => major == 3 && (10..15).contains(&minor),
        // mlx-vlm v0.7.6: ">=3.10"
        ProviderId::MlxVlm => major == 3 && minor >= 10,
        ProviderId::Llama | ProviderId::Custom(_) => false,
    }
}

pub fn parse_python_version(text: &str) -> Option<(u32, u32)> {
    let version = text.trim().strip_prefix("Python ").unwrap_or(text.trim());
    let mut parts = version.split('.');
    let major = parts.next()?.trim().parse().ok()?;
    let minor = parts.next()?.trim().parse().ok()?;
    Some((major, minor))
}

fn python_version_of(python: &Path, cancel: Option<&AtomicBool>) -> Option<(u32, u32)> {
    let mut command = crate::procutil::std_command(python);
    command.env_clear().envs(engine_environment()).args([
        "-I",
        "-c",
        "import sys;print('%d.%d' % sys.version_info[:2])",
    ]);
    let output = crate::procutil::capture_stdout_cancellable(
        &mut command,
        Duration::from_secs(20),
        4096,
        cancel,
    )
    .ok()?;
    output
        .status
        .success()
        .then(|| parse_python_version(&String::from_utf8_lossy(&output.stdout)))
        .flatten()
}

pub(super) fn interpreter_provenance(
    python: &Path,
    cancel: Option<&AtomicBool>,
) -> Result<ProbeRecord, AppError> {
    let mut command = crate::procutil::std_command(python);
    command.env_clear().envs(engine_environment()).args([
        "-I", "-c",
        "import json,sys,sysconfig,platform;print('AIOLM_PROBE='+json.dumps(dict(python_version='.'.join(map(str,sys.version_info[:3])),python_arch=platform.machine(),python_implementation=platform.python_implementation(),python_abi=sysconfig.get_config_var('SOABI') or '',platform_system=platform.system(),macos_version=platform.mac_ver()[0])))",
    ]);
    let output = crate::procutil::capture_stdout_cancellable(
        &mut command,
        Duration::from_secs(20),
        4096,
        cancel,
    )
    .map_err(|error| {
        AppError::new(
            if error.kind() == std::io::ErrorKind::Interrupted {
                ErrorKind::Cancelled
            } else {
                AppError::from_io(&error).kind
            },
            format!("interpreter provenance check failed: {error}"),
        )
    })?;
    if !output.status.success() {
        return Err(AppError::unavailable("interpreter provenance check failed"));
    }
    parse_probe_output(&String::from_utf8_lossy(&output.stdout)).map_err(AppError::validation)
}

/// `PATH` plus the standard installer locations an app opened from Finder or
/// the Start menu does not inherit (Homebrew, python.org installers).
fn interpreter_search_path() -> Option<OsString> {
    interpreter_search_path_from(std::env::var_os("PATH"), std::env::var_os("LOCALAPPDATA"))
}

fn interpreter_search_path_from(
    path: Option<OsString>,
    local_app_data: Option<OsString>,
) -> Option<OsString> {
    let mut directories: Vec<PathBuf> = path
        .map(|path| std::env::split_paths(&path).collect())
        .unwrap_or_default();
    if cfg!(windows) {
        if let Some(local) = local_app_data {
            for version in ["313", "312", "311", "310"] {
                directories.push(
                    PathBuf::from(&local)
                        .join("Programs")
                        .join("Python")
                        .join(format!("Python{version}")),
                );
            }
        }
    } else {
        for directory in [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/Library/Frameworks/Python.framework/Versions/Current/bin",
        ] {
            directories.push(PathBuf::from(directory));
        }
    }
    let mut unique = Vec::new();
    for directory in directories {
        if !unique.contains(&directory) {
            unique.push(directory);
        }
    }
    std::env::join_paths(unique).ok()
}

/// Base interpreters that can create a managed environment, best first.
pub fn discover_base_interpreters(provider: ProviderId) -> Vec<PathBuf> {
    discover_base_interpreters_with_cancel(provider, None)
}

fn discover_base_interpreters_with_cancel(
    provider: ProviderId,
    cancel: Option<&AtomicBool>,
) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let search = interpreter_search_path();
    // AioLM's own CPython first, then interpreters on the search path.
    let candidates = crate::providers::managed_python::installed()
        .into_iter()
        .map(Ok)
        .chain(
            [
                "python3.13",
                "python3.12",
                "python3.11",
                "python3.10",
                "python3",
                "python",
            ]
            .into_iter()
            .map(|name| which::which_in(name, search.as_ref(), ".").map_err(|_| ())),
        );
    for candidate in candidates {
        if cancel.is_some_and(|cancel| cancel.load(Ordering::Acquire)) {
            break;
        }
        if let Ok(path) = candidate {
            let path = crate::verbatim_path::strip_windows_verbatim_prefix(
                path.canonicalize().unwrap_or(path),
            );
            if found.contains(&path) {
                continue;
            }
            if managed_metal(provider) {
                if interpreter_provenance(&path, cancel)
                    .is_ok_and(|record| metal_env::interpreter_problems(&record).is_empty())
                {
                    found.push(path);
                }
                continue;
            }
            if python_version_of(&path, cancel)
                .is_some_and(|(major, minor)| python_supported(provider, major, minor))
            {
                found.push(path);
            }
        }
    }
    found
}

#[derive(Serialize, Clone, Debug)]
pub struct InstallProgress {
    pub provider: ProviderId,
    pub id: String,
    pub phase: &'static str,
    pub line: String,
}

/// Longest installer output line kept, in bytes; pip progress bars and
/// compiler output can emit very long lines without a newline.
pub(super) const MAX_OUTPUT_LINE: usize = 4096;

/// Splits a byte stream into lines across read boundaries. A line longer than
/// `MAX_OUTPUT_LINE` is cut there and the rest of it is dropped, so memory
/// stays bounded however a child writes; `\r` progress redraws end a line.
#[derive(Default)]
struct LineSplitter {
    pending: Vec<u8>,
    truncated: bool,
}

impl LineSplitter {
    fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        let mut lines = Vec::new();
        for &byte in bytes {
            if byte == b'\n' || byte == b'\r' {
                if !self.pending.is_empty() || self.truncated {
                    lines.push(self.take());
                }
            } else if self.pending.len() < MAX_OUTPUT_LINE {
                self.pending.push(byte);
            } else {
                self.truncated = true;
            }
        }
        lines
    }

    fn finish(&mut self) -> Option<String> {
        (!self.pending.is_empty() || self.truncated).then(|| self.take())
    }

    fn take(&mut self) -> String {
        let mut line = String::from_utf8_lossy(&self.pending).into_owned();
        let mut truncated = std::mem::take(&mut self.truncated);
        // Invalid input expands to UTF-8 replacement characters; bound the
        // delivered text too, not just the bytes retained from the pipe.
        if line.len() > MAX_OUTPUT_LINE {
            line.truncate(line.floor_char_boundary(MAX_OUTPUT_LINE));
            truncated = true;
        }
        if truncated {
            line.push_str(" [truncated]");
        }
        self.pending.clear();
        line
    }
}

#[derive(Clone, Copy)]
pub(super) enum LoggedOperation {
    ManagedInstall,
    Portable,
}

impl LoggedOperation {
    fn error(self, reason: &str) -> String {
        let operation = match self {
            Self::ManagedInstall => "runtime installation",
            Self::Portable => "portable runtime operation",
        };
        format!("{operation} {reason}")
    }
}

fn missing_wheel_message(line: &str) -> Option<String> {
    let requirement = [
        "Could not find a version that satisfies the requirement ",
        "No matching distribution found for ",
    ]
    .into_iter()
    .find_map(|marker| line.split_once(marker).map(|(_, value)| value.trim()))?;
    let package = requirement
        .split(|c: char| c.is_whitespace() || "<>=!~[;(,".contains(c))
        .next()
        .filter(|name| {
            !name.is_empty()
                && name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        });
    Some(match package {
        Some(package) => format!(
            "No compatible binary wheel is available for {package}. Source builds are disabled for safety."
        ),
        None => "A dependency has no compatible binary wheel. Source builds are disabled for safety.".into(),
    })
}

async fn read_logged_output(
    mut stream: impl tokio::io::AsyncRead + Unpin,
    sender: tokio::sync::mpsc::Sender<String>,
) {
    use tokio::io::AsyncReadExt;
    let mut buffer = [0u8; 8192];
    let mut lines = LineSplitter::default();
    while let Ok(count) = stream.read(&mut buffer).await {
        if count == 0 {
            break;
        }
        for line in lines.push(&buffer[..count]) {
            if sender.send(line).await.is_err() {
                return;
            }
        }
    }
    if let Some(line) = lines.finish() {
        let _ = sender.send(line).await;
    }
}

pub(super) async fn run_logged(
    program: &Path,
    args: &[&str],
    cancel: &Arc<AtomicBool>,
    mut progress: impl FnMut(String),
    operation: LoggedOperation,
) -> Result<(), AppError> {
    if cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled(operation.error("cancelled")));
    }
    let mut command = crate::procutil::tokio_command(program);
    let mut environment = engine_environment();
    environment.retain(|(key, _)| key != "HF_HUB_OFFLINE" && key != "TRANSFORMERS_OFFLINE");
    if matches!(operation, LoggedOperation::ManagedInstall) {
        for name in [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "NO_PROXY",
            "SSL_CERT_FILE",
            "REQUESTS_CA_BUNDLE",
        ] {
            if let Some(value) = std::env::var_os(name) {
                environment.push((name.into(), value));
            }
        }
    }
    command
        .env_clear()
        .envs(environment)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let mut child = crate::procutil::TransientChild::spawn(&mut command).map_err(|error| {
        AppError::new(
            AppError::from_io(&error).kind,
            crate::procutil::spawn_error(program, &error),
        )
    })?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (sender, mut receiver) = tokio::sync::mpsc::channel::<String>(32);
    let readers: [Option<crate::procutil::OwnedTask<()>>; 2] = [
        stdout.map(|stream| tokio::spawn(read_logged_output(stream, sender.clone())).into()),
        stderr.map(|stream| tokio::spawn(read_logged_output(stream, sender.clone())).into()),
    ];
    drop(sender);
    let mut tail = std::collections::VecDeque::new();
    let binary_only_install = args.contains(&"install") && args.contains(&"--only-binary=:all:");
    let mut missing_wheel = None;
    let remember = |line: String, tail: &mut std::collections::VecDeque<String>| {
        if tail.len() >= 40 {
            tail.pop_front();
        }
        tail.push_back(line);
    };
    let deadline = tokio::time::Instant::now() + INSTALL_TIMEOUT;
    let poll_interval = Duration::from_millis(200);
    // Output must not restart the cancellation/deadline polling clock.
    let cancellation_poll = tokio::time::sleep(poll_interval);
    tokio::pin!(cancellation_poll);
    let mut output_open = true;
    let status = loop {
        tokio::select! {
            // A closed channel answers immediately; stop polling it so the
            // loop waits on the child instead of spinning.
            line = receiver.recv(), if output_open => match line {
                Some(line) => {
                    if binary_only_install {
                        missing_wheel = missing_wheel_message(&line).or(missing_wheel);
                    }
                    remember(line.clone(), &mut tail);
                    progress(line);
                }
                None => output_open = false,
            },
            status = child.wait() => break status.map_err(|error| AppError::from_io(&error)),
            _ = &mut cancellation_poll => {
                if cancel.load(Ordering::Acquire) {
                    break Err(AppError::cancelled(operation.error("cancelled")));
                }
                if tokio::time::Instant::now() >= deadline {
                    break Err(AppError::timeout(operation.error("timed out")));
                }
                cancellation_poll.as_mut().reset(tokio::time::Instant::now() + poll_interval);
            }
        }
    };
    if status.is_err() {
        child.terminate();
        let _ = child.wait().await;
    }
    // The process tree is gone once `wait` returns, so the readers reach end
    // of stream promptly; the bound only guards against a stuck pipe.
    let drain_until = tokio::time::Instant::now() + Duration::from_secs(2);
    while let Ok(Some(line)) = tokio::time::timeout_at(drain_until, receiver.recv()).await {
        if binary_only_install {
            missing_wheel = missing_wheel_message(&line).or(missing_wheel);
        }
        remember(line, &mut tail);
    }
    // Retain ownership through every return, including pipe drain timeout and
    // wait failure. OwnedTask also aborts readers if this future is dropped.
    for reader in readers.iter().flatten() {
        reader.abort();
    }
    for reader in readers.into_iter().flatten() {
        let _ = reader.await;
    }
    let status = status?;
    if !status.success() {
        if let Some(message) = missing_wheel {
            tail.push_back(message);
        }
        return Err(AppError::unavailable(format!(
            "{} failed ({}): {}",
            program.display(),
            status
                .code()
                .map_or("signal".into(), |code| code.to_string()),
            tail.into_iter().collect::<Vec<_>>().join("\n")
        )));
    }
    if cancel.load(Ordering::Acquire) {
        return Err(AppError::cancelled(operation.error("cancelled")));
    }
    Ok(())
}

fn ensure_not_cancelled(cancel: &AtomicBool) -> Result<(), AppError> {
    if cancel.load(Ordering::Acquire) {
        Err(AppError::cancelled("runtime installation cancelled"))
    } else {
        Ok(())
    }
}

/// A direct matched-wheel plan, never a resolver lookup of vllm-metal on PyPI.
fn install_arguments(
    provider: ProviderId,
    version: &str,
    metal: bool,
    constraints: &Path,
) -> Result<Vec<String>, String> {
    let mut args = vec![
        "-I",
        "-m",
        "pip",
        "install",
        "--disable-pip-version-check",
        "--no-input",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect::<Vec<_>>();
    if metal {
        if provider != ProviderId::Vllm || version != metal_env::VERSION {
            return Err(
                "managed vllm-metal installs require the pinned matched 0.30.0 release".into(),
            );
        }
        args.extend([
            "--constraint".into(),
            constraints.to_string_lossy().into_owned(),
            metal_env::CORE_WHEEL.into(),
            format!("vllm-metal[gguf,stt] @ {}", metal_env::PLUGIN_WHEEL),
        ]);
    } else {
        args.push("--only-binary=:all:".into());
        args.push(format!("{}=={version}", package_name(provider)));
    }
    Ok(args)
}

fn validate_installed_probe(
    provider: ProviderId,
    record: &ProbeRecord,
    metal: bool,
) -> Result<(), String> {
    let mut problems = record.errors.clone();
    if record.version.is_empty() {
        problems.push(format!(
            "{} did not import after installation",
            package_name(provider)
        ));
    }
    if metal {
        problems.extend(metal_env::probe_problems(record));
        if record.version != metal_env::CORE_VERSION {
            problems.push("managed vllm-metal requires the pinned CPU core wheel".into());
        }
    }
    if problems.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "managed {} probe did not establish readiness: {}",
            package_name(provider),
            problems.join("; ")
        ))
    }
}

/// Create an isolated environment and install the pinned engine version into
/// it. Build at the permanent location: venv scripts embed absolute paths.
/// Publish the manifest only after a successful probe; every install gets a
/// unique identity so an existing environment is never replaced in use.
///
/// How much the packages need is not known until the installer resolves
/// them, so there is no check before it starts; a disk that fills up on the
/// way is reported in the same words as the free-space checks elsewhere.
pub async fn install_managed(
    provider: ProviderId,
    base_python: Option<PathBuf>,
    version: Option<String>,
    cancel: Arc<AtomicBool>,
    progress: impl FnMut(InstallProgress) + Send,
) -> Result<PythonRuntimeManifest, AppError> {
    install_managed_unclassified(provider, base_python, version, cancel, progress)
        .await
        .map_err(|error| crate::runtime::disk_full_error("runtime installation", error))
}

async fn install_managed_unclassified(
    provider: ProviderId,
    base_python: Option<PathBuf>,
    version: Option<String>,
    cancel: Arc<AtomicBool>,
    mut progress: impl FnMut(InstallProgress) + Send,
) -> Result<PythonRuntimeManifest, AppError> {
    ensure_not_cancelled(&cancel)?;
    let availability = tokio::task::spawn_blocking(move || provider.availability())
        .await
        .map_err(AppError::from)?;
    if !availability.supported {
        return Err(AppError::unavailable(availability.detail));
    }
    let version = version
        .filter(|value| !value.trim().is_empty())
        .or_else(|| pinned_version(provider).map(str::to_owned))
        .ok_or_else(|| AppError::unavailable("this provider has no managed installation"))?;
    if !version
        .chars()
        .all(|value| value.is_ascii_alphanumeric() || ".-+".contains(value))
        || version.len() > 32
    {
        return Err(AppError::validation(format!(
            "invalid package version: {version}"
        )));
    }
    let metal = managed_metal(provider);
    if metal && version != metal_env::VERSION {
        return Err(AppError::validation(
            "managed vllm-metal installs require the pinned matched 0.30.0 release",
        ));
    }
    let base = match base_python {
        Some(path) => path,
        // Without an explicit interpreter, use AioLM's own CPython so an
        // install never depends on what Python the user has, or knows about.
        None if crate::providers::managed_python::installed().is_some()
            || crate::providers::managed_python::host_asset().is_some() =>
        {
            let reported = std::sync::atomic::AtomicU32::new(u32::MAX);
            let report = Mutex::new(&mut progress);
            crate::providers::managed_python::ensure(&cancel, &|received, total| {
                // Whole tens of percent: the CLI prints every line.
                let step = if total > 0.0 {
                    ((received / total).clamp(0.0, 1.0) * 10.0) as u32 * 10
                } else {
                    0
                };
                if reported.swap(step, Ordering::AcqRel) != step {
                    if let Ok(mut report) = report.lock() {
                        report(InstallProgress {
                            provider,
                            id: String::new(),
                            phase: "downloading",
                            line: format!(
                                "Python {} {step}%",
                                crate::providers::managed_python::VERSION
                            ),
                        });
                    }
                }
            })
            .await?
        }
        None => {
            let found = tokio::task::spawn_blocking({
                let cancel = cancel.clone();
                move || discover_base_interpreters_with_cancel(provider, Some(&cancel))
            })
            .await
            .map_err(AppError::from)?;
            ensure_not_cancelled(&cancel)?;
            found.into_iter().next().ok_or_else(|| {
                AppError::unavailable(
                    "no supported Python 3 interpreter was found; select one explicitly",
                )
            })?
        }
    };
    let version_result = tokio::task::spawn_blocking({
        let base = base.clone();
        let cancel = cancel.clone();
        move || python_version_of(&base, Some(&cancel))
    })
    .await;
    ensure_not_cancelled(&cancel)?;
    let (major, minor) = version_result.ok().flatten().ok_or_else(|| {
        AppError::unavailable(format!(
            "{} is not a usable Python interpreter",
            base.display()
        ))
    })?;
    if !python_supported(provider, major, minor) {
        return Err(AppError::validation(format!(
            "{} requires a different Python version than {major}.{minor}",
            package_name(provider)
        )));
    }
    if metal {
        let provenance = tokio::task::spawn_blocking({
            let base = base.clone();
            let cancel = cancel.clone();
            move || interpreter_provenance(&base, Some(&cancel))
        })
        .await
        .map_err(AppError::from)??;
        let problems = metal_env::interpreter_problems(&provenance);
        if !problems.is_empty() {
            return Err(AppError::validation(problems.join("; ")));
        }
    }
    ensure_not_cancelled(&cancel)?;
    let id = format!(
        "{}-{}",
        managed_variant_id(
            &version,
            if metal {
                metal_env::VARIANT
            } else {
                "standard"
            }
        ),
        &uuid::Uuid::new_v4().simple().to_string()[..12]
    );
    let cleanup = tokio::task::spawn_blocking({
        let id = id.clone();
        move || create_managed_target(provider, &id)
    })
    .await
    .map_err(AppError::from)??;
    let target = cleanup.0.clone();
    let venv = target.join("venv");
    let mut emit = |phase: &'static str, line: String| {
        progress(InstallProgress {
            provider,
            id: id.clone(),
            phase,
            line,
        })
    };
    emit(
        "environment",
        format!("creating environment with {}", base.display()),
    );
    let venv_arg = venv.to_string_lossy().into_owned();
    run_logged(
        &base,
        &["-I", "-m", "venv", &venv_arg],
        &cancel,
        |line| emit("environment", line),
        LoggedOperation::ManagedInstall,
    )
    .await?;
    let python = venv_python(&venv);
    let constraints = target.join("metal-constraints.txt");
    if metal {
        tokio::fs::write(&constraints, metal_env::CONSTRAINTS)
            .await
            .map_err(|error| AppError::from_io(&error))?;
    }
    let install_args =
        install_arguments(provider, &version, metal, &constraints).map_err(AppError::validation)?;
    emit(
        "packages",
        if metal {
            format!(
                "{} Managed installs pair vllm-metal {} with vLLM {}.",
                metal_env::REQUIREMENTS,
                metal_env::VERSION,
                metal_env::CORE_VERSION
            )
        } else {
            format!("installing {}=={version}", package_name(provider))
        },
    );
    let install_refs = install_args.iter().map(String::as_str).collect::<Vec<_>>();
    run_logged(
        &python,
        &install_refs,
        &cancel,
        |line| emit("packages", line),
        LoggedOperation::ManagedInstall,
    )
    .await?;
    emit("probe", String::new());
    let record = probe_interpreter(
        provider,
        &python,
        InstallationKind::Managed,
        Some(cancel.clone()),
    )
    .await?;
    validate_installed_probe(provider, &record, metal).map_err(AppError::unavailable)?;
    let manifest = PythonRuntimeManifest {
        format: MANIFEST_FORMAT,
        provider,
        id: id.clone(),
        kind: InstallationKind::Managed,
        python: venv_python(&target.join("venv"))
            .to_string_lossy()
            .into_owned(),
        requested_version: Some(version),
        probe: Some(record),
    };
    ensure_not_cancelled(&cancel)?;
    let manifest = tokio::task::spawn_blocking(move || {
        write(&manifest, &target)?;
        cleanup.persist();
        Ok::<_, AppError>(manifest)
    })
    .await
    .map_err(AppError::from)??;
    emit("complete", String::new());
    Ok(manifest)
}

pub(super) fn create_managed_target(
    provider: ProviderId,
    id: &str,
) -> Result<StagingCleanup, AppError> {
    validate_id(id)?;
    let root = provider_root(provider);
    fs::create_dir_all(&root).map_err(|error| {
        AppError::new(
            AppError::from_io(&error).kind,
            format!("failed to create {}: {error}", root.display()),
        )
    })?;
    let target = root.join(id);
    // Arm cleanup only after acquiring a fresh directory, never an existing
    // runtime whose identity happens to collide.
    fs::create_dir(&target).map_err(|error| {
        AppError::new(
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                ErrorKind::Busy
            } else {
                AppError::from_io(&error).kind
            },
            format!("failed to create {}: {error}", target.display()),
        )
    })?;
    Ok(StagingCleanup(target))
}

pub(super) struct StagingCleanup(pub(super) PathBuf);

impl StagingCleanup {
    pub(super) fn persist(mut self) {
        self.0.clear();
    }
}

impl Drop for StagingCleanup {
    fn drop(&mut self) {
        if self.0.as_os_str().is_empty() {
            return;
        }
        let path = std::mem::take(&mut self.0);
        let remove = move || {
            let _ = fs::remove_dir_all(path);
        };
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                runtime.spawn_blocking(remove);
            }
            Err(_) => {
                // Without an async runtime the caller is already synchronous.
                // Complete the handoff before returning, as in sync CLI/tests.
                if let Ok(worker) = std::thread::Builder::new()
                    .name("python-runtime-cleanup".into())
                    .spawn(remove)
                {
                    let _ = worker.join();
                }
            }
        }
    }
}

#[cfg(test)]
#[path = "python_env_tests.rs"]
mod tests;
