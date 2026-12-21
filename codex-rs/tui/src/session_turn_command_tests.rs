use super::*;
use crate::app_server_session::ThreadParamsMode;
use codex_app_server_client::AppServerClient;
use codex_app_server_client::CloudClient;
use codex_app_server_client::CloudOperation;
use codex_app_server_protocol::JSONRPCErrorError;
use serde_json::Value;
use serde_json::json;

#[tokio::test]
async fn filter_before_limit_and_stream_metadata_in_requested_order() -> Result<()> {
    for direction in [SortDirection::Asc, SortDirection::Desc] {
        let id = ThreadId::new();
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let replies = tokio::spawn(async move {
            for (cursor, data, next) in [
                (
                    None,
                    json!([{"id":"other","status":"completed","startedAt":1},{"id":"unknown","status":"failed"},{"id":"before","status":"failed","startedAt":0},{"id":"end","status":"failed","startedAt":2}]),
                    "next",
                ),
                (
                    Some("next"),
                    json!([{"id":"result","status":"failed","startedAt":1,"completedAt":2,"durationMs":987},
                                        {"id":"later","status":"failed"}]),
                    "unneeded",
                ),
            ] {
                let request = requests.recv().await.unwrap();
                let CloudOperation::Request(rpc) = request.operation else {
                    panic!("unexpected operation")
                };
                let ClientRequest::ThreadTurnsList { params, .. } = *rpc else {
                    panic!("expected turn headers")
                };
                assert_eq!(params.thread_id, id.to_string());
                assert_eq!(params.items_view, Some(TurnItemsView::NotLoaded));
                assert_eq!(params.cursor.as_deref(), cursor);
                assert_eq!(params.sort_direction, Some(direction));
                request
                    .response
                    .send(Ok(Ok(
                        json!({"data":data,"nextCursor":next,"itemsRevision":"r"}),
                    )))
                    .unwrap();
            }
        });
        let mut rows = Vec::new();
        let mut output = TurnOutput {
            remaining: 1,
            filter: SavedTurnFilter {
                statuses: &[TurnStatus::Failed],
                started: HistoryTimeRange {
                    since: Some(1),
                    before: Some(2),
                },
            },
            visit: |r| {
                rows.push(r);
                Ok(ControlFlow::Continue(()))
            },
        };
        assert!(matches!(
            read_pages(&mut server, id, direction, false, false, &mut output).await?,
            TurnRead::Stopped { .. }
        ));
        replies.await?;
        assert_eq!(
            serde_json::to_value(rows)?,
            json!([{"id":"result","status":"failed","startedAt":1,"completedAt":2,"durationMs":987}])
        );
    }
    Ok(())
}

#[tokio::test]
async fn a_broken_page_writes_only_previous_complete_pages() -> Result<()> {
    for bad in [
        json!({"data":[{"id":"two","status":"failed"}],"itemsRevision":"changed"}),
        json!({"data":[{"id":"two","status":"failed"}],"nextCursor":"next","itemsRevision":"one"}),
        json!({"data":[{"id":"two","status":"failed"},{"id":"first","status":"completed"}],"itemsRevision":"one"}),
        json!({"data":[{"id":"two","status":"failed"},{"id":"","status":"failed"}],"itemsRevision":"one"}),
        json!({"data":[],"nextCursor":"more","itemsRevision":"one"}),
    ] {
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let replies = tokio::spawn(async move {
            for data in [
                json!({"data":[{"id":"first","status":"completed"}],"nextCursor":"next","itemsRevision":"one"}),
                bad,
            ] {
                let request = requests.recv().await.unwrap();
                request.response.send(Ok(Ok(data))).unwrap();
            }
        });
        let mut ids = Vec::new();
        let mut output = TurnOutput {
            remaining: usize::MAX,
            filter: SavedTurnFilter::default(),
            visit: |r: SavedTurnRow| {
                ids.push(r.id);
                Ok(ControlFlow::Continue(()))
            },
        };
        assert!(
            read_pages(
                &mut server,
                ThreadId::new(),
                SortDirection::Desc,
                false,
                false,
                &mut output
            )
            .await
            .is_err()
        );
        assert_eq!(ids, ["first"]);
        replies.await?;
    }
    Ok(())
}

#[tokio::test]
async fn mixed_legacy_listing_uses_the_first_page_only_when_it_satisfies_the_limit() -> Result<()> {
    for (limit, running, expected_rows) in [(2, false, 2), (3, false, 0), (2, true, 0)] {
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let replies = tokio::spawn(async move {
            let status = if running { "inProgress" } else { "completed" };
            let request = requests.recv().await.unwrap();
            request.response.send(Ok(Ok(json!({
                "data": [{"id":"a","status":status}, {"id":"b","status":"failed","startedAt":1}, {"id":"b","status":"failed","startedAt":2}],
                "nextCursor":"older"
            })))).unwrap();
        });
        let mut rows = Vec::new();
        let mut output = TurnOutput {
            remaining: limit,
            filter: SavedTurnFilter {
                statuses: &[TurnStatus::Failed],
                started: HistoryTimeRange {
                    since: Some(1),
                    before: Some(3),
                },
            },
            visit: |row: SavedTurnRow| {
                rows.push(row.started_at);
                Ok(ControlFlow::Continue(()))
            },
        };
        let result = read_pages(
            &mut server,
            ThreadId::new(),
            SortDirection::Asc,
            true,
            false,
            &mut output,
        )
        .await?;
        replies.await?;
        assert_eq!(
            matches!(result, TurnRead::LegacySnapshot),
            expected_rows == 0
        );
        assert_eq!(rows, [Some(1), Some(2)][..expected_rows]);
    }
    Ok(())
}

#[tokio::test]
async fn legacy_list_preserves_attempts_and_falls_back_only_before_output() -> Result<()> {
    for (same_build, unsupported) in [(true, false), (false, false), (false, true)] {
        let id = ThreadId::new();
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let replies = tokio::spawn(async move {
            let send =
                |value: Value, next: Option<&str>| Ok(json!({"data":[value],"nextCursor":next}));
            let r = requests.recv().await.unwrap();
            r.response
                .send(Ok(if unsupported {
                    Err(JSONRPCErrorError {
                        code: -32601,
                        message: "unsupported".into(),
                        data: None,
                    })
                } else {
                    send(
                        json!({"id":"retry","status":"completed"}),
                        Some("previous attempt"),
                    )
                }))
                .unwrap();
            if same_build {
                let r = requests.recv().await.unwrap();
                r.response
                    .send(Ok(send(json!({"id":"retry","status":"interrupted"}), None)))
                    .unwrap();
            }
        });
        let mut statuses = Vec::new();
        let mut output = TurnOutput {
            remaining: usize::MAX,
            filter: SavedTurnFilter::default(),
            visit: |r: SavedTurnRow| {
                statuses.push(r.status);
                Ok(ControlFlow::Continue(()))
            },
        };
        assert_eq!(
            !matches!(
                read_pages(
                    &mut server,
                    id,
                    SortDirection::Desc,
                    true,
                    same_build,
                    &mut output
                )
                .await?,
                TurnRead::LegacySnapshot
            ),
            same_build
        );
        replies.await?;
        if same_build {
            assert_eq!(statuses, [TurnStatus::Completed, TurnStatus::Interrupted]);
        } else {
            assert!(statuses.is_empty());
        }
    }
    Ok(())
}

#[tokio::test]
async fn stopping_the_consumer_avoids_later_requests() -> Result<()> {
    let (client, mut requests, _events) = CloudClient::channel(1);
    let mut server = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        AppServerClient::Cloud(client),
        ThreadParamsMode::Remote,
    );
    let replies = tokio::spawn(async move {
        let request = requests.recv().await.unwrap();
        request
            .response
            .send(Ok(Ok(
                json!({"data":[{"id":"one","status":"inProgress"}],"nextCursor":"another"}),
            )))
            .unwrap();
    });
    let mut rows = Vec::new();
    let mut output = TurnOutput {
        remaining: usize::MAX,
        filter: SavedTurnFilter::default(),
        visit: |r| {
            rows.push(r);
            Ok(ControlFlow::Break(()))
        },
    };
    assert!(matches!(
        read_pages(
            &mut server,
            ThreadId::new(),
            SortDirection::Desc,
            false,
            true,
            &mut output
        )
        .await?,
        TurnRead::Stopped { .. }
    ));
    replies.await?;
    assert_eq!(
        serde_json::to_value(rows)?,
        json!([{"id":"one","status":"inProgress","startedAt":null,"completedAt":null,"durationMs":null}])
    );
    Ok(())
}

#[tokio::test]
async fn legacy_fallback_reads_only_headers_from_the_requested_saved_thread() -> Result<()> {
    let id = ThreadId::new();
    for (reply_id, ephemeral, mode, valid) in [
        (id, false, "legacy", true),
        (ThreadId::new(), false, "legacy", false),
        (id, true, "legacy", false),
        (id, false, "paginated", false),
    ] {
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let replies = tokio::spawn(async move {
            let request = requests.recv().await.unwrap();
            let CloudOperation::Request(rpc) = request.operation else {
                panic!("unexpected operation")
            };
            let ClientRequest::ThreadRead { params, .. } = *rpc else {
                panic!("expected complete legacy metadata")
            };
            assert_eq!(params.thread_id, id.to_string());
            assert!(params.include_turns);
            request.response.send(Ok(Ok(json!({"thread":{"id":reply_id,"ephemeral":ephemeral,"historyMode":mode,
                "turns":[{"id":"same","status":"interrupted","items":[{"type":"futureItem","value":"unneeded"}]},{"id":"same","status":"completed","durationMs":0}]}})))).unwrap();
        });
        let result = read_legacy_headers(&mut server, id).await;
        if valid {
            let rows = result?;
            assert_eq!(rows.len(), 2);
            assert_eq!(rows[0].id, rows[1].id);
            assert_eq!(rows[0].status, TurnStatus::Interrupted);
            assert_eq!(rows[1].duration_ms, Some(0));
        } else {
            assert!(result.is_err());
        }
        replies.await?;
    }
    Ok(())
}
