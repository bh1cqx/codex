//! Search one saved conversation without opening it.

use std::collections::HashMap;
use std::collections::HashSet;
use std::collections::VecDeque;
use std::io;
use std::num::NonZeroUsize;
use std::ops::ControlFlow;

use crate::app_server_session::AppServerSession;
use crate::app_server_session::is_method_not_found;
use crate::named_session_lookup::read_saved_session;
use crate::session_archive_commands::SessionArchiveCommandOptions;
use crate::session_archive_commands::SessionCommand;
use crate::session_archive_commands::start_app_server_for_session_command;
use codex_app_server_client::TypedRequestError;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::Thread;
use codex_app_server_protocol::ThreadHistoryMode;
use codex_app_server_protocol::ThreadItemEntry;
use codex_app_server_protocol::ThreadItemsReadParams;
use codex_app_server_protocol::ThreadItemsReadResponse;
use codex_app_server_protocol::ThreadSearchOccurrence;
use codex_app_server_protocol::ThreadSearchOccurrencesCountResponse;
use codex_app_server_protocol::ThreadSearchOccurrencesParams;
use codex_app_server_protocol::ThreadSearchOccurrencesResponse;
use codex_app_server_protocol::ThreadSearchRole;
use codex_utils_home_dir::find_codex_home;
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
}

impl SavedOccurrenceFilter<'_> {
    fn confirmed(self, applied: Option<&str>) -> Result<bool> {
        ensure!(
            applied.is_none() || self.turn_id == applied,
            "The server applied a different turn filter."
        );
        Ok(self.turn_id == applied)
    }

    fn matches_turn(self, hit: &ThreadSearchOccurrence) -> bool {
        self.turn_id.is_none_or(|wanted| wanted == hit.turn_id)
    }
}

impl From<Option<ThreadSearchRole>> for SavedOccurrenceFilter<'_> {
    fn from(role: Option<ThreadSearchRole>) -> Self {
        Self {
            role,
            turn_id: None,
        }
    }
}

/// Visit visible message occurrences in the requested order. The limit counts matching authors.
pub async fn visit_saved_occurrences<'a>(
    target: &str,
    search_term: &str,
    filter: impl Into<SavedOccurrenceFilter<'a>>,
    direction: SortDirection,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
    visit: impl FnMut(ThreadSearchOccurrence) -> io::Result<ControlFlow<()>>,
) -> Result<()> {
    let filter = filter.into();
    let (mut server, thread) = open_search(target, search_term, filter, options).await?;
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

/// Count visible message occurrences without requesting their excerpts on supporting servers.
pub async fn count_saved_occurrences<'a>(
    target: &str,
    search_term: &str,
    filter: impl Into<SavedOccurrenceFilter<'a>>,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
) -> Result<usize> {
    let filter = filter.into();
    let (mut server, thread) = open_search(target, search_term, filter, options).await?;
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
    target: &str,
    search_term: &str,
    filter: impl Into<SavedOccurrenceFilter<'a>>,
    direction: SortDirection,
    ordinal: NonZeroUsize,
    options: SessionArchiveCommandOptions,
) -> Result<String> {
    let filter = filter.into();
    let (mut server, thread) = open_search(target, search_term, filter, options).await?;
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
    target: &str,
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
    let home = find_codex_home().wrap_err("failed to find Codex home")?;
    let mut server =
        start_app_server_for_session_command(options, home.to_path_buf(), SessionCommand::List)
            .await?;
    let thread = read_saved_session(&mut server, home.as_path(), target).await?;
    Ok((server, thread))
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
                    let confirmed = filter.confirmed(page.applied_turn_id.as_deref())?;
                    let mut seen = HashSet::from([cursor]);
                    validate_page(page.data.len(), 1, page.next_cursor.as_deref(), &mut seen)?;
                    if confirmed {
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
        Err(ref error)
            if matches!(
                error.downcast_ref::<TypedRequestError>(),
                Some(error @ TypedRequestError::Server { method, .. })
                    if method == "thread/searchOccurrences/reverse"
                        && (is_method_not_found(error) || (filter.role.is_some() && rejects_field(error, "role")))
            ) => {}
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

const OCCURRENCE_PAGE_LIMIT: u32 = 100;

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
        case_sensitive: None,
        whole_word: None,
        search_term: search_term.to_owned(),
        role: filter.role,
        turn_id: filter.turn_id.map(str::to_owned),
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

async fn stream_pages(
    server: &mut AppServerSession,
    thread_id: &str,
    search_term: &str,
    filter: SavedOccurrenceFilter<'_>,
    direction: SortDirection,
    maximum: usize,
    mode: ThreadHistoryMode,
    mut visit: impl FnMut(ThreadSearchOccurrence) -> io::Result<ControlFlow<()>>,
) -> Result<usize> {
    let mut remaining = maximum;
    let mut request_filter = filter;
    let mut checked_turn = None;
    let mut filter_locally = false;
    let mut defer_images = true;
    let mut cursor = None;
    let mut seen = HashSet::new();
    while remaining > 0 {
        let limit = if filter_locally {
            OCCURRENCE_PAGE_LIMIT
        } else {
            remaining.min(OCCURRENCE_PAGE_LIMIT as usize) as u32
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
    while count < maximum {
        let limit = (maximum - count).min(250) as u32;
        let params = ThreadSearchOccurrencesParams {
            thread_id: thread_id.to_owned(),
            case_sensitive: None,
            whole_word: None,
            search_term: search_term.to_owned(),
            role: filter.role,
            turn_id: filter.turn_id.map(str::to_owned),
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
        if !filter.confirmed(page.applied_turn_id.as_deref())? {
            // A count without a turn receipt can include other turns. Restart with identifiable rows.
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

fn search_unavailable(error: &TypedRequestError, filter: SavedOccurrenceFilter<'_>) -> bool {
    is_method_not_found(error)
        || (filter.role.is_some() && rejects_field(error, "role"))
        || (filter.turn_id.is_some() && rejects_field(error, "turnId"))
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
