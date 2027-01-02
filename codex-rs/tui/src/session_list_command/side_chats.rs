use super::SavedSessionActivity;
use super::SavedSessionRow;
use crate::app_server_session::AppServerSession;
use crate::named_session_lookup::SavedSessionTarget;
use crate::named_session_lookup::saved_side_of;
use crate::named_session_lookup::side_chat_parent;
use crate::session_archive_commands::SessionArchiveCommandOptions;
use crate::session_archive_commands::SessionCommand;
use crate::session_archive_commands::start_app_server_for_session_command;
use crate::session_turn_command::active_link_child;
use crate::session_turn_command::check_active_link_target;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::Thread;
use codex_app_server_protocol::ThreadSortKey;
use codex_protocol::ThreadId;
use codex_utils_home_dir::find_codex_home;
use color_eyre::eyre::OptionExt;
use color_eyre::eyre::Result;
use color_eyre::eyre::WrapErr;
use futures::StreamExt;
use futures::TryStreamExt;

/// List the active catalog's saved side chats under one parent.
pub async fn list_saved_side_chats(
    parent: &str,
    options: SessionArchiveCommandOptions,
) -> Result<Vec<SavedSessionRow>> {
    list_filtered_saved_side_chats(parent, false, options).await
}

/// List saved side chats, optionally limiting the result to those with a running turn.
pub async fn list_filtered_saved_side_chats(
    parent: &str,
    working_only: bool,
    options: SessionArchiveCommandOptions,
) -> Result<Vec<SavedSessionRow>> {
    Ok(
        list_saved_side_chats_with_parent(parent, working_only, options)
            .await?
            .1,
    )
}

/// Resolve the parent and list its saved side chats on the same connection.
pub async fn list_saved_side_chats_with_parent(
    parent: &str,
    working_only: bool,
    options: SessionArchiveCommandOptions,
) -> Result<(ThreadId, Vec<SavedSessionRow>)> {
    list_limited_saved_side_chats(parent, working_only, None, options).await
}

/// Resolve the parent and list at most the requested number of matching side chats.
pub async fn list_limited_saved_side_chats<'a>(
    parent: impl Into<SavedSessionTarget<'a>>,
    working_only: bool,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
) -> Result<(ThreadId, Vec<SavedSessionRow>)> {
    list_saved_side_chats_by_activity(
        parent,
        working_only.then_some(SavedSessionActivity::Working),
        limit,
        options,
    )
    .await
}

/// List saved siblings that match the selected daemon's live status.
pub async fn list_saved_side_chats_by_activity<'a>(
    parent: impl Into<SavedSessionTarget<'a>>,
    activity: Option<SavedSessionActivity>,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
) -> Result<(ThreadId, Vec<SavedSessionRow>)> {
    let (mut server, parent, linked_side) = side_chat_server(parent, options).await?;
    let mut rows = Vec::new();
    let result = visit_side_chat_rows(&mut server, parent, linked_side, activity, limit, |row| {
        rows.push(row);
        Ok(std::ops::ControlFlow::Continue(()))
    })
    .await;
    match result {
        Err(err) if crate::app_server_session::is_attached_thread_store_unsupported(&err) => {
            rows.clear()
        }
        result => result?,
    }
    Ok((parent, rows))
}

/// Visit verified display rows in catalog order as each page arrives.
pub async fn visit_saved_side_chats<'a>(
    parent: impl Into<SavedSessionTarget<'a>>,
    activity: Option<SavedSessionActivity>,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
    visit: impl FnMut(SavedSessionRow) -> std::io::Result<std::ops::ControlFlow<()>>,
) -> Result<()> {
    let (mut server, parent, linked_side) = side_chat_server(parent, options).await?;
    visit_side_chat_rows(&mut server, parent, linked_side, activity, limit, visit).await
}

/// Count verified active-catalog side chats without requesting display labels.
pub async fn count_saved_side_chats<'a>(
    parent: impl Into<SavedSessionTarget<'a>>,
    activity: Option<SavedSessionActivity>,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
) -> Result<usize> {
    let (mut server, parent, linked_side) = side_chat_server(parent, options).await?;
    let use_projection = crate::session_export_command::same_history_build(&server)
        && limit.is_none_or(|n| u32::try_from(n).is_ok());
    let Some(query) =
        side_chat_query(&mut server, parent, linked_side, activity, use_projection).await?
    else {
        return Ok(0);
    };
    if use_projection {
        let mut native = query.clone();
        native.limit = limit.map(|n| n as u32);
        let request = codex_app_server_protocol::ClientRequest::ThreadListSideChatCount {
            request_id: server.next_request_id(),
            params: side_activity_params(native, activity),
        };
        match server
            .request_handle()
            .request_typed::<codex_app_server_protocol::ThreadSavedCountResponse>(request)
            .await
        {
            Ok(response) => {
                let count = usize::try_from(response.count)?;
                color_eyre::eyre::ensure!(
                    limit.is_none_or(|maximum| count <= maximum),
                    "The server exceeded the side chat count limit."
                );
                return Ok(count);
            }
            Err(err) if super::compact_method_unavailable(&err) => {
                if linked_side.is_none() {
                    check_active_link_target(&mut server, parent, None).await?;
                }
            }
            Err(err) => return Err(err).wrap_err("Could not count saved side chats."),
        }
    }
    let parent = parent.to_string();
    Ok(server
        .collect_attached_threads(query, false, limit, async |server, children, remaining| {
            verified_side_chat_rows(server, children, &parent, activity, remaining, |_| ()).await
        })
        .await?
        .len())
}

fn side_activity_params(
    list: codex_app_server_protocol::ThreadListParams,
    activity: Option<SavedSessionActivity>,
) -> codex_app_server_protocol::ThreadSideChatCountParams {
    use codex_app_server_protocol::SideChatCountStatus;
    let status = activity.map(|filter| match filter {
        SavedSessionActivity::Working => SideChatCountStatus::Working,
        SavedSessionActivity::Idle => SideChatCountStatus::Idle,
    });
    codex_app_server_protocol::ThreadSideChatCountParams { list, status }
}

/// Read side-chat IDs in the same catalog order as the verified list.
pub async fn saved_side_chat_ids<'a>(
    parent: impl Into<SavedSessionTarget<'a>>,
    activity: Option<SavedSessionActivity>,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
) -> Result<Vec<ThreadId>> {
    let mut ids = Vec::new();
    visit_saved_side_chat_ids(parent, activity, limit, options, |id| {
        ids.push(id);
        Ok(std::ops::ControlFlow::Continue(()))
    })
    .await?;
    Ok(ids)
}

/// Visit verified IDs as catalog pages arrive. Breaking stops further requests.
pub async fn visit_saved_side_chat_ids<'a>(
    parent: impl Into<SavedSessionTarget<'a>>,
    activity: Option<SavedSessionActivity>,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
    mut visit: impl FnMut(ThreadId) -> std::io::Result<std::ops::ControlFlow<()>>,
) -> Result<()> {
    visit_saved_side_chat_targets(parent, activity, limit, options, |_, child| visit(child)).await
}

/// Visit each child with the verified parent that owns it.
pub async fn visit_saved_side_chat_targets<'a>(
    parent: impl Into<SavedSessionTarget<'a>>,
    activity: Option<SavedSessionActivity>,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
    mut visit: impl FnMut(ThreadId, ThreadId) -> std::io::Result<std::ops::ControlFlow<()>>,
) -> Result<()> {
    let (mut server, parent, linked_side) = side_chat_server(parent, options).await?;
    let maximum = limit.unwrap_or(usize::MAX);
    let use_projection = maximum > 0 && crate::session_export_command::same_history_build(&server);
    let Some(query) =
        side_chat_query(&mut server, parent, linked_side, activity, use_projection).await?
    else {
        return Ok(());
    };
    if maximum == 0 {
        return Ok(());
    }
    if use_projection {
        use codex_app_server_protocol::ThreadSavedIdsResponse;
        let mut native = query.clone();
        let mut seen = std::collections::HashSet::new();
        let mut cursors = std::collections::HashSet::new();
        let mut skipped = 0;
        // Deliver the first IDs promptly before batching later catalog pages.
        let mut page_limit = 100;
        while seen.len() < maximum {
            let size = (maximum - seen.len())
                .saturating_add(skipped)
                .min(page_limit);
            native.limit = Some(size as u32);
            let request = codex_app_server_protocol::ClientRequest::ThreadListSideChatIds {
                request_id: server.next_request_id(),
                params: side_activity_params(native.clone(), activity),
            };
            let page = match server
                .request_handle()
                .request_typed::<ThreadSavedIdsResponse>(request)
                .await
            {
                Ok(page) => page,
                Err(err) if cursors.is_empty() && super::compact_method_unavailable(&err) => {
                    if linked_side.is_none() {
                        check_active_link_target(&mut server, parent, None).await?;
                    }
                    break;
                }
                Err(err) => return Err(err).wrap_err("Could not read saved side chat IDs."),
            };
            color_eyre::eyre::ensure!(
                page.ids.len() <= size,
                "The server exceeded the side chat ID page size."
            );
            if let Some(cursor) = &page.next_cursor {
                color_eyre::eyre::ensure!(
                    !cursor.is_empty() && cursors.insert(cursor.clone()),
                    "The server returned an empty or repeated side chat ID cursor."
                );
            }
            let page_ids = page
                .ids
                .into_iter()
                .map(|id| ThreadId::from_string(&id))
                .collect::<std::result::Result<Vec<_>, _>>()
                .wrap_err("The server returned an invalid side chat ID.")?;
            let before = seen.len();
            for id in page_ids {
                if seen.insert(id) {
                    if visit(parent, id)?.is_break() || seen.len() == maximum {
                        return Ok(());
                    }
                }
            }
            skipped = if before == seen.len() { size } else { 0 };
            let Some(cursor) = page.next_cursor else {
                return Ok(());
            };
            native.cursor = Some(cursor);
            page_limit = ThreadSavedIdsResponse::MAX_LIST_LIMIT as usize;
        }
    }
    let parent_text = parent.to_string();
    server
        .visit_attached_threads(
            query,
            false,
            limit,
            async |server, children, remaining| {
                let ids = verified_side_chat_rows(
                    server,
                    children,
                    &parent_text,
                    activity,
                    remaining,
                    |row| row.id,
                )
                .await?;
                ids.into_iter()
                    .map(|id| {
                        ThreadId::from_string(&id)
                            .wrap_err("The server returned an invalid side chat ID.")
                    })
                    .collect()
            },
            |id| Ok(visit(parent, id)?),
        )
        .await
}

async fn side_chat_server<'a>(
    parent: impl Into<SavedSessionTarget<'a>>,
    options: SessionArchiveCommandOptions,
) -> Result<(AppServerSession, ThreadId, Option<ThreadId>)> {
    let home = find_codex_home().wrap_err("failed to find Codex home")?;
    let mut server =
        start_app_server_for_session_command(options, home.to_path_buf(), SessionCommand::List)
            .await?;
    let (parent, linked_side) = match parent.into() {
        SavedSessionTarget::NameOrId(name) => (
            side_chat_parent(&mut server, home.as_path(), name).await?,
            None,
        ),
        SavedSessionTarget::Linked { main, side } => (main, side),
    };
    Ok((server, parent, linked_side))
}

async fn side_chat_query(
    server: &mut AppServerSession,
    parent: ThreadId,
    linked_side: Option<ThreadId>,
    activity: Option<SavedSessionActivity>,
    use_projection: bool,
) -> Result<Option<codex_app_server_protocol::ThreadListParams>> {
    // The native ID and count requests verify their parent before returning results.
    let deferred_parent = use_projection && linked_side.is_none();
    if !deferred_parent
        && let Some(mut thread) = active_link_child(server, parent, linked_side).await?
    {
        let side = ThreadId::from_string(&thread.id)?;
        if thread.thread_source.is_none() {
            thread = server.read_target_metadata(side).await?;
        }
        color_eyre::eyre::ensure!(
            thread.id == side.to_string() && saved_side_of(&thread, &parent.to_string()),
            "The link does not point to a saved side chat of this parent."
        );
    }
    let mut query = server
        .active_side_chat_query(parent)
        .await?
        .ok_or_eyre("This daemon cannot list saved side chats by parent.")?;
    query.sort_key = Some(ThreadSortKey::UpdatedAt);
    query.sort_direction = Some(SortDirection::Desc);
    if activity.is_some() {
        query.included_thread_ids = super::loaded_catalog_ids(server).await?;
        if query
            .included_thread_ids
            .as_ref()
            .is_some_and(Vec::is_empty)
        {
            if deferred_parent {
                check_active_link_target(server, parent, None).await?;
            }
            return Ok(None);
        }
    }
    Ok(Some(query))
}

async fn visit_side_chat_rows(
    server: &mut AppServerSession,
    parent: ThreadId,
    linked_side: Option<ThreadId>,
    activity: Option<SavedSessionActivity>,
    limit: Option<usize>,
    mut visit: impl FnMut(SavedSessionRow) -> std::io::Result<std::ops::ControlFlow<()>>,
) -> Result<()> {
    let Some(query) = side_chat_query(
        server,
        parent,
        linked_side,
        activity,
        /*use_projection*/ false,
    )
    .await?
    else {
        return Ok(());
    };
    let parent = parent.to_string();
    let table = crate::session_export_command::same_history_build(server);
    server
        .visit_attached_threads(
            query,
            table,
            limit,
            async |server, children, remaining| {
                verified_side_chat_rows(
                    server,
                    children,
                    &parent,
                    activity,
                    remaining,
                    SavedSessionRow::from,
                )
                .await
            },
            |row| Ok(visit(row)?),
        )
        .await
}

async fn verified_side_chat_rows<T>(
    server: &AppServerSession,
    children: Vec<Thread>,
    parent: &str,
    activity: Option<SavedSessionActivity>,
    remaining: usize,
    project: impl Fn(Thread) -> T + Copy,
) -> Result<Vec<T>> {
    let matches_status =
        |thread: &Thread| activity.is_none_or(|filter| filter.matches(&thread.status));
    futures::stream::iter(children.into_iter().filter(|row| {
        matches_status(row)
            && !row.ephemeral
            && row.attached_to_thread_id.as_deref() == Some(parent)
    }))
    .map(|mut child| {
        // Older catalogs omit the source that distinguishes side chats from other attachments.
        let fallback = child.thread_source.is_none().then(|| server.request_view());
        async move {
            if let Some(mut peer) = fallback {
                let id = ThreadId::from_string(&child.id)?;
                let current = peer.read_target_metadata(id).await?;
                if !saved_side_of(&current, parent) || !matches_status(&current) {
                    return Ok(None);
                }
                child.name = current.name;
                child.status = current.status;
            } else if !saved_side_of(&child, parent) {
                return Ok(None);
            }
            child.preview.clear();
            Ok::<_, color_eyre::Report>(Some(project(child)))
        }
    })
    .buffered(4.min(remaining))
    .try_filter_map(futures::future::ok)
    .take(remaining)
    .try_collect()
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app_server_session::ThreadParamsMode;
    use codex_app_server_client::AppServerClient;
    use codex_app_server_client::CloudClient;
    use codex_app_server_client::CloudOperation;
    use codex_app_server_protocol::ClientRequest;
    use codex_app_server_protocol::JSONRPCErrorError;
    use serde_json::json;

    #[tokio::test]
    async fn side_chat_projections_check_the_parent_before_emitting_results() -> Result<()> {
        let home = tempfile::TempDir::new()?;
        let config = crate::legacy_core::config::ConfigBuilder::default()
            .codex_home(home.path().to_path_buf())
            .build()
            .await?;
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::InProcess(crate::tests::start_test_embedded_app_server(config).await?),
            ThreadParamsMode::Embedded,
        );
        let parent = ThreadId::new();
        let query = side_chat_query(&mut server, parent, None, None, true)
            .await?
            .expect("native queries defer the parent check");
        for request in [
            ClientRequest::ThreadListSideChatIds {
                request_id: server.next_request_id(),
                params: side_activity_params(query.clone(), None),
            },
            ClientRequest::ThreadListSideChatCount {
                request_id: server.next_request_id(),
                params: side_activity_params(query, None),
            },
        ] {
            let error = server
                .request_handle()
                .request_typed::<serde_json::Value>(request)
                .await
                .unwrap_err();
            assert!(
                error.to_string().contains("active Command Center catalog"),
                "{error}"
            );
        }
        let error = side_chat_query(
            &mut server,
            parent,
            None,
            Some(SavedSessionActivity::Idle),
            true,
        )
        .await
        .unwrap_err();
        assert!(
            error.to_string().contains("active Command Center catalog"),
            "{error}"
        );
        server.shutdown().await?;
        Ok(())
    }

    #[tokio::test]
    async fn working_filter_skips_idle_siblings_and_rechecks_older_rows() -> Result<()> {
        let parent = ThreadId::new();
        let waiting = ThreadId::new();
        let finished = ThreadId::new();
        let active = json!({"type":"active", "activeFlags":["waitingOnApproval"]});
        let idle = json!({"type":"idle"});
        let row = move |id: ThreadId, status: serde_json::Value, source: Option<&str>| {
            json!({
                "id":id, "sessionId":id, "attachedToThreadId":parent, "threadSource":source,
                "preview":"", "updatedAt":2, "createdAt":1, "cwd":"/work", "ephemeral":false,
                "modelProvider":"test", "cliVersion":"test", "source":"cli", "status":status, "turns":[]
            })
        };
        let older = ThreadId::new();
        for limit in [None, Some(1)] {
            let (client, mut requests, _events) = CloudClient::channel(1);
            let mut session = AppServerSession::new(
                crate::backend_id::BackendId::new(),
                AppServerClient::Cloud(client),
                ThreadParamsMode::Remote,
            );
            let (active, idle) = (active.clone(), idle.clone());
            let peer = tokio::spawn(async move {
                while let Some(request) = requests.recv().await {
                    let CloudOperation::Request(rpc) = request.operation else {
                        panic!("expected request")
                    };
                    let response = match *rpc {
                        ClientRequest::ThreadSavedMembership { .. } => Ok(json!({"visible":true})),
                        ClientRequest::ThreadList { params, .. } if params.parent_thread_id.is_some() => {
                            Err(JSONRPCErrorError {
                                code: -32600,
                                message: "attachedToThreadId cannot be combined with parentThreadId or ancestorThreadId".into(),
                                data: None,
                            })
                        }
                        ClientRequest::ThreadList { params, .. } => {
                            assert_eq!(params.sort_direction, Some(SortDirection::Desc));
                            assert_eq!(params.sort_key, Some(ThreadSortKey::UpdatedAt));
                            assert!(params.current_account_only);
                            match params.cursor.as_deref() {
                                None => {
                                    assert_eq!(params.limit, Some(if limit.is_some() { 1 } else { 100 }));
                                    Ok(json!({"data":[row(ThreadId::new(), idle.clone(), None)],"nextCursor":"1"}))
                                }
                                Some("1") => {
                                    assert_eq!(params.limit, Some(if limit.is_some() { 2 } else { 100 }));
                                    Ok(json!({"data":[
                                        row(finished, active.clone(), None),
                                        row(waiting, active.clone(), Some("tui_side_chat"))
                                    ],"nextCursor":"2"}))
                                }
                                Some("2") if limit.is_none() => Ok(json!({"data":[
                                    row(waiting, active.clone(), Some("tui_side_chat")),
                                    row(older, active.clone(), None)
                                ],"nextCursor":null})),
                                cursor => panic!("unexpected page {cursor:?}"),
                            }
                        }
                        ClientRequest::ThreadRead { params, .. } => {
                            assert!(!params.include_turns);
                            if params.thread_id == finished.to_string() {
                                Ok(json!({"thread":row(finished, idle.clone(), Some("tui_side_chat"))}))
                            } else {
                                assert_eq!(params.thread_id, older.to_string());
                                let status = json!({"type":"active","activeFlags":["waitingOnUserInput"]});
                                Ok(json!({"thread":row(older, status, Some("tui_side_chat"))}))
                            }
                        }
                        _ => panic!("unexpected side-chat request"),
                    };
                    request.response.send(Ok(response)).unwrap();
                }
            });
            let mut rows = Vec::new();
            visit_side_chat_rows(
                &mut session,
                parent,
                None,
                Some(SavedSessionActivity::Working),
                limit,
                |row| {
                    rows.push(row);
                    Ok(std::ops::ControlFlow::Continue(()))
                },
            )
            .await?;
            if limit.is_none() {
                assert_eq!(
                    serde_json::to_value(&rows[1].status)?,
                    json!({"type":"active","activeFlags":["waitingOnUserInput"]})
                );
            }
            let ids: Vec<_> = rows.into_iter().map(|row| row.id).collect();
            let mut expected = vec![waiting.to_string()];
            if limit.is_none() {
                expected.push(older.to_string());
            }
            assert_eq!(ids, expected);
            drop(session);
            peer.await?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn side_chat_listing_scopes_parent_name_lookup_to_the_active_account() -> Result<()> {
        let home = tempfile::TempDir::new()?;
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut session = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let peer = tokio::spawn(async move {
            let req = requests.recv().await.unwrap();
            let CloudOperation::Request(rpc) = req.operation else {
                panic!("expected request")
            };
            let ClientRequest::ThreadList { params, .. } = *rpc else {
                panic!("expected parent lookup")
            };
            assert!(params.current_account_only);
            assert_eq!(params.archived, Some(false));
            assert!(!params.include_attached_threads);
            req.response
                .send(Ok(Ok(json!({"data":[],"nextCursor":null}))))
                .unwrap();
        });
        let error = side_chat_parent(&mut session, home.path(), "Shared name")
            .await
            .unwrap_err();
        assert!(error.to_string().contains("No active session"));
        peer.await?;
        Ok(())
    }

    #[tokio::test]
    async fn linked_side_uses_catalog_source_and_rechecks_missing_source() -> Result<()> {
        let parent = ThreadId::new();
        let side = ThreadId::new();
        for source in [Some("tui_side_chat"), None, Some("other_attachment")] {
            let row = json!({
                "id":side,"sessionId":side,"cwd":"/notes","source":"cli","cliVersion":"test",
                "createdAt":1,"updatedAt":2,"ephemeral":false,"modelProvider":"example",
                "preview":"","status":{"type":"idle"},"turns":[],"attachedToThreadId":parent,
                "threadSource":source,
            });
            let (client, mut requests, _events) = CloudClient::channel(1);
            let mut server = AppServerSession::new(
                crate::backend_id::BackendId::new(),
                AppServerClient::Cloud(client),
                ThreadParamsMode::Remote,
            );
            let peer = tokio::spawn(async move {
                let mut reads = 0;
                while let Some(req) = requests.recv().await {
                    let CloudOperation::Request(call) = req.operation else {
                        panic!("expected request")
                    };
                    let response = match *call {
                        ClientRequest::ThreadSavedMembership { .. } => Ok(json!({"visible":true})),
                        ClientRequest::ThreadList { params, .. } if params.parent_thread_id.is_none() => {
                            assert!(params.current_account_only);
                            assert_eq!(params.archived, Some(false));
                            assert_eq!(params.included_thread_ids, Some(vec![side.to_string()]));
                            Ok(json!({"data":[row.clone()],"nextCursor":null}))
                        }
                        ClientRequest::ThreadList { .. } => Err(JSONRPCErrorError {
                            code:-32600,
                            message:"attachedToThreadId cannot be combined with parentThreadId or ancestorThreadId".into(),
                            data:None,
                        }),
                        ClientRequest::ThreadRead { params, .. } => {
                            assert_eq!(params.thread_id, side.to_string());
                            let mut current = row.clone();
                            current["threadSource"] = json!("tui_side_chat");
                            reads+=1;
                            Ok(json!({"thread":current}))
                        }
                        _ => panic!("unexpected verification request"),
                    };
                    req.response.send(Ok(response)).unwrap();
                }
                assert_eq!(reads, usize::from(source.is_none()));
            });
            let result = side_chat_query(&mut server, parent, Some(side), None, false).await;
            if source == Some("other_attachment") {
                assert!(
                    result
                        .unwrap_err()
                        .to_string()
                        .contains("does not point to a saved side chat")
                );
            } else {
                assert!(result?.is_some());
            }
            drop(server);
            peer.await?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn side_chat_listing_requires_parent_membership_and_an_enforced_parent_filter()
    -> Result<()> {
        let parent = ThreadId::new();
        for visible in [false, true] {
            let (client, mut requests, _events) = CloudClient::channel(1);
            let mut session = AppServerSession::new(
                crate::backend_id::BackendId::new(),
                AppServerClient::Cloud(client),
                ThreadParamsMode::Remote,
            );
            let peer = tokio::spawn(async move {
                let req = requests.recv().await.unwrap();
                let CloudOperation::Request(rpc) = req.operation else {
                    panic!("expected request")
                };
                let ClientRequest::ThreadSavedMembership { params, .. } = *rpc else {
                    panic!("expected parent membership")
                };
                assert_eq!(params.thread_id, parent.to_string());
                req.response
                    .send(Ok(Ok(json!({"visible":visible}))))
                    .unwrap();
                if visible {
                    let probe = requests.recv().await.unwrap();
                    let CloudOperation::Request(rpc) = probe.operation else {
                        panic!("expected request")
                    };
                    let ClientRequest::ThreadList { params, .. } = *rpc else {
                        panic!("expected filter probe")
                    };
                    assert!(params.current_account_only);
                    assert_eq!(
                        params.parent_thread_id.as_deref(),
                        Some(parent.to_string().as_str())
                    );
                    assert_eq!(
                        serde_json::to_value(params.attached_to_thread_id).unwrap(),
                        json!(parent.to_string())
                    );
                    // This peer ignored the conflicting parent filters.
                    probe
                        .response
                        .send(Ok(Ok(json!({"data":[],"nextCursor":null}))))
                        .unwrap();
                }
            });
            let error = visit_side_chat_rows(
                &mut session,
                parent,
                None,
                Some(SavedSessionActivity::Working),
                Some(1),
                |_| panic!("unexpected row before membership verification"),
            )
            .await
            .unwrap_err();
            let expected = if visible {
                "cannot list saved side chats by parent"
            } else {
                "active Command Center catalog"
            };
            assert!(error.to_string().contains(expected), "{error}");
            peer.await?;
        }
        Ok(())
    }
}
