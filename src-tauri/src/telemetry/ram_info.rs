//! Best-effort host RAM type and clock/MT/s detection without elevation.
//!
//! Returns only what the OS genuinely reports (no fabricated guesses):
//! - Windows: SMBIOS Type 17 via `GetSystemFirmwareTable('RSMB', 0, ...)`
//! - Linux: systemd udev DMI database (`/run/udev/data/+dmi:id` / `udevadm`)
//! - macOS: `system_profiler SPMemoryDataType -json` (Apple Silicon marks unified memory)

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct RamHardwareInfo {
    pub ram_type: Option<String>,
    pub speed_mts: Option<u32>,
    pub unified: bool,
}

#[cfg(any(target_os = "linux", target_os = "macos", test))]
fn normalize_ram_type(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let upper = trimmed.to_ascii_uppercase();
    for known in [
        "LPDDR5X", "LPDDR5", "LPDDR4X", "LPDDR4", "LPDDR3", "LPDDR2", "LPDDR", "DDR5", "DDR4",
        "DDR3", "DDR2", "DDR",
    ] {
        if upper.contains(known) {
            return Some(known.to_owned());
        }
    }
    None
}

#[cfg(any(windows, test))]
fn smbios_memory_type_name(code: u8) -> Option<&'static str> {
    match code {
        0x12 => Some("DDR"),
        0x13 => Some("DDR2"),
        0x18 => Some("DDR3"),
        0x1A => Some("DDR4"),
        0x1B => Some("LPDDR"),
        0x1C => Some("LPDDR2"),
        0x1D => Some("LPDDR3"),
        0x1E => Some("LPDDR4"),
        0x22 => Some("DDR5"),
        0x23 => Some("LPDDR5"),
        _ => None,
    }
}

/// Parses raw Windows `GetSystemFirmwareTable('RSMB', 0, ...)` SMBIOS bytes for
/// populated Type 17 (`Memory Device`) entries.
#[cfg(any(windows, test))]
pub(crate) fn parse_smbios_ram_info(raw: &[u8]) -> RamHardwareInfo {
    if raw.len() < 8 {
        return RamHardwareInfo::default();
    }
    let table_len = u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]) as usize;
    let table_end = 8usize.saturating_add(table_len).min(raw.len());
    let mut pos = 8usize;

    let mut fallback_info: Option<RamHardwareInfo> = None;

    while pos.saturating_add(4) <= table_end {
        let stype = raw[pos];
        let slen = raw[pos + 1] as usize;
        if slen < 4 || pos.saturating_add(slen) > table_end {
            break;
        }
        let fmt = &raw[pos..pos + slen];

        // SMBIOS Type 127 = End-of-Table.
        if stype == 127 {
            break;
        }

        if stype == 17 && slen >= 0x17 {
            let size_u16 = u16::from_le_bytes([fmt[0x0C], fmt[0x0D]]);
            let populated = if size_u16 == 0 || size_u16 == 0xFFFF {
                false
            } else if size_u16 == 0x7FFF {
                slen >= 0x20 && u32::from_le_bytes([fmt[0x1C], fmt[0x1D], fmt[0x1E], fmt[0x1F]]) > 0
            } else {
                true
            };

            if populated {
                let ram_type = smbios_memory_type_name(fmt[0x12]).map(str::to_owned);

                let rated_u16 = u16::from_le_bytes([fmt[0x15], fmt[0x16]]);
                let rated_speed = if rated_u16 == 0xFFFF && slen >= 0x58 {
                    let ext = u32::from_le_bytes([fmt[0x54], fmt[0x55], fmt[0x56], fmt[0x57]]);
                    (ext > 0 && ext != u32::MAX).then_some(ext)
                } else {
                    (rated_u16 > 0 && rated_u16 != 0xFFFF).then_some(u32::from(rated_u16))
                };

                let configured_speed = if slen >= 0x22 {
                    let conf_u16 = u16::from_le_bytes([fmt[0x20], fmt[0x21]]);
                    if conf_u16 == 0xFFFF && slen >= 0x5C {
                        let ext = u32::from_le_bytes([fmt[0x58], fmt[0x59], fmt[0x5A], fmt[0x5B]]);
                        (ext > 0 && ext != u32::MAX).then_some(ext)
                    } else {
                        (conf_u16 > 0 && conf_u16 != 0xFFFF).then_some(u32::from(conf_u16))
                    }
                } else {
                    None
                };

                let speed_mts = configured_speed.or(rated_speed);
                let candidate = RamHardwareInfo {
                    ram_type,
                    speed_mts,
                    unified: false,
                };
                if candidate.ram_type.is_some() && candidate.speed_mts.is_some() {
                    return candidate;
                }
                if fallback_info.is_none()
                    && (candidate.ram_type.is_some() || candidate.speed_mts.is_some())
                {
                    fallback_info = Some(candidate);
                }
            }
        }

        // Advance past the formatted area and double-NUL terminated string table.
        let mut next = pos + slen;
        let mut found_end = false;
        while next.saturating_add(1) < table_end {
            if raw[next] == 0 && raw[next + 1] == 0 {
                pos = next + 2;
                found_end = true;
                break;
            }
            next += 1;
        }
        if !found_end {
            break;
        }
    }

    fallback_info.unwrap_or_default()
}

#[cfg(any(target_os = "linux", test))]
#[derive(Default)]
struct LinuxDmiSlot {
    size: Option<u64>,
    ram_type: Option<String>,
    rated_mts: Option<u32>,
    configured_mts: Option<u32>,
}

/// Parses Linux udev DMI properties (`/run/udev/data/+dmi:id` or `udevadm info -q property`).
#[cfg(any(target_os = "linux", test))]
pub(crate) fn parse_linux_udev_dmi_ram(contents: &str) -> RamHardwareInfo {
    let mut slots: std::collections::BTreeMap<u32, LinuxDmiSlot> =
        std::collections::BTreeMap::new();

    for raw_line in contents.lines() {
        let line = raw_line.trim();
        let kv = line.strip_prefix("E:").unwrap_or(line);
        let Some((key, value)) = kv.split_once('=') else {
            continue;
        };
        let Some(rest) = key.strip_prefix("MEMORY_DEVICE_") else {
            continue;
        };
        let Some((idx_str, field)) = rest.split_once('_') else {
            continue;
        };
        let Ok(idx) = idx_str.parse::<u32>() else {
            continue;
        };

        let slot = slots.entry(idx).or_default();
        let val = value.trim();
        match field {
            "SIZE" => {
                slot.size = val.parse::<u64>().ok();
            }
            "TYPE" => {
                if let Some(norm) = normalize_ram_type(val) {
                    slot.ram_type = Some(norm);
                }
            }
            "CONFIGURED_SPEED_MTS" => {
                slot.configured_mts = val.parse::<u32>().ok().filter(|&v| v > 0);
            }
            "SPEED_MTS" => {
                slot.rated_mts = val.parse::<u32>().ok().filter(|&v| v > 0);
            }
            _ => {}
        }
    }

    let mut fallback: Option<RamHardwareInfo> = None;
    for slot in slots.into_values() {
        if slot.size == Some(0) {
            continue;
        }
        let speed_mts = slot.configured_mts.or(slot.rated_mts);
        let candidate = RamHardwareInfo {
            ram_type: slot.ram_type,
            speed_mts,
            unified: false,
        };
        if candidate.ram_type.is_some() && candidate.speed_mts.is_some() {
            return candidate;
        }
        if fallback.is_none() && (candidate.ram_type.is_some() || candidate.speed_mts.is_some()) {
            fallback = Some(candidate);
        }
    }

    fallback.unwrap_or_default()
}

#[cfg(any(target_os = "macos", test))]
fn parse_mhz_or_mts(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    for token in trimmed.split_whitespace() {
        if let Ok(val) = token.parse::<u32>() {
            if val > 0 {
                return Some(val);
            }
        }
    }
    None
}

#[cfg(any(target_os = "macos", test))]
fn collect_macos_memory_entries(
    val: &serde_json::Value,
    out: &mut Vec<(Option<String>, Option<u32>)>,
) {
    match val {
        serde_json::Value::Array(items) => {
            for item in items {
                collect_macos_memory_entries(item, out);
            }
        }
        serde_json::Value::Object(map) => {
            let ram_type = map
                .get("dimm_type")
                .and_then(|v| v.as_str())
                .and_then(normalize_ram_type);
            let speed_mts = map
                .get("dimm_speed")
                .and_then(|v| v.as_str())
                .and_then(parse_mhz_or_mts);
            if ram_type.is_some() || speed_mts.is_some() {
                out.push((ram_type, speed_mts));
            }
            if let Some(children) = map.get("_items") {
                collect_macos_memory_entries(children, out);
            }
        }
        _ => {}
    }
}

/// Parses `system_profiler SPMemoryDataType -json` output.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn parse_macos_memory_profiler_json(json: &str, apple_silicon: bool) -> RamHardwareInfo {
    let mut info = RamHardwareInfo {
        ram_type: None,
        speed_mts: None,
        unified: apple_silicon,
    };
    let Ok(root) = serde_json::from_str::<serde_json::Value>(json) else {
        return info;
    };
    let Some(entries) = root.get("SPMemoryDataType") else {
        return info;
    };
    let mut found = Vec::new();
    collect_macos_memory_entries(entries, &mut found);
    for (ram_type, speed_mts) in found {
        if info.ram_type.is_none() {
            info.ram_type = ram_type;
        }
        if !apple_silicon && info.speed_mts.is_none() {
            info.speed_mts = speed_mts;
        }
        if info.ram_type.is_some() && (apple_silicon || info.speed_mts.is_some()) {
            break;
        }
    }
    info
}

#[cfg(windows)]
pub(crate) fn detect_ram_info() -> RamHardwareInfo {
    use windows_sys::Win32::System::SystemInformation::{GetSystemFirmwareTable, RSMB};

    let size = unsafe { GetSystemFirmwareTable(RSMB, 0, std::ptr::null_mut(), 0) };
    if !(8..=4 * 1024 * 1024).contains(&size) {
        return RamHardwareInfo::default();
    }
    let mut buf = vec![0u8; size as usize];
    let written = unsafe { GetSystemFirmwareTable(RSMB, 0, buf.as_mut_ptr(), size) };
    if written < 8 {
        return RamHardwareInfo::default();
    }
    buf.truncate((written as usize).min(buf.len()));
    parse_smbios_ram_info(&buf)
}

#[cfg(target_os = "linux")]
pub(crate) fn detect_ram_info() -> RamHardwareInfo {
    if let Ok(contents) = std::fs::read_to_string("/run/udev/data/+dmi:id") {
        let parsed = parse_linux_udev_dmi_ram(&contents);
        if parsed.ram_type.is_some() || parsed.speed_mts.is_some() {
            return parsed;
        }
    }

    let mut command = crate::procutil::std_command("udevadm");
    command.args([
        "info",
        "-q",
        "property",
        "-p",
        "/sys/devices/virtual/dmi/id",
    ]);
    if let Ok(output) = crate::procutil::capture_stdout_cancellable(
        &mut command,
        std::time::Duration::from_millis(1200),
        256 * 1024,
        None,
    ) {
        if output.status.success() {
            return parse_linux_udev_dmi_ram(&String::from_utf8_lossy(&output.stdout));
        }
    }
    RamHardwareInfo::default()
}

#[cfg(target_os = "macos")]
pub(crate) fn detect_ram_info() -> RamHardwareInfo {
    let apple_silicon = cfg!(target_arch = "aarch64");
    let mut command = crate::procutil::std_command("/usr/sbin/system_profiler");
    command.args(["SPMemoryDataType", "-json"]);
    match crate::procutil::capture_stdout_cancellable(
        &mut command,
        std::time::Duration::from_millis(1500),
        256 * 1024,
        None,
    ) {
        Ok(output) if output.status.success() => parse_macos_memory_profiler_json(
            &String::from_utf8_lossy(&output.stdout),
            apple_silicon,
        ),
        _ => RamHardwareInfo {
            ram_type: None,
            speed_mts: None,
            unified: apple_silicon,
        },
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
pub(crate) fn detect_ram_info() -> RamHardwareInfo {
    RamHardwareInfo::default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_smbios_type17(
        size_u16: u16,
        memory_type: u8,
        rated_speed: u16,
        extended_size: u32,
        configured_speed: u16,
    ) -> Vec<u8> {
        let mut st = vec![0u8; 0x24];
        st[0x00] = 17; // Type 17
        st[0x01] = 0x24; // Length
        st[0x02] = 0x01; // Handle
        st[0x0C..0x0E].copy_from_slice(&size_u16.to_le_bytes());
        st[0x12] = memory_type;
        st[0x15..0x17].copy_from_slice(&rated_speed.to_le_bytes());
        st[0x1C..0x20].copy_from_slice(&extended_size.to_le_bytes());
        st[0x20..0x22].copy_from_slice(&configured_speed.to_le_bytes());
        // String table terminated by \0\0.
        st.extend_from_slice(b"DIMM_A1\0\0");
        st
    }

    fn wrap_rsmb(structures: &[u8]) -> Vec<u8> {
        let mut raw = vec![0, 3, 4, 0];
        raw.extend_from_slice(&(structures.len() as u32).to_le_bytes());
        raw.extend_from_slice(structures);
        raw
    }

    #[test]
    fn parses_smbios_type17_skipping_empty_slots_and_preferring_configured_speed() {
        let mut body = Vec::new();
        // Type 0 dummy header with two strings.
        body.extend_from_slice(&[0, 6, 1, 0, 1, 0]);
        body.extend_from_slice(b"BIOS\0\0");
        // Empty DIMM slot first.
        body.extend_from_slice(&build_smbios_type17(0, 0x22, 6400, 0, 5600));
        // Populated DDR5 32 GiB slot (extended_size when 0x7FFF) running at 5600 MT/s (rated 6000).
        body.extend_from_slice(&build_smbios_type17(0x7FFF, 0x22, 6000, 32768, 5600));

        let info = parse_smbios_ram_info(&wrap_rsmb(&body));
        assert_eq!(info.ram_type.as_deref(), Some("DDR5"));
        assert_eq!(info.speed_mts, Some(5600));
        assert!(!info.unified);
    }

    #[test]
    fn parses_smbios_extended_speed_when_u16_is_ffff() {
        let mut st = vec![0u8; 0x5C];
        st[0x00] = 17;
        st[0x01] = 0x5C;
        st[0x0C..0x0E].copy_from_slice(&16384u16.to_le_bytes());
        st[0x12] = 0x23; // LPDDR5
        st[0x15..0x17].copy_from_slice(&0xFFFFu16.to_le_bytes());
        st[0x20..0x22].copy_from_slice(&0xFFFFu16.to_le_bytes());
        st[0x54..0x58].copy_from_slice(&7500u32.to_le_bytes());
        st[0x58..0x5C].copy_from_slice(&6400u32.to_le_bytes());
        st.extend_from_slice(b"\0\0");

        let info = parse_smbios_ram_info(&wrap_rsmb(&st));
        assert_eq!(info.ram_type.as_deref(), Some("LPDDR5"));
        assert_eq!(info.speed_mts, Some(6400));
    }

    #[test]
    fn handles_short_or_corrupt_smbios_safely() {
        assert_eq!(parse_smbios_ram_info(&[]), RamHardwareInfo::default());
        assert_eq!(parse_smbios_ram_info(&[0; 12]), RamHardwareInfo::default());
    }

    #[test]
    fn parses_linux_udev_dmi_properties_and_ignores_empty_slots() {
        let udev = "\
E:MEMORY_DEVICE_0_SIZE=0
E:MEMORY_DEVICE_0_TYPE=DDR5
E:MEMORY_DEVICE_0_SPEED_MTS=4800
E:MEMORY_DEVICE_1_SIZE=17179869184
E:MEMORY_DEVICE_1_TYPE=DDR5 Synchronous Unbuffered
E:MEMORY_DEVICE_1_SPEED_MTS=6400
E:MEMORY_DEVICE_1_CONFIGURED_SPEED_MTS=6000
";
        assert_eq!(
            parse_linux_udev_dmi_ram(udev),
            RamHardwareInfo {
                ram_type: Some("DDR5".into()),
                speed_mts: Some(6000),
                unified: false,
            }
        );

        let udev_no_prefix = "\
MEMORY_DEVICE_0_SIZE=8589934592
MEMORY_DEVICE_0_TYPE=DDR4
MEMORY_DEVICE_0_SPEED_MTS=3200
";
        assert_eq!(
            parse_linux_udev_dmi_ram(udev_no_prefix),
            RamHardwareInfo {
                ram_type: Some("DDR4".into()),
                speed_mts: Some(3200),
                unified: false,
            }
        );
    }

    #[test]
    fn parses_macos_memory_profiler_json_for_apple_silicon_and_intel() {
        let apple_json = r#"{
          "SPMemoryDataType": [
            {
              "SPMemoryDataType": "mem_info",
              "dimm_manufacturer": "Apple",
              "dimm_type": "LPDDR5"
            }
          ]
        }"#;
        assert_eq!(
            parse_macos_memory_profiler_json(apple_json, true),
            RamHardwareInfo {
                ram_type: Some("LPDDR5".into()),
                speed_mts: None,
                unified: true,
            }
        );

        let intel_json = r#"{
          "SPMemoryDataType": [
            {
              "_items": [
                {
                  "dimm_size": "Empty",
                  "dimm_type": "Empty"
                },
                {
                  "dimm_size": "16 GB",
                  "dimm_type": "DDR4",
                  "dimm_speed": "2667 MHz"
                }
              ]
            }
          ]
        }"#;
        assert_eq!(
            parse_macos_memory_profiler_json(intel_json, false),
            RamHardwareInfo {
                ram_type: Some("DDR4".into()),
                speed_mts: Some(2667),
                unified: false,
            }
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_smbios_ram_detection_does_not_panic() {
        let _ = detect_ram_info();
    }
}
