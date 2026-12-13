//! Opening the links and files that chat answers point at.
//!
//! Every target here comes from model output, so nothing is trusted: a link
//! opens in the system browser only for web and mail schemes, and a file opens
//! with its default application only after native approval when opening it
//! would run it. Revealing a file in the file manager never runs anything.
use crate::error::AppError;
use std::path::{Path, PathBuf};

/// Extensions whose default "open" action runs code instead of showing it.
const EXECUTABLE_EXTENSIONS: &[&str] = &[
    "app", "appimage", "bat", "bin", "cmd", "com", "command", "cpl", "deb", "desktop", "dmg",
    "exe", "hta", "jar", "js", "jse", "lnk", "msc", "msi", "msix", "msp", "pif", "pkg", "ps1",
    "psm1", "py", "pyw", "rb", "reg", "rpm", "run", "scr", "sh", "url", "vb", "vbe", "vbs",
    "workflow", "ws", "wsf", "wsh",
];

const OPEN_TITLE: &str = "Open file";

/// The URL as the browser should receive it, or why it is refused.
fn external_url(raw: &str) -> Result<tauri::Url, AppError> {
    let url = tauri::Url::parse(raw.trim())
        .map_err(|_| AppError::validation("link is not a valid URL"))?;
    match url.scheme() {
        "http" | "https" => {
            if url.host_str().is_none_or(str::is_empty) {
                return Err(AppError::validation("link has no host"));
            }
            // Credentials in a link are a phishing pattern, never a chat need.
            if !url.username().is_empty() || url.password().is_some() {
                return Err(AppError::validation("link must not carry credentials"));
            }
            Ok(url)
        }
        "mailto" => Ok(url),
        _ => Err(AppError::validation(
            "only http, https and mailto links can be opened",
        )),
    }
}

#[tauri::command]
pub(crate) async fn open_external_url(url: String) -> Result<(), AppError> {
    let url = external_url(&url)?;
    tokio::task::spawn_blocking(move || open::that_detached(url.as_str()))
        .await
        .map_err(|error| AppError::internal(format!("browser task failed: {error}")))?
        .map_err(|error| AppError::io("cannot open the system browser", &error))
}

/// Accepts `~`, absolute paths, and paths relative to an absolute `base`.
fn requested_path(
    raw: &str,
    base: Option<&str>,
    home: Option<PathBuf>,
) -> Result<PathBuf, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(AppError::validation("file path is empty"));
    }
    let path = if trimmed == "~" {
        home.ok_or_else(|| AppError::not_found("home folder is not available"))?
    } else if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        home.ok_or_else(|| AppError::not_found("home folder is not available"))?
            .join(rest)
    } else {
        PathBuf::from(trimmed)
    };
    if path.is_absolute() {
        return Ok(path);
    }
    let base = base
        .map(str::trim)
        .filter(|base| !base.is_empty())
        .map(PathBuf::from)
        .filter(|base| base.is_absolute())
        .ok_or_else(|| AppError::not_found("relative path has no folder to resolve against"))?;
    Ok(base.join(path))
}

fn resolve_target(raw: &str, base: Option<&str>) -> Result<PathBuf, AppError> {
    let path = requested_path(raw, base, std::env::home_dir())?;
    path.canonicalize()
        .map_err(|error| AppError::io("cannot find the file", &error))
}

fn runs_when_opened(path: &Path, metadata: &std::fs::Metadata) -> bool {
    if metadata.is_dir() {
        // macOS bundles are folders that `open` launches.
        return path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("app"));
    }
    let listed = path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            EXECUTABLE_EXTENSIONS
                .iter()
                .any(|known| known.eq_ignore_ascii_case(extension))
        });
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        listed || metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    listed
}

async fn open_path_with<F, Fut>(raw: &str, base: Option<&str>, confirm: F) -> Result<(), AppError>
where
    F: FnOnce(PathBuf) -> Fut,
    Fut: std::future::Future<Output = Result<bool, String>>,
{
    let (raw, base) = (raw.to_owned(), base.map(str::to_owned));
    let (target, runs) = tokio::task::spawn_blocking(move || {
        let target = resolve_target(&raw, base.as_deref())?;
        let metadata = std::fs::metadata(&target)
            .map_err(|error| AppError::io("cannot inspect the file", &error))?;
        let runs = runs_when_opened(&target, &metadata);
        Ok::<_, AppError>((target, runs))
    })
    .await
    .map_err(|error| AppError::internal(format!("file task failed: {error}")))??;
    if runs
        && !confirm(target.clone())
            .await
            .map_err(AppError::unavailable)?
    {
        return Err(AppError::denied("opening the file was declined"));
    }
    tokio::task::spawn_blocking(move || open::that_detached(&target))
        .await
        .map_err(|error| AppError::internal(format!("file task failed: {error}")))?
        .map_err(|error| AppError::io("cannot open the file", &error))
}

/// Open a file or folder with its default application. `base` resolves a
/// relative path, such as one inside the conversation's work folder.
#[tauri::command]
pub(crate) async fn open_path(path: String, base: Option<String>) -> Result<(), AppError> {
    open_path_with(&path, base.as_deref(), |target| async move {
        let description = format!(
            "This file runs as a program when it is opened:\n\n{}\n\nOpen it anyway?",
            target.display()
        );
        crate::native_confirm::confirm(OPEN_TITLE, &description).await
    })
    .await
}

/// Show a file selected in the system file manager, or open a folder.
#[tauri::command]
pub(crate) async fn reveal_path(path: String, base: Option<String>) -> Result<(), AppError> {
    tokio::task::spawn_blocking(move || {
        let target = resolve_target(&path, base.as_deref())?;
        reveal(&target)
    })
    .await
    .map_err(|error| AppError::internal(format!("file task failed: {error}")))?
}

#[cfg(windows)]
fn reveal(target: &Path) -> Result<(), AppError> {
    use std::os::windows::process::CommandExt;
    // `canonicalize` yields a verbatim `\\?\` path, which Explorer does not select.
    let display = target.display().to_string();
    let plain = display
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{rest}"))
        .unwrap_or_else(|| display.strip_prefix(r"\\?\").unwrap_or(&display).to_owned());
    // Explorer parses its own command line: the path must be quoted after the
    // comma, which the standard argument quoting does not produce.
    // Windows paths cannot contain `"`, so the quoting cannot be broken out of.
    std::process::Command::new("explorer.exe")
        .raw_arg(format!("/select,\"{plain}\""))
        .spawn()
        .map(drop)
        .map_err(|error| AppError::io("cannot open the file manager", &error))
}

#[cfg(target_os = "macos")]
fn reveal(target: &Path) -> Result<(), AppError> {
    std::process::Command::new("open")
        .arg("-R")
        .arg(target)
        .spawn()
        .map(drop)
        .map_err(|error| AppError::io("cannot open the file manager", &error))
}

#[cfg(not(any(windows, target_os = "macos")))]
fn reveal(target: &Path) -> Result<(), AppError> {
    // The FileManager1 interface selects the item; without it, open the folder.
    let uri = tauri::Url::from_file_path(target)
        .map_err(|()| AppError::validation("file path cannot be shown"))?;
    let selected = std::process::Command::new("dbus-send")
        .args([
            "--session",
            "--print-reply",
            "--dest=org.freedesktop.FileManager1",
            "/org/freedesktop/FileManager1",
            "org.freedesktop.FileManager1.ShowItems",
        ])
        .arg(format!("array:string:{uri}"))
        .arg("string:")
        .output()
        .is_ok_and(|output| output.status.success());
    if selected {
        return Ok(());
    }
    let folder = if target.is_dir() {
        target
    } else {
        target.parent().unwrap_or(target)
    };
    open::that_detached(folder)
        .map_err(|error| AppError::io("cannot open the file manager", &error))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorKind;

    #[test]
    fn external_urls_accept_only_web_and_mail_links_without_credentials() {
        assert!(external_url("https://example.com/a?b=c").is_ok());
        assert!(external_url(" http://example.com ").is_ok());
        assert!(external_url("mailto:someone@example.com").is_ok());
        for refused in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "ms-settings:privacy",
            "https://user:secret@example.com/",
            "https://user@example.com/",
            "not a url",
        ] {
            let error = external_url(refused).unwrap_err();
            assert_eq!(error.kind, ErrorKind::Validation, "{refused}");
        }
    }

    #[test]
    fn requested_paths_resolve_home_absolute_and_based_relative_paths() {
        let root = std::env::temp_dir().join("aiolm-open-target");
        let home = Some(root.join("home"));
        assert_eq!(
            requested_path("~", None, home.clone()).unwrap(),
            root.join("home")
        );
        assert_eq!(
            requested_path("~/notes.md", None, home.clone()).unwrap(),
            root.join("home").join("notes.md")
        );
        let absolute = root.join("abs.txt");
        assert_eq!(
            requested_path(&absolute.display().to_string(), None, None).unwrap(),
            absolute
        );
        let base = root.join("work");
        assert_eq!(
            requested_path("src/a.ts", Some(&base.display().to_string()), None).unwrap(),
            base.join("src").join("a.ts")
        );
        assert_eq!(
            requested_path("src/a.ts", None, None).unwrap_err().kind,
            ErrorKind::NotFound
        );
        assert_eq!(
            requested_path("src/a.ts", Some("relative/base"), None)
                .unwrap_err()
                .kind,
            ErrorKind::NotFound
        );
        assert_eq!(
            requested_path("  ", None, None).unwrap_err().kind,
            ErrorKind::Validation
        );
    }

    fn scratch(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("aiolm-open-{name}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn executable_types_are_recognized_case_insensitively() {
        let root = scratch("exec");
        for (name, runs) in [
            ("setup.EXE", true),
            ("run.ps1", true),
            ("notes.md", false),
            ("photo.png", false),
        ] {
            let path = root.join(name);
            std::fs::write(&path, b"x").unwrap();
            let metadata = std::fs::metadata(&path).unwrap();
            assert_eq!(runs_when_opened(&path, &metadata), runs, "{name}");
        }
        let folder = root.join("folder");
        std::fs::create_dir(&folder).unwrap();
        assert!(!runs_when_opened(
            &folder,
            &std::fs::metadata(&folder).unwrap()
        ));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn opening_an_executable_stops_when_approval_is_declined() {
        let root = scratch("declined");
        let script = root.join("tool.bat");
        std::fs::write(&script, b"echo hi").unwrap();
        let asked = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let seen = asked.clone();
        let error = open_path_with(
            "tool.bat",
            Some(&root.display().to_string()),
            |_| async move {
                seen.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok(false)
            },
        )
        .await
        .unwrap_err();
        assert!(asked.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(error.kind, ErrorKind::Denied);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn opening_a_missing_file_reports_not_found_without_asking() {
        let root = scratch("missing");
        let error = open_path_with("absent.txt", Some(&root.display().to_string()), |_| async {
            panic!("a missing file must not ask for approval")
        })
        .await
        .unwrap_err();
        assert_eq!(error.kind, ErrorKind::NotFound);
        std::fs::remove_dir_all(root).unwrap();
    }
}
