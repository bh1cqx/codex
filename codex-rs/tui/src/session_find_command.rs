//! Search one saved conversation without opening it.

use std::borrow::Cow;
use std::collections::BTreeSet;
use std::collections::HashMap;
use std::collections::HashSet;
use std::collections::VecDeque;
use std::io;
use std::num::NonZeroUsize;
use std::ops::ControlFlow;

use crate::app_server_session::AppServerSession;
use crate::app_server_session::is_method_not_found;
use crate::named_session_lookup::SavedSessionTarget;
use crate::session_archive_commands::SessionArchiveCommandOptions;
use crate::session_list_command::compact_method_unavailable;
use crate::session_turn_command::check_legacy_search_ids;
use crate::session_turn_command::checked_link_owner;
use crate::session_turn_command::open_saved_turns;
use codex_app_server_client::TypedRequestError;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::Thread;
use codex_app_server_protocol::ThreadHistoryMode;
use codex_app_server_protocol::ThreadItem;
use codex_app_server_protocol::ThreadItemEntry;
use codex_app_server_protocol::ThreadItemsReadParams;
use codex_app_server_protocol::ThreadItemsReadResponse;
use codex_app_server_protocol::ThreadSearchOccurrence;
use codex_app_server_protocol::ThreadSearchOccurrencesCountResponse;
use codex_app_server_protocol::ThreadSearchOccurrencesParams;
use codex_app_server_protocol::ThreadSearchOccurrencesResponse;
use codex_app_server_protocol::ThreadSearchRole;
use codex_app_server_protocol::ThreadSearchTextRange;
use codex_app_server_protocol::Turn;
use codex_protocol::ThreadId;
use codex_thread_store::LiteralMatcher;
use color_eyre::eyre::Result;
use color_eyre::eyre::WrapErr;
use color_eyre::eyre::bail;
use color_eyre::eyre::ensure;
use serde::Deserialize;
use sha2::Digest;
use sha2::Sha256;

/// Restrict saved message matches to an author, a turn, or both.
#[derive(Clone, Copy, Default)]
pub struct SavedOccurrenceFilter<'a> {
    pub role: Option<ThreadSearchRole>,
    pub turn_id: Option<&'a str>,
    pub case_sensitive: bool,
    pub whole_word: bool,
}

impl SavedOccurrenceFilter<'_> {
    fn confirmed(self, applied: Option<&str>) -> Result<bool> {
        ensure!(
            applied.is_none() || self.turn_id == applied,
            "The server applied a different turn filter."
        );
        Ok(self.turn_id == applied)
    }

    fn options_confirmed(self, case: Option<bool>, word: Option<bool>) -> Result<bool> {
        let (case, word) = (case.unwrap_or_default(), word.unwrap_or_default());
        ensure!(
            (!case || self.case_sensitive) && (!word || self.whole_word),
            "The server applied different message search options."
        );
        Ok(case == self.case_sensitive && word == self.whole_word)
    }

    fn with_default_matching(self) -> Self {
        Self {
            case_sensitive: false,
            whole_word: false,
            ..self
        }
    }

    fn matches_turn(self, hit: &ThreadSearchOccurrence) -> bool {
        self.turn_id.is_none_or(|wanted| wanted == hit.turn_id)
    }
}

impl From<Option<ThreadSearchRole>> for SavedOccurrenceFilter<'_> {
    fn from(role: Option<ThreadSearchRole>) -> Self {
        Self {
            role,
            ..Self::default()
        }
    }
}

/// Visit visible message occurrences in the requested order. The limit counts matching authors.
pub async fn visit_saved_occurrences<'a>(
    target: impl Into<SavedSessionTarget<'a>>,
    search_term: &str,
    filter: impl Into<SavedOccurrenceFilter<'a>>,
    direction: SortDirection,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
    visit: impl FnMut(ThreadSearchOccurrence) -> io::Result<ControlFlow<()>>,
) -> Result<()> {
    let filter = filter.into();
    let (mut server, thread) = open_search(target.into(), search_term, filter, options).await?;
    ordered_pages(
        &mut server,
        &thread.id,
        search_term,
        filter,
        direction,
        limit.unwrap_or(usize::MAX),
        thread.history_mode,
        visit,
    )
    .await
    .map(|_| ())
}

/// Return distinct matching turns in search order with their verified web destination.
pub async fn find_saved_turn_targets<'a>(
    target: impl Into<SavedSessionTarget<'a>>,
    search_term: &str,
    filter: SavedOccurrenceFilter<'a>,
    direction: SortDirection,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
) -> Result<(ThreadId, Option<ThreadId>, Vec<String>)> {
    let mut selected = Vec::new();
    let (main, side) = visit_saved_search_turn_targets(
        target,
        search_term,
        filter,
        direction,
        limit,
        options,
        |_, _, id| {
            selected.push(id.to_owned());
            Ok(ControlFlow::Continue(()))
        },
    )
    .await?;
    Ok((main, side, selected))
}

/// Visit distinct turn links in match order. Legacy history is checked for repeated turn IDs first.
pub async fn visit_saved_search_turn_targets<'a>(
    target: impl Into<SavedSessionTarget<'a>>,
    search_term: &str,
    filter: SavedOccurrenceFilter<'a>,
    direction: SortDirection,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
    mut visit: impl FnMut(ThreadId, Option<ThreadId>, &str) -> io::Result<ControlFlow<()>>,
) -> Result<(ThreadId, Option<ThreadId>)> {
    let (mut server, thread) = open_search(target.into(), search_term, filter, options).await?;
    let (main, side) = checked_link_owner(&mut server, &thread).await?;
    let mut deferred = Vec::new();
    visit_matching_turn_ids(
        &mut server,
        &thread,
        search_term,
        filter,
        direction,
        limit,
        |id| {
            if thread.history_mode == ThreadHistoryMode::Paginated {
                visit(main, side, id)
            } else {
                deferred.push(id.to_owned());
                Ok(ControlFlow::Continue(()))
            }
        },
    )
    .await?;
    if !deferred.is_empty() {
        check_legacy_search_ids(&mut server, &thread, &deferred).await?;
        for id in deferred {
            if visit(main, side, &id)?.is_break() {
                break;
            }
        }
    }
    Ok((main, side))
}

async fn visit_matching_turn_ids(
    server: &mut AppServerSession,
    thread: &Thread,
    search_term: &str,
    filter: SavedOccurrenceFilter<'_>,
    direction: SortDirection,
    limit: Option<usize>,
    mut visit: impl FnMut(&str) -> io::Result<ControlFlow<()>>,
) -> Result<()> {
    let mut maximum = limit.unwrap_or(usize::MAX);
    if filter.turn_id.is_some() {
        maximum = maximum.min(1);
    }
    if maximum == 0 {
        return Ok(());
    }
    let mut seen = HashSet::new();
    let mut prefix = Sha256::new();
    let result = stream_pages(
        server,
        &thread.id,
        search_term,
        filter,
        direction,
        SearchLimit::DistinctTurns(maximum),
        thread.history_mode,
        |hit| {
            if seen.contains(&hit.turn_id) {
                return Ok(ControlFlow::Continue(()));
            }
            if direction == SortDirection::Desc {
                serde_json::to_writer(&mut prefix, &hit.turn_id)?;
            }
            let result = visit(&hit.turn_id)?;
            seen.insert(hit.turn_id);
            Ok(if seen.len() >= maximum {
                ControlFlow::Break(())
            } else {
                result
            })
        },
    )
    .await;
    match result {
        Err(ref error)
            if direction == SortDirection::Desc && reverse_unavailable(error, filter) => {}
        result => return result.map(|_| ()),
    }
    // Keep the most recent distinct IDs while an older peer searches forwards.
    let mut tail = BTreeSet::new();
    let mut last_seen = HashMap::new();
    let mut sequence = 0usize;
    stream_pages(
        server,
        &thread.id,
        search_term,
        filter,
        SortDirection::Asc,
        usize::MAX,
        thread.history_mode,
        |hit| {
            if let Some(previous) = last_seen.insert(hit.turn_id.clone(), sequence) {
                tail.remove(&(previous, hit.turn_id.clone()));
            }
            tail.insert((sequence, hit.turn_id));
            sequence += 1;
            if tail.len() > maximum
                && let Some((_, expired)) = tail.pop_first()
            {
                last_seen.remove(&expired);
            }
            Ok(ControlFlow::Continue(()))
        },
    )
    .await?;
    // A peer may lose reverse paging after it has already sent some links.
    let mut replay = Sha256::new();
    for (_, id) in tail.iter().rev().take(seen.len()) {
        serde_json::to_writer(&mut replay, id)?;
    }
    ensure!(
        tail.len() >= seen.len() && prefix.finalize() == replay.finalize(),
        "The saved search results changed while reading them. Search again."
    );
    for (_, id) in tail.into_iter().rev().skip(seen.len()) {
        if visit(&id)?.is_break() {
            break;
        }
    }
    Ok(())
}

/// Count visible message occurrences without requesting their excerpts on supporting servers.
pub async fn count_saved_occurrences<'a>(
    target: impl Into<SavedSessionTarget<'a>>,
    search_term: &str,
    filter: impl Into<SavedOccurrenceFilter<'a>>,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
) -> Result<usize> {
    let filter = filter.into();
    let (mut server, thread) = open_search(target.into(), search_term, filter, options).await?;
    count_pages(
        &mut server,
        &thread.id,
        search_term,
        filter,
        limit.unwrap_or(usize::MAX),
        thread.history_mode,
    )
    .await
}

/// Export the turn containing the one-based occurrence in the same order as the search listing.
pub async fn export_saved_occurrence<'a>(
    target: impl Into<SavedSessionTarget<'a>>,
    search_term: &str,
    filter: impl Into<SavedOccurrenceFilter<'a>>,
    direction: SortDirection,
    ordinal: NonZeroUsize,
    options: SessionArchiveCommandOptions,
) -> Result<String> {
    let filter = filter.into();
    let (mut server, thread) = open_search(target.into(), search_term, filter, options).await?;
    crate::session_export_command::export_occurrence(
        &mut server,
        &thread,
        search_term,
        filter,
        direction,
        ordinal,
    )
    .await
}

async fn open_search(
    target: SavedSessionTarget<'_>,
    search_term: &str,
    filter: SavedOccurrenceFilter<'_>,
    options: SessionArchiveCommandOptions,
) -> Result<(AppServerSession, Thread)> {
    ensure!(
        !search_term.trim().is_empty(),
        "Provide text to search in the saved conversation."
    );
    ensure!(
        filter.turn_id.is_none_or(|id| !id.trim().is_empty()),
        "Provide a non-empty turn ID."
    );
    open_saved_turns(target, options).await
}

pub(super) async fn nth_occurrence(
    server: &mut AppServerSession,
    thread: &Thread,
    search_term: &str,
    filter: SavedOccurrenceFilter<'_>,
    direction: SortDirection,
    ordinal: NonZeroUsize,
) -> Result<ThreadSearchOccurrence> {
    // The ordinary first page already contains a nearby match.
    if ordinal.get() > OCCURRENCE_PAGE_LIMIT as usize {
        let skip = ordinal.get() - 1;
        if let Some((skipped, cursor)) =
            compact_pages(server, &thread.id, search_term, filter, direction, skip).await?
        {
            let Some(cursor) = cursor else {
                bail!("Search match {ordinal} is out of range (found {skipped}).");
            };
            let page = occurrence_page(
                server,
                &thread.id,
                search_term,
                filter,
                direction,
                Some(cursor.clone()),
                1,
            )
            .await;
            match page {
                Ok(mut page) => {
                    let confirmed_turn = filter.confirmed(page.applied_turn_id.as_deref())?;
                    let confirmed_options = filter
                        .options_confirmed(page.applied_case_sensitive, page.applied_whole_word)?;
                    let mut seen = HashSet::from([cursor]);
                    validate_page(page.data.len(), 1, page.next_cursor.as_deref(), &mut seen)?;
                    if confirmed_turn && confirmed_options {
                        let hit = page.data.pop().ok_or_else(|| {
                            color_eyre::eyre::eyre!(
                                "The saved search match changed during export. Search again."
                            )
                        })?;
                        validate_occurrence(&hit)?;
                        ensure!(
                            filter.matches_turn(&hit),
                            "The server returned a message from a different turn."
                        );
                        if filter.role.is_none() || hit.role == filter.role {
                            return Ok(hit);
                        }
                    }
                    // Replay if the peer did not confirm the scope of the selected match.
                }
                Err(error) if search_unavailable(&error, filter) => {}
                Err(error) => {
                    return Err(error).wrap_err("Could not read the selected message match.");
                }
            }
        }
    }
    let mut count = 0;
    let mut selected = None;
    ordered_pages(
        server,
        &thread.id,
        search_term,
        filter,
        direction,
        ordinal.get(),
        thread.history_mode,
        |hit| {
            count += 1;
            if count == ordinal.get() {
                selected = Some(hit);
            }
            Ok(ControlFlow::Continue(()))
        },
    )
    .await?;
    selected.ok_or_else(|| {
        color_eyre::eyre::eyre!("Search match {ordinal} is out of range (found {count}).")
    })
}

async fn ordered_pages(
    server: &mut AppServerSession,
    thread_id: &str,
    search_term: &str,
    filter: SavedOccurrenceFilter<'_>,
    direction: SortDirection,
    maximum: usize,
    mode: ThreadHistoryMode,
    mut visit: impl FnMut(ThreadSearchOccurrence) -> io::Result<ControlFlow<()>>,
) -> Result<usize> {
    if direction == SortDirection::Asc {
        return stream_pages(
            server,
            thread_id,
            search_term,
            filter,
            direction,
            maximum,
            mode,
            visit,
        )
        .await;
    }

    let mut reported = 0;
    let mut prefix = Sha256::new();
    let result = stream_pages(
        server,
        thread_id,
        search_term,
        filter,
        direction,
        maximum,
        mode,
        |hit| {
            serde_json::to_writer(&mut prefix, &hit)?;
            reported += 1;
            visit(hit)
        },
    )
    .await;
    match result {
        Err(ref error) if reverse_unavailable(error, filter) => {}
        result => return result,
    }

    // Older servers list oldest first. Keep only the requested tail until the scan is complete.
    let mut tail = VecDeque::new();
    stream_pages(
        server,
        thread_id,
        search_term,
        filter,
        SortDirection::Asc,
        usize::MAX,
        mode,
        |hit| {
            if tail.len() == maximum {
                tail.pop_front();
            }
            tail.push_back(hit);
            Ok(ControlFlow::Continue(()))
        },
    )
    .await?;

    // A server can lose reverse paging between requests. Verify any rows already written.
    let mut replay = Sha256::new();
    for hit in tail.iter().rev().take(reported) {
        serde_json::to_writer(&mut replay, hit)?;
    }
    ensure!(
        tail.len() >= reported && replay.finalize() == prefix.finalize(),
        "The saved search results changed while reading them. Search again."
    );
    for hit in tail.into_iter().rev().skip(reported) {
        reported += 1;
        if visit(hit)?.is_break() {
            break;
        }
    }
    Ok(reported)
}

fn reverse_unavailable(error: &color_eyre::Report, filter: SavedOccurrenceFilter<'_>) -> bool {
    matches!(
        error.downcast_ref::<TypedRequestError>(),
        Some(error @ TypedRequestError::Server { method, .. })
            if method == "thread/searchOccurrences/reverse"
                && (is_method_not_found(error) || (filter.role.is_some() && rejects_field(error, "role")))
    )
}

const OCCURRENCE_PAGE_LIMIT: u32 = 100;
const OCCURRENCE_CONTINUATION_LIMIT: u32 = 250;

async fn occurrence_page(
    server: &mut AppServerSession,
    thread_id: &str,
    search_term: &str,
    filter: SavedOccurrenceFilter<'_>,
    direction: SortDirection,
    cursor: Option<String>,
    limit: u32,
) -> std::result::Result<ThreadSearchOccurrencesResponse, TypedRequestError> {
    let params = ThreadSearchOccurrencesParams {
        thread_id: thread_id.to_owned(),
        search_term: search_term.to_owned(),
        role: filter.role,
        turn_id: filter.turn_id.map(str::to_owned),
        case_sensitive: filter.case_sensitive.then_some(true),
        whole_word: filter.whole_word.then_some(true),
        cursor,
        limit: Some(limit),
    };
    let request_id = server.next_request_id();
    let request = match direction {
        SortDirection::Asc => ClientRequest::ThreadSearchOccurrences { request_id, params },
        SortDirection::Desc => ClientRequest::ThreadSearchOccurrencesReverse { request_id, params },
    };
    server.request_handle().request_typed(request).await
}

enum SearchLimit {
    Occurrences(usize),
    DistinctTurns(usize),
}

impl From<usize> for SearchLimit {
    fn from(limit: usize) -> Self {
        Self::Occurrences(limit)
    }
}

async fn stream_pages(
    server: &mut AppServerSession,
    thread_id: &str,
    search_term: &str,
    filter: SavedOccurrenceFilter<'_>,
    direction: SortDirection,
    limit: impl Into<SearchLimit>,
    mode: ThreadHistoryMode,
    mut visit: impl FnMut(ThreadSearchOccurrence) -> io::Result<ControlFlow<()>>,
) -> Result<usize> {
    let (maximum, first_page_limit) = match limit.into() {
        SearchLimit::Occurrences(n) => (n, n),
        SearchLimit::DistinctTurns(n) => (usize::MAX, n),
    };
    let mut remaining = maximum;
    let mut request_filter = filter;
    let mut requested_options_confirmed = None;
    let mut rematch = None;
    let mut checked_turn = None;
    let mut filter_locally = false;
    let mut defer_images = true;
    let mut cursor = None;
    let mut seen = HashSet::new();
    while remaining > 0 {
        let limit = if filter_locally {
            OCCURRENCE_PAGE_LIMIT
        } else if cursor.is_none() {
            first_page_limit.min(OCCURRENCE_PAGE_LIMIT as usize) as u32
        } else {
            remaining.min(OCCURRENCE_CONTINUATION_LIMIT as usize) as u32
        };
        let response = occurrence_page(
            server,
            thread_id,
            search_term,
            request_filter,
            direction,
            cursor.clone(),
            limit,
        )
        .await;
        let mut page = match response {
            Err(error)
                if cursor.is_none()
                    && request_filter.role.is_some()
                    && rejects_field(&error, "role") =>
            {
                request_filter.role = None;
                filter_locally = true;
                continue;
            }
            Err(error)
                if cursor.is_none()
                    && request_filter.turn_id.is_some()
                    && rejects_field(&error, "turnId") =>
            {
                request_filter.turn_id = None;
                filter_locally = true;
                continue;
            }
            Err(error) if cursor.is_none() && rejects_match_options(&error, request_filter) => {
                request_filter = request_filter.with_default_matching();
                filter_locally = true;
                continue;
            }
            Err(error) if direction == SortDirection::Asc && is_method_not_found(&error) => {
                bail!(
                    "The selected server does not support message search for this saved conversation (thread/searchOccurrences)."
                );
            }
            result => result.wrap_err("Could not search the saved conversation.")?,
        };
        validate_page(
            page.data.len(),
            limit,
            page.next_cursor.as_deref(),
            &mut seen,
        )?;
        for hit in &page.data {
            validate_occurrence(hit)?;
        }
        let confirmed = request_filter.confirmed(page.applied_turn_id.as_deref())?
            && request_filter.turn_id == filter.turn_id;
        if filter.turn_id.is_some() {
            ensure!(
                checked_turn.is_none_or(|previous| previous == confirmed),
                "Turn filtering changed during pagination. Search again."
            );
            checked_turn = Some(confirmed);
            if confirmed {
                ensure!(
                    page.data.iter().all(|hit| filter.matches_turn(hit)),
                    "The server returned a message from a different turn."
                );
            } else {
                // Older peers can ignore turnId. Their cursors advance over the whole conversation.
                filter_locally = true;
                page.data.retain(|hit| filter.matches_turn(hit));
            }
        }
        let confirmed = request_filter
            .options_confirmed(page.applied_case_sensitive, page.applied_whole_word)?
            && filter.case_sensitive == request_filter.case_sensitive
            && filter.whole_word == request_filter.whole_word;
        ensure!(
            requested_options_confirmed.is_none_or(|prior| prior == confirmed),
            "Message search options changed during pagination. Search again."
        );
        requested_options_confirmed = Some(confirmed);
        if !confirmed {
            filter_locally = true;
            let local = rematch.get_or_insert_with(|| MessageRematch::new(search_term, filter));
            let mut matches = Vec::new();
            let mut page_turn = None;
            for hit in page.data {
                local
                    .append(
                        server,
                        thread_id,
                        mode,
                        &hit,
                        filter,
                        direction,
                        &mut page_turn,
                        remaining - matches.len(),
                        &mut matches,
                    )
                    .await?;
                if matches.len() == remaining {
                    break;
                }
            }
            page.data = matches;
        }
        if let Some(role) = filter.role {
            if page.data.iter().any(|hit| hit.role != Some(role)) {
                // Keep requesting full pages when an older server filters only on the client.
                filter_locally = true;
            }
            if page.data.iter().any(|hit| hit.role.is_none()) {
                ensure!(
                    mode == ThreadHistoryMode::Paginated,
                    "The server did not identify the author of a legacy message match."
                );
                resolve_missing_authors(server, thread_id, &mut page.data, &mut defer_images)
                    .await?;
            }
        }
        for hit in page.data {
            if filter.role.is_some() && hit.role != filter.role {
                continue;
            }
            remaining -= 1;
            if visit(hit)?.is_break() || remaining == 0 {
                return Ok(maximum - remaining);
            }
        }
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    Ok(maximum - remaining)
}

// Older peers can confirm the turn while ignoring the new matching options. Their
// nonoverlapping broad hits identify messages, but not every stricter match offset.
struct MessageRematch {
    matcher: LiteralMatcher,
    last_message: Option<(String, String, String)>,
    item_reads: bool,
    defer_images: bool,
}

impl MessageRematch {
    fn new(term: &str, filter: SavedOccurrenceFilter<'_>) -> Self {
        Self {
            matcher: LiteralMatcher::with_options(term, filter.case_sensitive, filter.whole_word),
            last_message: None,
            item_reads: true,
            defer_images: true,
        }
    }

    async fn append(
        &mut self,
        server: &mut AppServerSession,
        thread_id: &str,
        mode: ThreadHistoryMode,
        hit: &ThreadSearchOccurrence,
        filter: SavedOccurrenceFilter<'_>,
        direction: SortDirection,
        page_turn: &mut Option<(String, Turn)>,
        remaining: usize,
        output: &mut Vec<ThreadSearchOccurrence>,
    ) -> Result<()> {
        if self
            .last_message
            .as_ref()
            .is_some_and(|(turn, cursor, item)| {
                turn == &hit.turn_id && cursor == &hit.turn_cursor && item == &hit.item_id
            })
        {
            return Ok(());
        }
        self.last_message = Some((
            hit.turn_id.clone(),
            hit.turn_cursor.clone(),
            hit.item_id.clone(),
        ));
        let item = self
            .read_message(server, thread_id, mode, hit, page_turn)
            .await?;
        let (role, text) =
            codex_thread_store::message_search_text(&item.payload).ok_or_else(|| {
                color_eyre::eyre::eyre!("The saved search message changed. Search again.")
            })?;
        ensure!(
            hit.role.is_none_or(|expected| expected == role)
                && codex_thread_store::search_excerpt_matches(
                    &text,
                    &hit.snippet,
                    snippet_match_bytes(hit).ok_or_else(|| color_eyre::eyre::eyre!(
                        "Invalid saved message match range."
                    ))?
                ),
            "The saved search message changed. Search again."
        );
        if filter.role.is_some_and(|wanted| wanted != role) {
            return Ok(());
        }
        let direction = match direction {
            SortDirection::Asc => codex_thread_store::SortDirection::Asc,
            SortDirection::Desc => codex_thread_store::SortDirection::Desc,
        };
        output.extend(
            self.matcher
                .message_occurrences(
                    &hit.turn_id,
                    &hit.item_id,
                    role,
                    &text,
                    &hit.turn_cursor,
                    direction,
                    remaining,
                )
                .into_iter()
                .map(|row| ThreadSearchOccurrence {
                    turn_id: row.turn_id,
                    item_id: row.item_id,
                    role: row.role,
                    snippet: row.snippet,
                    turn_cursor: row.turn_cursor,
                    snippet_match_range: ThreadSearchTextRange {
                        start: row.snippet_match_range.start,
                        end: row.snippet_match_range.end,
                    },
                }),
        );
        Ok(())
    }

    async fn read_message<'page>(
        &mut self,
        server: &mut AppServerSession,
        thread_id: &str,
        mode: ThreadHistoryMode,
        hit: &ThreadSearchOccurrence,
        page_turn: &'page mut Option<(String, Turn)>,
    ) -> Result<Cow<'page, ThreadItem>> {
        if self.item_reads && mode == ThreadHistoryMode::Paginated {
            loop {
                let result = server.request_handle().request_typed::<ThreadItemsReadResponse<Vec<ThreadItemEntry<serde_json::Value>>>>(
                    ClientRequest::ThreadItemsRead {
                        request_id: server.next_request_id(),
                        params: ThreadItemsReadParams {
                            thread_id:thread_id.to_owned(),turn_id:hit.turn_id.clone(),item_ids:vec![hit.item_id.clone()],
                            defer_images:self.defer_images,defer_output:None,
                        },
                    }).await;
                match result {
                    Ok(page) => {
                        let [entry] = <[_; 1]>::try_from(page.data).map_err(|_| {
                            color_eyre::eyre::eyre!("The server did not return one saved message.")
                        })?;
                        ensure!(
                            entry.turn_id == hit.turn_id && !entry.output_deferred,
                            "The server returned unrelated or incomplete message contents."
                        );
                        let mut value = entry.item;
                        crate::project_saved_export_media(&hit.turn_id, &mut value)
                            .map_err(|error| color_eyre::eyre::eyre!(error))?;
                        let item: ThreadItem = serde_json::from_value(value)?;
                        ensure!(
                            item.id() == hit.item_id,
                            "The server returned another saved message."
                        );
                        return Ok(Cow::Owned(item));
                    }
                    Err(error) if self.defer_images && rejects_field(&error, "deferImages") => {
                        self.defer_images = false
                    }
                    Err(error) if compact_method_unavailable(&error) => {
                        self.item_reads = false;
                        break;
                    }
                    Err(error) => return Err(error).wrap_err("Could not read the saved message."),
                }
            }
        }
        // The inclusive cursor distinguishes legacy attempts with the same turn ID.
        if page_turn
            .as_ref()
            .is_none_or(|(cursor, turn)| *cursor != hit.turn_cursor || turn.id != hit.turn_id)
        {
            let id = ThreadId::from_string(thread_id).wrap_err("Invalid saved session ID.")?;
            let page = crate::session_export_command::full_turn_page(
                server,
                id,
                Some(&hit.turn_cursor),
                SortDirection::Asc,
                1,
                false,
                &mut self.defer_images,
            )
            .await?;
            let [turn] = <[_; 1]>::try_from(page.data).map_err(|_| {
                color_eyre::eyre::eyre!("The saved search turn changed. Search again.")
            })?;
            ensure!(
                turn.id == hit.turn_id
                    && page.backwards_cursor.as_deref() == Some(&hit.turn_cursor),
                "The saved search turn changed. Search again."
            );
            *page_turn = Some((hit.turn_cursor.clone(), turn));
        }
        let (_, turn) = page_turn.as_ref().expect("loaded the matching turn");
        let mut items = turn.items.iter().filter(|item| item.id() == hit.item_id);
        let item = items.next().ok_or_else(|| {
            color_eyre::eyre::eyre!("The saved search message changed. Search again.")
        })?;
        ensure!(
            items.next().is_none(),
            "The server repeated a saved message ID."
        );
        Ok(Cow::Borrowed(item))
    }
}

async fn count_pages(
    server: &mut AppServerSession,
    thread_id: &str,
    search_term: &str,
    filter: SavedOccurrenceFilter<'_>,
    maximum: usize,
    mode: ThreadHistoryMode,
) -> Result<usize> {
    if let Some((count, _)) = compact_pages(
        server,
        thread_id,
        search_term,
        filter,
        SortDirection::Asc,
        maximum,
    )
    .await?
    {
        return Ok(count);
    }
    stream_pages(
        server,
        thread_id,
        search_term,
        filter,
        SortDirection::Asc,
        maximum,
        mode,
        |_| Ok(ControlFlow::Continue(())),
    )
    .await
}

async fn compact_pages(
    server: &mut AppServerSession,
    thread_id: &str,
    search_term: &str,
    filter: SavedOccurrenceFilter<'_>,
    direction: SortDirection,
    maximum: usize,
) -> Result<Option<(usize, Option<String>)>> {
    let mut count = 0;
    let mut cursor = None;
    let mut seen = HashSet::new();
    let page_limit = if crate::session_export_command::same_history_build(server) {
        ThreadSearchOccurrencesParams::MAX_COUNT_LIMIT as usize
    } else {
        250
    };
    while count < maximum {
        let limit = (maximum - count).min(page_limit) as u32;
        let params = ThreadSearchOccurrencesParams {
            thread_id: thread_id.to_owned(),
            search_term: search_term.to_owned(),
            role: filter.role,
            turn_id: filter.turn_id.map(str::to_owned),
            case_sensitive: filter.case_sensitive.then_some(true),
            whole_word: filter.whole_word.then_some(true),
            cursor,
            limit: Some(limit),
        };
        let request_id = server.next_request_id();
        let request = match direction {
            SortDirection::Asc => {
                ClientRequest::ThreadSearchOccurrencesCount { request_id, params }
            }
            SortDirection::Desc => {
                ClientRequest::ThreadSearchOccurrencesReverseCount { request_id, params }
            }
        };
        let page = match server
            .request_handle()
            .request_typed::<ThreadSearchOccurrencesCountResponse>(request)
            .await
        {
            Err(error) if search_unavailable(&error, filter) => return Ok(None),
            result => {
                result.wrap_err("Could not count message matches in the saved conversation.")?
            }
        };
        let confirmed_turn = filter.confirmed(page.applied_turn_id.as_deref())?;
        let confirmed_options =
            filter.options_confirmed(page.applied_case_sensitive, page.applied_whole_word)?;
        if !confirmed_turn || !confirmed_options {
            // Without confirmation, recompute the total from visible messages.
            return Ok(None);
        }
        validate_page(
            page.count as usize,
            limit,
            page.next_cursor.as_deref(),
            &mut seen,
        )?;
        count += page.count as usize;
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    Ok(Some((count, cursor)))
}

fn rejects_match_options(error: &TypedRequestError, filter: SavedOccurrenceFilter<'_>) -> bool {
    (filter.case_sensitive && rejects_field(error, "caseSensitive"))
        || (filter.whole_word && rejects_field(error, "wholeWord"))
}

fn search_unavailable(error: &TypedRequestError, filter: SavedOccurrenceFilter<'_>) -> bool {
    is_method_not_found(error)
        || (filter.role.is_some() && rejects_field(error, "role"))
        || (filter.turn_id.is_some() && rejects_field(error, "turnId"))
        || rejects_match_options(error, filter)
}

fn validate_occurrence(hit: &ThreadSearchOccurrence) -> Result<()> {
    ensure!(
        !hit.turn_id.is_empty()
            && !hit.item_id.is_empty()
            && !hit.turn_cursor.is_empty()
            && snippet_match_bytes(hit).is_some(),
        "The server returned an invalid message search occurrence."
    );
    Ok(())
}

fn validate_page(
    matches: usize,
    limit: u32,
    next_cursor: Option<&str>,
    seen: &mut HashSet<String>,
) -> Result<()> {
    ensure!(
        matches <= limit as usize,
        "The server returned more message matches than requested."
    );
    if let Some(next) = next_cursor {
        ensure!(
            matches > 0 && !next.is_empty() && seen.insert(next.to_owned()),
            "The server returned an invalid or repeated message search cursor."
        );
    }
    Ok(())
}

fn rejects_field(error: &TypedRequestError, field: &str) -> bool {
    let TypedRequestError::Server { source, .. } = error else {
        return false;
    };
    let reason = source
        .message
        .split(", expected")
        .next()
        .unwrap_or_default();
    matches!(source.code, -32600 | -32602) && reason.contains(&format!("unknown field `{field}`"))
}

/// Return the original UTF-8 byte range for the reported UTF-16 match offsets.
pub fn snippet_match_bytes(hit: &ThreadSearchOccurrence) -> Option<std::ops::Range<usize>> {
    let start = hit.snippet_match_range.start as usize;
    let end = hit.snippet_match_range.end as usize;
    if start >= end {
        return None;
    }
    let mut offset = 0;
    let mut byte_start = None;
    for (byte, ch) in hit.snippet.char_indices() {
        if offset == start {
            byte_start = Some(byte);
        }
        offset += ch.len_utf16();
        if offset == end {
            return Some(byte_start?..byte + ch.len_utf8());
        }
        if offset > end {
            break;
        }
    }
    None
}

async fn resolve_missing_authors(
    server: &mut AppServerSession,
    thread_id: &str,
    hits: &mut [ThreadSearchOccurrence],
    defer_images: &mut bool,
) -> Result<()> {
    #[derive(Deserialize)]
    struct ItemKind {
        id: String,
        #[serde(rename = "type")]
        kind: String,
    }

    let mut groups = HashMap::<String, HashMap<String, Option<ThreadSearchRole>>>::new();
    for hit in hits.iter().filter(|hit| hit.role.is_none()) {
        groups
            .entry(hit.turn_id.clone())
            .or_default()
            .insert(hit.item_id.clone(), None);
    }
    for (turn_id, items) in &mut groups {
        let response = loop {
            let result = server
                .request_handle()
                .request_typed::<ThreadItemsReadResponse<Vec<ThreadItemEntry<ItemKind>>>>(
                    ClientRequest::ThreadItemsRead {
                        request_id: server.next_request_id(),
                        params: ThreadItemsReadParams {
                            thread_id: thread_id.to_owned(),
                            turn_id: turn_id.clone(),
                            item_ids: items.keys().cloned().collect(),
                            defer_images: *defer_images,
                            defer_output: None,
                        },
                    },
                )
                .await;
            match result {
                Err(error) if *defer_images && rejects_field(&error, "deferImages") => {
                    *defer_images = false
                }
                result => {
                    break result
                        .wrap_err("Could not identify the author of a saved message match.")?;
                }
            }
        };
        for entry in response.data {
            ensure!(
                entry.turn_id == *turn_id,
                "The server returned a message from a different turn."
            );
            let Some(author) = items.get_mut(&entry.item.id) else {
                bail!("The server returned an unexpected message while checking its author.");
            };
            ensure!(
                author.is_none(),
                "The server repeated a message while checking its author."
            );
            *author = Some(match entry.item.kind.as_str() {
                "userMessage" => ThreadSearchRole::User,
                "agentMessage" => ThreadSearchRole::Assistant,
                _ => {
                    bail!("The matching item is no longer a user or assistant message.");
                }
            });
        }
        ensure!(
            items.values().all(Option::is_some),
            "The server did not return every matching message author."
        );
    }
    for hit in hits.iter_mut().filter(|hit| hit.role.is_none()) {
        hit.role = groups[&hit.turn_id][&hit.item_id];
    }
    Ok(())
}

#[cfg(test)]
#[path = "session_find_command_tests.rs"]
mod tests;
