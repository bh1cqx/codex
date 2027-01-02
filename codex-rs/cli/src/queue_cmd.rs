use std::io::Read;
use std::io::Write;
use std::num::NonZeroUsize;
use std::path::PathBuf;

use anyhow::Context;
use clap::Arg;
use clap::ArgMatches;
use clap::Command;
use clap::CommandFactory;
use clap::Parser;
use clap::builder::NonEmptyStringValueParser;
use clap::error::ErrorKind;
use clap::parser::ValueSource;
use codex_app_server_protocol::QueuedSubmission;
use codex_app_server_protocol::QueuedSubmissionText;
use codex_app_server_protocol::UserInput;
use codex_arg0::Arg0DispatchPaths;
use codex_protocol::user_input::MAX_USER_INPUT_TEXT_CHARS;
use codex_tui::Cli as TuiCli;
use codex_utils_cli::CliConfigOverrides;
use codex_utils_cli::sanitize_terminal_text;

use crate::InteractiveRemoteOptions;
use crate::SessionArchiveConfigOverrides;
use crate::finalize_session_archive_interactive;
use crate::history_output::finish_output;
use crate::history_output::is_single_line_id;
use crate::history_output::write_ids_json;
use crate::resolve_remote_endpoint;
use crate::session_link::SessionLinkTarget;
use crate::sessions_cmd::single_line;
use crate::sessions_cmd::write_json_line;

#[derive(Debug, Parser)]
#[command(defer(configure_help), mut_arg("session", |arg| arg.long("thread").value_name("THREAD")))]
pub(crate) struct QueueCommand {
    #[command(flatten)]
    target: SessionLinkTarget,

    /// Message text to queue.
    #[arg(
        long,
        value_name = "TEXT",
        value_parser = NonEmptyStringValueParser::new(),
        required_unless_present_any = ["message_stdin", "attachments", "list", "remove"],
        conflicts_with = "message_stdin"
    )]
    message: Option<String>,

    /// Read the message as UTF-8 from standard input, preserving whitespace and line breaks.
    #[arg(long)]
    message_stdin: bool,

    /// Attach a local regular file as a path on the session host. Repeat to attach several.
    #[arg(long = "attach", value_name = "FILE", conflicts_with = "list")]
    attachments: Vec<PathBuf>,

    /// List pending messages in queue order without starting or resuming the session.
    /// Uploaded files appear by name. Use --id to see their paths.
    #[arg(long, conflicts_with_all = ["message", "message_stdin", "client_message_id", "resume"])]
    list: bool,

    /// Remove one pending message by its queue ID.
    #[arg(long, value_name = "ID", value_parser = NonEmptyStringValueParser::new(),
        conflicts_with_all = ["list", "id", "ids", "json", "message", "message_stdin", "attachments", "client_message_id", "resume"])]
    remove: Option<String>,

    /// Correct the text of a pending message by its queue ID, keeping its attachments and place.
    #[arg(long, value_name = "ID", value_parser = NonEmptyStringValueParser::new(),
        conflicts_with_all = ["list", "remove", "id", "ids", "json", "attachments", "client_message_id", "resume"])]
    edit: Option<String>,

    /// Choose which editable text part to change, starting at 1. Required when there are several.
    #[arg(long, requires = "edit", value_name = "N")]
    part: Option<NonZeroUsize>,

    /// Read one pending submission from --list by its queue ID. Plain output preserves line breaks.
    #[arg(long, requires = "list", value_name = "ID", value_parser = NonEmptyStringValueParser::new())]
    id: Option<String>,

    /// Print only submission IDs in queue order. Use --json for an array.
    #[arg(long, requires = "list", conflicts_with = "id")]
    ids: bool,

    /// Print the queue as a JSON array, or the single submission object with --id.
    #[arg(long, requires = "list", conflicts_with_all = ["message", "message_stdin", "client_message_id", "resume"])]
    json: bool,

    /// Client ID to attach to the message. By default, each invocation generates a new ID.
    /// Supporting CCX daemons reuse the existing submission while it remains queued in this thread.
    #[arg(long, value_name = "ID", value_parser = NonEmptyStringValueParser::new())]
    client_message_id: Option<String>,

    /// After printing the queue receipt, try to resume the thread on the local or --remote server.
    /// A failed resume produces a warning and the command still succeeds.
    #[arg(long)]
    resume: bool,

    #[clap(flatten)]
    remote: InteractiveRemoteOptions,

    #[clap(flatten)]
    pub(crate) config_overrides: SessionArchiveConfigOverrides,
}

fn read_queue_message(stdin: impl Read, allow_empty: bool) -> anyhow::Result<String> {
    let mut text = String::new();
    stdin
        .take((4 * MAX_USER_INPUT_TEXT_CHARS + 1) as u64)
        .read_to_string(&mut text)
        .context("Could not read the queued message from standard input as UTF-8")?;
    anyhow::ensure!(
        allow_empty || !text.is_empty(),
        "Standard input contained no message."
    );
    anyhow::ensure!(
        text.len() <= MAX_USER_INPUT_TEXT_CHARS
            || text.chars().count() <= MAX_USER_INPUT_TEXT_CHARS,
        "Queued messages cannot exceed {MAX_USER_INPUT_TEXT_CHARS} characters."
    );
    Ok(text)
}

/// Only inherited options need restrictions; queue owns its other arguments.
fn restricted_options(command: &Command) -> impl Iterator<Item = &Arg> {
    command.get_arguments().filter(|arg| {
        !matches!(
            arg.get_long(),
            Some(
                "remote"
                    | "remote-auth-token-env"
                    | "config"
                    | "enable"
                    | "disable"
                    | "profile"
                    | "strict-config"
            )
        )
    })
}

fn configure_help(command: Command) -> Command {
    let interactive = TuiCli::command();
    command.mut_args(|arg| {
        if arg.get_long() == Some("config") {
            arg.long_help(None).help("Deprecated. Override a legacy startup configuration key. Queued messages use the thread's model.")
        } else if !restricted_options(&interactive).any(|shared| shared.get_id() == arg.get_id()) {
            arg
        } else if arg.get_long() == Some("cd") {
            arg.help_heading("Local server options (without --remote)")
        } else {
            arg.hide(true)
        }
    })
}

/// Check both scopes before root flags such as `--approve-for-me` become config overrides.
pub(super) fn validate_options(command: &Command, root: &ArgMatches) -> Result<(), clap::Error> {
    let Some(queue) = root.subcommand_matches("queue") else {
        return Ok(());
    };
    let remote = root
        .get_one::<String>("remote")
        .or_else(|| queue.get_one::<String>("remote"));
    let supplied = [root, queue].into_iter().flat_map(|scope| {
        scope
            .ids()
            .filter(|id| scope.value_source(id.as_str()) == Some(ValueSource::CommandLine))
    });
    for id in supplied {
        let Some(arg) = restricted_options(command).find(|arg| arg.get_id() == id) else {
            continue;
        };
        let message = match arg.get_long() {
            Some("cd") if remote.is_none() => continue,
            Some("cd") => "`codex queue` does not support `--cd` with `--remote`".to_string(),
            // These flags already have dedicated diagnostics in the CLI and session startup.
            Some("worktree" | "no-daemon") => continue,
            Some("model") => {
                "`codex queue` does not support `--model`; queued messages use the thread's model"
                    .to_string()
            }
            Some("image") => "`codex queue` does not support image attachments".to_string(),
            Some(name) => format!("`codex queue` does not support `--{name}`"),
            None => {
                "`codex queue` does not accept a positional prompt; use `--message`".to_string()
            }
        };
        return Err(clap::Error::raw(ErrorKind::ArgumentConflict, message));
    }
    Ok(())
}

pub(crate) async fn run_queue_command(
    command: QueueCommand,
    interactive: TuiCli,
    root_config_overrides: CliConfigOverrides,
    root_remote: Option<String>,
    root_remote_auth_token_env: Option<String>,
    arg0_paths: Arg0DispatchPaths,
) -> anyhow::Result<()> {
    let QueueCommand {
        mut target,
        message,
        message_stdin,
        attachments,
        list,
        remove,
        edit,
        part,
        id,
        ids,
        json,
        client_message_id,
        resume,
        remote,
        config_overrides,
    } = command;
    let (target, _) = target.resolve()?;
    let cli =
        finalize_session_archive_interactive(interactive, root_config_overrides, config_overrides);
    if cli.config_overrides.raw_overrides.iter().any(|entry| {
        entry
            .split_once('=')
            .is_some_and(|(key, _)| key.trim() == "model")
    }) {
        anyhow::bail!(
            "`codex queue` does not support a `model` config override; queued messages use the thread's model"
        );
    }
    let explicit_remote_endpoint = resolve_remote_endpoint(
        remote.remote.or(root_remote),
        remote.remote_auth_token_env.or(root_remote_auth_token_env),
    )?;
    let options = codex_tui::SessionArchiveCommandOptions {
        cli,
        arg0_paths,
        explicit_remote_endpoint,
    };
    if let Some(id) = remove {
        let deleted = codex_tui::remove_session_queue_item(target, id, options)
            .await
            .map_err(|error| anyhow::anyhow!("{error:#}"))?;
        let receipt = if deleted {
            "Removed queued message."
        } else {
            "No pending message matched that ID."
        };
        return Ok(finish_output(writeln!(
            std::io::stdout().lock(),
            "{receipt}"
        ))?);
    }
    if list {
        if ids {
            let ids = codex_tui::list_session_queue_ids(target, options)
                .await
                .map_err(|error| anyhow::anyhow!("{error:#}"))?;
            let out = std::io::BufWriter::new(std::io::stdout().lock());
            return Ok(finish_output(write_queue_ids(out, &ids, json))?);
        }
        if let Some(id) = id {
            let item = codex_tui::read_session_queue_item(target, &id, options, json)
                .await
                .map_err(|error| anyhow::anyhow!("{error:#}"))?;
            let out = std::io::BufWriter::new(std::io::stdout().lock());
            let result = match item {
                codex_tui::SessionQueueItem::Full(row) => {
                    write_json_line(out, &QueueEntry::from(row))
                }
                codex_tui::SessionQueueItem::Text(row) => write_queue_item(out, row),
            };
            return Ok(finish_output(result)?);
        }
        if json {
            let rows = codex_tui::list_session_queue(target, options, QueueEntry::from)
                .await
                .map_err(|error| anyhow::anyhow!("{error:#}"))?;
            let out = std::io::BufWriter::new(std::io::stdout().lock());
            return Ok(finish_output(write_json_line(out, &rows))?);
        }
        let rows = codex_tui::list_session_queue_text(target, options, queue_line)
            .await
            .map_err(|error| anyhow::anyhow!("{error:#}"))?;
        let mut out = std::io::BufWriter::new(std::io::stdout().lock());
        let result = if rows.is_empty() {
            writeln!(out, "No queued messages.")
        } else {
            rows.iter().try_for_each(|row| writeln!(out, "{row}"))
        };
        return Ok(finish_output(result.and_then(|()| out.flush()))?);
    }
    let message = if message_stdin {
        Some(read_queue_message(
            std::io::stdin().lock(),
            edit.is_some() || !attachments.is_empty(),
        )?)
    } else {
        message
    };
    if let Some(id) = edit {
        let text = message.context("Supply the new text with --message or --message-stdin.")?;
        let changed = codex_tui::edit_session_queue_text(target, &id, part, text, options)
            .await
            .map_err(|error| anyhow::anyhow!("{error:#}"))?;
        let receipt = if changed {
            "Updated queued message."
        } else {
            "Queued text already matches."
        };
        return Ok(finish_output(writeln!(
            std::io::stdout().lock(),
            "{receipt}"
        ))?);
    }
    let output = codex_tui::run_session_queue_for_target(
        target,
        message.filter(|text| !text.is_empty()),
        &attachments,
        client_message_id,
        resume,
        options,
        |receipt| {
            let mut out = std::io::stdout().lock();
            writeln!(out, "{receipt}")?;
            out.flush()
        },
    )
    .await
    .map_err(|error| anyhow::anyhow!("{error:#}"))?;
    Ok(finish_output(output)?)
}

#[derive(PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct QueueEntry {
    id: String,
    client_user_message_id: String,
    input: Vec<UserInput>,
}

impl From<QueuedSubmission> for QueueEntry {
    fn from(row: QueuedSubmission) -> Self {
        Self {
            id: row.id,
            client_user_message_id: row.client_user_message_id,
            input: row.input,
        }
    }
}

fn write_queue_ids(mut out: impl Write, ids: &[String], json: bool) -> std::io::Result<()> {
    if json {
        return write_ids_json(out, ids);
    }
    if ids.iter().any(|id| !is_single_line_id(id)) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "A queue ID contains a line break or terminal control character. Use --ids --json to read its exact value.",
        ));
    }
    for id in ids {
        writeln!(out, "{id}")?;
    }
    out.flush()
}

fn write_queue_item(mut out: impl Write, row: QueuedSubmissionText) -> std::io::Result<()> {
    let mut needs_newline = true;
    for (i, part) in row.parts.into_iter().enumerate() {
        if i > 0 && needs_newline {
            out.write_all(b"\n")?;
        }
        let text = sanitize_terminal_text(part.into());
        out.write_all(text.as_bytes())?;
        needs_newline = !text.ends_with('\n');
    }
    if needs_newline {
        out.write_all(b"\n")?;
    }
    out.flush()
}

fn queue_line(row: QueuedSubmissionText) -> String {
    let mut line = format!("{}\t", single_line(&row.id));
    for (i, part) in row.parts.iter().enumerate() {
        if i > 0 {
            line.push(' ');
        }
        line.push_str(&single_line(part));
    }
    line
}
