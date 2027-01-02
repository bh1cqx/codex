use super::SavedSessionQuery;
use super::SavedSessionRow;
use super::SavedSessionScope;
use super::SavedSessionSort;
use super::SavedSessionSource;
use super::SessionUpdateRange;

use crate::app_server_session::AppServerSession;
use crate::app_server_session::ThreadParamsMode;
use codex_app_server_client::AppServerClient;
use codex_app_server_client::CloudClient;
use codex_app_server_client::CloudOperation;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::JSONRPCErrorError;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::ThreadSearchRole;
use codex_app_server_protocol::ThreadSortKey;
use codex_app_server_protocol::ThreadSourceKind;
use pretty_assertions::assert_eq;
use serde_json::Value;
use serde_json::json;
use std::io;
use std::ops::ControlFlow;

async fn read_session_pages(
    server: &mut AppServerSession,
    scope: &SavedSessionScope<'_>,
    query: &SavedSessionQuery,
    limit: Option<usize>,
    output: &mut impl super::SessionOutput,
) -> color_eyre::Result<()> {
    super::read_session_pages(server, scope, query, limit, output, /*table*/ false).await
}

async fn list_sessions(
    server: &mut AppServerSession,
    archived: bool,
    query: &SavedSessionQuery,
    cwd: Option<&str>,
    range: SessionUpdateRange,
    sort_direction: SortDirection,
    limit: Option<usize>,
) -> color_eyre::Result<Vec<SavedSessionRow>> {
    let mut rows = Vec::new();
    read_session_pages(
        server,
        &SavedSessionScope {
            current_account_only: false,
            activity: None,
            created: Default::default(),
            model_providers: &[],
            git_branch: None,
            sources: &[],
            archived,
            cwds: cwd.map(str::to_owned).as_slice(),
            range,
            sort: SavedSessionSort::Updated,
            sort_direction,
        },
        query,
        limit,
        &mut rows,
    )
    .await?;
    Ok(rows)
}

fn thread_id(id: usize) -> String {
    format!("00000000-0000-4000-8000-{id:012}")
}

fn row(id: usize, updated_at: i64, source: Value) -> Value {
    let id = thread_id(id);
    json!({
        "id":id, "sessionId":id, "name":"Field notes", "preview":"original preview",
        "updatedAt":updated_at, "createdAt":1, "cwd":r"C:\notes", "source":source,
        "ephemeral":false, "modelProvider":"other", "cliVersion":"test",
        "status":{"type":"notLoaded"}, "turns":[]
    })
}

#[tokio::test]
async fn insensitive_title_search_pages_and_falls_back_once_on_older_servers()
-> color_eyre::Result<()> {
    let term = "RÉSUMÉ checklist %_";
    for (legacy, first_match) in [(false, false), (false, true), (true, false)] {
        let (client, mut requests, _events) = CloudClient::channel(2);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let task = tokio::spawn(async move {
            if legacy {
                let command = requests.recv().await.unwrap();
                let CloudOperation::Request(rpc) = command.operation else {
                    panic!("expected request");
                };
                assert!(matches!(*rpc, ClientRequest::ThreadListTitleMatches { .. }));
                command
                    .response
                    .send(Ok(Err(JSONRPCErrorError {
                        code: -32601,
                        message: "Method not found".into(),
                        data: None,
                    })))
                    .unwrap();
            }
            for cursor in [None, Some("older")] {
                let command = requests.recv().await.unwrap();
                let CloudOperation::Request(rpc) = command.operation else {
                    panic!("expected request");
                };
                let params = match *rpc {
                    ClientRequest::ThreadList { params, .. } if legacy => params,
                    ClientRequest::ThreadListTitleMatches { params, .. } if !legacy => params,
                    other => panic!("unexpected catalog request: {other:?}"),
                };
                assert_eq!(params.search_term.as_deref(), (!legacy).then_some(term));
                assert_eq!(params.cursor.as_deref(), cursor);
                let expected_limit = match (legacy, first_match, cursor) {
                    (true, _, _) | (false, false, Some(_)) => 100,
                    (false, true, None) => 2,
                    _ => 1,
                };
                assert_eq!(params.limit, Some(expected_limit));
                let data = if cursor.is_some() || first_match {
                    let id = if cursor.is_some() { 2 } else { 1 };
                    let mut entry = row(id, 3 - id as i64, json!("cli"));
                    entry["preview"] = json!("Résumé checklist %_");
                    vec![entry]
                } else if legacy {
                    vec![row(1, 3, json!("cli"))]
                } else {
                    vec![]
                };
                let response = json!({
                    "data": data,
                    "nextCursor": if cursor.is_none() { "older" } else { "unused" },
                });
                command.response.send(Ok(Ok(response))).unwrap();
            }
        });
        let query =
            SavedSessionQuery::TitlesIgnoringCase(codex_thread_store::LiteralMatcher::new(term));
        let rows = list_sessions(
            &mut server,
            false,
            &query,
            None,
            SessionUpdateRange::default(),
            SortDirection::Desc,
            Some(if first_match { 2 } else { 1 }),
        )
        .await?;
        assert_eq!(rows.len(), if first_match { 2 } else { 1 });
        assert_eq!(rows.last().unwrap().id, thread_id(2));
        assert_eq!(rows[0].name.as_deref(), Some("Field notes"));
        assert_eq!(rows[0].preview, "Résumé checklist %_");
        task.await?;
    }
    Ok(())
}

#[tokio::test]
async fn insensitive_title_count_falls_back_to_ids_then_rows_on_older_peers()
-> color_eyre::Result<()> {
    for probes in 0..=2 {
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let replies = tokio::spawn(async move {
            for depth in 0..=probes {
                let request = requests.recv().await.unwrap();
                let CloudOperation::Request(rpc) = request.operation else {
                    panic!("expected title lookup")
                };
                let params = match *rpc {
                    ClientRequest::ThreadListTitleMatchCount { params, .. } if depth == 0 => params,
                    ClientRequest::ThreadListTitleMatchIds { params, .. } if depth == 1 => params,
                    ClientRequest::ThreadListTitleMatches { params, .. } if depth == 2 => params,
                    _ => panic!("unexpected title request"),
                };
                assert_eq!(params.search_term.as_deref(), Some("RÉSUMÉ"));
                assert_eq!(params.limit, Some(2));
                let reply = if depth < probes {
                    Err(JSONRPCErrorError {
                        code: -32601,
                        message: "Method not found".into(),
                        data: None,
                    })
                } else {
                    Ok(match depth {
                        0 => json!({"count":1}),
                        1 => json!({"ids":[thread_id(9)],"nextCursor":null}),
                        _ => json!({"data":[row(9,1,json!("cli"))],"nextCursor":null}),
                    })
                };
                request.response.send(Ok(reply)).unwrap();
            }
        });
        let mut count = 0usize;
        read_session_pages(
            &mut server,
            &SavedSessionScope {
                current_account_only: false,
                activity: None,
                archived: false,
                cwds: &[],
                model_providers: &[],
                git_branch: None,
                range: Default::default(),
                created: Default::default(),
                sort: SavedSessionSort::Updated,
                sort_direction: SortDirection::Desc,
                sources: &[],
            },
            &SavedSessionQuery::TitlesIgnoringCase(codex_thread_store::LiteralMatcher::new(
                "RÉSUMÉ",
            )),
            Some(2),
            &mut count,
        )
        .await?;
        assert_eq!(count, 1);
        replies.await?;
    }
    Ok(())
}

#[tokio::test]
async fn merges_short_pages_and_falls_back_only_for_an_older_source_enum() -> color_eyre::Result<()>
{
    for (archived, sort_direction) in [
        (false, SortDirection::Desc),
        (true, SortDirection::Desc),
        (false, SortDirection::Asc),
        (true, SortDirection::Asc),
    ] {
        for legacy in [false, true] {
            for limit in [Some(3), None] {
                let (client, mut requests, _events) = CloudClient::channel(2);
                let mut server = AppServerSession::new(
                    crate::backend_id::BackendId::new(),
                    AppServerClient::Cloud(client),
                    ThreadParamsMode::Remote,
                );
                let task = tokio::spawn(async move {
                    let mut calls = 0;
                    while let Some(command) = requests.recv().await {
                        let CloudOperation::Request(rpc) = command.operation else {
                            panic!("unexpected histories or writes")
                        };
                        let ClientRequest::ThreadList { params, .. } = *rpc else {
                            panic!("only thread/list is needed")
                        };
                        assert_eq!(params.archived, Some(archived));
                        assert_eq!(params.search_term.as_deref(), Some("notes"));
                        assert_eq!(params.sort_key, Some(ThreadSortKey::UpdatedAt));
                        assert_eq!(params.sort_direction, Some(sort_direction));
                        assert_eq!(params.model_providers, Some(Vec::new()));
                        assert!(!params.include_attached_threads);
                        assert!(params.use_state_db_only);
                        let source = params.source_kinds.expect("source scope");
                        let interactive = source.is_empty();
                        let combined = source.contains(&ThreadSourceKind::Interactive);
                        let offset: usize =
                            params.cursor.as_deref().unwrap_or("0").parse().unwrap();
                        let page = if combined && legacy {
                            Err(JSONRPCErrorError {
                                code: -32600,
                                message:
                                    "Invalid request: unknown variant `interactive`, expected `cli`"
                                        .into(),
                                data: None,
                            })
                        } else {
                            let all = [
                                row(1, 9, json!({"custom":"atlas"})),
                                row(2, 9, json!("exec")),
                                row(3, 9, json!("cli")),
                                row(4, 9, json!("appServer")),
                                row(5, 8, json!("vscode")),
                            ];
                            // The combined server knows the interleaved millisecond order.
                            let mut order = if combined {
                                vec![0, 1, 2, 3, 4]
                            } else if interactive {
                                vec![0, 2, 4]
                            } else {
                                vec![1, 3]
                            };
                            if sort_direction == SortDirection::Asc {
                                order.reverse();
                            }
                            let end =
                                (offset + 2.min(params.limit.unwrap() as usize)).min(order.len());
                            let next = (end < order.len()).then(|| end.to_string());
                            Ok(
                                json!({"data":order[offset..end].iter().map(|i| &all[*i]).collect::<Vec<_>>(),
                            "nextCursor":next,"readStates":null,"backwardsCursor":null}),
                            )
                        };
                        calls += 1;
                        command.response.send(Ok(page)).unwrap();
                    }
                    calls
                });
                let got = list_sessions(
                    &mut server,
                    archived,
                    &SavedSessionQuery::Titles(Some("notes".into())),
                    None,
                    SessionUpdateRange::default(),
                    sort_direction,
                    limit,
                )
                .await?;
                let ids: Vec<_> = got
                    .iter()
                    .map(|s| s.id[24..].parse::<usize>().unwrap())
                    .collect();
                let mut expected = match (sort_direction, legacy) {
                    (SortDirection::Desc, false) => vec![1, 2, 3, 4, 5],
                    (SortDirection::Desc, true) => vec![1, 3, 2, 4, 5],
                    (SortDirection::Asc, false) => vec![5, 4, 3, 2, 1],
                    (SortDirection::Asc, true) => vec![5, 3, 1, 4, 2],
                };
                expected.truncate(limit.unwrap_or(5));
                assert_eq!(ids, expected);
                assert_eq!(got[0].cwd, r"C:\notes");
                assert_eq!(got[0].preview, "original preview");
                drop(server);
                let calls = task.await?;
                if !legacy && limit.is_some() {
                    assert_eq!(calls, 2);
                }
            }
        }
    }
    Ok(())
}

#[tokio::test]
async fn requested_sources_filter_each_page_before_the_limit() -> color_eyre::Result<()> {
    for (archived, query) in [
        (false, SavedSessionQuery::Titles(Some("notes".into()))),
        (true, SavedSessionQuery::Content("notes".into())),
    ] {
        let (client, mut requests, _events) = CloudClient::channel(2);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let job = tokio::spawn(async move {
            for (page, source) in [json!("cli"), json!("appServer"), json!("exec")]
                .into_iter()
                .enumerate()
            {
                let request = requests.recv().await.expect("request next page");
                let CloudOperation::Request(rpc) = request.operation else {
                    panic!("expected a list or a search")
                };
                let (kinds, cursor, request_archived, term) = match *rpc {
                    ClientRequest::ThreadSearch { params, .. } if archived => (
                        params.source_kinds,
                        params.cursor,
                        params.archived,
                        Some(params.search_term),
                    ),
                    ClientRequest::ThreadList { params, .. } if !archived => (
                        params.source_kinds,
                        params.cursor,
                        params.archived,
                        params.search_term,
                    ),
                    other => panic!("unexpected request {other:?}"),
                };
                assert_eq!(
                    kinds,
                    Some(vec![ThreadSourceKind::Exec, ThreadSourceKind::AppServer])
                );
                assert_eq!(cursor, (page > 0).then(|| page.to_string()));
                assert_eq!(request_archived, Some(archived));
                assert_eq!(term.as_deref(), Some("notes"));
                let thread = row(page + 1, 30 - page as i64, source);
                let item = if archived {
                    json!({"thread":thread,"snippet":"notes 🧭"})
                } else {
                    thread
                };
                request
                    .response
                    .send(Ok(Ok(
                        json!({"data":[item],"nextCursor":(page+1).to_string()}),
                    )))
                    .unwrap();
            }
            assert!(requests.recv().await.is_none());
        });
        let scope = SavedSessionScope {
            current_account_only: false,
            activity: None,
            created: Default::default(),
            model_providers: &[],
            git_branch: None,
            archived,
            cwds: &[],
            range: SessionUpdateRange::default(),
            sort: SavedSessionSort::Updated,
            sort_direction: SortDirection::Desc,
            sources: &[SavedSessionSource::Exec, SavedSessionSource::AppServer],
        };
        let mut rows = Vec::new();
        read_session_pages(&mut server, &scope, &query, Some(2), &mut rows).await?;
        assert_eq!(
            rows.iter().map(|r| &r.id).collect::<Vec<_>>(),
            vec![&thread_id(2), &thread_id(3)]
        );
        assert_eq!(rows[0].snippet.as_deref(), archived.then_some("notes 🧭"));
        drop(server);
        job.await?;
    }
    Ok(())
}

#[tokio::test]
async fn branch_filter_checks_each_page_on_servers_that_ignore_or_reject_it()
-> color_eyre::Result<()> {
    const BRANCH: &str = "release/Field-v2";
    for content in [false, true] {
        for reject in [false, true] {
            let (client, mut requests, _events) = CloudClient::channel(2);
            let mut server = AppServerSession::new(
                crate::backend_id::BackendId::new(),
                AppServerClient::Cloud(client),
                ThreadParamsMode::Remote,
            );
            let task = tokio::spawn(async move {
                let mut rejected = false;
                let mut page = 0;
                while let Some(request) = requests.recv().await {
                    let CloudOperation::Request(rpc) = request.operation else {
                        panic!("expected a saved-session query")
                    };
                    let (branch, cursor, limit) = match *rpc {
                        ClientRequest::ThreadList { params, .. } if !content => {
                            (params.git_branch, params.cursor, params.limit)
                        }
                        ClientRequest::ThreadSearch { params, .. } if content => {
                            (params.git_branch, params.cursor, params.limit)
                        }
                        other => panic!("unexpected request {other:?}"),
                    };
                    assert_eq!(branch.as_deref(), (!rejected).then_some(BRANCH));
                    assert_eq!(cursor, (page > 0).then(|| page.to_string()));
                    assert_eq!(limit, Some(if rejected || page > 0 { 100 } else { 1 }));
                    if reject && !rejected {
                        rejected = true;
                        request
                            .response
                            .send(Ok(Err(JSONRPCErrorError {
                                code: -32602,
                                message: "Invalid params: unknown field `gitBranch`".into(),
                                data: None,
                            })))
                            .unwrap();
                        continue;
                    }
                    let mut thread = row(page + 1, 10 - page as i64, json!("cli"));
                    if page != 0 {
                        thread["gitInfo"] =
                            json!({"branch":if page == 1 {"release/field-v2"} else {BRANCH}});
                    }
                    let item = if content {
                        json!({"thread":thread,"snippet":"notes"})
                    } else {
                        thread
                    };
                    page += 1;
                    request
                        .response
                        .send(Ok(Ok(json!({"data":[item],"nextCursor":page.to_string()}))))
                        .unwrap();
                }
                assert_eq!(page, 3);
            });
            let scope = SavedSessionScope {
                current_account_only: false,
                activity: None,
                created: Default::default(),
                archived: content,
                cwds: &[],
                model_providers: &[],
                git_branch: Some(BRANCH),
                range: SessionUpdateRange::default(),
                sort: SavedSessionSort::Updated,
                sort_direction: SortDirection::Desc,
                sources: &[],
            };
            let query = if content {
                SavedSessionQuery::Content("notes".into())
            } else {
                SavedSessionQuery::Titles(None)
            };
            let mut rows = Vec::new();
            read_session_pages(&mut server, &scope, &query, Some(1), &mut rows).await?;
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].id, thread_id(3));
            assert_eq!(rows[0].snippet.as_deref(), content.then_some("notes"));
            assert_eq!(rows[0].git_branch.as_deref(), Some(BRANCH));
            drop(server);
            task.await?;
        }
    }
    Ok(())
}

#[tokio::test]
async fn unconfirmed_provider_pages_use_full_rows_before_applying_the_limit()
-> color_eyre::Result<()> {
    for content in [false, true] {
        for (rejects_providers, rejects_empty_list) in [(false, false), (true, false), (true, true)]
        {
            if content && rejects_empty_list {
                continue;
            }
            let (client, mut requests, _events) = CloudClient::channel(1);
            let mut server = AppServerSession::new(
                crate::backend_id::BackendId::new(),
                AppServerClient::Cloud(client),
                ThreadParamsMode::Remote,
            );
            let job = tokio::spawn(async move {
                for step in 0..if rejects_empty_list { 3 } else { 4 } {
                    let command = requests.recv().await.unwrap();
                    let CloudOperation::Request(rpc) = command.operation else {
                        panic!("expected a saved-session query")
                    };
                    let (providers, cursor) = match *rpc {
                        ClientRequest::ThreadListSavedIds { params, .. }
                            if !content && step == 0 =>
                        {
                            (params.model_providers, params.cursor)
                        }
                        ClientRequest::ThreadSearchSavedIds { params, .. }
                            if content && step == 0 =>
                        {
                            (params.model_providers, params.cursor)
                        }
                        ClientRequest::ThreadList { params, .. } if !content && step > 0 => {
                            (params.model_providers, params.cursor)
                        }
                        ClientRequest::ThreadSearch { params, .. } if content && step > 0 => {
                            (params.model_providers, params.cursor)
                        }
                        request => panic!("unexpected {request:?}"),
                    };
                    let scoped = step < 2;
                    let expected = if scoped {
                        Some(vec!["Local".to_owned(), "hosted".to_owned()])
                    } else if !content {
                        Some(Vec::new())
                    } else {
                        None
                    };
                    assert_eq!(providers, expected);
                    assert_eq!(cursor.as_deref(), (step == 3).then_some("next"));
                    let reply =
                        if (scoped && rejects_providers) || (rejects_empty_list && step == 2) {
                            Err(JSONRPCErrorError {
                                code: -32602,
                                message: "unknown field `modelProviders`".to_owned(),
                                data: None,
                            })
                        } else if step == 0 {
                            Ok(json!({"ids":[thread_id(1)], "nextCursor":null}))
                        } else {
                            let rows = match step {
                                // A legacy server's filtered page can omit its default-provider rows.
                                1 => vec![(3, "hosted")],
                                2 => vec![(1, "local"), (2, "Local")],
                                _ => vec![(3, "hosted")],
                            };
                            let data: Vec<_> = rows
                                .into_iter()
                                .map(|(id, provider)| {
                                    let mut thread = row(id, 9 - id as i64, json!("cli"));
                                    thread["modelProvider"] = json!(provider);
                                    if content {
                                        json!({"thread":thread, "snippet":"needle"})
                                    } else {
                                        thread
                                    }
                                })
                                .collect();
                            Ok(json!({"data":data, "nextCursor":(step == 2).then_some("next")}))
                        };
                    command.response.send(Ok(reply)).unwrap();
                }
            });
            let scope = SavedSessionScope {
                current_account_only: false,
                activity: None,
                model_providers: &["Local".into(), "hosted".into()],
                git_branch: None,
                archived: false,
                cwds: &[],
                range: Default::default(),
                created: Default::default(),
                sort: SavedSessionSort::Updated,
                sort_direction: SortDirection::Desc,
                sources: &[],
            };
            let query = if content {
                SavedSessionQuery::Content("needle".into())
            } else {
                SavedSessionQuery::Titles(None)
            };
            let collected = std::cell::RefCell::new(Vec::new());
            let mut ids = super::BufferedIds {
                visit: |id: uuid::Uuid| {
                    collected.borrow_mut().push(id);
                    Ok(ControlFlow::Continue(()))
                },
                restart: || collected.borrow_mut().clear(),
            };
            let result = read_session_pages(&mut server, &scope, &query, Some(2), &mut ids).await;
            if rejects_empty_list {
                assert_eq!(
                    result.unwrap_err().to_string(),
                    super::ALL_PROVIDERS_UNSUPPORTED
                );
                assert!(collected.borrow().is_empty());
            } else {
                result?;
                assert_eq!(
                    collected
                        .borrow()
                        .iter()
                        .map(ToString::to_string)
                        .collect::<Vec<_>>(),
                    [thread_id(2), thread_id(3)]
                );
            }
            job.await?;
        }
    }
    Ok(())
}

#[tokio::test]
async fn legacy_interactive_fallback_preserves_explicit_sources() -> color_eyre::Result<()> {
    for mixed in [true, false] {
        let (client, mut requests, _events) = CloudClient::channel(2);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let task = tokio::spawn(async move {
            let mut kinds_seen = Vec::new();
            while let Some(request) = requests.recv().await {
                let CloudOperation::Request(rpc) = request.operation else {
                    panic!("expected list")
                };
                let ClientRequest::ThreadList { params, .. } = *rpc else {
                    panic!("expected list")
                };
                let kinds = params.source_kinds.unwrap();
                let reply = if kinds.contains(&ThreadSourceKind::Interactive) {
                    Err(JSONRPCErrorError {
                        code: -32602,
                        message: "unknown variant `interactive`, expected `cli`".into(),
                        data: None,
                    })
                } else {
                    let data = if kinds.is_empty() {
                        vec![
                            row(1, 3, json!({"custom":"atlas"})),
                            row(2, 2, json!({"custom":"unlisted"})),
                        ]
                    } else {
                        vec![row(3, 1, json!("exec"))]
                    };
                    Ok(json!({"data":data,"nextCursor":null}))
                };
                kinds_seen.push(kinds);
                request.response.send(Ok(reply)).unwrap();
            }
            kinds_seen
        });
        let mut sources = vec![SavedSessionSource::Interactive];
        if mixed {
            sources.push(SavedSessionSource::Exec);
        }
        let scope = SavedSessionScope {
            current_account_only: false,
            activity: None,
            created: Default::default(),
            model_providers: &[],
            git_branch: None,
            archived: false,
            cwds: &[],
            range: SessionUpdateRange::default(),
            sort: SavedSessionSort::Updated,
            sort_direction: SortDirection::Desc,
            sources: &sources,
        };
        let mut rows = Vec::new();
        read_session_pages(
            &mut server,
            &scope,
            &SavedSessionQuery::Titles(None),
            None,
            &mut rows,
        )
        .await?;
        drop(server);
        let mut expected_kinds = vec![sources.iter().map(|s| s.kind()).collect(), vec![]];
        let mut expected_ids = vec![thread_id(1)];
        if mixed {
            expected_ids.push(thread_id(3));
            expected_kinds.push(vec![ThreadSourceKind::Exec]);
        }
        assert_eq!(task.await?, expected_kinds);
        assert_eq!(
            rows.into_iter().map(|r| r.id).collect::<Vec<_>>(),
            expected_ids
        );
    }
    Ok(())
}

#[tokio::test]
async fn creation_order_merges_split_sources_across_pages_after_filtering_updates()
-> color_eyre::Result<()> {
    for direction in [SortDirection::Desc, SortDirection::Asc] {
        let (client, mut requests, _events) = CloudClient::channel(2);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let job = tokio::spawn(async move {
            while let Some(request) = requests.recv().await {
                let CloudOperation::Request(rpc) = request.operation else {
                    panic!()
                };
                let ClientRequest::ThreadList { params, .. } = *rpc else {
                    panic!()
                };
                assert_eq!(params.sort_key, Some(ThreadSortKey::CreatedAt));
                assert_eq!(params.sort_direction, Some(direction));
                assert_eq!(params.search_term.as_deref(), Some("notes"));
                assert_eq!(params.updated_since, Some(8));
                assert_eq!(
                    (params.created_since, params.created_before),
                    (Some(1), Some(2))
                );
                let kinds = params.source_kinds.unwrap();
                let response = if kinds.contains(&ThreadSourceKind::Interactive) {
                    Err(JSONRPCErrorError {
                        code: -32600,
                        message: "unknown variant `interactive`, expected `cli`".into(),
                        data: None,
                    })
                } else {
                    // Two sources interleave within one second. Rows 2 and 3 share a millisecond.
                    let (source, mut records) = if kinds.is_empty() {
                        ("cli", vec![(1, 1300, 9), (3, 1700, 10), (5, 2900, 9)])
                    } else {
                        ("exec", vec![(2, 1700, 8), (4, 1800, 11)])
                    };
                    if direction == SortDirection::Desc {
                        records.reverse();
                    }
                    let index: usize = params.cursor.as_deref().unwrap_or("0").parse().unwrap();
                    let (id, ms, updated) = records[index];
                    let mut thread = row(id, updated, json!(source));
                    thread["createdAt"] = json!(ms / 1000);
                    Ok(json!({
                        "data":[thread], "creationTimesMs":{(thread_id(id)):ms},
                        "nextCursor":(index+1<records.len()).then(||(index+1).to_string())
                    }))
                };
                request.response.send(Ok(response)).unwrap();
            }
        });
        let scope = SavedSessionScope {
            current_account_only: false,
            activity: None,
            created: SessionUpdateRange {
                since: Some(1),
                before: Some(2),
            },
            archived: false,
            cwds: &[],
            model_providers: &[],
            git_branch: None,
            sources: &[],
            sort: SavedSessionSort::Created,
            sort_direction: direction,
            range: SessionUpdateRange {
                since: Some(8),
                before: None,
            },
        };
        let mut rows = Vec::new();
        read_session_pages(
            &mut server,
            &scope,
            &SavedSessionQuery::Titles(Some("notes".into())),
            Some(3),
            &mut rows,
        )
        .await?;
        let expected = match direction {
            SortDirection::Asc => [1, 2, 3],
            SortDirection::Desc => [4, 3, 2],
        };
        assert_eq!(
            rows.into_iter().map(|r| r.id).collect::<Vec<_>>(),
            expected.map(thread_id)
        );
        drop(server);
        job.await?;
    }
    Ok(())
}

#[tokio::test]
async fn content_search_keeps_server_snippets_with_their_threads() -> color_eyre::Result<()> {
    use codex_app_server_protocol::ThreadSearchSortKey;

    for (legacy, archived, sort, sort_direction) in [
        (false, false, SavedSessionSort::Updated, SortDirection::Desc),
        (true, true, SavedSessionSort::Created, SortDirection::Desc),
        (false, true, SavedSessionSort::Created, SortDirection::Asc),
        (true, false, SavedSessionSort::Updated, SortDirection::Asc),
    ] {
        let (client, mut requests, _events) = CloudClient::channel(2);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let job = tokio::spawn(async move {
            let mut calls = 0;
            while let Some(command) = requests.recv().await {
                let CloudOperation::Request(rpc) = command.operation else {
                    panic!("expected only searches")
                };
                let ClientRequest::ThreadSearch { params, .. } = *rpc else {
                    panic!("no title search or history reads")
                };
                assert_eq!(params.archived, Some(archived));
                assert_eq!(params.search_term, "deep sample");
                assert_eq!(
                    params.sort_key,
                    Some(match sort {
                        SavedSessionSort::Updated => ThreadSearchSortKey::UpdatedAt,
                        SavedSessionSort::Created => ThreadSearchSortKey::CreatedAt,
                    })
                );
                assert_eq!(params.sort_direction, Some(sort_direction));
                assert!(!params.include_attached_threads && !params.current_account_only);
                let kinds = params.source_kinds.unwrap();
                let combined = kinds.contains(&ThreadSourceKind::Interactive);
                let first = params.cursor.is_none();
                let response = if combined && legacy {
                    Err(JSONRPCErrorError {
                        code: -32600,
                        message: "Invalid request: unknown variant `interactive`, expected `cli`"
                            .into(),
                        data: None,
                    })
                } else {
                    let custom = match (combined, sort_direction) {
                        (true, SortDirection::Desc) => first == (sort == SavedSessionSort::Updated),
                        (true, SortDirection::Asc) => first == (sort == SavedSessionSort::Created),
                        (false, _) => kinds.is_empty(),
                    };
                    let (id, updated, src) = if custom {
                        (1, 9, json!({"custom":"atlas"}))
                    } else {
                        (2, 8, json!("exec"))
                    };
                    let mut thread = row(id, updated, src);
                    thread["createdAt"] = json!(id);
                    let next = (combined && first).then_some("next");
                    Ok(
                        json!({"data":[{"thread":thread,"snippet":format!("deep sample {id} 🧭")}],"nextCursor":next}),
                    )
                };
                calls += 1;
                command.response.send(Ok(response)).unwrap();
            }
            calls
        });
        let mut got = Vec::new();
        read_session_pages(
            &mut server,
            &SavedSessionScope {
                current_account_only: false,
                activity: None,
                created: Default::default(),
                model_providers: &[],
                git_branch: None,
                sources: &[],
                archived,
                cwds: &[],
                range: SessionUpdateRange::default(),
                sort,
                sort_direction,
            },
            &SavedSessionQuery::Content("deep sample".into()),
            Some(2),
            &mut |row: SavedSessionRow| {
                got.push(row);
                Ok(ControlFlow::Continue(()))
            },
        )
        .await?;
        assert_eq!(got.len(), 2);
        let expected_ids = match (sort, sort_direction) {
            (SavedSessionSort::Created, SortDirection::Asc)
            | (SavedSessionSort::Updated, SortDirection::Desc) => [1, 2],
            _ => [2, 1],
        };
        for (row, id) in got.iter().zip(expected_ids) {
            assert_eq!(row.id, thread_id(id));
            assert_eq!(row.preview, "original preview");
            assert_eq!(row.snippet, Some(format!("deep sample {id} 🧭")));
        }
        drop(server);
        assert_eq!(job.await?, if legacy { 3 } else { 2 });
    }
    Ok(())
}

#[tokio::test]
async fn unsupported_content_search_does_not_become_a_title_search() -> color_eyre::Result<()> {
    let (client, mut requests, _events) = CloudClient::channel(1);
    let mut server = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        AppServerClient::Cloud(client),
        ThreadParamsMode::Remote,
    );
    let job = tokio::spawn(async move {
        let req = requests.recv().await.unwrap();
        let CloudOperation::Request(rpc) = req.operation else {
            panic!("expected a content search request");
        };
        assert!(matches!(*rpc, ClientRequest::ThreadSearch { .. }));
        req.response
            .send(Ok(Err(JSONRPCErrorError {
                code: -32601,
                message: "Method not found".to_string(),
                data: None,
            })))
            .unwrap();
        assert!(requests.recv().await.is_none());
    });
    let err = list_sessions(
        &mut server,
        false,
        &SavedSessionQuery::Content("match".into()),
        None,
        SessionUpdateRange::default(),
        SortDirection::Desc,
        None,
    )
    .await
    .unwrap_err();
    assert!(
        err.to_string()
            .contains("does not support saved conversation content search")
    );
    drop(server);
    job.await?;
    Ok(())
}

#[tokio::test]
async fn ignores_children_duplicates_and_empty_pages_and_rejects_repeated_cursors()
-> color_eyre::Result<()> {
    for cycle in [false, true] {
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let job = tokio::spawn(async move {
            let mut child = row(2, 7, json!("cli"));
            child["parentThreadId"] = json!("parent");
            let mut temp = row(3, 6, json!("cli"));
            temp["ephemeral"] = json!(true);
            let mut attached = row(4, 6, json!("cli"));
            attached["attachedToThreadId"] = json!("parent");
            let saved = row(1, 8, json!("exec"));
            let responses = [
                json!({"data":[],"nextCursor":"next"}),
                json!({"data":[saved,child,temp,attached,saved],"nextCursor":if cycle {Some("next")} else {None}}),
            ];
            for response in responses {
                let command = requests.recv().await.unwrap();
                command.response.send(Ok(Ok(response))).unwrap();
            }
        });
        let result = list_sessions(
            &mut server,
            false,
            &SavedSessionQuery::Titles(None),
            None,
            SessionUpdateRange::default(),
            SortDirection::Desc,
            None,
        )
        .await;
        if cycle {
            assert!(result.unwrap_err().to_string().contains("repeated"));
        } else {
            let got = result?;
            assert_eq!(got.len(), 1);
            assert!(got[0].id.ends_with("001"));
        }
        job.await?;
    }
    Ok(())
}

#[tokio::test]
async fn page_size_grows_across_skipped_rows_and_resets_after_a_match() -> color_eyre::Result<()> {
    let (client, mut requests, _events) = CloudClient::channel(1);
    let mut server = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        AppServerClient::Cloud(client),
        ThreadParamsMode::Remote,
    );
    let job = tokio::spawn(async move {
        let first = row(1, 7, json!("cli"));
        let mut child = row(2, 6, json!("cli"));
        child["parentThreadId"] = first["id"].clone();
        let mut attached = row(3, 5, json!("cli"));
        attached["attachedToThreadId"] = first["id"].clone();
        let mut temporary = row(4, 4, json!("cli"));
        temporary["ephemeral"] = json!(true);
        let pages = [
            vec![first.clone(), first, child],
            vec![attached, temporary],
            vec![row(5, 3, json!("exec"))],
            vec![row(6, 2, json!("cli"))],
        ];
        let mut limits = Vec::new();
        for (index, data) in pages.into_iter().enumerate() {
            let command = requests.recv().await.expect("next session page");
            let CloudOperation::Request(rpc) = command.operation else {
                panic!("expected a request");
            };
            let ClientRequest::ThreadList { params, .. } = *rpc else {
                panic!("expected thread/list");
            };
            assert_eq!(params.cursor, (index > 0).then(|| index.to_string()));
            limits.push(params.limit.unwrap());
            let page = json!({"data": data, "nextCursor": (index + 1).to_string()});
            command.response.send(Ok(Ok(page))).unwrap();
        }
        limits
    });
    let rows = list_sessions(
        &mut server,
        false,
        &SavedSessionQuery::Titles(None),
        None,
        SessionUpdateRange::default(),
        SortDirection::Desc,
        Some(3),
    )
    .await?;
    let ids: Vec<_> = rows.into_iter().map(|row| row.id).collect();
    assert_eq!(ids, [thread_id(1), thread_id(5), thread_id(6)]);
    assert_eq!(job.await?, [3, 4, 6, 1]);
    Ok(())
}

#[tokio::test]
async fn a_confirmed_remote_directory_uses_the_saved_search_page_directly() -> color_eyre::Result<()>
{
    use codex_app_server_protocol::ThreadListCwdFilter;

    let (client, mut requests, _events) = CloudClient::channel(1);
    let mut server = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        AppServerClient::Cloud(client),
        ThreadParamsMode::Remote,
    );
    let alias = r"C:\remote\link";
    let task = tokio::spawn(async move {
        let command = requests.recv().await.unwrap();
        let CloudOperation::Request(rpc) = command.operation else {
            panic!("expected a scoped content search")
        };
        let ClientRequest::ThreadSearch { params, .. } = *rpc else {
            panic!("expected thread/search")
        };
        assert_eq!(params.cwd, Some(ThreadListCwdFilter::One(alias.into())));
        let response = json!({"data":[{"thread":row(3,3,json!("exec")), "snippet":"native hit"}],
            "nextCursor":"older","cwdFilterApplied":true});
        command.response.send(Ok(Ok(response))).unwrap();
        assert!(
            requests.recv().await.is_none(),
            "a scoped page at its limit is complete"
        );
    });
    let rows = list_sessions(
        &mut server,
        false,
        &SavedSessionQuery::Content("hit".into()),
        Some(alias),
        SessionUpdateRange::default(),
        SortDirection::Desc,
        Some(1),
    )
    .await?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].cwd, r"C:\notes");
    assert_eq!(rows[0].snippet.as_deref(), Some("native hit"));
    drop(server);
    task.await?;
    Ok(())
}

#[tokio::test]
async fn repeated_directories_keep_one_order_and_limit_on_array_and_scalar_servers()
-> color_eyre::Result<()> {
    use codex_app_server_protocol::ThreadListCwdFilter;

    let dirs = vec!["../trees/b".to_owned(), "../alias/a".to_owned()];
    for content in [false, true] {
        for scalar_only in [false, true] {
            let (client, mut requests, _events) = CloudClient::channel(1);
            let mut server = AppServerSession::new(
                crate::backend_id::BackendId::new(),
                AppServerClient::Cloud(client),
                ThreadParamsMode::Remote,
            );
            let expected_dirs = dirs.clone();
            let replies = tokio::spawn(async move {
                let mut scoped = 0;
                let mut unscoped = 0;
                let mut scalar = Vec::new();
                while let Some(command) = requests.recv().await {
                    let CloudOperation::Request(rpc) = command.operation else {
                        panic!("expected saved sessions request");
                    };
                    let (cwd, included_ids, search, limit) = match *rpc {
                        ClientRequest::ThreadSearch { params, .. } => {
                            (params.cwd, None, true, params.limit)
                        }
                        ClientRequest::ThreadList { params, .. } => {
                            (params.cwd, params.included_thread_ids, false, params.limit)
                        }
                        _ => panic!("unexpected request"),
                    };
                    let ids = match cwd {
                        Some(ThreadListCwdFilter::Many(values)) => {
                            assert_eq!(values, expected_dirs);
                            assert_eq!(search, content);
                            assert_eq!(limit, Some(2));
                            scoped += 1;
                            if scalar_only {
                                command
                                    .response
                                    .send(Ok(Err(JSONRPCErrorError {
                                        code: -32602,
                                        message: "invalid type: sequence, expected a string".into(),
                                        data: None,
                                    })))
                                    .unwrap();
                                continue;
                            }
                            vec![1, 2]
                        }
                        None => {
                            assert!(scalar_only);
                            assert_eq!(search, content);
                            assert_eq!(limit, Some(100));
                            unscoped += 1;
                            vec![0, 1, 2, 3]
                        }
                        Some(ThreadListCwdFilter::One(value)) => {
                            assert!(scalar_only && !search);
                            assert_eq!(included_ids.unwrap().len(), 4);
                            let values = if value == expected_dirs[0] {
                                vec![2, 3]
                            } else {
                                assert_eq!(value, expected_dirs[1]);
                                vec![1, 2]
                            };
                            scalar.push(value);
                            values
                        }
                    };
                    let data: Vec<_> = ids
                        .into_iter()
                        .map(|id| {
                            let thread = row(id, 5 - id as i64, json!("exec"));
                            if search {
                                json!({"thread":thread,"snippet":"needle"})
                            } else {
                                thread
                            }
                        })
                        .collect();
                    let reply = if search {
                        json!({"data":data,"nextCursor":null,"cwdFilterApplied":!scalar_only})
                    } else {
                        json!({"data":data,"nextCursor":null})
                    };
                    command.response.send(Ok(Ok(reply))).unwrap();
                }
                assert_eq!(scoped, 1);
                assert_eq!(unscoped, usize::from(scalar_only));
                if scalar_only {
                    assert_eq!(scalar, expected_dirs);
                }
            });
            let scope = SavedSessionScope {
                current_account_only: false,
                activity: None,
                archived: true,
                cwds: &dirs,
                model_providers: &[],
                git_branch: None,
                range: Default::default(),
                created: Default::default(),
                sort: SavedSessionSort::Updated,
                sort_direction: SortDirection::Desc,
                sources: &[SavedSessionSource::Exec],
            };
            let query = if content {
                SavedSessionQuery::Content("needle".into())
            } else {
                SavedSessionQuery::Titles(None)
            };
            let mut rows = Vec::new();
            read_session_pages(&mut server, &scope, &query, Some(2), &mut rows).await?;
            assert_eq!(
                rows.iter().map(|r| r.id.clone()).collect::<Vec<_>>(),
                [thread_id(1), thread_id(2)]
            );
            drop(server);
            replies.await?;
        }
    }
    Ok(())
}

#[tokio::test]
async fn verifies_every_unconfirmed_hit_and_keeps_paging_to_the_directory_limit()
-> color_eyre::Result<()> {
    use codex_app_server_protocol::ThreadListCwdFilter;

    let (client, mut requests, _events) = CloudClient::channel(2);
    let mut server = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        AppServerClient::Cloud(client),
        ThreadParamsMode::Remote,
    );
    let alias = "../link";
    let job = tokio::spawn(async move {
        let mut calls = Vec::new();
        let mut out_of_directory = row(0, 3, json!("cli"));
        out_of_directory["cwd"] = json!(alias);
        let target = row(1, 4, json!({"custom":"chatgpt"}));
        let second = row(2, 5, json!("exec"));
        while let Some(command) = requests.recv().await {
            let CloudOperation::Request(rpc) = command.operation else {
                panic!("only metadata queries expected")
            };
            let page = match *rpc {
                ClientRequest::ThreadSearch { params, .. } => {
                    assert_eq!(params.cwd, Some(ThreadListCwdFilter::One(alias.into())));
                    assert_eq!(params.archived, Some(true));
                    assert_eq!(params.sort_direction, Some(SortDirection::Asc));
                    calls.push("search");
                    if params.cursor.is_none() {
                        assert_eq!(params.limit, Some(1));
                        json!({"data":[{"thread":out_of_directory,"snippet":"outside"}],"nextCursor":"search2"})
                    } else {
                        assert_eq!(params.limit, Some(100));
                        assert_eq!(params.cursor.as_deref(), Some("search2"));
                        json!({"data":[{"thread":target,"snippet":"inside 😃"},{"thread":second,"snippet":"later"}]})
                    }
                }
                ClientRequest::ThreadList { params, .. } => {
                    assert_eq!(params.cwd, Some(ThreadListCwdFilter::One(alias.into())));
                    assert_eq!(params.archived, Some(true));
                    assert_eq!(params.sort_direction, Some(SortDirection::Asc));
                    assert_eq!(params.search_term, None);
                    let ids = params
                        .included_thread_ids
                        .expect("same requested membership IDs on both pages");
                    assert_eq!(
                        ids,
                        vec![out_of_directory["id"].as_str().unwrap().to_owned()]
                    );
                    calls.push("list");
                    // The old list server ignores includedThreadIds, but resolves the alias and pages the directory.
                    if params.cursor.is_none() {
                        json!({"data":[target],"nextCursor":"members2"})
                    } else {
                        assert_eq!(params.cursor.as_deref(), Some("members2"));
                        json!({"data":[second]})
                    }
                }
                _ => panic!("unexpected request"),
            };
            command.response.send(Ok(Ok(page))).unwrap();
        }
        calls
    });
    let rows = list_sessions(
        &mut server,
        true,
        &SavedSessionQuery::Content("inside".into()),
        Some(alias),
        SessionUpdateRange::default(),
        SortDirection::Asc,
        Some(1),
    )
    .await?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "00000000-0000-4000-8000-000000000001");
    assert_eq!(rows[0].cwd, r"C:\notes");
    assert_eq!(rows[0].preview, "original preview");
    assert_eq!(rows[0].snippet.as_deref(), Some("inside 😃"));
    drop(server);
    assert_eq!(job.await?, ["search", "list", "list", "search"]);
    Ok(())
}

#[tokio::test]
async fn creation_and_update_ranges_check_every_page_of_older_catalogs() -> color_eyre::Result<()> {
    for content in [false, true] {
        for reject_range in [false, true] {
            let (client, mut requests, _events) = CloudClient::channel(2);
            let mut server = AppServerSession::new(
                crate::backend_id::BackendId::new(),
                AppServerClient::Cloud(client),
                ThreadParamsMode::Remote,
            );
            let job = tokio::spawn(async move {
                let mut sizes = Vec::new();
                while let Some(command) = requests.recv().await {
                    let CloudOperation::Request(rpc) = command.operation else {
                        panic!("expected a read");
                    };
                    let (since, before, archived, cursor, limit) = match *rpc {
                        ClientRequest::ThreadSearch { params, .. } if content => {
                            assert_eq!(
                                params.sort_key,
                                Some(codex_app_server_protocol::ThreadSearchSortKey::UpdatedAt)
                            );
                            assert_eq!(params.search_term, "needle");
                            assert_eq!(params.created_since, Some(1));
                            assert_eq!(
                                params.created_before,
                                (!reject_range || sizes.is_empty()).then_some(2)
                            );
                            (
                                params.updated_since,
                                params.updated_before,
                                params.archived,
                                params.cursor,
                                params.limit,
                            )
                        }
                        ClientRequest::ThreadList { params, .. } if !content => {
                            assert_eq!(params.sort_key, Some(ThreadSortKey::UpdatedAt));
                            assert_eq!(params.search_term.as_deref(), Some("notes"));
                            assert_eq!(params.created_since, Some(1));
                            assert_eq!(
                                params.created_before,
                                (!reject_range || sizes.is_empty()).then_some(2)
                            );
                            (
                                params.updated_since,
                                params.updated_before,
                                params.archived,
                                params.cursor,
                                params.limit,
                            )
                        }
                        _ => panic!("unexpected request"),
                    };
                    assert_eq!(archived, Some(content));
                    sizes.push(limit.unwrap());
                    if sizes.len() <= 2 || !reject_range {
                        assert_eq!((since, before), (Some(5), Some(8)));
                    } else {
                        assert_eq!((since, before), (None, None));
                    }
                    if reject_range && before.is_some() {
                        command
                            .response
                            .send(Ok(Err(JSONRPCErrorError {
                                code: -32602,
                                message: if sizes.len() == 1 {
                                    "unknown field `createdBefore`".into()
                                } else {
                                    "unknown field `updatedBefore`, expected `cursor`".into()
                                },
                                data: None,
                            })))
                            .unwrap();
                        continue;
                    }
                    let mut outside = row(6, 7, json!("cli"));
                    outside["createdAt"] = json!(2);
                    let (rows, next) = match cursor.as_deref() {
                        None => (vec![row(1, 8, json!("exec"))], Some("after-boundary")),
                        Some("after-boundary") => (
                            vec![
                                outside,
                                row(2, 7, json!("exec")),
                                row(3, 5, json!("cli")),
                                row(4, 4, json!("cli")),
                            ],
                            Some("legacy-seconds"),
                        ),
                        Some("legacy-seconds") => (vec![row(5, 7, json!("exec"))], None),
                        _ => panic!("unexpected cursor"),
                    };
                    let data = if content {
                        rows.into_iter()
                            .map(|thread| json!({"thread":thread, "snippet":"matched 🧭"}))
                            .collect()
                    } else {
                        rows
                    };
                    command
                        .response
                        .send(Ok(Ok(json!({"data":data,"nextCursor":next}))))
                        .unwrap();
                }
                sizes
            });
            let query = if content {
                SavedSessionQuery::Content("needle".into())
            } else {
                SavedSessionQuery::Titles(Some("notes".into()))
            };
            let scope = SavedSessionScope {
                current_account_only: false,
                activity: None,
                archived: content,
                cwds: &[],
                model_providers: &[],
                git_branch: None,
                range: SessionUpdateRange {
                    since: Some(5),
                    before: Some(8),
                },
                created: SessionUpdateRange {
                    since: Some(1),
                    before: Some(2),
                },
                sort: SavedSessionSort::Updated,
                sort_direction: SortDirection::Desc,
                sources: &[],
            };
            let mut got = Vec::new();
            read_session_pages(&mut server, &scope, &query, Some(3), &mut got).await?;
            assert_eq!(
                got.iter().map(|r| r.updated_at).collect::<Vec<_>>(),
                [7, 5, 7]
            );
            for r in got {
                assert_eq!(r.preview, "original preview");
                assert_eq!(r.snippet.as_deref(), content.then_some("matched 🧭"));
            }
            drop(server);
            assert_eq!(
                job.await?,
                if reject_range {
                    vec![3, 100, 100, 100, 100]
                } else {
                    vec![3, 100, 100]
                }
            );
        }
    }
    Ok(())
}

#[tokio::test]
async fn a_small_update_range_limit_skips_newer_pages_before_checking_directory_ids()
-> color_eyre::Result<()> {
    let (client, mut requests, _events) = CloudClient::channel(1);
    let mut server = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        AppServerClient::Cloud(client),
        ThreadParamsMode::Remote,
    );
    let task = tokio::spawn(async move {
        let target = row(90, 9, json!({"custom":"atlas"}));
        let mut methods = Vec::new();
        while let Some(command) = requests.recv().await {
            let CloudOperation::Request(rpc) = command.operation else {
                panic!("expected a read")
            };
            let response = match *rpc {
                ClientRequest::ThreadSearch { params, .. } => {
                    methods.push("search");
                    assert_eq!(params.updated_since, Some(9));
                    assert_eq!(params.updated_before, Some(10));
                    if params.cursor.is_none() {
                        assert_eq!(params.limit, Some(1));
                        json!({"data":[{"thread":row(1,88,json!("exec")),"snippet":"new"}],"nextCursor":"older"})
                    } else {
                        assert_eq!(params.limit, Some(100));
                        let newer = (2..90)
                            .map(|i| json!({"thread":row(i,77,json!("cli")),"snippet":"new"}));
                        let data: Vec<_> = newer
                            .chain([
                                json!({"thread":target,"snippet":"from conversation"}),
                                json!({"thread":row(91,8,json!("cli")),"snippet":"too old"}),
                            ])
                            .collect();
                        json!({"data":data,"nextCursor":"skip"})
                    }
                }
                ClientRequest::ThreadList { params, .. } => {
                    methods.push("members");
                    if params.updated_before.is_some() {
                        assert_eq!(params.updated_since, Some(9));
                        command
                            .response
                            .send(Ok(Err(JSONRPCErrorError {
                                code: -32602,
                                message: "unknown field `updatedSince`".into(),
                                data: None,
                            })))
                            .unwrap();
                        continue;
                    }
                    assert_eq!(params.updated_since, None);
                    assert_eq!(
                        params.cwd,
                        Some(codex_app_server_protocol::ThreadListCwdFilter::One(
                            "../alias".into()
                        ))
                    );
                    assert_eq!(
                        params.included_thread_ids,
                        Some(vec![target["id"].as_str().unwrap().to_owned()])
                    );
                    if params.cursor.is_none() {
                        json!({"data":[row(91,8,json!("cli"))],"nextCursor":"members-legacy-seconds"})
                    } else {
                        assert_eq!(params.cursor.as_deref(), Some("members-legacy-seconds"));
                        json!({"data":[target],"nextCursor":null})
                    }
                }
                _ => panic!("unexpected request"),
            };
            command.response.send(Ok(Ok(response))).unwrap();
        }
        methods
    });
    let rows = list_sessions(
        &mut server,
        false,
        &SavedSessionQuery::Content("journal".into()),
        Some("../alias"),
        SessionUpdateRange {
            since: Some(9),
            before: Some(10),
        },
        SortDirection::Desc,
        Some(1),
    )
    .await?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].updated_at, 9);
    assert_eq!(rows[0].snippet.as_deref(), Some("from conversation"));
    drop(server);
    assert_eq!(
        task.await?,
        ["search", "search", "members", "members", "members"]
    );
    Ok(())
}

#[tokio::test]
async fn compact_ids_validate_each_page_and_replay_only_an_identical_prefix()
-> color_eyre::Result<()> {
    enum End {
        Compact,
        Downgrade,
        Changed,
        Shortened,
        InvalidId,
        RepeatedCursor,
        OtherMethod,
        BufferedChanged,
        BufferedShortened,
    }
    for end in [
        End::Compact,
        End::Downgrade,
        End::Changed,
        End::Shortened,
        End::InvalidId,
        End::RepeatedCursor,
        End::OtherMethod,
        End::BufferedChanged,
        End::BufferedShortened,
    ] {
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let buffered = matches!(end, End::BufferedChanged | End::BufferedShortened);
        let expected = match end {
            End::Compact | End::Downgrade => Ok(vec![thread_id(1), thread_id(2)]),
            End::Changed | End::Shortened => Err(super::CHANGED_IDS),
            End::BufferedChanged => Ok(vec![thread_id(2)]),
            End::BufferedShortened => Ok(vec![]),
            End::InvalidId => Err("invalid saved session ID"),
            End::RepeatedCursor => Err("repeated or empty session cursor"),
            End::OtherMethod => Err("unknown method `other`"),
        };
        let job = tokio::spawn(async move {
            for (cursor, next, ids, limit) in [
                (None, "empty", vec![], 2),
                (
                    Some("empty"),
                    "duplicates",
                    vec![thread_id(1), thread_id(1)],
                    4,
                ),
                (Some("duplicates"), "more", vec![thread_id(1)], 1),
            ] {
                let command = requests.recv().await.unwrap();
                let CloudOperation::Request(rpc) = command.operation else {
                    panic!("expected page")
                };
                let ClientRequest::ThreadSearchSavedIds { params, .. } = *rpc else {
                    panic!("expected compact search")
                };
                assert_eq!(params.cursor.as_deref(), cursor);
                assert_eq!(params.limit, Some(limit));
                assert_eq!(params.search_term, "needle");
                assert_eq!(params.git_branch.as_deref(), Some("field"));
                assert_eq!(params.created_before, Some(10));
                command
                    .response
                    .send(Ok(Ok(json!({"ids":ids,"nextCursor":next}))))
                    .unwrap();
            }
            let command = requests.recv().await.unwrap();
            let CloudOperation::Request(rpc) = command.operation else {
                panic!("expected page")
            };
            let ClientRequest::ThreadSearchSavedIds { params, .. } = *rpc else {
                panic!("expected compact search")
            };
            assert_eq!(params.cursor.as_deref(), Some("more"));
            assert_eq!(params.limit, Some(2));
            let reply = match end {
                End::OtherMethod => Err(JSONRPCErrorError {
                    code: -32600,
                    message: "unknown method `other`, expected `thread/search/savedIds`".into(),
                    data: None,
                }),
                End::Compact => {
                    Ok(json!({"ids":[thread_id(2),thread_id(3)],"nextCursor":"unused"}))
                }
                End::RepeatedCursor => Ok(json!({"ids":[thread_id(2)],"nextCursor":"empty"})),
                End::InvalidId => Ok(json!({"ids":["broken\nframe"],"nextCursor":null})),
                _ => Err(JSONRPCErrorError {
                    code: -32602,
                    message: "Invalid params: unknown field `createdBefore`".into(),
                    data: None,
                }),
            };
            command.response.send(Ok(reply)).unwrap();
            if matches!(
                end,
                End::Downgrade
                    | End::Changed
                    | End::Shortened
                    | End::BufferedChanged
                    | End::BufferedShortened
            ) {
                let command = requests.recv().await.unwrap();
                let CloudOperation::Request(rpc) = command.operation else {
                    panic!("expected page")
                };
                let ClientRequest::ThreadSearch { params, .. } = *rpc else {
                    panic!("expected ordinary search")
                };
                assert_eq!(params.cursor, None);
                assert_eq!(params.created_before, Some(10));
                let data = match end {
                    End::Downgrade => vec![1, 2],
                    End::Changed | End::BufferedChanged => vec![2],
                    End::Shortened | End::BufferedShortened => vec![],
                    _ => unreachable!(),
                }
                .into_iter()
                .map(|i| {
                    let mut thread = row(i, 9, json!("cli"));
                    thread["gitInfo"] = json!({"branch":"field"});
                    json!({"thread":thread,"snippet":"needle"})
                })
                .collect::<Vec<_>>();
                command
                    .response
                    .send(Ok(Ok(json!({"data":data,"nextCursor":null}))))
                    .unwrap();
            }
        });
        let mut shown = Vec::new();
        let mut output = super::SessionIds {
            visit: |id: uuid::Uuid| {
                shown.push(id.to_string());
                Ok(ControlFlow::Continue(()))
            },
            emitted: Vec::new(),
            position: 0,
        };
        let scope = SavedSessionScope {
            current_account_only: false,
            activity: None,
            sources: &[],
            archived: false,
            cwds: &[],
            model_providers: &[],
            git_branch: Some("field"),
            range: Default::default(),
            created: SessionUpdateRange {
                since: None,
                before: Some(10),
            },
            sort: SavedSessionSort::Created,
            sort_direction: SortDirection::Asc,
        };
        let query = SavedSessionQuery::Content("needle".into());
        let result = if buffered {
            let ids = std::cell::RefCell::new(Vec::new());
            let mut output = super::BufferedIds {
                visit: |id: uuid::Uuid| {
                    ids.borrow_mut().push(id.to_string());
                    Ok(ControlFlow::Continue(()))
                },
                restart: || ids.borrow_mut().clear(),
            };
            read_session_pages(&mut server, &scope, &query, Some(2), &mut output).await?;
            shown = ids.into_inner();
            Ok(())
        } else {
            read_session_pages(&mut server, &scope, &query, Some(2), &mut output)
                .await
                .and_then(|()| output.finish())
        };
        job.await?;
        match expected {
            Ok(ids) => {
                result?;
                assert_eq!(shown, ids);
            }
            Err(reason) => {
                assert!(format!("{:#}", result.unwrap_err()).contains(reason));
                assert_eq!(shown, [thread_id(1)]);
            }
        }
    }
    Ok(())
}

#[tokio::test]
async fn native_saved_counts_preserve_filters_limits_and_errors() -> color_eyre::Result<()> {
    let scope = SavedSessionScope {
        current_account_only: false,
        activity: None,
        archived: true,
        cwds: &["/first".into(), "/second".into()],
        model_providers: &["Local".into()],
        git_branch: Some("field"),
        range: SessionUpdateRange {
            since: Some(8),
            before: Some(16),
        },
        created: SessionUpdateRange {
            since: Some(3),
            before: Some(5),
        },
        sort: SavedSessionSort::Created,
        sort_direction: SortDirection::Asc,
        sources: &[SavedSessionSource::Exec],
    };
    let kinds = [ThreadSourceKind::Exec];
    let reject = |code, message: &str| {
        Err(JSONRPCErrorError {
            code,
            message: message.into(),
            data: None,
        })
    };
    let mut cases = vec![
        (false, None, Ok(json!({"count": 150})), Ok(Some(150))),
        (false, Some(130), Ok(json!({"count": 130})), Ok(Some(130))),
        (true, Some(3), Ok(json!({"count": 0})), Ok(Some(0))),
        (true, Some(3), Ok(json!({"count": 4})), Err(())),
        (true, None, Ok(json!({"count": -1})), Err(())),
        (false, None, Ok(json!({"ids": []})), Err(())),
        (true, None, reject(-32601, "method not found"), Ok(None)),
        (
            true,
            None,
            reject(-32602, "unknown field `createdSince`"),
            Ok(None),
        ),
        (false, None, reject(-32000, "store unavailable"), Err(())),
        (
            false,
            None,
            reject(-32602, "unknown field `other`, expected `createdSince`"),
            Err(()),
        ),
        (
            true,
            None,
            reject(
                -32602,
                "unknown method `thread/search`, expected `thread/search/savedCount`",
            ),
            Err(()),
        ),
    ];
    if let Some(cap) = (u32::MAX as usize).checked_add(1) {
        cases.push((
            true,
            Some(cap),
            Ok(json!({"count":u64::MAX})),
            Ok(Some(cap)),
        ));
    }
    for (content, limit, reply, expected) in cases {
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let request = tokio::spawn(async move {
            let call = requests.recv().await.unwrap();
            let CloudOperation::Request(rpc) = call.operation else {
                panic!("expected count")
            };
            let params = match *rpc {
                ClientRequest::ThreadListSavedCount { params, .. } if !content => {
                    serde_json::to_value(params)?
                }
                ClientRequest::ThreadSearchSavedCount { params, .. } if content => {
                    serde_json::to_value(params)?
                }
                _ => panic!("expected saved-session count"),
            };
            assert!(params["cursor"].is_null());
            assert_eq!(
                params["limit"],
                json!(limit.and_then(|n| u32::try_from(n).ok()))
            );
            assert_eq!(params["archived"], true);
            assert_eq!(params["cwd"], json!(["/first", "/second"]));
            assert_eq!(params["modelProviders"], json!(["Local"]));
            assert_eq!(params["gitBranch"], "field");
            assert_eq!(params["sourceKinds"], json!(["exec"]));
            assert_eq!(params["createdSince"], 3);
            assert_eq!(params["createdBefore"], 5);
            assert_eq!(params["updatedSince"], 8);
            assert_eq!(params["updatedBefore"], 16);
            assert_eq!(params["sortKey"], "created_at");
            assert_eq!(params["sortDirection"], "asc");
            assert_eq!(params["searchTerm"], "notes");
            call.response.send(Ok(reply)).unwrap();
            Ok::<_, serde_json::Error>(())
        });
        let query = if content {
            SavedSessionQuery::Content("notes".into())
        } else {
            SavedSessionQuery::Titles(Some("notes".into()))
        };
        let result = super::native_saved_count(&mut server, &scope, &query, &kinds, limit).await;
        request.await??;
        assert_eq!(result.map_err(|_| ()), expected);
    }
    Ok(())
}

#[tokio::test]
async fn author_counts_fall_back_until_the_role_is_confirmed() -> color_eyre::Result<()> {
    let (client, mut requests, _events) = CloudClient::channel(1);
    let mut server = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        AppServerClient::Cloud(client),
        ThreadParamsMode::Remote,
    );
    let worker = tokio::spawn(async move {
        let role = Some(ThreadSearchRole::User);
        let call = requests.recv().await.unwrap();
        let CloudOperation::Request(rpc) = call.operation else {
            panic!("expected count")
        };
        let ClientRequest::ThreadSearchSavedCount { params, .. } = *rpc else {
            panic!("expected saved count")
        };
        assert_eq!(params.role, role);
        call.response.send(Ok(Ok(json!({"count": 83})))).unwrap();

        let call = requests.recv().await.unwrap();
        let CloudOperation::Request(rpc) = call.operation else {
            panic!("expected IDs")
        };
        let ClientRequest::ThreadSearchSavedIds { params, .. } = *rpc else {
            panic!("expected saved IDs")
        };
        assert_eq!(params.role, role);
        call.response
            .send(Ok(Ok(json!({"ids": [thread_id(9)], "nextCursor": null}))))
            .unwrap();

        let call = requests.recv().await.unwrap();
        let CloudOperation::Request(rpc) = call.operation else {
            panic!("expected rows")
        };
        let ClientRequest::ThreadSearch { params, .. } = *rpc else {
            panic!("expected saved search")
        };
        assert_eq!(params.role, role);
        call.response
            .send(Ok(Ok(
                json!({"roleFilterApplied": true, "data": [], "nextCursor": null}),
            )))
            .unwrap();
    });
    let scope = SavedSessionScope {
        current_account_only: false,
        activity: None,
        archived: false,
        cwds: &[],
        git_branch: None,
        model_providers: &[],
        sources: &[],
        range: Default::default(),
        created: Default::default(),
        sort: SavedSessionSort::Updated,
        sort_direction: SortDirection::Desc,
    };
    let mut total = 0;
    let query = SavedSessionQuery::ContentByRole("notes".into(), ThreadSearchRole::User);
    read_session_pages(&mut server, &scope, &query, None, &mut total).await?;
    assert_eq!(total, 0);
    worker.await?;
    Ok(())
}

#[tokio::test]
async fn author_search_rejects_an_unconfirmed_page_even_when_empty() -> color_eyre::Result<()> {
    for reply in [
        Ok(json!({"data": [], "nextCursor": null})),
        Ok(
            json!({"data": [{"thread": row(1, 0, json!("cli")), "snippet": "wrong author"}], "nextCursor": null}),
        ),
        Err(JSONRPCErrorError {
            code: -32602,
            message: "unknown field `role`".into(),
            data: None,
        }),
    ] {
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let worker = tokio::spawn(async move {
            let call = requests.recv().await.unwrap();
            let CloudOperation::Request(rpc) = call.operation else {
                panic!("expected rows")
            };
            let ClientRequest::ThreadSearch { params, .. } = *rpc else {
                panic!("expected saved search")
            };
            assert_eq!(params.role, Some(ThreadSearchRole::Assistant));
            call.response.send(Ok(reply)).unwrap();
        });
        let query = SavedSessionQuery::ContentByRole("needle".into(), ThreadSearchRole::Assistant);
        let result = list_sessions(
            &mut server,
            false,
            &query,
            None,
            Default::default(),
            SortDirection::Desc,
            Some(1),
        )
        .await;
        assert!(format!("{:#}", result.unwrap_err()).contains(super::SEARCH_ROLE_UNSUPPORTED));
        worker.await?;
    }
    Ok(())
}

#[tokio::test]
async fn counting_restarts_without_double_counting_a_replayed_page() -> color_eyre::Result<()> {
    let (client, mut requests, _events) = CloudClient::channel(1);
    let mut server = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        AppServerClient::Cloud(client),
        ThreadParamsMode::Remote,
    );
    let task = tokio::spawn(async move {
        let count = requests.recv().await.unwrap();
        assert!(
            matches!(count.operation, CloudOperation::Request(request) if matches!(*request, ClientRequest::ThreadListSavedCount { .. }))
        );
        count
            .response
            .send(Ok(Err(JSONRPCErrorError {
                code: -32602,
                message: "unknown variant `thread/list/savedCount`".into(),
                data: None,
            })))
            .unwrap();
        let compact = requests.recv().await.unwrap();
        assert!(
            matches!(compact.operation, CloudOperation::Request(request) if matches!(*request, ClientRequest::ThreadListSavedIds { .. }))
        );
        compact
            .response
            .send(Ok(Err(JSONRPCErrorError {
                code: -32601,
                message: "method not found".into(),
                data: None,
            })))
            .unwrap();
        let first = requests.recv().await.unwrap();
        first
            .response
            .send(Ok(Ok(json!({
                "data": [row(1, 9, json!("cli"))], "nextCursor": "more"
            }))))
            .unwrap();
        let more = requests.recv().await.unwrap();
        more.response
            .send(Ok(Err(JSONRPCErrorError {
                code: -32602,
                message: "unknown variant `interactive`".into(),
                data: None,
            })))
            .unwrap();
        let fallback = requests.recv().await.unwrap();
        let CloudOperation::Request(request) = fallback.operation else {
            panic!("expected request")
        };
        let ClientRequest::ThreadList { params, .. } = *request else {
            panic!("expected listing")
        };
        assert_eq!(params.cursor, None);
        assert_eq!(params.source_kinds, Some(Vec::new()));
        fallback
            .response
            .send(Ok(Ok(json!({
                "data": [row(1, 9, json!("cli")), row(2, 8, json!("cli"))], "nextCursor": null
            }))))
            .unwrap();
    });
    let mut count = 0usize;
    read_session_pages(
        &mut server,
        &SavedSessionScope {
            current_account_only: false,
            activity: None,
            created: Default::default(),
            sources: &[SavedSessionSource::Interactive],
            archived: false,
            cwds: &[],
            model_providers: &[],
            git_branch: None,
            range: SessionUpdateRange::default(),
            sort: SavedSessionSort::Updated,
            sort_direction: SortDirection::Desc,
        },
        &SavedSessionQuery::Titles(None),
        None,
        &mut count,
    )
    .await?;
    task.await?;
    assert_eq!(count, 2);
    Ok(())
}

#[tokio::test]
async fn a_server_error_after_an_in_range_page_discards_accumulated_rows() -> color_eyre::Result<()>
{
    let (client, mut requests, _events) = CloudClient::channel(1);
    let mut server = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        AppServerClient::Cloud(client),
        ThreadParamsMode::Remote,
    );
    let task = tokio::spawn(async move {
        let first = requests.recv().await.unwrap();
        first
            .response
            .send(Ok(Ok(
                json!({"data":[row(4,9,json!("cli"))],"nextCursor":"later"}),
            )))
            .unwrap();
        let second = requests.recv().await.unwrap();
        second
            .response
            .send(Ok(Err(JSONRPCErrorError {
                code: -32602,
                message: "unknown field `searchTerm`, expected `updatedSince`".into(),
                data: None,
            })))
            .unwrap();
        assert!(requests.recv().await.is_none());
    });
    let result = list_sessions(
        &mut server,
        false,
        &SavedSessionQuery::Titles(None),
        None,
        SessionUpdateRange {
            since: Some(7),
            before: None,
        },
        SortDirection::Desc,
        None,
    )
    .await;
    assert!(format!("{:#}", result.unwrap_err()).contains("unknown field `searchTerm`"));
    drop(server);
    task.await?;
    Ok(())
}

#[tokio::test]
async fn stopping_or_failing_the_visitor_leaves_later_pages_unread() -> color_eyre::Result<()> {
    for fail in [false, true] {
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let job = tokio::spawn(async move {
            let page =
                json!({"data":[row(1,9,json!("cli")),row(2,8,json!("cli"))],"nextCursor":"later"});
            let first = requests.recv().await.unwrap();
            first.response.send(Ok(Ok(page))).unwrap();
            assert!(requests.recv().await.is_none());
        });
        let mut seen = Vec::new();
        let result = read_session_pages(
            &mut server,
            &SavedSessionScope {
                current_account_only: false,
                activity: None,
                created: Default::default(),
                model_providers: &[],
                git_branch: None,
                sources: &[],
                archived: false,
                cwds: &[],
                range: SessionUpdateRange::default(),
                sort: SavedSessionSort::Updated,
                sort_direction: SortDirection::Desc,
            },
            &SavedSessionQuery::Titles(None),
            None,
            &mut |row: SavedSessionRow| {
                seen.push(row.id);
                if fail {
                    Err(io::Error::other("output closed"))
                } else {
                    Ok(ControlFlow::Break(()))
                }
            },
        )
        .await;
        assert_eq!(seen, [thread_id(1)]);
        if fail {
            let error = result.unwrap_err().downcast::<io::Error>()?;
            assert_eq!(error.to_string(), "output closed");
        } else {
            result?;
        }
        drop(server);
        job.await?;
    }
    Ok(())
}

#[tokio::test]
async fn only_buffered_output_restarts_after_a_late_source_rejection() -> color_eyre::Result<()> {
    for stream in [false, true] {
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let (delivered, observed) = std::sync::mpsc::channel();
        let job = tokio::spawn(async move {
            let mut count = 0;
            while let Some(command) = requests.recv().await {
                let CloudOperation::Request(rpc) = command.operation else {
                    panic!("expected a listing")
                };
                let ClientRequest::ThreadList { params, .. } = *rpc else {
                    panic!("expected thread/list")
                };
                let kinds = params.source_kinds.unwrap();
                let page = match count {
                    0 => Ok(json!({"data":[row(1,8,json!("exec"))], "nextCursor":"late"})),
                    1 => {
                        assert!(kinds.contains(&ThreadSourceKind::Interactive));
                        assert_eq!(params.cursor.as_deref(), Some("late"));
                        if stream {
                            assert_eq!(observed.try_recv().unwrap(), thread_id(1));
                        }
                        Err(JSONRPCErrorError {
                            code: -32602,
                            message: "unknown variant `interactive`, expected `cli`".into(),
                            data: None,
                        })
                    }
                    2 if !stream && kinds.is_empty() => Ok(json!({"data":[row(2,9,json!("cli"))]})),
                    3 if !stream
                        && kinds == [ThreadSourceKind::Exec, ThreadSourceKind::AppServer] =>
                    {
                        Ok(json!({"data":[row(1,8,json!("exec"))]}))
                    }
                    _ => panic!("unexpected page"),
                };
                command.response.send(Ok(page)).unwrap();
                count += 1;
            }
            count
        });
        let scope = SavedSessionScope {
            current_account_only: false,
            activity: None,
            created: Default::default(),
            model_providers: &[],
            git_branch: None,
            sources: &[],
            archived: false,
            cwds: &[],
            range: SessionUpdateRange::default(),
            sort: SavedSessionSort::Updated,
            sort_direction: SortDirection::Desc,
        };
        let query = SavedSessionQuery::Titles(None);
        if stream {
            let mut seen = Vec::new();
            let result = read_session_pages(
                &mut server,
                &scope,
                &query,
                None,
                &mut |row: SavedSessionRow| {
                    delivered.send(row.id.clone()).unwrap();
                    seen.push(row.id);
                    Ok(ControlFlow::Continue(()))
                },
            )
            .await;
            assert!(format!("{:#}", result.unwrap_err()).contains("unknown variant `interactive`"));
            assert_eq!(seen, [thread_id(1)]);
        } else {
            let mut rows = Vec::new();
            read_session_pages(&mut server, &scope, &query, None, &mut rows).await?;
            assert_eq!(
                rows.into_iter().map(|r| r.id).collect::<Vec<_>>(),
                [thread_id(2), thread_id(1)]
            );
        }
        drop(server);
        assert_eq!(job.await?, if stream { 2 } else { 4 });
    }
    Ok(())
}

#[tokio::test]
async fn empty_and_inverted_ranges_finish_before_connecting() -> color_eyre::Result<()> {
    use crate::RemoteAppServerEndpoint;
    use crate::SessionArchiveCommandOptions;
    use clap::Parser;

    let options = || SessionArchiveCommandOptions {
        cli: crate::Cli::parse_from(["codex"]),
        arg0_paths: Default::default(),
        explicit_remote_endpoint: Some(RemoteAppServerEndpoint::WebSocket {
            websocket_url: "ws://127.0.0.1:0".into(),
            auth_token: None,
        }),
    };
    let empty = SessionUpdateRange {
        since: Some(-4),
        before: Some(-4),
    };
    assert!(
        super::run_session_list_command_with_range(false, None, None, empty, None, options())
            .await?
            .is_empty()
    );
    assert!(
        super::run_session_content_search_command_with_range(
            true,
            "needle".into(),
            None,
            empty,
            None,
            options()
        )
        .await?
        .is_empty()
    );
    let inverted = SessionUpdateRange {
        since: Some(1),
        before: Some(0),
    };
    let err =
        super::run_session_list_command_with_range(false, None, None, inverted, None, options())
            .await
            .unwrap_err();
    assert!(
        err.to_string()
            .contains("start of the update range is after its end")
    );
    Ok(())
}

#[tokio::test]
async fn runtime_status_counts_matching_rows_across_catalog_pages() -> color_eyre::Result<()> {
    use super::SavedSessionActivity;

    for activity in [SavedSessionActivity::Working, SavedSessionActivity::Idle] {
        let (client, mut requests, _events) = CloudClient::channel(2);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let job = tokio::spawn(async move {
            for page in 0..2 {
                let request = requests.recv().await.expect("list page");
                let CloudOperation::Request(rpc) = request.operation else {
                    panic!("expected a request")
                };
                let ClientRequest::ThreadList { params, .. } = *rpc else {
                    panic!("status needs catalog rows")
                };
                assert_eq!(params.limit, Some(100));
                assert_eq!(params.cursor.as_deref(), (page == 1).then_some("older"));
                let statuses = if page == 0 {
                    vec![json!({"type":"notLoaded"}), json!({"type":"systemError"})]
                } else {
                    vec![
                        json!({"type":"active","activeFlags":["waitingOnApproval"]}),
                        json!({"type":"idle"}),
                        json!({"type":"active","activeFlags":["waitingOnUserInput"]}),
                    ]
                };
                let data: Vec<_> = statuses
                    .into_iter()
                    .enumerate()
                    .map(|(i, status)| {
                        let mut thread = row(page * 2 + i, 25 - i as i64, json!("cli"));
                        thread["status"] = status;
                        thread
                    })
                    .collect();
                request
                    .response
                    .send(Ok(Ok(json!({
                        "data":data,"nextCursor":(page==0).then_some("older")
                    }))))
                    .unwrap();
            }
        });
        let scope = SavedSessionScope {
            archived: false,
            current_account_only: false,
            activity: Some(activity),
            cwds: &[],
            model_providers: &[],
            git_branch: None,
            range: Default::default(),
            created: Default::default(),
            sort: SavedSessionSort::Updated,
            sort_direction: SortDirection::Desc,
            sources: &[],
        };
        let mut count = 0;
        read_session_pages(
            &mut server,
            &scope,
            &SavedSessionQuery::Titles(None),
            Some(2),
            &mut count,
        )
        .await?;
        assert_eq!(
            count,
            if activity == SavedSessionActivity::Working {
                2
            } else {
                1
            }
        );
        job.await?;
    }
    Ok(())
}
