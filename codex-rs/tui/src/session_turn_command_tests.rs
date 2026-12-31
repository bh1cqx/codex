use super::*;
use crate::app_server_session::ThreadParamsMode;
use codex_app_server_client::AppServerClient;
use codex_app_server_client::CloudClient;
use codex_app_server_client::CloudOperation;
use codex_app_server_protocol::JSONRPCErrorError;
use codex_app_server_protocol::TurnItemsView;
use serde_json::Value;
use serde_json::json;

#[tokio::test]
async fn linked_legacy_header_checks_ids_before_outcome_and_limit() -> Result<()> {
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
    let peer = tokio::spawn(async move {
        for last in ["other", "chosen"] {
            let request = requests.recv().await.unwrap();
            let CloudOperation::Request(call) = request.operation else {
                panic!("expected request")
            };
            let ClientRequest::ThreadTurnsList { params, .. } = *call else {
                panic!("expected turn headers")
            };
            assert_eq!(params.items_view, Some(TurnItemsView::NotLoaded));
            assert!(params.error_filter.is_none());
            request.response.send(Ok(Ok(json!({"data":[{"id":"chosen","status":"failed","error":{"message":"field error"}},{"id":last,"status":"completed"}],"nextCursor":null})))).unwrap();
        }
    });
    let filter = SavedTurnFilter {
        turn_id: Some("chosen"),
        statuses: &[TurnStatus::Failed],
        ..Default::default()
    };
    let mut rows = Vec::new();
    let mut read = async || {
        read_turn_headers::<SavedTurnError>(
            &mut server,
            &thread,
            SortDirection::Desc,
            filter,
            Some(1),
            |row, error| {
                rows.push((row.id, recorded_error(&row.status, error)));
                Ok(ControlFlow::Continue(()))
            },
        )
        .await
    };
    read().await?;
    assert!(
        read()
            .await
            .is_err_and(|e| e.to_string().contains("ambiguous"))
    );
    assert_eq!(
        rows,
        [("chosen".to_owned(), Some("field error".to_owned()))]
    );
    peer.await?;
    Ok(())
}

#[test]
fn saved_turn_errors_only_report_recorded_terminal_messages() -> Result<()> {
    let raw = " first line\nsecond line ";
    for (status, error, expected) in [
        (
            "failed",
            json!({"message":raw,"codexErrorInfo":{"futureError":{}}}),
            Some(raw),
        ),
        ("interrupted", json!({"message":raw}), Some(raw)),
        ("failed", Value::Null, None),
        ("failed", json!({}), None),
        ("interrupted", json!({"message": null}), None),
        ("failed", json!({"message":" \t"}), None),
        ("completed", json!({"message":raw}), None),
        ("inProgress", json!({"message":raw}), None),
    ] {
        let turn: TurnHeader<SavedTurnError> =
            serde_json::from_value(json!({"id":"attempt","status":status,"error":error}))?;
        assert_eq!(
            recorded_error(&turn.status, turn.error).as_deref(),
            expected
        );
    }
    let older: TurnHeader<SavedTurnError> =
        serde_json::from_value(json!({"id":"attempt","status":"failed"}))?;
    assert!(recorded_error(&older.status, older.error).is_none());
    Ok(())
}

#[test]
fn duration_bounds_preserve_signed_recordings_and_exclude_missing_values() {
    let upper = SavedTurnFilter {
        max_duration_ms: Some(0),
        ..Default::default()
    };
    let exact = SavedTurnFilter {
        min_duration_ms: Some(0),
        ..upper
    };
    for (ms, below_or_equal, equal) in [
        (None, false, false),
        (Some(-1), true, false),
        (Some(0), true, true),
        (Some(1), false, false),
    ] {
        assert_eq!(
            upper.matches(&TurnStatus::Completed, None, ms),
            below_or_equal
        );
        assert_eq!(exact.matches(&TurnStatus::Completed, None, ms), equal);
    }
}

#[test]
fn one_row_probe_preserves_required_errors() -> Result<()> {
    let filter = ThreadTurnErrorFilter {
        statuses: vec![TurnStatus::Failed, TurnStatus::Interrupted],
        started_since: Some(10),
        started_before: Some(20),
        min_duration_ms: Some(100),
        max_duration_ms: Some(101),
    };
    let page = |data| {
        serde_json::from_value::<ThreadTurnsListPage<Vec<TurnHeader<SavedTurnError>>>>(
            json!({"data":data}),
        )
    };
    for (status, started, duration, can_omit) in [
        ("failed", 10, Some(99), true),
        ("failed", 10, None, true),
        ("failed", 10, Some(100), false),
        ("interrupted", 19, Some(101), false),
        ("interrupted", 19, Some(102), true),
        ("failed", 20, Some(100), true),
        ("completed", 10, Some(100), true),
    ] {
        let row = json!({"id":"a","status":status,"startedAt":started,"durationMs":duration});
        assert_eq!(
            excludes_probed_error(&page(json!([row]))?, &filter),
            can_omit
        );
    }
    let row = json!({"id":"a","status":"failed"});
    assert!(!excludes_probed_error(&page(json!([]))?, &filter));
    assert!(!excludes_probed_error(&page(json!([row, row]))?, &filter));
    Ok(())
}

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
            for (cursor, limit, data, next) in [
                (
                    None,
                    1,
                    json!([{"id":"other","status":"completed","startedAt":1}]),
                    "next",
                ),
                (
                    Some("next"),
                    100,
                    json!([{"id":"unknown","status":"failed"},{"id":"before","status":"failed","startedAt":0,"durationMs":988},{"id":"end","status":"failed","startedAt":2,"durationMs":987},
                                        {"id":"missing-duration","status":"failed","startedAt":1,"completedAt":6},
                                        {"id":"short","status":"failed","startedAt":1,"durationMs":986},
                                        {"id":"long","status":"failed","startedAt":1,"durationMs":988},
                                        {"id":"result","status":"failed","startedAt":1,"completedAt":2,"durationMs":987},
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
                assert_eq!(params.limit, Some(limit));
                assert_eq!(params.items_view, Some(TurnItemsView::NotLoaded));
                assert_eq!(
                    params.started_at_range,
                    Some(ThreadTurnStartRange {
                        since: Some(1),
                        before: Some(2)
                    })
                );
                assert!(params.omit_errors);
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
                turn_id: None,
                statuses: &[TurnStatus::Failed],
                started: HistoryTimeRange {
                    since: Some(1),
                    before: Some(2),
                },
                min_duration_ms: Some(987),
                max_duration_ms: Some(987),
            },
            visit: |r: SavedTurnRow, _| {
                rows.push(r);
                Ok(ControlFlow::Continue(()))
            },
        };
        assert!(matches!(
            read_pages::<IgnoredAny>(
                &mut server,
                id,
                direction,
                ThreadHistoryMode::Paginated,
                false,
                &mut output
            )
            .await?,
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
async fn status_counts_replay_only_multiple_unversioned_pages() -> Result<()> {
    let before = [1, 2];
    let after = [2, 1];
    for (revisions, second, reads, expected) in [
        (vec![None], after, 1, Some(before)),
        (vec![Some("r"), Some("r")], after, 1, Some(before)),
        (vec![None, None], before, 2, Some(before)),
        (vec![None, None], after, 2, None),
    ] {
        let mut attempts = 0;
        let result = confirm_paged_count(async || {
            attempts += 1;
            let mut revision = TurnPageRevision::default();
            for (index, value) in revisions.iter().enumerate() {
                revision.observe(index == 0, value.map(str::to_owned))?;
            }
            Ok((if attempts == 1 { before } else { second }, revision))
        })
        .await;
        assert_eq!(attempts, reads);
        if let Some(expected) = expected {
            assert_eq!(result?, expected);
        } else {
            assert!(result.is_err_and(|err| err.to_string().contains("counts changed")));
        }
    }
    Ok(())
}

#[tokio::test]
async fn native_status_counts_check_limits_filters_and_rpc_errors() -> Result<()> {
    let reject = |code, message: &str| {
        Err(JSONRPCErrorError {
            code,
            message: message.to_owned(),
            data: None,
        })
    };
    for (reply, expected) in [
        (
            Ok(json!({"completed":0,"failed":2,"interrupted":1,"inProgress":0})),
            Some(Some(3)),
        ),
        (
            Ok(json!({"completed":0,"failed":4,"interrupted":0,"inProgress":0})),
            None,
        ),
        (
            Ok(json!({"completed":1,"failed":0,"interrupted":0,"inProgress":0})),
            None,
        ),
        (
            Ok(json!({"completed":0,"failed":u64::MAX,"interrupted":1,"inProgress":0})),
            None,
        ),
        (Ok(json!({"completed":0,"failed":1,"interrupted":0})), None),
        (
            reject(
                -32602,
                "unknown variant `thread/turns/countByStatus`, expected a request",
            ),
            Some(None),
        ),
        (
            reject(-32600, "unknown method: thread/turns/countByStatus"),
            Some(None),
        ),
        (
            reject(-32602, "unknown variant 'thread/turns/countByStatus'"),
            Some(None),
        ),
        (
            reject(-32600, "unknown method thread/turns/countByStatus/details"),
            None,
        ),
        (
            reject(
                -32602,
                "unknown method summary while processing thread/turns/countByStatus",
            ),
            None,
        ),
        (reject(-32602, "unknown field `filter`"), None),
        (reject(-32000, "failed to read turns"), None),
    ] {
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let thread = ThreadId::new().to_string();
        let id = thread.clone();
        let peer = tokio::spawn(async move {
            let request = requests.recv().await.unwrap();
            let CloudOperation::Request(rpc) = request.operation else {
                panic!("expected count call")
            };
            let ClientRequest::ThreadTurnsCountByStatus { params, .. } = *rpc else {
                panic!("expected status count method")
            };
            assert_eq!(params.thread_id, id);
            assert_eq!(params.limit, Some(3));
            assert_eq!(params.sort_direction, Some(SortDirection::Asc));
            let filter = params.filter.unwrap();
            assert_eq!(
                filter.statuses,
                [TurnStatus::Failed, TurnStatus::Interrupted]
            );
            assert_eq!(filter.started_since, Some(3));
            assert_eq!(filter.max_duration_ms, Some(41));
            request.response.send(Ok(reply)).unwrap();
        });
        let filter = SavedTurnFilter {
            statuses: &[TurnStatus::Failed, TurnStatus::Interrupted],
            started: HistoryTimeRange {
                since: Some(3),
                before: None,
            },
            max_duration_ms: Some(41),
            ..Default::default()
        };
        let got = native_counts(&mut server, &thread, SortDirection::Asc, filter, Some(3)).await;
        peer.await?;
        assert_eq!(
            got.ok().map(|counts| counts.map(|(total, _)| total)),
            expected
        );
    }
    Ok(())
}

#[tokio::test]
async fn compact_turn_ids_keep_sparse_pages_and_repeated_legacy_attempts() -> Result<()> {
    for mode in [TurnIdMode::Paginated, TurnIdMode::LegacyAttempts] {
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let id = ThreadId::new();
        let second = if mode == TurnIdMode::LegacyAttempts {
            "retry"
        } else {
            "next"
        };
        let replies = tokio::spawn(async move {
            for (cursor, width, data, next) in [
                (
                    None,
                    if mode == TurnIdMode::LegacyAttempts {
                        100
                    } else {
                        2
                    },
                    json!([]),
                    "p2",
                ),
                (Some("p2"), 100, json!(["retry"]), "p3"),
                (Some("p3"), 100, json!([second, "unneeded"]), "p4"),
            ] {
                let request = requests.recv().await.unwrap();
                let CloudOperation::Request(rpc) = request.operation else {
                    panic!("expected turn ID request");
                };
                let ClientRequest::ThreadTurnsListIds { params, .. } = *rpc else {
                    panic!("expected compact turn IDs");
                };
                assert_eq!(params.thread_id, id.to_string());
                assert_eq!(params.cursor.as_deref(), cursor);
                assert_eq!(params.limit, Some(width));
                assert_eq!(params.sort_direction, Some(SortDirection::Asc));
                assert_eq!(
                    serde_json::to_value(params.filter).unwrap(),
                    json!({
                        "statuses":["inProgress","completed"],"startedSince":9,"startedBefore":12,
                        "minDurationMs":0,"maxDurationMs":300
                    })
                );
                request
                    .response
                    .send(Ok(Ok(
                        json!({"data":data,"nextCursor":next,"itemsRevision":"v"}),
                    )))
                    .unwrap();
            }
        });
        let mut found = Vec::new();
        assert!(
            read_id_pages(
                &mut server,
                id,
                SortDirection::Asc,
                mode,
                SavedTurnFilter {
                    turn_id: None,
                    statuses: &[TurnStatus::InProgress, TurnStatus::Completed],
                    started: HistoryTimeRange {
                        since: Some(9),
                        before: Some(12)
                    },
                    min_duration_ms: Some(0),
                    max_duration_ms: Some(300),
                },
                Some(2),
                &mut |id| {
                    found.push(id.to_owned());
                    Ok(ControlFlow::Continue(()))
                }
            )
            .await?
            .is_some()
        );
        replies.await?;
        assert_eq!(found, ["retry", second]);
    }
    Ok(())
}

#[tokio::test]
async fn compact_turn_ids_reject_broken_pages_before_appending_them() -> Result<()> {
    let unavailable = || {
        Err(JSONRPCErrorError {
            code: -32602,
            message: "unknown variant `thread/turns/listIds`, expected a known request".into(),
            data: None,
        })
    };
    let first = || Ok(json!({"data":["first"],"nextCursor":"more","itemsRevision":"v"}));
    for replies in [
        vec![unavailable()],
        vec![first(), unavailable()],
        vec![
            first(),
            Ok(json!({"data":["second"],"itemsRevision":"changed"})),
        ],
        vec![
            first(),
            Ok(json!({"data":["second"],"itemsRevision":"v","nextCursor":"more"})),
        ],
        vec![
            first(),
            Ok(json!({"data":["second",""],"itemsRevision":"v"})),
        ],
        vec![
            first(),
            Ok(json!({"data":["second","first"],"itemsRevision":"v"})),
        ],
        vec![
            first(),
            Ok(json!({"data":["second","third","fourth","extra"],"itemsRevision":"v"})),
        ],
    ] {
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let first_attempt = replies.len() == 1;
        let peer = tokio::spawn(async move {
            for reply in replies {
                let request = requests.recv().await.unwrap();
                request.response.send(Ok(reply)).unwrap();
            }
        });
        let mut rows = Vec::new();
        let result = read_id_pages(
            &mut server,
            ThreadId::new(),
            SortDirection::Desc,
            TurnIdMode::Paginated,
            SavedTurnFilter::default(),
            Some(4),
            &mut |id| {
                rows.push(id.to_owned());
                Ok(ControlFlow::Continue(()))
            },
        )
        .await;
        peer.await?;
        if first_attempt {
            assert!(result?.is_none());
            assert!(rows.is_empty());
        } else {
            assert!(result.is_err());
            assert_eq!(rows, ["first"]);
        }
    }
    Ok(())
}

#[tokio::test]
async fn compact_headers_retry_only_an_unsupported_projection() -> Result<()> {
    for (field, code, message, retry) in [
        ("omitErrors", -32602, "unknown field `omitErrors`", true),
        (
            "omitErrors",
            -32600,
            "unknown field `omitErrors`, expected `limit`",
            true,
        ),
        (
            "omitErrors",
            -32602,
            "unknown field `sortDirection`, expected `omitErrors`",
            false,
        ),
        ("omitErrors", -32603, "unknown field `omitErrors`", false),
        ("errorFilter", -32602, "unknown field `errorFilter`", true),
        (
            "errorFilter",
            -32602,
            "unknown field `omitErrors`, expected `errorFilter`",
            false,
        ),
        ("errorFilter", -32603, "unknown field `errorFilter`", false),
        (
            "startedAtRange",
            -32602,
            "unknown field `startedAtRange`",
            true,
        ),
        (
            "startedAtRange",
            -32600,
            "unknown field `startedAtRange`, expected `limit`",
            true,
        ),
        (
            "startedAtRange",
            -32603,
            "unknown field `startedAtRange`",
            false,
        ),
        (
            "startedAtRange",
            -32602,
            "unknown field `cursor`, expected `startedAtRange`",
            false,
        ),
        (
            "minDurationMs",
            -32602,
            "unknown field `minDurationMs`",
            true,
        ),
        (
            "minDurationMs",
            -32603,
            "unknown field `minDurationMs`",
            false,
        ),
        (
            "errorFilter",
            -32602,
            "unknown field `minDurationMs`",
            false,
        ),
        (
            "maxDurationMs",
            -32602,
            "unknown field `maxDurationMs`",
            true,
        ),
        (
            "maxDurationMs",
            -32603,
            "unknown field `maxDurationMs`",
            false,
        ),
        (
            "errorFilter",
            -32602,
            "unknown field `maxDurationMs`",
            false,
        ),
    ] {
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let id = ThreadId::new();
        let range = ThreadTurnStartRange {
            since: None,
            before: Some(30),
        };
        let peer = tokio::spawn(async move {
            for projected in [true, false] {
                let req = requests.recv().await.unwrap();
                let CloudOperation::Request(call) = req.operation else {
                    panic!("expected request")
                };
                let ClientRequest::ThreadTurnsList { params, .. } = *call else {
                    panic!("expected turn headers")
                };
                assert_eq!(params.thread_id, id.to_string());
                assert_eq!(params.cursor.as_deref(), Some("continued"));
                assert_eq!(params.limit, Some(5));
                assert_eq!(params.sort_direction, Some(SortDirection::Asc));
                assert_eq!(params.omit_errors, projected && field == "omitErrors");
                assert_eq!(
                    params.started_at_range,
                    (field != "startedAtRange" || projected).then_some(range)
                );
                assert_eq!(
                    params.error_filter.is_some(),
                    (projected && field == "errorFilter")
                        || matches!(field, "minDurationMs" | "maxDurationMs" | "startedAtRange")
                );
                if matches!(field, "minDurationMs" | "maxDurationMs") {
                    let filter = params.error_filter.unwrap();
                    assert_eq!(
                        filter.min_duration_ms,
                        (field == "maxDurationMs" || projected).then_some(1000)
                    );
                    assert_eq!(
                        filter.max_duration_ms,
                        (field == "minDurationMs" || projected).then_some(2000)
                    );
                    assert_eq!(filter.statuses, [TurnStatus::Failed]);
                    assert_eq!(filter.started_since, Some(-1));
                }
                let result = if projected {
                    Err(JSONRPCErrorError {
                        code,
                        message: message.to_owned(),
                        data: None,
                    })
                } else {
                    Ok(
                        json!({"data":[{"id":"attempt","status":"failed","error":{"message":"complete diagnostic"}}],"itemsRevision":"rev"}),
                    )
                };
                req.response.send(Ok(result)).unwrap();
                if !retry {
                    break;
                }
            }
        });
        let filter = ThreadTurnErrorFilter {
            statuses: vec![TurnStatus::Failed],
            started_since: Some(-1),
            min_duration_ms: matches!(field, "minDurationMs" | "maxDurationMs").then_some(1000),
            max_duration_ms: matches!(field, "minDurationMs" | "maxDurationMs").then_some(2000),
            ..Default::default()
        };
        let errors = if field == "omitErrors" {
            TurnErrorProjection::Omit
        } else {
            TurnErrorProjection::Matching(&filter)
        };
        let result = server
            .read_saved_turn_page::<TurnHeader<IgnoredAny>>(
                id,
                Some("continued".into()),
                5,
                TurnPageQuery {
                    direction: SortDirection::Asc,
                    started_at_range: Some(range),
                },
                ThreadHistoryMode::Paginated,
                errors,
            )
            .await;
        if retry {
            let page = result?;
            assert_eq!(page.data[0].id, "attempt");
            assert_eq!(page.items_revision.as_deref(), Some("rev"));
        } else {
            assert!(result.is_err());
        }
        peer.await?;
    }
    Ok(())
}

#[tokio::test]
async fn annotated_listing_requests_only_errors_eligible_for_display() -> Result<()> {
    for (statuses, started, min_duration_ms, max_duration_ms, expected_filter, omit_errors) in [
        (
            vec![],
            HistoryTimeRange::default(),
            None,
            None,
            Value::Null,
            false,
        ),
        (
            vec![],
            HistoryTimeRange::default(),
            Some(0),
            None,
            json!({"statuses":["failed","interrupted"],"minDurationMs":0}),
            false,
        ),
        (
            vec![],
            HistoryTimeRange::default(),
            None,
            Some(0),
            json!({"statuses":["failed","interrupted"],"maxDurationMs":0}),
            false,
        ),
        (
            vec![TurnStatus::Completed],
            HistoryTimeRange::default(),
            Some(45),
            None,
            Value::Null,
            true,
        ),
        (
            vec![
                TurnStatus::Completed,
                TurnStatus::Failed,
                TurnStatus::Failed,
            ],
            HistoryTimeRange {
                since: Some(-2),
                before: Some(5),
            },
            Some(987),
            Some(1000),
            json!({"statuses":["failed"],"startedSince":-2,"startedBefore":5,"minDurationMs":987,"maxDurationMs":1000}),
            false,
        ),
    ] {
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let peer = tokio::spawn(async move {
            let request = requests.recv().await.unwrap();
            let CloudOperation::Request(call) = request.operation else {
                panic!("expected request")
            };
            let ClientRequest::ThreadTurnsList { params, .. } = *call else {
                panic!("expected headers")
            };
            assert_eq!(
                params.started_at_range,
                (started.since.is_some() || started.before.is_some()).then_some(
                    ThreadTurnStartRange {
                        since: started.since,
                        before: started.before
                    }
                )
            );
            assert_eq!(serde_json::to_value(params.error_filter)?, expected_filter);
            assert_eq!(params.omit_errors, omit_errors);
            request.response.send(Ok(Ok(json!({"data":[]})))).unwrap();
            Ok::<_, color_eyre::Report>(())
        });
        let mut output = TurnOutput {
            filter: SavedTurnFilter {
                turn_id: None,
                statuses: &statuses,
                started,
                min_duration_ms,
                max_duration_ms,
            },
            remaining: 10,
            visit: |_, _| panic!("empty page"),
        };
        read_pages::<SavedTurnError>(
            &mut server,
            ThreadId::new(),
            SortDirection::Desc,
            ThreadHistoryMode::Paginated,
            false,
            &mut output,
        )
        .await?;
        peer.await??;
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
            visit: |r: SavedTurnRow, _| {
                ids.push(r.id);
                Ok(ControlFlow::Continue(()))
            },
        };
        assert!(
            read_pages::<IgnoredAny>(
                &mut server,
                ThreadId::new(),
                SortDirection::Desc,
                ThreadHistoryMode::Paginated,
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
                "data": [{"id":"a","status":status}, {"id":"b","status":"failed","startedAt":1}, {"id":"b","status":"failed","startedAt":1,"durationMs":0}, {"id":"b","status":"failed","startedAt":2,"durationMs":1}],
                "nextCursor":"older"
            })))).unwrap();
        });
        let mut rows = Vec::new();
        let mut output = TurnOutput {
            remaining: limit,
            filter: SavedTurnFilter {
                turn_id: None,
                statuses: &[TurnStatus::Failed],
                started: HistoryTimeRange {
                    since: Some(1),
                    before: Some(3),
                },
                min_duration_ms: Some(0),
                max_duration_ms: Some(1),
            },
            visit: |row: SavedTurnRow, _| {
                rows.push(row.started_at);
                Ok(ControlFlow::Continue(()))
            },
        };
        let result = read_pages::<IgnoredAny>(
            &mut server,
            ThreadId::new(),
            SortDirection::Asc,
            ThreadHistoryMode::Legacy,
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
    let invalid_sort = "unknown variant `sideways`, expected `asc` or `desc`";
    let different_method = "unknown method thread/turns/listExtended";
    for (same_build, rejection) in [
        (true, None),
        (false, None),
        (false, Some((-32601, "unsupported"))),
        (false, Some((-32602, "unknown variant `thread/turns/list`"))),
        (false, Some((-32602, invalid_sort))),
        (false, Some((-32602, different_method))),
    ] {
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
                .send(Ok(if let Some((code, message)) = rejection {
                    Err(JSONRPCErrorError {
                        code,
                        message: message.to_owned(),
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
            visit: |r: SavedTurnRow, _| {
                statuses.push(r.status);
                Ok(ControlFlow::Continue(()))
            },
        };
        let result = read_pages::<IgnoredAny>(
            &mut server,
            id,
            SortDirection::Desc,
            ThreadHistoryMode::Legacy,
            same_build,
            &mut output,
        )
        .await;
        replies.await?;
        if let Some((_, message)) = rejection
            && (message == invalid_sort || message == different_method)
        {
            let error = result.err().expect("unrelated errors must propagate");
            assert!(format!("{error:#}").contains(message));
            assert!(statuses.is_empty());
            continue;
        }
        assert_eq!(!matches!(result?, TurnRead::LegacySnapshot), same_build);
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
        visit: |r: SavedTurnRow, _| {
            rows.push(r);
            Ok(ControlFlow::Break(()))
        },
    };
    assert!(matches!(
        read_pages::<IgnoredAny>(
            &mut server,
            ThreadId::new(),
            SortDirection::Desc,
            ThreadHistoryMode::Paginated,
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
        let result = read_legacy_headers::<IgnoredAny>(&mut server, id).await;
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

#[tokio::test]
async fn recovery_batches_empty_spans_and_reads_one_eligible_diagnostic() -> Result<()> {
    let id = ThreadId::new();
    let (client, mut requests, _events) = CloudClient::channel(1);
    let mut server = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        AppServerClient::Cloud(client),
        ThreadParamsMode::Remote,
    );
    let peer = tokio::spawn(async move {
        for (at, width, annotated, changed) in [
            (0, 100, false, false),
            (100, 100, false, false),
            (100, 80, false, false),
            (180, 100, false, false),
            (180, 1, true, false),
            (181, 100, true, false),
            (180, 100, false, false),
            (180, 1, true, true),
        ] {
            let request = requests.recv().await.unwrap();
            let CloudOperation::Request(call) = request.operation else {
                panic!("expected request")
            };
            let ClientRequest::ThreadTurnsList { params, .. } = *call else {
                panic!("expected turn headers")
            };
            assert_eq!(params.cursor, (at > 0).then(|| at.to_string()));
            assert_eq!(params.limit, Some(width));
            assert_eq!(params.omit_errors, !annotated);
            assert_eq!(params.error_filter.is_some(), annotated);
            assert!(params.started_at_range.is_none());
            let end = (at + width).min(281);
            let rows: Vec<_> = (at..end).map(|i| {
                json!({"id":i.to_string(),"status":"failed","startedAt":if i >= 180 && !changed { 1 } else { 0 },
                       "error":annotated.then(|| json!({"message":"selected"}))})
            }).collect();
            request.response.send(Ok(Ok(json!({"data":rows,"itemsRevision":"r",
                "nextCursor":(end < 281).then(||end.to_string()),"backwardsCursor":at.to_string()})))).unwrap();
        }
    });
    let filter = ThreadTurnErrorFilter {
        statuses: vec![TurnStatus::Failed],
        started_since: Some(1),
        ..Default::default()
    };
    let mut cursor = None;
    for expected in [100, 80, 1] {
        let (page, needs_recovery) = read_recovered_page::<SavedTurnError>(
            &mut server,
            id,
            cursor.clone(),
            SortDirection::Asc,
            ThreadHistoryMode::Paginated,
            &filter,
        )
        .await?;
        assert_eq!(page.data.len(), expected);
        assert_eq!(needs_recovery, expected != 1);
        if expected == 1 {
            assert_eq!(
                page.data[0]
                    .error
                    .as_ref()
                    .and_then(|e| e.message.as_deref()),
                Some("selected")
            );
        }
        cursor = page.next_cursor;
    }
    let dense = server
        .read_saved_turn_page::<TurnHeader<SavedTurnError>>(
            id,
            cursor,
            100,
            SortDirection::Asc.into(),
            ThreadHistoryMode::Paginated,
            TurnErrorProjection::Matching(&filter),
        )
        .await?;
    assert_eq!(dense.data.len(), 100);
    assert!(
        dense
            .data
            .iter()
            .all(|row| row.error.as_ref().and_then(|e| e.message.as_deref()) == Some("selected"))
    );
    let changed = read_recovered_page::<SavedTurnError>(
        &mut server,
        id,
        Some("180".into()),
        SortDirection::Asc,
        ThreadHistoryMode::Paginated,
        &filter,
    )
    .await;
    assert!(changed.is_err_and(|e| e.to_string().contains("changed")));
    peer.await?;
    Ok(())
}
