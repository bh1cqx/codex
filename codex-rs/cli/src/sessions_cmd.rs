use std::borrow::Cow;
use std::io::Write;
use std::num::NonZeroUsize;
use std::ops::ControlFlow;

use crate::InteractiveRemoteOptions;
use crate::SessionArchiveConfigOverrides;
use chrono::DateTime;
use clap::Args;
use clap::builder::NonEmptyStringValueParser;
use codex_app_server_protocol::SortDirection;
use codex_tui::SavedSessionQuery;
use codex_tui::SavedSessionRow;
use codex_tui::SavedSessionScope;
use codex_tui::SavedSessionSort;
use codex_tui::SavedSessionSource;
use codex_tui::SessionArchiveCommandOptions;
use codex_tui::SessionUpdateRange;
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

    /// Only show sessions whose recorded Git branch exactly matches this name.
    #[arg(long, value_name = "BRANCH", value_parser = NonEmptyStringValueParser::new())]
    git_branch: Option<String>,

    /// Include sessions updated at or after a UTC date or an RFC 3339 timestamp.
    #[arg(long, value_name = "WHEN", value_parser = parse_update_bound)]
    since: Option<UpdateBound>,

    /// Include sessions updated before a UTC date or an RFC 3339 timestamp.
    #[arg(long, value_name = "WHEN", value_parser = parse_update_bound)]
    before: Option<UpdateBound>,

    /// Only show sessions from these sources. Repeat to include more than one.
    #[arg(long = "source", value_name = "KIND", value_enum)]
    sources: Vec<SavedSessionSource>,

    /// List archived sessions.
    #[arg(long)]
    archived: bool,

    /// Order sessions by their update or creation time.
    #[arg(long, value_enum, default_value_t = SavedSessionSort::Updated)]
    sort: SavedSessionSort,

    /// Show the earliest sessions first for the selected timestamp.
    #[arg(long)]
    oldest_first: bool,

    /// Maximum number of sessions to print (default: 25).
    #[arg(long, value_name = "N", conflicts_with = "all")]
    limit: Option<NonZeroUsize>,

    /// List every matching session.
    #[arg(long)]
    all: bool,

    /// Print the results as a JSON array.
    #[arg(long)]
    json: bool,

    /// Write one JSON object per matching session as pages arrive.
    #[arg(long, conflicts_with = "json")]
    jsonl: bool,
}

pub(crate) async fn run(
    list: ListOptions,
    options: SessionArchiveCommandOptions,
) -> anyhow::Result<()> {
    let range = update_range(list.since, list.before)?;
    let limit = (!list.all).then(|| list.limit.map_or(25, NonZeroUsize::get));
    let query = match list.contains {
        Some(text) => SavedSessionQuery::Content(text),
        None => SavedSessionQuery::Titles(list.search),
    };
    let sort_direction = if list.oldest_first {
        SortDirection::Asc
    } else {
        SortDirection::Desc
    };
    let scope = SavedSessionScope {
        archived: list.archived,
        cwd: list.working_directory.as_deref(),
        git_branch: list.git_branch.as_deref(),
        range,
        sort: list.sort,
        sort_direction,
        sources: &list.sources,
    };
    if list.jsonl {
        let stdout = std::io::stdout();
        return scope
            .visit(query, limit, options, |row| {
                match write_json_line(stdout.lock(), &row) {
                    Ok(()) => Ok(ControlFlow::Continue(())),
                    Err(error) if error.kind() == std::io::ErrorKind::BrokenPipe => {
                        Ok(ControlFlow::Break(()))
                    }
                    Err(error) => Err(error),
                }
            })
            .await
            .map_err(|err| anyhow::anyhow!("{err:#}"));
    }
    let rows = scope
        .collect(query, limit, options)
        .await
        .map_err(|err| anyhow::anyhow!("{err:#}"))?;
    match write_rows(std::io::stdout().lock(), &rows, list.json, list.sort) {
        Err(error) if error.kind() == std::io::ErrorKind::BrokenPipe => Ok(()),
        result => Ok(result?),
    }
}

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
struct UpdateBound {
    seconds: i64,
    leap_second: bool,
    fraction: String,
}

fn parse_update_bound(value: &str) -> Result<UpdateBound, String> {
    let timestamp = if value.len() == 10 {
        DateTime::parse_from_rfc3339(&format!("{value}T00:00:00Z"))
    } else {
        DateTime::parse_from_rfc3339(value)
    }
    .map_err(|_| "expected YYYY-MM-DD or an RFC 3339 timestamp with a time zone".to_string())?;
    // Keep fractional digits beyond chrono's nanosecond precision when comparing the bounds.
    let fraction = value.split_once('.').map_or("", |(_, suffix)| suffix);
    let digits = fraction.bytes().take_while(u8::is_ascii_digit).count();
    Ok(UpdateBound {
        seconds: timestamp.timestamp(),
        leap_second: timestamp.timestamp_subsec_nanos() >= 1_000_000_000,
        fraction: fraction[..digits].trim_end_matches('0').to_owned(),
    })
}

fn update_range(
    since: Option<UpdateBound>,
    before: Option<UpdateBound>,
) -> anyhow::Result<SessionUpdateRange> {
    anyhow::ensure!(
        !matches!((&since, &before), (Some(start), Some(end)) if start > end),
        "--since must be at or before --before"
    );
    // Both bounds round up because updatedAt is reported in whole seconds.
    let boundary = |bound: UpdateBound| {
        bound.seconds + i64::from(bound.leap_second || !bound.fraction.is_empty())
    };
    Ok(SessionUpdateRange {
        since: since.map(boundary),
        before: before.map(boundary),
    })
}

pub(super) fn message_query(text: &str) -> Result<String, String> {
    if text.trim().is_empty() {
        Err("enter text to find in a saved conversation".to_string())
    } else {
        Ok(text.to_owned())
    }
}

pub(super) fn single_line(text: &str) -> Cow<'_, str> {
    let text = sanitize_terminal_text(text.into());
    let breaks = ['\n', '\t', '\u{2028}', '\u{2029}'];
    let Some((first, rest)) = text.split_once(breaks) else {
        return text;
    };
    let mut line = String::with_capacity(text.len());
    line.push_str(first);
    for part in rest.split(breaks) {
        line.push(' ');
        line.push_str(part);
    }
    line.into()
}

pub(super) fn utc_timestamp(seconds: i64) -> String {
    DateTime::from_timestamp(seconds, 0)
        .map(|t| t.format("%Y-%m-%d %H:%M:%S").to_string())
        .unwrap_or_else(|| seconds.to_string())
}

pub(super) fn write_json_line(
    mut out: impl Write,
    row: &impl serde::Serialize,
) -> std::io::Result<()> {
    serde_json::to_writer(&mut out, row)?;
    writeln!(out)?;
    out.flush()
}

fn write_rows(
    mut out: impl Write,
    rows: &[SavedSessionRow],
    json: bool,
    sort: SavedSessionSort,
) -> std::io::Result<()> {
    if json {
        serde_json::to_writer(&mut out, rows)?;
        writeln!(out)?;
    } else if rows.is_empty() {
        writeln!(out, "No matching sessions.")?;
    } else {
        let has_snippets = rows.iter().any(|row| row.snippet.is_some());
        let match_column = if has_snippets { "\tMATCH" } else { "" };
        let label = match sort {
            SavedSessionSort::Updated => "UPDATED",
            SavedSessionSort::Created => "CREATED",
        };
        writeln!(out, "ID\t{label} (UTC)\tTITLE\tDIRECTORY{match_column}")?;
        for row in rows {
            let timestamp = match sort {
                SavedSessionSort::Updated => row.updated_at,
                SavedSessionSort::Created => row.created_at,
            };
            let time = utc_timestamp(timestamp);
            let title = row
                .name
                .as_deref()
                .filter(|name| !name.trim().is_empty())
                .unwrap_or(&row.preview);
            write!(
                out,
                "{}\t{time}\t{}\t{}",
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
    fn update_bounds_respect_offsets_and_compare_fractions_before_rounding() {
        let bound = |text| parse_update_bound(text).expect("valid timestamp");
        assert_eq!(bound("1970-01-01"), bound("1969-12-31T19:00:00-05:00"));
        let low = bound("1969-12-31T23:59:59.00000000001Z");
        let high = bound("1969-12-31T23:59:59.000000000020Z");
        let range = update_range(Some(low.clone()), Some(high.clone())).unwrap();
        assert_eq!((range.since, range.before), (Some(0), Some(0)));
        assert!(update_range(Some(high), Some(low)).is_err());
        let leap = bound("2016-12-31T23:59:60Z");
        let midnight = bound("2017-01-01");
        let range = update_range(Some(leap), Some(midnight)).unwrap();
        assert_eq!(
            (range.since, range.before),
            (Some(1_483_228_800), Some(1_483_228_800))
        );
        for value in ["2025-02-29", "2024-2-9", "2024-02-29T10:00:00", "today", ""] {
            assert!(parse_update_bound(value).is_err(), "{value}");
        }
    }

    #[test]
    fn human_rows_stay_on_one_line_and_json_preserves_metadata() -> anyhow::Result<()> {
        assert!(matches!(single_line("🌊 Côte"), Cow::Borrowed("🌊 Côte")));
        assert_eq!(single_line("\n🌊\u{2028}\t\u{2029}"), " 🌊   ");
        let mut rows = [SavedSessionRow {
            id: "018f0000-0000-7000-8000-000000000001".into(),
            name: None,
            preview: "one\n\x1b[31mtwo\x1b[0m".into(),
            created_at: -2,
            updated_at: 1,
            cwd: "/my  work\tfolder".into(),
            source: SessionSource::Cli,
            snippet: None,
        }];
        let mut text = Vec::new();
        write_rows(&mut text, &rows, false, SavedSessionSort::Updated)?;
        assert_eq!(
            String::from_utf8(text)?.lines().nth(1),
            Some(
                "018f0000-0000-7000-8000-000000000001\t1970-01-01 00:00:01\tone two\t/my  work folder"
            )
        );
        let mut created = Vec::new();
        write_rows(&mut created, &rows, false, SavedSessionSort::Created)?;
        let created = String::from_utf8(created)?;
        assert_eq!(
            created.lines().next(),
            Some("ID\tCREATED (UTC)\tTITLE\tDIRECTORY")
        );
        assert!(created.contains("\t1969-12-31 23:59:58\t"));
        let mut bytes = Vec::new();
        write_rows(&mut bytes, &rows, true, SavedSessionSort::Created)?;
        let result: serde_json::Value = serde_json::from_slice(&bytes)?;
        assert_eq!(
            result,
            json!([{
                "id": rows[0].id, "name": null, "preview": rows[0].preview, "createdAt": -2, "updatedAt": 1,
                "cwd": rows[0].cwd, "source": "cli",
            }])
        );
        let snippet = "a\tmatching\n\x1b[31mphrase\x1b[0m";
        rows[0].snippet = Some(snippet.to_owned());
        let mut text = Vec::new();
        write_rows(&mut text, &rows, false, SavedSessionSort::Updated)?;
        let text = String::from_utf8(text)?;
        assert_eq!(text.lines().count(), 2);
        assert!(text.lines().next().unwrap().ends_with("\tMATCH"));
        assert!(text.ends_with("\ta matching phrase\n"));
        let mut bytes = Vec::new();
        write_rows(&mut bytes, &rows, true, SavedSessionSort::Created)?;
        let result: serde_json::Value = serde_json::from_slice(&bytes)?;
        assert_eq!(result[0]["snippet"], snippet);
        assert_eq!(result[0]["preview"], rows[0].preview);
        let mut lines = Vec::new();
        write_json_line(&mut lines, &rows[0])?;
        write_json_line(&mut lines, &rows[0])?;
        let lines = String::from_utf8(lines)?;
        assert!(lines.ends_with('\n'));
        assert_eq!(lines.lines().count(), 2);
        for line in lines.lines() {
            assert_eq!(serde_json::from_str::<serde_json::Value>(line)?, result[0]);
        }
        Ok(())
    }
}
