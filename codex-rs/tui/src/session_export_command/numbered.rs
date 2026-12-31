//! Select one saved turn by its position among the requested outcomes.
use super::ExportBoundary;
use super::cursor_after_headers;
use super::full_legacy_turns;
use super::history_boundary;
use super::same_history_build;
use super::show_raw_reasoning;
use super::turn_at_cursor;
use crate::app::transcript_export::render_saved_transcript_range;
use crate::app_server_session::AppServerSession;
use crate::app_server_session::TurnPageQuery;
use crate::app_server_session::is_method_not_found;
use crate::named_session_lookup::SavedSessionTarget;
use crate::session_archive_commands::SessionArchiveCommandOptions;
use crate::session_archive_commands::SessionCommand;
use crate::session_archive_commands::start_app_server_for_session_command;
use crate::session_turn_command::SavedTurnFilter;
use crate::session_turn_command::SavedTurnRow;
use crate::session_turn_command::TurnOutput;
use crate::session_turn_command::TurnRead;
use crate::session_turn_command::read_pages;
use codex_app_server_client::TypedRequestError;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::Thread;
use codex_app_server_protocol::ThreadHistoryMode;
use codex_app_server_protocol::ThreadStatus;
use codex_app_server_protocol::ThreadTurnsListPage;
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
use std::collections::HashSet;
use std::num::NonZeroUsize;
use std::ops::ControlFlow;

const CHANGED: &str = "Saved turns changed during export. List them again and retry.";

pub async fn export_saved_turn_number(
    target: &str,
    direction: SortDirection,
    statuses: &[TurnStatus],
    ordinal: NonZeroUsize,
    options: SessionArchiveCommandOptions,
) -> Result<String> {
    export_filtered_saved_turn_number(
        target,
        direction,
        SavedTurnFilter {
            statuses,
            ..Default::default()
        },
        ordinal,
        options,
    )
    .await
}

pub async fn export_filtered_saved_turn_number<'a>(
    target: impl Into<SavedSessionTarget<'a>>,
    direction: SortDirection,
    filter: SavedTurnFilter<'_>,
    ordinal: NonZeroUsize,
    options: SessionArchiveCommandOptions,
) -> Result<String> {
    if filter.started.is_empty() {
        return Err(eyre!("No saved turn matches number {ordinal}."));
    }
    let home = find_codex_home().wrap_err("failed to find Codex home")?;
    let mut server =
        start_app_server_for_session_command(options, home.to_path_buf(), SessionCommand::Export)
            .await?;
    let thread = target.into().read(&mut server, home.as_path()).await?;
    if let Some(target) = filter.turn_id {
        ensure!(
            ordinal.get() == 1,
            "No saved turn matches number {ordinal}."
        );
        return super::export_read_session(
            &mut server,
            &thread,
            crate::SavedTranscriptSelection::Turn(target),
            filter,
        )
        .await;
    }
    let same_build = same_history_build(&server);
    export_numbered(&mut server, &thread, direction, filter, ordinal, same_build).await
}

async fn export_numbered(
    server: &mut AppServerSession,
    thread: &Thread,
    direction: SortDirection,
    filter: SavedTurnFilter<'_>,
    ordinal: NonZeroUsize,
    same_build: bool,
) -> Result<String> {
    let id = ThreadId::from_string(&thread.id).wrap_err("invalid saved session ID")?;
    let mode = thread.history_mode;
    let legacy = mode == ThreadHistoryMode::Legacy;
    let active = matches!(thread.status, ThreadStatus::Active { .. });
    // Old legacy cursors can resolve a duplicate ID to the wrong attempt.
    // A running revisionless legacy history can replace identical attempts between reads.
    let boundary = if legacy && (!same_build || active) {
        None
    } else {
        match history_boundary(server, id, mode).await {
            Err(e)
                if legacy
                    && e.downcast_ref::<TypedRequestError>()
                        .is_some_and(is_method_not_found) =>
            {
                None
            }
            result => Some(result?),
        }
    };
    let (turns, index) = if let Some(boundary) = boundary {
        let revision = boundary.items_revision.as_deref();
        let selected = if same_build
            && !legacy
            && direction == SortDirection::Desc
            && ordinal.get() == 1
            && let Some(first) = first_matching_header(&boundary, filter)
        {
            Some(first)
        } else {
            numbered_header(server, id, direction, filter, ordinal, mode, revision).await?
        };
        let Some((row, anchor)) = selected else {
            ensure!(
                history_boundary(server, id, mode).await? == boundary,
                CHANGED
            );
            return Err(eyre!("No saved turn matches number {ordinal}."));
        };
        let (turns, index) = turn_at_cursor(server, id, mode, &anchor, &row.id, &boundary).await?;
        ensure!(row.matches(&turns[index]), CHANGED);
        if boundary.has_review_history != Some(false) {
            // Review/retry context already required the whole sequence. Confirm the ordinal in that sequence.
            ensure!(
                numbered_index(&turns, direction, filter, ordinal) == Some(index),
                CHANGED
            );
        }
        if active || revision.is_none() {
            // A live turn's outcome can change without changing the stored items revision.
            let (current, position) =
                numbered_header(server, id, direction, filter, ordinal, mode, revision)
                    .await?
                    .ok_or_else(|| eyre!(CHANGED))?;
            ensure!(
                current.matches(&turns[index]) && position == anchor,
                CHANGED
            );
        }
        ensure!(
            history_boundary(server, id, mode).await? == boundary,
            CHANGED
        );
        (turns, index)
    } else {
        let turns = full_legacy_turns(server, id).await?;
        ensure!(
            turns
                .iter()
                .all(|t| !t.id.is_empty() && t.items_view == TurnItemsView::Full),
            "The server returned incomplete saved turn contents."
        );
        let index = numbered_index(&turns, direction, filter, ordinal)
            .ok_or_else(|| eyre!("No saved turn matches number {ordinal}."))?;
        (turns, index)
    };
    let raw = show_raw_reasoning(server, thread, std::slice::from_ref(&turns[index])).await?;
    render_saved_transcript_range(id, thread.cwd.as_path(), turns, raw, index..index + 1)
        .map_err(|message| eyre!(message))
}

fn first_matching_header(
    boundary: &ExportBoundary,
    filter: SavedTurnFilter<'_>,
) -> Option<(SavedTurnRow, String)> {
    let [latest] = boundary.data.as_slice() else {
        return None;
    };
    let status = latest.status.as_ref()?;
    let cursor = boundary.backwards_cursor.as_ref()?;
    if latest.id.is_empty()
        || cursor.is_empty()
        || !filter.matches(status, latest.started_at, latest.duration_ms)
    {
        return None;
    }
    Some((
        SavedTurnRow {
            id: latest.id.clone(),
            status: status.clone(),
            started_at: latest.started_at,
            completed_at: latest.completed_at,
            duration_ms: latest.duration_ms,
        },
        cursor.clone(),
    ))
}

async fn numbered_header(
    server: &mut AppServerSession,
    id: ThreadId,
    direction: SortDirection,
    filter: SavedTurnFilter<'_>,
    ordinal: NonZeroUsize,
    mode: ThreadHistoryMode,
    expected_revision: Option<&str>,
) -> Result<Option<(SavedTurnRow, String)>> {
    let mut selected = None;
    let mut output = TurnOutput {
        filter,
        remaining: ordinal.get(),
        visit: |row, _| {
            selected = Some(row);
            Ok(ControlFlow::Continue(()))
        },
    };
    // Earlier legacy builds use a single snapshot before this paged path is entered.
    let result = read_pages::<serde::de::IgnoredAny>(
        server,
        id,
        direction,
        mode,
        /*same_build*/ true,
        &mut output,
    )
    .await?;
    let (cursor, prefix, anchor, revision) = match result {
        TurnRead::Stopped {
            page_cursor,
            prefix,
            anchor,
            revision,
        } => (page_cursor, prefix, anchor, revision),
        TurnRead::Complete { revision } => {
            ensure!(revision.as_deref() == expected_revision, CHANGED);
            return Ok(None);
        }
        TurnRead::LegacySnapshot => return Err(eyre!(CHANGED)),
    };
    let row = selected.ok_or_else(|| eyre!(CHANGED))?;
    ensure!(revision.as_deref() == expected_revision, CHANGED);
    let anchor = match anchor {
        Some(anchor) => {
            ensure!(!anchor.is_empty(), CHANGED);
            anchor
        }
        None => {
            let query = filter.page_query(direction);
            let start =
                cursor_after_headers(server, id, mode, query, cursor, prefix, revision.as_deref())
                    .await?;
            selected_cursor(server, id, query, mode, start, &row, revision.as_deref()).await?
        }
    };
    Ok(Some((row, anchor)))
}

fn numbered_index(
    turns: &[Turn],
    direction: SortDirection,
    filter: SavedTurnFilter<'_>,
    ordinal: NonZeroUsize,
) -> Option<usize> {
    let mut indexed = turns
        .iter()
        .enumerate()
        .filter(|(_, t)| filter.matches(&t.status, t.started_at, t.duration_ms));
    match direction {
        SortDirection::Asc => indexed.nth(ordinal.get() - 1),
        SortDirection::Desc => indexed.rev().nth(ordinal.get() - 1),
    }
    .map(|(index, _)| index)
}

impl SavedTurnRow {
    fn matches(&self, turn: &Turn) -> bool {
        self.id == turn.id
            && self.status == turn.status
            && self.started_at == turn.started_at
            && self.completed_at == turn.completed_at
            && self.duration_ms == turn.duration_ms
    }
}

async fn selected_cursor(
    server: &mut AppServerSession,
    id: ThreadId,
    query: TurnPageQuery,
    mode: ThreadHistoryMode,
    mut start: Option<String>,
    row: &SavedTurnRow,
    revision: Option<&str>,
) -> Result<String> {
    let mut seen: HashSet<_> = start.iter().cloned().collect();
    loop {
        let selected: ThreadTurnsListPage<Vec<Turn>> = server
            .read_saved_turn_page(id, start, 1, query, mode, TurnErrorProjection::Omit)
            .await?;
        let [turn] = <[_; 1]>::try_from(selected.data).map_err(|_| eyre!(CHANGED))?;
        ensure!(selected.items_revision.as_deref() == revision, CHANGED);
        if query.matches_start(turn.started_at) {
            ensure!(row.matches(&turn), CHANGED);
            return selected
                .backwards_cursor
                .filter(|s| !s.is_empty())
                .ok_or_else(|| eyre!("The server did not return a saved turn cursor."));
        }
        let next = selected
            .next_cursor
            .filter(|s| !s.is_empty() && seen.insert(s.clone()))
            .ok_or_else(|| eyre!(CHANGED))?;
        start = Some(next);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app_server_session::ThreadParamsMode;
    use codex_app_server_client::AppServerClient;
    use codex_app_server_client::CloudClient;
    use codex_app_server_client::CloudOperation;
    use codex_app_server_protocol::ClientRequest;
    use serde_json::Value;
    use serde_json::json;

    #[test]
    fn newest_header_can_select_the_first_matching_number() -> Result<()> {
        let mut boundary: ExportBoundary = serde_json::from_value(json!({
            "data":[{"id":"newest","status":"failed","startedAt":4,"durationMs":20}],
            "backwardsCursor":"at-newest"
        }))?;
        let filter = SavedTurnFilter {
            statuses: &[TurnStatus::Failed],
            ..Default::default()
        };
        let (row, anchor) = first_matching_header(&boundary, filter).unwrap();
        assert_eq!((row.id.as_str(), anchor.as_str()), ("newest", "at-newest"));
        assert_eq!(row.started_at, Some(4));
        assert_eq!(row.duration_ms, Some(20));
        assert!(
            first_matching_header(
                &boundary,
                SavedTurnFilter {
                    min_duration_ms: Some(21),
                    ..filter
                }
            )
            .is_none()
        );
        boundary.data[0].status = None;
        assert!(first_matching_header(&boundary, filter).is_none());
        Ok(())
    }

    #[derive(Clone, Copy, PartialEq)]
    enum Change {
        None,
        IgnoresWindow,
        WideWindowsOnly,
        NarrowWindowsOnly,
        BoundaryRevision,
        BodyRevision,
        FilteredOrder,
        LiveOutcome,
        LatestOutcome,
        EmptyScanRevision,
    }

    #[test]
    fn numbered_duration_filter_counts_each_recorded_attempt() -> Result<()> {
        let turns: Vec<Turn> = serde_json::from_value(json!([
            {"id":"retry","status":"failed","items":[],"startedAt":0,"completedAt":5},
            {"id":"retry","status":"failed","items":[],"durationMs":999},
            {"id":"retry","status":"failed","items":[],"durationMs":1000},
            {"id":"long","status":"completed","items":[],"durationMs":i64::MAX}
        ]))?;
        let filter = SavedTurnFilter {
            min_duration_ms: Some(1000),
            ..Default::default()
        };
        let second = NonZeroUsize::new(2).unwrap();
        assert_eq!(
            numbered_index(&turns, SortDirection::Asc, filter, second),
            Some(3)
        );
        assert_eq!(
            numbered_index(&turns, SortDirection::Desc, filter, second),
            Some(2)
        );
        let short = SavedTurnFilter {
            max_duration_ms: Some(1000),
            ..Default::default()
        };
        assert_eq!(
            numbered_index(&turns, SortDirection::Asc, short, second),
            Some(2)
        );
        assert_eq!(
            numbered_index(&turns, SortDirection::Desc, short, second),
            Some(1)
        );
        Ok(())
    }

    #[tokio::test]
    async fn numbered_turn_selects_repeated_attempt_inside_review_and_checks_revision() -> Result<()>
    {
        for (direction, same_build, change, expected) in [
            (SortDirection::Asc, true, Change::None, "Second reply."),
            (SortDirection::Desc, true, Change::None, "First reply."),
            (
                SortDirection::Asc,
                true,
                Change::IgnoresWindow,
                "Second reply.",
            ),
            (
                SortDirection::Asc,
                true,
                Change::WideWindowsOnly,
                "Second reply.",
            ),
            (
                SortDirection::Desc,
                true,
                Change::NarrowWindowsOnly,
                "First reply.",
            ),
            (SortDirection::Desc, false, Change::None, "First reply."),
            (SortDirection::Asc, true, Change::BoundaryRevision, ""),
            (SortDirection::Asc, true, Change::BodyRevision, ""),
            (SortDirection::Asc, true, Change::FilteredOrder, ""),
            (SortDirection::Asc, true, Change::LiveOutcome, ""),
            (SortDirection::Asc, true, Change::LatestOutcome, ""),
            (SortDirection::Asc, true, Change::EmptyScanRevision, ""),
        ] {
            let id = ThreadId::new();
            let mut metadata = json!({"id":id,"sessionId":id,"preview":"","ephemeral":false,"modelProvider":"test",
                "createdAt":1,"updatedAt":2,"status":{"type":"idle"},"cwd":"/notes","cliVersion":"test","source":"cli","historyMode":"legacy","turns":[]});
            if change == Change::LiveOutcome {
                metadata["historyMode"] = json!("paginated");
                metadata["status"] = json!({"type":"active","activeFlags":[]});
            }
            let thread: Thread = serde_json::from_value(metadata.clone())?;
            let row = |id: &str, status: &str, items: Value| json!({"id":id,"status":status,"itemsView":"full","items":items});
            let mut rows = vec![
                row("before", "interrupted", json!([])),
                row(
                    "open",
                    "completed",
                    json!([{"type":"enteredReviewMode","id":"review","review":"notes"}]),
                ),
                row(
                    if change == Change::LiveOutcome {
                        "first"
                    } else {
                        "attempt"
                    },
                    "completed",
                    json!([{"type":"userMessage","id":"ask","content":[{"type":"text","text":"Hidden review input."}]},{"type":"agentMessage","id":"answer","text":"First reply."}]),
                ),
                row(
                    "attempt",
                    "completed",
                    json!([{"type":"userMessage","id":"ask","content":[{"type":"text","text":"Hidden review input."}]},{"type":"agentMessage","id":"answer","text":"Second reply."}]),
                ),
                row(
                    "done",
                    "completed",
                    json!([{"type":"exitedReviewMode","id":"exit","review":"done"}]),
                ),
                row("after", "failed", json!([])),
            ];
            for row in &mut rows[1..=4] {
                row["startedAt"] = json!(1);
                row["durationMs"] = json!(1000);
            }
            rows.insert(3, row("undated", "completed", json!([])));
            if change == Change::IgnoresWindow {
                rows.splice(
                    2..2,
                    (0..80).map(|_| row("undated", "completed", json!([]))),
                );
            }
            let unchanged = matches!(
                change,
                Change::None
                    | Change::IgnoresWindow
                    | Change::WideWindowsOnly
                    | Change::NarrowWindowsOnly
            );
            let (client, mut requests, _events) = CloudClient::channel(1);
            let mut server = AppServerSession::new(
                crate::backend_id::BackendId::new(),
                AppServerClient::Cloud(client),
                ThreadParamsMode::Remote,
            );
            let worker = tokio::spawn(async move {
                let mut saw_window = false;
                let mut header_reads = 0;
                let mut full_read = false;
                let mut boundary_reads = 0;
                let mut read_contents = false;
                while let Some(req) = requests.recv().await {
                    let CloudOperation::Request(call) = req.operation else {
                        panic!("unexpected operation")
                    };
                    let result = match *call {
                        ClientRequest::ConfigRead { .. } => json!({"config":{}}),
                        ClientRequest::ThreadRead { params, .. } => {
                            assert!(!same_build && params.include_turns && !full_read);
                            full_read = true;
                            let mut full = metadata.clone();
                            full["turns"] = json!(rows);
                            json!({"thread":full})
                        }
                        ClientRequest::ThreadTurnsList { params, .. } => {
                            assert!(same_build);
                            let asc = params.sort_direction == Some(SortDirection::Asc);
                            let start = params
                                .cursor
                                .as_deref()
                                .map(|s| s.split_once('-').unwrap().1.parse::<usize>().unwrap())
                                .unwrap_or(if asc { 0 } else { rows.len() - 1 });
                            let mut ordered: Vec<_> = if asc {
                                (start..rows.len()).collect()
                            } else {
                                (0..=start).rev().collect()
                            };
                            let view = params.items_view.unwrap();
                            if view == TurnItemsView::NotLoaded {
                                header_reads += 1;
                            }
                            let latest = !asc
                                && params.cursor.is_none()
                                && params.limit == Some(1)
                                && params.started_at_range.is_none();
                            if let Some(range) = params.started_at_range {
                                assert_eq!(view, TurnItemsView::NotLoaded);
                                assert_eq!((range.since, range.before), (Some(1), Some(2)));
                                saw_window = true;
                                let apply_window = match change {
                                    Change::IgnoresWindow => false,
                                    Change::WideWindowsOnly => params.limit.unwrap() > 2,
                                    Change::NarrowWindowsOnly => params.limit.unwrap() <= 2,
                                    _ => true,
                                };
                                if apply_window {
                                    ordered
                                        .retain(|&i| range.matches(rows[i]["startedAt"].as_i64()));
                                }
                            }
                            let mut len = ordered.len().min(params.limit.unwrap() as usize);
                            // Replaying the prefix from its physical anchor takes two shorter pages.
                            if change == Change::None
                                && view == TurnItemsView::NotLoaded
                                && params.cursor.is_some()
                                && params.limit == Some(2)
                            {
                                len = len.min(1);
                            }
                            let data: Vec<_> = ordered[..len]
                                .iter()
                                .map(|&i| {
                                    let mut row = rows[i].clone();
                                    if matches!(change, Change::FilteredOrder | Change::LiveOutcome)
                                        && read_contents
                                        && view == TurnItemsView::NotLoaded
                                        && i == 1
                                    {
                                        row["status"] = json!("failed");
                                    }
                                    if change == Change::LatestOutcome
                                        && latest
                                        && boundary_reads > 0
                                    {
                                        row["status"] = json!("interrupted");
                                    }
                                    if view == TurnItemsView::NotLoaded {
                                        row["items"] = json!([]);
                                        row["itemsView"] = json!("notLoaded");
                                    }
                                    row
                                })
                                .collect();
                            if view == TurnItemsView::Full {
                                assert!(params.omit_audio_data && params.defer_images);
                                read_contents = true;
                            } else if latest {
                                boundary_reads += 1;
                            }
                            let revision = match change {
                                Change::BoundaryRevision if boundary_reads > 1 => Some("changed"),
                                Change::BodyRevision if view == TurnItemsView::Full => {
                                    Some("changed")
                                }
                                Change::EmptyScanRevision if !latest => Some("changed"),
                                Change::BoundaryRevision
                                | Change::BodyRevision
                                | Change::LiveOutcome
                                | Change::LatestOutcome
                                | Change::EmptyScanRevision => Some("one"),
                                Change::None
                                | Change::IgnoresWindow
                                | Change::WideWindowsOnly
                                | Change::NarrowWindowsOnly
                                | Change::FilteredOrder => None,
                            };
                            let next = (len < ordered.len()).then(|| {
                                let last = ordered[len - 1];
                                format!("next-{}", if asc { last + 1 } else { last - 1 })
                            });
                            json!({"data":data,"hasReviewHistory":null,"itemsRevision":revision,
                                "backwardsCursor":ordered.first().map(|i|format!("at-{i}")),"nextCursor":next})
                        }
                        _ => panic!("unexpected export RPC"),
                    };
                    req.response.send(Ok(Ok(result))).unwrap();
                }
                assert_eq!(full_read, !same_build);
                assert_eq!(saw_window, same_build);
                if change == Change::IgnoresWindow {
                    // Two ordinal scans take three header reads each, plus two boundaries and a body anchor.
                    assert_eq!(header_reads, 9);
                }
            });
            let result = export_numbered(
                &mut server,
                &thread,
                direction,
                SavedTurnFilter {
                    turn_id: None,
                    statuses: &[TurnStatus::Completed],
                    started: crate::HistoryTimeRange {
                        since: Some(1),
                        before: Some(2),
                    },
                    min_duration_ms: Some(1000),
                    max_duration_ms: Some(1000),
                },
                NonZeroUsize::new(if change == Change::EmptyScanRevision {
                    5
                } else {
                    3
                })
                .unwrap(),
                same_build,
            )
            .await;
            drop(server);
            if !unchanged {
                assert!(result.unwrap_err().to_string().contains("changed"));
            } else {
                let markdown = result?;
                assert_eq!(
                    markdown,
                    format!("# Codex conversation\n\n## Assistant\n\n{expected}\n")
                );
            }
            worker.await?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn replayed_header_prefix_rejects_changed_or_nonprogressing_pages() -> Result<()> {
        for final_page in [
            json!({"data":[],"nextCursor":"third","itemsRevision":"stable"}),
            json!({"data":[{}],"nextCursor":null,"itemsRevision":"stable"}),
            json!({"data":[{}],"nextCursor":"first","itemsRevision":"stable"}),
            json!({"data":[{}],"nextCursor":"third","itemsRevision":"changed"}),
            json!({"data":[{},{}],"nextCursor":"third","itemsRevision":"stable"}),
        ] {
            let (client, mut requests, _events) = CloudClient::channel(1);
            let mut server = AppServerSession::new(
                crate::backend_id::BackendId::new(),
                AppServerClient::Cloud(client),
                ThreadParamsMode::Remote,
            );
            let id = ThreadId::new();
            let peer = tokio::spawn(async move {
                for (cursor, limit, page) in [
                    (
                        "first",
                        2,
                        json!({"data":[{}],"nextCursor":"second","itemsRevision":"stable"}),
                    ),
                    ("second", 1, final_page),
                ] {
                    let req = requests.recv().await.unwrap();
                    let CloudOperation::Request(call) = req.operation else {
                        panic!("expected request")
                    };
                    let ClientRequest::ThreadTurnsList { params, .. } = *call else {
                        panic!("expected turn headers")
                    };
                    assert_eq!(params.thread_id, id.to_string());
                    assert_eq!(params.cursor.as_deref(), Some(cursor));
                    assert_eq!(params.limit, Some(limit));
                    assert_eq!(params.sort_direction, Some(SortDirection::Asc));
                    assert_eq!(params.items_view, Some(TurnItemsView::NotLoaded));
                    req.response.send(Ok(Ok(page))).unwrap();
                }
            });
            let result = cursor_after_headers(
                &mut server,
                id,
                ThreadHistoryMode::Paginated,
                SortDirection::Asc.into(),
                Some("first".into()),
                crate::session_turn_command::TurnPagePrefix {
                    raw: 2,
                    in_range: 2,
                },
                Some("stable"),
            )
            .await;
            assert!(result.is_err());
            peer.await?;
        }
        Ok(())
    }
}
