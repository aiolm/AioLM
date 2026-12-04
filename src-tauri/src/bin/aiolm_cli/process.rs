//! Process identity checks and termination for the managed server and its log
//! collector.

use super::state::HeadlessState;
use aiolm_lib::server;
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(target_os = "linux")]
use std::fs;
#[cfg(windows)]
use std::process::Stdio;

#[cfg(windows)]
pub(super) const HEADLESS_CREATION_FLAGS: u32 = 0x0000_0008 | 0x0000_0200 | 0x0800_0000;

pub(super) fn process_is_llama_server(pid: u32) -> bool {
    process_image_path(pid)
        .and_then(|path| path.file_name().map(|name| name.to_owned()))
        .is_some_and(|name| {
            name.to_string_lossy()
                .to_ascii_lowercase()
                .contains("llama-server")
        })
}

pub(super) fn process_is_alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject};
        let handle = unsafe { OpenProcess(0x0010_0000, 0, pid) }; // SYNCHRONIZE
        if handle.is_null() {
            return false;
        }
        let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
        unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) == 258 } // WAIT_TIMEOUT
    }
    #[cfg(unix)]
    {
        let Ok(pid) = libc::pid_t::try_from(pid) else {
            return false;
        };
        if pid <= 0 {
            return false;
        }
        // Signal 0 checks existence without signaling the process. EPERM also
        // means a process exists, but the caller has no right to signal it.
        (unsafe { libc::kill(pid, 0) == 0 })
            || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = pid;
        false
    }
}

#[cfg(windows)]
pub(super) fn process_image_path(pid: u32) -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    // WMI process queries are not available under every restricted Windows token.
    // QueryFullProcessImageNameW only needs the limited process information right.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut buffer = vec![0_u16; 32_768];
        let mut length = buffer.len() as u32;
        let success = QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut length);
        let _ = CloseHandle(handle);
        if success == 0 || length == 0 {
            return None;
        }
        Some(PathBuf::from(OsString::from_wide(
            &buffer[..length as usize],
        )))
    }
}

#[cfg(target_os = "linux")]
pub(super) fn process_image_path(pid: u32) -> Option<PathBuf> {
    fs::read_link(format!("/proc/{pid}/exe")).ok()
}

#[cfg(target_os = "macos")]
pub(super) fn process_image_path(pid: u32) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStringExt;

    let pid = libc::pid_t::try_from(pid).ok().filter(|pid| *pid > 0)?;
    let mut buffer = vec![0_u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: proc_pidpath receives a writable buffer of the documented maximum
    // size. The returned path is preserved as OS bytes, including non-UTF8 names.
    let length =
        unsafe { libc::proc_pidpath(pid, buffer.as_mut_ptr().cast(), buffer.len() as u32) };
    if length <= 0 || length as usize >= buffer.len() {
        return None;
    }
    buffer.truncate(length as usize);
    Some(PathBuf::from(std::ffi::OsString::from_vec(buffer)))
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
pub(super) fn process_image_path(_pid: u32) -> Option<PathBuf> {
    None
}

pub(super) fn process_matches_executable(pid: u32, executable: &Path) -> bool {
    let expected = executable
        .canonicalize()
        .unwrap_or_else(|_| executable.to_path_buf());
    #[cfg(windows)]
    {
        let Some(actual) = process_image_path(pid) else {
            return false;
        };
        let actual = actual.canonicalize().unwrap_or(actual);
        actual
            .to_string_lossy()
            .eq_ignore_ascii_case(&expected.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        process_image_path(pid)
            .and_then(|path| path.canonicalize().ok())
            .map(|path| path == expected)
            .unwrap_or(false)
    }
}

pub(super) fn state_process_is_managed(state: &HeadlessState) -> bool {
    !state.executable.trim().is_empty()
        && process_matches_executable(state.pid, Path::new(&state.executable))
}

pub(super) fn owned_server_executable(child: &mut server::Child) -> Result<String, String> {
    let running =
        |child: &mut server::Child| match child.try_wait().map_err(|error| error.to_string())? {
            None => Ok(()),
            Some(status) => Err(format!(
                "headless server exited before ownership transfer: {status}"
            )),
        };
    running(child)?;
    // An entry point can exec its native engine during startup. Capture the
    // image while this exact child is still owned, rather than retaining the
    // interpreter from the launch plan for later status/stop checks.
    let executable = process_image_path(child.id())
        .ok_or("cannot identify the owned headless server executable")?
        .canonicalize()
        .map_err(|error| format!("cannot retain the owned headless server executable: {error}"))?
        .into_os_string()
        .into_string()
        .map_err(|_| "cannot retain a non-UTF-8 headless server executable")?;
    running(child)?;
    Ok(executable)
}

pub(super) fn terminate_pid(pid: u32) -> Result<(), String> {
    #[cfg(windows)]
    {
        // taskkill writes success messages to stdout. Suppress them so stop and
        // restart retain the CLI's single JSON response contract.
        let mut command = Command::new("taskkill");
        command
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = aiolm_lib::OwnedChild::spawn(&mut command)
            .map_err(|error| format!("taskkill failed: {error}"))?;
        let status = child
            .wait()
            .map_err(|error| format!("taskkill failed: {error}"))?;
        if !status.success() {
            return Err(format!("taskkill returned {status}"));
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        // New headless servers own a process group; legacy servers may not.
        // Never signal the CLI's inherited group for an older saved record.
        let target = if unsafe { libc::getpgid(pid as libc::pid_t) } == pid as libc::pid_t {
            format!("-{pid}")
        } else {
            pid.to_string()
        };
        let mut command = Command::new("kill");
        command.args(["-TERM", "--", &target]);
        let mut child = aiolm_lib::OwnedChild::spawn(&mut command)
            .map_err(|error| format!("kill failed: {error}"))?;
        let status = child
            .wait()
            .map_err(|error| format!("kill failed: {error}"))?;
        if !status.success() {
            return Err(format!("kill returned {status}"));
        }
        Ok(())
    }
}

pub(super) async fn wait_for_process_exit(
    pid: u32,
    executable: &Path,
    limit: std::time::Duration,
) -> Result<(), String> {
    tokio::time::timeout(limit, async {
        while process_is_alive(pid) && process_matches_executable(pid, executable) {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .map_err(|_| {
        format!(
            "headless process {pid} did not exit within {} seconds; its state was retained",
            limit.as_secs_f64()
        )
    })
}

pub(super) fn log_collector_is_alive(state: &HeadlessState) -> bool {
    state.log_collector.as_ref().is_some_and(|collector| {
        process_is_alive(collector.pid)
            && process_matches_executable(collector.pid, Path::new(&collector.executable))
    })
}

pub(super) async fn wait_for_log_collector(state: &HeadlessState) -> Result<(), String> {
    if let Some(collector) = &state.log_collector {
        wait_for_process_exit(
            collector.pid,
            Path::new(&collector.executable),
            std::time::Duration::from_secs(10),
        )
        .await?;
    }
    Ok(())
}
