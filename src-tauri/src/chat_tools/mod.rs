//! The chat's built-in file and command tools.
//!
//! The webview forwards a model's tool call here as it was requested. Which
//! folder the call may touch, and whether it needs approval, is decided on
//! this side from the conversation's work folder and access mode (see
//! [`access`]). A call that needs approval first returns `approval_required`
//! for the in-app card; once the user approves there, the same call is sent
//! again with `confirmed`, and a native prompt asks once more before anything
//! runs, so a compromised page cannot approve on the user's behalf. The user
//! may also keep allowing calls like it for the rest of the conversation
//! ([`session_rules`]); that, too, is granted only through the native prompt.
//! Writes and edits made during a reply are recorded so the reply can be
//! undone ([`checkpoints`]).
pub(crate) mod access;
pub(crate) mod checkpoints;
mod command;
pub(crate) mod files;
pub(crate) mod paths;
mod session_rules;

use crate::error::AppError;
use access::{needs_approval, Access, AccessMode};
use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;
use std::time::Duration;

pub(crate) const APPROVAL_TITLE: &str = "Chat tool approval required";
/// An unanswered prompt must not hold the call open indefinitely.
const APPROVAL_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_PREVIEW_BYTES: usize = 1_500;

/// The tools a model can call, by the names the chat offers them under.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Tool {
    ListDirectory,
    ReadFile,
    FindFiles,
    WriteFile,
    EditFile,
    RunCommand,
}

impl Tool {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "aiolm_list_directory" => Self::ListDirectory,
            "aiolm_read_file" => Self::ReadFile,
            "aiolm_find_files" => Self::FindFiles,
            "aiolm_write_file" => Self::WriteFile,
            "aiolm_edit_file" => Self::EditFile,
            "aiolm_run_command" => Self::RunCommand,
            _ => return None,
        })
    }

    fn access(self) -> Access {
        match self {
            Self::ListDirectory | Self::ReadFile | Self::FindFiles => Access::Read,
            Self::WriteFile | Self::EditFile => Access::Write,
            Self::RunCommand => Access::Execute,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::ListDirectory => "List folder",
            Self::ReadFile => "Read file",
            Self::FindFiles => "Find files",
            Self::WriteFile => "Write file",
            Self::EditFile => "Edit file",
            Self::RunCommand => "Run command",
        }
    }
}

/// What the approval card shows about a call that is waiting for the user.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct ApprovalRequest {
    access: Access,
    /// The resolved file, folder or working folder the call acts on.
    path: String,
    /// The target lies outside the conversation's work folder.
    outside: bool,
    /// For a write: whether it replaces an existing file.
    exists: bool,
    mode: AccessMode,
    /// What "keep allowing in this conversation" would allow, when it can.
    #[serde(skip_serializing_if = "Option::is_none")]
    keep: Option<session_rules::RuleOffer>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(crate) enum ToolOutcome {
    ApprovalRequired {
        request: ApprovalRequest,
    },
    Done {
        /// What the model receives as the tool result.
        content: String,
        /// Files the call created or changed, for open and reveal buttons.
        #[serde(skip_serializing_if = "Vec::is_empty")]
        files: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        exit_code: Option<i32>,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        timed_out: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
    },
}

fn done(content: String) -> ToolOutcome {
    ToolOutcome::Done {
        content,
        files: Vec::new(),
        exit_code: None,
        timed_out: false,
        duration_ms: None,
    }
}

fn string_arg<'a>(arguments: &'a Value, key: &str) -> Option<&'a str> {
    arguments.get(key).and_then(Value::as_str)
}

fn required<'a>(arguments: &'a Value, key: &str) -> Result<&'a str, AppError> {
    string_arg(arguments, key)
        .ok_or_else(|| AppError::validation(format!("missing required string argument: {key}")))
}

fn number_arg(arguments: &Value, key: &str) -> Option<u64> {
    arguments.get(key).and_then(|value| {
        value
            .as_u64()
            .or_else(|| {
                value
                    .as_f64()
                    .filter(|number| *number >= 0.0)
                    .map(|number| number as u64)
            })
            .or_else(|| value.as_str().and_then(|text| text.trim().parse().ok()))
    })
}

/// The path argument a tool acts on; commands act on their working folder.
fn target_argument(tool: Tool, arguments: &Value) -> Result<&str, AppError> {
    match tool {
        Tool::ListDirectory | Tool::FindFiles => Ok(string_arg(arguments, "path").unwrap_or(".")),
        Tool::RunCommand => Ok(string_arg(arguments, "cwd").unwrap_or(".")),
        Tool::ReadFile | Tool::WriteFile | Tool::EditFile => required(arguments, "path"),
    }
}

fn clip(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.to_owned();
    }
    let end = text.floor_char_boundary(limit);
    format!("{}…", &text[..end])
}

fn approval_description(
    tool: Tool,
    arguments: &Value,
    request: &ApprovalRequest,
    keep: Option<&session_rules::Rule>,
) -> String {
    let mut text = format!("{}\n", tool.label());
    if request.outside {
        text.push_str("OUTSIDE the conversation's work folder\n");
    }
    match tool {
        Tool::RunCommand => {
            text.push_str(&format!("Folder: {}\n\nCommand:\n", request.path));
            text.push_str(&clip(
                string_arg(arguments, "command").unwrap_or_default(),
                MAX_PREVIEW_BYTES,
            ));
            text.push_str("\n\nCommands can change files anywhere this account can.");
        }
        Tool::WriteFile => {
            text.push_str(&format!(
                "{}: {}\n",
                if request.exists { "Replace" } else { "Create" },
                request.path
            ));
            let content = string_arg(arguments, "content").unwrap_or_default();
            text.push_str(&format!("{} bytes\n\n", content.len()));
            text.push_str(&clip(content, MAX_PREVIEW_BYTES));
        }
        Tool::EditFile => {
            text.push_str(&format!("File: {}\n\nReplace:\n", request.path));
            text.push_str(&clip(
                string_arg(arguments, "old_string").unwrap_or_default(),
                MAX_PREVIEW_BYTES / 2,
            ));
            text.push_str("\n\nWith:\n");
            text.push_str(&clip(
                string_arg(arguments, "new_string").unwrap_or_default(),
                MAX_PREVIEW_BYTES / 2,
            ));
        }
        Tool::ListDirectory | Tool::ReadFile | Tool::FindFiles => {
            text.push_str(&format!("Path: {}\n", request.path));
        }
    }
    match keep {
        Some(rule) => text.push_str(&format!(
            "\n\nAllow this call, and for the rest of this conversation (until it is deleted or AioLM closes) keep {}?",
            rule.describe()
        )),
        None => text.push_str("\n\nAllow this one-time call?"),
    }
    text
}

/// The user's answer on the in-app card.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Approval {
    /// The card was approved; the native prompt still asks.
    pub(crate) confirmed: bool,
    /// The user chose to keep allowing calls like this one in the conversation.
    pub(crate) keep: bool,
}

/// Which reply a call belongs to, so its writes can be undone with the reply.
#[derive(Clone, Copy)]
pub(crate) struct Reply<'a> {
    pub(crate) checkpoints: &'static checkpoints::Checkpoints,
    pub(crate) turn: &'a str,
}

/// Run one model tool call for `thread`. A call that needs approval still
/// asks natively before it runs, unless a rule the user kept covers it.
/// With `turn`, writes and edits are recorded for undo under that reply.
pub(crate) async fn call<F, Fut>(
    thread: &str,
    name: &str,
    arguments: Value,
    call_id: &str,
    turn: Option<&str>,
    approval: Approval,
    confirm: F,
) -> Result<ToolOutcome, AppError>
where
    F: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = Result<bool, String>>,
{
    let reply = match turn {
        Some(turn) => Some(Reply {
            checkpoints: checkpoints::store()?,
            turn,
        }),
        None => None,
    };
    call_in(
        access::store()?,
        thread,
        name,
        arguments,
        call_id,
        reply,
        approval,
        confirm,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn call_in<F, Fut>(
    store: &access::AccessStore,
    thread: &str,
    name: &str,
    arguments: Value,
    call_id: &str,
    reply: Option<Reply<'_>>,
    approval: Approval,
    confirm: F,
) -> Result<ToolOutcome, AppError>
where
    F: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = Result<bool, String>>,
{
    let (_registration, mut cancel) = crate::mcp::register_tool_call(call_id)?;
    let tool = Tool::parse(name)
        .ok_or_else(|| AppError::not_found(format!("unknown chat tool: {name}")))?;
    if !arguments.is_object() {
        return Err(AppError::validation("tool arguments must be a JSON object"));
    }
    let workspace = store.workspace(thread)?.ok_or_else(|| {
        AppError::validation("this conversation has no work folder; start a conversation in a project to use file tools")
    })?;
    let target = target_argument(tool, &arguments)?.to_owned();
    let (resolved, exists) = {
        let workspace = workspace.clone();
        tokio::task::spawn_blocking(move || {
            let root = workspace.comparable_root();
            let resolved = paths::resolve(&root, &target, std::env::home_dir().as_deref())?;
            let exists = resolved.path.exists();
            Ok::<_, AppError>((resolved, exists))
        })
        .await
        .map_err(|error| AppError::internal(format!("tool task failed: {error}")))??
    };
    let rule_call = session_rules::Call {
        access: tool.access(),
        target: &resolved.path,
        inside: resolved.inside,
        command: (tool == Tool::RunCommand)
            .then(|| string_arg(&arguments, "command"))
            .flatten(),
    };
    let kept = store.rules().allows(thread, &rule_call);
    if needs_approval(workspace.mode, tool.access(), resolved.inside) && !kept {
        let keep = session_rules::rule_for(&rule_call, std::env::home_dir().as_deref());
        let request = ApprovalRequest {
            access: tool.access(),
            path: paths::display(&resolved.path),
            outside: !resolved.inside,
            exists,
            mode: workspace.mode,
            keep: keep.as_ref().map(session_rules::Rule::offer),
        };
        if !approval.confirmed {
            return Ok(ToolOutcome::ApprovalRequired { request });
        }
        // The rule is worked out here again, never taken from the page.
        let keep = keep.filter(|_| approval.keep);
        let description = approval_description(tool, &arguments, &request, keep.as_ref());
        let approved = cancel
            .guard(tokio::time::timeout(APPROVAL_TIMEOUT, confirm(description)))
            .await?
            .map_err(|_| AppError::timeout("tool approval timed out"))?
            .map_err(AppError::unavailable)?;
        if !approved {
            return Err(AppError::denied("the tool call was declined"));
        }
        if cancel.is_cancelled() {
            return Err(AppError::cancelled("tool call cancelled"));
        }
        if let Some(rule) = keep {
            store.rules().add(thread, rule);
        }
    }
    let undo = reply.map(|reply| (thread, reply));
    execute(tool, &arguments, resolved.path, undo, &mut cancel).await
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, AppError> + Send + 'static,
) -> Result<T, AppError> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| AppError::internal(format!("tool task failed: {error}")))?
}

/// Keep a copy of `path` for undo before a write changes it. Without a copy
/// the write does not happen, so a reply never changes what it cannot undo.
async fn before_write(
    undo: Option<(&str, Reply<'_>)>,
    path: &std::path::Path,
) -> Result<(), AppError> {
    let Some((thread, reply)) = undo else {
        return Ok(());
    };
    let (thread, turn, path) = (thread.to_owned(), reply.turn.to_owned(), path.to_owned());
    let checkpoints = reply.checkpoints;
    blocking(move || checkpoints.before_change(&thread, &turn, &path)).await
}

/// Note what a write left in `path`. The write already happened, so a
/// failure here only means undo will leave this file alone.
async fn after_write(undo: Option<(&str, Reply<'_>)>, path: &std::path::Path) {
    let Some((thread, reply)) = undo else {
        return;
    };
    let (thread, turn, path) = (thread.to_owned(), reply.turn.to_owned(), path.to_owned());
    let checkpoints = reply.checkpoints;
    let _ = blocking(move || checkpoints.after_change(&thread, &turn, &path)).await;
}

async fn execute(
    tool: Tool,
    arguments: &Value,
    path: PathBuf,
    undo: Option<(&str, Reply<'_>)>,
    cancel: &mut crate::mcp::CallCancel,
) -> Result<ToolOutcome, AppError> {
    let shown = paths::display(&path);
    match tool {
        Tool::ListDirectory => {
            let content = blocking(move || files::list_directory(&path)).await?;
            Ok(done(format!("{shown}\n{content}")))
        }
        Tool::ReadFile => {
            let (offset, limit) = (
                number_arg(arguments, "offset"),
                number_arg(arguments, "limit"),
            );
            Ok(done(
                blocking(move || files::read_file(&path, offset, limit)).await?,
            ))
        }
        Tool::FindFiles => {
            let pattern = string_arg(arguments, "pattern").map(str::to_owned);
            let query = string_arg(arguments, "query").map(str::to_owned);
            if !path.exists() {
                return Ok(done("(no matches)\n".to_owned()));
            }
            Ok(done(
                blocking(move || files::find_files(&path, pattern.as_deref(), query.as_deref()))
                    .await?,
            ))
        }
        Tool::WriteFile => {
            let content = required(arguments, "content")?.to_owned();
            before_write(undo, &path).await?;
            let target = path.clone();
            let report = blocking(move || files::write_file(&target, &content)).await?;
            after_write(undo, &path).await;
            Ok(ToolOutcome::Done {
                content: format!(
                    "{} {shown} ({} bytes).",
                    if report.created {
                        "Created"
                    } else {
                        "Replaced"
                    },
                    report.bytes
                ),
                files: vec![shown],
                exit_code: None,
                timed_out: false,
                duration_ms: None,
            })
        }
        Tool::EditFile => {
            let old = required(arguments, "old_string")?.to_owned();
            let new = string_arg(arguments, "new_string")
                .unwrap_or_default()
                .to_owned();
            let replace_all = arguments
                .get("replace_all")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            before_write(undo, &path).await?;
            let target = path.clone();
            let count =
                blocking(move || files::edit_file(&target, &old, &new, replace_all)).await?;
            after_write(undo, &path).await;
            Ok(ToolOutcome::Done {
                content: format!("Edited {shown}: replaced {count} occurrence(s)."),
                files: vec![shown],
                exit_code: None,
                timed_out: false,
                duration_ms: None,
            })
        }
        Tool::RunCommand => {
            let command = required(arguments, "command")?;
            let timeout = number_arg(arguments, "timeout_seconds");
            let report = command::run(command, &path, timeout, cancel).await?;
            Ok(ToolOutcome::Done {
                content: command::describe(&report),
                files: Vec::new(),
                exit_code: report.exit_code,
                timed_out: report.timed_out,
                duration_ms: Some(report.duration_ms),
            })
        }
    }
}

/// Describe a raise of the access mode for its native confirmation.
pub(crate) fn mode_raise_description(mode: AccessMode, folder: &str) -> String {
    match mode {
        AccessMode::Full => format!(
            "Allow this conversation to read, write and run commands ANYWHERE on this computer without asking?\n\nWork folder: {folder}\n\nThe model's tool calls will run immediately, including outside the work folder. This lasts until AioLM quits or you lower the mode."
        ),
        AccessMode::Workspace => format!(
            "Allow this conversation to write files and run commands in its work folder without asking?\n\nWork folder: {folder}\n\nCommands can still change files outside the folder. Calls that name paths outside it will still ask."
        ),
        AccessMode::Ask => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn every_tool_name_maps_to_its_access_kind() {
        for (name, access) in [
            ("aiolm_list_directory", Access::Read),
            ("aiolm_read_file", Access::Read),
            ("aiolm_find_files", Access::Read),
            ("aiolm_write_file", Access::Write),
            ("aiolm_edit_file", Access::Write),
            ("aiolm_run_command", Access::Execute),
        ] {
            assert_eq!(Tool::parse(name).unwrap().access(), access, "{name}");
        }
        assert!(Tool::parse("aiolm_read_skill").is_none());
    }

    #[test]
    fn numbers_are_accepted_as_integers_floats_or_text() {
        let arguments = json!({"a": 5, "b": 7.0, "c": "9", "d": -1, "e": "x"});
        assert_eq!(number_arg(&arguments, "a"), Some(5));
        assert_eq!(number_arg(&arguments, "b"), Some(7));
        assert_eq!(number_arg(&arguments, "c"), Some(9));
        assert_eq!(number_arg(&arguments, "d"), None);
        assert_eq!(number_arg(&arguments, "e"), None);
    }

    struct Fixture {
        home: PathBuf,
        folder: PathBuf,
        store: access::AccessStore,
        checkpoints: &'static checkpoints::Checkpoints,
    }

    impl Fixture {
        fn new() -> Self {
            let home =
                std::env::temp_dir().join(format!("aiolm-chat-tools-{}", uuid::Uuid::new_v4()));
            let folder = home.join("project");
            std::fs::create_dir_all(&folder).unwrap();
            let store = access::AccessStore::open(home.clone());
            // These tests start from ask mode; workspace mode is set where a test needs it.
            store.set_new_project_mode(access::AccessMode::Ask).unwrap();
            let project = store.add_project(&folder).unwrap();
            store.start_in_project("t", &project.id).unwrap();
            let checkpoints = Box::leak(Box::new(checkpoints::Checkpoints::open(&home)));
            Self {
                home,
                folder,
                store,
                checkpoints,
            }
        }

        fn reply(&self) -> Option<Reply<'static>> {
            Some(Reply {
                checkpoints: self.checkpoints,
                turn: "r1",
            })
        }

        async fn call(
            &self,
            name: &str,
            arguments: Value,
            confirmed: bool,
            answer: Option<bool>,
        ) -> Result<ToolOutcome, AppError> {
            let approval = Approval {
                confirmed,
                keep: false,
            };
            call_in(&self.store, "t", name, arguments, &uuid::Uuid::new_v4().to_string(), self.reply(), approval, |_| async move {
                answer.ok_or_else(|| "this call must not ask natively".to_owned())
            })
            .await
        }

        /// Approves on the card with "keep allowing" and answers the native
        /// prompt with `answer`, returning what the prompt said.
        async fn keep(
            &self,
            name: &str,
            arguments: Value,
            answer: bool,
        ) -> (Result<ToolOutcome, AppError>, String) {
            let asked = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
            let seen = asked.clone();
            let approval = Approval {
                confirmed: true,
                keep: true,
            };
            let outcome = call_in(
                &self.store,
                "t",
                name,
                arguments,
                &uuid::Uuid::new_v4().to_string(),
                self.reply(),
                approval,
                |description| async move {
                    *seen.lock().unwrap() = description;
                    Ok(answer)
                },
            )
            .await;
            let asked = asked.lock().unwrap().clone();
            (outcome, asked)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.home);
        }
    }

    fn content(outcome: ToolOutcome) -> String {
        match outcome {
            ToolOutcome::Done { content, .. } => content,
            ToolOutcome::ApprovalRequired { .. } => panic!("expected a finished call"),
        }
    }

    #[tokio::test]
    async fn reads_inside_the_folder_run_without_asking_in_ask_mode() {
        let fixture = Fixture::new();
        std::fs::write(fixture.folder.join("a.txt"), "hello\n").unwrap();
        let read = fixture
            .call("aiolm_read_file", json!({"path": "a.txt"}), false, None)
            .await
            .unwrap();
        assert_eq!(content(read), "     1\thello\n");
    }

    #[tokio::test]
    async fn a_write_in_ask_mode_waits_for_both_approvals() {
        let fixture = Fixture::new();
        let arguments = json!({"path": "out/b.txt", "content": "made"});
        let pending = fixture
            .call("aiolm_write_file", arguments.clone(), false, None)
            .await
            .unwrap();
        let ToolOutcome::ApprovalRequired { request } = pending else {
            panic!("expected approval")
        };
        assert!(!request.outside);
        assert!(!request.exists);
        assert!(
            !fixture.folder.join("out").exists(),
            "nothing is written before approval"
        );

        let declined = fixture
            .call("aiolm_write_file", arguments.clone(), true, Some(false))
            .await
            .unwrap_err();
        assert_eq!(declined.kind, crate::error::ErrorKind::Denied);
        assert!(!fixture.folder.join("out").exists());

        let ToolOutcome::Done { files, .. } = fixture
            .call("aiolm_write_file", arguments, true, Some(true))
            .await
            .unwrap()
        else {
            panic!("expected a finished write")
        };
        assert_eq!(
            std::fs::read_to_string(fixture.folder.join("out/b.txt")).unwrap(),
            "made"
        );
        assert_eq!(files.len(), 1);
    }

    #[tokio::test]
    async fn workspace_mode_runs_inside_the_folder_and_still_asks_outside() {
        let fixture = Fixture::new();
        fixture.store.set_mode("t", AccessMode::Workspace).unwrap();
        fixture
            .call(
                "aiolm_write_file",
                json!({"path": "c.txt", "content": "x"}),
                false,
                None,
            )
            .await
            .unwrap();
        assert!(fixture.folder.join("c.txt").is_file());
        let outside = fixture.home.join("elsewhere.txt");
        std::fs::write(&outside, "secret").unwrap();
        let pending = fixture
            .call(
                "aiolm_read_file",
                json!({"path": outside.display().to_string()}),
                false,
                None,
            )
            .await
            .unwrap();
        let ToolOutcome::ApprovalRequired { request } = pending else {
            panic!("expected approval")
        };
        assert!(request.outside);
        let read = fixture
            .call(
                "aiolm_read_file",
                json!({"path": "../elsewhere.txt"}),
                true,
                Some(true),
            )
            .await
            .unwrap();
        assert!(content(read).contains("secret"));
    }

    #[tokio::test]
    async fn a_kept_read_folder_stops_asking_only_for_reads_there_and_only_in_this_conversation() {
        let fixture = Fixture::new();
        let notes = fixture.home.join("notes");
        std::fs::create_dir_all(&notes).unwrap();
        std::fs::write(notes.join("a.md"), "first").unwrap();
        std::fs::write(notes.join("b.md"), "second").unwrap();
        let read = |name: &str| json!({"path": notes.join(name).display().to_string()});
        let ToolOutcome::ApprovalRequired { request } = fixture
            .call("aiolm_read_file", read("a.md"), false, None)
            .await
            .unwrap()
        else {
            panic!("expected approval")
        };
        let notes_shown = paths::display(&notes.canonicalize().unwrap());
        assert_eq!(
            request.keep,
            Some(session_rules::RuleOffer::ReadFolder {
                path: notes_shown.clone()
            })
        );

        // Declined natively: nothing is kept.
        let (declined, _) = fixture.keep("aiolm_read_file", read("a.md"), false).await;
        assert_eq!(declined.unwrap_err().kind, crate::error::ErrorKind::Denied);
        assert!(matches!(
            fixture
                .call("aiolm_read_file", read("b.md"), false, None)
                .await
                .unwrap(),
            ToolOutcome::ApprovalRequired { .. }
        ));

        let (kept, asked) = fixture.keep("aiolm_read_file", read("a.md"), true).await;
        assert!(content(kept.unwrap()).contains("first"));
        assert!(
            asked.contains(&notes_shown) && asked.contains("rest of this conversation"),
            "{asked}"
        );
        assert!(content(
            fixture
                .call("aiolm_read_file", read("b.md"), false, None)
                .await
                .unwrap()
        )
        .contains("second"));
        // Writes there still ask, and so does another conversation.
        assert!(matches!(
            fixture
                .call(
                    "aiolm_write_file",
                    json!({"path": notes.join("c.md").display().to_string(), "content": "x"}),
                    false,
                    None
                )
                .await
                .unwrap(),
            ToolOutcome::ApprovalRequired { .. }
        ));
        let project = fixture.store.projects()[0].id.clone();
        fixture.store.start_in_project("u", &project).unwrap();
        let other = call_in(
            &fixture.store,
            "u",
            "aiolm_read_file",
            read("b.md"),
            "x",
            None,
            Approval::default(),
            |_| async { Err::<bool, String>("must not ask".to_owned()) },
        )
        .await
        .unwrap();
        assert!(matches!(other, ToolOutcome::ApprovalRequired { .. }));

        // Deleting the conversation drops what it kept.
        fixture.store.forget("t").unwrap();
        fixture.store.start_in_project("t", &project).unwrap();
        assert!(matches!(
            fixture
                .call("aiolm_read_file", read("b.md"), false, None)
                .await
                .unwrap(),
            ToolOutcome::ApprovalRequired { .. }
        ));
    }

    #[tokio::test]
    async fn a_kept_command_prefix_stops_asking_for_that_command_family_only() {
        let fixture = Fixture::new();
        let ToolOutcome::ApprovalRequired { request } = fixture
            .call(
                "aiolm_run_command",
                json!({"command": "git --version"}),
                false,
                None,
            )
            .await
            .unwrap()
        else {
            panic!("expected approval")
        };
        assert_eq!(
            request.keep,
            Some(session_rules::RuleOffer::Command {
                prefix: "git --version".to_owned(),
                exact: true
            })
        );
        let (_, asked) = fixture
            .keep(
                "aiolm_run_command",
                json!({"command": "git --version"}),
                true,
            )
            .await;
        assert!(asked.contains("running exactly: git --version"), "{asked}");
        fixture
            .call(
                "aiolm_run_command",
                json!({"command": "git --version"}),
                false,
                None,
            )
            .await
            .unwrap();
        for other in ["git --version --build-options", "git --version; whoami"] {
            assert!(
                matches!(
                    fixture
                        .call("aiolm_run_command", json!({"command": other}), false, None)
                        .await
                        .unwrap(),
                    ToolOutcome::ApprovalRequired { .. }
                ),
                "{other}"
            );
        }
        // Without "keep allowing", a native approval is for that one call.
        fixture
            .call(
                "aiolm_run_command",
                json!({"command": "git help -g"}),
                true,
                Some(true),
            )
            .await
            .unwrap();
        assert!(matches!(
            fixture
                .call(
                    "aiolm_run_command",
                    json!({"command": "git help -g"}),
                    false,
                    None
                )
                .await
                .unwrap(),
            ToolOutcome::ApprovalRequired { .. }
        ));
    }

    #[tokio::test]
    async fn a_reply_s_writes_and_edits_can_be_undone() {
        let fixture = Fixture::new();
        fixture.store.set_mode("t", AccessMode::Workspace).unwrap();
        std::fs::write(fixture.folder.join("a.txt"), "one\n").unwrap();
        fixture
            .call(
                "aiolm_edit_file",
                json!({"path": "a.txt", "old_string": "one", "new_string": "two"}),
                false,
                None,
            )
            .await
            .unwrap();
        fixture
            .call(
                "aiolm_write_file",
                json!({"path": "made.txt", "content": "new"}),
                false,
                None,
            )
            .await
            .unwrap();
        // A failed edit changes nothing, so it adds nothing to undo.
        assert!(fixture
            .call(
                "aiolm_edit_file",
                json!({"path": "a.txt", "old_string": "absent", "new_string": "x"}),
                false,
                None,
            )
            .await
            .is_err());
        let preview = fixture.checkpoints.preview("t", "r1").unwrap();
        assert_eq!(preview.len(), 2);
        fixture.checkpoints.undo("t", "r1", false).unwrap();
        assert_eq!(
            std::fs::read_to_string(fixture.folder.join("a.txt")).unwrap(),
            "one\n"
        );
        assert!(!fixture.folder.join("made.txt").exists());
    }

    #[tokio::test]
    async fn full_mode_runs_outside_the_folder_without_asking() {
        let fixture = Fixture::new();
        fixture.store.set_mode("t", AccessMode::Full).unwrap();
        let outside = fixture.home.join("free.txt");
        fixture
            .call(
                "aiolm_write_file",
                json!({"path": outside.display().to_string(), "content": "y"}),
                false,
                None,
            )
            .await
            .unwrap();
        assert_eq!(std::fs::read_to_string(outside).unwrap(), "y");
    }

    #[tokio::test]
    async fn a_conversation_without_a_folder_has_no_file_tools() {
        let home =
            std::env::temp_dir().join(format!("aiolm-chat-nofolder-{}", uuid::Uuid::new_v4()));
        let store = access::AccessStore::open(home.clone());
        let error = call_in(
            &store,
            "s",
            "aiolm_list_directory",
            json!({}),
            &uuid::Uuid::new_v4().to_string(),
            None,
            Approval::default(),
            |_| async { Err::<bool, String>("must not ask".to_owned()) },
        )
        .await
        .unwrap_err();
        assert_eq!(error.kind, crate::error::ErrorKind::Validation);
        assert!(
            !home.exists(),
            "nothing is created for a conversation without a folder"
        );
    }

    #[tokio::test]
    async fn unknown_tools_and_non_object_arguments_are_refused() {
        let fixture = Fixture::new();
        assert_eq!(
            fixture
                .call("aiolm_format_disk", json!({}), true, None)
                .await
                .unwrap_err()
                .kind,
            crate::error::ErrorKind::NotFound
        );
        assert_eq!(
            fixture
                .call("aiolm_read_file", json!([1]), true, None)
                .await
                .unwrap_err()
                .kind,
            crate::error::ErrorKind::Validation
        );
        assert_eq!(
            fixture
                .call("aiolm_read_file", json!({}), true, None)
                .await
                .unwrap_err()
                .kind,
            crate::error::ErrorKind::Validation
        );
    }

    #[test]
    fn approval_text_names_the_target_and_flags_paths_outside_the_folder() {
        let request = ApprovalRequest {
            access: Access::Execute,
            path: "C:\\work".to_owned(),
            outside: true,
            exists: true,
            mode: AccessMode::Ask,
            keep: None,
        };
        let text = approval_description(
            Tool::RunCommand,
            &json!({"command": "npm test"}),
            &request,
            None,
        );
        assert!(text.contains("one-time"));
        assert!(text.contains("OUTSIDE"));
        assert!(text.contains("npm test"));
        assert!(text.contains("C:\\work"));
        let long = "x".repeat(10_000);
        let write = approval_description(
            Tool::WriteFile,
            &json!({"content": long}),
            &ApprovalRequest {
                outside: false,
                exists: false,
                ..request
            },
            None,
        );
        assert!(write.contains("Create: C:\\work"));
        assert!(write.len() < 3_000);
    }
}
