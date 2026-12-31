//! Local exec preferences for prompt commands.

use crate::cli::Cli;
use crate::cli::Command;
use codex_utils_cli::ConversationFlag;

#[derive(Debug, Default, clap::Args)]
pub(crate) struct ExecLaunchFlags {
    /// Enable subagent tools by default for a new local thread.
    ///
    /// With models that use the legacy tool selection, features.multi_agent=false
    /// can keep the tools disabled.
    #[arg(long, overrides_with_all = ["subagents", "no_subagents"])]
    subagents: bool,

    /// Disable subagent tools by default for a new local thread.
    ///
    /// The thread can retain this choice on resume and fork. Enabling
    /// features.multi_agent_v2 takes precedence over this preference.
    #[arg(long, overrides_with_all = ["subagents", "no_subagents"])]
    no_subagents: bool,
}

#[derive(Debug, Default, clap::Args)]
pub(crate) struct PromptOptions {
    /// Attach a local regular file to the prompt. Repeat to attach several.
    #[arg(long = "attach", value_name = "FILE")]
    pub(crate) attachments: Vec<std::path::PathBuf>,

    /// Select the built-in web search mode for local exec. Full access can promote cached to live.
    #[arg(long, value_name = "MODE", value_parser = ["disabled", "cached", "indexed", "live"])]
    web_search: Option<String>,

    /// Choose the reviewer for on-request or granular approvals in local exec. Resume saves it.
    #[arg(long, value_parser = ["user", "auto-review", "auto_review"])]
    approvals_reviewer: Option<String>,
}

impl Cli {
    fn apply_prompt_options(&mut self) -> anyhow::Result<()> {
        let mut child = match &mut self.command {
            Some(Command::Resume(args)) => Some(&mut args.prompt_options),
            Some(Command::Fork(args)) => Some(&mut args.prompt_options),
            Some(Command::Review(_)) | None => None,
        };
        if let Some(options) = child.as_deref_mut() {
            self.prompt_options
                .attachments
                .append(&mut options.attachments);
        }
        let child = child.as_deref();
        let reviewer = child
            .and_then(|options| options.approvals_reviewer.as_deref())
            .or(self.prompt_options.approvals_reviewer.as_deref())
            .map(|reviewer| reviewer.replace('-', "_"));
        let web_search = child
            .and_then(|options| options.web_search.as_ref())
            .or(self.prompt_options.web_search.as_ref())
            .cloned();
        if !self.prompt_options.attachments.is_empty() {
            anyhow::ensure!(
                !matches!(self.command, Some(Command::Review(_))),
                "--attach requires an exec prompt, resume, or fork"
            );
            anyhow::ensure!(
                !self.cloud.enabled && !self.ephemeral,
                "--attach requires a saved session on a local or remote app server"
            );
        }
        if self.cloud.enabled
            || self.remote.is_some()
            || matches!(self.command, Some(Command::Review(_)))
        {
            anyhow::ensure!(
                web_search.is_none(),
                "--web-search requires a local exec prompt, resume, or fork"
            );
            anyhow::ensure!(
                reviewer.is_none(),
                "--approvals-reviewer requires a local exec prompt, resume, or fork"
            );
            return Ok(());
        }
        anyhow::ensure!(
            reviewer.is_none() || !self.auto_review,
            "--approvals-reviewer cannot be combined with --approve-for-me"
        );
        self.apply_local_value(ConversationFlag::WEB_SEARCH, web_search)?;
        let mut flag = ConversationFlag::APPROVALS_REVIEWER;
        if self.auto_review || self.root_auto_review {
            flag.usage = "--approve-for-me";
            flag.advice = " without this override for automatic review";
        }
        self.apply_local_value(flag, reviewer)
    }

    pub(crate) fn apply_launch_flags(&mut self) -> anyhow::Result<()> {
        self.apply_prompt_options()?;
        let requested = self.launch_flags.subagents || self.launch_flags.no_subagents;
        if self.command.is_some() || self.remote.is_some() || self.cloud.enabled {
            anyhow::ensure!(
                !requested,
                "--subagents and --no-subagents require a fresh local exec prompt"
            );
            return Ok(());
        }
        ConversationFlag::SUBAGENTS.apply(
            &self.shared.override_usage,
            &mut self.config_overrides,
            requested.then_some(self.launch_flags.subagents.into()),
        );
        Ok(())
    }
}
