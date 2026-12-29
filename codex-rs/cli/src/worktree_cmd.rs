//! Print the current checkout of one saved session.
use std::io::IsTerminal;
use std::io::Write;

use crate::SessionArchiveCommand;
use crate::agents_web::resolve_current_worktree;
use crate::history_output::finish_output;
use crate::sessions_cmd::single_line;
use crate::sessions_cmd::write_json_line;
use clap::Args;
use codex_protocol::ThreadId;
use codex_protocol::shell_environment::CODEX_THREAD_ID_ENV_VAR;
use codex_tui::SessionArchiveCommandOptions;

#[derive(Debug, Args)]
#[command(mut_arg("worktree", |arg| arg.hide(true)))]
#[command(mut_arg("target", current_session_default))]
pub(super) struct WorktreeCommand {
    #[command(flatten)]
    pub(super) session: SessionArchiveCommand,

    /// Print the checkout path, branch, and source as JSON, or null if no checkout was found.
    #[arg(long)]
    pub(super) json: bool,
}

fn current_session_default(arg: clap::Arg) -> clap::Arg {
    let arg =
        arg.help("Session UUID or name. Defaults to the current session inside a session shell.");
    if std::env::var(CODEX_THREAD_ID_ENV_VAR).is_ok_and(|id| ThreadId::from_string(&id).is_ok()) {
        arg.env(CODEX_THREAD_ID_ENV_VAR)
            .required(false)
            .hide_env_values(true)
    } else {
        arg
    }
}

pub(super) async fn run(
    target: &str,
    json: bool,
    options: SessionArchiveCommandOptions,
) -> anyhow::Result<()> {
    let (cwd, command) = codex_tui::session_worktree_directories(target, options)
        .await
        .map_err(|error| anyhow::anyhow!("{error:#}"))?;
    let result = resolve_current_worktree(&cwd, command).await?;
    let worktree = &result["worktree"];
    let stdout = std::io::stdout();
    let output = if json {
        write_json_line(stdout.lock(), worktree)
    } else {
        let path = worktree["path"].as_str().ok_or_else(|| {
            anyhow::anyhow!("Could not identify a local Git worktree for this session.")
        })?;
        if stdout.is_terminal() {
            writeln!(stdout.lock(), "{}", single_line(path))
        } else {
            writeln!(stdout.lock(), "{path}")
        }
    };
    Ok(finish_output(output)?)
}
