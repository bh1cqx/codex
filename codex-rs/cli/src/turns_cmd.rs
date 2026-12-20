//! List saved turn IDs for use with a single-turn export.

use crate::SessionArchiveCommand;
use crate::sessions_cmd::single_line;
use crate::sessions_cmd::utc_timestamp;
use crate::sessions_cmd::write_json_line;
use clap::Args;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::TurnStatus;
use codex_tui::SavedTurnRow;
use codex_tui::SessionArchiveCommandOptions;
use std::io;
use std::io::Write;
use std::num::NonZeroUsize;
use std::ops::ControlFlow;

#[derive(Debug, Args)]
#[command(mut_arg("worktree", |arg| arg.hide(true)))]
pub(super) struct TurnsCommand {
    #[command(flatten)]
    pub(super) session: SessionArchiveCommand,

    #[command(flatten)]
    pub(super) list: ListOptions,
}

#[derive(Debug, Args)]
pub(super) struct ListOptions {
    /// Print the earliest matching turns first.
    #[arg(long)]
    oldest_first: bool,

    /// Include matching outcomes. Repeat to include several.
    #[arg(long, value_name = "STATUS", value_parser = status_parser())]
    status: Vec<TurnStatus>,

    /// Maximum number of matching turns to print (default: 25).
    #[arg(long, value_name = "N", conflicts_with = "all")]
    limit: Option<NonZeroUsize>,

    /// List every matching turn.
    #[arg(long)]
    all: bool,

    /// Print a JSON array of turn metadata.
    #[arg(long, conflicts_with = "jsonl")]
    json: bool,

    /// Write one JSON object per matching turn as pages arrive.
    #[arg(long)]
    jsonl: bool,
}

fn status_name(status: &TurnStatus) -> &'static str {
    match status {
        TurnStatus::Completed => "completed",
        TurnStatus::Failed => "failed",
        TurnStatus::Interrupted => "interrupted",
        TurnStatus::InProgress => "in-progress",
    }
}

fn status_parser() -> impl clap::builder::TypedValueParser<Value = TurnStatus> {
    use clap::builder::PossibleValuesParser;
    use clap::builder::TypedValueParser;
    const STATUSES: [TurnStatus; 4] = [
        TurnStatus::Completed,
        TurnStatus::Failed,
        TurnStatus::Interrupted,
        TurnStatus::InProgress,
    ];
    PossibleValuesParser::new(STATUSES.iter().map(status_name)).map(|name| {
        STATUSES
            .into_iter()
            .find(|status| status_name(status) == name)
            .expect("validated turn status")
    })
}

pub(super) async fn run(
    target: &str,
    list: ListOptions,
    options: SessionArchiveCommandOptions,
) -> anyhow::Result<()> {
    let direction = if list.oldest_first {
        SortDirection::Asc
    } else {
        SortDirection::Desc
    };
    let limit = (!list.all).then(|| list.limit.map_or(25, NonZeroUsize::get));
    let stdout = io::stdout();
    let mut rows = Vec::new();
    let mut first = true;
    codex_tui::visit_saved_turns(target, direction, &list.status, limit, options, |row| {
        let result = if list.json {
            rows.push(row);
            Ok(())
        } else if list.jsonl {
            write_json_line(stdout.lock(), &row)
        } else {
            write_table_row(stdout.lock(), &row, first)
        };
        first = false;
        match result {
            Ok(()) => Ok(ControlFlow::Continue(())),
            Err(error) if error.kind() == io::ErrorKind::BrokenPipe => Ok(ControlFlow::Break(())),
            Err(error) => Err(error),
        }
    })
    .await
    .map_err(|err| anyhow::anyhow!("{err:#}"))?;
    let result = if list.json {
        write_json_line(stdout.lock(), &rows)
    } else if first && !list.jsonl {
        writeln!(stdout.lock(), "No matching turns.")
    } else {
        Ok(())
    };
    match result {
        Err(error) if error.kind() == io::ErrorKind::BrokenPipe => Ok(()),
        result => Ok(result?),
    }
}

fn write_table_row(mut out: impl Write, row: &SavedTurnRow, first: bool) -> io::Result<()> {
    if first {
        writeln!(out, "ID\tSTATUS\tSTARTED (UTC)\tDURATION (ms)")?;
    }
    let status = status_name(&row.status);
    let start = row
        .started_at
        .map(utc_timestamp)
        .unwrap_or_else(|| "-".into());
    let duration = row
        .duration_ms
        .map(|ms| ms.to_string())
        .unwrap_or_else(|| "-".into());
    writeln!(
        out,
        "{}\t{status}\t{start}\t{duration}",
        single_line(&row.id)
    )?;
    out.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::MultitoolCli;
    use crate::Subcommand;
    use clap::Parser;

    #[test]
    fn parses_statuses_and_rejects_conflicting_output_or_limits() {
        let cli = MultitoolCli::try_parse_from([
            "codex",
            "turns",
            "notes",
            "--status",
            "in-progress",
            "--status",
            "failed",
            "--oldest-first",
            "--jsonl",
        ])
        .unwrap();
        let Some(Subcommand::Turns(cmd)) = cli.subcommand else {
            panic!("expected turns")
        };
        assert_eq!(cmd.session.target, "notes");
        assert_eq!(
            cmd.list.status,
            [TurnStatus::InProgress, TurnStatus::Failed]
        );
        assert!(cmd.list.oldest_first && cmd.list.jsonl);
        for flags in [
            &["--all", "--limit", "2"][..],
            &["--json", "--jsonl"],
            &["--limit", "0"],
            &["--status", "other"],
        ] {
            assert!(
                MultitoolCli::try_parse_from(
                    ["codex", "turns", "notes"]
                        .into_iter()
                        .chain(flags.iter().copied())
                )
                .is_err()
            );
        }
    }

    #[test]
    fn output_preserves_ids_and_distinguishes_missing_times_from_zero() -> io::Result<()> {
        let rows = [
            SavedTurnRow {
                id: "older".into(),
                status: TurnStatus::Failed,
                started_at: Some(0),
                completed_at: Some(0),
                duration_ms: Some(0),
            },
            SavedTurnRow {
                id: "ongoing\tstep".into(),
                status: TurnStatus::InProgress,
                started_at: None,
                completed_at: None,
                duration_ms: None,
            },
        ];
        let mut table = Vec::new();
        for (index, row) in rows.iter().enumerate() {
            write_table_row(&mut table, row, index == 0)?;
        }
        assert_eq!(
            String::from_utf8(table).unwrap(),
            "ID\tSTATUS\tSTARTED (UTC)\tDURATION (ms)\nolder\tfailed\t1970-01-01 00:00:00\t0\nongoing step\tin-progress\t-\t-\n"
        );
        let mut json = Vec::new();
        write_json_line(&mut json, &rows)?;
        let records: Vec<serde_json::Value> = serde_json::from_slice(&json)?;
        assert_eq!(records[0]["durationMs"], 0);
        assert_eq!(
            records[1],
            serde_json::json!({"id":"ongoing\tstep","status":"inProgress","startedAt":null,"completedAt":null,"durationMs":null})
        );
        let mut line = Vec::new();
        write_json_line(&mut line, &rows[1])?;
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&line)?,
            records[1]
        );
        Ok(())
    }
}
