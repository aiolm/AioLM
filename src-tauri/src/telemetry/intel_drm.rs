//! Device-local memory capacity for Intel's Linux DRM drivers.

const I915_HEADER_SIZE: usize = 16;
const XE_HEADER_SIZE: usize = 8;
const REGION_SIZE: usize = 88;
const DEVICE_MEMORY_CLASS: u16 = 1;

// Both UAPIs put the region class at offset 0 and capacity at offset 8.
// The usage fields can report zero without the relevant capabilities.
fn total_vram(data: &[u8], header_size: usize) -> Option<u64> {
    let count = u32::from_ne_bytes(data.get(..4)?.try_into().ok()?) as usize;
    let regions_size = count.checked_mul(REGION_SIZE)?;
    let regions = data.get(header_size..header_size.checked_add(regions_size)?)?;
    let (regions, _) = regions.as_chunks::<REGION_SIZE>();
    regions
        .iter()
        .filter(|region| region[..2] == DEVICE_MEMORY_CLASS.to_ne_bytes())
        .try_fold(0u64, |total, region| {
            total.checked_add(u64::from_ne_bytes(region[8..16].try_into().ok()?))
        })
}

#[cfg(target_os = "linux")]
pub(super) use linux::vram_capacity;

#[cfg(target_os = "linux")]
mod linux {
    use super::{total_vram, I915_HEADER_SIZE, XE_HEADER_SIZE};
    use std::fs::{self, File};
    use std::os::fd::AsRawFd;
    use std::path::Path;

    const DRM_TYPE: u32 = b'd' as u32;
    const DRM_COMMAND_BASE: u32 = 0x40;
    const I915_QUERY: u32 = DRM_COMMAND_BASE + 0x39;
    const XE_DEVICE_QUERY: u32 = DRM_COMMAND_BASE;
    const MAX_QUERY_SIZE: usize = 64 * 1024;

    // Kernel UAPI: include/uapi/drm/{i915_drm.h,xe_drm.h}.
    #[repr(C)]
    struct I915QueryItem {
        query_id: u64,
        length: i32,
        flags: u32,
        data_ptr: u64,
    }

    #[repr(C)]
    struct I915Query {
        num_items: u32,
        flags: u32,
        items_ptr: u64,
    }

    #[derive(Default)]
    #[repr(C)]
    struct XeDeviceQuery {
        extensions: u64,
        query: u32,
        size: u32,
        data: u64,
        reserved: [u64; 2],
    }

    pub(in crate::telemetry) fn vram_capacity(device: &Path) -> Option<u64> {
        let driver_path = fs::read_link(device.join("driver")).ok()?;
        let is_xe = match driver_path.file_name()?.to_str()? {
            "i915" => false,
            "xe" => true,
            _ => return None,
        };

        // Resolve the render node from this device's sysfs directory.
        let file = fs::read_dir(device.join("drm"))
            .ok()?
            .flatten()
            .find_map(|entry| {
                let name = entry.file_name();
                let suffix = name.to_str()?.strip_prefix("renderD")?;
                suffix.parse::<u32>().ok()?;
                File::open(Path::new("/dev/dri").join(name)).ok()
            })?;
        if is_xe {
            total_vram(&query_xe(&file)?, XE_HEADER_SIZE)
        } else {
            total_vram(&query_i915(&file)?, I915_HEADER_SIZE)
        }
    }

    fn query_i915(file: &File) -> Option<Vec<u8>> {
        let mut item = I915QueryItem {
            query_id: 4, // DRM_I915_QUERY_MEMORY_REGIONS
            length: 0,
            flags: 0,
            data_ptr: 0,
        };
        let mut query = I915Query {
            num_items: 1,
            flags: 0,
            items_ptr: (&raw mut item) as u64,
        };
        let request = libc::_IOWR::<I915Query>(DRM_TYPE, I915_QUERY);

        // SAFETY: query and its single item stay live, and the zero length
        // asks the kernel for the required size without supplying a buffer.
        if unsafe { libc::ioctl(file.as_raw_fd(), request, &raw mut query) } != 0 {
            return None;
        }
        let size = usize::try_from(item.length).ok()?;
        if !(I915_HEADER_SIZE..=MAX_QUERY_SIZE).contains(&size) {
            return None;
        }
        let mut data = vec![0; size];
        item.data_ptr = data.as_mut_ptr() as u64;
        // SAFETY: the same structs and the zeroed buffer of item.length
        // bytes stay live until the synchronous call returns.
        if unsafe { libc::ioctl(file.as_raw_fd(), request, &raw mut query) } != 0 {
            return None;
        }
        data.truncate(
            usize::try_from(item.length)
                .ok()
                .filter(|&len| len <= size)?,
        );
        Some(data)
    }

    fn query_xe(file: &File) -> Option<Vec<u8>> {
        let mut query = XeDeviceQuery {
            query: 1, // DRM_XE_DEVICE_QUERY_MEM_REGIONS
            ..XeDeviceQuery::default()
        };
        let request = libc::_IOWR::<XeDeviceQuery>(DRM_TYPE, XE_DEVICE_QUERY);

        // SAFETY: query stays live, and the zero size requests the length.
        if unsafe { libc::ioctl(file.as_raw_fd(), request, &raw mut query) } != 0 {
            return None;
        }
        let size = query.size as usize;
        if !(XE_HEADER_SIZE..=MAX_QUERY_SIZE).contains(&size) {
            return None;
        }
        let mut data = vec![0; size];
        query.data = data.as_mut_ptr() as u64;
        // SAFETY: query and the buffer of query.size bytes remain live.
        if unsafe { libc::ioctl(file.as_raw_fd(), request, &raw mut query) } != 0
            || query.size as usize != size
        {
            return None;
        }
        Some(data)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn regions(header_size: usize, entries: &[(u16, u64)]) -> Vec<u8> {
        let mut data = vec![0; header_size];
        data[..4].copy_from_slice(&(entries.len() as u32).to_ne_bytes());
        for (class, capacity) in entries {
            let mut region = [0; REGION_SIZE];
            region[..2].copy_from_slice(&class.to_ne_bytes());
            region[8..16].copy_from_slice(&capacity.to_ne_bytes());
            data.extend(region);
        }
        data
    }

    #[test]
    fn sums_only_device_local_regions_for_i915_and_xe() {
        for header_size in [I915_HEADER_SIZE, XE_HEADER_SIZE] {
            let data = regions(header_size, &[(0, 32 << 30), (1, 12 << 30), (1, 4 << 30)]);
            assert_eq!(total_vram(&data, header_size), Some(16 << 30));
            let integrated = regions(header_size, &[(0, 32 << 30)]);
            assert_eq!(total_vram(&integrated, header_size), Some(0));
        }
    }

    #[test]
    fn rejects_incomplete_regions_and_overflow() {
        let data = regions(XE_HEADER_SIZE, &[(1, 16 << 30)]);
        assert_eq!(total_vram(&data[..data.len() - 1], XE_HEADER_SIZE), None);
        let overflowing = regions(I915_HEADER_SIZE, &[(1, u64::MAX), (1, 1)]);
        assert_eq!(total_vram(&overflowing, I915_HEADER_SIZE), None);
    }
}
