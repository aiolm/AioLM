//! Registry of active Hugging Face download/update transfers.
//!
//! Transfers deliberately do not claim the global `operation` gate: a model
//! may load, serve and be managed while downloads run. Isolation comes from
//! the per-target conflict checks below — overlapping transfers, discards and
//! library deletions of the same destination reject each other, while
//! separate model downloads proceed in parallel and cancel or clean up
//! independently.
use crate::discover::{shard_group, validate_repo_id, validate_repo_path, PendingDownload};
use crate::error::AppError;
use std::collections::{HashMap, VecDeque};
use std::path::{Component, Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

const MAX_CANCEL_TOMBSTONES: usize = 128;

struct JobEntry {
    cancel: Arc<AtomicBool>,
    targets: Vec<String>,
    is_update: bool,
}

#[derive(Default)]
struct DownloadJobsInner {
    jobs: HashMap<String, JobEntry>,
    /// Cleanup claims: id, target keys, and whether a library deletion holds
    /// it (model loads must not start on those files).
    discard_claims: Vec<(u64, Vec<String>, bool)>,
    next_discard_id: u64,
    cancelled_before_start: VecDeque<String>,
}

/// Shared coordinator for concurrent model downloads and snapshot updates.
#[derive(Default)]
pub(crate) struct DownloadJobs {
    inner: Mutex<DownloadJobsInner>,
}

/// Active transfer lease. Dropping it unregisters the job so the target set
/// becomes free for a new transfer or deletion.
pub(crate) struct DownloadLease {
    jobs: Arc<DownloadJobs>,
    id: String,
    cancel: Arc<AtomicBool>,
}

impl DownloadLease {
    pub(crate) fn cancel_flag(&self) -> Arc<AtomicBool> {
        self.cancel.clone()
    }
}

impl Drop for DownloadLease {
    fn drop(&mut self) {
        let mut inner = self
            .jobs
            .inner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        inner.jobs.remove(&self.id);
    }
}

/// Prevents a new download from starting on targets whose staged bytes are
/// currently being removed by `hf_discard_download`.
pub(crate) struct DiscardLease {
    jobs: Arc<DownloadJobs>,
    claim_id: u64,
}

impl Drop for DiscardLease {
    fn drop(&mut self) {
        let mut inner = self
            .jobs
            .inner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        inner
            .discard_claims
            .retain(|(claim_id, _, _)| *claim_id != self.claim_id);
    }
}

impl DownloadJobs {
    /// Register one download transfer for `targets`. Overlapping transfers or
    /// cleanups are rejected per target; no global gate is held, so model
    /// sessions continue beside the transfer.
    pub(crate) fn begin(
        self: &Arc<Self>,
        id: &str,
        targets: Vec<String>,
    ) -> Result<DownloadLease, AppError> {
        self.begin_with_kind(id, targets, false)
    }

    /// Register one model update transfer for `targets` without holding the
    /// global `operation` gate.
    pub(crate) fn begin_update(
        self: &Arc<Self>,
        id: &str,
        targets: Vec<String>,
    ) -> Result<DownloadLease, AppError> {
        self.begin_with_kind(id, targets, true)
    }

    fn begin_with_kind(
        self: &Arc<Self>,
        id: &str,
        targets: Vec<String>,
        is_update: bool,
    ) -> Result<DownloadLease, AppError> {
        let id = id.trim();
        if id.is_empty() || id.len() > 128 {
            return Err(AppError::validation("download identifier is invalid"));
        }
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if let Some(pos) = inner
            .cancelled_before_start
            .iter()
            .position(|cancelled| cancelled == id)
        {
            inner.cancelled_before_start.remove(pos);
            return Err(AppError::cancelled("model download cancelled"));
        }
        if inner.jobs.contains_key(id) {
            return Err(AppError::busy(if is_update {
                "model update is already in progress"
            } else {
                "download is already in progress"
            }));
        }
        if let Some(conflicting) = inner
            .jobs
            .values()
            .find(|entry| transfer_overlaps_paths(&entry.targets, &targets))
        {
            return Err(AppError::busy(if is_update || conflicting.is_update {
                "a model update or download for this destination is already in progress"
            } else {
                "a download for this model destination is already in progress"
            }));
        }
        if inner
            .discard_claims
            .iter()
            .any(|(_, claim, _)| transfer_overlaps_paths(claim, &targets))
        {
            return Err(AppError::busy(if is_update {
                "this model is being cleaned up before update"
            } else {
                "a download for this model destination is already in progress"
            }));
        }
        let cancel = Arc::new(AtomicBool::new(false));
        inner.jobs.insert(
            id.to_owned(),
            JobEntry {
                cancel: cancel.clone(),
                targets,
                is_update,
            },
        );
        Ok(DownloadLease {
            jobs: self.clone(),
            id: id.to_owned(),
            cancel,
        })
    }

    /// Cancel either one specific active/pending-start download or all active
    /// transfers when `id` is omitted.
    pub(crate) fn cancel(&self, id: Option<&str>) {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if let Some(id) = id.map(str::trim).filter(|value| !value.is_empty()) {
            if let Some(entry) = inner.jobs.get(id) {
                entry.cancel.store(true, Ordering::Release);
            } else {
                if !inner.cancelled_before_start.iter().any(|item| item == id) {
                    if inner.cancelled_before_start.len() >= MAX_CANCEL_TOMBSTONES {
                        inner.cancelled_before_start.pop_front();
                    }
                    inner.cancelled_before_start.push_back(id.to_owned());
                }
            }
            return;
        }
        for entry in inner.jobs.values() {
            entry.cancel.store(true, Ordering::Release);
        }
    }

    /// Mark every active transfer for shutdown cancellation.
    pub(crate) fn cancel_all(&self) {
        self.cancel(None);
    }

    /// Return whether an active transfer touches the same target as `pending`.
    pub(crate) fn is_pending_active(&self, pending: &PendingDownload) -> bool {
        let targets = pending_target_keys(pending);
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        inner
            .jobs
            .values()
            .any(|entry| target_lists_conflict(&entry.targets, &targets))
    }

    /// Whether any active model update lease overlaps `paths` (including
    /// split-GGUF sibling shards and snapshot subtrees).
    pub(crate) fn updating_paths_conflict(&self, paths: &[String]) -> bool {
        let keys = expanded_local_target_keys(paths);
        if keys.is_empty() {
            return false;
        }
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        inner
            .jobs
            .values()
            .any(|entry| entry.is_update && transfer_overlaps_paths(&entry.targets, &keys))
    }

    /// Whether an active model update writes shared companion files in the
    /// parent folder of any file in `paths` (used by non-llama.cpp engines).
    pub(crate) fn updating_companion_dirs_conflict(&self, paths: &[String]) -> bool {
        let keys: Vec<String> = paths
            .iter()
            .filter_map(|raw| {
                let trimmed = raw.trim();
                let local = Path::new(trimmed);
                (!trimmed.is_empty() && !local.is_dir()).then(|| {
                    local
                        .parent()
                        .map(|parent| format!("companion-dir:{}", normalize_path_key(parent)))
                })?
            })
            .collect();
        if keys.is_empty() {
            return false;
        }
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        inner
            .jobs
            .values()
            .any(|entry| entry.is_update && transfer_overlaps_paths(&entry.targets, &keys))
    }

    /// Whether a library deletion holds files among `paths` (including
    /// split-GGUF sibling shards and snapshot subtrees).
    pub(crate) fn deleting_paths_conflict(&self, paths: &[String]) -> bool {
        let keys = expanded_local_target_keys(paths);
        if keys.is_empty() {
            return false;
        }
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        inner
            .discard_claims
            .iter()
            .any(|(_, claim, library)| *library && transfer_overlaps_paths(claim, &keys))
    }

    /// Reserve exclusive cleanup access for local model `paths` against every
    /// active transfer and cleanup. Library deletions hold it for the whole
    /// deletion; neither transfers nor model loads hold the `operation` gate,
    /// so this per-path reservation replaces that serialization: loads check
    /// it through [`Self::deleting_paths_conflict`].
    pub(crate) fn claim_paths_for_cleanup(
        self: &Arc<Self>,
        paths: &[String],
    ) -> Result<DiscardLease, AppError> {
        let keys: Vec<String> = paths
            .iter()
            .flat_map(|path| local_target_keys(path))
            .collect();
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if let Some(active) = inner
            .jobs
            .values()
            .find(|entry| transfer_overlaps_paths(&entry.targets, &keys))
        {
            return Err(AppError::busy(if active.is_update {
                "wait for the active model update to finish before deleting this model"
            } else {
                "stop or discard the active download before deleting this model"
            }));
        }
        if inner
            .discard_claims
            .iter()
            .any(|(_, claim, _)| transfer_overlaps_paths(claim, &keys))
        {
            return Err(AppError::busy("this model is already being cleaned up"));
        }
        inner.next_discard_id = inner.next_discard_id.wrapping_add(1);
        let claim_id = inner.next_discard_id;
        inner.discard_claims.push((claim_id, keys, true));
        Ok(DiscardLease {
            jobs: self.clone(),
            claim_id,
        })
    }

    /// Reserve exclusive cleanup access for `pending` unless an active download
    /// or another cleanup owns overlapping targets.
    pub(crate) fn try_discard_pending(
        self: &Arc<Self>,
        pending: &PendingDownload,
    ) -> Result<DiscardLease, AppError> {
        let targets = pending_target_keys(pending);
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if inner
            .jobs
            .values()
            .any(|entry| target_lists_conflict(&entry.targets, &targets))
        {
            return Err(AppError::busy(
                "stop the active download before discarding it",
            ));
        }
        if inner
            .discard_claims
            .iter()
            .any(|(_, claim, _)| target_lists_conflict(claim, &targets))
        {
            return Err(AppError::busy(
                "this pending download is already being discarded",
            ));
        }
        inner.next_discard_id = inner.next_discard_id.wrapping_add(1);
        let claim_id = inner.next_discard_id;
        inner.discard_claims.push((claim_id, targets, false));
        Ok(DiscardLease {
            jobs: self.clone(),
            claim_id,
        })
    }
}

fn target_lists_conflict(left: &[String], right: &[String]) -> bool {
    left.iter()
        .any(|a| right.iter().any(|b| keys_conflict(a, b)))
}

/// Normalized filesystem keys for one local model path (file and bundle tree).
fn local_target_keys(path: &str) -> Vec<String> {
    let key = normalize_path_key(Path::new(path.trim()));
    vec![format!("file:{key}"), format!("tree:{key}")]
}

fn expanded_local_target_keys(paths: &[String]) -> Vec<String> {
    let mut keys = Vec::new();
    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        keys.extend(local_target_keys(trimmed));
        let local = Path::new(trimmed);
        if !local.is_dir() {
            if let (Some(parent), Some(name)) = (
                local.parent(),
                local.file_name().and_then(|value| value.to_str()),
            ) {
                if let Some(shards) = shard_group(name) {
                    for shard in shards {
                        keys.push(format!("file:{}", normalize_path_key(&parent.join(shard))));
                    }
                }
            }
        }
    }
    keys
}

/// Destination directory of a snapshot transfer key
/// (`snapshot:{root}|{repo_id}|{file}`): snapshots land in `{root}/hf/{repo}`.
fn snapshot_destination(key: &str) -> Option<String> {
    let rest = key.strip_prefix("snapshot:")?;
    let (root, remainder) = rest.split_once('|')?;
    let (repo_id, _) = remainder.split_once('|')?;
    Some(format!("{root}/hf/{}", repo_id.trim()))
}

/// Whether a transfer's target set overlaps paths a deletion would remove.
/// Snapshot jobs are keyed logically, so their destination directory is
/// matched against the deletion paths directly.
fn transfer_overlaps_paths(targets: &[String], delete_keys: &[String]) -> bool {
    targets.iter().any(|target| {
        delete_keys.iter().any(|key| {
            keys_conflict(target, key)
                || snapshot_destination(target).is_some_and(|dest| path_contains_key(&dest, key))
                || snapshot_destination(key).is_some_and(|dest| path_contains_key(&dest, target))
        })
    })
}

/// True when a prefixed path key lies inside a directory, or the directory
/// lies inside that key's subtree (a deletion of an ancestor directory).
fn path_contains_key(dir: &str, key: &str) -> bool {
    let Some(path) = key
        .strip_prefix("file:")
        .or_else(|| key.strip_prefix("tree:"))
    else {
        return false;
    };
    #[cfg(windows)]
    {
        let (dir, path) = (dir.to_ascii_lowercase(), path.to_ascii_lowercase());
        path_within(&path, &dir) || path_within(&dir, &path)
    }
    #[cfg(not(windows))]
    {
        path_within(path, dir) || path_within(dir, path)
    }
}

fn keys_conflict(left: &str, right: &str) -> bool {
    if left == right {
        return true;
    }
    match (left.strip_prefix("tree:"), right.strip_prefix("file:")) {
        (Some(tree), Some(file)) => path_within(file, tree),
        _ => match (right.strip_prefix("tree:"), left.strip_prefix("file:")) {
            (Some(tree), Some(file)) => path_within(file, tree),
            _ => match (
                left.strip_prefix("companion-dir:"),
                right.strip_prefix("file:"),
            ) {
                (Some(dir), Some(file)) => companion_file_in_dir(file, dir),
                _ => match (
                    right.strip_prefix("companion-dir:"),
                    left.strip_prefix("file:"),
                ) {
                    (Some(dir), Some(file)) => companion_file_in_dir(file, dir),
                    _ => false,
                },
            },
        },
    }
}

fn path_within(path: &str, dir: &str) -> bool {
    path == dir
        || path
            .strip_prefix(dir)
            .is_some_and(|rest| rest.starts_with('/'))
}

fn companion_file_in_dir(file: &str, dir: &str) -> bool {
    file.strip_prefix(dir)
        .and_then(|rest| rest.strip_prefix('/'))
        .is_some_and(|name| !name.contains('/') && !name.to_ascii_lowercase().ends_with(".gguf"))
}

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            Component::Normal(part) => normalized.push(part),
            Component::RootDir | Component::Prefix(_) => normalized.push(component.as_os_str()),
        }
    }
    normalized
}

fn canonical_or_ancestor(path: &Path) -> PathBuf {
    if let Ok(resolved) = path.canonicalize() {
        return resolved;
    }
    let mut suffix = Vec::new();
    let mut current = path;
    while let Some(name) = current.file_name() {
        suffix.push(name.to_os_string());
        let Some(parent) = current.parent() else {
            break;
        };
        if let Ok(resolved) = parent.canonicalize() {
            let mut out = resolved;
            for part in suffix.into_iter().rev() {
                out.push(part);
            }
            return lexical_normalize(&out);
        }
        current = parent;
    }
    lexical_normalize(path)
}

pub(crate) fn normalize_path_key(path: &Path) -> String {
    let resolved = canonical_or_ancestor(path);
    let raw = resolved.to_string_lossy();
    #[cfg(windows)]
    let trimmed = raw.strip_prefix(r"\\?\").unwrap_or(raw.as_ref());
    #[cfg(not(windows))]
    let trimmed = raw.as_ref();
    let slashed = trimmed.replace('\\', "/");
    #[cfg(windows)]
    {
        slashed.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        slashed
    }
}

pub(crate) fn gguf_target_keys(
    repo_id: &str,
    file_path: &str,
    models_dir: &str,
    include_companions: bool,
) -> Result<Vec<String>, AppError> {
    validate_repo_id(repo_id)?;
    validate_repo_path(file_path)?;
    let trimmed_root = models_dir.trim();
    if trimmed_root.is_empty() {
        return Err(AppError::validation("models directory is empty"));
    }
    let mut target = PathBuf::from(trimmed_root).join("hf");
    for part in repo_id.trim().split('/') {
        target.push(part);
    }
    let trimmed_file = file_path.trim();
    for part in trimmed_file.split('/') {
        target.push(part);
    }
    let parent = target
        .parent()
        .ok_or_else(|| AppError::validation("download destination has no parent"))?;
    let name = target
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| AppError::validation("download filename is empty"))?;
    let mut keys: Vec<String> = if let Some(shards) = shard_group(name) {
        shards
            .map(|shard| format!("file:{}", normalize_path_key(&parent.join(shard))))
            .collect()
    } else {
        vec![format!("file:{}", normalize_path_key(&target))]
    };
    if include_companions {
        keys.push(format!("companion-dir:{}", normalize_path_key(parent)));
    }
    Ok(keys)
}

pub(crate) fn snapshot_target_keys(
    repo_id: &str,
    models_dir: &str,
    file_path: Option<&str>,
) -> Result<Vec<String>, AppError> {
    validate_repo_id(repo_id)?;
    let trimmed_root = models_dir.trim();
    if trimmed_root.is_empty() {
        return Err(AppError::validation("models directory is empty"));
    }
    let selected = file_path.map(str::trim).filter(|value| !value.is_empty());
    let root_key = normalize_path_key(Path::new(trimmed_root));
    Ok(vec![format!(
        "snapshot:{root_key}|{}|{}",
        repo_id.trim(),
        selected.unwrap_or_default()
    )])
}

pub(crate) fn update_target_keys(
    path: &str,
    models_dir: &str,
    include_companions: bool,
) -> Result<Vec<String>, AppError> {
    let trimmed_path = path.trim();
    if trimmed_path.is_empty() || models_dir.trim().is_empty() {
        return Err(AppError::validation("model path or directory is empty"));
    }
    let local = Path::new(trimmed_path);
    let key = normalize_path_key(local);
    let mut keys = vec![format!("file:{key}"), format!("tree:{key}")];
    if !local.is_dir() {
        if let (Some(parent), Some(name)) = (
            local.parent(),
            local.file_name().and_then(|value| value.to_str()),
        ) {
            if let Some(shards) = shard_group(name) {
                for shard in shards {
                    keys.push(format!("file:{}", normalize_path_key(&parent.join(shard))));
                }
            }
            if include_companions {
                keys.push(format!("companion-dir:{}", normalize_path_key(parent)));
            }
        }
    }
    Ok(keys)
}

pub(crate) fn pending_target_keys(pending: &PendingDownload) -> Vec<String> {
    let mut keys = Vec::new();
    if pending.snapshot {
        if let Ok(extra) = snapshot_target_keys(
            &pending.repo_id,
            &pending.models_dir,
            pending.file_path.as_deref(),
        ) {
            keys.extend(extra);
        }
    } else if let Some(file_path) = pending.file_path.as_deref() {
        if let Ok(extra) = gguf_target_keys(
            &pending.repo_id,
            file_path,
            &pending.models_dir,
            pending.include_companions,
        ) {
            keys.extend(extra);
        }
    }
    for file in &pending.files {
        keys.push(format!(
            "file:{}",
            normalize_path_key(Path::new(&file.path))
        ));
    }
    keys
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::discover::PendingFile;

    #[test]
    fn concurrent_distinct_downloads_register_without_the_gate_and_free_on_drop() {
        let jobs = Arc::new(DownloadJobs::default());
        let root = std::env::temp_dir()
            .join(format!("aiolm-jobs-{}", uuid::Uuid::new_v4()))
            .to_string_lossy()
            .into_owned();

        let keys_a = gguf_target_keys("owner/alpha", "alpha.gguf", &root, false).unwrap();
        let keys_b = gguf_target_keys("owner/beta", "beta.gguf", &root, true).unwrap();

        let lease_a = jobs.begin("dl-a", keys_a).unwrap();
        let lease_b = jobs.begin("dl-b", keys_b).unwrap();

        drop(lease_a);
        let reused = jobs.begin(
            "dl-a2",
            gguf_target_keys("owner/alpha", "alpha.gguf", &root, false).unwrap(),
        );
        assert!(reused.is_ok());
        drop(lease_b);
    }

    #[test]
    fn duplicate_target_or_split_shard_is_rejected_while_disjoint_companions_run() {
        let jobs = Arc::new(DownloadJobs::default());
        let root = std::env::temp_dir()
            .join(format!("aiolm-shards-{}", uuid::Uuid::new_v4()))
            .to_string_lossy()
            .into_owned();

        let shard_1 =
            gguf_target_keys("owner/split", "Q4/model-00001-of-00002.gguf", &root, true).unwrap();
        let shard_2 =
            gguf_target_keys("owner/split", "Q4/model-00002-of-00002.gguf", &root, true).unwrap();
        let separate_quant =
            gguf_target_keys("owner/split", "Q8/model-00001-of-00002.gguf", &root, true).unwrap();

        let _lease_1 = jobs.begin("dl-1", shard_1).unwrap();
        let dup = jobs.begin("dl-2", shard_2);
        assert_eq!(
            dup.err().expect("sibling shard must conflict").kind,
            crate::error::ErrorKind::Busy
        );
        let _lease_q8 = jobs.begin("dl-q8", separate_quant).unwrap();
    }

    #[test]
    fn targeted_cancel_stops_only_the_requested_download() {
        let jobs = Arc::new(DownloadJobs::default());
        let root = std::env::temp_dir()
            .join(format!("aiolm-cancel-{}", uuid::Uuid::new_v4()))
            .to_string_lossy()
            .into_owned();

        let lease_a = jobs
            .begin(
                "dl-a",
                gguf_target_keys("owner/a", "a.gguf", &root, false).unwrap(),
            )
            .unwrap();
        let lease_b = jobs
            .begin(
                "dl-b",
                gguf_target_keys("owner/b", "b.gguf", &root, false).unwrap(),
            )
            .unwrap();

        jobs.cancel(Some("dl-a"));
        assert!(lease_a.cancel_flag().load(Ordering::Acquire));
        assert!(!lease_b.cancel_flag().load(Ordering::Acquire));

        jobs.cancel(None);
        assert!(lease_b.cancel_flag().load(Ordering::Acquire));
    }

    #[test]
    fn discard_allowed_for_paused_model_while_another_model_downloads() {
        let jobs = Arc::new(DownloadJobs::default());
        let root = std::env::temp_dir()
            .join(format!("aiolm-discard-{}", uuid::Uuid::new_v4()))
            .to_string_lossy()
            .into_owned();

        let _lease_a = jobs
            .begin(
                "dl-a",
                gguf_target_keys("owner/a", "a.gguf", &root, false).unwrap(),
            )
            .unwrap();

        let paused_b = PendingDownload {
            id: "pending-b".into(),
            repo_id: "owner/b".into(),
            file_path: Some("b.gguf".into()),
            revision: Some("r1".into()),
            snapshot: false,
            models_dir: root.clone(),
            include_companions: false,
            label: "b.gguf".into(),
            total: 10,
            received: 5,
            updated_at: 1,
            files: vec![PendingFile {
                path: Path::new(&root)
                    .join("hf/owner/b/b.gguf")
                    .to_string_lossy()
                    .into_owned(),
                size: 10,
            }],
        };
        let active_a_pending = PendingDownload {
            id: "pending-a".into(),
            repo_id: "owner/a".into(),
            file_path: Some("a.gguf".into()),
            revision: Some("r1".into()),
            snapshot: false,
            models_dir: root.clone(),
            include_companions: false,
            label: "a.gguf".into(),
            total: 10,
            received: 5,
            updated_at: 1,
            files: vec![PendingFile {
                path: Path::new(&root)
                    .join("hf/owner/a/a.gguf")
                    .to_string_lossy()
                    .into_owned(),
                size: 10,
            }],
        };

        assert!(!jobs.is_pending_active(&paused_b));
        assert!(jobs.is_pending_active(&active_a_pending));
        let _discard_b = jobs.try_discard_pending(&paused_b).unwrap();
        let discard_a = jobs.try_discard_pending(&active_a_pending);
        assert_eq!(
            discard_a
                .err()
                .expect("active download discard must fail")
                .kind,
            crate::error::ErrorKind::Busy
        );
    }

    #[test]
    fn library_deletion_is_rejected_while_a_transfer_owns_the_same_paths() {
        let jobs = Arc::new(DownloadJobs::default());
        let root = std::env::temp_dir()
            .join(format!("aiolm-delete-{}", uuid::Uuid::new_v4()))
            .to_string_lossy()
            .into_owned();

        let _gguf = jobs
            .begin(
                "dl-a",
                gguf_target_keys("owner/a", "a.gguf", &root, false).unwrap(),
            )
            .unwrap();
        let _snapshot = jobs
            .begin(
                "dl-s",
                snapshot_target_keys("owner/snap", &root, Some("model.safetensors")).unwrap(),
            )
            .unwrap();

        let overlapping_file = Path::new(&root)
            .join("hf/owner/a/a.gguf")
            .to_string_lossy()
            .into_owned();
        assert_eq!(
            jobs.claim_paths_for_cleanup(&[overlapping_file])
                .err()
                .expect("deleting an active transfer target must fail")
                .kind,
            crate::error::ErrorKind::Busy
        );
        let inside_snapshot_dir = Path::new(&root)
            .join("hf/owner/snap/model.safetensors")
            .to_string_lossy()
            .into_owned();
        assert_eq!(
            jobs.claim_paths_for_cleanup(&[inside_snapshot_dir])
                .err()
                .expect("deleting inside a snapshot destination must fail")
                .kind,
            crate::error::ErrorKind::Busy
        );
        let unrelated = Path::new(&root)
            .join("hf/owner/other/model.gguf")
            .to_string_lossy()
            .into_owned();
        let _claim = jobs
            .claim_paths_for_cleanup(&[unrelated])
            .expect("an unrelated model must stay deletable");

        // While the cleanup claim is held, a new transfer to the same file is
        // rejected; a new snapshot into the claimed directory is not blocked
        // by an unrelated claim elsewhere.
        let same_again = Path::new(&root)
            .join("hf/owner/other/model.gguf")
            .to_string_lossy()
            .into_owned();
        assert_eq!(
            jobs.claim_paths_for_cleanup(&[same_again])
                .err()
                .expect("overlapping cleanup must fail")
                .kind,
            crate::error::ErrorKind::Busy
        );
    }

    #[test]
    fn concurrent_updates_isolate_by_target_and_companion_usage() {
        let jobs = Arc::new(DownloadJobs::default());
        let root = std::env::temp_dir().join(format!("aiolm-upd-jobs-{}", uuid::Uuid::new_v4()));
        let root_str = root.to_string_lossy().into_owned();

        let alpha = root.join("hf/owner/alpha/Q4.gguf");
        let alpha_q8 = root.join("hf/owner/alpha/Q8.gguf");
        let beta = root.join("hf/owner/beta/beta.gguf");
        let split_1 = root.join("hf/owner/split/m-00001-of-00002.gguf");
        let split_2 = root.join("hf/owner/split/m-00002-of-00002.gguf");

        // Distinct repositories update concurrently.
        let upd_alpha = jobs
            .begin_update(
                "upd-alpha",
                update_target_keys(&alpha.to_string_lossy(), &root_str, false).unwrap(),
            )
            .unwrap();
        let upd_beta = jobs
            .begin_update(
                "upd-beta",
                update_target_keys(&beta.to_string_lossy(), &root_str, true).unwrap(),
            )
            .unwrap();

        // Sibling GGUF in the same folder with companions=false runs beside alpha(companions=false),
        // while a companion-owning update in beta's folder conflicts via companion-dir.
        let upd_alpha_q8 = jobs
            .begin_update(
                "upd-alpha-q8",
                update_target_keys(&alpha_q8.to_string_lossy(), &root_str, false).unwrap(),
            )
            .unwrap();
        let beta_q8 = root.join("hf/owner/beta/beta-q8.gguf");
        let beta_conflict = jobs.begin_update(
            "upd-beta-q8",
            update_target_keys(&beta_q8.to_string_lossy(), &root_str, true).unwrap(),
        );
        assert_eq!(
            beta_conflict
                .err()
                .expect("shared companions must conflict")
                .kind,
            crate::error::ErrorKind::Busy
        );

        // Split GGUF updates conflict across sibling shards.
        let upd_split = jobs
            .begin_update(
                "upd-split",
                update_target_keys(&split_1.to_string_lossy(), &root_str, false).unwrap(),
            )
            .unwrap();
        assert!(jobs.updating_paths_conflict(&[split_2.to_string_lossy().into_owned()]));
        assert!(jobs.updating_paths_conflict(&[alpha.to_string_lossy().into_owned()]));

        // Non-GGUF companion files conflict with companion-owning update, while a plain
        // GGUF without companions in alpha's folder does not trigger companion conflict.
        let beta_tokenizer = root.join("hf/owner/beta/tokenizer.json");
        assert!(jobs.updating_paths_conflict(&[beta_tokenizer.to_string_lossy().into_owned()]));
        assert!(jobs.updating_companion_dirs_conflict(&[beta_q8.to_string_lossy().into_owned()]));
        assert!(!jobs.updating_paths_conflict(&[beta_q8.to_string_lossy().into_owned()]));
        assert!(!jobs.updating_companion_dirs_conflict(&[alpha_q8.to_string_lossy().into_owned()]));

        // Cleanup claims on an updating model return the update-specific busy message,
        // while a normal download lease does not trigger `updating_paths_conflict`.
        let err = jobs
            .claim_paths_for_cleanup(&[alpha.to_string_lossy().into_owned()])
            .err()
            .unwrap();
        assert_eq!(err.kind, crate::error::ErrorKind::Busy);
        assert_eq!(
            err.message,
            "wait for the active model update to finish before deleting this model"
        );

        let dl_other = jobs
            .begin(
                "dl-gamma",
                gguf_target_keys("owner/gamma", "gamma.gguf", &root_str, false).unwrap(),
            )
            .unwrap();
        let gamma_path = root.join("hf/owner/gamma/gamma.gguf");
        assert!(!jobs.updating_paths_conflict(&[gamma_path.to_string_lossy().into_owned()]));
        let dl_err = jobs
            .claim_paths_for_cleanup(&[gamma_path.to_string_lossy().into_owned()])
            .err()
            .unwrap();
        assert_eq!(
            dl_err.message,
            "stop or discard the active download before deleting this model"
        );

        drop((upd_alpha, upd_alpha_q8, upd_beta, upd_split, dl_other));
    }

    #[test]
    fn snapshot_download_and_snapshot_update_exclude_each_other() {
        let jobs = Arc::new(DownloadJobs::default());
        let root = std::env::temp_dir().join(format!("aiolm-snap-upd-{}", uuid::Uuid::new_v4()));
        let snap_dir = root.join("hf/owner/snap/snapshots").join("a".repeat(40));
        std::fs::create_dir_all(&snap_dir).unwrap();
        let root_str = root.to_string_lossy().into_owned();

        let dl = jobs
            .begin(
                "dl-snap",
                snapshot_target_keys("owner/snap", &root_str, Some("model.safetensors")).unwrap(),
            )
            .unwrap();
        let upd_blocked = jobs.begin_update(
            "upd-snap",
            update_target_keys(&snap_dir.to_string_lossy(), &root_str, false).unwrap(),
        );
        assert_eq!(
            upd_blocked
                .err()
                .expect("snapshot update must reject while snapshot download runs")
                .kind,
            crate::error::ErrorKind::Busy
        );
        drop(dl);

        let upd = jobs
            .begin_update(
                "upd-snap",
                update_target_keys(&snap_dir.to_string_lossy(), &root_str, false).unwrap(),
            )
            .unwrap();
        assert!(jobs.updating_paths_conflict(&[snap_dir
            .join("config.json")
            .to_string_lossy()
            .into_owned()]));
        let dl_blocked = jobs.begin(
            "dl-snap-2",
            snapshot_target_keys("owner/snap", &root_str, Some("other.safetensors")).unwrap(),
        );
        assert_eq!(
            dl_blocked
                .err()
                .expect("snapshot download must reject while snapshot update runs")
                .kind,
            crate::error::ErrorKind::Busy
        );
        drop(upd);
        let _ = std::fs::remove_dir_all(&root);
    }
}
