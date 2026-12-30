//! Free-space checks shared by every large write AioLM starts for the user:
//! runtime installs and imports for every inference engine, and model
//! downloads and updates in every format. Each check compares what is still
//! left to write with what the destination volume has free, before the first
//! byte moves. Writes whose size cannot be known in advance (Python package
//! installs) instead report a disk that filled up on the way with the same
//! wording, recognized only from the operating system's own report.

use super::*;

pub(crate) const GIB: u64 = 1024 * 1024 * 1024;
const MIB: u64 = 1024 * 1024;

/// The deepest ancestor of `path` that exists: the destination directory
/// itself may not have been created yet when a check runs.
fn existing_ancestor(path: &Path) -> Option<&Path> {
    let mut probe = path;
    loop {
        if probe.exists() {
            return Some(probe);
        }
        probe = probe.parent()?;
    }
}

/// Free bytes on the volume holding `path`, or `None` when the platform will
/// not say. A missing answer never blocks a write - it only means the early
/// warning cannot be given.
pub(crate) fn available_bytes(path: &Path) -> Option<u64> {
    platform_available_bytes(existing_ancestor(path)?)
}

#[cfg(windows)]
fn wide_path(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(windows)]
fn platform_available_bytes(path: &Path) -> Option<u64> {
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    let wide = wide_path(path);
    let mut free_for_caller: u64 = 0;
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free_for_caller,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(free_for_caller)
}

#[cfg(unix)]
fn platform_available_bytes(path: &Path) -> Option<u64> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let raw = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stats: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(raw.as_ptr(), &mut stats) } != 0 {
        return None;
    }
    // f_bavail is what an unprivileged process may actually use, which is the
    // number that matters here.
    (stats.f_bavail as u64).checked_mul(stats.f_frsize as u64)
}

#[cfg(not(any(windows, unix)))]
fn platform_available_bytes(_path: &Path) -> Option<u64> {
    None
}

/// Whether two paths live on the same volume, or `None` when the platform
/// will not say.
pub(crate) fn same_volume(first: &Path, second: &Path) -> Option<bool> {
    let first = platform_volume_id(existing_ancestor(first)?)?;
    let second = platform_volume_id(existing_ancestor(second)?)?;
    Some(first == second)
}

/// The mount point of the volume holding `path`, compared case-insensitively
/// as Windows compares paths.
#[cfg(windows)]
fn platform_volume_id(path: &Path) -> Option<String> {
    use windows_sys::Win32::Storage::FileSystem::{
        GetVolumeNameForVolumeMountPointW, GetVolumePathNameW,
    };

    let wide = wide_path(path);
    let mut mount = vec![0_u16; 32_768];
    let ok = unsafe { GetVolumePathNameW(wide.as_ptr(), mount.as_mut_ptr(), mount.len() as u32) };
    if ok == 0 {
        return None;
    }
    let length = mount.iter().position(|&unit| unit == 0)?;
    let mut guid = vec![0_u16; 64];
    let guid_ok = unsafe {
        GetVolumeNameForVolumeMountPointW(mount.as_ptr(), guid.as_mut_ptr(), guid.len() as u32)
    };
    if guid_ok != 0 {
        if let Some(guid_len) = guid.iter().position(|&unit| unit == 0) {
            return Some(String::from_utf16_lossy(&guid[..guid_len]).to_lowercase());
        }
    }
    Some(String::from_utf16_lossy(&mount[..length]).to_lowercase())
}

#[cfg(unix)]
fn platform_volume_id(path: &Path) -> Option<u64> {
    use std::os::unix::fs::MetadataExt;
    fs::metadata(path).ok().map(|metadata| metadata.dev())
}

#[cfg(not(any(windows, unix)))]
fn platform_volume_id(_path: &Path) -> Option<()> {
    None
}

fn readable_size_ceil(bytes: u64) -> String {
    if bytes >= GIB {
        format!("{:.1} GB", (bytes as f64 / GIB as f64 * 10.0).ceil() / 10.0)
    } else {
        format!("{} MB", bytes.div_ceil(MIB).max(1))
    }
}

fn readable_size_floor(bytes: u64) -> String {
    if bytes >= GIB {
        format!(
            "{:.1} GB",
            (bytes as f64 / GIB as f64 * 10.0).floor() / 10.0
        )
    } else if bytes > 0 && bytes < MIB {
        "< 1 MB".to_owned()
    } else {
        format!("{} MB", bytes / MIB)
    }
}

/// The refusal for a write of `required` bytes onto a volume with
/// `available` bytes free; `None` when it fits or the platform did not say.
/// `label` names the kind of work ("model download", "runtime installation"),
/// never an engine.
pub(crate) fn free_space_error(
    label: &str,
    path: &Path,
    required: u64,
    available: Option<u64>,
) -> Option<String> {
    let available = available?;
    if available >= required {
        return None;
    }
    Some(format!(
        "not enough free disk space for the {label}: it needs about {}, but only {} is free on {}. Free some space, or choose a location on a larger drive, then try again.",
        readable_size_ceil(required),
        readable_size_floor(available),
        path.display()
    ))
}

/// Refuse a write of `required` bytes onto the volume holding `path` when the
/// platform reports less free space than that.
pub(crate) fn ensure_free_space(label: &str, path: &Path, required: u64) -> Result<(), AppError> {
    match free_space_error(label, path, required, available_bytes(path)) {
        Some(message) => Err(AppError::unavailable(message)),
        None => Ok(()),
    }
}

/// What each volume must hold when a transfer lands in `download` and the
/// result is installed into `install`. On one volume both coexist until the
/// downloaded bytes are consumed, so that volume needs their sum; on two, each
/// needs only its own share. When the platform cannot say, assume the worst
/// for the download volume and still check the install volume on its own.
/// A known shared volume has a zero second requirement because the first
/// entry already includes the installation bytes.
pub(crate) fn volume_requirements<'a>(
    download: (&'a Path, u64),
    install: (&'a Path, u64),
    same_volume: Option<bool>,
) -> [(&'a Path, u64); 2] {
    let download_bytes = if same_volume == Some(false) {
        download.1
    } else {
        download.1.saturating_add(install.1)
    };
    let install_bytes = if same_volume == Some(true) {
        0
    } else {
        install.1
    };
    [(download.0, download_bytes), (install.0, install_bytes)]
}

/// Bytes a transfer still has to write: for each file its declared size less
/// what is already on disk for it - the whole file once it is in place, or
/// the staged prefix a resumed transfer continues from.
pub(crate) fn remaining_transfer_bytes(files: impl IntoIterator<Item = (u64, u64)>) -> u64 {
    files.into_iter().fold(0_u64, |remaining, (size, on_disk)| {
        remaining.saturating_add(size.saturating_sub(on_disk))
    })
}

/// The uncompressed size a ZIP archive declares in its central directory, or
/// `None` when it cannot be read as one. Extraction still enforces its own
/// limits; this only sizes the free-space check before it starts.
pub(crate) fn zip_declared_bytes<R: std::io::Read + std::io::Seek>(
    archive: &mut zip::ZipArchive<R>,
) -> Option<u64> {
    let mut total = 0_u64;
    for index in 0..archive.len() {
        total = total.saturating_add(archive.by_index_raw(index).ok()?.size());
    }
    Some(total)
}

/// [`zip_declared_bytes`] for an archive on disk.
pub(crate) fn zip_file_declared_bytes(path: &Path) -> Option<u64> {
    let file = fs::File::open(path).ok()?;
    zip_declared_bytes(&mut zip::ZipArchive::new(file).ok()?)
}

/// Whether `text` carries the operating system's own report that a disk is
/// full, as Rust renders an I/O error whose kind is `StorageFull` or as an
/// installer process prints one. Only these reports count: anything less
/// certain keeps its original error.
pub(crate) fn reports_disk_full(text: &str) -> bool {
    reports_disk_full_on(text, cfg!(windows))
}

pub(super) fn reports_disk_full_on(text: &str, windows: bool) -> bool {
    // OS wording and Python's rendering of ENOSPC (errno 28 on every
    // supported C runtime) and of ERROR_DISK_FULL / ERROR_HANDLE_DISK_FULL.
    const ANY_PLATFORM: &[&str] = &[
        "no space left on device",
        "there is not enough space on the disk",
        "[errno 28]",
        "[winerror 112]",
        "[winerror 39]",
        "0x80070070",
    ];
    // Raw OS error numbers as Rust prints them ("(os error N)"); the same
    // number means something else on the other platform family.
    const WINDOWS_CODES: &[&str] = &["(os error 112)", "(os error 39)"];
    const UNIX_CODES: &[&str] = &["(os error 28)"];
    let text = text.to_ascii_lowercase();
    let codes = if windows { WINDOWS_CODES } else { UNIX_CODES };
    ANY_PLATFORM
        .iter()
        .chain(codes)
        .any(|marker| text.contains(marker))
}

const DISK_FULL_PREFIX: &str = "not enough free disk space for the ";

/// Restate a failure the operating system attributed to a full disk in the
/// same words the free-space check uses, keeping the original report as the
/// detail. Kind and code stay as they were, so callers that branch on them
/// (cancellation, resumable transfers) behave the same.
pub(crate) fn disk_full_error(label: &str, error: AppError) -> AppError {
    if error.kind == crate::error::ErrorKind::Cancelled
        || error.message.starts_with(DISK_FULL_PREFIX)
        || !reports_disk_full(&error.message)
    {
        return error;
    }
    AppError {
        message: format!(
            "{DISK_FULL_PREFIX}{label}: the disk filled up before it finished. Free some space, or choose a location on a larger drive, then try again. Details: {}",
            error.message
        ),
        ..error
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_short_volume_is_refused_and_an_adequate_one_passes() {
        let path = Path::new("/models");
        let error = free_space_error("model download", path, 3 * GIB, Some(GIB))
            .expect("1 GB free cannot hold 3 GB");
        assert!(error.starts_with("not enough free disk space for the model download:"));
        assert!(
            error.contains("it needs about 3.0 GB, but only 1.0 GB is free"),
            "{error}"
        );
        assert_eq!(
            free_space_error("model download", path, 3 * GIB, Some(3 * GIB)),
            None
        );
        assert_eq!(
            free_space_error("model download", path, 3 * GIB, None),
            None
        );
        // Small remainders stay readable instead of rounding to "0.0 GB".
        let small =
            free_space_error("model download", path, 5 * MIB + 1, Some(MIB)).expect("refused");
        assert!(small.contains("about 6 MB, but only 1 MB"), "{small}");
    }

    #[test]
    fn resumed_and_completed_files_are_not_counted_again() {
        // A finished file, a resumable 300-byte prefix, and an untouched file.
        let remaining = remaining_transfer_bytes([(1_000, 1_000), (800, 300), (500, 0)]);
        assert_eq!(remaining, 500 + 500);
        // A staged prefix can never make a file need negative bytes.
        assert_eq!(remaining_transfer_bytes([(10, 40), (5, 0)]), 5);
        assert_eq!(remaining_transfer_bytes([]), 0);
    }

    #[test]
    fn download_and_install_volumes_are_budgeted_by_whether_they_are_one_disk() {
        let downloads = Path::new("/downloads");
        let runtimes = Path::new("/runtimes");
        assert_eq!(
            volume_requirements((downloads, 7), (runtimes, 4), Some(false)),
            [(downloads, 7), (runtimes, 4)]
        );
        assert_eq!(
            volume_requirements((downloads, 7), (runtimes, 4), Some(true)),
            [(downloads, 11), (runtimes, 0)]
        );
        assert_eq!(
            volume_requirements((downloads, 7), (runtimes, 4), None),
            [(downloads, 11), (runtimes, 4)]
        );
    }

    #[test]
    fn a_directory_is_on_its_own_volume() {
        let temp = std::env::temp_dir();
        let missing = temp.join(format!("aiolm-absent-{}", Uuid::new_v4()));
        if let Some(same) = same_volume(&temp, &missing) {
            assert!(same, "a missing child resolves to its parent's volume");
        }
    }

    #[test]
    fn zip_archives_declare_their_extracted_size_up_front() {
        use std::io::Write;
        let mut bytes = std::io::Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut bytes);
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            writer.start_file("a.bin", options).unwrap();
            writer.write_all(&[0_u8; 4096]).unwrap();
            writer.start_file("b.bin", options).unwrap();
            writer.write_all(&[1_u8; 100]).unwrap();
            writer.finish().unwrap();
        }
        bytes.set_position(0);
        let mut archive = zip::ZipArchive::new(bytes).unwrap();
        assert_eq!(zip_declared_bytes(&mut archive), Some(4196));
        let not_zip = std::env::temp_dir().join(format!("aiolm-not-zip-{}", Uuid::new_v4()));
        fs::write(&not_zip, [0x1f, 0x8b, 0, 0]).unwrap();
        assert_eq!(zip_file_declared_bytes(&not_zip), None);
        let _ = fs::remove_file(&not_zip);
    }

    #[test]
    fn operating_system_disk_full_reports_are_recognized_on_their_platform() {
        for text in [
            "ERROR: Could not install packages due to an OSError: [Errno 28] No space left on device",
            "OSError: [WinError 112] There is not enough space on the disk",
            "write failed: No space left on device",
            "HRESULT 0x80070070",
        ] {
            assert!(reports_disk_full_on(text, false), "{text}");
            assert!(reports_disk_full_on(text, true), "{text}");
        }
        // Localized Windows wording still carries the error number.
        assert!(reports_disk_full_on(
            "디스크 공간이 부족합니다. (os error 112)",
            true
        ));
        // 112 is EHOSTDOWN and 28 is ERROR_OUT_OF_PAPER on the other family.
        assert!(!reports_disk_full_on("Host is down (os error 112)", false));
        assert!(reports_disk_full_on("(os error 28)", false));
        assert!(!reports_disk_full_on("(os error 28)", true));
        for text in [
            "disk quota exceeded",
            "Permission denied (os error 13)",
            "network error",
        ] {
            assert!(!reports_disk_full_on(text, false), "{text}");
            assert!(!reports_disk_full_on(text, true), "{text}");
        }
    }

    #[test]
    fn rust_storage_full_errors_are_recognized_through_their_rendering() {
        let code = if cfg!(windows) { 112 } else { 28 };
        let error = std::io::Error::from_raw_os_error(code);
        assert_eq!(error.kind(), std::io::ErrorKind::StorageFull);
        assert!(reports_disk_full(&AppError::from_io(&error).message));
    }

    #[test]
    fn a_full_disk_is_restated_once_and_other_failures_keep_their_text() {
        let original =
            AppError::unavailable("python failed (1): ERROR: [Errno 28] No space left on device")
                .with_code("example_code");
        let restated = disk_full_error("runtime installation", original.clone());
        assert!(restated
            .message
            .starts_with("not enough free disk space for the runtime installation:"));
        assert!(
            restated.message.ends_with(&original.message),
            "{}",
            restated.message
        );
        assert_eq!(
            (restated.kind, restated.code),
            (original.kind, original.code)
        );
        assert_eq!(
            disk_full_error("runtime installation", restated.clone()),
            restated
        );

        let unrelated = AppError::unavailable("No matching distribution found for vllm");
        assert_eq!(
            disk_full_error("runtime installation", unrelated.clone()),
            unrelated
        );
        let cancelled = AppError::cancelled("No space left on device while cancelling");
        assert_eq!(
            disk_full_error("runtime installation", cancelled.clone()),
            cancelled
        );
    }
}
