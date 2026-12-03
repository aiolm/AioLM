// Local MCP stdio client with explicit per-call approval.
use crate::error::{AppError, ErrorKind};
use crate::procutil::{OwnedTask, TransientChild};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout};
use tokio::time::timeout;

const MCP_FILE: &str = "mcp-servers.json";
const LAUNCH_APPROVAL_FILE: &str = "mcp-launch-approvals.json";
const RPC_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_RPC_LINE: usize = 1024 * 1024;
// Pagination shares the per-response byte budget rather than multiplying it.
const MAX_TOOL_LIST_BYTES: usize = MAX_RPC_LINE;
const MAX_TOOL_LIST_PAGES: usize = 64;
const MAX_LISTED_TOOLS: usize = 4096;
const MAX_TOOL_ARGUMENT_BYTES: usize = 256 * 1024;
const MAX_APPROVAL_DESCRIPTION_BYTES: usize = 4096;
const APPROVAL_TRUNCATION_SUFFIX: &str = "\n…";
const PROTOCOL_VERSION: &str = "2024-11-05";
/// An unanswered approval must not hold its MCP server open indefinitely.
const APPROVAL_TIMEOUT: Duration = Duration::from_secs(120);
const TOOL_CALL_CANCELLED: &str = "MCP tool call cancelled";
const APPROVAL_TITLE: &str = "MCP tool approval required";

static LAUNCH_APPROVAL_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static CONFIG_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
static MCP_FILE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
static LAUNCH_APPROVAL_FILE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct McpServer {
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct McpTool {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(rename = "inputSchema", default)]
    pub input_schema: Value,
}

fn default_enabled() -> bool {
    true
}

fn contains_forbidden_control(value: &str) -> bool {
    value
        .chars()
        .any(|character| character == '\0' || character == '\r' || character == '\n')
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
}

fn validate_server(server: &McpServer) -> Result<(), AppError> {
    if !valid_id(&server.id) {
        return Err(AppError::validation(
            "MCP server id must contain only letters, numbers, '-' or '_'.",
        ));
    }
    if server.name.trim().is_empty() || server.name.len() > 80 {
        return Err(AppError::validation(
            "MCP server name must be between 1 and 80 characters.",
        ));
    }
    if server.command.trim().is_empty()
        || server.command.len() > 512
        || contains_forbidden_control(&server.command)
        || server
            .command
            .chars()
            .any(|character| matches!(character, '&' | '|' | ';' | '<' | '>'))
    {
        return Err(AppError::validation(
            "MCP command must be one executable path; shell operators are not allowed.",
        ));
    }
    if server.args.len() > 64
        || server
            .args
            .iter()
            .any(|argument| argument.len() > 4096 || contains_forbidden_control(argument))
    {
        return Err(AppError::validation(
            "MCP arguments must be at most 64 newline-free values.",
        ));
    }
    Ok(())
}

fn config_path() -> Result<PathBuf, AppError> {
    crate::home::resolve_aiolm_home()
        .map(|home| home.join(MCP_FILE))
        .map_err(AppError::validation)
}

async fn load_servers() -> Result<Vec<McpServer>, AppError> {
    let path = config_path()?;
    tokio::task::spawn_blocking(move || load_servers_from_path(&path))
        .await
        .map_err(|error| {
            AppError::new(
                if error.is_cancelled() {
                    ErrorKind::Cancelled
                } else {
                    ErrorKind::Internal
                },
                format!("MCP config load task failed: {error}"),
            )
        })?
}

fn load_servers_from_path(path: &Path) -> Result<Vec<McpServer>, AppError> {
    let _guard = MCP_FILE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            // Older saves briefly moved the live document aside. Recover the
            // most recent backup without discarding that recovery point.
            let Some(parent) = path.parent().filter(|parent| parent.is_dir()) else {
                return Ok(Vec::new());
            };
            let prefix = format!(
                "{}.backup-",
                path.file_name().unwrap_or_default().to_string_lossy()
            );
            let mut backups = std::fs::read_dir(parent)
                .map_err(|error| AppError::io("cannot inspect MCP backups", &error))?
                .filter_map(Result::ok)
                .filter(|entry| {
                    entry.file_name().to_string_lossy().starts_with(&prefix)
                        && entry.file_type().is_ok_and(|kind| kind.is_file())
                })
                .collect::<Vec<_>>();
            backups.sort_by_key(|entry| {
                entry
                    .metadata()
                    .and_then(|metadata| metadata.modified())
                    .ok()
            });
            let Some(backup) = backups.pop() else {
                return Ok(Vec::new());
            };
            let bytes = std::fs::read(backup.path())
                .map_err(|error| AppError::io("cannot read MCP backup", &error))?;
            let servers = decode_servers(&bytes)?;
            crate::config::atomic_write(path, &bytes).map_err(|mut error| {
                error.message = format!("cannot recover MCP config: {error}");
                error
            })?;
            return Ok(servers);
        }
        Err(error) => return Err(AppError::io("cannot read MCP config", &error)),
    };
    decode_servers(&bytes)
}

fn decode_servers(bytes: &[u8]) -> Result<Vec<McpServer>, AppError> {
    let servers: Vec<McpServer> = serde_json::from_slice(bytes)
        .map_err(|error| AppError::validation(format!("cannot parse MCP config: {error}")))?;
    for server in &servers {
        validate_server(server)?;
    }
    Ok(servers)
}

async fn save_servers(servers: &[McpServer]) -> Result<(), AppError> {
    save_servers_to_path(servers, config_path()?).await
}

async fn save_servers_to_path(servers: &[McpServer], path: PathBuf) -> Result<(), AppError> {
    for server in servers {
        validate_server(server)?;
    }
    let bytes = serde_json::to_vec_pretty(servers)
        .map_err(|error| AppError::internal(format!("cannot encode MCP config: {error}")))?;
    tokio::task::spawn_blocking(move || {
        let _guard = MCP_FILE_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        crate::config::atomic_write(&path, &bytes).map_err(|mut error| {
            error.message = format!("cannot save MCP config: {error}");
            error
        })
    })
    .await
    .map_err(|error| {
        AppError::new(
            if error.is_cancelled() {
                ErrorKind::Cancelled
            } else {
                ErrorKind::Internal
            },
            format!("MCP config save task failed: {error}"),
        )
    })?
}

fn config_lock() -> &'static tokio::sync::Mutex<()> {
    CONFIG_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn append_bounded_line(target: &mut Vec<u8>, bytes: &[u8]) -> Result<(), AppError> {
    if target.len().saturating_add(bytes.len()) > MAX_RPC_LINE {
        return Err(AppError::validation(
            "MCP response exceeded the 1 MiB safety limit",
        ));
    }
    target.extend_from_slice(bytes);
    Ok(())
}

fn inherited_environment() -> Vec<(std::ffi::OsString, std::ffi::OsString)> {
    // MCP servers are third-party executables. Do not hand them the complete
    // desktop process environment, which commonly contains API keys/tokens.
    const ALLOWED: &[&str] = &[
        "PATH",
        "SystemRoot",
        "SystemDrive",
        "WINDIR",
        "COMSPEC",
        "PATHEXT",
        "ProgramData",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramW6432",
        "CommonProgramFiles",
        "CommonProgramFiles(x86)",
        "CommonProgramW6432",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
        "PROCESSOR_ARCHITEW6432",
        "OS",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "HOME",
        "HOMEDRIVE",
        "HOMEPATH",
        "APPDATA",
        "LOCALAPPDATA",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
    ];
    ALLOWED
        .iter()
        .filter_map(|name| std::env::var_os(name).map(|value| ((*name).into(), value)))
        .collect()
}

struct LaunchContext {
    environment: Vec<(std::ffi::OsString, std::ffi::OsString)>,
    cwd: PathBuf,
}

impl LaunchContext {
    fn capture() -> Result<Self, AppError> {
        Ok(Self {
            environment: inherited_environment(),
            cwd: std::env::current_dir()
                .map_err(|error| AppError::io("cannot resolve MCP working directory", &error))?,
        })
    }

    fn fingerprint(&self, server: &McpServer) -> String {
        let mut hash = Sha256::new();
        fn field(hash: &mut Sha256, value: &[u8]) {
            hash.update((value.len() as u64).to_le_bytes());
            hash.update(value);
        }
        field(&mut hash, b"aiolm-mcp-launch-v1");
        field(&mut hash, server.command.as_bytes());
        hash.update((server.args.len() as u64).to_le_bytes());
        for argument in &server.args {
            field(&mut hash, argument.as_bytes());
        }
        hash.update((self.environment.len() as u64).to_le_bytes());
        for (name, value) in &self.environment {
            field(&mut hash, name.as_encoded_bytes());
            field(&mut hash, value.as_encoded_bytes());
        }
        field(&mut hash, self.cwd.as_os_str().as_encoded_bytes());
        format!("{:x}", hash.finalize())
    }
}

fn launch_approval_description(server: &McpServer, launch: &LaunchContext) -> String {
    // JSON preserves executable and argument boundaries without suggesting
    // that a shell interprets this command line.
    #[derive(Serialize)]
    struct CommandLine<'a> {
        executable: &'a str,
        arguments: &'a [String],
    }
    let command_line = serde_json::to_string(&CommandLine {
        executable: &server.command,
        arguments: &server.args,
    })
    .expect("strings serialize");
    let cwd = launch.cwd.to_string_lossy();
    bounded_approval_description(&[
        "Allow this MCP server executable to run?\nServer: ",
        &server.name,
        " (",
        &server.id,
        ")\nCommand line (executable and arguments): ",
        &command_line,
        "\nWorking directory: ",
        &cwd,
        "\n\nApproval is remembered for this command, arguments, environment and working directory.",
    ])
}

fn read_launch_approvals(path: &Path) -> Result<BTreeSet<String>, AppError> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| {
            AppError::validation(format!("cannot parse MCP launch approvals: {error}"))
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(BTreeSet::new()),
        Err(error) => Err(AppError::io("cannot read MCP launch approvals", &error)),
    }
}

async fn approve_launch<F, Fut>(
    path: &Path,
    fingerprint: String,
    approve: F,
) -> Result<(), AppError>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<bool, AppError>>,
{
    // Serialize read/approve/write so simultaneous first uses cannot discard
    // each other's approvals or present duplicate prompts.
    let _guard = LAUNCH_APPROVAL_LOCK.lock().await;
    let read_path = path.to_owned();
    let approvals = tokio::task::spawn_blocking(move || {
        let _guard = LAUNCH_APPROVAL_FILE_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        read_launch_approvals(&read_path)
    })
    .await
    .map_err(|error| {
        AppError::new(
            if error.is_cancelled() {
                ErrorKind::Cancelled
            } else {
                ErrorKind::Internal
            },
            format!("MCP approval load task failed: {error}"),
        )
    })??;
    if approvals.contains(&fingerprint) {
        return Ok(());
    }
    let approved = timeout(APPROVAL_TIMEOUT, approve())
        .await
        .map_err(|_| AppError::timeout("MCP server launch approval timed out"))??;
    if !approved {
        return Err(AppError::denied("MCP server launch rejected by the user"));
    }
    let write_path = path.to_owned();
    tokio::task::spawn_blocking(move || {
        // A cancelled caller's blocking write may still finish. Merge while
        // holding a synchronous file lock so that write cannot lose approvals.
        let _guard = LAUNCH_APPROVAL_FILE_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let mut approvals = read_launch_approvals(&write_path)?;
        approvals.insert(fingerprint);
        let bytes = serde_json::to_vec_pretty(&approvals).map_err(|error| {
            AppError::internal(format!("cannot encode MCP launch approvals: {error}"))
        })?;
        crate::config::atomic_write(&write_path, &bytes).map_err(|mut error| {
            error.message = format!("cannot save MCP launch approval: {error}");
            error
        })
    })
    .await
    .map_err(|error| {
        AppError::new(
            if error.is_cancelled() {
                ErrorKind::Cancelled
            } else {
                ErrorKind::Internal
            },
            format!("MCP approval save task failed: {error}"),
        )
    })?
}

async fn spawn_session(server: &McpServer) -> Result<McpSession, AppError> {
    let path = config_path()?.with_file_name(LAUNCH_APPROVAL_FILE);
    spawn_session_with_approval(server, &path, |description| async move {
        crate::native_confirm::confirm("MCP server launch approval required", &description)
            .await
            .map_err(AppError::unavailable)
    })
    .await
}

async fn spawn_session_with_approval<F, Fut>(
    server: &McpServer,
    approvals: &Path,
    approve: F,
) -> Result<McpSession, AppError>
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = Result<bool, AppError>>,
{
    if !server.enabled {
        return Err(AppError::busy("MCP server is disabled"));
    }
    validate_server(server)?;
    let launch = LaunchContext::capture()?;
    approve_launch(approvals, launch.fingerprint(server), || {
        approve(launch_approval_description(server, &launch))
    })
    .await?;
    let mut command = crate::procutil::tokio_command(&server.command);
    crate::procutil::configure_process_group(&mut command);
    command
        .args(&server.args)
        .env_clear()
        .envs(launch.environment)
        .current_dir(launch.cwd)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut child = TransientChild::spawn(&mut command).map_err(|error| {
        AppError::io(
            &format!("cannot start MCP server '{}'", server.name),
            &error,
        )
    })?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| AppError::internal("MCP server stdin was not captured"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| AppError::internal("MCP server stdout was not captured"))?;
    // Drained but discarded: an MCP server's stderr is diagnostic chatter,
    // not protocol traffic. The handle is still retained and joined in
    // `close_session` so the reader task cannot outlive the session it
    // belongs to.
    let stderr_drain = child.stderr.take().map(|mut stderr| {
        OwnedTask::from(tokio::spawn(async move {
            let mut buffer = [0_u8; 4096];
            loop {
                match stderr.read(&mut buffer).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
        }))
    });
    let mut session = McpSession {
        child,
        stdin,
        stdout: BufReader::new(stdout),
        stderr_drain,
        next_request_id: 2,
    };
    let initialized = async {
        send_message(
            &mut session.stdin,
            1,
            "initialize",
            json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "aiolm", "version": env!("CARGO_PKG_VERSION")}
            }),
        )
        .await?;
        let _ = read_response(&mut session.stdout, 1).await?;
        send_notification(&mut session.stdin, "notifications/initialized", json!({})).await
    }
    .await;
    if let Err(error) = initialized {
        close_session(session).await;
        return Err(error);
    }
    Ok(session)
}

struct McpSession {
    child: TransientChild,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    stderr_drain: Option<OwnedTask<()>>,
    next_request_id: u64,
}

impl McpSession {
    fn next_request_id(&mut self) -> u64 {
        let id = self.next_request_id;
        self.next_request_id += 1;
        id
    }
}

async fn send_message(
    stdin: &mut ChildStdin,
    id: u64,
    method: &str,
    params: Value,
) -> Result<(), AppError> {
    let message = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
    write_line(stdin, message).await
}

async fn send_notification(
    stdin: &mut ChildStdin,
    method: &str,
    params: Value,
) -> Result<(), AppError> {
    let message = json!({"jsonrpc": "2.0", "method": method, "params": params});
    write_line(stdin, message).await
}

async fn write_line(stdin: &mut ChildStdin, message: Value) -> Result<(), AppError> {
    let mut bytes = serde_json::to_vec(&message)
        .map_err(|error| AppError::internal(format!("cannot encode MCP request: {error}")))?;
    bytes.push(b'\n');
    timeout(RPC_TIMEOUT, async {
        stdin
            .write_all(&bytes)
            .await
            .map_err(|error| AppError::unavailable(format!("cannot write MCP request: {error}")))?;
        stdin
            .flush()
            .await
            .map_err(|error| AppError::unavailable(format!("cannot flush MCP request: {error}")))
    })
    .await
    .map_err(|_| AppError::timeout("MCP request write timed out after 15 seconds"))?
}

async fn read_bounded_line(
    reader: &mut BufReader<ChildStdout>,
) -> Result<Option<String>, AppError> {
    let mut bytes = Vec::new();
    loop {
        let buffer = reader
            .fill_buf()
            .await
            .map_err(|error| AppError::unavailable(format!("cannot read MCP response: {error}")))?;
        if buffer.is_empty() {
            if bytes.is_empty() {
                return Ok(None);
            }
            return String::from_utf8(bytes).map(Some).map_err(|error| {
                AppError::validation(format!("MCP response was not UTF-8: {error}"))
            });
        }
        let newline = buffer.iter().position(|byte| *byte == b'\n');
        let take = newline.map_or(buffer.len(), |index| index + 1);
        append_bounded_line(&mut bytes, &buffer[..take])?;
        reader.consume(take);
        if newline.is_some() {
            return String::from_utf8(bytes).map(Some).map_err(|error| {
                AppError::validation(format!("MCP response was not UTF-8: {error}"))
            });
        }
    }
}

async fn read_response(reader: &mut BufReader<ChildStdout>, id: u64) -> Result<Value, AppError> {
    read_response_with_size(reader, id)
        .await
        .map(|(result, _)| result)
}

async fn read_response_with_size(
    reader: &mut BufReader<ChildStdout>,
    id: u64,
) -> Result<(Value, usize), AppError> {
    let read = timeout(RPC_TIMEOUT, async {
        loop {
            let Some(line) = read_bounded_line(reader).await? else {
                return Err(AppError::unavailable(
                    "MCP server closed stdout before responding",
                ));
            };
            let mut message: Value = serde_json::from_str(&line).map_err(|error| {
                AppError::validation(format!("MCP returned invalid JSON: {error}"))
            })?;
            if message.get("id").and_then(Value::as_u64) != Some(id) {
                continue;
            }
            if let Some(error) = message.get("error") {
                return Err(AppError::internal(format!("MCP request failed: {error}")));
            }
            return Ok((
                message
                    .as_object_mut()
                    .and_then(|object| object.remove("result"))
                    .unwrap_or(Value::Null),
                line.len(),
            ));
        }
    })
    .await
    .map_err(|_| AppError::timeout("MCP request timed out after 15 seconds"))?;
    read
}

async fn close_session(mut session: McpSession) {
    // The Job object (Windows) or process group (Unix) owns the whole tree, so
    // one terminate reaches every descendant before the root is reaped.
    #[cfg(windows)]
    let process_tree = session.child.process_handle();
    session.child.terminate();
    let _ = session.child.wait().await;
    // Job termination can outlive the root's exit. Retain its process handles
    // and wait off the async worker until every captured member has exited.
    #[cfg(windows)]
    let _ =
        tokio::task::spawn_blocking(move || process_tree.wait_exited(Duration::from_secs(5))).await;
    // The child's stdio pipes close on exit, which lets this reader task
    // finish on its own; joining it here guarantees the task is gone before
    // the session is considered closed instead of leaking it indefinitely.
    if let Some(mut drain) = session.stderr_drain.take() {
        // A server may have passed stderr to a detached descendant. Do not let
        // that inherited pipe keep the caller waiting forever after shutdown.
        if timeout(Duration::from_secs(2), &mut drain).await.is_err() {
            drain.abort();
            let _ = drain.await;
        }
    }
}

pub async fn list() -> Result<Vec<McpServer>, AppError> {
    load_servers().await
}

pub async fn save(server: McpServer) -> Result<Vec<McpServer>, AppError> {
    let _config_guard = config_lock().lock().await;
    let mut servers = load_servers().await?;
    validate_server(&server)?;
    if let Some(existing) = servers
        .iter_mut()
        .find(|candidate| candidate.id == server.id)
    {
        *existing = server;
    } else {
        servers.push(server);
    }
    save_servers(&servers).await?;
    Ok(servers)
}

pub async fn remove(id: &str) -> Result<Vec<McpServer>, AppError> {
    if !valid_id(id) {
        return Err(AppError::validation("invalid MCP server id"));
    }
    let _config_guard = config_lock().lock().await;
    let mut servers = load_servers().await?;
    servers.retain(|server| server.id != id);
    save_servers(&servers).await?;
    Ok(servers)
}

pub async fn tools(id: &str) -> Result<Vec<McpTool>, AppError> {
    let server = load_servers()
        .await?
        .into_iter()
        .find(|server| server.id == id)
        .ok_or_else(|| AppError::not_found("MCP server was not found"))?;
    let mut session = spawn_session(&server).await?;
    let result = send_tools_request(&mut session).await;
    close_session(session).await;
    result?
        .into_iter()
        .map(|tool| {
            serde_json::from_value(tool).map_err(|error| {
                AppError::validation(format!("invalid MCP tool metadata: {error}"))
            })
        })
        .collect()
}

async fn send_tools_request(session: &mut McpSession) -> Result<Vec<Value>, AppError> {
    let mut tools = Vec::new();
    let mut cursor = None;
    let mut seen_cursors = BTreeSet::new();
    let mut bytes = 0_usize;
    for _ in 0..MAX_TOOL_LIST_PAGES {
        let id = session.next_request_id();
        let params = cursor
            .as_ref()
            .map_or_else(|| json!({}), |cursor| json!({"cursor": cursor}));
        send_message(&mut session.stdin, id, "tools/list", params).await?;
        let (mut result, response_bytes) = read_response_with_size(&mut session.stdout, id).await?;
        bytes = bytes.saturating_add(response_bytes);
        if bytes > MAX_TOOL_LIST_BYTES {
            return Err(AppError::validation(
                "MCP tools/list exceeded the 1 MiB aggregate safety limit",
            ));
        }
        let page = result
            .as_object_mut()
            .and_then(|object| object.remove("tools"))
            .and_then(|tools| match tools {
                Value::Array(tools) => Some(tools),
                _ => None,
            })
            .ok_or_else(|| AppError::validation("MCP tools/list returned no tools array"))?;
        if tools.len().saturating_add(page.len()) > MAX_LISTED_TOOLS {
            return Err(AppError::validation(
                "MCP tools/list exceeded the 4096 tool safety limit",
            ));
        }
        tools.extend(page);
        match result.get("nextCursor") {
            None | Some(Value::Null) => return Ok(tools),
            Some(Value::String(next)) => {
                if !seen_cursors.insert(next.clone()) {
                    return Err(AppError::validation(
                        "MCP tools/list repeated a pagination cursor",
                    ));
                }
                cursor = Some(next.clone());
            }
            Some(_) => {
                return Err(AppError::validation(
                    "MCP tools/list returned an invalid pagination cursor",
                ));
            }
        }
    }
    Err(AppError::validation(
        "MCP tools/list exceeded the 64 page safety limit",
    ))
}

fn validate_tool_arguments(schema: &Value, arguments: &Value) -> Result<(), AppError> {
    let Some(schema) = schema.as_object() else {
        return Ok(());
    };
    let Some(arguments) = arguments.as_object() else {
        return Err(AppError::validation(
            "MCP tool arguments must be a JSON object",
        ));
    };
    if let Some(required) = schema.get("required").and_then(Value::as_array) {
        for field in required.iter().filter_map(Value::as_str) {
            if !arguments.contains_key(field) {
                return Err(AppError::validation(format!(
                    "MCP tool argument '{field}' is required"
                )));
            }
        }
    }
    if let Some(properties) = schema.get("properties").and_then(Value::as_object) {
        for (field, value) in arguments {
            let Some(expected) = properties
                .get(field)
                .and_then(Value::as_object)
                .and_then(|property| property.get("type"))
                .and_then(Value::as_str)
            else {
                continue;
            };
            let valid = match expected {
                "string" => value.is_string(),
                "number" => value.is_number(),
                "integer" => value.as_i64().is_some() || value.as_u64().is_some(),
                "boolean" => value.is_boolean(),
                "object" => value.is_object(),
                "array" => value.is_array(),
                "null" => value.is_null(),
                _ => true,
            };
            if !valid {
                return Err(AppError::validation(format!(
                    "MCP tool argument '{field}' must be {expected}"
                )));
            }
        }
    }
    Ok(())
}

fn push_bounded(output: &mut String, value: &str, limit: usize) -> bool {
    let remaining = limit.saturating_sub(output.len());
    let take = value.floor_char_boundary(value.len().min(remaining));
    output.push_str(&value[..take]);
    take == value.len()
}

fn tool_approval_description(server: &McpServer, name: &str, serialized: &str) -> String {
    let parts = [
        "Server: ",
        server.name.as_str(),
        " (",
        server.id.as_str(),
        ")\nTool: ",
        name,
        "\nArguments: ",
        serialized,
        "\n\nAllow this one-time MCP tool call?",
    ];
    bounded_approval_description(&parts)
}

fn bounded_approval_description(parts: &[&str]) -> String {
    let full_len: usize = parts.iter().map(|part| part.len()).sum();
    if full_len <= MAX_APPROVAL_DESCRIPTION_BYTES {
        let mut description = String::with_capacity(full_len);
        for part in parts {
            description.push_str(part);
        }
        return description;
    }

    let limit = MAX_APPROVAL_DESCRIPTION_BYTES.saturating_sub(APPROVAL_TRUNCATION_SUFFIX.len());
    let mut bounded = String::with_capacity(MAX_APPROVAL_DESCRIPTION_BYTES);
    for part in parts {
        if !push_bounded(&mut bounded, part, limit) {
            break;
        }
    }
    bounded.push_str(APPROVAL_TRUNCATION_SUFFIX);
    bounded
}

async fn confirm_tool_call(
    server: &McpServer,
    name: &str,
    serialized: &str,
) -> Result<(), AppError> {
    let description = tool_approval_description(server, name, serialized);
    let approved = crate::native_confirm::confirm(APPROVAL_TITLE, &description)
        .await
        .map_err(AppError::unavailable)?;
    if approved {
        Ok(())
    } else {
        Err(AppError::denied("MCP tool call rejected by the user"))
    }
}

/// Run one approved tool call. With a caller-chosen `call_id` it can be
/// stopped through [`cancel_tool_call`]; the id is registered before any other
/// work, so a Stop can never fall between registration and the first await.
pub async fn call_tool_with_id(
    id: &str,
    name: &str,
    arguments: Value,
    call_id: Option<&str>,
) -> Result<Value, AppError> {
    // A call without a caller id still registers under a private one, so
    // shutdown can cancel it like any other.
    let call_id = call_id
        .map(str::to_owned)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let (_registration, mut cancel) = register_tool_call(&call_id)?;
    if name.is_empty() || name.len() > 256 || contains_forbidden_control(name) {
        return Err(AppError::validation("invalid MCP tool name"));
    }
    if !arguments.is_object() {
        return Err(AppError::validation(
            "MCP tool arguments must be a JSON object",
        ));
    }
    let serialized_arguments = serde_json::to_string(&arguments).map_err(|error| {
        AppError::internal(format!("cannot encode MCP tool arguments: {error}"))
    })?;
    if serialized_arguments.len() > MAX_TOOL_ARGUMENT_BYTES {
        return Err(AppError::validation(
            "MCP tool arguments exceed the 256 KiB safety limit",
        ));
    }
    let server = cancel
        .guard(load_servers())
        .await??
        .into_iter()
        .find(|server| server.id == id)
        .ok_or_else(|| AppError::not_found("MCP server was not found"))?;
    run_tool_call(
        spawn_session(&server),
        name,
        &arguments,
        cancel,
        || confirm_tool_call(&server, name, &serialized_arguments),
        APPROVAL_TIMEOUT,
    )
    .await
}

/// Run one approved tool call on its own session. Cancellation drops the
/// pending step (spawn, RPC or the approval wait) and always reclaims the
/// session; a call cancelled before approval never sends `tools/call`.
async fn run_tool_call<F, Fut>(
    launch: impl Future<Output = Result<McpSession, AppError>>,
    name: &str,
    arguments: &Value,
    mut cancel: CallCancel,
    approve: F,
    approval_timeout: Duration,
) -> Result<Value, AppError>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<(), AppError>>,
{
    // A dropped spawn future still owns its TransientChild, which terminates
    // the process tree, so an early cancel needs no separate cleanup.
    let mut session = cancel.guard(launch).await??;
    let approval_cancel = cancel.clone();
    let work = async {
        let tool_list = send_tools_request(&mut session).await?;
        let tool = tool_list
            .iter()
            .find(|tool| tool.get("name").and_then(Value::as_str) == Some(name))
            .ok_or_else(|| {
                AppError::not_found(format!("MCP tool '{name}' is not declared by the server"))
            })?;
        if let Some(schema) = tool.get("inputSchema") {
            validate_tool_arguments(schema, arguments)?;
        }
        timeout(approval_timeout, approve())
            .await
            .map_err(|_| AppError::timeout("MCP tool approval timed out"))??;
        // The approval may have resolved in the same instant as a Stop; the
        // tool must not run once the caller has cancelled.
        if approval_cancel.is_cancelled() {
            return Err(AppError::cancelled(TOOL_CALL_CANCELLED));
        }
        let request_id = session.next_request_id();
        send_message(
            &mut session.stdin,
            request_id,
            "tools/call",
            json!({"name": name, "arguments": arguments}),
        )
        .await?;
        read_response(&mut session.stdout, request_id).await
    };
    let result = cancel.guard(work).await.and_then(|result| result);
    close_session(session).await;
    result
}

/// Cancellation state of one caller-identified tool call. A cancel that
/// arrives before its call registers leaves a short-lived tombstone, so the
/// two IPC requests may reach the backend in either order.
enum CallSlot {
    Active(tokio::sync::watch::Sender<bool>),
    Cancelled(std::time::Instant),
}

const CANCELLED_CALL_RETENTION: Duration = Duration::from_secs(60);
const MAX_CANCELLED_CALLS: usize = 256;
const MAX_ACTIVE_CALLS: usize = 32;

fn tool_calls() -> &'static std::sync::Mutex<HashMap<String, CallSlot>> {
    static CALLS: OnceLock<std::sync::Mutex<HashMap<String, CallSlot>>> = OnceLock::new();
    CALLS.get_or_init(Default::default)
}

fn prune_cancelled_calls(calls: &mut HashMap<String, CallSlot>, keep: usize) {
    let now = std::time::Instant::now();
    calls.retain(|_, slot| match slot {
        CallSlot::Active(_) => true,
        CallSlot::Cancelled(at) => now.duration_since(*at) < CANCELLED_CALL_RETENTION,
    });
    let mut tombstones = calls
        .iter()
        .filter_map(|(id, slot)| match slot {
            CallSlot::Cancelled(at) => Some((*at, id.clone())),
            CallSlot::Active(_) => None,
        })
        .collect::<Vec<_>>();
    if tombstones.len() > keep {
        tombstones.sort();
        for (_, id) in &tombstones[..tombstones.len() - keep] {
            calls.remove(id);
        }
    }
}

fn lock_tool_calls() -> std::sync::MutexGuard<'static, HashMap<String, CallSlot>> {
    tool_calls()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

/// Cancel the tool call registered under `call_id`, or the one that is about
/// to register under it.
pub fn cancel_tool_call(call_id: &str) -> Result<(), AppError> {
    if !valid_id(call_id) {
        return Err(AppError::validation("invalid MCP tool call id"));
    }
    record_cancel(&mut lock_tool_calls(), call_id);
    Ok(())
}

fn record_cancel(calls: &mut HashMap<String, CallSlot>, call_id: &str) {
    match calls.get(call_id) {
        Some(CallSlot::Active(sender)) => {
            sender.send_replace(true);
        }
        Some(CallSlot::Cancelled(_)) => {}
        None => {
            // Make room first, so the bound holds and this record is kept.
            prune_cancelled_calls(calls, MAX_CANCELLED_CALLS - 1);
            calls.insert(
                call_id.to_string(),
                CallSlot::Cancelled(std::time::Instant::now()),
            );
        }
    }
}

fn cancel_active_calls(calls: &HashMap<String, CallSlot>) {
    for slot in calls.values() {
        if let CallSlot::Active(sender) = slot {
            sender.send_replace(true);
        }
    }
}

/// Application shutdown: cancel every running tool call and withdraw any
/// approval prompt at once, without waiting for their tasks to be polled.
pub fn cancel_all_tool_calls() {
    cancel_active_calls(&lock_tool_calls());
    crate::native_confirm::dismiss_all();
}

/// Keeps a call id registered for exactly as long as its call runs.
struct CallRegistration(String);

impl Drop for CallRegistration {
    fn drop(&mut self) {
        let mut calls = lock_tool_calls();
        if matches!(calls.get(&self.0), Some(CallSlot::Active(_))) {
            calls.remove(&self.0);
        }
    }
}

fn register_tool_call(call_id: &str) -> Result<(CallRegistration, CallCancel), AppError> {
    if !valid_id(call_id) {
        return Err(AppError::validation("invalid MCP tool call id"));
    }
    let receiver = admit_call(&mut lock_tool_calls(), call_id)?;
    Ok((
        CallRegistration(call_id.to_string()),
        CallCancel(Some(receiver)),
    ))
}

fn admit_call(
    calls: &mut HashMap<String, CallSlot>,
    call_id: &str,
) -> Result<tokio::sync::watch::Receiver<bool>, AppError> {
    prune_cancelled_calls(calls, MAX_CANCELLED_CALLS);
    match calls.get(call_id) {
        Some(CallSlot::Active(_)) => Err(AppError::busy("MCP tool call id is already in use")),
        Some(CallSlot::Cancelled(_)) => {
            calls.remove(call_id);
            Err(AppError::cancelled(TOOL_CALL_CANCELLED))
        }
        None => {
            let active = calls
                .values()
                .filter(|slot| matches!(slot, CallSlot::Active(_)))
                .count();
            // Each running call owns an MCP server process.
            if active >= MAX_ACTIVE_CALLS {
                return Err(AppError::busy(
                    "too many MCP tool calls are already running",
                ));
            }
            let (sender, receiver) = tokio::sync::watch::channel(false);
            calls.insert(call_id.to_string(), CallSlot::Active(sender));
            Ok(receiver)
        }
    }
}

/// The cancellation signal a tool call observes; `None` never fires.
#[derive(Clone)]
struct CallCancel(Option<tokio::sync::watch::Receiver<bool>>);

impl CallCancel {
    fn is_cancelled(&self) -> bool {
        self.0.as_ref().is_some_and(|receiver| *receiver.borrow())
    }

    async fn cancelled(&mut self) {
        match self.0.as_mut() {
            // The sender lives as long as the registration, which outlives
            // every wait; a closed channel is never a cancel.
            Some(receiver) => {
                if receiver.wait_for(|cancelled| *cancelled).await.is_err() {
                    std::future::pending::<()>().await;
                }
            }
            None => std::future::pending().await,
        }
    }

    /// Run `work` unless the call is cancelled first. A cancel that is
    /// already pending wins over work that is ready in the same poll.
    async fn guard<T>(&mut self, work: impl Future<Output = T>) -> Result<T, AppError> {
        tokio::select! {
            biased;
            _ = self.cancelled() => Err(AppError::cancelled(TOOL_CALL_CANCELLED)),
            value = work => Ok(value),
        }
    }
}

#[cfg(test)]
mod tests;
