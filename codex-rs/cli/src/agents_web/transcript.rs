//! Exports a saved thread through the authenticated browser connection.

use super::DaemonError;
use super::DaemonRpc;
use super::MAX_DAEMON_MESSAGE;
use super::WebState;
use super::catalog_membership::check_archived_membership;
use super::catalog_membership::check_saved_membership;
use super::connect_daemon_with_limit;
use super::local_files;
use super::method_unavailable;
use anyhow::Context;
use anyhow::ensure;
use axum::Json;
use axum::extract::State;
use axum::extract::rejection::JsonRejection;
use axum::response::IntoResponse;
use axum::response::Response;
use codex_app_server_protocol::ThreadHistoryMode;
use codex_app_server_protocol::ThreadItem;
use codex_app_server_protocol::Turn;
use codex_app_server_protocol::TurnItemsView;
use codex_app_server_protocol::TurnStatus;
use codex_build_info::BuildInfo;
use codex_protocol::ThreadId;
use codex_tui::SavedTranscriptSelection;
use http::HeaderMap;
use http::HeaderValue;
use http::StatusCode;
use http::header;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use std::collections::HashMap;
use std::collections::HashSet;
use std::num::NonZeroUsize;
use std::path::Path;
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Selection {
    thread_id: ThreadId,
    parent_thread_id: Option<ThreadId>,
    #[serde(default)]
    archived: bool,
    last_turns: Option<NonZeroUsize>,
    turn_id: Option<String>,
}

impl Selection {
    async fn check(&self, peer: &mut DaemonRpc) -> anyhow::Result<()> {
        if self.archived {
            ensure!(
                self.parent_thread_id.is_none(),
                "Choose a session from the archive."
            );
            return check_archived_membership(peer, self.thread_id).await;
        }
        if let Some(parent) = self.parent_thread_id {
            check_saved_membership(peer, parent, None, None).await?;
        }
        let parent = self.parent_thread_id.map(|id| id.to_string());
        check_saved_membership(peer, self.thread_id, parent.as_deref(), None).await
    }

    async fn read(&self, peer: &mut DaemonRpc, include_turns: bool) -> anyhow::Result<Value> {
        let mut result = peer
            .call(
                "thread/read",
                json!({"threadId":self.thread_id, "includeTurns":include_turns}),
            )
            .await?;
        let thread = result
            .get_mut("thread")
            .context("Missing saved session.")?
            .take();
        ensure!(
            thread["id"] == self.thread_id.to_string()
                && thread["ephemeral"] == false
                && thread["attachedToThreadId"] == json!(self.parent_thread_id),
            "Open a saved conversation to export it."
        );
        Ok(thread)
    }
}

#[derive(PartialEq)]
struct HistoryBoundary {
    last_turn: Option<TurnHeader>,
    backwards_cursor: Option<String>,
    next_cursor: Option<String>,
    revision: Option<String>,
    has_review_history: Option<bool>,
}

#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct TurnHeader {
    id: String,
    status: Option<TurnStatus>,
    started_at: Option<i64>,
    completed_at: Option<i64>,
    duration_ms: Option<i64>,
}

impl TurnHeader {
    fn matches(&self, turn: &Turn) -> bool {
        self.id == turn.id
            && self
                .status
                .as_ref()
                .is_none_or(|status| status == &turn.status)
            && self.started_at.is_none_or(|at| Some(at) == turn.started_at)
            && self
                .completed_at
                .is_none_or(|at| Some(at) == turn.completed_at)
            && self
                .duration_ms
                .is_none_or(|ms| Some(ms) == turn.duration_ms)
    }
}

impl HistoryBoundary {
    fn check_revision(&self, page: &Value, full: bool) -> anyhow::Result<()> {
        let revision: Option<&str> = Option::deserialize(&page["itemsRevision"])?;
        ensure!(
            full && revision.is_none() || revision == self.revision.as_deref(),
            "Saved turns changed during export. Try again."
        );
        Ok(())
    }
}

#[derive(Debug)]
struct InconsistentTurnPages;

impl std::fmt::Display for InconsistentTurnPages {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("The daemon returned inconsistent saved turn pages.")
    }
}

impl std::error::Error for InconsistentTurnPages {}

async fn history_boundary(peer: &mut DaemonRpc, id: ThreadId) -> anyhow::Result<HistoryBoundary> {
    let page = peer
        .call(
            "thread/turns/list",
            json!({"threadId":id,"itemsView":"notLoaded","sortDirection":"desc","limit":1}),
        )
        .await?;
    let rows = page["data"]
        .as_array()
        .context("Invalid saved turn list.")?;
    ensure!(rows.len() <= 1, "Invalid saved turn list.");
    Ok(HistoryBoundary {
        last_turn: rows.first().map(TurnHeader::deserialize).transpose()?,
        backwards_cursor: serde_json::from_value(page["backwardsCursor"].clone())?,
        next_cursor: serde_json::from_value(page["nextCursor"].clone())?,
        revision: serde_json::from_value(page["itemsRevision"].clone())?,
        has_review_history: serde_json::from_value(page["hasReviewHistory"].clone())?,
    })
}

struct HistoryReader<'a> {
    peer: DaemonRpc,
    socket: &'a Path,
    selected: &'a Selection,
    max_message: usize,
    same_build: bool,
}

impl<'a> HistoryReader<'a> {
    async fn open(
        socket: &'a Path,
        selected: &'a Selection,
        max_message: usize,
    ) -> anyhow::Result<Self> {
        let (mut peer, initialized) = DaemonRpc::initialize(
            connect_daemon_with_limit(socket, max_message).await?,
            "codex_agents_web_export",
            false,
        )
        .await?;
        selected.check(&mut peer).await?;
        Ok(Self {
            peer,
            socket,
            selected,
            max_message,
            same_build: BuildInfo::get()
                .git_commit()
                .is_some_and(|ours| initialized["buildCommit"].as_str() == Some(ours.as_str())),
        })
    }

    async fn full_legacy_turns(&mut self, active: bool) -> anyhow::Result<Vec<Turn>> {
        let mut thread = match self.selected.read(&mut self.peer, true).await {
            Err(error) if active && frame_too_large(&error) => {
                anyhow::bail!(
                    "The complete legacy history is too large for one response. Retry after the active turn finishes or update the daemon."
                )
            }
            result => result?,
        };
        let turns = thread
            .get_mut("turns")
            .context("Missing saved conversation history.")?
            .take();
        serde_json::from_value(turns).context("Could not read the saved turn contents.")
    }

    async fn reopen(&mut self) -> anyhow::Result<()> {
        let reopened = Self::open(self.socket, self.selected, self.max_message).await?;
        ensure!(
            self.same_build == reopened.same_build,
            "The daemon changed during export. Try again."
        );
        self.peer = reopened.peer;
        Ok(())
    }

    async fn pages(
        &mut self,
        method: &str,
        mut params: Value,
        maximum: Option<NonZeroUsize>,
        boundary: Option<&HistoryBoundary>,
        mut consume: impl FnMut(Value) -> anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        let mut limit = 32;
        let mut remaining = maximum.map_or(usize::MAX, NonZeroUsize::get);
        let mut seen = HashSet::new();
        if self.same_build && (method == "thread/items/list" || params["itemsView"] == "full") {
            params["omitAudioData"] = true.into();
        }
        params["cursor"] = Value::Null;
        loop {
            let requested = remaining.min(limit);
            params["limit"] = json!(requested);
            let mut page = match self.peer.call(method, params.clone()).await {
                Err(error) if requested > 1 && frame_too_large(&error) => {
                    // The rejected frame ends this socket. Retry the same cursor on a verified connection.
                    self.reopen().await?;
                    limit = requested / 2;
                    continue;
                }
                result => result?,
            };
            if let Some(boundary) = boundary {
                boundary.check_revision(&page, params["itemsView"] == "full")?;
            }
            let rows = page
                .get_mut("data")
                .and_then(Value::as_array_mut)
                .context("Missing saved history page.")?;
            ensure!(rows.len() <= requested, "Invalid saved history page size.");
            remaining -= rows.len();
            for row in rows.drain(..) {
                consume(row)?;
            }
            let cursor = page
                .get("nextCursor")
                .context("Missing saved history cursor.")?;
            if cursor.is_null() {
                return Ok(());
            }
            let next = cursor
                .as_str()
                .filter(|s| !s.is_empty())
                .context("Invalid saved history cursor.")?;
            if !seen.insert(next.to_owned()) {
                if method == "thread/turns/list" {
                    return Err(InconsistentTurnPages.into());
                }
                anyhow::bail!("Repeated saved history cursor.");
            }
            if remaining == 0 {
                return Ok(());
            }
            params["cursor"] = json!(next);
        }
    }

    async fn turn_pages(
        &mut self,
        view: &str,
        last_turns: Option<NonZeroUsize>,
        boundary: &HistoryBoundary,
    ) -> anyhow::Result<Vec<Turn>> {
        let mut turns = Vec::new();
        let mut params = json!({"threadId":self.selected.thread_id,"itemsView":view,"sortDirection":if last_turns.is_some() {"desc"} else {"asc"}});
        if last_turns.is_some() && view == "full" {
            params["deferImages"] = true.into();
        }
        self.pages(
            "thread/turns/list",
            params,
            last_turns,
            Some(boundary),
            |row| {
                let turn = codex_tui::decode_saved_export_turn(row)?;
                ensure!(
                    !turn.id.is_empty(),
                    "Saved turns changed during export. Try again."
                );
                turns.push(turn);
                Ok(())
            },
        )
        .await?;
        if last_turns.is_some() {
            turns.reverse();
            let mut seen = HashSet::new();
            if turns.iter().any(|turn| !seen.insert(&turn.id)) {
                return Err(InconsistentTurnPages.into());
            }
        }
        Ok(turns)
    }

    async fn load_items(
        &mut self,
        turns: &mut [Turn],
        positions: &HashMap<String, usize>,
        turn_id: Option<&str>,
    ) -> anyhow::Result<()> {
        let mut item_ids = HashSet::new();
        let mut params =
            json!({"threadId":self.selected.thread_id, "sortDirection":"asc", "deferImages":true});
        if let Some(id) = turn_id {
            params["turnId"] = id.into();
        }
        self.pages("thread/items/list", params, None, None, |mut row| {
            let turn_id = row["turnId"]
                .as_str()
                .context("Missing saved item turn ID.")?
                .to_owned();
            let index = *positions
                .get(&turn_id)
                .context("Saved turns changed during export. Try again.")?;
            ensure!(
                row["outputDeferred"] != true,
                "The daemon omitted saved activity output."
            );
            let mut value = row.get_mut("item").context("Missing saved item.")?.take();
            codex_tui::project_saved_export_media(&turn_id, &mut value)?;
            let item: ThreadItem = serde_json::from_value(value)
                .context("Could not read a saved conversation item.")?;
            ensure!(
                !item.id().is_empty() && item_ids.insert((index, item.id().to_owned())),
                "Repeated saved conversation item."
            );
            turns[index].items.push(item);
            Ok(())
        })
        .await?;
        for turn in turns {
            turn.items_view = TurnItemsView::Full;
        }
        Ok(())
    }

    async fn load_turn(&mut self, turn: &mut Turn) -> anyhow::Result<()> {
        let id = turn.id.clone();
        turn.items.clear();
        self.load_items(
            std::slice::from_mut(turn),
            &HashMap::from([(id.clone(), 0)]),
            Some(&id),
        )
        .await
    }

    async fn legacy_turn(
        &mut self,
        target: &str,
        boundary: HistoryBoundary,
    ) -> anyhow::Result<Vec<Turn>> {
        let id = self.selected.thread_id;
        let mut next = boundary.next_cursor.clone();
        let mut seen = HashSet::new();
        let mut found = boundary
            .last_turn
            .as_ref()
            .filter(|turn| turn.id == target)
            .map(|turn| (None, 0, turn.clone()));
        while let Some(start) = next {
            ensure!(
                !start.is_empty() && seen.insert(start.clone()),
                "Invalid saved history cursor."
            );
            let page = self.peer.call("thread/turns/list", json!({
                "threadId":id, "sortDirection":"desc", "itemsView":"notLoaded", "cursor":start, "limit":32
            })).await?;
            boundary.check_revision(&page, false)?;
            let rows = page["data"]
                .as_array()
                .context("Invalid saved turn list.")?;
            ensure!(rows.len() <= 32, "Invalid saved turn list.");
            for (index, turn) in rows.iter().enumerate() {
                if turn["id"] == target {
                    ensure!(found.is_none(), "The saved turn ID is ambiguous.");
                    found = Some((Some(start.clone()), index, TurnHeader::deserialize(turn)?));
                }
            }
            next = serde_json::from_value(
                page.get("nextCursor")
                    .context("Missing saved history cursor.")?
                    .clone(),
            )?;
        }
        let (mut cursor, index, selected_header) =
            found.context("No saved turn matches that ID.")?;
        if index > 0 {
            // A shorter header page ends immediately before the selected turn.
            let prefix = self.peer.call("thread/turns/list", json!({
                "threadId":id, "sortDirection":"desc", "itemsView":"notLoaded", "cursor":cursor, "limit":index
            })).await?;
            boundary.check_revision(&prefix, false)?;
            ensure!(
                prefix["data"]
                    .as_array()
                    .is_some_and(|rows| rows.len() == index),
                "Saved turns changed during export. Try again."
            );
            cursor = Some(
                prefix["nextCursor"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .context("Invalid saved history cursor.")?
                    .to_owned(),
            );
        }
        let mut params = json!({"threadId":id,"sortDirection":"desc","itemsView":"full","deferImages":true,"cursor":cursor,"limit":1});
        if self.same_build {
            params["omitAudioData"] = true.into();
        }
        let mut page = self.peer.call("thread/turns/list", params).await?;
        boundary.check_revision(&page, true)?;
        let rows = page["data"]
            .as_array_mut()
            .context("Invalid saved turn list.")?;
        ensure!(
            rows.len() == 1 && rows[0]["id"] == target,
            "Saved turns changed during export. Try again."
        );
        let turn = codex_tui::decode_saved_export_turn(rows[0].take())?;
        ensure!(
            selected_header.matches(&turn)
                && history_boundary(&mut self.peer, id).await? == boundary,
            "Saved turns changed during export. Try again."
        );
        Ok(vec![turn])
    }

    async fn paginated(&mut self, mode: ThreadHistoryMode) -> anyhow::Result<Vec<Turn>> {
        let id = self.selected.thread_id;
        let boundary = history_boundary(&mut self.peer, id).await?;
        // Legacy turns can be read in full at an opaque cursor even without indexed item pages.
        if mode == ThreadHistoryMode::Legacy
            && boundary.has_review_history == Some(false)
            && let Some(target) = self.selected.turn_id.as_deref()
        {
            return self.legacy_turn(target, boundary).await;
        }
        // Without this proof, earlier turns can affect which prompts the Markdown renderer shows.
        if let Some(last_turns) = self.selected.last_turns
            && boundary.has_review_history == Some(false)
        {
            let turns = match self.turn_pages("full", Some(last_turns), &boundary).await {
                // One turn can exceed the response budget even after excluding media bytes.
                Err(error) if frame_too_large(&error) => {
                    self.reopen().await?;
                    let mut turns = self
                        .turn_pages("notLoaded", Some(last_turns), &boundary)
                        .await?;
                    for turn in &mut turns {
                        self.load_turn(turn).await?;
                    }
                    turns
                }
                result => result?,
            };
            self.verify_boundary(id, &turns, boundary).await?;
            return Ok(turns);
        }
        let mut turns = self.turn_pages("notLoaded", None, &boundary).await?;
        // Older daemons collapse every saved attempt with the live turn’s ID in both page directions.
        if mode == ThreadHistoryMode::Legacy
            && !self.same_build
            && turns
                .iter()
                .any(|turn| turn.status == TurnStatus::InProgress)
        {
            return self.full_legacy_turns(true).await;
        }
        let positions: HashMap<_, _> = turns
            .iter_mut()
            .enumerate()
            .map(|(index, turn)| {
                turn.items.clear();
                (turn.id.clone(), index)
            })
            .collect();
        let single = if mode == ThreadHistoryMode::Paginated
            && let Some(turn_id) = self.selected.turn_id.as_deref()
        {
            let target = SavedTranscriptSelection::Turn(turn_id)
                .range(&turns)
                .map_err(anyhow::Error::msg)?
                .start;
            (boundary.has_review_history == Some(false)).then_some(target)
        } else {
            None
        };
        let need_full_turns = if positions.len() == turns.len() {
            let items = if let Some(index) = single {
                self.load_turn(&mut turns[index]).await
            } else {
                self.load_items(&mut turns, &positions, None).await
            };
            match items {
                Ok(()) => {
                    if let Some(index) = single {
                        self.verify_boundary(id, &turns, boundary).await?;
                        return Ok(vec![turns.swap_remove(index)]);
                    }
                    false
                }
                Err(error) if method_unavailable(&error, "thread/items/list") => true,
                Err(error) => return Err(error),
            }
        } else {
            // Item rows carry only a turn ID. Legacy recovery can reuse it for another attempt.
            ensure!(
                mode == ThreadHistoryMode::Legacy,
                "Saved turns changed during export. Try again."
            );
            // Older cursors can replay rows going forward or skip them going backward.
            let mut reverse = turns.iter().rev();
            self.pages(
                "thread/turns/list",
                json!({"threadId":id,"itemsView":"notLoaded","sortDirection":"desc"}),
                None,
                Some(&boundary),
                |row| {
                    let header = TurnHeader::deserialize(row)?;
                    let Some(turn) = reverse.next().filter(|turn| turn.id == header.id) else {
                        return Err(InconsistentTurnPages.into());
                    };
                    ensure!(
                        header.matches(turn),
                        "Saved turns changed during export. Try again."
                    );
                    Ok(())
                },
            )
            .await?;
            if reverse.next().is_some() {
                return Err(InconsistentTurnPages.into());
            }
            true
        };
        if need_full_turns {
            let full = self.turn_pages("full", None, &boundary).await?;
            ensure!(
                turns.len() == full.len()
                    && turns.iter().zip(&full).all(|(header, body)| {
                        header.id == body.id
                            && header.status == body.status
                            && header.started_at == body.started_at
                            && header.completed_at == body.completed_at
                            && header.duration_ms == body.duration_ms
                    }),
                "Saved turns changed during export. Try again."
            );
            turns = full;
        }
        self.verify_boundary(id, &turns, boundary).await?;
        Ok(turns)
    }

    async fn verify_boundary(
        &mut self,
        id: ThreadId,
        turns: &[Turn],
        boundary: HistoryBoundary,
    ) -> anyhow::Result<()> {
        ensure!(
            match (turns.last(), &boundary.last_turn) {
                (Some(turn), Some(header)) => header.matches(turn),
                (None, None) => true,
                _ => false,
            } && history_boundary(&mut self.peer, id).await? == boundary,
            "Saved turns changed during export. Try again."
        );
        Ok(())
    }

    async fn saved_turns(
        &mut self,
        mode: ThreadHistoryMode,
        active: bool,
    ) -> anyhow::Result<Vec<Turn>> {
        if mode == ThreadHistoryMode::Legacy && active && !self.same_build {
            return self.full_legacy_turns(true).await;
        }
        match self.paginated(mode).await {
            Err(error)
                if mode == ThreadHistoryMode::Legacy
                    && (method_unavailable(&error, "thread/turns/list")
                        || error.is::<InconsistentTurnPages>()) =>
            {
                self.full_legacy_turns(active).await
            }
            result => result,
        }
    }
}

fn frame_too_large(error: &anyhow::Error) -> bool {
    matches!(
        error.downcast_ref::<tokio_tungstenite::tungstenite::Error>(),
        Some(tokio_tungstenite::tungstenite::Error::Capacity(_))
    )
}

pub(super) async fn markdown(
    state: &WebState,
    selected: &Selection,
    max_message: usize,
) -> anyhow::Result<String> {
    let permit = Arc::clone(&state.downloads.workers)
        .try_acquire_owned()
        .context("Too many downloads are in progress. Try again shortly.")?;
    let mut reader = HistoryReader::open(&state.socket, selected, max_message).await?;
    let thread = selected.read(&mut reader.peer, false).await?;
    let cwd = Path::new(
        thread["cwd"]
            .as_str()
            .context("Missing saved session directory.")?,
    )
    .to_owned();
    let mode = serde_json::from_value::<Option<ThreadHistoryMode>>(thread["historyMode"].clone())?
        .unwrap_or_default();
    let config = reader
        .peer
        .call("config/read", json!({"cwd":cwd, "includeLayers":false}))
        .await?;
    let settings = config["config"]
        .as_object()
        .context("Could not read transcript display settings.")?;
    let raw_reasoning = settings
        .get("show_raw_agent_reasoning")
        .and_then(Value::as_bool)
        .unwrap_or_default();
    let turns = reader
        .saved_turns(mode, thread["status"]["type"] == "active")
        .await?;
    ensure!(
        turns
            .iter()
            .all(|turn| turn.items_view == TurnItemsView::Full),
        "The daemon returned incomplete saved turn contents."
    );
    let thread_id = selected.thread_id;
    let last_turns = selected.last_turns;
    let turn_id = selected.turn_id.clone();
    let markdown = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let scope = SavedTranscriptSelection::new(last_turns, turn_id.as_deref())?;
        codex_tui::render_saved_transcript_selection(thread_id, &cwd, turns, raw_reasoning, scope)
    })
    .await?
    .map_err(anyhow::Error::msg)?;
    selected.check(&mut reader.peer).await?;
    Ok(markdown)
}

pub(super) async fn export(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    body: Result<Json<Selection>, JsonRejection>,
) -> Response {
    if let Err(error) = local_files::authorize(&state, &headers) {
        return error.into_response();
    }
    let Ok(Json(selected)) = body else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"Choose a saved conversation."})),
        )
            .into_response();
    };
    if let Err(error) =
        SavedTranscriptSelection::new(selected.last_turns, selected.turn_id.as_deref())
    {
        return (StatusCode::BAD_REQUEST, Json(json!({"error":error}))).into_response();
    }
    let single = selected.turn_id.is_some();
    match markdown(&state, &selected, MAX_DAEMON_MESSAGE).await {
        Ok(text) => {
            let mut response = (
                [(header::CONTENT_TYPE, "text/markdown; charset=utf-8")],
                text,
            ).into_response();
            if single {
                response.headers_mut().insert("x-codex-export-scope", HeaderValue::from_static("turn"));
            }
            response
        }
        Err(error) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({"error":error.downcast_ref::<DaemonError>().map_or_else(|| error.to_string(), ToString::to_string)})),
        )
            .into_response(),
    }
}
