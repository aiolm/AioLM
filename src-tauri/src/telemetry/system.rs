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

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuTelemetry {
    pub index: usize,
    pub name: String,
    pub vendor: String,
    pub vram_used_bytes: Option<u64>,
    pub vram_total_bytes: Option<u64>,
    pub utilization_percent: Option<f64>,
    pub temperature_c: Option<f64>,
    pub power_watts: Option<f64>,
    pub power_limit_watts: Option<f64>,
}

/// One GPU's share of a [`ResourcePoint`], recorded only on multi-GPU hosts so
/// the Dashboard can chart the GPU the user selects.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuHistoryPoint {
    pub index: usize,
    pub vram_used_bytes: Option<u64>,
    pub vram_total_bytes: Option<u64>,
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
    pub vram_used_bytes: Option<u64>,
    pub vram_total_bytes: Option<u64>,
    pub gpu_utilization_percent: Option<f64>,
    pub gpu_temperature_c: Option<f64>,
    pub gpu_power_watts: Option<f64>,
    /// Per-GPU values; empty (and omitted) when fewer than two GPUs report.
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
    linux_drm_energy: Mutex<super::unix_gpu::DrmEnergyCache>,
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
            linux_drm_energy: Mutex::new(super::unix_gpu::DrmEnergyCache::new()),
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
        let (gpus, probes_after) = sample_gpus(
            &hardware,
            probes,
            #[cfg(windows)]
            &self.windows_gpu,
            #[cfg(target_os = "linux")]
            &self.linux_drm_energy,
            #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
            apple_silicon_sample,
        );

        let mut point = build_resource_point(
            now_epoch_ms(),
            cpu_percent,
            ram_used_bytes,
            ram_total_bytes,
            &gpus,
        );

        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(times) = next_cpu_times {
            guard.last_cpu_times = Some(times);
        }
        guard.probes.nvidia_smi_missing |= probes_after.nvidia_smi_missing;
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

fn build_resource_point(
    timestamp_ms: u64,
    cpu_percent: Option<f64>,
    ram_used_bytes: Option<u64>,
    ram_total_bytes: Option<u64>,
    gpus: &[GpuTelemetry],
) -> ResourcePoint {
    let mut vram_used_sum = 0_u64;
    let mut has_vram_used = false;
    let mut vram_total_sum = 0_u64;
    let mut has_vram_total = false;
    let mut util_sum = 0.0_f64;
    let mut util_count = 0_usize;
    let mut max_temp: Option<f64> = None;
    let mut power_sum = 0.0_f64;
    let mut has_power = false;

    for gpu in gpus {
        if let Some(used) = gpu.vram_used_bytes {
            vram_used_sum = vram_used_sum.saturating_add(used);
            has_vram_used = true;
        }
        if let Some(total) = gpu.vram_total_bytes {
            vram_total_sum = vram_total_sum.saturating_add(total);
            has_vram_total = true;
        }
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

    let per_gpu = if gpus.len() > 1 {
        gpus.iter()
            .map(|gpu| GpuHistoryPoint {
                index: gpu.index,
                vram_used_bytes: gpu.vram_used_bytes,
                vram_total_bytes: gpu.vram_total_bytes,
                utilization_percent: gpu.utilization_percent,
            })
            .collect()
    } else {
        Vec::new()
    };

    ResourcePoint {
        // Assigned when the point is committed to the sampler history.
        seq: 0,
        timestamp_ms,
        cpu_percent,
        ram_used_bytes,
        ram_total_bytes,
        vram_used_bytes: has_vram_used.then_some(vram_used_sum),
        vram_total_bytes: has_vram_total.then_some(vram_total_sum),
        gpu_utilization_percent: (util_count > 0).then(|| util_sum / (util_count as f64)),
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
    (None, crate::hardware_memory::system_memory_bytes())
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
        gpus.push(GpuTelemetry {
            index,
            name: parts[1].trim().to_owned(),
            vendor: "nvidia".to_owned(),
            vram_used_bytes: parse_mib_bytes(parts[2]),
            vram_total_bytes: parse_mib_bytes(parts[3]),
            utilization_percent: parse_optional_f64(parts[4]),
            temperature_c: parse_optional_f64(parts[5]),
            power_watts: parse_optional_f64(parts[6]),
            power_limit_watts: parse_optional_f64(parts[7]),
        });
    }
    gpus
}

fn query_nvidia_smi() -> (Vec<GpuTelemetry>, bool) {
    let mut command = crate::procutil::std_command("nvidia-smi");
    command.args([
        "--query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw,power.limit",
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

fn static_gpu_fallback(hardware: &crate::hardware::DeviceProfile) -> Vec<GpuTelemetry> {
    hardware
        .gpus
        .iter()
        .enumerate()
        .map(|(index, gpu)| GpuTelemetry {
            index,
            name: gpu.name.clone(),
            vendor: gpu.vendor.as_str().to_owned(),
            vram_used_bytes: None,
            vram_total_bytes: gpu.vram_mb.and_then(|mb| mb.checked_mul(1024 * 1024)),
            utilization_percent: None,
            temperature_c: None,
            power_watts: None,
            power_limit_watts: None,
        })
        .collect()
}

fn sample_gpus(
    hardware: &crate::hardware::DeviceProfile,
    mut probes: GpuProbeFlags,
    #[cfg(windows)] windows_gpu: &Mutex<Option<Option<super::windows_gpu::WindowsGpuMonitor>>>,
    #[cfg(target_os = "linux")] linux_drm_energy: &Mutex<super::unix_gpu::DrmEnergyCache>,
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
        nvidia = rows;
    }
    let live = platform_gpus(
        hardware,
        nvidia,
        &mut probes,
        #[cfg(windows)]
        windows_gpu,
        #[cfg(target_os = "linux")]
        linux_drm_energy,
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        apple_silicon,
    );
    if live.is_empty() {
        (static_gpu_fallback(hardware), probes)
    } else {
        (live, probes)
    }
}

/// Windows: DXGI adapters with PDH engine/memory counters, merged after the
/// richer nvidia-smi rows.
#[cfg(windows)]
fn platform_gpus(
    hardware: &crate::hardware::DeviceProfile,
    nvidia: Vec<GpuTelemetry>,
    _probes: &mut GpuProbeFlags,
    windows_gpu: &Mutex<Option<Option<super::windows_gpu::WindowsGpuMonitor>>>,
) -> Vec<GpuTelemetry> {
    let needs_windows_gpus = nvidia.is_empty() || hardware.gpus.len() > nvidia.len();
    if !needs_windows_gpus {
        return nvidia;
    }
    let mut guard = windows_gpu.lock().unwrap_or_else(|e| e.into_inner());
    let monitor = guard.get_or_insert_with(super::windows_gpu::WindowsGpuMonitor::new);
    match monitor.as_mut() {
        Some(monitor) => merge_gpu_telemetry(nvidia, monitor.sample()),
        None => nvidia,
    }
}

/// Combine nvidia-smi rows with a platform source (Windows DXGI/PDH, Linux DRM).
/// NVIDIA cards keep their nvidia-smi rows, which carry temperature and power;
/// the platform source adds every other vendor's card. Indexes are renumbered.
#[cfg(any(windows, target_os = "linux", test))]
pub(crate) fn merge_gpu_telemetry(
    mut primary: Vec<GpuTelemetry>,
    fallback: Vec<GpuTelemetry>,
) -> Vec<GpuTelemetry> {
    if primary.is_empty() {
        let mut out = fallback;
        for (index, gpu) in out.iter_mut().enumerate() {
            gpu.index = index;
        }
        return out;
    }
    for gpu in fallback {
        if gpu.vendor != "nvidia" {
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
    _probes: &mut GpuProbeFlags,
    linux_drm_energy: &Mutex<super::unix_gpu::DrmEnergyCache>,
) -> Vec<GpuTelemetry> {
    let mut cache = linux_drm_energy.lock().unwrap_or_else(|e| e.into_inner());
    let drm = super::unix_gpu::read_drm_cards_with_energy(
        std::path::Path::new("/sys/class/drm"),
        &hardware.gpus,
        &mut cache,
        Instant::now(),
    );
    merge_gpu_telemetry(nvidia, drm)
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
        super::unix_gpu::accelerators_to_telemetry(accelerators, &hardware.gpus)
    };

    for gpu in &mut gpus {
        if gpu.vendor == "apple" {
            if gpu.vram_total_bytes.is_none() {
                gpu.vram_total_bytes =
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
        let csv = "0, NVIDIA GeForce RTX 4090, 4096, 24564, 72, 63, 215.50, 450.00\n\
                   1, NVIDIA Integrated, [N/A], 4096, 5, [Not Supported], N/A, N/A\n";
        let gpus = parse_nvidia_smi_csv(csv);
        assert_eq!(gpus.len(), 2);
        assert_eq!(gpus[0].index, 0);
        assert_eq!(gpus[0].name, "NVIDIA GeForce RTX 4090");
        assert_eq!(gpus[0].vram_used_bytes, Some(4096 * 1024 * 1024));
        assert_eq!(gpus[0].vram_total_bytes, Some(24564 * 1024 * 1024));
        assert_eq!(gpus[0].utilization_percent, Some(72.0));
        assert_eq!(gpus[0].temperature_c, Some(63.0));
        assert_eq!(gpus[0].power_watts, Some(215.5));
        assert_eq!(gpus[0].power_limit_watts, Some(450.0));

        assert_eq!(gpus[1].vram_used_bytes, None);
        assert_eq!(gpus[1].temperature_c, None);
        assert_eq!(gpus[1].power_watts, None);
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
        GpuTelemetry {
            index,
            name: format!("Synthetic GPU {index}"),
            vendor: "amd".into(),
            vram_used_bytes: Some(used_gib << 30),
            vram_total_bytes: Some(16 << 30),
            utilization_percent: Some(util),
            temperature_c: Some(50.0 + index as f64),
            power_watts: Some(100.0),
            power_limit_watts: None,
        }
    }

    #[test]
    fn resource_points_keep_per_gpu_values_only_on_multi_gpu_hosts() {
        let single = build_resource_point(1, Some(10.0), None, None, &[synthetic_gpu(0, 4, 50.0)]);
        assert!(single.gpus.is_empty());
        assert_eq!(single.vram_used_bytes, Some(4 << 30));
        let json = serde_json::to_value(&single).unwrap();
        assert!(json.get("gpus").is_none());

        let multi = build_resource_point(
            2,
            None,
            None,
            None,
            &[synthetic_gpu(0, 4, 50.0), synthetic_gpu(1, 8, 10.0)],
        );
        assert_eq!(multi.vram_used_bytes, Some(12 << 30));
        assert_eq!(multi.vram_total_bytes, Some(32 << 30));
        assert_eq!(multi.gpu_utilization_percent, Some(30.0));
        assert_eq!(multi.gpu_temperature_c, Some(51.0));
        assert_eq!(multi.gpus.len(), 2);
        assert_eq!(multi.gpus[1].index, 1);
        assert_eq!(multi.gpus[1].vram_used_bytes, Some(8 << 30));
        assert_eq!(multi.gpus[1].utilization_percent, Some(10.0));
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
