//! The shell command tool.
//!
//! A command runs in the system shell with its working folder set, no input,
//! a time limit, and bounded output. The process tree belongs to the call: it
//! ends when the command returns, times out, is stopped, or the app quits, so
//! nothing a chat started keeps running afterwards.
use crate::error::AppError;
use crate::mcp::CallCancel;
use crate::procutil::{tokio_command, TransientChild};
use std::path::Path;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;

pub(crate) const DEFAULT_TIMEOUT_SECS: u64 = 120;
pub(crate) const MAX_TIMEOUT_SECS: u64 = 600;
/// Output kept per stream: its start and its end, where errors usually are.
const KEPT_HEAD_BYTES: usize = 24 * 1024;
const KEPT_TAIL_BYTES: usize = 8 * 1024;
const MAX_COMMAND_BYTES: usize = 32 * 1024;

#[derive(Debug, Default)]
pub(crate) struct CommandReport {
    pub(crate) exit_code: Option<i32>,
    pub(crate) stdout: String,
    pub(crate) stderr: String,
    pub(crate) timed_out: bool,
    pub(crate) duration_ms: u64,
}

/// Head and tail of a stream, with the count of bytes dropped between them.
#[derive(Default)]
struct Bounded {
    head: Vec<u8>,
    tail: std::collections::VecDeque<u8>,
    dropped: usize,
}

impl Bounded {
    fn push(&mut self, bytes: &[u8]) {
        let room = KEPT_HEAD_BYTES.saturating_sub(self.head.len());
        let (head, rest) = bytes.split_at(room.min(bytes.len()));
        self.head.extend_from_slice(head);
        for byte in rest {
            if self.tail.len() == KEPT_TAIL_BYTES {
                self.tail.pop_front();
                self.dropped += 1;
            }
            self.tail.push_back(*byte);
        }
    }

    fn finish(self) -> (String, bool) {
        let mut text = String::from_utf8_lossy(&self.head).into_owned();
        if self.dropped > 0 {
            text.push_str(&format!("\n… {} bytes omitted …\n", self.dropped));
        }
        let tail: Vec<u8> = self.tail.into_iter().collect();
        text.push_str(&String::from_utf8_lossy(&tail));
        (text, self.dropped > 0)
    }
}

async fn drain(mut stream: impl tokio::io::AsyncRead + Unpin) -> Bounded {
    let mut bounded = Bounded::default();
    let mut buffer = [0u8; 8192];
    while let Ok(read) = stream.read(&mut buffer).await {
        if read == 0 {
            break;
        }
        bounded.push(&buffer[..read]);
    }
    bounded
}

fn shell(command: &str) -> tokio::process::Command {
    #[cfg(windows)]
    {
        let program = which::which("pwsh").unwrap_or_else(|_| "powershell.exe".into());
        let mut shell = tokio_command(program);
        // Pipes carry UTF-8 so non-ASCII output reaches the model intact.
        let script = format!(
            "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;$OutputEncoding=[System.Text.Encoding]::UTF8;{command}"
        );
        // Package runners such as npx ship a `.ps1` shim that PowerShell picks
        // before their `.cmd`; under the default Restricted policy that shim
        // refuses to load. The policy only guards scripts, and every command
        // here is already approved by the user, so this process skips it.
        shell.args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            &script,
        ]);
        shell
    }
    #[cfg(not(windows))]
    {
        let mut shell = tokio_command("/bin/sh");
        shell.args(["-c", command]);
        shell
    }
}

/// The app's own settings stay with the app, not with what a chat runs.
fn scrub_environment(command: &mut tokio::process::Command) {
    for (name, _) in std::env::vars_os() {
        if name
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("AIOLM_")
        {
            command.env_remove(name);
        }
    }
}

pub(crate) async fn run(
    command: &str,
    cwd: &Path,
    timeout_secs: Option<u64>,
    cancel: &mut CallCancel,
) -> Result<CommandReport, AppError> {
    if command.trim().is_empty() {
        return Err(AppError::validation("command is empty"));
    }
    if command.len() > MAX_COMMAND_BYTES || command.contains('\0') {
        return Err(AppError::validation(
            "command is too long or contains a NUL character",
        ));
    }
    if !cwd.is_dir() {
        return Err(AppError::not_found("the working folder does not exist"));
    }
    let limit = Duration::from_secs(
        timeout_secs
            .unwrap_or(DEFAULT_TIMEOUT_SECS)
            .clamp(1, MAX_TIMEOUT_SECS),
    );
    let mut process = shell(command);
    process
        .current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    scrub_environment(&mut process);
    let started = Instant::now();
    let mut child = TransientChild::spawn(&mut process)
        .map_err(|error| AppError::io("cannot start the shell", &error))?;
    let stdout = tokio::spawn(drain(child.stdout.take().expect("stdout is piped")));
    let stderr = tokio::spawn(drain(child.stderr.take().expect("stderr is piped")));
    let waited = cancel
        .guard(tokio::time::timeout(limit, child.wait()))
        .await;
    let (exit_code, timed_out) = match waited {
        // Dropping the child on this early return ends its process tree.
        Err(cancelled) => {
            child.terminate();
            stdout.abort();
            stderr.abort();
            return Err(cancelled);
        }
        Ok(Err(_elapsed)) => {
            child.terminate();
            (None, true)
        }
        Ok(Ok(status)) => (
            status
                .map_err(|error| AppError::io("cannot wait for the command", &error))?
                .code(),
            false,
        ),
    };
    // Descendants holding the pipes are gone with the tree, so the readers finish.
    let (stdout, _) = stdout.await.unwrap_or_default().finish();
    let (stderr, _) = stderr.await.unwrap_or_default().finish();
    Ok(CommandReport {
        exit_code,
        stdout,
        stderr,
        timed_out,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

/// The command's result as the model reads it.
pub(crate) fn describe(report: &CommandReport) -> String {
    let mut text = match (report.timed_out, report.exit_code) {
        (true, _) => "The command timed out and was stopped.\n".to_owned(),
        (false, Some(code)) => format!("Exit code: {code}\n"),
        (false, None) => "The command was ended by a signal.\n".to_owned(),
    };
    if !report.stdout.is_empty() {
        text.push_str("--- stdout ---\n");
        text.push_str(&report.stdout);
        if !report.stdout.ends_with('\n') {
            text.push('\n');
        }
    }
    if !report.stderr.is_empty() {
        text.push_str("--- stderr ---\n");
        text.push_str(&report.stderr);
        if !report.stderr.ends_with('\n') {
            text.push('\n');
        }
    }
    if report.stdout.is_empty() && report.stderr.is_empty() {
        text.push_str("(no output)\n");
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch() -> std::path::PathBuf {
        let root =
            std::env::temp_dir().join(format!("aiolm-chat-command-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    /// A stopped process tree lets go of its working folder a moment later.
    fn remove_eventually(root: &std::path::Path) {
        for _ in 0..50 {
            if std::fs::remove_dir_all(root).is_ok() || !root.exists() {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        panic!("the working folder stayed in use: {}", root.display());
    }

    fn no_cancel() -> CallCancel {
        crate::mcp::register_tool_call(&uuid::Uuid::new_v4().to_string())
            .unwrap()
            .1
    }

    /// npm's runners install a `.ps1` shim that PowerShell prefers to their
    /// `.cmd`; the shell must load it even where scripts are Restricted.
    #[cfg(windows)]
    #[test]
    fn the_shell_lets_script_shims_load() {
        let command = shell("npx --version");
        let args: Vec<String> = command
            .as_std()
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        let at = args
            .iter()
            .position(|arg| arg == "-ExecutionPolicy")
            .expect("policy argument");
        assert_eq!(args[at + 1], "Bypass");
        assert!(at < args.iter().position(|arg| arg == "-Command").unwrap());
    }

    #[test]
    fn bounded_output_keeps_the_start_and_end() {
        let mut bounded = Bounded::default();
        bounded.push(&vec![b'a'; KEPT_HEAD_BYTES]);
        bounded.push(&[b'b'; 100]);
        bounded.push(&vec![b'c'; KEPT_TAIL_BYTES]);
        let (text, truncated) = bounded.finish();
        assert!(truncated);
        assert!(text.starts_with(&"a".repeat(KEPT_HEAD_BYTES)));
        assert!(text.contains("… 100 bytes omitted …"));
        assert!(text.ends_with(&"c".repeat(KEPT_TAIL_BYTES)));
    }

    #[tokio::test]
    async fn a_command_runs_in_its_folder_and_reports_output_and_exit_code() {
        let root = scratch();
        std::fs::write(root.join("marker.txt"), b"x").unwrap();
        #[cfg(windows)]
        let script = "Get-ChildItem -Name; Write-Error 'oops'; exit 3";
        #[cfg(not(windows))]
        let script = "ls; echo oops >&2; exit 3";
        let (_registration, mut cancel) =
            crate::mcp::register_tool_call(&uuid::Uuid::new_v4().to_string()).unwrap();
        let report = run(script, &root, Some(60), &mut cancel).await.unwrap();
        assert_eq!(report.exit_code, Some(3));
        assert!(report.stdout.contains("marker.txt"), "{report:?}");
        assert!(report.stderr.contains("oops"), "{report:?}");
        assert!(!report.timed_out);
        let described = describe(&report);
        assert!(described.starts_with("Exit code: 3\n"));
        remove_eventually(&root);
    }

    #[tokio::test]
    async fn a_command_past_its_time_limit_is_stopped() {
        let root = scratch();
        #[cfg(windows)]
        let script = "Start-Sleep -Seconds 30";
        #[cfg(not(windows))]
        let script = "sleep 30";
        let mut cancel = no_cancel();
        let started = Instant::now();
        let report = run(script, &root, Some(1), &mut cancel).await.unwrap();
        assert!(report.timed_out);
        assert!(started.elapsed() < Duration::from_secs(20));
        remove_eventually(&root);
    }

    #[tokio::test]
    async fn a_stopped_command_returns_cancelled() {
        let root = scratch();
        let id = uuid::Uuid::new_v4().to_string();
        let (_registration, mut cancel) = crate::mcp::register_tool_call(&id).unwrap();
        #[cfg(windows)]
        let script = "Start-Sleep -Seconds 30";
        #[cfg(not(windows))]
        let script = "sleep 30";
        let stopper = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            crate::mcp::cancel_tool_call(&id).unwrap();
        });
        let error = run(script, &root, Some(60), &mut cancel).await.unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::Cancelled);
        stopper.await.unwrap();
        remove_eventually(&root);
    }

    #[tokio::test]
    async fn the_apps_own_variables_are_not_passed_on() {
        let root = scratch();
        #[cfg(windows)]
        let script = "if ($env:AIOLM_HOME) { 'leaked' } else { 'clean' }";
        #[cfg(not(windows))]
        let script = "if [ -n \"$AIOLM_HOME\" ]; then echo leaked; else echo clean; fi";
        let mut cancel = no_cancel();
        let report = run(script, &root, Some(60), &mut cancel).await.unwrap();
        // Tests isolate data with AIOLM_HOME, so it is set in this process.
        if std::env::var_os("AIOLM_HOME").is_some() {
            assert!(report.stdout.contains("clean"), "{report:?}");
        }
        remove_eventually(&root);
    }

    #[tokio::test]
    async fn an_empty_command_or_missing_folder_is_refused() {
        let mut cancel = no_cancel();
        assert!(run("  ", &std::env::temp_dir(), None, &mut cancel)
            .await
            .is_err());
        let missing = std::env::temp_dir().join(format!("aiolm-missing-{}", uuid::Uuid::new_v4()));
        assert_eq!(
            run("echo hi", &missing, None, &mut cancel)
                .await
                .unwrap_err()
                .kind,
            crate::error::ErrorKind::NotFound
        );
    }
}
