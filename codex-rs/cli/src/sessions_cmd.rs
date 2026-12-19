use std::io::Write;
use std::num::NonZeroUsize;

use crate::InteractiveRemoteOptions;
use crate::SessionArchiveConfigOverrides;
use chrono::DateTime;
use clap::Args;
use codex_tui::SavedSessionRow;
use codex_tui::SessionArchiveCommandOptions;
use codex_utils_cli::sanitize_terminal_text;

#[derive(Debug, Args)]
#[command(mut_arg("worktree", |arg| arg.hide(true)))]
pub(crate) struct SessionsCommand {
    #[clap(flatten)]
    pub(crate) list: ListOptions,

    #[clap(flatten)]
    pub(crate) remote: InteractiveRemoteOptions,

    #[clap(flatten)]
    pub(crate) config_overrides: SessionArchiveConfigOverrides,
}

#[derive(Debug, Args)]
pub(crate) struct ListOptions {
    /// Filter sessions by a substring of the title.
    #[arg(long, value_name = "TEXT")]
    search: Option<String>,

    /// List archived sessions.
    #[arg(long)]
    archived: bool,

    /// Maximum number of sessions to print (default: 25).
    #[arg(long, value_name = "N", conflicts_with = "all")]
    limit: Option<NonZeroUsize>,

    /// List every matching session.
    #[arg(long)]
    all: bool,

    /// Print session metadata as a JSON array.
    #[arg(long)]
    json: bool,
}

pub(crate) async fn run(
    list: ListOptions,
    options: SessionArchiveCommandOptions,
) -> anyhow::Result<()> {
    let limit = (!list.all).then(|| list.limit.map_or(25, NonZeroUsize::get));
    let rows = codex_tui::run_session_list_command(list.archived, list.search, limit, options)
        .await
        .map_err(|err| anyhow::anyhow!("{err:#}"))?;
    match write_rows(std::io::stdout().lock(), &rows, list.json) {
        Err(error) if error.kind() == std::io::ErrorKind::BrokenPipe => Ok(()),
        result => Ok(result?),
    }
}

fn single_line(text: &str) -> String {
    sanitize_terminal_text(text.into()).replace(['\n', '\t', '\u{2028}', '\u{2029}'], " ")
}

fn write_rows(mut out: impl Write, rows: &[SavedSessionRow], json: bool) -> std::io::Result<()> {
    if json {
        serde_json::to_writer(&mut out, rows)?;
        writeln!(out)?;
    } else if rows.is_empty() {
        writeln!(out, "No matching sessions.")?;
    } else {
        writeln!(out, "ID\tUPDATED (UTC)\tTITLE\tDIRECTORY")?;
        for row in rows {
            let updated = DateTime::from_timestamp(row.updated_at, 0)
                .map(|t| t.format("%Y-%m-%d %H:%M:%S").to_string())
                .unwrap_or_else(|| row.updated_at.to_string());
            let title = row
                .name
                .as_deref()
                .filter(|name| !name.trim().is_empty())
                .unwrap_or(&row.preview);
            writeln!(
                out,
                "{}\t{updated}\t{}\t{}",
                single_line(&row.id),
                single_line(title),
                single_line(&row.cwd)
            )?;
        }
    }
    out.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use codex_app_server_protocol::SessionSource;
    use serde_json::json;

    #[test]
    fn human_rows_stay_on_one_line_and_json_preserves_metadata() -> anyhow::Result<()> {
        let rows = [SavedSessionRow {
            id: "018f0000-0000-7000-8000-000000000001".into(),
            name: None,
            preview: "one\n\x1b[31mtwo\x1b[0m".into(),
            updated_at: 1,
            cwd: "/my  work\tfolder".into(),
            source: SessionSource::Cli,
        }];
        let mut text = Vec::new();
        write_rows(&mut text, &rows, false)?;
        assert_eq!(
            String::from_utf8(text)?.lines().nth(1),
            Some(
                "018f0000-0000-7000-8000-000000000001\t1970-01-01 00:00:01\tone two\t/my  work folder"
            )
        );
        let mut bytes = Vec::new();
        write_rows(&mut bytes, &rows, true)?;
        let result: serde_json::Value = serde_json::from_slice(&bytes)?;
        assert_eq!(
            result,
            json!([{
                "id": rows[0].id, "name": null, "preview": rows[0].preview, "updatedAt": 1,
                "cwd": rows[0].cwd, "source": "cli",
            }])
        );
        Ok(())
    }
}
