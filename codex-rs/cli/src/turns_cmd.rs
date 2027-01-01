//! List saved turns or export one by its position in the list.

use crate::InteractiveRemoteOptions;
use crate::SessionArchiveConfigOverrides;
use crate::history_output::HistoryOutput;
use crate::history_output::HistoryOutputOptions;
use crate::history_output::JsonRows;
use crate::history_output::finish_output;
use crate::history_output::write_count;
use crate::history_output::write_markdown;
use crate::session_link;
use crate::session_link::SessionLinkTarget;
use crate::sessions_cmd::TimeBound;
use crate::sessions_cmd::parse_duration;
use crate::sessions_cmd::parse_time_bound;
use crate::sessions_cmd::single_line;
use crate::sessions_cmd::stream_result;
use crate::sessions_cmd::time_range;
use crate::sessions_cmd::utc_timestamp;
use clap::Args;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::TurnStatus;
use codex_tui::SavedTurnFilter;
use codex_tui::SavedTurnRow;
use codex_tui::SavedTurnStatusCount;
use codex_tui::SessionArchiveCommandOptions;
use serde::Serialize;
use std::io;
use std::io::IsTerminal;
use std::io::Write;
use std::num::NonZeroUsize;
use std::ops::ControlFlow;
use std::time::SystemTime;

#[derive(Debug, Args)]
#[command(mut_arg("worktree", |arg| arg.hide(true)))]
pub(super) struct TurnsCommand {
    #[command(flatten)]
    pub(super) target: SessionLinkTarget,
    #[command(flatten)]
    pub(super) remote: InteractiveRemoteOptions,
    #[command(flatten)]
    pub(super) config_overrides: SessionArchiveConfigOverrides,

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

    /// Show recorded error messages on failed and interrupted attempts.
    #[arg(long, conflicts_with = "export")]
    show_errors: bool,

    /// Include turns started at or after a UTC date, RFC 3339 timestamp, or lookback (e.g. 1h).
    #[arg(long, value_name = "WHEN", value_parser = parse_time_bound)]
    since: Option<TimeBound>,

    /// Include turns started before a UTC date, RFC 3339 timestamp, or lookback (e.g. 15m).
    #[arg(long, value_name = "WHEN", value_parser = parse_time_bound)]
    before: Option<TimeBound>,

    /// Include turns with a recorded duration of at least this many milliseconds.
    #[arg(long, value_name = "MS", value_parser = clap::value_parser!(i64).range(0..))]
    min_duration_ms: Option<i64>,

    /// Include turns with a recorded duration of at least this long (e.g. 250ms or 1m30s).
    #[arg(long, value_name = "DURATION", value_parser = parse_duration, conflicts_with = "min_duration_ms")]
    min_duration: Option<chrono::TimeDelta>,

    /// Include turns with a recorded duration of at most this many milliseconds.
    #[arg(long, value_name = "MS", value_parser = clap::value_parser!(i64).range(0..))]
    max_duration_ms: Option<i64>,

    /// Include turns with a recorded duration of at most this long (e.g. 250ms or 1m30s).
    #[arg(long, value_name = "DURATION", value_parser = parse_duration, conflicts_with = "max_duration_ms")]
    max_duration: Option<chrono::TimeDelta>,

    /// Write the Nth matching turn as Markdown, counting from 1 in list order.
    #[arg(long, value_name = "N", conflicts_with_all = ["limit", "all", "json", "jsonl", "count"])]
    export: Option<NonZeroUsize>,

    /// Output only saved turn IDs. Use --json for an array or --jsonl for one string per line.
    #[arg(long, conflicts_with_all = ["count", "export", "show_errors"])]
    ids: bool,

    /// Print a Command Center link for each matching turn using this web page address.
    #[arg(long, value_name = "WEB_URL", conflicts_with_all = ["ids", "count", "count_by_status", "export", "show_errors"])]
    links: Option<String>,

    /// Print the number of matching attempts for each turn status.
    #[arg(long, conflicts_with_all = ["count", "ids", "export", "show_errors"])]
    count_by_status: bool,

    #[command(flatten)]
    output: HistoryOutputOptions,
}

fn status_name(status: &TurnStatus) -> &'static str {
    match status {
        TurnStatus::Completed => "completed",
        TurnStatus::Failed => "failed",
        TurnStatus::Interrupted => "interrupted",
        TurnStatus::InProgress => "in-progress",
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TurnWithError {
    #[serde(flatten)]
    turn: SavedTurnRow,
    error_message: Option<String>,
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
    mut target: SessionLinkTarget,
    list: ListOptions,
    options: SessionArchiveCommandOptions,
) -> anyhow::Result<()> {
    let (target, turn_id) = target.resolve()?;
    codex_tui::SavedTranscriptSelection::new(None, turn_id.as_deref())
        .map_err(anyhow::Error::msg)?;
    let filter = SavedTurnFilter {
        turn_id: turn_id.as_deref(),
        statuses: &list.status,
        started: time_range(list.since, list.before, SystemTime::now())?,
        min_duration_ms: list
            .min_duration
            .map(|d| d.num_milliseconds())
            .or(list.min_duration_ms),
        max_duration_ms: list
            .max_duration
            .map(|d| d.num_milliseconds())
            .or(list.max_duration_ms),
    };
    anyhow::ensure!(
        !matches!((filter.min_duration_ms, filter.max_duration_ms), (Some(min), Some(max)) if min > max),
        "The minimum duration must be at most the maximum duration."
    );
    let direction = if list.oldest_first {
        SortDirection::Asc
    } else {
        SortDirection::Desc
    };
    if let Some(number) = list.export {
        let markdown = codex_tui::export_filtered_saved_turn_number(
            target, direction, filter, number, options,
        )
        .await
        .map_err(|err| anyhow::anyhow!("{err:#}"))?;
        return Ok(write_markdown(io::stdout().lock(), &markdown)?);
    }
    if list.count_by_status {
        let counts = codex_tui::count_saved_turns_by_status(
            target,
            direction,
            filter,
            list.output.count_limit(),
            options,
        )
        .await
        .map_err(|err| anyhow::anyhow!("{err:#}"))?;
        let mut output = HistoryOutput::new(list.output);
        for row in counts {
            if output.write(row, write_status_count)?.is_break() {
                break;
            }
        }
        return Ok(output.finish("No matching turns.")?);
    }
    let numbered = io::stdout().is_terminal();
    let limit = list.output.limit();
    if list.output.count {
        let count =
            codex_tui::count_filtered_saved_turns(target, direction, filter, limit, options)
                .await
                .map_err(|err| anyhow::anyhow!("{err:#}"))?;
        return Ok(write_count(count)?);
    }
    if list.ids || list.links.is_some() {
        let mut array = JsonRows::default();
        let mut write = |value: &str| {
            if list.output.json {
                array.push(value, IdJsonFormatter)?;
                return Ok(ControlFlow::Continue(()));
            }
            stream_result(write_turn_id(io::stdout().lock(), value, list.output.jsonl))
        };
        let result = if let Some(address) = &list.links {
            let page = session_link::page_address(address)?;
            let mut links = None;
            codex_tui::visit_filtered_saved_turn_targets(
                target,
                direction,
                filter,
                limit,
                options,
                |main, side, id| {
                    let writer = links.get_or_insert_with(|| {
                        session_link::TurnLinkWriter::new(&page, main, side)
                    });
                    write(writer.link(id)?)
                },
            )
            .await
        } else {
            codex_tui::visit_filtered_saved_turn_ids(
                target, direction, filter, limit, options, write,
            )
            .await
        };
        result.map_err(|err| anyhow::anyhow!("{err:#}"))?;
        if list.output.json {
            finish_output(array.finish(io::stdout().lock()))?;
        }
        return Ok(());
    }
    if list.show_errors {
        let mut output = HistoryOutput::new(list.output);
        codex_tui::visit_saved_turns_with_errors(
            target,
            direction,
            filter,
            limit,
            options,
            |turn, error_message| {
                output.write(
                    TurnWithError {
                        turn,
                        error_message,
                    },
                    |out, row, number| {
                        write_table_row(
                            out,
                            &row.turn,
                            number,
                            numbered,
                            Some(row.error_message.as_deref().unwrap_or("-")),
                        )
                    },
                )
            },
        )
        .await
        .map_err(|err| anyhow::anyhow!("{err:#}"))?;
        Ok(output.finish("No matching turns.")?)
    } else {
        let mut output = HistoryOutput::new(list.output);
        codex_tui::visit_filtered_saved_turns(target, direction, filter, limit, options, |row| {
            output.write(row, |out, row, number| {
                write_table_row(out, row, number, numbered, None)
            })
        })
        .await
        .map_err(|err| anyhow::anyhow!("{err:#}"))?;
        Ok(output.finish("No matching turns.")?)
    }
}

fn write_status_count(
    out: &mut dyn Write,
    row: &SavedTurnStatusCount,
    number: usize,
) -> io::Result<()> {
    if number == 1 {
        writeln!(out, "STATUS\tCOUNT")?;
    }
    writeln!(out, "{}\t{}", status_name(&row.status), row.count)?;
    out.flush()
}

struct IdJsonFormatter;

impl serde_json::ser::Formatter for IdJsonFormatter {
    fn write_string_fragment<W: ?Sized + Write>(
        &mut self,
        out: &mut W,
        text: &str,
    ) -> io::Result<()> {
        // Also escape C1 controls and Unicode line separators.
        let mut start = 0;
        for (offset, ch) in text
            .char_indices()
            .filter(|(_, ch)| ch.is_control() || matches!(ch, '\u{2028}' | '\u{2029}'))
        {
            out.write_all(&text.as_bytes()[start..offset])?;
            write!(out, "\\u{:04x}", ch as u32)?;
            start = offset + ch.len_utf8();
        }
        out.write_all(&text.as_bytes()[start..])
    }
}

fn write_turn_ids_json(mut out: impl Write, value: &(impl Serialize + ?Sized)) -> io::Result<()> {
    value.serialize(&mut serde_json::Serializer::with_formatter(
        &mut out,
        IdJsonFormatter,
    ))?;
    writeln!(out)?;
    out.flush()
}

fn write_turn_id(mut out: impl Write, id: &str, jsonl: bool) -> io::Result<()> {
    if jsonl {
        return write_turn_ids_json(out, id);
    }
    if id.contains(|ch: char| {
        (ch.is_control() && ch != '\t') || matches!(ch, '\u{2028}' | '\u{2029}')
    }) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "A turn ID contains a line break or terminal control character. Use --ids --jsonl to read its exact value.",
        ));
    }
    writeln!(out, "{id}")?;
    out.flush()
}

fn write_table_row(
    out: &mut dyn Write,
    row: &SavedTurnRow,
    number: usize,
    numbered: bool,
    error: Option<&str>,
) -> io::Result<()> {
    if number == 1 {
        if numbered {
            write!(out, "#\t")?;
        }
        let error_column = if error.is_some() { "\tERROR" } else { "" };
        writeln!(
            out,
            "ID\tSTATUS\tSTARTED (UTC)\tDURATION (ms){error_column}"
        )?;
    }
    if numbered {
        write!(out, "{number}\t")?;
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
    write!(
        out,
        "{}\t{status}\t{start}\t{duration}",
        single_line(&row.id)
    )?;
    if let Some(error) = error {
        write!(out, "\t{}", single_line(error))?;
    }
    writeln!(out)?;
    out.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::MultitoolCli;
    use crate::Subcommand;
    use crate::sessions_cmd::write_json_line;
    use clap::Parser;

    #[test]
    fn copied_turn_links_combine_with_filters_and_exclude_an_explicit_session() {
        let url =
            "https://ccx.example/?thread=00000000-0000-4000-8000-000000000001&focusTurn=first";
        let parse = |args: &[&str]| {
            MultitoolCli::try_parse_from(["ccx", "turns"].into_iter().chain(args.iter().copied()))
        };
        let Some(Subcommand::Turns(mut cmd)) =
            parse(&["--from-link", url, "--status", "failed", "--ids", "--json"])
                .unwrap()
                .subcommand
        else {
            panic!("expected turns")
        };
        let (owner, turn) = cmd.target.resolve().unwrap();
        assert!(matches!(
            owner,
            codex_tui::SavedSessionTarget::Linked { side: None, .. }
        ));
        assert_eq!(turn.as_deref(), Some("first"));
        assert!(cmd.list.ids && cmd.list.output.json);
        assert_eq!(
            parse(&["notes", "--from-link", url]).unwrap_err().kind(),
            clap::error::ErrorKind::ArgumentConflict
        );
    }

    #[test]
    fn turn_links_accept_listing_filters_and_conflict_with_other_projections() {
        let parse = |rest: &[&str]| {
            MultitoolCli::try_parse_from(
                [
                    "ccx",
                    "turns",
                    "Field guide",
                    "--links",
                    "https://ccx.example",
                ]
                .into_iter()
                .chain(rest.iter().copied()),
            )
        };
        assert!(parse(&["--status", "failed", "--jsonl", "--limit", "1"]).is_ok());
        for flag in ["--ids", "--count", "--count-by-status", "--show-errors"] {
            assert_eq!(
                parse(&[flag]).unwrap_err().kind(),
                clap::error::ErrorKind::ArgumentConflict
            );
        }
        assert!(parse(&["--export", "1"]).is_err());
    }

    #[test]
    fn id_output_keeps_opaque_ids_and_refuses_ambiguous_lines() -> io::Result<()> {
        let mut output = Vec::new();
        for id in ["  a\tb  ", "Straße/島", "  a\tb  "] {
            write_turn_id(&mut output, id, false)?;
        }
        for id in [
            "a\nb",
            "a\r",
            "\0",
            "\x1b[2J",
            "a\u{0085}b",
            "\u{2028}",
            "\u{2029}",
        ] {
            let error = write_turn_id(&mut output, id, false).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::InvalidData);
            assert!(error.to_string().contains("--jsonl"));
        }
        assert_eq!(output, "  a\tb  \nStraße/島\n  a\tb  \n".as_bytes());
        Ok(())
    }

    #[test]
    fn json_id_records_preserve_opaque_text_and_line_boundaries() -> io::Result<()> {
        let opaque = "  \"\\\n\r\0\x1b\u{007f}\u{0085}\u{009b}\u{2028}\u{2029} 🌊\t";
        let ids = ["simple", opaque, opaque];
        let mut lines = Vec::new();
        for id in ids {
            write_turn_id(&mut lines, id, true)?;
        }
        let lines = String::from_utf8(lines).unwrap();
        assert!(lines.ends_with('\n'));
        assert!(!lines.contains(
            |c: char| (c != '\n' && c.is_control()) || matches!(c, '\u{2028}' | '\u{2029}')
        ));
        let decoded: Vec<String> = lines
            .lines()
            .map(serde_json::from_str)
            .collect::<Result<_, _>>()?;
        assert_eq!(decoded, ids);
        let mut array = JsonRows::default();
        for id in ids {
            array.push(id, IdJsonFormatter)?;
        }
        let mut output = Vec::new();
        array.finish(&mut output)?;
        assert_eq!(
            String::from_utf8(output).unwrap(),
            format!("[{}]\n", lines.lines().collect::<Vec<_>>().join(","))
        );
        Ok(())
    }

    #[test]
    fn status_counts_default_to_all_and_render_zeroes() -> io::Result<()> {
        for (extra, limit) in [(vec![], None), (vec!["--limit", "1"], Some(1))] {
            let cli = MultitoolCli::try_parse_from(
                ["ccx", "turns", "notes", "--count-by-status", "--jsonl"]
                    .into_iter()
                    .chain(extra),
            )
            .unwrap();
            let Some(Subcommand::Turns(cmd)) = cli.subcommand else {
                panic!("expected turns")
            };
            assert!(cmd.list.count_by_status && cmd.list.output.jsonl);
            assert_eq!(cmd.list.output.count_limit(), limit);
        }
        let mut text = Vec::new();
        let mut json = Vec::new();
        for (index, (status, count)) in [
            (TurnStatus::Completed, 0),
            (TurnStatus::Failed, 8),
            (TurnStatus::Interrupted, 0),
            (TurnStatus::InProgress, 1),
        ]
        .into_iter()
        .enumerate()
        {
            let row = SavedTurnStatusCount { status, count };
            write_status_count(&mut text, &row, index + 1)?;
            write_json_line(&mut json, &row)?;
        }
        assert_eq!(
            text,
            b"STATUS\tCOUNT\ncompleted\t0\nfailed\t8\ninterrupted\t0\nin-progress\t1\n"
        );
        let records: Vec<serde_json::Value> = serde_json::Deserializer::from_slice(&json)
            .into_iter()
            .collect::<Result<_, _>>()?;
        assert_eq!(
            records[0],
            serde_json::json!({"status":"completed","count":0})
        );
        assert_eq!(
            records[3],
            serde_json::json!({"status":"inProgress","count":1})
        );
        Ok(())
    }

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
        assert_eq!(cmd.target.session.as_deref(), Some("notes"));
        assert_eq!(
            cmd.list.status,
            [TurnStatus::InProgress, TurnStatus::Failed]
        );
        assert!(cmd.list.oldest_first && cmd.list.output.jsonl);
        for flags in [
            &["--all", "--limit", "2"][..],
            &["--json", "--jsonl"],
            &["--ids", "--count"],
            &["--ids", "--show-errors"],
            &["--ids", "--export", "1"],
            &["--count-by-status", "--count"],
            &["--count-by-status", "--ids"],
            &["--count-by-status", "--show-errors"],
            &["--count-by-status", "--export", "1"],
            &["--limit", "0"],
            &["--status", "other"],
            &["--min-duration-ms", "-1"],
            &["--min-duration-ms", "1.5"],
            &["--min-duration-ms", "9223372036854775808"],
            &["--min-duration", "250ms", "--min-duration-ms", "250"],
            &["--min-duration", "200"],
            &["--min-duration", "1.5s"],
            &["--min-duration", "1µs"],
            &["--max-duration", "1s", "--max-duration-ms", "1000"],
            &["--max-duration-ms", "-1"],
            &["--max-duration-ms", "1.5"],
            &["--max-duration", "2.5s"],
            &["--max-duration", "9223372036854775s808ms"],
            &["--export", "0"],
            &["--export", "-1"],
            &["--export", "2", "--all"],
            &["--export", "2", "--limit", "5"],
            &["--export", "2", "--json"],
            &["--export", "2", "--jsonl"],
            &["--export", "2", "--show-errors"],
            &["--export", "2", "--count"],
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
    fn duration_bounds_use_exact_milliseconds_and_check_overflow() {
        for (text, ms) in [
            ("0ms", 0),
            ("250ms", 250),
            ("1s500ms", 1500),
            ("1m30s", 90_000),
            ("1w2d3h4m5s6ms", 788_645_006),
            ("9223372036854775s807ms", i64::MAX),
        ] {
            assert_eq!(parse_duration(text).map(|d| d.num_milliseconds()), Ok(ms));
        }
        for text in [
            "",
            "1ms2",
            "1ms0.5s",
            "-1s",
            "9223372036854775s808ms",
            "9223372036854776s",
            "9223372036854775808ms",
        ] {
            assert!(parse_duration(text).is_err(), "{text}");
        }
    }

    #[test]
    fn numbered_export_accepts_status_start_range_and_sort_order() {
        let cli = MultitoolCli::try_parse_from([
            "codex",
            "turns",
            "notes",
            "--status",
            "failed",
            "--oldest-first",
            "--export",
            "26",
            "--since",
            "1970-01-01T01:00:00.5+01:00",
            "--before",
            "1970-01-02",
            "--min-duration-ms",
            "0",
            "--max-duration",
            "2s250ms",
        ])
        .unwrap();
        let Some(Subcommand::Turns(cmd)) = cli.subcommand else {
            panic!("expected turns")
        };
        assert_eq!(cmd.list.export.map(NonZeroUsize::get), Some(26));
        assert_eq!(cmd.list.min_duration_ms, Some(0));
        assert_eq!(cmd.list.max_duration.unwrap().num_milliseconds(), 2250);
        let started = time_range(cmd.list.since, cmd.list.before, SystemTime::UNIX_EPOCH).unwrap();
        assert_eq!((started.since, started.before), (Some(1), Some(86_400)));
        assert_eq!(cmd.list.status, [TurnStatus::Failed]);
        assert!(cmd.list.oldest_first);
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
        let mut terminal = Vec::new();
        for (index, row) in rows.iter().enumerate() {
            write_table_row(&mut table, row, index + 1, false, None)?;
            write_table_row(&mut terminal, row, index + 1, true, None)?;
        }
        assert_eq!(
            String::from_utf8(table).unwrap(),
            "ID\tSTATUS\tSTARTED (UTC)\tDURATION (ms)\nolder\tfailed\t1970-01-01 00:00:00\t0\nongoing step\tin-progress\t-\t-\n"
        );
        assert_eq!(
            String::from_utf8(terminal).unwrap(),
            "#\tID\tSTATUS\tSTARTED (UTC)\tDURATION (ms)\n1\tolder\tfailed\t1970-01-01 00:00:00\t0\n2\tongoing step\tin-progress\t-\t-\n"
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
        let raw = "First line\nsecond\t\x1b[31mline\x1b[0m 🌊";
        let [failed, running] = rows;
        let detailed = [
            TurnWithError {
                turn: failed,
                error_message: Some(raw.into()),
            },
            TurnWithError {
                turn: running,
                error_message: None,
            },
        ];
        let mut table = Vec::new();
        for (i, row) in detailed.iter().enumerate() {
            write_table_row(
                &mut table,
                &row.turn,
                i + 1,
                false,
                Some(row.error_message.as_deref().unwrap_or("-")),
            )?;
        }
        let table = String::from_utf8(table).unwrap();
        assert!(table.starts_with("ID\tSTATUS\tSTARTED (UTC)\tDURATION (ms)\tERROR\n"));
        assert!(table.contains("\tFirst line second line 🌊\n"));
        assert!(table.ends_with("\t-\n"));
        let mut json = Vec::new();
        write_json_line(&mut json, &detailed)?;
        let rows: Vec<serde_json::Value> = serde_json::from_slice(&json)?;
        assert_eq!(rows[0]["errorMessage"], raw);
        assert_eq!(rows[1].get("errorMessage"), Some(&serde_json::Value::Null));
        Ok(())
    }
}
