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

fn saved_thread(id: codex_protocol::ThreadId) -> Result<Thread> {
    Ok(serde_json::from_value(json!({
        "id":id,"sessionId":id,"preview":"","ephemeral":false,"modelProvider":"example",
        "createdAt":1,"updatedAt":2,"status":{"type":"idle"},"cwd":"/notes","cliVersion":"test",
        "source":"cli","historyMode":"legacy","turns":[]
    }))?)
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
async fn turn_links_limit_distinct_turns_and_keep_the_newest_match_order() -> Result<()> {
    for (direction, fallback, expected) in [
        (SortDirection::Asc, false, ["a", "b"]),
        (SortDirection::Desc, false, ["a", "c"]),
        (SortDirection::Desc, true, ["a", "c"]),
    ] {
        let (mut server, mut requests) = server();
        let thread = saved_thread(ThreadId::new())?;
        let peer = tokio::spawn(async move {
            let mut reads = 0;
            while let Some(request) = requests.recv().await {
                let CloudOperation::Request(call) = request.operation else {
                    panic!("expected lookup")
                };
                let (params, reverse) = match *call {
                    ClientRequest::ThreadSearchOccurrencesReverse { params, .. } => (params, true),
                    ClientRequest::ThreadSearchOccurrences { params, .. } => (params, false),
                    _ => panic!("unexpected lookup"),
                };
                if reverse && fallback {
                    request
                        .response
                        .send(Ok(Err(error(-32601, "Method not found"))))
                        .unwrap();
                    continue;
                }
                reads += 1;
                if !fallback && params.cursor.is_none() {
                    assert_eq!(params.limit, Some(2));
                }
                let (ids, cursor): (&[&str], _) = if reverse {
                    (&["a", "c"], Some("unused"))
                } else if params.cursor.is_none() {
                    (&["a", "a"], Some("more"))
                } else {
                    (&["b", "c", "a", "a"], None)
                };
                let hits: Vec<_> = ids
                    .iter()
                    .map(|id| {
                        let mut hit = occurrence(id, Some(ThreadSearchRole::User));
                        hit["turnId"] = json!(id);
                        hit
                    })
                    .collect();
                request
                    .response
                    .send(Ok(Ok(json!({"data":hits,"nextCursor":cursor}))))
                    .unwrap();
            }
            assert_eq!(
                reads,
                if direction == SortDirection::Desc && !fallback {
                    1
                } else {
                    2
                }
            );
        });
        let mut ids = Vec::new();
        visit_matching_turn_ids(
            &mut server,
            &thread,
            "tide",
            Default::default(),
            direction,
            Some(2),
            |id| {
                ids.push(id.to_owned());
                Ok(ControlFlow::Continue(()))
            },
        )
        .await?;
        assert_eq!(ids, expected);
        drop(server);
        peer.await?;
    }
    Ok(())
}

#[tokio::test]
async fn turn_link_replay_checks_the_written_reverse_prefix_before_emitting_more() -> Result<()> {
    for changed in [false, true] {
        let (mut server, mut requests) = server();
        let thread = saved_thread(ThreadId::new())?;
        let worker = tokio::spawn(async move {
            for call in 0..3 {
                let request = requests.recv().await.unwrap();
                let CloudOperation::Request(method) = request.operation else {
                    panic!("expected lookup")
                };
                let hit = |turn: &str| {
                    let mut hit = occurrence("item", Some(ThreadSearchRole::User));
                    hit["turnId"] = json!(turn);
                    hit
                };
                let result = match (call, *method) {
                    (0, ClientRequest::ThreadSearchOccurrencesReverse { params, .. }) => {
                        assert!(params.cursor.is_none());
                        Ok(json!({"data":[hit("b"),hit("b")],"nextCursor":"more"}))
                    }
                    (1, ClientRequest::ThreadSearchOccurrencesReverse { params, .. }) => {
                        assert_eq!(params.cursor.as_deref(), Some("more"));
                        Err(error(-32601, "Method not found"))
                    }
                    (2, ClientRequest::ThreadSearchOccurrences { params, .. }) => {
                        assert!(params.cursor.is_none());
                        Ok(
                            json!({"data":[hit("a"),hit("b"),hit(if changed { "a" } else { "b" })],"nextCursor":null}),
                        )
                    }
                    _ => panic!("unexpected lookup"),
                };
                request.response.send(Ok(result)).unwrap();
            }
        });
        let mut ids = Vec::new();
        let result = visit_matching_turn_ids(
            &mut server,
            &thread,
            "tide",
            Default::default(),
            SortDirection::Desc,
            None,
            |id| {
                ids.push(id.to_owned());
                Ok(ControlFlow::Continue(()))
            },
        )
        .await;
        if changed {
            assert!(
                result
                    .unwrap_err()
                    .to_string()
                    .contains("saved search results changed")
            );
            assert_eq!(ids, ["b"]);
        } else {
            result?;
            assert_eq!(ids, ["b", "a"]);
        }
        worker.await?;
    }
    Ok(())
}

#[tokio::test]
async fn ignored_case_options_research_the_full_message_instead_of_filtering_snippets() -> Result<()>
{
    let (mut server, mut requests) = server();
    let worker = tokio::spawn(async move {
        for (cursor, next) in [(None, Some("more")), (Some("more"), None)] {
            let request = requests.recv().await.unwrap();
            let CloudOperation::Request(call) = request.operation else {
                panic!("expected occurrence page")
            };
            let ClientRequest::ThreadSearchOccurrences { params, .. } = *call else {
                panic!("wrong RPC")
            };
            assert_eq!(params.cursor.as_deref(), cursor);
            assert_eq!(params.case_sensitive, Some(true));
            assert!(params.whole_word.is_none());
            let (start, end) = if cursor.is_none() { (0, 2) } else { (2, 4) };
            request
                .response
                .send(Ok(Ok(json!({"data":[{
                "turnId":"turn","itemId":"item","turnCursor":"physical","role":"user",
                "snippet":"aAAa","snippetMatchRange":{"start":start,"end":end}
            }],"nextCursor":next}))))
                .unwrap();
            if cursor.is_none() {
                let body = requests.recv().await.unwrap();
                let CloudOperation::Request(call) = body.operation else {
                    panic!("expected message read")
                };
                let ClientRequest::ThreadItemsRead { params, .. } = *call else {
                    panic!("expected item read")
                };
                assert_eq!(params.turn_id, "turn");
                assert_eq!(params.item_ids, ["item"]);
                body.response.send(Ok(Ok(json!({"data":[{
                    "turnId":"turn","item":{"type":"userMessage","id":"item","content":[{"type":"text","text":"aAAa","text_elements":[]}]}
                }]})))).unwrap();
            }
        }
    });
    let mut rows = Vec::new();
    stream_pages(
        &mut server,
        "session",
        "AA",
        SavedOccurrenceFilter {
            case_sensitive: true,
            ..Default::default()
        },
        SortDirection::Asc,
        4,
        ThreadHistoryMode::Paginated,
        |hit| {
            rows.push(hit);
            Ok(ControlFlow::Continue(()))
        },
    )
    .await?;
    worker.await?;
    assert_eq!(rows.len(), 1);
    assert_eq!(
        rows[0].snippet_match_range,
        ThreadSearchTextRange { start: 1, end: 3 }
    );
    Ok(())
}

#[tokio::test]
async fn rematching_reads_one_full_turn_per_search_page_when_item_reads_are_unavailable()
-> Result<()> {
    for mode in [ThreadHistoryMode::Legacy, ThreadHistoryMode::Paginated] {
        let (mut server, mut requests) = server();
        let id = codex_protocol::ThreadId::new();
        let worker = tokio::spawn(async move {
            let mut from_first_page = true;
            let mut reads = Vec::new();
            let mut probes = 0;
            while let Some(request) = requests.recv().await {
                let CloudOperation::Request(call) = request.operation else {
                    panic!("expected request")
                };
                let response = match *call {
                    ClientRequest::ThreadSearchOccurrences { params, .. } => {
                        from_first_page = params.cursor.is_none();
                        let mut data = Vec::new();
                        for (item, cursor) in if from_first_page {
                            [("one", "at-a"), ("two", "at-a")]
                        } else {
                            [("three", "at-a"), ("one", "at-b")]
                        } {
                            let mut hit = occurrence(item, Some(ThreadSearchRole::Assistant));
                            hit["turnCursor"] = json!(cursor);
                            data.push(hit);
                        }
                        Ok(json!({"data": data, "nextCursor": from_first_page.then_some("next")}))
                    }
                    ClientRequest::ThreadItemsRead { .. } => {
                        probes += 1;
                        Err(error(-32601, "Method not found"))
                    }
                    ClientRequest::ThreadTurnsList { params, .. } => {
                        let cursor = params.cursor.unwrap();
                        reads.push(cursor.clone());
                        let ids = if from_first_page {
                            vec!["one", "two"]
                        } else if cursor == "at-a" {
                            vec!["three"]
                        } else {
                            vec!["one"]
                        };
                        let items: Vec<_> = ids
                            .into_iter()
                            .map(|id| json!({"id": id, "type": "agentMessage", "text":"🌊tide"}))
                            .collect();
                        Ok(json!({"backwardsCursor":cursor,"data":[{"id":"opaque turn",
                            "status":"completed","itemsView":"full","items":items}]}))
                    }
                    _ => panic!("unexpected request"),
                };
                request.response.send(Ok(response)).unwrap();
            }
            assert_eq!(probes, usize::from(mode == ThreadHistoryMode::Paginated));
            assert_eq!(reads, ["at-a", "at-a", "at-b"]);
        });
        let mut items = Vec::new();
        stream_pages(
            &mut server,
            &id.to_string(),
            "tide",
            SavedOccurrenceFilter {
                case_sensitive: true,
                ..Default::default()
            },
            SortDirection::Asc,
            4,
            mode,
            |hit| {
                items.push(hit.item_id);
                Ok(ControlFlow::Continue(()))
            },
        )
        .await?;
        drop(server);
        worker.await?;
        assert_eq!(items, ["one", "two", "three", "one"]);
    }
    Ok(())
}

#[tokio::test]
async fn confirmed_match_options_are_required_for_every_count_page() -> Result<()> {
    let (mut server, mut requests) = server();
    let worker = tokio::spawn(async move {
        for cursor in [None, Some("continuation")] {
            let request = requests.recv().await.unwrap();
            let CloudOperation::Request(call) = request.operation else {
                panic!("expected count")
            };
            let ClientRequest::ThreadSearchOccurrencesCount { params, .. } = *call else {
                panic!("wrong count RPC")
            };
            assert_eq!(params.cursor.as_deref(), cursor);
            assert_eq!(params.whole_word, Some(true));
            let reply = if cursor.is_none() {
                json!({"count":1,"nextCursor":"continuation","appliedWholeWord":true})
            } else {
                json!({"count":1,"nextCursor":null})
            };
            request.response.send(Ok(Ok(reply))).unwrap();
        }
        let request = requests.recv().await.unwrap();
        let CloudOperation::Request(call) = request.operation else {
            panic!("expected replay")
        };
        let ClientRequest::ThreadSearchOccurrences { params, .. } = *call else {
            panic!("expected identifiable rows")
        };
        assert_eq!(params.cursor, None);
        request
            .response
            .send(Ok(Ok(
                json!({"data":[],"nextCursor":null,"appliedWholeWord":true}),
            )))
            .unwrap();
    });
    assert_eq!(
        count_pages(
            &mut server,
            "session",
            "word",
            SavedOccurrenceFilter {
                whole_word: true,
                ..Default::default()
            },
            3,
            ThreadHistoryMode::Paginated
        )
        .await?,
        0
    );
    worker.await?;
    Ok(())
}

#[tokio::test]
async fn an_unconfirmed_turn_count_restarts_and_filters_raw_pages() -> Result<()> {
    let (mut server, mut requests) = server();
    let wanted = " Turn 42 ";
    let filter = SavedOccurrenceFilter {
        role: Some(ThreadSearchRole::Assistant),
        turn_id: Some(wanted),
        ..SavedOccurrenceFilter::default()
    };
    let worker = tokio::spawn(async move {
        let count = requests.recv().await.unwrap();
        assert!(matches!(count.operation, CloudOperation::Request(call)
            if matches!(*call, ClientRequest::ThreadSearchOccurrencesCount { ref params, .. }
                if params.turn_id.as_deref() == Some(wanted))));
        count
            .response
            .send(Ok(Ok(json!({"count":2,"nextCursor":null}))))
            .unwrap();
        for (cursor, limit, next) in [(None, 2, Some("later")), (Some("later"), 100, None)] {
            let request = requests.recv().await.unwrap();
            let CloudOperation::Request(call) = request.operation else {
                panic!("expected search")
            };
            let ClientRequest::ThreadSearchOccurrences { params, .. } = *call else {
                panic!("expected rows")
            };
            assert_eq!(params.turn_id.as_deref(), Some(wanted));
            assert_eq!(params.cursor.as_deref(), cursor);
            assert_eq!(params.limit, Some(limit));
            let mut hit = occurrence("relevant", Some(ThreadSearchRole::Assistant));
            hit["turnId"] = json!(wanted);
            let data = if cursor.is_none() {
                vec![occurrence("unrelated", None)]
            } else {
                vec![hit]
            };
            request
                .response
                .send(Ok(Ok(json!({"data":data,"nextCursor":next}))))
                .unwrap();
        }
    });
    assert_eq!(
        count_pages(
            &mut server,
            "session",
            "tide",
            filter,
            2,
            ThreadHistoryMode::Legacy
        )
        .await?,
        1
    );
    worker.await?;
    Ok(())
}

#[tokio::test]
async fn a_confirmed_turn_page_rejects_foreign_rows_before_writing() -> Result<()> {
    let (mut server, mut requests) = server();
    let worker = tokio::spawn(async move {
        let request = requests.recv().await.unwrap();
        let mut other = occurrence("wrong", None);
        other["turnId"] = json!("another turn");
        request.response.send(Ok(Ok(json!({
            "appliedTurnId":"opaque turn", "data":[occurrence("right",None),other],"nextCursor":null
        })))).unwrap();
    });
    let mut out = Vec::new();
    let err = stream_pages(
        &mut server,
        "session",
        "tide",
        SavedOccurrenceFilter {
            turn_id: Some("opaque turn"),
            role: None,
            ..SavedOccurrenceFilter::default()
        },
        SortDirection::Asc,
        2,
        ThreadHistoryMode::Legacy,
        |hit| {
            out.push(hit.item_id);
            Ok(ControlFlow::Continue(()))
        },
    )
    .await
    .unwrap_err();
    assert!(format!("{err:#}").contains("different turn"));
    assert!(out.is_empty());
    worker.await?;
    Ok(())
}

#[tokio::test]
async fn count_requests_only_the_remaining_matches_and_keeps_the_author() -> Result<()> {
    let (mut server, mut requests) = server();
    let worker = tokio::spawn(async move {
        for (cursor, limit, count, next) in [
            (None, 250, 240, "second"),
            (Some("second"), 10, 10, "unneeded"),
        ] {
            let request = requests.recv().await.unwrap();
            let CloudOperation::Request(call) = request.operation else {
                panic!("expected request")
            };
            let ClientRequest::ThreadSearchOccurrencesCount { params, .. } = *call else {
                panic!("expected count")
            };
            assert_eq!(params.thread_id, "session");
            assert_eq!(params.search_term, " tide ");
            assert_eq!(params.role, Some(ThreadSearchRole::User));
            assert_eq!(params.cursor.as_deref(), cursor);
            assert_eq!(params.limit, Some(limit));
            request
                .response
                .send(Ok(Ok(json!({"count":count, "nextCursor":next}))))
                .unwrap();
        }
        assert!(requests.recv().await.is_none());
    });
    let count = count_pages(
        &mut server,
        "session",
        " tide ",
        Some(ThreadSearchRole::User).into(),
        250,
        ThreadHistoryMode::Legacy,
    )
    .await?;
    assert_eq!(count, 250);
    drop(server);
    worker.await?;
    Ok(())
}

#[tokio::test]
async fn deep_export_skips_only_preceding_occurrences_in_the_requested_order() -> Result<()> {
    for direction in [SortDirection::Asc, SortDirection::Desc] {
        let (mut server, mut requests) = server();
        let thread = saved_thread(codex_protocol::ThreadId::new())?;
        let role = Some(ThreadSearchRole::Assistant);
        let worker = tokio::spawn(async move {
            for (cursor, limit, count, next) in [
                (None, 250, 240, "second"),
                (Some("second"), 11, 11, "selected"),
            ] {
                let request = requests.recv().await.unwrap();
                let CloudOperation::Request(call) = request.operation else {
                    panic!("expected count request");
                };
                let params = match (direction, *call) {
                    (
                        SortDirection::Asc,
                        ClientRequest::ThreadSearchOccurrencesCount { params, .. },
                    )
                    | (
                        SortDirection::Desc,
                        ClientRequest::ThreadSearchOccurrencesReverseCount { params, .. },
                    ) => params,
                    _ => panic!("unexpected count direction"),
                };
                assert_eq!(params.limit, Some(limit));
                assert_eq!(params.cursor.as_deref(), cursor);
                assert_eq!(params.role, role);
                request
                    .response
                    .send(Ok(Ok(json!({"count":count,"nextCursor":next}))))
                    .unwrap();
            }
            let request = requests.recv().await.unwrap();
            let CloudOperation::Request(call) = request.operation else {
                panic!("expected selected occurrence");
            };
            let params = match (direction, *call) {
                (SortDirection::Asc, ClientRequest::ThreadSearchOccurrences { params, .. })
                | (
                    SortDirection::Desc,
                    ClientRequest::ThreadSearchOccurrencesReverse { params, .. },
                ) => params,
                _ => panic!("unexpected listing direction"),
            };
            assert_eq!(params.cursor.as_deref(), Some("selected"));
            assert_eq!(params.limit, Some(1));
            assert_eq!(params.role, role);
            request
                .response
                .send(Ok(Ok(
                    json!({"data":[occurrence("chosen", role)],"nextCursor":null}),
                )))
                .unwrap();
        });
        let hit = nth_occurrence(
            &mut server,
            &thread,
            "tide",
            role.into(),
            direction,
            NonZeroUsize::new(252).unwrap(),
        )
        .await?;
        assert_eq!(hit.item_id, "chosen");
        worker.await?;
    }
    Ok(())
}

#[tokio::test]
async fn unsupported_counts_use_filtered_occurrences_from_the_start() -> Result<()> {
    for (late, rejection) in [
        (false, error(-32601, "method not found")),
        (
            true,
            error(
                -32600,
                "Invalid request: unknown variant `thread/searchOccurrences/count`, expected one of `thread/searchOccurrences`",
            ),
        ),
        (
            true,
            error(-32602, "unknown field `role`, expected `threadId`"),
        ),
    ] {
        let (mut server, mut requests) = server();
        let worker = tokio::spawn(async move {
            if late {
                let first = requests.recv().await.unwrap();
                first
                    .response
                    .send(Ok(Ok(json!({"count":1,"nextCursor":"count-only"}))))
                    .unwrap();
            }
            let rejected = requests.recv().await.unwrap();
            assert!(
                matches!(rejected.operation, CloudOperation::Request(ref call)
                if matches!(call.as_ref(), ClientRequest::ThreadSearchOccurrencesCount { .. }))
            );
            rejected.response.send(Ok(Err(rejection))).unwrap();
            for (cursor, expected_limit, data, next) in [
                (
                    None,
                    2,
                    vec![occurrence("u", Some(ThreadSearchRole::User))],
                    Some("second"),
                ),
                (
                    Some("second"),
                    100,
                    vec![occurrence("a", Some(ThreadSearchRole::Assistant)); 2],
                    None,
                ),
            ] {
                let request = requests.recv().await.unwrap();
                let CloudOperation::Request(call) = request.operation else {
                    panic!("expected request")
                };
                let ClientRequest::ThreadSearchOccurrences { params, .. } = *call else {
                    panic!("expected excerpt search")
                };
                assert_eq!(params.role, Some(ThreadSearchRole::Assistant));
                assert_eq!(params.limit, Some(expected_limit));
                assert_eq!(params.cursor.as_deref(), cursor);
                request
                    .response
                    .send(Ok(Ok(json!({"data":data, "nextCursor":next}))))
                    .unwrap();
            }
        });
        assert_eq!(
            count_pages(
                &mut server,
                "session",
                "tide",
                Some(ThreadSearchRole::Assistant).into(),
                2,
                ThreadHistoryMode::Paginated
            )
            .await?,
            2
        );
        worker.await?;
    }
    Ok(())
}

#[tokio::test]
async fn invalid_count_continuations_and_late_errors_do_not_return_a_total() -> Result<()> {
    for (second, expected) in [
        (
            Ok(json!({"count":2,"nextCursor":null})),
            "more message matches than requested",
        ),
        (
            Ok(json!({"count":1,"nextCursor":"seen"})),
            "invalid or repeated",
        ),
        (
            Ok(json!({"count":1,"nextCursor":""})),
            "invalid or repeated",
        ),
        (
            Ok(json!({"count":0,"nextCursor":"another"})),
            "invalid or repeated",
        ),
        (
            Err(error(-32602, "stale count cursor")),
            "stale count cursor",
        ),
        (
            Err(error(
                -32600,
                "Invalid request: unknown variant `observer` in thread/searchOccurrences/count",
            )),
            "unknown variant `observer`",
        ),
    ] {
        let (mut server, mut requests) = server();
        let worker = tokio::spawn(async move {
            for reply in [Ok(json!({"count":2,"nextCursor":"seen"})), second] {
                let request = requests.recv().await.unwrap();
                assert!(
                    matches!(request.operation, CloudOperation::Request(ref call)
                    if matches!(call.as_ref(), ClientRequest::ThreadSearchOccurrencesCount { .. }))
                );
                request.response.send(Ok(reply)).unwrap();
            }
        });
        let err = count_pages(
            &mut server,
            "session",
            "tide",
            None.into(),
            3,
            ThreadHistoryMode::Paginated,
        )
        .await
        .unwrap_err();
        assert!(format!("{err:#}").contains(expected), "{err:#}");
        worker.await?;
    }
    Ok(())
}

#[tokio::test]
async fn newest_first_replays_only_the_unwritten_tail_after_a_method_or_role_downgrade()
-> Result<()> {
    let unknown = || {
        error(
            -32600,
            "Invalid request: unknown variant `thread/searchOccurrences/reverse`",
        )
    };
    for (late, changed, rejection) in [
        (false, false, unknown()),
        (true, false, unknown()),
        (true, false, error(-32602, "unknown field `role`")),
        (true, true, unknown()),
    ] {
        let (mut server, mut requests) = server();
        let role = Some(ThreadSearchRole::Assistant);
        let worker = tokio::spawn(async move {
            if late {
                let req = requests.recv().await.unwrap();
                let CloudOperation::Request(call) = req.operation else {
                    panic!("expected search")
                };
                let ClientRequest::ThreadSearchOccurrencesReverse { params, .. } = *call else {
                    panic!("expected reverse search")
                };
                assert_eq!(
                    (params.cursor, params.role, params.limit),
                    (None, role, Some(3))
                );
                req.response
                    .send(Ok(Ok(
                        json!({"data":[occurrence("four", role)],"nextCursor":"reverse"}),
                    )))
                    .unwrap();
            }
            let req = requests.recv().await.unwrap();
            let CloudOperation::Request(call) = req.operation else {
                panic!("expected search")
            };
            let ClientRequest::ThreadSearchOccurrencesReverse { params, .. } = *call else {
                panic!("expected reverse search")
            };
            assert_eq!(params.cursor.as_deref(), late.then_some("reverse"));
            assert_eq!(params.role, role);
            req.response.send(Ok(Err(rejection))).unwrap();

            let last = if changed { "replacement" } else { "four" };
            for (cursor, hits, next) in [
                (
                    None,
                    vec![
                        occurrence("one", role),
                        occurrence("twice", role),
                        occurrence("twice", role),
                    ],
                    Some("forward"),
                ),
                (
                    Some("forward"),
                    vec![
                        occurrence(last, role),
                        occurrence("user", Some(ThreadSearchRole::User)),
                    ],
                    None,
                ),
            ] {
                let req = requests.recv().await.unwrap();
                let CloudOperation::Request(call) = req.operation else {
                    panic!("expected search")
                };
                let ClientRequest::ThreadSearchOccurrences { params, .. } = *call else {
                    panic!("expected forward search")
                };
                assert_eq!(
                    (params.cursor.as_deref(), params.role, params.limit),
                    (cursor, role, Some(if cursor.is_none() { 100 } else { 250 }))
                );
                req.response
                    .send(Ok(Ok(json!({"data":hits,"nextCursor":next}))))
                    .unwrap();
            }
        });
        let mut ids = Vec::new();
        let result = ordered_pages(
            &mut server,
            "session",
            "tide",
            role.into(),
            SortDirection::Desc,
            3,
            ThreadHistoryMode::Paginated,
            |hit| {
                ids.push(hit.item_id);
                Ok(ControlFlow::Continue(()))
            },
        )
        .await;
        if changed {
            let err = result.unwrap_err();
            assert!(err.to_string().contains("results changed"), "{err:#}");
            assert_eq!(ids, ["four"]);
        } else {
            assert_eq!(result?, 3);
            assert_eq!(ids, ["four", "twice", "twice"]);
        }
        worker.await?;
    }
    Ok(())
}

#[tokio::test]
async fn newest_first_filters_unscoped_reverse_pages_and_can_stop_before_a_continuation()
-> Result<()> {
    let (mut server, mut requests) = server();
    let worker = tokio::spawn(async move {
        for (role, limit) in [(Some(ThreadSearchRole::Assistant), 2), (None, 100)] {
            let req = requests.recv().await.unwrap();
            let CloudOperation::Request(call) = req.operation else {
                panic!("expected search")
            };
            let ClientRequest::ThreadSearchOccurrencesReverse { params, .. } = *call else {
                panic!("expected reverse search")
            };
            assert_eq!(
                (params.cursor, params.role, params.limit),
                (None, role, Some(limit))
            );
            let reply = if role.is_some() {
                Err(error(-32602, "unknown field `role`"))
            } else {
                Ok(
                    json!({"data":[occurrence("user",Some(ThreadSearchRole::User)),occurrence("last",Some(ThreadSearchRole::Assistant))],"nextCursor":"reverse"}),
                )
            };
            req.response.send(Ok(reply)).unwrap();
        }
        assert!(requests.recv().await.is_none());
    });
    let mut ids = Vec::new();
    let count = ordered_pages(
        &mut server,
        "session",
        "tide",
        Some(ThreadSearchRole::Assistant).into(),
        SortDirection::Desc,
        2,
        ThreadHistoryMode::Paginated,
        |hit| {
            ids.push(hit.item_id);
            Ok(ControlFlow::Break(()))
        },
    )
    .await?;
    assert_eq!(count, 1);
    assert_eq!(ids, ["last"]);
    drop(server);
    worker.await?;
    Ok(())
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
    stream_pages(
        &mut server,
        "session",
        " tide ",
        None.into(),
        SortDirection::Asc,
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
async fn occurrence_continuations_handle_short_pages_and_the_remaining_limit() -> Result<()> {
    let (mut server, mut requests) = server();
    let worker = tokio::spawn(async move {
        let mut offset = 0;
        for (limit, returned) in [(100, 100), (250, 75), (182, 182)] {
            let request = requests.recv().await.unwrap();
            let CloudOperation::Request(call) = request.operation else {
                panic!("expected an occurrence page")
            };
            let ClientRequest::ThreadSearchOccurrences { params, .. } = *call else {
                panic!("unexpected search method")
            };
            assert_eq!(params.limit, Some(limit));
            assert_eq!(params.cursor, (offset > 0).then(|| offset.to_string()));
            let data = (offset..offset + returned)
                .map(|i| occurrence(&i.to_string(), Some(ThreadSearchRole::User)))
                .collect::<Vec<_>>();
            offset += returned;
            request
                .response
                .send(Ok(Ok(json!({"data":data,"nextCursor":offset.to_string()}))))
                .unwrap();
        }
        assert!(requests.recv().await.is_none());
    });
    let mut ids = Vec::new();
    stream_pages(
        &mut server,
        "session",
        "tide",
        None.into(),
        SortDirection::Asc,
        357,
        ThreadHistoryMode::Paginated,
        |row| {
            ids.push(row.item_id);
            Ok(ControlFlow::Continue(()))
        },
    )
    .await?;
    assert_eq!(ids, (0..357).map(|i| i.to_string()).collect::<Vec<_>>());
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
    stream_pages(
        &mut server,
        "session",
        "tide",
        Some(ThreadSearchRole::Assistant).into(),
        SortDirection::Asc,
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
            stream_pages(
                &mut server,
                "session",
                "tide",
                None.into(),
                SortDirection::Asc,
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
        let err = stream_pages(
            &mut server,
            "session",
            "tide",
            None.into(),
            SortDirection::Asc,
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
            stream_pages(
                &mut server,
                "session",
                "tide",
                Some(ThreadSearchRole::User).into(),
                SortDirection::Asc,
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
        assert_eq!(snippet_match_bytes(&hit).is_some(), valid);
    }
}

#[tokio::test]
async fn exporting_a_repeated_attempt_preserves_review_visibility() -> Result<()> {
    use codex_app_server_protocol::SortDirection;
    use codex_app_server_protocol::TurnItemsView;
    use codex_protocol::ThreadId;

    let (mut server, mut requests) = server();
    let id = ThreadId::new();
    let thread = saved_thread(id)?;
    let worker = tokio::spawn(async move {
        let mut full_pages = 0;
        let mut boundaries = 0;
        while let Some(request) = requests.recv().await {
            let CloudOperation::Request(call) = request.operation else {
                panic!("expected read");
            };
            let result = match *call {
                ClientRequest::ThreadSearchOccurrences { params, .. } => {
                    assert_eq!(params.limit, Some(2));
                    assert_eq!(params.role, Some(ThreadSearchRole::Assistant));
                    let hits = [("First tide", 6, "at-1"), ("Second tide", 7, "at-2")].map(|(snippet, start, cursor)| {
                        json!({"turnId":"repeated","itemId":"answer","role":"assistant","snippet":snippet,
                            "snippetMatchRange":{"start":start,"end":start + 4},"turnCursor":cursor})
                    });
                    json!({"data":hits,"nextCursor":null})
                }
                ClientRequest::ThreadTurnsList { params, .. } => {
                    assert_eq!(params.limit, Some(1));
                    let desc = params.sort_direction == Some(SortDirection::Desc);
                    let cursor = params.cursor.as_deref();
                    let index: usize = match cursor {
                        None => {
                            assert!(desc);
                            boundaries += 1;
                            3
                        }
                        Some(value) => value.split_once('-').unwrap().1.parse().unwrap(),
                    };
                    let name = ["begin", "repeated", "repeated", "end"][index];
                    let next = if desc {
                        index.checked_sub(1)
                    } else {
                        (index < 3).then_some(index + 1)
                    };
                    let mut items = Vec::new();
                    if params.items_view == Some(TurnItemsView::Full) {
                        full_pages += 1;
                        assert!(params.defer_images && params.omit_audio_data);
                        items = match index {
                            0 => vec![
                                json!({"type":"enteredReviewMode","id":"review","review":"notes"}),
                            ],
                            1 | 2 => vec![
                                json!({"type":"userMessage","id":"prompt","content":[{"type":"text","text":"Internal review prompt."}]}),
                                json!({"type":"agentMessage","id":"answer","text":if index==1{"First tide"}else{"Second tide"}}),
                            ],
                            _ => {
                                vec![json!({"type":"exitedReviewMode","id":"done","review":"done"})]
                            }
                        };
                    } else {
                        assert_eq!(params.items_view, Some(TurnItemsView::NotLoaded));
                    }
                    json!({"data":[{"id":name,"status":"completed","items":items,"itemsView":params.items_view}],
                    "nextCursor":next.map(|i|format!("next-{i}")),"backwardsCursor":format!("at-{index}")})
                }
                ClientRequest::ConfigRead { .. } => json!({"config":{}}),
                _ => panic!("unexpected export request"),
            };
            request.response.send(Ok(Ok(result))).unwrap();
        }
        assert_eq!(boundaries, 2);
        assert_eq!(full_pages, 4);
    });
    let markdown = crate::session_export_command::export_occurrence(
        &mut server,
        &thread,
        "tide",
        Some(ThreadSearchRole::Assistant).into(),
        SortDirection::Asc,
        NonZeroUsize::new(2).unwrap(),
    )
    .await?;
    assert_eq!(
        markdown,
        "# Codex conversation\n\n## Assistant\n\nSecond tide\n"
    );
    drop(server);
    worker.await?;
    Ok(())
}
