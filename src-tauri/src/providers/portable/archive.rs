//! Bundle archives: hashing, staging, writing and verified reading.

use super::fail;
use super::manifest::{
    safe_archive_path, validate_manifest, PortableExportInfo, PortableManifest,
    MAX_PORTABLE_ARCHIVE_BYTES, MAX_PORTABLE_ENTRIES, MAX_PORTABLE_EXTRACTED_BYTES,
    MAX_PORTABLE_MANIFEST_BYTES, MAX_PORTABLE_WHEEL_BYTES, PORTABLE_MANIFEST_NAME,
    PORTABLE_WHEELS_DIR,
};
use crate::error::AppError;
use crate::providers::python_env::StagingCleanup;
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

#[cfg(test)]
use crate::providers::{python_env, ProviderId};
#[cfg(test)]
use std::path::PathBuf;

#[cfg(test)]
pub(super) fn sha256_bytes(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(bytes))
}

pub(super) fn sha256_file_cancellable(
    path: &Path,
    cancel: &AtomicBool,
) -> Result<String, AppError> {
    use sha2::{Digest, Sha256};
    let mut file = fs::File::open(path).map_err(|e| AppError::from_io(&e))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 1024 * 1024];
    loop {
        ensure_not_cancelled(cancel)?;
        let read = file.read(&mut buffer).map_err(|e| AppError::from_io(&e))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// Fresh portable identity. Import never reuses an existing id, so it can
/// never replace another runtime.
pub fn portable_id(version: &str) -> String {
    let slug: String = version
        .chars()
        .map(|v| {
            if v.is_ascii_alphanumeric() {
                v.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    let slug = slug.trim_matches('-');
    let rand = &uuid::Uuid::new_v4().simple().to_string()[..12];
    let slug = &slug[..slug.len().min(64 - "portable-".len() - 1 - rand.len())];
    format!("portable-{slug}-{rand}")
}

#[cfg(test)]
pub(super) fn provider_root(provider: ProviderId) -> PathBuf {
    python_env::providers_root().join(provider.as_str())
}

pub(super) fn ensure_not_cancelled(cancel: &AtomicBool) -> Result<(), AppError> {
    if cancel.load(Ordering::Acquire) {
        Err(AppError::cancelled("portable runtime operation cancelled"))
    } else {
        Ok(())
    }
}

/// Write one bundle archive from a validated manifest and a directory of
/// wheel files. The archive is built at a temp path and renamed once, so a
/// failed or cancelled export never leaves a partial bundle behind.
pub fn write_archive(
    manifest: &PortableManifest,
    wheels_dir: &Path,
    output: &Path,
    cancel: &AtomicBool,
) -> Result<PortableExportInfo, AppError> {
    validate_manifest(manifest)?;
    let output_name = output
        .file_name()
        .and_then(|v| v.to_str())
        .ok_or_else(|| fail("export path has no valid filename"))?;
    if !output_name.to_ascii_lowercase().ends_with(".zip") {
        return Err(fail("portable export must use a .zip filename"));
    }
    let parent = output
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent).map_err(|e| AppError::from_io(&e))?;
    let mut total: u64 = 0;
    for wheel in &manifest.wheels {
        ensure_not_cancelled(cancel)?;
        let path = wheels_dir.join(&wheel.filename);
        let metadata = fs::symlink_metadata(&path).map_err(|e| AppError::from_io(&e))?;
        if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() != wheel.size
        {
            return Err(fail(format!(
                "wheel changed while exporting: {}",
                wheel.filename
            )));
        }
        if sha256_file_cancellable(&path, cancel)? != wheel.sha256.to_lowercase() {
            return Err(fail(format!(
                "wheel hash mismatch while exporting: {}",
                wheel.filename
            )));
        }
        total = total
            .checked_add(wheel.size)
            .ok_or_else(|| fail("portable bundle exceeds the size limit"))?;
        if total > MAX_PORTABLE_EXTRACTED_BYTES {
            return Err(fail("portable bundle exceeds the size limit"));
        }
    }
    let manifest_bytes = serde_json::to_vec_pretty(manifest).map_err(|e| e.to_string())?;
    if manifest_bytes.len() as u64 > MAX_PORTABLE_MANIFEST_BYTES {
        return Err(fail("portable bundle manifest exceeds the size limit"));
    }
    let temp = parent.join(format!(".{output_name}.part-{}", short_nonce()));
    let result = (|| -> Result<PortableExportInfo, AppError> {
        let file = fs::File::create(&temp).map_err(|e| AppError::from_io(&e))?;
        let mut archive = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        archive
            .start_file(PORTABLE_MANIFEST_NAME, options)
            .map_err(|e| e.to_string())?;
        archive
            .write_all(&manifest_bytes)
            .map_err(|e| AppError::from_io(&e))?;
        for wheel in &manifest.wheels {
            ensure_not_cancelled(cancel)?;
            archive
                .start_file(format!("{PORTABLE_WHEELS_DIR}/{}", wheel.filename), options)
                .map_err(|e| e.to_string())?;
            let mut input = fs::File::open(wheels_dir.join(&wheel.filename))
                .map_err(|e| AppError::from_io(&e))?;
            let (size, digest) = copy_hashed(&mut input, &mut archive, wheel.size, cancel)?;
            if size != wheel.size || digest != wheel.sha256.to_lowercase() {
                return Err(fail(format!(
                    "wheel changed while exporting: {}",
                    wheel.filename
                )));
            }
        }
        archive.finish().map_err(|e| e.to_string())?;
        let bytes = fs::metadata(&temp)
            .map_err(|e| AppError::from_io(&e))?
            .len();
        if bytes > MAX_PORTABLE_ARCHIVE_BYTES {
            return Err(fail(
                "exported portable bundle exceeds the archive size limit",
            ));
        }
        let digest = sha256_file_cancellable(&temp, cancel)?;
        if output.is_dir() {
            return Err(fail(format!(
                "export path is a directory: {}",
                output.display()
            )));
        }
        if output.exists() {
            return Err(fail("export path already exists; choose a new .zip file"));
        }
        fs::rename(&temp, output).map_err(|e| AppError::from_io(&e))?;
        Ok(PortableExportInfo {
            path: output.to_string_lossy().into_owned(),
            provider: manifest.provider,
            runtime_id: String::new(),
            variant: manifest.variant.clone(),
            version: manifest.version.clone(),
            archive_sha256: digest,
            bytes,
            wheels: manifest.wheels.len(),
        })
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

pub(super) fn short_nonce() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..12].to_owned()
}

/// Copy large wheels with fixed memory, checking cancellation every chunk.
fn copy_hashed(
    input: &mut impl Read,
    output: &mut impl Write,
    max: u64,
    cancel: &AtomicBool,
) -> Result<(u64, String), AppError> {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    let mut total = 0u64;
    let mut buffer = [0u8; 64 * 1024];
    loop {
        ensure_not_cancelled(cancel)?;
        let count = input.read(&mut buffer).map_err(|e| AppError::from_io(&e))?;
        if count == 0 {
            break;
        }
        total = total
            .checked_add(count as u64)
            .ok_or_else(|| fail("wheel exceeds its declared size"))?;
        if total > max {
            return Err(fail("wheel exceeds its declared size"));
        }
        output
            .write_all(&buffer[..count])
            .map_err(|e| AppError::from_io(&e))?;
        hasher.update(&buffer[..count]);
    }
    Ok((total, format!("{:x}", hasher.finalize())))
}

pub(super) fn create_staging(home: &Path, purpose: &str) -> Result<StagingCleanup, AppError> {
    let mut home_builder = fs::DirBuilder::new();
    home_builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut home_builder, 0o700);
    home_builder
        .create(home)
        .map_err(|error| AppError::from_io(&error))?;
    let path = home.join(format!(
        "portable-{purpose}-{}",
        uuid::Uuid::new_v4().simple()
    ));
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder
        .create(&path)
        .map_err(|error| AppError::from_io(&error))?;
    Ok(StagingCleanup(path))
}

/// Read and fully verify one bundle archive: bounds, entry policy (no path
/// escapes, no symlinks, no collisions, wheels only), manifest schema,
/// wheel hashes and sizes. Pure filesystem work: nothing is executed.
pub(super) fn read_archive_files(
    archive: &Path,
    cancel: &AtomicBool,
    home: &Path,
) -> Result<(PortableManifest, StagingCleanup), AppError> {
    let metadata = fs::metadata(archive).map_err(|e| AppError::from_io(&e))?;
    if !metadata.is_file() {
        return Err(fail("portable bundle path is not a file"));
    }
    if metadata.len() > MAX_PORTABLE_ARCHIVE_BYTES {
        return Err(fail("portable bundle exceeds the archive size limit"));
    }
    let file = fs::File::open(archive).map_err(|e| AppError::from_io(&e))?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| AppError::validation(e.to_string()))?;
    if zip.len() > MAX_PORTABLE_ENTRIES {
        return Err(fail("portable bundle contains too many entries"));
    }
    // The wheels are unpacked into private staging under `home`; refuse a
    // volume that cannot hold their declared size before writing any.
    if let Some(bytes) = crate::runtime::zip_declared_bytes(&mut zip) {
        crate::runtime::ensure_free_space("runtime installation", home, bytes)?;
    }
    let mut seen = HashSet::new();
    let mut manifest_bytes: Option<Vec<u8>> = None;
    let staging = create_staging(home, "import")?;
    let mut wheels: BTreeMap<String, (u64, String)> = BTreeMap::new();
    let mut total: u64 = 0;
    for index in 0..zip.len() {
        ensure_not_cancelled(cancel)?;
        let mut entry = zip
            .by_index(index)
            .map_err(|e| AppError::validation(e.to_string()))?;
        let mode = entry.unix_mode();
        if mode.is_some_and(|m| (m & 0o170000) == 0o120000) {
            return Err(fail("portable bundle contains a symbolic link"));
        }
        let name = entry
            .name()
            .map_err(|e| AppError::validation(e.to_string()))?
            .into_owned();
        let relative = safe_archive_path(&name)?;
        if !seen.insert(relative.clone()) {
            return Err(fail(format!("portable bundle repeats a file path: {name}")));
        }
        if entry.is_dir() {
            return Err(fail(format!(
                "unexpected directory in portable bundle: {name}"
            )));
        }
        let size = entry.size();
        if size > MAX_PORTABLE_WHEEL_BYTES && name != PORTABLE_MANIFEST_NAME {
            return Err(fail(format!("portable bundle entry is too large: {name}")));
        }
        total = total
            .checked_add(size)
            .ok_or_else(|| fail("portable bundle exceeds the size limit"))?;
        if total > MAX_PORTABLE_EXTRACTED_BYTES {
            return Err(fail("portable bundle exceeds the size limit"));
        }
        if name == PORTABLE_MANIFEST_NAME {
            if size > MAX_PORTABLE_MANIFEST_BYTES {
                return Err(fail("portable bundle manifest exceeds the size limit"));
            }
            let mut bytes = Vec::new();
            entry
                .take(size.saturating_add(1))
                .read_to_end(&mut bytes)
                .map_err(|e| e.to_string())?;
            if bytes.len() as u64 != size {
                return Err(fail("invalid manifest size"));
            }
            manifest_bytes = Some(bytes);
        } else {
            let filename = relative.file_name().unwrap().to_string_lossy().into_owned();
            let mut output = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(staging.0.join(&filename))
                .map_err(|e| e.to_string())?;
            let verified = copy_hashed(&mut entry, &mut output, size, cancel)?;
            if verified.0 != size {
                return Err(fail("invalid wheel size"));
            }
            wheels.insert(filename, verified);
        }
    }
    let manifest_bytes = manifest_bytes.ok_or_else(|| fail("portable bundle has no manifest"))?;
    let manifest: PortableManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|e| AppError::validation(format!("invalid portable bundle manifest: {e}")))?;
    validate_manifest(&manifest)?;
    if wheels.len() != manifest.wheels.len() {
        return Err(fail(
            "portable bundle wheel count does not match its manifest",
        ));
    }
    for wheel in &manifest.wheels {
        ensure_not_cancelled(cancel)?;
        let (size, digest) = wheels.get(&wheel.filename).ok_or_else(|| {
            fail(format!(
                "portable bundle is missing wheel {}",
                wheel.filename
            ))
        })?;
        if *size != wheel.size {
            return Err(fail(format!(
                "wheel {} has an unexpected size",
                wheel.filename
            )));
        }
        if *digest != wheel.sha256.to_lowercase() {
            return Err(fail(format!(
                "wheel {} failed its SHA-256 check",
                wheel.filename
            )));
        }
    }
    Ok((manifest, staging))
}

/// Small synthetic fixtures use the same streamed verifier as production.
#[cfg(test)]
type VerifiedFixtureBundle = (PortableManifest, Vec<(String, Vec<u8>)>);

#[cfg(test)]
pub(super) fn read_archive(
    archive: &Path,
    cancel: &AtomicBool,
) -> Result<VerifiedFixtureBundle, AppError> {
    let (manifest, staging) = read_archive_files(archive, cancel, archive.parent().unwrap())?;
    let wheels = manifest
        .wheels
        .iter()
        .map(|wheel| {
            fs::read(staging.0.join(&wheel.filename))
                .map(|bytes| (wheel.filename.clone(), bytes))
                .map_err(|e| e.to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok((manifest, wheels))
}
