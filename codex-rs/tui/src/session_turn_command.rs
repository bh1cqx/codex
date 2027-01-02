//! Read saved turn headers without opening a session or fetching its messages.

mod links;
pub(crate) use links::active_link_child;
pub(crate) use links::check_active_link_target;
pub(super) use links::check_legacy_search_ids;
pub(crate) use links::check_resume_web_link;
pub(super) use links::checked_link_owner;
pub use links::visit_filtered_saved_turn_targets;

use std::collections::HashSet;
use std::io;
use std::ops::ControlFlow;

use crate::app_server_session::AppServerSession;
use crate::app_server_session::TurnPageQuery;
use crate::named_session_lookup::SavedSessionTarget;
use crate::session_archive_commands::SessionArchiveCommandOptions;
use crate::session_archive_commands::SessionCommand;
use crate::session_archive_commands::start_app_server_for_session_command;
use crate::session_export_command::same_history_build;
use crate::session_list_command::HistoryTimeRange;
use crate::session_list_command::compact_method_unavailable;
use codex_app_server_client::TypedRequestError;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::Thread;
use codex_app_server_protocol::ThreadHistoryMode;
use codex_app_server_protocol::ThreadReadParams;
use codex_app_server_protocol::ThreadStatus;
use codex_app_server_protocol::ThreadTurnErrorFilter;
use codex_app_server_protocol::ThreadTurnStartRange;
use codex_app_server_protocol::ThreadTurnsCountByStatusParams;
use codex_app_server_protocol::ThreadTurnsCountByStatusResponse;
use codex_app_server_protocol::ThreadTurnsListIdsParams;
use codex_app_server_protocol::ThreadTurnsListIdsResponse;
use codex_app_server_protocol::ThreadTurnsListPage;
use codex_app_server_protocol::TurnStatus;
use codex_protocol::ThreadId;
use codex_thread_store::TurnErrorProjection;
use codex_utils_home_dir::find_codex_home;
use color_eyre::eyre::Result;
use color_eyre::eyre::WrapErr;
use color_eyre::eyre::ensure;
use serde::Deserialize;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde::de::IgnoredAny;

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedTurnRow {
    pub id: String,
    pub status: TurnStatus,
    pub started_at: Option<i64>,
    pub completed_at: Option<i64>,
    pub duration_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct SavedTurnStatusCount {
    pub status: TurnStatus,
    pub count: u64,
}

fn count_rows(counts: ThreadTurnsCountByStatusResponse) -> [SavedTurnStatusCount; 4] {
    [
        (TurnStatus::Completed, counts.completed),
        (TurnStatus::Failed, counts.failed),
        (TurnStatus::Interrupted, counts.interrupted),
        (TurnStatus::InProgress, counts.in_progress),
    ]
    .map(|(status, count)| SavedTurnStatusCount { status, count })
}

#[derive(Deserialize)]
struct SavedTurnError {
    message: Option<String>,
}

pub(super) trait HeaderError: DeserializeOwned {
    const OMIT_ERRORS: bool;
}

impl HeaderError for IgnoredAny {
    const OMIT_ERRORS: bool = true;
}

impl HeaderError for SavedTurnError {
    const OMIT_ERRORS: bool = false;
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TurnHeader<E> {
    id: String,
    status: TurnStatus,
    started_at: Option<i64>,
    completed_at: Option<i64>,
    duration_ms: Option<i64>,
    error: Option<E>,
}

impl<E> TurnHeader<E> {
    fn into_parts(self) -> (SavedTurnRow, Option<E>) {
        let row = SavedTurnRow {
            id: self.id,
            status: self.status,
            started_at: self.started_at,
            completed_at: self.completed_at,
            duration_ms: self.duration_ms,
        };
        (row, self.error)
    }
}

fn recorded_error(status: &TurnStatus, error: Option<SavedTurnError>) -> Option<String> {
    match status {
        TurnStatus::Failed | TurnStatus::Interrupted => error
            .and_then(|e| e.message)
            .filter(|s| !s.trim().is_empty()),
        _ => None,
    }
}

#[derive(Clone, Copy, Default)]
pub struct SavedTurnFilter<'a> {
    pub turn_id: Option<&'a str>,
    pub statuses: &'a [TurnStatus],
    pub started: HistoryTimeRange,
    pub min_duration_ms: Option<i64>,
    pub max_duration_ms: Option<i64>,
}

impl SavedTurnFilter<'_> {
    fn start_range(self) -> ThreadTurnStartRange {
        ThreadTurnStartRange {
            since: self.started.since,
            before: self.started.before,
        }
    }

    pub(super) fn page_query(self, direction: SortDirection) -> TurnPageQuery {
        let range = self.start_range();
        TurnPageQuery {
            direction,
            started_at_range: (!range.is_unbounded()).then_some(range),
        }
    }

    fn is_unfiltered(self) -> bool {
        self.statuses.is_empty()
            && self.start_range().is_unbounded()
            && self.min_duration_ms.is_none()
            && self.max_duration_ms.is_none()
    }

    pub(super) fn matches(
        self,
        status: &TurnStatus,
        started_at: Option<i64>,
        duration_ms: Option<i64>,
    ) -> bool {
        self.start_range().matches(started_at)
            && self.includes_status(status)
            && self
                .min_duration_ms
                .is_none_or(|min| duration_ms.is_some_and(|ms| ms >= min))
            && self
                .max_duration_ms
                .is_none_or(|max| duration_ms.is_some_and(|ms| ms <= max))
    }

    fn includes_status(self, status: &TurnStatus) -> bool {
        self.statuses.is_empty() || self.statuses.contains(status)
    }

    fn header_filter(self, statuses: Vec<TurnStatus>) -> ThreadTurnErrorFilter {
        ThreadTurnErrorFilter {
            statuses,
            started_since: self.started.since,
            started_before: self.started.before,
            min_duration_ms: self.min_duration_ms,
            max_duration_ms: self.max_duration_ms,
        }
    }
}

/// Visit saved turn headers in history order. The limit counts matching turns.
pub async fn visit_saved_turns(
    target: &str,
    direction: SortDirection,
    statuses: &[TurnStatus],
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
    visit: impl FnMut(SavedTurnRow) -> io::Result<ControlFlow<()>>,
) -> Result<()> {
    visit_filtered_saved_turns(
        target,
        direction,
        SavedTurnFilter {
            statuses,
            ..Default::default()
        },
        limit,
        options,
        visit,
    )
    .await
}

pub async fn visit_filtered_saved_turns<'a>(
    target: impl Into<SavedSessionTarget<'a>>,
    direction: SortDirection,
    filter: SavedTurnFilter<'_>,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
    mut visit: impl FnMut(SavedTurnRow) -> io::Result<ControlFlow<()>>,
) -> Result<()> {
    visit_turn_headers::<IgnoredAny>(target, direction, filter, limit, options, |row, _| {
        visit(row)
    })
    .await
}

/// Include the recorded error on failed and interrupted attempts.
pub async fn visit_saved_turns_with_errors<'a>(
    target: impl Into<SavedSessionTarget<'a>>,
    direction: SortDirection,
    filter: SavedTurnFilter<'_>,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
    mut visit: impl FnMut(SavedTurnRow, Option<String>) -> io::Result<ControlFlow<()>>,
) -> Result<()> {
    visit_turn_headers(target, direction, filter, limit, options, |row, error| {
        let message = recorded_error(&row.status, error);
        visit(row, message)
    })
    .await
}

pub(super) async fn open_saved_turns<'a>(
    target: impl Into<SavedSessionTarget<'a>>,
    options: SessionArchiveCommandOptions,
) -> Result<(AppServerSession, Thread)> {
    let home = find_codex_home().wrap_err("failed to find Codex home")?;
    let mut server =
        start_app_server_for_session_command(options, home.to_path_buf(), SessionCommand::List)
            .await?;
    let thread = target.into().read(&mut server, home.as_path()).await?;
    Ok((server, thread))
}

async fn native_counts(
    server: &mut AppServerSession,
    thread_id: &str,
    direction: SortDirection,
    filter: SavedTurnFilter<'_>,
    limit: Option<usize>,
) -> Result<Option<(u64, [SavedTurnStatusCount; 4])>> {
    let id = ThreadId::from_string(thread_id).wrap_err("invalid saved session ID")?;
    let limit = limit.map(u64::try_from).transpose()?;
    let request = ClientRequest::ThreadTurnsCountByStatus {
        request_id: server.next_request_id(),
        params: ThreadTurnsCountByStatusParams {
            thread_id: id.to_string(),
            sort_direction: Some(direction),
            limit,
            filter: (!filter.is_unfiltered())
                .then(|| filter.header_filter(filter.statuses.to_vec())),
        },
    };
    let counts = match server
        .request_handle()
        .request_typed::<ThreadTurnsCountByStatusResponse>(request)
        .await
    {
        Ok(counts) => count_rows(counts),
        Err(error) if compact_method_unavailable(&error) => return Ok(None),
        Err(error) => return Err(error).wrap_err("Could not count saved turns."),
    };
    ensure!(
        counts
            .iter()
            .all(|row| row.count == 0 || filter.includes_status(&row.status)),
        "The server counted an excluded turn status."
    );
    let total = counts
        .iter()
        .try_fold(0_u64, |total, row| total.checked_add(row.count))
        .ok_or_else(|| color_eyre::eyre::eyre!("Saved turn count exceeds the supported range."))?;
    ensure!(
        limit.is_none_or(|max| total <= max),
        "The server counted more turns than requested."
    );
    Ok(Some((total, counts)))
}

pub async fn count_filtered_saved_turns<'a>(
    target: impl Into<SavedSessionTarget<'a>>,
    direction: SortDirection,
    filter: SavedTurnFilter<'_>,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
) -> Result<u64> {
    if filter.started.is_empty() || limit == Some(0) {
        return Ok(0);
    }
    let (mut server, thread) = open_saved_turns(target, options).await?;
    if filter.turn_id.is_none()
        && let Some((total, _)) =
            native_counts(&mut server, &thread.id, direction, filter, limit).await?
    {
        return Ok(total);
    }
    confirm_paged_count(async || {
        let mut count = 0;
        let revision = read_turn_ids(&mut server, &thread, direction, filter, limit, |_| {
            count += 1;
            Ok(ControlFlow::Continue(()))
        })
        .await?;
        Ok((count, revision))
    })
    .await
}

pub async fn count_saved_turns_by_status<'a>(
    target: impl Into<SavedSessionTarget<'a>>,
    direction: SortDirection,
    filter: SavedTurnFilter<'_>,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
) -> Result<[SavedTurnStatusCount; 4]> {
    if filter.started.is_empty() || limit == Some(0) {
        return Ok(count_rows(ThreadTurnsCountByStatusResponse::default()));
    }
    let (mut server, thread) = open_saved_turns(target, options).await?;
    if filter.turn_id.is_none()
        && let Some((_, rows)) =
            native_counts(&mut server, &thread.id, direction, filter, limit).await?
    {
        return Ok(rows);
    }
    let counts = confirm_paged_count(async || {
        let mut counts = ThreadTurnsCountByStatusResponse::default();
        let revision = read_turn_headers::<IgnoredAny>(
            &mut server,
            &thread,
            direction,
            filter,
            limit,
            |row, _| {
                counts.add_turn(&row.status);
                Ok(ControlFlow::Continue(()))
            },
        )
        .await?;
        Ok((counts, revision))
    })
    .await?;
    Ok(count_rows(counts))
}

async fn confirm_paged_count<T: PartialEq>(
    mut read: impl AsyncFnMut() -> Result<(T, TurnPageRevision)>,
) -> Result<T> {
    let (count, revision) = read().await?;
    if revision.unversioned_pages {
        ensure!(
            read().await?.0 == count,
            "Saved turn counts changed while reading history. Try again."
        );
    }
    Ok(count)
}

pub async fn visit_filtered_saved_turn_ids<'a>(
    target: impl Into<SavedSessionTarget<'a>>,
    direction: SortDirection,
    filter: SavedTurnFilter<'_>,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
    visit: impl FnMut(&str) -> io::Result<ControlFlow<()>>,
) -> Result<()> {
    if filter.started.is_empty() || limit == Some(0) {
        return Ok(());
    }
    let (mut server, thread) = open_saved_turns(target, options).await?;
    read_turn_ids(&mut server, &thread, direction, filter, limit, visit).await?;
    Ok(())
}

async fn read_turn_ids(
    server: &mut AppServerSession,
    thread: &Thread,
    direction: SortDirection,
    filter: SavedTurnFilter<'_>,
    limit: Option<usize>,
    mut visit: impl FnMut(&str) -> io::Result<ControlFlow<()>>,
) -> Result<TurnPageRevision> {
    let id = ThreadId::from_string(&thread.id).wrap_err("invalid saved session ID")?;
    if filter.turn_id.is_none()
        && let Some(revision) = read_id_pages(
            server,
            id,
            direction,
            match thread.history_mode {
                ThreadHistoryMode::Paginated => TurnIdMode::Paginated,
                ThreadHistoryMode::Legacy => TurnIdMode::LegacyAttempts,
            },
            filter,
            limit,
            &mut visit,
        )
        .await?
    {
        return Ok(revision);
    }
    read_turn_headers::<IgnoredAny>(server, thread, direction, filter, limit, |row, _| {
        visit(&row.id)
    })
    .await
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TurnIdMode {
    Paginated,
    LegacyAttempts,
    LegacyLinks,
}

/// Returns None if the peer needs the turn-header reader.
async fn read_id_pages(
    server: &mut AppServerSession,
    id: ThreadId,
    direction: SortDirection,
    mode: TurnIdMode,
    filter: SavedTurnFilter<'_>,
    limit: Option<usize>,
    visit: &mut impl FnMut(&str) -> io::Result<ControlFlow<()>>,
) -> Result<Option<TurnPageRevision>> {
    let mut remaining = limit.unwrap_or(usize::MAX);
    let mut cursor = None;
    let mut seen_cursors = HashSet::new();
    let mut seen_ids = HashSet::new();
    let mut revision = TurnPageRevision::default();
    let filter = (!filter.is_unfiltered()).then(|| filter.header_filter(filter.statuses.to_vec()));
    while remaining > 0 {
        let page_size = if filter.is_none() || (cursor.is_none() && mode == TurnIdMode::Paginated) {
            remaining.min(100) as u32
        } else {
            100
        };
        let first = cursor.is_none();
        let request = ClientRequest::ThreadTurnsListIds {
            request_id: server.next_request_id(),
            params: ThreadTurnsListIdsParams {
                thread_id: id.to_string(),
                cursor,
                limit: Some(page_size),
                sort_direction: Some(direction),
                filter: filter.clone(),
                include_repeated_ids: mode == TurnIdMode::LegacyLinks,
            },
        };
        let page = match server
            .request_handle()
            .request_typed::<ThreadTurnsListIdsResponse>(request)
            .await
        {
            Ok(page) => page,
            Err(error) if first && compact_method_unavailable(&error) => return Ok(None),
            Err(error) => return Err(error).wrap_err("Could not list saved turn IDs."),
        };
        if mode == TurnIdMode::LegacyLinks {
            let Some(repeated) = page.repeated_ids else {
                ensure!(first, "The server stopped identifying repeated turn IDs.");
                return Ok(None);
            };
            ensure!(
                page.items_revision
                    .as_deref()
                    .is_some_and(|rev| !rev.is_empty()),
                "The server did not identify the checked turn history."
            );
            ensure!(
                !page
                    .data
                    .iter()
                    .take(remaining)
                    .any(|id| repeated.contains(id) || !seen_ids.insert(id.clone())),
                links::REPEATED_TURN_ID
            );
        }
        revision.observe(first, page.items_revision)?;
        if let Some(next) = &page.next_cursor {
            ensure!(
                !next.is_empty() && seen_cursors.insert(next.clone()),
                "The server returned an invalid or repeated turn cursor."
            );
        }
        ensure!(
            page.data.len() <= page_size as usize,
            "The server returned more saved turn IDs than requested."
        );
        ensure!(
            page.data.iter().all(|id| !id.is_empty()),
            "The server returned an empty saved turn ID."
        );
        if mode == TurnIdMode::Paginated {
            ensure!(
                page.data.iter().all(|id| seen_ids.insert(id.clone())),
                "The server returned a repeated saved turn ID."
            );
        }
        for id in page.data {
            remaining -= 1;
            if visit(&id)?.is_break() || remaining == 0 {
                return Ok(Some(revision));
            }
        }
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    Ok(Some(revision))
}

async fn visit_turn_headers<'a, E: HeaderError>(
    target: impl Into<SavedSessionTarget<'a>>,
    direction: SortDirection,
    filter: SavedTurnFilter<'_>,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
    visit: impl FnMut(SavedTurnRow, Option<E>) -> io::Result<ControlFlow<()>>,
) -> Result<()> {
    if filter.started.is_empty() {
        return Ok(());
    }
    let (mut server, thread) = open_saved_turns(target, options).await?;
    read_turn_headers(&mut server, &thread, direction, filter, limit, visit).await?;
    Ok(())
}

async fn read_turn_headers<E: HeaderError>(
    server: &mut AppServerSession,
    thread: &Thread,
    direction: SortDirection,
    filter: SavedTurnFilter<'_>,
    limit: Option<usize>,
    mut visit: impl FnMut(SavedTurnRow, Option<E>) -> io::Result<ControlFlow<()>>,
) -> Result<TurnPageRevision> {
    if let Some(turn) = filter.turn_id {
        if limit != Some(0) {
            let (row, error) = read_selected_header::<E>(server, thread, turn).await?;
            if filter.matches(&row.status, row.started_at, row.duration_ms) {
                let _ = visit(row, error)?;
            }
        }
        return Ok(TurnPageRevision::default());
    }
    read_all_turn_headers::<E>(server, thread, direction, filter, limit, visit).await
}

async fn read_all_turn_headers<E: HeaderError>(
    server: &mut AppServerSession,
    thread: &Thread,
    direction: SortDirection,
    filter: SavedTurnFilter<'_>,
    limit: Option<usize>,
    visit: impl FnMut(SavedTurnRow, Option<E>) -> io::Result<ControlFlow<()>>,
) -> Result<TurnPageRevision> {
    let id = ThreadId::from_string(&thread.id).wrap_err("invalid saved session ID")?;
    let legacy = thread.history_mode == ThreadHistoryMode::Legacy;
    let same_build = same_history_build(server);
    let mut output = TurnOutput {
        filter,
        remaining: limit.unwrap_or(usize::MAX),
        visit,
    };
    if output.remaining == 0 {
        return Ok(TurnPageRevision::default());
    }
    // Old legacy cursors can skip repeated attempts across pages. Read one complete snapshot instead.
    if !legacy || same_build || !matches!(thread.status, ThreadStatus::Active { .. }) {
        let complete = read_pages(
            server,
            id,
            direction,
            thread.history_mode,
            same_build,
            &mut output,
        )
        .await?;
        match complete {
            TurnRead::Complete { revision } | TurnRead::Stopped { revision, .. } => {
                return Ok(revision);
            }
            TurnRead::LegacySnapshot => {}
        }
    }
    let mut turns = read_legacy_headers(server, id).await?;
    if direction == SortDirection::Desc {
        turns.reverse();
    }
    for row in turns {
        if output.write(row)?.is_break() {
            break;
        }
    }
    Ok(TurnPageRevision::default())
}

async fn read_selected_header<E: HeaderError>(
    server: &mut AppServerSession,
    thread: &Thread,
    target: &str,
) -> Result<(SavedTurnRow, Option<E>)> {
    let id = ThreadId::from_string(&thread.id)?;
    if same_history_build(server) {
        match crate::session_export_command::locate_turn(server, id, target).await {
            Ok(Some(cursor)) => {
                ensure!(!cursor.is_empty(), "Invalid saved history cursor.");
                let errors = if E::OMIT_ERRORS {
                    TurnErrorProjection::Omit
                } else {
                    TurnErrorProjection::All
                };
                let page = server
                    .read_saved_turn_page::<TurnHeader<E>>(
                        id,
                        Some(cursor.clone()),
                        1,
                        SortDirection::Desc.into(),
                        thread.history_mode,
                        errors,
                    )
                    .await?;
                let [row] = <[_; 1]>::try_from(page.data)
                    .map_err(|_| color_eyre::eyre::eyre!("The linked turn changed. Try again."))?;
                ensure!(
                    row.id == target && page.backwards_cursor.as_deref() == Some(&cursor),
                    "The linked turn changed. Try again."
                );
                return Ok(row.into_parts());
            }
            Ok(None) => return Err(color_eyre::eyre::eyre!("No saved turn matches that ID.")),
            Err(error) if compact_method_unavailable(&error) => {}
            Err(error) => return Err(error).wrap_err("Could not locate the saved turn."),
        }
    }
    let mut selected = None;
    read_all_turn_headers::<E>(
        server,
        thread,
        SortDirection::Desc,
        SavedTurnFilter::default(),
        None,
        |row, error| {
            if row.id == target {
                if selected.is_some() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "The saved turn ID is ambiguous.",
                    ));
                }
                selected = Some((row, error));
                if thread.history_mode == ThreadHistoryMode::Paginated {
                    return Ok(ControlFlow::Break(()));
                }
            }
            Ok(ControlFlow::Continue(()))
        },
    )
    .await?;
    selected.ok_or_else(|| color_eyre::eyre::eyre!("No saved turn matches that ID."))
}

async fn read_legacy_headers<E: DeserializeOwned>(
    server: &mut AppServerSession,
    id: ThreadId,
) -> Result<Vec<TurnHeader<E>>> {
    #[derive(Deserialize)]
    struct LegacyRead<H> {
        thread: LegacyThread<H>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct LegacyThread<H> {
        id: ThreadId,
        ephemeral: bool,
        #[serde(default)]
        history_mode: ThreadHistoryMode,
        turns: Vec<H>,
    }
    // Some legacy servers only expose complete history. Decode the headers and ignore the item bodies.
    let reply: LegacyRead<TurnHeader<E>> = server
        .request_handle()
        .request_typed(ClientRequest::ThreadRead {
            request_id: server.next_request_id(),
            params: ThreadReadParams {
                thread_id: id.to_string(),
                include_turns: true,
            },
        })
        .await
        .wrap_err("Could not read complete legacy turn history.")?;
    let thread = reply.thread;
    ensure!(
        thread.id == id && !thread.ephemeral && thread.history_mode == ThreadHistoryMode::Legacy,
        "Saved session changed while reading its turns. Try again."
    );
    ensure!(
        thread.turns.iter().all(|turn| !turn.id.is_empty()),
        "The server returned an empty saved turn ID."
    );
    Ok(thread.turns)
}

pub(super) struct TurnPagePrefix {
    pub(super) raw: usize,
    pub(super) in_range: usize,
}

#[derive(Default)]
pub(super) struct TurnPageRevision {
    value: Option<String>,
    unversioned_pages: bool,
}

impl TurnPageRevision {
    pub(super) fn as_deref(&self) -> Option<&str> {
        self.value.as_deref()
    }

    fn observe(&mut self, first: bool, value: Option<String>) -> Result<()> {
        if first {
            self.value = value;
        } else {
            ensure!(
                self.value == value,
                "Saved turns changed during pagination. Try again."
            );
            self.unversioned_pages = self.as_deref().is_none_or(str::is_empty);
        }
        Ok(())
    }
}

pub(super) enum TurnRead {
    Complete {
        revision: TurnPageRevision,
    },
    LegacySnapshot,
    Stopped {
        page_cursor: Option<String>,
        prefix: TurnPagePrefix,
        anchor: Option<String>,
        revision: TurnPageRevision,
    },
}

pub(super) struct TurnOutput<'a, F> {
    pub(super) filter: SavedTurnFilter<'a>,
    pub(super) remaining: usize,
    pub(super) visit: F,
}

impl<F> TurnOutput<'_, F> {
    fn write<E>(&mut self, header: TurnHeader<E>) -> Result<ControlFlow<()>>
    where
        F: FnMut(SavedTurnRow, Option<E>) -> io::Result<ControlFlow<()>>,
    {
        if !self
            .filter
            .matches(&header.status, header.started_at, header.duration_ms)
        {
            return Ok(ControlFlow::Continue(()));
        }
        self.remaining -= 1;
        let (row, error) = header.into_parts();
        let flow = (self.visit)(row, error)?;
        Ok(if self.remaining == 0 {
            ControlFlow::Break(())
        } else {
            flow
        })
    }
}

// Request a complete legacy snapshot before delivering any rows if its cursors are ambiguous.
pub(super) async fn read_pages<E: HeaderError>(
    server: &mut AppServerSession,
    id: ThreadId,
    direction: SortDirection,
    mode: ThreadHistoryMode,
    same_build: bool,
    output: &mut TurnOutput<'_, impl FnMut(SavedTurnRow, Option<E>) -> io::Result<ControlFlow<()>>>,
) -> Result<TurnRead> {
    let legacy = mode == ThreadHistoryMode::Legacy;
    let mut cursor = None;
    let mut revision = TurnPageRevision::default();
    let mut seen_cursors = HashSet::new();
    let mut seen_ids = HashSet::new();
    let query = output.filter.page_query(direction);
    let mut recovery_filter = None;
    let error_filter = (!E::OMIT_ERRORS && !output.filter.is_unfiltered()).then(|| {
        let statuses = [TurnStatus::Failed, TurnStatus::Interrupted]
            .into_iter()
            .filter(|status| output.filter.includes_status(status))
            .collect();
        output.filter.header_filter(statuses)
    });
    let errors = match &error_filter {
        Some(filter) if !filter.statuses.is_empty() => TurnErrorProjection::Matching(filter),
        None if !E::OMIT_ERRORS => TurnErrorProjection::All,
        _ => TurnErrorProjection::Omit,
    };
    loop {
        // Try the requested count before scanning wider indexed pages for sparse matches.
        let limit = if output.filter.is_unfiltered() || (!legacy && cursor.is_none()) {
            output.remaining.min(100) as u32
        } else {
            100
        };
        let response = if let Some(filter) = recovery_filter {
            read_recovered_page(server, id, cursor.clone(), direction, mode, filter)
                .await
                .map(|(page, needs_recovery)| {
                    recovery_filter = needs_recovery.then_some(filter);
                    page
                })
        } else {
            server
                .read_saved_turn_page::<TurnHeader<E>>(
                    id,
                    cursor.clone(),
                    limit,
                    query,
                    mode,
                    errors,
                )
                .await
        };
        let page = match (response, errors) {
            (Err(error), _)
                if legacy
                    && cursor.is_none()
                    && error
                        .downcast_ref::<TypedRequestError>()
                        .is_some_and(compact_method_unavailable) =>
            {
                return Ok(TurnRead::LegacySnapshot);
            }
            (Err(error), TurnErrorProjection::Matching(filter))
                if recovery_filter.is_none()
                    && matches!(
                        error.downcast_ref::<TypedRequestError>(),
                        Some(request @ TypedRequestError::Transport { method, .. })
                            if method == "thread/turns/list" && request.is_response_too_large()
                    ) =>
            {
                // The annotated page and omit-errors probe can apply the range differently.
                recovery_filter = Some(filter);
                let probe = server
                    .probe_oversized_turn(id, cursor.clone(), direction, mode)
                    .await?;
                probe
                    .filter(|page| excludes_probed_error(page, filter))
                    .ok_or(error)
            }
            (result, _) => result,
        }
        .wrap_err("Could not list saved turns.")?;
        revision.observe(cursor.is_none(), page.items_revision)?;
        if cursor.is_none() && legacy && !same_build {
            let mut matches = page.data.iter().filter(|row| {
                output
                    .filter
                    .matches(&row.status, row.started_at, row.duration_ms)
            });
            let needs_next_page =
                page.next_cursor.is_some() && matches.nth(output.remaining - 1).is_none();
            if needs_next_page
                || page
                    .data
                    .iter()
                    .any(|turn| turn.status == TurnStatus::InProgress)
            {
                return Ok(TurnRead::LegacySnapshot);
            }
        }
        if let Some(next) = page.next_cursor.as_ref() {
            ensure!(
                !page.data.is_empty() && !next.is_empty() && seen_cursors.insert(next.clone()),
                "The server returned an invalid or repeated turn cursor."
            );
        }
        ensure!(
            page.data.iter().all(|turn| !turn.id.is_empty()),
            "The server returned an empty saved turn ID."
        );
        if !legacy {
            ensure!(
                page.data
                    .iter()
                    .all(|turn| seen_ids.insert(turn.id.clone())),
                "The server returned a repeated saved turn ID."
            );
        }
        let mut preceding_in_range = 0;
        for (index, row) in page.data.into_iter().enumerate() {
            let in_range = query.matches_start(row.started_at);
            if output.write(row)?.is_break() {
                let first = page.backwards_cursor.filter(|anchor| !anchor.is_empty());
                let (page_cursor, anchor) = if index == 0 {
                    (cursor, first)
                } else {
                    (first.or(cursor), None)
                };
                return Ok(TurnRead::Stopped {
                    page_cursor,
                    prefix: TurnPagePrefix {
                        raw: index,
                        in_range: preceding_in_range,
                    },
                    anchor,
                    revision,
                });
            }
            preceding_in_range += usize::from(in_range);
        }
        cursor = page.next_cursor;
        if cursor.is_none() {
            return Ok(TurnRead::Complete { revision });
        }
    }
}

async fn read_recovered_page<E: HeaderError>(
    server: &mut AppServerSession,
    id: ThreadId,
    cursor: Option<String>,
    direction: SortDirection,
    mode: ThreadHistoryMode,
    filter: &ThreadTurnErrorFilter,
) -> Result<(ThreadTurnsListPage<Vec<TurnHeader<E>>>, bool)> {
    let query = direction.into();
    let page = server
        .read_saved_turn_page::<TurnHeader<E>>(
            id,
            cursor.clone(),
            100,
            query,
            mode,
            TurnErrorProjection::Omit,
        )
        .await?;
    let Some(offset) = page
        .data
        .iter()
        .position(|row| filter.matches(&row.status, row.started_at, row.duration_ms))
    else {
        return Ok((page, true));
    };
    // Return the preceding headers first, then fetch just the eligible turn's diagnostic.
    let (limit, projection) = if offset == 0 {
        (1, TurnErrorProjection::Matching(filter))
    } else {
        (u32::try_from(offset)?, TurnErrorProjection::Omit)
    };
    let replay = server
        .read_saved_turn_page::<TurnHeader<E>>(id, cursor, limit, query, mode, projection)
        .await?;
    ensure!(
        !replay.data.is_empty()
            && replay.items_revision == page.items_revision
            && replay.backwards_cursor == page.backwards_cursor
            && (replay.data.len() == page.data.len() && replay.next_cursor == page.next_cursor
                || replay.data.len() < page.data.len() && replay.next_cursor.is_some())
            && replay.data.iter().zip(&page.data).all(|(a, b)| a.id == b.id
                && a.status == b.status
                && a.started_at == b.started_at
                && a.completed_at == b.completed_at
                && a.duration_ms == b.duration_ms),
        "Saved turns changed during pagination. Try again."
    );
    if offset == 0 {
        server.resume_saved_turn_batching();
    }
    Ok((replay, offset > 0))
}

fn excludes_probed_error<E>(
    page: &ThreadTurnsListPage<Vec<TurnHeader<E>>>,
    filter: &ThreadTurnErrorFilter,
) -> bool {
    matches!(page.data.as_slice(), [row] if !filter.matches(&row.status, row.started_at, row.duration_ms))
}

#[cfg(test)]
#[path = "session_turn_command_tests.rs"]
mod tests;
