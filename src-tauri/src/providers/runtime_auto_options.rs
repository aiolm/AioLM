use super::super::{launch, runtime_command, runtime_raw_args, runtime_schema};
use super::*;

pub(crate) fn is_owned_manifest(manifest: &registry::RuntimeManifest) -> bool {
    owned_spec(manifest).is_some()
}

/// Inspect the underlying command only after the complete helper contract has
/// been checked. This derived view never replaces the stored helper manifest.
pub(crate) fn option_manifest(
    manifest: &registry::RuntimeManifest,
) -> Result<Option<registry::RuntimeManifest>, crate::error::AppError> {
    let Some(spec) = owned_spec(manifest) else {
        return Ok(None);
    };
    let Target::Managed { launch, .. } = spec.target else {
        return Ok(None);
    };
    let mut engine = manifest.clone();
    engine.launch = launch;
    let first = engine
        .launch
        .args
        .iter()
        .position(|token| binding_token(token))
        .ok_or_else(|| {
            crate::error::AppError::validation("automatic launch has no registered bindings")
        })?;
    let prefix_len = if engine.launch.args[first].starts_with('-') {
        first
    } else if first > 0 && engine.launch.args[first - 1].starts_with('-') {
        first - 1
    } else {
        first
    };
    let bindings = engine
        .launch
        .args
        .iter()
        .enumerate()
        .filter_map(|(index, token)| {
            if !binding_token(token) {
                return None;
            }
            let (flag, placeholder, equals) = match token.split_once('=') {
                Some((flag, placeholder)) if flag.starts_with('-') => {
                    (flag.to_owned(), placeholder, true)
                }
                _ => (
                    engine.launch.args.get(index.checked_sub(1)?)?.clone(),
                    token.as_str(),
                    false,
                ),
            };
            Some(registry::BoundArgument {
                name: placeholder.trim_matches(['{', '}']).into(),
                argument: registry::ArgBinding::Flag { flag, equals },
            })
        })
        .collect();
    engine.launch_bindings = Some(registry::LaunchBindings {
        version: 1,
        prefix_len,
        bindings,
        options_separator: None,
    });
    let prefix = registry::launch_prefix(&engine);
    // The planner only emits an optional absolute interpreter script followed
    // by documented command words. Deriving these roles also supports v1 specs.
    let subcommands = prefix
        .iter()
        .enumerate()
        .filter_map(|(index, token)| (!Path::new(token).is_absolute()).then_some(index))
        .collect();
    let layout = runtime_command::CommandLayout {
        version: 1,
        subcommands,
        options: vec![],
    };
    layout
        .validate(&prefix)
        .map_err(crate::error::AppError::validation)?;
    engine.command_layout = Some(layout);
    Ok(Some(engine))
}

pub(crate) fn supports_launch_args(manifest: &registry::RuntimeManifest) -> bool {
    !owned_spec(manifest).is_some_and(|spec| matches!(spec.target, Target::Attached { .. }))
}

pub(crate) fn connection_presentation(
    manifest: &registry::RuntimeManifest,
) -> Option<(String, String)> {
    let spec = owned_spec(manifest)?;
    match spec.target {
        Target::Attached { base_url } => Some((base_url.clone(), base_url)),
        Target::Managed { launch, .. } => {
            let engine = option_manifest(manifest).ok()??;
            let prefix = registry::launch_prefix(&engine);
            let scope = engine.command_layout.as_ref()?.scope(&prefix).ok()?;
            Some((
                scope.join(" "),
                crate::verbatim_path::strip_windows_verbatim_prefix_str(&launch.program)
                    .into_owned(),
            ))
        }
    }
}

pub(super) const ARGV_HEADER: &str = "aiolm-auto-argv-v1";

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct OptionTransport {
    pub(super) version: u32,
    pub(super) argv: Vec<String>,
    /// Only these registered template slots may expand. Saved strings that
    /// happen to contain `{model}` or `{port}` always remain literal.
    pub(super) bindings: BTreeMap<usize, String>,
}

fn binding_token(value: &str) -> bool {
    ["{model}", "{port}", "{host}", "{model_alias}"]
        .iter()
        .any(|token| has_binding(value, token))
}

/// Shared by registry probe and serve; append this tail to the helper header,
/// never pass it through template expansion or the ordinary helper resolver.
pub(crate) fn resolved_option_transport(
    root: &Path,
    cfg: &crate::config::AppConfig,
    manifest: &registry::RuntimeManifest,
) -> Result<Option<Vec<String>>, crate::error::AppError> {
    let Some(transport) = option_transport(root, cfg, manifest)? else {
        return Ok(None);
    };
    Ok(Some(vec![
        "--".into(),
        ARGV_HEADER.into(),
        serde_json::to_string(&transport).map_err(|error| error.to_string())?,
    ]))
}

/// The engine's own command line behind an automatic registration's helper:
/// the program and arguments the helper starts, with the model, alias and
/// host it would pass and `port` for the port. AioLM runs the helper instead
/// and gives the engine a free internal port, so this is for running the
/// engine yourself. `None` when the registration is not an automatic managed
/// one (its launch command is then the engine's own).
pub(crate) fn engine_command_preview(
    root: &Path,
    cfg: &crate::config::AppConfig,
    manifest: &registry::RuntimeManifest,
    port: u16,
) -> Result<Option<Vec<String>>, crate::error::AppError> {
    engine_command(root, cfg, manifest, &port.to_string())
}

/// Written where a recorded engine command bound its port. The helper picks
/// the engine's port itself when it starts and never reports it back, so a
/// benchmark record cannot state the port the engine actually served on.
pub(super) const RECORDED_PORT_PLACEHOLDER: &str = "{port}";

/// The engine command behind a helper run, for a benchmark record: every
/// argument the helper passed to the engine, with the port binding left as
/// [`RECORDED_PORT_PLACEHOLDER`]. Writing the benchmark's front port there
/// would record a value the engine never received.
pub(crate) fn engine_command_record(
    root: &Path,
    cfg: &crate::config::AppConfig,
    manifest: &registry::RuntimeManifest,
) -> Result<Option<Vec<String>>, crate::error::AppError> {
    engine_command(root, cfg, manifest, RECORDED_PORT_PLACEHOLDER)
}

fn engine_command(
    root: &Path,
    cfg: &crate::config::AppConfig,
    manifest: &registry::RuntimeManifest,
    port: &str,
) -> Result<Option<Vec<String>>, crate::error::AppError> {
    let Some(spec) = owned_spec(manifest) else {
        return Ok(None);
    };
    let Target::Managed { launch, .. } = &spec.target else {
        return Ok(None);
    };
    let transport = option_transport(root, cfg, manifest)?;
    let alias = spec.managed_alias(&cfg.active_model);
    let args = transported_arguments_with_port(
        launch,
        transport.as_ref(),
        &cfg.active_model,
        port,
        &alias,
    )?;
    Ok(Some(
        std::iter::once(
            crate::verbatim_path::strip_windows_verbatim_prefix_str(&launch.program).into_owned(),
        )
        .chain(args)
        .collect(),
    ))
}

/// Reconstructs the managed inference engine's command line from a saved
/// helper argv, strictly confining `connection.json` lookups inside
/// `registry_root` and keeping `{port}` unexpanded rather than emitting the
/// helper's front port. Returns `None` for non-helper commands, attached proxy
/// targets, missing/foreign/invalid specs, or a missing model argument.
pub(crate) fn engine_command_from_helper_argv(
    registry_root: &Path,
    args: &[String],
) -> Option<Vec<String>> {
    let helper_args = if args.first().map(String::as_str) == Some(INTERNAL) {
        args
    } else if args.get(1).map(String::as_str) == Some(INTERNAL) {
        &args[1..]
    } else {
        return None;
    };
    if helper_args.len() < 5 || helper_args[0] != INTERNAL || helper_args[1] != "serve" {
        return None;
    }
    let _helper_port = helper_args[4].parse::<u16>().ok()?;
    let transport = match &helper_args[5..] {
        [] => None,
        [separator, tag, payload] if separator == "--" && tag == ARGV_HEADER => {
            let transport: OptionTransport = serde_json::from_str(payload).ok()?;
            if transport.version != 1 {
                return None;
            }
            Some(transport)
        }
        _ => return None,
    };
    let decoded = decoded_spec_path(&helper_args[2]).ok()?;
    if decoded.file_name().and_then(|name| name.to_str()) != Some("connection.json") {
        return None;
    }
    let runtime_dir = decoded.parent()?;
    let engine_dir_component = runtime_dir.parent()?;
    let runtime_id = runtime_dir.file_name()?.to_str()?;
    let engine_dir_name = engine_dir_component.file_name()?.to_str()?;
    let engine_id = ProviderId::parse(engine_dir_name)?;
    let suffix = engine_id.as_str().strip_prefix("custom.auto-")?;
    if suffix.len() != 16
        || !suffix
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        || runtime_id != format!("connection-{suffix}")
    {
        return None;
    }
    let engine_dir = registry_root.join(engine_id.as_str());
    let runtime_dir = engine_dir.join(runtime_id);
    let expected = runtime_dir.join("connection.json");
    if !crate::verbatim_path::same_verbatim_stripped_path(
        &decoded.to_string_lossy(),
        &expected.to_string_lossy(),
    ) {
        return None;
    }
    if [registry_root, &engine_dir, &runtime_dir, &expected]
        .into_iter()
        .any(|path| fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink()))
    {
        return None;
    }
    let spec = read_spec(&expected).ok()?;
    if spec.engine_id != engine_id || spec.runtime_id != runtime_id {
        return None;
    }
    let Target::Managed { launch, .. } = &spec.target else {
        return None;
    };
    if !valid_managed_launch(&spec, launch) {
        return None;
    }
    let model = &helper_args[3];
    if model.is_empty() {
        return None;
    }
    let alias = spec.managed_alias(model);
    let expanded = transported_arguments_with_port(
        launch,
        transport.as_ref(),
        model,
        RECORDED_PORT_PLACEHOLDER,
        &alias,
    )
    .ok()?;
    let argv = std::iter::once(
        crate::verbatim_path::strip_windows_verbatim_prefix_str(&launch.program).into_owned(),
    )
    .chain(expanded)
    .collect();
    let redacted = crate::performance_bench::redacted_args(argv);
    Some(runtime_schema::mask_argv_for_stored_runtime(
        registry_root,
        engine_id,
        runtime_id,
        redacted,
        "[redacted]",
    ))
}

fn option_transport(
    root: &Path,
    cfg: &crate::config::AppConfig,
    manifest: &registry::RuntimeManifest,
) -> Result<Option<OptionTransport>, crate::error::AppError> {
    if cfg.active_model.is_empty() {
        return Ok(None);
    }
    let Some(engine) = option_manifest(manifest)? else {
        if !supports_launch_args(manifest)
            && !launch::provider_options(cfg, manifest.engine_id).is_empty()
        {
            return Err(crate::error::AppError::validation(
                "attached services do not accept launch arguments",
            ));
        }
        return Ok(None);
    };
    let selected = runtime_schema::Selected::from_config(cfg)?;
    let effective = runtime_schema::effective_for(root, cfg, &selected, false)?;
    let values = launch::provider_options(cfg, manifest.engine_id);
    let raw = runtime_raw_args::validated(
        &effective.schema,
        &effective.additional_arg_flags,
        &values,
    )
    .map_err(crate::error::AppError::validation)?;
    let saved = serde_json::to_string(&values)
        .map_err(|error| crate::error::AppError::internal(error.to_string()))?;
    let nonce = loop {
        let candidate = format!("aiolm-binding-{}", uuid::Uuid::new_v4());
        if !saved.contains(&candidate)
            && !engine
                .launch
                .args
                .iter()
                .any(|arg| arg.contains(&candidate))
        {
            break candidate;
        }
    };
    let mut template = engine.launch.args.clone();
    let mut markers = BTreeMap::new();
    for (index, token) in template.iter_mut().enumerate() {
        if binding_token(token) {
            let marker = format!("{nonce}-{index}");
            markers.insert(marker.clone(), token.clone());
            *token = marker;
        }
    }
    let mut argv =
        runtime_schema::assemble_registered_arguments(root, cfg, &engine, &template)
            .map_err(crate::error::AppError::validation)?;
    argv.extend(raw);
    let mut bindings = BTreeMap::new();
    for (index, token) in argv.iter_mut().enumerate() {
        if let Some(original) = markers.get(token) {
            *token = original.clone();
            bindings.insert(index, original.clone());
        } else {
            let stripped = crate::verbatim_path::strip_windows_verbatim_prefix_arg(token);
            if stripped.len() != token.len() {
                *token = stripped.into_owned();
            }
        }
    }
    Ok(Some(OptionTransport {
        version: 1,
        argv,
        bindings,
    }))
}

pub(super) fn transported_arguments(
    launch: &registry::ProcessSpec,
    transport: Option<&OptionTransport>,
    model: &str,
    port: u16,
    alias: &str,
) -> Result<Vec<String>, crate::error::AppError> {
    transported_arguments_with_port(launch, transport, model, &port.to_string(), alias)
}

fn transported_arguments_with_port(
    launch: &registry::ProcessSpec,
    transport: Option<&OptionTransport>,
    model: &str,
    port: &str,
    alias: &str,
) -> Result<Vec<String>, crate::error::AppError> {
    let Some(transport) = transport else {
        return launch
            .args
            .iter()
            .map(|arg| {
                let expanded = expand_with_port(arg, model, port, alias)?;
                Ok(crate::verbatim_path::strip_windows_verbatim_prefix_arg(&expanded).into_owned())
            })
            .collect();
    };
    let expected: Vec<&String> = launch
        .args
        .iter()
        .filter(|arg| binding_token(arg))
        .collect();
    if transport.version != 1
        || transport.bindings.values().collect::<Vec<_>>() != expected
        || transport
            .bindings
            .iter()
            .any(|(index, token)| transport.argv.get(*index) != Some(token))
        || transport.argv.iter().any(|arg| arg.contains('\0'))
    {
        return Err(crate::error::AppError::validation(
            "invalid automatic option binding transport",
        ));
    }
    transport
        .argv
        .iter()
        .enumerate()
        .map(|(index, arg)| {
            if transport.bindings.contains_key(&index) {
                expand_with_port(arg, model, port, alias)
            } else {
                Ok(crate::verbatim_path::strip_windows_verbatim_prefix_arg(arg).into_owned())
            }
        })
        .collect()
}
