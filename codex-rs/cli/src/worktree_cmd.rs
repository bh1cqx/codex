//! Print the current checkout of one saved session.
use std::io::IsTerminal;
use std::io::Write;

use crate::InteractiveRemoteOptions;
use crate::SessionArchiveConfigOverrides;
use crate::history_output::finish_output;
use crate::session_link::SessionLinkTarget;
use crate::sessions_cmd::single_line;
use crate::sessions_cmd::write_json_line;
use anyhow::Context;
use clap::Args;
use codex_app_server_protocol::SessionWorktree;
use codex_tui::SessionArchiveCommandOptions;

#[derive(Debug, Args)]
#[command(mut_arg("worktree", |arg| arg.hide(true)))]
pub(super) struct WorktreeCommand {
    #[command(flatten)]
    pub(super) target: SessionLinkTarget,
    #[command(flatten)]
    pub(super) remote: InteractiveRemoteOptions,
    #[command(flatten)]
    pub(super) config_overrides: SessionArchiveConfigOverrides,

    /// Print the current branch name. Exits with an error if HEAD is detached.
    #[arg(long, conflicts_with = "json")]
    pub(super) branch: bool,

    /// Print the checkout path, branch, and source as JSON, or null if no checkout was found.
    #[arg(long)]
    pub(super) json: bool,
}

pub(super) async fn run(
    mut target: SessionLinkTarget,
    json: bool,
    branch: bool,
    options: SessionArchiveCommandOptions,
) -> anyhow::Result<()> {
    let (target, _) = target.resolve()?;
    let lookup = codex_tui::session_worktree(target, options)
        .await
        .map_err(|error| anyhow::anyhow!("{error:#}"))?;
    let worktree = match lookup {
        codex_tui::SessionWorktreeLookup::Verified(worktree) => worktree,
        codex_tui::SessionWorktreeLookup::Local { cwd, command } => {
            codex_app_server::worktree::resolve(&cwd, command)
                .await?
                .worktree
        }
    };
    let stdout = std::io::stdout();
    let output = if json {
        write_json_line(stdout.lock(), &worktree)
    } else {
        let value = worktree_text(worktree.as_ref(), branch)?;
        if stdout.is_terminal() {
            writeln!(stdout.lock(), "{}", single_line(value))
        } else {
            writeln!(stdout.lock(), "{value}")
        }
    };
    Ok(finish_output(output)?)
}

fn worktree_text(worktree: Option<&SessionWorktree>, branch: bool) -> anyhow::Result<&str> {
    let worktree = worktree.context("Could not identify a local Git worktree for this session.")?;
    if branch {
        worktree
            .branch
            .as_deref()
            .context("The session worktree has a detached HEAD.")
    } else {
        Ok(worktree.path.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::worktree_text;
    use crate::MultitoolCli;
    use crate::Subcommand;
    use clap::Parser;

    #[test]
    fn plain_worktree_fields_distinguish_a_detached_head_from_a_missing_checkout() {
        let mut worktree = codex_app_server_protocol::SessionWorktree {
            path: codex_utils_path_uri::LegacyAppPathString::from_string("/checkout".to_owned()),
            branch: Some("fix/checkout".to_owned()),
            source: codex_app_server_protocol::SessionWorktreeSource::Command,
        };
        assert_eq!(
            worktree_text(Some(&worktree), true).unwrap(),
            "fix/checkout"
        );
        worktree.branch = None;
        assert_eq!(worktree_text(Some(&worktree), false).unwrap(), "/checkout");
        let detached = worktree_text(Some(&worktree), true).unwrap_err();
        assert!(detached.to_string().contains("detached HEAD"));
        let missing = worktree_text(None, true).unwrap_err();
        assert!(missing.to_string().contains("Could not identify"));
    }

    #[test]
    fn worktree_accepts_a_link_or_a_literal_session() {
        let url = "https://ccx.example/?thread=00000000-0000-4000-8000-000000000001";
        let parse = |args: &[&str]| {
            MultitoolCli::try_parse_from(
                ["ccx", "worktree"].into_iter().chain(args.iter().copied()),
            )
        };
        for flag in ["--json", "--branch"] {
            let Some(Subcommand::Worktree(linked)) =
                parse(&[flag, "--from-link", url]).unwrap().subcommand
            else {
                panic!("expected worktree")
            };
            assert_eq!(linked.branch, flag == "--branch");
            assert_eq!(linked.target.from_link.as_deref(), Some(url));
            assert!(linked.target.session.is_none());
        }
        let Some(Subcommand::Worktree(named)) = parse(&[url]).unwrap().subcommand else {
            panic!("expected worktree")
        };
        assert_eq!(named.target.session.as_deref(), Some(url));
        assert!(named.target.from_link.is_none());
        assert_eq!(
            parse(&["session", "--from-link", url]).unwrap_err().kind(),
            clap::error::ErrorKind::ArgumentConflict
        );
        assert_eq!(
            parse(&["--branch", "--json", "session"])
                .unwrap_err()
                .kind(),
            clap::error::ErrorKind::ArgumentConflict
        );
        assert!(parse(&["--from-link"]).is_err());
    }
}
