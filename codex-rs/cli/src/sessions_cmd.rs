use std::io::Write;
use std::num::NonZeroUsize;

use crate::InteractiveRemoteOptions;
use crate::SessionArchiveConfigOverrides;
use chrono::DateTime;
use clap::Args;
use clap::builder::NonEmptyStringValueParser;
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

    /// Find text in saved prompts and replies and show a matching excerpt.
    #[arg(long, value_name = "TEXT", conflicts_with = "search", value_parser = message_query)]
    contains: Option<String>,

    /// Only show sessions saved with this exact working directory.
    #[arg(
        long = "cwd",
        value_name = "DIR",
        value_hint = clap::ValueHint::DirPath,
        value_parser = NonEmptyStringValueParser::new()
    )]
    working_directory: Option<String>,

    /// List archived sessions.
    #[arg(long)]
    archived: bool,

    /// Maximum number of sessions to print (default: 25).
    #[arg(long, value_name = "N", conflicts_with = "all")]
    limit: Option<NonZeroUsize>,

    /// List every matching session.
    #[arg(long)]
    all: bool,

    /// Print the results as a JSON array.
    #[arg(long)]
    json: bool,
}

pub(crate) async fn run(
    list: ListOptions,
    options: SessionArchiveCommandOptions,
) -> anyhow::Result<()> {
    let limit = (!list.all).then(|| list.limit.map_or(25, NonZeroUsize::get));
    let rows = match list.contains {
        Some(text) => {
            codex_tui::run_session_content_search_command_in_directory(
                list.archived,
                text,
                list.working_directory,
                limit,
                options,
            )
            .await
        }
        None => {
            codex_tui::run_session_list_command_in_directory(
                list.archived,
                list.search,
                list.working_directory,
                limit,
                options,
            )
            .await
        }
    }
    .map_err(|err| anyhow::anyhow!("{err:#}"))?;
    match write_rows(std::io::stdout().lock(), &rows, list.json) {
        Err(error) if error.kind() == std::io::ErrorKind::BrokenPipe => Ok(()),
        result => Ok(result?),
    }
}

fn message_query(text: &str) -> Result<String, String> {
    if text.trim().is_empty() {
        Err("enter text to find in a saved conversation".to_string())
    } else {
        Ok(text.to_owned())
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
        let has_snippets = rows.iter().any(|row| row.snippet.is_some());
        let match_column = if has_snippets { "\tMATCH" } else { "" };
        writeln!(out, "ID\tUPDATED (UTC)\tTITLE\tDIRECTORY{match_column}")?;
        for row in rows {
            let updated = DateTime::from_timestamp(row.updated_at, 0)
                .map(|t| t.format("%Y-%m-%d %H:%M:%S").to_string())
                .unwrap_or_else(|| row.updated_at.to_string());
            let title = row
                .name
                .as_deref()
                .filter(|name| !name.trim().is_empty())
                .unwrap_or(&row.preview);
            write!(
                out,
                "{}\t{updated}\t{}\t{}",
                single_line(&row.id),
                single_line(title),
                single_line(&row.cwd)
            )?;
            if has_snippets {
                write!(
                    out,
                    "\t{}",
                    single_line(row.snippet.as_deref().unwrap_or_default())
                )?;
            }
            writeln!(out)?;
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
        let mut rows = [SavedSessionRow {
            id: "018f0000-0000-7000-8000-000000000001".into(),
            name: None,
            preview: "one\n\x1b[31mtwo\x1b[0m".into(),
            updated_at: 1,
            cwd: "/my  work\tfolder".into(),
            source: SessionSource::Cli,
            snippet: None,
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
        let snippet = "a\tmatching\n\x1b[31mphrase\x1b[0m";
        rows[0].snippet = Some(snippet.to_owned());
        let mut text = Vec::new();
        write_rows(&mut text, &rows, false)?;
        let text = String::from_utf8(text)?;
        assert_eq!(text.lines().count(), 2);
        assert!(text.lines().next().unwrap().ends_with("\tMATCH"));
        assert!(text.ends_with("\ta matching phrase\n"));
        let mut bytes = Vec::new();
        write_rows(&mut bytes, &rows, true)?;
        let result: serde_json::Value = serde_json::from_slice(&bytes)?;
        assert_eq!(result[0]["snippet"], snippet);
        assert_eq!(result[0]["preview"], rows[0].preview);
        Ok(())
    }
}
