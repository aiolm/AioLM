use super::*;

fn auth_header(api_key: &str) -> String {
    format!("Bearer {api_key}")
}

/// PID of a TCP listener on `port` in one `netstat -ano` line.
#[cfg(any(windows, test))]
pub(super) fn netstat_listener_pid(line: &str, port: u16) -> Option<u32> {
    let fields = line.split_whitespace().collect::<Vec<_>>();
    if fields.len() < 5
        || !fields[0].eq_ignore_ascii_case("TCP")
        || !fields[3].eq_ignore_ascii_case("LISTENING")
        || !fields[1]
            .rsplit_once(':')
            .is_some_and(|(_, value)| value == port.to_string())
    {
        return None;
    }
    fields[4].parse().ok()
}

#[cfg(target_os = "linux")]
fn proc_tcp_listener_inodes(port: u16) -> Option<std::collections::HashSet<u64>> {
    let mut inodes = std::collections::HashSet::new();
    let mut readable_proc_table = false;

    for path in ["/proc/net/tcp", "/proc/net/tcp6"] {
        let Ok(table) = std::fs::read_to_string(path) else {
            continue;
        };
        readable_proc_table = true;

        inodes.extend(parse_proc_tcp_listener_inodes(&table, port));
    }

    readable_proc_table.then_some(inodes)
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn parse_proc_tcp_listener_inodes(
    table: &str,
    port: u16,
) -> std::collections::HashSet<u64> {
    table
        .lines()
        .skip(1)
        .filter_map(|line| {
            let fields = line.split_whitespace().collect::<Vec<_>>();
            if fields.len() < 10 || fields[3] != "0A" {
                return None;
            }
            let (_, local_port) = fields[1].rsplit_once(':')?;
            if u16::from_str_radix(local_port, 16).ok()? != port {
                return None;
            }
            // The queues and timer each occupy a colon-separated field. Inode
            // is field 9; field 10 is the socket reference count, not its ID.
            fields[9].parse::<u64>().ok().filter(|inode| *inode != 0)
        })
        .collect()
}

#[cfg(target_os = "linux")]
fn process_has_socket_inode(pid: u32, inodes: &std::collections::HashSet<u64>) -> bool {
    let path = format!("/proc/{pid}/fd");
    let Ok(entries) = std::fs::read_dir(path) else {
        return false;
    };

    entries.flatten().any(|entry| {
        let Ok(target) = std::fs::read_link(entry.path()) else {
            return false;
        };
        let Some(target) = target.to_str() else {
            return false;
        };
        let Some(inode) = target
            .strip_prefix("socket:[")
            .and_then(|value| value.strip_suffix(']'))
            .and_then(|value| value.parse::<u64>().ok())
        else {
            return false;
        };
        inodes.contains(&inode)
    })
}

#[cfg(unix)]
fn lsof_listener_owned_by_child(pid: u32, port: u16) -> bool {
    let pids = std::iter::once(pid)
        .chain(crate::procutil::descendant_pids(pid))
        .map(|pid| pid.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let port_filter = format!("-iTCP:{port}");
    let mut command = crate::procutil::std_command("lsof");
    command.args([
        "-nP",
        "-a",
        "-p",
        &pids,
        &port_filter,
        "-sTCP:LISTEN",
        "-F",
        "pn",
    ]);
    let Ok(output) = crate::procutil::capture_stdout(&mut command, Duration::from_secs(10)) else {
        return false;
    };
    if !output.status.success() {
        return false;
    }

    let port = port.to_string();
    String::from_utf8_lossy(&output.stdout).lines().any(|line| {
        let Some(address) = line.strip_prefix('n') else {
            return false;
        };
        let address = address.split_whitespace().next().unwrap_or_default();
        address
            .rsplit_once(':')
            .is_some_and(|(_, value)| value == port)
    })
}

/// Accept the launched process or its descendants, rather than unrelated
/// siblings sharing its Unix group. Windows also authenticates job members.
#[cfg_attr(not(windows), allow(unused_variables))]
pub(crate) fn listener_owned_by_child(
    pid: u32,
    port: u16,
    owner: Option<crate::procutil::ProcessHandle>,
) -> bool {
    if pid == 0 && owner.is_none() {
        return false;
    }
    #[cfg(windows)]
    {
        let mut command = crate::procutil::std_command("netstat");
        command.args(["-ano", "-p", "tcp"]);
        let Ok(output) = crate::procutil::capture_stdout_with_cap(
            &mut command,
            Duration::from_secs(10),
            4 * 1024 * 1024,
        ) else {
            return false;
        };
        let text = String::from_utf8_lossy(&output.stdout);
        text.lines()
            .filter_map(|line| netstat_listener_pid(line, port))
            .any(|listener| {
                listener == pid || owner.as_ref().is_some_and(|tree| tree.contains(listener))
            })
    }
    #[cfg(target_os = "linux")]
    {
        proc_tcp_listener_inodes(port)
            .map(|inodes| {
                if process_has_socket_inode(pid, &inodes) {
                    return true;
                }
                crate::procutil::descendant_pids(pid)
                    .into_iter()
                    .any(|child_pid| process_has_socket_inode(child_pid, &inodes))
            })
            .unwrap_or_else(|| lsof_listener_owned_by_child(pid, port))
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        lsof_listener_owned_by_child(pid, port)
    }
}

pub(crate) fn port_from_url(url: &str) -> Option<u16> {
    reqwest::Url::parse(url)
        .ok()?
        .port()
        .or_else(|| (url == "http://127.0.0.1:80/v1").then_some(80))
}

async fn stop_readiness_child(shared: &Arc<Mutex<ServerState>>, pid: Option<u32>) {
    let teardown = {
        let mut state = shared.lock().unwrap_or_else(|error| error.into_inner());
        if pid.is_none_or(|pid| state.child.as_ref().is_some_and(|child| child.id() == pid)) {
            state.take_child()
        } else {
            None
        }
    };
    drop(teardown);
    wait_teardowns(shared).await;
}

/// Poll the launch plan's health endpoint and /v1/models until usable or timed out.
/// Cancellation and startup deadlines retain their kinds for command callers.
pub async fn wait_ready(
    shared: Arc<Mutex<ServerState>>,
    url: &str,
    api_key: &str,
    timeout_s: u64,
    err: &Arc<ErrBuf>,
    readiness: Readiness,
) -> Result<(), AppError> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_millis(500))
        .timeout(Duration::from_secs(2))
        .build();
    let client = match client {
        Ok(client) => client,
        Err(error) => {
            stop_readiness_child(&shared, None).await;
            return Err(AppError::internal(format!(
                "failed to create readiness client: {error}"
            )));
        }
    };
    let health = format!("{}{}", url.trim_end_matches("/v1"), readiness.health_path);
    let models = format!("{url}/models");
    let engine = shared
        .lock()
        .map_err(|_| AppError::internal("server state lock was poisoned"))?
        .engine
        .clone();
    let health_authenticated = readiness.health_authenticated;
    let port = match port_from_url(url) {
        Some(port) => port,
        None => {
            stop_readiness_child(&shared, None).await;
            return Err(AppError::validation("server URL has no valid port"));
        }
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(timeout_s);
    let mut listener_mismatch = false;

    while std::time::Instant::now() < deadline {
        let process_status = {
            let mut state = shared
                .lock()
                .map_err(|_| AppError::internal("server state lock was poisoned"))?;
            let child = state
                .child
                .as_mut()
                .ok_or_else(|| AppError::cancelled("server process tracking was lost"))?;
            child.poll_exit()
        };
        match process_status {
            Ok(Some(status)) => {
                let code = status
                    .code()
                    .map(crate::procutil::exit_code_label)
                    .unwrap_or_else(|| "signal".into());
                stop_readiness_child(&shared, None).await;
                let tail = err.tail();
                let trimmed = tail.trim();
                let hint = if let Some(cause) =
                    status.code().and_then(crate::procutil::loader_failure)
                {
                    // The loader wrote nothing; the status is the diagnosis.
                    format!(" The engine could not start: {cause}.")
                } else if trimmed.to_uppercase().contains("SPLIT_MODE_TENSOR")
                    || trimmed.to_lowercase().contains("tensor-split")
                    || trimmed.to_lowercase().contains("tensor split")
                {
                    " This model does not support the Tensor split mode (experimental). Change GPU split mode to Automatic, layer, or row and try again.".into()
                } else {
                    String::new()
                };
                let error_code = if super::looks_like_memory_exhaustion(trimmed) {
                    "memory_exhausted"
                } else {
                    "engine_exited_before_ready"
                };
                return Err(AppError::unavailable(format!(
                    "server exited before ready ({code}). {trimmed}{hint}"
                ))
                .with_code(error_code));
            }
            Ok(None) => {}
            Err(error) => {
                stop_readiness_child(&shared, None).await;
                return Err(AppError::io("failed to inspect server process", &error));
            }
        }

        let header = auth_header(api_key);
        let mut health_request = client.get(&health);
        if health_authenticated {
            health_request = health_request.header("Authorization", &header);
        }
        let health_response = health_request.send().await.ok();
        let health_ok = match health_response {
            Some(response) if response.status().is_success() => {
                if engine
                    .as_ref()
                    .is_some_and(|info| info.provider == crate::providers::ProviderId::MlxVlm)
                {
                    response
                        .json::<serde_json::Value>()
                        .await
                        .ok()
                        .is_some_and(|value| {
                            engine.as_ref().is_some_and(|info| {
                                let generation_ready =
                                    !info.tasks.iter().any(|task| task == "generate")
                                        || value
                                            .get("loaded_model")
                                            .and_then(serde_json::Value::as_str)
                                            == Some(readiness.expected_model.as_str());
                                let embeddings_ready =
                                    info.embedding_model.as_ref().is_none_or(|model| {
                                        value
                                            .pointer("/loaded_models/embedding/model")
                                            .and_then(serde_json::Value::as_str)
                                            == Some(model.as_str())
                                    });
                                generation_ready && embeddings_ready
                            })
                        })
                } else {
                    true
                }
            }
            _ => false,
        };
        if health_ok {
            let models_response = client
                .get(&models)
                .header("Authorization", &header)
                .send()
                .await
                .ok();
            if let Some(response) = models_response {
                if response.status().is_success() {
                    let payload = response.json::<serde_json::Value>().await.ok();
                    let model_id = payload
                        .as_ref()
                        .and_then(|value| value.get("data"))
                        .and_then(serde_json::Value::as_array)
                        .and_then(|items| {
                            items.iter().find(|item| {
                                item.get("id")
                                    .and_then(serde_json::Value::as_str)
                                    .is_some_and(|id| {
                                        id == readiness.expected_model
                                            || readiness
                                                .expected_model_aliases
                                                .iter()
                                                .any(|alias| alias == id)
                                    })
                            })
                        })
                        .and_then(|item| item.get("id"))
                        .and_then(serde_json::Value::as_str)
                        .filter(|id| !id.trim().is_empty())
                        .map(str::to_owned)
                        .or_else(|| {
                            engine
                                .as_ref()
                                .filter(|info| {
                                    info.provider == crate::providers::ProviderId::MlxVlm
                                })
                                .map(|_| readiness.expected_model.clone())
                        });
                    if let Some(model_id) = model_id {
                        let (pid, owner) = shared
                            .lock()
                            .map_err(|_| AppError::internal("server state lock was poisoned"))?
                            .child
                            .as_ref()
                            .map(|child| (child.id(), child.process_handle()))
                            .ok_or_else(|| {
                                AppError::cancelled("server process tracking was lost")
                            })?;
                        let owns_listener = tokio::task::spawn_blocking(move || {
                            listener_owned_by_child(pid, port, owner)
                        })
                        .await
                        .unwrap_or(false);
                        if owns_listener {
                            let confirmed = if let Some(mut info) = engine.clone() {
                                if info.provider == crate::providers::ProviderId::Llama {
                                    // Use the launch-confirmed alias, retaining the original
                                    // filesystem bindings on ServerState for memory/status.
                                    info.upstream_model = model_id.clone();
                                    if info.embedding_model.is_some() {
                                        info.embedding_model = Some(model_id.clone());
                                    }
                                }
                                let confirmation = tokio::time::timeout_at(
                                    tokio::time::Instant::from_std(deadline),
                                    crate::providers::execution::confirm_ready(
                                        info, &client, url, api_key, deadline,
                                    ),
                                )
                                .await
                                .map_err(|_| {
                                    AppError::timeout(
                                        "runtime task verification exceeded the server startup deadline",
                                    )
                                })
                                .and_then(|result| result);
                                match confirmation {
                                    Ok(info) => Some(info),
                                    Err(error) => {
                                        stop_readiness_child(&shared, Some(pid)).await;
                                        return Err(error);
                                    }
                                }
                            } else {
                                None
                            };
                            if let Ok(mut state) = shared.lock() {
                                if !state.child.as_ref().is_some_and(|child| child.id() == pid) {
                                    return Err(AppError::cancelled("server start cancelled"));
                                }
                                if let Some(info) = confirmed {
                                    state.engine = Some(info);
                                }
                                state.model = model_id;
                            }
                            return Ok(());
                        }
                        listener_mismatch = true;
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }

    stop_readiness_child(&shared, None).await;
    let tail = err.tail();
    let ownership = if listener_mismatch {
        "the configured port was not owned by the managed server process"
    } else {
        ""
    };
    Err(AppError::timeout(format!(
        "server start timed out after {timeout_s}s while waiting for model loading and warmup. {} {}",
        ownership,
        tail.trim()
    )).with_code(if listener_mismatch {
        "port_conflict"
    } else {
        "startup_timeout"
    }))
}
