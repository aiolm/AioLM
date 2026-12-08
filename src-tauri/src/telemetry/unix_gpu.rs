//! Live GPU sensors for Linux (DRM sysfs) and macOS (IOAccelerator
//! performance statistics via `ioreg`).
//!
//! Only values the OS actually reports are returned; anything a driver does
//! not expose stays `None` instead of being estimated. Device names and
//! dedicated VRAM sizes come from the hardware profile when sysfs or IOKit
//! does not report them.
#![cfg_attr(not(any(target_os = "linux", target_os = "macos")), allow(dead_code))]

use crate::hardware::GpuDevice;

fn profile_vram_bytes(gpu: &GpuDevice) -> Option<u64> {
    gpu.vram_mb.and_then(|mb| mb.checked_mul(1024 * 1024))
}

/// Pick the first profile GPU not yet matched by an earlier sensor entry that
/// satisfies `matches`.
fn claim_profile_gpu<'a>(
    profile: &'a [GpuDevice],
    used: &mut [bool],
    matches: impl Fn(&GpuDevice) -> bool,
) -> Option<&'a GpuDevice> {
    let position = profile
        .iter()
        .enumerate()
        .position(|(index, gpu)| !used[index] && matches(gpu))?;
    used[position] = true;
    Some(&profile[position])
}

// ---------------------------------------------------------------------------
// Linux: /sys/class/drm/cardN/device
// ---------------------------------------------------------------------------

#[cfg(any(target_os = "linux", test))]
pub(crate) type DrmEnergyCache = std::collections::HashMap<usize, (u64, std::time::Instant)>;

#[cfg(any(target_os = "linux", test))]
mod linux {
    use super::*;
    use crate::hardware::GpuVendor;
    use crate::telemetry::system::GpuTelemetry;
    use std::path::Path;
    use std::time::Instant;

    fn read_trimmed(path: &Path) -> Option<String> {
        std::fs::read_to_string(path)
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
    }

    fn read_number(path: &Path) -> Option<f64> {
        read_trimmed(path)?
            .parse::<f64>()
            .ok()
            .filter(|value| value.is_finite() && *value >= 0.0)
    }

    fn read_bytes(path: &Path) -> Option<u64> {
        read_trimmed(path)?.parse::<u64>().ok()
    }

    #[derive(Default)]
    struct HwmonReadings {
        temperature_c: Option<f64>,
        power_watts: Option<f64>,
        power_limit_watts: Option<f64>,
        energy_uj: Option<u64>,
    }

    /// amdgpu exposes `power1_average` on older kernels and `power1_input` on
    /// newer ones (both microwatts); `power1_cap` is the board power limit;
    /// Intel `xe`/`i915` expose cumulative microjoules via `energy1_input`.
    fn read_hwmon(device: &Path) -> HwmonReadings {
        let mut readings = HwmonReadings::default();
        let Ok(entries) = std::fs::read_dir(device.join("hwmon")) else {
            return readings;
        };
        let mut dirs: Vec<_> = entries.flatten().map(|entry| entry.path()).collect();
        dirs.sort();
        for dir in dirs {
            if readings.temperature_c.is_none() {
                readings.temperature_c =
                    read_number(&dir.join("temp1_input")).map(|milli| milli / 1000.0);
            }
            if readings.power_watts.is_none() {
                readings.power_watts = read_number(&dir.join("power1_average"))
                    .or_else(|| read_number(&dir.join("power1_input")))
                    .map(|micro| micro / 1_000_000.0);
            }
            if readings.power_limit_watts.is_none() {
                readings.power_limit_watts = read_number(&dir.join("power1_cap"))
                    .filter(|micro| *micro > 0.0)
                    .map(|micro| micro / 1_000_000.0);
            }
            if readings.energy_uj.is_none() {
                readings.energy_uj = read_bytes(&dir.join("energy1_input"));
            }
        }
        readings
    }

    /// Read every PCI GPU under a DRM class directory (normally
    /// `/sys/class/drm`), in card order. Connector entries (`card0-DP-1`),
    /// render nodes and platform framebuffers without a PCI vendor are
    /// skipped. Cards whose driver reports no live sensors (for example
    /// i915) are still listed so the Dashboard can offer them, with `None`
    /// readings.
    #[cfg(test)]
    pub(crate) fn read_drm_cards(drm_root: &Path, profile: &[GpuDevice]) -> Vec<GpuTelemetry> {
        let mut cache = DrmEnergyCache::new();
        read_drm_cards_with_energy(drm_root, profile, &mut cache, Instant::now())
    }

    pub(crate) fn read_drm_cards_with_energy(
        drm_root: &Path,
        profile: &[GpuDevice],
        energy_cache: &mut DrmEnergyCache,
        now: Instant,
    ) -> Vec<GpuTelemetry> {
        let Ok(entries) = std::fs::read_dir(drm_root) else {
            return Vec::new();
        };
        let mut cards: Vec<(usize, std::path::PathBuf)> = entries
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name();
                let index = name.to_str()?.strip_prefix("card")?.parse::<usize>().ok()?;
                Some((index, entry.path().join("device")))
            })
            .collect();
        cards.sort_by_key(|(index, _)| *index);

        let mut used = vec![false; profile.len()];
        let mut out = Vec::new();
        for (card_index, device) in cards {
            let Some(vendor_raw) = read_trimmed(&device.join("vendor")) else {
                continue;
            };
            let vendor_id =
                u16::from_str_radix(vendor_raw.trim_start_matches("0x"), 16).unwrap_or(0);
            let vendor = GpuVendor::from_pci(vendor_id);
            let device_hex = read_trimmed(&device.join("device"))
                .unwrap_or_default()
                .trim_start_matches("0x")
                .to_ascii_lowercase();
            let pci_id = format!("{vendor_id:04x}:{device_hex}");
            // The hardware profile keys Linux GPUs by PCI bus address (the
            // `device` symlink target), falling back to the chipset id.
            let bus_address = std::fs::read_link(&device).ok().and_then(|target| {
                target
                    .file_name()
                    .map(|value| value.to_string_lossy().into_owned())
            });
            let matched = bus_address
                .as_deref()
                .and_then(|address| {
                    claim_profile_gpu(profile, &mut used, |gpu| gpu.stable_id == address)
                })
                .or_else(|| {
                    claim_profile_gpu(profile, &mut used, |gpu| {
                        gpu.pci_id.as_deref() == Some(pci_id.as_str())
                    })
                });

            let hwmon = read_hwmon(&device);
            let power_watts = if hwmon.power_watts.is_some() {
                hwmon.power_watts
            } else if let Some(uj) = hwmon.energy_uj {
                if let Some((prev_uj, prev_at)) = energy_cache.insert(card_index, (uj, now)) {
                    let elapsed = now.saturating_duration_since(prev_at).as_secs_f64();
                    uj.checked_sub(prev_uj)
                        .filter(|_| elapsed > 0.0)
                        .map(|d_uj| (d_uj as f64) / 1_000_000.0 / elapsed)
                        .filter(|&w| w.is_finite() && (0.0..=5_000.0).contains(&w))
                } else {
                    None
                }
            } else {
                None
            };

            let name = matched
                .map(|gpu| gpu.name.clone())
                .or_else(|| read_trimmed(&device.join("product_name")))
                .unwrap_or_else(|| format!("GPU {card_index}"));
            out.push(GpuTelemetry {
                index: card_index,
                name,
                vendor: vendor.as_str().to_owned(),
                vram_used_bytes: read_bytes(&device.join("mem_info_vram_used")),
                vram_total_bytes: read_bytes(&device.join("mem_info_vram_total"))
                    .or_else(|| matched.and_then(profile_vram_bytes)),
                utilization_percent: read_number(&device.join("gpu_busy_percent"))
                    .map(|pct| pct.min(100.0)),
                temperature_c: hwmon.temperature_c,
                power_watts,
                power_limit_watts: hwmon.power_limit_watts,
            });
        }
        out
    }
}

#[cfg(target_os = "linux")]
pub(crate) use linux::read_drm_cards_with_energy;

// ---------------------------------------------------------------------------
// macOS: `ioreg -r -d 1 -w 0 -c IOAccelerator`
// ---------------------------------------------------------------------------

#[cfg(any(target_os = "macos", test))]
mod macos {
    use super::*;
    use crate::hardware::GpuVendor;
    use crate::telemetry::system::GpuTelemetry;

    /// One IOAccelerator entry's identity and `PerformanceStatistics`.
    #[derive(Clone, Debug, Default, PartialEq)]
    pub(crate) struct AcceleratorStats {
        pub class_name: String,
        pub model: Option<String>,
        pub utilization_percent: Option<f64>,
        /// Dedicated VRAM in use (discrete AMD GPUs on Intel Macs).
        pub vram_used_bytes: Option<u64>,
        pub vram_free_bytes: Option<u64>,
        /// System memory the GPU driver currently holds (Apple silicon unified
        /// memory and Intel integrated graphics).
        pub in_use_system_memory: Option<u64>,
        pub temperature_c: Option<f64>,
    }

    impl AcceleratorStats {
        fn vendor(&self) -> GpuVendor {
            let class = self.class_name.to_ascii_lowercase();
            let model = self
                .model
                .as_deref()
                .unwrap_or_default()
                .to_ascii_lowercase();
            if class.starts_with("agx") || model.starts_with("apple") {
                GpuVendor::Apple
            } else if class.contains("intel") {
                GpuVendor::Intel
            } else if class.contains("amd") || class.starts_with("ati") || model.contains("radeon")
            {
                GpuVendor::Amd
            } else if class.contains("nvda") || class.contains("nvidia") || class.starts_with("nv")
            {
                GpuVendor::Nvidia
            } else {
                GpuVendor::Unknown
            }
        }
    }

    /// Split `text` on `separator` outside of `{}`, `()`, `<>` and quotes.
    fn split_top_level(text: &str, separator: char) -> Vec<&str> {
        let mut parts = Vec::new();
        let mut depth = 0_i32;
        let mut in_quotes = false;
        let mut start = 0;
        for (offset, ch) in text.char_indices() {
            match ch {
                '"' => in_quotes = !in_quotes,
                '{' | '(' | '<' if !in_quotes => depth += 1,
                '}' | ')' | '>' if !in_quotes => depth -= 1,
                _ if ch == separator && depth == 0 && !in_quotes => {
                    parts.push(&text[start..offset]);
                    start = offset + ch.len_utf8();
                }
                _ => {}
            }
        }
        parts.push(&text[start..]);
        parts
    }

    /// The text between the brace that opens at `open` and its matching close.
    fn braced_body(text: &str, open: usize) -> Option<&str> {
        let mut depth = 0_i32;
        let mut in_quotes = false;
        for (offset, ch) in text[open..].char_indices() {
            match ch {
                '"' => in_quotes = !in_quotes,
                '{' if !in_quotes => depth += 1,
                '}' if !in_quotes => {
                    depth -= 1;
                    if depth == 0 {
                        return Some(&text[open + 1..open + offset]);
                    }
                }
                _ => {}
            }
        }
        None
    }

    fn unquote(raw: &str) -> String {
        raw.trim()
            .trim_start_matches('<')
            .trim_end_matches('>')
            .trim()
            .trim_matches('"')
            .to_owned()
    }

    fn stat_number(stats: &[(String, &str)], keys: &[&str]) -> Option<f64> {
        keys.iter().find_map(|key| {
            stats
                .iter()
                .find(|(name, _)| name == key)
                .and_then(|(_, value)| value.trim().parse::<f64>().ok())
                .filter(|value| value.is_finite() && *value >= 0.0)
        })
    }

    /// Parse `ioreg -r -d 1 -w 0 -c IOAccelerator` output. Entries start with
    /// `+-o <Name>  <class <Class>, …>` and carry a property block in which
    /// `"PerformanceStatistics" = {"Key"=value,…}` holds the live counters.
    pub(crate) fn parse_ioreg_accelerators(text: &str) -> Vec<AcceleratorStats> {
        let mut entries: Vec<(String, Vec<&str>)> = Vec::new();
        for line in text.lines() {
            let trimmed = line.trim_start_matches([' ', '|']);
            if let Some(header) = trimmed.strip_prefix("+-o ") {
                let class_name = header
                    .split_once("<class ")
                    .and_then(|(_, rest)| rest.split(',').next())
                    .map(|name| name.trim().to_owned())
                    .unwrap_or_else(|| {
                        header
                            .split_whitespace()
                            .next()
                            .unwrap_or_default()
                            .to_owned()
                    });
                entries.push((class_name, Vec::new()));
            } else if let Some((_, lines)) = entries.last_mut() {
                lines.push(line);
            }
        }

        entries
            .into_iter()
            .map(|(class_name, lines)| {
                let mut stats = AcceleratorStats {
                    class_name,
                    ..AcceleratorStats::default()
                };
                for line in lines {
                    let line = line.trim();
                    if let Some(value) = line.strip_prefix("\"model\" =") {
                        let model = unquote(value);
                        if !model.is_empty() {
                            stats.model = Some(model);
                        }
                    } else if let Some(rest) = line.strip_prefix("\"PerformanceStatistics\" =") {
                        let Some(open) = rest.find('{') else {
                            continue;
                        };
                        let Some(body) = braced_body(rest, open) else {
                            continue;
                        };
                        let pairs: Vec<(String, &str)> = split_top_level(body, ',')
                            .into_iter()
                            .filter_map(|pair| {
                                let (key, value) = pair.split_once('=')?;
                                Some((unquote(key), value))
                            })
                            .collect();
                        stats.utilization_percent =
                            stat_number(&pairs, &["Device Utilization %", "GPU Activity(%)"])
                                .map(|pct| pct.min(100.0));
                        stats.vram_used_bytes =
                            stat_number(&pairs, &["vramUsedBytes"]).map(|bytes| bytes as u64);
                        stats.vram_free_bytes =
                            stat_number(&pairs, &["vramFreeBytes"]).map(|bytes| bytes as u64);
                        stats.in_use_system_memory = stat_number(&pairs, &["In use system memory"])
                            .map(|bytes| bytes as u64);
                        stats.temperature_c =
                            stat_number(&pairs, &["Temperature(C)"]).filter(|temp| *temp > 0.0);
                    }
                }
                stats
            })
            .collect()
    }

    /// Map IOAccelerator readings onto the hardware profile's GPUs (matched by
    /// vendor, in order) for names and dedicated VRAM size. Unified-memory GPUs
    /// report the memory they hold, but no fixed total, so their total stays
    /// `None` rather than being guessed from host RAM.
    pub(crate) fn accelerators_to_telemetry(
        accelerators: Vec<AcceleratorStats>,
        profile: &[GpuDevice],
    ) -> Vec<GpuTelemetry> {
        let mut used = vec![false; profile.len()];
        accelerators
            .into_iter()
            .enumerate()
            .map(|(index, stats)| {
                let vendor = stats.vendor();
                let matched = claim_profile_gpu(profile, &mut used, |gpu| gpu.vendor == vendor);
                let dedicated_total = match (stats.vram_used_bytes, stats.vram_free_bytes) {
                    (Some(used), Some(free)) => used.checked_add(free),
                    _ => None,
                };
                let vram_total_bytes = dedicated_total.or_else(|| {
                    matched
                        .filter(|gpu| !gpu.integrated)
                        .and_then(profile_vram_bytes)
                });
                GpuTelemetry {
                    index,
                    name: stats
                        .model
                        .clone()
                        .or_else(|| matched.map(|gpu| gpu.name.clone()))
                        .unwrap_or_else(|| stats.class_name.clone()),
                    vendor: vendor.as_str().to_owned(),
                    vram_used_bytes: stats.vram_used_bytes.or(stats.in_use_system_memory),
                    vram_total_bytes,
                    utilization_percent: stats.utilization_percent,
                    temperature_c: stats.temperature_c,
                    power_watts: None,
                    power_limit_watts: None,
                }
            })
            .collect()
    }

    /// Query IOKit accelerator statistics. Returns the parsed entries and whether
    /// `ioreg` is missing (so the sampler stops retrying).
    #[cfg(target_os = "macos")]
    pub(crate) fn query_ioreg_accelerators(
        timeout: std::time::Duration,
    ) -> (Vec<AcceleratorStats>, bool) {
        let mut command = crate::procutil::std_command("/usr/sbin/ioreg");
        command.args(["-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"]);
        match crate::procutil::capture_stdout_cancellable(&mut command, timeout, 1024 * 1024, None)
        {
            Ok(output) if output.status.success() => (
                parse_ioreg_accelerators(&String::from_utf8_lossy(&output.stdout)),
                false,
            ),
            Ok(_) => (Vec::new(), false),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (Vec::new(), true),
            Err(_) => (Vec::new(), false),
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) use macos::{accelerators_to_telemetry, query_ioreg_accelerators};

#[cfg(test)]
mod tests {
    use super::linux::read_drm_cards;
    use super::macos::{accelerators_to_telemetry, parse_ioreg_accelerators};
    use super::*;
    use crate::hardware::GpuVendor;
    use std::path::{Path, PathBuf};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("aiolm-unix-gpu-test-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write(path: &Path, contents: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, contents).unwrap();
    }

    fn profile_gpu(
        vendor: GpuVendor,
        name: &str,
        pci_id: &str,
        vram_mb: Option<u64>,
        integrated: bool,
    ) -> GpuDevice {
        GpuDevice {
            vendor,
            name: name.into(),
            vram_mb,
            driver: None,
            pci_id: Some(pci_id.into()),
            integrated,
            stable_id: format!("synthetic-{pci_id}"),
        }
    }

    #[test]
    fn reads_amdgpu_sensors_and_lists_cards_without_live_counters() {
        let root = TempDir::new();
        let amd = root.0.join("card1").join("device");
        write(&amd.join("vendor"), "0x1002\n");
        write(&amd.join("device"), "0x744c\n");
        write(&amd.join("mem_info_vram_used"), "4294967296\n");
        write(&amd.join("mem_info_vram_total"), "25753026560\n");
        write(&amd.join("gpu_busy_percent"), "37\n");
        write(
            &amd.join("hwmon").join("hwmon4").join("temp1_input"),
            "61000\n",
        );
        // Newer kernels drop power1_average in favour of power1_input.
        write(
            &amd.join("hwmon").join("hwmon4").join("power1_input"),
            "212000000\n",
        );
        write(
            &amd.join("hwmon").join("hwmon4").join("power1_cap"),
            "303000000\n",
        );

        let intel = root.0.join("card0").join("device");
        write(&intel.join("vendor"), "0x8086\n");
        write(&intel.join("device"), "0x46a6\n");

        // Connectors, render nodes and platform framebuffers are not GPUs.
        write(&root.0.join("card1-DP-1").join("status"), "connected\n");
        write(&root.0.join("renderD128").join("dev"), "226:128\n");
        std::fs::create_dir_all(root.0.join("card2").join("device")).unwrap();

        let profile = vec![
            profile_gpu(
                GpuVendor::Intel,
                "Synthetic Iris Xe",
                "8086:46a6",
                None,
                true,
            ),
            profile_gpu(
                GpuVendor::Amd,
                "Synthetic Radeon 24G",
                "1002:744c",
                Some(24_560),
                false,
            ),
        ];
        let gpus = read_drm_cards(&root.0, &profile);
        assert_eq!(gpus.len(), 2);

        assert_eq!(gpus[0].index, 0);
        assert_eq!(gpus[0].name, "Synthetic Iris Xe");
        assert_eq!(gpus[0].vendor, "intel");
        assert_eq!(gpus[0].vram_used_bytes, None);
        assert_eq!(gpus[0].vram_total_bytes, None);
        assert_eq!(gpus[0].utilization_percent, None);
        assert_eq!(gpus[0].power_watts, None);

        assert_eq!(gpus[1].index, 1);
        assert_eq!(gpus[1].name, "Synthetic Radeon 24G");
        assert_eq!(gpus[1].vendor, "amd");
        assert_eq!(gpus[1].vram_used_bytes, Some(4_294_967_296));
        assert_eq!(gpus[1].vram_total_bytes, Some(25_753_026_560));
        assert_eq!(gpus[1].utilization_percent, Some(37.0));
        assert_eq!(gpus[1].temperature_c, Some(61.0));
        assert_eq!(gpus[1].power_watts, Some(212.0));
        assert_eq!(gpus[1].power_limit_watts, Some(303.0));
    }

    #[test]
    fn drm_cards_fall_back_to_product_name_and_profile_vram() {
        let root = TempDir::new();
        let nvidia = root.0.join("card0").join("device");
        write(&nvidia.join("vendor"), "0x10de\n");
        write(&nvidia.join("device"), "0x2684\n");
        let unknown = root.0.join("card3").join("device");
        write(&unknown.join("vendor"), "0x1af4\n");
        write(&unknown.join("product_name"), "Synthetic Virtual GPU\n");

        let profile = vec![profile_gpu(
            GpuVendor::Nvidia,
            "Synthetic GeForce",
            "10de:2684",
            Some(24_564),
            false,
        )];
        let gpus = read_drm_cards(&root.0, &profile);
        assert_eq!(gpus.len(), 2);
        assert_eq!(gpus[0].name, "Synthetic GeForce");
        assert_eq!(gpus[0].vendor, "nvidia");
        assert_eq!(gpus[0].vram_total_bytes, Some(24_564 * 1024 * 1024));
        assert_eq!(gpus[0].vram_used_bytes, None);
        assert_eq!(gpus[1].index, 3);
        assert_eq!(gpus[1].name, "Synthetic Virtual GPU");
        assert_eq!(gpus[1].vendor, "unknown");

        assert!(read_drm_cards(&root.0.join("missing"), &profile).is_empty());
    }

    const APPLE_SILICON_IOREG: &str = r#"+-o AGXAcceleratorG14X  <class AGXAcceleratorG14X, id 0x100000abc, registered, matched, active, busy 0 (0 ms), retain 92>
    {
      "IOClass" = "AGXAcceleratorG14X"
      "gpu-core-count" = 10
      "model" = "Apple M2"
      "PerformanceStatistics" = {"In use system memory (driver)"=0,"Alloc system memory"=2147483648,"Tiler Utilization %"=4,"recoveryCount"=0,"Renderer Utilization %"=11,"TiledSceneBytes"=1048576,"Device Utilization %"=12,"SplitSceneCount"=0,"Allocated PB Size"=262144,"In use system memory"=1610612736}
      "AGXParameterBufferMaxSize" = 1073741824
    }
"#;

    const INTEL_MAC_IOREG: &str = r#"+-o IntelAccelerator  <class IntelAccelerator, id 0x100000101, registered, matched, active, busy 0 (0 ms), retain 30>
    {
      "IOClass" = "IntelAccelerator"
      "PerformanceStatistics" = {"Device Utilization %"=3,"In use system memory"=402653184,"SplitSceneCount"=(1,2),"GPU Core Utilization"=3000000}
    }
+-o AMDRadeonX6000_AMDNavi14GraphicsAccelerator  <class AMDRadeonX6000_AMDNavi14GraphicsAccelerator, id 0x100000202, registered, matched, active, busy 0 (0 ms), retain 40>
    {
      "IOClass" = "AMDRadeonX6000_AMDNavi14GraphicsAccelerator"
      "model" = <"AMD Radeon Pro 5500M">
      "PerformanceStatistics" = {"vramFreeBytes"=3221225472,"GPU Activity(%)"=41,"vramUsedBytes"=1073741824,"Temperature(C)"=55,"Fan Speed(%)"=30}
    }
"#;

    #[test]
    fn parses_apple_silicon_ioreg_as_unified_memory_without_a_total() {
        let accelerators = parse_ioreg_accelerators(APPLE_SILICON_IOREG);
        assert_eq!(accelerators.len(), 1);
        assert_eq!(accelerators[0].class_name, "AGXAcceleratorG14X");
        assert_eq!(accelerators[0].model.as_deref(), Some("Apple M2"));
        assert_eq!(accelerators[0].utilization_percent, Some(12.0));
        assert_eq!(accelerators[0].in_use_system_memory, Some(1_610_612_736));

        let profile = vec![GpuDevice {
            vendor: GpuVendor::Apple,
            name: "Apple M2".into(),
            vram_mb: None,
            driver: None,
            pci_id: None,
            integrated: true,
            stable_id: "apple-gpu-0".into(),
        }];
        let gpus = accelerators_to_telemetry(accelerators, &profile);
        assert_eq!(gpus.len(), 1);
        assert_eq!(gpus[0].vendor, "apple");
        assert_eq!(gpus[0].name, "Apple M2");
        assert_eq!(gpus[0].vram_used_bytes, Some(1_610_612_736));
        assert_eq!(gpus[0].vram_total_bytes, None);
        assert_eq!(gpus[0].utilization_percent, Some(12.0));
        assert_eq!(gpus[0].temperature_c, None);
        assert_eq!(gpus[0].power_watts, None);
    }

    #[test]
    fn parses_intel_mac_integrated_and_discrete_accelerators() {
        let accelerators = parse_ioreg_accelerators(INTEL_MAC_IOREG);
        assert_eq!(accelerators.len(), 2);

        let profile = vec![
            profile_gpu(
                GpuVendor::Amd,
                "Synthetic Radeon Pro",
                "1002:7340",
                Some(4096),
                false,
            ),
            profile_gpu(
                GpuVendor::Intel,
                "Synthetic UHD 630",
                "8086:3e9b",
                None,
                true,
            ),
        ];
        let gpus = accelerators_to_telemetry(accelerators, &profile);
        assert_eq!(gpus[0].index, 0);
        assert_eq!(gpus[0].vendor, "intel");
        assert_eq!(gpus[0].name, "Synthetic UHD 630");
        assert_eq!(gpus[0].vram_used_bytes, Some(402_653_184));
        assert_eq!(gpus[0].vram_total_bytes, None);
        assert_eq!(gpus[0].utilization_percent, Some(3.0));

        assert_eq!(gpus[1].index, 1);
        assert_eq!(gpus[1].vendor, "amd");
        assert_eq!(gpus[1].name, "AMD Radeon Pro 5500M");
        assert_eq!(gpus[1].vram_used_bytes, Some(1_073_741_824));
        assert_eq!(gpus[1].vram_total_bytes, Some(4_294_967_296));
        assert_eq!(gpus[1].utilization_percent, Some(41.0));
        assert_eq!(gpus[1].temperature_c, Some(55.0));
    }

    #[test]
    fn computes_intel_xe_power_from_hwmon_energy1_input_deltas() {
        let root = TempDir::new();
        let intel = root.0.join("card0").join("device");
        write(&intel.join("vendor"), "0x8086\n");
        write(&intel.join("device"), "0x56a0\n");
        write(
            &intel.join("hwmon").join("hwmon2").join("temp1_input"),
            "58000\n",
        );
        write(
            &intel.join("hwmon").join("hwmon2").join("energy1_input"),
            "1000000000\n",
        );

        let profile = vec![profile_gpu(
            GpuVendor::Intel,
            "Synthetic Arc 16G",
            "8086:56a0",
            Some(16_384),
            false,
        )];
        let mut cache = DrmEnergyCache::new();
        let t0 = std::time::Instant::now();
        let first = linux::read_drm_cards_with_energy(&root.0, &profile, &mut cache, t0);
        assert_eq!(first[0].temperature_c, Some(58.0));
        assert_eq!(first[0].power_watts, None);

        // +120,000,000 uJ over 1s = 120.0 W.
        write(
            &intel.join("hwmon").join("hwmon2").join("energy1_input"),
            "1120000000\n",
        );
        let t1 = t0 + std::time::Duration::from_secs(1);
        let second = linux::read_drm_cards_with_energy(&root.0, &profile, &mut cache, t1);
        assert!((second[0].power_watts.unwrap() - 120.0).abs() < 1e-6);
    }

    #[test]
    fn ignores_ioreg_output_without_accelerators_or_statistics() {
        assert!(parse_ioreg_accelerators("").is_empty());
        let bare = parse_ioreg_accelerators(
            "+-o IOAcceleratorStub  <class IOAcceleratorStub, id 0x1>\n  {\n  }\n",
        );
        assert_eq!(bare.len(), 1);
        assert_eq!(bare[0].utilization_percent, None);
        assert_eq!(bare[0].in_use_system_memory, None);
    }
}
