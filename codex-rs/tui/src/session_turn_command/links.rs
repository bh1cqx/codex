use std::collections::HashMap;
use std::collections::HashSet;
use std::io;
use std::ops::ControlFlow;

use super::SavedTurnFilter;
use super::TurnIdMode;
use super::open_saved_turns;
use super::read_id_pages;
use super::read_turn_headers;
use super::read_turn_ids;
use crate::SessionArchiveCommandOptions;
use crate::app_server_session::AppServerSession;
use crate::app_server_session::is_method_not_found;
use crate::named_session_lookup::SavedSessionTarget;
use crate::named_session_lookup::saved_side_of;
use crate::session_export_command::locate_turn;
use crate::session_export_command::same_history_build;
use crate::session_list_command::compact_method_unavailable;
use codex_app_server_client::TypedRequestError;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::Thread;
use codex_app_server_protocol::ThreadHistoryMode;
use codex_app_server_protocol::ThreadListAttachedParentFilter;
use codex_app_server_protocol::ThreadSavedIdsResponse;
use codex_app_server_protocol::ThreadSavedMembershipParams;
use codex_app_server_protocol::ThreadSavedMembershipResponse;
use codex_app_server_protocol::ThreadSideChatCountParams;
use codex_app_server_protocol::ThreadSourceKind;
use codex_protocol::ThreadId;
use color_eyre::eyre::Result;
use color_eyre::eyre::WrapErr;
use color_eyre::eyre::ensure;
use color_eyre::eyre::eyre;
use serde::de::IgnoredAny;

pub(super) const REPEATED_TURN_ID: &str = "A matching turn ID belongs to multiple attempts. Use ccx turns --export N to select an attempt by position.";

const MISSING_TURN_ID: &str = "A matching turn disappeared from saved history. Search again.";

/// Visit matching turn IDs with their main session and optional saved side chat.
pub async fn visit_filtered_saved_turn_targets<'a>(
    target: impl Into<SavedSessionTarget<'a>>,
    direction: SortDirection,
    filter: SavedTurnFilter<'_>,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
    mut visit: impl FnMut(ThreadId, Option<ThreadId>, &str) -> io::Result<ControlFlow<()>>,
) -> Result<()> {
    if filter.started.is_empty() || limit == Some(0) {
        return Ok(());
    }
    let (mut server, thread) = open_saved_turns(target, options).await?;
    let (main, side) = checked_link_owner(&mut server, &thread).await?;
    if thread.history_mode == ThreadHistoryMode::Legacy && filter.turn_id.is_none() {
        let selected = read_legacy_link_ids(&mut server, &thread, direction, filter, limit).await?;
        for id in selected {
            if visit(main, side, &id)?.is_break() {
                break;
            }
        }
    } else {
        read_turn_ids(&mut server, &thread, direction, filter, limit, |id| {
            visit(main, side, id)
        })
        .await?;
    }
    Ok(())
}

pub(crate) async fn checked_link_owner(
    server: &mut AppServerSession,
    thread: &Thread,
) -> Result<(ThreadId, Option<ThreadId>)> {
    let owner = ThreadId::from_string(&thread.id).wrap_err("Invalid saved session ID.")?;
    let (main, side) = if let Some(parent) = &thread.attached_to_thread_id {
        let main = ThreadId::from_string(parent).wrap_err("Invalid side-chat parent ID.")?;
        ensure!(main != owner, "The saved side chat is its own parent.");
        ensure!(
            saved_side_of(thread, parent),
            "The app server did not identify this attached thread as a saved side chat."
        );
        (main, Some(owner))
    } else {
        ensure!(
            !matches!(&thread.thread_source, Some(codex_app_server_protocol::ThreadSource::Feature(feature)) if feature == codex_protocol::protocol::ThreadSource::TUI_SIDE_CHAT),
            "The app server did not report the saved side chat’s parent."
        );
        (owner, None)
    };
    check_active_link_target(server, main, side).await?;
    Ok((main, side))
}

/// Check all attempts, including those that did not contain search results.
pub(crate) async fn check_legacy_search_ids(
    server: &mut AppServerSession,
    thread: &Thread,
    selected: &[String],
) -> Result<()> {
    if selected.is_empty() {
        return Ok(());
    }
    if let [target] = selected
        && !target.trim().is_empty()
        && same_history_build(server)
        && check_located_search_id(server, ThreadId::from_string(&thread.id)?, target).await?
    {
        return Ok(());
    }
    let mut counts: HashMap<&str, usize> = selected.iter().map(|id| (id.as_str(), 0)).collect();
    read_turn_headers::<IgnoredAny>(
        server,
        thread,
        SortDirection::Asc,
        SavedTurnFilter::default(),
        None,
        |row, _| {
            if let Some(count) = counts.get_mut(row.id.as_str()) {
                *count += 1;
            }
            Ok(ControlFlow::Continue(()))
        },
    )
    .await?;
    ensure!(counts.values().all(|count| *count <= 1), REPEATED_TURN_ID);
    ensure!(counts.values().all(|count| *count != 0), MISSING_TURN_ID);
    Ok(())
}

// Legacy locate checks the whole session for repeated attempts in one request.
async fn check_located_search_id(
    server: &mut AppServerSession,
    id: ThreadId,
    target: &str,
) -> Result<bool> {
    match locate_turn(server, id, target).await {
        Ok(Some(cursor)) => {
            ensure!(!cursor.is_empty(), "Invalid saved history cursor.");
            Ok(true)
        }
        Ok(None) => Err(eyre!(MISSING_TURN_ID)),
        Err(error) if compact_method_unavailable(&error) => Ok(false),
        Err(TypedRequestError::Server { source, .. })
            if source.code == -32600
                && source.message
                    == "This turn ID belongs to multiple attempts. Choose another turn." =>
        {
            Err(eyre!(REPEATED_TURN_ID))
        }
        Err(error) => Err(error).wrap_err("Could not locate the saved turn."),
    }
}

async fn read_legacy_link_ids(
    server: &mut AppServerSession,
    thread: &Thread,
    direction: SortDirection,
    filter: SavedTurnFilter<'_>,
    limit: Option<usize>,
) -> Result<Vec<String>> {
    let mut selected = Vec::new();
    if same_history_build(server)
        && read_id_pages(
            server,
            ThreadId::from_string(&thread.id)?,
            direction,
            TurnIdMode::LegacyLinks,
            filter,
            limit,
            &mut |id| {
                selected.push(id.to_owned());
                Ok(ControlFlow::Continue(()))
            },
        )
        .await?
        .is_some()
    {
        return Ok(selected);
    }
    let mut repeated = HashMap::new();
    read_turn_headers::<IgnoredAny>(
        server,
        thread,
        direction,
        SavedTurnFilter::default(),
        None,
        |row, _| {
            if selected.len() < limit.unwrap_or(usize::MAX)
                && filter.matches(&row.status, row.started_at, row.duration_ms)
            {
                selected.push(row.id.clone());
            }
            repeated
                .entry(row.id)
                .and_modify(|again| *again = true)
                .or_insert(false);
            Ok(ControlFlow::Continue(()))
        },
    )
    .await?;
    ensure!(!selected.iter().any(|id| repeated[id]), REPEATED_TURN_ID);
    Ok(selected)
}

pub(crate) async fn check_resume_web_link(
    server: &mut AppServerSession,
    main: ThreadId,
    side: Option<ThreadId>,
    selected: &crate::resume_picker::SessionSelection,
) -> Result<()> {
    ensure!(
        matches!(selected, crate::resume_picker::SessionSelection::Resume(target) if target.thread_id == side.unwrap_or(main)),
        "The linked conversation is no longer selected."
    );
    check_active_link_target(server, main, side).await
}

pub(crate) async fn check_active_link_target(
    server: &mut AppServerSession,
    main: ThreadId,
    side: Option<ThreadId>,
) -> Result<()> {
    if let Some(child) = side {
        let request = ClientRequest::ThreadListSideChatIds {
            request_id: server.next_request_id(),
            params: ThreadSideChatCountParams::for_link(main.to_string(), child.to_string()),
        };
        match server
            .request_handle()
            .request_typed::<ThreadSavedIdsResponse>(request)
            .await
        {
            Ok(page) => {
                ensure!(
                    page.ids.as_slice() == [child.to_string()],
                    "The saved side chat is unavailable for this link."
                );
                return Ok(());
            }
            Err(error) if is_method_not_found(&error) => {}
            Err(error) => return Err(error).wrap_err("Could not check the saved side chat."),
        }
    }
    let request = ClientRequest::ThreadSavedMembership {
        request_id: server.next_request_id(),
        params: ThreadSavedMembershipParams {
            thread_id: main.to_string(),
            include_side_workspace: None,
            include_latest_reply: None,
        },
    };
    let membership = server
        .request_handle()
        .request_typed::<ThreadSavedMembershipResponse>(request)
        .await;
    let visible = match membership {
        Ok(reply) => reply.visible,
        Err(error) if compact_method_unavailable(&error) => {
            server.require_history_account_filter()?;
            active_link_row(server, main, None).await?.is_some()
        }
        Err(error) => {
            return Err(error).wrap_err("Could not check the saved session's catalog membership.");
        }
    };
    ensure!(
        visible,
        "The session must be in the active Command Center catalog. Restore an archived session to continue."
    );
    if let Some(child) = side {
        let row = active_link_row(server, child, Some(main)).await?.ok_or_else(|| eyre!(
            "The side chat must be in the active Command Center catalog. Restore an archived side chat before using a web link."
        ))?;
        let metadata = if row.thread_source.is_some() {
            row
        } else {
            server.read_target_metadata(child).await?
        };
        ensure!(
            saved_side_of(&metadata, &main.to_string()),
            "The selected thread is not a saved side chat of session {main}."
        );
    }
    Ok(())
}

async fn active_link_row(
    server: &mut AppServerSession,
    owner: ThreadId,
    parent: Option<ThreadId>,
) -> Result<Option<Thread>> {
    let owner = owner.to_string();
    let parent = parent.map(|id| id.to_string());
    let mut query = crate::latest_session_lookup_params(
        Some(Vec::new()),
        None,
        true,
        crate::LatestSessionLookupMode::StateDbOnly,
    );
    query.included_thread_ids = Some(vec![owner.clone()]);
    query.attached_to_thread_id = parent.clone().map(ThreadListAttachedParentFilter::One);
    if parent.is_some() {
        query.source_kinds = None;
    } else {
        query
            .source_kinds
            .get_or_insert_with(Vec::new)
            .extend([ThreadSourceKind::SubAgent, ThreadSourceKind::Unknown]);
    }
    query.limit = Some(100);
    let mut cursors = HashSet::new();
    loop {
        let page = server.thread_list_metadata(query.clone()).await?;
        if let Some(row) = page
            .data
            .into_iter()
            .find(|row| !row.ephemeral && row.id == owner && row.attached_to_thread_id == parent)
        {
            return Ok(Some(row));
        }
        if let Some(cursor) = page.next_cursor {
            ensure!(
                !cursor.is_empty() && cursors.insert(cursor.clone()),
                "The server returned an invalid or repeated session cursor."
            );
            query.cursor = Some(cursor);
        } else if query.source_kinds.take().is_some() {
            // Custom interactive sessions use the default source query.
            query.cursor = None;
            cursors.clear();
        } else {
            return Ok(None);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app_server_session::ThreadParamsMode;
    use codex_app_server_client::AppServerClient;
    use codex_app_server_client::CloudClient;
    use codex_app_server_client::CloudOperation;
    use codex_app_server_protocol::TurnStatus;
    use serde_json::json;

    #[tokio::test]
    async fn side_link_membership_uses_exact_ids_and_falls_back_only_for_an_unknown_method()
    -> Result<()> {
        use codex_app_server_protocol::JSONRPCErrorError;

        let main = ThreadId::new();
        let side = ThreadId::new();
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let error = |code, message: &str| JSONRPCErrorError {
            code,
            message: message.to_owned(),
            data: None,
        };
        let replies = tokio::spawn(async move {
            for result in [
                Ok(json!({"ids":[side],"nextCursor":null})),
                Ok(json!({"ids":[main],"nextCursor":null})),
                Err(error(-32602, "The parent is unavailable.")),
                Err(error(-32601, "Method not found")),
            ] {
                let req = requests.recv().await.unwrap();
                let CloudOperation::Request(call) = req.operation else {
                    panic!("expected request")
                };
                let ClientRequest::ThreadListSideChatIds { params, .. } = *call else {
                    panic!("expected side IDs")
                };
                assert_eq!(
                    params,
                    ThreadSideChatCountParams::for_link(main.to_string(), side.to_string())
                );
                req.response.send(Ok(result)).unwrap();
            }
            let req = requests.recv().await.unwrap();
            assert!(
                matches!(req.operation, CloudOperation::Request(call) if matches!(*call, ClientRequest::ThreadSavedMembership {..}))
            );
            req.response.send(Ok(Ok(json!({"visible":true})))).unwrap();
            let req = requests.recv().await.unwrap();
            let CloudOperation::Request(call) = req.operation else {
                panic!("expected request")
            };
            let ClientRequest::ThreadList { params, .. } = *call else {
                panic!("expected catalog row")
            };
            assert!(params.current_account_only);
            assert_eq!(params.included_thread_ids, Some(vec![side.to_string()]));
            assert_eq!(
                params.attached_to_thread_id,
                Some(ThreadListAttachedParentFilter::One(main.to_string()))
            );
            req.response.send(Ok(Ok(json!({"data":[{
                "id":side, "sessionId":side, "ephemeral":false, "attachedToThreadId":main,
                "threadSource":"tui_side_chat", "preview":"", "modelProvider":"test","createdAt":1,"updatedAt":2,
                "status":{"type":"idle"},"cwd":"/fixture","cliVersion":"test","source":"cli","turns":[]
            }],"nextCursor":null})))).unwrap();
        });
        check_active_link_target(&mut server, main, Some(side)).await?;
        assert!(
            check_active_link_target(&mut server, main, Some(side))
                .await
                .is_err()
        );
        let denied = check_active_link_target(&mut server, main, Some(side))
            .await
            .unwrap_err();
        assert!(format!("{denied:#}").contains("The parent is unavailable."));
        check_active_link_target(&mut server, main, Some(side)).await?;
        replies.await?;
        Ok(())
    }

    #[tokio::test]
    async fn single_legacy_search_link_requires_a_unique_saved_turn() -> Result<()> {
        use codex_app_server_protocol::JSONRPCErrorError;

        let id = ThreadId::new();
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let rpc_error = |code, message: &str| JSONRPCErrorError {
            code,
            message: message.to_owned(),
            data: None,
        };
        let replies = tokio::spawn(async move {
            for reply in [
                Ok(json!({"turnCursor":"at-chosen"})),
                Ok(json!({"turnCursor":null})),
                Ok(json!({"turnCursor":""})),
                Err(rpc_error(
                    -32600,
                    "This turn ID belongs to multiple attempts. Choose another turn.",
                )),
                Err(rpc_error(-32601, "Method not found")),
                Err(rpc_error(-32600, "Access denied")),
            ] {
                let request = requests.recv().await.unwrap();
                let CloudOperation::Request(call) = request.operation else {
                    panic!("expected lookup")
                };
                let ClientRequest::ThreadTurnsLocate { params, .. } = *call else {
                    panic!("expected locate")
                };
                assert_eq!(params.thread_id, id.to_string());
                assert_eq!(params.turn_id, "chosen");
                request.response.send(Ok(reply)).unwrap();
            }
        });
        assert!(check_located_search_id(&mut server, id, "chosen").await?);
        for error in [
            MISSING_TURN_ID,
            "Invalid saved history cursor.",
            REPEATED_TURN_ID,
        ] {
            assert_eq!(
                check_located_search_id(&mut server, id, "chosen")
                    .await
                    .unwrap_err()
                    .to_string(),
                error
            );
        }
        assert!(!check_located_search_id(&mut server, id, "chosen").await?);
        let error = check_located_search_id(&mut server, id, "chosen")
            .await
            .unwrap_err();
        assert!(format!("{error:#}").contains("Access denied"));
        replies.await?;
        Ok(())
    }

    #[tokio::test]
    async fn compact_legacy_links_require_confirmation_for_selected_ids_only() -> Result<()> {
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let replies = tokio::spawn(async move {
            for repeated in [None, Some("selected"), Some("outside-limit")] {
                let request = requests.recv().await.unwrap();
                let CloudOperation::Request(call) = request.operation else {
                    panic!("expected request")
                };
                let ClientRequest::ThreadTurnsListIds { params, .. } = *call else {
                    panic!("expected compact ID page")
                };
                assert!(params.include_repeated_ids);
                let mut page = json!({"data":["selected", "outside-limit"], "nextCursor":"later", "itemsRevision":"v"});
                if let Some(id) = repeated {
                    page["repeatedIds"] = json!([id]);
                }
                request.response.send(Ok(Ok(page))).unwrap();
            }
        });
        let id = ThreadId::new();
        for case in ["unsupported", "ambiguous", "unique"] {
            let mut found = Vec::new();
            let result = read_id_pages(
                &mut server,
                id,
                SortDirection::Desc,
                TurnIdMode::LegacyLinks,
                SavedTurnFilter {
                    statuses: &[TurnStatus::Completed],
                    ..Default::default()
                },
                Some(1),
                &mut |id| {
                    found.push(id.to_owned());
                    Ok(ControlFlow::Continue(()))
                },
            )
            .await;
            match case {
                "unsupported" => assert!(result?.is_none()),
                "ambiguous" => {
                    assert!(result.is_err_and(|e| e.to_string().contains("multiple attempts")))
                }
                _ => assert!(result?.is_some()),
            }
            assert_eq!(
                found,
                if case == "unique" {
                    vec!["selected"]
                } else {
                    vec![]
                }
            );
        }
        replies.await?;
        Ok(())
    }

    #[tokio::test]
    async fn legacy_links_check_for_reused_ids_outside_the_requested_filter_and_limit() -> Result<()>
    {
        let id = ThreadId::new();
        let thread = serde_json::from_value(json!({
            "id":id,"sessionId":id,"preview":"","ephemeral":false,"modelProvider":"test",
            "createdAt":1,"updatedAt":2,"status":{"type":"idle"},"cwd":"/project",
            "cliVersion":"test","source":"cli","historyMode":"legacy","turns":[]
        }))?;
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let replies = tokio::spawn(async move {
            for last in ["other", "chosen"] {
                let request = requests.recv().await.unwrap();
                let CloudOperation::Request(call) = request.operation else {
                    panic!("expected request")
                };
                let ClientRequest::ThreadTurnsList { params, .. } = *call else {
                    panic!("expected header page")
                };
                assert!(params.error_filter.is_none());
                request
                    .response
                    .send(Ok(Ok(json!({"data":[
                    {"id":"chosen","status":"failed","items":[]},
                    {"id":last,"status":"completed","items":[]}
                ],"nextCursor":null}))))
                    .unwrap();
            }
        });
        let filter = SavedTurnFilter {
            statuses: &[TurnStatus::Failed],
            ..Default::default()
        };
        let valid =
            read_legacy_link_ids(&mut server, &thread, SortDirection::Desc, filter, Some(1))
                .await?;
        assert_eq!(valid, ["chosen"]);
        let error =
            read_legacy_link_ids(&mut server, &thread, SortDirection::Desc, filter, Some(1))
                .await
                .unwrap_err();
        assert!(error.to_string().contains("multiple attempts"));
        replies.await?;
        Ok(())
    }
}
