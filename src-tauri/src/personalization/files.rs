//! File access for instructions and skills: link-following save targets,
//! bounded regular-file reads, atomic replacement, decoding and revisions.

use super::{AGENTS_FILE, BOM, MAX_FILE_BYTES};
use crate::error::{AppError, ErrorKind as AppErrorKind};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};

/// The file a save replaces: `path` itself, or the file a link at `path`
/// points to. A link that cannot be followed to a file is an error rather
/// than something to replace with a plain file.
pub(super) fn write_target(path: &Path) -> Result<PathBuf, AppError> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(path.to_path_buf()),
        Err(error) => return Err(file_error(path, error)),
    };
    if metadata.is_dir() {
        return Err(AppError::validation(format!(
            "{} is a folder, not a file.",
            path.display()
        )));
    }
    if !metadata.file_type().is_symlink() {
        return Ok(path.to_path_buf());
    }
    let link_error = || {
        format!(
            "{} is a link whose target is not an existing file. AioLM will not replace the link; fix or remove it first.",
            path.display()
        )
    };
    let target = fs::canonicalize(path)
        .map_err(|error| AppError::new(file_error_kind(&error), link_error()))?;
    if !fs::metadata(&target).is_ok_and(|metadata| metadata.is_file()) {
        return Err(AppError::validation(link_error()));
    }
    Ok(target)
}

/// Reads at most one byte past the limit, so an oversized file is detected
/// without reading all of it. Only regular files are read: the path is
/// checked before opening, so a FIFO or device is never opened and cannot
/// block, and the opened handle is checked again in case the path changed.
pub(super) fn read_bounded(path: &Path) -> std::io::Result<Vec<u8>> {
    let not_a_file = || std::io::Error::new(ErrorKind::InvalidInput, "it is not a regular file");
    if !fs::metadata(path)?.is_file() {
        return Err(not_a_file());
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Should the path become a FIFO after the check, opening it still
        // returns at once instead of waiting for a writer.
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(not_a_file());
    }
    // The opened handle's length is only an allocation hint; the bounded read
    // still observes the current bytes and enforces the limit below.
    let capacity = usize::try_from(metadata.len())
        .unwrap_or(MAX_FILE_BYTES + 1)
        .min(MAX_FILE_BYTES + 1);
    let mut bytes = Vec::with_capacity(capacity);
    file.take(MAX_FILE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > MAX_FILE_BYTES {
        return Err(std::io::Error::new(
            ErrorKind::FileTooLarge,
            format!("it is larger than {} KiB", MAX_FILE_BYTES / 1024),
        ));
    }
    Ok(bytes)
}

/// Writes `bytes` to a new file beside `target` and renames it over `target`,
/// so readers see the old or the new file and never a partial one. On Unix
/// the new file is created with the permissions of the file it replaces, so
/// a private (0600) `AGENTS.md` is never readable by others, not even while
/// it is being written.
pub(super) fn replace_file(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;

    let parent = target
        .parent()
        .ok_or_else(|| std::io::Error::new(ErrorKind::InvalidInput, "it has no parent folder"))?;
    fs::create_dir_all(parent)?;
    let name = target
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(AGENTS_FILE);
    let temp = parent.join(format!(".{name}.tmp-{}", uuid::Uuid::new_v4().simple()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mode = fs::metadata(target)
            .ok()
            .map(|metadata| metadata.permissions().mode() & 0o777);
        if let Some(mode) = mode {
            options.mode(mode);
        }
        mode
    };
    let result = (|| {
        let mut file = options.open(&temp)?;
        // `mode` above is narrowed by the umask; set it exactly.
        #[cfg(unix)]
        if let Some(mode) = mode {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(mode))?;
        }
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, target)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

pub(super) fn file_error(path: &Path, error: std::io::Error) -> AppError {
    AppError::new(
        file_error_kind(&error),
        format!("{} could not be read: {error}.", path.display()),
    )
}

pub(super) fn file_error_kind(error: &std::io::Error) -> AppErrorKind {
    match error.kind() {
        ErrorKind::InvalidData | ErrorKind::InvalidInput | ErrorKind::FileTooLarge => {
            AppErrorKind::Validation
        }
        _ => AppError::io_kind(error),
    }
}

/// UTF-8 text, with a leading byte-order mark removed.
pub(super) fn decode(path: &Path, mut bytes: Vec<u8>) -> Result<String, AppError> {
    if bytes.starts_with(BOM) {
        drop(bytes.drain(..BOM.len()));
    }
    String::from_utf8(bytes)
        .map_err(|_| AppError::validation(format!("{} is not UTF-8 text.", path.display())))
}

pub(super) fn revision(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
