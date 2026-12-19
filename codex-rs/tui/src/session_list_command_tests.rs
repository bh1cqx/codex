use super::Query;
use super::list_sessions;
use crate::app_server_session::AppServerSession;
use crate::app_server_session::ThreadParamsMode;
use codex_app_server_client::AppServerClient;
use codex_app_server_client::CloudClient;
use codex_app_server_client::CloudOperation;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::JSONRPCErrorError;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::ThreadSortKey;
use codex_app_server_protocol::ThreadSourceKind;
use pretty_assertions::assert_eq;
use serde_json::Value;
use serde_json::json;

fn row(id: usize, updated_at: i64, source: Value) -> Value {
    let id = format!("00000000-0000-4000-8000-{id:012}");
    json!({
        "id":id, "sessionId":id, "name":"Field notes", "preview":"original preview",
        "updatedAt":updated_at, "createdAt":1, "cwd":r"C:\notes", "source":source,
        "ephemeral":false, "modelProvider":"other", "cliVersion":"test",
        "status":{"type":"notLoaded"}, "turns":[]
    })
}

#[tokio::test]
async fn merges_short_pages_and_falls_back_only_for_an_older_source_enum() -> color_eyre::Result<()>
{
    for archived in [false, true] {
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
                        assert_eq!(params.sort_direction, Some(SortDirection::Desc));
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
                            let order: &[usize] = if combined {
                                &[0, 1, 2, 3, 4]
                            } else if interactive {
                                &[0, 2, 4]
                            } else {
                                &[1, 3]
                            };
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
                    &Query::Titles(Some("notes".into())),
                    None,
                    limit,
                )
                .await?;
                let ids: Vec<_> = got
                    .iter()
                    .map(|s| s.id[24..].parse::<usize>().unwrap())
                    .collect();
                let mut expected = if legacy {
                    vec![1, 3, 2, 4, 5]
                } else {
                    vec![1, 2, 3, 4, 5]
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
async fn content_search_keeps_server_snippets_with_their_threads() -> color_eyre::Result<()> {
    use codex_app_server_protocol::ThreadSearchSortKey;

    for (legacy, archived) in [(false, false), (true, true)] {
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
                assert_eq!(params.sort_key, Some(ThreadSearchSortKey::UpdatedAt));
                assert_eq!(params.sort_direction, Some(SortDirection::Desc));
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
                    let (id, updated, src, next) =
                        if (combined && first) || (legacy && kinds.is_empty()) {
                            (1, 9, json!({"custom":"atlas"}), combined.then_some("next"))
                        } else {
                            (2, 8, json!("exec"), None)
                        };
                    Ok(
                        json!({"data":[{"thread":row(id,updated,src),"snippet":format!("deep sample {id} 🧭")}],"nextCursor":next}),
                    )
                };
                calls += 1;
                command.response.send(Ok(response)).unwrap();
            }
            calls
        });
        let got = list_sessions(
            &mut server,
            archived,
            &Query::Content("deep sample".into()),
            None,
            Some(2),
        )
        .await?;
        assert_eq!(got.len(), 2);
        for (i, row) in got.iter().enumerate() {
            assert_eq!(row.preview, "original preview");
            assert_eq!(row.snippet, Some(format!("deep sample {} 🧭", i + 1)));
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
        &Query::Content("match".into()),
        None,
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
        let result = list_sessions(&mut server, false, &Query::Titles(None), None, None).await;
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
        &Query::Content("hit".into()),
        Some(alias),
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
        let mut out_of_directory = row(0, 5, json!("cli"));
        out_of_directory["cwd"] = json!(alias);
        let target = row(1, 4, json!({"custom":"chatgpt"}));
        let second = row(2, 3, json!("exec"));
        while let Some(command) = requests.recv().await {
            let CloudOperation::Request(rpc) = command.operation else {
                panic!("only metadata queries expected")
            };
            let page = match *rpc {
                ClientRequest::ThreadSearch { params, .. } => {
                    assert_eq!(params.cwd, Some(ThreadListCwdFilter::One(alias.into())));
                    assert_eq!(params.archived, Some(true));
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
                        json!({"data":[second],"nextCursor":"members2"})
                    } else {
                        assert_eq!(params.cursor.as_deref(), Some("members2"));
                        json!({"data":[target]})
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
        &Query::Content("inside".into()),
        Some(alias),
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
