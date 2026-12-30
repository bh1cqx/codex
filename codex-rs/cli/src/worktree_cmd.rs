//! Print the current checkout of one saved session.
use std::io::IsTerminal;
use std::io::Write;

use crate::InteractiveRemoteOptions;
use crate::SessionArchiveConfigOverrides;
use crate::agents_web::resolve_current_worktree;
use crate::history_output::finish_output;
use crate::session_link;
use crate::sessions_cmd::current_session_id;
use crate::sessions_cmd::single_line;
use crate::sessions_cmd::write_json_line;
use anyhow::Context;
use clap::Args;
use codex_tui::SavedSessionTarget;
use codex_tui::SessionArchiveCommandOptions;

#[derive(Debug, Args)]
#[group(required = current_session_id().is_none(), multiple = false)]
pub(super) struct WorktreeTarget {
    /// Session UUID or exact name. Defaults to the current session inside a session shell.
    #[arg(value_name = "SESSION")]
    session: Option<String>,

    /// Locate the current checkout of the session or saved side chat in a copied CCX link.
    #[arg(long, value_name = "URL")]
    from_link: Option<String>,
}

#[derive(Debug, Args)]
#[command(mut_arg("worktree", |arg| arg.hide(true)))]
pub(super) struct WorktreeCommand {
    #[command(flatten)]
    pub(super) target: WorktreeTarget,
    #[command(flatten)]
    pub(super) remote: InteractiveRemoteOptions,
    #[command(flatten)]
    pub(super) config_overrides: SessionArchiveConfigOverrides,

    /// Print the checkout path, branch, and source as JSON, or null if no checkout was found.
    #[arg(long)]
    pub(super) json: bool,
}

pub(super) async fn run(
    target: WorktreeTarget,
    json: bool,
    options: SessionArchiveCommandOptions,
) -> anyhow::Result<()> {
    let session = target.session.or_else(current_session_id);
    let target = if let Some(url) = target.from_link {
        let link = session_link::from_url(&url)?;
        SavedSessionTarget::Linked {
            main: link.main,
            side: link.side,
        }
    } else {
        SavedSessionTarget::NameOrId(
            session
                .as_deref()
                .context("A session or --from-link is required.")?,
        )
    };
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

#[cfg(test)]
mod tests {
    use crate::MultitoolCli;
    use crate::Subcommand;
    use clap::Parser;

    #[test]
    fn worktree_accepts_a_link_or_a_literal_session() {
        let url = "https://ccx.example/?thread=00000000-0000-4000-8000-000000000001";
        let parse = |args: &[&str]| {
            MultitoolCli::try_parse_from(
                ["ccx", "worktree"].into_iter().chain(args.iter().copied()),
            )
        };
        let Some(Subcommand::Worktree(linked)) =
            parse(&["--json", "--from-link", url]).unwrap().subcommand
        else {
            panic!("expected worktree")
        };
        assert_eq!(linked.target.from_link.as_deref(), Some(url));
        assert!(linked.target.session.is_none());
        let Some(Subcommand::Worktree(named)) = parse(&[url]).unwrap().subcommand else {
            panic!("expected worktree")
        };
        assert_eq!(named.target.session.as_deref(), Some(url));
        assert!(named.target.from_link.is_none());
        assert_eq!(
            parse(&["session", "--from-link", url]).unwrap_err().kind(),
            clap::error::ErrorKind::ArgumentConflict
        );
        assert!(parse(&["--from-link"]).is_err());
    }
}
