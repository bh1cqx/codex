mod user_links;

pub use user_links::UserSearchEdit;
use user_links::user_link_labels;
pub use user_links::user_search_edits;

use std::borrow::Cow;
use std::collections::HashMap;
use std::collections::VecDeque;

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
use crate::StoredThreadOccurrence;
use crate::ThreadOccurrenceCountPage;
use crate::ThreadOccurrenceSearchPage;
use crate::ThreadStoreError;
use crate::ThreadStoreResult;

const SNIPPET_CONTEXT_BEFORE_CHARS: usize = 48;
const SNIPPET_CONTEXT_AFTER_CHARS: usize = 96;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchCursor {
    thread_id: ThreadId,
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
) -> ThreadStoreResult<ThreadOccurrenceSearchPage> {
    let mut items = Vec::with_capacity(params.page_size);
    let page = scan_thread_occurrences(store, params, Some(&mut items)).await?;
    Ok(ThreadOccurrenceSearchPage {
        items,
        next_cursor: page.next_cursor,
    })
}

pub(in crate::local) async fn count_thread_occurrences(
    store: &LocalThreadStore,
    params: SearchThreadOccurrencesParams,
) -> ThreadStoreResult<ThreadOccurrenceCountPage> {
    scan_thread_occurrences(store, params, None).await
}

async fn scan_thread_occurrences(
    store: &LocalThreadStore,
    params: SearchThreadOccurrencesParams,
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
    let cursor = parse_cursor(
        params.cursor.as_deref(),
        params.thread_id,
        &params.search_term,
        params.role,
    )?;
    let matcher = LiteralMatcher::new(params.search_term.as_str());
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
    for (segment_index, segment) in lineage
        .segments()
        .iter()
        .enumerate()
        .skip(cursor_segment.unwrap_or(0))
    {
        let segment_start_ordinal = sqlite_integer(segment.start_ordinal(), "rollout ordinal")?;
        let next_rollout_ordinal = if Some(segment_index) == cursor_segment {
            cursor
                .as_ref()
                .map_or(0, |cursor| cursor.next_rollout_ordinal)
        } else {
            segment_start_ordinal
        };
        let end_rollout_ordinal = segment
            .end_ordinal()
            .map(|ordinal| sqlite_integer(ordinal, "rollout ordinal"))
            .transpose()?
            .unwrap_or(i64::MAX);
        // Filter by kind before looking up turn metadata for each item in this ordinal range.
        // Older writers can leave the indexed kind empty.
        let mut rows = sqlx::query(
            r#"
SELECT
    items.turn_id,
    items.item_id,
    items.rollout_ordinal,
    items.updated_at_ordinal,
    items.item_json,
    turns.rollout_ordinal AS turn_rollout_ordinal
FROM thread_items AS items
JOIN thread_turns AS turns
  ON turns.thread_id = items.thread_id
 AND turns.turn_id = items.turn_id
WHERE items.thread_id = ?
  AND (items.item_type IN ('userMessage', 'agentMessage') OR items.item_type = '')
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
  AND turns.rollout_ordinal < ?
ORDER BY items.rollout_ordinal ASC
        "#,
        )
        .bind(segment.rollout_id().to_string())
        .bind(params.role != Some(ThreadSearchRole::Assistant))
        .bind(params.role != Some(ThreadSearchRole::User))
        .bind(next_rollout_ordinal)
        .bind(end_rollout_ordinal)
        .bind(segment_start_ordinal)
        .bind(end_rollout_ordinal)
        .fetch(pool);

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
            let first_occurrence_index =
                row_cursor.map_or(0, |cursor| cursor.next_visible_occurrence_index);
            // Older cursors and replaced item snapshots resume by occurrence count.
            let position = row_cursor
                .and_then(|cursor| cursor.position.as_ref())
                .filter(|position| {
                    position.rollout_id == segment.rollout_id()
                        && position.updated_at_ordinal == row.updated_at_ordinal
                        && text.is_char_boundary(position.byte_offset)
                });
            let (start, skip) = position.map_or((0, first_occurrence_index), |position| {
                (position.byte_offset, 0)
            });
            let remaining = params.page_size - count;
            let mut matches =
                matcher.find_ranges(&text[start..], skip, remaining.saturating_add(1));
            if matches.len() > remaining {
                let next = &matches[remaining];
                next_cursor = Some(serialize_cursor_for_search(SearchCursor {
                    thread_id: params.thread_id,
                    search_term: params.search_term.clone(),
                    role: params.role,
                    next_rollout_ordinal: row.rollout_ordinal,
                    next_visible_occurrence_index: first_occurrence_index.saturating_add(remaining),
                    position: Some(SearchPosition {
                        rollout_id: segment.rollout_id(),
                        updated_at_ordinal: row.updated_at_ordinal,
                        byte_offset: start + next.start,
                    }),
                })?);
                matches.truncate(remaining);
            }
            count += matches.len();
            if let Some(items) = excerpts.as_deref_mut()
                && !matches.is_empty()
            {
                let first = items.len();
                items.extend(matches.into_iter().map(|matched| {
                    occurrence_in_item(
                        &row.turn_id,
                        &row.item_id,
                        role,
                        &text,
                        start + matched.start..start + matched.end,
                        "",
                    )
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
            return Ok(ThreadOccurrenceCountPage { count, next_cursor });
        }
    }

    Ok(ThreadOccurrenceCountPage {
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
    let mut items = Vec::new();
    let page = scan_legacy_turn_occurrences(turns, params, turn_cursor, Some(&mut items))?;
    Ok(ThreadOccurrenceSearchPage {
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
    scan_legacy_turn_occurrences(turns, params, turn_cursor, None)
}

fn scan_legacy_turn_occurrences(
    turns: &[Turn],
    params: &SearchThreadOccurrencesParams,
    turn_cursor: impl Fn(usize) -> ThreadStoreResult<String>,
    mut excerpts: Option<&mut Vec<StoredThreadOccurrence>>,
) -> ThreadStoreResult<ThreadOccurrenceCountPage> {
    validate_search(params)?;
    let mut resume: Option<LegacySearchCursor> = params
        .cursor
        .as_deref()
        .map(|raw| {
            serde_json::from_str(raw).map_err(|_| invalid_cursor("invalid legacy occurrence"))
        })
        .transpose()?;
    if resume.as_ref().is_some_and(|c| {
        c.thread_id != params.thread_id
            || c.search_term != params.search_term
            || c.role != params.role
    }) {
        return Err(invalid_cursor("different legacy search"));
    }
    let start_turn = resume.as_ref().map_or(0, |c| c.turn_index);
    let start_item = resume.as_ref().map_or(0, |c| c.item_index);
    if let Some(cursor) = &resume {
        let turn = turns
            .get(start_turn)
            .ok_or_else(|| invalid_cursor("legacy turn changed"))?;
        if cursor.turn_cursor != turn_cursor(start_turn)?
            || !turn
                .items
                .get(start_item)
                .is_some_and(|item| item.id() == cursor.item_id)
        {
            return Err(invalid_cursor("legacy search anchor changed"));
        }
    }
    let matcher = LiteralMatcher::new(&params.search_term);
    let include_users = params.role != Some(ThreadSearchRole::Assistant);
    let include_answers = params.role != Some(ThreadSearchRole::User);
    let mut count = 0;
    for (index, turn) in turns.iter().enumerate().skip(start_turn) {
        let mut anchor = None;
        let final_answer = if include_answers {
            final_legacy_answer(turn)
        } else {
            None
        };
        let first = if index == start_turn { start_item } else { 0 };
        for (item_index, item) in turn.items.iter().enumerate().skip(first) {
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
            let skip = cursor.as_ref().map_or(0, |c| c.occurrence);
            let remaining = params.page_size - count;
            let ranges = matcher.find_ranges(&text, skip, remaining.saturating_add(1));
            if ranges.is_empty() {
                if cursor.is_some() {
                    return Err(invalid_cursor("legacy match changed"));
                }
                continue;
            }
            let more = ranges.len() > remaining;
            count += ranges.len().min(remaining);
            if excerpts.is_some() || more {
                let anchor = match &anchor {
                    Some(anchor) => anchor,
                    None => anchor.insert(turn_cursor(index)?),
                };
                if let Some(items) = excerpts.as_deref_mut() {
                    items.extend(ranges.into_iter().take(remaining).map(|matched| {
                        occurrence_in_item(&turn.id, item.id(), role, &text, matched, anchor)
                    }));
                }
                if more {
                    let cursor = LegacySearchCursor {
                        thread_id: params.thread_id,
                        search_term: params.search_term.clone(),
                        role: params.role,
                        turn_index: index,
                        item_index,
                        turn_cursor: anchor.clone(),
                        item_id: item.id().to_string(),
                        occurrence: skip + remaining,
                    };
                    return Ok(ThreadOccurrenceCountPage {
                        count,
                        next_cursor: Some(
                            serde_json::to_string(&cursor).map_err(thread_history_error)?,
                        ),
                    });
                }
            }
        }
    }
    Ok(ThreadOccurrenceCountPage {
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
    cursor: Option<&str>,
    thread_id: ThreadId,
    search_term: &str,
    role: Option<ThreadSearchRole>,
) -> ThreadStoreResult<Option<SearchCursor>> {
    let Some(cursor) = cursor else {
        return Ok(None);
    };
    let cursor_value: SearchCursor =
        serde_json::from_str(cursor).map_err(|_| invalid_cursor(cursor))?;
    if cursor_value.thread_id != thread_id
        || cursor_value.search_term != search_term
        || cursor_value.role != role
        || cursor_value.next_rollout_ordinal < 0
    {
        return Err(invalid_cursor(cursor));
    }
    Ok(Some(cursor_value))
}

fn serialize_cursor_for_search(cursor: SearchCursor) -> ThreadStoreResult<String> {
    serde_json::to_string(&cursor).map_err(thread_history_error)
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

struct LiteralMatcher {
    ascii_needle: Option<String>,
    pattern: Vec<char>,
    prefix: Vec<usize>,
}

fn fold_char(character: char) -> impl Iterator<Item = char> {
    // Rust's lowercase mappings can cover newer Unicode characters than the folding tables.
    character.to_lowercase().default_case_fold()
}

impl LiteralMatcher {
    fn new(needle: &str) -> Self {
        let folded_needle: String = needle.chars().flat_map(fold_char).collect();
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
            ascii_needle: folded_needle.is_ascii().then_some(folded_needle),
            pattern,
            prefix,
        }
    }

    fn find_ranges(
        &self,
        text: &str,
        mut skip: usize,
        limit: usize,
    ) -> Vec<std::ops::Range<usize>> {
        if limit == 0 {
            return Vec::new();
        }
        if text.is_ascii() {
            let Some(needle) = &self.ascii_needle else {
                return Vec::new();
            };
            if needle.len() > text.len() {
                return Vec::new();
            }
            return text
                .to_ascii_lowercase()
                .match_indices(needle)
                .skip(skip)
                .take(limit)
                .map(|(start, matched)| start..start + matched.len())
                .collect();
        }

        // A match can begin in the middle of a folded source character.
        let mut starts = VecDeque::new();
        let mut length = 0;
        let mut matches = Vec::new();
        for (offset, character) in text.char_indices() {
            for folded in fold_char(character) {
                if starts.len() == self.pattern.len() {
                    starts.pop_front();
                }
                starts.push_back(offset);
                while length > 0 && self.pattern[length] != folded {
                    length = self.prefix[length - 1];
                }
                length += usize::from(self.pattern[length] == folded);
                if length == self.pattern.len() {
                    if skip == 0 {
                        matches.push(starts[0]..offset + character.len_utf8());
                        if matches.len() == limit {
                            return matches;
                        }
                    } else {
                        skip -= 1;
                    }
                    length = 0;
                    // A match ending inside a fold consumes the entire original character.
                    break;
                }
            }
        }
        matches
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
    fn folded_query_matches_non_overlapping_ascii_ranges_up_to_the_limit() {
        let matcher = LiteralMatcher::new("ß");
        assert_eq!(matcher.find_ranges("XsSsSsS", 0, 2), [1..3, 3..5]);
        assert!(matcher.find_ranges("s", 0, 1).is_empty());
        let matcher = LiteralMatcher::new("海");
        assert!(matcher.find_ranges("Sea", 0, 1).is_empty());
        assert_eq!(matcher.find_ranges("A海", 0, 1), [1..4]);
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
