//! Live host CPU/RAM and GPU telemetry sampler with bounded history and
//! safe OS/hardware fallbacks (returning `None` instead of fabricated values).
use super::logs::{history_delta, next_stream_epoch, now_epoch_ms, HistoryDelta, StreamCursor};
use serde::Serialize;
use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const MAX_RESOURCE_HISTORY: usize = 120;
const MIN_SAMPLE_INTERVAL: Duration = Duration::from_millis(750);
const GPU_QUERY_TIMEOUT: Duration = Duration::from_millis(1500);

/// What a GPU's own (local) memory region is, as far as its source shows.
///
/// A region is classified from what is reported about it: the OS's
/// integrated flag (Windows DXCore), a vendor's documented meaning for a
/// value (nvidia-smi framebuffer, Intel's compatibility size, Apple unified
/// memory), or, for a driver domain whose meaning depends on it (amdgpu
/// VRAM) and for the static profile, the hardware profile's integrated flag.
/// Anything else stays `Unknown`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LocalMemoryKind {
    /// Discrete VRAM of the GPU's own.
    Dedicated,
    /// System memory set aside for the GPU at boot. Linux reads it from the
    /// amdgpu VRAM domain of an integrated part, and Windows from the adapter's
    /// dedicated system memory field.
    Reserved,
    /// Dedicated capacity reported by the driver, with unestablished backing.
    Reported,
    /// The GPU is known to have no local region; it uses shared system memory.
    None,
    /// The source reports a local capacity whose kind is not established.
    Unknown,
}

/// Live readings for one GPU. Every value is reported by the OS or driver and
/// stays `None` when unavailable, so a measured zero (`Some(0)`) and a missing
/// reading are told apart.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuTelemetry {
    /// Identifies the device for this session (an adapter LUID, PCI bus
    /// address or IORegistry entry id), so its selection and chart history
    /// survive reordering. Display order lives in `index`.
    pub device_key: String,
    pub index: usize,
    pub name: String,
    pub vendor: String,
    pub local_memory_kind: LocalMemoryKind,
    /// Usage of the local region. Filled only when the source counts the
    /// same region that `local_total_bytes` sizes.
    pub local_used_bytes: Option<u64>,
    pub local_total_bytes: Option<u64>,
    /// Dedicated system capacity reported alongside a separate video capacity.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub additional_dedicated_system_bytes: Option<u64>,
    /// System memory the GPU holds through the OS's shared pool.
    pub shared_used_bytes: Option<u64>,
    /// The most shared system memory the source lets this GPU use. Several
    /// adapters can report the same host pool, so limits are not summed.
    pub shared_limit_bytes: Option<u64>,
    /// Metal's `recommendedMaxWorkingSetSize`: a recommendation, not a capacity.
    pub recommended_working_set_bytes: Option<u64>,
    pub utilization_percent: Option<f64>,
    pub temperature_c: Option<f64>,
    pub power_watts: Option<f64>,
    pub power_limit_watts: Option<f64>,
}

impl GpuTelemetry {
    /// A device with no readings yet.
    pub(crate) fn new(
        device_key: impl Into<String>,
        index: usize,
        name: impl Into<String>,
        vendor: impl Into<String>,
    ) -> Self {
        Self {
            device_key: device_key.into(),
            index,
            name: name.into(),
            vendor: vendor.into(),
            local_memory_kind: LocalMemoryKind::Unknown,
            local_used_bytes: None,
            local_total_bytes: None,
            additional_dedicated_system_bytes: None,
            shared_used_bytes: None,
            shared_limit_bytes: None,
            recommended_working_set_bytes: None,
            utilization_percent: None,
            temperature_c: None,
            power_watts: None,
            power_limit_watts: None,
        }
    }

    /// The same device with its live readings cleared and its identity,
    /// memory kind and reported sizes kept.
    fn without_live_readings(&self) -> Self {
        Self {
            local_used_bytes: None,
            shared_used_bytes: None,
            utilization_percent: None,
            temperature_c: None,
            power_watts: None,
            ..self.clone()
        }
    }
}

/// One GPU's share of a [`ResourcePoint`], keyed by device so the Dashboard
/// charts the GPU the user selects even when the device list reorders.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuHistoryPoint {
    pub device_key: String,
    pub local_used_bytes: Option<u64>,
    pub local_total_bytes: Option<u64>,
    pub shared_used_bytes: Option<u64>,
    pub utilization_percent: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourcePoint {
    /// Ascending per-sampler sequence number used as the Dashboard stream cursor.
    pub seq: u64,
    pub timestamp_ms: u64,
    pub cpu_percent: Option<f64>,
    pub ram_used_bytes: Option<u64>,
    pub ram_total_bytes: Option<u64>,
    pub gpu_utilization_percent: Option<f64>,
    pub gpu_temperature_c: Option<f64>,
    pub gpu_power_watts: Option<f64>,
    /// Per-GPU values, recorded for every reported GPU (one included). GPU
    /// memory is charted only from these: memory of different devices and
    /// kinds is never summed into one host value.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub gpus: Vec<GpuHistoryPoint>,
}

/// Current host CPU/RAM/GPU readings without chart history.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemStatus {
    pub cpu_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cpu_frequency_mhz: Option<u32>,
    pub cpu_name: String,
    pub logical_cores: u32,
    /// Omitted when the platform does not report physical cores.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub physical_cores: Option<u32>,
    pub ram_used_bytes: Option<u64>,
    pub ram_total_bytes: Option<u64>,
    pub ram_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ram_speed_mts: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ram_type: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub ram_unified: bool,
    pub gpus: Vec<GpuTelemetry>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemTelemetry {
    #[serde(flatten)]
    pub status: SystemStatus,
    pub history: Vec<ResourcePoint>,
}

#[derive(Clone, Debug)]
struct CachedSample {
    cpu_percent: Option<f64>,
    cpu_frequency_mhz: Option<u32>,
    ram_used_bytes: Option<u64>,
    ram_total_bytes: Option<u64>,
    ram_percent: Option<f64>,
    gpus: Vec<GpuTelemetry>,
    sampled_at: Instant,
}

/// External GPU query tools found missing once are not spawned again.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct GpuProbeFlags {
    nvidia_smi_missing: bool,
    /// `nvidia-smi` has returned rows this session. From then on its rows are
    /// the only source for NVIDIA cards, so a failed query leaves the known
    /// NVIDIA devices without readings instead of swapping in the platform's
    /// row for the same card under another device key.
    nvidia_smi_seen: bool,
    ioreg_missing: bool,
}

struct SamplerState {
    hardware: crate::hardware::DeviceProfile,
    ram_info: super::ram_info::RamHardwareInfo,
    last_cpu_times: Option<(u64, u64, u64)>,
    probes: GpuProbeFlags,
    history_epoch: u64,
    next_point_seq: u64,
    history: VecDeque<ResourcePoint>,
    last_sample: Option<CachedSample>,
    /// GPUs reported this session, in first-seen order. Devices stay listed
    /// when a sample misses them. The first nvidia-smi result retires
    /// unmatched NVIDIA entries from the platform fallback.
    known_gpus: Vec<GpuTelemetry>,
}

impl SamplerState {
    fn new() -> Self {
        Self {
            hardware: crate::hardware::detect(),
            ram_info: super::ram_info::detect_ram_info(),
            last_cpu_times: None,
            probes: GpuProbeFlags::default(),
            history_epoch: next_stream_epoch(),
            next_point_seq: 0,
            history: VecDeque::with_capacity(MAX_RESOURCE_HISTORY),
            last_sample: None,
            known_gpus: Vec::new(),
        }
    }

    fn status(&self) -> SystemStatus {
        let cached = self.last_sample.as_ref();
        SystemStatus {
            cpu_percent: cached.and_then(|sample| sample.cpu_percent),
            cpu_frequency_mhz: cached.and_then(|sample| sample.cpu_frequency_mhz),
            cpu_name: self.hardware.cpu.name.clone(),
            logical_cores: self.hardware.cpu.logical_cores,
            physical_cores: self.hardware.cpu.physical_cores,
            ram_used_bytes: cached.and_then(|sample| sample.ram_used_bytes),
            ram_total_bytes: cached.and_then(|sample| sample.ram_total_bytes),
            ram_percent: cached.and_then(|sample| sample.ram_percent),
            ram_speed_mts: self.ram_info.speed_mts,
            ram_type: self.ram_info.ram_type.clone(),
            ram_unified: self.ram_info.unified,
            gpus: cached.map(|sample| sample.gpus.clone()).unwrap_or_default(),
        }
    }
}

pub struct SystemSampler {
    state: Mutex<SamplerState>,
    #[cfg(windows)]
    windows_gpu: Mutex<Option<Option<super::windows_gpu::WindowsGpuMonitor>>>,
    #[cfg(windows)]
    windows_cpu_clock: Mutex<Option<Option<super::windows_gpu::WindowsCpuClockMonitor>>>,
    #[cfg(target_os = "linux")]
    linux_drm_cache: Mutex<super::unix_gpu::DrmCache>,
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    macos_silicon: Mutex<Option<Option<super::macos_sensors::MacosAppleSiliconMonitor>>>,
}

impl Default for SystemSampler {
    fn default() -> Self {
        Self::new()
    }
}

impl SystemSampler {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(SamplerState::new()),
            #[cfg(windows)]
            windows_gpu: Mutex::new(None),
            #[cfg(windows)]
            windows_cpu_clock: Mutex::new(None),
            #[cfg(target_os = "linux")]
            linux_drm_cache: Mutex::default(),
            #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
            macos_silicon: Mutex::new(None),
        }
    }

    /// Current readings plus the full bounded chart history.
    pub fn sample(&self) -> SystemTelemetry {
        let guard = self.refreshed_state();
        SystemTelemetry {
            status: guard.status(),
            history: guard.history.iter().cloned().collect(),
        }
    }

    /// Current readings plus only the chart points after `cursor`.
    pub fn sample_since(
        &self,
        cursor: Option<StreamCursor>,
    ) -> (SystemStatus, HistoryDelta<ResourcePoint>) {
        let guard = self.refreshed_state();
        let delta = history_delta(
            &guard.history,
            guard.history_epoch,
            guard.next_point_seq,
            cursor,
            |point| point.seq,
        );
        (guard.status(), delta)
    }

    /// Take a new sample unless the cached one is younger than
    /// `MIN_SAMPLE_INTERVAL`. Sampling happens only while a client asks, so no
    /// sensors are polled while the Dashboard is closed.
    fn refreshed_state(&self) -> std::sync::MutexGuard<'_, SamplerState> {
        let now = Instant::now();
        {
            let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if guard.last_sample.as_ref().is_some_and(|sample| {
                now.saturating_duration_since(sample.sampled_at) < MIN_SAMPLE_INTERVAL
            }) {
                return guard;
            }
        }

        let (prev_cpu_times, hardware, probes) = {
            let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            (guard.last_cpu_times, guard.hardware.clone(), guard.probes)
        };

        let (cpu_percent, next_cpu_times) = sample_cpu_percent(prev_cpu_times);
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        let apple_silicon_sample = {
            let mut guard = self.macos_silicon.lock().unwrap_or_else(|e| e.into_inner());
            let monitor =
                guard.get_or_insert_with(super::macos_sensors::MacosAppleSiliconMonitor::new);
            monitor
                .as_mut()
                .map(super::macos_sensors::MacosAppleSiliconMonitor::sample)
        };
        let cpu_frequency_mhz = sample_cpu_frequency_mhz(
            #[cfg(windows)]
            &self.windows_cpu_clock,
            #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
            apple_silicon_sample,
        );
        let (ram_used_bytes, ram_total_bytes) = sample_ram_usage();
        let ram_percent = match (ram_used_bytes, ram_total_bytes) {
            (Some(used), Some(total)) if total > 0 => Some((used as f64) / (total as f64) * 100.0),
            _ => None,
        };
        let (live_gpus, probes_after) = sample_gpus(
            &hardware,
            probes,
            #[cfg(windows)]
            &self.windows_gpu,
            #[cfg(target_os = "linux")]
            &self.linux_drm_cache,
            #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
            apple_silicon_sample,
        );

        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.probes.nvidia_smi_seen && !probes_after.nvidia_smi_seen {
            // This sample started before another caller switched to nvidia-smi.
            return guard;
        }
        let nvidia_smi_started = probes_after.nvidia_smi_seen && !guard.probes.nvidia_smi_seen;
        let gpus = reconcile_gpus(
            &mut guard.known_gpus,
            live_gpus,
            &hardware,
            nvidia_smi_started,
        );
        let mut point = build_resource_point(
            now_epoch_ms(),
            cpu_percent,
            ram_used_bytes,
            ram_total_bytes,
            &gpus,
        );
        if let Some(times) = next_cpu_times {
            guard.last_cpu_times = Some(times);
        }
        guard.probes.nvidia_smi_missing |= probes_after.nvidia_smi_missing;
        guard.probes.nvidia_smi_seen |= probes_after.nvidia_smi_seen;
        guard.probes.ioreg_missing |= probes_after.ioreg_missing;
        guard.next_point_seq = guard.next_point_seq.saturating_add(1);
        point.seq = guard.next_point_seq;
        guard.history.push_back(point);
        while guard.history.len() > MAX_RESOURCE_HISTORY {
            guard.history.pop_front();
        }
        guard.last_sample = Some(CachedSample {
            cpu_percent,
            cpu_frequency_mhz,
            ram_used_bytes,
            ram_total_bytes,
            ram_percent,
            gpus,
            sampled_at: Instant::now(),
        });
        guard
    }
}

/// Merge this sample's live GPUs into the session's device list.
///
/// - A known device the sample reports takes the new readings.
/// - A known device the sample misses stays listed with its live readings
///   cleared, so a failed query blanks its chart instead of dropping the card
///   or the user's selection.
/// - A new device is appended.
/// - Once nvidia-smi becomes available, unmatched NVIDIA fallback rows are retired.
///
/// Until any live source has reported a device, the hardware profile stands
/// in; profile entries are never remembered as known devices.
fn reconcile_gpus(
    known: &mut Vec<GpuTelemetry>,
    live: Vec<GpuTelemetry>,
    hardware: &crate::hardware::DeviceProfile,
    nvidia_smi_started: bool,
) -> Vec<GpuTelemetry> {
    if live.is_empty() && known.is_empty() {
        return static_gpu_fallback(hardware);
    }
    if nvidia_smi_started {
        known.retain(|gpu| {
            gpu.vendor != "nvidia" || live.iter().any(|row| row.device_key == gpu.device_key)
        });
    }
    let mut live = live;
    let mut merged: Vec<GpuTelemetry> = known
        .iter()
        .map(|device| {
            match live
                .iter()
                .position(|gpu| gpu.device_key == device.device_key)
            {
                Some(position) => live.remove(position),
                None => device.without_live_readings(),
            }
        })
        .collect();
    merged.extend(live);
    for (index, gpu) in merged.iter_mut().enumerate() {
        gpu.index = index;
    }
    known.clone_from(&merged);
    merged
}

fn build_resource_point(
    timestamp_ms: u64,
    cpu_percent: Option<f64>,
    ram_used_bytes: Option<u64>,
    ram_total_bytes: Option<u64>,
    gpus: &[GpuTelemetry],
) -> ResourcePoint {
    let mut util_sum = 0.0_f64;
    let mut util_count = 0_usize;
    let mut max_temp: Option<f64> = None;
    let mut power_sum = 0.0_f64;
    let mut has_power = false;

    for gpu in gpus {
        if let Some(util) = gpu.utilization_percent {
            util_sum += util;
            util_count += 1;
        }
        if let Some(temp) = gpu.temperature_c {
            max_temp = Some(max_temp.map_or(temp, |current| current.max(temp)));
        }
        if let Some(watts) = gpu.power_watts {
            power_sum += watts;
            has_power = true;
        }
    }

    let per_gpu = gpus
        .iter()
        .map(|gpu| GpuHistoryPoint {
            device_key: gpu.device_key.clone(),
            local_used_bytes: gpu.local_used_bytes,
            local_total_bytes: gpu.local_total_bytes,
            shared_used_bytes: gpu.shared_used_bytes,
            utilization_percent: gpu.utilization_percent,
        })
        .collect();

    ResourcePoint {
        // Assigned when the point is committed to the sampler history.
        seq: 0,
        timestamp_ms,
        cpu_percent,
        ram_used_bytes,
        ram_total_bytes,
        gpu_utilization_percent: (util_count > 0).then_some(util_sum / (util_count as f64)),
        gpu_temperature_c: max_temp,
        gpu_power_watts: has_power.then_some(power_sum),
        gpus: per_gpu,
    }
}

#[cfg(any(windows, test))]
fn compute_windows_cpu_percent(prev: (u64, u64, u64), curr: (u64, u64, u64)) -> Option<f64> {
    let d_idle = curr.0.checked_sub(prev.0)?;
    let d_kernel = curr.1.checked_sub(prev.1)?;
    let d_user = curr.2.checked_sub(prev.2)?;
    let total = d_kernel.checked_add(d_user)?;
    if total == 0 {
        return None;
    }
    // Windows `GetSystemTimes` counts idle time inside `kernel_time`.
    let busy = d_kernel.saturating_sub(d_idle).saturating_add(d_user);
    Some(((busy as f64) / (total as f64) * 100.0).clamp(0.0, 100.0))
}

#[cfg(windows)]
fn sample_cpu_percent(prev: Option<(u64, u64, u64)>) -> (Option<f64>, Option<(u64, u64, u64)>) {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::Threading::GetSystemTimes;

    let filetime_u64 =
        |ft: FILETIME| ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64);
    let mut idle = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    // SAFETY: valid writable FILETIME pointers for GetSystemTimes.
    let ok = unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) };
    if ok == 0 {
        return (None, None);
    }
    let current = (filetime_u64(idle), filetime_u64(kernel), filetime_u64(user));
    let percent = prev.and_then(|previous| compute_windows_cpu_percent(previous, current));
    (percent, Some(current))
}

#[cfg(any(target_os = "linux", test))]
fn parse_linux_cpu_stat(contents: &str) -> Option<(u64, u64, u64)> {
    let line = contents.lines().find(|line| line.starts_with("cpu "))?;
    let mut values = line
        .split_whitespace()
        .skip(1)
        .filter_map(|token| token.parse::<u64>().ok());
    let user = values.next()?;
    let nice = values.next()?;
    let system = values.next()?;
    let idle = values.next()?;
    let iowait = values.next().unwrap_or(0);
    let irq = values.next().unwrap_or(0);
    let softirq = values.next().unwrap_or(0);
    let steal = values.next().unwrap_or(0);
    let idle_total = idle.saturating_add(iowait);
    let busy_total = user
        .saturating_add(nice)
        .saturating_add(system)
        .saturating_add(irq)
        .saturating_add(softirq)
        .saturating_add(steal);
    Some((idle_total, busy_total.saturating_add(idle_total), 0))
}

#[cfg(target_os = "linux")]
fn sample_cpu_percent(prev: Option<(u64, u64, u64)>) -> (Option<f64>, Option<(u64, u64, u64)>) {
    let Ok(stat) = std::fs::read_to_string("/proc/stat") else {
        return (None, None);
    };
    let Some(curr) = parse_linux_cpu_stat(&stat) else {
        return (None, None);
    };
    let percent = prev.and_then(|previous| {
        let d_idle = curr.0.checked_sub(previous.0)?;
        let d_total = curr.1.checked_sub(previous.1)?;
        if d_total == 0 {
            return None;
        }
        let busy = d_total.saturating_sub(d_idle);
        Some(((busy as f64) / (d_total as f64) * 100.0).clamp(0.0, 100.0))
    });
    (percent, Some(curr))
}

#[cfg(target_os = "macos")]
fn sample_cpu_percent(prev: Option<(u64, u64, u64)>) -> (Option<f64>, Option<(u64, u64, u64)>) {
    super::macos_sensors::sample_cpu_percent(prev)
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn sample_cpu_percent(_prev: Option<(u64, u64, u64)>) -> (Option<f64>, Option<(u64, u64, u64)>) {
    (None, None)
}

#[cfg(any(target_os = "linux", test))]
fn average_linux_cpufreq_khz(khz_values: &[u64]) -> Option<u32> {
    let mut sum = 0.0_f64;
    let mut count = 0_usize;
    for &khz in khz_values {
        if khz > 0 {
            sum += khz as f64;
            count += 1;
        }
    }
    if count == 0 {
        return None;
    }
    let mhz = (sum / (count as f64) / 1000.0).round();
    if !mhz.is_finite() || mhz <= 0.0 {
        return None;
    }
    Some((mhz as u64).min(20_000) as u32)
}

#[cfg(windows)]
fn sample_cpu_frequency_mhz(
    windows_cpu_clock: &Mutex<Option<Option<super::windows_gpu::WindowsCpuClockMonitor>>>,
) -> Option<u32> {
    let mut guard = windows_cpu_clock.lock().unwrap_or_else(|e| e.into_inner());
    let monitor = guard.get_or_insert_with(super::windows_gpu::WindowsCpuClockMonitor::new);
    monitor
        .as_mut()
        .and_then(super::windows_gpu::WindowsCpuClockMonitor::sample_mhz)
}

#[cfg(target_os = "linux")]
fn sample_cpu_frequency_mhz() -> Option<u32> {
    let Ok(entries) = std::fs::read_dir("/sys/devices/system/cpu") else {
        return None;
    };
    let mut values = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        let Some(suffix) = name_str.strip_prefix("cpu") else {
            continue;
        };
        if suffix.is_empty() || !suffix.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let freq_path = entry.path().join("cpufreq").join("scaling_cur_freq");
        let Ok(raw) = std::fs::read_to_string(freq_path) else {
            continue;
        };
        if let Ok(khz) = raw.trim().parse::<u64>() {
            values.push(khz);
        }
    }
    average_linux_cpufreq_khz(&values)
}

#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
fn sample_cpu_frequency_mhz(
    apple_silicon: Option<super::macos_sensors::AppleSiliconSample>,
) -> Option<u32> {
    apple_silicon.and_then(|sample| sample.cpu_frequency_mhz)
}

#[cfg(all(target_os = "macos", not(target_arch = "aarch64")))]
fn sample_cpu_frequency_mhz() -> Option<u32> {
    super::macos_sensors::sample_intel_cpu_freq_mhz()
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn sample_cpu_frequency_mhz() -> Option<u32> {
    None
}

#[cfg(windows)]
fn sample_ram_usage() -> (Option<u64>, Option<u64>) {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    let mut memory: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    memory.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    if unsafe { GlobalMemoryStatusEx(&mut memory) } == 0 || memory.ullTotalPhys == 0 {
        return (None, None);
    }
    let total = memory.ullTotalPhys;
    let used = total.saturating_sub(memory.ullAvailPhys);
    (Some(used), Some(total))
}

#[cfg(any(target_os = "linux", test))]
fn parse_linux_meminfo_usage(meminfo: &str) -> (Option<u64>, Option<u64>) {
    let parse_kb = |prefix: &str| -> Option<u64> {
        let line = meminfo.lines().find(|line| line.starts_with(prefix))?;
        let kib = line[prefix.len()..]
            .split_whitespace()
            .next()?
            .parse::<u64>()
            .ok()?;
        kib.checked_mul(1024)
    };
    let total = parse_kb("MemTotal:");
    let available = parse_kb("MemAvailable:");
    match (total, available) {
        (Some(total), Some(avail)) if total > 0 => (Some(total.saturating_sub(avail)), Some(total)),
        (Some(total), None) if total > 0 => (None, Some(total)),
        _ => (None, None),
    }
}

#[cfg(target_os = "linux")]
fn sample_ram_usage() -> (Option<u64>, Option<u64>) {
    let Ok(meminfo) = std::fs::read_to_string("/proc/meminfo") else {
        return (None, None);
    };
    parse_linux_meminfo_usage(&meminfo)
}

#[cfg(target_os = "macos")]
fn sample_ram_usage() -> (Option<u64>, Option<u64>) {
    super::macos_sensors::sample_ram_usage()
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn sample_ram_usage() -> (Option<u64>, Option<u64>) {
    (None, crate::hardware::memory::system_memory_bytes())
}

fn parse_optional_f64(raw: &str) -> Option<f64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('[') || trimmed.eq_ignore_ascii_case("n/a") {
        return None;
    }
    trimmed
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite() && *v >= 0.0)
}

fn parse_mib_bytes(raw: &str) -> Option<u64> {
    let mib = parse_optional_f64(raw)?;
    Some((mib * 1024.0 * 1024.0).round() as u64)
}

/// NVIDIA prints a wider PCI domain than Linux DRM for the same address.
pub(crate) fn pci_device_key(address: &str) -> Option<String> {
    let (domain, rest) = address.trim().split_once(':')?;
    let (bus, rest) = rest.split_once(':')?;
    let (device, function) = rest.split_once('.')?;
    let domain = u32::from_str_radix(domain, 16).ok()?;
    let bus = u8::from_str_radix(bus, 16).ok()?;
    let device = u8::from_str_radix(device, 16).ok()?;
    let function = u8::from_str_radix(function, 16).ok()?;
    (device < 32 && function < 8)
        .then(|| format!("pci:{domain:04x}:{bus:02x}:{device:02x}.{function:x}"))
}

pub(crate) fn parse_nvidia_smi_csv(stdout: &str) -> Vec<GpuTelemetry> {
    let mut gpus = Vec::new();
    for line in stdout.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split(',').collect();
        if parts.len() < 8 {
            continue;
        }
        let Ok(index) = parts[0].trim().parse::<usize>() else {
            continue;
        };
        // The PCI bus id identifies the card for the session; the index
        // stands in only when the driver does not report one.
        let device_key = parts
            .get(8)
            .and_then(|address| pci_device_key(address))
            .unwrap_or_else(|| format!("nvidia-smi:{index}"));
        let mut gpu = GpuTelemetry::new(device_key, index, parts[1].trim(), "nvidia");
        // nvidia-smi documents memory.used/memory.total as the card's own
        // framebuffer, so they form one pair. It reports no shared usage.
        gpu.local_memory_kind = LocalMemoryKind::Dedicated;
        gpu.local_used_bytes = parse_mib_bytes(parts[2]);
        gpu.local_total_bytes = parse_mib_bytes(parts[3]);
        gpu.utilization_percent = parse_optional_f64(parts[4]);
        gpu.temperature_c = parse_optional_f64(parts[5]);
        gpu.power_watts = parse_optional_f64(parts[6]);
        gpu.power_limit_watts = parse_optional_f64(parts[7]);
        gpus.push(gpu);
    }
    gpus
}

fn query_nvidia_smi() -> (Vec<GpuTelemetry>, bool) {
    let mut command = crate::procutil::std_command("nvidia-smi");
    command.args([
        "--query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw,power.limit,pci.bus_id",
        "--format=csv,noheader,nounits",
    ]);
    match crate::procutil::capture_stdout_cancellable(
        &mut command,
        GPU_QUERY_TIMEOUT,
        64 * 1024,
        None,
    ) {
        Ok(output) if output.status.success() => {
            let stdout = String::from_utf8_lossy(&output.stdout);
            (parse_nvidia_smi_csv(&stdout), false)
        }
        Ok(_) => (Vec::new(), false),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (Vec::new(), true),
        Err(_) => (Vec::new(), false),
    }
}

/// The hardware profile's GPUs, shown before any live source has reported.
/// The profile's memory size is a driver-reported capacity without usage; it
/// counts as discrete VRAM only for a part the profile lists as discrete.
fn static_gpu_fallback(hardware: &crate::hardware::DeviceProfile) -> Vec<GpuTelemetry> {
    hardware
        .gpus
        .iter()
        .enumerate()
        .map(|(index, device)| {
            let key = if device.stable_id.is_empty() {
                format!("profile:{index}")
            } else {
                format!("profile:{}", device.stable_id)
            };
            let mut gpu = GpuTelemetry::new(key, index, &device.name, device.vendor.as_str());
            gpu.local_memory_kind = if device.integrated {
                LocalMemoryKind::Unknown
            } else {
                LocalMemoryKind::Dedicated
            };
            gpu.local_total_bytes = device.vram_mb.and_then(|mb| mb.checked_mul(1024 * 1024));
            gpu
        })
        .collect()
}

fn sample_gpus(
    hardware: &crate::hardware::DeviceProfile,
    mut probes: GpuProbeFlags,
    #[cfg(windows)] windows_gpu: &Mutex<Option<Option<super::windows_gpu::WindowsGpuMonitor>>>,
    #[cfg(target_os = "linux")] linux_drm_cache: &Mutex<super::unix_gpu::DrmCache>,
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))] apple_silicon: Option<
        super::macos_sensors::AppleSiliconSample,
    >,
) -> (Vec<GpuTelemetry>, GpuProbeFlags) {
    let has_nvidia = hardware
        .gpus
        .iter()
        .any(|gpu| gpu.vendor == crate::hardware::GpuVendor::Nvidia);
    let mut nvidia = Vec::new();
    if !probes.nvidia_smi_missing && (has_nvidia || hardware.gpus.is_empty()) {
        let (rows, missing) = query_nvidia_smi();
        probes.nvidia_smi_missing |= missing;
        probes.nvidia_smi_seen |= !rows.is_empty();
        nvidia = rows;
    }
    let live = platform_gpus(
        hardware,
        nvidia,
        &mut probes,
        #[cfg(windows)]
        windows_gpu,
        #[cfg(target_os = "linux")]
        linux_drm_cache,
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        apple_silicon,
    );
    (live, probes)
}

/// Windows: DXGI adapters with PDH engine/memory counters, merged after the
/// richer nvidia-smi rows.
#[cfg(windows)]
fn platform_gpus(
    _hardware: &crate::hardware::DeviceProfile,
    mut nvidia: Vec<GpuTelemetry>,
    probes: &mut GpuProbeFlags,
    windows_gpu: &Mutex<Option<Option<super::windows_gpu::WindowsGpuMonitor>>>,
) -> Vec<GpuTelemetry> {
    let mut guard = windows_gpu.lock().unwrap_or_else(|e| e.into_inner());
    let monitor = guard.get_or_insert_with(super::windows_gpu::WindowsGpuMonitor::new);
    match monitor.as_mut() {
        Some(monitor) => {
            let windows = monitor.sample(&mut nvidia);
            merge_gpu_telemetry(nvidia, windows, probes.nvidia_smi_seen)
        }
        None => nvidia,
    }
}

/// Combine nvidia-smi rows with a platform source (Windows DXGI/PDH, Linux DRM).
///
/// NVIDIA cards keep their nvidia-smi rows, which carry temperature, power and
/// the card's own memory pair; the platform source adds every other vendor's
/// card. The platform's NVIDIA rows stand in only while nvidia-smi has never
/// reported this session (it is missing or fails from the start), so a later
/// failed query does not list the same card twice under two device keys.
/// Indexes are renumbered.
#[cfg(any(windows, target_os = "linux", test))]
pub(crate) fn merge_gpu_telemetry(
    mut primary: Vec<GpuTelemetry>,
    fallback: Vec<GpuTelemetry>,
    nvidia_smi_seen: bool,
) -> Vec<GpuTelemetry> {
    let keep_fallback_nvidia = primary.is_empty() && !nvidia_smi_seen;
    for gpu in fallback {
        if keep_fallback_nvidia || gpu.vendor != "nvidia" {
            primary.push(gpu);
        }
    }
    for (index, gpu) in primary.iter_mut().enumerate() {
        gpu.index = index;
    }
    primary
}

/// Linux: nvidia-smi rows for NVIDIA cards plus DRM sysfs for every other
/// vendor's card (for example an AMD or Intel iGPU next to a GeForce).
#[cfg(target_os = "linux")]
fn platform_gpus(
    hardware: &crate::hardware::DeviceProfile,
    nvidia: Vec<GpuTelemetry>,
    probes: &mut GpuProbeFlags,
    linux_drm_cache: &Mutex<super::unix_gpu::DrmCache>,
) -> Vec<GpuTelemetry> {
    let mut cache = linux_drm_cache.lock().unwrap_or_else(|e| e.into_inner());
    let drm = super::unix_gpu::read_drm_cards_with_cache(
        std::path::Path::new("/sys/class/drm"),
        &hardware.gpus,
        &mut cache,
        Instant::now(),
    );
    merge_gpu_telemetry(nvidia, drm, probes.nvidia_smi_seen)
}

/// macOS: IOAccelerator performance statistics (utilization, GPU-held memory,
/// Metal unified working-set budget, and Apple Silicon/AMD temperature + power).
#[cfg(target_os = "macos")]
fn platform_gpus(
    hardware: &crate::hardware::DeviceProfile,
    nvidia: Vec<GpuTelemetry>,
    probes: &mut GpuProbeFlags,
    #[cfg(target_arch = "aarch64")] apple_silicon: Option<super::macos_sensors::AppleSiliconSample>,
) -> Vec<GpuTelemetry> {
    let mut gpus = if !nvidia.is_empty() || probes.ioreg_missing {
        nvidia
    } else {
        let (accelerators, missing) = super::unix_gpu::query_ioreg_accelerators(GPU_QUERY_TIMEOUT);
        probes.ioreg_missing |= missing;
        super::unix_gpu::accelerators_to_telemetry(&accelerators, &hardware.gpus)
    };

    for gpu in &mut gpus {
        if gpu.vendor == "apple" {
            // Metal's working-set size is a recommendation for one process,
            // not a memory capacity, so it stays apart from the limits.
            if gpu.recommended_working_set_bytes.is_none() {
                gpu.recommended_working_set_bytes =
                    super::macos_sensors::metal_recommended_max_working_set_bytes();
            }
            #[cfg(target_arch = "aarch64")]
            if let Some(sample) = apple_silicon {
                if gpu.temperature_c.is_none() {
                    gpu.temperature_c = sample.gpu_temperature_c;
                }
                if gpu.power_watts.is_none() {
                    gpu.power_watts = sample.gpu_power_watts;
                }
            }
        }
    }
    gpus
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn platform_gpus(
    _hardware: &crate::hardware::DeviceProfile,
    nvidia: Vec<GpuTelemetry>,
    _probes: &mut GpuProbeFlags,
) -> Vec<GpuTelemetry> {
    nvidia
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_nvidia_smi_csv_rows_and_na_fields() {
        let csv =
            "0, NVIDIA GeForce RTX 4090, 4096, 24564, 72, 63, 215.50, 450.00, 00000000:01:00.0\n\
                   1, NVIDIA Integrated, [N/A], 4096, 5, [Not Supported], N/A, N/A, [N/A]\n\
                   2, NVIDIA Older Driver, 0, 8192, 0, 40, N/A, N/A\n";
        let gpus = parse_nvidia_smi_csv(csv);
        assert_eq!(gpus.len(), 3);
        assert_eq!(gpus[0].index, 0);
        assert_eq!(gpus[0].device_key, "pci:0000:01:00.0");
        assert_eq!(gpus[0].name, "NVIDIA GeForce RTX 4090");
        assert_eq!(gpus[0].local_memory_kind, LocalMemoryKind::Dedicated);
        assert_eq!(gpus[0].local_used_bytes, Some(4096 * 1024 * 1024));
        assert_eq!(gpus[0].local_total_bytes, Some(24564 * 1024 * 1024));
        assert_eq!(gpus[0].shared_used_bytes, None);
        assert_eq!(gpus[0].utilization_percent, Some(72.0));
        assert_eq!(gpus[0].temperature_c, Some(63.0));
        assert_eq!(gpus[0].power_watts, Some(215.5));
        assert_eq!(gpus[0].power_limit_watts, Some(450.0));

        assert_eq!(gpus[1].device_key, "nvidia-smi:1");
        assert_eq!(gpus[1].local_used_bytes, None);
        assert_eq!(gpus[1].temperature_c, None);
        assert_eq!(gpus[1].power_watts, None);

        // A measured zero stays a reading; only N/A fields are missing.
        assert_eq!(gpus[2].device_key, "nvidia-smi:2");
        assert_eq!(gpus[2].local_used_bytes, Some(0));
    }

    fn profile_gpu(
        vendor: crate::hardware::GpuVendor,
        name: &str,
        integrated: bool,
    ) -> crate::hardware::GpuDevice {
        crate::hardware::GpuDevice {
            vendor,
            name: name.into(),
            vram_mb: Some(if integrated { 512 } else { 16384 }),
            driver: None,
            pci_id: None,
            integrated,
            stable_id: format!("test-{name}"),
        }
    }

    fn profile(gpus: Vec<crate::hardware::GpuDevice>) -> crate::hardware::DeviceProfile {
        crate::hardware::DeviceProfile {
            schema_version: crate::hardware::DEVICE_PROFILE_SCHEMA,
            os: "test".into(),
            arch: "x86_64".into(),
            cpu: crate::hardware::CpuInfo {
                name: "Synthetic CPU".into(),
                logical_cores: 16,
                physical_cores: Some(8),
            },
            gpus,
            detection: "test".into(),
            fingerprint: "test".into(),
        }
    }

    #[test]
    fn static_fallback_reports_profile_capacity_without_usage_or_kind_guesses() {
        use crate::hardware::GpuVendor;
        let hardware = profile(vec![
            profile_gpu(GpuVendor::Intel, "Synthetic iGPU", true),
            profile_gpu(GpuVendor::Amd, "Synthetic dGPU", false),
        ]);
        let gpus = static_gpu_fallback(&hardware);
        assert_eq!(gpus[0].device_key, "profile:test-Synthetic iGPU");
        assert_eq!(gpus[0].local_memory_kind, LocalMemoryKind::Unknown);
        assert_eq!(gpus[0].local_total_bytes, Some(512 << 20));
        assert_eq!(gpus[1].local_memory_kind, LocalMemoryKind::Dedicated);
        assert_eq!(gpus[1].local_total_bytes, Some(16384 << 20));
        assert!(gpus.iter().all(|gpu| gpu.local_used_bytes.is_none()));
    }

    fn keyed_gpu(key: &str, used_gib: u64, util: f64) -> GpuTelemetry {
        let mut gpu = GpuTelemetry::new(key, 0, format!("Synthetic {key}"), "amd");
        gpu.local_memory_kind = LocalMemoryKind::Dedicated;
        gpu.local_used_bytes = Some(used_gib << 30);
        gpu.local_total_bytes = Some(16 << 30);
        gpu.utilization_percent = Some(util);
        gpu
    }

    #[test]
    fn reconciling_keeps_known_gpus_when_a_sample_misses_them() {
        use crate::hardware::GpuVendor;
        let hardware = profile(vec![profile_gpu(GpuVendor::Amd, "Synthetic dGPU", false)]);
        let mut known = Vec::new();

        // Before any live report the profile stands in and is not remembered.
        let first = reconcile_gpus(&mut known, Vec::new(), &hardware, false);
        assert_eq!(first[0].device_key, "profile:test-Synthetic dGPU");
        assert!(known.is_empty());

        let live = reconcile_gpus(
            &mut known,
            vec![keyed_gpu("luid:a", 4, 50.0), keyed_gpu("luid:b", 8, 10.0)],
            &hardware,
            false,
        );
        assert_eq!(live.iter().map(|gpu| gpu.index).collect::<Vec<_>>(), [0, 1]);

        // A failed query keeps both devices, blanks their readings and keeps
        // their kind and size.
        let failed = reconcile_gpus(&mut known, Vec::new(), &hardware, false);
        assert_eq!(failed.len(), 2);
        assert_eq!(failed[1].device_key, "luid:b");
        assert_eq!(failed[1].local_used_bytes, None);
        assert_eq!(failed[1].utilization_percent, None);
        assert_eq!(failed[1].local_memory_kind, LocalMemoryKind::Dedicated);
        assert_eq!(failed[1].local_total_bytes, Some(16 << 30));

        // Reordered or partial reports keep first-seen order; new devices append.
        let partial = reconcile_gpus(
            &mut known,
            vec![keyed_gpu("luid:c", 1, 5.0), keyed_gpu("luid:b", 9, 90.0)],
            &hardware,
            false,
        );
        let keys: Vec<_> = partial.iter().map(|gpu| gpu.device_key.as_str()).collect();
        assert_eq!(keys, ["luid:a", "luid:b", "luid:c"]);
        assert_eq!(partial[0].local_used_bytes, None);
        assert_eq!(partial[1].local_used_bytes, Some(9 << 30));
        assert_eq!(partial[2].index, 2);
    }

    #[test]
    fn platform_nvidia_rows_stand_in_only_until_nvidia_smi_reports() {
        let mut dxgi_nvidia = GpuTelemetry::new("luid:n", 0, "NVIDIA GeForce", "nvidia");
        dxgi_nvidia.local_total_bytes = Some(8 << 30);
        let dxgi_amd = GpuTelemetry::new("luid:a", 1, "Synthetic iGPU", "amd");
        let smi = parse_nvidia_smi_csv(
            "0, NVIDIA GeForce, 1024, 8192, 10, 50, 30, 100, 00000000:01:00.0\n",
        );

        // nvidia-smi missing or empty from the start: DXGI rows survive.
        let fallback = merge_gpu_telemetry(
            Vec::new(),
            vec![dxgi_nvidia.clone(), dxgi_amd.clone()],
            false,
        );
        let keys: Vec<_> = fallback.iter().map(|gpu| gpu.device_key.as_str()).collect();
        assert_eq!(keys, ["luid:n", "luid:a"]);

        // nvidia-smi rows replace the platform's NVIDIA row.
        let merged = merge_gpu_telemetry(smi, vec![dxgi_nvidia.clone(), dxgi_amd.clone()], true);
        let keys: Vec<_> = merged.iter().map(|gpu| gpu.device_key.as_str()).collect();
        assert_eq!(keys, ["pci:0000:01:00.0", "luid:a"]);
        assert_eq!(merged[1].index, 1);
        let hardware = profile(Vec::new());
        let mut known = fallback;
        let recovered = reconcile_gpus(&mut known, merged, &hardware, true);
        let keys: Vec<_> = recovered
            .iter()
            .map(|gpu| gpu.device_key.as_str())
            .collect();
        assert_eq!(keys, ["luid:a", "pci:0000:01:00.0"]);
        assert_eq!(recovered[1].local_used_bytes, Some(1 << 30));

        // A later failed query does not bring the same card back as a second device.
        let after_failure = merge_gpu_telemetry(Vec::new(), vec![dxgi_nvidia, dxgi_amd], true);
        let after_failure = reconcile_gpus(&mut known, after_failure, &hardware, false);
        assert_eq!(after_failure.len(), 2);
        assert_eq!(after_failure[1].device_key, "pci:0000:01:00.0");
        assert_eq!(after_failure[1].local_total_bytes, Some(8 << 30));
        assert_eq!(after_failure[1].local_used_bytes, None);
    }

    #[test]
    fn linux_drm_and_nvidia_smi_keep_the_same_device_when_their_pci_domains_differ_in_width() {
        let drm_key = pci_device_key("0000:01:00.0").unwrap();
        let mut known = vec![
            GpuTelemetry::new(&drm_key, 0, "Synthetic GeForce", "nvidia"),
            keyed_gpu("pci:0000:02:00.0", 4, 15.0),
        ];
        let live = parse_nvidia_smi_csv(
            "0, Synthetic GeForce, 1024, 8192, 10, 50, 30, 100, 00000000:01:00.0\n",
        );
        let gpus = reconcile_gpus(&mut known, live, &profile(Vec::new()), true);
        assert_eq!(gpus.len(), 2);
        assert_eq!(gpus[0].device_key, drm_key);
        assert_eq!(gpus[0].local_used_bytes, Some(1 << 30));
        assert_eq!(gpus[1].device_key, "pci:0000:02:00.0");
    }

    #[test]
    fn computes_windows_cpu_usage_excluding_idle_from_kernel() {
        // idle +100, kernel +300 (of which 100 is idle => 200 kernel busy), user +200
        // => busy = 400, total = 500 => 80%
        let pct = compute_windows_cpu_percent((1000, 2000, 3000), (1100, 2300, 3200));
        assert_eq!(pct, Some(80.0));
        assert_eq!(
            compute_windows_cpu_percent((10, 20, 30), (10, 20, 30)),
            None
        );
    }

    #[test]
    fn parses_linux_cpu_and_meminfo() {
        let mem = "MemTotal:       16384000 kB\nMemFree:         2000000 kB\nMemAvailable:    6384000 kB\n";
        let (used, total) = parse_linux_meminfo_usage(mem);
        assert_eq!(total, Some(16384000 * 1024));
        assert_eq!(used, Some(10000000 * 1024));

        let stat1 = "cpu  100 0 50 850 0 0 0 0 0 0\n";
        let stat2 = "cpu  200 0 100 1700 0 0 0 0 0 0\n";
        let c1 = parse_linux_cpu_stat(stat1).unwrap();
        let c2 = parse_linux_cpu_stat(stat2).unwrap();
        assert_eq!(c1, (850, 1000, 0));
        assert_eq!(c2, (1700, 2000, 0));
    }

    #[test]
    fn system_sampler_throttles_repeat_samples() {
        let sampler = SystemSampler::new();
        let first = sampler.sample();
        let second = sampler.sample();
        assert_eq!(first.history.len(), 1);
        assert_eq!(second.history.len(), 1);
        assert_eq!(first.history[0].seq, 1);
        assert!(second.status.ram_total_bytes.is_some());

        // A stream client already holding point 1 receives no duplicate.
        let (_, full) = sampler.sample_since(None);
        assert!(full.reset);
        assert_eq!(full.points.len(), 1);
        let (status, delta) = sampler.sample_since(Some(StreamCursor {
            epoch: full.epoch,
            seq: full.last_seq,
        }));
        assert!(!delta.reset);
        assert!(delta.points.is_empty());
        assert_eq!(status, second.status);
    }

    fn synthetic_gpu(index: usize, used_gib: u64, util: f64) -> GpuTelemetry {
        let mut gpu = keyed_gpu(&format!("luid:{index}"), used_gib, util);
        gpu.index = index;
        gpu.temperature_c = Some(50.0 + index as f64);
        gpu.power_watts = Some(100.0);
        gpu
    }

    #[test]
    fn resource_points_record_every_gpu_by_device_without_summing_memory() {
        let single = build_resource_point(1, Some(10.0), None, None, &[synthetic_gpu(0, 4, 50.0)]);
        assert_eq!(single.gpus.len(), 1);
        assert_eq!(single.gpus[0].device_key, "luid:0");
        assert_eq!(single.gpus[0].local_used_bytes, Some(4 << 30));
        let json = serde_json::to_value(&single).unwrap();
        assert!(json.get("vramUsedBytes").is_none());
        assert_eq!(json["gpus"][0]["deviceKey"], "luid:0");

        let multi = build_resource_point(
            2,
            None,
            None,
            None,
            &[synthetic_gpu(0, 4, 50.0), synthetic_gpu(1, 8, 10.0)],
        );
        assert_eq!(multi.gpu_utilization_percent, Some(30.0));
        assert_eq!(multi.gpu_temperature_c, Some(51.0));
        assert_eq!(multi.gpus.len(), 2);
        assert_eq!(multi.gpus[1].device_key, "luid:1");
        assert_eq!(multi.gpus[1].local_used_bytes, Some(8 << 30));
        assert_eq!(multi.gpus[1].utilization_percent, Some(10.0));

        let none = build_resource_point(3, None, None, None, &[]);
        assert!(serde_json::to_value(&none).unwrap().get("gpus").is_none());
    }

    #[test]
    fn gpu_telemetry_serializes_memory_kind_and_keeps_measured_zero() {
        let mut gpu = GpuTelemetry::new("luid:0", 0, "Synthetic iGPU", "intel");
        gpu.local_memory_kind = LocalMemoryKind::None;
        gpu.shared_used_bytes = Some(0);
        let json = serde_json::to_value(&gpu).unwrap();
        assert_eq!(json["localMemoryKind"], "none");
        assert_eq!(json["sharedUsedBytes"], 0);
        assert!(json["sharedLimitBytes"].is_null());
    }

    #[test]
    fn averages_linux_cpufreq_khz_ignoring_zeros() {
        assert_eq!(average_linux_cpufreq_khz(&[]), None);
        assert_eq!(average_linux_cpufreq_khz(&[0, 0]), None);
        assert_eq!(
            average_linux_cpufreq_khz(&[0, 3_200_000, 4_800_000]),
            Some(4000)
        );
    }
}
