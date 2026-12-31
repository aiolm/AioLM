//! macOS host telemetry helpers (Mach CPU/RAM, Intel CPU clock, Metal budget,
//! and Apple Silicon `IOReport`/`IOHID`/`AppleSMC` power, clock, and temperature).
//!
//! Uses direct OS/framework FFI (`libc::dlopen` for optional private/system
//! dylibs) with strict Rust 2021 compatibility and zero new crate dependencies.

#[cfg(any(all(target_os = "macos", target_arch = "aarch64"), test))]
use std::time::Duration;

#[cfg(any(target_os = "macos", test))]
pub(crate) fn compute_mach_cpu_percent(prev: (u64, u64), curr: (u64, u64)) -> Option<f64> {
    let d_busy = curr.0.checked_sub(prev.0)?;
    let d_total = curr.1.checked_sub(prev.1)?;
    if d_total == 0 {
        return None;
    }
    Some(((d_busy as f64) / (d_total as f64) * 100.0).clamp(0.0, 100.0))
}

#[cfg(any(target_os = "macos", test))]
#[allow(clippy::too_many_arguments)]
pub(crate) fn compute_macos_ram_used_bytes(
    active: u64,
    inactive: u64,
    wire: u64,
    speculative: u64,
    compressor: u64,
    purgeable: u64,
    external: u64,
    page_size: u64,
    total_bytes: u64,
) -> Option<u64> {
    if page_size == 0 || total_bytes == 0 {
        return None;
    }
    let pages = active
        .saturating_add(inactive)
        .saturating_add(wire)
        .saturating_add(speculative)
        .saturating_add(compressor)
        .saturating_sub(purgeable)
        .saturating_sub(external);
    Some(pages.saturating_mul(page_size).min(total_bytes))
}

#[cfg(any(all(target_os = "macos", target_arch = "aarch64"), test))]
pub(crate) fn compute_ioreport_watts(
    raw_energy: i64,
    unit: &str,
    elapsed: Duration,
) -> Option<f64> {
    if raw_energy < 0 {
        return None;
    }
    let secs = elapsed.as_secs_f64();
    if !secs.is_finite() || secs <= 0.0 {
        return None;
    }
    let scale = match unit.trim() {
        "mJ" => 1e3,
        "uJ" => 1e6,
        "nJ" => 1e9,
        _ => return None,
    };
    let watts = (raw_energy as f64) / secs / scale;
    (watts.is_finite() && watts >= 0.0).then_some(watts)
}

#[cfg(any(all(target_os = "macos", target_arch = "aarch64"), test))]
pub(crate) fn compute_dvfs_weighted_mhz(
    residencies: &[(&str, i64)],
    freqs_mhz: &[u32],
) -> Option<f64> {
    if freqs_mhz.is_empty() {
        return None;
    }
    let mut active_idx = 0usize;
    let mut weighted_sum = 0.0_f64;
    let mut active_ticks = 0.0_f64;

    for &(state, ticks) in residencies {
        let upper = state.trim().to_ascii_uppercase();
        if upper.is_empty()
            || upper.contains("IDLE")
            || upper.contains("DOWN")
            || upper.contains("OFF")
        {
            continue;
        }
        let Some(&freq_mhz) = freqs_mhz.get(active_idx).or_else(|| freqs_mhz.last()) else {
            break;
        };
        active_idx += 1;
        if ticks > 0 {
            let w = ticks as f64;
            weighted_sum += (freq_mhz as f64) * w;
            active_ticks += w;
        }
    }

    if active_ticks <= 0.0 {
        return None;
    }
    let avg = weighted_sum / active_ticks;
    (avg.is_finite() && avg > 0.0).then_some(avg)
}

#[cfg(any(all(target_os = "macos", target_arch = "aarch64"), test))]
pub(crate) fn normalize_pmgr_freqs_mhz(raw_freqs: &[u32]) -> Vec<u32> {
    let max_raw = raw_freqs.iter().copied().max().unwrap_or(0);
    let divisor = if max_raw > 10_000_000 {
        1_000_000
    } else if max_raw > 10_000 {
        1_000
    } else {
        1
    };
    raw_freqs
        .iter()
        .map(|&v| v / divisor)
        .filter(|&v| v > 0)
        .collect()
}

#[cfg(any(all(target_os = "macos", target_arch = "aarch64"), test))]
pub(crate) fn average_valid_temps(values: &[f64]) -> Option<f64> {
    let mut sum = 0.0_f64;
    let mut count = 0usize;
    for &t in values {
        if t.is_finite() && t > 10.0 && t <= 150.0 {
            sum += t;
            count += 1;
        }
    }
    (count > 0).then_some(sum / (count as f64))
}

#[cfg(any(all(target_os = "macos", target_arch = "aarch64"), test))]
pub(crate) fn decode_smc_temp(data_type: u32, bytes: &[u8]) -> Option<f64> {
    // FourCC `flt ` = 0x666c7420, `sp78` = 0x73703738.
    match &data_type.to_be_bytes() {
        b"flt " if bytes.len() >= 4 => {
            let val = f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as f64;
            (val.is_finite() && val > 10.0 && val <= 150.0).then_some(val)
        }
        b"sp78" if bytes.len() >= 2 => {
            let raw = i16::from_be_bytes([bytes[0], bytes[1]]);
            let val = (raw as f64) / 256.0;
            (val.is_finite() && val > 10.0 && val <= 150.0).then_some(val)
        }
        _ => None,
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::*;
    use std::ffi::{c_char, c_void};
    use std::mem::size_of;

    pub(crate) fn sample_cpu_percent(
        prev: Option<(u64, u64, u64)>,
    ) -> (Option<f64>, Option<(u64, u64, u64)>) {
        let mut cpu_load: libc::host_cpu_load_info_data_t = unsafe { std::mem::zeroed() };
        let mut count = libc::HOST_CPU_LOAD_INFO_COUNT;
        let rc = unsafe {
            #[allow(deprecated)]
            let host = libc::mach_host_self();
            libc::host_statistics(
                host,
                libc::HOST_CPU_LOAD_INFO,
                (&mut cpu_load as *mut libc::host_cpu_load_info_data_t).cast(),
                &mut count,
            )
        };
        if rc != libc::KERN_SUCCESS {
            return (None, None);
        }
        let user = cpu_load.cpu_ticks[libc::CPU_STATE_USER as usize] as u64;
        let system = cpu_load.cpu_ticks[libc::CPU_STATE_SYSTEM as usize] as u64;
        let idle = cpu_load.cpu_ticks[libc::CPU_STATE_IDLE as usize] as u64;
        let nice = cpu_load.cpu_ticks[libc::CPU_STATE_NICE as usize] as u64;
        let busy = user.saturating_add(system).saturating_add(nice);
        let total = busy.saturating_add(idle);
        let current = (busy, total, 0);
        let pct = prev.and_then(|p| compute_mach_cpu_percent((p.0, p.1), (current.0, current.1)));
        (pct, Some(current))
    }

    pub(crate) fn sample_ram_usage() -> (Option<u64>, Option<u64>) {
        let total = crate::hardware::memory::system_memory_bytes();
        let Some(total_bytes) = total else {
            return (None, None);
        };
        let mut stats: libc::vm_statistics64 = unsafe { std::mem::zeroed() };
        let mut count = libc::HOST_VM_INFO64_COUNT;
        let rc = unsafe {
            #[allow(deprecated)]
            let host = libc::mach_host_self();
            libc::host_statistics64(
                host,
                libc::HOST_VM_INFO64,
                (&mut stats as *mut libc::vm_statistics64).cast(),
                &mut count,
            )
        };
        if rc != libc::KERN_SUCCESS {
            return (None, total);
        }
        let page_size_raw = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
        if page_size_raw <= 0 {
            return (None, total);
        }
        let used = compute_macos_ram_used_bytes(
            stats.active_count as u64,
            stats.inactive_count as u64,
            stats.wire_count as u64,
            stats.speculative_count as u64,
            stats.compressor_page_count as u64,
            stats.purgeable_count as u64,
            stats.external_page_count as u64,
            page_size_raw as u64,
            total_bytes,
        );
        (used, total)
    }

    #[cfg(not(target_arch = "aarch64"))]
    pub(crate) fn sample_intel_cpu_freq_mhz() -> Option<u32> {
        let mut hz: u64 = 0;
        let mut size = size_of::<u64>();
        let rc = unsafe {
            libc::sysctlbyname(
                c"hw.cpufrequency".as_ptr(),
                (&mut hz as *mut u64).cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc != 0 || hz == 0 {
            return None;
        }
        let mhz = hz / 1_000_000;
        u32::try_from(mhz).ok().filter(|&v| v > 0)
    }

    pub(crate) fn metal_recommended_max_working_set_bytes() -> Option<u64> {
        static CACHED: std::sync::OnceLock<Option<u64>> = std::sync::OnceLock::new();
        *CACHED.get_or_init(query_metal_recommended_max_working_set_bytes)
    }

    fn query_metal_recommended_max_working_set_bytes() -> Option<u64> {
        type MtlCreateDeviceFn = unsafe extern "C" fn() -> *mut c_void;
        type SelRegisterFn = unsafe extern "C" fn(*const c_char) -> *mut c_void;
        type MsgSendU64Fn = unsafe extern "C" fn(*mut c_void, *mut c_void) -> u64;
        type MsgSendVoidFn = unsafe extern "C" fn(*mut c_void, *mut c_void);

        let metal_lib = unsafe {
            libc::dlopen(
                c"/System/Library/Frameworks/Metal.framework/Metal".as_ptr(),
                libc::RTLD_LAZY,
            )
        };
        if metal_lib.is_null() {
            return None;
        }
        let objc_lib =
            unsafe { libc::dlopen(c"/usr/lib/libobjc.A.dylib".as_ptr(), libc::RTLD_LAZY) };
        if objc_lib.is_null() {
            unsafe { libc::dlclose(metal_lib) };
            return None;
        }

        let result = (|| {
            let create_sym =
                unsafe { libc::dlsym(metal_lib, c"MTLCreateSystemDefaultDevice".as_ptr()) };
            let sel_sym = unsafe { libc::dlsym(objc_lib, c"sel_registerName".as_ptr()) };
            let send_sym = unsafe { libc::dlsym(objc_lib, c"objc_msgSend".as_ptr()) };
            if create_sym.is_null() || sel_sym.is_null() || send_sym.is_null() {
                return None;
            }
            let create_device =
                unsafe { std::mem::transmute::<*mut c_void, MtlCreateDeviceFn>(create_sym) };
            let sel_register =
                unsafe { std::mem::transmute::<*mut c_void, SelRegisterFn>(sel_sym) };
            let msg_send_u64 =
                unsafe { std::mem::transmute::<*mut c_void, MsgSendU64Fn>(send_sym) };
            let msg_send_void =
                unsafe { std::mem::transmute::<*mut c_void, MsgSendVoidFn>(send_sym) };

            let device = unsafe { create_device() };
            if device.is_null() {
                return None;
            }
            let sel_max = unsafe { sel_register(c"recommendedMaxWorkingSetSize".as_ptr()) };
            let sel_release = unsafe { sel_register(c"release".as_ptr()) };
            let bytes = if !sel_max.is_null() {
                unsafe { msg_send_u64(device, sel_max) }
            } else {
                0
            };
            if !sel_release.is_null() {
                unsafe { msg_send_void(device, sel_release) };
            }
            (bytes > 0).then_some(bytes)
        })();

        unsafe {
            libc::dlclose(objc_lib);
            libc::dlclose(metal_lib);
        }
        result
    }

    #[cfg(target_arch = "aarch64")]
    pub(crate) mod apple_silicon {
        use super::*;
        use std::ffi::{CStr, CString};
        use std::mem::MaybeUninit;
        use std::time::Instant;

        type CFAllocatorRef = *const c_void;
        type CFTypeRef = *const c_void;
        type CFStringRef = *const c_void;
        type CFDataRef = *const c_void;
        type CFArrayRef = *const c_void;
        type CFDictionaryRef = *const c_void;
        type CFMutableDictionaryRef = *mut c_void;
        type CFNumberRef = *const c_void;
        type IOReportSubscriptionRef = *const c_void;
        type IOHIDEventSystemClientRef = *const c_void;
        type IOHIDServiceClientRef = *const c_void;
        type IOHIDEventRef = *const c_void;

        const CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
        const CF_NUMBER_SINT32_TYPE: isize = 3;
        const K_HID_PAGE_APPLE_VENDOR: i32 = 0xff00;
        const K_HID_USAGE_TEMPERATURE: i32 = 0x0005;
        const K_IOHID_EVENT_TYPE_TEMPERATURE: i64 = 15;

        #[repr(C)]
        struct CFRange {
            location: isize,
            length: isize,
        }

        #[repr(C)]
        struct CFCallbackStub([u8; 0]);

        #[link(name = "CoreFoundation", kind = "framework")]
        extern "C" {
            static kCFTypeDictionaryKeyCallBacks: CFCallbackStub;
            static kCFTypeDictionaryValueCallBacks: CFCallbackStub;
            fn CFRelease(cf: CFTypeRef);
            fn CFGetTypeID(cf: CFTypeRef) -> usize;
            fn CFStringGetTypeID() -> usize;
            fn CFDataGetTypeID() -> usize;
            fn CFStringCreateWithBytes(
                alloc: CFAllocatorRef,
                bytes: *const u8,
                num_bytes: isize,
                encoding: u32,
                is_external: u8,
            ) -> CFStringRef;
            fn CFStringGetCString(
                the_string: CFStringRef,
                buffer: *mut c_char,
                buffer_size: isize,
                encoding: u32,
            ) -> u8;
            fn CFDataGetLength(the_data: CFDataRef) -> isize;
            fn CFDataGetBytes(the_data: CFDataRef, range: CFRange, buffer: *mut u8);
            fn CFArrayGetCount(the_array: CFArrayRef) -> isize;
            fn CFArrayGetValueAtIndex(the_array: CFArrayRef, idx: isize) -> *const c_void;
            fn CFDictionaryGetValue(the_dict: CFDictionaryRef, key: *const c_void)
                -> *const c_void;
            fn CFDictionaryCreateMutable(
                allocator: CFAllocatorRef,
                capacity: isize,
                key_callbacks: *const c_void,
                value_callbacks: *const c_void,
            ) -> CFMutableDictionaryRef;
            fn CFDictionarySetValue(
                the_dict: CFMutableDictionaryRef,
                key: *const c_void,
                value: *const c_void,
            );
            fn CFNumberCreate(
                allocator: CFAllocatorRef,
                the_type: isize,
                value_ptr: *const c_void,
            ) -> CFNumberRef;
        }

        #[link(name = "IOKit", kind = "framework")]
        extern "C" {
            fn IOServiceMatching(name: *const c_char) -> CFMutableDictionaryRef;
            fn IOServiceGetMatchingServices(
                main_port: u32,
                matching: CFDictionaryRef,
                existing: *mut u32,
            ) -> i32;
            fn IOIteratorNext(iterator: u32) -> u32;
            fn IOObjectRelease(obj: u32) -> u32;
            fn IORegistryEntryGetName(entry: u32, name: *mut c_char) -> i32;
            fn IORegistryEntryCreateCFProperties(
                entry: u32,
                properties: *mut CFMutableDictionaryRef,
                allocator: CFAllocatorRef,
                options: u32,
            ) -> i32;
            fn IOServiceOpen(device: u32, owning_task: u32, conn_type: u32, conn: *mut u32) -> i32;
            fn IOServiceClose(conn: u32) -> i32;
            fn IOConnectCallStructMethod(
                conn: u32,
                selector: u32,
                input: *const c_void,
                input_size: usize,
                output: *mut c_void,
                output_size: *mut usize,
            ) -> i32;
            fn IOHIDEventSystemClientCreate(alloc: CFAllocatorRef) -> IOHIDEventSystemClientRef;
            fn IOHIDEventSystemClientSetMatching(
                client: IOHIDEventSystemClientRef,
                match_dict: CFDictionaryRef,
            ) -> i32;
            fn IOHIDEventSystemClientCopyServices(client: IOHIDEventSystemClientRef) -> CFArrayRef;
            fn IOHIDServiceClientCopyProperty(
                service: IOHIDServiceClientRef,
                key: CFStringRef,
            ) -> CFTypeRef;
            fn IOHIDServiceClientCopyEvent(
                service: IOHIDServiceClientRef,
                event_type: i64,
                v1: i32,
                v2: i64,
            ) -> IOHIDEventRef;
            fn IOHIDEventGetFloatValue(event: IOHIDEventRef, field: i64) -> f64;
        }

        fn make_cfstr(s: &str) -> CFStringRef {
            unsafe {
                CFStringCreateWithBytes(
                    std::ptr::null(),
                    s.as_ptr(),
                    s.len() as isize,
                    CF_STRING_ENCODING_UTF8,
                    0,
                )
            }
        }

        fn read_cfstr(s: CFStringRef) -> Option<String> {
            if s.is_null() {
                return None;
            }
            let mut buf = [0 as c_char; 256];
            let ok = unsafe {
                CFStringGetCString(
                    s,
                    buf.as_mut_ptr(),
                    buf.len() as isize,
                    CF_STRING_ENCODING_UTF8,
                )
            };
            if ok == 0 {
                return None;
            }
            Some(
                unsafe { CStr::from_ptr(buf.as_ptr()) }
                    .to_string_lossy()
                    .into_owned(),
            )
        }

        fn cfdict_get_data(dict: CFDictionaryRef, key: &str) -> Option<Vec<u8>> {
            let k = make_cfstr(key);
            if k.is_null() {
                return None;
            }
            let val = unsafe { CFDictionaryGetValue(dict, k) };
            unsafe { CFRelease(k) };
            if val.is_null() {
                return None;
            }
            if unsafe { CFGetTypeID(val) != CFDataGetTypeID() } {
                return None;
            }
            let data_ref: CFDataRef = val;
            let len = unsafe { CFDataGetLength(data_ref) };
            if len <= 0 {
                return None;
            }
            let mut out = vec![0u8; len as usize];
            unsafe {
                CFDataGetBytes(
                    data_ref,
                    CFRange {
                        location: 0,
                        length: len,
                    },
                    out.as_mut_ptr(),
                );
            }
            Some(out)
        }

        fn parse_dvfs_table(bytes: &[u8]) -> Vec<u32> {
            let mut raw = Vec::new();
            for chunk in bytes.as_chunks::<8>().0 {
                raw.push(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
            }
            normalize_pmgr_freqs_mhz(&raw)
        }

        fn load_cpu_dvfs_tables() -> (Vec<u32>, Vec<u32>) {
            let mut ecpu = Vec::new();
            let mut pcpu = Vec::new();
            let Ok(service_name) = CString::new("AppleARMIODevice") else {
                return (ecpu, pcpu);
            };
            let matching = unsafe { IOServiceMatching(service_name.as_ptr()) };
            if matching.is_null() {
                return (ecpu, pcpu);
            }
            let mut iter: u32 = 0;
            if unsafe { IOServiceGetMatchingServices(0, matching, &mut iter) } != 0 {
                return (ecpu, pcpu);
            }
            loop {
                let entry = unsafe { IOIteratorNext(iter) };
                if entry == 0 {
                    break;
                }
                let mut name_buf = [0 as c_char; 128];
                if unsafe { IORegistryEntryGetName(entry, name_buf.as_mut_ptr()) } == 0 {
                    let name = unsafe { CStr::from_ptr(name_buf.as_ptr()) }.to_string_lossy();
                    if name == "pmgr" || name == "pmgr-child" {
                        let mut props: MaybeUninit<CFMutableDictionaryRef> = MaybeUninit::uninit();
                        if unsafe {
                            IORegistryEntryCreateCFProperties(
                                entry,
                                props.as_mut_ptr(),
                                std::ptr::null(),
                                0,
                            )
                        } == 0
                        {
                            let dict = unsafe { props.assume_init() };
                            if let Some(clusters) = cfdict_get_data(dict, "acc-clusters") {
                                let mut found: Vec<(u8, String)> = clusters
                                    .as_chunks::<8>()
                                    .0
                                    .iter()
                                    .map(|c| (c[1], format!("voltage-states{}-sram", c[0])))
                                    .collect();
                                found.sort_by_key(|c| c.0);
                                if found.len() >= 2 {
                                    if ecpu.is_empty() {
                                        if let Some(b) =
                                            cfdict_get_data(dict, &found[found.len() - 2].1)
                                        {
                                            ecpu = parse_dvfs_table(&b);
                                        }
                                    }
                                    if pcpu.is_empty() {
                                        if let Some(b) =
                                            cfdict_get_data(dict, &found[found.len() - 1].1)
                                        {
                                            pcpu = parse_dvfs_table(&b);
                                        }
                                    }
                                }
                            }
                            if ecpu.is_empty() {
                                if let Some(b) = cfdict_get_data(dict, "voltage-states1-sram") {
                                    ecpu = parse_dvfs_table(&b);
                                }
                            }
                            if pcpu.is_empty() {
                                if let Some(b) = cfdict_get_data(dict, "voltage-states5-sram") {
                                    pcpu = parse_dvfs_table(&b);
                                }
                            }
                            unsafe { CFRelease(dict as CFTypeRef) };
                        }
                    }
                }
                unsafe { IOObjectRelease(entry) };
            }
            unsafe { IOObjectRelease(iter) };
            (ecpu, pcpu)
        }

        type CopyChannelsInGroupFn =
            unsafe extern "C" fn(CFStringRef, CFStringRef, u64, u64, u64) -> CFMutableDictionaryRef;
        type MergeChannelsFn =
            unsafe extern "C" fn(CFMutableDictionaryRef, CFMutableDictionaryRef, CFTypeRef);
        type CreateSubscriptionFn = unsafe extern "C" fn(
            *const c_void,
            CFMutableDictionaryRef,
            *mut CFMutableDictionaryRef,
            u64,
            CFTypeRef,
        ) -> IOReportSubscriptionRef;
        type CreateSamplesFn = unsafe extern "C" fn(
            IOReportSubscriptionRef,
            CFMutableDictionaryRef,
            CFTypeRef,
        ) -> CFDictionaryRef;
        type CreateSamplesDeltaFn =
            unsafe extern "C" fn(CFDictionaryRef, CFDictionaryRef, CFTypeRef) -> CFDictionaryRef;
        type ChannelGetStrFn = unsafe extern "C" fn(CFDictionaryRef) -> CFStringRef;
        type SimpleGetIntFn = unsafe extern "C" fn(CFDictionaryRef, i32) -> i64;
        type StateGetCountFn = unsafe extern "C" fn(CFDictionaryRef) -> i32;
        type StateGetNameFn = unsafe extern "C" fn(CFDictionaryRef, i32) -> CFStringRef;
        type StateGetResidencyFn = unsafe extern "C" fn(CFDictionaryRef, i32) -> i64;

        struct IOReportApi {
            lib: *mut c_void,
            copy_channels_in_group: CopyChannelsInGroupFn,
            merge_channels: MergeChannelsFn,
            create_subscription: CreateSubscriptionFn,
            create_samples: CreateSamplesFn,
            create_samples_delta: CreateSamplesDeltaFn,
            channel_get_group: ChannelGetStrFn,
            channel_get_subgroup: ChannelGetStrFn,
            channel_get_name: ChannelGetStrFn,
            channel_get_unit: ChannelGetStrFn,
            simple_get_int: SimpleGetIntFn,
            state_get_count: StateGetCountFn,
            state_get_name: StateGetNameFn,
            state_get_residency: StateGetResidencyFn,
        }

        impl IOReportApi {
            fn load() -> Option<Self> {
                let mut lib = unsafe {
                    libc::dlopen(c"/usr/lib/libIOReport.dylib".as_ptr(), libc::RTLD_LAZY)
                };
                if lib.is_null() {
                    lib = unsafe {
                        libc::dlopen(
                            c"/System/Library/PrivateFrameworks/IOReport.framework/IOReport"
                                .as_ptr(),
                            libc::RTLD_LAZY,
                        )
                    };
                }
                if lib.is_null() {
                    return None;
                }
                macro_rules! sym {
                    ($name:literal, $ty:ty) => {{
                        let ptr = unsafe { libc::dlsym(lib, $name.as_ptr()) };
                        if ptr.is_null() {
                            unsafe { libc::dlclose(lib) };
                            return None;
                        }
                        unsafe { std::mem::transmute::<*mut c_void, $ty>(ptr) }
                    }};
                }
                Some(Self {
                    lib,
                    copy_channels_in_group: sym!(
                        c"IOReportCopyChannelsInGroup",
                        CopyChannelsInGroupFn
                    ),
                    merge_channels: sym!(c"IOReportMergeChannels", MergeChannelsFn),
                    create_subscription: sym!(c"IOReportCreateSubscription", CreateSubscriptionFn),
                    create_samples: sym!(c"IOReportCreateSamples", CreateSamplesFn),
                    create_samples_delta: sym!(c"IOReportCreateSamplesDelta", CreateSamplesDeltaFn),
                    channel_get_group: sym!(c"IOReportChannelGetGroup", ChannelGetStrFn),
                    channel_get_subgroup: sym!(c"IOReportChannelGetSubGroup", ChannelGetStrFn),
                    channel_get_name: sym!(c"IOReportChannelGetChannelName", ChannelGetStrFn),
                    channel_get_unit: sym!(c"IOReportChannelGetUnitLabel", ChannelGetStrFn),
                    simple_get_int: sym!(c"IOReportSimpleGetIntegerValue", SimpleGetIntFn),
                    state_get_count: sym!(c"IOReportStateGetCount", StateGetCountFn),
                    state_get_name: sym!(c"IOReportStateGetNameForIndex", StateGetNameFn),
                    state_get_residency: sym!(c"IOReportStateGetResidency", StateGetResidencyFn),
                })
            }
        }

        impl Drop for IOReportApi {
            fn drop(&mut self) {
                if !self.lib.is_null() {
                    unsafe { libc::dlclose(self.lib) };
                }
            }
        }

        #[repr(C)]
        #[derive(Default)]
        struct SmcKeyDataVer {
            major: u8,
            minor: u8,
            build: u8,
            reserved: u8,
            release: u16,
        }

        #[repr(C)]
        #[derive(Default)]
        struct SmcPLimitData {
            version: u16,
            length: u16,
            cpu_p_limit: u32,
            gpu_p_limit: u32,
            mem_p_limit: u32,
        }

        #[repr(C)]
        #[derive(Default, Clone, Copy)]
        struct SmcKeyInfo {
            data_size: u32,
            data_type: u32,
            data_attributes: u8,
        }

        #[repr(C)]
        #[derive(Default)]
        struct SmcKeyData {
            key: u32,
            vers: SmcKeyDataVer,
            p_limit_data: SmcPLimitData,
            key_info: SmcKeyInfo,
            result: u8,
            status: u8,
            data8: u8,
            data32: u32,
            bytes: [u8; 32],
        }

        fn smc_call(conn: u32, input: &SmcKeyData) -> Option<SmcKeyData> {
            let mut output = SmcKeyData::default();
            let mut out_len = size_of::<SmcKeyData>();
            let rc = unsafe {
                IOConnectCallStructMethod(
                    conn,
                    2,
                    (input as *const SmcKeyData).cast(),
                    size_of::<SmcKeyData>(),
                    (&mut output as *mut SmcKeyData).cast(),
                    &mut out_len,
                )
            };
            (rc == 0 && output.result == 0).then_some(output)
        }

        fn discover_smc_gpu_temp_keys(conn: u32) -> Vec<(u32, SmcKeyInfo)> {
            // Command 8 = get key count (`#KEY` = 0x234b4559).
            let info_req = SmcKeyData {
                key: u32::from_be_bytes(*b"#KEY"),
                data8: 9, // kSMCGetKeyInfo
                ..Default::default()
            };
            let Some(info_res) = smc_call(conn, &info_req) else {
                return Vec::new();
            };
            let read_req = SmcKeyData {
                key: info_req.key,
                key_info: info_res.key_info,
                data8: 5, // kSMCReadKey
                ..Default::default()
            };
            let Some(cnt_res) = smc_call(conn, &read_req) else {
                return Vec::new();
            };
            let key_count = u32::from_be_bytes([
                cnt_res.bytes[0],
                cnt_res.bytes[1],
                cnt_res.bytes[2],
                cnt_res.bytes[3],
            ]);

            let mut found = Vec::new();
            for idx in 0..key_count.min(4096) {
                let key_req = SmcKeyData {
                    data8: 8, // kSMCGetKeyFromIndex
                    data32: idx,
                    ..Default::default()
                };
                let Some(key_res) = smc_call(conn, &key_req) else {
                    continue;
                };
                let name_bytes = key_res.key.to_be_bytes();
                if &name_bytes[..2] != b"Tg" {
                    continue;
                }
                let ki_req = SmcKeyData {
                    key: key_res.key,
                    data8: 9,
                    ..Default::default()
                };
                if let Some(ki_res) = smc_call(conn, &ki_req) {
                    found.push((key_res.key, ki_res.key_info));
                }
            }
            found
        }

        #[derive(Clone, Copy, Debug, Default)]
        pub(crate) struct AppleSiliconSample {
            pub cpu_frequency_mhz: Option<u32>,
            pub gpu_power_watts: Option<f64>,
            pub gpu_temperature_c: Option<f64>,
        }

        pub(crate) struct MacosAppleSiliconMonitor {
            ioreport: Option<IOReportApi>,
            subs: IOReportSubscriptionRef,
            channels: CFMutableDictionaryRef,
            prev_sample: Option<(CFDictionaryRef, Instant)>,
            ecpu_freqs_mhz: Vec<u32>,
            pcpu_freqs_mhz: Vec<u32>,
            smc_conn: u32,
            smc_gpu_keys: Vec<(u32, SmcKeyInfo)>,
        }

        unsafe impl Send for MacosAppleSiliconMonitor {}

        impl Drop for MacosAppleSiliconMonitor {
            fn drop(&mut self) {
                unsafe {
                    if let Some((prev, _)) = self.prev_sample.take() {
                        if !prev.is_null() {
                            CFRelease(prev);
                        }
                    }
                    if !self.channels.is_null() {
                        CFRelease(self.channels as CFTypeRef);
                    }
                    if !self.subs.is_null() {
                        CFRelease(self.subs);
                    }
                    if self.smc_conn != 0 {
                        IOServiceClose(self.smc_conn);
                    }
                }
            }
        }

        impl MacosAppleSiliconMonitor {
            pub(crate) fn new() -> Option<Self> {
                let (ecpu_freqs_mhz, pcpu_freqs_mhz) = load_cpu_dvfs_tables();

                let ioreport = IOReportApi::load();
                let mut subs: IOReportSubscriptionRef = std::ptr::null();
                let mut channels: CFMutableDictionaryRef = std::ptr::null_mut();
                let mut prev_sample = None;

                if let Some(api) = &ioreport {
                    let g_energy = make_cfstr("Energy Model");
                    let g_cpu = make_cfstr("CPU Stats");
                    let e_dict = if !g_energy.is_null() {
                        unsafe { (api.copy_channels_in_group)(g_energy, std::ptr::null(), 0, 0, 0) }
                    } else {
                        std::ptr::null_mut()
                    };
                    let c_dict = if !g_cpu.is_null() {
                        unsafe { (api.copy_channels_in_group)(g_cpu, std::ptr::null(), 0, 0, 0) }
                    } else {
                        std::ptr::null_mut()
                    };
                    if !g_energy.is_null() {
                        unsafe { CFRelease(g_energy) };
                    }
                    if !g_cpu.is_null() {
                        unsafe { CFRelease(g_cpu) };
                    }

                    let merged = match (!e_dict.is_null(), !c_dict.is_null()) {
                        (true, true) => {
                            unsafe { (api.merge_channels)(e_dict, c_dict, std::ptr::null()) };
                            unsafe { CFRelease(c_dict as CFTypeRef) };
                            e_dict
                        }
                        (true, false) => e_dict,
                        (false, true) => c_dict,
                        (false, false) => std::ptr::null_mut(),
                    };

                    if !merged.is_null() {
                        let mut sub_chan: CFMutableDictionaryRef = std::ptr::null_mut();
                        let rs = unsafe {
                            (api.create_subscription)(
                                std::ptr::null(),
                                merged,
                                &mut sub_chan,
                                0,
                                std::ptr::null(),
                            )
                        };
                        unsafe { CFRelease(merged as CFTypeRef) };
                        if !rs.is_null() && !sub_chan.is_null() {
                            subs = rs;
                            channels = sub_chan;
                            let initial =
                                unsafe { (api.create_samples)(subs, channels, std::ptr::null()) };
                            if !initial.is_null() {
                                prev_sample = Some((initial, Instant::now()));
                            }
                        } else {
                            if !rs.is_null() {
                                unsafe { CFRelease(rs) };
                            }
                            if !sub_chan.is_null() {
                                unsafe { CFRelease(sub_chan as CFTypeRef) };
                            }
                        }
                    }
                }

                // Open AppleSMCKeysEndpoint lazily as fallback temperature source.
                let mut smc_conn: u32 = 0;
                if let Ok(smc_name) = CString::new("AppleSMC") {
                    let matching = unsafe { IOServiceMatching(smc_name.as_ptr()) };
                    if !matching.is_null() {
                        let mut iter: u32 = 0;
                        if unsafe { IOServiceGetMatchingServices(0, matching, &mut iter) } == 0 {
                            loop {
                                let dev = unsafe { IOIteratorNext(iter) };
                                if dev == 0 {
                                    break;
                                }
                                let mut name_buf = [0 as c_char; 128];
                                if unsafe { IORegistryEntryGetName(dev, name_buf.as_mut_ptr()) }
                                    == 0
                                {
                                    let n = unsafe { CStr::from_ptr(name_buf.as_ptr()) }
                                        .to_string_lossy();
                                    if n == "AppleSMCKeysEndpoint" {
                                        let mut conn = 0u32;
                                        let rc = unsafe {
                                            #[allow(deprecated)]
                                            let task = libc::mach_task_self();
                                            IOServiceOpen(dev, task, 0, &mut conn)
                                        };
                                        if rc == 0 && conn != 0 {
                                            smc_conn = conn;
                                        }
                                    }
                                }
                                unsafe { IOObjectRelease(dev) };
                                if smc_conn != 0 {
                                    break;
                                }
                            }
                            unsafe { IOObjectRelease(iter) };
                        }
                    }
                }
                let smc_gpu_keys = if smc_conn != 0 {
                    discover_smc_gpu_temp_keys(smc_conn)
                } else {
                    Vec::new()
                };

                if ioreport.is_none() && smc_conn == 0 {
                    return None;
                }

                Some(Self {
                    ioreport,
                    subs,
                    channels,
                    prev_sample,
                    ecpu_freqs_mhz,
                    pcpu_freqs_mhz,
                    smc_conn,
                    smc_gpu_keys,
                })
            }

            fn read_iohid_gpu_temp() -> Option<f64> {
                let matching = unsafe {
                    CFDictionaryCreateMutable(
                        std::ptr::null(),
                        2,
                        std::ptr::addr_of!(kCFTypeDictionaryKeyCallBacks).cast(),
                        std::ptr::addr_of!(kCFTypeDictionaryValueCallBacks).cast(),
                    )
                };
                if matching.is_null() {
                    return None;
                }
                let k_page = make_cfstr("PrimaryUsagePage");
                let k_usage = make_cfstr("PrimaryUsage");
                let v_page = unsafe {
                    CFNumberCreate(
                        std::ptr::null(),
                        CF_NUMBER_SINT32_TYPE,
                        (&K_HID_PAGE_APPLE_VENDOR as *const i32).cast(),
                    )
                };
                let v_usage = unsafe {
                    CFNumberCreate(
                        std::ptr::null(),
                        CF_NUMBER_SINT32_TYPE,
                        (&K_HID_USAGE_TEMPERATURE as *const i32).cast(),
                    )
                };
                if !k_page.is_null()
                    && !k_usage.is_null()
                    && !v_page.is_null()
                    && !v_usage.is_null()
                {
                    unsafe {
                        CFDictionarySetValue(matching, k_page, v_page);
                        CFDictionarySetValue(matching, k_usage, v_usage);
                    }
                }
                if !k_page.is_null() {
                    unsafe { CFRelease(k_page) };
                }
                if !k_usage.is_null() {
                    unsafe { CFRelease(k_usage) };
                }
                if !v_page.is_null() {
                    unsafe { CFRelease(v_page) };
                }
                if !v_usage.is_null() {
                    unsafe { CFRelease(v_usage) };
                }

                let system = unsafe { IOHIDEventSystemClientCreate(std::ptr::null()) };
                if system.is_null() {
                    unsafe { CFRelease(matching as CFTypeRef) };
                    return None;
                }
                unsafe { IOHIDEventSystemClientSetMatching(system, matching as CFDictionaryRef) };
                unsafe { CFRelease(matching as CFTypeRef) };

                let services = unsafe { IOHIDEventSystemClientCopyServices(system) };
                if services.is_null() {
                    unsafe { CFRelease(system) };
                    return None;
                }

                let prop_product = make_cfstr("Product");
                let mut temps = Vec::new();
                if !prop_product.is_null() {
                    let count = unsafe { CFArrayGetCount(services) };
                    for i in 0..count {
                        let sc: IOHIDServiceClientRef =
                            unsafe { CFArrayGetValueAtIndex(services, i) };
                        if sc.is_null() {
                            continue;
                        }
                        let name_ref = unsafe { IOHIDServiceClientCopyProperty(sc, prop_product) };
                        if name_ref.is_null() {
                            continue;
                        }
                        let name = if unsafe { CFGetTypeID(name_ref) == CFStringGetTypeID() } {
                            read_cfstr(name_ref)
                        } else {
                            None
                        };
                        unsafe { CFRelease(name_ref) };
                        let Some(product_name) = name else {
                            continue;
                        };
                        if !product_name.to_ascii_uppercase().contains("GPU") {
                            continue;
                        }
                        let ev = unsafe {
                            IOHIDServiceClientCopyEvent(sc, K_IOHID_EVENT_TYPE_TEMPERATURE, 0, 0)
                        };
                        if ev.is_null() {
                            continue;
                        }
                        let temp = unsafe {
                            IOHIDEventGetFloatValue(ev, K_IOHID_EVENT_TYPE_TEMPERATURE << 16)
                        };
                        unsafe { CFRelease(ev) };
                        temps.push(temp);
                    }
                    unsafe { CFRelease(prop_product) };
                }

                unsafe {
                    CFRelease(services);
                    CFRelease(system);
                }
                average_valid_temps(&temps)
            }

            fn read_smc_gpu_temp(&self) -> Option<f64> {
                if self.smc_conn == 0 || self.smc_gpu_keys.is_empty() {
                    return None;
                }
                let mut temps = Vec::new();
                for &(key, key_info) in &self.smc_gpu_keys {
                    let req = SmcKeyData {
                        key,
                        key_info,
                        data8: 5,
                        ..Default::default()
                    };
                    if let Some(res) = smc_call(self.smc_conn, &req) {
                        let len = (key_info.data_size as usize).min(res.bytes.len());
                        if let Some(temp) = decode_smc_temp(key_info.data_type, &res.bytes[..len]) {
                            temps.push(temp);
                        }
                    }
                }
                average_valid_temps(&temps)
            }

            pub(crate) fn sample(&mut self) -> AppleSiliconSample {
                let mut out = AppleSiliconSample {
                    gpu_temperature_c: Self::read_iohid_gpu_temp()
                        .or_else(|| self.read_smc_gpu_temp()),
                    ..Default::default()
                };

                let Some(api) = &self.ioreport else {
                    return out;
                };
                if self.subs.is_null() || self.channels.is_null() {
                    return out;
                }

                let now = Instant::now();
                let next_sample =
                    unsafe { (api.create_samples)(self.subs, self.channels, std::ptr::null()) };
                if next_sample.is_null() {
                    return out;
                }

                let Some((prev_sample, prev_at)) = self.prev_sample.replace((next_sample, now))
                else {
                    return out;
                };

                let elapsed = now.duration_since(prev_at);
                let delta = if elapsed >= Duration::from_millis(50) {
                    unsafe {
                        (api.create_samples_delta)(prev_sample, next_sample, std::ptr::null())
                    }
                } else {
                    std::ptr::null()
                };
                unsafe { CFRelease(prev_sample) };
                if delta.is_null() {
                    return out;
                }

                let ch_key = make_cfstr("IOReportChannels");
                let items_ref = if !ch_key.is_null() {
                    let v: CFArrayRef = unsafe { CFDictionaryGetValue(delta, ch_key) };
                    unsafe { CFRelease(ch_key) };
                    v
                } else {
                    std::ptr::null()
                };

                if !items_ref.is_null() {
                    let count = unsafe { CFArrayGetCount(items_ref) };
                    let mut cpu_freq_samples: Vec<f64> = Vec::new();
                    let mut gpu_watts_total = 0.0_f64;
                    let mut has_gpu_watts = false;

                    for i in 0..count {
                        let item: CFDictionaryRef = unsafe { CFArrayGetValueAtIndex(items_ref, i) };
                        if item.is_null() {
                            continue;
                        }
                        let group = read_cfstr(unsafe { (api.channel_get_group)(item) })
                            .unwrap_or_default();
                        let subgroup = read_cfstr(unsafe { (api.channel_get_subgroup)(item) })
                            .unwrap_or_default();
                        let channel =
                            read_cfstr(unsafe { (api.channel_get_name)(item) }).unwrap_or_default();

                        if group == "Energy Model" && channel == "GPU Energy" {
                            let unit = read_cfstr(unsafe { (api.channel_get_unit)(item) })
                                .unwrap_or_default();
                            let raw = unsafe { (api.simple_get_int)(item, 0) };
                            if let Some(w) = compute_ioreport_watts(raw, &unit, elapsed) {
                                gpu_watts_total += w;
                                has_gpu_watts = true;
                            }
                        } else if group == "CPU Stats"
                            && (subgroup == "CPU Core Performance States"
                                || subgroup == "CPU Performance States")
                        {
                            let upper = channel.to_ascii_uppercase();
                            let freqs = if upper.contains("ECPU") || upper.contains("EACC") {
                                &self.ecpu_freqs_mhz
                            } else if upper.contains("PCPU") || upper.contains("PACC") {
                                &self.pcpu_freqs_mhz
                            } else {
                                continue;
                            };
                            if freqs.is_empty() {
                                continue;
                            }
                            let st_count = unsafe { (api.state_get_count)(item) };
                            let mut states: Vec<(String, i64)> = Vec::new();
                            for s in 0..st_count {
                                let sname = read_cfstr(unsafe { (api.state_get_name)(item, s) })
                                    .unwrap_or_else(|| format!("S{s}"));
                                let ticks = unsafe { (api.state_get_residency)(item, s) };
                                states.push((sname, ticks));
                            }
                            let refs: Vec<(&str, i64)> =
                                states.iter().map(|(n, v)| (n.as_str(), *v)).collect();
                            if let Some(mhz) = compute_dvfs_weighted_mhz(&refs, freqs) {
                                cpu_freq_samples.push(mhz);
                            }
                        }
                    }

                    if has_gpu_watts {
                        out.gpu_power_watts = Some(gpu_watts_total);
                    }
                    if !cpu_freq_samples.is_empty() {
                        let avg =
                            cpu_freq_samples.iter().sum::<f64>() / (cpu_freq_samples.len() as f64);
                        if avg.is_finite() && avg > 0.0 {
                            out.cpu_frequency_mhz = Some(avg.round() as u32);
                        }
                    }
                }

                unsafe { CFRelease(delta) };
                out
            }
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) use imp::{
    metal_recommended_max_working_set_bytes, sample_cpu_percent, sample_ram_usage,
};

#[cfg(all(target_os = "macos", not(target_arch = "aarch64")))]
pub(crate) use imp::sample_intel_cpu_freq_mhz;

#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
pub(crate) use imp::apple_silicon::{AppleSiliconSample, MacosAppleSiliconMonitor};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_mach_cpu_and_ram_usage() {
        assert_eq!(compute_mach_cpu_percent((100, 500), (200, 900)), Some(25.0));
        assert_eq!(compute_mach_cpu_percent((100, 500), (100, 500)), None);

        let gib = 1024 * 1024 * 1024_u64;
        // (active + inactive + wire + spec + comp - purgeable - external) * 16384
        let used = compute_macos_ram_used_bytes(
            200_000,
            100_000,
            150_000,
            10_000,
            50_000,
            10_000,
            50_000,
            16_384,
            16 * gib,
        );
        assert_eq!(used, Some(450_000 * 16_384));
        assert_eq!(
            compute_macos_ram_used_bytes(0, 0, 0, 0, 0, 0, 0, 0, 16 * gib),
            None
        );
    }

    #[test]
    fn computes_ioreport_watts_and_dvfs_weighted_frequency() {
        let w = compute_ioreport_watts(1_500_000, "uJ", Duration::from_millis(500)).unwrap();
        assert!((w - 3.0).abs() < 1e-6);
        assert_eq!(
            compute_ioreport_watts(500, "nJ", Duration::from_millis(500))
                .map(|v| (v * 1e6).round()),
            Some(1.0)
        );
        assert_eq!(
            compute_ioreport_watts(-1, "mJ", Duration::from_secs(1)),
            None
        );

        let freqs = [660, 1200, 2400, 3504];
        let residencies = [("IDLE", 500), ("P1", 100), ("P2", 200), ("P3", 100)];
        // (660*100 + 1200*200 + 2400*100) / 400 = (66000 + 240000 + 240000) / 400 = 1365 MHz
        assert_eq!(
            compute_dvfs_weighted_mhz(&residencies, &freqs).map(|v| v.round()),
            Some(1365.0)
        );
        assert_eq!(
            normalize_pmgr_freqs_mhz(&[660_000_000, 3_504_000_000]),
            vec![660, 3504]
        );
        assert_eq!(
            normalize_pmgr_freqs_mhz(&[660_000, 4_404_000]),
            vec![660, 4404]
        );
    }

    #[test]
    fn validates_temps_and_decodes_smc_sensor_encodings() {
        assert_eq!(
            average_valid_temps(&[0.0, 5.0, 48.0, 52.0, 155.0]),
            Some(50.0)
        );
        assert_eq!(average_valid_temps(&[0.0, 10.0, f64::NAN]), None);

        let flt_val = 54.5_f32.to_le_bytes();
        assert_eq!(
            decode_smc_temp(u32::from_be_bytes(*b"flt "), &flt_val),
            Some(54.5)
        );

        let sp78_val = ((52_i16 * 256) + 128).to_be_bytes();
        assert_eq!(
            decode_smc_temp(u32::from_be_bytes(*b"sp78"), &sp78_val),
            Some(52.5)
        );
    }
}
