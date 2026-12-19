//! Read a saved conversation as Markdown through its owning app server.

use std::collections::HashSet;
use std::path::Path;

use crate::app_server_session::AppServerSession;
use crate::app_server_session::is_history_pagination_unsupported;
use crate::named_session_lookup::LabelVerification;
use crate::named_session_lookup::SessionCollection;
use crate::named_session_lookup::lookup;
use crate::session_archive_commands::SessionArchiveCommandOptions;
use crate::session_archive_commands::SessionCommand;
use crate::session_archive_commands::start_app_server_for_session_command;
use codex_app_server_client::TypedRequestError;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::ConfigReadParams;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::Thread;
use codex_app_server_protocol::ThreadHistoryMode;
use codex_app_server_protocol::ThreadStatus;
use codex_app_server_protocol::ThreadTurnsListPage;
use codex_app_server_protocol::ThreadTurnsListParams;
use codex_app_server_protocol::Turn;
use codex_app_server_protocol::TurnItemsView;
use codex_protocol::ThreadId;
use codex_utils_home_dir::find_codex_home;
use color_eyre::eyre::Result;
use color_eyre::eyre::WrapErr;
use color_eyre::eyre::ensure;
use color_eyre::eyre::eyre;
use serde::Deserialize;
use serde_json::Value;

pub async fn run_session_export_command(
    target: String,
    options: SessionArchiveCommandOptions,
) -> Result<String> {
    let codex_home = find_codex_home().wrap_err("failed to find Codex home")?;
    let mut app_server = start_app_server_for_session_command(
        options,
        codex_home.to_path_buf(),
        SessionCommand::Export,
    )
    .await?;
    export_session(&mut app_server, codex_home.as_path(), &target).await
}

pub(super) async fn export_session(
    app_server: &mut AppServerSession,
    codex_home: &Path,
    target: &str,
) -> Result<String> {
    let metadata = if let Ok(id) = ThreadId::from_string(target) {
        app_server
            .thread_read(id, /*include_turns*/ false)
            .await
            .map_err(|error| eyre!("Could not read saved session '{target}': {error:#}"))?
    } else {
        lookup(
            app_server,
            codex_home,
            target,
            &[SessionCollection::Active, SessionCollection::Archived],
            &[
                crate::resume_source_kinds(/*include_non_interactive*/ true),
                Vec::new(),
            ],
            Some(Vec::new()),
            LabelVerification::ReadThread,
        )
        .await?
        .ok_or_else(|| eyre!("No active or archived session found matching '{target}'."))?
    };
    ensure!(
        !metadata.ephemeral,
        "Session '{target}' is ephemeral and has no saved conversation to export."
    );
    let id = ThreadId::from_string(&metadata.id).wrap_err("invalid saved session ID")?;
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
    let show_raw = config
        .config
        .get("show_raw_agent_reasoning")
        .and_then(Value::as_bool)
        .unwrap_or_default();
    let turns = saved_turns(app_server, id, &metadata).await?;
    ensure!(
        turns
            .iter()
            .all(|turn| turn.items_view == TurnItemsView::Full),
        "The server returned incomplete saved turn contents."
    );
    crate::render_saved_transcript(id, metadata.cwd.as_path(), turns, show_raw)
        .map_err(|message| eyre!(message))
}

#[derive(Deserialize)]
struct DisplayConfig {
    config: serde_json::Map<String, Value>,
}

async fn saved_turns(
    app_server: &mut AppServerSession,
    id: ThreadId,
    metadata: &Thread,
) -> Result<Vec<Turn>> {
    let legacy = metadata.history_mode == ThreadHistoryMode::Legacy;
    let same_build = app_server.uses_embedded_app_server()
        || app_server.server_build_commit().is_some_and(|remote| {
            codex_build_info::BuildInfo::get().git_commit().as_deref() == Some(remote)
        });
    // Older servers can collapse repeated attempts with the running turn's ID.
    if !legacy || same_build || !matches!(metadata.status, ThreadStatus::Active { .. }) {
        let result = paged_turns(app_server, id, same_build, legacy).await;
        let needs_full_legacy_read = legacy && result.as_ref().is_err_and(|error| {
            error.is::<AmbiguousLegacyPages>() ||
                matches!(error.downcast_ref::<TypedRequestError>(),
                    Some(TypedRequestError::Server { source, .. }) if is_history_pagination_unsupported(source))
        });
        if !needs_full_legacy_read {
            return result;
        }
    }
    let full = app_server.thread_read(id, /*include_turns*/ true).await.map_err(|error| {
        eyre!("Could not read complete legacy history. This session requires a full response from the server: {error:#}")
    })?;
    ensure!(
        !full.ephemeral && full.history_mode == metadata.history_mode,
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
    legacy: bool,
) -> Result<Vec<Turn>> {
    let initial = history_boundary(app_server, id).await?;
    let mut turns = Vec::new();
    let mut cursor = None;
    let mut cursors = HashSet::new();
    let mut ids = HashSet::new();
    let mut compact = true;
    loop {
        // Older servers may ignore the projection and return inline bytes for an entire page.
        let limit = if same_build && compact { 8 } else { 1 };
        let page = app_server
            .request_handle()
            .request_typed::<ThreadTurnsListPage<Vec<Value>>>(ClientRequest::ThreadTurnsList {
                request_id: app_server.next_request_id(),
                params: ThreadTurnsListParams {
                    thread_id: id.to_string(),
                    cursor: cursor.clone(),
                    limit: Some(limit),
                    sort_direction: Some(SortDirection::Desc),
                    items_view: Some(TurnItemsView::Full),
                    defer_images: compact,
                    omit_audio_data: compact,
                },
            })
            .await;
        let page = match page {
            Err(TypedRequestError::Server { ref source, .. })
                if compact
                    && matches!(source.code, -32600 | -32602)
                    && ["omitAudioData", "deferImages"]
                        .iter()
                        .any(|field| source.message.contains(field)) =>
            {
                compact = false;
                continue;
            }
            result => result.wrap_err("Could not read a full page of saved turns.")?,
        };
        for row in page.data {
            let turn = crate::decode_saved_export_turn(row).map_err(|error| eyre!("{error:#}"))?;
            if !ids.insert(turn.id.clone()) {
                if legacy {
                    return Err(AmbiguousLegacyPages.into());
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
        cursor = Some(next);
    }
    ensure!(
        initial.data.first().map(|turn| &turn.id) == turns.first().map(|turn| &turn.id)
            && history_boundary(app_server, id).await? == initial,
        "Saved turns changed during export. Try again."
    );
    turns.reverse();
    Ok(turns)
}

#[derive(Deserialize, Debug, PartialEq)]
struct LatestTurn {
    id: String,
}

async fn history_boundary(
    app_server: &mut AppServerSession,
    id: ThreadId,
) -> Result<ThreadTurnsListPage<Vec<LatestTurn>>> {
    let page: ThreadTurnsListPage<Vec<LatestTurn>> = app_server
        .read_turns_page(id, None, 1, TurnItemsView::NotLoaded)
        .await?;
    ensure!(page.data.len() <= 1, "Invalid saved history boundary.");
    Ok(page)
}
