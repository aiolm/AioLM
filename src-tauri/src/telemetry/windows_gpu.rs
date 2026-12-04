//! Vendor-agnostic Windows live GPU telemetry via DXGI adapter enumeration
//! and Windows Performance Data Helper (PDH) GPU counters.
//!
//! The PDH parsing helpers are plain functions so their tests run on every
//! platform; only the Windows build calls them outside tests.
#![cfg_attr(not(windows), allow(dead_code))]

#[cfg(any(windows, test))]
use super::system::GpuTelemetry;
use std::collections::HashMap;

const DEDICATED_CARVEOUT_THRESHOLD_BYTES: u64 = 512 * 1024 * 1024;

pub(crate) fn parse_pdh_luid(instance: &str) -> Option<(u32, u32)> {
    let lower = instance.to_ascii_lowercase();
    let tokens: Vec<&str> = lower.split('_').collect();
    for idx in 0..tokens.len() {
        if tokens[idx] == "luid" && idx + 2 < tokens.len() {
            let high_hex = tokens[idx + 1].strip_prefix("0x")?;
            let low_hex = tokens[idx + 2].strip_prefix("0x")?;
            let high = u32::from_str_radix(high_hex, 16).ok()?;
            let low = u32::from_str_radix(low_hex, 16).ok()?;
            return Some((high, low));
        }
    }
    None
}

pub(crate) fn parse_pdh_engine_key(instance: &str) -> Option<(u32, u32, u32, u32)> {
    let lower = instance.to_ascii_lowercase();
    let tokens: Vec<&str> = lower.split('_').collect();
    let (high, low) = parse_pdh_luid(instance)?;
    let mut phys = None;
    let mut eng = None;
    for idx in 0..tokens.len() {
        if tokens[idx] == "phys" && idx + 1 < tokens.len() && phys.is_none() {
            phys = tokens[idx + 1].parse::<u32>().ok();
        } else if tokens[idx] == "eng" && idx + 1 < tokens.len() && eng.is_none() {
            eng = tokens[idx + 1].parse::<u32>().ok();
        }
    }
    Some((high, low, phys?, eng?))
}

pub(crate) fn aggregate_pdh_memory(samples: &[(&str, u64)]) -> HashMap<(u32, u32), u64> {
    let mut out = HashMap::new();
    for &(instance, bytes) in samples {
        let Some(luid) = parse_pdh_luid(instance) else {
            continue;
        };
        let entry = out.entry(luid).or_insert(0_u64);
        *entry = entry.saturating_add(bytes);
    }
    out
}

/// Mirrors Windows Task Manager GPU engine aggregation: sums all process slices
/// running on the same physical engine (`phys`, `eng`), clamps to 100%, and takes
/// the highest-utilized engine per adapter LUID.
pub(crate) fn aggregate_pdh_utilization(samples: &[(&str, f64)]) -> HashMap<(u32, u32), f64> {
    let mut by_engine: HashMap<(u32, u32, u32, u32), f64> = HashMap::new();
    for &(instance, value) in samples {
        if !value.is_finite() || value < 0.0 {
            continue;
        }
        let Some(key) = parse_pdh_engine_key(instance) else {
            continue;
        };
        let entry = by_engine.entry(key).or_insert(0.0);
        *entry += value;
    }

    let mut by_adapter: HashMap<(u32, u32), f64> = HashMap::new();
    for ((high, low, _phys, _eng), util) in by_engine {
        let clamped = util.clamp(0.0, 100.0);
        let entry = by_adapter.entry((high, low)).or_insert(0.0);
        if clamped > *entry {
            *entry = clamped;
        }
    }
    by_adapter
}

pub(crate) fn select_vram_totals(
    dedicated_total: u64,
    shared_total: u64,
    pdh_dedicated: Option<u64>,
    pdh_shared: Option<u64>,
) -> (Option<u64>, Option<u64>) {
    if dedicated_total >= DEDICATED_CARVEOUT_THRESHOLD_BYTES {
        return (pdh_dedicated, Some(dedicated_total));
    }
    if shared_total > 0 {
        let combined_used = match (pdh_dedicated, pdh_shared) {
            (Some(d), Some(s)) => Some(d.saturating_add(s)),
            (Some(d), None) => Some(d),
            (None, Some(s)) => Some(s),
            (None, None) => None,
        };
        let combined_total = dedicated_total.saturating_add(shared_total);
        return (combined_used, Some(combined_total));
    }
    (
        pdh_dedicated.or(pdh_shared),
        (dedicated_total > 0).then_some(dedicated_total),
    )
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::ffi::c_void;
    use windows_sys::core::GUID;
    use windows_sys::Win32::Foundation::{FreeLibrary, HMODULE};
    use windows_sys::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
    use windows_sys::Win32::System::Performance::{
        PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW,
        PdhOpenQueryW, PDH_CSTATUS_NEW_DATA, PDH_CSTATUS_VALID_DATA, PDH_FMT,
        PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE, PDH_FMT_LARGE, PDH_HCOUNTER, PDH_HQUERY,
        PDH_MORE_DATA,
    };

    const DXGI_ERROR_NOT_FOUND: i32 = 0x887A_0002_u32 as i32;
    const DXGI_ADAPTER_FLAG_SOFTWARE_OR_REMOTE: u32 = 0x3;
    const MAX_DXGI_ADAPTERS: u32 = 32;
    const MAX_PDH_BUFFER_BYTES: u32 = 8 * 1024 * 1024;
    const IID_IDXGI_FACTORY1: GUID = GUID {
        data1: 0x770a_ae78,
        data2: 0xf26f,
        data3: 0x4dba,
        data4: [0xa8, 0x29, 0x25, 0x3c, 0x83, 0xd1, 0xb3, 0x87],
    };

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Luid {
        low_part: u32,
        high_part: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct DxgiAdapterDesc1 {
        description: [u16; 128],
        vendor_id: u32,
        device_id: u32,
        sub_sys_id: u32,
        revision: u32,
        dedicated_video_memory: usize,
        dedicated_system_memory: usize,
        shared_system_memory: usize,
        adapter_luid: Luid,
        flags: u32,
    }

    #[derive(Clone, Debug)]
    struct DxgiAdapterInfo {
        name: String,
        vendor: String,
        luid: (u32, u32),
        dedicated_video_memory: u64,
        shared_system_memory: u64,
    }

    struct LibraryGuard(HMODULE);

    impl Drop for LibraryGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` came from a successful `LoadLibraryW` call.
                unsafe {
                    FreeLibrary(self.0);
                }
            }
        }
    }

    struct ComGuard(*mut c_void);

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: valid COM pointer; slot 2 is `IUnknown::Release`.
                unsafe {
                    let release: unsafe extern "system" fn(*mut c_void) -> u32 =
                        vtable_fn(self.0, 2);
                    release(self.0);
                }
            }
        }
    }

    unsafe fn vtable_fn<T: Copy>(obj: *mut c_void, slot: usize) -> T {
        let vtbl = *(obj.cast::<*const *const c_void>());
        std::ptr::read(vtbl.add(slot).cast::<T>())
    }

    fn utf16_z_to_string(slice: &[u16]) -> String {
        let len = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
        String::from_utf16_lossy(&slice[..len]).trim().to_owned()
    }

    fn wide_z(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe fn pwstr_to_string(ptr: *const u16) -> String {
        if ptr.is_null() {
            return String::new();
        }
        let mut len = 0_usize;
        while len < 1024 && *ptr.add(len) != 0 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(ptr, len);
        String::from_utf16_lossy(slice)
    }

    fn enumerate_dxgi_adapters() -> Vec<DxgiAdapterInfo> {
        let dxgi_wide = wide_z("dxgi.dll");
        // SAFETY: nul-terminated static library name.
        let module = unsafe { LoadLibraryW(dxgi_wide.as_ptr()) };
        if module.is_null() {
            return Vec::new();
        }
        let _lib_guard = LibraryGuard(module);

        // SAFETY: `module` is loaded; symbol name is nul-terminated ASCII.
        let proc = unsafe { GetProcAddress(module, c"CreateDXGIFactory1".as_ptr().cast()) };
        let Some(proc_fn) = proc else {
            return Vec::new();
        };
        // SAFETY: `CreateDXGIFactory1` has `HRESULT (WINAPI *)(REFIID, void**)`.
        let create_factory: unsafe extern "system" fn(*const GUID, *mut *mut c_void) -> i32 =
            unsafe { std::mem::transmute(proc_fn) };

        let mut factory_ptr: *mut c_void = std::ptr::null_mut();
        let hr = unsafe { create_factory(&IID_IDXGI_FACTORY1, &mut factory_ptr) };
        if hr < 0 || factory_ptr.is_null() {
            return Vec::new();
        }
        let factory = ComGuard(factory_ptr);

        let mut adapters = Vec::new();
        for index in 0..MAX_DXGI_ADAPTERS {
            let mut adapter_ptr: *mut c_void = std::ptr::null_mut();
            // SAFETY: slot 12 on `IDXGIFactory1` is `EnumAdapters1`.
            let hr = unsafe {
                let enum_adapters1: unsafe extern "system" fn(
                    *mut c_void,
                    u32,
                    *mut *mut c_void,
                ) -> i32 = vtable_fn(factory.0, 12);
                enum_adapters1(factory.0, index, &mut adapter_ptr)
            };
            if hr == DXGI_ERROR_NOT_FOUND || hr < 0 || adapter_ptr.is_null() {
                break;
            }
            let adapter = ComGuard(adapter_ptr);

            let mut desc: DxgiAdapterDesc1 = unsafe { std::mem::zeroed() };
            // SAFETY: slot 10 on `IDXGIAdapter1` is `GetDesc1`.
            let desc_hr = unsafe {
                let get_desc1: unsafe extern "system" fn(
                    *mut c_void,
                    *mut DxgiAdapterDesc1,
                ) -> i32 = vtable_fn(adapter.0, 10);
                get_desc1(adapter.0, &mut desc)
            };
            if desc_hr < 0 {
                continue;
            }
            if (desc.flags & DXGI_ADAPTER_FLAG_SOFTWARE_OR_REMOTE) != 0 {
                continue;
            }
            let name = utf16_z_to_string(&desc.description);
            if name.is_empty() {
                continue;
            }
            let vendor = crate::hardware::GpuVendor::from_pci(desc.vendor_id as u16)
                .as_str()
                .to_owned();
            adapters.push(DxgiAdapterInfo {
                name,
                vendor,
                luid: (
                    desc.adapter_luid.high_part as u32,
                    desc.adapter_luid.low_part,
                ),
                dedicated_video_memory: desc.dedicated_video_memory as u64,
                shared_system_memory: desc.shared_system_memory as u64,
            });
        }
        adapters
    }

    fn add_counter(query: PDH_HQUERY, path: &str) -> Option<PDH_HCOUNTER> {
        let wide = wide_z(path);
        let mut counter: PDH_HCOUNTER = std::ptr::null_mut();
        // SAFETY: `query` is an open PDH query handle and `wide` is nul-terminated.
        let status = unsafe { PdhAddEnglishCounterW(query, wide.as_ptr(), 0, &mut counter) };
        (status == 0 && !counter.is_null()).then_some(counter)
    }

    fn read_counter_samples<T, F>(
        counter: Option<PDH_HCOUNTER>,
        format: PDH_FMT,
        mut extract: F,
    ) -> Vec<(String, T)>
    where
        F: FnMut(&PDH_FMT_COUNTERVALUE_ITEM_W) -> Option<T>,
    {
        let Some(counter) = counter else {
            return Vec::new();
        };
        for _attempt in 0..2 {
            let mut buf_size: u32 = 0;
            let mut item_count: u32 = 0;
            // SAFETY: probe buffer size for `PdhGetFormattedCounterArrayW`.
            let probe = unsafe {
                PdhGetFormattedCounterArrayW(
                    counter,
                    format,
                    &mut buf_size,
                    &mut item_count,
                    std::ptr::null_mut(),
                )
            };
            if probe != PDH_MORE_DATA || buf_size == 0 || buf_size > MAX_PDH_BUFFER_BYTES {
                return Vec::new();
            }
            // Allocate as u64 words to guarantee 8-byte alignment for i64/f64 unions inside the PDH structs.
            let word_len = (buf_size as usize).div_ceil(std::mem::size_of::<u64>());
            let mut raw = vec![0_u64; word_len];
            let status = unsafe {
                PdhGetFormattedCounterArrayW(
                    counter,
                    format,
                    &mut buf_size,
                    &mut item_count,
                    raw.as_mut_ptr().cast::<PDH_FMT_COUNTERVALUE_ITEM_W>(),
                )
            };
            if status == PDH_MORE_DATA {
                continue;
            }
            if status != 0 || item_count == 0 {
                return Vec::new();
            }
            let max_items = buf_size as usize / std::mem::size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>();
            let count = (item_count as usize).min(max_items);
            let items = unsafe {
                std::slice::from_raw_parts(
                    raw.as_ptr().cast::<PDH_FMT_COUNTERVALUE_ITEM_W>(),
                    count,
                )
            };
            let mut out = Vec::with_capacity(count);
            for item in items {
                let valid = matches!(
                    item.FmtValue.CStatus,
                    PDH_CSTATUS_VALID_DATA | PDH_CSTATUS_NEW_DATA
                );
                if !valid || item.szName.is_null() {
                    continue;
                }
                let Some(value) = extract(item) else {
                    continue;
                };
                let name = unsafe { pwstr_to_string(item.szName) };
                if !name.is_empty() {
                    out.push((name, value));
                }
            }
            return out;
        }
        Vec::new()
    }

    pub(crate) struct WindowsGpuMonitor {
        query: PDH_HQUERY,
        dedicated_counter: Option<PDH_HCOUNTER>,
        shared_counter: Option<PDH_HCOUNTER>,
        engine_counter: Option<PDH_HCOUNTER>,
        adapters: Vec<DxgiAdapterInfo>,
    }

    // SAFETY: `PDH_HQUERY`/`PDH_HCOUNTER` handles belong exclusively to this struct,
    // which is serialized by a `Mutex` in `SystemSampler`.
    unsafe impl Send for WindowsGpuMonitor {}

    impl Drop for WindowsGpuMonitor {
        fn drop(&mut self) {
            if !self.query.is_null() {
                // SAFETY: `self.query` came from a successful `PdhOpenQueryW`.
                unsafe {
                    PdhCloseQuery(self.query);
                }
            }
        }
    }

    impl WindowsGpuMonitor {
        pub(crate) fn new() -> Option<Self> {
            let adapters = enumerate_dxgi_adapters();
            let mut query: PDH_HQUERY = std::ptr::null_mut();
            // SAFETY: opening a live real-time PDH query.
            if unsafe { PdhOpenQueryW(std::ptr::null(), 0, &mut query) } != 0 || query.is_null() {
                return None;
            }
            let dedicated_counter = add_counter(query, r"\GPU Adapter Memory(*)\Dedicated Usage");
            let shared_counter = add_counter(query, r"\GPU Adapter Memory(*)\Shared Usage");
            let engine_counter = add_counter(query, r"\GPU Engine(*)\Utilization Percentage");

            if dedicated_counter.is_none() && shared_counter.is_none() && engine_counter.is_none() {
                unsafe { PdhCloseQuery(query) };
                if adapters.is_empty() {
                    return None;
                }
                return None;
            }

            // Prime rate counters (e.g. Utilization Percentage requires two samples).
            unsafe {
                PdhCollectQueryData(query);
            }

            Some(Self {
                query,
                dedicated_counter,
                shared_counter,
                engine_counter,
                adapters,
            })
        }

        pub(crate) fn sample(&mut self) -> Vec<GpuTelemetry> {
            if self.adapters.is_empty() {
                self.adapters = enumerate_dxgi_adapters();
            }
            if self.adapters.is_empty() {
                return Vec::new();
            }

            // SAFETY: valid open PDH query handle.
            let collected = unsafe { PdhCollectQueryData(self.query) };
            if collected != 0 {
                return Vec::new();
            }

            let dedicated_raw =
                read_counter_samples(self.dedicated_counter, PDH_FMT_LARGE, |item| {
                    // SAFETY: requested `PDH_FMT_LARGE`.
                    let value = unsafe { item.FmtValue.Anonymous.largeValue };
                    u64::try_from(value).ok()
                });
            let shared_raw = read_counter_samples(self.shared_counter, PDH_FMT_LARGE, |item| {
                // SAFETY: requested `PDH_FMT_LARGE`.
                let value = unsafe { item.FmtValue.Anonymous.largeValue };
                u64::try_from(value).ok()
            });
            let engine_raw = read_counter_samples(self.engine_counter, PDH_FMT_DOUBLE, |item| {
                // SAFETY: requested `PDH_FMT_DOUBLE`.
                let value = unsafe { item.FmtValue.Anonymous.doubleValue };
                (value.is_finite() && value >= 0.0).then_some(value)
            });

            let dedicated_refs: Vec<(&str, u64)> = dedicated_raw
                .iter()
                .map(|(s, v)| (s.as_str(), *v))
                .collect();
            let shared_refs: Vec<(&str, u64)> =
                shared_raw.iter().map(|(s, v)| (s.as_str(), *v)).collect();
            let engine_refs: Vec<(&str, f64)> =
                engine_raw.iter().map(|(s, v)| (s.as_str(), *v)).collect();

            let dedicated_by_luid = aggregate_pdh_memory(&dedicated_refs);
            let shared_by_luid = aggregate_pdh_memory(&shared_refs);
            let util_by_luid = aggregate_pdh_utilization(&engine_refs);

            self.adapters
                .iter()
                .enumerate()
                .map(|(index, adapter)| {
                    let (vram_used_bytes, vram_total_bytes) = select_vram_totals(
                        adapter.dedicated_video_memory,
                        adapter.shared_system_memory,
                        dedicated_by_luid.get(&adapter.luid).copied(),
                        shared_by_luid.get(&adapter.luid).copied(),
                    );
                    GpuTelemetry {
                        index,
                        name: adapter.name.clone(),
                        vendor: adapter.vendor.clone(),
                        vram_used_bytes,
                        vram_total_bytes,
                        utilization_percent: util_by_luid.get(&adapter.luid).copied(),
                        temperature_c: None,
                        power_watts: None,
                        power_limit_watts: None,
                    }
                })
                .collect()
        }
    }
}

#[cfg(windows)]
pub(crate) use win::WindowsGpuMonitor;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::telemetry::system::merge_gpu_telemetry;

    #[test]
    fn parses_pdh_luids_and_engine_keys() {
        assert_eq!(
            parse_pdh_luid("luid_0x00000000_0x0001062d_phys_0"),
            Some((0, 0x1062d))
        );
        assert_eq!(
            parse_pdh_luid("LUID_0x00000001_0xABCDEF12_phys_0"),
            Some((1, 0xabcdef12))
        );
        assert_eq!(parse_pdh_luid("invalid_instance"), None);

        assert_eq!(
            parse_pdh_engine_key(
                "pid_10748_luid_0x00000000_0x0001062d_phys_0_eng_10_engtype_video codec 0"
            ),
            Some((0, 0x1062d, 0, 10))
        );
    }

    #[test]
    fn aggregates_memory_and_task_manager_gpu_utilization() {
        let mem = aggregate_pdh_memory(&[
            ("luid_0x00000000_0x0001062d_phys_0", 4096),
            ("luid_0x00000000_0x00012ebf_phys_0", 0),
        ]);
        assert_eq!(mem.get(&(0, 0x1062d)), Some(&4096));
        assert_eq!(mem.get(&(0, 0x12ebf)), Some(&0));

        // Multi-PID sharing same engine 2 sums across PIDs, then max across engines applies.
        let util = aggregate_pdh_utilization(&[
            (
                "pid_100_luid_0x00000000_0x0001062d_phys_0_eng_0_engtype_3d",
                12.5,
            ),
            (
                "pid_200_luid_0x00000000_0x0001062d_phys_0_eng_0_engtype_3d",
                5.0,
            ),
            (
                "pid_100_luid_0x00000000_0x0001062d_phys_0_eng_2_engtype_compute 0",
                60.0,
            ),
            (
                "pid_200_luid_0x00000000_0x0001062d_phys_0_eng_2_engtype_compute 0",
                55.0,
            ),
            (
                "pid_300_luid_0x00000000_0x00012ebf_phys_0_eng_0_engtype_3d",
                -1.0,
            ),
        ]);
        // eng_0 = 17.5, eng_2 = 115.0 -> clamped to 100.0
        assert_eq!(util.get(&(0, 0x1062d)), Some(&100.0));
        assert!(!util.contains_key(&(0, 0x12ebf)));
    }

    #[test]
    fn selects_dedicated_or_combined_vram_totals_and_merges_hybrids() {
        let gib = 1024 * 1024 * 1024;
        assert_eq!(
            select_vram_totals(96 * gib, 32 * gib, Some(75 * gib), Some(8 * gib)),
            (Some(75 * gib), Some(96 * gib))
        );
        assert_eq!(
            select_vram_totals(
                128 * 1024 * 1024,
                16 * gib,
                Some(64 * 1024 * 1024),
                Some(2 * gib)
            ),
            (
                Some(2 * gib + 64 * 1024 * 1024),
                Some(16 * gib + 128 * 1024 * 1024)
            )
        );

        let merged = merge_gpu_telemetry(
            vec![GpuTelemetry {
                index: 0,
                name: "RTX".into(),
                vendor: "nvidia".into(),
                vram_used_bytes: Some(1000),
                vram_total_bytes: Some(2000),
                utilization_percent: Some(50.0),
                temperature_c: Some(60.0),
                power_watts: Some(200.0),
                power_limit_watts: None,
            }],
            vec![
                GpuTelemetry {
                    index: 0,
                    name: "RTX DXGI".into(),
                    vendor: "nvidia".into(),
                    vram_used_bytes: Some(900),
                    vram_total_bytes: Some(2000),
                    utilization_percent: Some(45.0),
                    temperature_c: None,
                    power_watts: None,
                    power_limit_watts: None,
                },
                GpuTelemetry {
                    index: 1,
                    name: "Radeon iGPU".into(),
                    vendor: "amd".into(),
                    vram_used_bytes: Some(400),
                    vram_total_bytes: Some(800),
                    utilization_percent: Some(10.0),
                    temperature_c: None,
                    power_watts: None,
                    power_limit_watts: None,
                },
            ],
        );
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].name, "RTX");
        assert_eq!(merged[1].index, 1);
        assert_eq!(merged[1].name, "Radeon iGPU");
    }

    #[cfg(windows)]
    #[test]
    fn windows_gpu_monitor_collects_live_dxgi_and_pdh_telemetry() {
        let Some(mut monitor) = WindowsGpuMonitor::new() else {
            return;
        };
        std::thread::sleep(std::time::Duration::from_millis(50));
        let gpus = monitor.sample();
        if !gpus.is_empty() {
            assert!(gpus.iter().any(|gpu| gpu.vram_total_bytes.is_some()));
        }
    }
}
