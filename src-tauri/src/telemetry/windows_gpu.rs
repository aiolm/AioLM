//! Vendor-agnostic Windows live GPU telemetry via DXGI adapter enumeration
//! and Windows Performance Data Helper (PDH) GPU counters.
//!
//! The PDH parsing helpers are plain functions so their tests run on every
//! platform; only the Windows build calls them outside tests.
#![cfg_attr(not(windows), allow(dead_code))]

#[cfg(any(windows, test))]
use super::system::GpuTelemetry;
use super::system::LocalMemoryKind;
use std::collections::HashMap;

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

/// The process ID of a `GPU Process Memory` instance
/// (`pid_<pid>_luid_<high>_<low>_phys_<n>`).
pub(crate) fn parse_pdh_pid(instance: &str) -> Option<u32> {
    let mut tokens = instance.split('_');
    tokens
        .next()
        .filter(|token| token.eq_ignore_ascii_case("pid"))?;
    tokens.next()?.parse().ok()
}

/// Per-process memory summed over every adapter and segment instance the
/// process holds.
pub(crate) fn aggregate_pdh_process_memory(samples: &[(String, u64)]) -> HashMap<u32, u64> {
    let mut out = HashMap::new();
    for (instance, bytes) in samples {
        let Some(pid) = parse_pdh_pid(instance) else {
            continue;
        };
        let entry = out.entry(pid).or_insert(0_u64);
        *entry = entry.saturating_add(*bytes);
    }
    out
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

/// One adapter's memory as Windows reports it: the DXGI adapter description,
/// DXCore's integrated flag, and the PDH `GPU Adapter Memory` usage counters
/// for the adapter's LUID.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct AdapterMemoryReport {
    /// DXCore `IsIntegrated`; `None` when DXCore does not answer for the LUID.
    pub integrated: Option<bool>,
    /// `DXGI_ADAPTER_DESC1::DedicatedVideoMemory`.
    pub dedicated_video_memory: u64,
    /// `DXGI_ADAPTER_DESC1::DedicatedSystemMemory`.
    pub dedicated_system_memory: u64,
    /// `DXGI_ADAPTER_DESC1::SharedSystemMemory`: the adapter's shared limit.
    pub shared_system_memory: u64,
    /// PDH `Dedicated Usage`; `None` when the adapter has no counter instance.
    pub dedicated_usage: Option<u64>,
    /// PDH `Shared Usage`; `None` when the adapter has no counter instance.
    pub shared_usage: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct AdapterMemoryReading {
    pub kind: LocalMemoryKind,
    pub local_used_bytes: Option<u64>,
    pub local_total_bytes: Option<u64>,
    pub additional_dedicated_system_bytes: Option<u64>,
    pub shared_used_bytes: Option<u64>,
    pub shared_limit_bytes: Option<u64>,
}

/// Keep the adapter's two size fields separate. Dedicated system memory is
/// assigned to this adapter at boot. An integrated adapter's video memory
/// field alone leaves the backing memory unknown. A host-wide difference
/// between installed and visible RAM cannot identify either region.
///
/// The adapter-wide dedicated counter and a single reported dedicated capacity
/// describe the same scope. That pairing does not identify the physical backing.
pub(crate) fn classify_adapter_memory(
    vendor: &str,
    report: AdapterMemoryReport,
) -> AdapterMemoryReading {
    const INTEL_COMPATIBILITY_VIDEO_BYTES: u64 = 128 * 1024 * 1024;
    let intel_compatibility_size = vendor == "intel"
        && report.integrated == Some(true)
        && report.dedicated_video_memory == INTEL_COMPATIBILITY_VIDEO_BYTES;
    let video = (report.dedicated_video_memory > 0 && !intel_compatibility_size)
        .then_some(report.dedicated_video_memory);
    let system = (report.dedicated_system_memory > 0).then_some(report.dedicated_system_memory);
    let (kind, local_total_bytes, additional_dedicated_system_bytes) = match (video, system) {
        (Some(video), Some(system)) => (LocalMemoryKind::Unknown, Some(video), Some(system)),
        (Some(video), None) if report.integrated == Some(false) => {
            (LocalMemoryKind::Dedicated, Some(video), None)
        }
        (Some(video), None) => (LocalMemoryKind::Reported, Some(video), None),
        (None, Some(system)) => (LocalMemoryKind::Reserved, Some(system), None),
        (None, None) if report.integrated == Some(true) => (LocalMemoryKind::None, None, None),
        (None, None) => (LocalMemoryKind::Unknown, None, None),
    };
    let local_used_bytes = match (kind, local_total_bytes) {
        (
            LocalMemoryKind::Dedicated | LocalMemoryKind::Reserved | LocalMemoryKind::Reported,
            Some(total),
        ) if report.dedicated_video_memory == 0 || report.dedicated_system_memory == 0 => {
            report.dedicated_usage.filter(|&used| used <= total)
        }
        _ => None,
    };
    AdapterMemoryReading {
        kind,
        local_used_bytes,
        local_total_bytes,
        additional_dedicated_system_bytes,
        shared_used_bytes: report.shared_usage,
        shared_limit_bytes: (report.shared_system_memory > 0)
            .then_some(report.shared_system_memory),
    }
}

/// The session key for a Windows adapter: its LUID, stable until reboot.
pub(crate) fn luid_device_key(luid: (u32, u32)) -> String {
    format!("luid:{:08x}_{:08x}", luid.0, luid.1)
}

#[cfg(any(windows, test))]
fn nvidia_pci_location(device_key: &str) -> Option<&str> {
    let (_, location) = device_key.strip_prefix("pci:")?.split_once(':')?;
    Some(location)
}

/// Windows supplies the bus, device and function but not a PCI segment.
/// Keep readings unassigned when either source lists that location twice.
#[cfg(any(windows, test))]
fn supplement_nvidia_shared_memory<'a>(
    nvidia: &mut [GpuTelemetry],
    windows: impl IntoIterator<Item = (&'a str, &'a GpuTelemetry)>,
) {
    let mut windows_by_location = HashMap::new();
    for (location, reading) in windows {
        windows_by_location
            .entry(location)
            .and_modify(|entry| *entry = None)
            .or_insert(Some(reading));
    }
    for index in 0..nvidia.len() {
        let Some(location) = nvidia_pci_location(&nvidia[index].device_key) else {
            continue;
        };
        let Some(Some(reading)) = windows_by_location.get(location) else {
            continue;
        };
        if nvidia
            .iter()
            .filter(|gpu| nvidia_pci_location(&gpu.device_key) == Some(location))
            .count()
            != 1
        {
            continue;
        }
        nvidia[index].shared_used_bytes = reading.shared_used_bytes;
        nvidia[index].shared_limit_bytes = reading.shared_limit_bytes;
    }
}

/// Computes Watts from monotonic `(energy_uJ, timestamp_uS)` counter snapshots.
#[cfg(any(windows, test))]
pub(crate) fn compute_energy_delta_watts(prev: (u64, u64), curr: (u64, u64)) -> Option<f64> {
    let d_energy = curr.0.checked_sub(prev.0)?;
    let d_time = curr.1.checked_sub(prev.1)?;
    if d_time == 0 {
        return None;
    }
    // uJ / us == W.
    let watts = (d_energy as f64) / (d_time as f64);
    (watts.is_finite() && (0.0..=5_000.0).contains(&watts)).then_some(watts)
}

#[cfg(any(windows, test))]
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct VendorSensorIdentity {
    pub luid: Option<(u32, u32)>,
    pub device_id: Option<u32>,
    pub sub_sys_id: Option<u32>,
    pub name: Option<String>,
}

#[cfg(any(windows, test))]
pub(crate) fn match_vendor_sensor_index(
    adapter_luid: (u32, u32),
    adapter_device_id: u32,
    adapter_sub_sys_id: u32,
    adapter_name: &str,
    vendor_local_index: usize,
    candidates: &[VendorSensorIdentity],
    claimed: &mut [bool],
) -> Option<usize> {
    if let Some(idx) = candidates
        .iter()
        .enumerate()
        .position(|(i, c)| !claimed.get(i).copied().unwrap_or(true) && c.luid == Some(adapter_luid))
    {
        claimed[idx] = true;
        return Some(idx);
    }

    if adapter_device_id != 0 && adapter_sub_sys_id != 0 {
        if let Some(idx) = candidates.iter().enumerate().position(|(i, c)| {
            !claimed.get(i).copied().unwrap_or(true)
                && c.device_id == Some(adapter_device_id)
                && c.sub_sys_id == Some(adapter_sub_sys_id)
        }) {
            claimed[idx] = true;
            return Some(idx);
        }
    }

    if adapter_device_id != 0 {
        if let Some(idx) = candidates.iter().enumerate().position(|(i, c)| {
            !claimed.get(i).copied().unwrap_or(true) && c.device_id == Some(adapter_device_id)
        }) {
            claimed[idx] = true;
            return Some(idx);
        }
    }

    let norm_adapter = adapter_name.trim().to_ascii_lowercase();
    if !norm_adapter.is_empty() {
        if let Some(idx) = candidates.iter().enumerate().position(|(i, c)| {
            if claimed.get(i).copied().unwrap_or(true) {
                return false;
            }
            c.name.as_deref().is_some_and(|n| {
                let norm = n.trim().to_ascii_lowercase();
                !norm.is_empty()
                    && (norm == norm_adapter
                        || norm.contains(&norm_adapter)
                        || norm_adapter.contains(&norm))
            })
        }) {
            claimed[idx] = true;
            return Some(idx);
        }
    }

    if vendor_local_index < candidates.len()
        && !claimed.get(vendor_local_index).copied().unwrap_or(true)
    {
        claimed[vendor_local_index] = true;
        return Some(vendor_local_index);
    }

    None
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::ffi::{c_void, CStr};
    use std::sync::{Mutex, OnceLock};
    use windows_sys::core::GUID;
    use windows_sys::Wdk::Graphics::Direct3D::{
        D3DKMTCloseAdapter, D3DKMTOpenAdapterFromLuid, D3DKMTQueryAdapterInfo,
        D3DKMT_ADAPTERADDRESS, D3DKMT_CLOSEADAPTER, D3DKMT_OPENADAPTERFROMLUID,
        D3DKMT_QUERYADAPTERINFO, KMTQAITYPE_ADAPTERADDRESS,
    };
    use windows_sys::Win32::Foundation::{FreeLibrary, HMODULE, LUID};
    use windows_sys::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
    use windows_sys::Win32::System::Performance::{
        PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW,
        PdhGetFormattedCounterValue, PdhOpenQueryW, PDH_CSTATUS_NEW_DATA, PDH_CSTATUS_VALID_DATA,
        PDH_FMT, PDH_FMT_COUNTERVALUE, PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE, PDH_FMT_LARGE,
        PDH_FMT_LONG, PDH_HCOUNTER, PDH_HQUERY, PDH_MORE_DATA,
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
        nvidia_pci_location: Option<String>,
        device_id: u32,
        sub_sys_id: u32,
        dedicated_video_memory: u64,
        dedicated_system_memory: u64,
        shared_system_memory: u64,
        /// DXCore `IsIntegrated` for this LUID, when DXCore answers.
        integrated: Option<bool>,
    }

    fn query_adapter_pci_location(luid: Luid) -> Option<String> {
        let mut adapter = D3DKMT_OPENADAPTERFROMLUID {
            AdapterLuid: LUID {
                LowPart: luid.low_part,
                HighPart: luid.high_part,
            },
            hAdapter: 0,
        };
        // SAFETY: the initialized structure receives a handle on success.
        if unsafe { D3DKMTOpenAdapterFromLuid(&mut adapter) } != 0 {
            return None;
        }
        let mut address = D3DKMT_ADAPTERADDRESS::default();
        let mut query = D3DKMT_QUERYADAPTERINFO {
            hAdapter: adapter.hAdapter,
            Type: KMTQAITYPE_ADAPTERADDRESS,
            pPrivateDriverData: (&mut address as *mut D3DKMT_ADAPTERADDRESS).cast(),
            PrivateDriverDataSize: std::mem::size_of_val(&address) as u32,
        };
        // SAFETY: the query buffer is the documented size for ADAPTERADDRESS.
        // The handle remains valid until the query completes.
        let status = unsafe { D3DKMTQueryAdapterInfo(&mut query) };
        unsafe {
            D3DKMTCloseAdapter(&D3DKMT_CLOSEADAPTER {
                hAdapter: adapter.hAdapter,
            })
        };
        (status == 0
            && address.BusNumber < 256
            && address.DeviceNumber < 32
            && address.FunctionNumber < 8)
            .then(|| {
                format!(
                    "{:02x}:{:02x}.{:x}",
                    address.BusNumber, address.DeviceNumber, address.FunctionNumber
                )
            })
    }

    const IID_IDXCORE_ADAPTER_FACTORY: GUID = GUID {
        data1: 0x78ee_5945,
        data2: 0xc36e,
        data3: 0x4b13,
        data4: [0xa6, 0x69, 0x00, 0x5d, 0xd1, 0x1c, 0x0f, 0x06],
    };
    const IID_IDXCORE_ADAPTER: GUID = GUID {
        data1: 0xf0db_4c7f,
        data2: 0xfe5a,
        data3: 0x42a2,
        data4: [0xbd, 0x62, 0xf2, 0xa6, 0xcf, 0x6f, 0xc8, 0x3e],
    };
    /// `DXCoreAdapterProperty::IsIntegrated`.
    const DXCORE_PROPERTY_IS_INTEGRATED: u32 = 12;

    /// DXCore's `IsIntegrated` flag for each LUID, `None` where DXCore is
    /// unavailable (before Windows 10 1903) or does not know the adapter.
    fn query_dxcore_integrated(luids: &[(u32, u32)]) -> Vec<Option<bool>> {
        let unknown = vec![None; luids.len()];
        let dll = wide_z("dxcore.dll");
        // SAFETY: nul-terminated static library name. The module stays
        // loaded for the process lifetime: DXCore may keep internal state
        // past the factory's release, so it is not unloaded under it.
        let module = unsafe { LoadLibraryW(dll.as_ptr()) };
        if module.is_null() {
            return unknown;
        }
        // SAFETY: `module` is loaded; symbol name is nul-terminated ASCII.
        let Some(proc_fn) =
            (unsafe { GetProcAddress(module, c"DXCoreCreateAdapterFactory".as_ptr().cast()) })
        else {
            return unknown;
        };
        // SAFETY: `DXCoreCreateAdapterFactory` has `HRESULT (WINAPI *)(REFIID, void**)`.
        let create_factory: unsafe extern "system" fn(*const GUID, *mut *mut c_void) -> i32 =
            unsafe { std::mem::transmute(proc_fn) };
        let mut factory_ptr: *mut c_void = std::ptr::null_mut();
        let hr = unsafe { create_factory(&IID_IDXCORE_ADAPTER_FACTORY, &mut factory_ptr) };
        if hr < 0 || factory_ptr.is_null() {
            return unknown;
        }
        let factory = ComGuard(factory_ptr);

        luids
            .iter()
            .map(|&(high, low)| {
                let luid = Luid {
                    low_part: low,
                    high_part: high as i32,
                };
                let mut adapter_ptr: *mut c_void = std::ptr::null_mut();
                // SAFETY: slot 4 on `IDXCoreAdapterFactory` is `GetAdapterByLuid`.
                let hr = unsafe {
                    let get_by_luid: unsafe extern "system" fn(
                        *mut c_void,
                        *const Luid,
                        *const GUID,
                        *mut *mut c_void,
                    ) -> i32 = vtable_fn(factory.0, 4);
                    get_by_luid(factory.0, &luid, &IID_IDXCORE_ADAPTER, &mut adapter_ptr)
                };
                if hr < 0 || adapter_ptr.is_null() {
                    return None;
                }
                let adapter = ComGuard(adapter_ptr);
                // SAFETY: slots 5 and 6 on `IDXCoreAdapter` are
                // `IsPropertySupported` and `GetProperty`; `IsIntegrated` is a
                // one-byte bool.
                unsafe {
                    let is_supported: unsafe extern "system" fn(*mut c_void, u32) -> bool =
                        vtable_fn(adapter.0, 5);
                    if !is_supported(adapter.0, DXCORE_PROPERTY_IS_INTEGRATED) {
                        return None;
                    }
                    let get_property: unsafe extern "system" fn(
                        *mut c_void,
                        u32,
                        usize,
                        *mut c_void,
                    ) -> i32 = vtable_fn(adapter.0, 6);
                    let mut value = 0_u8;
                    let hr = get_property(
                        adapter.0,
                        DXCORE_PROPERTY_IS_INTEGRATED,
                        1,
                        (&mut value as *mut u8).cast(),
                    );
                    (hr >= 0).then_some(value != 0)
                }
            })
            .collect()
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
            let nvidia_pci_location = (vendor == "nvidia")
                .then(|| query_adapter_pci_location(desc.adapter_luid))
                .flatten();
            adapters.push(DxgiAdapterInfo {
                name,
                vendor,
                luid: (
                    desc.adapter_luid.high_part as u32,
                    desc.adapter_luid.low_part,
                ),
                nvidia_pci_location,
                device_id: desc.device_id,
                sub_sys_id: desc.sub_sys_id,
                dedicated_video_memory: desc.dedicated_video_memory as u64,
                dedicated_system_memory: desc.dedicated_system_memory as u64,
                shared_system_memory: desc.shared_system_memory as u64,
                integrated: None,
            });
        }
        let luids: Vec<(u32, u32)> = adapters.iter().map(|adapter| adapter.luid).collect();
        for (adapter, integrated) in adapters.iter_mut().zip(query_dxcore_integrated(&luids)) {
            adapter.integrated = integrated;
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

    pub(crate) struct WindowsCpuClockMonitor {
        query: PDH_HQUERY,
        frequency_counter: PDH_HCOUNTER,
    }

    unsafe impl Send for WindowsCpuClockMonitor {}

    impl Drop for WindowsCpuClockMonitor {
        fn drop(&mut self) {
            if !self.query.is_null() {
                unsafe { PdhCloseQuery(self.query) };
            }
        }
    }

    impl WindowsCpuClockMonitor {
        pub(crate) fn new() -> Option<Self> {
            let mut query: PDH_HQUERY = std::ptr::null_mut();
            if unsafe { PdhOpenQueryW(std::ptr::null(), 0, &mut query) } != 0 || query.is_null() {
                return None;
            }
            // The frequency counter already reports MHz. Its reading can
            // depend on the CPU and power driver, so it is not a nominal base
            // to scale by a separate performance counter.
            let Some(frequency_counter) =
                add_counter(query, r"\Processor Information(_Total)\Processor Frequency")
            else {
                unsafe { PdhCloseQuery(query) };
                return None;
            };
            Some(Self {
                query,
                frequency_counter,
            })
        }

        pub(crate) fn sample_mhz(&mut self) -> Option<u32> {
            if unsafe { PdhCollectQueryData(self.query) } != 0 {
                return None;
            }
            let mut value: PDH_FMT_COUNTERVALUE = unsafe { std::mem::zeroed() };
            let status = unsafe {
                PdhGetFormattedCounterValue(
                    self.frequency_counter,
                    PDH_FMT_LONG,
                    std::ptr::null_mut(),
                    &mut value,
                )
            };
            if status != 0
                || !matches!(value.CStatus, PDH_CSTATUS_VALID_DATA | PDH_CSTATUS_NEW_DATA)
            {
                return None;
            }
            let mhz = unsafe { value.Anonymous.longValue };
            (1..=20_000).contains(&mhz).then_some(mhz as u32)
        }
    }

    #[derive(Clone, Debug, Default)]
    struct VendorSensorReading {
        identity: VendorSensorIdentity,
        temperature_c: Option<f64>,
        power_watts: Option<f64>,
        power_limit_watts: Option<f64>,
    }

    fn parse_hex_u32(s: &str) -> Option<u32> {
        let trimmed = s.trim();
        let hex = trimmed
            .strip_prefix("0x")
            .or_else(|| trimmed.strip_prefix("0X"))
            .unwrap_or(trimmed);
        if hex.is_empty() {
            return None;
        }
        u32::from_str_radix(hex, 16).ok()
    }

    unsafe fn adlx_com_release(obj: *mut c_void) {
        if !obj.is_null() {
            let release: unsafe extern "system" fn(*mut c_void) -> i32 = vtable_fn(obj, 1);
            release(obj);
        }
    }

    unsafe fn read_adlx_cstr(obj: *mut c_void, slot: usize) -> Option<String> {
        let func: unsafe extern "system" fn(*mut c_void, *mut *const i8) -> i32 =
            vtable_fn(obj, slot);
        let mut ptr: *const i8 = std::ptr::null();
        let res = func(obj, &mut ptr);
        if res != 0 || ptr.is_null() {
            return None;
        }
        let s = CStr::from_ptr(ptr).to_string_lossy().trim().to_owned();
        (!s.is_empty()).then_some(s)
    }

    struct AdlxMonitor {
        _lib: LibraryGuard,
        terminate: Option<unsafe extern "C" fn() -> i32>,
        perf_services: *mut c_void,
        gpus: Vec<(*mut c_void, VendorSensorIdentity)>,
    }

    unsafe impl Send for AdlxMonitor {}

    impl Drop for AdlxMonitor {
        fn drop(&mut self) {
            unsafe {
                for (gpu, _) in self.gpus.drain(..) {
                    adlx_com_release(gpu);
                }
                if !self.perf_services.is_null() {
                    adlx_com_release(self.perf_services);
                    self.perf_services = std::ptr::null_mut();
                }
                if let Some(term) = self.terminate.take() {
                    term();
                }
            }
        }
    }

    impl AdlxMonitor {
        fn new() -> Option<Self> {
            let dll_w = wide_z("amdadlx64.dll");
            let module = unsafe { LoadLibraryW(dll_w.as_ptr()) };
            if module.is_null() {
                return None;
            }
            let lib = LibraryGuard(module);

            let query_ver_sym =
                unsafe { GetProcAddress(module, c"ADLXQueryFullVersion".as_ptr().cast()) };
            let init_sym = unsafe { GetProcAddress(module, c"ADLXInitialize".as_ptr().cast()) };
            let term_sym = unsafe { GetProcAddress(module, c"ADLXTerminate".as_ptr().cast()) };
            let (Some(init_fn_ptr), Some(term_fn_ptr)) = (init_sym, term_sym) else {
                return None;
            };

            let adlx_init = unsafe {
                std::mem::transmute::<
                    unsafe extern "system" fn() -> isize,
                    unsafe extern "C" fn(u64, *mut *mut c_void) -> i32,
                >(init_fn_ptr)
            };
            let adlx_terminate = unsafe {
                std::mem::transmute::<
                    unsafe extern "system" fn() -> isize,
                    unsafe extern "C" fn() -> i32,
                >(term_fn_ptr)
            };

            let mut full_ver: u64 = 1u64 << 48;
            if let Some(qv_ptr) = query_ver_sym {
                let qv = unsafe {
                    std::mem::transmute::<
                        unsafe extern "system" fn() -> isize,
                        unsafe extern "C" fn(*mut u64) -> i32,
                    >(qv_ptr)
                };
                let mut queried = 0u64;
                if unsafe { qv(&mut queried) } == 0 && queried != 0 {
                    full_ver = queried;
                }
            }

            let mut sys_ptr: *mut c_void = std::ptr::null_mut();
            let init_res = unsafe { adlx_init(full_ver, &mut sys_ptr) };
            // ADLX_OK = 0, ADLX_ALREADY_ENABLED = 1, ADLX_ALREADY_INITIALIZED = 2.
            if !matches!(init_res, 0..=2) || sys_ptr.is_null() {
                return None;
            }
            let terminate = (init_res == 0).then_some(adlx_terminate);

            let mut perf_services: *mut c_void = std::ptr::null_mut();
            let mut gpu_list: *mut c_void = std::ptr::null_mut();
            let mut gpus: Vec<(*mut c_void, VendorSensorIdentity)> = Vec::new();

            unsafe {
                // IADLXSystemVtbl: slot 1 = GetGPUs, slot 9 = GetPerformanceMonitoringServices.
                let get_gpus: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32 =
                    vtable_fn(sys_ptr, 1);
                let get_perf: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32 =
                    vtable_fn(sys_ptr, 9);

                if get_perf(sys_ptr, &mut perf_services) == 0
                    && !perf_services.is_null()
                    && get_gpus(sys_ptr, &mut gpu_list) == 0
                    && !gpu_list.is_null()
                {
                    // IADLXGPUListVtbl: slot 3 = Size, slot 11 = At_GPUList.
                    let size_fn: unsafe extern "system" fn(*mut c_void) -> u32 =
                        vtable_fn(gpu_list, 3);
                    let at_fn: unsafe extern "system" fn(
                        *mut c_void,
                        u32,
                        *mut *mut c_void,
                    ) -> i32 = vtable_fn(gpu_list, 11);
                    let count = size_fn(gpu_list).min(32);
                    for idx in 0..count {
                        let mut gpu_ptr: *mut c_void = std::ptr::null_mut();
                        if at_fn(gpu_list, idx, &mut gpu_ptr) == 0 && !gpu_ptr.is_null() {
                            // IADLXGPUVtbl: slot 3 VendorId, slot 7 Name, slot 14 DeviceId, slot 16 SubSystemId.
                            let vendor_str = read_adlx_cstr(gpu_ptr, 3);
                            let is_amd = vendor_str
                                .as_deref()
                                .and_then(parse_hex_u32)
                                .is_none_or(|vid| vid == 0x1002 || vid == 0x1022);
                            if !is_amd {
                                adlx_com_release(gpu_ptr);
                                continue;
                            }
                            let identity = VendorSensorIdentity {
                                luid: None,
                                device_id: read_adlx_cstr(gpu_ptr, 14)
                                    .as_deref()
                                    .and_then(parse_hex_u32),
                                sub_sys_id: read_adlx_cstr(gpu_ptr, 16)
                                    .as_deref()
                                    .and_then(parse_hex_u32),
                                name: read_adlx_cstr(gpu_ptr, 7),
                            };
                            gpus.push((gpu_ptr, identity));
                        }
                    }
                    adlx_com_release(gpu_list);
                }
            }

            if perf_services.is_null() || gpus.is_empty() {
                unsafe {
                    for (g, _) in gpus.drain(..) {
                        adlx_com_release(g);
                    }
                    adlx_com_release(perf_services);
                    if let Some(term) = terminate {
                        term();
                    }
                }
                return None;
            }

            Some(Self {
                _lib: lib,
                terminate,
                perf_services,
                gpus,
            })
        }

        fn sample(&mut self) -> Vec<VendorSensorReading> {
            let mut out = Vec::with_capacity(self.gpus.len());
            unsafe {
                // IADLXPerformanceMonitoringServicesVtbl: slot 18 = GetCurrentGPUMetrics.
                let get_metrics: unsafe extern "system" fn(
                    *mut c_void,
                    *mut c_void,
                    *mut *mut c_void,
                ) -> i32 = vtable_fn(self.perf_services, 18);

                for &(gpu_ptr, ref identity) in &self.gpus {
                    let mut metrics_ptr: *mut c_void = std::ptr::null_mut();
                    if get_metrics(self.perf_services, gpu_ptr, &mut metrics_ptr) != 0
                        || metrics_ptr.is_null()
                    {
                        out.push(VendorSensorReading {
                            identity: identity.clone(),
                            ..Default::default()
                        });
                        continue;
                    }

                    // IADLXGPUMetricsVtbl: slot 7 GPUTemperature, slot 8 GPUHotspotTemperature,
                    // slot 9 GPUPower, slot 10 GPUTotalBoardPower.
                    let get_temp: unsafe extern "system" fn(*mut c_void, *mut f64) -> i32 =
                        vtable_fn(metrics_ptr, 7);
                    let get_hotspot: unsafe extern "system" fn(*mut c_void, *mut f64) -> i32 =
                        vtable_fn(metrics_ptr, 8);
                    let get_power: unsafe extern "system" fn(*mut c_void, *mut f64) -> i32 =
                        vtable_fn(metrics_ptr, 9);
                    let get_board_power: unsafe extern "system" fn(*mut c_void, *mut f64) -> i32 =
                        vtable_fn(metrics_ptr, 10);

                    let read_metric =
                        |getter: unsafe extern "system" fn(*mut c_void, *mut f64) -> i32,
                         allow_zero: bool| {
                            let mut val = 0.0_f64;
                            let valid = getter(metrics_ptr, &mut val) == 0
                                && val.is_finite()
                                && if allow_zero { val >= 0.0 } else { val > 0.0 };
                            valid.then_some(val)
                        };

                    let temperature_c =
                        read_metric(get_temp, false).or_else(|| read_metric(get_hotspot, false));
                    let power_watts =
                        read_metric(get_board_power, true).or_else(|| read_metric(get_power, true));

                    adlx_com_release(metrics_ptr);
                    out.push(VendorSensorReading {
                        identity: identity.clone(),
                        temperature_c,
                        power_watts,
                        power_limit_watts: None,
                    });
                }
            }
            out
        }
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CtlApplicationId {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CtlInitArgs {
        size: u32,
        version: u8,
        app_version: u32,
        flags: u32,
        supported_version: u32,
        application_uid: CtlApplicationId,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CtlFirmwareVersion {
        major: u64,
        minor: u64,
        build: u64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CtlAdapterBdf {
        bus: u8,
        device: u8,
        function: u8,
    }

    #[repr(C)]
    struct CtlDeviceAdapterProperties {
        size: u32,
        version: u8,
        p_device_id: *mut c_void,
        device_id_size: u32,
        device_type: u32,
        supported_subfunction_flags: u32,
        driver_version: u64,
        firmware_version: CtlFirmwareVersion,
        pci_vendor_id: u32,
        pci_device_id: u32,
        rev_id: u32,
        num_eus_per_sub_slice: u32,
        num_sub_slices_per_slice: u32,
        num_slices: u32,
        name: [u8; 100],
        graphics_adapter_properties: u32,
        frequency: u32,
        pci_subsys_id: u16,
        pci_subsys_vendor_id: u16,
        adapter_bdf: CtlAdapterBdf,
        num_xe_cores: u32,
        reserved: [u8; 108],
    }

    impl Default for CtlDeviceAdapterProperties {
        fn default() -> Self {
            unsafe { std::mem::zeroed() }
        }
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CtlTempProperties {
        size: u32,
        version: u8,
        sensor_type: u32,
        max_temperature: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CtlPowerProperties {
        size: u32,
        version: u8,
        can_control: u8,
        default_limit: i32,
        min_limit: i32,
        max_limit: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CtlPowerEnergyCounter {
        size: u32,
        version: u8,
        energy: u64,
        timestamp: u64,
    }

    struct IgclAdapterSensors {
        identity: VendorSensorIdentity,
        temp_handles: Vec<*mut c_void>,
        power_handle: Option<*mut c_void>,
        power_limit_watts: Option<f64>,
        prev_energy: Option<(u64, u64)>,
    }

    struct IgclMonitor {
        _lib: LibraryGuard,
        api_handle: *mut c_void,
        ctl_close: unsafe extern "C" fn(*mut c_void) -> i32,
        temp_get_state: unsafe extern "C" fn(*mut c_void, *mut f64) -> i32,
        power_get_energy: unsafe extern "C" fn(*mut c_void, *mut CtlPowerEnergyCounter) -> i32,
        adapters: Vec<IgclAdapterSensors>,
    }

    unsafe impl Send for IgclMonitor {}

    impl Drop for IgclMonitor {
        fn drop(&mut self) {
            if !self.api_handle.is_null() {
                unsafe { (self.ctl_close)(self.api_handle) };
                self.api_handle = std::ptr::null_mut();
            }
        }
    }

    impl IgclMonitor {
        fn new() -> Option<Self> {
            let dll_w = wide_z("ControlLib.dll");
            let module = unsafe { LoadLibraryW(dll_w.as_ptr()) };
            if module.is_null() {
                return None;
            }
            let lib = LibraryGuard(module);

            macro_rules! sym {
                ($name:literal, $ty:ty) => {{
                    let p = (unsafe { GetProcAddress(module, $name.as_ptr().cast()) })?;
                    unsafe { std::mem::transmute::<unsafe extern "system" fn() -> isize, $ty>(p) }
                }};
            }

            let ctl_init = sym!(
                c"ctlInit",
                unsafe extern "C" fn(*mut CtlInitArgs, *mut *mut c_void) -> i32
            );
            let ctl_close = sym!(c"ctlClose", unsafe extern "C" fn(*mut c_void) -> i32);
            let ctl_enum_devices = sym!(
                c"ctlEnumerateDevices",
                unsafe extern "C" fn(*mut c_void, *mut u32, *mut *mut c_void) -> i32
            );
            let ctl_get_props = sym!(
                c"ctlGetDeviceProperties",
                unsafe extern "C" fn(*mut c_void, *mut CtlDeviceAdapterProperties) -> i32
            );
            let ctl_enum_temps = sym!(
                c"ctlEnumTemperatureSensors",
                unsafe extern "C" fn(*mut c_void, *mut u32, *mut *mut c_void) -> i32
            );
            let ctl_temp_props = sym!(
                c"ctlTemperatureGetProperties",
                unsafe extern "C" fn(*mut c_void, *mut CtlTempProperties) -> i32
            );
            let temp_get_state = sym!(
                c"ctlTemperatureGetState",
                unsafe extern "C" fn(*mut c_void, *mut f64) -> i32
            );
            let ctl_enum_power = sym!(
                c"ctlEnumPowerDomains",
                unsafe extern "C" fn(*mut c_void, *mut u32, *mut *mut c_void) -> i32
            );
            let ctl_power_props = sym!(
                c"ctlPowerGetProperties",
                unsafe extern "C" fn(*mut c_void, *mut CtlPowerProperties) -> i32
            );
            let power_get_energy = sym!(
                c"ctlPowerGetEnergyCounter",
                unsafe extern "C" fn(*mut c_void, *mut CtlPowerEnergyCounter) -> i32
            );

            let mut api_handle: *mut c_void = std::ptr::null_mut();
            let mut initialized = false;
            for flags in [1_u32, 0_u32] {
                let mut args = CtlInitArgs {
                    size: std::mem::size_of::<CtlInitArgs>() as u32,
                    version: 0,
                    app_version: (1_u32 << 16) | 1_u32,
                    flags,
                    supported_version: 0,
                    application_uid: CtlApplicationId::default(),
                };
                api_handle = std::ptr::null_mut();
                let rc = unsafe { ctl_init(&mut args, &mut api_handle) };
                if (rc == 0 || rc == 1) && !api_handle.is_null() {
                    initialized = true;
                    break;
                }
            }
            if !initialized {
                return None;
            }

            let mut dev_count = 0_u32;
            if unsafe { ctl_enum_devices(api_handle, &mut dev_count, std::ptr::null_mut()) } != 0
                || dev_count == 0
            {
                unsafe { ctl_close(api_handle) };
                return None;
            }
            let dev_count = dev_count.min(32);
            let mut dev_handles = vec![std::ptr::null_mut(); dev_count as usize];
            let mut actual_count = dev_count;
            if unsafe { ctl_enum_devices(api_handle, &mut actual_count, dev_handles.as_mut_ptr()) }
                != 0
            {
                unsafe { ctl_close(api_handle) };
                return None;
            }
            dev_handles.truncate(actual_count as usize);

            let mut adapters = Vec::new();
            for dev in dev_handles {
                if dev.is_null() {
                    continue;
                }
                let mut luid = Luid {
                    low_part: 0,
                    high_part: 0,
                };
                let mut props = CtlDeviceAdapterProperties {
                    size: std::mem::size_of::<CtlDeviceAdapterProperties>() as u32,
                    version: 0,
                    p_device_id: (&mut luid as *mut Luid).cast(),
                    device_id_size: std::mem::size_of::<Luid>() as u32,
                    ..Default::default()
                };
                if unsafe { ctl_get_props(dev, &mut props) } != 0 {
                    continue;
                }
                // device_type 1 == CTL_DEVICE_TYPE_GRAPHICS, Intel vendor == 0x8086.
                if props.device_type != 1 || props.pci_vendor_id != 0x8086 {
                    continue;
                }
                let name_end = props
                    .name
                    .iter()
                    .position(|&b| b == 0)
                    .unwrap_or(props.name.len());
                let name = String::from_utf8_lossy(&props.name[..name_end])
                    .trim()
                    .to_owned();
                let luid_pair = (luid.low_part != 0 || luid.high_part != 0)
                    .then_some((luid.high_part as u32, luid.low_part));
                let identity = VendorSensorIdentity {
                    luid: luid_pair,
                    device_id: (props.pci_device_id != 0).then_some(props.pci_device_id),
                    sub_sys_id: (props.pci_subsys_id != 0)
                        .then_some(u32::from(props.pci_subsys_id)),
                    name: (!name.is_empty()).then_some(name),
                };

                // Enumerate temperature handles (prefer GPU = 1, then GLOBAL = 0).
                let mut t_count = 0_u32;
                let mut gpu_temps = Vec::new();
                let mut global_temps = Vec::new();
                if unsafe { ctl_enum_temps(dev, &mut t_count, std::ptr::null_mut()) } == 0
                    && t_count > 0
                {
                    let mut raw_handles = vec![std::ptr::null_mut(); t_count.min(32) as usize];
                    let mut t_len = raw_handles.len() as u32;
                    if unsafe { ctl_enum_temps(dev, &mut t_len, raw_handles.as_mut_ptr()) } == 0 {
                        for th in raw_handles.into_iter().take(t_len as usize) {
                            if th.is_null() {
                                continue;
                            }
                            let mut tp = CtlTempProperties {
                                size: std::mem::size_of::<CtlTempProperties>() as u32,
                                version: 0,
                                ..Default::default()
                            };
                            if unsafe { ctl_temp_props(th, &mut tp) } == 0 {
                                match tp.sensor_type {
                                    1 => gpu_temps.push(th),
                                    0 => global_temps.push(th),
                                    _ => {}
                                }
                            }
                        }
                    }
                }
                let temp_handles = if !gpu_temps.is_empty() {
                    gpu_temps
                } else {
                    global_temps
                };

                // Enumerate power domains and prime initial energy snapshot.
                let mut p_count = 0_u32;
                let mut power_handle = None;
                let mut power_limit_watts = None;
                let mut prev_energy = None;
                if unsafe { ctl_enum_power(dev, &mut p_count, std::ptr::null_mut()) } == 0
                    && p_count > 0
                {
                    let mut raw_power = vec![std::ptr::null_mut(); p_count.min(16) as usize];
                    let mut p_len = raw_power.len() as u32;
                    if unsafe { ctl_enum_power(dev, &mut p_len, raw_power.as_mut_ptr()) } == 0 {
                        if let Some(&ph) = raw_power
                            .iter()
                            .take(p_len as usize)
                            .find(|&&h| !h.is_null())
                        {
                            power_handle = Some(ph);
                            let mut pp = CtlPowerProperties {
                                size: std::mem::size_of::<CtlPowerProperties>() as u32,
                                version: 0,
                                ..Default::default()
                            };
                            if unsafe { ctl_power_props(ph, &mut pp) } == 0 && pp.default_limit > 0
                            {
                                power_limit_watts = Some((pp.default_limit as f64) / 1000.0);
                            }
                            let mut energy = CtlPowerEnergyCounter {
                                size: std::mem::size_of::<CtlPowerEnergyCounter>() as u32,
                                version: 0,
                                ..Default::default()
                            };
                            if unsafe { power_get_energy(ph, &mut energy) } == 0 {
                                prev_energy = Some((energy.energy, energy.timestamp));
                            }
                        }
                    }
                }

                adapters.push(IgclAdapterSensors {
                    identity,
                    temp_handles,
                    power_handle,
                    power_limit_watts,
                    prev_energy,
                });
            }

            if adapters.is_empty() {
                unsafe { ctl_close(api_handle) };
                return None;
            }

            Some(Self {
                _lib: lib,
                api_handle,
                ctl_close,
                temp_get_state,
                power_get_energy,
                adapters,
            })
        }

        fn sample(&mut self) -> Vec<VendorSensorReading> {
            let mut out = Vec::with_capacity(self.adapters.len());
            for adapter in &mut self.adapters {
                let mut temp_max: Option<f64> = None;
                for &th in &adapter.temp_handles {
                    let mut temp = 0.0_f64;
                    if unsafe { (self.temp_get_state)(th, &mut temp) } == 0
                        && temp.is_finite()
                        && temp > 0.0
                    {
                        temp_max = Some(temp_max.map_or(temp, |cur| cur.max(temp)));
                    }
                }

                let mut power_watts = None;
                if let Some(ph) = adapter.power_handle {
                    let mut energy = CtlPowerEnergyCounter {
                        size: std::mem::size_of::<CtlPowerEnergyCounter>() as u32,
                        version: 0,
                        ..Default::default()
                    };
                    if unsafe { (self.power_get_energy)(ph, &mut energy) } == 0 {
                        let curr = (energy.energy, energy.timestamp);
                        if let Some(prev) = adapter.prev_energy.replace(curr) {
                            power_watts = compute_energy_delta_watts(prev, curr);
                        }
                    }
                }

                out.push(VendorSensorReading {
                    identity: adapter.identity.clone(),
                    temperature_c: temp_max,
                    power_watts,
                    power_limit_watts: adapter.power_limit_watts,
                });
            }
            out
        }
    }

    // ADLX and IGCL manage process-global driver/Level-Zero singletons whose
    // init/teardown and DLL lifetimes are not safe to race across instances.
    static SHARED_ADLX: OnceLock<Mutex<Option<AdlxMonitor>>> = OnceLock::new();
    static SHARED_IGCL: OnceLock<Mutex<Option<IgclMonitor>>> = OnceLock::new();

    fn sample_adlx_shared() -> Vec<VendorSensorReading> {
        let lock = SHARED_ADLX.get_or_init(|| Mutex::new(AdlxMonitor::new()));
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_mut().map(AdlxMonitor::sample).unwrap_or_default()
    }

    fn sample_igcl_shared() -> Vec<VendorSensorReading> {
        let lock = SHARED_IGCL.get_or_init(|| Mutex::new(IgclMonitor::new()));
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_mut().map(IgclMonitor::sample).unwrap_or_default()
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

        pub(crate) fn sample(&mut self, nvidia: &mut [GpuTelemetry]) -> Vec<GpuTelemetry> {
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

            let has_amd = self.adapters.iter().any(|a| a.vendor == "amd");
            let amd_readings = if has_amd {
                sample_adlx_shared()
            } else {
                Vec::new()
            };

            let has_intel = self.adapters.iter().any(|a| a.vendor == "intel");
            let intel_readings = if has_intel {
                sample_igcl_shared()
            } else {
                Vec::new()
            };

            let amd_ids: Vec<VendorSensorIdentity> =
                amd_readings.iter().map(|r| r.identity.clone()).collect();
            let mut amd_claimed = vec![false; amd_readings.len()];
            let intel_ids: Vec<VendorSensorIdentity> =
                intel_readings.iter().map(|r| r.identity.clone()).collect();
            let mut intel_claimed = vec![false; intel_readings.len()];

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

            let mut amd_idx = 0_usize;
            let mut intel_idx = 0_usize;

            let gpus: Vec<_> = self
                .adapters
                .iter()
                .enumerate()
                .map(|(index, adapter)| {
                    let memory = classify_adapter_memory(
                        &adapter.vendor,
                        AdapterMemoryReport {
                            integrated: adapter.integrated,
                            dedicated_video_memory: adapter.dedicated_video_memory,
                            dedicated_system_memory: adapter.dedicated_system_memory,
                            shared_system_memory: adapter.shared_system_memory,
                            dedicated_usage: dedicated_by_luid.get(&adapter.luid).copied(),
                            shared_usage: shared_by_luid.get(&adapter.luid).copied(),
                        },
                    );

                    let sensor = match adapter.vendor.as_str() {
                        "amd" => {
                            let local = amd_idx;
                            amd_idx += 1;
                            match_vendor_sensor_index(
                                adapter.luid,
                                adapter.device_id,
                                adapter.sub_sys_id,
                                &adapter.name,
                                local,
                                &amd_ids,
                                &mut amd_claimed,
                            )
                            .and_then(|i| amd_readings.get(i))
                        }
                        "intel" => {
                            let local = intel_idx;
                            intel_idx += 1;
                            match_vendor_sensor_index(
                                adapter.luid,
                                adapter.device_id,
                                adapter.sub_sys_id,
                                &adapter.name,
                                local,
                                &intel_ids,
                                &mut intel_claimed,
                            )
                            .and_then(|i| intel_readings.get(i))
                        }
                        _ => None,
                    };

                    let mut gpu = GpuTelemetry::new(
                        luid_device_key(adapter.luid),
                        index,
                        adapter.name.clone(),
                        adapter.vendor.clone(),
                    );
                    gpu.local_memory_kind = memory.kind;
                    gpu.local_used_bytes = memory.local_used_bytes;
                    gpu.local_total_bytes = memory.local_total_bytes;
                    gpu.additional_dedicated_system_bytes =
                        memory.additional_dedicated_system_bytes;
                    gpu.shared_used_bytes = memory.shared_used_bytes;
                    gpu.shared_limit_bytes = memory.shared_limit_bytes;
                    gpu.utilization_percent = util_by_luid.get(&adapter.luid).copied();
                    gpu.temperature_c = sensor.and_then(|s| s.temperature_c);
                    gpu.power_watts = sensor.and_then(|s| s.power_watts);
                    gpu.power_limit_watts = sensor.and_then(|s| s.power_limit_watts);
                    gpu
                })
                .collect();
            supplement_nvidia_shared_memory(
                nvidia,
                self.adapters
                    .iter()
                    .zip(&gpus)
                    .filter_map(|(adapter, gpu)| {
                        adapter
                            .nvidia_pci_location
                            .as_deref()
                            .map(|location| (location, gpu))
                    }),
            );
            gpus
        }
    }

    /// Dedicated GPU memory each process holds, from the WDDM per-process
    /// counters every GPU vendor's driver publishes. Shared GPU memory is
    /// system RAM and is left out so pinned host buffers that are also in a
    /// process's working set are not counted twice.
    pub(crate) struct ProcessGpuMemoryMonitor {
        query: PDH_HQUERY,
        dedicated: Option<PDH_HCOUNTER>,
    }

    // SAFETY: the PDH handles belong exclusively to this struct, which one
    // sampling thread owns at a time.
    unsafe impl Send for ProcessGpuMemoryMonitor {}

    impl Drop for ProcessGpuMemoryMonitor {
        fn drop(&mut self) {
            // SAFETY: `self.query` came from a successful `PdhOpenQueryW`.
            unsafe {
                PdhCloseQuery(self.query);
            }
        }
    }

    impl ProcessGpuMemoryMonitor {
        pub(crate) fn new() -> Option<Self> {
            let mut query: PDH_HQUERY = std::ptr::null_mut();
            // SAFETY: opening a live real-time PDH query.
            if unsafe { PdhOpenQueryW(std::ptr::null(), 0, &mut query) } != 0 || query.is_null() {
                return None;
            }
            // A system without the counter set has no WDDM GPU memory to read.
            let dedicated = add_counter(query, r"\GPU Process Memory(*)\Dedicated Usage");
            Some(Self { query, dedicated })
        }

        /// Dedicated bytes by process ID; `None` when collection fails.
        pub(crate) fn sample(&mut self) -> Option<HashMap<u32, u64>> {
            if self.dedicated.is_none() {
                return Some(HashMap::new());
            }
            // SAFETY: valid open PDH query handle.
            if unsafe { PdhCollectQueryData(self.query) } != 0 {
                return None;
            }
            let samples = read_counter_samples(self.dedicated, PDH_FMT_LARGE, |item| {
                // SAFETY: requested `PDH_FMT_LARGE`.
                let value = unsafe { item.FmtValue.Anonymous.largeValue };
                u64::try_from(value).ok()
            });
            Some(aggregate_pdh_process_memory(&samples))
        }
    }
}

#[cfg(windows)]
pub(crate) use win::{ProcessGpuMemoryMonitor, WindowsCpuClockMonitor, WindowsGpuMonitor};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supplements_each_nvidia_card_with_shared_memory_by_pci_location() {
        let mut nvidia = super::super::system::parse_nvidia_smi_csv(
            "0, Synthetic GeForce, 6144, 8192, 25, 40, 50, 100, 00000000:01:00.0\n\
             1, Synthetic GeForce, 4096, 8192, 50, 60, 70, 100, 00000000:03:00.0\n\
             2, Synthetic GeForce, 1024, 8192, 10, 35, 20, 100, 00000000:04:00.0\n",
        );
        let mut first = GpuTelemetry::new("luid:first", 1, "Synthetic GeForce", "nvidia");
        first.shared_used_bytes = Some(0);
        first.shared_limit_bytes = Some(8 << 30);
        first.local_used_bytes = Some(5 << 30);
        let mut second = GpuTelemetry::new("luid:second", 0, "Synthetic GeForce", "nvidia");
        second.shared_used_bytes = Some(1 << 30);

        supplement_nvidia_shared_memory(&mut nvidia, [("03:00.0", &second), ("01:00.0", &first)]);

        assert_eq!(nvidia[0].shared_used_bytes, Some(0));
        assert_eq!(nvidia[0].shared_limit_bytes, Some(8 << 30));
        assert_eq!(nvidia[0].local_used_bytes, Some(6 << 30));
        assert_eq!(nvidia[0].temperature_c, Some(40.0));
        assert_eq!(nvidia[1].shared_used_bytes, Some(1 << 30));
        assert_eq!(nvidia[1].shared_limit_bytes, None);
        assert_eq!(nvidia[2].shared_used_bytes, None);
    }

    #[test]
    fn leaves_shared_memory_unassigned_when_a_pci_location_is_ambiguous() {
        let mut nvidia = [
            GpuTelemetry::new("pci:0000:01:00.0", 0, "Synthetic GPU", "nvidia"),
            GpuTelemetry::new("pci:0001:01:00.0", 1, "Synthetic GPU", "nvidia"),
            GpuTelemetry::new("pci:0000:02:00.0", 2, "Synthetic GPU", "nvidia"),
        ];
        let mut reading = GpuTelemetry::new("luid:synthetic", 0, "Synthetic GPU", "nvidia");
        reading.shared_used_bytes = Some(1 << 30);
        supplement_nvidia_shared_memory(
            &mut nvidia,
            [
                ("01:00.0", &reading),
                ("02:00.0", &reading),
                ("02:00.0", &reading),
            ],
        );

        assert!(nvidia.iter().all(|gpu| gpu.shared_used_bytes.is_none()));
    }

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
    fn sums_dedicated_process_memory_by_pid_across_adapters() {
        assert_eq!(
            parse_pdh_pid("pid_10748_luid_0x00000000_0x0001062d_phys_0"),
            Some(10748)
        );
        assert_eq!(parse_pdh_pid("luid_0x00000000_0x0001062d_phys_0"), None);
        assert_eq!(parse_pdh_pid("pid_x_luid_0x0_0x1_phys_0"), None);
        let memory = aggregate_pdh_process_memory(&[
            ("pid_100_luid_0x00000000_0x0001062d_phys_0".into(), 4096),
            ("pid_100_luid_0x00000000_0x00012ebf_phys_0".into(), 1024),
            ("pid_200_luid_0x00000000_0x0001062d_phys_0".into(), 0),
            ("luid_0x00000000_0x0001062d_phys_0".into(), 99),
        ]);
        assert_eq!(memory.get(&100), Some(&5120));
        assert_eq!(memory.get(&200), Some(&0));
        assert_eq!(memory.len(), 2);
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
    fn classifies_adapter_memory_only_on_os_and_vendor_evidence() {
        let gib = 1024 * 1024 * 1024_u64;
        let mib = 1024 * 1024_u64;

        // Discrete: the dedicated counter and size count the card's own VRAM.
        let discrete = classify_adapter_memory(
            "amd",
            AdapterMemoryReport {
                integrated: Some(false),
                dedicated_video_memory: 16 * gib,
                shared_system_memory: 32 * gib,
                dedicated_usage: Some(5 * gib),
                shared_usage: Some(0),
                ..AdapterMemoryReport::default()
            },
        );
        assert_eq!(discrete.kind, LocalMemoryKind::Dedicated);
        assert_eq!(discrete.local_used_bytes, Some(5 * gib));
        assert_eq!(discrete.local_total_bytes, Some(16 * gib));
        assert_eq!(discrete.shared_used_bytes, Some(0));
        assert_eq!(discrete.shared_limit_bytes, Some(32 * gib));

        // Intel integrated: the 128 MiB dedicated size is a compatibility
        // value, so neither it nor the dedicated counter is shown, and the
        // shared counter is never added to anything.
        let intel = classify_adapter_memory(
            "intel",
            AdapterMemoryReport {
                integrated: Some(true),
                dedicated_video_memory: 128 * mib,
                shared_system_memory: 8 * gib,
                dedicated_usage: Some(64 * mib),
                shared_usage: Some(2 * gib),
                ..AdapterMemoryReport::default()
            },
        );
        assert_eq!(intel.kind, LocalMemoryKind::None);
        assert_eq!(intel.local_used_bytes, None);
        assert_eq!(intel.local_total_bytes, None);
        assert_eq!(intel.shared_used_bytes, Some(2 * gib));
        assert_eq!(intel.shared_limit_bytes, Some(8 * gib));

        // A single reported dedicated region can be paired per adapter even
        // when the driver does not identify its backing memory.
        for video in [512 * mib, 5 * gib, 6 * gib, 32 * gib] {
            let integrated = classify_adapter_memory(
                "amd",
                AdapterMemoryReport {
                    integrated: Some(true),
                    dedicated_video_memory: video,
                    dedicated_usage: Some(256 * mib),
                    shared_usage: Some(gib),
                    ..AdapterMemoryReport::default()
                },
            );
            assert_eq!(integrated.kind, LocalMemoryKind::Reported);
            assert_eq!(integrated.local_used_bytes, Some(256 * mib));
            assert_eq!(integrated.local_total_bytes, Some(video));
            assert_eq!(integrated.shared_used_bytes, Some(gib));
        }

        // The dedicated system field identifies an allocation for this adapter.
        let system_only = classify_adapter_memory(
            "amd",
            AdapterMemoryReport {
                dedicated_system_memory: 512 * mib,
                dedicated_usage: Some(0),
                ..AdapterMemoryReport::default()
            },
        );
        assert_eq!(system_only.kind, LocalMemoryKind::Reserved);
        assert_eq!(system_only.local_total_bytes, Some(512 * mib));
        assert_eq!(system_only.local_used_bytes, Some(0));
        assert_eq!(system_only.shared_limit_bytes, None);

        // Without DXCore the size remains driver-reported and missing usage stays missing.
        let no_dxcore = classify_adapter_memory(
            "nvidia",
            AdapterMemoryReport {
                integrated: None,
                dedicated_video_memory: 8 * gib,
                ..AdapterMemoryReport::default()
            },
        );
        assert_eq!(no_dxcore.kind, LocalMemoryKind::Reported);
        assert_eq!(no_dxcore.local_total_bytes, Some(8 * gib));
        assert_eq!(no_dxcore.local_used_bytes, None);
        assert_eq!(no_dxcore.shared_used_bytes, None);

        assert_eq!(luid_device_key((0, 0x1_2345)), "luid:00000000_00012345");
    }

    #[test]
    fn reported_capacities_survive_when_dedicated_usage_cannot_be_paired() {
        let gib = 1_u64 << 30;
        let mib = 1_u64 << 20;
        let mixed = AdapterMemoryReport {
            integrated: Some(false),
            dedicated_video_memory: 8 * gib,
            dedicated_system_memory: 2 * gib,
            dedicated_usage: Some(3 * gib),
            ..AdapterMemoryReport::default()
        };
        for integrated in [Some(false), Some(true), None] {
            let reading = classify_adapter_memory(
                "amd",
                AdapterMemoryReport {
                    integrated,
                    ..mixed
                },
            );
            assert_eq!(reading.kind, LocalMemoryKind::Unknown);
            assert_eq!(reading.local_total_bytes, Some(8 * gib));
            assert_eq!(reading.additional_dedicated_system_bytes, Some(2 * gib));
            assert_eq!(reading.local_used_bytes, None);
        }

        let intel = classify_adapter_memory(
            "intel",
            AdapterMemoryReport {
                integrated: Some(true),
                dedicated_video_memory: 128 * mib,
                dedicated_system_memory: gib,
                dedicated_usage: Some(256 * mib),
                ..AdapterMemoryReport::default()
            },
        );
        assert_eq!(intel.kind, LocalMemoryKind::Reserved);
        assert_eq!(intel.local_total_bytes, Some(gib));
        assert_eq!(intel.local_used_bytes, None);

        let out_of_range = classify_adapter_memory(
            "amd",
            AdapterMemoryReport {
                dedicated_system_memory: 0,
                dedicated_usage: Some(9 * gib),
                ..mixed
            },
        );
        assert_eq!(out_of_range.kind, LocalMemoryKind::Dedicated);
        assert_eq!(out_of_range.local_total_bytes, Some(8 * gib));
        assert_eq!(out_of_range.local_used_bytes, None);
    }

    #[cfg(windows)]
    #[test]
    fn windows_gpu_monitor_collects_live_dxgi_and_pdh_telemetry() {
        let Some(mut monitor) = WindowsGpuMonitor::new() else {
            return;
        };
        std::thread::sleep(std::time::Duration::from_millis(50));
        let gpus = monitor.sample(&mut []);
        if !gpus.is_empty() {
            assert!(gpus.iter().all(|gpu| gpu.device_key.starts_with("luid:")));
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_cpu_clock_monitor_does_not_panic() {
        let Some(mut monitor) = WindowsCpuClockMonitor::new() else {
            return;
        };
        std::thread::sleep(std::time::Duration::from_millis(20));
        if let Some(mhz) = monitor.sample_mhz() {
            assert!(mhz > 0 && mhz <= 20_000);
        }
    }

    #[test]
    fn computes_energy_delta_and_sensor_matching() {
        // +25,000,000 uJ over +500,000 us = 50.0 W.
        let watts = compute_energy_delta_watts((1_000_000, 2_000_000), (26_000_000, 2_500_000));
        assert!((watts.unwrap() - 50.0).abs() < 1e-6);
        assert_eq!(compute_energy_delta_watts((100, 200), (50, 300)), None);
        assert_eq!(compute_energy_delta_watts((100, 200), (200, 200)), None);

        let candidates = [
            VendorSensorIdentity {
                luid: Some((0, 0x2000)),
                device_id: Some(0x744c),
                sub_sys_id: Some(0x1111),
                name: Some("Synthetic GPU A".into()),
            },
            VendorSensorIdentity {
                luid: None,
                device_id: Some(0x744c),
                sub_sys_id: Some(0x2222),
                name: Some("Synthetic GPU B".into()),
            },
        ];
        let mut claimed = vec![false; candidates.len()];
        assert_eq!(
            match_vendor_sensor_index(
                (0, 0x2000),
                0x744c,
                0x1111,
                "Synthetic GPU A",
                1,
                &candidates,
                &mut claimed
            ),
            Some(0)
        );
        assert_eq!(
            match_vendor_sensor_index(
                (0, 0x9999),
                0x744c,
                0x2222,
                "Other",
                0,
                &candidates,
                &mut claimed
            ),
            Some(1)
        );
        assert_eq!(
            match_vendor_sensor_index(
                (0, 0x9999),
                0x744c,
                0x2222,
                "Other",
                0,
                &candidates,
                &mut claimed
            ),
            None
        );
    }
}
