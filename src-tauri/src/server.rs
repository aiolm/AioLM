// src-tauri/src/server.rs
use crate::config::{AppConfig, APP_MANAGED_SERVER_ARGS};
use crate::error::AppError;
use crate::process_output::{strip_ansi, OutputBuffer, Retain};
use crate::providers::launch::Readiness;
use serde::Serialize;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::process::Command;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// A model process is dropped before its readers and temporary launch files.
pub struct Child {
    process: crate::procutil::OwnedChild,
    cleanup: ChildCleanup,
}

#[derive(Default)]
struct ChildCleanup {
    key_file: Option<ApiKeyFile>,
    output_readers: Vec<OutputReader>,
    launch_resources: Option<crate::providers::launch_resources::Directory>,
    #[cfg(windows)]
    tree: Option<crate::procutil::ProcessHandle>,
}

impl From<std::process::Child> for Child {
    fn from(child: std::process::Child) -> Self {
        Self::from(crate::procutil::OwnedChild::from(child))
    }
}

impl From<crate::procutil::OwnedChild> for Child {
    fn from(process: crate::procutil::OwnedChild) -> Self {
        Self {
            process,
            cleanup: ChildCleanup::default(),
        }
    }
}

impl std::ops::Deref for Child {
    type Target = crate::procutil::OwnedChild;
    fn deref(&self) -> &Self::Target {
        &self.process
    }
}
impl std::ops::DerefMut for Child {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.process
    }
}
impl Child {
    #[cfg(windows)]
    pub fn spawn_with_creation_flags(
        command: &mut std::process::Command,
        creation_flags: u32,
    ) -> std::io::Result<Self> {
        crate::procutil::OwnedChild::spawn_with_creation_flags(command, creation_flags)
            .map(Self::from)
    }

    pub fn release(self) -> std::io::Result<std::process::Child> {
        let Self {
            process,
            mut cleanup,
        } = self;
        let child = process.release()?;
        if let Some(resources) = cleanup.launch_resources.take() {
            resources.release();
        }
        #[cfg(windows)]
        {
            cleanup.tree = None;
        }
        Ok(child)
    }

    pub fn attach_launch_resources(
        &mut self,
        mut resources: Option<crate::providers::launch_resources::Directory>,
    ) -> Result<(), String> {
        if let Some(resources) = resources.as_mut() {
            resources.bind(self.id())?;
        }
        #[cfg(windows)]
        {
            self.cleanup.tree = resources
                .as_ref()
                .and_then(|_| self.process.process_handle());
        }
        self.cleanup.launch_resources = resources;
        Ok(())
    }
}

impl Drop for ChildCleanup {
    fn drop(&mut self) {
        let deadline = Instant::now() + LAUNCH_TREE_EXIT_WAIT;
        self.output_readers.clear();
        self.key_file.take();
        #[cfg(windows)]
        if let Some(tree) = self.tree.take() {
            tree.wait_exited(deadline.saturating_duration_since(Instant::now()));
        }
        if let Some(resources) = self.launch_resources.take() {
            let _ = resources.remove_stopped_until(deadline);
        }
    }
}

/// Taken from session state under its lock, then dropped after releasing it.
/// Completion remains attached to the session so a cancelled caller cannot
/// let a replacement reuse resources before the old process has gone.
pub struct Teardown {
    child: Option<Child>,
    complete: Arc<tokio::sync::Semaphore>,
    errors: Option<Arc<ErrBuf>>,
}

impl Teardown {
    pub(crate) fn clearing(mut self, errors: Arc<ErrBuf>) -> Self {
        self.errors = Some(errors);
        self
    }
}
impl Drop for Teardown {
    fn drop(&mut self) {
        let Some(child) = self.child.take() else {
            return;
        };
        let complete = self.complete.clone();
        let errors = self.errors.take();
        struct Completion(Arc<tokio::sync::Semaphore>);
        impl Drop for Completion {
            fn drop(&mut self) {
                self.0.add_permits(1);
            }
        }
        let completion = Completion(complete);
        let finish = move || {
            let _completion = completion;
            drop(child);
            if let Some(errors) = errors {
                errors.clear();
                errors.clear_secret();
            }
        };
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn_blocking(finish);
        } else {
            std::thread::spawn(finish);
        }
    }
}

pub(crate) async fn wait_teardowns(shared: &Arc<Mutex<ServerState>>) {
    let pending = {
        let mut state = shared.lock().unwrap_or_else(|error| error.into_inner());
        state
            .teardown
            .retain(|complete| complete.available_permits() == 0);
        state.teardown.clone()
    };
    for complete in pending {
        let _permit = complete.acquire().await;
    }
}

/// Synchronous exit/installer cleanup must finish before releasing app files.
pub(crate) fn wait_teardowns_blocking(shared: &Arc<Mutex<ServerState>>) {
    let pending = {
        let state = shared.lock().unwrap_or_else(|error| error.into_inner());
        state.teardown.clone()
    };
    for complete in pending {
        while complete.available_permits() == 0 {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

/// How long unloading waits for a terminated tree and its launch directory's
/// files; the same bound the CLI gives a stopped server and its cleanup.
const LAUNCH_TREE_EXIT_WAIT: Duration = Duration::from_secs(10);

struct ApiKeyFile(PathBuf);
impl Drop for ApiKeyFile {
    fn drop(&mut self) {
        cleanup_api_key_file(Some(&self.0));
    }
}

enum OutputPipe {
    Stdout(std::process::ChildStdout),
    Stderr(std::process::ChildStderr),
}

impl From<std::process::ChildStdout> for OutputPipe {
    fn from(pipe: std::process::ChildStdout) -> Self {
        Self::Stdout(pipe)
    }
}
impl From<std::process::ChildStderr> for OutputPipe {
    fn from(pipe: std::process::ChildStderr) -> Self {
        Self::Stderr(pipe)
    }
}
impl Read for OutputPipe {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Self::Stdout(pipe) => pipe.read(buffer),
            Self::Stderr(pipe) => pipe.read(buffer),
        }
    }
}
impl OutputPipe {
    #[cfg(unix)]
    fn fd(&self) -> std::os::fd::RawFd {
        use std::os::fd::AsRawFd;
        match self {
            Self::Stdout(pipe) => pipe.as_raw_fd(),
            Self::Stderr(pipe) => pipe.as_raw_fd(),
        }
    }

    // Snapshot the unread pipe contents when stopping. A live descendant may
    // retain the writer, so teardown must not wait for EOF or drain new output.
    fn available(&self) -> std::io::Result<usize> {
        #[cfg(unix)]
        {
            let mut available: libc::c_int = 0;
            if unsafe { libc::ioctl(self.fd(), libc::FIONREAD, &mut available) } == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(available.max(0) as usize)
        }
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            let handle = match self {
                Self::Stdout(pipe) => pipe.as_raw_handle(),
                Self::Stderr(pipe) => pipe.as_raw_handle(),
            };
            let mut available = 0;
            if unsafe {
                windows_sys::Win32::System::Pipes::PeekNamedPipe(
                    handle,
                    std::ptr::null_mut(),
                    0,
                    std::ptr::null_mut(),
                    &mut available,
                    std::ptr::null_mut(),
                )
            } == 0
            {
                return Err(std::io::Error::last_os_error());
            }
            Ok(available as usize)
        }
    }
}

struct OutputReader {
    stop: Arc<std::sync::atomic::AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}
impl Drop for OutputReader {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::Release);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl OutputReader {
    fn attach(pipe: impl Into<OutputPipe>, ring: Arc<ErrBuf>) -> std::io::Result<Self> {
        let mut pipe = pipe.into();
        let stdout = matches!(&pipe, OutputPipe::Stdout(_));
        #[cfg(unix)]
        {
            let fd = pipe.fd();
            let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
            if flags == -1
                || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } == -1
            {
                return Err(std::io::Error::last_os_error());
            }
        }
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stopping = stop.clone();
        let thread = std::thread::Builder::new()
            .name(
                if stdout {
                    "model-stdout"
                } else {
                    "model-stderr"
                }
                .into(),
            )
            .spawn(move || {
                let mut buffer = [0_u8; 8192];
                let mut drain_remaining = None;
                loop {
                    if stopping.load(std::sync::atomic::Ordering::Acquire)
                        && drain_remaining.is_none()
                    {
                        drain_remaining = Some(pipe.available().unwrap_or(0));
                    }
                    if drain_remaining == Some(0) {
                        break;
                    }
                    #[cfg(windows)]
                    let limit = match pipe.available() {
                        Ok(available) => available.min(buffer.len()),
                        Err(_) => break,
                    };
                    #[cfg(not(windows))]
                    let limit = buffer.len();
                    let limit = limit.min(drain_remaining.unwrap_or(usize::MAX));
                    let read = if limit == 0 {
                        Err(std::io::ErrorKind::WouldBlock.into())
                    } else {
                        pipe.read(&mut buffer[..limit])
                    };
                    let pending = read_is_pending(&read);
                    match read {
                        Ok(0) => break,
                        Ok(size) => {
                            if stdout {
                                ring.push_stdout(&buffer[..size]);
                            } else {
                                ring.push(&buffer[..size]);
                            }
                            if let Some(remaining) = drain_remaining.as_mut() {
                                *remaining = remaining.saturating_sub(size);
                            }
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {}
                        Err(_) => break,
                    }
                    if pending && drain_remaining.is_some() {
                        break;
                    }
                    if limit == 0 || pending {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                }
            })?;
        Ok(Self {
            stop,
            thread: Some(thread),
        })
    }
}

fn read_is_pending(result: &std::io::Result<usize>) -> bool {
    matches!(result, Err(error) if error.kind() == std::io::ErrorKind::WouldBlock)
}

/// Loading large models and warming up the backend can take several minutes.
/// Desktop sessions, the CLI and benchmarks share one readiness deadline.
pub const SERVER_START_TIMEOUT_SECS: u64 = 600;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Lifecycle {
    Stopped,
    Starting,
    Ready,
    Stopping,
    Failed,
    Crashed,
}

impl Lifecycle {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stopped => "stopped",
            Self::Starting => "starting",
            Self::Ready => "running",
            Self::Stopping => "stopping",
            Self::Failed => "failed",
            Self::Crashed => "crashed",
        }
    }

    pub fn blocks_resource_change(self) -> bool {
        matches!(self, Self::Starting | Self::Ready | Self::Stopping)
    }
}

pub struct ServerState {
    pub child: Option<Child>,
    pub url: String,
    pub api_key: String,
    /// Retained internally so crash diagnostics stay redacted after the public
    /// API key is cleared from the status payload.
    pub redaction_secret: String,
    pub model: String,
    pub mmproj: String,
    pub draft_model: String,
    /// Successful launch settings, independent of values saved for the next run.
    pub execution: Option<AppConfig>,
    pub engine: Option<crate::providers::protocol::EngineInfo>,
    pub lifecycle: Lifecycle,
    pub last_error: Option<String>,
    pub last_activity_at: Instant,
    pub active_requests: u32,
    pub frontend_active_requests: u32,
    /// A forgotten named session cannot accept a launch through an older Arc.
    pub retired: bool,
    launch_generation: u64,
    /// Ownership lasts exactly as long as this target's native generation.
    launch_operation: Option<(String, u64)>,
    teardown: Vec<Arc<tokio::sync::Semaphore>>,
    request_cancel: tokio::sync::watch::Sender<bool>,
}

#[derive(Clone, Debug, Serialize)]
pub struct MemoryEstimate {
    pub model_mb: u64,
    pub context_mb: u64,
    pub kv_mb: u64,
    pub projector_mb: u64,
    pub adapters_mb: u64,
    pub total_mb: u64,
    pub source: &'static str,
}

fn file_size_mb(path: &str) -> Option<u64> {
    std::fs::metadata(path)
        .ok()
        .filter(|metadata| metadata.is_file())
        .map(|metadata| metadata.len().div_ceil(1024 * 1024))
}

pub fn estimate_memory(cfg: &AppConfig, model: &str, mmproj: &str) -> MemoryEstimate {
    if crate::providers::provider_of(cfg) != crate::providers::ProviderId::Llama {
        return MemoryEstimate {
            model_mb: crate::providers::execution::inspect(std::path::Path::new(model))
                .map(|artifact| artifact.size_bytes)
                .unwrap_or(0)
                .div_ceil(1024 * 1024),
            context_mb: 0,
            kv_mb: 0,
            projector_mb: 0,
            adapters_mb: 0,
            total_mb: 0,
            source: "unknown",
        };
    }
    let model_mb = file_size_mb(model).unwrap_or(0);
    let projector_mb = file_size_mb(mmproj).unwrap_or(0);
    let adapters_mb = cfg
        .lora_adapters
        .iter()
        .filter(|adapter| adapter.enabled)
        .filter_map(|adapter| file_size_mb(&adapter.path))
        .sum();
    let slots = u64::from(cfg.parallel.max(1));
    let context_mb = u64::from(cfg.ctx_size).saturating_mul(slots).div_ceil(1024);
    let kv_mb = context_mb.saturating_mul(8);
    let subtotal = model_mb
        .saturating_add(projector_mb)
        .saturating_add(adapters_mb)
        .saturating_add(kv_mb);
    let total_mb = subtotal.saturating_mul(108).div_ceil(100);
    MemoryEstimate {
        model_mb,
        context_mb,
        kv_mb,
        projector_mb,
        adapters_mb,
        total_mb,
        source: if model_mb > 0 {
            "filesystem"
        } else {
            "unknown"
        },
    }
}

/// A stopped server has no loaded model. Estimate the selected model then;
/// while live, retain the identity of the model that is actually loaded.
pub fn estimate_status_memory(cfg: &AppConfig, state: &ServerState) -> MemoryEstimate {
    if state.lifecycle.blocks_resource_change() {
        if let Some(execution) = state
            .execution
            .as_ref()
            .filter(|execution| !execution.active_model.trim().is_empty())
        {
            return estimate_memory(execution, &execution.active_model, &execution.mmproj);
        }
    }
    if state.lifecycle.blocks_resource_change() && !state.model.is_empty() {
        estimate_memory(cfg, &state.model, &state.mmproj)
    } else {
        estimate_memory(cfg, &cfg.active_model, &cfg.mmproj)
    }
}

impl ServerState {
    pub(crate) fn take_child(&mut self) -> Option<Teardown> {
        let child = self.child.take()?;
        Some(self.queue_child(child))
    }

    pub(crate) fn queue_child(&mut self, child: Child) -> Teardown {
        let complete = Arc::new(tokio::sync::Semaphore::new(0));
        self.teardown.push(complete.clone());
        Teardown {
            child: Some(child),
            complete,
            errors: None,
        }
    }

    pub(crate) fn take_child_clearing(&mut self, errors: &Arc<ErrBuf>) -> Option<Teardown> {
        let teardown = self.take_child();
        if teardown.is_none()
            && self
                .teardown
                .iter()
                .all(|complete| complete.available_permits() > 0)
        {
            errors.clear();
            errors.clear_secret();
        }
        teardown.map(|teardown| teardown.clearing(errors.clone()))
    }

    pub fn new() -> Self {
        Self {
            child: None,
            url: String::new(),
            api_key: String::new(),
            redaction_secret: String::new(),
            model: String::new(),
            mmproj: String::new(),
            draft_model: String::new(),
            execution: None,
            engine: None,
            lifecycle: Lifecycle::Stopped,
            last_error: None,
            last_activity_at: Instant::now(),
            active_requests: 0,
            frontend_active_requests: 0,
            retired: false,
            launch_generation: 0,
            launch_operation: None,
            teardown: Vec::new(),
            request_cancel: tokio::sync::watch::channel(false).0,
        }
    }
}

impl Default for ServerState {
    fn default() -> Self {
        Self::new()
    }
}

impl ServerState {
    pub fn begin_launch(&mut self) -> u64 {
        self.cancel_active_requests();
        self.launch_operation = None;
        self.execution = None;
        self.engine = None;
        self.active_requests = 0;
        self.frontend_active_requests = 0;
        self.launch_generation = self.launch_generation.wrapping_add(1);
        self.lifecycle = Lifecycle::Starting;
        self.launch_generation
    }

    pub fn cancel_launch(&mut self) {
        self.launch_operation = None;
        self.execution = None;
        self.launch_generation = self.launch_generation.wrapping_add(1);
        self.lifecycle = Lifecycle::Stopped;
    }

    pub fn is_current_launch(&self, generation: u64) -> bool {
        self.launch_generation == generation
    }

    pub(crate) fn bind_launch_operation(&mut self, operation_id: &str, generation: u64) {
        self.launch_operation = Some((operation_id.to_owned(), generation));
    }

    pub(crate) fn owns_launch_operation(&self, operation_id: &str) -> bool {
        self.launch_operation
            .as_ref()
            .is_some_and(|(id, generation)| {
                id == operation_id && self.is_current_launch(*generation)
            })
    }

    pub fn attach_starting(
        &mut self,
        child: impl Into<Child>,
        url: String,
        api_key: String,
        model: String,
        mmproj: String,
        draft_model: String,
    ) {
        self.child = Some(child.into());
        self.url = url;
        self.redaction_secret = api_key.clone();
        self.api_key = api_key;
        self.model = model;
        self.mmproj = mmproj;
        self.draft_model = draft_model;
        self.lifecycle = Lifecycle::Starting;
        self.last_error = None;
        self.last_activity_at = Instant::now();
        self.active_requests = 0;
        self.frontend_active_requests = 0;
    }

    pub fn touch_activity(&mut self) {
        self.last_activity_at = Instant::now();
    }

    pub fn begin_request(&mut self) {
        self.active_requests = self.active_requests.saturating_add(1);
        self.touch_activity();
    }

    pub fn end_request(&mut self) {
        self.active_requests = self.active_requests.saturating_sub(1);
        self.touch_activity();
    }

    pub fn begin_frontend_request(&mut self) {
        self.frontend_active_requests = self.frontend_active_requests.saturating_add(1);
        self.active_requests = self.active_requests.saturating_add(1);
        self.touch_activity();
    }

    pub fn end_frontend_request(&mut self) {
        if self.frontend_active_requests > 0 {
            self.frontend_active_requests = self.frontend_active_requests.saturating_sub(1);
            self.active_requests = self.active_requests.saturating_sub(1);
        }
        self.touch_activity();
    }

    pub fn clear_frontend_requests(&mut self) {
        if self.frontend_active_requests > 0 {
            self.active_requests = self
                .active_requests
                .saturating_sub(self.frontend_active_requests);
            self.frontend_active_requests = 0;
            self.touch_activity();
        }
    }

    pub fn idle_seconds(&self) -> u64 {
        self.last_activity_at.elapsed().as_secs()
    }

    pub fn auto_unload_due(&self, idle_seconds: i64) -> bool {
        idle_seconds > 0 && self.active_requests == 0 && self.idle_seconds() >= idle_seconds as u64
    }

    pub fn subscribe_request_cancel(&self) -> tokio::sync::watch::Receiver<bool> {
        self.request_cancel.subscribe()
    }

    pub fn cancel_active_requests(&mut self) {
        let _ = self.request_cancel.send(true);
        self.request_cancel = tokio::sync::watch::channel(false).0;
    }
}

/// Independent bounded output tails: a wrapper traceback on stderr must not
/// erase a core error on stdout. Each stream retains at most 4 KiB.
pub struct ErrBuf {
    inner: Mutex<OutputBuffer>,
    stdout: Mutex<OutputBuffer>,
    secret: Mutex<String>,
}

const CAP: usize = 4096;

impl Default for ErrBuf {
    fn default() -> Self {
        Self {
            inner: Mutex::new(OutputBuffer::new(CAP, Retain::Tail)),
            stdout: Mutex::new(OutputBuffer::new(CAP, Retain::Tail)),
            secret: Mutex::new(String::new()),
        }
    }
}

impl ErrBuf {
    pub fn set_secret(&self, secret: &str) {
        if let Ok(mut guard) = self.secret.lock() {
            *guard = secret.to_owned();
        }
    }

    pub fn clear_secret(&self) {
        if let Ok(mut guard) = self.secret.lock() {
            guard.clear();
        }
    }

    pub fn push(&self, chunk: &[u8]) {
        let Ok(mut guard) = self.inner.lock() else {
            return;
        };
        guard.push(chunk);
    }

    pub fn tail(&self) -> String {
        let bytes = self
            .inner
            .lock()
            .map(|guard| guard.snapshot())
            .unwrap_or_default();
        let stdout = self
            .stdout
            .lock()
            .map(|guard| guard.snapshot())
            .unwrap_or_default();
        let stderr = String::from_utf8_lossy(&bytes);
        let text = if stdout.is_empty() {
            stderr.into_owned()
        } else if bytes.is_empty() {
            format!("[stdout]\n{}", String::from_utf8_lossy(&stdout))
        } else {
            // Stream labels describe provenance, not chronological ordering.
            format!(
                "[stdout]\n{}\n[stderr]\n{stderr}",
                String::from_utf8_lossy(&stdout)
            )
        };
        let secret = self
            .secret
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        // Protect both the exact token and the text terminal controls render.
        let text = strip_ansi(&redact_text(&text, &secret));
        redact_text(&text, &strip_ansi(&secret))
    }

    pub fn clear(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.clear();
        }
        if let Ok(mut guard) = self.stdout.lock() {
            guard.clear();
        }
    }

    fn push_stdout(&self, chunk: &[u8]) {
        if let Ok(mut guard) = self.stdout.lock() {
            guard.push(chunk);
        }
    }
}

pub fn redact_text(text: &str, secret: &str) -> String {
    if secret.is_empty() {
        text.to_owned()
    } else {
        text.replace(secret, "[REDACTED]")
    }
}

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

fn create_api_key_file(api_key: &str) -> Result<Option<PathBuf>, AppError> {
    if api_key.is_empty() {
        return Ok(None);
    }
    let path = std::env::temp_dir().join(format!("aiolm-api-key-{}.txt", uuid::Uuid::new_v4()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&path)
        .map_err(|error| AppError::io("failed to create temporary API key file", &error))?;
    if let Err(error) = writeln!(file, "{api_key}").and_then(|_| file.flush()) {
        drop(file);
        let _ = std::fs::remove_file(&path);
        return Err(AppError::io(
            "failed to write temporary API key file",
            &error,
        ));
    }
    Ok(Some(path))
}

pub fn cleanup_api_key_file(path: Option<&Path>) {
    if let Some(path) = path {
        let _ = std::fs::remove_file(path);
    }
}

/// A successfully launched process and the readiness contract from its plan.
pub struct SpawnedServer {
    pub child: Child,
    pub url: String,
    pub key_file: Option<PathBuf>,
    pub readiness: Readiness,
}

pub type SpawnCapture<'a> = &'a mut dyn FnMut(&Path, &[String]);

/// Spawn the server and drain both output pipes into independent bounded tails.
///
/// The optional observer receives the actual program and final, unredacted
/// arguments only after the child, launch resources and both readers are owned.
/// Callers must mask private values before recording or publishing a snapshot.
/// Process and launch-file I/O retain their source kinds without changing diagnostics.
pub fn spawn(
    cfg: &AppConfig,
    api_key: &str,
    ring: &Arc<ErrBuf>,
    resolved_gpu: &crate::gpu::ResolvedGpu,
    capture: Option<SpawnCapture<'_>>,
) -> Result<SpawnedServer, AppError> {
    let adapter = crate::providers::adapter::resolve(cfg);
    let plan = adapter.launch(cfg, cfg.port, api_key, resolved_gpu)?;
    let bin = plan.program.to_string_lossy().into_owned();
    let api_key_file = if adapter.kind() == crate::providers::adapter::RuntimeKind::Native {
        create_api_key_file(api_key)?
    } else {
        None
    };
    let key_guard = api_key_file.clone().map(ApiKeyFile);
    let mut environment = plan.env;
    let resources = crate::providers::launch_resources::prepare(
        adapter.launch_resources(cfg)?,
        &mut environment,
    )?;
    let working_directory = plan.working_directory;
    let mut args = plan.args;
    if let Some(path) = api_key_file.as_ref() {
        args.push("--api-key-file".into());
        args.push(path.to_string_lossy().into_owned());
    }
    ring.set_secret(api_key);
    let mut command = crate::procutil::std_command(&bin);
    // A PR runtime is user-selected third-party code. Keep its environment
    // consistent with probes and benchmarks, and never hand it inherited
    // credentials or unrelated application state.
    command.env_clear().envs(environment).args(&args);
    if let Some(cwd) = working_directory {
        command.current_dir(cwd);
    }
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    let process = crate::procutil::OwnedChild::spawn(&mut command).map_err(|e| {
        cleanup_api_key_file(api_key_file.as_deref());
        AppError::new(
            AppError::from_io(&e).kind,
            crate::procutil::spawn_error(Path::new(&bin), &e),
        )
    })?;
    let mut child = Child::from(process);
    child.cleanup.key_file = key_guard;
    child.attach_launch_resources(resources)?;
    let stderr = match child.stderr.take() {
        Some(stderr) => stderr,
        None => {
            terminate(&mut child);
            cleanup_api_key_file(api_key_file.as_deref());
            return Err(AppError::internal(
                "inference server stderr pipe was not available",
            ));
        }
    };
    child.cleanup.output_readers.push(
        OutputReader::attach(stderr, ring.clone())
            .map_err(|error| AppError::io("failed to start server stderr reader", &error))?,
    );
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| AppError::internal("inference server stdout pipe was not available"))?;
    child.cleanup.output_readers.push(
        OutputReader::attach(stdout, ring.clone())
            .map_err(|error| AppError::io("failed to start server stdout reader", &error))?,
    );
    if let Some(capture) = capture {
        capture(Path::new(&bin), &args);
    }
    Ok(SpawnedServer {
        child,
        url: format!("http://127.0.0.1:{}/v1", cfg.port),
        key_file: api_key_file,
        readiness: plan.readiness,
    })
}

fn auth_header(api_key: &str) -> String {
    format!("Bearer {api_key}")
}

/// PID of a TCP listener on `port` in one `netstat -ano` line.
#[cfg(any(windows, test))]
fn netstat_listener_pid(line: &str, port: u16) -> Option<u32> {
    let fields = line.split_whitespace().collect::<Vec<_>>();
    if fields.len() < 5
        || !fields[0].eq_ignore_ascii_case("TCP")
        || !fields[3].eq_ignore_ascii_case("LISTENING")
        || !fields[1]
            .rsplit_once(':')
            .is_some_and(|(_, value)| value == port.to_string())
    {
        return None;
    }
    fields[4].parse().ok()
}

#[cfg(target_os = "linux")]
fn proc_tcp_listener_inodes(port: u16) -> Option<std::collections::HashSet<u64>> {
    let mut inodes = std::collections::HashSet::new();
    let mut readable_proc_table = false;

    for path in ["/proc/net/tcp", "/proc/net/tcp6"] {
        let Ok(table) = std::fs::read_to_string(path) else {
            continue;
        };
        readable_proc_table = true;

        inodes.extend(parse_proc_tcp_listener_inodes(&table, port));
    }

    readable_proc_table.then_some(inodes)
}

#[cfg(any(target_os = "linux", test))]
fn parse_proc_tcp_listener_inodes(table: &str, port: u16) -> std::collections::HashSet<u64> {
    table
        .lines()
        .skip(1)
        .filter_map(|line| {
            let fields = line.split_whitespace().collect::<Vec<_>>();
            if fields.len() < 10 || fields[3] != "0A" {
                return None;
            }
            let (_, local_port) = fields[1].rsplit_once(':')?;
            if u16::from_str_radix(local_port, 16).ok()? != port {
                return None;
            }
            // The queues and timer each occupy a colon-separated field. Inode
            // is field 9; field 10 is the socket reference count, not its ID.
            fields[9].parse::<u64>().ok().filter(|inode| *inode != 0)
        })
        .collect()
}

#[cfg(target_os = "linux")]
fn process_has_socket_inode(pid: u32, inodes: &std::collections::HashSet<u64>) -> bool {
    let path = format!("/proc/{pid}/fd");
    let Ok(entries) = std::fs::read_dir(path) else {
        return false;
    };

    entries.flatten().any(|entry| {
        let Ok(target) = std::fs::read_link(entry.path()) else {
            return false;
        };
        let Some(target) = target.to_str() else {
            return false;
        };
        let Some(inode) = target
            .strip_prefix("socket:[")
            .and_then(|value| value.strip_suffix(']'))
            .and_then(|value| value.parse::<u64>().ok())
        else {
            return false;
        };
        inodes.contains(&inode)
    })
}

#[cfg(unix)]
fn lsof_listener_owned_by_child(pid: u32, port: u16) -> bool {
    let pids = std::iter::once(pid)
        .chain(crate::procutil::descendant_pids(pid))
        .map(|pid| pid.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let port_filter = format!("-iTCP:{port}");
    let mut command = crate::procutil::std_command("lsof");
    command.args([
        "-nP",
        "-a",
        "-p",
        &pids,
        &port_filter,
        "-sTCP:LISTEN",
        "-F",
        "pn",
    ]);
    let Ok(output) = crate::procutil::capture_stdout(&mut command, Duration::from_secs(10)) else {
        return false;
    };
    if !output.status.success() {
        return false;
    }

    let port = port.to_string();
    String::from_utf8_lossy(&output.stdout).lines().any(|line| {
        let Some(address) = line.strip_prefix('n') else {
            return false;
        };
        let address = address.split_whitespace().next().unwrap_or_default();
        address
            .rsplit_once(':')
            .is_some_and(|(_, value)| value == port)
    })
}

/// Accept the launched process or its descendants, rather than unrelated
/// siblings sharing its Unix group. Windows also authenticates job members.
#[cfg_attr(not(windows), allow(unused_variables))]
pub(crate) fn listener_owned_by_child(
    pid: u32,
    port: u16,
    owner: Option<crate::procutil::ProcessHandle>,
) -> bool {
    if pid == 0 && owner.is_none() {
        return false;
    }
    #[cfg(windows)]
    {
        let mut command = crate::procutil::std_command("netstat");
        command.args(["-ano", "-p", "tcp"]);
        let Ok(output) = crate::procutil::capture_stdout_with_cap(
            &mut command,
            Duration::from_secs(10),
            4 * 1024 * 1024,
        ) else {
            return false;
        };
        let text = String::from_utf8_lossy(&output.stdout);
        text.lines()
            .filter_map(|line| netstat_listener_pid(line, port))
            .any(|listener| {
                listener == pid || owner.as_ref().is_some_and(|tree| tree.contains(listener))
            })
    }
    #[cfg(target_os = "linux")]
    {
        proc_tcp_listener_inodes(port)
            .map(|inodes| {
                if process_has_socket_inode(pid, &inodes) {
                    return true;
                }
                crate::procutil::descendant_pids(pid)
                    .into_iter()
                    .any(|child_pid| process_has_socket_inode(child_pid, &inodes))
            })
            .unwrap_or_else(|| lsof_listener_owned_by_child(pid, port))
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        lsof_listener_owned_by_child(pid, port)
    }
}

pub(crate) fn port_from_url(url: &str) -> Option<u16> {
    reqwest::Url::parse(url)
        .ok()?
        .port()
        .or_else(|| (url == "http://127.0.0.1:80/v1").then_some(80))
}

async fn stop_readiness_child(shared: &Arc<Mutex<ServerState>>, pid: Option<u32>) {
    let teardown = {
        let mut state = shared.lock().unwrap_or_else(|error| error.into_inner());
        if pid.is_none_or(|pid| state.child.as_ref().is_some_and(|child| child.id() == pid)) {
            state.take_child()
        } else {
            None
        }
    };
    drop(teardown);
    wait_teardowns(shared).await;
}

/// Poll the launch plan's health endpoint and /v1/models until usable or timed out.
/// Cancellation and startup deadlines retain their kinds for command callers.
pub async fn wait_ready(
    shared: Arc<Mutex<ServerState>>,
    url: &str,
    api_key: &str,
    timeout_s: u64,
    err: &Arc<ErrBuf>,
    readiness: Readiness,
) -> Result<(), AppError> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_millis(500))
        .timeout(Duration::from_secs(2))
        .build();
    let client = match client {
        Ok(client) => client,
        Err(error) => {
            stop_readiness_child(&shared, None).await;
            return Err(AppError::internal(format!(
                "failed to create readiness client: {error}"
            )));
        }
    };
    let health = format!("{}{}", url.trim_end_matches("/v1"), readiness.health_path);
    let models = format!("{url}/models");
    let engine = shared
        .lock()
        .map_err(|_| AppError::internal("server state lock was poisoned"))?
        .engine
        .clone();
    let health_authenticated = readiness.health_authenticated;
    let port = match port_from_url(url) {
        Some(port) => port,
        None => {
            stop_readiness_child(&shared, None).await;
            return Err(AppError::validation("server URL has no valid port"));
        }
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(timeout_s);
    let mut listener_mismatch = false;

    while std::time::Instant::now() < deadline {
        let process_status = {
            let mut state = shared
                .lock()
                .map_err(|_| AppError::internal("server state lock was poisoned"))?;
            let child = state
                .child
                .as_mut()
                .ok_or_else(|| AppError::cancelled("server process tracking was lost"))?;
            child.poll_exit()
        };
        match process_status {
            Ok(Some(status)) => {
                let code = status
                    .code()
                    .map(crate::procutil::exit_code_label)
                    .unwrap_or_else(|| "signal".into());
                stop_readiness_child(&shared, None).await;
                let tail = err.tail();
                let trimmed = tail.trim();
                let hint = if let Some(cause) =
                    status.code().and_then(crate::procutil::loader_failure)
                {
                    // The loader wrote nothing; the status is the diagnosis.
                    format!(" The engine could not start: {cause}.")
                } else if trimmed.to_uppercase().contains("SPLIT_MODE_TENSOR")
                    || trimmed.to_lowercase().contains("tensor-split")
                    || trimmed.to_lowercase().contains("tensor split")
                {
                    " This model does not support the Tensor split mode (experimental). Change GPU split mode to Automatic, layer, or row and try again.".into()
                } else {
                    String::new()
                };
                return Err(AppError::unavailable(format!(
                    "server exited before ready ({code}). {trimmed}{hint}"
                )));
            }
            Ok(None) => {}
            Err(error) => {
                stop_readiness_child(&shared, None).await;
                return Err(AppError::io("failed to inspect server process", &error));
            }
        }

        let header = auth_header(api_key);
        let mut health_request = client.get(&health);
        if health_authenticated {
            health_request = health_request.header("Authorization", &header);
        }
        let health_response = health_request.send().await.ok();
        let health_ok = match health_response {
            Some(response) if response.status().is_success() => {
                if engine
                    .as_ref()
                    .is_some_and(|info| info.provider == crate::providers::ProviderId::MlxVlm)
                {
                    response
                        .json::<serde_json::Value>()
                        .await
                        .ok()
                        .is_some_and(|value| {
                            engine.as_ref().is_some_and(|info| {
                                let generation_ready =
                                    !info.tasks.iter().any(|task| task == "generate")
                                        || value
                                            .get("loaded_model")
                                            .and_then(serde_json::Value::as_str)
                                            == Some(readiness.expected_model.as_str());
                                let embeddings_ready =
                                    info.embedding_model.as_ref().is_none_or(|model| {
                                        value
                                            .pointer("/loaded_models/embedding/model")
                                            .and_then(serde_json::Value::as_str)
                                            == Some(model.as_str())
                                    });
                                generation_ready && embeddings_ready
                            })
                        })
                } else {
                    true
                }
            }
            _ => false,
        };
        if health_ok {
            let models_response = client
                .get(&models)
                .header("Authorization", &header)
                .send()
                .await
                .ok();
            if let Some(response) = models_response {
                if response.status().is_success() {
                    let payload = response.json::<serde_json::Value>().await.ok();
                    let model_id = payload
                        .as_ref()
                        .and_then(|value| value.get("data"))
                        .and_then(serde_json::Value::as_array)
                        .and_then(|items| {
                            items.iter().find(|item| {
                                item.get("id")
                                    .and_then(serde_json::Value::as_str)
                                    .is_some_and(|id| {
                                        id == readiness.expected_model
                                            || readiness
                                                .expected_model_aliases
                                                .iter()
                                                .any(|alias| alias == id)
                                    })
                            })
                        })
                        .and_then(|item| item.get("id"))
                        .and_then(serde_json::Value::as_str)
                        .filter(|id| !id.trim().is_empty())
                        .map(str::to_owned)
                        .or_else(|| {
                            engine
                                .as_ref()
                                .filter(|info| {
                                    info.provider == crate::providers::ProviderId::MlxVlm
                                })
                                .map(|_| readiness.expected_model.clone())
                        });
                    if let Some(model_id) = model_id {
                        let (pid, owner) = shared
                            .lock()
                            .map_err(|_| AppError::internal("server state lock was poisoned"))?
                            .child
                            .as_ref()
                            .map(|child| (child.id(), child.process_handle()))
                            .ok_or_else(|| {
                                AppError::cancelled("server process tracking was lost")
                            })?;
                        let owns_listener = tokio::task::spawn_blocking(move || {
                            listener_owned_by_child(pid, port, owner)
                        })
                        .await
                        .unwrap_or(false);
                        if owns_listener {
                            let confirmed = if let Some(mut info) = engine.clone() {
                                if info.provider == crate::providers::ProviderId::Llama {
                                    // Use the launch-confirmed alias, retaining the original
                                    // filesystem bindings on ServerState for memory/status.
                                    info.upstream_model = model_id.clone();
                                    if info.embedding_model.is_some() {
                                        info.embedding_model = Some(model_id.clone());
                                    }
                                }
                                let confirmation = tokio::time::timeout_at(
                                    tokio::time::Instant::from_std(deadline),
                                    crate::providers::execution::confirm_ready(
                                        info, &client, url, api_key, deadline,
                                    ),
                                )
                                .await
                                .map_err(|_| {
                                    AppError::timeout(
                                        "runtime task verification exceeded the server startup deadline",
                                    )
                                })
                                .and_then(|result| result);
                                match confirmation {
                                    Ok(info) => Some(info),
                                    Err(error) => {
                                        stop_readiness_child(&shared, Some(pid)).await;
                                        return Err(error);
                                    }
                                }
                            } else {
                                None
                            };
                            if let Ok(mut state) = shared.lock() {
                                if !state.child.as_ref().is_some_and(|child| child.id() == pid) {
                                    return Err(AppError::cancelled("server start cancelled"));
                                }
                                if let Some(info) = confirmed {
                                    state.engine = Some(info);
                                }
                                state.model = model_id;
                            }
                            return Ok(());
                        }
                        listener_mismatch = true;
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }

    stop_readiness_child(&shared, None).await;
    let tail = err.tail();
    let ownership = if listener_mismatch {
        "the configured port was not owned by the managed server process"
    } else {
        ""
    };
    Err(AppError::timeout(format!(
        "server start timed out after {timeout_s}s while waiting for model loading and warmup. {} {}",
        ownership,
        tail.trim()
    )))
}

fn terminate(child: &mut Child) {
    child.process.terminate();
}

/// Kill and reap the child process. The caller controls whether the error ring is cleared.
pub fn kill(child: &mut Option<Child>, err: Option<Arc<ErrBuf>>) {
    if let Some(mut process) = child.take() {
        terminate(&mut process);
    }
    if let Some(error_ring) = err {
        error_ring.clear();
        error_ring.clear_secret();
    }
}

/// Detect a `Ready` session whose child has already exited (crashed, was
/// killed out of band, or could not even be inspected) and move it to
/// `Crashed` with a diagnostic. Shared by the legacy single-session status
/// command and the session registry (`session::build_status`) so both agree
/// on what "the process died" means instead of drifting apart.
/// Drop the returned cleanup owner only after releasing the session state lock.
#[must_use]
pub fn reap_if_exited(state: &mut ServerState, err: &Arc<ErrBuf>) -> Option<Teardown> {
    if state.lifecycle != Lifecycle::Ready {
        return None;
    }
    let exited = match state.child.as_mut() {
        Some(child) => match child.poll_exit() {
            Ok(status) => status,
            Err(error) => {
                let tail = err.tail();
                let teardown = state.take_child_clearing(err);
                state.api_key.clear();
                state.redaction_secret.clear();
                state.mmproj.clear();
                state.lifecycle = Lifecycle::Crashed;
                state.active_requests = 0;
                state.frontend_active_requests = 0;
                state.execution = None;
                state.last_error = Some(if tail.trim().is_empty() {
                    format!("failed to inspect server process: {error}")
                } else {
                    format!("failed to inspect server process: {error}. {}", tail.trim())
                });
                return teardown;
            }
        },
        None => Some(std::process::ExitStatus::default()),
    };
    let status = exited?;
    let teardown = state.take_child();
    state.api_key.clear();
    state.redaction_secret.clear();
    state.mmproj.clear();
    state.lifecycle = Lifecycle::Crashed;
    state.active_requests = 0;
    state.frontend_active_requests = 0;
    state.execution = None;
    let tail = err.tail();
    let code = status
        .code()
        .map(|value| value.to_string())
        .unwrap_or_else(|| "signal".into());
    state.last_error = Some(if tail.trim().is_empty() {
        format!("inference server exited unexpectedly ({code})")
    } else {
        format!(
            "inference server exited unexpectedly ({code}). {}",
            tail.trim()
        )
    });
    teardown
}

#[cfg(test)]
mod tests {
    #[test]
    fn catalog_options_reach_the_server_without_request_defaults_removing_them() {
        let cfg = crate::config::AppConfig {
            server_args: vec![
                "--no-mmap".into(),
                "--mlock".into(),
                "--threads-batch".into(),
                "12".into(),
                "--top-p".into(),
                "0.8".into(),
                "--cache-ram".into(),
                "-1".into(),
            ],
            runtime_defaults: vec!["top_p".into()],
            cache_type_k: "iq4_nl".into(),
            ..Default::default()
        };
        let mut roundtrip: crate::config::AppConfig =
            serde_json::from_str(&serde_json::to_string(&cfg).unwrap()).unwrap();
        roundtrip.normalize();
        assert_eq!(roundtrip.cache_type_k, "iq4_nl");
        let args = super::build_args(&roundtrip, "secret");
        assert!(args.ends_with(&cfg.server_args));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--cache-type-k", "iq4_nl"]));
    }
    use super::*;

    #[test]
    fn build_args_binds_loopback_without_exposing_supplied_token() {
        let cfg = AppConfig {
            active_model: "model.gguf".into(),
            reasoning_effort: "xhigh".into(),
            server_args: vec!["--jinja".into()],
            ..AppConfig::default()
        };
        let args = build_args(&cfg, "per-process-token");
        assert!(args.windows(2).any(|pair| pair == ["--host", "127.0.0.1"]));
        assert!(!args.iter().any(|arg| arg.contains("per-process-token")));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--reasoning-effort", "xhigh"]));
        assert!(args.iter().any(|arg| arg == "--jinja"));
    }

    #[test]
    fn build_args_omits_gpu_placement_flags_when_unresolved() {
        let cfg = AppConfig {
            active_model: "model.gguf".into(),
            ..AppConfig::default()
        };
        let args = build_args(&cfg, "token");
        for flag in ["--device", "--main-gpu", "--split-mode", "--tensor-split"] {
            assert!(
                !args.iter().any(|arg| arg == flag),
                "{flag} must stay out when not configured"
            );
        }
    }

    #[test]
    fn cpu_backend_uses_host_for_main_draft_and_projector_without_changing_saved_tuning() {
        let cfg = AppConfig {
            active_backend: "cpu".into(),
            active_model: "model.gguf".into(),
            ngl: 99,
            runtime_defaults: vec!["ngl".into(), "spec_draft_ngl".into()],
            mmproj: "projector.gguf".into(),
            spec_type: "draft".into(),
            spec_draft_model: "draft.gguf".into(),
            spec_draft_ngl: "all".into(),
            spec_draft_device: "MTL0".into(),
            server_args: vec![
                "--op-offload".into(),
                "--mmproj-offload".into(),
                "--override-tensor".into(),
                "blk.*=MTL0".into(),
                "--no-mmap".into(),
            ],
            ..AppConfig::default()
        };
        let before = serde_json::to_value(&cfg).unwrap();
        let resolved = crate::gpu::ResolvedGpu {
            device_flag: Some("MTL0".into()),
            draft_device: Some("MTL0".into()),
            ..crate::gpu::ResolvedGpu::default()
        };
        let args = build_args_with_gpu(&cfg, "", &resolved);
        for pair in [
            ["--device", "none"],
            ["--n-gpu-layers", "0"],
            ["--spec-draft-device", "none"],
            ["--spec-draft-ngl", "0"],
            ["--mmproj", "projector.gguf"],
            ["--spec-draft-model", "draft.gguf"],
        ] {
            assert!(args.windows(2).any(|actual| actual == pair));
        }
        for flag in [
            "--no-kv-offload",
            "--no-op-offload",
            "--no-mmproj-offload",
            "--no-mmap",
        ] {
            assert!(args.iter().any(|arg| arg == flag));
        }
        assert!(!args.iter().any(|arg| arg.contains("MTL0")));
        assert_eq!(serde_json::to_value(&cfg).unwrap(), before);
    }

    #[test]
    fn build_args_with_gpu_emits_every_resolved_placement_flag() {
        let cfg = AppConfig {
            active_model: "model.gguf".into(),
            ..AppConfig::default()
        };
        let resolved = crate::gpu::ResolvedGpu {
            device_flag: Some("CUDA0,CUDA1".into()),
            main_gpu_index: Some(1),
            split_mode: Some("row"),
            tensor_split: vec![0.6, 0.4],
            draft_device: Some("CUDA1".into()),
        };
        let args = build_args_with_gpu(&cfg, "token", &resolved);
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--device", "CUDA0,CUDA1"]));
        assert!(args.windows(2).any(|pair| pair == ["--main-gpu", "1"]));
        assert!(args.windows(2).any(|pair| pair == ["--split-mode", "row"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--tensor-split", "0.6,0.4"]));
        // No speculative decoding was configured, so the resolved draft
        // device must not leak into a --spec-draft-device flag on its own.
        assert!(!args.iter().any(|arg| arg == "--spec-draft-device"));
    }

    #[test]
    fn explicit_spec_draft_device_wins_over_resolved_gpu_draft_device() {
        let cfg = AppConfig {
            active_model: "model.gguf".into(),
            spec_type: "draft".into(),
            spec_draft_model: "draft.gguf".into(),
            spec_draft_device: "Vulkan5".into(),
            ..AppConfig::default()
        };
        let resolved = crate::gpu::ResolvedGpu {
            draft_device: Some("CUDA1".into()),
            ..crate::gpu::ResolvedGpu::default()
        };
        let args = build_args_with_gpu(&cfg, "token", &resolved);
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--spec-draft-device", "Vulkan5"]));
        assert!(!args.iter().any(|arg| arg == "CUDA1"));

        let cfg_without_explicit_device = AppConfig {
            spec_draft_device: String::new(),
            ..cfg
        };
        let args = build_args_with_gpu(&cfg_without_explicit_device, "token", &resolved);
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--spec-draft-device", "CUDA1"]));
    }

    #[test]
    fn explicit_http80_readiness_port_is_recovered_without_a_listener() {
        assert_eq!(port_from_url("http://127.0.0.1:80/v1"), Some(80));
        assert_eq!(port_from_url("http://127.0.0.1:8080/v1"), Some(8080));
        assert_eq!(port_from_url("http://127.0.0.1/v1"), None);
        assert_eq!(port_from_url("not a URL"), None);
    }

    #[test]
    fn netstat_listener_ownership_requires_managed_pid_and_port() {
        let line = "  TCP    127.0.0.1:8080    0.0.0.0:0    LISTENING    24128";
        assert_eq!(netstat_listener_pid(line, 8080), Some(24128));
        assert_eq!(netstat_listener_pid(line, 8081), None);
        let connection = "  TCP    127.0.0.1:8080    127.0.0.1:50013    ESTABLISHED    24128";
        assert_eq!(netstat_listener_pid(connection, 8080), None);
    }

    /// A venv `python.exe` launcher re-spawns the interpreter that listens, so
    /// the listener is a grandchild in the owned job, never the direct child.
    #[cfg(windows)]
    #[test]
    fn windows_listener_in_the_owned_job_counts_and_an_outside_listener_does_not() {
        let free_port = || {
            std::net::TcpListener::bind("127.0.0.1:0")
                .unwrap()
                .local_addr()
                .unwrap()
                .port()
        };
        let listen = |port: u16| {
            format!(
                "$l=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,{port});$l.Start();Start-Sleep 60"
            )
        };
        let (owned_port, outside_port) = (free_port(), free_port());
        let mut launcher = crate::procutil::std_command("cmd");
        launcher
            .args([
                "/c",
                "powershell",
                "-NoProfile",
                "-Command",
                &listen(owned_port),
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut owned = crate::procutil::OwnedChild::spawn(&mut launcher).unwrap();
        let mut outside = crate::procutil::std_command("powershell")
            .args(["-NoProfile", "-Command", &listen(outside_port)])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let tree = owned.process_handle();
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut seen = false;
        while Instant::now() < deadline && !seen {
            seen = listener_owned_by_child(owned.id(), owned_port, tree.clone());
            std::thread::sleep(Duration::from_millis(200));
        }
        let exact_pid_only = listener_owned_by_child(owned.id(), owned_port, None);
        let mut outside_seen = false;
        while Instant::now() < deadline && !outside_seen {
            outside_seen = std::net::TcpStream::connect(("127.0.0.1", outside_port)).is_ok();
            std::thread::sleep(Duration::from_millis(200));
        }
        let outside_claimed = listener_owned_by_child(owned.id(), outside_port, tree);
        owned.terminate();
        let _ = outside.kill();
        let _ = outside.wait();
        assert!(seen, "the grandchild listener in the owned job must count");
        assert!(!exact_pid_only, "the launcher PID itself does not listen");
        assert!(outside_seen, "the outside listener must have started");
        assert!(
            !outside_claimed,
            "a listener outside the job must not count"
        );
    }

    #[test]
    fn linux_listener_ownership_reads_inodes_instead_of_reference_counts() {
        let table = concat!(
            "sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n",
            "0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 456789 1 0\n",
            "1: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 987654 2 0\n",
            "2: 0100007F:1F90 0100007F:1234 01 00000000:00000000 00:00000000 00000000 1000 0 222222 1 0\n",
            "3: 0100007F:1F91 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 333333 1 0\n",
            "4: 0100007F:1F90 00000000:0000 0A truncated\n",
        );
        assert_eq!(
            parse_proc_tcp_listener_inodes(table, 8080),
            std::collections::HashSet::from([456789, 987654])
        );
        assert!(parse_proc_tcp_listener_inodes(table, 9000).is_empty());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_listener_ownership_identifies_a_real_socket() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(listener_owned_by_child(std::process::id(), port, None));
        assert!(!listener_owned_by_child(0, port, None));
    }

    #[cfg(unix)]
    #[test]
    fn readiness_rejects_a_different_process_owning_the_http_listener() {
        use std::io::{BufRead as _, Write as _};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicBool, Ordering};

        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind dummy HTTP server");
        let port = listener
            .local_addr()
            .expect("read dummy server address")
            .port();
        listener
            .set_nonblocking(true)
            .expect("set dummy server nonblocking");
        let stop = Arc::new(AtomicBool::new(false));
        let server_stop = Arc::clone(&stop);
        let server_thread = std::thread::spawn(move || {
            while !server_stop.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_read_timeout(Some(Duration::from_millis(100)));
                        let mut reader = std::io::BufReader::new(&mut stream);
                        let mut request = String::new();
                        let mut authenticated = false;
                        let _ = reader.read_line(&mut request);
                        loop {
                            let mut header = String::new();
                            if reader.read_line(&mut header).unwrap_or(0) == 0 || header == "\r\n" {
                                break;
                            }
                            authenticated |=
                                header.to_ascii_lowercase().starts_with("authorization:");
                        }
                        drop(reader);
                        let accepted = (request.starts_with("GET /launch-health ")
                            && !authenticated)
                            || (request.starts_with("GET /v1/models ") && authenticated);
                        let status = if accepted { "200 OK" } else { "404 Not Found" };
                        let body = r#"{"data":[{"id":"wrong-model"},{"id":"dummy-model"}]}"#;
                        let response = format!(
                            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(response.as_bytes());
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        let child = Command::new("sh")
            .args(["-c", "exec sleep 30"])
            .spawn()
            .expect("spawn non-listening managed child");
        let shared = Arc::new(Mutex::new(ServerState::default()));
        let url = format!("http://127.0.0.1:{port}/v1");
        shared.lock().expect("server state lock").attach_starting(
            child,
            url.clone(),
            "token".to_string(),
            "model.gguf".to_string(),
            String::new(),
            String::new(),
        );
        let err = Arc::new(ErrBuf::default());
        let result = tokio::runtime::Runtime::new()
            .expect("create test runtime")
            // The fixture must finish two HTTP round trips and the native
            // listener-owner lookup before the deadline, even when parallel
            // tests saturate a hosted runner. Keep the child alive beyond it.
            .block_on(wait_ready(
                shared.clone(),
                &url,
                "token",
                5,
                &err,
                Readiness {
                    health_path: "/launch-health".into(),
                    health_authenticated: false,
                    expected_model: "dummy-model".into(),
                    expected_model_aliases: Vec::new(),
                },
            ));

        stop.store(true, Ordering::Release);
        server_thread.join().expect("join dummy HTTP server");
        let child_reaped = {
            let mut state = shared.lock().expect("server state lock");
            let reaped = state.child.is_none();
            if !reaped {
                kill(&mut state.child, None);
            }
            reaped
        };
        assert!(child_reaped);
        let error = result.expect_err("readiness must reject the unrelated HTTP server");
        assert_eq!(error.kind, crate::error::ErrorKind::Timeout);
        assert!(
            error
                .message
                .contains("not owned by the managed server process"),
            "expected the listener ownership diagnostic, got: {error}"
        );
    }

    #[test]
    fn build_args_omits_auth_flag_for_explicit_headless_no_auth_mode() {
        let cfg = AppConfig {
            active_model: "model.gguf".into(),
            ..AppConfig::default()
        };
        let args = build_args(&cfg, "");
        assert!(!args.iter().any(|arg| arg == "--api-key"));
        assert!(!args.iter().any(|arg| arg.contains("per-process-token")));
    }

    #[test]
    fn api_key_file_is_removed_after_child_startup() {
        let path = create_api_key_file("per-process-token")
            .expect("key file creation should succeed")
            .expect("non-empty key should create a file");
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "per-process-token\n"
        );
        cleanup_api_key_file(Some(&path));
        assert!(!path.exists());
    }

    #[test]
    fn build_args_includes_lifecycle_and_lora_controls() {
        let cfg = AppConfig {
            active_model: "model.gguf".into(),
            parallel: 4,
            request_timeout_seconds: 120,
            sleep_idle_seconds: 900,
            lora_adapters: vec![crate::config::LoraAdapterConfig {
                path: "style.gguf".into(),
                scale: 0.65,
                enabled: true,
            }],
            ..AppConfig::default()
        };
        let args = build_args(&cfg, "token");
        assert!(args.windows(2).any(|pair| pair == ["--parallel", "4"]));
        assert!(args.windows(2).any(|pair| pair == ["--timeout", "120"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--sleep-idle-seconds", "900"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--lora-scaled", "style.gguf:0.65"]));
    }

    #[test]
    fn error_tail_redacts_a_secret_after_it_is_cleared_from_public_state() {
        let ring = ErrBuf::default();
        ring.set_secret("local-secret");
        ring.push(b"authentication failed for local-secret");
        assert_eq!(ring.tail(), "authentication failed for [REDACTED]");
    }

    #[test]
    fn wrapped_error_logs_preserve_unicode_decoding_and_secret_redaction() {
        let ring = ErrBuf::default();
        ring.set_secret("session-key");
        let payload = format!("{}session-key", "🙂".repeat(CAP / 4 + 1));
        for chunk in payload.as_bytes().chunks(3) {
            ring.push(chunk);
        }
        let expected = String::from_utf8_lossy(&payload.as_bytes()[payload.len() - CAP..])
            .replace("session-key", "[REDACTED]");
        assert_eq!(ring.tail(), expected);

        ring.clear();
        ring.push(b"next session-key");
        assert_eq!(ring.tail(), "next [REDACTED]");
    }

    #[test]
    fn core_output_survives_wrapper_overflow_and_clears_for_the_next_launch() {
        let ring = ErrBuf::default();
        ring.set_secret("synthetic-session-key");
        let core = "\x1b[31mcore failure 🙂 synthetic-session-key\x1b[0m";
        for chunk in core.as_bytes().chunks(3) {
            ring.push_stdout(chunk);
        }
        ring.push(&vec![b'x'; CAP * 16]);
        ring.push(b"\nwrapper failure synthetic-session-key");
        let log = ring.tail();
        assert!(log.contains("[stdout]\ncore failure 🙂 [REDACTED]"));
        assert!(log.contains("[stderr]\n"));
        assert!(log.contains("wrapper failure [REDACTED]"));
        assert!(!log.contains("synthetic-session-key"));
        assert!(!log.contains('\x1b'));
        assert!(log.len() < CAP * 3);
        ring.clear();
        assert!(ring.tail().is_empty());
        ring.push_stdout(b"new launch synthetic-session-key");
        assert_eq!(ring.tail(), "[stdout]\nnew launch [REDACTED]");
    }

    #[test]
    fn dropping_output_readers_does_not_wait_for_a_live_writer() {
        let mut command = if cfg!(windows) {
            let mut command = crate::procutil::std_command("cmd");
            command.args(["/c", "ping -n 60 127.0.0.1 > nul"]);
            command
        } else {
            let mut command = crate::procutil::std_command("sh");
            command.args(["-c", "sleep 60"]);
            command
        };
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut process = crate::procutil::OwnedChild::spawn(&mut command).unwrap();
        let ring = Arc::new(ErrBuf::default());
        let stdout = OutputReader::attach(process.stdout.take().unwrap(), ring.clone()).unwrap();
        let stderr = OutputReader::attach(process.stderr.take().unwrap(), ring).unwrap();
        let started = Instant::now();
        drop((stdout, stderr));
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "reader teardown must not await pipe EOF"
        );
        assert!(process.try_wait().unwrap().is_none());
        process.terminate();
        assert!(process.try_wait().unwrap().is_some());
    }

    #[test]
    fn lifecycle_activity_blocks_unload_while_a_request_is_active() {
        let mut state = ServerState::new();
        state.last_activity_at = std::time::Instant::now() - Duration::from_secs(20);
        assert!(state.auto_unload_due(10));
        state.begin_request();
        assert_eq!(state.active_requests, 1);
        assert!(!state.auto_unload_due(10));
        state.end_request();
        assert_eq!(state.active_requests, 0);
        assert!(!state.auto_unload_due(10));
        state.last_activity_at = std::time::Instant::now() - Duration::from_secs(20);
        assert!(state.auto_unload_due(10));
    }

    #[test]
    fn stopping_invalidates_the_in_flight_launch_generation() {
        let mut state = ServerState::default();
        let launch = state.begin_launch();
        assert!(state.is_current_launch(launch));

        state.cancel_launch();

        assert!(!state.is_current_launch(launch));
        assert_eq!(state.lifecycle, Lifecycle::Stopped);
    }

    #[test]
    fn memory_estimate_accounts_for_model_projector_adapters_and_slots() {
        let root = std::env::temp_dir().join(format!("aiolm-memory-{}", std::process::id()));
        std::fs::create_dir_all(&root).expect("create memory fixture");
        let model = root.join("model.gguf");
        let projector = root.join("mmproj.gguf");
        let adapter = root.join("style.gguf");
        std::fs::write(&model, vec![0_u8; 2 * 1024 * 1024]).expect("write model fixture");
        std::fs::write(&projector, vec![0_u8; 1024 * 1024]).expect("write projector fixture");
        std::fs::write(&adapter, vec![0_u8; 1024 * 1024]).expect("write adapter fixture");
        let cfg = AppConfig {
            ctx_size: 2048,
            parallel: 2,
            lora_adapters: vec![crate::config::LoraAdapterConfig {
                path: adapter.to_string_lossy().into_owned(),
                scale: 1.0,
                enabled: true,
            }],
            ..AppConfig::default()
        };
        let estimate =
            estimate_memory(&cfg, &model.to_string_lossy(), &projector.to_string_lossy());
        assert_eq!(estimate.model_mb, 2);
        assert_eq!(estimate.projector_mb, 1);
        assert_eq!(estimate.adapters_mb, 1);
        assert!(estimate.kv_mb > 0);
        assert!(estimate.total_mb > estimate.model_mb);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn python_file_and_snapshot_sizes_do_not_inherit_llama_allocations() {
        let root =
            std::env::temp_dir().join(format!("aiolm-python-memory-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let gguf = root.join("dense.gguf");
        std::fs::File::create(&gguf)
            .unwrap()
            .set_len(2 * 1024 * 1024)
            .unwrap();
        let snapshot = root.join("snapshot");
        std::fs::create_dir(&snapshot).unwrap();
        std::fs::write(snapshot.join("config.json"), b"{}").unwrap();
        std::fs::File::create(snapshot.join("model.safetensors"))
            .unwrap()
            .set_len(3 * 1024 * 1024)
            .unwrap();
        let cfg = AppConfig {
            active_provider: "vllm".into(),
            ctx_size: 32768,
            parallel: 8,
            ..Default::default()
        };
        for (model, size) in [(&gguf, 2), (&snapshot, 4)] {
            let estimate = estimate_memory(&cfg, &model.to_string_lossy(), "unused-projector.gguf");
            assert_eq!(estimate.model_mb, size);
            assert_eq!(
                (estimate.kv_mb, estimate.projector_mb, estimate.total_mb),
                (0, 0, 0)
            );
            assert_eq!(estimate.source, "unknown");
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn status_memory_uses_selected_model_when_stopped_and_loaded_model_when_running() {
        let root =
            std::env::temp_dir().join(format!("aiolm-status-memory-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let selected = root.join("selected.gguf");
        let loaded = root.join("loaded.gguf");
        std::fs::File::create(&selected)
            .unwrap()
            .set_len(16 * 1024 * 1024)
            .unwrap();
        std::fs::File::create(&loaded)
            .unwrap()
            .set_len(8 * 1024 * 1024)
            .unwrap();
        let cfg = AppConfig {
            active_model: selected.to_string_lossy().into_owned(),
            ..Default::default()
        };
        let mut state = ServerState::default();
        assert_eq!(estimate_status_memory(&cfg, &state).model_mb, 16);
        assert_eq!(estimate_status_memory(&cfg, &state).source, "filesystem");
        state.model = loaded.to_string_lossy().into_owned();
        state.lifecycle = Lifecycle::Ready;
        assert_eq!(estimate_status_memory(&cfg, &state).model_mb, 8);
        state.lifecycle = Lifecycle::Stopped;
        assert_eq!(estimate_status_memory(&cfg, &state).model_mb, 16);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn build_args_includes_literal_advanced_args_and_honors_flag_overrides() {
        let cfg = AppConfig {
            active_model: "model.gguf".into(),
            server_args: vec![
                "--min-p".into(),
                "0.05".into(),
                "--no-cont-batching".into(),
                "--webui".into(),
            ],
            ..AppConfig::default()
        };
        let args = build_args(&cfg, "token");
        assert!(args.windows(2).any(|pair| pair == ["--min-p", "0.05"]));
        assert!(args.iter().any(|arg| arg == "--no-cont-batching"));
        assert!(args.iter().any(|arg| arg == "--webui"));
        assert!(!args.iter().any(|arg| arg == "--cont-batching"));
        assert!(!args.iter().any(|arg| arg == "--no-webui"));
    }

    #[test]
    fn build_args_recognizes_cont_batching_and_webui_aliases() {
        for (batch_alias, webui_alias) in [("-cb", "--ui"), ("-nocb", "--no-ui")] {
            let cfg = AppConfig {
                active_model: "model.gguf".into(),
                server_args: vec![batch_alias.into(), webui_alias.into()],
                ..AppConfig::default()
            };
            let args = build_args(&cfg, "token");
            assert!(args.iter().any(|arg| arg == batch_alias));
            assert!(args.iter().any(|arg| arg == webui_alias));
            assert!(!args.iter().any(|arg| arg == "--cont-batching"));
            assert!(!args.iter().any(|arg| arg == "--no-cont-batching"));
            assert!(!args.iter().any(|arg| arg == "--no-webui"));
        }
    }

    #[test]
    fn build_args_includes_mtp_and_reasoning_controls() {
        let cfg = AppConfig {
            active_model: "model-with-mtp.gguf".into(),
            spec_type: "draft-mtp".into(),
            spec_draft_n_max: 5,
            spec_draft_n_min: 1,
            spec_draft_p_min: 0.75,
            spec_draft_p_split: 0.2,
            spec_draft_ngl: "all".into(),
            spec_draft_device: "Vulkan0".into(),
            reasoning: "on".into(),
            reasoning_format: "deepseek".into(),
            reasoning_effort: "high".into(),
            reasoning_budget: 4096,
            reasoning_preserve: "on".into(),
            ..AppConfig::default()
        };
        let args = build_args(&cfg, "token");
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--spec-type", "draft-mtp"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--spec-draft-n-max", "5"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--spec-draft-n-min", "1"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--spec-draft-p-min", "0.75"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--spec-draft-p-split", "0.2"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--spec-draft-ngl", "all"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--spec-draft-device", "Vulkan0"]));
        assert!(args.windows(2).any(|pair| pair == ["--reasoning", "on"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--reasoning-format", "deepseek"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--reasoning-effort", "high"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--reasoning-budget", "4096"]));
        assert!(args.iter().any(|arg| arg == "--reasoning-preserve"));

        let request_only = AppConfig {
            reasoning_effort: "none".into(),
            ..cfg
        };
        let request_args = build_args(&request_only, "token");
        assert!(!request_args.iter().any(|arg| arg == "--reasoning-effort"));
    }

    #[test]
    fn build_args_includes_multimodal_projector() {
        let cfg = AppConfig {
            active_model: "qwen38.gguf".into(),
            mmproj: "mmproj-Qwen3.8-F32.gguf".into(),
            ..AppConfig::default()
        };
        let args = build_args(&cfg, "token");
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--mmproj", "mmproj-Qwen3.8-F32.gguf"]));
    }

    #[test]
    fn dedicated_arguments_are_emitted_once_and_advanced_values_cannot_win() {
        let cfg = AppConfig {
            active_model: "model.gguf".into(),
            ngl: 77,
            ctx_size: 8192,
            server_args: vec![
                "--min-p".into(),
                "0.05".into(),
                "--ctx-size".into(),
                "999".into(),
            ],
            ..AppConfig::default()
        };
        assert!(cfg.validate().is_err());
        let safe = AppConfig {
            server_args: vec!["--min-p".into(), "0.05".into()],
            ..cfg
        };
        let args = build_args(&safe, "token");
        assert_eq!(
            args.iter()
                .filter(|arg| arg.as_str() == "--ctx-size")
                .count(),
            1
        );
        assert!(args.windows(2).any(|pair| pair == ["--ctx-size", "8192"]));
    }

    #[test]
    fn startup_child_is_tracked_before_readiness() {
        let child = if cfg!(windows) {
            Command::new("cmd")
                .args(["/C", "exit", "0"])
                .spawn()
                .unwrap()
        } else {
            Command::new("sh").args(["-c", "exit 0"]).spawn().unwrap()
        };
        let mut state = ServerState::default();
        state.attach_starting(
            child,
            "http://127.0.0.1:8080/v1".to_string(),
            "token".to_string(),
            "model.gguf".to_string(),
            "mmproj.gguf".to_string(),
            "draft.gguf".to_string(),
        );
        assert_eq!(state.lifecycle, Lifecycle::Starting);
        assert!(state.child.is_some());
        assert_eq!(state.api_key, "token");
        assert_eq!(state.model, "model.gguf");
        assert_eq!(state.mmproj, "mmproj.gguf");
        kill(&mut state.child, None);
    }

    #[test]
    fn readiness_reports_lost_process_tracking_as_cancelled() {
        let shared = Arc::new(Mutex::new(ServerState::default()));
        let err = Arc::new(ErrBuf::default());
        let error = tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(wait_ready(
                shared,
                "http://127.0.0.1:59999/v1",
                "token",
                1,
                &err,
                Readiness {
                    health_path: "/health".into(),
                    health_authenticated: true,
                    expected_model: "model.gguf".into(),
                    expected_model_aliases: Vec::new(),
                },
            ))
            .expect_err("an untracked process must cancel readiness");
        assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
        assert_eq!(error.message, "server process tracking was lost");
    }

    #[test]
    fn readiness_reports_an_invalid_server_url_as_validation() {
        let shared = Arc::new(Mutex::new(ServerState::default()));
        let err = Arc::new(ErrBuf::default());
        let error = tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(wait_ready(
                shared,
                "not a server URL",
                "token",
                1,
                &err,
                Readiness {
                    health_path: "/health".into(),
                    health_authenticated: true,
                    expected_model: "model.gguf".into(),
                    expected_model_aliases: Vec::new(),
                },
            ))
            .expect_err("an invalid URL must fail readiness");
        assert_eq!(error.kind, crate::error::ErrorKind::Validation);
        assert_eq!(error.message, "server URL has no valid port");
    }

    #[test]
    fn readiness_timeout_reaps_the_tracked_child() {
        let child = if cfg!(windows) {
            Command::new("cmd")
                .args(["/C", "ping 127.0.0.1 -n 8 > NUL"])
                .spawn()
                .unwrap()
        } else {
            Command::new("sh").args(["-c", "sleep 8"]).spawn().unwrap()
        };
        let shared = Arc::new(Mutex::new(ServerState::default()));
        shared.lock().unwrap().attach_starting(
            child,
            "http://127.0.0.1:59999/v1".to_string(),
            "token".to_string(),
            "model.gguf".to_string(),
            String::new(),
            String::new(),
        );
        let err = Arc::new(ErrBuf::default());
        err.push(b"loading model tensors");
        let result = tokio::runtime::Runtime::new().unwrap().block_on(wait_ready(
            shared.clone(),
            "http://127.0.0.1:59999/v1",
            "token",
            1,
            &err,
            Readiness {
                health_path: "/health".into(),
                health_authenticated: true,
                expected_model: "model.gguf".into(),
                expected_model_aliases: Vec::new(),
            },
        ));
        let error = result.expect_err("an unresponsive server must time out");
        assert_eq!(error.kind, crate::error::ErrorKind::Timeout);
        assert!(error.message.contains("server start timed out after 1s"));
        assert!(error.message.contains("loading model tensors"));
        assert!(shared.lock().unwrap().child.is_none());
    }

    #[test]
    fn readiness_reports_process_exit_without_waiting_for_the_start_deadline() {
        let child = if cfg!(windows) {
            Command::new("cmd")
                .args(["/C", "exit", "7"])
                .spawn()
                .unwrap()
        } else {
            Command::new("sh").args(["-c", "exit 7"]).spawn().unwrap()
        };
        let shared = Arc::new(Mutex::new(ServerState::default()));
        let url = "http://127.0.0.1:59999/v1";
        shared.lock().unwrap().attach_starting(
            child,
            url.into(),
            "token".into(),
            "model.gguf".into(),
            String::new(),
            String::new(),
        );
        let err = Arc::new(ErrBuf::default());
        err.push(b"failed to allocate model buffer");
        let result = tokio::runtime::Runtime::new().unwrap().block_on(async {
            tokio::time::timeout(
                Duration::from_secs(10),
                wait_ready(
                    shared.clone(),
                    url,
                    "token",
                    SERVER_START_TIMEOUT_SECS,
                    &err,
                    Readiness {
                        health_path: "/health".into(),
                        health_authenticated: true,
                        expected_model: "model.gguf".into(),
                        expected_model_aliases: Vec::new(),
                    },
                ),
            )
            .await
        });
        let child_reaped = {
            let mut state = shared.lock().unwrap();
            let reaped = state.child.is_none();
            kill(&mut state.child, None);
            reaped
        };
        let error = result
            .expect("an exited server must fail promptly")
            .expect_err("a failed process must not become ready");
        assert_eq!(error.kind, crate::error::ErrorKind::Unavailable);
        assert!(error.message.contains("server exited before ready (7)"));
        assert!(error.message.contains("failed to allocate model buffer"));
        assert!(child_reaped);
    }
    #[cfg(windows)]
    #[test]
    fn dropping_a_server_owner_reclaims_process_key_file_and_reader() {
        for _ in 0..3 {
            let mut command = crate::procutil::std_command("cmd");
            command
                .args(["/c", "ping -n 60 127.0.0.1 > nul"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped());
            let mut process = crate::procutil::OwnedChild::spawn(&mut command).unwrap();
            let exit = crate::procutil::ProcessExitProbe::open(process.id()).unwrap();
            let path = create_api_key_file("synthetic-start-token")
                .unwrap()
                .unwrap();
            let reader =
                OutputReader::attach(process.stderr.take().unwrap(), Arc::new(ErrBuf::default()))
                    .unwrap();
            let mut owner = Child::from(process);
            owner.cleanup.key_file = Some(ApiKeyFile(path.clone()));
            owner.cleanup.output_readers = vec![reader];
            let started = Instant::now();
            drop(owner);
            assert!(
                started.elapsed() < Duration::from_secs(2),
                "reader teardown must not await pipe EOF"
            );
            assert!(exit.exited());
            assert!(!path.exists());
        }
    }

    #[cfg(windows)]
    #[test]
    fn dropping_a_stderr_reader_does_not_require_terminating_its_writer() {
        let mut process = crate::procutil::std_command("cmd")
            .args(["/c", "ping -n 60 127.0.0.1 > nul"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let reader =
            OutputReader::attach(process.stderr.take().unwrap(), Arc::new(ErrBuf::default()))
                .unwrap();
        let started = Instant::now();
        drop(reader);
        let elapsed = started.elapsed();
        let still_running = process.try_wait().unwrap().is_none();
        crate::procutil::terminate_pid(process.id());
        let _ = process.wait();
        assert!(still_running);
        assert!(elapsed < Duration::from_secs(2));
    }

    #[test]
    fn diagnostic_tokens_remain_redacted_when_terminal_sequences_split_them() {
        let secret = "synthetic-token";
        for token in [
            "synthetic-token",
            "synthetic-\x1b[31mtoken\x1b[0m",
            "synthetic-\x1b]0;synthetic-title\x07token",
            "synthetic-\x1b]0;synthetic-title\x1b\\token",
        ] {
            let message = format!("前🙂 \x1b[32mcontext\x1b[0m {token} 終\n");
            for chunk_size in [1, 3, message.len()] {
                let ring = ErrBuf::default();
                ring.set_secret(secret);
                for chunk in message.as_bytes().chunks(chunk_size) {
                    ring.push(chunk);
                }
                let tail = ring.tail();
                eprintln!("diagnostic token={token:?} chunk={chunk_size} tail={tail:?}");
                assert_eq!(tail, "前🙂 context [REDACTED] 終\n");
                assert!(!tail.contains(secret));
                assert!(!tail.contains('\x1b'));
            }
        }
    }

    #[test]
    fn diagnostic_redaction_keeps_empty_clear_and_replacement_secret_contracts() {
        let ring = ErrBuf::default();
        ring.push("前🙂 \x1b[32mpublic\x1b[0m synthetic-token".as_bytes());
        assert_eq!(ring.tail(), "前🙂 public synthetic-token");
        ring.clear();
        ring.set_secret("old-token");
        ring.push(b"old-token");
        assert_eq!(ring.tail(), "[REDACTED]");
        ring.clear();
        assert!(ring.tail().is_empty());
        ring.push(b"old-\x1b[31mtoken\x1b[0m");
        assert_eq!(ring.tail(), "[REDACTED]");
        ring.clear();
        ring.set_secret("new-token");
        ring.push(b"old-token new-\x1b]0;title\x07token");
        assert_eq!(ring.tail(), "old-token [REDACTED]");
        ring.clear_secret();
        assert_eq!(ring.tail(), "old-token new-token");
        ring.clear();
        assert!(ring.tail().is_empty());
    }

    #[test]
    fn diagnostic_redaction_preserves_raw_and_visible_escape_containing_secrets() {
        let ring = ErrBuf::default();
        let secret = "synthetic-\x1b[31mtoken\x1b[0m";
        ring.set_secret(secret);
        for token in [secret, "synthetic-token", "synthetic-\x1b[32mtoken\x1b[0m"] {
            ring.clear();
            ring.push(format!("readable {token} 🙂").as_bytes());
            assert_eq!(ring.tail(), "readable [REDACTED] 🙂");
        }
        ring.clear();
        ring.set_secret("\x1b[31m\x1b[0m");
        ring.push(b"visible \x1b[31m\x1b[0m text");
        assert_eq!(ring.tail(), "visible [REDACTED] text");
        ring.clear();
        ring.push(b"visible text");
        assert_eq!(ring.tail(), "visible text");
    }

    #[test]
    fn diagnostic_stream_labels_and_retention_survive_normalized_redaction() {
        // Supplement to the public push/tail cases: stdout is a private helper.
        let ring = ErrBuf::default();
        ring.set_secret("synthetic-token");
        ring.push_stdout(&vec![b'x'; CAP * 16]);
        ring.push_stdout("\ncore 🙂 synthetic-\x1b[31mtoken\x1b[0m".as_bytes());
        ring.push(&vec![b'y'; CAP * 16]);
        ring.push(b"\nwrapper synthetic-\x1b]0;title\x07token");
        let tail = ring.tail();
        eprintln!("diagnostic streams tail={tail:?}");
        assert!(tail.starts_with("[stdout]\n"));
        assert!(tail.contains("core 🙂 [REDACTED]"));
        assert!(tail.contains("\n[stderr]\n"));
        assert!(tail.contains("wrapper [REDACTED]"));
        assert!(!tail.contains("synthetic-token"));
        assert!(!tail.contains('\x1b'));
        assert!(tail.len() < CAP * 3);
        ring.clear();
        assert!(ring.tail().is_empty());
        ring.push_stdout(b"next synthetic-token");
        assert_eq!(ring.tail(), "[stdout]\nnext [REDACTED]");
    }

    #[test]
    fn status_memory_keeps_fallbacks_for_missing_execution_bindings_and_inactive_sessions() {
        // Supplementary fallback coverage; actual readiness is exercised by smoke_fake.
        struct Area(PathBuf);
        impl Drop for Area {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let root =
            std::env::temp_dir().join(format!("aiolm-memory-fallback-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let area = Area(root.clone());
        let selected = root.join("selected.gguf");
        let loaded = root.join("loaded.gguf");
        let projector = root.join("projector.gguf");
        for (path, mib) in [(&selected, 16), (&loaded, 8), (&projector, 2)] {
            std::fs::File::create(path)
                .unwrap()
                .set_len(mib * 1024 * 1024)
                .unwrap();
        }
        let cfg = AppConfig {
            active_model: selected.to_string_lossy().into_owned(),
            ctx_size: 1024,
            parallel: 1,
            ..Default::default()
        };
        let mut state = ServerState::new();
        state.model = loaded.to_string_lossy().into_owned();
        state.mmproj = projector.to_string_lossy().into_owned();
        let expected_live =
            serde_json::to_value(estimate_memory(&cfg, &state.model, &state.mmproj)).unwrap();
        let expected_selected =
            serde_json::to_value(estimate_memory(&cfg, &cfg.active_model, &cfg.mmproj)).unwrap();
        let mut observations = Vec::new();
        for lifecycle in [Lifecycle::Starting, Lifecycle::Ready, Lifecycle::Stopping] {
            state.lifecycle = lifecycle;
            for binding in [None, Some(""), Some(" \t ")] {
                state.execution = binding.map(|active_model| AppConfig {
                    active_model: active_model.into(),
                    ctx_size: 4096,
                    parallel: 4,
                    ..Default::default()
                });
                observations.push((
                    serde_json::to_value(estimate_status_memory(&cfg, &state)).unwrap(),
                    expected_live.clone(),
                ));
            }
            state.model.clear();
            observations.push((
                serde_json::to_value(estimate_status_memory(&cfg, &state)).unwrap(),
                expected_selected.clone(),
            ));
            state.model = loaded.to_string_lossy().into_owned();
        }
        state.execution = Some(AppConfig {
            active_model: state.model.clone(),
            ctx_size: 4096,
            parallel: 4,
            ..Default::default()
        });
        for lifecycle in [Lifecycle::Stopped, Lifecycle::Crashed] {
            state.lifecycle = lifecycle;
            observations.push((
                serde_json::to_value(estimate_status_memory(&cfg, &state)).unwrap(),
                expected_selected.clone(),
            ));
        }
        drop(area);
        assert!(
            !root.exists(),
            "owned fallback fixture removed before assertions"
        );
        for (actual, expected) in observations {
            assert_eq!(actual, expected);
        }
    }

    #[test]
    fn build_args_strips_windows_verbatim_prefixes_while_preserving_unicode_and_unc() {
        let cfg = AppConfig {
            active_model: r"\\?\C:\한글 모델\primary dir\model.gguf".into(),
            mmproj: r"\\?\UNC\server\share\한글 폴더\mmproj.gguf".into(),
            spec_type: "draft".into(),
            spec_draft_model: r"\\?\C:\한글 모델\draft dir\draft.gguf".into(),
            lora_adapters: vec![
                crate::config::LoraAdapterConfig {
                    path: r"\\?\C:\한글 모델\lora plain.gguf".into(),
                    scale: 1.0,
                    enabled: true,
                },
                crate::config::LoraAdapterConfig {
                    path: r"\\?\UNC\server\share\lora scaled.gguf".into(),
                    scale: 0.5,
                    enabled: true,
                },
            ],
            server_args: vec![
                "--chat-template-file".into(),
                r"\\?\C:\한글 템플릿\template.jinja".into(),
                r"--mtp-model=\\?\UNC\server\share\mtp.gguf".into(),
            ],
            ..Default::default()
        };
        let args = build_args(&cfg, "");
        assert!(
            args.iter()
                .all(|arg| !arg.contains(r"\\?\") && !arg.contains('?')),
            "verbatim prefix or '?' leaked into llama-server args: {args:?}"
        );
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--model", r"C:\한글 모델\primary dir\model.gguf"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--mmproj", r"\\server\share\한글 폴더\mmproj.gguf"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--spec-draft-model", r"C:\한글 모델\draft dir\draft.gguf"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--lora", r"C:\한글 모델\lora plain.gguf"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--lora-scaled", r"\\server\share\lora scaled.gguf:0.5"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--chat-template-file", r"C:\한글 템플릿\template.jinja"]));
        assert!(args.contains(&r"--mtp-model=\\server\share\mtp.gguf".into()));
    }
}
