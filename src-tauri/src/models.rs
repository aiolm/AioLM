// src-tauri/src/models.rs
use crate::error::AppError;
use serde::Serialize;
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

mod scan_jobs;
pub use scan_jobs::ScanRegistry;

const MAX_DEPTH: u32 = 8;
const MAX_MODELS: usize = 10_000;
const MAX_ENTRIES: usize = 100_000;

#[derive(Serialize, Clone, Debug)]
pub struct GgufModel {
    pub name: String,
    pub path: String,
    pub size_mb: f64,
    pub is_vision: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shards: Option<ModelShards>,
}

#[derive(Serialize, Clone, Debug)]
pub struct ModelShards {
    pub files: Vec<String>,
    pub total: usize,
    pub missing: Vec<usize>,
}

// GGUF's standard suffix is -00001-of-00033.gguf (four-digit parts are also
// recognised). Include the directory, quantization/base name and total in the
// key; similarly named models elsewhere and different quantizations must
// remain independent entries.

/// The display name of a split GGUF model: the first shard's name without
/// its `-00001-of-00004` part. Other names are returned unchanged.
pub(crate) fn grouped_shard_name(name: &str) -> String {
    crate::model_names::strip_shard_suffix(name)
}

pub(crate) fn validate_model_shards(path: &Path) -> Result<(), AppError> {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return Ok(());
    };
    let Some(parts) = crate::model_names::parse_gguf_shard(name) else {
        return Ok(());
    };
    if parts.index != 1 {
        return Err(
            AppError::validation("select the first GGUF shard before starting the model")
                .with_code("model_file_invalid"),
        );
    }
    let parent = path.parent().unwrap_or(Path::new(""));
    for index in 1..=parts.total {
        let shard = parent.join(parts.format_part(index));
        if !shard.is_file() {
            return Err(AppError::not_found(format!(
                "model shard is missing: {}",
                shard.display()
            ))
            .with_code("model_file_incomplete"));
        }
    }
    Ok(())
}

fn group_shards(files: Vec<GgufModel>, cancel: &AtomicBool) -> Result<Vec<GgufModel>, AppError> {
    check_cancelled(cancel)?;
    let mut models = Vec::new();
    let mut groups = BTreeMap::<(PathBuf, String, usize, usize), Vec<(usize, GgufModel)>>::new();
    for file in files {
        check_cancelled(cancel)?;
        if let Some(shard) = crate::model_names::parse_gguf_shard(&file.name) {
            let parent = Path::new(&file.path)
                .parent()
                .unwrap_or(Path::new(""))
                .to_path_buf();
            // The width keeps a four-digit set and a five-digit set of the
            // same base independent.
            groups
                .entry((parent, shard.base.to_owned(), shard.total, shard.width))
                .or_default()
                .push((shard.index, file));
        } else {
            models.push(file);
        }
    }
    for ((_, _, total, _), mut parts) in groups {
        check_cancelled(cancel)?;
        parts.sort_by_key(|(index, _)| *index);
        check_cancelled(cancel)?;
        let present: HashSet<usize> = parts.iter().map(|(index, _)| *index).collect();
        let mut missing = Vec::new();
        for index in 1..=total {
            #[cfg(test)]
            grouping_cancellation_tests::observe(grouping_cancellation_tests::Event::ShardIndex(
                index,
            ));
            check_cancelled(cancel)?;
            if !present.contains(&index) {
                missing.push(index);
            }
        }
        let mut model = parts[0].1.clone();
        model.name = grouped_shard_name(&model.name);
        model.size_mb = parts.iter().map(|(_, part)| part.size_mb).sum();
        model.shards = Some(ModelShards {
            files: parts.into_iter().map(|(_, part)| part.path).collect(),
            total,
            missing,
        });
        models.push(model);
    }
    Ok(models)
}

#[derive(Serialize, Clone, Debug)]
pub struct ModelScan {
    pub models: Vec<GgufModel>,
    pub truncated: bool,
}

pub fn scan(models_dir: &str) -> Result<ModelScan, AppError> {
    scan_cancellable(models_dir, &AtomicBool::new(false))
}

pub fn scan_cancellable(models_dir: &str, cancel: &AtomicBool) -> Result<ModelScan, AppError> {
    scan_with_limits(models_dir, cancel, MAX_ENTRIES)
}

struct ScanProgress<'a> {
    cancel: &'a AtomicBool,
    entries: usize,
    max_entries: usize,
    visited: HashSet<PathBuf>,
    truncated: bool,
}

impl ScanProgress<'_> {
    fn check_cancelled(&self) -> Result<(), AppError> {
        check_cancelled(self.cancel)
    }
}

fn check_cancelled(cancel: &AtomicBool) -> Result<(), AppError> {
    if cancel.load(Ordering::Relaxed) {
        Err(AppError::cancelled("model scan cancelled"))
    } else {
        Ok(())
    }
}

fn scan_with_limits(
    models_dir: &str,
    cancel: &AtomicBool,
    max_entries: usize,
) -> Result<ModelScan, AppError> {
    let mut progress = ScanProgress {
        cancel,
        entries: 0,
        max_entries,
        visited: HashSet::new(),
        truncated: false,
    };
    progress.check_cancelled()?;
    let root = Path::new(models_dir.trim());
    if models_dir.trim().is_empty() {
        return Err(AppError::validation("models directory is empty"));
    }
    let root = root.canonicalize().map_err(|error| {
        AppError::io(
            &format!("cannot open models directory {}", root.display()),
            &error,
        )
    })?;
    if !root.is_dir() {
        return Err(AppError::validation(format!(
            "models path is not a directory: {}",
            root.display()
        )));
    }

    let mut models = Vec::new();
    walk(&root, &mut models, 0, &mut progress)?;
    progress.check_cancelled()?;
    #[cfg(test)]
    grouping_cancellation_tests::observe(grouping_cancellation_tests::Event::AfterWalkCheck);
    let mut models = group_shards(models, cancel)?;
    models.sort_by(|left, right| {
        right
            .size_mb
            .partial_cmp(&left.size_mb)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(left.name.cmp(&right.name))
    });
    progress.check_cancelled()?;
    Ok(ModelScan {
        models,
        truncated: progress.truncated,
    })
}

fn walk(
    dir: &Path,
    models: &mut Vec<GgufModel>,
    depth: u32,
    progress: &mut ScanProgress<'_>,
) -> Result<(), AppError> {
    progress.check_cancelled()?;
    if depth > MAX_DEPTH {
        progress.truncated = true;
        return Ok(());
    }
    if models.len() >= MAX_MODELS || progress.entries >= progress.max_entries {
        progress.truncated = true;
        return Ok(());
    }
    let canonical = dir.canonicalize().map_err(|error| {
        AppError::io(
            &format!("cannot read models directory {}", dir.display()),
            &error,
        )
    })?;
    if !progress.visited.insert(canonical.clone()) {
        return Ok(());
    }

    let entries = fs::read_dir(&canonical).map_err(|error| {
        AppError::io(
            &format!("cannot enumerate models directory {}", canonical.display()),
            &error,
        )
    })?;
    for entry in entries {
        progress.check_cancelled()?;
        if models.len() >= MAX_MODELS || progress.entries >= progress.max_entries {
            progress.truncated = true;
            break;
        }
        progress.entries += 1;
        let Ok(entry) = entry else {
            continue;
        };
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            if path
                .file_name()
                .and_then(|value| value.to_str())
                .is_some_and(|name| name.starts_with(".aiolm-update-"))
            {
                continue;
            }
            walk(&path, models, depth + 1, progress)?;
            continue;
        }
        if !file_type.is_file() {
            continue;
        }
        let is_gguf = path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("gguf"));
        if !is_gguf {
            continue;
        }
        let metadata = match entry.metadata() {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        let name = path
            .file_name()
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_default();
        models.push(GgufModel {
            name: name.clone(),
            path: crate::verbatim_path::strip_windows_verbatim_prefix(path)
                .to_string_lossy()
                .into_owned(),
            size_mb: metadata.len() as f64 / 1_048_576.0,
            is_vision: name.to_ascii_lowercase().contains("mmproj"),
            shards: None,
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    #[test]
    fn shard_validation_distinguishes_selection_from_missing_files() {
        let root =
            std::env::temp_dir().join(format!("aiolm-missing-shards-{}", uuid::Uuid::new_v4()));
        let selection = validate_model_shards(&root.join("model-00002-of-00002.gguf")).unwrap_err();
        assert_eq!(selection.kind, crate::error::ErrorKind::Validation);
        assert_eq!(
            selection.message,
            "select the first GGUF shard before starting the model"
        );
        let missing = validate_model_shards(&root.join("model-00001-of-00002.gguf")).unwrap_err();
        assert_eq!(missing.kind, crate::error::ErrorKind::NotFound);
        assert_eq!(
            missing.message,
            format!(
                "model shard is missing: {}",
                root.join("model-00001-of-00002.gguf").display()
            )
        );
    }

    fn fixture(name: &str, dir: &str, size_mb: f64) -> GgufModel {
        GgufModel {
            name: name.into(),
            path: Path::new(dir).join(name).to_string_lossy().into_owned(),
            size_mb,
            is_vision: name.contains("mmproj"),
            shards: None,
        }
    }

    #[test]
    fn thirty_three_shards_are_one_model_with_first_path_and_total_size() {
        let files = (1..=33)
            .rev()
            .map(|index| {
                fixture(
                    &format!("Qwen-Q4-{:05}-of-00033.gguf", index),
                    "models",
                    index as f64,
                )
            })
            .collect();
        let result = group_shards(files, &AtomicBool::new(false)).unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].name, "Qwen-Q4.gguf");
        assert!(result[0].path.ends_with("Qwen-Q4-00001-of-00033.gguf"));
        assert_eq!(result[0].size_mb, 561.0);
        let shards = result[0].shards.as_ref().unwrap();
        assert_eq!(shards.files.len(), 33);
        assert_eq!(shards.total, 33);
        assert!(shards.missing.is_empty());
    }

    #[test]
    fn missing_shards_stay_one_visible_incomplete_model() {
        let result = group_shards(
            vec![
                fixture("a-00004-of-00004.gguf", "models", 4.0),
                fixture("a-00002-of-00004.gguf", "models", 2.0),
            ],
            &AtomicBool::new(false),
        )
        .unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].shards.as_ref().unwrap().missing, vec![1, 3]);
        assert_eq!(result[0].size_mb, 6.0);
    }

    #[test]
    fn four_digit_parts_group_and_stay_apart_from_five_digit_sets() {
        let result = group_shards(
            vec![
                fixture("a-0002-of-0002.gguf", "models", 2.0),
                fixture("a-0001-of-0002.gguf", "models", 1.0),
                fixture("a-00001-of-00002.gguf", "models", 4.0),
            ],
            &AtomicBool::new(false),
        )
        .unwrap();
        assert_eq!(result.len(), 2);
        let four = result
            .iter()
            .find(|model| model.path.ends_with("a-0001-of-0002.gguf"))
            .unwrap();
        assert_eq!(four.name, "a.gguf");
        assert_eq!(four.size_mb, 3.0);
        assert!(four.shards.as_ref().unwrap().missing.is_empty());
        let five = result
            .iter()
            .find(|model| model.path.ends_with("a-00001-of-00002.gguf"))
            .unwrap();
        assert_eq!(five.name, "a.gguf");
        assert_eq!(five.shards.as_ref().unwrap().missing, vec![2]);
    }

    #[test]
    fn four_digit_first_shards_validate_their_siblings() {
        let root = std::env::temp_dir().join(format!("aiolm-four-digit-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("m-0001-of-0002.gguf"), b"x").unwrap();
        let first = root.join("m-0001-of-0002.gguf");
        assert!(validate_model_shards(&first)
            .unwrap_err()
            .message
            .contains("m-0002-of-0002.gguf"));
        fs::write(root.join("m-0002-of-0002.gguf"), b"x").unwrap();
        validate_model_shards(&first).unwrap();
        assert!(validate_model_shards(&root.join("m-0002-of-0002.gguf")).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn grouping_keeps_folders_quantizations_totals_and_sidecars_separate() {
        let mut files = Vec::new();
        for (dir, base, total) in [
            ("a", "model-Q4", 2),
            ("b", "model-Q4", 2),
            ("a", "model-Q8", 2),
            ("a", "model-Q4", 3),
        ] {
            for index in 1..=total {
                files.push(fixture(
                    &format!("{base}-{index:05}-of-{total:05}.gguf"),
                    dir,
                    1.0,
                ));
            }
        }
        files.push(fixture("mmproj.gguf", "a", 1.0));
        files.push(fixture("single.gguf", "a", 1.0));
        let result = group_shards(files, &AtomicBool::new(false)).unwrap();
        assert_eq!(result.len(), 6);
        assert!(result
            .iter()
            .any(|model| model.is_vision && model.shards.is_none()));
        assert!(result
            .iter()
            .any(|model| model.name == "single.gguf" && model.shards.is_none()));
    }

    #[test]
    fn only_standard_valid_shard_suffixes_are_grouped() {
        for name in [
            "a-1-of-2.gguf",
            "a-00000-of-00002.gguf",
            "a-00003-of-00002.gguf",
            "a-00001-of-00001.gguf",
            "a-00001-of-00002.gguf.part",
            "a-00001-of-0000x.gguf",
        ] {
            assert!(
                crate::model_names::parse_gguf_shard(name).is_none(),
                "{name}"
            );
        }
        let parsed = crate::model_names::parse_gguf_shard("a-00001-of-00002.GGUF").unwrap();
        assert_eq!((parsed.base, parsed.index, parsed.total), ("a", 1, 2));
    }

    #[test]
    fn scan_reports_missing_directory_instead_of_empty_success() {
        let missing = std::env::temp_dir().join(format!("aiolm-missing-{}", std::process::id()));
        let result = scan(&missing.to_string_lossy());
        assert_eq!(result.unwrap_err().kind, crate::error::ErrorKind::NotFound);
    }

    #[test]
    fn cancelled_scan_stops_before_reading_the_directory() {
        let result = scan_cancellable("", &AtomicBool::new(true));
        let error = result.unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
        assert_eq!(error.message, "model scan cancelled");
    }

    #[test]
    fn empty_model_directory_is_validation() {
        let error = scan("").unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::Validation);
        assert_eq!(error.message, "models directory is empty");
    }

    #[test]
    fn scan_bounds_non_model_entries_across_nested_directories() {
        let root = std::env::temp_dir().join(format!("aiolm-scan-limit-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("nested")).unwrap();
        for index in 0..8 {
            fs::write(
                root.join("nested").join(format!("unrelated-{index}.txt")),
                b"fixture",
            )
            .unwrap();
        }
        let result = scan_with_limits(&root.to_string_lossy(), &AtomicBool::new(false), 4).unwrap();
        assert!(result.models.is_empty());
        assert!(result.truncated);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn scan_finds_nested_gguf_and_marks_mmproj() {
        let root = std::env::temp_dir().join(format!("aiolm-models-{}", std::process::id()));
        let nested = root.join("nested");
        fs::create_dir_all(&nested).expect("create model directory");
        let mut model = fs::File::create(nested.join("model.GGUF")).expect("create model");
        model.write_all(b"fixture").expect("write model");
        let mut sidecar = fs::File::create(root.join("mmproj-test.gguf")).expect("create sidecar");
        sidecar.write_all(b"fixture").expect("write sidecar");

        let models = scan(&root.to_string_lossy()).expect("scan should succeed");
        assert_eq!(models.models.len(), 2);
        assert!(!models.truncated);
        assert!(models.models.iter().any(|model| model.is_vision));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn scan_marks_depth_limited_results_as_truncated() {
        let root = std::env::temp_dir().join(format!("aiolm-depth-{}", std::process::id()));
        let mut deep = root.clone();
        for index in 0..=MAX_DEPTH {
            deep = deep.join(format!("level-{index}"));
        }
        fs::create_dir_all(&deep).expect("create deep model directory");
        fs::write(deep.join("too-deep.gguf"), b"fixture").expect("write deep model");

        let result = scan(&root.to_string_lossy()).expect("scan should succeed");
        assert!(result.models.is_empty());
        assert!(result.truncated);
        let _ = fs::remove_dir_all(root);
    }
}

#[cfg(test)]
mod grouping_cancellation_tests {
    use super::*;
    use std::cell::RefCell;
    use std::rc::Rc;
    use std::sync::Arc;

    #[derive(Clone, Copy, Debug, PartialEq)]
    pub(super) enum Event {
        AfterWalkCheck,
        ShardIndex(usize),
    }

    type Observer = Box<dyn FnMut(Event)>;
    thread_local! {
        static OBSERVER: RefCell<Option<Observer>> = const { RefCell::new(None) };
    }

    // Observe only real phase/index work. The callback may cancel the real
    // registry job; this hook never substitutes a check or a scan result.
    pub(super) fn observe(event: Event) {
        OBSERVER.with(|slot| {
            if let Some(observer) = slot.borrow_mut().as_mut() {
                observer(event);
            }
        });
    }

    struct Observation;

    impl Observation {
        fn install(observer: impl FnMut(Event) + 'static) -> Self {
            OBSERVER.with(|slot| {
                assert!(
                    slot.borrow().is_none(),
                    "scan observation already installed"
                );
                *slot.borrow_mut() = Some(Box::new(observer));
            });
            Self
        }
    }

    impl Drop for Observation {
        fn drop(&mut self) {
            OBSERVER.with(|slot| *slot.borrow_mut() = None);
        }
    }

    struct Fixture {
        base: PathBuf,
        root: PathBuf,
        file: PathBuf,
    }

    const CONTENT: &[u8] = b"synthetic shard metadata";

    impl Fixture {
        fn new() -> Self {
            let base = std::env::temp_dir().canonicalize().unwrap();
            let root = base.join(format!("aiolm-scan-group-cancel-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            let root = root.canonicalize().unwrap();
            assert_eq!(root.parent(), Some(base.as_path()));
            let file = root.join("model-00001-of-00032.gguf");
            fs::write(&file, CONTENT).unwrap();
            Self { base, root, file }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let root = self.root.canonicalize().unwrap();
            assert_eq!(root, self.root);
            assert_eq!(root.parent(), Some(self.base.as_path()));
            fs::remove_dir_all(root).unwrap();
        }
    }

    fn cancelled_at(boundary: Event, expected: &[Event]) {
        let fixture = Fixture::new();
        let registry = Arc::new(ScanRegistry::default());
        let job = registry.begin("group-cancel-boundary".into()).unwrap();
        let other = registry.begin("unrelated-scan".into()).unwrap();
        assert!(!job.cancel.load(Ordering::Relaxed));
        let events = Rc::new(RefCell::new(Vec::new()));
        let delivered = events.clone();
        let cancelling_registry = registry.clone();
        let _observation = Observation::install(move |event| {
            delivered.borrow_mut().push(event);
            if event == boundary {
                cancelling_registry.cancel("group-cancel-boundary").unwrap();
            }
        });
        let result = scan_cancellable(&fixture.root.to_string_lossy(), &job.cancel);
        let actual = events.borrow().clone();
        println!("MODEL_GROUP_CANCEL boundary={boundary:?} events={actual:?} result={result:?}");
        let error = result.unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
        assert_eq!(error.message, "model scan cancelled");
        assert!(job.cancel.load(Ordering::Relaxed));
        assert!(!other.cancel.load(Ordering::Relaxed));
        assert_eq!(fs::read(&fixture.file).unwrap(), CONTENT);
        assert_eq!(
            actual, expected,
            "no additional missing-index work after the next cancellation poll"
        );
    }

    #[test]
    fn public_scan_stops_grouping_when_cancelled_after_walk() {
        cancelled_at(Event::AfterWalkCheck, &[Event::AfterWalkCheck]);
    }

    #[test]
    fn public_scan_stops_missing_indices_at_the_cancelled_index() {
        let expected = std::iter::once(Event::AfterWalkCheck)
            .chain((1..=8).map(Event::ShardIndex))
            .collect::<Vec<_>>();
        cancelled_at(Event::ShardIndex(8), &expected);
    }

    #[test]
    fn public_scan_keeps_complete_output_and_observer_isolation() {
        let fixture = Fixture::new();
        let events = Rc::new(RefCell::new(Vec::new()));
        let delivered = events.clone();
        let observation = Observation::install(move |event| delivered.borrow_mut().push(event));
        let result =
            scan_cancellable(&fixture.root.to_string_lossy(), &AtomicBool::new(false)).unwrap();
        let expected_file =
            crate::verbatim_path::strip_windows_verbatim_prefix(fixture.file.clone());
        let expected_path = expected_file.to_string_lossy();
        let expected = serde_json::json!({
            "models": [{"name":"model.gguf", "path":expected_path,
                "size_mb":CONTENT.len() as f64 / 1_048_576.0, "is_vision":false,
                "shards":{"files":[expected_path],"total":32,"missing":(2..=32).collect::<Vec<_>>()}}],
            "truncated":false,
        });
        assert_eq!(serde_json::to_value(&result).unwrap(), expected);
        assert_eq!(events.borrow().len(), 33);
        drop(observation);
        let next = scan(&fixture.root.to_string_lossy()).unwrap();
        assert_eq!(serde_json::to_value(next).unwrap(), expected);
        assert_eq!(
            events.borrow().len(),
            33,
            "dropped observer receives no later work"
        );
        assert_eq!(fs::read(&fixture.file).unwrap(), CONTENT);
    }

    #[test]
    fn scan_strips_windows_verbatim_prefixes_for_unicode_and_sidecar_models() {
        let root =
            std::env::temp_dir().join(format!("aiolm-scan-unicode-{}", uuid::Uuid::new_v4()));
        let nested = root.join("한글 모델 dir").join("sub folder");
        fs::create_dir_all(&nested).unwrap();
        for file in [
            "primary-model.gguf",
            "mmproj-vision.gguf",
            "draft-mtp-model.gguf",
        ] {
            fs::write(nested.join(file), b"synthetic gguf bytes").unwrap();
        }
        let scanned = scan(&root.to_string_lossy()).unwrap();
        let _ = fs::remove_dir_all(&root);
        assert_eq!(scanned.models.len(), 3);
        for model in &scanned.models {
            assert!(
                !model.path.starts_with(r"\\?\") && !model.path.contains('?'),
                "unexpected verbatim prefix or '?' in scanned model path: {}",
                model.path
            );
            assert!(model.path.contains("한글 모델 dir"));
            assert!(model.path.contains("sub folder"));
        }
    }

    #[test]
    fn scan_ignores_model_update_staging_directories() {
        let root =
            std::env::temp_dir().join(format!("aiolm-scan-update-stage-{}", uuid::Uuid::new_v4()));
        let repo = root.join("hf").join("owner").join("model");
        let view = repo.join(".aiolm-update-deadbeef").join("view");
        fs::create_dir_all(&view).unwrap();
        fs::write(repo.join("model.gguf"), b"synthetic gguf bytes").unwrap();
        fs::write(view.join("model.gguf"), b"synthetic gguf bytes").unwrap();

        let scanned = scan(&root.to_string_lossy()).unwrap();
        let _ = fs::remove_dir_all(&root);
        assert_eq!(scanned.models.len(), 1);
        assert_eq!(scanned.models[0].name, "model.gguf");
    }
}
