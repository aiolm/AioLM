//! Persistent help snapshots, descriptors and stored-value bridging.
//!
//! In-memory discovery (`HelpService`) rejects stale concurrent results and
//! invalidates caches on fingerprint change. This module gives the same
//! guarantees on disk: a snapshot is only reused when its fingerprint still
//! matches the current executable, declared artifacts, help argv, environment
//! (including locale), runtime version and parser. Changed builds never reuse
//! an old cache; the UI shows a config diff and retained values instead.
//!
//! Manifest v1 files remain readable. Help schemas live in sidecar files next
//! to each registration, so old registrations without a snapshot keep working
//! and no config migration is required. Stored profile values keep both
//! legacy scalar shapes and new override objects; unknown keys are retained
//! and block launch until reviewed.
use super::runtime_help::{DiscoveryTicket, HelpCommand, HelpReport, HelpService};
use super::runtime_help_parse::{diff_with_saved, SchemaDiff};
use super::runtime_options::{OptionIssue, OptionSchema, Override, ResolvedOptions};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::atomic::Ordering,
};

/// Disk snapshots stay small and explicit: size is checked from metadata
/// before any file is read into memory.
const MAX_SNAPSHOT_BYTES: usize = 12 * 1024 * 1024;
/// Bounds a directory scan so a bloated snapshot directory cannot stall reads.
const MAX_SNAPSHOT_FILES: usize = 4096;

const MAX_APPROVALS: usize = 256;
const MAX_APPROVAL_BYTES: usize = 32 * 1024;
static APPROVAL_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn approved_commands(root: &Path) -> Result<Vec<String>, crate::error::AppError> {
    let path = root.join("approved-help-commands.json");
    let metadata = match std::fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(crate::error::AppError::from_io(&error)),
    };
    if !metadata.file_type().is_file() || metadata.len() > MAX_APPROVAL_BYTES as u64 {
        return Err(crate::error::AppError::validation(
            "invalid runtime help approval file",
        ));
    }
    use std::io::Read;
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .map_err(|error| crate::error::AppError::from_io(&error))?
        .take((MAX_APPROVAL_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| crate::error::AppError::from_io(&error))?;
    if bytes.len() > MAX_APPROVAL_BYTES {
        return Err(crate::error::AppError::validation(
            "runtime help approval file is too large",
        ));
    }
    let commands: Vec<String> = serde_json::from_slice(&bytes)
        .map_err(|error| crate::error::AppError::validation(error.to_string()))?;
    if commands.len() > MAX_APPROVALS
        || commands
            .iter()
            .any(|value| value.len() != 64 || !value.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err(crate::error::AppError::validation(
            "invalid runtime help approval fingerprints",
        ));
    }
    Ok(commands)
}

pub(crate) fn command_approved(
    root: &Path,
    fingerprint: &str,
) -> Result<bool, crate::error::AppError> {
    let _lock = APPROVAL_LOCK
        .lock()
        .map_err(|_| crate::error::AppError::internal("runtime help approval lock was poisoned"))?;
    Ok(approved_commands(root)?
        .iter()
        .any(|value| value == fingerprint))
}

pub(crate) fn approve_command(
    root: &Path,
    fingerprint: &str,
) -> Result<(), crate::error::AppError> {
    if fingerprint.len() != 64 || !fingerprint.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(crate::error::AppError::validation(
            "invalid runtime help approval fingerprint",
        ));
    }
    let _lock = APPROVAL_LOCK
        .lock()
        .map_err(|_| crate::error::AppError::internal("runtime help approval lock was poisoned"))?;
    let mut commands = approved_commands(root)?;
    commands.retain(|value| value != fingerprint);
    if commands.len() >= MAX_APPROVALS {
        commands.remove(0);
    }
    commands.push(fingerprint.to_owned());
    crate::config::atomic_write(
        &root.join("approved-help-commands.json"),
        &serde_json::to_vec(&commands)
            .map_err(|error| crate::error::AppError::internal(error.to_string()))?,
    )
}

/// A complete discovery result: the owned help run plus its parsed schema.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HelpSnapshot {
    pub report: HelpReport,
    pub schema: OptionSchema,
}

/// Runtime descriptor shown across registration, settings and execution.
/// Help success never implies protocol readiness; a fresh model probe still
/// decides `Ready`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuntimeDescriptor {
    pub engine: String,
    pub runtime: String,
    pub fingerprint: String,
    pub help_complete: bool,
    pub schema: OptionSchema,
    pub diff: Option<SchemaDiff>,
    /// Saved keys retained but absent from the new schema.
    pub retained: Vec<String>,
    /// What the engine's explicit option metadata would establish on this
    /// help, and which declarations the help contradicts, before acceptance.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<super::runtime_metadata::MetadataView>,
}

pub(crate) fn valid_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
        && !value.starts_with(['-', '.'])
}

pub(crate) fn snapshot_root(
    root: &Path,
    engine: &str,
    runtime: &str,
) -> Result<PathBuf, crate::error::AppError> {
    if !valid_segment(engine) || !valid_segment(runtime) {
        return Err(crate::error::AppError::validation(
            "invalid engine or runtime identity for help snapshots",
        ));
    }
    // Engine IDs are `custom.*`; the directory layout mirrors registrations.
    let dir = root.join(engine).join(runtime).join("help");
    for component in [
        root.join(engine),
        root.join(engine).join(runtime),
        dir.clone(),
    ] {
        if std::fs::symlink_metadata(&component).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(crate::error::AppError::validation(
                "help snapshot paths must not be symbolic links",
            ));
        }
    }
    Ok(dir)
}

fn snapshot_path_for(
    root: &Path,
    engine: &str,
    runtime: &str,
    fingerprint: &str,
) -> Result<PathBuf, crate::error::AppError> {
    if fingerprint.len() != 64 || !fingerprint.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(crate::error::AppError::validation(
            "help snapshot fingerprint must be SHA-256 hex",
        ));
    }
    Ok(snapshot_root(root, engine, runtime)?.join(format!("{fingerprint}.json")))
}

/// Persist a complete discovery result atomically. Partial or failed reports
/// never become snapshots; callers must rediscover instead.
pub fn save_snapshot(
    root: &Path,
    engine: &str,
    runtime: &str,
    snapshot: &HelpSnapshot,
) -> Result<PathBuf, crate::error::AppError> {
    save_snapshot_parts(root, engine, runtime, &snapshot.report, &snapshot.schema)
}

#[derive(Serialize)]
struct SnapshotRef<'a> {
    report: &'a HelpReport,
    schema: &'a OptionSchema,
}

fn save_snapshot_parts(
    root: &Path,
    engine: &str,
    runtime: &str,
    report: &HelpReport,
    schema: &OptionSchema,
) -> Result<PathBuf, crate::error::AppError> {
    let bytes = snapshot_bytes(engine, runtime, report, schema)?;
    let path = snapshot_path_for(root, engine, runtime, &report.identity.fingerprint)?;
    crate::config::atomic_write(&path, &bytes)?;
    Ok(path)
}

fn snapshot_bytes(
    engine: &str,
    runtime: &str,
    report: &HelpReport,
    schema: &OptionSchema,
) -> Result<Vec<u8>, crate::error::AppError> {
    if !report.complete() {
        return Err(
            report.incomplete_error("only complete help results become persistent snapshots")
        );
    }
    schema
        .validate()
        .map_err(crate::error::AppError::validation)?;
    if schema.binding.fingerprint != report.identity.fingerprint {
        return Err(crate::error::AppError::validation(
            "snapshot schema must match its help fingerprint",
        ));
    }
    // The schema binding pins the exact engine/runtime the snapshot was
    // discovered for; a foreign binding must never be filed under this path.
    if schema.binding.engine != engine || schema.binding.runtime != runtime {
        return Err(crate::error::AppError::validation(
            "snapshot schema binding must match its engine and runtime",
        ));
    }
    let bytes = serde_json::to_vec_pretty(&SnapshotRef { report, schema })
        .map_err(|e| crate::error::AppError::internal(e.to_string()))?;
    if bytes.len() > MAX_SNAPSHOT_BYTES {
        return Err(crate::error::AppError::validation(
            "help snapshot exceeds 12 MiB",
        ));
    }
    Ok(bytes)
}

/// Load a snapshot only when its fingerprint is requested. Callers compare
/// against the current `HelpCommand` identity; changed builds get `None`.
pub fn load_snapshot(
    root: &Path,
    engine: &str,
    runtime: &str,
    fingerprint: &str,
) -> Result<Option<HelpSnapshot>, crate::error::AppError> {
    let path = snapshot_path_for(root, engine, runtime, fingerprint)?;
    // Never follow a reparse link to a snapshot, and never allocate a file
    // before its metadata proves it is a bounded regular file.
    let metadata = match std::fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(crate::error::AppError::from_io(&error)),
    };
    if metadata.file_type().is_symlink() {
        return Err(crate::error::AppError::validation(
            "help snapshot must not be a symbolic link",
        ));
    }
    if !metadata.file_type().is_file() {
        return Ok(None);
    }
    if metadata.len() > MAX_SNAPSHOT_BYTES as u64 {
        return Err(crate::error::AppError::validation(
            "help snapshot exceeds 12 MiB",
        ));
    }
    let bytes = std::fs::read(&path).map_err(|e| crate::error::AppError::from_io(&e))?;
    if bytes.len() > MAX_SNAPSHOT_BYTES {
        return Err(crate::error::AppError::validation(
            "help snapshot exceeds 12 MiB",
        ));
    }
    let snapshot: HelpSnapshot = serde_json::from_slice(&bytes)
        .map_err(|e| crate::error::AppError::validation(format!("invalid help snapshot: {e}")))?;
    if !snapshot.report.complete() {
        return Ok(None);
    }
    snapshot
        .schema
        .validate()
        .map_err(crate::error::AppError::validation)?;
    if snapshot.report.identity.fingerprint != fingerprint
        || snapshot.schema.binding.fingerprint != fingerprint
        || snapshot.schema.binding.engine != engine
        || snapshot.schema.binding.runtime != runtime
    {
        return Ok(None);
    }
    Ok(Some(snapshot))
}

/// The schema of a stored snapshot whatever parser version wrote it, read
/// with the same file bounds. Only for keeping values an earlier review
/// marked secret hidden while help is rediscovered; never for launch.
pub fn stored_schema(
    root: &Path,
    engine: &str,
    runtime: &str,
    fingerprint: &str,
) -> Option<OptionSchema> {
    let path = snapshot_path_for(root, engine, runtime, fingerprint).ok()?;
    let metadata = std::fs::symlink_metadata(&path).ok()?;
    if !metadata.file_type().is_file() || metadata.len() > MAX_SNAPSHOT_BYTES as u64 {
        return None;
    }
    let snapshot: HelpSnapshot = serde_json::from_slice(&std::fs::read(&path).ok()?).ok()?;
    (snapshot.schema.binding.engine == engine && snapshot.schema.binding.runtime == runtime)
        .then_some(snapshot.schema)
}

/// The most recently saved snapshot for a runtime, if any.
///
/// Selection is deterministic and bounded: only files named `<SHA-256>.json`
/// that are bounded regular files (never reparse links) and whose
/// report/schema fingerprints and engine/runtime bindings agree are
/// candidates; the newest by (mtime, fingerprint) wins. Stale or foreign files
/// are skipped, never promoted, and old raw data is left untouched on disk.
pub fn latest_snapshot(
    root: &Path,
    engine: &str,
    runtime: &str,
) -> Result<Option<HelpSnapshot>, crate::error::AppError> {
    let dir = snapshot_root(root, engine, runtime)?;
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(crate::error::AppError::from_io(&error)),
    };
    let mut candidates: Vec<(std::time::SystemTime, String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        if candidates.len() >= MAX_SNAPSHOT_FILES {
            break;
        }
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or_default();
        if stem.len() != 64 || !stem.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        // Metadata first: reject reparse links and oversize files before any
        // allocation, without following the link.
        let Ok(metadata) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if metadata.file_type().is_symlink()
            || !metadata.file_type().is_file()
            || metadata.len() > MAX_SNAPSHOT_BYTES as u64
        {
            continue;
        }
        let modified = metadata.modified().unwrap_or(std::time::UNIX_EPOCH);
        candidates.push((modified, stem.to_string(), path));
    }
    // Newest first; the fingerprint stem breaks mtime ties deterministically.
    candidates.sort_by(|left, right| left.0.cmp(&right.0).then_with(|| left.1.cmp(&right.1)));
    for (_, stem, path) in candidates.into_iter().rev() {
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        if bytes.len() > MAX_SNAPSHOT_BYTES {
            continue;
        }
        let Ok(snapshot): Result<HelpSnapshot, _> = serde_json::from_slice(&bytes) else {
            continue;
        };
        if !snapshot.report.complete() {
            continue;
        }
        if snapshot.schema.validate().is_err() {
            continue;
        }
        if snapshot.report.identity.fingerprint != stem
            || snapshot.schema.binding.fingerprint != stem
            || snapshot.schema.binding.engine != engine
            || snapshot.schema.binding.runtime != runtime
        {
            continue;
        }
        return Ok(Some(snapshot));
    }
    Ok(None)
}

/// Describe the current discovery against the latest saved snapshot.
/// Saved values are never deleted; absent keys are reported as retained.
pub fn describe(
    engine: &str,
    runtime: &str,
    report: &HelpReport,
    schema: &OptionSchema,
    previous: Option<&HelpSnapshot>,
    saved_keys: &[String],
) -> Result<RuntimeDescriptor, crate::error::AppError> {
    schema
        .validate()
        .map_err(crate::error::AppError::validation)?;
    if schema.binding.fingerprint != report.identity.fingerprint {
        return Err(crate::error::AppError::validation(
            "descriptor schema must match its help report",
        ));
    }
    let (diff, retained) = match previous {
        None => {
            let mut retained = if saved_keys.is_empty() {
                Vec::new()
            } else {
                let known: BTreeSet<&str> = schema.options.iter().map(|o| o.key.as_str()).collect();
                saved_keys
                    .iter()
                    .filter(|key| !known.contains(key.as_str()))
                    .cloned()
                    .collect::<Vec<_>>()
            };
            retained.sort();
            retained.dedup();
            (None, retained)
        }
        Some(old) => {
            let diff = diff_with_saved(&old.schema, schema, saved_keys);
            let retained = diff.retained_unknown.clone();
            (Some(diff), retained)
        }
    };
    Ok(RuntimeDescriptor {
        engine: engine.into(),
        runtime: runtime.into(),
        fingerprint: report.identity.fingerprint.clone(),
        help_complete: report.complete(),
        schema: schema.clone(),
        diff,
        retained,
        metadata: None,
    })
}

/// Convert stored profile values into new-style overrides.
///
/// Legacy scalar values (`4`, `true`, `"text"`) become a single occurrence
/// with a single value so existing profiles keep working. Values already
/// saved as `{occurrences, spelling}` pass through unchanged. Unknown keys
/// are preserved here and reported by `resolve`, never dropped. The saved
/// order record is not an option and is read by `runtime_ordered`.
pub fn overrides_from_map(map: &Map<String, Value>) -> BTreeMap<String, Override> {
    let mut out = BTreeMap::new();
    for (key, value) in map {
        if key == super::runtime_ordered::ORDER_KEY {
            continue;
        }
        if let Some(obj) = value.as_object() {
            if obj.contains_key("occurrences") {
                if let Ok(parsed) = Override::deserialize(value) {
                    out.insert(key.clone(), parsed);
                    continue;
                }
            }
        }
        out.insert(
            key.clone(),
            Override {
                spelling: None,
                occurrences: vec![vec![value.clone()]],
            },
        );
    }
    out
}

/// Convert overrides back to stored values. Single-occurrence single-value
/// overrides use the legacy scalar shape so old readers keep working;
/// repeated or multi-value overrides use the explicit object shape.
pub fn map_from_overrides(overrides: &BTreeMap<String, Override>) -> Map<String, Value> {
    let mut map = Map::new();
    for (key, value) in overrides {
        if value.spelling.is_none()
            && value.occurrences.len() == 1
            && value.occurrences[0].len() == 1
        {
            map.insert(key.clone(), value.occurrences[0][0].clone());
        } else if let Ok(encoded) = serde_json::to_value(value) {
            map.insert(key.clone(), encoded);
        }
    }
    map
}

/// Authoritative argv/request resolution for help-derived schemas.
/// Managed bindings stay rejected here; launch fills them from app-owned
/// selections, never from stored overrides, aliases or metadata. A saved
/// order record decides occurrence order and per-occurrence aliases.
pub fn resolve_stored(
    schema: &OptionSchema,
    scope: &[String],
    stored: &Map<String, Value>,
) -> Result<ResolvedOptions, Vec<OptionIssue>> {
    super::runtime_ordered::resolve_saved(schema, scope, stored)
}

/// Where a guarded publication may write: the snapshot directory identity
/// plus whether a fresh schema needs persisting (identical rediscovery only
/// refreshes the in-memory cache entry).
struct PublishScope<'a> {
    root: &'a Path,
    engine: &'a str,
    runtime: &'a str,
    persist: bool,
}

/// Serialize and flush outside the service lock; only the final atomic
/// rename and cache publication run under its ownership check. Pending files
/// are not JSON snapshots, so directory scans never promote a cancelled run.
fn publish_current(
    service: &HelpService,
    ticket: &DiscoveryTicket,
    report: &HelpReport,
    schema: &OptionSchema,
    scope: PublishScope<'_>,
) -> Result<(), crate::error::AppError> {
    let pending = if scope.persist && report.complete() {
        let target = snapshot_path_for(
            scope.root,
            scope.engine,
            scope.runtime,
            &report.identity.fingerprint,
        )?;
        Some(PendingSnapshot {
            path: target.with_extension(format!("pending-{}", ticket.id)),
            target,
        })
    } else {
        None
    };
    service.publish_staged(
        ticket,
        report,
        || {
            if let Some(pending) = &pending {
                let bytes = snapshot_bytes(scope.engine, scope.runtime, report, schema)?;
                crate::config::atomic_write(&pending.path, &bytes)?;
            }
            Ok(())
        },
        || {
            if let Some(pending) = &pending {
                crate::config::replace_atomically(&pending.path, &pending.target)?;
            }
            Ok(())
        },
    )
}

struct PendingSnapshot {
    path: PathBuf,
    target: PathBuf,
}

impl Drop for PendingSnapshot {
    fn drop(&mut self) {
        // This uniquely ticket-named file was created only by this publication.
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Run shell-free discovery for one owner, parse, persist and describe.
/// The in-memory service cancels a previous discovery by the same owner; a
/// late predecessor can never publish. A changed executable or artifact
/// invalidates both the memory cache and the disk snapshot.
pub fn discover_persist_describe(
    service: &HelpService,
    root: &Path,
    owner: &str,
    engine: &str,
    runtime: &str,
    command: &HelpCommand,
    saved_keys: &[String],
) -> Result<(HelpReport, RuntimeDescriptor), crate::error::AppError> {
    discover_against(
        service,
        root,
        owner,
        engine,
        runtime,
        command,
        saved_keys,
        Baseline::Latest,
    )
}

// Failed captures remain diagnostics, never schema snapshots. Keep the IPC
// error bounded even when a child fills the capture limit or emits long lines.
fn diagnostic_excerpt(value: &str, max_bytes: usize) -> String {
    const MARKER: &str = "\n[excerpt truncated]";
    if value.len() <= max_bytes {
        return value.into();
    }
    let end = value.floor_char_boundary(max_bytes - MARKER.len());
    format!("{}{MARKER}", &value[..end])
}

fn discovery_diagnostic(reason: &str, report: &HelpReport) -> String {
    let stream = |name: &str, output: &super::runtime_help::TextOutput| {
        format!(
            "{name} (encoding={}, decoding_loss={}, truncated={}, read_error={}):\n{}",
            diagnostic_excerpt(&output.encoding, 128),
            output.decoding_loss,
            output.truncated,
            diagnostic_excerpt(output.read_error.as_deref().unwrap_or("none"), 512),
            diagnostic_excerpt(&output.clean_text, 4096),
        )
    };
    format!(
        "{}\nHelp capture: success={}, exit_code={}, timed_out={}, cancelled={}, elapsed_ms={}\nCapture error: {}\n{}\n{}",
        diagnostic_excerpt(reason, 512),
        report.success,
        report.exit_code.map_or_else(|| "unavailable".into(), |code| code.to_string()),
        report.timed_out,
        report.cancelled,
        report.elapsed_ms,
        diagnostic_excerpt(report.error.as_deref().unwrap_or("none"), 512),
        stream("stdout", &report.stdout),
        stream("stderr", &report.stderr),
    )
}

/// What a new discovery is compared with: the latest saved snapshot, or the
/// snapshot a user reviewed and accepted for launch (possibly none).
pub enum Baseline {
    Latest,
    Accepted(Option<Box<HelpSnapshot>>),
}

#[allow(clippy::too_many_arguments)]
pub fn discover_against(
    service: &HelpService,
    root: &Path,
    owner: &str,
    engine: &str,
    runtime: &str,
    command: &HelpCommand,
    saved_keys: &[String],
    baseline: Baseline,
) -> Result<(HelpReport, RuntimeDescriptor), crate::error::AppError> {
    let ticket = service.begin(owner)?;
    discover_with_ticket(
        service, root, ticket, engine, runtime, command, saved_keys, baseline,
    )
}

/// Continue the ticket that already owns a desktop request's approval dialog.
#[allow(clippy::too_many_arguments)]
pub(crate) fn discover_with_ticket(
    service: &HelpService,
    root: &Path,
    ticket: DiscoveryTicket,
    engine: &str,
    runtime: &str,
    command: &HelpCommand,
    saved_keys: &[String],
    baseline: Baseline,
) -> Result<(HelpReport, RuntimeDescriptor), crate::error::AppError> {
    if !valid_segment(engine) || !valid_segment(runtime) {
        service.failed(&ticket);
        return Err(crate::error::AppError::validation(
            "invalid engine or runtime identity for help snapshots",
        ));
    }
    service.with_current(&ticket, || Ok(()))?;
    // The owned capture runs under this ticket's flag; a spawn failure frees
    // the owner slot immediately so the owner can retry.
    let report = match super::runtime_help::discover(command, &ticket.cancel) {
        Ok(report) => report,
        Err(error) => {
            service.failed(&ticket);
            return Err(error);
        }
    };
    // Cancellation after capture still wins over persistence: a cancelled
    // ticket publishes nothing and frees its owner for an immediate retry.
    if ticket.cancel.load(Ordering::Acquire) {
        service.failed(&ticket);
        return Err(crate::error::AppError::cancelled(
            "help discovery cancelled",
        ));
    }
    let binding = super::runtime_options::SchemaBinding {
        engine: engine.into(),
        runtime: runtime.into(),
        fingerprint: report.identity.fingerprint.clone(),
    };
    // Every fallible step below frees this ticket's slot on error; a
    // superseded or cancelled ticket additionally never reaches publication.
    let schema = match super::runtime_help_parse::parse_help_report(&report, binding) {
        Ok(schema) => schema,
        Err(error) => {
            service.failed(&ticket);
            return Err(crate::error::AppError::new(
                error.kind,
                discovery_diagnostic(&error.message, &report),
            ));
        }
    };
    let previous = match baseline {
        Baseline::Accepted(previous) => previous.map(|snapshot| *snapshot),
        Baseline::Latest => match latest_snapshot(root, engine, runtime) {
            Ok(previous) => previous,
            Err(error) => {
                service.failed(&ticket);
                return Err(error);
            }
        },
    };
    // A saved snapshot from another fingerprint is never reused; the diff
    // shows what changed and saved values stay retained.
    if let Some(old) = &previous {
        if old.report.identity.fingerprint == report.identity.fingerprint {
            // Identical rediscovery returns the stored schema to keep field
            // order and overlay supplements stable; the snapshot is already
            // on disk, so only the guarded in-memory publication runs.
            let descriptor = match describe(
                engine,
                runtime,
                &report,
                &old.schema,
                previous.as_ref(),
                saved_keys,
            ) {
                Ok(descriptor) => descriptor,
                Err(error) => {
                    service.failed(&ticket);
                    return Err(error);
                }
            };
            publish_current(
                service,
                &ticket,
                &report,
                &old.schema,
                PublishScope {
                    root,
                    engine,
                    runtime,
                    persist: false,
                },
            )?;
            return Ok((report, descriptor));
        }
    }
    let descriptor = match describe(
        engine,
        runtime,
        &report,
        &schema,
        previous.as_ref(),
        saved_keys,
    ) {
        Ok(descriptor) => descriptor,
        Err(error) => {
            service.failed(&ticket);
            return Err(error);
        }
    };
    publish_current(
        service,
        &ticket,
        &report,
        &schema,
        PublishScope {
            root,
            engine,
            runtime,
            persist: true,
        },
    )?;
    Ok((report, descriptor))
}

#[cfg(test)]
#[path = "runtime_help_store_tests.rs"]
mod tests;
