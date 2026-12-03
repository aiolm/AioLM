use super::*;

fn query(arguments: &[&std::ffi::OsStr]) -> Result<String, AppError> {
    let mut command = crate::procutil::std_command("/usr/bin/dpkg-query");
    command
        .arg("--admindir=/var/lib/dpkg")
        .args(arguments)
        .env("LC_ALL", "C")
        .env("DPKG_COLORS", "never");
    let output = crate::procutil::capture_stdout_with_cap(
        &mut command,
        Duration::from_secs(3),
        64 * 1024,
    )
    .map_err(|error| AppError::io("could not identify the installed Debian package", &error))?;
    if !output.status.success() {
        return Err(AppError::unavailable(
            "the executable is not owned by an installed Debian package",
        ));
    }
    String::from_utf8(output.stdout)
        .map_err(|_| AppError::unavailable("Debian package information is not UTF-8"))
}

pub(super) fn detect() -> Result<InstallKind, AppError> {
    let unsupported = || {
        AppError::unavailable("this copy is not a supported installed Debian package; use the release page for AppImage or manual updates")
    };
    let Some(kind @ InstallKind::Deb(arch)) =
        unix_install_kind("linux", std::env::consts::ARCH)
    else {
        return Err(unsupported());
    };
    let executable = std::env::current_exe()
        .and_then(std::fs::canonicalize)
        .map_err(|error| AppError::io("could not locate the running executable", &error))?;
    if executable.file_name() != Some(std::ffi::OsStr::new("aiolm")) {
        return Err(unsupported());
    }
    let owner = query(&["--search".as_ref(), "--".as_ref(), executable.as_os_str()])
        .ok()
        .and_then(|text| deb_package_owner(&text, &executable, arch))
        .ok_or_else(unsupported)?;
    let status = query(&[
        "--show".as_ref(),
        "--showformat=${Package}\t${db:Status-Status}\t${Architecture}\n".as_ref(),
        "--".as_ref(),
        owner.as_ref(),
    ])?;
    if !deb_status_matches(&status, arch) {
        return Err(unsupported());
    }
    if !Path::new("/usr/bin/xdg-open").is_file() {
        return Err(AppError::unavailable(
            "no desktop installer launcher is available; use the release page instead",
        ));
    }
    Ok(kind)
}
