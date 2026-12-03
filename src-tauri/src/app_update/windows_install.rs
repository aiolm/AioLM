//! Which installer registered this copy of the app, read from the Windows
//! uninstall entries. Updating an NSIS installation with the MSI, or the
//! other way round, would leave two registered copies behind, so an
//! installation this app cannot identify is reported as not updatable
//! rather than guessed at.
use super::{AppError, InstallKind, PRODUCT_NAME};
use std::ffi::OsString;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::Path;
use windows_sys::Win32::Foundation::ERROR_SUCCESS;
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER,
    HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY, REG_DWORD, REG_EXPAND_SZ,
    REG_SZ,
};

const UNINSTALL_PATH: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall";

/// Where an installed copy can have registered itself.
///
/// `HKEY_CURRENT_USER\Software` is not redirected, so the per-user NSIS
/// bundle this project ships by default lands in the plain view. The
/// 64-bit machine view holds the per-machine MSI (`ARPINSTALLLOCATION`)
/// and a per-machine NSIS install: the template sets the 64-bit view for
/// x64 builds through `SetContext`/`SetRegView 64`, so its `HKLM\Software`
/// writes are not redirected. The 32-bit view is still checked for
/// 32-bit-view writes (x86 or older/custom installs).
const UNINSTALL_ROOTS: [(HKEY, u32); 3] = [
    (HKEY_CURRENT_USER, 0),
    (HKEY_LOCAL_MACHINE, KEY_WOW64_64KEY),
    (HKEY_LOCAL_MACHINE, KEY_WOW64_32KEY),
];

fn wide(value: &str) -> Vec<u16> {
    OsString::from(value)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

struct Key(HKEY);

impl Drop for Key {
    fn drop(&mut self) {
        unsafe { RegCloseKey(self.0) };
    }
}

/// `view` selects the 64-bit or 32-bit registry view, or 0 for the
/// caller's own view. It is repeated on every open because a subkey is
/// read through the same view as the key it was found in.
fn open(parent: HKEY, path: &str, view: u32) -> Option<Key> {
    let mut handle: HKEY = std::ptr::null_mut();
    let status = unsafe {
        RegOpenKeyExW(
            parent,
            wide(path).as_ptr(),
            0,
            KEY_READ | view,
            &mut handle as *mut HKEY,
        )
    };
    (status == ERROR_SUCCESS && !handle.is_null()).then_some(Key(handle))
}

fn read_raw(key: &Key, name: &str) -> Option<(u32, Vec<u8>)> {
    let name = wide(name);
    let mut kind: u32 = 0;
    let mut size: u32 = 0;
    let status = unsafe {
        RegQueryValueExW(
            key.0,
            name.as_ptr(),
            std::ptr::null(),
            &mut kind,
            std::ptr::null_mut(),
            &mut size,
        )
    };
    if status != ERROR_SUCCESS || size == 0 || size > 64 * 1024 {
        return None;
    }
    let mut buffer = vec![0u8; size as usize];
    let status = unsafe {
        RegQueryValueExW(
            key.0,
            name.as_ptr(),
            std::ptr::null(),
            &mut kind,
            buffer.as_mut_ptr(),
            &mut size,
        )
    };
    (status == ERROR_SUCCESS).then(|| {
        buffer.truncate(size as usize);
        (kind, buffer)
    })
}

fn read_string(key: &Key, name: &str) -> Option<String> {
    let (kind, bytes) = read_raw(key, name)?;
    if kind != REG_SZ && kind != REG_EXPAND_SZ {
        return None;
    }
    let units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| u16::from_le_bytes(*pair))
        .take_while(|unit| *unit != 0)
        .collect();
    let value = OsString::from_wide(&units).to_string_lossy().into_owned();
    (!value.trim().is_empty()).then_some(value)
}

fn read_u32(key: &Key, name: &str) -> Option<u32> {
    let (kind, bytes) = read_raw(key, name)?;
    if kind != REG_DWORD || bytes.len() < 4 {
        return None;
    }
    Some(u32::from_le_bytes(bytes[..4].try_into().ok()?))
}

fn subkeys(key: &Key) -> Vec<String> {
    let mut names = Vec::new();
    for index in 0..4096_u32 {
        let mut name = [0u16; 256];
        let mut length = name.len() as u32;
        let status = unsafe {
            RegEnumKeyExW(
                key.0,
                index,
                name.as_mut_ptr(),
                &mut length,
                std::ptr::null(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if status != ERROR_SUCCESS {
            break;
        }
        names.push(String::from_utf16_lossy(&name[..length as usize]));
    }
    names
}

/// Compare two spellings of the same installation directory as text.
///
/// The NSIS template writes `InstallLocation` quoted (`"$INSTDIR"`), WiX
/// writes `[INSTALLDIR]` with a trailing separator, `current_exe` can come
/// back in the extended `\\?\C:\…` form, and Windows paths compare
/// case-insensitively.
fn comparable_path(value: &str) -> String {
    let value = value.trim().trim_matches('"').trim().replace('/', "\\");
    let value = match value.strip_prefix(r"\\?\UNC\") {
        Some(rest) => format!(r"\\{rest}"),
        None => value
            .strip_prefix(r"\\?\")
            .unwrap_or(value.as_str())
            .to_string(),
    };
    value.trim_end_matches('\\').to_lowercase()
}

/// Whether a registered `InstallLocation` names the directory this
/// executable runs from. The paths are canonicalised when both still
/// exist, which settles short (`PROGRA~1`) and extended spellings and
/// links; otherwise they are compared as normalised text.
fn same_install_location(registered: &str, directory: &Path) -> bool {
    let trimmed = registered.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        return false;
    }
    if let (Ok(registered), Ok(running)) = (
        std::fs::canonicalize(trimmed),
        std::fs::canonicalize(directory),
    ) {
        return registered == running;
    }
    comparable_path(trimmed) == comparable_path(&directory.to_string_lossy())
}

/// The uninstall entry registered for the directory this executable runs
/// from, in one hive and registry view.
fn registered_kind(root: HKEY, view: u32, directory: &Path) -> Option<InstallKind> {
    let uninstall = open(root, UNINSTALL_PATH, view)?;
    for subkey in subkeys(&uninstall) {
        let Some(entry) = open(uninstall.0, &subkey, view) else {
            continue;
        };
        if read_string(&entry, "DisplayName").as_deref() != Some(PRODUCT_NAME) {
            continue;
        }
        let Some(location) = read_string(&entry, "InstallLocation") else {
            continue;
        };
        if !same_install_location(&location, directory) {
            continue;
        }
        // Windows Installer marks its own entries; an NSIS entry is a
        // plain uninstall registration written by the installer itself.
        return Some(if read_u32(&entry, "WindowsInstaller") == Some(1) {
            InstallKind::Msi
        } else {
            InstallKind::Nsis
        });
    }
    None
}

pub(super) fn detect() -> Result<InstallKind, AppError> {
    if !cfg!(target_arch = "x86_64") {
        return Err(AppError::unavailable(
            "in-app updates are published for Windows x64 only",
        ));
    }
    let executable = std::env::current_exe()
        .map_err(|error| AppError::io("could not locate the running executable", &error))?;
    let directory = executable
        .parent()
        .ok_or_else(|| AppError::internal("the running executable has no directory"))?;
    for (root, view) in UNINSTALL_ROOTS {
        if let Some(kind) = registered_kind(root, view, directory) {
            return Ok(kind);
        }
    }
    Err(AppError::unavailable(format!(
        "this copy of {PRODUCT_NAME} is not registered as an installed Windows application, so it cannot replace itself; install the update from the release page instead"
    )))
}

/// Start the installer with its own interface, so the user confirms the
/// installation and sees its progress and any elevation prompt.
pub(super) fn launch(kind: InstallKind, path: &Path) -> Result<(), AppError> {
    let mut command = match kind {
        InstallKind::Nsis => crate::procutil::std_command(path),
        InstallKind::Msi => {
            // Resolved from the Windows directory rather than PATH.
            let root = std::env::var("SystemRoot").map_err(|_| {
                AppError::unavailable("SystemRoot is not set; cannot locate msiexec")
            })?;
            let msiexec = Path::new(&root).join("System32").join("msiexec.exe");
            let mut command = crate::procutil::std_command(&msiexec);
            command.arg("/i").arg(path);
            command
        }
        #[cfg(test)]
        InstallKind::Dmg(_) | InstallKind::Deb(_) => {
            return Err(AppError::validation("installer does not match Windows"));
        }
    };
    command.spawn().map_err(|error| {
        let message = crate::procutil::spawn_error(path, &error);
        if error.raw_os_error() == Some(1223) {
            AppError::denied(message)
        } else {
            AppError::unavailable(message)
        }
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_install_location_matches_the_forms_the_installers_and_windows_write() {
        // A directory that does not exist, so this exercises the text
        // comparison the canonicalising path falls back to.
        let directory = Path::new(r"C:\Program Files\AioLM");
        // NSIS quotes `$INSTDIR`, WiX ends `[INSTALLDIR]` with a
        // separator, and Windows compares paths case-insensitively.
        assert!(same_install_location(
            "\"C:\\Program Files\\AioLM\"",
            directory
        ));
        assert!(same_install_location(r"C:\Program Files\AioLM\", directory));
        assert!(same_install_location(r"c:\program files\aiolm", directory));
        assert!(same_install_location(" C:/Program Files/AioLM ", directory));
        // `current_exe` can hand back the extended form.
        assert!(same_install_location(
            r"C:\Program Files\AioLM",
            Path::new(r"\\?\C:\Program Files\AioLM")
        ));
        assert!(same_install_location(
            r"\\?\C:\Program Files\AioLM\",
            directory
        ));
        assert!(same_install_location(
            r"\\server\share\AioLM",
            Path::new(r"\\?\UNC\server\share\AioLM")
        ));
        assert!(!same_install_location(
            r"C:\Program Files\AioLM Nightly",
            directory
        ));
        assert!(!same_install_location("", directory));
        assert!(!same_install_location("   ", directory));
    }

    /// The directory an installed copy actually runs from exists, so this
    /// covers the canonicalising branch, including the short-name and
    /// extended spellings `current_exe` and the registry can disagree on.
    #[test]
    fn an_existing_install_location_matches_through_its_canonical_path() {
        let root = std::env::temp_dir().join(format!(
            "aiolm-update-location-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let directory = root.join("AioLM");
        std::fs::create_dir_all(&directory).expect("create the test install directory");
        assert!(same_install_location(
            &format!("\"{}\"", directory.display()),
            &directory
        ));
        assert!(same_install_location(
            &format!("{}\\", directory.display()),
            &directory
        ));
        assert!(same_install_location(
            &directory.to_string_lossy().to_uppercase(),
            &directory
        ));
        assert!(!same_install_location(&root.to_string_lossy(), &directory));
        std::fs::remove_dir_all(&root).expect("remove the test install directory");
    }
}
