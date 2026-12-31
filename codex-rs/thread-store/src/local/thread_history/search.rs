mod user_links;

pub use user_links::UserSearchEdit;
use user_links::user_link_labels;
pub use user_links::user_search_edits;

use std::borrow::Cow;
use std::collections::HashMap;
use std::collections::VecDeque;
use std::ops::Range;

use caseless::Caseless;
use codex_app_server_protocol::ThreadItemPayload;
use codex_app_server_protocol::ThreadSearchRole;
use codex_app_server_protocol::Turn;
use codex_app_server_protocol::TurnStatus;
use codex_app_server_protocol::UserInput;
use codex_protocol::ThreadId;
use codex_protocol::models::MessagePhase;
use codex_protocol::protocol::strip_user_message_prefix;
use futures::TryStreamExt;
use pulldown_cmark::Event;
use pulldown_cmark::Parser;
use pulldown_cmark::TagEnd;
use serde::Deserialize;
use serde::Serialize;
use sqlx::Row;

use super::super::LocalThreadStore;
use super::read::CursorScope;
use super::read::serialize_cursor;
use super::read::validate_thread_for_paginated_reads;
use super::sqlite_integer;
use super::thread_history_error;
use super::turn_lookup::find_visible_turn;
use crate::SearchTextRange;
use crate::SearchThreadOccurrencesParams;
use crate::SortDirection;
use crate::StoredThreadOccurrence;
use crate::ThreadOccurrenceCountPage;
use crate::ThreadOccurrenceSearchPage;
use crate::ThreadStoreError;
use crate::ThreadStoreResult;

const SNIPPET_CONTEXT_BEFORE_CHARS: usize = 48;
const SNIPPET_CONTEXT_AFTER_CHARS: usize = 96;
const REVERSE_CURSOR_PREFIX: &str = "reverse:";

fn search_indices(
    len: usize,
    start: Option<usize>,
    direction: SortDirection,
) -> impl Iterator<Item = usize> {
    let mut range = match direction {
        SortDirection::Asc => start.unwrap_or(0)..len,
        SortDirection::Desc => 0..start.map_or(len, |index| index + 1),
    };
    std::iter::from_fn(move || match direction {
        SortDirection::Asc => range.next(),
        SortDirection::Desc => range.next_back(),
    })
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchCursor {
    thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    case_sensitive: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    whole_word: bool,
    search_term: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    role: Option<ThreadSearchRole>,
    next_rollout_ordinal: i64,
    // Raw-text cursors counted hidden destinations. Reject them instead of skipping visible hits.
    next_visible_occurrence_index: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    position: Option<SearchPosition>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchPosition {
    rollout_id: ThreadId,
    updated_at_ordinal: i64,
    byte_offset: usize,
}

struct CandidateRow {
    turn_id: String,
    item_id: String,
    rollout_ordinal: i64,
    updated_at_ordinal: i64,
    turn_rollout_ordinal: i64,
}

pub(in crate::local) async fn search_thread_occurrences(
    store: &LocalThreadStore,
    params: SearchThreadOccurrencesParams,
    direction: SortDirection,
) -> ThreadStoreResult<ThreadOccurrenceSearchPage> {
    let mut items = Vec::with_capacity(params.page_size);
    let page = scan_thread_occurrences(store, params, direction, Some(&mut items)).await?;
    Ok(ThreadOccurrenceSearchPage {
        applied_case_sensitive: page.applied_case_sensitive,
        applied_whole_word: page.applied_whole_word,
        applied_turn_id: page.applied_turn_id,
        items,
        next_cursor: page.next_cursor,
    })
}

pub(in crate::local) async fn count_thread_occurrences(
    store: &LocalThreadStore,
    params: SearchThreadOccurrencesParams,
    direction: SortDirection,
) -> ThreadStoreResult<ThreadOccurrenceCountPage> {
    scan_thread_occurrences(store, params, direction, None).await
}

async fn scan_thread_occurrences(
    store: &LocalThreadStore,
    params: SearchThreadOccurrencesParams,
    direction: SortDirection,
    mut excerpts: Option<&mut Vec<StoredThreadOccurrence>>,
) -> ThreadStoreResult<ThreadOccurrenceCountPage> {
    validate_search(&params)?;
    validate_thread_for_paginated_reads(
        store,
        params.thread_id,
        /*include_archived*/ true,
        "thread/searchOccurrences",
    )
    .await?;
    let cursor = parse_cursor(&params, direction)?;
    let matcher = LiteralMatcher::with_options(
        &params.search_term,
        params.case_sensitive,
        params.whole_word,
    );
    let lineage = store
        .resolve_rollout_lineage_for_history_page(params.thread_id)
        .await?;
    let cursor_segment = cursor
        .as_ref()
        .map(|cursor| {
            lineage
                .segment_index_for_ordinal(
                    u64::try_from(cursor.next_rollout_ordinal)
                        .map_err(|_| invalid_cursor("negative rollout ordinal"))?,
                )
                .ok_or_else(|| invalid_cursor("position outside thread lineage"))
        })
        .transpose()?;
    for segment in lineage.segments() {
        super::super::thread_history_materialization::materialize_missing(store, segment).await?;
    }
    let pool = store.thread_history_db().await?;
    let mut count = 0;
    let mut effective_turn_ordinals = HashMap::new();
    for segment_index in search_indices(lineage.segments().len(), cursor_segment, direction) {
        let segment = &lineage.segments()[segment_index];
        let segment_start_ordinal = sqlite_integer(segment.start_ordinal(), "rollout ordinal")?;
        let end_rollout_ordinal = segment
            .end_ordinal()
            .map(|ordinal| sqlite_integer(ordinal, "rollout ordinal"))
            .transpose()?
            .unwrap_or(i64::MAX);
        let anchor = cursor
            .as_ref()
            .filter(|_| Some(segment_index) == cursor_segment);
        let (start, end) = match (anchor, direction) {
            (Some(cursor), SortDirection::Asc) => {
                (cursor.next_rollout_ordinal, end_rollout_ordinal)
            }
            (Some(cursor), SortDirection::Desc) => (
                segment_start_ordinal,
                cursor.next_rollout_ordinal.saturating_add(1),
            ),
            (None, _) => (segment_start_ordinal, end_rollout_ordinal),
        };
        // Match the message-page index predicate, including untyped rows from older writers.
        let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
            r#"
SELECT
    items.turn_id,
    items.item_id,
    items.rollout_ordinal,
    items.updated_at_ordinal,
    items.item_json,
    turns.rollout_ordinal AS turn_rollout_ordinal
FROM thread_items AS items"#,
        );
        if params.turn_id.is_some() {
            query.push(" INDEXED BY idx_thread_items_by_turn_page");
        }
        query.push(r#"
JOIN thread_turns AS turns
  ON turns.thread_id = items.thread_id
 AND turns.turn_id = items.turn_id
WHERE items.thread_id = ?
  AND items.item_type IN ('userMessage', 'agentMessage', '')
  AND (
      (? AND (items.item_type = 'userMessage'
              OR (items.item_type = '' AND json_extract(items.item_json, '$.type') = 'userMessage')))
      OR (? AND (items.item_id = turns.final_agent_item_id
                 OR (items.item_type IN ('agentMessage', '')
                     AND json_extract(items.item_json, '$.phase') = 'partial_answer')))
  )
  AND items.rollout_ordinal >= ?
  AND items.rollout_ordinal < ?
  AND turns.rollout_ordinal >= ?
  AND turns.rollout_ordinal < ?"#,
        );
        if params.turn_id.is_some() {
            query.push(" AND items.turn_id = ?");
        }
        query.push(" ORDER BY items.rollout_ordinal ");
        query.push(match direction {
            SortDirection::Asc => "ASC",
            SortDirection::Desc => "DESC",
        });
        let mut rows = query
            .build()
            .bind(segment.rollout_id().to_string())
            .bind(params.role != Some(ThreadSearchRole::Assistant))
            .bind(params.role != Some(ThreadSearchRole::User))
            .bind(start)
            .bind(end)
            .bind(segment_start_ordinal)
            .bind(end_rollout_ordinal);
        if let Some(turn_id) = &params.turn_id {
            rows = rows.bind(turn_id);
        }
        let mut rows = rows.fetch(pool);

        let mut matching_turns = Vec::new();
        let mut next_cursor = None;
        while let Some(row) = rows.try_next().await.map_err(thread_history_error)? {
            let item = serde_json::from_str::<ThreadItemPayload>(row.try_get("item_json")?)
                .map_err(|err| ThreadStoreError::Internal {
                    message: format!("failed to deserialize stored thread item: {err}"),
                })?;
            let row = candidate_row(row)?;
            let Some((role, text)) = searchable_message(&item) else {
                continue;
            };
            if params.role.is_some_and(|requested| requested != role) {
                continue;
            }
            let row_cursor = cursor
                .as_ref()
                .filter(|cursor| cursor.next_rollout_ordinal == row.rollout_ordinal);
            // Older cursors and replaced item snapshots resume by occurrence count.
            let position = row_cursor
                .and_then(|cursor| cursor.position.as_ref())
                .filter(|position| {
                    position.rollout_id == segment.rollout_id()
                        && position.updated_at_ordinal == row.updated_at_ordinal
                        && text.is_char_boundary(position.byte_offset)
                });
            let remaining = params.page_size - count;
            let mut matches = matcher.page_ranges(
                &text,
                direction,
                row_cursor.map(|cursor| cursor.next_visible_occurrence_index),
                position.map(|position| position.byte_offset),
                remaining.saturating_add(1),
            );
            if matches.len() > remaining {
                let (index, next) = &matches[remaining];
                next_cursor = Some(serialize_search_cursor(
                    &SearchCursor {
                        thread_id: params.thread_id,
                        turn_id: params.turn_id.clone(),
                        case_sensitive: params.case_sensitive,
                        whole_word: params.whole_word,
                        search_term: params.search_term.clone(),
                        role: params.role,
                        next_rollout_ordinal: row.rollout_ordinal,
                        next_visible_occurrence_index: *index,
                        position: Some(SearchPosition {
                            rollout_id: segment.rollout_id(),
                            updated_at_ordinal: row.updated_at_ordinal,
                            byte_offset: match direction {
                                SortDirection::Asc => next.start,
                                SortDirection::Desc => next.end,
                            },
                        }),
                    },
                    direction,
                )?);
                matches.truncate(remaining);
            }
            count += matches.len();
            if let Some(items) = excerpts.as_deref_mut()
                && !matches.is_empty()
            {
                let first = items.len();
                items.extend(matches.into_iter().map(|(_, matched)| {
                    occurrence_in_item(&row.turn_id, &row.item_id, role, &text, matched, "")
                }));
                matching_turns.push((row.turn_id, row.turn_rollout_ordinal, first..items.len()));
            }
            if next_cursor.is_some() {
                break;
            }
        }
        drop(rows);

        if let Some(items) = excerpts.as_deref_mut() {
            // Inherited turn lookups need the connection held by the SQLite reader.
            for (turn_id, turn_rollout_ordinal, range) in matching_turns {
                let turn_rollout_ordinal = if segment_index + 1 == lineage.segments().len() {
                    turn_rollout_ordinal
                } else if let Some(ordinal) = effective_turn_ordinals.get(&turn_id) {
                    *ordinal
                } else {
                    let ordinal = find_visible_turn(pool, &lineage, &turn_id)
                        .await?
                        .rollout_ordinal;
                    effective_turn_ordinals.insert(turn_id, ordinal);
                    ordinal
                };
                let turn_cursor = serialize_cursor(
                    params.thread_id,
                    CursorScope::Turns,
                    turn_rollout_ordinal,
                    /*include_anchor*/ true,
                )?;
                for occurrence in &mut items[range] {
                    occurrence.turn_cursor.clone_from(&turn_cursor);
                }
            }
        }
        if next_cursor.is_some() {
            return Ok(ThreadOccurrenceCountPage {
                applied_case_sensitive: params.case_sensitive,
                applied_whole_word: params.whole_word,
                applied_turn_id: params.turn_id,
                count,
                next_cursor,
            });
        }
    }

    Ok(ThreadOccurrenceCountPage {
        applied_case_sensitive: params.case_sensitive,
        applied_whole_word: params.whole_word,
        applied_turn_id: params.turn_id,
        count,
        next_cursor: None,
    })
}

fn validate_search(params: &SearchThreadOccurrencesParams) -> ThreadStoreResult<()> {
    if params.search_term.trim().is_empty() {
        return Err(ThreadStoreError::InvalidRequest {
            message: "thread/searchOccurrences requires search_term".to_string(),
        });
    }
    if params.page_size == 0 {
        return Err(ThreadStoreError::InvalidRequest {
            message: "thread/searchOccurrences requires page_size greater than zero".to_string(),
        });
    }
    Ok(())
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct LegacySearchCursor {
    thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    case_sensitive: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    whole_word: bool,
    search_term: String,
    role: Option<ThreadSearchRole>,
    turn_index: usize,
    item_index: usize,
    turn_cursor: String,
    item_id: String,
    occurrence: usize,
}

/// Find visible messages in the same reconstructed turns used by legacy turn pagination.
pub fn search_legacy_turn_occurrences(
    turns: &[Turn],
    params: &SearchThreadOccurrencesParams,
    turn_cursor: impl Fn(usize) -> ThreadStoreResult<String>,
) -> ThreadStoreResult<ThreadOccurrenceSearchPage> {
    search_legacy_turn_occurrences_in_order(turns, params, SortDirection::Asc, turn_cursor)
}

/// Search reconstructed legacy turns in the requested occurrence order.
pub fn search_legacy_turn_occurrences_in_order(
    turns: &[Turn],
    params: &SearchThreadOccurrencesParams,
    direction: SortDirection,
    turn_cursor: impl FnMut(usize) -> ThreadStoreResult<String>,
) -> ThreadStoreResult<ThreadOccurrenceSearchPage> {
    let mut items = Vec::new();
    let page =
        scan_legacy_turn_occurrences(turns, params, direction, turn_cursor, Some(&mut items))?;
    Ok(ThreadOccurrenceSearchPage {
        applied_case_sensitive: page.applied_case_sensitive,
        applied_whole_word: page.applied_whole_word,
        applied_turn_id: page.applied_turn_id,
        items,
        next_cursor: page.next_cursor,
    })
}

/// Count visible matches in the reconstructed legacy turns using the occurrence search cursor.
pub fn count_legacy_turn_occurrences(
    turns: &[Turn],
    params: &SearchThreadOccurrencesParams,
    turn_cursor: impl Fn(usize) -> ThreadStoreResult<String>,
) -> ThreadStoreResult<ThreadOccurrenceCountPage> {
    count_legacy_turn_occurrences_in_order(turns, params, SortDirection::Asc, turn_cursor)
}

/// Count matches in the requested direction using the corresponding listing cursor.
pub fn count_legacy_turn_occurrences_in_order(
    turns: &[Turn],
    params: &SearchThreadOccurrencesParams,
    direction: SortDirection,
    turn_cursor: impl FnMut(usize) -> ThreadStoreResult<String>,
) -> ThreadStoreResult<ThreadOccurrenceCountPage> {
    scan_legacy_turn_occurrences(turns, params, direction, turn_cursor, None)
}

fn scan_legacy_turn_occurrences(
    turns: &[Turn],
    params: &SearchThreadOccurrencesParams,
    direction: SortDirection,
    mut turn_cursor: impl FnMut(usize) -> ThreadStoreResult<String>,
    mut excerpts: Option<&mut Vec<StoredThreadOccurrence>>,
) -> ThreadStoreResult<ThreadOccurrenceCountPage> {
    validate_search(params)?;
    let mut resume: Option<LegacySearchCursor> = params
        .cursor
        .as_deref()
        .map(|raw| {
            serde_json::from_str(cursor_json(raw, direction)?)
                .map_err(|_| invalid_cursor("invalid legacy occurrence"))
        })
        .transpose()?;
    if resume.as_ref().is_some_and(|c| {
        c.thread_id != params.thread_id
            || c.case_sensitive != params.case_sensitive
            || c.whole_word != params.whole_word
            || c.turn_id != params.turn_id
            || c.search_term != params.search_term
            || c.role != params.role
    }) {
        return Err(invalid_cursor("different legacy search"));
    }
    let mut resume_anchor = None;
    if let Some(cursor) = &mut resume {
        let turn = turns
            .get(cursor.turn_index)
            .ok_or_else(|| invalid_cursor("legacy turn changed"))?;
        if params.turn_id.as_ref().is_some_and(|id| id != &turn.id)
            || cursor.turn_cursor != turn_cursor(cursor.turn_index)?
            || !turn
                .items
                .get(cursor.item_index)
                .is_some_and(|item| item.id() == cursor.item_id)
        {
            return Err(invalid_cursor("legacy search anchor changed"));
        }
        resume_anchor = Some(std::mem::take(&mut cursor.turn_cursor));
    }
    let matcher = LiteralMatcher::with_options(
        &params.search_term,
        params.case_sensitive,
        params.whole_word,
    );
    let include_users = params.role != Some(ThreadSearchRole::Assistant);
    let include_answers = params.role != Some(ThreadSearchRole::User);
    let mut count = 0;
    for index in search_indices(
        turns.len(),
        resume.as_ref().map(|c| c.turn_index),
        direction,
    ) {
        let turn = &turns[index];
        if params.turn_id.as_ref().is_some_and(|id| id != &turn.id) {
            continue;
        }
        let mut anchor = resume_anchor.take();
        let final_answer = if include_answers {
            final_legacy_answer(turn)
        } else {
            None
        };
        for item_index in search_indices(
            turn.items.len(),
            resume.as_ref().map(|c| c.item_index),
            direction,
        ) {
            let item = &turn.items[item_index];
            let cursor = resume.take();
            let message = match &item.payload {
                ThreadItemPayload::UserMessage { .. } if include_users => {
                    searchable_message(&item.payload)
                }
                ThreadItemPayload::AgentMessage { phase, .. }
                    if include_answers
                        && (*phase == Some(MessagePhase::PartialAnswer)
                            || Some(item_index) == final_answer) =>
                {
                    searchable_message(&item.payload)
                }
                _ => None,
            };
            let Some((role, text)) = message else {
                if cursor.is_some() {
                    return Err(invalid_cursor("legacy match changed"));
                }
                continue;
            };
            let remaining = params.page_size - count;
            let mut ranges = matcher.page_ranges(
                &text,
                direction,
                cursor.as_ref().map(|c| c.occurrence),
                None,
                remaining.saturating_add(1),
            );
            if ranges.is_empty() {
                if cursor.is_some() {
                    return Err(invalid_cursor("legacy match changed"));
                }
                continue;
            }
            let next = (ranges.len() > remaining).then(|| ranges[remaining].0);
            ranges.truncate(remaining);
            count += ranges.len();
            if excerpts.is_some() || next.is_some() {
                let anchor = match &anchor {
                    Some(anchor) => anchor,
                    None => anchor.insert(turn_cursor(index)?),
                };
                if let Some(items) = excerpts.as_deref_mut() {
                    items.extend(ranges.into_iter().map(|(_, matched)| {
                        occurrence_in_item(&turn.id, item.id(), role, &text, matched, anchor)
                    }));
                }
                if let Some(occurrence) = next {
                    let cursor = LegacySearchCursor {
                        thread_id: params.thread_id,
                        turn_id: params.turn_id.clone(),
                        case_sensitive: params.case_sensitive,
                        whole_word: params.whole_word,
                        search_term: params.search_term.clone(),
                        role: params.role,
                        turn_index: index,
                        item_index,
                        turn_cursor: anchor.clone(),
                        item_id: item.id().to_string(),
                        occurrence,
                    };
                    return Ok(ThreadOccurrenceCountPage {
                        applied_case_sensitive: params.case_sensitive,
                        applied_whole_word: params.whole_word,
                        applied_turn_id: params.turn_id.clone(),
                        count,
                        next_cursor: Some(serialize_search_cursor(&cursor, direction)?),
                    });
                }
            }
        }
    }
    Ok(ThreadOccurrenceCountPage {
        applied_case_sensitive: params.case_sensitive,
        applied_whole_word: params.whole_word,
        applied_turn_id: params.turn_id.clone(),
        count,
        next_cursor: None,
    })
}

fn final_legacy_answer(turn: &Turn) -> Option<usize> {
    let last_answer = |phase| {
        turn.items.iter().rposition(|item| matches!(
        &item.payload, ThreadItemPayload::AgentMessage { phase: value, .. } if *value == phase
    ))
    };
    last_answer(Some(MessagePhase::FinalAnswer)).or_else(|| {
        if turn.status == TurnStatus::InProgress {
            None
        } else {
            last_answer(None)
        }
    })
}

fn candidate_row(row: sqlx::sqlite::SqliteRow) -> ThreadStoreResult<CandidateRow> {
    let rollout_ordinal = row.try_get::<i64, _>("rollout_ordinal")?;
    let turn_rollout_ordinal = row.try_get::<i64, _>("turn_rollout_ordinal")?;
    if rollout_ordinal < 0 || turn_rollout_ordinal < 0 {
        return Err(ThreadStoreError::Internal {
            message: "invalid stored thread history ordinal".to_string(),
        });
    }
    Ok(CandidateRow {
        turn_id: row.try_get("turn_id")?,
        item_id: row.try_get("item_id")?,
        rollout_ordinal,
        updated_at_ordinal: row.try_get("updated_at_ordinal")?,
        turn_rollout_ordinal,
    })
}

fn parse_cursor(
    params: &SearchThreadOccurrencesParams,
    direction: SortDirection,
) -> ThreadStoreResult<Option<SearchCursor>> {
    let Some(cursor) = params.cursor.as_deref() else {
        return Ok(None);
    };
    let cursor_value: SearchCursor = serde_json::from_str(cursor_json(cursor, direction)?)
        .map_err(|_| invalid_cursor(cursor))?;
    if cursor_value.thread_id != params.thread_id
        || cursor_value.case_sensitive != params.case_sensitive
        || cursor_value.whole_word != params.whole_word
        || cursor_value.turn_id != params.turn_id
        || cursor_value.search_term != params.search_term
        || cursor_value.role != params.role
        || cursor_value.next_rollout_ordinal < 0
    {
        return Err(invalid_cursor(cursor));
    }
    Ok(Some(cursor_value))
}

fn cursor_json(raw: &str, direction: SortDirection) -> ThreadStoreResult<&str> {
    match direction {
        SortDirection::Asc => Ok(raw),
        SortDirection::Desc => raw
            .strip_prefix(REVERSE_CURSOR_PREFIX)
            .ok_or_else(|| invalid_cursor("expected a reverse occurrence cursor")),
    }
}

fn serialize_search_cursor(
    cursor: &impl Serialize,
    direction: SortDirection,
) -> ThreadStoreResult<String> {
    let json = serde_json::to_string(cursor).map_err(thread_history_error)?;
    Ok(match direction {
        SortDirection::Asc => json,
        SortDirection::Desc => format!("{REVERSE_CURSOR_PREFIX}{json}"),
    })
}

fn invalid_cursor(cursor: &str) -> ThreadStoreError {
    ThreadStoreError::InvalidRequest {
        message: format!("invalid cursor: {cursor}"),
    }
}

fn searchable_message(item: &ThreadItemPayload) -> Option<(ThreadSearchRole, Cow<'_, str>)> {
    if let ThreadItemPayload::UserMessage {
        client_id, content, ..
    } = item
        && codex_app_server_protocol::is_stream_retry_input(client_id.as_deref(), content)
    {
        return None;
    }
    message_search_text(item)
}

/// Project message text for checking a search result, including results returned by older servers.
pub fn message_search_text(item: &ThreadItemPayload) -> Option<(ThreadSearchRole, Cow<'_, str>)> {
    match item {
        ThreadItemPayload::UserMessage { content, .. } => {
            let mut text_parts = content
                .iter()
                .filter_map(|input| match input {
                    UserInput::Text { text, .. } => Some(strip_user_message_prefix(text)),
                    UserInput::Image { .. }
                    | UserInput::LocalImage { .. }
                    | UserInput::Audio { .. }
                    | UserInput::LocalAudio { .. }
                    | UserInput::Skill { .. }
                    | UserInput::Mention { .. } => None,
                })
                .filter(|text| !text.is_empty())
                .peekable();
            let first = text_parts.next()?;
            let text = match text_parts.peek() {
                None => Cow::Borrowed(first),
                Some(_) => Cow::Owned(std::iter::once(first).chain(text_parts).collect()),
            };
            // Inline elements address byte ranges in the literal prompt.
            if content.iter().any(|part| matches!(part, UserInput::Text { text_elements, .. } if !text_elements.is_empty())) {
                return Some((ThreadSearchRole::User, text));
            }
            Some((ThreadSearchRole::User, user_link_labels(text)))
        }
        ThreadItemPayload::AgentMessage { text, .. } => {
            let text = markdown_to_search_text(text);
            (!text.is_empty()).then_some((ThreadSearchRole::Assistant, text))
        }
        ThreadItemPayload::HookPrompt { .. }
        | ThreadItemPayload::FunctionCallOutput { .. }
        | ThreadItemPayload::Plan { .. }
        | ThreadItemPayload::Reasoning { .. }
        | ThreadItemPayload::CommandExecution { .. }
        | ThreadItemPayload::FileChange { .. }
        | ThreadItemPayload::McpToolCall { .. }
        | ThreadItemPayload::DynamicToolCall { .. }
        | ThreadItemPayload::CollabAgentToolCall { .. }
        | ThreadItemPayload::SubAgentActivity { .. }
        | ThreadItemPayload::WebSearch(_)
        | ThreadItemPayload::ImageView { .. }
        | ThreadItemPayload::Sleep(_)
        | ThreadItemPayload::ImageGeneration(_)
        | ThreadItemPayload::EnteredReviewMode { .. }
        | ThreadItemPayload::ExitedReviewMode { .. }
        | ThreadItemPayload::ContextCompaction { .. } => None,
    }
}

fn markdown_to_search_text(markdown: &str) -> Cow<'_, str> {
    let markdown = markdown.trim();
    // A plain ASCII paragraph with single spaces projects to its original bytes.
    if markdown
        .as_bytes()
        .first()
        .is_some_and(u8::is_ascii_alphabetic)
        && markdown.is_ascii()
        && !markdown.contains("  ")
        && markdown.bytes().all(|c| {
            c.is_ascii_alphanumeric()
                || matches!(
                    c,
                    b' ' | b'.'
                        | b','
                        | b';'
                        | b':'
                        | b'!'
                        | b'?'
                        | b'\''
                        | b'"'
                        | b'('
                        | b')'
                        | b'-'
                )
        })
    {
        return Cow::Borrowed(markdown);
    }
    Cow::Owned(render_markdown_for_search(markdown))
}

fn render_markdown_for_search(markdown: &str) -> String {
    let mut text = String::new();
    let mut pending_space = false;
    for event in Parser::new(markdown) {
        match event {
            Event::Text(value)
            | Event::Code(value)
            | Event::Html(value)
            | Event::InlineHtml(value) => {
                if value.is_empty() {
                    continue;
                }
                pending_space |= value.starts_with(char::is_whitespace);
                for word in value.split_whitespace() {
                    if pending_space && !text.is_empty() {
                        text.push(' ');
                    }
                    text.push_str(word);
                    pending_space = true;
                }
                pending_space = value.ends_with(char::is_whitespace);
            }
            Event::SoftBreak
            | Event::HardBreak
            | Event::Rule
            | Event::End(
                TagEnd::Paragraph
                | TagEnd::Heading(_)
                | TagEnd::BlockQuote
                | TagEnd::CodeBlock
                | TagEnd::List(_)
                | TagEnd::Item
                | TagEnd::Table
                | TagEnd::TableHead
                | TagEnd::TableRow
                | TagEnd::TableCell,
            ) => pending_space = true,
            Event::Start(_)
            | Event::End(
                TagEnd::Emphasis
                | TagEnd::Strong
                | TagEnd::Strikethrough
                | TagEnd::Link
                | TagEnd::HtmlBlock
                | TagEnd::FootnoteDefinition
                | TagEnd::Image
                | TagEnd::MetadataBlock(_),
            )
            | Event::FootnoteReference(_)
            | Event::TaskListMarker(_) => {}
        }
    }
    text
}

/// A literal search over the text visible in a saved message.
pub struct LiteralMatcher {
    needle: String,
    case_sensitive: bool,
    whole_word: bool,
    ascii_needle: Option<String>,
    pattern: Vec<char>,
    prefix: Vec<usize>,
}

fn fold_char(character: char) -> impl Iterator<Item = char> {
    // Rust's lowercase mappings can cover newer Unicode characters than the folding tables.
    character.to_lowercase().default_case_fold()
}

impl LiteralMatcher {
    /// Match a literal with Unicode case folding and no word-boundary constraint.
    pub fn new(needle: &str) -> Self {
        Self::with_options(needle, false, false)
    }

    /// Choose exact case and whole-word matching against the original visible text.
    pub fn with_options(needle: &str, case_sensitive: bool, whole_word: bool) -> Self {
        let folded_needle: String = if case_sensitive {
            needle.to_owned()
        } else {
            needle.chars().flat_map(fold_char).collect()
        };
        let pattern: Vec<_> = folded_needle.chars().collect();
        let mut prefix = vec![0; pattern.len()];
        for index in 1..pattern.len() {
            let mut length = prefix[index - 1];
            while length > 0 && pattern[length] != pattern[index] {
                length = prefix[length - 1];
            }
            prefix[index] = length + usize::from(pattern[length] == pattern[index]);
        }
        Self {
            needle: needle.to_owned(),
            case_sensitive,
            whole_word,
            ascii_needle: (!case_sensitive
                && !folded_needle.is_empty()
                && folded_needle.is_ascii())
            .then_some(folded_needle),
            pattern,
            prefix,
        }
    }

    fn page_ranges(
        &self,
        text: &str,
        direction: SortDirection,
        occurrence: Option<usize>,
        byte_offset: Option<usize>,
        limit: usize,
    ) -> VecDeque<(usize, Range<usize>)> {
        let mut ranges = VecDeque::new();
        if limit == 0 || self.pattern.is_empty() {
            return ranges;
        }
        let first = occurrence.unwrap_or(0);
        match direction {
            SortDirection::Asc => {
                let start = byte_offset.unwrap_or(0);
                let mut index = if byte_offset.is_some() { first } else { 0 };
                self.visit_window(text, start..text.len(), |range| {
                    if index >= first {
                        ranges.push_back((index, range));
                    }
                    index += 1;
                    ranges.len() < limit
                });
            }
            SortDirection::Desc => {
                if let (Some(last), Some(end)) = (occurrence, byte_offset)
                    && let Some(page) = self.reverse_suffix_page(text, end, last, limit)
                {
                    return page;
                }
                // Reversing the forward matches preserves overlap and Unicode fold boundaries.
                let mut index = 0;
                self.visit_window(text, 0..byte_offset.unwrap_or(text.len()), |range| {
                    if ranges.len() == limit {
                        ranges.pop_back();
                    }
                    ranges.push_front((index, range));
                    index += 1;
                    occurrence.is_none_or(|last| index <= last)
                });
            }
        }
        ranges
    }

    fn reverse_suffix_page(
        &self,
        text: &str,
        end: usize,
        last: usize,
        limit: usize,
    ) -> Option<VecDeque<(usize, Range<usize>)>> {
        let prefix = &text[..end];
        let needle = self
            .case_sensitive
            .then_some(self.needle.as_str())
            .or(self.ascii_needle.as_deref())?
            .as_bytes();
        if let Some(start) = prefix.len().checked_sub(needle.len().checked_mul(limit)?)
            && !self.whole_word
            && limit <= last.saturating_add(1)
            && needle.iter().all(|byte| *byte == needle[0])
            && prefix.as_bytes()[start..].iter().all(|byte| {
                if self.case_sensitive {
                    *byte == needle[0]
                } else {
                    byte.eq_ignore_ascii_case(&needle[0])
                }
            })
        {
            // In a single-letter run no match can be skipped between adjacent forward matches.
            return Some(
                (0..limit)
                    .map(|i| {
                        let end = prefix.len() - i * needle.len();
                        (last - i, end - needle.len()..end)
                    })
                    .collect(),
            );
        }
        let span = prefix
            .len()
            .div_ceil(last.saturating_add(1))
            .max(needle.len())
            .saturating_mul(limit);
        let window = prefix.len().saturating_sub(span);
        let seek = window.saturating_sub(span);
        // An ASCII byte absent from the folded query resets the forward matcher.
        let start =
            seek + prefix.as_bytes()[seek..window].iter().rposition(|b| {
                b.is_ascii()
                    && !needle.contains(&if self.case_sensitive {
                        *b
                    } else {
                        b.to_ascii_lowercase()
                    })
            })? + 1;
        let mut tail = VecDeque::new();
        self.visit_window(text, start..end, |range| {
            if tail.len() == limit {
                tail.pop_back();
            }
            tail.push_front(range);
            true
        });
        if tail.len() != limit || limit > last.saturating_add(1) {
            return None;
        }
        Some(
            tail.into_iter()
                .enumerate()
                .map(|(n, range)| (last - n, range))
                .collect(),
        )
    }

    fn accepts(&self, text: &str, range: &Range<usize>) -> bool {
        if !self.whole_word {
            return true;
        }
        !text[..range.start]
            .chars()
            .next_back()
            .is_some_and(is_word_char)
            && !text[range.end..].chars().next().is_some_and(is_word_char)
    }

    fn visit_window(
        &self,
        text: &str,
        window: Range<usize>,
        mut visit: impl FnMut(Range<usize>) -> bool,
    ) {
        let piece = &text[window.clone()];
        if self.case_sensitive {
            let needle = &self.needle;
            if !self.whole_word {
                for (start, hit) in piece.match_indices(needle) {
                    if !visit((window.start + start)..(window.start + start + hit.len())) {
                        break;
                    }
                }
                return;
            }
            self.visit_mapped(text, window, std::iter::once, visit);
            return;
        }
        // A rejected whole word may overlap another candidate when the needle has a proper border.
        if let Some(needle) = &self.ascii_needle
            && (!self.whole_word || self.prefix.last() == Some(&0))
        {
            // Overlap the search windows so a match across a block edge is considered once.
            let stride = (32 * 1024).max(needle.len());
            let mut folded = String::new();
            let mut cursor = window.start;
            while cursor < window.end {
                let next = cursor.saturating_add(stride).min(window.end);
                let end = next.saturating_add(needle.len() - 1).min(window.end);
                if !text.as_bytes()[cursor..end].is_ascii() {
                    self.visit_mapped(text, cursor..window.end, fold_char, visit);
                    return;
                }
                folded.clear();
                folded.push_str(&text[cursor..end]);
                folded.make_ascii_lowercase();
                let start = cursor;
                cursor = next;
                for (at, _) in folded.match_indices(needle) {
                    let hit = start + at;
                    if hit >= next {
                        break;
                    }
                    let range = hit..hit + needle.len();
                    if self.accepts(text, &range) {
                        cursor = cursor.max(range.end);
                        if !visit(range) {
                            return;
                        }
                    }
                }
            }
            return;
        }
        if self.ascii_needle.is_some() || !piece.is_ascii() {
            self.visit_mapped(text, window, fold_char, visit);
        }
    }

    fn visit_mapped<I: Iterator<Item = char>>(
        &self,
        text: &str,
        window: Range<usize>,
        mut map: impl FnMut(char) -> I,
        mut visit: impl FnMut(Range<usize>) -> bool,
    ) {
        // A match can begin in the middle of a folded source character.
        let mut starts = VecDeque::new();
        let mut length = 0;
        let first = self.pattern[0];
        for (offset, character) in text[window.clone()].char_indices() {
            if length == 0 && character.is_ascii() {
                let folded = if self.case_sensitive {
                    character
                } else {
                    character.to_ascii_lowercase()
                };
                if folded != first {
                    continue;
                }
            }
            for folded in map(character) {
                if length == 0 && folded != first {
                    continue;
                }
                if starts.len() == self.pattern.len() {
                    starts.pop_front();
                }
                starts.push_back(offset);
                while length > 0 && self.pattern[length] != folded {
                    length = self.prefix[length - 1];
                }
                length += usize::from(self.pattern[length] == folded);
                if length == self.pattern.len() {
                    let range =
                        (window.start + starts[0])..(window.start + offset + character.len_utf8());
                    if !self.accepts(text, &range) {
                        length = self.prefix[length - 1];
                        continue;
                    }
                    if !visit(range) {
                        return;
                    }
                    length = 0;
                    // A match ending inside a fold consumes the entire original character.
                    break;
                }
            }
        }
    }

    /// Original text of a nonempty, case-insensitive substring query.
    pub fn insensitive_substring(&self) -> Option<&str> {
        (!self.case_sensitive && !self.whole_word && !self.needle.is_empty())
            .then_some(&self.needle)
    }

    /// Search the displayed name, the opening prompt and the filenames of a file-only prompt.
    pub fn matches_session_title(&self, name: Option<&str>, preview: &str) -> bool {
        name.is_some_and(|name| self.is_match(name))
            || self.is_match(preview)
            || codex_protocol::queue_display::file_preview_alias(preview)
                .is_some_and(|label| self.is_match(&label))
    }

    /// Whether the text contains a matching literal.
    pub fn is_match(&self, text: &str) -> bool {
        if self.pattern.is_empty() {
            return false;
        }
        let mut found = false;
        self.visit_window(text, 0..text.len(), |_| {
            found = true;
            false
        });
        found
    }

    /// Return forward, nonoverlapping UTF-8 byte ranges in the original message.
    pub fn find_ranges(&self, text: &str, skip: usize, limit: usize) -> Vec<Range<usize>> {
        self.page_ranges(text, SortDirection::Asc, Some(skip), None, limit)
            .into_iter()
            .map(|(_, range)| range)
            .collect()
    }
    /// Project one visible message into the same excerpts and UTF-16 spans as the server.
    pub fn message_occurrences(
        &self,
        turn_id: &str,
        item_id: &str,
        role: ThreadSearchRole,
        text: &str,
        turn_cursor: &str,
        direction: SortDirection,
        limit: usize,
    ) -> Vec<StoredThreadOccurrence> {
        self.page_ranges(text, direction, None, None, limit)
            .into_iter()
            .map(|(_, r)| occurrence_in_item(turn_id, item_id, role, text, r, turn_cursor))
            .collect()
    }
}

fn is_word_char(c: char) -> bool {
    if c.is_ascii() {
        c.is_ascii_alphanumeric() || c == '_'
    } else {
        icu_properties::CodePointSetData::new::<icu_properties::props::IdContinue>().contains(c)
    }
}

fn occurrence_in_item(
    turn_id: &str,
    item_id: &str,
    role: ThreadSearchRole,
    text: &str,
    matched: std::ops::Range<usize>,
    turn_cursor: &str,
) -> StoredThreadOccurrence {
    let context = snippet_context(text, &matched);
    let (snippet_start, snippet_end) = (context.start, context.end);
    let leading_ellipsis = snippet_start > 0;
    let trailing_ellipsis = snippet_end < text.len();
    let mut snippet = String::with_capacity(
        snippet_end - snippet_start
            + usize::from(leading_ellipsis) * "... ".len()
            + usize::from(trailing_ellipsis) * " ...".len(),
    );
    if leading_ellipsis {
        snippet.push_str("... ");
    }
    snippet.push_str(&text[snippet_start..snippet_end]);
    if trailing_ellipsis {
        snippet.push_str(" ...");
    }
    let snippet_match_start =
        if leading_ellipsis { 4 } else { 0 } + utf16_len(&text[snippet_start..matched.start]);
    let match_len = utf16_len(&text[matched]);

    StoredThreadOccurrence {
        turn_id: turn_id.to_string(),
        item_id: item_id.to_string(),
        role: Some(role),
        snippet,
        snippet_match_range: SearchTextRange {
            start: snippet_match_start,
            end: snippet_match_start.saturating_add(match_len),
        },
        turn_cursor: turn_cursor.to_string(),
    }
}

fn snippet_context(text: &str, matched: &std::ops::Range<usize>) -> std::ops::Range<usize> {
    char_start_before(text, matched.start, SNIPPET_CONTEXT_BEFORE_CHARS)
        ..char_end_after(text, matched.end, SNIPPET_CONTEXT_AFTER_CHARS)
}

/// Check a saved excerpt against the current message using the match's byte range in the excerpt.
pub fn search_excerpt_matches(text: &str, snippet: &str, matched: std::ops::Range<usize>) -> bool {
    if matched.is_empty() || snippet.get(matched.clone()).is_none() {
        return false;
    }
    let context = snippet_context(snippet, &matched);
    let body = &snippet[context.clone()];
    match (&snippet[..context.start], &snippet[context.end..]) {
        ("", "") => text == snippet,
        ("... ", "") => text.len() > body.len() && text.ends_with(body),
        ("", " ...") => text.len() > body.len() && text.starts_with(body),
        ("... ", " ...") => {
            let mut inner = text.chars();
            inner.next();
            inner.next_back();
            inner.as_str().contains(body)
        }
        _ => false,
    }
}

fn utf16_len(text: &str) -> u32 {
    u32::try_from(text.encode_utf16().count()).unwrap_or(u32::MAX)
}

fn char_start_before(text: &str, byte_index: usize, chars_before: usize) -> usize {
    let start = byte_index.saturating_sub(chars_before.saturating_add(1));
    if text.as_bytes()[start..byte_index].is_ascii() {
        return start;
    }
    text[..byte_index]
        .char_indices()
        .rev()
        .nth(chars_before)
        .map(|(index, _)| index)
        .unwrap_or(0)
}

fn char_end_after(text: &str, byte_index: usize, chars_after: usize) -> usize {
    let end = byte_index.saturating_add(chars_after).min(text.len());
    if text.as_bytes()[byte_index..end].is_ascii() {
        return end;
    }
    text[byte_index..]
        .char_indices()
        .nth(chars_after)
        .map(|(offset, _)| byte_index.saturating_add(offset))
        .unwrap_or(text.len())
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::LiteralMatcher;

    #[test]
    fn snippet_edges_keep_whole_characters_and_utf16_match_offsets() {
        for value in ["a", "é", "🌊"] {
            let before = value.repeat(49);
            let after = value.repeat(96);
            let text = format!("x{before}Tide{after}y");
            let start = 1 + before.len();
            let hit = super::occurrence_in_item(
                "turn",
                "item",
                super::ThreadSearchRole::User,
                &text,
                start..start + 4,
                "cursor",
            );
            assert_eq!(hit.snippet, format!("... {before}Tide{after} ..."));
            let offset = 4 + before.encode_utf16().count() as u32;
            assert_eq!(
                (hit.snippet_match_range.start, hit.snippet_match_range.end),
                (offset, offset + 4)
            );
        }
    }

    #[test]
    fn only_the_recognized_retry_carrier_is_hidden_from_search() {
        let client_id = "6240cce9-31cd-4f1c-8e04-aef801c07914";
        let text = format!(
            "[Codex stream retry {client_id}]\nStop unless the local recovery hook admits this retry."
        );
        let mut message = serde_json::json!({"type":"userMessage","id":"user","clientId":client_id,"content":[{"type":"text","text":text,"text_elements":[]}]});
        let carrier = serde_json::from_value(message.clone()).unwrap();
        assert!(super::searchable_message(&carrier).is_none());
        assert_eq!(super::message_search_text(&carrier).unwrap().1, text);
        message["clientId"] = serde_json::Value::Null;
        let ordinary = serde_json::from_value(message).unwrap();
        assert_eq!(super::searchable_message(&ordinary).unwrap().1, text);
    }

    #[test]
    fn plain_and_markup_answers_match_the_parser_projection() {
        for value in [
            "The rate was 1.5 units, repeated twice.",
            " It's fine: sample (42) was read! ",
            "Line one\nLine two",
            "Has  extra space",
            "1. Ordered list",
            "a **bold** word",
            "[label](url)",
            "a\u{a0}b",
            "x &amp; y",
            "    leading indent",
            "-----",
            "a | b",
            "fancy\t tab",
            "apostrophe's and \"quotes\"",
        ] {
            assert_eq!(
                super::markdown_to_search_text(value),
                super::render_markdown_for_search(value.trim())
            );
        }
    }

    #[test]
    fn markdown_search_joins_adjacent_fragments_and_collapses_block_and_unicode_whitespace() {
        assert_eq!(
            super::render_markdown_for_search(
                "## A  **bold** _word_\n\nRead [this](url)carefully.  \nNext\u{a0}line.\n\n---\n\n終"
            ),
            "A bold word Read thiscarefully. Next line. 終"
        );
    }

    #[test]
    fn match_options_use_original_unicode_boundaries_and_keep_rejected_overlaps() {
        let ranges = |term: &str, text: &str, case, word| {
            LiteralMatcher::with_options(term, case, word).find_ranges(text, 0, usize::MAX)
        };
        for case in [false, true] {
            assert_eq!(ranges("!!", "a!!!", case, true), [2..4]);
            assert_eq!(ranges("!!", "é!!!", case, true), [3..5]);
            assert_eq!(ranges("a", "😀a a!", case, true), [4..5, 6..7]);
            for adjacent in ['_', '1', 'é', '海', '\u{301}', '\u{203f}', '\u{037a}'] {
                assert!(ranges("a", &format!("{adjacent}a"), case, true).is_empty());
                assert!(ranges("a", &format!("a{adjacent}"), case, true).is_empty());
            }
            assert!(ranges("", "any text", case, true).is_empty());
        }
        assert_eq!(ranges("SS", "ß SS ss", false, true), [0..2, 3..5, 6..8]);
        assert_eq!(ranges("SS", "ß SS ss", true, true), [3..5]);
        assert_eq!(ranges("s", "ß ßx", false, true), [0..2]);
        assert_eq!(ranges("s!!", "ß!!", false, true), [0..4]);
        assert!(ranges("s!!", "ß!!", true, true).is_empty());
        assert_eq!(ranges("aa", "aaa", true, false), [0..2]);
    }

    #[test]
    fn folded_search_skips_unrelated_ascii_but_keeps_unicode_offsets() {
        let matcher = LiteralMatcher::new("kss");
        let text = "ordinary text Kß KSS xkß";
        let mut ranges = Vec::new();
        let mut mapped = Vec::new();
        matcher.visit_mapped(
            text,
            0..text.len(),
            |c| {
                mapped.push(c);
                super::fold_char(c)
            },
            |range| {
                ranges.push(&text[range]);
                true
            },
        );
        assert_eq!(ranges, ["Kß", "KSS", "kß"]);
        assert_eq!(mapped, ['K', 'ß', 'K', 'S', 'S', 'k', 'ß']);
    }

    #[test]
    fn match_option_pages_and_local_excerpts_share_the_forward_result_set() {
        use crate::SortDirection;
        for text in [
            "a!!! !! a!!x!!!!",
            "😀ß SS ßx sS Ss Sßs",
            "_ab AB. aB! ab ab_",
        ] {
            for query in ["!!", "ss", "s", "AB", "ab"] {
                for (case, word) in [(false, true), (true, true), (true, false)] {
                    let matcher = LiteralMatcher::with_options(query, case, word);
                    let expected = matcher.find_ranges(text, 0, usize::MAX);
                    for direction in [SortDirection::Asc, SortDirection::Desc] {
                        let local = matcher.message_occurrences(
                            "t",
                            "i",
                            super::ThreadSearchRole::User,
                            text,
                            "anchor",
                            direction,
                            usize::MAX,
                        );
                        let mut projected = expected
                            .iter()
                            .map(|r| {
                                super::occurrence_in_item(
                                    "t",
                                    "i",
                                    super::ThreadSearchRole::User,
                                    text,
                                    r.clone(),
                                    "anchor",
                                )
                            })
                            .collect::<Vec<_>>();
                        if direction == SortDirection::Desc {
                            projected.reverse();
                        }
                        assert_eq!(local, projected);
                        for (n, range) in expected.iter().enumerate() {
                            let offset = if direction == SortDirection::Asc {
                                range.start
                            } else {
                                range.end
                            };
                            let page =
                                matcher.page_ranges(text, direction, Some(n), Some(offset), 2);
                            let reference: Vec<_> = if direction == SortDirection::Asc {
                                expected
                                    .iter()
                                    .enumerate()
                                    .skip(n)
                                    .take(2)
                                    .map(|(i, r)| (i, r.clone()))
                                    .collect()
                            } else {
                                expected[..=n]
                                    .iter()
                                    .enumerate()
                                    .rev()
                                    .take(2)
                                    .map(|(i, r)| (i, r.clone()))
                                    .collect()
                            };
                            assert_eq!(page.into_iter().collect::<Vec<_>>(), reference);
                        }
                    }
                }
            }
        }
        let matcher = LiteralMatcher::with_options("!!", true, true);
        assert!(
            matcher
                .page_ranges("a!!", SortDirection::Asc, Some(0), Some(1), 1)
                .is_empty()
        );
        assert!(
            matcher
                .page_ranges("!!a", SortDirection::Desc, Some(0), Some(2), 1)
                .is_empty()
        );
    }

    #[test]
    fn folded_query_matches_non_overlapping_ascii_ranges_up_to_the_limit() {
        let matcher = LiteralMatcher::new("ß");
        assert_eq!(matcher.find_ranges("XsSsSsS", 0, 2), [1..3, 3..5]);
        assert!(matcher.find_ranges("s", 0, 1).is_empty());
        let matcher = LiteralMatcher::new("海");
        assert!(matcher.find_ranges("Sea", 0, 1).is_empty());
        assert_eq!(matcher.find_ranges("A海", 0, 1), [1..4]);
    }

    #[test]
    fn folded_blocks_preserve_ranges_across_edges_and_unicode() {
        let text = format!(
            "{}sHiP shiPyard !!! {}Kß SHIP _ship {}\u{301}SHIP",
            ".".repeat(32 * 1024 - 2),
            ".".repeat(32 * 1024),
            "x".repeat(32 * 1024 + 2),
        );
        let long = "x".repeat(32 * 1024 + 1);
        for query in ["ship", "!!", "kss", "ss", "海", &long] {
            for whole_word in [false, true] {
                let matcher = LiteralMatcher::with_options(query, false, whole_word);
                let mut expected = Vec::new();
                matcher.visit_mapped(&text, 0..text.len(), super::fold_char, |range| {
                    expected.push(range);
                    true
                });
                assert_eq!(matcher.find_ranges(&text, 0, usize::MAX), expected);
            }
        }
    }

    #[test]
    fn reverse_pages_keep_forward_overlap_and_fold_boundaries() {
        use crate::SortDirection;
        for (query, text) in [
            ("aa", "aaaaa"),
            ("ss", "sßsßs"),
            ("sx", "ßxßx"),
            ("🌊", "é🌊🌊🌊"),
        ] {
            let matcher = LiteralMatcher::new(query);
            let expected = matcher.find_ranges(text, 0, usize::MAX);
            let mut ordinal = None;
            let mut end = None;
            let mut actual = Vec::new();
            loop {
                let page = matcher.page_ranges(text, SortDirection::Desc, ordinal, end, 2);
                let (index, hit) = page.front().unwrap();
                assert_eq!(&expected[*index], hit);
                actual.push(hit.clone());
                let Some((next, range)) = page.get(1) else {
                    break;
                };
                ordinal = Some(*next);
                end = Some(range.end);
            }
            assert_eq!(actual, expected.into_iter().rev().collect::<Vec<_>>());
        }
    }

    #[test]
    fn reverse_suffix_restarts_at_a_separator_and_uses_verified_offsets() {
        use crate::SortDirection;
        let matcher = LiteralMatcher::new("ss");
        let text = "ss!sßsßsßsßXsssss";
        let all = matcher.find_ranges(text, 0, usize::MAX);
        for limit in [1, 2, 4, all.len()] {
            for (last, range) in all.iter().enumerate() {
                let page = matcher.page_ranges(
                    text,
                    SortDirection::Desc,
                    Some(last),
                    Some(range.end),
                    limit,
                );
                let expected: Vec<_> = all
                    .iter()
                    .cloned()
                    .enumerate()
                    .take(last + 1)
                    .rev()
                    .take(limit)
                    .collect();
                assert_eq!(page.into_iter().collect::<Vec<_>>(), expected);
            }
        }
        assert_eq!(
            matcher.reverse_suffix_page("sSSSsSSsSs", 10, 4, 2),
            Some(std::collections::VecDeque::from([(4, 8..10), (3, 6..8)]))
        );
        assert!(matcher.reverse_suffix_page("ss ss ss!", 9, 2, 2).is_some());
    }

    #[test]
    fn adjacent_reverse_matches_keep_the_forward_phase() {
        use crate::SortDirection;

        for (needle, text) in [
            ("aa", "🍃aAAaAaAaA"),
            ("aba", "ababaababAABA"),
            ("aba", "ababaaba!aba"),
            ("ss", "sßSssSSsSSß"),
        ] {
            let matcher = LiteralMatcher::new(needle);
            let all = matcher.find_ranges(text, 0, usize::MAX);
            for (last, matched) in all.iter().enumerate() {
                for width in 1..=all.len() + 1 {
                    let got = matcher.page_ranges(
                        text,
                        SortDirection::Desc,
                        Some(last),
                        Some(matched.end),
                        width,
                    );
                    let expected = all[..=last]
                        .iter()
                        .cloned()
                        .enumerate()
                        .rev()
                        .take(width)
                        .collect::<Vec<_>>();
                    assert_eq!(got.into_iter().collect::<Vec<_>>(), expected);
                }
            }
        }
    }

    #[test]
    fn reverse_page_does_not_shift_an_overlapping_match_before_adjacent_copies() {
        use crate::SortDirection;
        let matcher = LiteralMatcher::new("aba");
        let text = "ababaaba!aba";
        let next = matcher.page_ranges(text, SortDirection::Desc, None, None, 2);
        assert_eq!(next[1], (1, 5..8));
        let (index, range) = &next[1];
        let earlier =
            matcher.page_ranges(text, SortDirection::Desc, Some(*index), Some(range.end), 2);
        assert_eq!(
            earlier.into_iter().collect::<Vec<_>>(),
            [(1, 5..8), (0, 0..3)]
        );
    }

    #[test]
    fn folded_matches_can_start_or_end_inside_a_source_character() {
        assert_eq!(
            LiteralMatcher::new("ss").find_ranges("sßsß", 0, 8),
            [0..3, 3..6]
        );
        assert_eq!(LiteralMatcher::new("sx").find_ranges("ßxßx", 1, 1), [3..6]);
        assert_eq!(
            LiteralMatcher::new("ababac").find_ranges("αabababac", 0, 1),
            [4..10]
        );
    }
}
