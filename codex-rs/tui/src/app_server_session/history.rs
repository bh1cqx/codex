//! Bounded app-server transcript loading for resume, fork, and transcript views.

use codex_app_server_protocol::ThreadItem;
use codex_app_server_protocol::ThreadItemEntry;
use codex_app_server_protocol::ThreadItemsListPage;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::collections::HashMap;
use std::collections::HashSet;
use std::path::Path;

use super::AppServerSession;
use crate::AppServerTarget;
use crate::history_cell::HistoryRenderMode;
use crate::legacy_core::config::Config;
use crate::terminal_capabilities::resize_reflow_max_rows;
use crate::thread_transcript::RawReasoningVisibility;
use crate::thread_transcript::thread_items_to_transcript_cells;
use codex_app_server_client::AppServerClient;
use codex_app_server_client::TypedRequestError;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::Thread;
use codex_app_server_protocol::ThreadHistoryMode;
use codex_app_server_protocol::ThreadItemPayload;
use codex_app_server_protocol::ThreadItemsListCursor;
use codex_app_server_protocol::ThreadItemsListParams;
use codex_app_server_protocol::ThreadItemsListResponse;
use codex_app_server_protocol::ThreadRevertParams;
use codex_app_server_protocol::ThreadRevertResponse;
use codex_app_server_protocol::ThreadStatus;
use codex_app_server_protocol::ThreadTurnStartRange;
use codex_app_server_protocol::ThreadTurnsListPage;
use codex_app_server_protocol::ThreadTurnsListParams;
use codex_app_server_protocol::Turn;
use codex_app_server_protocol::TurnItemsView;
use codex_app_server_protocol::TurnStatus;
use codex_app_server_protocol::TurnsPage;
use codex_protocol::ThreadId;
use codex_thread_store::TurnErrorProjection;
use color_eyre::eyre::Result;
use color_eyre::eyre::WrapErr;
use color_eyre::eyre::ensure;
use tokio_util::task::AbortOnDropHandle;

pub(crate) const INITIAL_HISTORY_TURN_LIMIT: u32 = 5;
const HISTORY_TURN_PAGE_LIMIT: u32 = 100;
pub(crate) const HISTORY_ITEM_PAGE_LIMIT: u32 = 100;
pub(crate) const HISTORY_ITEM_SCAN_LIMIT: usize = 4 * HISTORY_ITEM_PAGE_LIMIT as usize;
const VIEWPORT_PAGE_LIMIT: usize =
    HISTORY_ITEM_SCAN_LIMIT.div_ceil(HISTORY_ITEM_PAGE_LIMIT as usize);

#[derive(Clone, Copy)]
pub(crate) struct TurnPageQuery {
    pub(crate) direction: SortDirection,
    pub(crate) started_at_range: Option<ThreadTurnStartRange>,
}

impl TurnPageQuery {
    pub(crate) fn matches_start(self, started_at: Option<i64>) -> bool {
        self.started_at_range
            .is_none_or(|range| range.matches(started_at))
    }
}

impl From<SortDirection> for TurnPageQuery {
    fn from(direction: SortDirection) -> Self {
        Self {
            direction,
            started_at_range: None,
        }
    }
}

pub(super) struct SavedTurnPaging {
    target: AppServerTarget,
    max_rows: u32,
    max_omitted_rows: u32,
    unsupported_fields: HashSet<&'static str>,
}

#[derive(Debug, thiserror::Error)]
#[error("some messages may be missing. Try /export again.")]
pub(crate) struct IncompleteExport;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum HistoryHydrationScope<'a> {
    Initial,
    /// Initial history on the scoped handle returned by prepare_thread_resume.
    PreparedCloud,
    VisibleCloud,
    CloudRecovery {
        anchor: Option<&'a str>,
        streamed_turns: &'a [&'a str],
        known_items: Option<&'a HashSet<&'a str>>,
        require_complete: bool,
        scan_beyond_viewport: bool,
    },
    Complete,
    /// Load all turns and items and reject known gaps before exporting the conversation.
    Export,
    /// Include older turns that have no items.
    FullTranscript,
    ThroughTurn(&'a str),
}

/// Limits initial hydration independently from the number of items retained by later paging.
struct HistoryLoadBudget {
    rows: Option<usize>,
    items: Option<usize>,
}

impl HistoryLoadBudget {
    fn new(
        scope: HistoryHydrationScope<'_>,
        local_settings: Option<&crate::local_settings::LocalSettings>,
        terminal_height: u16,
    ) -> Self {
        use HistoryHydrationScope::CloudRecovery;
        use HistoryHydrationScope::Initial;
        use HistoryHydrationScope::PreparedCloud;
        use HistoryHydrationScope::VisibleCloud;

        let transcript_mode = local_settings.map(|settings| settings.transcript_mode);
        if matches!(scope, CloudRecovery { .. } | VisibleCloud)
            || (matches!(scope, Initial | PreparedCloud)
                && transcript_mode.is_some_and(crate::transcript_mode::TranscriptMode::is_owned))
        {
            // A few screenfuls cover the first viewport and nearby reading without coupling
            // owned history to terminal scrollback settings, including unlimited scrollback.
            return Self {
                rows: if matches!(
                    scope,
                    CloudRecovery {
                        scan_beyond_viewport: true,
                        ..
                    }
                ) {
                    None
                } else {
                    Some(usize::from(terminal_height.max(/*other*/ 1)) * 3)
                },
                items: Some(HISTORY_ITEM_SCAN_LIMIT),
            };
        }
        let rows = local_settings
            .and_then(|settings| resize_reflow_max_rows(settings.terminal_resize_reflow()));
        let items = match (scope, local_settings, rows) {
            (HistoryHydrationScope::Complete | HistoryHydrationScope::FullTranscript, _, _)
            | (HistoryHydrationScope::Export, _, _)
            | (HistoryHydrationScope::ThroughTurn(_) | CloudRecovery { .. } | VisibleCloud, _, _)
            | (Initial | PreparedCloud, Some(_), None) => None,
            (Initial | PreparedCloud, Some(_), Some(max_rows)) => {
                Some(max_rows.saturating_add(HISTORY_ITEM_SCAN_LIMIT))
            }
            (Initial | PreparedCloud, None, _) => Some(HISTORY_ITEM_PAGE_LIMIT as usize),
        };
        Self { rows, items }
    }

    fn next_page_size(&self, rendered_rows: usize, scanned_items: usize) -> Option<u32> {
        let remaining_rows = self.rows.map(|budget| budget.saturating_sub(rendered_rows));
        let remaining_items = self
            .items
            .map(|budget| budget.saturating_sub(scanned_items));
        if remaining_rows == Some(0) || remaining_items == Some(0) {
            return None;
        }
        let limit = remaining_items
            .unwrap_or(HISTORY_ITEM_PAGE_LIMIT as usize)
            .min(HISTORY_ITEM_PAGE_LIMIT as usize);
        // After the first page, hidden items must not reduce requests to one item.
        let limit = if scanned_items != 0 {
            limit
        } else {
            limit.min(remaining_rows.unwrap_or(limit))
        };
        Some(limit as u32)
    }
}

pub(crate) fn thread_items_page_params(
    thread_id: ThreadId,
    turn_id: Option<&str>,
    cursor: Option<String>,
    limit: u32,
) -> ThreadItemsListParams {
    ThreadItemsListParams {
        thread_id: thread_id.to_string(),
        defer_images: false,
        omit_audio_data: false,
        turn_id: turn_id.map(str::to_string),
        cursor: cursor.map(ThreadItemsListCursor::Opaque),
        limit: Some(limit),
        sort_direction: Some(SortDirection::Desc),
        defer_output: None,
    }
}

fn advancing_cursor(
    current: Option<&str>,
    next: Option<String>,
    seen_cursors: &mut HashSet<String>,
) -> Option<String> {
    if let Some(current) = current {
        seen_cursors.insert(current.to_string());
    }
    next.filter(|next| seen_cursors.insert(next.clone()))
}

fn recovery_cursor(
    current: Option<&str>,
    next: Option<String>,
    seen_cursors: &mut HashSet<String>,
    incomplete: &mut bool,
) -> Option<String> {
    let continued = next.is_some();
    let next = advancing_cursor(current, next, seen_cursors);
    *incomplete |= continued && next.is_none();
    next
}

fn prepend_older_turns(turns: &mut Vec<Turn>, mut older: Vec<Turn>) {
    let mut new_ids: HashSet<_> = older.iter().map(|turn| turn.id.clone()).collect();
    for known in turns.iter() {
        new_ids.remove(&known.id);
    }
    older.retain(|turn| new_ids.remove(&turn.id));
    turns.splice(0..0, older.into_iter().rev());
}

// Turn metadata can extend before the loaded item window. Inside the window an empty
// terminal turn is genuinely itemless and its notice is ready to replay.
fn mark_loaded_notices(turns: &mut [Turn], state: &mut ThreadHistoryPagination) {
    let mut in_window = state.next_item_cursor.is_none();
    if in_window && state.preloaded && !state.incomplete && state.next_turn_cursor.is_some() {
        // An empty held page requests older metadata after the last item.
        state.next_item_cursor = Some(String::new());
        state.held_items = Some(ThreadItemsListResponse {
            data: Vec::new(),
            next_cursor: None,
            backwards_cursor: None,
        });
    }
    for turn in turns {
        in_window |= !turn.items.is_empty();
        if in_window
            && (turn.status == TurnStatus::Interrupted
                || crate::stream_retry::turn_has_eof(turn)
                || (state.preloaded && turn.status == TurnStatus::Failed))
            && turn.items_view == TurnItemsView::NotLoaded
        {
            turn.items_view = TurnItemsView::Summary;
        }
    }
}

#[derive(Clone, derive_more::Debug, Default)]
#[debug("ThreadHistoryPagination(..)")]
pub(crate) struct ThreadHistoryPagination {
    pub(super) history_mode: ThreadHistoryMode,
    next_turn_cursor: Option<String>,
    next_item_cursor: Option<String>,
    preloaded: bool,
    /// Bound automatic reads even when every item on the next page is filtered out.
    viewport_pages: usize,
    /// A viewport request may be deferred, but never waits for more metadata on the UI thread.
    viewport_only: bool,
    /// A suffix awaiting its turn metadata or the start of a possible voice handoff.
    held_items: Option<ThreadItemsListResponse>,
    seen_turn_cursors: HashSet<String>,
    seen_item_cursors: HashSet<String>,
    loading_older: bool,
    /// Completed response for the current cursor awaiting projection in its conversation.
    deferred_page: Option<Result<ThreadItemsListResponse, String>>,
    incomplete: bool,
}

fn leading_prompt(page: &ThreadItemsListResponse) -> Option<&str> {
    let id = &page.data.first()?.turn_id;
    let mut turn = page.data.iter().filter(|e| e.turn_id == *id);
    turn.any(|e| matches!(e.item.payload, ThreadItemPayload::UserMessage { .. }))
        .then_some(id)
}

// A typed steer can follow a voice handoff. Read to the next turn
// before spending a request to verify the first item.
fn prompt_to_check(page: &ThreadItemsListResponse) -> Option<&str> {
    let id = leading_prompt(page)?;
    (page.next_cursor.is_none() || page.data.last()?.turn_id != id).then_some(id)
}

#[derive(Default)]
pub(crate) struct CloudSteerReceipts {
    pub(crate) confirmed: Vec<String>,
    pub(crate) checked_turns: HashSet<String>,
    pub(crate) ambiguous_turns: HashSet<String>,
}

impl AppServerSession {
    pub(crate) async fn revert_thread(
        &mut self,
        thread_id: ThreadId,
        before_turn_id: String,
    ) -> std::result::Result<ThreadRevertResponse, codex_app_server_client::TypedRequestError> {
        let request_id = self.next_request_id();
        self.request_handle
            .request_typed(ClientRequest::ThreadRevert {
                request_id,
                params: ThreadRevertParams {
                    thread_id: thread_id.to_string(),
                    before_turn_id,
                },
            })
            .await
    }

    /// A revert cuts the rollout in recording order. Even an earlier turn can lose
    /// a late result, so only keep loaded items present in the surviving suffix.
    pub(crate) async fn refresh_reverted_history(
        &mut self,
        thread_id: ThreadId,
        response: &ThreadRevertResponse,
        retained_turns: &mut [Turn],
    ) -> Result<()> {
        let mut loaded = HashMap::new();
        for (index, turn) in retained_turns.iter().enumerate() {
            for item in &turn.items {
                loaded.insert((turn.id.as_str(), item.id()), index);
            }
        }
        let mut surviving = vec![Vec::new(); retained_turns.len()];
        let mut remaining = loaded.len();
        let mut cursor = response.items_backwards_cursor.clone();
        while remaining > 0 && cursor.is_some() {
            let limit = remaining.min(HISTORY_ITEM_PAGE_LIMIT as usize) as u32;
            let page = self
                .thread_items_page(thread_id, /*turn_id*/ None, cursor, limit)
                .await?;
            if page.data.is_empty() {
                break;
            }
            remaining = remaining.saturating_sub(page.data.len());
            cursor = page.next_cursor;
            for entry in page.data {
                if let Some(index) = loaded.get(&(entry.turn_id.as_str(), entry.item.id())) {
                    surviving[*index].push(ThreadItem::try_from(entry)?);
                }
            }
        }
        for (turn, mut items) in retained_turns.iter_mut().zip(surviving) {
            items.reverse();
            let is_prompt =
                |item: &&ThreadItem| matches!(item.payload, ThreadItemPayload::UserMessage { .. });
            if !turn
                .items
                .iter()
                .filter(is_prompt)
                .map(ThreadItem::id)
                .eq(items.iter().filter(is_prompt).map(ThreadItem::id))
            {
                color_eyre::eyre::bail!("retained prompts no longer match the reverted thread");
            }
            turn.items = items;
        }
        // Older cursors in the retained prefix remain valid. If the entire displayed window
        // disappeared, resume paging at the replacement history's end instead.
        if retained_turns.iter().all(|turn| turn.items.is_empty()) {
            self.history_pagination.insert(
                thread_id,
                ThreadHistoryPagination {
                    history_mode: ThreadHistoryMode::Paginated,
                    next_turn_cursor: response.turns_backwards_cursor.clone(),
                    next_item_cursor: response.items_backwards_cursor.clone(),
                    ..ThreadHistoryPagination::default()
                },
            );
        } else if let Some(page) = self.history_pagination.get_mut(&thread_id) {
            page.loading_older = false;
            page.viewport_only = false;
            page.deferred_page = None;
        }
        Ok(())
    }

    /// A recovery snapshot is complete only after all item and turn metadata pages are exhausted.
    pub(crate) fn recovery_history_complete(&self, thread_id: ThreadId) -> bool {
        self.history_pagination.get(&thread_id).is_some_and(|page| {
            !page.incomplete && page.next_item_cursor.is_none() && page.next_turn_cursor.is_none()
        })
    }

    pub(crate) fn pages_on_demand(&self, id: Option<ThreadId>) -> bool {
        id.and_then(|id| self.history_pagination.get(&id))
            .is_some_and(|p| p.preloaded)
    }

    pub(crate) fn has_older_history(&self, thread_id: ThreadId) -> bool {
        self.history_pagination
            .get(&thread_id)
            .is_some_and(|p| p.next_item_cursor.is_some())
    }

    pub(crate) fn history_pagination(
        &self,
        thread_id: ThreadId,
    ) -> Option<ThreadHistoryPagination> {
        self.history_pagination.get(&thread_id).cloned()
    }

    pub(crate) fn restore_history_pagination(
        &mut self,
        thread_id: ThreadId,
        page: Option<ThreadHistoryPagination>,
    ) {
        if let Some(mut page) = page {
            page.loading_older = false;
            page.viewport_only &= page.deferred_page.is_some();
            self.history_pagination.insert(thread_id, page);
        } else {
            self.history_pagination.remove(&thread_id);
        }
    }

    pub(crate) fn older_item_cursor(&self, thread_id: ThreadId) -> Option<&str> {
        self.history_pagination
            .get(&thread_id)
            .filter(|page| page.held_items.is_none())
            .and_then(|page| page.next_item_cursor.as_deref())
    }

    /// Reading further back to verify a reconnect doesn't render those older rows.
    /// Keep the existing pager. Return true when trimming a complete snapshot, so the
    /// caller doesn't merge back obsolete saved turns that aren't on the server.
    pub(crate) fn preserve_rendered_history_boundary(
        &self,
        id: ThreadId,
        saved: &[Turn],
        seen: &HashSet<String>,
        fresh: &mut [Turn],
        metadata: &mut super::AttachmentMetadata,
    ) -> bool {
        let (Some(new), Some(page)) = (&mut metadata.pagination, self.history_pagination.get(&id))
        else {
            return false;
        };
        let boundary = saved
            .iter()
            .find_map(|turn| turn.items.first().map(|item| (&turn.id, item.id())));
        let Some((index, offset)) = fresh.iter().enumerate().find_map(|(i, turn)| {
            turn.items
                .iter()
                .position(|item| match boundary {
                    Some(saved) => (&turn.id, item.id()) == saved,
                    None => seen.contains(item.id()),
                })
                .map(|offset| (i, offset))
        }) else {
            return false;
        };
        let unseen_notice = page.preloaded
            && page.next_item_cursor.is_some()
            && fresh[..index].iter().any(|t| {
                matches!(t.status, TurnStatus::Failed | TurnStatus::Interrupted)
                    && !saved
                        .iter()
                        .any(|s| s.id == t.id && s.items_view != TurnItemsView::NotLoaded)
            });
        if !unseen_notice && offset == 0 && fresh[..index].iter().all(|turn| turn.items.is_empty())
        {
            return false;
        }
        for turn in &mut fresh[..index] {
            turn.items.clear();
            turn.items_view = TurnItemsView::NotLoaded;
        }
        fresh[index].items.drain(..offset);
        let exhausted = new.next_item_cursor.is_none();
        new.clone_from(page);
        exhausted
    }

    pub(crate) fn begin_viewport_fill(&mut self, id: ThreadId) -> Option<(String, Option<String>)> {
        let page = self.history_pagination.get(&id)?;
        let held = page.held_items.as_ref();
        if page.viewport_pages >= VIEWPORT_PAGE_LIMIT
            || page.deferred_page.is_some()
            || held.is_some_and(|held| page.viewport_pages == 0 || held.data.is_empty())
        {
            return None;
        }
        let cursor = self.begin_older_history_page(id)?;
        let page = self.history_pagination.get_mut(&id)?;
        page.viewport_pages += 1;
        page.viewport_only = true;
        let turn = page.held_items.as_ref().and_then(prompt_to_check);
        Some((cursor, turn.map(str::to_owned)))
    }

    pub(crate) fn begin_older_history_page(&mut self, thread_id: ThreadId) -> Option<String> {
        let page = self.history_pagination.get_mut(&thread_id)?;
        if page.loading_older {
            return None;
        }
        let cursor = page.next_item_cursor.clone()?;
        page.deferred_page = None;
        page.loading_older = true;
        Some(cursor)
    }

    pub(crate) fn stage_preloaded_items(&mut self, id: ThreadId) {
        if let Some(page) = self.history_pagination.get_mut(&id)
            && !page.loading_older
            && page.deferred_page.is_none()
            && let Some(held) = &page.held_items
        {
            // A canceled projection cannot complete a later attempt.
            page.next_item_cursor = Some(uuid::Uuid::new_v4().to_string());
            page.deferred_page = Some(Ok(held.clone()));
        }
    }

    pub(crate) fn defer_history_page(
        &mut self,
        id: ThreadId,
        result: Result<ThreadItemsListResponse, String>,
    ) {
        if let Some(page) = self.history_pagination.get_mut(&id) {
            page.loading_older = false;
            page.deferred_page = Some(result);
        }
    }

    pub(crate) fn take_deferred_history_page(
        &mut self,
        id: ThreadId,
    ) -> Option<(String, Result<ThreadItemsListResponse, String>)> {
        let result = self.history_pagination.get_mut(&id)?.deferred_page.take()?;
        let cursor = self.begin_older_history_page(id)?;
        Some((cursor, result))
    }

    /// Match a completion to the page still pending for this thread, before interpreting its result.
    pub(crate) fn is_older_history_page_pending(&self, thread_id: ThreadId, cursor: &str) -> bool {
        self.pending_older_history_cursor(thread_id) == Some(cursor)
    }

    pub(crate) fn pending_older_history_cursor(&self, thread_id: ThreadId) -> Option<&str> {
        self.history_pagination
            .get(&thread_id)
            .filter(|page| page.loading_older)
            .and_then(|page| page.next_item_cursor.as_deref())
    }

    pub(crate) fn cancel_older_history_page(&mut self, thread_id: ThreadId, cursor: &str) {
        if let Some(page) = self.history_pagination.get_mut(&thread_id)
            && page.next_item_cursor.as_deref() == Some(cursor)
        {
            page.loading_older = false;
            page.viewport_only = false;
        }
    }

    pub(crate) async fn apply_older_history_page(
        &mut self,
        thread_id: ThreadId,
        cursor: &str,
        page: ThreadItemsListResponse,
        turns: &mut Vec<Turn>,
    ) -> Result<Vec<(String, ThreadItemPayload)>> {
        if !self.is_older_history_page_pending(thread_id, cursor) {
            return Ok(Vec::new());
        }
        let Some(mut state) = self.history_pagination.get(&thread_id).cloned() else {
            return Ok(Vec::new());
        };
        if !state.viewport_only
            && let Some(held) = state.held_items.take()
        {
            if held.data.is_empty()
                && let Some(cursor) = state.next_turn_cursor.take()
            {
                self.prepend_metadata(thread_id, cursor, &mut state, turns)
                    .await?;
            }
            state.next_item_cursor = None;
        }
        // Never wait for more turn metadata on an automatic draw.
        let max_pages = if state.viewport_only { 0 } else { usize::MAX };
        let items = self
            .merge_thread_item_page(thread_id, page, &mut state, turns, max_pages)
            .await?;
        mark_loaded_notices(turns, &mut state);
        state.viewport_only = false;
        state.loading_older = false;
        self.history_pagination.insert(thread_id, state);
        Ok(items)
    }

    pub(crate) async fn preview_items_page(
        &mut self,
        mut params: ThreadItemsListParams,
    ) -> std::io::Result<ThreadItemsListPage<Vec<ThreadItem>>> {
        let compact_media = crate::session_export_command::same_history_build(self);
        params.defer_images = compact_media;
        params.omit_audio_data = compact_media;
        let request_id = self.next_request_id();
        let page: ThreadItemsListPage<Vec<ThreadItemEntry<Value>>> = self
            .request_handle
            .request_typed(ClientRequest::ThreadItemsList { request_id, params })
            .await
            .map_err(std::io::Error::other)?;
        let data = page
            .data
            .into_iter()
            .map(|mut entry| {
                if compact_media {
                    crate::project_saved_export_media(&entry.turn_id, &mut entry.item)
                        .map_err(std::io::Error::other)?;
                }
                Ok(serde_json::from_value(entry.item)?)
            })
            .collect::<std::io::Result<_>>()?;
        Ok(ThreadItemsListPage {
            data,
            next_cursor: page.next_cursor,
            backwards_cursor: page.backwards_cursor,
        })
    }

    pub(crate) async fn thread_items_page(
        &mut self,
        thread_id: ThreadId,
        turn_id: Option<&str>,
        cursor: Option<String>,
        limit: u32,
    ) -> Result<ThreadItemsListResponse> {
        let request_id = self.next_request_id();
        self.request_handle
            .request_typed(ClientRequest::ThreadItemsList {
                request_id,
                params: thread_items_page_params(thread_id, turn_id, cursor, limit),
            })
            .await
            .wrap_err("failed to load a bounded thread item page")
    }

    /// Collect receipts and check whether the viewport includes the entire interrupted turn.
    /// Items from different turns can interleave, so an older turn alone cannot prove coverage.
    pub(crate) async fn check_cloud_interrupted_turn(
        &mut self,
        thread_id: ThreadId,
        turn: &Turn,
        history_complete: bool,
        receipts: &mut CloudSteerReceipts,
    ) -> Result<bool> {
        let mut record = |item: &ThreadItemPayload| {
            if let ThreadItemPayload::UserMessage { client_id, .. } = item {
                match client_id {
                    Some(id) => receipts.confirmed.push(id.clone()),
                    None => {
                        receipts.ambiguous_turns.insert(turn.id.clone());
                    }
                }
            }
        };
        // Keep receipt evidence even if we later trim these rows for display.
        for item in turn.item_payloads() {
            record(item);
        }
        if history_complete {
            receipts.checked_turns.insert(turn.id.clone());
            return Ok(true);
        }
        let mut loaded = turn.items.iter().rev();
        let mut matches = true;
        let mut cursor = None;
        let mut seen = HashSet::new();
        for _ in 0..HISTORY_ITEM_SCAN_LIMIT.div_ceil(HISTORY_ITEM_PAGE_LIMIT as usize) {
            let page = self
                .thread_items_page(thread_id, Some(&turn.id), cursor, HISTORY_ITEM_PAGE_LIMIT)
                .await?;
            for entry in page.data {
                record(&entry.item.payload);
                matches &= loaded.next().is_some_and(|row| row.id() == entry.item.id());
            }
            let Some(next) = page.next_cursor else {
                receipts.checked_turns.insert(turn.id.clone());
                return Ok(matches && loaded.next().is_none());
            };
            if next.is_empty() || !seen.insert(next.clone()) {
                break;
            }
            cursor = Some(next);
        }
        Ok(false)
    }

    pub(crate) fn thread_turns_page(
        &mut self,
        thread_id: ThreadId,
        cursor: Option<String>,
        limit: u32,
    ) -> impl Future<Output = Result<TurnsPage>> + use<> {
        self.thread_turns_page_with_view(thread_id, cursor, limit, TurnItemsView::NotLoaded)
    }

    pub(crate) fn thread_turns_page_with_view(
        &mut self,
        thread_id: ThreadId,
        cursor: Option<String>,
        limit: u32,
        items_view: TurnItemsView,
    ) -> impl Future<Output = Result<TurnsPage>> + use<> {
        self.read_turns_page(thread_id, cursor, limit, items_view)
    }

    pub(crate) fn with_saved_turn_target(mut self, target: AppServerTarget) -> Self {
        if matches!(self.connection_owner, Some(AppServerClient::Remote(_))) {
            self.saved_turn_paging = Some(SavedTurnPaging {
                target,
                max_rows: HISTORY_TURN_PAGE_LIMIT,
                max_omitted_rows: HISTORY_TURN_PAGE_LIMIT,
                unsupported_fields: HashSet::new(),
            });
        }
        self
    }

    pub(crate) fn can_reconnect_saved_turn_read(&self) -> bool {
        self.saved_turn_paging.is_some()
    }

    pub(crate) async fn read_saved_turn_page<Row: DeserializeOwned>(
        &mut self,
        id: ThreadId,
        cursor: Option<String>,
        requested: u32,
        mut query: TurnPageQuery,
        mode: ThreadHistoryMode,
        errors: TurnErrorProjection<'_>,
    ) -> Result<ThreadTurnsListPage<Vec<Row>>> {
        let (mut field, mut filter) = match errors {
            TurnErrorProjection::All => (None, None),
            TurnErrorProjection::Omit => (Some("omitErrors"), None),
            TurnErrorProjection::Matching(filter) => (Some("errorFilter"), Some(filter.clone())),
        };
        if let Some(paging) = &self.saved_turn_paging {
            field = field.filter(|name| !paging.unsupported_fields.contains(name));
            if paging.unsupported_fields.contains("startedAtRange") {
                query.started_at_range = None;
            }
            if let Some(filter) = &mut filter {
                if paging.unsupported_fields.contains("minDurationMs") {
                    filter.min_duration_ms = None;
                }
                if paging.unsupported_fields.contains("maxDurationMs") {
                    filter.max_duration_ms = None;
                }
            }
        }
        let mut limit = self.saved_turn_paging.as_ref().map_or(requested, |paging| {
            requested.min(if matches!(errors, TurnErrorProjection::Omit) {
                paging.max_omitted_rows
            } else {
                paging.max_rows
            })
        });
        loop {
            let projection = match (field, &filter) {
                (None, _) => TurnErrorProjection::All,
                (_, Some(filter)) => TurnErrorProjection::Matching(filter),
                _ => errors,
            };
            let error = match self
                .read_turns_page_in_order::<ThreadTurnsListPage<Vec<Row>>>(
                    id,
                    cursor.clone(),
                    limit,
                    TurnItemsView::NotLoaded,
                    query,
                    projection,
                )
                .await
            {
                Ok(page) => {
                    ensure!(
                        page.data.len() <= limit as usize,
                        "The server returned too many saved turns."
                    );
                    return Ok(page);
                }
                Err(error) => error,
            };
            let rejected = if field == Some("errorFilter")
                && let Some(filter) = &mut filter
                && filter.min_duration_ms.is_some()
                && super::rejects_field(&error, "minDurationMs")
            {
                filter.min_duration_ms = None;
                Some("minDurationMs")
            } else if field == Some("errorFilter")
                && let Some(filter) = &mut filter
                && filter.max_duration_ms.is_some()
                && super::rejects_field(&error, "maxDurationMs")
            {
                filter.max_duration_ms = None;
                Some("maxDurationMs")
            } else if query.started_at_range.is_some()
                && super::rejects_field(&error, "startedAtRange")
            {
                query.started_at_range = None;
                Some("startedAtRange")
            } else if let Some(name) = field
                && super::rejects_field(&error, name)
            {
                field = None;
                Some(name)
            } else {
                None
            };
            if let Some(name) = rejected {
                if let Some(paging) = &mut self.saved_turn_paging {
                    paging.unsupported_fields.insert(name);
                }
                continue;
            }
            if limit <= 1
                || !error
                    .downcast_ref::<TypedRequestError>()
                    .is_some_and(TypedRequestError::is_response_too_large)
            {
                return Err(error);
            }
            let Some(paging) = self.saved_turn_paging.as_mut() else {
                return Err(error);
            };
            // Remote readers close the socket on an oversized response. Retry the same cursor.
            limit /= 2;
            if matches!(errors, TurnErrorProjection::Omit) {
                paging.max_omitted_rows = limit;
            } else {
                paging.max_rows = limit;
            }
            self.resume_saved_turn_read(id, mode).await?;
        }
    }

    pub(crate) fn resume_saved_turn_batching(&mut self) {
        if let Some(paging) = &mut self.saved_turn_paging {
            paging.max_rows = HISTORY_TURN_PAGE_LIMIT;
        }
    }

    pub(crate) async fn probe_oversized_turn<Row: DeserializeOwned>(
        &mut self,
        id: ThreadId,
        cursor: Option<String>,
        direction: SortDirection,
        mode: ThreadHistoryMode,
    ) -> Result<Option<ThreadTurnsListPage<Vec<Row>>>> {
        if self
            .saved_turn_paging
            .as_ref()
            .is_none_or(|paging| paging.unsupported_fields.contains("omitErrors"))
        {
            return Ok(None);
        }
        self.resume_saved_turn_read(id, mode).await?;
        let probe = self
            .read_turns_page_in_order(
                id,
                cursor,
                1,
                TurnItemsView::NotLoaded,
                direction.into(),
                TurnErrorProjection::Omit,
            )
            .await;
        match probe {
            Err(error) if super::rejects_field(&error, "omitErrors") => Ok(None),
            result => result.map(Some),
        }
    }

    pub(crate) async fn reconnect_after_oversized_page(&mut self) -> Result<()> {
        let Some(paging) = self.saved_turn_paging.as_ref() else {
            color_eyre::eyre::bail!("Could not reconnect to the selected server.");
        };
        let client = crate::app_server_connection::connect(&paging.target)
            .await
            .wrap_err("Could not reconnect after a response exceeded the connection limit.")?;
        let AppServerClient::Remote(remote) = &client else {
            color_eyre::eyre::bail!("Could not reconnect to the selected server.");
        };
        ensure!(
            self.server_version() == remote.server_version()
                && self.server_build_commit() == remote.build_commit()
                && self.server_codex_home() == remote.codex_home(),
            "The saved session's server changed while reconnecting. Try again."
        );
        self.request_handle = client.request_handle();
        self.connection_owner = Some(client);
        Ok(())
    }

    pub(crate) async fn resume_saved_turn_read(
        &mut self,
        id: ThreadId,
        mode: ThreadHistoryMode,
    ) -> Result<()> {
        self.reconnect_after_oversized_page().await?;
        let thread = self.thread_read(id, /*include_turns*/ false).await?;
        ensure!(
            !thread.ephemeral
                && thread.history_mode == mode
                && (mode != ThreadHistoryMode::Legacy
                    || !matches!(thread.status, ThreadStatus::Active { .. })
                    || crate::session_export_command::same_history_build(self)),
            "Saved session changed while reading its turns. Try again."
        );
        Ok(())
    }

    pub(crate) fn read_turns_page<T: DeserializeOwned>(
        &mut self,
        thread_id: ThreadId,
        cursor: Option<String>,
        limit: u32,
        items_view: TurnItemsView,
    ) -> impl Future<Output = Result<T>> + use<T> {
        self.read_turns_page_in_order(
            thread_id,
            cursor,
            limit,
            items_view,
            SortDirection::Desc.into(),
            TurnErrorProjection::All,
        )
    }

    fn read_turns_page_in_order<T: DeserializeOwned>(
        &mut self,
        thread_id: ThreadId,
        cursor: Option<String>,
        limit: u32,
        items_view: TurnItemsView,
        query: TurnPageQuery,
        errors: TurnErrorProjection<'_>,
    ) -> impl Future<Output = Result<T>> + use<T> {
        let omit_errors = matches!(errors, TurnErrorProjection::Omit);
        let error_filter = match errors {
            TurnErrorProjection::Matching(filter) => Some(filter.clone()),
            TurnErrorProjection::All | TurnErrorProjection::Omit => None,
        };
        let request_id = self.next_request_id();
        let handle = self.request_handle();
        async move {
            handle
                .request_typed(ClientRequest::ThreadTurnsList {
                    request_id,
                    params: ThreadTurnsListParams {
                        thread_id: thread_id.to_string(),
                        defer_tool_output: false,
                        defer_images: false,
                        omit_audio_data: false,
                        omit_errors,
                        error_filter,
                        started_at_range: query.started_at_range,
                        cursor,
                        limit: Some(limit),
                        sort_direction: Some(query.direction),
                        items_view: Some(items_view),
                    },
                })
                .await
                .wrap_err("failed to load a bounded thread history page")
        }
    }

    async fn prepend_metadata(
        &mut self,
        thread_id: ThreadId,
        cursor: String,
        state: &mut ThreadHistoryPagination,
        turns: &mut Vec<Turn>,
    ) -> Result<()> {
        let page = self
            .thread_turns_page(thread_id, Some(cursor.clone()), HISTORY_TURN_PAGE_LIMIT)
            .await?;
        state.next_turn_cursor = recovery_cursor(
            Some(&cursor),
            page.next_cursor,
            &mut state.seen_turn_cursors,
            &mut state.incomplete,
        );
        prepend_older_turns(turns, page.data);
        Ok(())
    }

    async fn merge_thread_item_page(
        &mut self,
        thread_id: ThreadId,
        page: ThreadItemsListResponse,
        state: &mut ThreadHistoryPagination,
        turns: &mut Vec<Turn>,
        max_pages: usize,
    ) -> Result<Vec<(String, ThreadItemPayload)>> {
        let handoff = |item: &ThreadItemPayload| {
            matches!(item, ThreadItemPayload::UserMessage { content, .. }
                if crate::chatwidget::realtime_delegation_input(content).is_some())
        };
        let mut checked = None;
        let mut page = page;
        if state.viewport_only
            && let Some(held) = state.held_items.take()
        {
            if let Some(turn) = prompt_to_check(&held) {
                // The one-item lookup never advances the thread-wide cursor.
                let mut entries = held.data.iter().filter(|e| e.turn_id == turn);
                if let Some(first) = page.data.first()
                    && first.turn_id == turn
                    && entries.any(|e| e.item.id() == first.item.id())
                {
                    checked = Some(turn.to_owned());
                } else {
                    state.viewport_pages = VIEWPORT_PAGE_LIMIT;
                }
                state.next_item_cursor = None;
                page = held;
            } else {
                page.data.splice(..0, held.data);
            }
        }
        state.next_item_cursor = recovery_cursor(
            state.next_item_cursor.as_deref(),
            page.next_cursor,
            &mut state.seen_item_cursors,
            &mut state.incomplete,
        );
        let mut missing_turn_ids = page
            .data
            .iter()
            .filter(|entry| !turns.iter().any(|turn| turn.id == entry.turn_id))
            .map(|entry| entry.turn_id.clone())
            .collect::<HashSet<_>>();
        let mut items = Vec::new();
        let uncertain = state.viewport_only
            && (state.next_item_cursor.is_some()
                || page.data.iter().any(|e| handoff(&e.item.payload)));
        let mut hold = false;
        for entry in page.data {
            while !turns.iter().any(|turn| turn.id == entry.turn_id)
                && state.seen_turn_cursors.len() < max_pages
            {
                let Some(cursor) = state.next_turn_cursor.take() else {
                    break;
                };
                // Fetch only the remaining item-backed turns so metadata does not run ahead
                // of this page. Empty turns between them may require another bounded request.
                let limit = if !state.preloaded && max_pages == usize::MAX {
                    missing_turn_ids.len().min(HISTORY_ITEM_PAGE_LIMIT as usize) as u32
                } else {
                    // Preloaded and recovering streams cross itemless gaps in batches.
                    HISTORY_TURN_PAGE_LIMIT
                };
                let page = self
                    .thread_turns_page(thread_id, Some(cursor.clone()), limit)
                    .await?;
                state.next_turn_cursor = recovery_cursor(
                    Some(&cursor),
                    page.next_cursor,
                    &mut state.seen_turn_cursors,
                    &mut state.incomplete,
                );
                for turn in &page.data {
                    missing_turn_ids.remove(&turn.id);
                }
                prepend_older_turns(turns, page.data);
            }
            // A voice handoff can span pages, typed steers and interleaved turns.
            // Stop at the first item we can't safely show, preserving the suffix.
            let turn = turns.iter_mut().find(|turn| turn.id == entry.turn_id);
            let held_prompt = || state.held_items.as_ref().and_then(leading_prompt);
            if state.viewport_only
                && (state.incomplete
                    || (!hold && turn.is_none() && state.next_turn_cursor.is_some())
                    || (handoff(&entry.item.payload)
                        && held_prompt().is_none_or(|id| id == entry.turn_id)))
            {
                state.viewport_pages = VIEWPORT_PAGE_LIMIT;
                hold = true;
            }
            hold |= uncertain
                && checked.as_ref() != Some(&entry.turn_id)
                && crate::chatwidget::is_private_realtime_agent_item(&entry.item.payload);
            let Some(turn) = turn.filter(|_| !hold) else {
                if hold || (state.preloaded && state.next_turn_cursor.is_some()) {
                    let held = state.held_items.get_or_insert_with(|| {
                        // Advertise older history locally. Resume the real cursor after these items.
                        let next_cursor = state.next_item_cursor.replace(String::new());
                        if let Some(next) = &next_cursor {
                            state.seen_item_cursors.remove(next);
                        }
                        ThreadItemsListResponse {
                            data: Vec::new(),
                            next_cursor,
                            backwards_cursor: None,
                        }
                    });
                    held.data.push(entry);
                    continue;
                }
                state.incomplete = true;
                continue;
            };
            if !turn.items.iter().any(|item| item.id() == entry.item.id()) {
                let turn_id = entry.turn_id.clone();
                let item = ThreadItem::try_from(entry)?;
                items.push((turn_id, item.payload.clone()));
                turn.items.insert(/*index*/ 0, item);
                turn.items_view = TurnItemsView::Summary;
            }
        }
        if hold
            && state.viewport_pages < VIEWPORT_PAGE_LIMIT
            && let Some(held) = &state.held_items
        {
            state.next_item_cursor = prompt_to_check(held)
                .map(|_| uuid::Uuid::new_v4().to_string())
                .or_else(|| held.next_cursor.clone());
        }
        items.reverse();
        Ok(items)
    }

    /// Hydrates paginated threads through bounded turn and item pages.
    ///
    /// Legacy servers expose neither paging method, so only legacy threads may
    /// use `thread/read(includeTurns: true)` to preserve their existing history.
    pub(crate) async fn hydrate_initial_thread_history(
        &mut self,
        thread: &mut Thread,
        turn_cursor: Option<String>,
        item_cursor: Option<String>,
        config: Option<&Config>,
        local_settings: Option<&crate::local_settings::LocalSettings>,
        scope: HistoryHydrationScope<'_>,
    ) -> Result<()> {
        let thread_id = ThreadId::from_string(&thread.id)
            .wrap_err("invalid thread id in bounded history response")?;
        if thread.history_mode == ThreadHistoryMode::Legacy {
            if thread.turns.is_empty() {
                let latest = Box::pin(self.thread_read(thread_id, /*include_turns*/ true)).await?;
                thread.status = latest.status;
                thread.turns = latest.turns;
            }
            self.history_pagination.entry(thread_id).or_default();
            return Ok(());
        }

        // A missing cursor in a paginated saved-chat resume means this stream was
        // empty when subscribed. An unanchored page would also contain later live events.
        let anchored = self.attachment_subscribed == Some(true);
        let (width, height) = crossterm::terminal::size().unwrap_or(/*default*/ (80, 24));
        let width = width.max(/*other*/ 1);
        let budget = HistoryLoadBudget::new(scope, local_settings, height);
        // Share the recovery budget across item-backed and metadata-only turn lookups.
        let visible = scope == HistoryHydrationScope::VisibleCloud;
        let max_pages = if visible || matches!(scope, HistoryHydrationScope::CloudRecovery { .. }) {
            HISTORY_ITEM_SCAN_LIMIT.div_ceil(HISTORY_TURN_PAGE_LIMIT as usize)
        } else {
            usize::MAX
        };
        let mut scanned_items = 0;
        let mut rendered_rows = 0;
        let mut viewport_rows = 0;
        let mut first_items = None;
        let next_turn_cursor = if !anchored || turn_cursor.is_some() {
            let turns = self.thread_turns_page(thread_id, turn_cursor, INITIAL_HISTORY_TURN_LIMIT);
            let page = if (visible || scope == HistoryHydrationScope::PreparedCloud)
                && (!anchored || item_cursor.is_some())
                && let Some(limit) = budget.next_page_size(viewport_rows, scanned_items)
            {
                let items = self.thread_items_page(
                    thread_id,
                    /*turn_id*/ None,
                    item_cursor.clone(),
                    limit,
                );
                // Keep the two request futures out of the picker's bounded stack.
                let (items, turns) = Box::pin(join_initial_pages(items, turns)).await?;
                first_items = Some(items);
                turns
            } else {
                turns.await?
            };
            thread.turns = page.data.into_iter().rev().collect();
            page.next_cursor
        } else {
            None
        };
        let mut state = ThreadHistoryPagination {
            history_mode: ThreadHistoryMode::Paginated,
            next_turn_cursor,
            preloaded: visible
                || (matches!(scope, HistoryHydrationScope::CloudRecovery { .. })
                    && self.pages_on_demand(Some(thread_id))),
            next_item_cursor: item_cursor,
            ..ThreadHistoryPagination::default()
        };
        let export = scope == HistoryHydrationScope::Export;
        let page_error = |error: color_eyre::eyre::Report, started| {
            if export && started {
                error.wrap_err(IncompleteExport)
            } else {
                error
            }
        };
        while let Some(limit) = budget.next_page_size(viewport_rows, scanned_items) {
            if anchored && state.next_item_cursor.is_none() {
                break;
            }

            let page = match first_items.take() {
                Some(page) => page,
                None => {
                    self.thread_items_page(
                        thread_id,
                        /*turn_id*/ None,
                        state.next_item_cursor.clone(),
                        limit,
                    )
                    .await
                    .map_err(|error| page_error(error, state.next_item_cursor.is_some()))?
                }
            };
            // Export checks every page for broken cursors, including empty pages.
            if page.data.is_empty() && !export {
                state.next_item_cursor = recovery_cursor(
                    state.next_item_cursor.as_deref(),
                    page.next_cursor,
                    &mut state.seen_item_cursors,
                    &mut state.incomplete,
                );
                if self.thread_params_mode() == super::ThreadParamsMode::Cloud
                    && state.next_item_cursor.is_some()
                {
                    // Unknown native items may fill a page; preserve its continuation
                    // and charge the requested page against the existing scan budget.
                    scanned_items = scanned_items.saturating_add(limit as usize);
                    continue;
                }
                state.next_item_cursor = None;
                break;
            }
            // Cloud filters unsupported items before returning a page to the TUI.
            let retained = page.data.len();
            let scanned = if visible { limit as usize } else { retained };
            scanned_items = scanned_items.saturating_add(scanned);
            let items = self
                .merge_thread_item_page(thread_id, page, &mut state, &mut thread.turns, max_pages)
                .await
                .map_err(|error| page_error(error, /*started*/ true))?;
            // Preserve unsupported metadata errors for a full legacy read before rejecting gaps.
            if export && state.incomplete {
                return Err(IncompleteExport.into());
            }
            let paged_through = |id: &str| {
                thread
                    .turns
                    .iter()
                    .position(|turn| turn.id == id)
                    .is_some_and(|index| {
                        thread.turns[..index]
                            .iter()
                            .any(|turn| !turn.items.is_empty())
                    })
            };
            // Finish the anchor turn so prompt editing can detect earlier steers.
            if let HistoryHydrationScope::ThroughTurn(anchor) = scope
                && paged_through(anchor)
            {
                break;
            }
            if state.held_items.is_some() || state.next_item_cursor.is_none() {
                break;
            }
            let Some(row_limit) = budget.rows else {
                continue;
            };
            if let Some((config, local_settings)) = config.zip(local_settings) {
                let mode = if local_settings.tui.raw_output_mode {
                    HistoryRenderMode::Raw
                } else {
                    HistoryRenderMode::Rich
                };
                let rows = rendered_rows..row_limit;
                let admissions = crate::stream_retry::Admissions::from_turns(&thread.turns);
                let measure = move |cwd: &Path, config: &Config| {
                    rendered_history_rows(
                        thread_id,
                        cwd,
                        items,
                        &admissions,
                        config,
                        mode,
                        width,
                        rows,
                    )
                };
                rendered_rows = if visible {
                    // Layout must also leave Tokio's workers free to schedule redraws.
                    let permit = self.cloud_layout_slots.clone().acquire_owned().await?;
                    let cwd = thread.cwd.clone();
                    let config = config.clone();
                    let layout = tokio::task::spawn_blocking(move || {
                        let _permit = permit;
                        measure(cwd.as_path(), &config)
                    });
                    AbortOnDropHandle::new(layout).await?
                } else {
                    measure(thread.cwd.as_path(), config)
                };
            } else {
                rendered_rows = rendered_rows.saturating_add(items.len());
            }
            // Page through turns with visible fragments, even when they finished offline.
            // An older item-bearing turn proves we've passed the fragment's whole turn.
            if let HistoryHydrationScope::CloudRecovery { streamed_turns, .. } = scope
                && streamed_turns.iter().any(|id| !paged_through(id))
            {
                continue;
            }
            // A viewport filled by offline activity cannot establish continuity.
            // Keep paging within the item budget until we reach a known item.
            if let HistoryHydrationScope::CloudRecovery {
                known_items: Some(known),
                ..
            } = scope
                && !thread
                    .turns
                    .iter()
                    .flat_map(|turn| &turn.items)
                    .any(|item| known.contains(item.id()))
            {
                continue;
            }
            viewport_rows = rendered_rows;
        }
        // An older failed or interrupted turn can have an outcome without any items.
        if export || self.thread_params_mode() == super::ThreadParamsMode::Cloud {
            while (export || scope == HistoryHydrationScope::FullTranscript
                || matches!(
                    scope,
                    HistoryHydrationScope::CloudRecovery {
                        scan_beyond_viewport: true,
                        ..
                    }
                )
                || matches!(scope, HistoryHydrationScope::CloudRecovery { anchor: Some(id), .. } if !thread.turns.iter().any(|turn| turn.id == id)))
                // Older headers cannot complete a recovery with items still outstanding.
                && !matches!(scope, HistoryHydrationScope::CloudRecovery { require_complete: true, .. } if state.next_item_cursor.is_some())
                && state.seen_turn_cursors.len() < max_pages
                && let Some(cursor) = state.next_turn_cursor.take()
            {
                self.prepend_metadata(thread_id, cursor, &mut state, &mut thread.turns)
                    .await
                    .map_err(|error| page_error(error, /*started*/ true))?;
            }
        }
        if export && state.incomplete {
            return Err(IncompleteExport.into());
        }
        if matches!(scope, HistoryHydrationScope::CloudRecovery { .. }) && state.incomplete {
            // Keep incomplete history ineligible even where an older item cursor would suffice.
            state.next_item_cursor = None;
        }
        mark_loaded_notices(&mut thread.turns, &mut state);
        if config.is_some() {
            self.history_pagination.insert(thread_id, state);
        }
        Ok(())
    }
}

async fn join_initial_pages(
    items: impl Future<Output = Result<ThreadItemsListResponse>>,
    turns: impl Future<Output = Result<TurnsPage>>,
) -> Result<(ThreadItemsListResponse, TurnsPage)> {
    use codex_app_server_client::PreparedResumeEnded;
    use codex_app_server_client::TypedRequestError;

    let turns = async {
        let page = turns.await;
        if let Err(error) = &page
            && let Some(TypedRequestError::Transport { source, .. }) = error.downcast_ref()
            && let Some(cause) = source.get_ref()
            && cause.is::<PreparedResumeEnded>()
        {
            // The worker can send an item error and retire between polls.
            // Receive its reply before reporting the resulting cancellation.
            return Ok(page);
        }
        page.map(Ok)
    };
    let (items, turns) = tokio::try_join!(items, turns)?;
    Ok((items, turns?))
}

fn rendered_history_rows(
    thread_id: ThreadId,
    cwd: &Path,
    items: Vec<(String, ThreadItemPayload)>,
    admissions: &crate::stream_retry::Admissions,
    config: &Config,
    mode: HistoryRenderMode,
    width: u16,
    budget: std::ops::Range<usize>,
) -> usize {
    let visibility = if config.show_raw_agent_reasoning {
        RawReasoningVisibility::Visible
    } else {
        RawReasoningVisibility::Hidden
    };
    thread_items_to_transcript_cells(
        Some(thread_id),
        cwd,
        items.into_iter().map(|(turn, mut item)| {
            admissions.remove_from(&turn, &mut item);
            item
        }),
        visibility,
        Some(config),
    )
    .into_iter()
    .fold(budget.start, |rows, cell| {
        // The page is already retained. Only measure enough to decide whether to page again.
        if rows >= budget.end {
            return rows;
        }
        let height = usize::from(cell.desired_height_for_mode(width, mode));
        rows + height + usize::from(height != 0 && rows != 0 && !cell.is_stream_continuation())
    })
}

#[cfg(test)]
#[path = "history_tests.rs"]
mod tests;
