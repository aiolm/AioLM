use super::*;
use crate::relative_path::join_relative;

/// Complete an already-installed vendor runtime from a compatible local SDK.
/// Release archives for Windows ROCm may intentionally omit BLAS DLLs and
/// kernel data, while aiolm requires managed runtimes to remain usable
/// after the launching shell (and its SDK PATH) disappears.
pub async fn repair_runtime_dependencies(
    backend: &str,
    build: &str,
    cancel: Arc<AtomicBool>,
) -> Result<(), AppError> {
    if !matches!(backend, "cuda" | "rocm") {
        return Ok(());
    }
    let destination = runtime_dir(backend, build)?;
    let backend = backend.to_string();
    tokio::task::spawn_blocking(move || {
        copy_backend_runtime_dependencies_with_context(
            &backend,
            &destination,
            &cancel,
            DependencyPackagingContext::Repair,
        )
    })
    .await
    .map_err(|error| {
        AppError::new(
            if error.is_cancelled() {
                crate::error::ErrorKind::Cancelled
            } else {
                crate::error::ErrorKind::Internal
            },
            format!("runtime dependency repair task failed: {error}"),
        )
    })?
}

#[cfg(windows)]
fn msvc_runtime_directory_has_dll(directory: &Path, expected: &str) -> bool {
    let Ok(entries) = fs::read_dir(directory) else {
        return false;
    };
    for entry in entries.flatten() {
        let Ok(metadata) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if name == expected {
            return true;
        }
    }
    false
}

#[cfg(windows)]
fn msvc_crt_has_required_files(directory: &Path) -> bool {
    msvc_runtime_directory_has_dll(directory, "msvcp140.dll")
        && msvc_runtime_directory_has_dll(directory, "vcruntime140.dll")
}

#[cfg(windows)]
fn msvc_openmp_has_required_files(directory: &Path) -> bool {
    msvc_runtime_directory_has_dll(directory, "vcomp140.dll")
}

#[cfg(any(windows, test))]
pub(super) fn is_msvc_runtime_library_name(name: &str) -> bool {
    // Prefix matching also selects DebugCRT and CLR-specific libraries from
    // a developer's System32. Only the retail C/C++ and OpenMP runtime belongs
    // in a portable inference bundle (VS 2022's redistributable file set).
    matches!(
        name.to_ascii_lowercase().as_str(),
        "concrt140.dll"
            | "msvcp140.dll"
            | "msvcp140_1.dll"
            | "msvcp140_2.dll"
            | "msvcp140_atomic_wait.dll"
            | "msvcp140_codecvt_ids.dll"
            | "vccorlib140.dll"
            | "vcruntime140.dll"
            | "vcruntime140_1.dll"
            | "vcruntime140_threads.dll"
            | "vcomp140.dll"
    )
}

#[cfg(windows)]
fn msvc_runtime_directory_is_candidate(directory: &Path) -> bool {
    msvc_crt_has_required_files(directory) || msvc_openmp_has_required_files(directory)
}

#[cfg(windows)]
fn path_has_directory(path: &Path, expected: &str) -> bool {
    path.ancestors().any(|ancestor| {
        ancestor
            .file_name()
            .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case(expected))
    })
}

#[cfg(windows)]
fn find_msvc_runtime_directories(
    root: &Path,
    architecture: &str,
    depth: u32,
    matches: &mut Vec<PathBuf>,
) {
    if depth > 5 || !root.is_dir() {
        return;
    }
    if path_has_directory(root, architecture) && msvc_runtime_directory_is_candidate(root) {
        matches.push(root.to_path_buf());
    }
    let mut directories = fs::read_dir(root)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let path = entry.path();
            let metadata = fs::symlink_metadata(&path).ok()?;
            (metadata.is_dir() && !metadata.file_type().is_symlink()).then_some(path)
        })
        .collect::<Vec<_>>();
    directories.sort();
    for directory in directories {
        find_msvc_runtime_directories(&directory, architecture, depth + 1, matches);
    }
}

#[cfg(windows)]
fn locate_msvc_runtime_directories() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(root) = std::env::var_os("VCToolsRedistDir").map(PathBuf::from) {
        roots.push(root);
    }
    if let Some(cl) = locate_tool("cl") {
        if let Some(vc_root) = cl.ancestors().find(|path| {
            path.file_name()
                .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("VC"))
        }) {
            roots.push(vc_root.join("Redist").join("MSVC"));
        }
    }
    roots.dedup();
    let mut directories = Vec::new();
    for root in roots {
        find_msvc_runtime_directories(&root, bundle_architecture(), 0, &mut directories);
    }
    if let Some(system_root) = std::env::var_os("SystemRoot") {
        let system32 = PathBuf::from(system_root).join("System32");
        if msvc_runtime_directory_is_candidate(&system32) {
            directories.push(system32);
        }
    }
    directories.sort_by(|left, right| right.cmp(left));
    directories.dedup();
    directories
}

#[cfg(windows)]
pub(super) fn locate_msvc_crt_directory() -> Option<PathBuf> {
    locate_msvc_runtime_directories()
        .into_iter()
        .find(|directory| msvc_crt_has_required_files(directory))
}

/// MSVC's import libraries are needed to build, but its CRT DLLs are not
/// copied beside a normal CMake target. Include the redistributable beside
/// every Windows bundle so a fresh PC does not need the VC++ Redistributable
/// installer just to start llama-server.
#[cfg(windows)]
pub(super) fn copy_msvc_runtime_dependencies(
    destination: &Path,
    cancel: &Arc<AtomicBool>,
) -> Result<(), AppError> {
    copy_msvc_runtime_dependencies_from_sources(
        destination,
        cancel,
        &locate_msvc_runtime_directories(),
    )
}

#[cfg(windows)]
pub(super) fn copy_msvc_runtime_dependencies_from_sources(
    destination: &Path,
    cancel: &Arc<AtomicBool>,
    sources: &[PathBuf],
) -> Result<(), AppError> {
    // Do not silently strip an existing runtime's dependencies or export a
    // bundle contaminated by an earlier permissive copy. The source runtime
    // stays untouched; export's owned snapshot is discarded on error.
    for entry in fs::read_dir(destination).map_err(|error| AppError::from_io(&error))? {
        if cancel.load(Ordering::Acquire) {
            return Err(AppError::cancelled("runtime install cancelled"));
        }
        let entry = entry.map_err(|error| AppError::from_io(&error))?;
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if name.ends_with(".dll")
            && [
                "msvcp140",
                "vcruntime140",
                "vccorlib140",
                "vcomp140",
                "concrt140",
            ]
            .iter()
            .any(|prefix| name.starts_with(prefix))
            && !is_msvc_runtime_library_name(&name)
        {
            return Err(AppError::validation(format!("runtime contains a non-retail MSVC library ({name}); rebuild with the retail redistributable before exporting")));
        }
    }
    if sources.is_empty() && msvc_crt_has_required_files(destination) {
        return Ok(());
    }
    if sources.is_empty() {
        return Err(
            AppError::unavailable("could not locate the MSVC C/C++ runtime redistributable. Install the Visual Studio C++ workload with its redistributable component, then rebuild the PR runtime."),
        );
    }
    for source in sources {
        let entries = fs::read_dir(source).map_err(|error| AppError::from_io(&error))?;
        for entry in entries {
            if cancel.load(Ordering::Acquire) {
                return Err(AppError::cancelled("runtime install cancelled"));
            }
            let entry = entry.map_err(|error| AppError::from_io(&error))?;
            let path = entry.path();
            let metadata =
                fs::symlink_metadata(&path).map_err(|error| AppError::from_io(&error))?;
            let is_dll = path
                .extension()
                .is_some_and(|extension| extension.eq_ignore_ascii_case("dll"));
            if !metadata.is_file() || metadata.file_type().is_symlink() || !is_dll {
                continue;
            }
            if path_has_directory(source, "debug_nonredist")
                || !is_msvc_runtime_library_name(&entry.file_name().to_string_lossy())
            {
                continue;
            }
            let target = destination.join(entry.file_name());
            if target.exists() {
                continue;
            }
            fs::copy(&path, &target).map_err(|error| {
                AppError::new(
                    AppError::io_kind(&error),
                    format!(
                        "failed to package the MSVC runtime library {}: {error}",
                        path.display()
                    ),
                )
            })?;
        }
    }
    if !msvc_crt_has_required_files(destination) {
        return Err(AppError::unavailable("the MSVC redistributable directory contained no usable runtime DLLs; the PR was not activated."));
    }
    Ok(())
}

#[cfg(not(windows))]
pub(super) fn copy_msvc_runtime_dependencies(
    _destination: &Path,
    _cancel: &Arc<AtomicBool>,
) -> Result<(), AppError> {
    Ok(())
}

#[cfg(any(windows, test))]
pub(super) fn release_rocm_version_hint(file_name: &str) -> Option<String> {
    let rest = file_name.split("-rocm-").nth(1)?;
    let token = rest.split('-').next()?;
    (!token.is_empty()
        && token.starts_with(|ch: char| ch.is_ascii_digit())
        && token.chars().all(|ch| ch.is_ascii_digit() || ch == '.'))
    .then(|| token.to_string())
}

fn is_therock_libraries_dir_name(name: &str) -> bool {
    name == "_rocm_sdk_libraries"
        || name
            .strip_prefix("_rocm_sdk_libraries_")
            .is_some_and(|suffix| !suffix.is_empty())
}

pub(super) fn expand_rocm_sdk_root(root: &Path) -> Vec<PathBuf> {
    let mut expanded = Vec::new();
    let mut push_unique = |candidate: PathBuf| {
        if candidate.is_dir() && !expanded.contains(&candidate) {
            expanded.push(candidate);
        }
    };
    for container in [root.to_path_buf(), root.join("Lib").join("site-packages")] {
        push_unique(container.join("_rocm_sdk_devel"));
        push_unique(container.join("_rocm_sdk_libraries"));
        if let Ok(entries) = fs::read_dir(&container) {
            let mut suffixed = entries
                .flatten()
                .filter_map(|entry| {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    let path = entry.path();
                    (is_therock_libraries_dir_name(&name) && path.is_dir()).then_some(path)
                })
                .collect::<Vec<_>>();
            suffixed.sort();
            for candidate in suffixed {
                push_unique(candidate);
            }
        }
        push_unique(container.join("_rocm_sdk_core"));
    }
    if expanded.is_empty() && root.is_dir() {
        expanded.push(root.to_path_buf());
    }
    expanded
}

fn rocm_sdk_roots_from_rocm_sdk_cli() -> Vec<PathBuf> {
    let Ok(cli) = which::which("rocm-sdk") else {
        return Vec::new();
    };
    let cli = fs::canonicalize(&cli).unwrap_or(cli);
    #[cfg(windows)]
    let cli = strip_windows_verbatim_prefix(cli);
    let Some(env_root) = cli.parent().and_then(Path::parent) else {
        return Vec::new();
    };
    let mut site_packages = Vec::new();
    let win_site = env_root.join("Lib").join("site-packages");
    if win_site.is_dir() {
        site_packages.push(win_site);
    }
    for lib_dir in ["lib", "lib64"] {
        let Ok(entries) = fs::read_dir(env_root.join(lib_dir)) else {
            continue;
        };
        let mut py_dirs = entries
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                let path = entry.path().join("site-packages");
                (name.starts_with("python") && path.is_dir()).then_some(path)
            })
            .collect::<Vec<_>>();
        py_dirs.sort();
        site_packages.extend(py_dirs);
    }
    let mut roots = Vec::new();
    for dir in site_packages {
        for expanded in expand_rocm_sdk_root(&dir) {
            if expanded.is_dir() && !roots.contains(&expanded) {
                roots.push(expanded);
            }
        }
    }
    roots
}

fn push_rocm_root(roots: &mut Vec<PathBuf>, candidate: PathBuf) {
    for expanded in expand_rocm_sdk_root(&candidate) {
        if expanded.is_dir() && !roots.contains(&expanded) {
            roots.push(expanded);
        }
    }
}

fn backend_sdk_roots(backend: &str) -> Vec<PathBuf> {
    let variables: &[&str] = match backend {
        "cuda" => &["CUDA_PATH", "CUDA_HOME", "CUDA_TOOLKIT_ROOT_DIR"],
        "rocm" => &["HIP_PATH", "ROCM_PATH"],
        _ => &[],
    };
    let mut roots = Vec::new();
    for variable in variables {
        if let Some(root) = std::env::var_os(variable).map(PathBuf::from) {
            if root.is_dir() {
                if backend == "rocm" {
                    push_rocm_root(&mut roots, root);
                } else if !roots.contains(&root) {
                    roots.push(root);
                }
            }
        }
    }
    let compiler_root = match backend {
        "cuda" => sdk_root_from_tool("nvcc"),
        "rocm" => sdk_root_from_tool("hipcc"),
        _ => None,
    };
    if let Some(root) = compiler_root.filter(|root| root.is_dir()) {
        if backend == "rocm" {
            push_rocm_root(&mut roots, root);
        } else if !roots.contains(&root) {
            roots.push(root);
        }
    }
    if backend == "rocm" {
        for root in rocm_sdk_roots_from_rocm_sdk_cli() {
            if root.is_dir() && !roots.contains(&root) {
                roots.push(root);
            }
        }
    }
    #[cfg(windows)]
    if backend == "rocm" {
        for root in windows_rocm_sdk_candidates() {
            if root.is_dir() {
                push_rocm_root(&mut roots, root);
            }
        }
    }
    roots
}

pub(super) fn is_backend_runtime_library(backend: &str, file_name: &str) -> bool {
    let name = file_name.to_ascii_lowercase();
    let dynamic = name.ends_with(".dll")
        || name.contains(".so.")
        || name.ends_with(".so")
        || name.ends_with(".dylib");
    if !dynamic {
        return false;
    }
    // The Linux SDK's HIP/BLAS libraries also depend on relocated compiler
    // libraries and its private, namespaced system dependencies. Host driver
    // libraries (libcuda/libamdvlk/libdrm_amdgpu) are deliberately excluded.
    if cfg!(target_os = "linux")
        && backend == "rocm"
        && [
            "libroctx64.so",
            "librocroller.so",
            "librocm_sysdeps_",
            "libclang-cpp.so",
            "libllvm.so",
        ]
        .iter()
        .any(|prefix| name.starts_with(prefix))
    {
        return true;
    }
    let prefixes: &[&str] = match backend {
        "cuda" => &[
            "cudart",
            "libcudart",
            "cublas",
            "libcublas",
            "nvrtc",
            "libnvrtc",
            "nvjitlink",
            "libnvjitlink",
            "nvfatbin",
            "libnvfatbin",
            "nvblas",
            "libnvblas",
        ],
        "rocm" => &[
            "amdhip64",
            "libamdhip64",
            "hiprtc",
            "libhiprtc",
            "hipblas",
            "libhipblas",
            "hipblaslt",
            "libhipblaslt",
            "rocblas",
            "librocblas",
            "rocsolver",
            "librocsolver",
            "hsa-runtime64",
            "libhsa-runtime64",
            "amd_comgr",
            "libamd_comgr",
            "rocprofiler-register",
            "librocprofiler-register",
            "rocm_kpack",
            "librocm_kpack",
            "tensilelite-host",
            "libtensilelite-host",
            "origami",
            "liborigami",
        ],
        _ => &[],
    };
    prefixes.iter().any(|prefix| name.starts_with(prefix))
}

pub(super) fn directory_has_files(directory: &Path) -> bool {
    fs::read_dir(directory)
        .map(|entries| {
            entries.flatten().any(|entry| {
                fs::symlink_metadata(entry.path())
                    .map(|metadata| metadata.is_file())
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false)
}

pub(super) fn has_gpu_architecture_directories(directory: &Path) -> bool {
    gpu_architecture_directories(directory).next().is_some()
}

fn gpu_architecture_directories(directory: &Path) -> impl Iterator<Item = PathBuf> {
    fs::read_dir(directory)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let name = name.to_str()?;
            let architecture = name.strip_prefix("gfx")?;
            (!architecture.is_empty()
                && architecture.chars().all(|c| c.is_ascii_alphanumeric())
                && entry.file_type().ok()?.is_dir())
            .then(|| entry.path())
        })
}

fn blas_library_has_data(directory: &Path) -> bool {
    directory_has_files(directory)
        || gpu_architecture_directories(directory).any(|path| directory_has_files(&path))
}

fn directory_has_named_runtime_library(destination: &Path, prefix: &str) -> bool {
    fs::read_dir(destination)
        .map(|entries| {
            entries.flatten().any(|entry| {
                let Ok(metadata) = fs::symlink_metadata(entry.path()) else {
                    return false;
                };
                if !metadata.is_file() || metadata.file_type().is_symlink() {
                    return false;
                }
                let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
                let name = name.strip_prefix("lib").unwrap_or(&name);
                name.starts_with(prefix)
            })
        })
        .unwrap_or(false)
}

pub(super) fn rocm_runtime_dependencies_complete(destination: &Path) -> bool {
    if !directory_has_named_runtime_library(destination, "amdhip64")
        || (!directory_has_named_runtime_library(destination, "hipblas")
            && !directory_has_named_runtime_library(destination, "rocblas"))
    {
        return false;
    }
    let rocblas_ok = !directory_has_named_runtime_library(destination, "rocblas")
        || blas_library_has_data(&destination.join("rocblas").join("library"));
    let hipblaslt_ok = !directory_has_named_runtime_library(destination, "hipblaslt")
        || blas_library_has_data(&destination.join("hipblaslt").join("library"));
    rocblas_ok && hipblaslt_ok && rocm_shared_library_dependencies(destination).is_ok()
}

/// Check only redistributable ROCm dependencies, not libraries supplied by the
/// operating system or GPU driver. Actual ELF dependency names avoid requiring
/// newer SDK libraries in older bundles that never used them.
#[cfg(target_os = "linux")]
fn rocm_shared_library_dependencies(destination: &Path) -> Result<(), AppError> {
    let directories = ["", "rocm_sysdeps/lib", "llvm/lib"];
    let mut libraries = HashMap::new();
    for relative in directories {
        let Ok(entries) = fs::read_dir(join_relative(destination, relative)) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if entry.file_type().is_ok_and(|kind| kind.is_file())
                && (is_backend_runtime_library("rocm", &name) || name == "libggml-hip.so")
            {
                libraries.insert(entry.file_name(), entry.path());
            }
        }
    }
    for path in libraries.values() {
        let needed = elf::needed_libraries(path).map_err(|error| {
            AppError::validation(format!("could not inspect {}: {error}", path.display()))
        })?;
        for name in needed {
            if is_backend_runtime_library("rocm", &name)
                && !libraries.contains_key(OsStr::new(&name))
            {
                return Err(AppError::unavailable(format!(
                    "{} requires missing packaged library {name}",
                    path.file_name().unwrap_or_default().to_string_lossy()
                )));
            }
        }
    }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn rocm_shared_library_dependencies(_destination: &Path) -> Result<(), AppError> {
    Ok(())
}

pub(super) fn backend_runtime_dependencies_complete(backend: &str, destination: &Path) -> bool {
    match backend {
        "rocm" => rocm_runtime_dependencies_complete(destination),
        "cuda" => {
            directory_has_named_runtime_library(destination, "cudart")
                && directory_has_named_runtime_library(destination, "cublas")
        }
        _ => true,
    }
}

fn count_files_recursive(directory: &Path) -> usize {
    let Ok(entries) = fs::read_dir(directory) else {
        return 0;
    };
    entries.flatten().fold(0, |count, entry| {
        let path = entry.path();
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            return count;
        };
        if metadata.is_dir() {
            count.saturating_add(count_files_recursive(&path))
        } else if metadata.is_file() {
            count.saturating_add(1)
        } else {
            count
        }
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum DependencyPackagingContext {
    Release,
    PullRequest,
    Repair,
    Bundle,
}

impl DependencyPackagingContext {
    fn failure_suffix(self) -> &'static str {
        match self {
            Self::Release => "the runtime was not activated.",
            Self::PullRequest => "the PR was not activated.",
            Self::Repair => "the runtime dependencies were not updated.",
            Self::Bundle => "the bundle was not exported.",
        }
    }
}

#[cfg(any(windows, test))]
fn version_sort_key(name: &str) -> Vec<u64> {
    name.split(|ch: char| !ch.is_ascii_digit())
        .filter(|part| !part.is_empty())
        .filter_map(|part| part.parse::<u64>().ok())
        .collect()
}

#[cfg(any(windows, test))]
pub(super) fn rocm_sdk_candidates_in_bases(bases: &[PathBuf]) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    for base in bases {
        if base.join("bin").is_dir() || base.join("lib").is_dir() {
            if !candidates.contains(base) {
                candidates.push(base.clone());
            }
            continue;
        }
        let Ok(entries) = fs::read_dir(base) else {
            continue;
        };
        let mut subdirs = entries
            .flatten()
            .filter_map(|entry| {
                let path = entry.path();
                let metadata = fs::symlink_metadata(&path).ok()?;
                (metadata.is_dir() && !metadata.file_type().is_symlink()).then(|| {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    (name, path)
                })
            })
            .collect::<Vec<_>>();
        subdirs.sort_by(|left, right| {
            version_sort_key(&right.0)
                .cmp(&version_sort_key(&left.0))
                .then_with(|| right.0.cmp(&left.0))
        });
        for (_, path) in subdirs {
            if !candidates.contains(&path) {
                candidates.push(path);
            }
        }
    }
    candidates
}

#[cfg(windows)]
fn windows_rocm_sdk_candidates() -> Vec<PathBuf> {
    let mut bases = Vec::new();
    for variable in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
        if let Some(root) = std::env::var_os(variable).map(PathBuf::from) {
            let candidate = root.join("AMD").join("ROCm");
            if candidate.is_dir() && !bases.contains(&candidate) {
                bases.push(candidate);
            }
        }
    }
    if let Some(drive) = std::env::var_os("SystemDrive").map(PathBuf::from) {
        let mut drive_str = drive.as_os_str().to_os_string();
        if !drive_str.to_string_lossy().ends_with(['\\', '/']) {
            drive_str.push("\\");
        }
        let candidate = PathBuf::from(drive_str).join("ROCm");
        if candidate.is_dir() && !bases.contains(&candidate) {
            bases.push(candidate);
        }
    }
    rocm_sdk_candidates_in_bases(&bases)
}

fn sibling_therock_core(root: &Path) -> Option<PathBuf> {
    let name = root.file_name()?.to_str()?;
    if !is_therock_libraries_dir_name(name) {
        return None;
    }
    let candidate = root.parent()?.join("_rocm_sdk_core");
    candidate.is_dir().then_some(candidate)
}

fn rocm_sdk_search_roots(root: &Path) -> Vec<PathBuf> {
    let mut search_roots = Vec::new();
    if let Some(core) = sibling_therock_core(root) {
        search_roots.push(core);
    }
    search_roots.push(root.to_path_buf());
    search_roots
}

fn rocm_roots_have_library(
    search_roots: &[PathBuf],
    destination: Option<&Path>,
    prefix: &str,
) -> bool {
    const LIB_DIRS: [&str; 4] = ["bin", "lib", "lib64", "lib/x64"];
    destination.is_some_and(|dir| directory_has_named_runtime_library(dir, prefix))
        || search_roots.iter().any(|candidate| {
            LIB_DIRS.iter().any(|rel| {
                directory_has_named_runtime_library(&join_relative(candidate, rel), prefix)
            })
        })
}

fn rocm_roots_have_blas_data(
    search_roots: &[PathBuf],
    destination: Option<&Path>,
    dest_subpath: &str,
    sdk_rels: &[&str],
) -> bool {
    destination.is_some_and(|dir| blas_library_has_data(&join_relative(dir, dest_subpath)))
        || search_roots.iter().any(|candidate| {
            sdk_rels
                .iter()
                .any(|rel| blas_library_has_data(&join_relative(candidate, rel)))
        })
}

fn rocm_sdk_root_can_complete(root: &Path, destination: &Path) -> bool {
    let search_roots = rocm_sdk_search_roots(root);
    let has_hip = rocm_roots_have_library(&search_roots, Some(destination), "amdhip64");
    let has_hipblas = rocm_roots_have_library(&search_roots, Some(destination), "hipblas");
    let has_rocblas = rocm_roots_have_library(&search_roots, Some(destination), "rocblas");
    let has_hipblaslt = rocm_roots_have_library(&search_roots, Some(destination), "hipblaslt");
    let rocblas_data_ok = !has_rocblas
        || rocm_roots_have_blas_data(
            &search_roots,
            Some(destination),
            "rocblas/library",
            &["bin/rocblas/library", "lib/rocblas/library"],
        );
    let hipblaslt_data_ok = !has_hipblaslt
        || rocm_roots_have_blas_data(
            &search_roots,
            Some(destination),
            "hipblaslt/library",
            &["bin/hipblaslt/library", "lib/hipblaslt/library"],
        );
    has_hip && (has_hipblas || has_rocblas) && rocblas_data_ok && hipblaslt_data_ok
}

pub(super) fn rocm_sdk_root_can_complete_release(root: &Path) -> bool {
    let search_roots = rocm_sdk_search_roots(root);
    let has_hipblas = rocm_roots_have_library(&search_roots, None, "hipblas");
    let has_rocblas = rocm_roots_have_library(&search_roots, None, "rocblas");
    let has_hipblaslt = rocm_roots_have_library(&search_roots, None, "hipblaslt");
    let rocblas_data_ok = !has_rocblas
        || rocm_roots_have_blas_data(
            &search_roots,
            None,
            "rocblas/library",
            &["bin/rocblas/library", "lib/rocblas/library"],
        );
    let hipblaslt_data_ok = !has_hipblaslt
        || rocm_roots_have_blas_data(
            &search_roots,
            None,
            "hipblaslt/library",
            &["bin/hipblaslt/library", "lib/hipblaslt/library"],
        );
    (has_hipblas || has_rocblas) && rocblas_data_ok && hipblaslt_data_ok
}

pub(super) fn rocm_release_sdk_available_in_roots(roots: &[PathBuf]) -> bool {
    roots
        .iter()
        .any(|root| rocm_sdk_root_can_complete_release(root))
}

pub(super) fn rocm_release_missing_sdk_error(rocm_version: Option<&str>) -> AppError {
    let sdk_label = match rocm_version {
        Some(version) => format!("the matching AMD ROCm {version} / HIP SDK"),
        None => "the AMD ROCm/HIP SDK".to_string(),
    };
    let code = if cfg!(windows) {
        "windows_rocm_sdk_missing"
    } else {
        "rocm_sdk_missing"
    };
    AppError::unavailable(format!(
        "could not package the rocm runtime libraries from the installed SDK. Upstream Windows ROCm release archives omit redistributable HIP/BLAS libraries; install {sdk_label} (or set HIP_PATH/ROCM_PATH) and retry, or install the Vulkan backend instead; {}",
        DependencyPackagingContext::Release.failure_suffix()
    ))
    .with_code(code)
}

fn rocm_sdk_mismatch_error(context: DependencyPackagingContext) -> AppError {
    let message = if context == DependencyPackagingContext::Release {
        format!(
            "the installed ROCm libraries do not match the configured SDK. Install the matching AMD ROCm SDK version (or set HIP_PATH/ROCM_PATH to it), or install the Vulkan backend instead; {}",
            context.failure_suffix()
        )
    } else {
        "the installed ROCm libraries do not match the configured SDK. Import a complete runtime bundle built with that SDK instead of mixing vendor libraries.".to_string()
    };
    AppError::validation(message).with_code("rocm_sdk_mismatch")
}

#[cfg(any(windows, test))]
pub(super) fn check_windows_rocm_release_sdk_in_roots(
    roots: &[PathBuf],
    rocm_version: Option<&str>,
) -> Result<(), AppError> {
    if rocm_release_sdk_available_in_roots(roots) {
        Ok(())
    } else {
        Err(rocm_release_missing_sdk_error(rocm_version))
    }
}

#[cfg(windows)]
pub(super) fn check_windows_rocm_release_sdk_ready(
    rocm_version: Option<&str>,
) -> Result<(), AppError> {
    check_windows_rocm_release_sdk_in_roots(&backend_sdk_roots("rocm"), rocm_version)
}

pub(super) fn annotate_backend_prerequisites_with(
    verdicts: &mut [crate::backends::BackendSuitability],
    is_windows: bool,
    has_rocm_sdk: bool,
) {
    if !is_windows || has_rocm_sdk {
        return;
    }
    for verdict in verdicts {
        if verdict.backend == "rocm" && verdict.fit != crate::backends::BackendFit::Unsupported {
            verdict.prerequisite = Some("windowsRocmSdk".to_string());
        }
    }
}

pub fn annotate_backend_prerequisites(verdicts: &mut [crate::backends::BackendSuitability]) {
    if !cfg!(windows) {
        return;
    }
    let needs_rocm_check = verdicts.iter().any(|verdict| {
        verdict.backend == "rocm" && verdict.fit != crate::backends::BackendFit::Unsupported
    });
    if !needs_rocm_check {
        return;
    }
    let has_rocm_sdk = rocm_release_sdk_available_in_roots(&backend_sdk_roots("rocm"));
    annotate_backend_prerequisites_with(verdicts, true, has_rocm_sdk);
}

/// Copy redistributable vendor runtime libraries beside the runtime binaries. The
/// build output's backend plugin is not enough: CUDA/HIP shared libraries are
/// supplied by their SDK and are otherwise found only on the build machine.
/// The host GPU driver is intentionally excluded because it is supplied by
/// the operating system and cannot safely be redistributed.
pub(super) fn copy_backend_runtime_dependencies_with_context(
    backend: &str,
    destination: &Path,
    cancel: &Arc<AtomicBool>,
    context: DependencyPackagingContext,
) -> Result<(), AppError> {
    if !matches!(backend, "cuda" | "rocm")
        || backend_runtime_dependencies_complete(backend, destination)
    {
        return Ok(());
    }
    copy_backend_runtime_dependencies_from_roots_with_context(
        backend,
        destination,
        cancel,
        &backend_sdk_roots(backend),
        context,
    )
}

#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn copy_backend_runtime_dependencies_from_roots(
    backend: &str,
    destination: &Path,
    cancel: &Arc<AtomicBool>,
    roots: &[PathBuf],
) -> Result<(), AppError> {
    copy_backend_runtime_dependencies_from_roots_with_context(
        backend,
        destination,
        cancel,
        roots,
        DependencyPackagingContext::PullRequest,
    )
}

pub(super) fn copy_backend_runtime_dependencies_from_roots_with_context(
    backend: &str,
    destination: &Path,
    cancel: &Arc<AtomicBool>,
    roots: &[PathBuf],
    context: DependencyPackagingContext,
) -> Result<(), AppError> {
    if !matches!(backend, "cuda" | "rocm") {
        return Ok(());
    }
    // Exporting an already-portable runtime on a PC that no longer has the
    // original SDK should still work. Source builds take the other path below
    // because their destination does not yet contain the required libraries.
    if backend_runtime_dependencies_complete(backend, destination) {
        return Ok(());
    }
    let mut found = 0_usize;
    let mut found_data = 0_usize;
    for root in roots {
        if cfg!(windows) && backend == "rocm" && !rocm_sdk_root_can_complete(root, destination) {
            continue;
        }
        let search_roots = if backend == "rocm" {
            rocm_sdk_search_roots(root)
        } else {
            vec![root.to_path_buf()]
        };
        let mut library_directories =
            vec![("bin", ""), ("lib", ""), ("lib64", ""), ("lib/x64", "")];
        if cfg!(target_os = "linux") && backend == "rocm" {
            library_directories.extend([
                ("lib/rocm_sysdeps/lib", "rocm_sysdeps/lib"),
                ("lib64/rocm_sysdeps/lib", "rocm_sysdeps/lib"),
                ("lib/llvm/lib", "llvm/lib"),
                ("lib64/llvm/lib", "llvm/lib"),
            ]);
        }
        for search_root in &search_roots {
            let sdk_root =
                fs::canonicalize(search_root).map_err(|error| AppError::from_io(&error))?;
            for (relative, target_relative) in &library_directories {
                let directory = join_relative(search_root, relative);
                let Ok(entries) = fs::read_dir(&directory) else {
                    continue;
                };
                for entry in entries.flatten() {
                    if cancel.load(Ordering::Acquire) {
                        return Err(AppError::cancelled("runtime install cancelled"));
                    }
                    let path = entry.path();
                    let Ok(metadata) = fs::metadata(&path) else {
                        continue;
                    };
                    if !metadata.is_file()
                        || !is_backend_runtime_library(
                            backend,
                            &entry.file_name().to_string_lossy(),
                        )
                    {
                        continue;
                    }
                    let resolved =
                        fs::canonicalize(&path).map_err(|error| AppError::from_io(&error))?;
                    if !resolved.starts_with(&sdk_root) {
                        return Err(AppError::validation(
                            "runtime SDK library link escapes the configured SDK",
                        ));
                    }
                    found += 1;
                    let target_directory = join_relative(destination, target_relative);
                    let target = target_directory.join(entry.file_name());
                    if target.exists() {
                        if backend == "rocm" && sha256_file(&target)? != sha256_file(&path)? {
                            return Err(rocm_sdk_mismatch_error(context));
                        }
                        continue;
                    }
                    fs::create_dir_all(&target_directory)
                        .map_err(|error| AppError::from_io(&error))?;
                    fs::copy(&path, &target).map_err(|error| {
                        AppError::new(
                            AppError::io_kind(&error),
                            format!(
                                "failed to package the {backend} runtime library {}: {error}",
                                path.display()
                            ),
                        )
                    })?;
                    #[cfg(unix)]
                    fs::set_permissions(&target, metadata.permissions())
                        .map_err(|error| AppError::from_io(&error))?;
                }
            }
        }
        if backend == "rocm" {
            for search_root in &search_roots {
                let data_trees: &[(&str, &str)] = if search_root == root {
                    &[
                        ("bin/rocblas", "rocblas"),
                        ("lib/rocblas", "rocblas"),
                        ("bin/hipblaslt", "hipblaslt"),
                        ("lib/hipblaslt", "hipblaslt"),
                        (".kpack", ".kpack"),
                        ("share/therock", "share/therock"),
                        ("share/doc", "share/doc"),
                    ]
                } else {
                    &[
                        ("share/therock", "share/therock"),
                        ("share/doc", "share/doc"),
                    ]
                };
                for (relative, target_name) in data_trees {
                    let source = join_relative(search_root, relative);
                    if !source.is_dir() {
                        continue;
                    }
                    let target = join_relative(destination, target_name);
                    copy_runtime_tree(&source, &target, cancel)?;
                    found_data = found_data.saturating_add(count_files_recursive(&target));
                }
            }
        }
        // Do not overwrite one complete SDK's kernel data with another SDK's
        // files merely because both SDK roots are configured on the host.
        if backend_runtime_dependencies_complete(backend, destination) {
            break;
        }
    }
    let suffix = context.failure_suffix();
    if found == 0
        && !(backend == "rocm" && found_data > 0 && rocm_runtime_dependencies_complete(destination))
    {
        if context == DependencyPackagingContext::Release && backend == "rocm" {
            return Err(rocm_release_missing_sdk_error(None));
        }
        return Err(AppError::unavailable(format!("could not package the {backend} runtime libraries from the installed SDK. Keep the SDK root configured (HIP_PATH/ROCM_PATH for ROCm, CUDA_PATH/CUDA_HOME for CUDA) and retry; {suffix}")));
    }
    if backend == "rocm" && !rocm_runtime_dependencies_complete(destination) {
        rocm_shared_library_dependencies(destination)?;
        return Err(AppError::unavailable(format!("could not package the ROCm rocblas/hipblaslt library data needed at runtime. The HIP SDK's bin/rocblas and bin/hipblaslt directories must be available; {suffix}")).with_code("rocm_sdk_data_missing"));
    }
    if backend == "rocm" && found_data == 0 {
        return Err(AppError::unavailable(format!(
            "the ROCm SDK exposed runtime DLLs but no rocblas/hipblaslt kernel data; {suffix}"
        ))
        .with_code("rocm_sdk_data_missing"));
    }
    if found > 0 || found_data > 0 {
        invalidate_probe_cache_for_dir(destination);
    }
    Ok(())
}
