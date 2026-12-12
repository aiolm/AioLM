//! Command-line argument parsing into `CliCommand`.

#[derive(Debug, PartialEq, Eq)]
pub(super) enum CliCommand {
    Help,
    ConfigGet,
    ConfigSet {
        key: String,
        value: String,
    },
    ModelsList,
    ModelsDelete {
        path: String,
    },
    RuntimesList,
    RuntimeDiscover {
        folder: Option<String>,
    },
    RuntimeConnect {
        candidate: String,
        folder: Option<String>,
        command: Vec<String>,
        engine: Option<String>,
        replace: bool,
    },
    DeviceProfile,
    RuntimeProbe {
        backend: String,
        build: String,
    },
    RuntimeSelect {
        backend: String,
        build: String,
    },
    RuntimeAdapterRegister {
        manifest: String,
    },
    RuntimeRegister {
        provider: String,
        python: String,
    },
    RuntimeInstall {
        provider: String,
        python: Option<String>,
    },
    RuntimeRemove {
        provider: String,
        runtime: String,
    },
    RuntimeExport {
        provider: String,
        runtime: String,
        path: String,
    },
    RuntimeImport {
        path: String,
    },
    Doctor,
    ServerStart,
    ServerStatus,
    ServerStop,
    ServerRestart,
    ServerLogs {
        lines: usize,
    },
}

const RUNTIME_CONNECT_USAGE: &str =
    "usage: runtime connect <candidate-id> [folder] [--command <word>]... [--engine <engine-id> [--replace]]";

/// `--command` words name one documented serving command in order
/// (`--command serve --command llm`); `--engine` adds the installation as
/// another version of a connected engine, and `--replace` with it removes
/// that engine's versions this installation replaced in place; one other
/// argument is the folder.
fn parse_runtime_connect(args: &[String]) -> Result<CliCommand, String> {
    let mut folder = None;
    let mut command = Vec::new();
    let mut engine = None;
    let mut replace = false;
    let mut rest = args[3..].iter();
    while let Some(arg) = rest.next() {
        if arg == "--command" {
            command.push(rest.next().ok_or(RUNTIME_CONNECT_USAGE)?.clone());
        } else if arg == "--engine" {
            let value = rest.next().ok_or(RUNTIME_CONNECT_USAGE)?;
            if engine.replace(value.clone()).is_some() {
                return Err(RUNTIME_CONNECT_USAGE.into());
            }
        } else if arg == "--replace" {
            if std::mem::replace(&mut replace, true) {
                return Err(RUNTIME_CONNECT_USAGE.into());
            }
        } else if folder.is_none() {
            folder = Some(arg.clone());
        } else {
            return Err(RUNTIME_CONNECT_USAGE.into());
        }
    }
    if replace && engine.is_none() {
        return Err(RUNTIME_CONNECT_USAGE.into());
    }
    Ok(CliCommand::RuntimeConnect {
        candidate: args[2].clone(),
        folder,
        command,
        engine,
        replace,
    })
}

pub(super) fn parse_command(args: &[String]) -> Result<CliCommand, String> {
    let Some(command) = args.first().map(String::as_str) else {
        return Ok(CliCommand::Help);
    };
    if matches!(command, "--help" | "-h") {
        return Ok(CliCommand::Help);
    }
    match command {
        "config" => match args.get(1).map(String::as_str) {
            Some("get") if args.len() == 2 => Ok(CliCommand::ConfigGet),
            Some("set") if args.len() >= 4 => Ok(CliCommand::ConfigSet {
                key: args[2].clone(),
                value: args[3..].join(" "),
            }),
            Some("set") => Err("usage: config set <field> <value>".into()),
            _ => Err("usage: config get|set <field> <value>".into()),
        },
        "models" => match args.get(1).map(String::as_str) {
            Some("list") if args.len() == 2 => Ok(CliCommand::ModelsList),
            Some("delete") if args.len() == 3 => Ok(CliCommand::ModelsDelete {
                path: args[2].clone(),
            }),
            Some("delete") => Err("usage: models delete <path>".into()),
            _ => Err("usage: models list|delete <path>".into()),
        },
        "runtime" | "runtimes" => match args.get(1).map(String::as_str) {
            Some("list") if args.len() == 2 => Ok(CliCommand::RuntimesList),
            Some("discover") if (2..=3).contains(&args.len()) => Ok(CliCommand::RuntimeDiscover { folder: args.get(2).cloned() }),
            Some("connect") if args.len() >= 3 => parse_runtime_connect(args),
            Some("discover") => Err("usage: runtime discover [folder]".into()),
            Some("connect") => Err(RUNTIME_CONNECT_USAGE.into()),
            Some("register-manifest") if args.len() == 3 => Ok(CliCommand::RuntimeAdapterRegister { manifest: args[2].clone() }),
            Some("register") if args.len() == 4 => Ok(CliCommand::RuntimeRegister { provider: args[2].clone(), python: args[3].clone() }),
            Some("install") if (3..=4).contains(&args.len()) => Ok(CliCommand::RuntimeInstall { provider: args[2].clone(), python: args.get(3).cloned() }),
            Some("remove") if args.len() == 4 => Ok(CliCommand::RuntimeRemove { provider: args[2].clone(), runtime: args[3].clone() }),
            Some("export") if args.len() == 5 => Ok(CliCommand::RuntimeExport { provider: args[2].clone(), runtime: args[3].clone(), path: args[4].clone() }),
            Some("import") if args.len() == 3 => Ok(CliCommand::RuntimeImport { path: args[2].clone() }),
            Some("export") => Err("usage: runtime export <vllm|mlx-vlm> <id> <zip>".into()),
            Some("import") => Err("usage: runtime import <zip>".into()),
            Some("probe") if args.len() == 4 => Ok(CliCommand::RuntimeProbe {
                backend: args[2].clone(),
                build: args[3].clone(),
            }),
            Some("probe") => Err("usage: runtime probe <backend> <build>".into()),
            Some("select") if args.len() == 4 => Ok(CliCommand::RuntimeSelect {
                backend: args[2].clone(),
                build: args[3].clone(),
            }),
            Some("select") => Err("usage: runtime select <backend> <build>".into()),
            Some("device") => Ok(CliCommand::DeviceProfile),
            Some("register" | "install" | "remove") => Err("usage: runtime register <vllm|mlx-vlm> <python> | install <vllm|mlx-vlm> [python] | remove <vllm|mlx-vlm> <id>".into()),
            _ => Err("usage: runtime list|discover [folder]|connect <candidate-id> <model-id> [folder]|probe|select <backend> <build>|register|install|remove|export|import|device".into()),
        },
        "doctor" if args.len() == 1 => Ok(CliCommand::Doctor),
        "server" => match args.get(1).map(String::as_str) {
            Some("start") if args.len() == 2 => Ok(CliCommand::ServerStart),
            Some("status") if args.len() == 2 => Ok(CliCommand::ServerStatus),
            Some("stop" | "unload") if args.len() == 2 => Ok(CliCommand::ServerStop),
            Some("restart") if args.len() == 2 => Ok(CliCommand::ServerRestart),
            Some("logs") if args.len() == 2 => Ok(CliCommand::ServerLogs { lines: 100 }),
            Some("logs") if args.len() == 3 => Ok(CliCommand::ServerLogs {
                lines: args[2]
                    .parse::<usize>()
                    .map_err(|error| format!("invalid log line count: {error}"))?
                    .clamp(1, 1_000),
            }),
            Some("logs") => Err("usage: server logs [lines]".into()),
            _ => Err("usage: server start|status|stop|unload|restart|logs [lines]".into()),
        },
        _ => Err(format!("unknown command: {command}")),
    }
}
