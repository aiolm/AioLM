use super::*;
#[tokio::test]
async fn update_check_rejects_invalid_versions_without_a_release_lookup() {
    let error = check("latest").await.unwrap_err();
    assert_eq!(error.kind, crate::error::ErrorKind::Validation);
    assert_eq!(
        error.message,
        "latest is not a stable MAJOR.MINOR.PATCH release version"
    );
}

#[tokio::test]
async fn stalled_release_body_preserves_timeout_kind() {
    use tokio::io::AsyncReadExt;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let address = listener.local_addr().unwrap();
    let release = std::sync::Arc::new(tokio::sync::Notify::new());
    let held = release.clone();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = [0; 4096];
        let read = stream.read(&mut request).await.unwrap();
        assert!(
            read > 0,
            "the client sends a request before the stalled body"
        );
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        held.notified().await;
    });
    let response = reqwest::Client::builder()
        .no_proxy()
        .read_timeout(Duration::from_millis(50))
        .build()
        .unwrap()
        .get(format!("http://{address}/"))
        .send()
        .await
        .unwrap();
    let result = bounded_text(response, 1024, "release metadata").await;
    release.notify_one();
    server.await.unwrap();
    let error = result.unwrap_err();
    assert_eq!(error.kind, crate::error::ErrorKind::Timeout);
    assert!(error
        .message
        .starts_with("release metadata response failed: "));
}

#[test]
fn missing_installer_file_preserves_not_found_kind() {
    let path =
        std::env::temp_dir().join(format!("aiolm-missing-installer-{}", uuid::Uuid::new_v4()));
    let error = sha256_file(&path).unwrap_err();
    assert_eq!(error.kind, crate::error::ErrorKind::NotFound);
}

#[test]
fn installer_staging_is_private_and_cannot_overwrite_an_existing_file() {
    let home = std::env::temp_dir().join(format!("aiolm-update-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&home).unwrap();
    let directory = update_directory_in(&home).unwrap();
    assert_eq!(
        directory.parent(),
        Some(home.join(UPDATES_DIRECTORY).as_path())
    );
    let path = directory.join("synthetic-installer");
    let file = create_installer_file(&path).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&directory).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    }
    drop(file);
    assert!(create_installer_file(&path).is_err());
    std::fs::remove_dir_all(home).unwrap();
}

#[test]
fn startup_purge_reclaims_only_stale_update_staging() {
    let home = std::env::temp_dir().join(format!("aiolm-update-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&home).unwrap();
    let finished = update_directory_in(&home).unwrap();
    std::fs::write(finished.join("synthetic-installer"), b"installer").unwrap();
    let unrelated = home.join("config.json");
    std::fs::write(&unrelated, b"{}").unwrap();
    let now = std::time::SystemTime::now();
    // A just-launched installer may still be running: keep recent staging.
    purge_stale_update_directories_in(&home, Duration::from_secs(3600), now);
    assert!(finished.exists());
    // Staging from an earlier start is removed; other home data is not.
    purge_stale_update_directories_in(
        &home,
        Duration::from_secs(3600),
        now + Duration::from_secs(7200),
    );
    assert!(!finished.exists());
    assert!(unrelated.exists());
    std::fs::remove_dir_all(home).unwrap();
}

#[test]
fn modified_installer_is_rejected_at_launch_handoff() {
    let home = std::env::temp_dir().join(format!("aiolm-update-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&home).unwrap();
    let directory = update_directory_in(&home).unwrap();
    let path = directory.join("synthetic-installer");
    std::fs::write(&path, b"reviewed installer").unwrap();
    let expected = sha256_file(&path).unwrap();
    std::fs::write(&path, b"replaced installer").unwrap();
    let error = launch_verified_installer(InstallKind::Nsis, &path, &expected).unwrap_err();
    assert_eq!(error.kind, crate::error::ErrorKind::Validation);
    assert!(error.message.contains("SHA-256 mismatch"));
    std::fs::remove_dir_all(home).unwrap();
}

fn asset(name: &str, digest: Option<&str>) -> ReleaseAsset {
    ReleaseAsset {
        name: name.to_string(),
        browser_download_url: format!(
            "https://github.com/{RELEASE_REPOSITORY}/releases/download/v0.1.12/{name}"
        ),
        digest: digest.map(str::to_owned),
        size: 1024,
    }
}

fn release(tag: &str) -> Release {
    Release {
        tag_name: tag.to_string(),
        html_url: Some(format!(
            "https://github.com/{RELEASE_REPOSITORY}/releases/tag/{tag}"
        )),
        published_at: Some("2026-09-20T12:00:00Z".to_string()),
        body: Some("  Fixes.  ".to_string()),
        assets: vec![
            asset("AioLM_0.1.12_x64-setup.exe", Some(&"a".repeat(64))),
            asset("AioLM_0.1.12_x64_en-US.msi", Some(&"b".repeat(64))),
        ],
        ..Release::default()
    }
}

#[test]
fn versions_compare_numerically_rather_than_as_text() {
    assert!(parse_version("0.1.10").unwrap() > parse_version("0.1.9").unwrap());
    assert!(parse_version("0.10.0").unwrap() > parse_version("0.2.99").unwrap());
    assert!(parse_version("v1.0.0").unwrap() > parse_version("0.99.99").unwrap());
    assert_eq!(
        parse_version("0.1.11").unwrap(),
        parse_version("v0.1.11").unwrap()
    );
}

#[test]
fn only_plain_three_part_release_versions_parse() {
    for rejected in [
        "1.2.3-rc.1",
        "1.2.3+build",
        "1.2",
        "1.2.3.4",
        "latest",
        "",
        "1.2.x",
        "9999999999.0.0",
        " 1.2.3",
    ] {
        assert!(
            parse_version(rejected).is_err(),
            "{rejected} must not parse as a stable release version"
        );
    }
}

#[test]
fn an_equal_or_older_latest_release_is_reported_without_offering_an_update() {
    let current = parse_version("0.1.11").unwrap();
    let same = stable_release(current, &release("v0.1.11")).expect("stable release");
    assert_eq!(same.version, "0.1.11");
    assert!(!same.newer);
    let older = stable_release(current, &release("v0.1.10")).expect("stable release");
    assert!(!older.newer);
    let newer = stable_release(current, &release("v0.1.12")).expect("stable release");
    assert!(newer.newer);
    assert_eq!(newer.notes.as_deref(), Some("Fixes."));
    assert_eq!(
        newer.release_url.as_deref(),
        Some("https://github.com/aiolm/AioLM/releases/tag/v0.1.12")
    );
    assert_eq!(newer.published_at.as_deref(), Some("2026-09-20T12:00:00Z"));
}

#[test]
fn drafts_pre_releases_and_non_release_tags_are_never_offered() {
    let current = parse_version("0.1.11").unwrap();
    let draft = Release {
        draft: true,
        ..release("v0.1.12")
    };
    assert!(stable_release(current, &draft).is_none());
    let prerelease = Release {
        prerelease: true,
        ..release("v0.1.12")
    };
    assert!(stable_release(current, &prerelease).is_none());
    assert!(stable_release(current, &release("v0.1.12-rc.1")).is_none());
    assert!(stable_release(current, &release("nightly")).is_none());
}

#[test]
fn a_release_page_url_from_another_repository_is_not_passed_to_the_renderer() {
    let current = parse_version("0.1.11").unwrap();
    let spoofed = Release {
        html_url: Some("https://github.com/attacker/AioLM/releases/tag/v0.1.12".to_string()),
        ..release("v0.1.12")
    };
    let update = stable_release(current, &spoofed).expect("stable release");
    assert!(update.newer);
    assert!(update.release_url.is_none());
}

#[test]
fn asset_download_urls_are_limited_to_this_repository_and_github_delivery_hosts() {
    assert!(validate_asset_url(
        "https://github.com/aiolm/AioLM/releases/download/v0.1.12/AioLM_0.1.12_x64-setup.exe"
    )
    .is_ok());
    assert!(validate_asset_url(
        "https://objects.githubusercontent.com/github-production-release-asset/1/2"
    )
    .is_ok());
    for rejected in [
        "http://github.com/aiolm/AioLM/releases/download/v0.1.12/AioLM_0.1.12_x64-setup.exe",
        "https://github.com/attacker/AioLM/releases/download/v0.1.12/AioLM_0.1.12_setup.exe",
        "https://github.com.attacker.example/aiolm/AioLM/releases/download/v0.1.12/setup.exe",
        "https://githubusercontent.com.attacker.example/asset",
        "file:///C:/Windows/System32/cmd.exe",
        "C:\\Windows\\System32\\cmd.exe",
        "https://github.com/aiolm/AioLM/archive/refs/heads/main.zip",
        "not a url",
    ] {
        assert!(
            validate_asset_url(rejected).is_err(),
            "{rejected} must not be accepted as a release asset URL"
        );
    }
}

#[test]
fn only_a_canonical_version_string_from_the_renderer_reaches_a_tag_lookup() {
    assert_eq!(
        parse_requested_version("0.1.12").unwrap(),
        parse_version("0.1.12").unwrap()
    );
    for rejected in [
        "v0.1.12",
        "0.1.12/../../../releases/latest",
        "..%2F..%2Flatest",
        "01.1.12",
        "0.1.12 ",
        "latest",
        "0.1.12?full=1",
        "0.1.12#fragment",
    ] {
        assert!(
            parse_requested_version(rejected).is_err(),
            "{rejected} must not be accepted as an install target"
        );
    }
}

#[test]
fn installer_asset_names_match_the_release_workflow_assets() {
    assert_eq!(
        installer_asset_name(InstallKind::Nsis, "0.1.12"),
        "AioLM_0.1.12_x64-setup.exe"
    );
    assert_eq!(
        installer_asset_name(InstallKind::Msi, "0.1.12"),
        "AioLM_0.1.12_x64_en-US.msi"
    );
    for (os, arch, expected) in [
        ("macos", "x86_64", "AioLM_0.1.12_x64.dmg"),
        ("macos", "aarch64", "AioLM_0.1.12_aarch64.dmg"),
        ("linux", "x86_64", "AioLM_0.1.12_amd64.deb"),
        ("linux", "aarch64", "AioLM_0.1.12_arm64.deb"),
    ] {
        let kind = unix_install_kind(os, arch).unwrap();
        assert_eq!(installer_asset_name(kind, "0.1.12"), expected);
        assert!(installable(
            Some(kind),
            &[asset(expected, Some(&"c".repeat(64)))],
            "0.1.12"
        ));
        assert!(!installable(
            Some(kind),
            &release("v0.1.12").assets,
            "0.1.12"
        ));
    }
    assert!(unix_install_kind("linux", "riscv64").is_none());
    assert!(unix_install_kind("macos", "x86").is_none());
    assert!(unix_install_kind("freebsd", "x86_64").is_none());
}

#[test]
fn mac_updates_require_the_app_installed_in_an_applications_folder() {
    let home = Path::new("/Users/synthetic");
    assert!(mac_install_location(
        Path::new("/Applications/AioLM.app/Contents/MacOS/aiolm"),
        Some(home)
    ));
    assert!(mac_install_location(
        &home.join("Applications/AioLM.app/Contents/MacOS/aiolm"),
        Some(home)
    ));
    for path in [
        "/Volumes/AioLM/AioLM.app/Contents/MacOS/aiolm",
        "/private/var/folders/test/AppTranslocation/id/d/AioLM.app/Contents/MacOS/aiolm",
        "/tmp/build/AioLM.app/Contents/MacOS/aiolm",
        "/Applications/Other.app/Contents/MacOS/aiolm",
        "/Applications/AioLM.app/Contents/MacOS/aiolm-cli",
    ] {
        assert!(!mac_install_location(Path::new(path), Some(home)), "{path}");
    }
}

#[test]
fn deb_updates_require_exact_file_ownership_and_installed_architecture() {
    let executable = Path::new("/usr/bin/aiolm");
    assert_eq!(
        deb_package_owner("aio-lm: /usr/bin/aiolm\n", executable, InstallerArch::X64),
        Some("aio-lm".into())
    );
    assert_eq!(
        deb_package_owner(
            "aio-lm:arm64: /usr/bin/aiolm\n",
            executable,
            InstallerArch::Arm64
        ),
        Some("aio-lm:arm64".into())
    );
    for output in [
        "other: /usr/bin/aiolm",
        "aio-lm: /usr/bin/aiolm-cli",
        "aio-lm:arm64: /usr/bin/aiolm",
        "aio-lm, other: /usr/bin/aiolm",
        "local diversion from: /usr/bin/aiolm",
        "aio-lm: /tmp/.mount_app/usr/bin/aiolm",
    ] {
        assert!(
            deb_package_owner(output, executable, InstallerArch::X64).is_none(),
            "{output}"
        );
    }
    assert!(deb_status_matches(
        "aio-lm\tinstalled\tamd64\n",
        InstallerArch::X64
    ));
    for output in [
        "aio-lm\tinstalled\tarm64",
        "aio-lm\tconfig-files\tamd64",
        "other\tinstalled\tamd64",
        "aio-lm\tinstalled\tamd64\nextra",
    ] {
        assert!(!deb_status_matches(output, InstallerArch::X64), "{output}");
    }
}

#[test]
fn an_unrecognised_installation_or_a_missing_asset_cannot_be_installed() {
    let assets = release("v0.1.12").assets;
    assert!(installable(Some(InstallKind::Nsis), &assets, "0.1.12"));
    assert!(installable(Some(InstallKind::Msi), &assets, "0.1.12"));
    // An unsupported platform, or an installation this app cannot
    // identify, reports no install kind at all.
    assert!(!installable(None, &assets, "0.1.12"));
    // The release carries no asset for a version it does not publish.
    assert!(!installable(Some(InstallKind::Nsis), &assets, "0.1.13"));
    let untrusted = vec![ReleaseAsset {
        browser_download_url: "https://cdn.attacker.example/AioLM_0.1.12_x64-setup.exe".to_string(),
        ..asset("AioLM_0.1.12_x64-setup.exe", Some(&"a".repeat(64)))
    }];
    assert!(!installable(Some(InstallKind::Nsis), &untrusted, "0.1.12"));
}

#[cfg(not(windows))]
#[test]
fn an_uninstalled_test_binary_reports_no_install_kind() {
    assert!(detect_install_kind().is_err());
}

#[test]
fn digests_are_accepted_only_as_a_sha256_value() {
    assert_eq!(
        normalize_digest(&format!("sha256:{}", "A".repeat(64))).unwrap(),
        "a".repeat(64)
    );
    assert_eq!(normalize_digest(&"f".repeat(64)).unwrap(), "f".repeat(64));
    for rejected in [
        "sha256:".to_string(),
        "sha512:0123".to_string(),
        "a".repeat(63),
        "a".repeat(65),
        "z".repeat(64),
        String::new(),
    ] {
        assert!(
            normalize_digest(&rejected).is_err(),
            "{rejected} must not be accepted as a digest"
        );
    }
}

#[test]
fn a_checksums_entry_is_used_only_for_an_exact_asset_name_match() {
    let checksums = format!(
        "{}  AioLM_0.1.12_x64-setup.exe\n{}  AioLM_0.1.12_x64_en-US.msi\n",
        "a".repeat(64),
        "b".repeat(64)
    );
    assert_eq!(
        digest_from_checksums(&checksums, "AioLM_0.1.12_x64-setup.exe"),
        Some("a".repeat(64))
    );
    assert_eq!(
        digest_from_checksums(&checksums, "AioLM_0.1.12_x64_en-US.msi"),
        Some("b".repeat(64))
    );
    // An asset the release never published, a truncated hash, and a line
    // whose name merely contains the asset name all fail closed.
    assert_eq!(
        digest_from_checksums(&checksums, "AioLM_0.1.13_x64-setup.exe"),
        None
    );
    assert_eq!(
        digest_from_checksums(
            "abc  AioLM_0.1.12_x64-setup.exe",
            "AioLM_0.1.12_x64-setup.exe"
        ),
        None
    );
    assert_eq!(
        digest_from_checksums(
            &format!("{}  prefix-AioLM_0.1.12_x64-setup.exe", "a".repeat(64)),
            "AioLM_0.1.12_x64-setup.exe"
        ),
        None
    );
    assert_eq!(
        digest_from_checksums("", "AioLM_0.1.12_x64-setup.exe"),
        None
    );
}

#[tokio::test]
async fn a_release_without_a_digest_or_checksums_refuses_to_install() {
    let assets = vec![asset("AioLM_0.1.12_x64-setup.exe", None)];
    let error = expected_digest(&assets[0], &assets)
        .await
        .expect_err("an unverified installer must be refused");
    assert!(
        error.message.contains("refusing an unverified installer"),
        "{error}"
    );
}

#[tokio::test]
async fn a_malformed_published_digest_is_refused_rather_than_worked_around() {
    let assets = vec![asset("AioLM_0.1.12_x64-setup.exe", Some("sha256:nope"))];
    assert!(expected_digest(&assets[0], &assets).await.is_err());
}

/// `can_install` must not offer an install that `install` refuses before
/// downloading anything. A published digest is the only source when there
/// is one, so a malformed one is never replaced by `checksums.txt`; without
/// one, only a trusted `checksums.txt` can supply it, and its contents are
/// fetched and matched at install time rather than here.
#[tokio::test]
async fn an_install_is_offered_only_when_its_installer_has_a_digest_to_match() {
    let valid = "c".repeat(64);
    let padded = format!("  sha256:{}  ", "C".repeat(64));
    let checksums = asset(CHECKSUMS_ASSET, None);
    let untrusted_checksums = ReleaseAsset {
        browser_download_url: format!("https://cdn.attacker.example/{CHECKSUMS_ASSET}"),
        ..asset(CHECKSUMS_ASSET, None)
    };
    let not_sha256: Result<String, AppError> = Err(AppError::validation(
        "release asset digest is not a SHA-256 value",
    ));
    let untrusted: Result<String, AppError> = Err(AppError::validation(
        "release asset host is not trusted: cdn.attacker.example",
    ));
    let mut failures = Vec::new();
    for kind in [
        InstallKind::Nsis,
        InstallKind::Msi,
        InstallKind::Dmg(InstallerArch::X64),
        InstallKind::Dmg(InstallerArch::Arm64),
        InstallKind::Deb(InstallerArch::X64),
        InstallKind::Deb(InstallerArch::Arm64),
    ] {
        let name = installer_asset_name(kind, "0.1.12");
        let installer = |digest: Option<&str>| asset(&name, digest);
        let unverified: Result<String, AppError> = Err(AppError::not_found(format!(
            "release publishes no SHA-256 digest for {name} and no {CHECKSUMS_ASSET}; refusing an unverified installer"
        )));
        // (case, assets with the installer first, offered, what
        // `expected_digest` decides without a request; `None` where it
        // would have to download `checksums.txt`)
        let cases = [
            (
                "no digest or checksums",
                vec![installer(None)],
                false,
                Some(unverified.clone()),
            ),
            (
                "malformed digest",
                vec![installer(Some("sha256:nope"))],
                false,
                Some(not_sha256.clone()),
            ),
            (
                "malformed digest beside trusted checksums",
                vec![installer(Some("sha256:nope")), checksums.clone()],
                false,
                Some(not_sha256.clone()),
            ),
            (
                "blank digest beside trusted checksums",
                vec![installer(Some("  ")), checksums.clone()],
                false,
                Some(not_sha256.clone()),
            ),
            (
                "bare digest",
                vec![installer(Some(&valid))],
                true,
                Some(Ok(valid.clone())),
            ),
            (
                "prefixed upper-case padded digest",
                vec![installer(Some(&padded))],
                true,
                Some(Ok(valid.clone())),
            ),
            (
                "digest beside untrusted checksums",
                vec![installer(Some(&valid)), untrusted_checksums.clone()],
                true,
                Some(Ok(valid.clone())),
            ),
            (
                "digest on an untrusted installer URL",
                vec![ReleaseAsset {
                    browser_download_url: format!("https://cdn.attacker.example/{name}"),
                    ..installer(Some(&valid))
                }],
                false,
                Some(Ok(valid.clone())),
            ),
            (
                "no digest, trusted checksums",
                vec![installer(None), checksums.clone()],
                true,
                None,
            ),
            (
                "no digest, untrusted checksums",
                vec![installer(None), untrusted_checksums.clone()],
                false,
                Some(untrusted.clone()),
            ),
            (
                "no digest, checksums under another name",
                vec![installer(None), asset("Checksums.txt", None)],
                false,
                Some(unverified.clone()),
            ),
            (
                "no digest, untrusted checksums listed first",
                vec![
                    installer(None),
                    untrusted_checksums.clone(),
                    checksums.clone(),
                ],
                false,
                Some(untrusted.clone()),
            ),
            (
                "no digest, trusted checksums listed first",
                vec![
                    installer(None),
                    checksums.clone(),
                    untrusted_checksums.clone(),
                ],
                true,
                None,
            ),
        ];
        for (case, assets, offered, offline) in cases {
            if installable(Some(kind), &assets, "0.1.12") != offered {
                failures.push(format!("{name}, {case}: offered should be {offered}"));
            }
            if let Some(decision) = offline {
                let actual = expected_digest(&assets[0], &assets).await;
                if actual != decision {
                    failures.push(format!("{name}, {case}: expected_digest gave {actual:?}"));
                }
            }
        }
        // A digest never stands in for a recognised installation or the
        // requested version's asset.
        let verified = [installer(Some(&valid))];
        assert!(!installable(None, &verified, "0.1.12"), "{name}");
        assert!(!installable(Some(kind), &verified, "0.1.13"), "{name}");
    }
    assert!(failures.is_empty(), "{failures:#?}");
    // Nor for the installer of another architecture.
    for (kind, other) in [
        (
            InstallKind::Dmg(InstallerArch::Arm64),
            "AioLM_0.1.12_x64.dmg",
        ),
        (
            InstallKind::Deb(InstallerArch::Arm64),
            "AioLM_0.1.12_amd64.deb",
        ),
    ] {
        assert!(
            !installable(Some(kind), &[asset(other, Some(&valid))], "0.1.12"),
            "{other}"
        );
    }
}

/// `INSTALL_RUNNING` is process-wide, exactly as it is for the app, so the
/// tests that take it run one at a time instead of failing each other.
async fn install_serialiser() -> tokio::sync::MutexGuard<'static, ()> {
    static ORDER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    ORDER.lock().await
}

#[tokio::test]
async fn only_one_installation_may_run_at_a_time() {
    let _order = install_serialiser().await;
    for _ in 0..3 {
        let guard = InstallGuard::acquire().expect("first install acquires the guard");
        let error = InstallGuard::acquire().err().unwrap();
        assert_eq!(error.kind, crate::error::ErrorKind::Busy);
        assert_eq!(
            error.message,
            "an application update is already being installed"
        );
        // Dropping models a finished install, a failed download and a
        // rejected digest alike: the next attempt must be able to start.
        drop(guard);
    }
    assert!(InstallGuard::acquire().is_ok());
}

#[tokio::test]
async fn an_install_is_refused_before_any_download_when_it_is_not_newer() {
    let _order = install_serialiser().await;
    let progress = |_: &str, _: u64, _: Option<u64>| {
        panic!("a rejected install must not report progress");
    };
    // Rejections before the installer is verified must leave running
    // sessions alone, so the pre-launch shutdown hook must not run.
    let before_launch = || {
        panic!("a rejected install must not stop running sessions");
    };
    let error = install(
        &progress,
        "0.1.11",
        "0.1.11",
        Some(Box::new(before_launch)),
        &InstallCancel::default(),
    )
    .await
    .expect_err("installing the running version must be refused");
    assert_eq!(error.kind, crate::error::ErrorKind::Validation);
    assert!(error.message.contains("is not newer"), "{error}");
    let error = install(
        &progress,
        "0.1.10",
        "0.1.11",
        Some(Box::new(before_launch)),
        &InstallCancel::default(),
    )
    .await
    .expect_err("installing an older version must be refused");
    assert_eq!(error.kind, crate::error::ErrorKind::Validation);
    assert!(error.message.contains("is not newer"), "{error}");
    let error = install(
        &progress,
        "latest",
        "0.1.11",
        Some(Box::new(before_launch)),
        &InstallCancel::default(),
    )
    .await
    .expect_err("a non-version install target must be refused");
    assert_eq!(error.kind, crate::error::ErrorKind::Validation);
    assert!(
        error.message.contains("stable MAJOR.MINOR.PATCH"),
        "{error}"
    );
}

/// A test binary is never a registered installation, so this also keeps
/// `cargo test` from reaching GitHub: the install kind is resolved before
/// any release is fetched, and no installer is ever run.
#[tokio::test]
async fn an_installation_this_app_cannot_identify_is_refused_before_any_release_lookup() {
    let _order = install_serialiser().await;
    let progress = |_: &str, _: u64, _: Option<u64>| {
        panic!("a rejected install must not report progress");
    };
    let before_launch = || {
        panic!("a rejected install must not stop running sessions");
    };
    let error = install(
        &progress,
        "999.0.0",
        "0.1.11",
        Some(Box::new(before_launch)),
        &InstallCancel::default(),
    )
    .await
    .expect_err("an unidentified installation must be refused");
    assert_eq!(error.kind, crate::error::ErrorKind::Unavailable);
    assert!(error.message.contains("release page"), "{error}");
}

#[test]
fn the_status_the_renderer_receives_keeps_its_snake_case_contract() {
    let status = UpdateStatus {
        current_version: "0.1.11".to_string(),
        latest_version: Some("0.1.12".to_string()),
        available: true,
        can_install: true,
        release_url: Some("https://github.com/aiolm/AioLM/releases/tag/v0.1.12".to_string()),
        published_at: Some("2026-09-20T12:00:00Z".to_string()),
        notes: Some("Fixes.".to_string()),
    };
    assert_eq!(
        serde_json::to_value(&status).expect("status serialises"),
        serde_json::json!({
            "current_version": "0.1.11",
            "latest_version": "0.1.12",
            "available": true,
            "can_install": true,
            "release_url": "https://github.com/aiolm/AioLM/releases/tag/v0.1.12",
            "published_at": "2026-09-20T12:00:00Z",
            "notes": "Fixes."
        })
    );
    let unknown = UpdateStatus {
        current_version: "0.1.11".to_string(),
        latest_version: None,
        available: false,
        can_install: false,
        release_url: None,
        published_at: None,
        notes: None,
    };
    let value = serde_json::to_value(&unknown).expect("status serialises");
    assert!(value["latest_version"].is_null());
    assert_eq!(value["available"], serde_json::json!(false));
    assert_eq!(value["can_install"], serde_json::json!(false));
}

#[test]
fn a_missing_latest_release_reads_as_nothing_published_and_every_other_status_as_an_error() {
    let body = serde_json::json!({
        "tag_name": "v0.1.12",
        "assets": []
    })
    .to_string();
    let release = release_from_response(reqwest::StatusCode::OK, &body)
        .expect("a published release parses")
        .expect("a published release is returned");
    assert_eq!(release.tag_name, "v0.1.12");
    // A repository with no releases, and a tag that does not exist, both
    // answer 404; the callers decide what that means.
    assert!(release_from_response(
        reqwest::StatusCode::NOT_FOUND,
        "{\"message\":\"Not Found\"}"
    )
    .expect("a missing release is not a failure")
    .is_none());
    let error = release_from_response(
        reqwest::StatusCode::FORBIDDEN,
        "{\"message\":\"API rate limit exceeded\"}",
    )
    .expect_err("a refused lookup must stay an error");
    assert!(error.contains("403"), "{error}");
    assert!(error.contains("API rate limit exceeded"), "{error}");
    assert!(release_from_response(reqwest::StatusCode::INTERNAL_SERVER_ERROR, "").is_err());
    assert!(release_from_response(reqwest::StatusCode::OK, "not json").is_err());
}

/// One HTTP response from a loopback listener, so the metadata reading
/// path is exercised without reaching GitHub. `content_length` chooses
/// between a declared length and a body that ends when the socket closes.
async fn serve_once(status: u16, body: Vec<u8>, content_length: bool) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind the loopback listener");
    let address = listener.local_addr().expect("the listener address");
    tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.expect("accept the request");
        let mut request = [0_u8; 1024];
        let _ = stream.read(&mut request).await;
        let head = if content_length {
            format!(
                "HTTP/1.1 {status} STATUS\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
                body.len()
            )
        } else {
            format!("HTTP/1.1 {status} STATUS\r\nConnection: close\r\n\r\n")
        };
        let _ = stream.write_all(head.as_bytes()).await;
        let _ = stream.write_all(&body).await;
        let _ = stream.shutdown().await;
    });
    format!("http://{address}/repos/{RELEASE_REPOSITORY}/releases/latest")
}

async fn read_served(
    status: u16,
    body: Vec<u8>,
    content_length: bool,
    limit: usize,
) -> Result<(reqwest::StatusCode, String), String> {
    let url = serve_once(status, body, content_length).await;
    let response = reqwest::Client::new()
        .get(&url)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let status = response.status();
    let text = bounded_text(response, limit, "release metadata").await?;
    Ok((status, text))
}

#[tokio::test]
async fn the_release_lookup_reads_a_served_response_through_to_its_outcome() {
    let published = serde_json::json!({
        "tag_name": "v0.1.12",
        "draft": false,
        "prerelease": false,
        "assets": []
    })
    .to_string();
    let (status, body) = read_served(200, published.into_bytes(), true, MAX_METADATA_BYTES)
        .await
        .expect("the served release is read");
    assert_eq!(
        release_from_response(status, &body)
            .expect("the served release parses")
            .expect("the served release is returned")
            .tag_name,
        "v0.1.12"
    );

    let (status, body) = read_served(
        404,
        b"{\"message\":\"Not Found\"}".to_vec(),
        true,
        MAX_METADATA_BYTES,
    )
    .await
    .expect("the served 404 is read");
    assert!(release_from_response(status, &body)
        .expect("a served 404 is not a failure")
        .is_none());
}

#[tokio::test]
async fn a_metadata_response_is_refused_once_it_passes_its_limit() {
    // Declared up front…
    let error = read_served(200, vec![b'a'; 512], true, 128)
        .await
        .expect_err("an oversized response must be refused");
    assert!(error.contains("exceeds its size limit"), "{error}");
    // …and while streaming, when no length was declared at all.
    let error = read_served(200, vec![b'a'; 512], false, 128)
        .await
        .expect_err("an oversized streamed response must be refused");
    assert!(error.contains("exceeds its size limit"), "{error}");
    let (_, body) = read_served(200, vec![b'a'; 64], false, 128)
        .await
        .expect("a response inside the limit is read");
    assert_eq!(body.len(), 64);
}

#[tokio::test]
async fn a_launched_installer_keeps_the_latch_closed_until_the_process_exits() {
    let _order = install_serialiser().await;
    // The app shuts down after the installer starts, but its window is
    // still up: a second invoke in that window must not start a second
    // installer, so the guard is not handed back.
    InstallGuard::acquire()
        .expect("the first install acquires the latch")
        .hold_until_exit();
    assert!(InstallGuard::acquire().is_err());
    // Only this test can reopen the latch, exactly because nothing in the
    // running app does.
    INSTALL_RUNNING.store(false, Ordering::Release);

    // A failure before the installer starts hands it straight back.
    let progress = |_: &str, _: u64, _: Option<u64>| {
        panic!("a rejected install must not report progress");
    };
    let before_launch = || {
        panic!("a rejected install must not stop running sessions");
    };
    assert!(install(
        &progress,
        "0.1.10",
        "0.1.11",
        Some(Box::new(before_launch)),
        &InstallCancel::default()
    )
    .await
    .is_err());
    assert!(InstallGuard::acquire().is_ok());
}

#[test]
fn the_release_page_the_app_opens_is_the_official_one() {
    assert_eq!(
        RELEASE_PAGE_URL,
        "https://github.com/aiolm/AioLM/releases/latest"
    );
    assert!(validate_release_page_url(RELEASE_PAGE_URL).is_ok());
}

type BodyChunk = Result<Vec<u8>, std::io::Error>;
type Accepted = std::sync::Arc<std::sync::Mutex<(Sha256, u64)>>;

/// An installer response whose body is the given chunks, read through the
/// same `reqwest::Response::chunk` the download uses. No socket is opened.
fn streamed_response<S>(chunks: S) -> reqwest::Response
where
    S: futures_util::Stream<Item = BodyChunk> + Send + 'static,
{
    reqwest::Response::from(tauri::http::Response::new(reqwest::Body::wrap_stream(
        chunks,
    )))
}

/// A response the test feeds one chunk at a time; the body stays pending
/// until the next chunk is sent and ends when the sender is dropped.
fn scripted_response() -> (
    tokio::sync::mpsc::UnboundedSender<BodyChunk>,
    reqwest::Response,
) {
    let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel();
    let response = streamed_response(futures_util::stream::poll_fn(move |cx| {
        receiver.poll_recv(cx)
    }));
    (sender, response)
}

/// Body bytes that depend on their offset, so a dropped, repeated or
/// reordered chunk changes what the writer receives.
fn body_bytes(offset: u64, len: usize) -> Vec<u8> {
    (0..len as u64)
        .map(|index| ((offset + index) % 251) as u8)
        .collect()
}

fn body_sha(len: u64) -> String {
    let mut hasher = Sha256::new();
    let mut offset = 0;
    while offset < len {
        let piece = (len - offset).min(65536);
        hasher.update(body_bytes(offset, piece as usize));
        offset += piece;
    }
    format!("{:x}", hasher.finalize())
}

/// Stands in for the installer file: hashes what it accepts, and can cap
/// each write, fail or stay pending (never woken) once a byte count is
/// reached, or fail its flush.
struct TestWriter {
    accepted: Accepted,
    max_write: usize,
    fail_at: Option<u64>,
    pend_at: Option<u64>,
    fail_flush: bool,
}

impl TestWriter {
    fn new() -> (Self, Accepted) {
        let accepted = Accepted::default();
        let writer = TestWriter {
            accepted: accepted.clone(),
            max_write: usize::MAX,
            fail_at: None,
            pend_at: None,
            fail_flush: false,
        };
        (writer, accepted)
    }
}

impl tokio::io::AsyncWrite for TestWriter {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        _: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        let mut accepted = self.accepted.lock().expect("writer state");
        let open = self.pend_at.map_or(u64::MAX, |at| at - accepted.1);
        if open == 0 {
            return std::task::Poll::Pending;
        }
        let room = self
            .fail_at
            .map_or(u64::MAX, |at| at - accepted.1)
            .min(open);
        if room == 0 {
            return std::task::Poll::Ready(Err(std::io::Error::other("synthetic write failure")));
        }
        let len = buf
            .len()
            .min(self.max_write)
            .min(usize::try_from(room).unwrap_or(usize::MAX));
        accepted.0.update(&buf[..len]);
        accepted.1 += len as u64;
        std::task::Poll::Ready(Ok(len))
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        _: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::task::Poll::Ready(if self.fail_flush {
            Err(std::io::Error::other("synthetic flush failure"))
        } else {
            Ok(())
        })
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        _: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::task::Poll::Ready(Ok(()))
    }
}

fn accepted_bytes(accepted: &Accepted) -> (String, u64) {
    let accepted = accepted.lock().expect("writer state");
    (format!("{:x}", accepted.0.clone().finalize()), accepted.1)
}

/// Long enough that no report in a test is ever due to time alone.
const UNHURRIED: Duration = Duration::from_secs(3600);

/// Writes a body of `sizes` chunks, optionally ending in a read error,
/// and returns the result, the byte count of every report, and what the
/// writer accepted.
async fn write_chunks(
    sizes: &[usize],
    stream_error: bool,
    total: Option<u64>,
    limit: u64,
    interval: Duration,
    (writer, accepted): (TestWriter, Accepted),
) -> (Result<u64, AppError>, Vec<u64>, (String, u64)) {
    let mut offset = 0_u64;
    let mut chunks: Vec<BodyChunk> = sizes
        .iter()
        .map(|&len| {
            let chunk = body_bytes(offset, len);
            offset += len as u64;
            Ok(chunk)
        })
        .collect();
    if stream_error {
        chunks.push(Err(std::io::Error::other("synthetic stream failure")));
    }
    let reports = std::sync::Mutex::new(Vec::new());
    let progress = |phase: &str, downloaded: u64, reported_total: Option<u64>| {
        assert_eq!((phase, reported_total), ("downloading", total));
        reports.lock().expect("reports").push(downloaded);
    };
    let response = streamed_response(futures_util::stream::iter(chunks));
    let result = write_installer(&progress, response, writer, total, limit, interval).await;
    (
        result,
        reports.into_inner().expect("reports"),
        accepted_bytes(&accepted),
    )
}

#[tokio::test]
async fn a_download_reports_its_first_bytes_and_each_whole_percent_through_the_last_byte() {
    // An empty frame, then 4,000 chunks of 25 bytes: one report for the
    // first bytes, then one per percentage shown, the last of them the
    // full size. The panel's floating point still shows 29,000, 57,000
    // and 58,000 of 100,000 as the percentage below, so the chunk after
    // each of them is the one that shows the next.
    let mut sizes = vec![0];
    sizes.extend([25; 4000]);
    let (result, reports, written) = write_chunks(
        &sizes,
        false,
        Some(100_000),
        100_000,
        UNHURRIED,
        TestWriter::new(),
    )
    .await;
    assert_eq!(result, Ok(100_000));
    let mut expected: Vec<u64> = vec![25];
    expected.extend((1..=100).map(|percent| match percent {
        29 | 57 | 58 => percent * 1000 + 25,
        _ => percent * 1000,
    }));
    assert_eq!(reports, expected);
    assert_eq!(written, (body_sha(100_000), 100_000));

    // Chunks larger than a percent are each reported, as every chunk was.
    let (result, reports, _) = write_chunks(
        &[300, 300, 400],
        false,
        Some(1000),
        1000,
        UNHURRIED,
        TestWriter::new(),
    )
    .await;
    assert_eq!(result, Ok(1000));
    assert_eq!(reports, vec![300, 600, 1000]);

    // Short writes still put every byte in the file, in order.
    let (mut writer, accepted) = TestWriter::new();
    writer.max_write = 7;
    let (result, reports, written) = write_chunks(
        &[1000, 2000, 3000],
        false,
        Some(6000),
        6000,
        UNHURRIED,
        (writer, accepted),
    )
    .await;
    assert_eq!(result, Ok(6000));
    assert_eq!(reports, vec![1000, 3000, 6000]);
    assert_eq!(written, (body_sha(6000), 6000));
}

#[tokio::test]
async fn a_download_reports_the_writes_that_change_the_percentage_the_settings_panel_shows() {
    // The panel shows `Math.min(100, Math.floor(downloaded / total * 100))`
    // in floating point, where 29,000 of 100,000 still shows 28%: the
    // write that first shows 29% is the one reaching 29,025.
    let (result, reports, written) = write_chunks(
        &[28_000, 1000, 25, 70_975],
        false,
        Some(100_000),
        100_000,
        UNHURRIED,
        TestWriter::new(),
    )
    .await;
    assert_eq!(result, Ok(100_000));
    assert_eq!(reports, vec![28_000, 29_025, 100_000]);
    assert_eq!(written, (body_sha(100_000), 100_000));
}

#[tokio::test]
async fn a_download_of_unknown_size_is_reported_by_time_rather_than_by_every_chunk() {
    for total in [None, Some(0)] {
        let (result, reports, written) = write_chunks(
            &[50; 2000],
            false,
            total,
            100_000,
            UNHURRIED,
            TestWriter::new(),
        )
        .await;
        assert_eq!(result, Ok(100_000));
        // Nothing after the first bytes falls due within the hour, so
        // the rest is the one report made when the body ends.
        assert_eq!(reports, vec![50, 100_000]);
        assert_eq!(written, (body_sha(100_000), 100_000));
    }
    // Once the interval has passed, the next written chunk is reported;
    // an empty frame adds nothing to report.
    let (result, reports, _) = write_chunks(
        &[0, 50, 0, 50, 50],
        false,
        None,
        1000,
        Duration::ZERO,
        TestWriter::new(),
    )
    .await;
    assert_eq!(result, Ok(150));
    assert_eq!(reports, vec![50, 100, 150]);
}

#[tokio::test]
async fn bytes_written_before_a_stalled_read_are_reported_once_while_it_waits_or_when_it_ends() {
    for (interval, while_waiting) in [
        (Duration::from_millis(20), vec![1_u64, 2]),
        (UNHURRIED, vec![1]),
    ] {
        let (sender, response) = scripted_response();
        let reports = std::sync::Mutex::new(Vec::new());
        let progress = |_: &str, downloaded: u64, _: Option<u64>| {
            reports.lock().expect("reports").push(downloaded);
        };
        let (writer, accepted) = TestWriter::new();
        let mut download = Box::pin(write_installer(
            &progress,
            response,
            writer,
            Some(1000),
            1000,
            interval,
        ));
        // Two bytes, then a read that stays pending: the second byte is
        // no new percent, so only the interval can report it.
        sender.send(Ok(body_bytes(0, 1))).expect("send a byte");
        sender.send(Ok(body_bytes(1, 1))).expect("send a byte");
        let waiting = async {
            loop {
                tokio::select! {
                    biased;
                    _ = &mut download => panic!("the body is still open"),
                    () = tokio::time::sleep(Duration::from_millis(10)) => {}
                }
                if accepted_bytes(&accepted).1 == 2
                    && *reports.lock().expect("reports") == while_waiting
                {
                    break;
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(30), waiting)
            .await
            .expect("the pending read is reported as the interval allows");
        // The body ends without another chunk: whatever was unreported
        // is reported once, and nothing is reported twice.
        drop(sender);
        assert_eq!(download.await, Ok(2));
        assert_eq!(reports.into_inner().expect("reports"), vec![1, 2]);
    }
}

#[tokio::test]
async fn a_failed_download_last_reports_only_bytes_that_were_written() {
    // The chunk past the limit is refused before it is written or counted.
    for total in [Some(1000), None] {
        let (result, reports, written) = write_chunks(
            &[500, 500, 1],
            false,
            total,
            1000,
            UNHURRIED,
            TestWriter::new(),
        )
        .await;
        assert_eq!(
            result,
            Err(AppError::validation(
                "installer download is larger than the release declares"
            ))
        );
        assert_eq!(reports, vec![500, 1000]);
        assert_eq!(written, (body_sha(1000), 1000));
    }
    // A body that fails after bytes that were not yet due a report.
    let (result, reports, written) = write_chunks(
        &[1; 5],
        true,
        Some(1000),
        1000,
        UNHURRIED,
        TestWriter::new(),
    )
    .await;
    assert_eq!(
        result,
        Err(AppError::unavailable(
            "installer download failed: error decoding response body"
        ))
    );
    assert_eq!(reports, vec![1, 5]);
    assert_eq!(written, (body_sha(5), 5));
    // A write that fails partway through the sixth chunk: those bytes may
    // be in the file, but they are never reported as downloaded.
    let (mut writer, accepted) = TestWriter::new();
    writer.fail_at = Some(2750);
    let (result, reports, written) =
        write_chunks(&[500; 10], false, None, 5000, UNHURRIED, (writer, accepted)).await;
    assert_eq!(
        result,
        Err(AppError::internal(
            "could not write the downloaded installer: synthetic write failure"
        ))
    );
    assert_eq!(reports, vec![500, 2500]);
    assert_eq!(written, (body_sha(2750), 2750));
    // Every byte is reported before the flush fails.
    let (mut writer, accepted) = TestWriter::new();
    writer.fail_flush = true;
    let (result, reports, written) =
        write_chunks(&[1; 50], false, None, 1000, UNHURRIED, (writer, accepted)).await;
    assert_eq!(
        result,
        Err(AppError::internal(
            "could not write the downloaded installer: synthetic flush failure"
        ))
    );
    assert_eq!(reports, vec![1, 50]);
    assert_eq!(written, (body_sha(50), 50));
}

#[tokio::test]
async fn a_dropped_download_releases_its_body_and_file_and_reports_nothing_more() {
    // Dropped while the read for a third chunk is pending, and while the
    // write of a third chunk is pending after one of its bytes.
    for (pending, sizes, pend_at) in [
        ("read", vec![1, 1], None),
        ("write", vec![1, 1, 2], Some(3)),
    ] {
        let (sender, response) = scripted_response();
        let reports = std::sync::Mutex::new(Vec::new());
        let progress = |_: &str, downloaded: u64, _: Option<u64>| {
            reports.lock().expect("reports").push(downloaded);
        };
        let (mut writer, accepted) = TestWriter::new();
        writer.pend_at = pend_at;
        let interval = Duration::from_millis(200);
        let mut download = Box::pin(write_installer(
            &progress,
            response,
            writer,
            Some(1000),
            1000,
            interval,
        ));
        let mut offset = 0_u64;
        for len in sizes {
            sender.send(Ok(body_bytes(offset, len))).expect("send");
            offset += len as u64;
        }
        // The first byte is reported at once; the second, written in the
        // same poll, is no new percentage and not yet due.
        let reached = pend_at.unwrap_or(offset);
        let written = async {
            while accepted_bytes(&accepted).1 < reached {
                tokio::select! {
                    biased;
                    _ = &mut download => panic!("the {pending} is still pending"),
                    () = tokio::task::yield_now() => {}
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(30), written)
            .await
            .expect("the bytes before the pending step are written");
        drop(download);
        assert!(
            sender.is_closed(),
            "the body goes with the download ({pending})"
        );
        assert_eq!(
            std::sync::Arc::strong_count(&accepted),
            1,
            "the file goes with the download ({pending})"
        );
        assert_eq!(*reports.lock().expect("reports"), vec![1], "{pending}");
        // Well past the interval, nothing that could report the second
        // byte has outlived the download.
        tokio::time::sleep(interval * 5).await;
        assert_eq!(*reports.lock().expect("reports"), vec![1], "{pending}");
    }
}

#[tokio::test]
async fn a_cancel_stops_a_download_waiting_on_a_stalled_read_and_closes_its_body() {
    let (sender, response) = scripted_response();
    let progress = |_: &str, _: u64, _: Option<u64>| {};
    let (writer, accepted) = TestWriter::new();
    let cancel = InstallCancel::default();
    let download = cancel.unless_cancelled(write_installer(
        &progress,
        response,
        writer,
        Some(1000),
        1000,
        UNHURRIED,
    ));
    sender
        .send(Ok(body_bytes(0, 10)))
        .expect("send the first bytes");
    let called_off = async {
        while accepted_bytes(&accepted).1 < 10 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        cancel.cancel().expect("a download can be cancelled");
    };
    // The body never sends another byte, so only the cancel can end it,
    // and well before any read timeout would.
    let (result, ()) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(download, called_off)
    })
    .await
    .expect("the cancel ends the stalled download");
    assert_eq!(result, Err(AppError::cancelled(INSTALL_CANCELLED)));
    assert!(
        sender.send(Ok(body_bytes(10, 1))).is_err(),
        "the cancelled download still holds the response body open"
    );
}

#[test]
fn a_cancel_before_the_launch_wins_and_one_after_it_is_refused() {
    let called_off = InstallCancel::default();
    called_off
        .cancel()
        .expect("an active install can be cancelled");
    called_off
        .cancel()
        .expect("a repeated cancel is still accepted");
    assert_eq!(
        called_off.commit_launch(),
        Err(AppError::cancelled(INSTALL_CANCELLED)),
        "a cancel during the hash must stop the install before the shutdown hook"
    );

    let launching = InstallCancel::default();
    launching
        .commit_launch()
        .expect("an uncancelled install launches");
    let refused = launching
        .cancel()
        .expect_err("a launching installer cannot be called off");
    assert_eq!(refused.kind, crate::error::ErrorKind::Busy);
    assert!(!launching.is_cancelled());
}

#[tokio::test]
async fn a_cancelled_install_refuses_to_start_its_work_and_hands_the_latch_back() {
    let _order = install_serialiser().await;
    let cancel = InstallCancel::default();
    cancel.cancel().expect("cancel before the work starts");
    let progress = |_: &str, _: u64, _: Option<u64>| {
        panic!("a cancelled install must not report progress");
    };
    let before_launch = || {
        panic!("a cancelled install must not stop running sessions");
    };
    let error = install(
        &progress,
        "999.0.0",
        "0.1.11",
        Some(Box::new(before_launch)),
        &cancel,
    )
    .await
    .expect_err("a cancelled install must not continue");
    assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
    assert!(InstallGuard::acquire().is_ok());
}
