//! Live host CPU/RAM and GPU telemetry sampler with bounded history and
//! safe OS/hardware fallbacks (returning `None` instead of fabricated values).
use super::logs::now_epoch_ms;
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

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourcePoint {
    pub timestamp_ms: u64,
    pub cpu_percent: Option<f64>,
    pub ram_used_bytes: Option<u64>,
    pub ram_total_bytes: Option<u64>,
    pub vram_used_bytes: Option<u64>,
    pub vram_total_bytes: Option<u64>,
    pub gpu_utilization_percent: Option<f64>,
    pub gpu_temperature_c: Option<f64>,
    pub gpu_power_watts: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemTelemetry {
    pub cpu_percent: Option<f64>,
    pub cpu_name: String,
    pub logical_cores: u32,
    pub ram_used_bytes: Option<u64>,
    pub ram_total_bytes: Option<u64>,
    pub ram_percent: Option<f64>,
    pub gpus: Vec<GpuTelemetry>,
    pub history: Vec<ResourcePoint>,
}

#[derive(Clone, Debug)]
struct CachedSample {
    cpu_percent: Option<f64>,
    ram_used_bytes: Option<u64>,
    ram_total_bytes: Option<u64>,
    ram_percent: Option<f64>,
    gpus: Vec<GpuTelemetry>,
    sampled_at: Instant,
}

struct SamplerState {
    hardware: crate::hardware::DeviceProfile,
    last_cpu_times: Option<(u64, u64, u64)>,
    nvidia_smi_missing: bool,
    history: VecDeque<ResourcePoint>,
    last_sample: Option<CachedSample>,
}

impl SamplerState {
    fn new() -> Self {
        Self {
            hardware: crate::hardware::detect(),
            last_cpu_times: None,
            nvidia_smi_missing: false,
            history: VecDeque::with_capacity(MAX_RESOURCE_HISTORY),
            last_sample: None,
        }
    }
}

pub struct SystemSampler {
    state: Mutex<SamplerState>,
    #[cfg(windows)]
    windows_gpu: Mutex<Option<Option<super::windows_gpu::WindowsGpuMonitor>>>,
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
        }
    }

    pub fn sample(&self) -> SystemTelemetry {
        let now = Instant::now();
        {
            let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(cached) = guard
                .last_sample
                .as_ref()
                .filter(|sample| now.saturating_duration_since(sample.sampled_at) < MIN_SAMPLE_INTERVAL)
            {
                return SystemTelemetry {
                    cpu_percent: cached.cpu_percent,
                    cpu_name: guard.hardware.cpu.name.clone(),
                    logical_cores: guard.hardware.cpu.logical_cores,
                    ram_used_bytes: cached.ram_used_bytes,
                    ram_total_bytes: cached.ram_total_bytes,
                    ram_percent: cached.ram_percent,
                    gpus: cached.gpus.clone(),
                    history: guard.history.iter().cloned().collect(),
                };
            }
        }

        let (prev_cpu_times, hardware, try_nvidia_smi) = {
            let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            (
                guard.last_cpu_times,
                guard.hardware.clone(),
                !guard.nvidia_smi_missing,
            )
        };

        let (cpu_percent, next_cpu_times) = sample_cpu_percent(prev_cpu_times);
        let (ram_used_bytes, ram_total_bytes) = sample_ram_usage();
        let ram_percent = match (ram_used_bytes, ram_total_bytes) {
            (Some(used), Some(total)) if total > 0 => Some((used as f64) / (total as f64) * 100.0),
            _ => None,
        };
        let (gpus, nvidia_missing) = sample_gpus(
            &hardware,
            try_nvidia_smi,
            #[cfg(windows)]
            &self.windows_gpu,
        );

        let point = build_resource_point(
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
        if nvidia_missing {
            guard.nvidia_smi_missing = true;
        }
        guard.history.push_back(point);
        while guard.history.len() > MAX_RESOURCE_HISTORY {
            guard.history.pop_front();
        }
        guard.last_sample = Some(CachedSample {
            cpu_percent,
            ram_used_bytes,
            ram_total_bytes,
            ram_percent,
            gpus: gpus.clone(),
            sampled_at: Instant::now(),
        });

        SystemTelemetry {
            cpu_percent,
            cpu_name: guard.hardware.cpu.name.clone(),
            logical_cores: guard.hardware.cpu.logical_cores,
            ram_used_bytes,
            ram_total_bytes,
            ram_percent,
            gpus,
            history: guard.history.iter().cloned().collect(),
        }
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

    ResourcePoint {
        timestamp_ms,
        cpu_percent,
        ram_used_bytes,
        ram_total_bytes,
        vram_used_bytes: has_vram_used.then_some(vram_used_sum),
        vram_total_bytes: has_vram_total.then_some(vram_total_sum),
        gpu_utilization_percent: (util_count > 0).then(|| util_sum / (util_count as f64)),
        gpu_temperature_c: max_temp,
        gpu_power_watts: has_power.then_some(power_sum),
    }
}

#[cfg(any(windows, test))]
fn compute_windows_cpu_percent(
    prev: (u64, u64, u64),
    curr: (u64, u64, u64),
) -> Option<f64> {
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

    let filetime_u64 = |ft: FILETIME| ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64);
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

#[cfg(not(any(windows, target_os = "linux")))]
fn sample_cpu_percent(_prev: Option<(u64, u64, u64)>) -> (Option<f64>, Option<(u64, u64, u64)>) {
    (None, None)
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
        let kib = line[prefix.len()..].split_whitespace().next()?.parse::<u64>().ok()?;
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

#[cfg(not(any(windows, target_os = "linux")))]
fn sample_ram_usage() -> (Option<u64>, Option<u64>) {
    (None, crate::performance_memory::system_memory_bytes())
}

fn parse_optional_f64(raw: &str) -> Option<f64> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('[')
        || trimmed.eq_ignore_ascii_case("n/a")
    {
        return None;
    }
    trimmed.parse::<f64>().ok().filter(|v| v.is_finite() && *v >= 0.0)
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
    match crate::procutil::capture_stdout_cancellable(&mut command, GPU_QUERY_TIMEOUT, 64 * 1024, None) {
        Ok(output) if output.status.success() => {
            let stdout = String::from_utf8_lossy(&output.stdout);
            (parse_nvidia_smi_csv(&stdout), false)
        }
        Ok(_) => (Vec::new(), false),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (Vec::new(), true),
        Err(_) => (Vec::new(), false),
    }
}

#[cfg(target_os = "linux")]
fn query_linux_drm_sysfs() -> Vec<GpuTelemetry> {
    let Ok(entries) = std::fs::read_dir("/sys/class/drm") else {
        return Vec::new();
    };
    let mut cards: Vec<(usize, std::path::PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let s = name.to_str()?;
            let suffix = s.strip_prefix("card")?;
            let index = suffix.parse::<usize>().ok()?;
            Some((index, entry.path().join("device")))
        })
        .collect();
    cards.sort_by_key(|(index, _)| *index);

    let mut out = Vec::new();
    for (index, dev) in cards {
        let vendor_id = std::fs::read_to_string(dev.join("vendor"))
            .ok()
            .and_then(|v| u16::from_str_radix(v.trim().trim_start_matches("0x"), 16).ok())
            .map(crate::hardware::GpuVendor::from_pci)
            .unwrap_or(crate::hardware::GpuVendor::Unknown);
        let vram_used_bytes = std::fs::read_to_string(dev.join("mem_info_vram_used"))
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok());
        let vram_total_bytes = std::fs::read_to_string(dev.join("mem_info_vram_total"))
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok());
        let utilization_percent = std::fs::read_to_string(dev.join("gpu_busy_percent"))
            .ok()
            .and_then(|s| s.trim().parse::<f64>().ok());

        let mut temperature_c = None;
        let mut power_watts = None;
        if let Ok(hwmons) = std::fs::read_dir(dev.join("hwmon")) {
            for hw in hwmons.flatten() {
                let p = hw.path();
                if temperature_c.is_none() {
                    temperature_c = std::fs::read_to_string(p.join("temp1_input"))
                        .ok()
                        .and_then(|s| s.trim().parse::<f64>().ok())
                        .map(|milli| milli / 1000.0);
                }
                if power_watts.is_none() {
                    power_watts = std::fs::read_to_string(p.join("power1_average"))
                        .ok()
                        .and_then(|s| s.trim().parse::<f64>().ok())
                        .map(|micro| micro / 1_000_000.0);
                }
            }
        }

        if vram_used_bytes.is_some()
            || vram_total_bytes.is_some()
            || utilization_percent.is_some()
            || temperature_c.is_some()
            || power_watts.is_some()
        {
            out.push(GpuTelemetry {
                index,
                name: format!("GPU {index}"),
                vendor: vendor_id.as_str().to_owned(),
                vram_used_bytes,
                vram_total_bytes,
                utilization_percent,
                temperature_c,
                power_watts,
                power_limit_watts: None,
            });
        }
    }
    out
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
    try_nvidia_smi: bool,
    #[cfg(windows)] windows_gpu: &Mutex<Option<Option<super::windows_gpu::WindowsGpuMonitor>>>,
) -> (Vec<GpuTelemetry>, bool) {
    let has_nvidia = hardware
        .gpus
        .iter()
        .any(|gpu| gpu.vendor == crate::hardware::GpuVendor::Nvidia);
    let mut nvidia_missing = false;
    let mut nvidia = Vec::new();
    if try_nvidia_smi && (has_nvidia || hardware.gpus.is_empty()) {
        let (rows, missing) = query_nvidia_smi();
        nvidia_missing = missing;
        nvidia = rows;
    }
    #[cfg(windows)]
    {
        let needs_windows_gpus = nvidia.is_empty() || hardware.gpus.len() > nvidia.len();
        if needs_windows_gpus {
            let mut guard = windows_gpu.lock().unwrap_or_else(|e| e.into_inner());
            let monitor = guard.get_or_insert_with(super::windows_gpu::WindowsGpuMonitor::new);
            if let Some(monitor) = monitor.as_mut() {
                let win_gpus = monitor.sample();
                let merged = super::windows_gpu::merge_gpu_telemetry(nvidia, win_gpus);
                if !merged.is_empty() {
                    return (merged, nvidia_missing);
                }
                return (static_gpu_fallback(hardware), nvidia_missing);
            }
        }
        if !nvidia.is_empty() {
            return (nvidia, nvidia_missing);
        }
    }
    #[cfg(not(windows))]
    {
        if !nvidia.is_empty() {
            return (nvidia, nvidia_missing);
        }
    }
    #[cfg(target_os = "linux")]
    {
        let drm = query_linux_drm_sysfs();
        if !drm.is_empty() {
            return (drm, nvidia_missing);
        }
    }
    (static_gpu_fallback(hardware), nvidia_missing)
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
        assert_eq!(compute_windows_cpu_percent((10, 20, 30), (10, 20, 30)), None);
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
        assert!(second.ram_total_bytes.is_some());
    }
}
