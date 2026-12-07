//! Bounded headless server log: the collector process, its spawn and the
//! tail reader.

use super::redact::redact_log_text;
use super::state::LogCollectorIdentity;
use aiolm_lib::runtime;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::{env, fs};

#[cfg(windows)]
use super::process::HEADLESS_CREATION_FLAGS;

pub(super) const MAX_HEADLESS_LOG_BYTES: usize = 1024 * 1024;
const MAX_HEADLESS_LOG_LINE_BYTES: usize = 64 * 1024;
pub(super) const INTERNAL_LOG_COLLECTOR: &str = "--internal-headless-log";

// Until startup succeeds, failure must also stop the log collector. Once the
// server owns the pipe writers, EOF ends the collector even after this CLI exits.
pub(super) struct PendingLogCollector(pub(super) Option<aiolm_lib::OwnedChild>);

pub(super) fn read_bounded_log(path: &Path) -> std::io::Result<Vec<u8>> {
    let metadata = fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "headless log is not a regular file",
        ));
    }
    let mut file = fs::File::open(path)?;
    let length = file.metadata()?.len();
    if length > MAX_HEADLESS_LOG_BYTES as u64 {
        file.seek(SeekFrom::End(-(MAX_HEADLESS_LOG_BYTES as i64)))?;
    }
    let mut content = Vec::with_capacity(length.min(MAX_HEADLESS_LOG_BYTES as u64) as usize);
    file.take(MAX_HEADLESS_LOG_BYTES as u64)
        .read_to_end(&mut content)?;
    Ok(content)
}

pub(super) fn append_log_chunk(path: &Path, chunk: &[u8]) -> std::io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "headless log is not a regular file",
            ));
        }
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    let redacted = redact_log_text(&String::from_utf8_lossy(chunk));
    let mut file = fs::OpenOptions::new()
        .create(true)
        .read(true)
        .append(true)
        .open(path)?;
    file.write_all(redacted.as_bytes())?;
    // Amortize compaction over at least one full retention window of appends.
    // Readers still expose only the newest MAX_HEADLESS_LOG_BYTES.
    if file.metadata()?.len() > (2 * MAX_HEADLESS_LOG_BYTES) as u64 {
        file.seek(SeekFrom::End(-(MAX_HEADLESS_LOG_BYTES as i64)))?;
        let mut retained = Vec::with_capacity(MAX_HEADLESS_LOG_BYTES);
        (&mut file)
            .take(MAX_HEADLESS_LOG_BYTES as u64)
            .read_to_end(&mut retained)?;
        // Windows append-only handles cannot truncate. A separate writable
        // handle compacts this single-writer log after retaining its tail.
        let mut compact = fs::OpenOptions::new().write(true).open(path)?;
        compact.write_all(&retained)?;
        compact.set_len(retained.len() as u64)?;
    }
    Ok(())
}

pub(super) fn collect_headless_log(mut reader: impl Read, path: &Path) -> std::io::Result<()> {
    let mut buffer = [0_u8; 8192];
    let mut line = Vec::new();
    let mut oversized = false;
    loop {
        let size = match reader.read(&mut buffer) {
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            result => result?,
        };
        let mut completed = Vec::new();
        for &byte in &buffer[..size] {
            if byte == b'\n' {
                if oversized {
                    completed.extend_from_slice(b"[oversized headless log line omitted]\n");
                } else {
                    completed.extend_from_slice(&line);
                    completed.push(b'\n');
                }
                line.clear();
                oversized = false;
            } else if !oversized {
                if line.len() == MAX_HEADLESS_LOG_LINE_BYTES {
                    line.clear();
                    oversized = true;
                } else {
                    line.push(byte);
                }
            }
        }
        if size == 0 {
            if oversized {
                completed.extend_from_slice(b"[oversized headless log line omitted]\n");
            } else {
                completed.extend_from_slice(&line);
            }
        }
        // Redact complete logical lines so a secret split across pipe reads
        // cannot escape filtering. Oversized lines never accumulate unboundedly.
        if !completed.is_empty() {
            // A full disk or temporarily unavailable log must not close the
            // server's pipe. Keep draining and retry on subsequent output.
            let _ = append_log_chunk(path, &completed);
        }
        if size == 0 {
            return Ok(());
        }
    }
}

pub(super) fn spawn_log_collector(
) -> Result<(PendingLogCollector, LogCollectorIdentity, Stdio, Stdio), String> {
    let executable = env::current_exe().map_err(|error| error.to_string())?;
    let (reader, writer) = std::io::pipe().map_err(|error| error.to_string())?;
    let stderr = writer.try_clone().map_err(|error| error.to_string())?;
    let mut command = Command::new(&executable);
    command
        .arg(INTERNAL_LOG_COLLECTOR)
        .env_clear()
        .envs(runtime::child_environment())
        .env("AIOLM_HOME", aiolm_lib::home::resolve_aiolm_home()?)
        .stdin(reader)
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    let child =
        aiolm_lib::OwnedChild::spawn_with_creation_flags(&mut command, HEADLESS_CREATION_FLAGS);
    #[cfg(not(windows))]
    let child = aiolm_lib::OwnedChild::spawn(&mut command);
    let child =
        child.map_err(|error| format!("failed to start headless log collector: {error}"))?;
    let identity = LogCollectorIdentity {
        pid: child.id(),
        executable: executable.to_string_lossy().into_owned(),
    };
    Ok((
        PendingLogCollector(Some(child)),
        identity,
        writer.into(),
        stderr.into(),
    ))
}
