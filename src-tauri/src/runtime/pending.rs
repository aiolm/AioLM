//! Inference-engine archives that stopped before the install finished -
//! cancelled mid-download, dropped by a transport failure, or cut off by
//! quitting the app - so the next install of the same runtime can continue
//! the transfer byte for byte instead of refetching hundreds of megabytes.
//!
//! An entry records which archives a runtime install plans to fetch and how
//! big the finished files are once response headers have revealed it. The
//! bytes themselves stay in the downloads directory under a name re-derivable
//! from the entry alone (`.{backend}-{build}-{asset}`, see `partial_path`),
//! and how much of each is already there is measured from disk whenever the
//! list is read, so the list never claims progress that was lost.
//!
//! Only archives with a published SHA-256 digest participate. A pull-request
//! *source* archive has no pinned digest (`install_pr_with`'s source-build
//! path), so bytes kept from it could never be checked before they are
//! appended to again; that path is a developer path, and there a re-download
//! is the honest behavior. The prebuilt PR *artifact* does carry a digest and
//! resumes like any release archive.
//!
//! These deterministic names are deliberately outside the startup orphan
//! sweep (`cleanup::is_runtime_download_file_name` only recognizes names
//! beginning with a random 12-hex nonce): an interrupted runtime download is
//! intentional resume state, bounded by `MAX_ENTRIES` and cleared by the next
//! install of the same runtime or by an explicit discard - never by age.
use super::*;

/// Interrupted runtime downloads kept; the oldest beyond this are forgotten.
const MAX_ENTRIES: usize = 8;
/// The list is a handful of short records; anything larger is not one.
const MAX_STORE_BYTES: u64 = 4 * 1024 * 1024;
/// Serializes store read-modify-write cycles across concurrent installs.
static STORE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct PendingRuntimeFile {
    /// Release asset basename, validated before it was ever stored.
    pub name: String,
    /// The full archive size once response headers have revealed it.
    #[serde(default)]
    pub total: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct PendingRuntimeDownload {
    pub id: String,
    /// `"release"` or `"pr"`.
    pub kind: String,
    pub backend: String,
    pub build: String,
    /// The pull request as the user named it, e.g. `"#123"`; PR entries only.
    #[serde(default)]
    pub source: Option<String>,
    /// The confirmed head commit a PR archive was resolved to; PR entries only.
    #[serde(default)]
    pub commit: Option<String>,
    /// The main release asset's basename, for display.
    pub file_name: String,
    /// Sum of the file totals response headers have revealed (0 until then).
    pub total: u64,
    /// Partial bytes on disk, measured when the list is read.
    #[serde(default)]
    pub received: u64,
    /// Unix seconds when this entry last recorded activity.
    pub updated_at: u64,
    pub files: Vec<PendingRuntimeFile>,
}

impl PendingRuntimeDownload {
    pub(super) fn new(
        kind: &str,
        backend: &str,
        build: &str,
        source: Option<&str>,
        commit: Option<&str>,
        file_name: &str,
        files: Vec<PendingRuntimeFile>,
    ) -> Self {
        // One kind + backend + build is one transfer identity: starting that
        // install again replaces its entry rather than stacking duplicate
        // rows for bytes that live at the same deterministic paths.
        let mut hash = Sha256::new();
        for part in [kind, backend, build] {
            hash.update(part.as_bytes());
            hash.update(b"\0");
        }
        Self {
            id: format!("{:x}", hash.finalize())[..16].to_owned(),
            kind: kind.to_owned(),
            backend: backend.to_owned(),
            build: build.to_owned(),
            source: source.map(str::to_owned),
            commit: commit.map(str::to_owned),
            file_name: file_name.to_owned(),
            total: files.iter().filter_map(|file| file.total).sum(),
            received: 0,
            updated_at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |elapsed| elapsed.as_secs()),
            files,
        }
    }
}

fn default_store() -> Result<PathBuf, AppError> {
    crate::home::resolve_aiolm_home()
        .map(|home| home.join("pending-runtime-downloads.json"))
        .map_err(AppError::unavailable)
}

/// Where archive partials live; the same directory installs download into.
fn downloads_root() -> PathBuf {
    crate::home::aiolm_home().join("downloads")
}

/// The deterministic staging name for one archive asset. Its components come
/// from `validate_runtime_identifiers` and `validate_asset_file_name`, so the
/// joined name is path-safe, and a partial's exact path can always be
/// recomputed from the entry - which is what lets `discard` delete only files
/// an entry actually authorized, with no globs and nothing remembered about
/// where bytes were put.
pub(super) fn partial_path(
    download_root: &Path,
    backend: &str,
    build: &str,
    name: &str,
) -> PathBuf {
    download_root.join(format!(".{backend}-{build}-{name}"))
}

fn read_store(store: &Path) -> Vec<PendingRuntimeDownload> {
    let Ok(metadata) = fs::metadata(store) else {
        return Vec::new();
    };
    if metadata.len() > MAX_STORE_BYTES {
        return Vec::new();
    }
    // A corrupt or foreign store costs resume, never a download.
    fs::read(store)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn write_store(store: &Path, entries: &[PendingRuntimeDownload]) -> Result<(), AppError> {
    if entries.is_empty() {
        return match fs::remove_file(store) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(AppError::io(
                "cannot update interrupted runtime downloads",
                &error,
            )),
        };
    }
    let bytes = serde_json::to_vec_pretty(entries)
        .map_err(|error| AppError::internal(error.to_string()))?;
    crate::config::atomic_write(store, &bytes)
}

/// Partial bytes kept for one planned archive. The path is recomputed from
/// the entry rather than trusted from it, the file must be a regular file
/// (`symlink_metadata`, so a link is never followed), and a declared total
/// caps the count so unrelated growth under a reused name cannot inflate
/// progress. Listing never fails: bytes it cannot vouch for simply do not
/// count.
fn bytes_on_disk(
    download_root: &Path,
    entry: &PendingRuntimeDownload,
    file: &PendingRuntimeFile,
) -> u64 {
    if validate_runtime_identifiers(&entry.backend, &entry.build).is_err()
        || validate_asset_file_name(&file.name).is_err()
    {
        return 0;
    }
    let path = partial_path(download_root, &entry.backend, &entry.build, &file.name);
    match fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.is_file() => file
            .total
            .map_or(metadata.len(), |total| metadata.len().min(total)),
        _ => 0,
    }
}

fn list_in(store: &Path, download_root: &Path) -> Vec<PendingRuntimeDownload> {
    let _guard = STORE_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let mut entries = read_store(store);
    for entry in &mut entries {
        let received = entry
            .files
            .iter()
            .map(|file| bytes_on_disk(download_root, entry, file))
            .sum();
        entry.received = received;
    }
    entries.sort_by_key(|entry| std::cmp::Reverse(entry.updated_at));
    entries
}

fn list_resumable_in(store: &Path, download_root: &Path) -> Vec<PendingRuntimeDownload> {
    let mut entries = list_in(store, download_root);
    entries.retain(|entry| entry.received > 0);
    entries
}

pub(super) fn has_partial_bytes(
    download_root: &Path,
    backend: &str,
    build: &str,
    names: &[String],
) -> bool {
    if validate_runtime_identifiers(backend, build).is_err() {
        return false;
    }
    names.iter().any(|name| {
        if validate_asset_file_name(name).is_err() {
            return false;
        }
        let path = partial_path(download_root, backend, build, name);
        matches!(
            fs::symlink_metadata(&path),
            Ok(metadata) if metadata.is_file() && metadata.len() > 0
        )
    })
}

fn find_in(store: &Path, id: &str) -> Option<PendingRuntimeDownload> {
    let _guard = STORE_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    read_store(store).into_iter().find(|entry| entry.id == id)
}

fn remove_unreferenced_partials(
    download_root: &Path,
    removed: &PendingRuntimeDownload,
    retained: &[PendingRuntimeDownload],
) {
    if validate_runtime_identifiers(&removed.backend, &removed.build).is_err() {
        return;
    }
    for file in &removed.files {
        if validate_asset_file_name(&file.name).is_err() {
            continue;
        }
        let still_referenced = retained.iter().any(|entry| {
            entry.backend == removed.backend
                && entry.build == removed.build
                && entry
                    .files
                    .iter()
                    .any(|candidate| candidate.name == file.name)
        });
        if still_referenced {
            continue;
        }
        let path = partial_path(download_root, &removed.backend, &removed.build, &file.name);
        if let Ok(metadata) = fs::symlink_metadata(&path) {
            if metadata.is_file() {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

fn remember_in(
    store: &Path,
    download_root: &Path,
    entry: PendingRuntimeDownload,
) -> Result<(), AppError> {
    let _guard = STORE_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let mut entries = read_store(store);
    entries.retain(|existing| existing.id != entry.id);
    entries.insert(0, entry);
    let evicted = if entries.len() > MAX_ENTRIES {
        entries.drain(MAX_ENTRIES..).collect()
    } else {
        Vec::new()
    };
    write_store(store, &entries)?;
    for removed in evicted {
        remove_unreferenced_partials(download_root, &removed, &entries);
    }
    Ok(())
}

fn forget_in(store: &Path, id: &str) -> Result<(), AppError> {
    let _guard = STORE_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let mut entries = read_store(store);
    let before = entries.len();
    entries.retain(|entry| entry.id != id);
    if entries.len() == before {
        return Ok(());
    }
    write_store(store, &entries)
}

/// Fill in one archive's full size once response headers revealed it, so an
/// interrupted transfer shows real progress the next time it is listed.
fn note_total_in(store: &Path, id: &str, file_name: &str, total: u64) -> Result<(), AppError> {
    let _guard = STORE_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let mut entries = read_store(store);
    let Some(entry) = entries.iter_mut().find(|entry| entry.id == id) else {
        return Ok(());
    };
    let Some(file) = entry.files.iter_mut().find(|file| file.name == file_name) else {
        return Ok(());
    };
    if file.total == Some(total) {
        return Ok(());
    }
    file.total = Some(total);
    entry.total = entry.files.iter().filter_map(|file| file.total).sum();
    entry.updated_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs());
    write_store(store, &entries)
}

fn discard_in(store: &Path, download_root: &Path, id: &str) -> Result<(), AppError> {
    if let Some(entry) = find_in(store, id) {
        // Recompute every name before removing anything, so one bad
        // identifier cannot leave half an entry's bytes behind. Deletion
        // covers exactly these re-derived paths and only regular files:
        // a directory or symlink wearing a partial name is left alone, and
        // nothing else in the downloads directory is ever considered.
        validate_runtime_identifiers(&entry.backend, &entry.build)?;
        for file in &entry.files {
            validate_asset_file_name(&file.name)?;
            let path = partial_path(download_root, &entry.backend, &entry.build, &file.name);
            match fs::symlink_metadata(&path) {
                Ok(metadata) if metadata.is_file() => fs::remove_file(&path).map_err(|error| {
                    AppError::io("cannot remove an interrupted runtime download", &error)
                })?,
                // Absent is normal for a file that finished and was consumed;
                // anything that is not a regular file is not ours to delete.
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(AppError::from_io(&error)),
            }
        }
    }
    forget_in(store, id)
}

/// Interrupted runtime downloads, most recent first, with the partial bytes
/// measured from disk. Entries with zero staged bytes are excluded so a failed
/// pre-transfer check or post-extraction failure never leaves a 0 B paused row.
pub fn list() -> Vec<PendingRuntimeDownload> {
    default_store()
        .map(|store| list_resumable_in(&store, &downloads_root()))
        .unwrap_or_default()
}

/// Record an install's planned archives, replacing an earlier entry for the
/// same runtime. A list that cannot be written only costs the next attempt
/// its resume - never the download in progress.
pub(super) fn remember(entry: PendingRuntimeDownload) {
    if let Ok(store) = default_store() {
        let _ = remember_in(&store, &downloads_root(), entry);
    }
}

/// Drop the entry of an install that has no bytes worth keeping. Touches no
/// files; the cleanup path owns removals.
pub(super) fn forget(id: &str) {
    if let Ok(store) = default_store() {
        let _ = forget_in(&store, id);
    }
}

/// Record one archive's total once response headers give it. Best effort for
/// the same reason as `remember`.
pub(super) fn note_total(id: &str, file_name: &str, total: u64) {
    if let Ok(store) = default_store() {
        let _ = note_total_in(&store, id, file_name, total);
    }
}

/// Forget an interrupted download and delete the partial archives its entry
/// re-derives. Bytes the entry does not name are never touched.
pub fn discard(id: &str) -> Result<(), AppError> {
    discard_in(&default_store()?, &downloads_root(), id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_root(prefix: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "aiolm-{prefix}-{}-{}",
            std::process::id(),
            Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&root).expect("create pending test root");
        root
    }

    fn entry(files: Vec<PendingRuntimeFile>) -> PendingRuntimeDownload {
        PendingRuntimeDownload::new(
            "release",
            "cpu",
            "b10638",
            None,
            None,
            "llama-b10638-bin-win-cpu-x64.zip",
            files,
        )
    }

    fn planned(name: &str) -> PendingRuntimeFile {
        PendingRuntimeFile {
            name: name.into(),
            total: None,
        }
    }

    #[test]
    fn the_entry_id_pins_one_kind_backend_and_build() {
        let first = entry(vec![planned("a.zip")]);
        let same = entry(vec![planned("a.zip")]);
        let other_build = PendingRuntimeDownload::new(
            "release",
            "cpu",
            "b99",
            None,
            None,
            "llama-b99.zip",
            vec![planned("llama-b99.zip")],
        );
        assert_eq!(first.id, same.id);
        assert_ne!(first.id, other_build.id);
        assert_eq!(first.id.len(), 16);
        assert!(first.id.bytes().all(|byte| byte.is_ascii_hexdigit()));
    }

    #[test]
    fn interrupted_runtime_downloads_measure_resume_bytes_and_are_forgotten_or_discarded() {
        let root = test_root("runtime-pending");
        let store = root.join("pending-runtime-downloads.json");
        let downloads = root.join("downloads");
        fs::create_dir_all(&downloads).expect("create downloads");
        let main = "llama-b10638-bin-win-cpu-x64.zip";
        let companion = "cudart-llama-bin-win-cuda-12.4-x64.zip";
        let record = entry(vec![planned(main), planned(companion)]);
        let id = record.id.clone();
        let main_partial = partial_path(&downloads, "cpu", "b10638", main);
        let companion_partial = partial_path(&downloads, "cpu", "b10638", companion);
        fs::write(&main_partial, b"1234").expect("write main partial");
        fs::write(&companion_partial, b"12").expect("write companion partial");
        remember_in(&store, &downloads, record.clone()).expect("remember");
        // Starting the same install again replaces its entry, never stacks.
        remember_in(&store, &downloads, record).expect("remember again");
        let listed = list_in(&store, &downloads);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].received, 6);
        assert_eq!(listed[0].total, 0, "no response headers have been seen");

        // Response headers reveal sizes; the entry total follows them.
        note_total_in(&store, &id, main, 10).expect("note main");
        note_total_in(&store, &id, companion, 5).expect("note companion");
        let listed = list_in(&store, &downloads);
        assert_eq!(listed[0].total, 15);
        // A declared size caps what counts, so unrelated growth under a
        // reused partial name cannot inflate progress: the main archive
        // counts its 10 declared bytes (not 20), the companion its 2.
        fs::write(&main_partial, b"12345678901234567890").expect("grow partial");
        assert_eq!(list_in(&store, &downloads)[0].received, 12);

        forget_in(&store, &id).expect("forget");
        assert!(list_in(&store, &downloads).is_empty());
        assert!(
            main_partial.exists() && companion_partial.exists(),
            "forgetting a finished install touches no files"
        );

        remember_in(
            &store,
            &downloads,
            entry(vec![planned(main), planned(companion)]),
        )
        .expect("remember");
        discard_in(&store, &downloads, &id).expect("discard");
        assert!(list_in(&store, &downloads).is_empty());
        assert!(!main_partial.exists(), "discard removes the partial bytes");
        assert!(!companion_partial.exists());
        fs::remove_dir_all(root).expect("clean pending test root");
    }

    #[test]
    fn discard_deletes_only_entry_derived_regular_files() {
        let root = test_root("runtime-pending-discard");
        let store = root.join("pending-runtime-downloads.json");
        let downloads = root.join("downloads");
        fs::create_dir_all(&downloads).expect("create downloads");
        let main = "llama-b10638-bin-win-cpu-x64.zip";
        let record = entry(vec![planned(main)]);
        let id = record.id.clone();
        fs::write(partial_path(&downloads, "cpu", "b10638", main), b"partial").expect("partial");
        // A user file in the same downloads directory survives...
        let user_file = downloads.join("personal-notes.zip");
        fs::write(&user_file, b"mine").expect("user file");
        // ...and a partial name that is not a regular file is not followed.
        let impostor = partial_path(&downloads, "cpu", "b10638", "missing.zip");
        fs::create_dir_all(&impostor).expect("directory wearing a partial name");
        fs::write(impostor.join("inside.txt"), b"keep").expect("directory contents");
        remember_in(&store, &downloads, record).expect("remember");

        discard_in(&store, &downloads, &id).expect("discard");
        assert!(!partial_path(&downloads, "cpu", "b10638", main).exists());
        assert_eq!(fs::read(&user_file).expect("user file intact"), b"mine");
        assert_eq!(
            fs::read(impostor.join("inside.txt")).expect("directory intact"),
            b"keep"
        );
        assert!(list_in(&store, &downloads).is_empty());
        fs::remove_dir_all(root).expect("clean pending test root");
    }

    #[cfg(unix)]
    #[test]
    fn discard_never_follows_a_symlink_wearing_a_partial_name() {
        let root = test_root("runtime-pending-symlink");
        let store = root.join("pending-runtime-downloads.json");
        let downloads = root.join("downloads");
        fs::create_dir_all(&downloads).expect("create downloads");
        let real = root.join("user-data.zip");
        fs::write(&real, b"precious").expect("write user data");
        let link = partial_path(&downloads, "cpu", "b10638", "llama.zip");
        std::os::unix::fs::symlink(&real, &link).expect("create symlink");
        remember_in(&store, &downloads, entry(vec![planned("llama.zip")])).expect("remember");
        discard_in(&store, &downloads, &entry(vec![planned("llama.zip")]).id).expect("discard");
        assert_eq!(fs::read(&real).expect("symlink target intact"), b"precious");
        assert!(
            fs::symlink_metadata(&link).is_ok(),
            "the link itself is not ours to delete either"
        );
        assert!(list_in(&store, &downloads).is_empty());
        fs::remove_dir_all(root).expect("clean pending test root");
    }

    #[test]
    fn a_corrupt_or_oversized_store_reads_as_empty_and_recover() {
        let root = test_root("runtime-pending-store");
        let store = root.join("pending-runtime-downloads.json");
        let downloads = root.join("downloads");
        fs::create_dir_all(&downloads).expect("create downloads");
        fs::write(&store, b"{ not json").expect("corrupt the store");
        assert!(list_in(&store, &downloads).is_empty());
        // A store past the sanity bound is treated as absent, unread wholesale.
        fs::write(&store, vec![b' '; MAX_STORE_BYTES as usize + 1]).expect("oversize the store");
        assert!(list_in(&store, &downloads).is_empty());
        // Writing resumes normally over either state.
        remember_in(&store, &downloads, entry(vec![planned("a.zip")]))
            .expect("remember over garbage");
        assert_eq!(list_in(&store, &downloads).len(), 1);
        fs::remove_dir_all(root).expect("clean pending test root");
    }

    #[test]
    fn the_store_bounds_the_entries_it_keeps_and_orders_them_newest_first() {
        let root = test_root("runtime-pending-bound");
        let store = root.join("pending-runtime-downloads.json");
        let downloads = root.join("downloads");
        fs::create_dir_all(&downloads).expect("create downloads");
        let evicted_impostor = partial_path(&downloads, "cpu", "b0", "impostor-b0.zip");
        fs::create_dir_all(&evicted_impostor).expect("create impostor directory");
        fs::write(evicted_impostor.join("inside.txt"), b"keep").expect("write inside");
        for build in 0..=(MAX_ENTRIES as u64) {
            let asset = format!("llama-b{build}.zip");
            let partial = partial_path(&downloads, "cpu", &format!("b{build}"), &asset);
            fs::write(&partial, b"partial").expect("write partial");
            let files = if build == 0 {
                vec![planned(&asset), planned("impostor-b0.zip")]
            } else {
                vec![planned(&asset)]
            };
            let record = PendingRuntimeDownload::new(
                "release",
                "cpu",
                &format!("b{build}"),
                None,
                None,
                &asset,
                files,
            );
            remember_in(&store, &downloads, record).expect("remember");
        }
        let listed = list_in(&store, &downloads);
        assert_eq!(listed.len(), MAX_ENTRIES);
        // `updated_at` has one-second resolution, so entries made back to
        // back tie; the sort is stable, which keeps the newest remembered
        // entry at the front either way.
        assert_eq!(listed[0].build, format!("b{}", MAX_ENTRIES));
        assert!(listed.iter().all(|entry| entry.build != "b0"));
        assert!(
            !partial_path(&downloads, "cpu", "b0", "llama-b0.zip").exists(),
            "evicted pending entry's partial archive must be removed from disk"
        );
        assert!(
            partial_path(&downloads, "cpu", "b1", "llama-b1.zip").exists(),
            "retained pending entry's partial archive must stay on disk"
        );
        assert_eq!(
            fs::read(evicted_impostor.join("inside.txt")).expect("directory intact"),
            b"keep"
        );
        fs::remove_dir_all(root).expect("clean pending test root");
    }

    #[test]
    fn list_resumable_drops_zero_byte_entries_and_has_partial_bytes_checks_regular_files() {
        let root = test_root("runtime-pending-resumable");
        let store = root.join("pending-runtime-downloads.json");
        let downloads = root.join("downloads");
        fs::create_dir_all(&downloads).expect("create downloads");

        let zero_asset = "llama-b10638-bin-win-rocm-x64.zip";
        let active_asset = "llama-b10638-bin-win-cuda-x64.zip";
        let dir_asset = "llama-b10638-bin-win-cpu-x64.zip";

        let zero_entry = PendingRuntimeDownload::new(
            "release",
            "rocm",
            "b10638",
            None,
            None,
            zero_asset,
            vec![PendingRuntimeFile {
                name: zero_asset.into(),
                total: Some(100),
            }],
        );
        let active_entry = PendingRuntimeDownload::new(
            "release",
            "cuda",
            "b10638",
            None,
            None,
            active_asset,
            vec![PendingRuntimeFile {
                name: active_asset.into(),
                total: Some(100),
            }],
        );

        let zero_path = partial_path(&downloads, "rocm", "b10638", zero_asset);
        fs::write(&zero_path, b"").expect("write empty partial");
        let active_path = partial_path(&downloads, "cuda", "b10638", active_asset);
        fs::write(&active_path, b"abc").expect("write non-empty partial");
        let dir_path = partial_path(&downloads, "cpu", "b10638", dir_asset);
        fs::create_dir_all(&dir_path).expect("create directory wearing partial name");

        assert!(!has_partial_bytes(
            &downloads,
            "rocm",
            "b10638",
            &[zero_asset.into()]
        ));
        assert!(!has_partial_bytes(
            &downloads,
            "vulkan",
            "b10638",
            &["missing.zip".into()]
        ));
        assert!(!has_partial_bytes(
            &downloads,
            "cpu",
            "b10638",
            &[dir_asset.into()]
        ));
        assert!(has_partial_bytes(
            &downloads,
            "cuda",
            "b10638",
            &[active_asset.into()]
        ));

        remember_in(&store, &downloads, zero_entry).expect("remember zero");
        remember_in(&store, &downloads, active_entry.clone()).expect("remember active");
        let resumable = list_resumable_in(&store, &downloads);
        assert_eq!(resumable.len(), 1);
        assert_eq!(resumable[0].id, active_entry.id);

        fs::remove_dir_all(root).expect("clean pending test root");
    }
}
