//! Per-measurement sampling of the benchmark engine's peak memory: the RAM of
//! its owned process tree plus the GPU memory those processes hold.
//!
//! This records the largest observed *current* total, not the processes'
//! lifetime peak (which includes model loading). Peaks shorter than the
//! sampling interval can be missed. Unsupported platforms and unavailable
//! counters produce `None` rather than an estimate; a process holding GPU
//! memory this module cannot read makes the sample unknown instead of
//! reporting its RAM alone. `current_process_tree_rss` stays RAM only.
//!
//! GPU memory:
//! - Windows: each member's dedicated GPU memory from the WDDM per-process
//!   counters (`GPU Process Memory`), for every GPU vendor. Shared GPU memory is
//!   system RAM and is left out, so an integrated GPU's allocations outside the
//!   working set are not counted.
//! - Linux: NVIDIA usage from `nvidia-smi --query-compute-apps` for processes
//!   holding an NVIDIA GPU device, plus device-local (VRAM) residency from DRM
//!   fdinfo for amdgpu, i915 and xe clients.
//! - macOS: the physical footprint replaces RSS; on Apple Silicon it includes
//!   Metal allocations in unified memory.
//!
//! Inference engines allocate GPU memory up front, so Windows and Linux read it
//! at most once a second (`GPU_REFRESH`) while RAM is sampled every 150 ms.
//!
//! Linux uses the kernel's lightweight RSS counter, whose asynchronous accounting
//! can lag actual residency; walking all model pages would perturb the benchmark.
//!
//! Python engines and launch helpers do their work in child processes (vLLM's
//! engine core and workers, an automatic connection's engine), so on Linux and
//! macOS each sample adds the resident memory of every other member of the
//! server's own process group, which the launcher creates with the server as
//! its leader. On Windows each sample sums the working sets of every member of
//! the server's owned job object. Pages shared between members are counted
//! once per member. A member that leaves the group is not counted.
//!
//! MLX's own active/cache/peak counters are local to the worker holding its
//! allocator, so the footprint is read from outside instead of querying MLX.

/// How long a GPU memory reading is reused; querying driver counters or
/// spawning nvidia-smi on every RAM sample would perturb the measurement.
#[cfg(any(windows, target_os = "linux"))]
const GPU_REFRESH: std::time::Duration = std::time::Duration::from_secs(1);

#[cfg(target_os = "linux")]
use linux::{EngineMemoryReader, ProcessMemoryReader};
#[cfg(target_os = "macos")]
use macos::{EngineMemoryReader, ProcessMemoryReader};
#[cfg(windows)]
use windows::{EngineMemoryReader, ProcessMemoryReader};

/// Owns one sampling thread; finishing or dropping it always stops and joins it.
pub(crate) struct PeakMemorySampler {
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    stop: Option<std::sync::mpsc::Sender<()>>,
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    worker: Option<std::thread::JoinHandle<Option<u64>>>,
}

impl PeakMemorySampler {
    /// Start immediately before a measurement, after model loading and warmup.
    /// `tree` is the server's owned process tree; Windows needs it to include
    /// descendants and otherwise reads only the root process.
    pub(crate) fn start(pid: u32, tree: Option<crate::procutil::ProcessHandle>) -> Self {
        #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
        {
            let (stop, receiver) = std::sync::mpsc::channel();
            let (ready, started) = std::sync::mpsc::sync_channel(0);
            let worker = std::thread::Builder::new()
                .name("benchmark-memory".into())
                .spawn(move || {
                    #[cfg(windows)]
                    let mut engine = EngineMemoryReader::open(pid, tree)?;
                    #[cfg(not(windows))]
                    let mut engine = {
                        drop(tree);
                        EngineMemoryReader::open(pid)?
                    };
                    sample(|| engine.current(), receiver, ready)
                })
                .ok();
            // Wait for the initial sample so even a short measurement starts
            // with a baseline. A failed spawn/open/read drops the sender.
            let _ = started.recv();
            Self {
                stop: Some(stop),
                worker,
            }
        }
        #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
        {
            let _ = (pid, tree);
            Self {}
        }
    }

    /// Take a final sample, stop sampling, and return the observed peak in bytes.
    pub(crate) fn finish(mut self) -> Option<u64> {
        self.stop_and_join()
    }

    fn stop_and_join(&mut self) -> Option<u64> {
        #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
        {
            if let Some(stop) = self.stop.take() {
                // recv_timeout wakes immediately; no polling sleep to wait out.
                let _ = stop.send(());
            }
            self.worker.take()?.join().ok().flatten()
        }
        #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
        {
            None
        }
    }
}

impl Drop for PeakMemorySampler {
    fn drop(&mut self) {
        let _ = self.stop_and_join();
    }
}

/// Samples a running process tree's resident working set once without starting
/// a polling background thread.
pub(crate) fn current_process_tree_rss(
    pid: u32,
    tree: Option<crate::procutil::ProcessHandle>,
) -> Option<u64> {
    #[cfg(windows)]
    {
        ProcessMemoryReader::open(pid, tree)?.current()
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        drop(tree);
        ProcessMemoryReader::open(pid)?.current()
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        let _ = (pid, tree);
        None
    }
}

#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
fn sample(
    mut current: impl FnMut() -> Option<u64>,
    stop: std::sync::mpsc::Receiver<()>,
    ready: std::sync::mpsc::SyncSender<()>,
) -> Option<u64> {
    use std::sync::mpsc::RecvTimeoutError;
    let mut peak = current()?;
    let _ = ready.send(());
    loop {
        let finished = match stop.recv_timeout(std::time::Duration::from_millis(150)) {
            Err(RecvTimeoutError::Timeout) => false,
            Ok(()) | Err(RecvTimeoutError::Disconnected) => true,
        };
        match current() {
            Some(bytes) => peak = peak.max(bytes),
            // If the child exited, retain the valid samples already taken.
            None => break,
        }
        if finished {
            break;
        }
    }
    Some(peak)
}

#[cfg(windows)]
mod windows {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    };

    // Layout from psapi.h. SIZE_T follows the target pointer width. Declaring
    // this small binding avoids adding another windows-sys feature to the app.
    #[repr(C)]
    #[derive(Default)]
    struct ProcessMemoryCounters {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
    }

    // Available from Kernel32 on Windows 7+.
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn K32GetProcessMemoryInfo(
            process: HANDLE,
            counters: *mut ProcessMemoryCounters,
            size: u32,
        ) -> i32;
    }

    /// The root process handle, plus the owned job when descendants count.
    pub(super) struct ProcessMemoryReader(OwnedHandle, Option<crate::procutil::ProcessHandle>, u32);

    /// Owned-tree RAM plus each member's dedicated GPU memory.
    pub(super) struct EngineMemoryReader {
        process: ProcessMemoryReader,
        gpu: crate::telemetry::windows_gpu::ProcessGpuMemoryMonitor,
        by_pid: Option<std::collections::HashMap<u32, u64>>,
        gpu_read: Option<std::time::Instant>,
    }

    impl EngineMemoryReader {
        pub(super) fn open(pid: u32, tree: Option<crate::procutil::ProcessHandle>) -> Option<Self> {
            Some(Self {
                process: ProcessMemoryReader::open(pid, tree)?,
                gpu: crate::telemetry::windows_gpu::ProcessGpuMemoryMonitor::new()?,
                by_pid: None,
                gpu_read: None,
            })
        }

        pub(super) fn current(&mut self) -> Option<u64> {
            let ram = self.process.current()?;
            if self
                .gpu_read
                .is_none_or(|read| read.elapsed() >= super::GPU_REFRESH)
            {
                self.by_pid = self.gpu.sample();
                self.gpu_read = Some(std::time::Instant::now());
            }
            let by_pid = self.by_pid.as_ref()?;
            let held = self
                .process
                .member_ids()?
                .iter()
                .filter_map(|pid| by_pid.get(pid))
                .try_fold(0_u64, |sum, bytes| sum.checked_add(*bytes))?;
            ram.checked_add(held)
        }
    }

    fn working_set(handle: HANDLE) -> Option<u64> {
        let mut counters = ProcessMemoryCounters {
            cb: std::mem::size_of::<ProcessMemoryCounters>() as u32,
            ..Default::default()
        };
        let size = counters.cb;
        // SAFETY: The caller owns the open handle, and counters is a writable
        // repr(C) buffer whose exact size is passed to the API.
        let success = unsafe { K32GetProcessMemoryInfo(handle, &mut counters, size) };
        (success != 0).then_some(counters.working_set_size as u64)
    }

    fn open_process(pid: u32) -> Option<OwnedHandle> {
        // SAFETY: Read-only access, a scalar PID, and no inherited handle.
        let handle = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        if handle.is_null() {
            None
        } else {
            // SAFETY: This successful OpenProcess handle is owned exactly once.
            Some(unsafe { OwnedHandle::from_raw_handle(handle) })
        }
    }

    impl ProcessMemoryReader {
        pub(super) fn open(pid: u32, tree: Option<crate::procutil::ProcessHandle>) -> Option<Self> {
            let handle = open_process(pid)?;
            if tree
                .as_ref()
                .is_some_and(|tree| !tree.contains_handle(&handle))
            {
                return None;
            }
            Some(Self(handle, tree, pid))
        }

        /// Process IDs whose GPU memory belongs to the engine.
        fn member_ids(&self) -> Option<Vec<u32>> {
            match &self.1 {
                Some(tree) => tree.member_ids().ok(),
                None => Some(vec![self.2]),
            }
        }

        /// Sum only readable, live members of the owned job. Membership is
        /// checked on each retained handle before reading its working set:
        /// an exiting member's reused PID must never charge another process.
        pub(super) fn current(&mut self) -> Option<u64> {
            let Some(tree) = &self.1 else {
                return working_set(self.0.as_raw_handle());
            };
            if !tree.contains_handle(&self.0) {
                return None;
            }
            let members = tree.member_ids().ok()?;
            let mut total = None;
            for member in members {
                let handle = open_process(member)?;
                if !tree.contains_handle(&handle) {
                    continue;
                }
                if let Some(bytes) = working_set(handle.as_raw_handle()) {
                    total = Some(total.unwrap_or(0_u64).checked_add(bytes)?);
                } else if unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) } != WAIT_OBJECT_0
                {
                    // A live but unreadable member is not a measured zero.
                    return None;
                }
            }
            total
        }
    }
}

#[cfg(any(target_os = "linux", test))]
fn resident_bytes_from_statm(contents: &str, page_size: u64) -> Option<u64> {
    if page_size == 0 {
        return None;
    }
    let pages = contents.split_whitespace().nth(1)?.parse::<u64>().ok()?;
    pages.checked_mul(page_size)
}

/// `nvidia-smi --query-compute-apps=pid,used_memory --format=csv,noheader,nounits`
/// rows as `(pid, bytes)`; rows without a numeric MiB value are skipped.
#[cfg(any(target_os = "linux", test))]
fn nvidia_compute_apps(csv: &str) -> Vec<(u32, u64)> {
    csv.lines()
        .filter_map(|line| {
            let (pid, used) = line.split_once(',')?;
            let mib = used.trim().parse::<u64>().ok()?;
            Some((pid.trim().parse().ok()?, mib.checked_mul(1024 * 1024)?))
        })
        .collect()
}

/// An NVIDIA GPU device node (`/dev/nvidia0`), not the control or UVM nodes
/// every CUDA process opens.
#[cfg(any(target_os = "linux", test))]
fn nvidia_gpu_device(path: &str) -> bool {
    path.strip_prefix("/dev/nvidia")
        .is_some_and(|index| !index.is_empty() && index.bytes().all(|byte| byte.is_ascii_digit()))
}

/// A DRM fdinfo size: bytes, or a `KiB`/`MiB`/`GiB` suffix.
#[cfg(any(target_os = "linux", test))]
fn drm_bytes(value: &str) -> Option<u64> {
    let mut parts = value.split_whitespace();
    let number = parts.next()?.parse::<u64>().ok()?;
    let scale = match parts.next() {
        None => 1,
        Some("KiB") => 1 << 10,
        Some("MiB") => 1 << 20,
        Some("GiB") => 1 << 30,
        Some(_) => return None,
    };
    number.checked_mul(scale)
}

/// Device-local memory one DRM client holds, from `/proc/<pid>/fdinfo/<fd>`:
/// `(client id, bytes)`, or `None` for a file that is not a DRM client. The
/// standard `drm-resident-<region>` keys count for VRAM regions (`vram*` on
/// amdgpu and xe, `local*` on i915); amdgpu's older `drm-memory-vram` is the
/// fallback. A client reporting only system-memory regions (an integrated GPU)
/// holds zero; one reporting no memory keys, or unreadable sizes, is unknown.
#[cfg(any(target_os = "linux", test))]
fn drm_client_vram(fdinfo: &str) -> Option<(u64, Option<u64>)> {
    let mut client = None;
    let mut resident: Option<u64> = None;
    let mut legacy = None;
    let mut reported = false;
    let mut malformed = false;
    for line in fdinfo.lines() {
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        if key == "drm-client-id" {
            client = value.parse::<u64>().ok();
        } else if let Some(region) = key.strip_prefix("drm-resident-") {
            reported = true;
            if region.starts_with("vram") || region.starts_with("local") {
                match drm_bytes(value) {
                    Some(bytes) => resident = Some(resident.unwrap_or(0).saturating_add(bytes)),
                    None => malformed = true,
                }
            }
        } else if key == "drm-memory-vram" {
            reported = true;
            match drm_bytes(value) {
                Some(bytes) => legacy = Some(bytes),
                None => malformed = true,
            }
        } else if key.starts_with("drm-memory-") || key.starts_with("drm-total-") {
            reported = true;
        }
    }
    let bytes = if malformed {
        None
    } else {
        resident.or(legacy).or(reported.then_some(0))
    };
    Some((client?, bytes))
}

/// The process group in `/proc/<pid>/stat`. The command name is parenthesized
/// and may itself contain spaces and `)`, so fields are read after the last `)`.
#[cfg(any(target_os = "linux", test))]
fn process_group_from_stat(stat: &str) -> Option<u32> {
    // After the name: state, ppid, pgrp, ...
    stat.rsplit_once(')')?
        .1
        .split_whitespace()
        .nth(2)?
        .parse()
        .ok()
}

#[cfg(target_os = "linux")]
mod linux {
    use std::io::{Read, Seek};

    pub(super) struct ProcessMemoryReader {
        statm: std::fs::File,
        page_size: u64,
        pid: u32,
    }

    impl ProcessMemoryReader {
        pub(super) fn open(pid: u32) -> Option<Self> {
            // Keep the procfs descriptor open: it never redirects to a new
            // process after PID reuse, unlike reopening the path each sample.
            let statm = std::fs::File::open(format!("/proc/{pid}/statm")).ok()?;
            // SAFETY: sysconf takes only a supported scalar selector.
            let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
            (page_size > 0).then_some(Self {
                statm,
                page_size: page_size as u64,
                pid,
            })
        }

        pub(super) fn current(&mut self) -> Option<u64> {
            self.current_with_members().map(|(bytes, _)| bytes)
        }

        /// Resident bytes of the leader and its group, with the PIDs counted.
        fn current_with_members(&mut self) -> Option<(u64, Vec<u32>)> {
            self.statm.rewind().ok()?;
            let mut contents = String::new();
            self.statm.read_to_string(&mut contents).ok()?;
            let mut bytes = super::resident_bytes_from_statm(&contents, self.page_size)?;
            if bytes == 0 {
                return None;
            }
            let mut pids = vec![self.pid];
            // Members are counted only while the leader's own procfs descriptor
            // is live, so a recycled leader PID cannot adopt another group.
            for pid in group_members(self.pid) {
                if let Ok(statm) = std::fs::read_to_string(format!("/proc/{pid}/statm")) {
                    bytes = bytes.saturating_add(
                        super::resident_bytes_from_statm(&statm, self.page_size).unwrap_or(0),
                    );
                    pids.push(pid);
                }
            }
            Some((bytes, pids))
        }
    }

    /// Process-group RSS plus the GPU memory the group holds.
    pub(super) struct EngineMemoryReader {
        process: ProcessMemoryReader,
        gpu: Option<u64>,
        gpu_read: Option<std::time::Instant>,
    }

    impl EngineMemoryReader {
        pub(super) fn open(pid: u32) -> Option<Self> {
            Some(Self {
                process: ProcessMemoryReader::open(pid)?,
                gpu: None,
                gpu_read: None,
            })
        }

        pub(super) fn current(&mut self) -> Option<u64> {
            let (ram, pids) = self.process.current_with_members()?;
            if self
                .gpu_read
                .is_none_or(|read| read.elapsed() >= super::GPU_REFRESH)
            {
                self.gpu = gpu_bytes(&pids);
                self.gpu_read = Some(std::time::Instant::now());
            }
            ram.checked_add(self.gpu?)
        }
    }

    fn gpu_bytes(pids: &[u32]) -> Option<u64> {
        let mut clients = std::collections::HashMap::new();
        let mut nvidia = false;
        for pid in pids {
            if let Ok(fds) = std::fs::read_dir(format!("/proc/{pid}/fd")) {
                nvidia |= fds
                    .flatten()
                    .filter_map(|fd| std::fs::read_link(fd.path()).ok())
                    .any(|target| super::nvidia_gpu_device(&target.to_string_lossy()));
            }
            let Ok(records) = std::fs::read_dir(format!("/proc/{pid}/fdinfo")) else {
                continue;
            };
            for record in records.flatten() {
                let Ok(contents) = std::fs::read_to_string(record.path()) else {
                    continue;
                };
                // Duplicated descriptors share one client; its memory counts once.
                if let Some((client, bytes)) = super::drm_client_vram(&contents) {
                    clients.insert(client, bytes?);
                }
            }
        }
        let drm = clients
            .into_values()
            .try_fold(0_u64, |sum, bytes| sum.checked_add(bytes))?;
        if !nvidia {
            return Some(drm);
        }
        drm.checked_add(nvidia_bytes(pids)?)
    }

    /// A group holding an NVIDIA GPU that nvidia-smi lists under none of its
    /// PIDs (another PID namespace, a graphics-only context) is unknown.
    fn nvidia_bytes(pids: &[u32]) -> Option<u64> {
        let mut command = crate::procutil::std_command("nvidia-smi");
        command.args([
            "--query-compute-apps=pid,used_memory",
            "--format=csv,noheader,nounits",
        ]);
        let output = crate::procutil::capture_stdout_with_cap(
            &mut command,
            std::time::Duration::from_secs(5),
            256 * 1024,
        )
        .ok()?;
        if !output.status.success() {
            return None;
        }
        let mut held = None;
        for (pid, bytes) in super::nvidia_compute_apps(&String::from_utf8_lossy(&output.stdout)) {
            if pids.contains(&pid) {
                held = Some(held.unwrap_or(0_u64).checked_add(bytes)?);
            }
        }
        held
    }

    /// Processes other than `leader` in the process group `leader` leads.
    pub(super) fn group_members(leader: u32) -> Vec<u32> {
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return Vec::new();
        };
        entries
            .flatten()
            .filter_map(|entry| entry.file_name().to_str()?.parse::<u32>().ok())
            .filter(|pid| *pid != leader)
            .filter(|pid| {
                std::fs::read_to_string(format!("/proc/{pid}/stat"))
                    .ok()
                    .and_then(|stat| super::process_group_from_stat(&stat))
                    == Some(leader)
            })
            .collect()
    }
}

#[cfg(target_os = "macos")]
mod macos {
    pub(super) struct ProcessMemoryReader {
        pid: libc::pid_t,
        started: (u64, u64),
    }

    fn task_info(pid: libc::pid_t) -> Option<libc::proc_taskallinfo> {
        let mut info = std::mem::MaybeUninit::<libc::proc_taskallinfo>::uninit();
        let size = std::mem::size_of::<libc::proc_taskallinfo>() as libc::c_int;
        // SAFETY: proc_pidinfo receives a correctly sized/aligned output buffer.
        // Only a complete successful write is exposed as an initialized value.
        let written = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTASKALLINFO,
                0,
                info.as_mut_ptr().cast(),
                size,
            )
        };
        (written == size).then(|| unsafe { info.assume_init() })
    }

    /// The physical footprint, which counts a process's Metal allocations in
    /// Apple Silicon's unified memory as RSS does not.
    fn footprint(pid: libc::pid_t) -> Option<u64> {
        let mut info = std::mem::MaybeUninit::<libc::rusage_info_v2>::uninit();
        // SAFETY: RUSAGE_INFO_V2 writes exactly one rusage_info_v2 into the
        // buffer; only a successful call exposes it as initialized.
        let status = unsafe {
            libc::proc_pid_rusage(
                pid,
                libc::RUSAGE_INFO_V2,
                info.as_mut_ptr().cast::<libc::rusage_info_t>(),
            )
        };
        (status == 0).then(|| unsafe { info.assume_init() }.ri_phys_footprint)
    }

    /// Process-group physical footprint: RAM and GPU memory together.
    pub(super) struct EngineMemoryReader(ProcessMemoryReader);

    impl EngineMemoryReader {
        pub(super) fn open(pid: u32) -> Option<Self> {
            ProcessMemoryReader::open(pid).map(Self)
        }

        pub(super) fn current(&mut self) -> Option<u64> {
            let reader = &self.0;
            let info = task_info(reader.pid)?;
            // A recycled leader PID must not supply another process's footprint.
            if (info.pbsd.pbi_start_tvsec, info.pbsd.pbi_start_tvusec) != reader.started {
                return None;
            }
            let members = group_members(reader.pid as u32)
                .into_iter()
                .filter_map(|pid| footprint(pid as libc::pid_t))
                .fold(0u64, u64::saturating_add);
            Some(footprint(reader.pid)?.saturating_add(members))
        }
    }

    impl ProcessMemoryReader {
        pub(super) fn open(pid: u32) -> Option<Self> {
            let pid = libc::pid_t::try_from(pid).ok().filter(|pid| *pid > 0)?;
            let info = task_info(pid)?;
            Some(Self {
                pid,
                started: (info.pbsd.pbi_start_tvsec, info.pbsd.pbi_start_tvusec),
            })
        }

        pub(super) fn current(&mut self) -> Option<u64> {
            let info = task_info(self.pid)?;
            // Identity and RSS come from one query, preventing a recycled PID
            // from supplying a different process's resident memory.
            let started = (info.pbsd.pbi_start_tvsec, info.pbsd.pbi_start_tvusec);
            if started != self.started {
                return None;
            }
            let members = group_members(self.pid as u32)
                .into_iter()
                .filter_map(|pid| resident_size(pid as libc::pid_t))
                .fold(0u64, u64::saturating_add);
            Some(info.ptinfo.pti_resident_size.saturating_add(members))
        }
    }

    /// `PROC_PGRP_ONLY` from `<sys/proc_info.h>`; the libc crate does not export it.
    const PROC_PGRP_ONLY: u32 = 2;

    /// Processes other than `leader` in the process group `leader` leads.
    pub(super) fn group_members(leader: u32) -> Vec<u32> {
        let mut pids = vec![0 as libc::pid_t; 4096];
        let capacity = (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int;
        // SAFETY: the buffer is writable for `capacity` bytes; the call returns
        // the number of bytes it filled, or 0 on failure.
        let filled = unsafe {
            libc::proc_listpids(PROC_PGRP_ONLY, leader, pids.as_mut_ptr().cast(), capacity)
        };
        let count = usize::try_from(filled).unwrap_or(0) / std::mem::size_of::<libc::pid_t>();
        pids.truncate(count.min(pids.len()));
        pids.into_iter()
            .filter_map(|pid| u32::try_from(pid).ok())
            .filter(|pid| *pid > 0 && *pid != leader)
            .collect()
    }

    fn resident_size(pid: libc::pid_t) -> Option<u64> {
        let mut info = std::mem::MaybeUninit::<libc::proc_taskinfo>::uninit();
        let size = std::mem::size_of::<libc::proc_taskinfo>() as libc::c_int;
        // SAFETY: as in task_info, with the smaller task-only record.
        let written = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTASKINFO,
                0,
                info.as_mut_ptr().cast(),
                size,
            )
        };
        (written == size).then(|| unsafe { info.assume_init() }.pti_resident_size)
    }
}

#[cfg(test)]
mod tests {
    use super::PeakMemorySampler;

    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    #[test]
    fn samples_current_process_even_when_finished_immediately() {
        let sampler = PeakMemorySampler::start(std::process::id(), None);
        assert!(sampler.finish().is_some_and(|bytes| bytes > 0));
        assert!(super::current_process_tree_rss(std::process::id(), None)
            .is_some_and(|bytes| bytes > 0));
        assert_eq!(super::current_process_tree_rss(0, None), None);
    }

    #[test]
    fn nvidia_compute_rows_and_gpu_device_nodes_are_parsed_strictly() {
        assert_eq!(
            super::nvidia_compute_apps("1234, 5120\n99, [N/A]\nbad\n77, 1\n"),
            [(1234, 5120 << 20), (77, 1 << 20)]
        );
        assert!(super::nvidia_gpu_device("/dev/nvidia0"));
        assert!(super::nvidia_gpu_device("/dev/nvidia12"));
        for path in [
            "/dev/nvidiactl",
            "/dev/nvidia-uvm",
            "/dev/nvidia",
            "/dev/dri/renderD128",
        ] {
            assert!(!super::nvidia_gpu_device(path), "{path}");
        }
    }

    #[test]
    fn drm_fdinfo_counts_device_local_memory_once_per_client() {
        let amdgpu = "pos:\t0\ndrm-driver:\tamdgpu\ndrm-client-id:\t42\n\
            drm-memory-vram:\t2097152 KiB\ndrm-memory-gtt:\t4096 KiB\n\
            drm-resident-vram:\t2097152 KiB\ndrm-total-vram:\t2097152 KiB\n";
        assert_eq!(super::drm_client_vram(amdgpu), Some((42, Some(2 << 30))));
        let legacy = "drm-driver:\tamdgpu\ndrm-client-id:\t7\ndrm-memory-vram:\t1024 KiB\n";
        assert_eq!(super::drm_client_vram(legacy), Some((7, Some(1 << 20))));
        let xe = "drm-driver:\txe\ndrm-client-id:\t9\ndrm-total-vram0:\t8 MiB\n\
            drm-resident-vram0:\t6 MiB\ndrm-resident-gtt:\t1 MiB\n";
        assert_eq!(super::drm_client_vram(xe), Some((9, Some(6 << 20))));
        let integrated = "drm-driver:\ti915\ndrm-client-id:\t3\n\
            drm-total-system0:\t512 MiB\ndrm-resident-system0:\t512 MiB\n";
        assert_eq!(super::drm_client_vram(integrated), Some((3, Some(0))));
        let silent = "drm-driver:\tamdgpu\ndrm-client-id:\t5\n";
        assert_eq!(super::drm_client_vram(silent), Some((5, None)));
        let malformed = "drm-driver:\tamdgpu\ndrm-client-id:\t6\ndrm-resident-vram:\tlots\n";
        assert_eq!(super::drm_client_vram(malformed), Some((6, None)));
        assert_eq!(super::drm_client_vram("pos:\t0\nflags:\t02\n"), None);
    }

    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    #[test]
    fn unavailable_process_has_no_memory_measurement() {
        // PID 0 cannot represent the benchmark server on any supported OS.
        assert_eq!(PeakMemorySampler::start(0, None).finish(), None);
    }

    #[cfg(windows)]
    #[test]
    fn unrelated_process_is_not_measured_as_an_owned_job_member() {
        let unrelated = std::process::id();
        let empty_job = crate::procutil::ProcessHandle::empty_for_test();
        assert!(
            super::windows::ProcessMemoryReader::open(unrelated, Some(empty_job.clone())).is_none()
        );
        assert_eq!(
            PeakMemorySampler::start(unrelated, Some(empty_job)).finish(),
            None
        );
    }

    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    #[test]
    fn unsupported_platform_has_no_memory_measurement() {
        assert_eq!(
            PeakMemorySampler::start(std::process::id(), None).finish(),
            None
        );
    }

    #[test]
    fn linux_resident_counter_uses_the_runtime_page_size() {
        let statm = "800000 12345 10 20 0 30 0\n";
        assert_eq!(
            super::resident_bytes_from_statm(statm, 4096),
            Some(50_565_120)
        );
        assert_eq!(
            super::resident_bytes_from_statm(statm, 65536),
            Some(809_041_920)
        );
        assert_eq!(
            super::resident_bytes_from_statm("50 0 0 0 0 0 0", 4096),
            Some(0)
        );
    }

    #[test]
    fn process_group_is_read_after_a_command_name_with_spaces_and_parentheses() {
        let stat = "4242 (python3 (vllm) worker) S 4100 4100 4100 0 -1 4194560 0 0";
        assert_eq!(super::process_group_from_stat(stat), Some(4100));
        assert_eq!(
            super::process_group_from_stat("4242 (python) S 1 777 777"),
            Some(777)
        );
        assert_eq!(super::process_group_from_stat("4242 (python) S"), None);
        assert_eq!(super::process_group_from_stat("truncated"), None);
    }

    /// A child the server spawns into its own process group is a measured member.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_child_in_the_server_process_group_is_a_measured_member() {
        #[cfg(target_os = "linux")]
        use super::linux::group_members;
        #[cfg(target_os = "macos")]
        use super::macos::group_members;
        use std::os::unix::process::CommandExt;
        let mut leader = std::process::Command::new("sh")
            .args(["-c", "sleep 30 & wait"])
            .process_group(0)
            .spawn()
            .unwrap();
        let pid = leader.id();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let mut members = group_members(pid);
        while members.is_empty() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(50));
            members = group_members(pid);
        }
        let sampled = PeakMemorySampler::start(pid, None).finish();
        // SAFETY: signals only the process group this test created.
        unsafe { libc::kill(-(pid as libc::pid_t), libc::SIGTERM) };
        let _ = leader.wait();
        assert!(
            !members.is_empty(),
            "the backgrounded sleep is in the leader's group"
        );
        assert!(!members.contains(&pid));
        assert!(sampled.is_some_and(|bytes| bytes > 0));
    }

    /// An engine started by a launch helper is a member of the helper's owned
    /// job, so its working set counts toward the measured tree.
    #[cfg(windows)]
    #[test]
    fn a_descendant_in_the_owned_job_is_a_measured_member() {
        use std::io::BufRead;
        let mut command = crate::procutil::std_command("powershell");
        command
            .args(["-NoProfile", "-NonInteractive", "-Command", "$child = Start-Process powershell.exe -ArgumentList @('-NoProfile','-Command','$b = New-Object byte[] 268435456; for ($i = 0; $i -lt $b.Length; $i += 4096) { $b[$i] = 1 }; Start-Sleep -Seconds 60') -WindowStyle Hidden -PassThru; 1..2 | ForEach-Object { Start-Process powershell.exe -ArgumentList @('-NoProfile','-Command','Start-Sleep -Seconds 60') -WindowStyle Hidden }; [Console]::Out.WriteLine($child.Id); Start-Sleep -Seconds 60"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null());
        let mut owned = crate::procutil::OwnedChild::spawn(&mut command).unwrap();
        let mut line = String::new();
        std::io::BufReader::new(owned.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let descendant: u32 = line.trim().parse().unwrap();
        let tree = owned.process_handle().unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        let (mut root_only, mut with_tree) = (None, None);
        // Wait until the descendant has touched its 256 MiB allocation.
        while std::time::Instant::now() < deadline {
            root_only = PeakMemorySampler::start(owned.id(), None).finish();
            with_tree = PeakMemorySampler::start(owned.id(), Some(tree.clone())).finish();
            if with_tree
                .zip(root_only)
                .is_some_and(|(tree, root)| tree >= root + (200 << 20))
            {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
        let members = tree.member_ids();
        owned.terminate();
        let exited = tree.wait_exited(std::time::Duration::from_secs(5));
        let members = members.unwrap();
        assert!(exited, "all owned test workers must exit before assertions");
        assert!(
            members.contains(&descendant),
            "the descendant joined the owned job"
        );
        assert!(
            members.len() >= 4,
            "the job snapshot includes every worker, not only two slots"
        );
        assert!(
            with_tree
                .zip(root_only)
                .is_some_and(|(tree, root)| tree >= root + (200 << 20)),
            "tree {with_tree:?} must include the descendant beyond root {root_only:?}"
        );
    }

    #[test]
    fn invalid_linux_counters_are_unavailable_instead_of_wrapping() {
        for statm in ["", "1", "1 -1", "1 invalid", "1 18446744073709551615"] {
            assert_eq!(super::resident_bytes_from_statm(statm, 4096), None);
        }
        assert_eq!(super::resident_bytes_from_statm("1 1", 0), None);
    }

    #[test]
    fn final_sample_is_included_and_an_exited_process_preserves_the_peak() {
        for (samples, expected) in [
            (vec![Some(10), Some(40)], Some(40)),
            (vec![Some(40), Some(10)], Some(40)),
            (vec![Some(40), None], Some(40)),
            (vec![None], None),
        ] {
            let (stop, receiver) = std::sync::mpsc::channel();
            let (ready, _started) = std::sync::mpsc::sync_channel(1);
            stop.send(()).unwrap();
            let mut samples = samples.into_iter();
            assert_eq!(
                super::sample(|| samples.next().unwrap(), receiver, ready),
                expected
            );
        }
    }
}
