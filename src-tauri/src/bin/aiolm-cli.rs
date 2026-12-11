//! `aiolm-cli`, the headless command-line interface. Cargo builds the binary
//! from this file; its modules live in `../aiolm_cli/`.

#[path = "../aiolm_cli/args.rs"]
mod args;
#[path = "../aiolm_cli/commands.rs"]
mod commands;
#[path = "../aiolm_cli/configure.rs"]
mod configure;
#[path = "../aiolm_cli/lifecycle.rs"]
mod lifecycle;
#[path = "../aiolm_cli/logs.rs"]
mod logs;
#[path = "../aiolm_cli/output.rs"]
mod output;
#[path = "../aiolm_cli/process.rs"]
mod process;
#[path = "../aiolm_cli/redact.rs"]
mod redact;
#[path = "../aiolm_cli/state.rs"]
mod state;

use commands::run;
use logs::{collect_headless_log, INTERNAL_LOG_COLLECTOR};
use std::env;
use std::process::ExitCode;

fn main() -> ExitCode {
    #[cfg(windows)]
    if let Err(error) = isolate_standard_handles() {
        eprintln!("cannot isolate CLI standard streams: {error}");
        return ExitCode::FAILURE;
    }
    let args = env::args().skip(1).collect::<Vec<_>>();
    if aiolm_lib::providers::runtime_auto::is_internal(&args) {
        let result = tokio::runtime::Runtime::new()
            .expect("initialize automatic connection helper")
            .block_on(aiolm_lib::providers::runtime_auto::run_internal(&args));
        if let Err(error) = result {
            eprintln!("{error}");
            return ExitCode::FAILURE;
        }
        return ExitCode::SUCCESS;
    }
    if args.len() == 1 && args[0] == INTERNAL_LOG_COLLECTOR {
        // The collector needs no GUI, keyring, migration or async runtime.
        // Its parent has already created the log directory/file.
        let result = aiolm_lib::home::resolve_aiolm_home()
            .map_err(std::io::Error::other)
            .and_then(|home| {
                collect_headless_log(
                    std::io::stdin().lock(),
                    &home.join("cli").join("headless-server.log"),
                )
            });
        if let Err(error) = result {
            eprintln!("headless log collector failed: {error}");
            return ExitCode::FAILURE;
        }
        return ExitCode::SUCCESS;
    }
    // Dropping the runtime lets blocking cleanup finish before main exits.
    tokio::runtime::Runtime::new()
        .expect("initialize CLI runtime")
        .block_on(run_cli(args))
}

#[cfg(windows)]
fn isolate_standard_handles() -> std::io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
    use windows_sys::Win32::Storage::FileSystem::{GetFileType, FILE_TYPE_DISK, FILE_TYPE_PIPE};

    // Rust Command redirects the child's standard streams, but Windows also
    // inherits every other inheritable handle. A detached server must not keep
    // this CLI's JSON output pipe open after the CLI itself has exited. Explicit
    // Stdio::inherit still works: Command makes its own inheritable duplicate.
    for handle in [
        std::io::stdin().as_raw_handle(),
        std::io::stdout().as_raw_handle(),
        std::io::stderr().as_raw_handle(),
    ] {
        let kind = unsafe { GetFileType(handle) };
        if matches!(kind, FILE_TYPE_DISK | FILE_TYPE_PIPE)
            && unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) } == 0
        {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}

async fn run_cli(args: Vec<String>) -> ExitCode {
    if !args.is_empty() && args[0] != "--help" && args[0] != "-h" {
        if let Err(error) = aiolm_lib::branding::prepare_managed_data() {
            return output::print_result(Err(error));
        }
    }
    output::print_result(run(&args).await)
}

#[cfg(test)]
#[path = "../aiolm_cli/tests.rs"]
mod tests;
