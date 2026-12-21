use std::borrow::Cow;
use std::io::Write;
use std::ops::ControlFlow;
use std::time::SystemTime;

use crate::InteractiveRemoteOptions;
use crate::SessionArchiveConfigOverrides;
use crate::history_output::HistoryOutputOptions;
use anyhow::Context;
use chrono::DateTime;
use chrono::TimeDelta;
use chrono::Utc;
use clap::Args;
use clap::builder::NonEmptyStringValueParser;
use codex_app_server_protocol::SortDirection;
use codex_tui::HistoryTimeRange;
use codex_tui::SavedSessionQuery;
use codex_tui::SavedSessionRow;
use codex_tui::SavedSessionScope;
use codex_tui::SavedSessionSort;
use codex_tui::SavedSessionSource;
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

    /// Only show sessions whose recorded Git branch exactly matches this name.
    #[arg(long, value_name = "BRANCH", value_parser = NonEmptyStringValueParser::new())]
    git_branch: Option<String>,

    /// Include sessions updated at or after a UTC date, RFC 3339 timestamp, or lookback (e.g. 1h).
    #[arg(long, value_name = "WHEN", value_parser = parse_time_bound)]
    since: Option<TimeBound>,

    /// Include sessions updated before a UTC date, RFC 3339 timestamp, or lookback (e.g. 15m).
    #[arg(long, value_name = "WHEN", value_parser = parse_time_bound)]
    before: Option<TimeBound>,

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

    #[command(flatten)]
    output: HistoryOutputOptions,
}

pub(crate) async fn run(
    list: ListOptions,
    options: SessionArchiveCommandOptions,
) -> anyhow::Result<()> {
    let range = time_range(list.since, list.before, SystemTime::now())?;
    let limit = list.output.limit();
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
    if list.output.jsonl && !list.output.count {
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
    let result = if list.output.count {
        let count = scope
            .count(query, limit, options)
            .await
            .map_err(|err| anyhow::anyhow!("{err:#}"))?;
        write_json_line(std::io::stdout().lock(), &count)
    } else {
        let rows = scope
            .collect(query, limit, options)
            .await
            .map_err(|err| anyhow::anyhow!("{err:#}"))?;
        write_rows(std::io::stdout().lock(), &rows, list.output.json, list.sort)
    };
    match result {
        Err(error) if error.kind() == std::io::ErrorKind::BrokenPipe => Ok(()),
        result => Ok(result?),
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum TimeBound {
    At {
        timestamp: DateTime<Utc>,
        extra_digits: String,
    },
    Ago(TimeDelta),
}

pub(super) fn parse_duration(value: &str) -> Result<TimeDelta, &'static str> {
    duration_components(value, true).map_err(|e| match e {
        DurationError::Syntax => "expected a duration such as 250ms, 30s, or 1h30m",
        DurationError::Overflow => "duration is too large",
    })
}

enum DurationError {
    Syntax,
    Overflow,
}

fn duration_components(value: &str, allow_millis: bool) -> Result<TimeDelta, DurationError> {
    if value.is_empty() {
        return Err(DurationError::Syntax);
    }
    let mut rest = value;
    let mut duration = TimeDelta::zero();
    while !rest.is_empty() {
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 {
            return Err(DurationError::Syntax);
        }
        let amount: i64 = rest[..digits]
            .parse()
            .map_err(|_| DurationError::Overflow)?;
        let suffix = &rest[digits..];
        let (unit_len, part) = match suffix.as_bytes() {
            [b'm', b's', ..] if allow_millis => (2, TimeDelta::try_milliseconds(amount)),
            [b's', ..] => (1, TimeDelta::try_seconds(amount)),
            [b'm', ..] => (1, TimeDelta::try_minutes(amount)),
            [b'h', ..] => (1, TimeDelta::try_hours(amount)),
            [b'd', ..] => (1, TimeDelta::try_days(amount)),
            [b'w', ..] => (1, TimeDelta::try_weeks(amount)),
            _ => return Err(DurationError::Syntax),
        };
        duration = part
            .and_then(|d| duration.checked_add(&d))
            .ok_or(DurationError::Overflow)?;
        rest = &suffix[unit_len..];
    }
    Ok(duration)
}

pub(super) fn parse_time_bound(value: &str) -> Result<TimeBound, String> {
    const EXPECTED: &str = "expected YYYY-MM-DD, an RFC 3339 timestamp with a time zone, now, or a lookback such as 1h30m";
    if value == "now" {
        return Ok(TimeBound::Ago(TimeDelta::zero()));
    }
    if value.ends_with(['s', 'm', 'h', 'd', 'w']) {
        return duration_components(value, false)
            .map(TimeBound::Ago)
            .map_err(|e| match e {
                DurationError::Syntax => EXPECTED.to_owned(),
                DurationError::Overflow => "lookback is too large".to_owned(),
            });
    }
    let timestamp = if value.len() == 10 {
        DateTime::parse_from_rfc3339(&format!("{value}T00:00:00Z"))
    } else {
        DateTime::parse_from_rfc3339(value)
    }
    .map_err(|_| EXPECTED)?;
    // Keep fractional digits beyond chrono's nanosecond precision when comparing the bounds.
    let fraction = value.split_once('.').map_or("", |(_, suffix)| suffix);
    let digits = fraction.bytes().take_while(u8::is_ascii_digit).count();
    Ok(TimeBound::At {
        timestamp: timestamp.to_utc(),
        extra_digits: fraction
            .get(9..digits)
            .unwrap_or_default()
            .trim_end_matches('0')
            .to_owned(),
    })
}

pub(super) fn time_range(
    since: Option<TimeBound>,
    before: Option<TimeBound>,
    now: SystemTime,
) -> anyhow::Result<HistoryTimeRange> {
    let epoch_offset = match now.duration_since(SystemTime::UNIX_EPOCH) {
        Ok(elapsed) => TimeDelta::from_std(elapsed).ok(),
        Err(before) => TimeDelta::from_std(before.duration())
            .ok()
            .map(|elapsed| -elapsed),
    };
    let resolve = |bound| match bound {
        TimeBound::At {
            timestamp,
            extra_digits,
        } => Ok((timestamp, extra_digits)),
        TimeBound::Ago(age) => epoch_offset
            .and_then(|elapsed| elapsed.checked_sub(&age))
            .and_then(|offset| DateTime::UNIX_EPOCH.checked_add_signed(offset))
            .map(|timestamp| (timestamp, String::new()))
            .context("lookback is outside the supported date range"),
    };
    let since = since.map(resolve).transpose()?;
    let before = before.map(resolve).transpose()?;
    anyhow::ensure!(
        !matches!((&since, &before), (Some(start), Some(end)) if start > end),
        "--since must be at or before --before"
    );
    // Saved history reports timestamps in whole seconds.
    let boundary = |(timestamp, extra_digits): (DateTime<Utc>, String)| {
        timestamp.timestamp()
            + i64::from(timestamp.timestamp_subsec_nanos() != 0 || !extra_digits.is_empty())
    };
    Ok(HistoryTimeRange {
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
    flatten_line(sanitize_terminal_text(text.into()))
}

pub(super) fn flatten_line(text: Cow<'_, str>) -> Cow<'_, str> {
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
        let bound = |text| parse_time_bound(text).expect("valid timestamp");
        assert_eq!(bound("1970-01-01"), bound("1969-12-31T19:00:00-05:00"));
        let low = bound("1969-12-31T23:59:59.00000000001Z");
        let high = bound("1969-12-31T23:59:59.000000000020Z");
        let range = time_range(
            Some(low.clone()),
            Some(high.clone()),
            SystemTime::UNIX_EPOCH,
        )
        .unwrap();
        assert_eq!((range.since, range.before), (Some(0), Some(0)));
        assert!(time_range(Some(high), Some(low), SystemTime::UNIX_EPOCH).is_err());
        let leap = bound("2016-12-31T23:59:60Z");
        let midnight = bound("2017-01-01");
        let range = time_range(Some(leap), Some(midnight), SystemTime::UNIX_EPOCH).unwrap();
        assert_eq!(
            (range.since, range.before),
            (Some(1_483_228_800), Some(1_483_228_800))
        );
        for value in ["2025-02-29", "2024-2-9", "2024-02-29T10:00:00", "today", ""] {
            assert!(parse_time_bound(value).is_err(), "{value}");
        }
    }

    #[test]
    fn relative_bounds_share_one_instant_and_compare_before_rounding() {
        let now = SystemTime::UNIX_EPOCH + std::time::Duration::new(9_000, 250_000_000);
        let bound = |text: &str| parse_time_bound(text).expect("valid time bound");
        let range =
            |since: &str, before: &str| time_range(Some(bound(since)), Some(bound(before)), now);
        let recent = range("1h30m", "15m").unwrap();
        assert_eq!((recent.since, recent.before), (Some(3_601), Some(8_101)));
        let same = range("now", "0s").unwrap();
        assert_eq!((same.since, same.before), (Some(9_001), Some(9_001)));
        let week = range("1w", "7d").unwrap();
        assert_eq!(week.since, Some(-595_799));
        assert_eq!(week.before, week.since);
        assert!(range("15m", "1h").is_err());
        let after_now = "1970-01-01T02:30:00.25000000001Z";
        assert!(range("now", after_now).is_ok());
        assert!(range(after_now, "now").is_err());
        assert!(range("1000000000d", "now").is_err());
        let before_epoch = SystemTime::UNIX_EPOCH - std::time::Duration::from_millis(500);
        let negative = time_range(Some(bound("2s")), Some(bound("now")), before_epoch).unwrap();
        assert_eq!((negative.since, negative.before), (Some(-2), Some(0)));
        for invalid in [
            "-1h",
            "1.5h",
            "1h30",
            "1 h",
            "1ms",
            "١h",
            "9223372036854775807w",
        ] {
            assert!(parse_time_bound(invalid).is_err(), "{invalid}");
        }
        let syntax = parse_time_bound("frogs").unwrap_err();
        assert!(syntax.contains("1h30m") && !syntax.contains("250ms"));
        assert_eq!(parse_time_bound("1ms").unwrap_err(), syntax);
        assert_eq!(
            parse_time_bound("9223372036854775807w").unwrap_err(),
            "lookback is too large"
        );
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
