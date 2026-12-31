//! Read a saved conversation as Markdown through its owning app server.

use std::collections::HashSet;
use std::num::NonZeroUsize;
use std::path::Path;
use std::path::PathBuf;

use crate::SavedTranscriptSelection;
use crate::app::transcript_export::render_saved_transcript_range;
use crate::app_server_session::AppServerSession;
use crate::app_server_session::TurnPageQuery;
use crate::app_server_session::is_history_pagination_unsupported;
use crate::named_session_lookup::SavedSessionTarget;
use crate::named_session_lookup::read_saved_session;
use crate::session_archive_commands::SessionArchiveCommandOptions;
use crate::session_archive_commands::SessionCommand;
use crate::session_archive_commands::start_app_server_for_session_command;
use crate::session_list_command::compact_method_unavailable;
use crate::session_turn_command::SavedTurnFilter;
use crate::session_turn_command::TurnPagePrefix;
use codex_app_server_client::TypedRequestError;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::ConfigReadParams;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::Thread;
use codex_app_server_protocol::ThreadHistoryMode;
use codex_app_server_protocol::ThreadItem;
use codex_app_server_protocol::ThreadItemEntry;
use codex_app_server_protocol::ThreadItemPayload;
use codex_app_server_protocol::ThreadItemsListPage;
use codex_app_server_protocol::ThreadStatus;
use codex_app_server_protocol::ThreadTurnsListPage;
use codex_app_server_protocol::ThreadTurnsListParams;
use codex_app_server_protocol::ThreadTurnsLocateParams;
use codex_app_server_protocol::ThreadTurnsLocateResponse;
use codex_app_server_protocol::Turn;
use codex_app_server_protocol::TurnItemsView;
use codex_app_server_protocol::TurnStatus;
use codex_protocol::ThreadId;
use codex_thread_store::TurnErrorProjection;
use codex_utils_home_dir::find_codex_home;
use color_eyre::eyre::Result;
use color_eyre::eyre::WrapErr;
use color_eyre::eyre::ensure;
use color_eyre::eyre::eyre;
use serde::Deserialize;
use serde_json::Value;

mod numbered;
pub use numbered::export_filtered_saved_turn_number;
pub use numbered::export_saved_turn_number;
mod occurrence;
pub(super) use occurrence::export_occurrence;

pub async fn run_session_export_command(
    target: String,
    options: SessionArchiveCommandOptions,
) -> Result<String> {
    run_session_export_command_with_limit(target, None, options).await
}

/// Export a saved session, optionally keeping only its most recent turns.
pub async fn run_session_export_command_with_limit(
    target: String,
    last_turns: Option<NonZeroUsize>,
    options: SessionArchiveCommandOptions,
) -> Result<String> {
    run_session_export_command_with_selection(
        target,
        last_turns.map_or(
            SavedTranscriptSelection::All,
            SavedTranscriptSelection::Last,
        ),
        options,
    )
    .await
}

pub async fn run_session_export_command_with_selection(
    target: String,
    selection: SavedTranscriptSelection<'_>,
    options: SessionArchiveCommandOptions,
) -> Result<String> {
    let (codex_home, mut app_server) = export_server(options).await?;
    export_session(&mut app_server, codex_home.as_path(), &target, selection).await
}

async fn export_server(
    options: SessionArchiveCommandOptions,
) -> Result<(PathBuf, AppServerSession)> {
    let home = find_codex_home()
        .wrap_err("failed to find Codex home")?
        .to_path_buf();
    let server =
        start_app_server_for_session_command(options, home.clone(), SessionCommand::Export).await?;
    Ok((home, server))
}

/// Export one turn from its linked main session or verified attachment.
pub async fn export_linked_turn(
    main: ThreadId,
    side: Option<ThreadId>,
    turn: &str,
    options: SessionArchiveCommandOptions,
) -> Result<String> {
    let selection =
        SavedTranscriptSelection::new(None, Some(turn)).map_err(|message| eyre!(message))?;
    export_linked_session(main, side, selection, options).await
}

/// Export the selected history from a linked main session or its saved side chat.
pub async fn export_linked_session(
    main: ThreadId,
    side: Option<ThreadId>,
    selection: SavedTranscriptSelection<'_>,
    options: SessionArchiveCommandOptions,
) -> Result<String> {
    let (home, mut server) = export_server(options).await?;
    let owner = SavedSessionTarget::Linked { main, side }
        .read(&mut server, &home)
        .await?;
    export_read_session(&mut server, &owner, selection, SavedTurnFilter::default()).await
}

pub(super) async fn export_session(
    app_server: &mut AppServerSession,
    codex_home: &Path,
    target: &str,
    selection: SavedTranscriptSelection<'_>,
) -> Result<String> {
    let metadata = read_saved_session(app_server, codex_home, target).await?;
    export_read_session(app_server, &metadata, selection, SavedTurnFilter::default()).await
}

async fn export_read_session(
    app_server: &mut AppServerSession,
    metadata: &Thread,
    selection: SavedTranscriptSelection<'_>,
    filter: SavedTurnFilter<'_>,
) -> Result<String> {
    let id = ThreadId::from_string(&metadata.id).wrap_err("invalid saved session ID")?;
    let turns = saved_turns(app_server, id, metadata, selection).await?;
    ensure!(
        turns
            .iter()
            .all(|turn| turn.items_view == TurnItemsView::Full),
        "The server returned incomplete saved turn contents."
    );
    let range = selection.range(&turns).map_err(|message| eyre!(message))?;
    if filter.turn_id.is_some() {
        let turn = &turns[range.start];
        ensure!(
            filter.matches(&turn.status, turn.started_at, turn.duration_ms),
            "No saved turn matches number 1."
        );
    }
    let show_raw = show_raw_reasoning(app_server, metadata, &turns[range.clone()]).await?;
    render_saved_transcript_range(id, metadata.cwd.as_path(), turns, show_raw, range)
        .map_err(|message| eyre!(message))
}

async fn show_raw_reasoning(
    app_server: &mut AppServerSession,
    metadata: &Thread,
    turns: &[Turn],
) -> Result<bool> {
    if !turns.iter().flat_map(|turn| &turn.items).any(|item| {
        matches!(&item.payload, ThreadItemPayload::Reasoning { content, .. } if !content.is_empty())
    }) {
        return Ok(false);
    }
    let config: DisplayConfig = app_server
        .request_handle()
        .request_typed(ClientRequest::ConfigRead {
            request_id: app_server.next_request_id(),
            params: ConfigReadParams {
                include_layers: false,
                exclude_origins: None,
                cwd: Some(metadata.cwd.as_str().to_string()),
            },
        })
        .await
        .wrap_err("Could not read transcript display settings.")?;
    Ok(config
        .config
        .get("show_raw_agent_reasoning")
        .and_then(Value::as_bool)
        .unwrap_or_default())
}

#[derive(Deserialize)]
struct DisplayConfig {
    config: serde_json::Map<String, Value>,
}

pub(super) fn same_history_build(app_server: &AppServerSession) -> bool {
    app_server.uses_embedded_app_server()
        || app_server.server_build_commit().is_some_and(|remote| {
            codex_build_info::BuildInfo::get().git_commit().as_deref() == Some(remote)
        })
}

async fn saved_turns(
    app_server: &mut AppServerSession,
    id: ThreadId,
    metadata: &Thread,
    selection: SavedTranscriptSelection<'_>,
) -> Result<Vec<Turn>> {
    let legacy = metadata.history_mode == ThreadHistoryMode::Legacy;
    let same_build = same_history_build(app_server);
    // Older servers can collapse repeated attempts with the running turn's ID.
    if !legacy || same_build || !matches!(metadata.status, ThreadStatus::Active { .. }) {
        let result =
            paged_turns(app_server, id, same_build, metadata.history_mode, selection).await;
        let needs_full_legacy_read = legacy && result.as_ref().is_err_and(|error| {
            error.is::<AmbiguousLegacyPages>() ||
                matches!(error.downcast_ref::<TypedRequestError>(),
                    Some(TypedRequestError::Server { source, .. }) if is_history_pagination_unsupported(source))
        });
        if !needs_full_legacy_read {
            return result;
        }
    }
    full_legacy_turns(app_server, id).await
}

async fn full_legacy_turns(app_server: &mut AppServerSession, id: ThreadId) -> Result<Vec<Turn>> {
    let full = app_server.thread_read(id, /*include_turns*/ true).await.map_err(|error| {
        eyre!("Could not read complete legacy history. This session requires a full response from the server: {error:#}")
    })?;
    ensure!(
        !full.ephemeral && full.history_mode == ThreadHistoryMode::Legacy,
        "Saved session changed during export. Try again."
    );
    Ok(full.turns)
}

#[derive(Debug, thiserror::Error)]
#[error("The legacy turn pages do not identify individual attempts.")]
struct AmbiguousLegacyPages;

async fn paged_turns(
    app_server: &mut AppServerSession,
    id: ThreadId,
    same_build: bool,
    mode: ThreadHistoryMode,
    selection: SavedTranscriptSelection<'_>,
) -> Result<Vec<Turn>> {
    let legacy = mode == ThreadHistoryMode::Legacy;
    let initial = history_boundary(app_server, id, mode).await?;
    // Sessions without review markers can render a turn independently.
    let target = match selection {
        SavedTranscriptSelection::Turn(target) if initial.has_review_history == Some(false) => {
            Some(target)
        }
        _ => None,
    };
    let maximum = match selection {
        SavedTranscriptSelection::Last(limit) if initial.has_review_history == Some(false) => {
            limit.get()
        }
        _ if target.is_some() => 1,
        _ => usize::MAX,
    };
    if same_build
        && (!legacy || initial.next_cursor.is_some())
        && let Some(target) = target.filter(|id| !id.trim().is_empty())
    {
        // Legacy attempts can reuse the newest ID. Let the daemon check uniqueness.
        let location = if !legacy
            && initial.data.first().is_some_and(|turn| turn.id == target)
            && let Some(cursor) = initial.backwards_cursor.as_ref().filter(|s| !s.is_empty())
        {
            Ok(Some(cursor.clone()))
        } else {
            locate_turn(app_server, id, target).await
        };
        match location {
            Ok(cursor) => {
                let turns = if let Some(cursor) = cursor {
                    ensure!(!cursor.is_empty(), "Invalid saved history cursor.");
                    turn_at_cursor(app_server, id, mode, &cursor, target, &initial)
                        .await?
                        .0
                } else {
                    Vec::new()
                };
                ensure!(
                    history_boundary(app_server, id, mode).await? == initial,
                    "Saved turns changed during export. Try again."
                );
                ensure!(!turns.is_empty(), "No saved turn matches that ID.");
                return Ok(turns);
            }
            Err(error) if compact_method_unavailable(&error) => {}
            Err(error) => return Err(error).wrap_err("Could not locate the saved turn."),
        }
    }
    let mut turns = Vec::new();
    let selected = if let Some(target) = target {
        Some(find_turn_cursor(app_server, id, mode, target, &initial).await?)
    } else {
        None
    };
    let mut cursor = selected.as_ref().and_then(|(cursor, _)| cursor.clone());
    if let Some((_, selected_header)) = &selected
        && !legacy
    {
        let header: ThreadTurnsListPage<Vec<Turn>> = app_server
            .read_turns_page(id, cursor.clone(), 1, TurnItemsView::NotLoaded)
            .await?;
        let [mut turn] = <[Turn; 1]>::try_from(header.data)
            .map_err(|_| eyre!("Saved turns changed during export. Try again."))?;
        ensure!(
            selected_header.matches(&turn) && header.items_revision == initial.items_revision,
            "Saved turns changed during export. Try again."
        );
        if load_selected_items(app_server, id, &mut turn, &initial).await? {
            ensure!(
                history_boundary(app_server, id, mode).await? == initial,
                "Saved turns changed during export. Try again."
            );
            return Ok(vec![turn]);
        }
    }
    let mut cursors = HashSet::new();
    let mut ids = HashSet::new();
    let mut compact = true;
    loop {
        let remaining = maximum - turns.len();
        let page = full_turn_page(
            app_server,
            id,
            cursor.as_deref(),
            SortDirection::Desc,
            remaining,
            same_build,
            &mut compact,
        )
        .await?;
        check_content_revision(&initial, page.items_revision.as_deref())?;
        if let Some((_, selected_header)) = &selected {
            ensure!(
                page.data.len() == 1 && selected_header.matches(&page.data[0]),
                "Saved turns changed during export. Try again."
            );
        }
        for turn in page.data {
            if !ids.insert(turn.id.clone()) {
                if legacy {
                    return Err(AmbiguousLegacyPages.into());
                }
                if selection == SavedTranscriptSelection::Turn(&turn.id) {
                    return Err(eyre!("The saved turn ID is ambiguous."));
                }
                return Err(eyre!("The server repeated a saved turn during export."));
            }
            if legacy
                && !same_build
                && turn.status == codex_app_server_protocol::TurnStatus::InProgress
            {
                return Err(AmbiguousLegacyPages.into());
            }
            turns.push(turn);
        }
        let Some(next) = page.next_cursor else { break };
        ensure!(
            !next.is_empty(),
            "The server returned an empty saved history cursor."
        );
        if !cursors.insert(next.clone()) {
            if legacy {
                return Err(AmbiguousLegacyPages.into());
            }
            return Err(eyre!("The server repeated a saved history cursor."));
        }
        if turns.len() == maximum {
            break;
        }
        cursor = Some(next);
    }
    ensure!(
        target.or_else(|| initial.data.first().map(|turn| turn.id.as_str()))
            == turns.first().map(|turn| turn.id.as_str())
            && history_boundary(app_server, id, mode).await? == initial,
        "Saved turns changed during export. Try again."
    );
    turns.reverse();
    Ok(turns)
}

pub(super) async fn locate_turn(
    app_server: &mut AppServerSession,
    id: ThreadId,
    target: &str,
) -> std::result::Result<Option<String>, TypedRequestError> {
    let request = ClientRequest::ThreadTurnsLocate {
        request_id: app_server.next_request_id(),
        params: ThreadTurnsLocateParams {
            thread_id: id.to_string(),
            turn_id: target.to_owned(),
        },
    };
    app_server
        .request_handle()
        .request_typed::<ThreadTurnsLocateResponse>(request)
        .await
        .map(|location| location.turn_cursor)
}

async fn turn_at_cursor(
    server: &mut AppServerSession,
    id: ThreadId,
    mode: ThreadHistoryMode,
    cursor: &str,
    turn_id: &str,
    boundary: &ExportBoundary,
) -> Result<(Vec<Turn>, usize)> {
    let page: ThreadTurnsListPage<Vec<Turn>> = server
        .read_turns_page(id, Some(cursor.to_owned()), 1, TurnItemsView::NotLoaded)
        .await?;
    let [mut anchor] = <[Turn; 1]>::try_from(page.data)
        .map_err(|_| eyre!("Saved turns changed during export. Try again."))?;
    ensure!(
        anchor.id == turn_id
            && page.backwards_cursor.as_deref() == Some(cursor)
            && page.items_revision == boundary.items_revision,
        "Saved turns changed during export. Try again."
    );

    let independent = boundary.has_review_history == Some(false);
    if independent
        && mode == ThreadHistoryMode::Paginated
        && load_selected_items(server, id, &mut anchor, boundary).await?
    {
        return Ok((vec![anchor], 0));
    }

    let mut turns = Vec::new();
    let mut index = 0;
    let mut compact = true;
    let same_build = same_history_build(server);
    // Earlier review markers and recovery inputs on either side can change the selected Markdown.
    for (direction, mut next) in [
        (
            SortDirection::Desc,
            page.next_cursor.filter(|_| !independent),
        ),
        (SortDirection::Asc, Some(cursor.to_owned())),
    ] {
        let mut seen = HashSet::new();
        while let Some(start) = next {
            ensure!(
                !start.is_empty() && seen.insert(start.clone()),
                "Invalid saved history cursor."
            );
            let limit = if independent { 1 } else { usize::MAX };
            let page = full_turn_page(
                server,
                id,
                Some(&start),
                direction,
                limit,
                same_build,
                &mut compact,
            )
            .await?;
            check_content_revision(boundary, page.items_revision.as_deref())?;
            ensure!(
                !page.data.is_empty(),
                "Saved turns changed during export. Try again."
            );
            if direction == SortDirection::Asc && seen.len() == 1 {
                ensure!(
                    page.backwards_cursor.as_deref() == Some(cursor),
                    "Saved turns changed during export. Try again."
                );
            }
            turns.extend(page.data);
            next = page.next_cursor.filter(|_| !independent);
        }
        if direction == SortDirection::Desc {
            turns.reverse();
            index = turns.len();
        }
    }
    let selected = turns
        .get(index)
        .ok_or_else(|| eyre!("Saved turns changed during export. Try again."))?;
    ensure!(
        selected.id == anchor.id
            && selected.started_at == anchor.started_at
            && selected.status == anchor.status
            && selected.completed_at == anchor.completed_at
            && anchor
                .duration_ms
                .is_none_or(|ms| selected.duration_ms == Some(ms))
            && selected.client_turn_id == anchor.client_turn_id
            && selected.root_turn_id == anchor.root_turn_id
            && (independent || turns.last().map(|t| &t.id) == boundary.data.first().map(|t| &t.id)),
        "Saved turns changed during export. Try again."
    );
    Ok((turns, index))
}

pub(super) async fn full_turn_page(
    server: &mut AppServerSession,
    id: ThreadId,
    cursor: Option<&str>,
    direction: SortDirection,
    remaining: usize,
    same_build: bool,
    compact: &mut bool,
) -> Result<ThreadTurnsListPage<Vec<Turn>>> {
    loop {
        // Older servers may include inline media for the entire page.
        let limit = remaining.min(if same_build && *compact { 8 } else { 1 }) as u32;
        let page = server
            .request_handle()
            .request_typed::<ThreadTurnsListPage<Vec<Value>>>(ClientRequest::ThreadTurnsList {
                request_id: server.next_request_id(),
                params: ThreadTurnsListParams {
                    thread_id: id.to_string(),
                    cursor: cursor.map(str::to_owned),
                    limit: Some(limit),
                    sort_direction: Some(direction),
                    items_view: Some(TurnItemsView::Full),
                    defer_tool_output: false,
                    defer_images: *compact,
                    omit_audio_data: *compact,
                    omit_errors: false,
                    error_filter: None,
                    started_at_range: None,
                },
            })
            .await;
        let page = match page {
            Err(error) if *compact && rejects_media_projection(&error) => {
                *compact = false;
                continue;
            }
            result => result.wrap_err("Could not read a full page of saved turns.")?,
        };
        ensure!(
            page.data.len() <= limit as usize
                && (!page.data.is_empty() || page.next_cursor.is_none()),
            "Invalid saved turn page size."
        );
        let data = page
            .data
            .into_iter()
            .map(|row| {
                let turn =
                    crate::decode_saved_export_turn(row).map_err(|error| eyre!("{error:#}"))?;
                ensure!(
                    !turn.id.is_empty() && turn.items_view == TurnItemsView::Full,
                    "The server returned incomplete saved turn contents."
                );
                Ok(turn)
            })
            .collect::<Result<_>>()?;
        return Ok(ThreadTurnsListPage {
            data,
            has_review_history: page.has_review_history,
            items_revision: page.items_revision,
            next_cursor: page.next_cursor,
            backwards_cursor: page.backwards_cursor,
        });
    }
}

fn rejects_media_projection(error: &TypedRequestError) -> bool {
    matches!(error, TypedRequestError::Server { source, .. }
        if matches!(source.code, -32600 | -32602)
            && ["omitAudioData", "deferImages"].iter().any(|field| source.message.contains(field)))
}

async fn load_selected_items(
    server: &mut AppServerSession,
    id: ThreadId,
    turn: &mut Turn,
    boundary: &ExportBoundary,
) -> Result<bool> {
    let mut limit = if server.uses_embedded_app_server()
        || (server.can_reconnect_saved_turn_read() && boundary.items_revision.is_some())
    {
        32
    } else {
        1
    };
    let mut cursor = None;
    let mut compact = true;
    let mut ids = HashSet::new();
    let mut cursors = HashSet::new();
    turn.items.clear();
    loop {
        let mut params = crate::app_server_session::thread_items_page_params(
            id,
            Some(&turn.id),
            cursor.clone(),
            limit,
        );
        params.sort_direction = Some(SortDirection::Asc);
        params.defer_images = compact;
        params.omit_audio_data = compact;
        let page = server
            .request_handle()
            .request_typed::<ThreadItemsListPage<Vec<ThreadItemEntry<Value>>>>(
                ClientRequest::ThreadItemsList {
                    request_id: server.next_request_id(),
                    params,
                },
            )
            .await;
        let page = match page {
            Err(error) if limit > 1 && error.is_response_too_large() => {
                server
                    .resume_saved_turn_read(id, ThreadHistoryMode::Paginated)
                    .await?;
                limit = 1;
                continue;
            }
            Err(error)
                if cursor.is_none() && crate::app_server_session::is_method_not_found(&error) =>
            {
                // The turn cursor can still fetch the selected body on older servers.
                return Ok(false);
            }
            Err(error) if compact && rejects_media_projection(&error) => {
                compact = false;
                continue;
            }
            result => result.wrap_err("Could not read saved items for the selected turn.")?,
        };
        for entry in page.data {
            ensure!(
                entry.turn_id == turn.id && !entry.output_deferred,
                "The server returned unrelated or incomplete turn contents."
            );
            let mut value = entry.item;
            crate::project_saved_export_media(&turn.id, &mut value)
                .map_err(|error| eyre!("{error:#}"))?;
            let item: ThreadItem = serde_json::from_value(value)?;
            ensure!(
                !item.id().is_empty() && ids.insert(item.id().to_owned()),
                "Invalid or repeated saved item."
            );
            turn.items.push(item);
        }
        let Some(next) = page.next_cursor else { break };
        ensure!(
            !next.is_empty() && cursors.insert(next.clone()),
            "Invalid saved item cursor."
        );
        cursor = Some(next);
    }
    turn.items_view = TurnItemsView::Full;
    Ok(true)
}

/// Locate the page cursor immediately before a turn using only turn headers.
async fn find_turn_cursor(
    server: &mut AppServerSession,
    id: ThreadId,
    mode: ThreadHistoryMode,
    target: &str,
    initial: &ExportBoundary,
) -> Result<(Option<String>, LatestTurn)> {
    let mut cursor = initial.next_cursor.clone();
    let mut found = initial
        .data
        .first()
        .filter(|turn| turn.id == target)
        .map(|row| (None, 0, row.clone()));
    let mut seen = HashSet::new();
    while let Some(start) = cursor {
        ensure!(
            !start.is_empty() && seen.insert(start.clone()),
            "Invalid saved history cursor."
        );
        let page = server
            .read_saved_turn_page::<LatestTurn>(
                id,
                Some(start.clone()),
                32,
                SortDirection::Desc.into(),
                mode,
                TurnErrorProjection::Omit,
            )
            .await?;
        ensure!(
            page.items_revision == initial.items_revision
                && page.data.len() <= 32
                && (!page.data.is_empty() || page.next_cursor.is_none()),
            "Saved turns changed during export. Try again."
        );
        for (index, turn) in page.data.into_iter().enumerate() {
            if turn.id == target {
                ensure!(found.is_none(), "The saved turn ID is ambiguous.");
                found = Some((Some(start.clone()), index, turn));
            }
        }
        cursor = page.next_cursor;
    }
    let Some((cursor, index, row)) = found else {
        ensure!(
            history_boundary(server, id, mode).await? == *initial,
            "Saved turns changed during export. Try again."
        );
        return Err(eyre!("No saved turn matches that ID."));
    };
    let cursor = cursor_after_headers(
        server,
        id,
        mode,
        SortDirection::Desc.into(),
        cursor,
        TurnPagePrefix {
            raw: index,
            in_range: index,
        },
        initial.items_revision.as_deref(),
    )
    .await?;
    Ok((cursor, row))
}

/// Advance over preceding headers in the range, even if the server returns unfiltered pages.
async fn cursor_after_headers(
    server: &mut AppServerSession,
    id: ThreadId,
    mode: ThreadHistoryMode,
    query: TurnPageQuery,
    mut cursor: Option<String>,
    mut prefix: TurnPagePrefix,
    revision: Option<&str>,
) -> Result<Option<String>> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct HeaderStart {
        started_at: Option<i64>,
    }
    let mut seen = HashSet::new();
    if let Some(start) = &cursor {
        seen.insert(start.clone());
    }
    while prefix.raw > 0 || prefix.in_range > 0 {
        // The discovery page's offset is a lower bound on the number of unfiltered predecessors.
        let (replay, limit) = if prefix.raw > 0 {
            (TurnPageQuery::from(query.direction), prefix.raw)
        } else {
            (query, prefix.in_range)
        };
        let page = server
            .read_saved_turn_page::<HeaderStart>(
                id,
                cursor,
                u32::try_from(limit)?,
                replay,
                mode,
                TurnErrorProjection::Omit,
            )
            .await?;
        ensure!(
            (1..=limit).contains(&page.data.len()) && page.items_revision.as_deref() == revision,
            "Saved turns changed during export. Try again."
        );
        prefix.raw = prefix.raw.saturating_sub(page.data.len());
        let matches = page
            .data
            .iter()
            .filter(|row| query.matches_start(row.started_at))
            .count();
        prefix.in_range = prefix
            .in_range
            .checked_sub(matches)
            .ok_or_else(|| eyre!("Saved turns changed during export. Try again."))?;
        let next = page
            .next_cursor
            .filter(|next| !next.is_empty() && seen.insert(next.clone()))
            .ok_or_else(|| eyre!("Saved turns changed during export. Try again."))?;
        cursor = Some(next);
    }
    Ok(cursor)
}

#[derive(Clone, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct LatestTurn {
    id: String,
    status: Option<TurnStatus>,
    started_at: Option<i64>,
    completed_at: Option<i64>,
    duration_ms: Option<i64>,
}

impl LatestTurn {
    fn matches(&self, turn: &Turn) -> bool {
        self.id == turn.id
            && self
                .status
                .as_ref()
                .is_none_or(|status| status == &turn.status)
            && self.started_at.is_none_or(|at| turn.started_at == Some(at))
            && self
                .completed_at
                .is_none_or(|at| turn.completed_at == Some(at))
            && self
                .duration_ms
                .is_none_or(|ms| turn.duration_ms == Some(ms))
    }
}

type ExportBoundary = ThreadTurnsListPage<Vec<LatestTurn>>;

fn check_content_revision(boundary: &ExportBoundary, revision: Option<&str>) -> Result<()> {
    ensure!(
        revision.is_none() || revision == boundary.items_revision.as_deref(),
        "Saved turns changed during export. Try again."
    );
    Ok(())
}

async fn history_boundary(
    app_server: &mut AppServerSession,
    id: ThreadId,
    mode: ThreadHistoryMode,
) -> Result<ExportBoundary> {
    app_server
        .read_saved_turn_page(
            id,
            None,
            1,
            SortDirection::Desc.into(),
            mode,
            TurnErrorProjection::Omit,
        )
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app_server_session::ThreadParamsMode;
    use codex_app_server_client::AppServerClient;
    use codex_app_server_client::CloudClient;
    use codex_app_server_client::CloudOperation;
    use serde_json::json;

    #[tokio::test]
    async fn daemon_turn_export_batches_only_revisioned_history() -> Result<()> {
        use futures::SinkExt;
        use futures::StreamExt;
        use tokio_tungstenite::tungstenite::Message;

        let id = ThreadId::new();
        for (revision, limit) in [(Some("current"), 32), (None, 1)] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
            let endpoint = crate::resolve_remote_addr(&format!("ws://{}", listener.local_addr()?))?;
            let peer = tokio::spawn(async move {
                let mut socket =
                    tokio_tungstenite::accept_async(listener.accept().await?.0).await?;
                let mut offset = 0;
                while let Some(Ok(Message::Text(text))) = socket.next().await {
                    let call: Value = serde_json::from_str(&text)?;
                    let result = match call["method"].as_str() {
                        Some("initialize") => json!({"userAgent":"export/1","codexHome":"fixture"}),
                        Some("initialized") => continue,
                        Some("thread/items/list") => {
                            let params = &call["params"];
                            assert_eq!(params["threadId"], id.to_string());
                            assert_eq!(params["turnId"], "selected");
                            assert_eq!(params["sortDirection"], "asc");
                            assert_eq!(params["limit"], limit);
                            assert_eq!(
                                params["cursor"],
                                json!((offset > 0).then(|| offset.to_string()))
                            );
                            let end = (offset + limit).min(33);
                            let entries: Vec<_> = (offset..end).map(|i| json!({
                                "turnId":"selected", "item":{"id":i.to_string(), "type":"agentMessage", "text":"sample"}
                            })).collect();
                            offset = end;
                            json!({"data":entries,"nextCursor":(offset < 33).then(|| offset.to_string())})
                        }
                        method => panic!("unexpected export request: {method:?}"),
                    };
                    socket
                        .send(Message::text(
                            json!({"id":call["id"],"result":result}).to_string(),
                        ))
                        .await?;
                    if offset == 33 {
                        break;
                    }
                }
                Ok::<_, color_eyre::Report>(())
            });
            let mut server = AppServerSession::new(
                crate::backend_id::BackendId::new(),
                crate::connect_remote_app_server(endpoint.clone()).await?,
                ThreadParamsMode::Remote,
            )
            .with_saved_turn_target(crate::AppServerTarget::Remote { endpoint });
            let boundary = serde_json::from_value(json!({"data":[],"itemsRevision":revision}))?;
            let mut turn = serde_json::from_value(
                json!({"id":"selected","status":"completed","items":[],"itemsView":"notLoaded"}),
            )?;
            assert!(load_selected_items(&mut server, id, &mut turn, &boundary).await?);
            assert_eq!(turn.items_view, TurnItemsView::Full);
            assert_eq!(
                turn.items
                    .iter()
                    .map(|item| item.id().to_owned())
                    .collect::<Vec<_>>(),
                (0..33).map(|i| i.to_string()).collect::<Vec<_>>()
            );
            peer.await??;
        }
        Ok(())
    }

    #[tokio::test]
    async fn located_export_checks_the_turn_anchor_and_revision() -> Result<()> {
        for mode in [ThreadHistoryMode::Paginated, ThreadHistoryMode::Legacy] {
            check_located_export(mode).await?;
        }
        Ok(())
    }

    async fn check_located_export(mode: ThreadHistoryMode) -> Result<()> {
        let id = ThreadId::new();
        for (latest, cursor, returned_id, backwards, revision, succeeds) in [
            (
                "chosen",
                Some("newest"),
                "chosen",
                "newest",
                "current",
                true,
            ),
            (
                "chosen",
                Some("newest"),
                "other",
                "newest",
                "current",
                false,
            ),
            (
                "latest",
                Some("selected"),
                "chosen",
                "selected",
                "current",
                true,
            ),
            ("latest", None, "", "", "", false),
            ("latest", Some("old"), "other", "old", "current", false),
            (
                "latest",
                Some("old"),
                "chosen",
                "different",
                "current",
                false,
            ),
            ("latest", Some("old"), "chosen", "old", "changed", false),
            ("chosen", None, "chosen", "newest", "current", true),
        ] {
            let single = latest == "chosen" && cursor.is_none();
            if single && mode != ThreadHistoryMode::Legacy {
                continue;
            }
            let (client, mut requests, _events) = CloudClient::channel(1);
            let mut server = AppServerSession::new(
                crate::backend_id::BackendId::new(),
                AppServerClient::Cloud(client),
                ThreadParamsMode::Remote,
            );
            let worker = tokio::spawn(async move {
                let mut locates = 0;
                let mut pages = 0;
                while let Some(request) = requests.recv().await {
                    let CloudOperation::Request(rpc) = request.operation else {
                        panic!("expected request")
                    };
                    let reply = match *rpc {
                        ClientRequest::ThreadTurnsLocate { params, .. } => {
                            assert_eq!(
                                (params.thread_id, params.turn_id),
                                (id.to_string(), "chosen".to_owned())
                            );
                            locates += 1;
                            json!({"turnCursor":cursor})
                        }
                        ClientRequest::ThreadTurnsList { params, .. } => {
                            assert_eq!(params.limit, Some(1));
                            pages += 1;
                            if params.cursor.is_none()
                                && params.items_view != Some(TurnItemsView::Full)
                            {
                                json!({"data":[{"id":latest,"status":"completed"}],"nextCursor":(!single).then_some("untouched"),"backwardsCursor":"newest",
                                    "itemsRevision":"current","hasReviewHistory":false})
                            } else {
                                assert_eq!(params.cursor.as_deref(), cursor);
                                json!({"data":[{"id":returned_id,"status":"completed","items":[],"itemsView":params.items_view}],
                                    "backwardsCursor":backwards,"itemsRevision":revision})
                            }
                        }
                        ClientRequest::ThreadItemsList { params, .. } => {
                            assert!(succeeds);
                            assert_eq!(mode, ThreadHistoryMode::Paginated);
                            assert_eq!(params.turn_id.as_deref(), Some("chosen"));
                            json!({"data":[]})
                        }
                        _ => panic!("unexpected export request"),
                    };
                    request.response.send(Ok(Ok(reply))).unwrap();
                }
                assert_eq!(
                    locates,
                    usize::from(
                        !single && (mode == ThreadHistoryMode::Legacy || latest != "chosen")
                    )
                );
                if single {
                    assert_eq!(pages, 3);
                }
            });
            let result = paged_turns(
                &mut server,
                id,
                true,
                mode,
                SavedTranscriptSelection::Turn("chosen"),
            )
            .await;
            if succeeds {
                let turns = result?;
                assert_eq!(turns.len(), 1);
                assert_eq!(turns[0].id, "chosen");
            } else {
                let error = result.unwrap_err().to_string();
                assert!(
                    error.contains(if cursor.is_none() {
                        "No saved turn"
                    } else {
                        "changed during export"
                    }),
                    "{error}"
                );
            }
            drop(server);
            worker.await?;
        }
        Ok(())
    }
}
