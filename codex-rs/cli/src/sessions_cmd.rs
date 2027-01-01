use std::borrow::Cow;
use std::cell::Cell;
use std::cell::RefCell;
use std::io::IsTerminal;
use std::io::Write;
use std::num::NonZeroUsize;
use std::ops::ControlFlow;
use std::time::SystemTime;

use crate::InteractiveRemoteOptions;
use crate::SessionArchiveConfigOverrides;
use crate::history_output::HistoryOutputOptions;
use crate::history_output::JsonRows;
use crate::history_output::finish_output;
use crate::history_output::stdout_supports_highlighting;
use crate::session_link;
use anyhow::Context;
use chrono::DateTime;
use chrono::TimeDelta;
use chrono::Utc;
use clap::Args;
use clap::builder::NonEmptyStringValueParser;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::ThreadActiveFlag::WaitingOnApproval;
use codex_app_server_protocol::ThreadActiveFlag::WaitingOnUserInput;
use codex_app_server_protocol::ThreadSearchRole;
use codex_app_server_protocol::ThreadStatus;
use codex_protocol::ThreadId;
use codex_protocol::queue_display::file_preview_label;
use codex_protocol::shell_environment::CODEX_THREAD_ID_ENV_VAR;
use codex_thread_store::LiteralMatcher;
use codex_tui::HistoryTimeRange;
use codex_tui::SavedSessionActivity;
use codex_tui::SavedSessionQuery;
use codex_tui::SavedSessionRow;
use codex_tui::SavedSessionScope;
use codex_tui::SavedSessionSort;
use codex_tui::SavedSessionSource;
use codex_tui::SessionArchiveCommandOptions;
use codex_utils_cli::sanitize_terminal_text;
use owo_colors::OwoColorize;
use owo_colors::Style;
use sha2::Digest;
use sha2::Sha256;
use url::Url;

pub(super) fn current_session_id() -> Option<String> {
    std::env::var(CODEX_THREAD_ID_ENV_VAR)
        .ok()
        .filter(|id| ThreadId::from_string(id).is_ok())
}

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
#[command(mut_arg("worktree", |arg| arg.hide(true)))]
#[command(mut_arg("session", |arg| arg.value_name("PARENT").help("Parent session UUID or exact name. Defaults to the current session inside a session shell.")))]
pub(crate) struct SideChatsCommand {
    #[clap(flatten)]
    pub(crate) target: session_link::SessionLinkTarget,

    #[clap(flatten)]
    pub(crate) remote: InteractiveRemoteOptions,

    #[clap(flatten)]
    pub(crate) config_overrides: SessionArchiveConfigOverrides,

    #[clap(flatten)]
    pub(crate) list: SideChatListOptions,
}

#[derive(Debug, Args)]
struct SessionActivityOptions {
    /// Only show running turns, including turns waiting for approval or input.
    #[arg(long, conflicts_with = "idle")]
    working: bool,

    /// Only show loaded conversations between turns.
    #[arg(long)]
    idle: bool,
}

impl SessionActivityOptions {
    fn filter(&self) -> Option<SavedSessionActivity> {
        if self.working {
            Some(SavedSessionActivity::Working)
        } else if self.idle {
            Some(SavedSessionActivity::Idle)
        } else {
            None
        }
    }
}

#[derive(Debug, Args)]
#[command(group(clap::ArgGroup::new("side_projection").args(["ids","count"])))]
pub(crate) struct SideChatListOptions {
    #[command(flatten)]
    activity: SessionActivityOptions,

    /// Include the selected daemon's status in redirected tables (shown automatically in a terminal).
    #[arg(long, conflicts_with_all = ["links", "json"])]
    show_status: bool,

    /// Print only verified side-chat UUIDs, one per line. Use --json for an array.
    #[arg(long, conflicts_with_all = ["count", "links", "show_status"])]
    ids: bool,

    /// Print the number of matching side chats as a single integer.
    #[arg(long, conflicts_with_all = ["links", "show_status"])]
    count: bool,

    /// Show at most N matching side chats, most recently updated first.
    #[arg(long, value_name = "N")]
    limit: Option<NonZeroUsize>,

    /// Print a Command Center link for each matching side chat using this web page address.
    #[arg(long, value_name = "WEB_URL", value_parser = session_link::page_address)]
    links: Option<Url>,

    /// Print the results as a JSON array. With --count, print the integer.
    #[arg(long, conflicts_with = "jsonl")]
    json: bool,

    /// Write one JSON string per ID, or the count as one JSON integer.
    #[arg(long, requires = "side_projection")]
    jsonl: bool,

    /// Include all matches with --ids or --count.
    #[arg(long, requires = "side_projection", conflicts_with = "limit")]
    all: bool,
}

pub(crate) async fn side_chats(
    mut target: session_link::SessionLinkTarget,
    list: SideChatListOptions,
    options: SessionArchiveCommandOptions,
) -> anyhow::Result<()> {
    let (parent, _) = target.resolve()?;
    if list.ids {
        let limit = list
            .limit
            .map(NonZeroUsize::get)
            .or_else(|| (!list.all).then_some(25));
        let stdout = std::io::stdout();
        if list.json {
            let mut array = JsonRows::default();
            codex_tui::visit_saved_side_chat_ids(
                parent,
                list.activity.filter(),
                limit,
                options,
                |id| {
                    array.push(&id, serde_json::ser::CompactFormatter)?;
                    Ok(ControlFlow::Continue(()))
                },
            )
            .await
            .map_err(|err| anyhow::anyhow!("{err:#}"))?;
            return Ok(finish_output(array.finish(stdout.lock()))?);
        }
        return codex_tui::visit_saved_side_chat_ids(
            parent,
            list.activity.filter(),
            limit,
            options,
            |id| {
                stream_result(if list.jsonl {
                    write_json_line(stdout.lock(), &id)
                } else {
                    writeln!(stdout.lock(), "{id}")
                })
            },
        )
        .await
        .map_err(|err| anyhow::anyhow!("{err:#}"));
    }
    if list.count {
        let count = codex_tui::count_saved_side_chats(
            parent,
            list.activity.filter(),
            list.limit.map(NonZeroUsize::get),
            options,
        )
        .await
        .map_err(|err| anyhow::anyhow!("{err:#}"))?;
        return Ok(finish_output(write_json_line(
            std::io::stdout().lock(),
            &count,
        ))?);
    }
    let (parent, rows) = codex_tui::list_saved_side_chats_by_activity(
        parent,
        list.activity.filter(),
        list.limit.map(NonZeroUsize::get),
        options,
    )
    .await
    .map_err(|err| anyhow::anyhow!("{err:#}"))?;
    if let Some(page) = list.links {
        return Ok(finish_output(write_side_chat_links(
            std::io::stdout().lock(),
            &rows,
            &page,
            parent,
            list.json,
        ))?);
    }
    finish_output(write_rows(
        std::io::stdout().lock(),
        &rows,
        list.json,
        SavedSessionSort::Updated,
        TableFormat::for_stdout(false, list.show_status),
    ))?;
    Ok(())
}

fn write_side_chat_links(
    mut out: impl Write,
    rows: &[SavedSessionRow],
    page: &Url,
    parent: ThreadId,
    json: bool,
) -> std::io::Result<()> {
    let mut links = JsonRows::default();
    for row in rows {
        let child = ThreadId::from_string(&row.id)
            .ok()
            .filter(|id| *id != parent)
            .ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::InvalidData, "Invalid side-chat ID.")
            })?;
        let url = session_link::session_url(page, parent, Some(child));
        if json {
            links.push(url.as_str(), serde_json::ser::CompactFormatter)?;
        } else {
            writeln!(out, "{url}")?;
        }
    }
    if json { links.finish(out) } else { out.flush() }
}

#[derive(Debug, Args)]
pub(crate) struct ListOptions {
    /// Find a substring in session names, stored titles, opening prompts, or file-only prompt labels.
    #[arg(long, value_name = "TEXT")]
    search: Option<String>,

    /// Ignore letter case when searching saved session names and previews.
    #[arg(long, requires = "search")]
    ignore_case: bool,

    /// Find text in saved prompts and replies and show a matching excerpt.
    #[arg(long, value_name = "TEXT", conflicts_with = "search", value_parser = message_query)]
    contains: Option<String>,

    /// Search only prompts from the user or replies from the assistant.
    #[arg(long, requires = "contains", conflicts_with = "search", value_parser = role_parser())]
    role: Option<ThreadSearchRole>,

    /// Only show sessions saved in these exact working directories. Repeat to include several.
    #[arg(
        long = "cwd",
        value_name = "DIR",
        value_hint = clap::ValueHint::DirPath,
        value_parser = NonEmptyStringValueParser::new()
    )]
    working_directories: Vec<String>,

    /// Only show sessions recorded with these model provider IDs. Repeat to include several.
    #[arg(long = "model-provider", value_name = "ID", value_parser = NonEmptyStringValueParser::new())]
    model_providers: Vec<String>,

    /// Only show sessions whose recorded Git branch exactly matches this name.
    #[arg(long, value_name = "BRANCH", value_parser = NonEmptyStringValueParser::new())]
    git_branch: Option<String>,

    /// Show the recorded Git branch beside the directory in the session table.
    #[arg(long, conflicts_with_all = ["ids", "count", "json", "jsonl"])]
    show_branch: bool,

    /// Include the selected daemon's status in redirected tables (shown automatically in a terminal).
    #[arg(long, conflicts_with_all = ["ids", "count", "json", "jsonl", "links"])]
    show_status: bool,

    #[command(flatten)]
    activity: SessionActivityOptions,

    /// Include sessions updated at or after a UTC date, RFC 3339 timestamp, or lookback (e.g. 1h).
    #[arg(long, value_name = "WHEN", value_parser = parse_time_bound)]
    since: Option<TimeBound>,

    /// Include sessions updated before a UTC date, RFC 3339 timestamp, or lookback (e.g. 15m).
    #[arg(long, value_name = "WHEN", value_parser = parse_time_bound)]
    before: Option<TimeBound>,

    /// Include sessions created at or after a UTC date, RFC 3339 timestamp, or lookback.
    #[arg(long, value_name = "WHEN", value_parser = parse_time_bound)]
    created_since: Option<TimeBound>,

    /// Include sessions created before a UTC date, RFC 3339 timestamp, or lookback.
    #[arg(long, value_name = "WHEN", value_parser = parse_time_bound)]
    created_before: Option<TimeBound>,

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

    /// Output only saved session UUIDs. Use --json for an array or --jsonl for one string per line.
    #[arg(long, conflicts_with = "count")]
    ids: bool,

    /// Print a Command Center link for each matching session in the active account.
    #[arg(long, value_name = "WEB_URL", value_parser = session_link::page_address, conflicts_with_all = ["ids", "count", "archived", "show_branch"])]
    links: Option<Url>,

    #[command(flatten)]
    output: HistoryOutputOptions,
}

pub(crate) async fn run(
    list: ListOptions,
    options: SessionArchiveCommandOptions,
) -> anyhow::Result<()> {
    let now = SystemTime::now();
    let range = time_range(list.since, list.before, now)?;
    let created = resolve_time_range(
        list.created_since,
        list.created_before,
        now,
        "--created-since must be at or before --created-before",
    )?;
    let limit = list.output.limit();
    let query = match list.contains {
        Some(text) => match list.role {
            Some(role) => SavedSessionQuery::ContentByRole(text, role),
            None => SavedSessionQuery::Content(text),
        },
        None => match list.search {
            Some(term) if list.ignore_case && !term.is_empty() => {
                SavedSessionQuery::TitlesIgnoringCase(LiteralMatcher::new(&term))
            }
            term => SavedSessionQuery::Titles(term),
        },
    };
    let sort_direction = if list.oldest_first {
        SortDirection::Asc
    } else {
        SortDirection::Desc
    };
    let scope = SavedSessionScope {
        archived: list.archived,
        current_account_only: list.links.is_some(),
        activity: list.activity.filter(),
        cwds: &list.working_directories,
        model_providers: &list.model_providers,
        git_branch: list.git_branch.as_deref(),
        range,
        created,
        sort: list.sort,
        sort_direction,
        sources: &list.sources,
    };
    let stdout = std::io::stdout();
    if list.ids || list.links.is_some() {
        let display = |id: uuid::Uuid| match &list.links {
            Some(page) => {
                session_link::session_url(page, ThreadId::from_u128(id.as_u128()), None).into()
            }
            None => id.to_string(),
        };
        if list.output.json {
            let ids = scope
                .collect_ids(query, limit, options)
                .await
                .map_err(|err| anyhow::anyhow!("{err:#}"))?;
            if list.links.is_some() {
                let mut array = JsonRows::default();
                for id in ids {
                    array.push(&display(id), serde_json::ser::CompactFormatter)?;
                }
                return Ok(finish_output(array.finish(stdout.lock()))?);
            }
            return Ok(finish_output(write_json_line(stdout.lock(), &ids))?);
        }
        return scope
            .visit_ids(query, limit, options, |id| {
                let id = display(id);
                stream_result(if list.output.jsonl {
                    write_json_line(stdout.lock(), &id)
                } else {
                    writeln!(stdout.lock(), "{id}")
                })
            })
            .await
            .map_err(|err| anyhow::anyhow!("{err:#}"));
    }
    if list.output.jsonl && !list.output.count {
        return scope
            .visit(query, limit, options, |row| {
                stream_result(write_json_line(stdout.lock(), &row))
            })
            .await
            .map_err(|err| anyhow::anyhow!("{err:#}"));
    }
    if !list.output.json && !list.output.count && stdout.is_terminal() {
        let mut table = SessionTable::new(
            list.sort,
            TableFormat::for_stdout(list.show_branch, list.show_status),
        );
        let requested_retry = Cell::new(false);
        scope
            .visit_table(
                query,
                limit,
                options,
                |row| {
                    if requested_retry.replace(false) {
                        table.restart();
                    }
                    stream_result(table.write(&mut stdout.lock(), &row))
                },
                || requested_retry.set(true),
            )
            .await
            .map_err(|err| anyhow::anyhow!("{err:#}"))?;
        anyhow::ensure!(
            !requested_retry.get() && table.replay.is_none(),
            "{CHANGED_SESSION_LIST}"
        );
        if table.shown == 0 {
            let _ = stream_result(writeln!(stdout.lock(), "No matching sessions."))?;
        }
        return Ok(());
    }
    let result = if list.output.count {
        let count = scope
            .count(query, limit, options)
            .await
            .map_err(|err| anyhow::anyhow!("{err:#}"))?;
        write_json_line(std::io::stdout().lock(), &count)
    } else if list.output.json {
        let rows = RefCell::new(JsonRows::default());
        scope
            .visit_with_retry(
                query,
                limit,
                options,
                |row| {
                    rows.borrow_mut()
                        .push(&row, serde_json::ser::CompactFormatter)?;
                    Ok(ControlFlow::Continue(()))
                },
                || *rows.borrow_mut() = JsonRows::default(),
            )
            .await
            .map_err(|err| anyhow::anyhow!("{err:#}"))?;
        rows.into_inner().finish(stdout.lock())
    } else {
        let rows = scope
            .collect_table(query, limit, options)
            .await
            .map_err(|err| anyhow::anyhow!("{err:#}"))?;
        let out = std::io::BufWriter::new(stdout.lock());
        write_rows(
            out,
            &rows,
            false,
            list.sort,
            TableFormat::for_stdout(list.show_branch, list.show_status),
        )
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
    resolve_time_range(since, before, now, "--since must be at or before --before")
}

fn resolve_time_range(
    since: Option<TimeBound>,
    before: Option<TimeBound>,
    now: SystemTime,
    order_error: &'static str,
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
        "{order_error}"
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

pub(super) fn role_parser() -> impl clap::builder::TypedValueParser<Value = ThreadSearchRole> {
    use clap::builder::PossibleValuesParser;
    use clap::builder::TypedValueParser;
    PossibleValuesParser::new(["user", "assistant"]).map(|role| match role.as_str() {
        "user" => ThreadSearchRole::User,
        "assistant" => ThreadSearchRole::Assistant,
        _ => unreachable!("validated author"),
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
        .map(|t| t.naive_utc().to_string())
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

const CHANGED_SESSION_LIST: &str =
    "The saved session list changed while switching source filters. List the sessions again.";

pub(super) fn stream_result(result: std::io::Result<()>) -> std::io::Result<ControlFlow<()>> {
    match result {
        Ok(()) => Ok(ControlFlow::Continue(())),
        Err(error) if error.kind() == std::io::ErrorKind::BrokenPipe => Ok(ControlFlow::Break(())),
        Err(error) => Err(error),
    }
}

#[derive(Default, Clone, Copy)]
struct TableFormat {
    show_branch: bool,
    show_status: bool,
    highlight: bool,
}

impl TableFormat {
    fn for_stdout(show_branch: bool, show_status: bool) -> Self {
        let terminal = std::io::stdout().is_terminal();
        Self {
            show_branch,
            show_status: terminal || show_status,
            highlight: terminal && stdout_supports_highlighting(),
        }
    }
}

fn status_label(status: &ThreadStatus, highlight: bool) -> owo_colors::Styled<&'static str> {
    let plain = Style::new();
    let (label, style) = match status {
        ThreadStatus::Active { active_flags } if active_flags.contains(&WaitingOnApproval) => {
            ("Approval", plain.yellow().bold())
        }
        ThreadStatus::Active { active_flags } if active_flags.contains(&WaitingOnUserInput) => {
            ("Needs input", plain.yellow().bold())
        }
        ThreadStatus::Active { .. } => ("Working", plain.cyan().bold()),
        ThreadStatus::Idle => ("Idle", plain.green().bold()),
        ThreadStatus::SystemError => ("Error", plain.red().bold()),
        ThreadStatus::NotLoaded => ("Saved", plain),
    };
    if highlight { style } else { plain }.style(label)
}

struct SessionTable {
    sort: SavedSessionSort,
    format: TableFormat,
    shown: usize,
    buffer: Vec<u8>,
    prefix: Sha256,
    replay: Option<(usize, Sha256)>,
}

impl SessionTable {
    fn new(sort: SavedSessionSort, format: TableFormat) -> Self {
        Self {
            sort,
            format,
            shown: 0,
            buffer: Vec::new(),
            prefix: Sha256::new(),
            replay: None,
        }
    }

    fn restart(&mut self) {
        self.replay = Some((self.shown, Sha256::new()));
    }

    fn write(&mut self, out: &mut dyn Write, row: &SavedSessionRow) -> std::io::Result<()> {
        self.buffer.clear();
        let first = self
            .replay
            .as_ref()
            .map_or(self.shown == 0, |(left, _)| *left == self.shown);
        write_table_row(&mut self.buffer, row, self.sort, first, self.format)?;
        if let Some((remaining, hash)) = &mut self.replay {
            hash.update(&self.buffer);
            *remaining -= 1;
            if *remaining == 0 {
                if hash.clone().finalize() != self.prefix.clone().finalize() {
                    return Err(std::io::Error::other(CHANGED_SESSION_LIST));
                }
                self.replay = None;
            }
        } else {
            self.prefix.update(&self.buffer);
            self.shown += 1;
            out.write_all(&self.buffer)?;
        }
        Ok(())
    }
}

fn write_rows(
    mut out: impl Write,
    rows: &[SavedSessionRow],
    json: bool,
    sort: SavedSessionSort,
    format: TableFormat,
) -> std::io::Result<()> {
    if json {
        serde_json::to_writer(&mut out, rows)?;
        writeln!(out)?;
    } else if rows.is_empty() {
        writeln!(out, "No matching sessions.")?;
    } else {
        for (index, row) in rows.iter().enumerate() {
            write_table_row(&mut out, row, sort, index == 0, format)?;
        }
    }
    out.flush()
}

fn write_table_row(
    out: &mut dyn Write,
    row: &SavedSessionRow,
    sort: SavedSessionSort,
    first: bool,
    format: TableFormat,
) -> std::io::Result<()> {
    if first {
        let label = match sort {
            SavedSessionSort::Updated => "UPDATED",
            SavedSessionSort::Created => "CREATED",
        };
        let status_column = if format.show_status { "\tSTATUS" } else { "" };
        let branch_column = if format.show_branch { "\tBRANCH" } else { "" };
        let match_column = if row.snippet.is_some() { "\tMATCH" } else { "" };
        writeln!(
            out,
            "ID\t{label} (UTC){status_column}\tTITLE\tDIRECTORY{branch_column}{match_column}"
        )?;
    }
    let timestamp = match sort {
        SavedSessionSort::Updated => row.updated_at,
        SavedSessionSort::Created => row.created_at,
    };
    let time = utc_timestamp(timestamp);
    let title = row
        .name
        .as_deref()
        .filter(|name| !name.trim().is_empty())
        .map(Cow::Borrowed)
        .unwrap_or_else(|| file_preview_label(&row.preview));
    write!(out, "{}\t{time}\t", single_line(&row.id))?;
    if format.show_status {
        write!(out, "{}\t", status_label(&row.status, format.highlight))?;
    }
    let title_style = if format.highlight {
        Style::new().bold()
    } else {
        Style::new()
    };
    write!(
        out,
        "{}\t{}",
        single_line(&title).style(title_style),
        single_line(&row.cwd)
    )?;
    if format.show_branch {
        let branch = row
            .git_branch
            .as_deref()
            .filter(|name| !name.trim().is_empty() && *name != "HEAD")
            .unwrap_or("-");
        write!(out, "\t{}", single_line(branch))?;
    }
    if let Some(snippet) = &row.snippet {
        write!(out, "\t{}", single_line(snippet))?;
    }
    writeln!(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use codex_app_server_protocol::SessionSource;
    use serde_json::json;

    #[test]
    fn side_chat_list_accepts_a_copied_link_or_literal_parent() {
        use crate::MultitoolCli;
        use crate::Subcommand;
        use clap::Parser;

        let link = "https://ccx.example/?thread=00000000-0000-4000-8000-000000000001";
        let parse = |args: &[&str]| {
            MultitoolCli::try_parse_from(
                ["ccx", "side-chats"]
                    .into_iter()
                    .chain(args.iter().copied()),
            )
        };
        let Some(Subcommand::SideChats(cmd)) = parse(&["--from-link", link, "--working"])
            .unwrap()
            .subcommand
        else {
            panic!("expected side chats")
        };
        assert!(parse(&["--working", "--idle"]).is_err());
        let Some(Subcommand::SideChats(count)) = parse(&[
            "--from-link",
            link,
            "--count",
            "--idle",
            "--limit",
            "2",
            "--json",
        ])
        .unwrap()
        .subcommand
        else {
            panic!("expected side-chat count")
        };
        assert!(count.list.count);
        assert!(parse(&["--count", "--all", "--jsonl"]).is_ok());
        assert!(parse(&["--ids", "--all", "--jsonl"]).is_ok());
        for flag in ["--count", "--show-status"] {
            assert!(parse(&["--ids", flag]).is_err());
        }
        assert!(parse(&["--ids", "--links", "https://ccx.example"]).is_err());
        assert!(parse(&["--ids", "--json", "--jsonl"]).is_err());
        assert!(parse(&["--count", "--limit", "2", "--all"]).is_err());
        assert_eq!(count.list.limit.map(NonZeroUsize::get), Some(2));
        assert!(parse(&["--count", "--show-status"]).is_err());
        assert!(parse(&["--count", "--links", "https://ccx.example"]).is_err());
        let Some(Subcommand::SideChats(idle)) =
            parse(&["--idle", "--limit", "1"]).unwrap().subcommand
        else {
            panic!("expected side chats")
        };
        assert_eq!(
            idle.list.activity.filter(),
            Some(SavedSessionActivity::Idle)
        );
        assert_eq!(cmd.target.from_link.as_deref(), Some(link));
        assert_eq!(
            cmd.list.activity.filter(),
            Some(SavedSessionActivity::Working)
        );
        let Some(Subcommand::SideChats(cmd)) = parse(&[link]).unwrap().subcommand else {
            panic!("expected side chats")
        };
        assert_eq!(cmd.target.session.as_deref(), Some(link));
        assert_eq!(
            parse(&["parent", "--from-link", link]).unwrap_err().kind(),
            clap::error::ErrorKind::ArgumentConflict
        );
    }

    #[test]
    fn side_chat_links_project_verified_ids_in_list_order() -> anyhow::Result<()> {
        let parent = ThreadId::new();
        let first = ThreadId::new();
        let second = ThreadId::new();
        let page = session_link::page_address("https://ccx.example/desk/?view=file#token=sample")?;
        let row = |id: ThreadId| SavedSessionRow {
            id: id.to_string(),
            name: None,
            preview: String::new(),
            snippet: None,
            created_at: 0,
            updated_at: 0,
            cwd: String::new(),
            git_branch: None,
            status: ThreadStatus::Idle,
            source: SessionSource::Cli,
        };
        let expected = [first, second]
            .map(|id| format!("https://ccx.example/desk/?thread={parent}&side={id}"));
        let mut rows = [row(first), row(second)];
        let mut out = Vec::new();
        write_side_chat_links(&mut out, &rows, &page, parent, false)?;
        assert_eq!(
            std::str::from_utf8(&out)?.lines().collect::<Vec<_>>(),
            expected
        );
        out.clear();
        write_side_chat_links(&mut out, &rows, &page, parent, true)?;
        assert_eq!(serde_json::from_slice::<Vec<String>>(&out)?, expected);
        for id in [parent.to_string(), "invalid".to_string()] {
            out.clear();
            rows[1].id = id;
            assert!(write_side_chat_links(&mut out, &rows, &page, parent, true).is_err());
            assert!(out.is_empty());
        }
        Ok(())
    }

    #[test]
    fn status_labels_distinguish_waits_and_leave_saved_sessions_unstyled() {
        let active = |active_flags| ThreadStatus::Active { active_flags };
        for (status, label) in [
            (active(vec![]), "Working"),
            (ThreadStatus::Idle, "Idle"),
            (active(vec![WaitingOnUserInput]), "Needs input"),
            (
                active(vec![WaitingOnUserInput, WaitingOnApproval]),
                "Approval",
            ),
            (ThreadStatus::SystemError, "Error"),
            (ThreadStatus::NotLoaded, "Saved"),
        ] {
            assert_eq!(status_label(&status, false).to_string(), label);
            let styled = status_label(&status, true).to_string();
            assert_eq!(styled == label, status == ThreadStatus::NotLoaded);
            assert!(styled.contains(label));
        }
    }

    #[test]
    fn table_timestamps_keep_extended_years_and_out_of_range_seconds() {
        for seconds in [
            DateTime::<Utc>::MIN_UTC.timestamp(),
            -1,
            0,
            DateTime::<Utc>::MAX_UTC.timestamp(),
        ] {
            let time = DateTime::from_timestamp(seconds, 0).unwrap();
            assert_eq!(
                utc_timestamp(seconds),
                time.format("%Y-%m-%d %H:%M:%S").to_string()
            );
        }
        for seconds in [i64::MIN, i64::MAX] {
            assert_eq!(utc_timestamp(seconds), seconds.to_string());
        }
    }

    #[test]
    fn replay_checks_visible_fields_and_ignores_an_unused_preview() -> anyhow::Result<()> {
        let mut row = SavedSessionRow {
            id: "first".into(),
            name: Some("Title".into()),
            preview: "unused".into(),
            snippet: Some("matching text".into()),
            created_at: 3,
            updated_at: 4,
            cwd: "/work".into(),
            git_branch: None,
            status: ThreadStatus::Idle,
            source: SessionSource::Cli,
        };
        let mut table = SessionTable::new(
            SavedSessionSort::Updated,
            TableFormat {
                highlight: true,
                ..Default::default()
            },
        );
        let mut output = Vec::new();
        table.write(&mut output, &row)?;
        assert_eq!(
            std::str::from_utf8(&output)?,
            format!(
                "ID\tUPDATED (UTC)\tTITLE\tDIRECTORY\tMATCH\nfirst\t1970-01-01 00:00:04\t{}\t/work\tmatching text\n",
                "Title".bold()
            )
        );
        let original = output.clone();
        table.restart();
        row.preview = "another preview".into();
        row.created_at += 1;
        row.git_branch = Some("hidden".into());
        table.write(&mut output, &row)?;
        assert!(table.replay.is_none());
        assert_eq!(output, original);
        table.restart();
        row.snippet = Some("changed text".into());
        assert_eq!(
            table.write(&mut output, &row).unwrap_err().to_string(),
            CHANGED_SESSION_LIST
        );
        assert_eq!(output, original);
        Ok(())
    }

    #[test]
    fn streamed_table_matches_buffered_rows_with_one_header() -> anyhow::Result<()> {
        let row = |id: &str, snippet: Option<String>| SavedSessionRow {
            id: id.into(),
            name: Some("Title".into()),
            preview: "Preview".into(),
            snippet,
            created_at: 7,
            updated_at: 9,
            cwd: "/work".into(),
            git_branch: None,
            status: ThreadStatus::Idle,
            source: SessionSource::Cli,
        };
        for snippets in [false, true] {
            let rows = [
                row("first", snippets.then(|| "A\tB".into())),
                row("second", snippets.then(String::new)),
            ];
            for sort in [SavedSessionSort::Updated, SavedSessionSort::Created] {
                let mut streamed = Vec::new();
                write_table_row(&mut streamed, &rows[0], sort, true, TableFormat::default())?;
                assert_eq!(streamed.iter().filter(|&&b| b == b'\n').count(), 2);
                write_table_row(&mut streamed, &rows[1], sort, false, TableFormat::default())?;
                let mut buffered = Vec::new();
                write_rows(&mut buffered, &rows, false, sort, TableFormat::default())?;
                assert_eq!(streamed, buffered);
                assert_eq!(String::from_utf8(streamed)?.matches("ID\t").count(), 1);
            }
        }
        Ok(())
    }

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
        let plain = TableFormat::default();
        let mut rows = [SavedSessionRow {
            id: "018f0000-0000-7000-8000-000000000001".into(),
            name: None,
            preview: "one\n\x1b[31mtwo\x1b[0m".into(),
            created_at: -2,
            updated_at: 1,
            cwd: "/my  work\tfolder".into(),
            git_branch: Some("feature/one\ttwo".into()),
            status: ThreadStatus::Idle,
            source: SessionSource::Cli,
            snippet: None,
        }];
        let mut text = Vec::new();
        write_rows(&mut text, &rows, false, SavedSessionSort::Updated, plain)?;
        assert_eq!(
            String::from_utf8(text)?.lines().nth(1),
            Some(
                "018f0000-0000-7000-8000-000000000001\t1970-01-01 00:00:01\tone two\t/my  work folder"
            )
        );
        let mut created = Vec::new();
        write_rows(&mut created, &rows, false, SavedSessionSort::Created, plain)?;
        let created = String::from_utf8(created)?;
        assert_eq!(
            created.lines().next(),
            Some("ID\tCREATED (UTC)\tTITLE\tDIRECTORY")
        );
        assert!(created.contains("\t1969-12-31 23:59:58\t"));
        let mut bytes = Vec::new();
        write_rows(&mut bytes, &rows, true, SavedSessionSort::Created, plain)?;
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
        write_rows(&mut text, &rows, false, SavedSessionSort::Updated, plain)?;
        let text = String::from_utf8(text)?;
        assert_eq!(text.lines().count(), 2);
        assert!(text.lines().next().unwrap().ends_with("\tMATCH"));
        assert!(text.ends_with("\ta matching phrase\n"));
        let branches_only = TableFormat {
            show_branch: true,
            ..plain
        };
        let mut table = SessionTable::new(SavedSessionSort::Updated, branches_only);
        let mut branches = Vec::new();
        table.write(&mut branches, &rows[0])?;
        assert!(std::str::from_utf8(&branches)?.contains("\tDIRECTORY\tBRANCH\tMATCH\n"));
        assert!(
            std::str::from_utf8(&branches)?.ends_with("\tfeature/one two\ta matching phrase\n")
        );
        let mut buffered = Vec::new();
        write_rows(
            &mut buffered,
            &rows,
            false,
            SavedSessionSort::Updated,
            branches_only,
        )?;
        assert_eq!(buffered, branches);
        table.restart();
        rows[0].git_branch = None;
        assert_eq!(
            table
                .write(&mut branches, &rows[0])
                .unwrap_err()
                .to_string(),
            CHANGED_SESSION_LIST
        );
        for branch in [None, Some("HEAD"), Some(" \t ")] {
            rows[0].git_branch = branch.map(str::to_owned);
            buffered.clear();
            write_rows(
                &mut buffered,
                &rows,
                false,
                SavedSessionSort::Updated,
                branches_only,
            )?;
            assert!(std::str::from_utf8(&buffered)?.ends_with("\t-\ta matching phrase\n"));
        }
        let mut bytes = Vec::new();
        write_rows(&mut bytes, &rows, true, SavedSessionSort::Created, plain)?;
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
