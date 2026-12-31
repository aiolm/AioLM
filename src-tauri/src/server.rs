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
    pub last_error_code: Option<&'static str>,
    pub last_activity_at: Instant,
    ready_since: Option<Instant>,
    pub active_requests: u32,
    pub frontend_active_requests: u32,
    /// Positive slot capacity parsed from final launch arguments (`--parallel` / `-np` / `--max-num-seqs`).
    pub configured_capacity: Option<u32>,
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
            last_error_code: None,
            last_activity_at: Instant::now(),
            ready_since: None,
            active_requests: 0,
            frontend_active_requests: 0,
            configured_capacity: None,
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
        self.configured_capacity = None;
        self.launch_generation = self.launch_generation.wrapping_add(1);
        self.lifecycle = Lifecycle::Starting;
        self.ready_since = None;
        // Idle time restarts with the launch, not from the replaced model's
        // last request.
        self.touch_activity();
        self.launch_generation
    }

    pub fn cancel_launch(&mut self) {
        self.launch_operation = None;
        self.execution = None;
        self.engine = None;
        self.configured_capacity = None;
        self.launch_generation = self.launch_generation.wrapping_add(1);
        self.lifecycle = Lifecycle::Stopped;
        self.ready_since = None;
    }

    pub fn mark_ready(&mut self) {
        self.lifecycle = Lifecycle::Ready;
        self.ready_since = Some(Instant::now());
        self.touch_activity();
    }

    /// Launched model path from `execution`, falling back to the runtime-reported `model`.
    pub fn loaded_model(&self) -> &str {
        self.execution
            .as_ref()
            .map(|execution| execution.active_model.trim())
            .filter(|model| !model.is_empty())
            .unwrap_or_else(|| self.model.trim())
    }

    /// Record that the ready process ended on its own. Readiness replaced
    /// `model` with the id the runtime reports, so the launched path is taken
    /// back from `execution` before that is dropped: the crashed session keeps
    /// the name it ran, recorded its speeds and can be loaded again under.
    fn mark_crashed(&mut self) {
        if let Some(execution) = self.execution.take() {
            if !execution.active_model.trim().is_empty() {
                self.model = execution.active_model;
            }
        }
        self.api_key.clear();
        self.redaction_secret.clear();
        self.mmproj.clear();
        self.lifecycle = Lifecycle::Crashed;
        self.ready_since = None;
        self.active_requests = 0;
        self.frontend_active_requests = 0;
        self.configured_capacity = None;
    }

    /// Whether the session's process output describes this target. Until a
    /// launch attaches its own process, that output is the replaced process's,
    /// which keeps writing to it while it stops.
    pub fn reports_process_log(&self) -> bool {
        self.lifecycle != Lifecycle::Starting || self.child.is_some()
    }

    pub(crate) fn uptime_seconds(&self) -> Option<u64> {
        (self.lifecycle == Lifecycle::Ready)
            .then_some(self.ready_since)
            .flatten()
            .map(|since| since.elapsed().as_secs())
    }

    pub(crate) fn process_identity(&self) -> Option<(u32, Option<crate::procutil::ProcessHandle>)> {
        self.child
            .as_ref()
            .map(|child| (child.id(), child.process_handle()))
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
        self.last_error_code = None;
        self.last_activity_at = Instant::now();
        self.ready_since = None;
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

pub type TerminalChunkSink = Arc<dyn Fn(bool, &str) + Send + Sync>;
/// Told once when a ready engine process ends on its own.
pub type CrashSink = Arc<dyn Fn(&str) + Send + Sync>;

/// Independent bounded output tails: a wrapper traceback on stderr must not
/// erase a core error on stdout. Each stream retains at most 4 KiB.
pub struct ErrBuf {
    inner: Mutex<OutputBuffer>,
    stdout: Mutex<OutputBuffer>,
    secret: Mutex<String>,
    terminal_sink: Mutex<Option<TerminalChunkSink>>,
    crash_sink: Mutex<Option<CrashSink>>,
}

const CAP: usize = 4096;

impl Default for ErrBuf {
    fn default() -> Self {
        Self {
            inner: Mutex::new(OutputBuffer::new(CAP, Retain::Tail)),
            stdout: Mutex::new(OutputBuffer::new(CAP, Retain::Tail)),
            secret: Mutex::new(String::new()),
            terminal_sink: Mutex::new(None),
            crash_sink: Mutex::new(None),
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

    pub(crate) fn set_crash_sink(&self, sink: Option<CrashSink>) {
        if let Ok(mut guard) = self.crash_sink.lock() {
            *guard = sink;
        }
    }

    /// Whichever status reader notices the crash first reports it; the session
    /// leaves `Ready` with that, so the others find nothing to report.
    fn report_crash(&self, message: &str) {
        let sink = self.crash_sink.lock().ok().and_then(|guard| guard.clone());
        if let Some(sink) = sink {
            sink(message);
        }
    }

    pub(crate) fn set_terminal_sink(&self, sink: Option<TerminalChunkSink>) {
        if let Ok(mut guard) = self.terminal_sink.lock() {
            *guard = sink;
        }
    }

    fn forward_to_terminal(&self, is_stdout: bool, chunk: &[u8]) {
        let sink = self
            .terminal_sink
            .lock()
            .ok()
            .and_then(|guard| guard.clone());
        let Some(sink) = sink else {
            return;
        };
        let secret = self
            .secret
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        let text = String::from_utf8_lossy(chunk);
        let cleaned = strip_ansi(&redact_text(&text, &secret));
        let cleaned = redact_text(&cleaned, &strip_ansi(&secret));
        sink(is_stdout, &cleaned);
    }

    pub fn push(&self, chunk: &[u8]) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.push(chunk);
        }
        self.forward_to_terminal(false, chunk);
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
        self.forward_to_terminal(true, chunk);
    }
}

pub fn redact_text(text: &str, secret: &str) -> String {
    if secret.is_empty() {
        text.to_owned()
    } else {
        text.replace(secret, "[REDACTED]")
    }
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
    pub request_capacity: Option<u32>,
}

fn last_positive_flag_value(args: &[String], flags: &[&str]) -> Option<u32> {
    let mut found = None;
    let mut index = 0;
    while index < args.len() {
        let arg = args[index].as_str();
        if let Some((name, raw_value)) = arg.split_once('=') {
            if flags.contains(&name) {
                if let Ok(parsed) = raw_value.trim().parse::<u32>() {
                    if parsed > 0 {
                        found = Some(parsed);
                    }
                }
            }
        } else if flags.contains(&arg) {
            if let Some(next) = args.get(index + 1) {
                if let Ok(parsed) = next.trim().parse::<u32>() {
                    if parsed > 0 {
                        found = Some(parsed);
                    }
                }
                index += 1;
            }
        }
        index += 1;
    }
    found
}

/// Read positive request concurrency configured in final launch arguments.
/// Returns `None` when absent, zero, or invalid rather than assuming `1`.
pub(crate) fn configured_request_capacity(
    args: &[String],
    provider: crate::providers::ProviderId,
) -> Option<u32> {
    match provider {
        crate::providers::ProviderId::Llama => {
            last_positive_flag_value(args, &["--parallel", "-np"])
        }
        crate::providers::ProviderId::Vllm | crate::providers::ProviderId::MlxVlm => {
            last_positive_flag_value(args, &["--max-num-seqs"])
        }
        crate::providers::ProviderId::Custom(_) => {
            last_positive_flag_value(args, &["--max-num-seqs"])
                .or_else(|| last_positive_flag_value(args, &["--parallel", "-np"]))
        }
    }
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
        let error = AppError::new(
            AppError::from_io(&e).kind,
            crate::procutil::spawn_error(Path::new(&bin), &e),
        );
        if matches!(
            e.kind(),
            std::io::ErrorKind::NotFound | std::io::ErrorKind::PermissionDenied
        ) {
            error.with_code("runtime_executable_missing")
        } else {
            error
        }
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
    let request_capacity = configured_request_capacity(&args, crate::providers::provider_of(cfg));
    Ok(SpawnedServer {
        child,
        url: format!("http://127.0.0.1:{}/v1", cfg.port),
        key_file: api_key_file,
        readiness: plan.readiness,
        request_capacity,
    })
}

mod args;
mod readiness;

pub use args::{build_args, build_args_with_gpu, server_bin};
pub use readiness::wait_ready;
pub(crate) use readiness::{listener_owned_by_child, port_from_url};
#[cfg(test)]
use readiness::{netstat_listener_pid, parse_proc_tcp_listener_inodes};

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

/// Whether an engine stderr tail reports an allocator or device-memory OOM.
pub(crate) fn looks_like_memory_exhaustion(tail: &str) -> bool {
    let lower = tail.to_ascii_lowercase();
    [
        "out of memory",
        "out-of-memory",
        "vk_error_out_of_device_memory",
        "vk_error_out_of_host_memory",
        "cuda_error_out_of_memory",
        "hip_error_out_of_memory",
        "kiogpucommandbuffercallbackerroroutofmemory",
        "cannot allocate memory",
        "failed to allocate",
        "not enough memory",
        "insufficient memory",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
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
                state.mark_crashed();
                state.last_error = Some(if tail.trim().is_empty() {
                    format!("failed to inspect server process: {error}")
                } else {
                    format!("failed to inspect server process: {error}. {}", tail.trim())
                });
                state.last_error_code = Some("engine_crashed");
                err.report_crash("the server process could not be inspected");
                return teardown;
            }
        },
        None => Some(std::process::ExitStatus::default()),
    };
    let status = exited?;
    let teardown = state.take_child();
    state.mark_crashed();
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
    state.last_error_code = Some(if looks_like_memory_exhaustion(&tail) {
        "memory_exhausted"
    } else {
        "engine_crashed"
    });
    err.report_crash(&format!("exit code {code}"));
    teardown
}

#[cfg(test)]
mod tests;
