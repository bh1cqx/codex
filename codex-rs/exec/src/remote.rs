//! Execute noninteractive turns via an external app server or native Cloud connection.

use super::*;
use anyhow::Context;
use codex_app_server_client::EnvironmentSelection;
use codex_app_server_client::RemoteAppServerClient;
use codex_app_server_client::RemoteAppServerConnectArgs;
use codex_app_server_client::RemoteAppServerEndpoint;
use codex_app_server_client::cloud_backend;

pub(super) async fn run(cli: Cli, endpoint: RemoteAppServerEndpoint) -> anyhow::Result<()> {
    anyhow::ensure!(
        !cli.trust
            && !cli.ignore_user_config
            && !cli.ignore_rules
            && !cli.strict_config
            && !cli.ephemeral
            && cli.thread_source.is_none()
            && cli.cyber_access_program.is_none()
            && cli.output_schema.is_none()
            && cli.images.is_empty()
            && !matches!(&cli.command, Some(ExecCommand::Resume(args)) if !args.images.is_empty())
            && !matches!(&cli.command, Some(ExecCommand::Fork(args)) if !args.images.is_empty())
            && !cli.oss
            && cli.oss_provider.is_none()
            && cli.config_profile_v2.is_none()
            && cli.sandbox_mode.is_none()
            && !cli.auto_review
            && !cli.dangerously_bypass_approvals_and_sandbox
            && !cli.bypass_hook_trust
            && !cli.worktree
            && cli.add_dir.is_empty(),
        "--remote supports prompts, resume or fork by UUID, model, reasoning effort, output options, and --cd for new threads on a Unix socket. Configure other agent settings on the server."
    );
    let cwd = if let Some(path) = cli.cwd.as_deref() {
        anyhow::ensure!(
            cli.command.is_none() && matches!(endpoint, RemoteAppServerEndpoint::UnixSocket { .. }),
            "--remote --cd requires a new thread on a local Unix socket"
        );
        let path = canonicalize_existing_preserving_symlinks(path)
            .with_context(|| format!("resolve --cd {}", path.display()))?;
        anyhow::ensure!(path.is_dir(), "--cd is not a directory: {}", path.display());
        anyhow::ensure!(
            cli.skip_git_repo_check || get_git_repo_root(&path).is_some(),
            "Not inside a trusted directory and --skip-git-repo-check was not specified."
        );
        Some(
            path.into_os_string()
                .into_string()
                .map_err(|_| anyhow::anyhow!("--cd must be a UTF-8 path for the app server"))?,
        )
    } else {
        None
    };
    let mut model = None;
    let mut effort = None;
    for (key, value) in cli
        .config_overrides
        .parse_overrides()
        .map_err(anyhow::Error::msg)?
    {
        match key.as_str() {
            "model" => {
                model = Some(
                    serde_json::from_value::<String>(serde_json::to_value(value)?)
                        .context("invalid model override: expected a string")?,
                );
            }
            "model_reasoning_effort" => {
                effort = Some(
                    serde_json::from_value::<codex_protocol::openai_models::ReasoningEffort>(
                        serde_json::to_value(value)?,
                    )
                    .context("invalid model_reasoning_effort override")?,
                );
            }
            _ => anyhow::bail!(
                "--remote does not support config override `{key}`; configure it on the server"
            ),
        }
    }
    // Match local exec precedence: --model wins over -c model=... .
    let model = cli.model.clone().or(model);
    let turn = prepare(
        cli.command,
        cli.prompt,
        Vec::new(),
        cli.prompt_options.attachments,
        cli.color,
        cli.last_message_file,
        cli.json,
    )?;
    let client = RemoteAppServerClient::connect(RemoteAppServerConnectArgs {
        required_human_approval: false,
        endpoint,
        client_name: "codex_exec".into(),
        client_version: env!("CARGO_PKG_VERSION").into(),
        experimental_api: true,
        mcp_server_openai_form_elicitation: false,
        opt_out_notification_methods: Vec::new(),
        channel_capacity: DEFAULT_IN_PROCESS_CHANNEL_CAPACITY,
    })
    .await?;
    if cwd.is_some() {
        require_guarded_thread_start(client.server_version())?;
    }
    let params = ThreadStartParams {
        model,
        disable_implicit_project_trust: cwd.is_some(),
        cwd,
        ..Default::default()
    };
    run_turn(
        AppServerClient::Remote(client),
        turn,
        params,
        effort,
        /*environment*/ None,
    )
    .await
}

fn require_guarded_thread_start(server_version: Option<&str>) -> anyhow::Result<()> {
    // Older daemons ignore disableImplicitProjectTrust and can persist new trust.
    let minimum = semver::Version::parse("0.180.0-alpha.15")?;
    anyhow::ensure!(
        server_version
            .and_then(|version| semver::Version::parse(version).ok())
            .is_some_and(|version| version >= minimum),
        "--remote --cd requires app server {minimum} or later to preserve project trust"
    );
    Ok(())
}

pub(super) fn validate_cloud(cli: &Cli) -> anyhow::Result<()> {
    cli.cloud
        .validate(
            &cli.shared,
            &cli.config_overrides,
            matches!(cli.command, Some(ExecCommand::Resume(_))),
        )
        .map_err(anyhow::Error::msg)?;
    if !cli.cloud.enabled {
        return Ok(());
    }
    anyhow::ensure!(
        cli.remote.is_none() && cli.remote_auth_token_env.is_none(),
        "--cloud cannot be combined with --remote"
    );
    anyhow::ensure!(
        !cli.trust
            && !cli.ephemeral
            && !cli.ignore_rules
            && cli.thread_source.is_none()
            && cli.cyber_access_program.is_none()
            && cli.output_schema.is_none(),
        "--cloud does not support --trust, --ephemeral, --ignore-rules, --thread-source, --cyber-access-program or --output-schema"
    );
    anyhow::ensure!(
        !matches!(
            cli.command,
            Some(ExecCommand::Fork(_) | ExecCommand::Review(_))
        ),
        "Cloud does not support exec fork or review"
    );
    Ok(())
}

pub(super) async fn run_cloud(
    turn: PreparedTurn,
    config: &Config,
    model: Option<String>,
    effort: Option<codex_protocol::openai_models::ReasoningEffort>,
    saved_environment: Option<String>,
    loader_overrides: LoaderOverrides,
    strict_config: bool,
) -> anyhow::Result<()> {
    let client = cloud_backend::connect_cli(
        config,
        loader_overrides,
        strict_config,
        codex_cloud_config::managed_config_bundle_loader_for_auth,
    )
    .await
    .map_err(|err| anyhow::anyhow!("{err}"))?;
    let environment = match saved_environment {
        Some(id) => Some(EnvironmentSelection::Saved(id)),
        None if matches!(turn.target, ThreadTarget::New) => {
            cloud_backend::project_from_local_cwd(config.cwd.as_path())
                .await
                .map(EnvironmentSelection::Project)
        }
        None => None,
    };
    let params = ThreadStartParams {
        model,
        ..Default::default()
    };
    run_turn(client, turn, params, effort, environment).await
}

enum ThreadTarget {
    New,
    Resume(String),
    Fork(Uuid),
}

pub(super) struct PreparedTurn {
    target: ThreadTarget,
    input: Vec<codex_app_server_protocol::UserInput>,
    attachments: Vec<PathBuf>,
    processor: Box<dyn EventProcessor>,
    bound_output: Option<codex_exec_server::BoundOutput>,
}

pub(super) fn prepare(
    command: Option<ExecCommand>,
    prompt: Option<String>,
    mut images: Vec<PathBuf>,
    attachments: Vec<PathBuf>,
    color: cli::Color,
    last_message_file: Option<PathBuf>,
    json: bool,
) -> anyhow::Result<PreparedTurn> {
    let (target, prompt) = match command {
        None => (ThreadTarget::New, prompt),
        Some(ExecCommand::Resume(args)) => {
            anyhow::ensure!(
                !args.last && !args.all,
                "remote resume requires a thread UUID"
            );
            let id = args
                .session_id
                .filter(|id| Uuid::parse_str(id).is_ok())
                .ok_or_else(|| anyhow::anyhow!("remote resume requires a thread UUID"))?;
            images.extend(args.images);
            (ThreadTarget::Resume(id), args.prompt.or(prompt))
        }
        Some(ExecCommand::Fork(args)) => {
            let parent =
                Uuid::parse_str(&args.session_id).context("remote fork requires a thread UUID")?;
            (ThreadTarget::Fork(parent), args.prompt.or(prompt))
        }
        Some(ExecCommand::Review(_)) => anyhow::bail!("--remote does not support exec review"),
    };
    let fork_only =
        matches!(target, ThreadTarget::Fork(_)) && prompt.is_none() && attachments.is_empty();
    anyhow::ensure!(
        !fork_only || last_message_file.is_none(),
        "Forking with output options requires a prompt"
    );
    let prompt = (!fork_only).then(|| resolve_prompt_with_stdin_context(prompt, &attachments));
    let mut input = Vec::new();
    // Bound aggregate memory while preparing inline images. The Cloud client
    // enforces the tighter encoded request limit before submitting the turn.
    let mut image_bytes = 0;
    for path in images {
        let mut image = UserInput::LocalImage { path, detail: None };
        codex_user_input::snapshot_local_user_input(&mut image)?;
        if let UserInput::Image {
            image: codex_protocol::models::ImageReference::Inline { image_url },
            ..
        } = &image
        {
            image_bytes += image_url.len();
            anyhow::ensure!(
                image_bytes <= 4 * 1024 * 1024,
                "Cloud image attachments exceed 4 MiB"
            );
        }
        input.push(image.into());
    }
    if let Some(text) = prompt {
        input.push(codex_app_server_protocol::UserInput::Text {
            text,
            text_elements: Vec::new(),
        });
    }
    let bound_output = last_message_file
        .as_deref()
        .map(codex_exec_server::BoundOutput::open)
        .transpose()?;
    let processor: Box<dyn EventProcessor> = if json {
        Box::new(EventProcessorWithJsonOutput::new(last_message_file))
    } else {
        let ansi = match color {
            cli::Color::Always => true,
            cli::Color::Never => false,
            cli::Color::Auto => supports_color::on_cached(Stream::Stderr).is_some(),
        };
        Box::new(EventProcessorWithHumanOutput::create_with_ansi(
            ansi,
            /*config*/ None,
            last_message_file,
        ))
    };
    Ok(PreparedTurn {
        target,
        input,
        attachments,
        processor,
        bound_output,
    })
}

async fn run_turn(
    client: AppServerClient,
    turn: PreparedTurn,
    params: ThreadStartParams,
    effort: Option<codex_protocol::openai_models::ReasoningEffort>,
    environment: Option<EnvironmentSelection>,
) -> anyhow::Result<()> {
    let PreparedTurn {
        target,
        mut input,
        attachments,
        mut processor,
        bound_output,
    } = turn;
    let is_cloud = matches!(client, AppServerClient::Cloud(_));
    let model = params.model.clone();
    let mut ids = RequestIdSequencer::new();
    let (thread, policy, reviewer) = if let ThreadTarget::Resume(thread_id) = target {
        let response = client
            .request_typed::<ThreadResumeResponse>(ClientRequest::ThreadResume {
                request_id: ids.next(),
                params: ThreadResumeParams {
                    thread_id,
                    exclude_turns: true,
                    ..Default::default()
                },
            })
            .await?;
        (
            response.thread,
            response.approval_policy,
            response.approvals_reviewer,
        )
    } else if let ThreadTarget::Fork(parent) = target {
        let response: ThreadForkResponse = client
            .request_typed(ClientRequest::ThreadFork {
                request_id: ids.next(),
                params: ThreadForkParams {
                    thread_id: parent.to_string(),
                    exclude_turns: true,
                    defer_goal_continuation: true,
                    model: model.clone(),
                    config: effort.as_ref().map(|effort| {
                        HashMap::from([(
                            "model_reasoning_effort".into(),
                            serde_json::json!(effort),
                        )])
                    }),
                    ..Default::default()
                },
            })
            .await?;
        let fork = Uuid::parse_str(&response.thread.id)
            .context("app server returned an invalid fork ID")?;
        anyhow::ensure!(
            fork != parent,
            "app server returned the parent as its own fork"
        );
        (
            response.thread,
            response.approval_policy,
            response.approvals_reviewer,
        )
    } else {
        let request_id = ids.next();
        let expected_cwd = params.cwd.clone();
        let started: ThreadStartResponse = match environment {
            Some(environment) => {
                client
                    .request_handle()
                    .start_cloud_thread_with_environment(request_id, params, environment)
                    .await?
            }
            None => {
                client
                    .request_typed(ClientRequest::ThreadStart { request_id, params })
                    .await?
            }
        };
        if let Some(expected) = expected_cwd {
            anyhow::ensure!(
                started.cwd.as_str() == expected,
                "app server returned working directory {} for --cd {expected}",
                started.cwd.as_str()
            );
        }
        (
            started.thread,
            started.approval_policy,
            started.approvals_reviewer,
        )
    };
    anyhow::ensure!(
        !matches!(
            thread.status,
            codex_app_server_protocol::ThreadStatus::Active { .. }
        ),
        "remote thread already has an active turn"
    );
    if input.is_empty() {
        processor.print_thread_started(&thread.id);
        request_shutdown(&client, &mut ids, &thread.id)
            .await
            .map_err(anyhow::Error::msg)?;
        client.shutdown().await?;
        anyhow::ensure!(
            !processor.output().truncated(),
            "could not write the fork ID"
        );
        return Ok(());
    }
    #[cfg(unix)]
    let interrupt_output = processor.output().enable_interrupts()?;
    processor.print_thread_started(&thread.id);
    approval_warning::warn_if_human_approval(policy, reviewer, /*flags_supported*/ false);
    let (interrupt_tx, interrupt_rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            let _ = interrupt_tx.send(());
            #[cfg(unix)]
            let _ = interrupt_output.send(event_processor::WriteStatus::Interrupted);
        }
    });
    let message_id = is_cloud.then(|| ThreadId::new().to_string());
    append_prompt_files(&client, &mut ids, &thread.id, &attachments, &mut input).await?;
    let response = client
        .request_typed(ClientRequest::TurnStart {
            request_id: ids.next(),
            params: TurnStartParams {
                thread_id: thread.id.clone(),
                turn_trigger: Some("exec".into()),
                client_user_message_id: message_id.clone(),
                input,
                // Cloud exec selects its model at thread creation. Remote overrides
                // apply to the submitted turn, including on resume.
                model: if is_cloud { None } else { model },
                effort,
                ..Default::default()
            },
        })
        .await;
    // Cloud reports local preflight rejections as JSON-RPC invalid params.
    let response: TurnStartResponse = match message_id {
        Some(_) if matches!(&response, Err(TypedRequestError::Server { source, .. }) if source.code == -32602) => {
            response?
        }
        Some(id) => response.with_context(|| {
            format!(
                "Check Cloud thread {} (message {id}) before retrying submission",
                thread.id
            )
        })?,
        None => response?,
    };
    finish_turn(
        client,
        ids,
        ExecTurn {
            // Another client can start a turn on a shared thread.
            follow_goals: false,
            thread_id: thread.id,
            turn_id: response.turn.id,
            pending_review: None,
            ephemeral: thread.ephemeral,
            history_mode: thread.history_mode,
        },
        processor,
        bound_output,
        interrupt_rx,
    )
    .await
}

#[cfg(test)]
#[path = "remote_tests.rs"]
mod tests;
