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
                let got = list_sessions(&mut server, archived, Some("notes".into()), limit).await?;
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
        let result = list_sessions(&mut server, false, None, None).await;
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
