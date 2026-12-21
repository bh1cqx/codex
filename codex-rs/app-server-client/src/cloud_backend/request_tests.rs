#![cfg(test)]

use super::*;
use pretty_assertions::assert_eq;

#[tokio::test]
async fn cloud_turn_headers_omit_recorded_errors_only_on_request() -> Result<()> {
    use wiremock::Mock;
    use wiremock::MockServer;
    use wiremock::ResponseTemplate;
    use wiremock::matchers::body_bytes;
    use wiremock::matchers::path;

    let server = MockServer::start().await;
    // The first two turns have recorded durations. The last has only a completion time.
    let mut rows = Vec::new();
    for turn in [
        b"\x10\x0a\x1a\x0f\x0a\x05debug\x1a\x06failed\x22\x01u\x38\x02\x40\x03".as_slice(),
        b"\x10\x0b\x1a\x06\x1a\x04stop\x22\x01v\x38\x03\x40\x02",
        b"\x08\x09\x1a\x05\x1a\x03old\x22\x01w\x40\x03",
    ] {
        rows.extend([0x0a, u8::try_from(turn.len())?]);
        rows.extend(turn);
    }
    let mut page = vec![0x0a, u8::try_from(rows.len())?];
    page.extend(rows);
    page.extend(b"\x12\x01n\x1a\x01b");
    let mut frame = vec![0];
    frame.extend(u32::try_from(page.len())?.to_be_bytes());
    frame.extend(page);
    Mock::given(path(
        "/oaiproto.codex_app_server_backend.ThreadService/ListTurns",
    ))
    .and(body_bytes(
        b"\x00\x00\x00\x00\x0a\x0a\x01t\x12\x01c\x18\x03\x20\x01".as_slice(),
    ))
    .respond_with(
        ResponseTemplate::new(200)
            .insert_header("grpc-status", "0")
            .set_body_raw(frame, "application/grpc"),
    )
    .expect(11)
    .mount(&server)
    .await;
    let native = cloud::Client::new(
        &codex_http_client::HttpClientFactory::new(
            codex_http_client::OutboundProxyPolicy::ReqwestDefault,
        ),
        &server.uri(),
        cloud::Credentials::new("test", "account")?,
    )?;
    let mut params = serde_json::from_value::<protocol::ThreadTurnsListParams>(json!({
        "threadId":"t", "cursor":"c", "limit":3, "sortDirection":"asc", "itemsView":"notLoaded",
    }))?;
    let original = list_turns(&native, params.clone()).await?;
    assert_eq!(original["data"].as_array().unwrap().len(), 3);
    assert_eq!(original["data"][0]["id"], "u");
    assert_eq!(original["data"][0]["status"], "failed");
    assert_eq!(original["data"][0]["error"]["message"], "failed");
    assert_eq!(original["data"][0]["error"]["additionalDetails"], "debug");
    assert_eq!(original["data"][1]["error"]["message"], "stop");
    assert_eq!(original["data"][2]["error"]["message"], "old");
    assert_eq!(original["nextCursor"], "n");
    assert_eq!(original["backwardsCursor"], "b");

    params.started_at_range = Some(protocol::ThreadTurnStartRange {
        since: Some(2),
        before: Some(3),
    });
    assert_eq!(list_turns(&native, params.clone()).await?, original);

    for (filter, omit_errors, keep) in [
        (Value::Null, true, [false, false, false]),
        (json!({"statuses":["failed"]}), false, [true, false, true]),
        (
            json!({"startedSince":2, "startedBefore":3}),
            false,
            [true, false, false],
        ),
        (json!({"minDurationMs":10}), false, [true, true, false]),
        (json!({"minDurationMs":11}), false, [false, true, false]),
        (json!({"minDurationMs":12}), false, [false, false, false]),
        (json!({"maxDurationMs":10}), false, [true, false, false]),
        (
            json!({"minDurationMs":11, "maxDurationMs":11}),
            false,
            [false, true, false],
        ),
        (
            json!({"statuses":["failed"], "minDurationMs":10}),
            true,
            [false, false, false],
        ),
    ] {
        params.error_filter = serde_json::from_value(filter)?;
        params.omit_errors = omit_errors;
        let mut expected = original.clone();
        for (turn, keep) in expected["data"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .zip(keep)
        {
            if !keep {
                turn["error"] = Value::Null;
            }
        }
        assert_eq!(list_turns(&native, params.clone()).await?, expected);
    }
    params.items_view = Some(protocol::TurnItemsView::Full);
    assert!(list_turns(&native, params).await.is_err());
    Ok(())
}

#[test]
fn ordinary_multi_backend_resume_queries_cloud_interactive_threads_on_every_page() {
    // The mixed picker has no shared cwd/provider filter. It sends conventional
    // interactive source names, even when the connection belongs to Cloud.
    for (cursor, state_db_only, archived) in [(None, true, false), (Some("page-2"), false, true)] {
        let params = serde_json::from_value(json!({
            "currentAccountOnly": true,
            "cursor": cursor,
            "limit": 25,
            "sortKey": "updated_at",
            "modelProviders": [],
            "sourceKinds": ["cli", "vscode"],
            "archived": archived,
            "useStateDbOnly": state_db_only,
        }))
        .unwrap();
        let query = thread_list_query(params).unwrap();
        assert_eq!(query.cursor.as_deref(), cursor);
        assert_eq!(query.limit, Some(25));
        assert_eq!(query.archived, archived);
        assert!(matches!(query.sort_key, cloud::ThreadSortKey::UpdatedAt));
        assert!(matches!(
            query.sort_direction,
            cloud::ThreadSortDirection::Desc
        ));
        assert!(query.originators.is_empty());
    }
}

#[test]
fn unsupported_filters_do_not_return_unrelated_cloud_rows() {
    for filter in [
        json!({"sourceKinds": ["exec"]}),
        json!({"createdSince": 0}),
        json!({"createdBefore": 1}),
        json!({"attachedToThreadId": "other"}),
        json!({"modelProviders": ["other"]}),
        json!({"sectionId": "other"}),
        json!({"sortKey": "section_position"}),
        json!({"sortKey": "section_position", "sectionId": "s", "includedThreadIds": []}),
    ] {
        let params = serde_json::from_value(filter).unwrap();
        assert!(thread_list_query(params).is_err());
    }
}

#[test]
fn named_cloud_sections_default_to_ascending_position() {
    let params =
        serde_json::from_value(json!({"sortKey": "section_position", "sectionId": "pins"}))
            .unwrap();
    let query = thread_list_query(params).unwrap();
    assert!(matches!(query.sort_key, cloud::ThreadSortKey::SectionPosition(id) if id == "pins"));
    assert!(matches!(
        query.sort_direction,
        cloud::ThreadSortDirection::Asc
    ));
}

fn message() -> protocol::TurnStartParams {
    let text = |text: &str| protocol::UserInput::Text {
        text: text.to_owned(),
        text_elements: Vec::new(),
    };
    protocol::TurnStartParams {
        thread_id: "thread-a".into(),
        client_user_message_id: Some("submission-a".into()),
        turn_trigger: Some("safety_recourse_follow_up".into()),
        input: vec![text("one"), text("two")],
        ..Default::default()
    }
}

#[test]
fn user_input_uses_stable_id_and_the_existing_cloud_configuration() {
    let request = cloud_message(message()).unwrap();
    assert_eq!(request.thread_id, "thread-a");
    assert_eq!(request.client_user_message_id, "submission-a");
    assert_eq!(
        request.input,
        vec![cloud::UserMessageInput::Text {
            text: "one\ntwo".into(),
            text_elements: Vec::new(),
        }]
    );
    assert_eq!(
        request.turn_trigger.as_deref(),
        Some("safety_recourse_follow_up")
    );
    assert!(matches!(request.mode, cloud::SubmissionMode::StartIfIdle));
    assert!(!request.shared_access);
    assert_eq!(request.service_tier, None);

    for (tier, expected) in [("ultrafast", Some("ultrafast")), ("default", None)] {
        let request = cloud_message(protocol::TurnStartParams {
            turn_trigger: Some("user".into()),
            service_tier: Some(Some(tier.into())),
            ..message()
        })
        .unwrap();
        assert_eq!(request.service_tier, Some(expected.map(str::to_owned)));
    }

    for tier in ["default", "priority"] {
        assert!(
            cloud_message(protocol::TurnStartParams {
                service_tier_for_turn: Some(tier.into()),
                ..message()
            })
            .is_err()
        );
    }
    assert!(
        cloud_message(protocol::TurnStartParams {
            client_user_message_id: None,
            ..message()
        })
        .is_err()
    );
}

#[test]
fn cloud_exec_can_override_only_effort_on_turn_start() {
    let mut params = message();
    params.turn_trigger = Some("exec".into());
    assert_eq!(cloud_message(params.clone()).unwrap().effort, None);
    params.effort = Some(codex_protocol::openai_models::ReasoningEffort::High);
    let request = cloud_message(params.clone()).unwrap();
    assert_eq!(request.turn_trigger.as_deref(), Some("exec"));
    assert_eq!(request.effort.as_deref(), Some("high"));
    params.model = Some("another-model".into());
    assert!(cloud_message(params).is_err());
}

#[test]
fn image_submission_keeps_attachment_markers_and_input_order() {
    let label = "[Image #1]";
    let request = cloud_message(protocol::TurnStartParams {
        input: vec![
            protocol::UserInput::Image {
                image: protocol::ImageReference::File {
                    file_id: "file-synthetic".into(),
                },
                detail: Some(ImageDetail::High),
            },
            protocol::UserInput::Text {
                text: format!("{label} describe"),
                text_elements: vec![protocol::TextElement::new(
                    protocol::ByteRange {
                        start: 0,
                        end: label.len(),
                    },
                    Some(label.into()),
                )],
            },
        ],
        ..message()
    })
    .unwrap();

    assert_eq!(
        request.input,
        vec![
            cloud::UserMessageInput::Image {
                image: cloud::ImageReference::FileId("file-synthetic".into()),
                detail: Some(cloud::ImageDetail::High),
            },
            cloud::UserMessageInput::Text {
                text: format!("{label} describe"),
                text_elements: vec![cloud::UserMessageTextElement {
                    start: 0,
                    end: label.len(),
                    placeholder: Some(label.into()),
                }],
            },
        ]
    );
}

#[test]
fn duplicate_and_queued_admissions_never_invent_a_running_turn() {
    for outcome in [
        cloud::AdmissionOutcome::Duplicate { turn_id: None },
        cloud::AdmissionOutcome::Duplicate {
            turn_id: Some("completed-or-running".into()),
        },
        cloud::AdmissionOutcome::Queued {
            submission_id: "queued".into(),
        },
    ] {
        assert!(
            admitted_turn(outcome)
                .unwrap_err()
                .to_string()
                .contains("already accepted")
        );
    }
}

#[test]
fn admission_receipts_preserve_server_turns_and_duplicate_identity() -> Result<()> {
    let turn = |id: &str, status| cloud::TurnSummary {
        id: id.into(),
        status,
        error: None,
        started_at: None,
        completed_at: None,
        duration_ms: None,
    };
    for (outcome, expected) in [
        (
            cloud::AdmissionOutcome::Started(turn("u", cloud::TurnStatus::InProgress)),
            ("started", "u", protocol::TurnStatus::InProgress),
        ),
        (
            cloud::AdmissionOutcome::Steered(turn("v", cloud::TurnStatus::Completed)),
            ("steered", "v", protocol::TurnStatus::Completed),
        ),
    ] {
        let (kind, turn) = match admitted_message(outcome)? {
            CloudUserMessageReceipt::Started(turn) => ("started", turn),
            CloudUserMessageReceipt::Steered(turn) => ("steered", turn),
            CloudUserMessageReceipt::Duplicate { .. } => panic!("expected a turn"),
        };
        assert_eq!((kind, turn.id.as_str(), turn.status), expected);
    }
    for turn_id in [None, Some("original".into())] {
        let CloudUserMessageReceipt::Duplicate { turn_id: actual } =
            admitted_message(cloud::AdmissionOutcome::Duplicate {
                turn_id: turn_id.clone(),
            })?
        else {
            panic!("a duplicate must not become a running turn");
        };
        assert_eq!(actual, turn_id);
    }
    Ok(())
}

#[test]
fn only_bound_builtin_mentions_select_files_once() {
    let uri = "skill://system/system_one/review";
    let link = format!("[$review]({uri})");
    let input = protocol::UserInput::Text {
        text: format!("{link} [$review](skill://system/system_two/review)"),
        text_elements: vec![protocol::TextElement::new(
            protocol::ByteRange {
                start: 0,
                end: link.len(),
            },
            Some("$review".into()),
        )],
    };
    assert_eq!(
        selected_builtin_skills(&[input.clone(), input]),
        vec![uri.to_owned()]
    );
}
