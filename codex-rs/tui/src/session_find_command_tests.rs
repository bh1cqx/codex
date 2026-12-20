use super::*;
use crate::app_server_session::ThreadParamsMode;
use codex_app_server_client::AppServerClient;
use codex_app_server_client::CloudClient;
use codex_app_server_client::CloudCommand;
use codex_app_server_client::CloudOperation;
use codex_app_server_protocol::JSONRPCErrorError;
use serde_json::Value;
use serde_json::json;
use tokio::sync::mpsc;

fn server() -> (AppServerSession, mpsc::Receiver<CloudCommand>) {
    let (client, requests, _events) = CloudClient::channel(1);
    (
        AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        ),
        requests,
    )
}

fn occurrence(id: &str, role: Option<ThreadSearchRole>) -> Value {
    json!({
        "turnId": "opaque turn", "itemId": id, "role": role, "snippet": "🌊tide",
        "snippetMatchRange": {"start": 2, "end": 6}, "turnCursor": "include-3",
    })
}

fn error(code: i64, message: &str) -> JSONRPCErrorError {
    JSONRPCErrorError {
        code,
        message: message.to_owned(),
        data: None,
    }
}

#[tokio::test]
async fn repeated_occurrences_are_streamed_in_order_and_early_exit_stops_paging() -> Result<()> {
    let (mut server, mut requests) = server();
    let worker = tokio::spawn(async move {
        let request = requests.recv().await.unwrap();
        let CloudOperation::Request(call) = request.operation else {
            panic!("expected search");
        };
        let ClientRequest::ThreadSearchOccurrences { params, .. } = *call else {
            panic!("expected occurrence search");
        };
        assert_eq!(params.thread_id, "session");
        assert_eq!(params.search_term, " tide ");
        assert_eq!(params.role, None);
        assert_eq!(params.limit, Some(3));
        assert_eq!(params.cursor, None);
        request.response.send(Ok(Ok(json!({"data":[occurrence("a",None),occurrence("a",None),occurrence("b",None)], "nextCursor":"older"})))).unwrap();
        assert!(requests.recv().await.is_none());
    });
    let mut ids = Vec::new();
    read_pages(
        &mut server,
        "session",
        " tide ",
        None,
        3,
        ThreadHistoryMode::Paginated,
        |row| {
            ids.push(row.item_id);
            assert!(row.role.is_none());
            Ok(if ids.len() == 2 {
                ControlFlow::Break(())
            } else {
                ControlFlow::Continue(())
            })
        },
    )
    .await?;
    assert_eq!(ids, ["a", "a"]);
    drop(server);
    worker.await?;
    Ok(())
}

#[tokio::test]
async fn an_older_peer_can_reject_the_role_or_omit_it_from_results() -> Result<()> {
    let (mut server, mut requests) = server();
    let worker = tokio::spawn(async move {
        for (cursor, role, limit) in [
            (None, Some(ThreadSearchRole::Assistant), 2),
            (None, None, 100),
            (Some("next"), None, 100),
        ] {
            let request = requests.recv().await.unwrap();
            let CloudOperation::Request(call) = request.operation else {
                panic!("expected search");
            };
            let ClientRequest::ThreadSearchOccurrences { params, .. } = *call else {
                panic!("expected search");
            };
            assert_eq!(params.cursor.as_deref(), cursor);
            assert_eq!(params.role, role);
            assert_eq!(params.limit, Some(limit));
            if role.is_some() {
                request
                    .response
                    .send(Ok(Err(error(
                        -32602,
                        "unknown field `role`, expected `threadId`",
                    ))))
                    .unwrap();
            } else if cursor.is_none() {
                request.response.send(Ok(Ok(json!({"data":[occurrence("u",None),occurrence("u",None),occurrence("a",None)],"nextCursor":"next"})))).unwrap();
                for projected in [true, false] {
                    let read = requests.recv().await.unwrap();
                    let CloudOperation::Request(call) = read.operation else {
                        panic!("expected item read");
                    };
                    let ClientRequest::ThreadItemsRead { params, .. } = *call else {
                        panic!("expected item read");
                    };
                    assert_eq!(params.thread_id, "session");
                    assert_eq!(params.turn_id, "opaque turn");
                    assert_eq!(params.defer_images, projected);
                    let mut ids = params.item_ids;
                    ids.sort();
                    assert_eq!(ids, ["a", "u"]);
                    if projected {
                        read.response
                            .send(Ok(Err(error(-32602, "unknown field `deferImages`"))))
                            .unwrap();
                    } else {
                        read.response
                            .send(Ok(Ok(json!({"data":[
                                {"turnId":"opaque turn","item":{"id":"u","type":"userMessage"}},
                                {"turnId":"opaque turn","item":{"id":"a","type":"agentMessage"}}
                            ]}))))
                            .unwrap();
                    }
                }
            } else {
                request.response.send(Ok(Ok(json!({"data":[occurrence("u2",Some(ThreadSearchRole::User)),occurrence("a2",Some(ThreadSearchRole::Assistant))],"nextCursor":"unused"})))).unwrap();
            }
        }
    });
    let mut ids = Vec::new();
    read_pages(
        &mut server,
        "session",
        "tide",
        Some(ThreadSearchRole::Assistant),
        2,
        ThreadHistoryMode::Paginated,
        |hit| {
            assert_eq!(hit.role, Some(ThreadSearchRole::Assistant));
            ids.push(hit.item_id);
            Ok(ControlFlow::Continue(()))
        },
    )
    .await?;
    worker.await?;
    assert_eq!(ids, ["a", "a2"]);
    Ok(())
}

#[tokio::test]
async fn invalid_later_pages_never_emit_their_leading_matches() -> Result<()> {
    for bad in [
        json!({"data":[occurrence("b",None)],"nextCursor":"same"}),
        json!({"data":[occurrence("b",None),occurrence("",None)],"nextCursor":null}),
        json!({"data":[],"nextCursor":"more"}),
        json!({"data":[occurrence("b",None),{"turnId":"t","itemId":"c","turnCursor":"cursor","snippet":"a🌊","snippetMatchRange":{"start":0,"end":2}}],"nextCursor":null}),
    ] {
        let (mut server, mut requests) = server();
        let worker = tokio::spawn(async move {
            for response in [
                json!({"data":[occurrence("a",None)],"nextCursor":"same"}),
                bad,
            ] {
                requests
                    .recv()
                    .await
                    .unwrap()
                    .response
                    .send(Ok(Ok(response)))
                    .unwrap();
            }
        });
        let mut ids = Vec::new();
        assert!(
            read_pages(
                &mut server,
                "session",
                "tide",
                None,
                10,
                ThreadHistoryMode::Paginated,
                |hit| {
                    ids.push(hit.item_id);
                    Ok(ControlFlow::Continue(()))
                }
            )
            .await
            .is_err()
        );
        worker.await?;
        assert_eq!(ids, ["a"]);
    }
    Ok(())
}

#[tokio::test]
async fn a_later_search_error_keeps_only_completed_pages() -> Result<()> {
    for first_page in [false, true] {
        let (mut server, mut requests) = server();
        let worker = tokio::spawn(async move {
            if first_page {
                requests.recv().await.unwrap().response.send(Ok(Ok(json!({
                    "data": [occurrence("earlier", Some(ThreadSearchRole::User))], "nextCursor":"next"
                })))).unwrap();
            }
            requests
                .recv()
                .await
                .unwrap()
                .response
                .send(Ok(Err(error(
                    -32601,
                    "unknown method thread/searchOccurrences",
                ))))
                .unwrap();
        });
        let mut ids = Vec::new();
        let err = read_pages(
            &mut server,
            "session",
            "tide",
            None,
            10,
            ThreadHistoryMode::Legacy,
            |hit| {
                ids.push(hit.item_id);
                Ok(ControlFlow::Continue(()))
            },
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("does not support message search"));
        assert_eq!(ids.len(), usize::from(first_page));
        worker.await?;
    }
    Ok(())
}

#[tokio::test]
async fn missing_or_unrelated_authors_prevent_filtered_output() -> Result<()> {
    for items in [
        json!([]),
        json!([{"turnId":"other","item":{"id":"b","type":"agentMessage"}}]),
        json!([{"turnId":"opaque turn","item":{"id":"wrong","type":"userMessage"}}]),
        json!([{"turnId":"opaque turn","item":{"id":"b","type":"commandExecution"}}]),
    ] {
        let (mut server, mut requests) = server();
        let worker = tokio::spawn(async move {
            requests.recv().await.unwrap().response.send(Ok(Ok(json!({"data":[occurrence("a",Some(ThreadSearchRole::User)),occurrence("b",None)],"nextCursor":null})))).unwrap();
            requests
                .recv()
                .await
                .unwrap()
                .response
                .send(Ok(Ok(json!({"data":items}))))
                .unwrap();
        });
        let mut count = 0;
        assert!(
            read_pages(
                &mut server,
                "session",
                "tide",
                Some(ThreadSearchRole::User),
                10,
                ThreadHistoryMode::Paginated,
                |_| {
                    count += 1;
                    Ok(ControlFlow::Continue(()))
                }
            )
            .await
            .is_err()
        );
        worker.await?;
        assert_eq!(count, 0);
    }
    Ok(())
}

#[test]
fn match_ranges_count_complete_utf16_scalars() {
    let mut hit = serde_json::from_value::<ThreadSearchOccurrence>(occurrence("id", None)).unwrap();
    for (start, end, valid) in [
        (0, 2, true),
        (2, 6, true),
        (1, 3, false),
        (0, 1, false),
        (3, 3, false),
        (6, 7, false),
        (4, 2, false),
    ] {
        hit.snippet_match_range.start = start;
        hit.snippet_match_range.end = end;
        assert_eq!(valid_snippet_range(&hit), valid);
    }
}
