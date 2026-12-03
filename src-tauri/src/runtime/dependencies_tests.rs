use super::*;

#[test]
fn msvc_runtime_names_reject_debug_clr_and_prefix_lookalikes() {
    for name in [
        "msvcp140.dll",
        "MSVCP140_1.DLL",
        "msvcp140_2.dll",
        "msvcp140_atomic_wait.dll",
        "msvcp140_codecvt_ids.dll",
        "vcruntime140.dll",
        "vcruntime140_1.dll",
        "vcruntime140_threads.dll",
        "vccorlib140.dll",
        "concrt140.dll",
        "vcomp140.dll",
    ] {
        assert!(is_msvc_runtime_library_name(name), "retail DLL: {name}");
    }
    for name in [
        "msvcp140d.dll",
        "msvcp140_1d.dll",
        "msvcp140d_atomic_wait.dll",
        "vcruntime140d.dll",
        "vcruntime140_1d.dll",
        "vcruntime140_threadsd.dll",
        "concrt140d.dll",
        "vcomp140d.dll",
        "vccorlib140d.dll",
        "msvcp140_clr0400.dll",
        "vcruntime140_clr0400.dll",
        "msvcp140_fake.dll",
        "msvcp140.dll.exe",
        "kernel32.dll",
    ] {
        assert!(
            !is_msvc_runtime_library_name(name),
            "non-retail DLL: {name}"
        );
    }
}

#[cfg(windows)]
#[test]
fn msvc_runtime_copy_uses_retail_files_without_capturing_developer_utilities() {
    let root = test_directory("msvc-retail-copy");
    let system = root.join("System32");
    let debug = root.join("debug_nonredist").join("x64");
    let destination = root.join("destination");
    for directory in [&system, &debug, &destination] {
        fs::create_dir_all(directory).unwrap();
    }
    for name in [
        "msvcp140.dll",
        "vcruntime140.dll",
        "vccorlib140.dll",
        "vcomp140.dll",
    ] {
        fs::write(system.join(name), b"synthetic retail DLL").unwrap();
        fs::write(debug.join(name), b"synthetic developer utility").unwrap();
    }
    for name in ["msvcp140d.dll", "vcruntime140_clr0400.dll", "kernel32.dll"] {
        fs::write(system.join(name), b"synthetic non-runtime file").unwrap();
    }
    let cancel = Arc::new(AtomicBool::new(false));
    copy_msvc_runtime_dependencies_from_sources(&destination, &cancel, &[debug, system.clone()])
        .unwrap();
    assert_eq!(fs::read_dir(&destination).unwrap().count(), 4);
    assert_eq!(
        fs::read(destination.join("msvcp140.dll")).unwrap(),
        b"synthetic retail DLL"
    );
    assert!(system.join("msvcp140d.dll").is_file());
    assert!(!destination.join("msvcp140d.dll").exists());
    fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[test]
fn msvc_runtime_export_refuses_existing_non_retail_files_without_removing_them() {
    let root = test_directory("msvc-non-retail-input");
    fs::create_dir_all(&root).unwrap();
    let file = root.join("vcruntime140d.dll");
    fs::write(&file, b"synthetic original dependency").unwrap();
    let cancel = Arc::new(AtomicBool::new(false));
    let error = copy_msvc_runtime_dependencies_from_sources(&root, &cancel, &[]).unwrap_err();
    assert_eq!(error.kind, crate::error::ErrorKind::Validation);
    assert!(error.message.contains("non-retail MSVC library"), "{error}");
    assert_eq!(fs::read(&file).unwrap(), b"synthetic original dependency");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn vendor_runtime_packaging_matches_sdk_libraries_but_not_host_drivers() {
    for name in ["cudart64_12.dll", "libcublas.so.12.4", "libnvJitLink.so.12"] {
        assert!(is_backend_runtime_library("cuda", name), "{name}");
    }
    for name in [
        "amdhip64.dll",
        "librocblas.so.4",
        "hipblaslt.dll",
        "libhsa-runtime64.so.1",
        "rocm_kpack.dll",
        "librocm_kpack.so.1",
        "libtensilelite-host.dll",
        "origami.dll",
    ] {
        assert!(is_backend_runtime_library("rocm", name), "{name}");
    }
    for name in [
        "nvcuda.dll",
        "libcuda.so.1",
        "libamdvlk64.so",
        "libdrm_amdgpu.so.1",
    ] {
        assert!(!is_backend_runtime_library("cuda", name), "{name}");
        assert!(!is_backend_runtime_library("rocm", name), "{name}");
    }
}

#[cfg(target_os = "linux")]
#[test]
fn linux_rocm_bundle_preserves_elf_dependencies_and_repairs_incomplete_bundles() {
    let root = test_directory("linux-rocm-elf-dependencies");
    let sdk = root.join("sdk");
    let bundle = root.join("bundle");
    fs::create_dir_all(sdk.join("lib/rocblas/library")).unwrap();
    fs::create_dir_all(sdk.join("lib/hipblaslt/library")).unwrap();
    fs::create_dir_all(sdk.join("lib/rocm_sysdeps/lib")).unwrap();
    fs::create_dir_all(sdk.join("lib/llvm/lib")).unwrap();
    fs::create_dir_all(&bundle).unwrap();
    for (name, needed) in [
        (
            "libamdhip64.so.7",
            vec!["libamd_comgr.so.3", "libhsa-runtime64.so.1"],
        ),
        (
            "libamd_comgr.so.3",
            vec!["libclang-cpp.so.23", "libLLVM.so.23"],
        ),
        (
            "libhsa-runtime64.so.1",
            vec!["librocm_sysdeps_drm_amdgpu.so.1"],
        ),
        ("libhipblas.so.3", vec!["librocblas.so.5"]),
        (
            "librocblas.so.5",
            vec!["libhipblaslt.so.1", "libroctx64.so.4"],
        ),
        ("libhipblaslt.so.1", vec!["librocroller.so.1"]),
        ("libroctx64.so.4", vec!["libc.so.6"]),
        ("librocroller.so.1", vec!["librocm_sysdeps_z.so.1"]),
        ("rocm_sysdeps/lib/librocm_sysdeps_z.so.1", vec!["libc.so.6"]),
        (
            "rocm_sysdeps/lib/librocm_sysdeps_drm_amdgpu.so.1",
            vec!["libc.so.6"],
        ),
        ("llvm/lib/libclang-cpp.so.23", vec!["libLLVM.so.23"]),
        ("llvm/lib/libLLVM.so.23", vec!["librocm_sysdeps_z.so.1"]),
    ] {
        fs::write(sdk.join("lib").join(name), elf::fixture(&needed)).unwrap();
    }
    for name in ["rocblas", "hipblaslt"] {
        fs::write(
            sdk.join("lib").join(name).join("library/kernels.dat"),
            b"kernels",
        )
        .unwrap();
    }
    for name in ["libcuda.so.1", "libamdvlk64.so", "libdrm_amdgpu.so.1"] {
        fs::write(sdk.join("lib").join(name), b"host driver").unwrap();
    }
    fs::write(
        sdk.join("lib/llvm/lib/libLLVM.a"),
        b"static compiler archive",
    )
    .unwrap();
    fs::write(
        bundle.join("libggml-hip.so"),
        elf::fixture(&["libhipblas.so.3", "libamdhip64.so.7"]),
    )
    .unwrap();
    let cancel = Arc::new(AtomicBool::new(false));
    copy_backend_runtime_dependencies_from_roots(
        "rocm",
        &bundle,
        &cancel,
        std::slice::from_ref(&sdk),
    )
    .unwrap();
    assert!(rocm_runtime_dependencies_complete(&bundle));
    assert!(bundle
        .join("rocm_sysdeps/lib/librocm_sysdeps_z.so.1")
        .is_file());
    assert!(bundle.join("llvm/lib/libLLVM.so.23").is_file());
    for name in [
        "libcuda.so.1",
        "libamdvlk64.so",
        "libdrm_amdgpu.so.1",
        "llvm/lib/libLLVM.a",
    ] {
        assert!(!bundle.join(name).exists(), "{name}");
    }
    // Complete bundles need no SDK, including when another SDK is selected.
    copy_backend_runtime_dependencies_from_roots("rocm", &bundle, &cancel, &[]).unwrap();
    let other_sdk = root.join("other-sdk");
    fs::create_dir_all(other_sdk.join("lib")).unwrap();
    fs::write(other_sdk.join("lib/libamdhip64.so.7"), b"incompatible HIP").unwrap();
    copy_backend_runtime_dependencies_from_roots("rocm", &bundle, &cancel, &[other_sdk]).unwrap();
    // HIP and BLAS alone must not hide a missing transitive SONAME.
    fs::remove_file(bundle.join("llvm/lib/libLLVM.so.23")).unwrap();
    assert!(!rocm_runtime_dependencies_complete(&bundle));
    copy_backend_runtime_dependencies_from_roots(
        "rocm",
        &bundle,
        &cancel,
        std::slice::from_ref(&sdk),
    )
    .unwrap();
    assert!(rocm_runtime_dependencies_complete(&bundle));
    // Existing nested libraries retain the same SDK mismatch protection.
    fs::remove_file(bundle.join("libroctx64.so.4")).unwrap();
    fs::write(
        bundle.join("llvm/lib/libLLVM.so.23"),
        b"different compiler runtime",
    )
    .unwrap();
    let error =
        copy_backend_runtime_dependencies_from_roots("rocm", &bundle, &cancel, &[sdk]).unwrap_err();
    assert_eq!(error.kind, crate::error::ErrorKind::Validation);
    assert!(
        error.message.contains("do not match the configured SDK"),
        "{error}"
    );
    assert_eq!(
        fs::read(bundle.join("llvm/lib/libLLVM.so.23")).unwrap(),
        b"different compiler runtime"
    );
    fs::remove_dir_all(root).unwrap();
}

#[cfg(target_os = "linux")]
#[test]
fn older_rocm_bundles_do_not_require_unused_modern_sdk_libraries() {
    let root = test_directory("older-rocm-dependencies");
    fs::create_dir_all(&root).unwrap();
    for name in ["libamdhip64.so.6", "libhipblas.so.2"] {
        fs::write(root.join(name), elf::fixture(&["libc.so.6"])).unwrap();
    }
    assert!(rocm_runtime_dependencies_complete(&root));
    copy_backend_runtime_dependencies_from_roots(
        "rocm",
        &root,
        &Arc::new(AtomicBool::new(false)),
        &[],
    )
    .unwrap();
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn rocm_bundle_keeps_architecture_data_and_transitive_libraries() {
    let root = test_directory("rocm-sdk-layout");
    let sdk = root.join("sdk");
    let other_sdk = root.join("other-sdk");
    let bundle = root.join("bundle");
    fs::create_dir_all(sdk.join("bin/hipblaslt/library/gfx1201")).unwrap();
    fs::create_dir_all(other_sdk.join("bin/hipblaslt/library/gfx1201")).unwrap();
    fs::create_dir_all(sdk.join(".kpack")).unwrap();
    fs::create_dir_all(sdk.join("share/doc/hip")).unwrap();
    fs::create_dir_all(sdk.join("share/therock")).unwrap();
    fs::create_dir_all(&bundle).unwrap();
    for name in [
        "amdhip64_7.dll",
        "amd_comgr.dll",
        "hipblas.dll",
        "libhipblaslt.dll",
        "libtensilelite-host.dll",
        "origami.dll",
        "rocm_kpack.dll",
    ] {
        fs::write(sdk.join("bin").join(name), name).unwrap();
        fs::write(other_sdk.join("bin").join(name), name).unwrap();
    }
    fs::write(
        sdk.join("bin/hipblaslt/library/gfx1201/TensileLibrary.dat"),
        b"kernel data",
    )
    .unwrap();
    fs::write(sdk.join(".kpack/blas_gfx1201.kpack"), b"packed kernels").unwrap();
    fs::write(sdk.join("share/doc/hip/LICENSE"), b"synthetic notice").unwrap();
    fs::write(sdk.join("share/therock/therock_manifest.json"), b"{}").unwrap();
    fs::write(
        other_sdk.join("bin/hipblaslt/library/gfx1201/TensileLibrary.dat"),
        b"different SDK",
    )
    .unwrap();
    let cancel = Arc::new(AtomicBool::new(false));
    copy_backend_runtime_dependencies_from_roots(
        "rocm",
        &bundle,
        &cancel,
        &[sdk.clone(), other_sdk],
    )
    .unwrap();
    assert!(rocm_runtime_dependencies_complete(&bundle));
    for name in [
        "rocm_kpack.dll",
        "libtensilelite-host.dll",
        "origami.dll",
        ".kpack/blas_gfx1201.kpack",
        "share/doc/hip/LICENSE",
        "share/therock/therock_manifest.json",
    ] {
        assert!(bundle.join(name).is_file(), "{name}");
    }
    assert_eq!(
        fs::read(bundle.join("hipblaslt/library/gfx1201/TensileLibrary.dat")).unwrap(),
        b"kernel data"
    );
    // A complete modern bundle remains portable without the original SDK.
    copy_backend_runtime_dependencies_from_roots("rocm", &bundle, &cancel, &[]).unwrap();
    fs::remove_file(bundle.join("hipblaslt/library/gfx1201/TensileLibrary.dat")).unwrap();
    assert!(!rocm_runtime_dependencies_complete(&bundle));
    fs::write(bundle.join("amdhip64_7.dll"), b"different HIP runtime").unwrap();
    let error =
        copy_backend_runtime_dependencies_from_roots("rocm", &bundle, &cancel, &[sdk]).unwrap_err();
    assert_eq!(error.kind, crate::error::ErrorKind::Validation);
    assert!(
        error.message.contains("do not match the configured SDK"),
        "{error}"
    );
    assert_eq!(
        fs::read(bundle.join("amdhip64_7.dll")).unwrap(),
        b"different HIP runtime"
    );
    assert!(!bundle
        .join("hipblaslt/library/gfx1201/TensileLibrary.dat")
        .exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn missing_vendor_sdk_keeps_unavailable_dependency_errors() {
    let root = test_directory("missing-vendor-sdk");
    fs::create_dir_all(&root).unwrap();
    let error = copy_backend_runtime_dependencies_from_roots(
        "cuda",
        &root,
        &Arc::new(AtomicBool::new(false)),
        &[],
    )
    .unwrap_err();
    assert_eq!(error.kind, crate::error::ErrorKind::Unavailable);
    assert!(error
        .message
        .contains("could not package the cuda runtime libraries"));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn rocm_sdk_candidates_sort_newest_version_first_and_keep_flat_root() {
    let root = test_directory("rocm-sdk-candidates");
    let base = root.join("AMD").join("ROCm");
    let flat = root.join("ROCm");
    for path in [
        base.join("6.2"),
        base.join("7.1"),
        base.join("6.4"),
        flat.join("bin"),
    ] {
        fs::create_dir_all(path).unwrap();
    }
    let candidates = rocm_sdk_candidates_in_bases(&[base.clone(), flat.clone()]);
    assert_eq!(
        candidates,
        vec![base.join("7.1"), base.join("6.4"), base.join("6.2"), flat]
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn windows_rocm_packaging_supports_split_bin_dlls_and_lib_kernel_data() {
    let root = test_directory("rocm-split-layout");
    let sdk = root.join("sdk");
    let bundle = root.join("bundle");
    fs::create_dir_all(sdk.join("bin")).unwrap();
    fs::create_dir_all(sdk.join("lib/rocblas/library")).unwrap();
    fs::create_dir_all(&bundle).unwrap();
    for name in ["amdhip64_6.dll", "hipblas.dll", "rocblas.dll"] {
        fs::write(sdk.join("bin").join(name), name).unwrap();
    }
    fs::write(sdk.join("lib/rocblas/library/kernels.dat"), b"kernels").unwrap();
    let cancel = Arc::new(AtomicBool::new(false));
    copy_backend_runtime_dependencies_from_roots_with_context(
        "rocm",
        &bundle,
        &cancel,
        &[sdk],
        DependencyPackagingContext::Release,
    )
    .unwrap();
    assert!(rocm_runtime_dependencies_complete(&bundle));
    assert!(bundle.join("rocblas/library/kernels.dat").is_file());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn release_rocm_missing_sdk_reports_release_guidance_not_pr_wording() {
    let root = test_directory("release-rocm-missing-sdk");
    fs::create_dir_all(&root).unwrap();
    let error = copy_backend_runtime_dependencies_from_roots_with_context(
        "rocm",
        &root,
        &Arc::new(AtomicBool::new(false)),
        &[],
        DependencyPackagingContext::Release,
    )
    .unwrap_err();
    assert_eq!(error.kind, crate::error::ErrorKind::Unavailable);
    assert!(
        error
            .message
            .contains("could not package the rocm runtime libraries"),
        "{error}"
    );
    assert!(
        error.message.contains("the runtime was not activated."),
        "{error}"
    );
    assert!(
        !error.message.contains("the PR was not activated."),
        "{error}"
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn release_rocm_version_hint_parses_upstream_asset_names() {
    assert_eq!(
        release_rocm_version_hint("llama-b12926-bin-win-rocm-10.0-x64.zip").as_deref(),
        Some("10.0")
    );
    assert_eq!(
        release_rocm_version_hint("llama-b12926-bin-ubuntu-rocm-6.3.3-x64.tar.gz").as_deref(),
        Some("6.3.3")
    );
    assert_eq!(
        release_rocm_version_hint("llama-b12926-bin-win-rocm-x64.zip"),
        None
    );
    assert_eq!(
        release_rocm_version_hint("llama-b12926-bin-win-vulkan-x64.zip"),
        None
    );
}

#[test]
fn expand_rocm_sdk_root_discovers_therock_wheel_layouts() {
    let root = test_directory("therock-expand");
    let direct = root.join("site-packages");
    let venv = root.join("venv");
    let venv_site = venv.join("Lib").join("site-packages");
    for base in [&direct, &venv_site] {
        for name in ["_rocm_sdk_devel", "_rocm_sdk_libraries", "_rocm_sdk_core"] {
            fs::create_dir_all(base.join(name)).unwrap();
        }
    }
    assert_eq!(
        expand_rocm_sdk_root(&direct),
        vec![
            direct.join("_rocm_sdk_devel"),
            direct.join("_rocm_sdk_libraries"),
            direct.join("_rocm_sdk_core"),
        ]
    );
    assert_eq!(
        expand_rocm_sdk_root(&venv),
        vec![
            venv_site.join("_rocm_sdk_devel"),
            venv_site.join("_rocm_sdk_libraries"),
            venv_site.join("_rocm_sdk_core"),
        ]
    );
    let classic = root.join("classic");
    fs::create_dir_all(classic.join("bin")).unwrap();
    assert_eq!(expand_rocm_sdk_root(&classic), vec![classic.clone()]);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn therock_libraries_and_sibling_core_complete_and_guard_release_staging() {
    let root = test_directory("therock-paired-release");
    let site = root.join("site-packages");
    let core = site.join("_rocm_sdk_core");
    let libs = site.join("_rocm_sdk_libraries");
    let bundle = root.join("bundle");
    let mismatched = root.join("mismatched");

    fs::create_dir_all(core.join("bin")).unwrap();
    fs::create_dir_all(core.join("share").join("therock")).unwrap();
    fs::create_dir_all(libs.join("bin").join("rocblas").join("library")).unwrap();
    fs::create_dir_all(libs.join("bin").join("hipblaslt").join("library")).unwrap();
    fs::create_dir_all(libs.join(".kpack")).unwrap();
    fs::create_dir_all(&bundle).unwrap();
    fs::create_dir_all(&mismatched).unwrap();

    for name in ["amdhip64_7.dll", "amd_comgr.dll", "rocm_kpack.dll"] {
        fs::write(core.join("bin").join(name), name).unwrap();
        fs::write(bundle.join(name), name).unwrap();
        fs::write(mismatched.join(name), format!("other-{name}")).unwrap();
    }
    fs::write(
        core.join("share")
            .join("therock")
            .join("therock_manifest.json"),
        b"{}",
    )
    .unwrap();
    for name in [
        "hipblas.dll",
        "rocblas.dll",
        "libhipblaslt.dll",
        "origami.dll",
    ] {
        fs::write(libs.join("bin").join(name), name).unwrap();
    }
    fs::write(
        libs.join("bin")
            .join("rocblas")
            .join("library")
            .join("kernels.dat"),
        b"rocblas-kernels",
    )
    .unwrap();
    fs::write(
        libs.join("bin")
            .join("hipblaslt")
            .join("library")
            .join("TensileLibrary.dat"),
        b"hipblaslt-kernels",
    )
    .unwrap();
    fs::write(libs.join(".kpack").join("blas_lib_gfx1151.kpack"), b"kpack").unwrap();

    let cancel = Arc::new(AtomicBool::new(false));
    copy_backend_runtime_dependencies_from_roots_with_context(
        "rocm",
        &bundle,
        &cancel,
        std::slice::from_ref(&libs),
        DependencyPackagingContext::Release,
    )
    .unwrap();
    assert!(rocm_runtime_dependencies_complete(&bundle));
    assert!(bundle.join("hipblas.dll").is_file());
    assert!(bundle.join("rocblas.dll").is_file());
    assert!(bundle.join("libhipblaslt.dll").is_file());
    assert!(bundle
        .join("rocblas")
        .join("library")
        .join("kernels.dat")
        .is_file());
    assert!(bundle
        .join("hipblaslt")
        .join("library")
        .join("TensileLibrary.dat")
        .is_file());
    assert!(bundle
        .join(".kpack")
        .join("blas_lib_gfx1151.kpack")
        .is_file());
    assert!(bundle
        .join("share")
        .join("therock")
        .join("therock_manifest.json")
        .is_file());

    // Mismatch on sibling _rocm_sdk_core DLL fails before copying BLAS data.
    let error = copy_backend_runtime_dependencies_from_roots_with_context(
        "rocm",
        &mismatched,
        &cancel,
        &[libs],
        DependencyPackagingContext::Release,
    )
    .unwrap_err();
    assert_eq!(error.kind, crate::error::ErrorKind::Validation);
    assert_eq!(error.code, Some("rocm_sdk_mismatch"));
    assert!(error.message.contains("do not match the configured SDK"));
    assert!(!mismatched.join("rocblas").exists());
    assert!(!mismatched.join("hipblas.dll").exists());

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn therock_suffixed_libraries_wheel_discovers_and_pairs_with_sibling_core() {
    let root = test_directory("therock-suffixed");
    let site = root.join("venv").join("Lib").join("site-packages");
    let core = site.join("_rocm_sdk_core");
    let libs = site.join("_rocm_sdk_libraries_gfx120X");
    let ignored = site.join("_rocm_sdk_libraries_");
    let bundle = root.join("bundle");

    fs::create_dir_all(core.join("bin")).unwrap();
    fs::create_dir_all(core.join("share").join("therock")).unwrap();
    fs::create_dir_all(libs.join("bin").join("rocblas").join("library")).unwrap();
    fs::create_dir_all(libs.join("bin").join("hipblaslt").join("library")).unwrap();
    fs::create_dir_all(&ignored).unwrap();
    fs::create_dir_all(&bundle).unwrap();

    fs::write(core.join("bin").join("amdhip64_7.dll"), b"hip").unwrap();
    fs::write(
        core.join("share")
            .join("therock")
            .join("therock_manifest.json"),
        b"{}",
    )
    .unwrap();
    for name in ["hipblas.dll", "rocblas.dll", "libhipblaslt.dll"] {
        fs::write(libs.join("bin").join(name), name).unwrap();
    }
    fs::write(
        libs.join("bin")
            .join("rocblas")
            .join("library")
            .join("kernels.dat"),
        b"rocblas-kernels",
    )
    .unwrap();
    fs::write(
        libs.join("bin")
            .join("hipblaslt")
            .join("library")
            .join("TensileLibrary.dat"),
        b"hipblaslt-kernels",
    )
    .unwrap();

    assert_eq!(
        expand_rocm_sdk_root(&root.join("venv")),
        vec![libs.clone(), core]
    );
    assert!(rocm_sdk_root_can_complete_release(&libs));

    let cancel = Arc::new(AtomicBool::new(false));
    copy_backend_runtime_dependencies_from_roots_with_context(
        "rocm",
        &bundle,
        &cancel,
        &[libs],
        DependencyPackagingContext::Release,
    )
    .unwrap();
    assert!(rocm_runtime_dependencies_complete(&bundle));
    assert!(bundle.join("amdhip64_7.dll").is_file());
    assert!(bundle.join("rocblas.dll").is_file());
    assert!(bundle
        .join("share")
        .join("therock")
        .join("therock_manifest.json")
        .is_file());

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn windows_rocm_release_preflight_requires_blas_and_kernel_data() {
    let root = test_directory("rocm-release-preflight");
    let core_only = root.join("_rocm_sdk_core");
    let libs_no_data = root.join("no-data").join("_rocm_sdk_libraries");
    let valid_libs = root.join("valid").join("_rocm_sdk_libraries");
    fs::create_dir_all(core_only.join("bin")).unwrap();
    fs::write(core_only.join("bin").join("amdhip64_7.dll"), b"hip").unwrap();
    fs::create_dir_all(libs_no_data.join("bin")).unwrap();
    fs::write(libs_no_data.join("bin").join("rocblas.dll"), b"rocblas").unwrap();
    fs::create_dir_all(valid_libs.join("bin").join("rocblas").join("library")).unwrap();
    fs::write(valid_libs.join("bin").join("rocblas.dll"), b"rocblas").unwrap();
    fs::write(
        valid_libs
            .join("bin")
            .join("rocblas")
            .join("library")
            .join("kernels.dat"),
        b"kernels",
    )
    .unwrap();

    let err = check_windows_rocm_release_sdk_in_roots(&[core_only, libs_no_data], Some("10.0"))
        .unwrap_err();
    assert_eq!(err.kind, crate::error::ErrorKind::Unavailable);
    assert_eq!(
        err.code,
        Some(if cfg!(windows) {
            "windows_rocm_sdk_missing"
        } else {
            "rocm_sdk_missing"
        })
    );
    assert!(err.message.contains("ROCm 10.0"));

    assert!(check_windows_rocm_release_sdk_in_roots(&[valid_libs], Some("10.0")).is_ok());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn annotate_backend_prerequisites_marks_windows_rocm_only_when_sdk_is_absent() {
    let make = |fit: crate::backends::BackendFit| {
        vec![
            crate::backends::BackendSuitability {
                backend: "rocm".into(),
                fit,
                reason: "vendorMatch".into(),
                device: Some("Radeon".into()),
                prerequisite: None,
            },
            crate::backends::BackendSuitability {
                backend: "vulkan".into(),
                fit: crate::backends::BackendFit::Recommended,
                reason: "portableGpu".into(),
                device: Some("Radeon".into()),
                prerequisite: None,
            },
        ]
    };

    let mut missing = make(crate::backends::BackendFit::Recommended);
    annotate_backend_prerequisites_with(&mut missing, true, false);
    assert_eq!(missing[0].prerequisite.as_deref(), Some("windowsRocmSdk"));
    assert_eq!(missing[1].prerequisite, None);

    let mut compatible = make(crate::backends::BackendFit::Compatible);
    annotate_backend_prerequisites_with(&mut compatible, true, false);
    assert_eq!(
        compatible[0].prerequisite.as_deref(),
        Some("windowsRocmSdk")
    );

    let mut present = make(crate::backends::BackendFit::Recommended);
    annotate_backend_prerequisites_with(&mut present, true, true);
    assert_eq!(present[0].prerequisite, None);

    let mut non_windows = make(crate::backends::BackendFit::Recommended);
    annotate_backend_prerequisites_with(&mut non_windows, false, false);
    assert_eq!(non_windows[0].prerequisite, None);

    let mut unsupported = make(crate::backends::BackendFit::Unsupported);
    annotate_backend_prerequisites_with(&mut unsupported, true, false);
    assert_eq!(unsupported[0].prerequisite, None);
}
