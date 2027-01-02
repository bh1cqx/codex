#[cfg(unix)]
#[path = "common/remote_exec.rs"]
mod remote_exec_support;

use std::path::Path;
use std::process::Output;
use std::process::Stdio;

use anyhow::Context;
use anyhow::Result;
use codex_protocol::shell_environment::CODEX_THREAD_ID_ENV_VAR;
use futures::SinkExt;
use futures::StreamExt;
use pretty_assertions::assert_eq;
use serde_json::Value;
use serde_json::json;
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio_tungstenite::accept_async;
use tokio_tungstenite::tungstenite::Message;

const THREAD_ID: &str = "123e4567-e89b-12d3-a456-426614174000";
const FILE_REFERENCE: &str = concat!(
    "Attached file \"/files/attachments/prompt-",
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "/report.docx\""
);

#[derive(Clone, Copy, PartialEq)]
enum ReadMode {
    Text,
    LegacyText,
    Json,
}

enum QueueResponse {
    Success,
    Linked {
        parent: Option<&'static str>,
    },
    Read {
        mode: ReadMode,
        wrong_id: bool,
    },
    List {
        changed: bool,
        json: bool,
    },
    Ids {
        json: bool,
        unsafe_id: bool,
    },
    Remove(Option<bool>),
    Edit(EditReply),
    SameIdDifferentInput,
    ResumeRejected {
        matched_build: bool,
    },
    MethodNotFound,
    #[cfg(unix)]
    UnknownMethodVariant,
}

#[derive(Clone, Copy, PartialEq)]
enum EditReply {
    Updated,
    Listed,
    ConcurrentEdit,
    Unguarded,
    FutureField,
    WrongReceipt,
}

#[cfg(unix)]
fn socket_test_home() -> Result<TempDir> {
    // macOS temporary paths can exceed the Unix socket path limit.
    #[cfg(target_os = "macos")]
    let home = tempfile::tempdir_in("/tmp")?;
    #[cfg(not(target_os = "macos"))]
    let home = TempDir::new()?;
    Ok(home)
}

async fn respond_to_queue_request<S>(
    stream: S,
    codex_home: &Path,
    response: QueueResponse,
) -> Result<Value>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let mut websocket = accept_async(stream).await?;
    let initialize = websocket
        .next()
        .await
        .context("missing initialize request")??;
    let initialize: Value = serde_json::from_str(initialize.to_text()?)?;
    assert_eq!(initialize["method"], "initialize");
    assert_eq!(
        initialize["params"]["capabilities"]["experimentalApi"],
        true
    );
    let commit = if matches!(
        response,
        QueueResponse::ResumeRejected {
            matched_build: true
        }
    ) {
        codex_build_info::initialize!();
        codex_build_info::BuildInfo::get().git_commit()
    } else if matches!(
        response,
        QueueResponse::Read { .. } | QueueResponse::List { .. }
    ) {
        Some("other-daemon-build".to_owned())
    } else {
        None
    };
    let initialized_response = json!({
        "id": initialize["id"],
        "result": {
            "userAgent": "codex_cli_rs/0.0.0-test",
            "codexHome": codex_home,
            "buildCommit": commit,
        },
    });
    websocket
        .send(Message::Text(initialized_response.to_string().into()))
        .await?;

    let initialized = websocket
        .next()
        .await
        .context("missing initialized notification")??;
    let initialized: Value = serde_json::from_str(initialized.to_text()?)?;
    assert_eq!(initialized["method"], "initialized");

    if let QueueResponse::Linked { parent } = response {
        let check = websocket
            .next()
            .await
            .context("missing linked-session check")??;
        let check: Value = serde_json::from_str(check.to_text()?)?;
        assert_eq!(check["method"], "thread/savedMembership");
        assert_eq!(check["params"]["threadId"], parent.unwrap_or(THREAD_ID));
        assert!(check["params"]["includeSideWorkspace"].is_null());
        assert!(check["params"]["includeLatestReply"].is_null());
        websocket
            .send(Message::text(
                json!({"id":check["id"],"result":{"visible":true}}).to_string(),
            ))
            .await?;
        if let Some(parent) = parent {
            let page = websocket
                .next()
                .await
                .context("missing child catalog lookup")??;
            let page: Value = serde_json::from_str(page.to_text()?)?;
            assert_eq!(page["method"], "thread/list");
            assert_eq!(page["params"]["currentAccountOnly"], true);
            assert_eq!(page["params"]["archived"], false);
            assert_eq!(page["params"]["includedThreadIds"], json!([THREAD_ID]));
            assert_eq!(page["params"]["attachedToThreadId"], parent);
            let row = json!({
                "id": THREAD_ID,
                "sessionId": THREAD_ID,
                "attachedToThreadId": parent,
                "threadSource": "tui_side_chat",
                "ephemeral": false,
                "cwd": "/notes",
                "source": "cli",
                "cliVersion": "test",
                "modelProvider": "example",
                "createdAt": 1,
                "updatedAt": 2,
                "preview": "",
                "status": {"type": "idle"},
                "turns": [],
            });
            let reply = json!({"id": page["id"], "result": {"data": [row], "nextCursor": null}});
            websocket.send(Message::text(reply.to_string())).await?;
        }
    }
    if matches!(
        response,
        QueueResponse::Read {
            mode: ReadMode::LegacyText,
            ..
        }
    ) {
        let probe = websocket
            .next()
            .await
            .context("missing queue text request")??;
        let probe: Value = serde_json::from_str(probe.to_text()?)?;
        assert_eq!(probe["method"], "thread/queue/readText");
        assert_eq!(probe["params"]["threadId"], THREAD_ID);
        assert_eq!(probe["params"]["queuedSubmissionId"], "selected");
        websocket.send(Message::text(json!({
            "id":probe["id"],"error":{"code":-32600,"message":"Invalid request: unknown variant `thread/queue/readText`"}
        }).to_string())).await?;
    }
    if let QueueResponse::Edit(kind) = response {
        let frame = websocket
            .next()
            .await
            .context("missing queue capability check")??;
        let probe: Value = serde_json::from_str(frame.to_text()?)?;
        assert_eq!(probe["method"], "thread/queue/listPreview");
        assert_eq!(probe["params"]["limit"], 1);
        let supported = if kind == EditReply::Listed {
            json!({"id":probe["id"],"error":{"code":-32601,"message":"Method not found"}})
        } else {
            json!({"id":probe["id"],"result":{"data":[],"nextCursor":null,"supportsExpectedInput":kind!=EditReply::Unguarded}})
        };
        websocket.send(Message::text(supported.to_string())).await?;
        if kind == EditReply::Unguarded {
            let next = websocket.next().await;
            assert!(!matches!(next, Some(Ok(Message::Text(_)))));
            return Ok(probe);
        }
    }
    let request = websocket.next().await.context("missing queue request")??;
    let request: Value = serde_json::from_str(request.to_text()?)?;
    let method = match response {
        QueueResponse::Read {
            mode: ReadMode::Text,
            ..
        } => "thread/queue/readText",
        QueueResponse::Read { .. } => "thread/queue/read",
        QueueResponse::List { json: false, .. } | QueueResponse::Ids { .. } => {
            "thread/queue/listText"
        }
        QueueResponse::List { .. } => "thread/queue/list",
        QueueResponse::Remove(_) => "thread/queue/delete",
        QueueResponse::Edit(EditReply::Listed) => "thread/queue/list",
        QueueResponse::Edit(_) => "thread/queue/read",
        _ => "thread/queue/add",
    };
    assert_eq!(request["method"], method);
    assert_eq!(request["params"]["threadId"], THREAD_ID);

    let result = match response {
        QueueResponse::Edit(kind) => {
            let mut input = json!([
                {"type":"text","text":"Keep this first part","text_elements":[]},
                {"type":"text","text":FILE_REFERENCE,"text_elements":[]},
                {"type":"text","text":"Old text","text_elements":[]},
                {"type":"image","url":"data:image/png;base64,aQ==","detail":null}
            ]);
            if kind == EditReply::FutureField {
                input[0]["futureField"] = true.into();
            }
            let row = json!({"id":"opaque/島","input":input});
            let page = if kind == EditReply::Listed {
                json!({"id":request["id"],"result":{"data":[row],"nextCursor":null,"supportsExpectedInput":true}})
            } else {
                assert_eq!(request["params"]["queuedSubmissionId"], "opaque/島");
                json!({"id":request["id"],"result":{"queuedSubmission":row}})
            };
            websocket.send(Message::text(page.to_string())).await?;
            if kind == EditReply::FutureField {
                let next = websocket.next().await;
                assert!(
                    !matches!(next, Some(Ok(Message::Text(_)))),
                    "Unsafe queue edit was sent"
                );
                return Ok(request);
            }
            let next = websocket.next().await.context("missing queue update")??;
            let update: Value = serde_json::from_str(next.to_text()?)?;
            assert_eq!(update["method"], "thread/queue/update");
            assert_eq!(update["params"]["threadId"], THREAD_ID);
            assert_eq!(update["params"]["queuedSubmissionId"], "opaque/島");
            assert_eq!(update["params"]["expectedInput"], input);
            assert!(update["params"]["responsesapiClientMetadata"].is_null());
            input[2]["text"] = "Corrected\nline".into();
            assert_eq!(update["params"]["input"], input);
            let result = match kind {
                EditReply::ConcurrentEdit => {
                    json!({"error":{"code":-32600,"message":"queued input changed"}})
                }
                EditReply::WrongReceipt => json!({"result":{"queuedSubmission":row}}),
                _ => json!({"result":{"queuedSubmission":{"id":"opaque/島","input":input}}}),
            };
            let mut result = result;
            result["id"] = update["id"].clone();
            result
        }
        QueueResponse::Remove(deleted) => {
            assert_eq!(
                request["params"],
                json!({"threadId":THREAD_ID,"queuedSubmissionId":"opaque/島"})
            );
            match deleted {
                Some(deleted) => json!({"id":request["id"], "result":{"deleted":deleted}}),
                None => {
                    json!({"id":request["id"], "error":{"code":-32601,"message":"Method not found"}})
                }
            }
        }
        QueueResponse::Ids { unsafe_id, .. } => {
            assert_eq!(request["params"]["idsOnly"], true);
            assert!(request["params"]["attachmentNames"].is_null());
            let last = if unsafe_id {
                "line\n\u{009b}\u{2028}"
            } else {
                "opaque/島"
            };
            json!({"id":request["id"],"result":{"nextCursor":null,"data":[
                {"id":"  first\titem  ","parts":[]},{"id":last,"parts":[]}
            ]}})
        }
        QueueResponse::Read { wrong_id, .. } => {
            assert_eq!(request["params"]["queuedSubmissionId"], "selected");
            let id = if wrong_id { "unrelated" } else { "selected" };
            let text = "  First\n\u{1b}[31mSecond\u{1b}[0m\n";
            let row = if method == "thread/queue/readText" {
                json!({"id":id,"parts":[text,"[Image]"]})
            } else {
                json!({"id":id,"clientUserMessageId":"retry-selection",
                    "input":[{"type":"text","text":text},{"type":"image","url":"data:image/png;base64,aQ=="}]})
            };
            json!({"id":request["id"],"result":{"queuedSubmission":row}})
        }
        QueueResponse::List { json: false, .. } => {
            assert_eq!(request["params"]["attachmentNames"], true);
            json!({"id":request["id"],"result":{"nextCursor":"next","data":[
                {"id":"first","parts":["Check\nnotes.","[Image]"]}
            ]}})
        }
        QueueResponse::List { json: true, .. } => json!({
            "id": request["id"], "result": {"nextCursor": "next", "data": [
                {"id":"first", "clientUserMessageId":"one", "responsesapiClientMetadata":{"key":"value"}, "input":[
                    {"type":"text","text":"Check\nnotes."},
                    {"type":"image","url":"data:image/png;base64,cGl4ZWw="}
                ]}
            ]}
        }),
        QueueResponse::Success
        | QueueResponse::Linked { .. }
        | QueueResponse::ResumeRejected { .. }
        | QueueResponse::SameIdDifferentInput => json!({
            "id": request["id"],
            "result": {
                "queuedSubmission": {
                    "id": "queued-submission-id",
                    "input": if matches!(response, QueueResponse::SameIdDifferentInput) {
                        json!([{"type":"text","text":"previous input"}])
                    } else {
                        request["params"]["input"].clone()
                    },
                    "clientUserMessageId": request["params"]["clientUserMessageId"],
                },
            },
        }),
        QueueResponse::MethodNotFound => json!({
            "id": request["id"],
            "error": { "code": -32601, "message": "Method not found" },
        }),
        #[cfg(unix)]
        QueueResponse::UnknownMethodVariant => json!({
            "id": request["id"],
            "error": {
                "code": -32600,
                "message": "Invalid request: unknown variant `thread/queue/add`, expected `thread/list`",
            },
        }),
    };
    websocket
        .send(Message::Text(result.to_string().into()))
        .await?;
    if let QueueResponse::List { changed, json } = response {
        let mut first_page = result["result"].clone();
        let mut second_page = json!({"nextCursor": null, "data": [
            {"id":"second", "clientUserMessageId":"two", "input":[
                {"type":"text","text":"\u{1b}[31mFollow up.\u{1b}[0m"}
            ]}
        ]});
        if !json {
            second_page = json!({"nextCursor":null,"data":[
                {"id":"second","parts":["Follow up.",FILE_REFERENCE,FILE_REFERENCE]}
            ]});
        }
        if changed {
            let field = if json { "clientUserMessageId" } else { "id" };
            first_page["data"][0][field] = "replacement".into();
        }
        for (cursor, page) in [
            (json!("next"), &second_page),
            (Value::Null, &first_page),
            (json!("next"), &second_page),
        ] {
            let next = websocket.next().await.context("missing queue page")??;
            let next: Value = serde_json::from_str(next.to_text()?)?;
            assert_eq!(next["method"], method);
            assert_eq!(next["params"]["threadId"], THREAD_ID);
            assert_eq!(next["params"]["limit"], codex_state::MAX_QUEUE_ITEMS);
            assert_eq!(next["params"]["cursor"], cursor);
            let reply = json!({"id": next["id"], "result": page});
            websocket
                .send(Message::Text(reply.to_string().into()))
                .await?;
            if !json && !cursor.is_null() {
                let full = websocket
                    .next()
                    .await
                    .context("missing typed queue page")??;
                let full: Value = serde_json::from_str(full.to_text()?)?;
                assert_eq!(full["method"], "thread/queue/list");
                assert_eq!(full["params"]["threadId"], THREAD_ID);
                assert_eq!(full["params"]["cursor"], cursor);
                websocket.send(Message::text(json!({"id":full["id"],"result":{"nextCursor":null,"data":[
                    {"id":"second","clientUserMessageId":"two","input":[{"type":"text","text":"Follow up."},
                        {"type":"text","text":FILE_REFERENCE},
                        {"type":"text","text":FILE_REFERENCE,"text_elements":[{"byteRange":{"start":0,"end":8}}]}]}
                ]}}).to_string())).await?;
            }
            if changed && cursor.is_null() {
                break;
            }
        }
    }
    if matches!(response, QueueResponse::ResumeRejected { .. }) {
        for (method, mut reply) in [
            (
                if commit.is_some() {
                    "thread/readMetadata"
                } else {
                    "thread/read"
                },
                json!({"result": {"thread": {"status": {"type": "notLoaded"}, "cwd": r"C:\workspace"}}}),
            ),
            (
                "thread/resume",
                json!({"error": {"code": -32603, "message": "thread already has an active writer"}}),
            ),
        ] {
            let rpc = websocket.next().await.context("missing resume request")??;
            let rpc: Value = serde_json::from_str(rpc.to_text()?)?;
            assert_eq!(rpc["method"], method);
            assert_eq!(rpc["params"]["threadId"], THREAD_ID);
            assert_eq!(
                std::fs::read_to_string(codex_home.join("queue-receipt"))?,
                format!("Queued message queued-submission-id for thread {THREAD_ID}.\n")
            );
            reply["id"] = rpc["id"].clone();
            websocket
                .send(Message::Text(reply.to_string().into()))
                .await?;
        }
    }
    Ok(request)
}

#[tokio::test]
async fn queue_submits_message_to_remote_app_server() -> Result<()> {
    let (output, request) = run_remote_queue_command(QueueResponse::Success, None).await?;

    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(request["params"]["threadId"], THREAD_ID);
    assert_eq!(request["params"]["input"][0]["text"], "do the thing");
    assert_eq!(
        String::from_utf8(output.stdout)?,
        format!("Queued message queued-submission-id for thread {THREAD_ID}.\n")
    );
    Ok(())
}

#[tokio::test]
async fn queue_uses_the_linked_conversation_before_the_session_shell_default() -> Result<()> {
    for parent in [None, Some("00000000-0000-4000-8000-000000000001")] {
        let (output, request) =
            run_remote_queue_command(QueueResponse::Linked { parent }, None).await?;
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(request["params"]["threadId"], THREAD_ID);
    }
    Ok(())
}

#[tokio::test]
async fn queue_lists_pending_inputs_in_order() -> Result<()> {
    let (output, _) = run_remote_queue_command(
        QueueResponse::List {
            changed: false,
            json: false,
        },
        None,
    )
    .await?;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        String::from_utf8(output.stdout)?,
        format!("first\tCheck notes. [Image]\nsecond\tFollow up. report.docx {FILE_REFERENCE}\n")
    );
    Ok(())
}

#[tokio::test]
async fn queue_lists_opaque_ids_in_order() -> Result<()> {
    for (json, unsafe_id) in [(false, false), (false, true), (true, true)] {
        let (out, _) =
            run_remote_queue_command(QueueResponse::Ids { json, unsafe_id }, None).await?;
        if json {
            assert!(out.status.success());
            let raw = String::from_utf8(out.stdout)?;
            assert!(!raw.contains(['\u{009b}', '\u{2028}']));
            assert_eq!(
                serde_json::from_str::<Vec<String>>(&raw)?,
                vec!["  first\titem  ", "line\n\u{009b}\u{2028}"]
            );
        } else if unsafe_id {
            assert!(!out.status.success());
            assert!(out.stdout.is_empty());
            assert!(String::from_utf8(out.stderr)?.contains("--ids --json"));
        } else {
            assert!(out.status.success());
            assert_eq!(
                String::from_utf8(out.stdout)?,
                "  first\titem  \nopaque/島\n"
            );
        }
    }
    Ok(())
}

#[tokio::test]
async fn queue_edits_only_the_selected_text_with_an_atomic_condition() -> Result<()> {
    for (kind, error) in [
        (EditReply::Updated, None),
        (EditReply::Listed, None),
        (EditReply::ConcurrentEdit, Some("queued input changed")),
        (
            EditReply::Unguarded,
            Some("does not support conditional queue edits"),
        ),
        (EditReply::FutureField, Some("cannot preserve all fields")),
        (
            EditReply::WrongReceipt,
            Some("did not confirm this queue edit"),
        ),
    ] {
        let (out, _) = run_remote_queue_command(QueueResponse::Edit(kind), None).await?;
        if let Some(error) = error {
            assert!(!out.status.success());
            assert!(out.stdout.is_empty());
            assert!(String::from_utf8(out.stderr)?.contains(error));
        } else {
            assert!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
            assert_eq!(String::from_utf8(out.stdout)?, "Updated queued message.\n");
        }
    }
    Ok(())
}

#[tokio::test]
async fn queue_removes_one_pending_id() -> Result<()> {
    for deleted in [Some(true), Some(false), None] {
        let (out, _) = run_remote_queue_command(QueueResponse::Remove(deleted), None).await?;
        assert_eq!(out.status.success(), deleted.is_some());
        match deleted {
            Some(true) => assert_eq!(String::from_utf8(out.stdout)?, "Removed queued message.\n"),
            Some(false) => assert_eq!(
                String::from_utf8(out.stdout)?,
                "No pending message matched that ID.\n"
            ),
            None => {
                assert!(out.stdout.is_empty());
                assert!(
                    String::from_utf8(out.stderr)?.contains("does not support thread/queue/delete")
                );
            }
        }
    }
    Ok(())
}

#[tokio::test]
async fn queue_reads_one_submission_without_flattening_its_text() -> Result<()> {
    for (mode, wrong_id) in [
        (ReadMode::Text, false),
        (ReadMode::LegacyText, false),
        (ReadMode::Json, false),
        (ReadMode::Text, true),
        (ReadMode::Json, true),
    ] {
        let (out, _) =
            run_remote_queue_command(QueueResponse::Read { mode, wrong_id }, None).await?;
        if wrong_id {
            assert!(!out.status.success());
            assert!(out.stdout.is_empty());
            assert!(String::from_utf8(out.stderr)?.contains("different queued submission"));
        } else if mode == ReadMode::Json {
            assert!(out.status.success());
            let row: Value = serde_json::from_slice(&out.stdout)?;
            assert_eq!(row["id"], "selected");
            assert_eq!(row["clientUserMessageId"], "retry-selection");
            assert_eq!(row["input"][1]["url"], "data:image/png;base64,aQ==");
            assert_eq!(
                row["input"][0]["text"],
                "  First\n\u{1b}[31mSecond\u{1b}[0m\n"
            );
        } else {
            assert!(out.status.success());
            assert_eq!(String::from_utf8(out.stdout)?, "  First\nSecond\n[Image]\n");
        }
    }
    Ok(())
}

#[tokio::test]
async fn queue_json_preserves_ids_and_typed_input_in_order() -> Result<()> {
    let (output, _) = run_remote_queue_command(
        QueueResponse::List {
            changed: false,
            json: true,
        },
        None,
    )
    .await?;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let rows: Value = serde_json::from_slice(&output.stdout)?;
    assert_eq!(
        rows,
        json!([
            {"id":"first", "clientUserMessageId":"one", "input":[
                {"type":"text","text":"Check\nnotes.","text_elements":[]},
                {"type":"image","url":"data:image/png;base64,cGl4ZWw=","detail":null}
            ]},
            {"id":"second", "clientUserMessageId":"two", "input":[
                {"type":"text","text":"\u{1b}[31mFollow up.\u{1b}[0m","text_elements":[]}
            ]}
        ])
    );
    Ok(())
}

#[tokio::test]
async fn queue_rejects_a_changed_multipage_listing_before_writing() -> Result<()> {
    for json in [false, true] {
        let (output, _) = run_remote_queue_command(
            QueueResponse::List {
                changed: true,
                json,
            },
            None,
        )
        .await?;
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        assert!(String::from_utf8(output.stderr)?.contains("The queue changed while listing"));
    }
    Ok(())
}

#[tokio::test]
async fn queue_stdin_uses_the_session_shell_target_and_preserves_utf8() -> Result<()> {
    let message = "  Inspect λ and 日本語.\r\n\nKeep this line.\n";
    let (output, request) = run_remote_queue_command(QueueResponse::Success, Some(message)).await?;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(request["params"]["threadId"], THREAD_ID);
    assert_eq!(request["params"]["input"][0]["text"], message);
    Ok(())
}

#[tokio::test]
async fn queue_prints_receipt_before_another_server_rejects_resume() -> Result<()> {
    for matched_build in [false, true] {
        let (output, _) =
            run_remote_queue_command(QueueResponse::ResumeRejected { matched_build }, None).await?;
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(
            String::from_utf8(output.stdout)?,
            format!("Queued message queued-submission-id for thread {THREAD_ID}.\n")
        );
        assert!(String::from_utf8(output.stderr)?.contains("thread already has an active writer"));
    }
    Ok(())
}

#[tokio::test]
async fn queue_detects_a_client_id_already_used_for_different_input() -> Result<()> {
    let (output, request) =
        run_remote_queue_command(QueueResponse::SameIdDifferentInput, None).await?;
    assert_eq!(request["params"]["clientUserMessageId"], "sample-retry");
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8(output.stderr)?.contains("already associated with different input"));
    Ok(())
}

#[tokio::test]
async fn queue_does_not_fallback_from_unsupported_explicit_remote() -> Result<()> {
    let (output, _) = run_remote_queue_command(QueueResponse::MethodNotFound, None).await?;

    assert!(!output.status.success());
    assert!(
        String::from_utf8(output.stderr)?
            .contains("remote app server does not support thread/queue/add")
    );
    Ok(())
}

#[test]
fn queue_requires_a_target_without_a_valid_session_uuid() -> Result<()> {
    let home = TempDir::new()?;
    let key = CODEX_THREAD_ID_ENV_VAR;
    for value in [None, Some("session name")] {
        let mut command = std::process::Command::new(codex_utils_cargo_bin::cargo_bin("codex")?);
        command.env("CODEX_HOME", home.path()).env_remove(key);
        if let Some(value) = value {
            command.env(key, value);
        }
        let output = command.args(["queue", "--list"]).output()?;
        assert_eq!(output.status.code(), Some(2));
        assert!(String::from_utf8(output.stderr)?.contains("--thread <THREAD>"));
    }
    Ok(())
}

#[test]
fn queue_rejects_empty_message() -> Result<()> {
    let output = std::process::Command::new(codex_utils_cargo_bin::cargo_bin("codex")?)
        .args(["queue", "--thread", THREAD_ID, "--message", ""])
        .output()?;
    assert!(!output.status.success());
    Ok(())
}

#[test]
fn queue_json_rejects_message_submission() -> Result<()> {
    let codex_home = TempDir::new()?;
    for options in [&["--message", "hello"][..], &["--message-stdin"][..]] {
        let output = std::process::Command::new(codex_utils_cargo_bin::cargo_bin("codex")?)
            .env("CODEX_HOME", codex_home.path())
            .args(["queue", "--thread", THREAD_ID, "--json"])
            .args(options)
            .stdin(Stdio::null())
            .output()?;
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
        assert!(String::from_utf8(output.stderr)?.contains("cannot be used with"));
    }
    Ok(())
}

#[test]
fn queue_rejects_unsupported_options() -> Result<()> {
    let codex_home = TempDir::new()?;
    for (args, expected) in [
        ("queue --image screenshot.png", "image attachments"),
        ("queue --model other-model", "`--model`"),
        ("--oss queue", "`--oss`"),
        ("queue --local-provider ollama", "`--local-provider`"),
        (
            "queue --dangerously-bypass-hook-trust",
            "`--dangerously-bypass-hook-trust`",
        ),
        (
            "-c model=other queue -c analytics.enabled=false",
            "`model` config override",
        ),
        ("queue -s read-only", "`--sandbox`"),
        ("--approve-for-me queue", "`--approve-for-me`"),
        ("prompt queue", "positional prompt; use `--message`"),
        ("-C . queue --remote unix://", "`--cd` with `--remote`"),
        ("--remote unix:// queue -C .", "`--cd` with `--remote`"),
    ] {
        let output = std::process::Command::new(codex_utils_cargo_bin::cargo_bin("codex")?)
            .env("CODEX_HOME", codex_home.path())
            .args(args.split_whitespace())
            .args(["--thread", THREAD_ID, "--message", "do the thing"])
            .output()?;
        assert!(!output.status.success());
        let stderr = String::from_utf8(output.stderr)?;
        assert!(
            stderr.contains("`codex queue`") && stderr.contains(expected),
            "{args:?}: {stderr}"
        );
    }
    Ok(())
}

async fn run_remote_queue_command(
    response: QueueResponse,
    stdin: Option<&str>,
) -> Result<(Output, Value)> {
    let codex_home = TempDir::new()?;
    std::fs::write(
        codex_home.path().join("config.toml"),
        "model_provider = \"server-only\"\n",
    )?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let endpoint = format!("ws://{}", listener.local_addr()?);
    let remote_first = matches!(response, QueueResponse::MethodNotFound);
    let resume = matches!(response, QueueResponse::ResumeRejected { .. });
    let explicit_id = matches!(response, QueueResponse::SameIdDifferentInput);
    let link = match response {
        QueueResponse::Linked {
            parent: Some(parent),
        } => Some(format!(
            "https://ccx.example/?thread={parent}&side={THREAD_ID}"
        )),
        QueueResponse::Linked { parent: None } => Some(format!(
            "https://ccx.example/?thread={THREAD_ID}&focusTurn=earlier"
        )),
        _ => None,
    };
    let read = matches!(response, QueueResponse::Read { .. });
    let remove = matches!(response, QueueResponse::Remove(_));
    let edit = matches!(response, QueueResponse::Edit(_));
    let ids = matches!(response, QueueResponse::Ids { .. });
    let list = read || ids || matches!(response, QueueResponse::List { .. });
    let json = matches!(
        response,
        QueueResponse::List { json: true, .. }
            | QueueResponse::Ids { json: true, .. }
            | QueueResponse::Read {
                mode: ReadMode::Json,
                ..
            }
    );
    let server_home = codex_home.path().to_path_buf();
    let receipt_path = codex_home.path().join("queue-receipt");
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await?;
        respond_to_queue_request(stream, server_home.as_path(), response).await
    });

    let remote_args = if remote_first {
        [
            "--remote",
            endpoint.as_str(),
            "--remote-auth-token-env",
            "CODEX_REMOTE_TOKEN",
            "queue",
        ]
    } else {
        [
            "queue",
            "--remote",
            endpoint.as_str(),
            "--remote-auth-token-env",
            "CODEX_REMOTE_TOKEN",
        ]
    };
    let mut command = tokio::process::Command::new(codex_utils_cargo_bin::cargo_bin("codex")?);
    command
        .env("CODEX_HOME", codex_home.path())
        .env("CODEX_REMOTE_TOKEN", "test-token")
        .args(remote_args)
        .args(resume.then_some("--resume"));
    if stdin.is_some() {
        command.env(CODEX_THREAD_ID_ENV_VAR, THREAD_ID);
    } else if let Some(link) = link {
        command.env(
            CODEX_THREAD_ID_ENV_VAR,
            "00000000-0000-4000-8000-000000000002",
        );
        command.args(["--from-link", &link]);
    } else {
        command.args(["--thread", THREAD_ID]);
    }
    if explicit_id {
        command.args(["--client-message-id", "sample-retry"]);
    }
    if edit {
        command.args([
            "--edit",
            "opaque/島",
            "--part",
            "2",
            "--message",
            "Corrected\nline",
        ]);
    } else if remove {
        command.args(["--remove", "opaque/島"]);
    } else if list {
        command
            .arg("--list")
            .args(json.then_some("--json"))
            .args(ids.then_some("--ids"));
        if read {
            command.args(["--id", "selected"]);
        }
    } else if let Some(text) = stdin {
        let file = codex_home.path().join("message.txt");
        std::fs::write(&file, text)?;
        command
            .arg("--message-stdin")
            .stdin(Stdio::from(std::fs::File::open(file)?));
    } else {
        command.args(["--message", "do the thing"]);
    }
    let output = if resume {
        command
            .stdout(std::fs::File::create(&receipt_path)?)
            .stderr(Stdio::piped());
        let mut output = command.spawn()?.wait_with_output().await?;
        output.stdout = std::fs::read(receipt_path)?;
        output
    } else {
        command.output().await?
    };
    let request = tokio::time::timeout(std::time::Duration::from_secs(5), server)
        .await
        .with_context(|| String::from_utf8_lossy(&output.stderr).into_owned())???;
    Ok((output, request))
}

#[cfg(unix)]
async fn wait_for_socket(socket_path: &Path) -> Result<()> {
    use std::time::Duration;
    use tokio::time::timeout;

    timeout(Duration::from_secs(30), async {
        while !socket_path.try_exists()? {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await?
}

#[cfg(unix)]
#[tokio::test]
async fn exec_keeps_saved_approval_settings_for_local_and_remote() -> Result<()> {
    use app_test_support::MockResponsesConfig;
    use app_test_support::TestAppServer;
    use app_test_support::create_escalated_command_execution_sse_response;
    use app_test_support::create_final_assistant_message_sse_response;
    use codex_app_server_protocol::ApprovalsReviewer::AutoReview;
    use codex_app_server_protocol::ApprovalsReviewer::User;
    use codex_app_server_protocol::AskForApproval::Never;
    use codex_app_server_protocol::AskForApproval::OnRequest;
    use codex_app_server_protocol::ThreadResumeParams;
    use codex_app_server_protocol::ThreadResumeResponse;
    use codex_app_server_protocol::ThreadStartParams;
    use codex_app_server_protocol::TurnStartParams;
    use codex_app_server_protocol::UserInput;
    use core_test_support::responses;
    use tokio::process::Command;

    let home = socket_test_home()?;
    let codex = codex_utils_cargo_bin::cargo_bin("codex")?;
    let model = responses::start_mock_server().await;
    let server_config = || {
        MockResponsesConfig::new(&model.uri())
            .with_root_config("features.plugins = false\nanalytics.enabled = false")
    };
    let human_review = r#"approvals_reviewer="user""#;
    server_config()
        .with_root_config(human_review)
        .with_approval_policy("never")
        .write(home.path())?;
    let config = core_test_support::load_default_config_for_test(&home).await;
    let mut model_info =
        codex_core::test_support::construct_model_info_offline("mock-model", &config);
    model_info.auto_review_model_override = Some("mock-model".into());
    app_test_support::write_models_cache_with_models(home.path(), vec![model_info]).await?;
    let server = || {
        TestAppServer::builder()
            .with_program(&codex)
            .with_codex_home(home.path())
            .with_plugin_startup_tasks()
            .without_managed_config()
            .with_args(&["app-server"])
    };
    let done = create_final_assistant_message_sse_response("done")?;
    let mut seed = server().build_initialized().await?;
    let mut seed_thread = async |reviewer| -> Result<String> {
        let id = seed
            .start_thread(ThreadStartParams {
                approval_policy: Some(OnRequest),
                approvals_reviewer: Some(reviewer),
                ..Default::default()
            })
            .await?
            .thread
            .id;
        let _mock = responses::mount_sse_once(&model, done.clone()).await;
        seed.start_turn_and_wait_for_completion(TurnStartParams {
            thread_id: id.clone(),
            input: vec![UserInput::Text {
                text: "seed saved settings".into(),
                text_elements: Vec::new(),
            }],
            ..Default::default()
        })
        .await?;
        Ok(id)
    };
    let human = seed_thread(User).await?;
    let auto = seed_thread(AutoReview).await?;
    drop(seed);

    let deny = create_final_assistant_message_sse_response(
        r#"{"risk_level":"high","user_authorization":"low","outcome":"deny","rationale":"Test reviewer denied this action."}"#,
    )?;
    let auto_review = r#"approvals_reviewer="auto_review""#;
    let never = r#"approval_policy="never""#;
    // Check warning counts on every turn. Only request escalation when checking the denial.
    let human_denial = (1, Some("approval request failed"));
    let auto_denial = (0, Some("test reviewer denied this action"));
    let never_denial = (0, Some("approval policy is never"));
    let human_warning = (1, None);
    let mut count = 0;
    let mut run = async |args: &[&str], expected| -> Result<(String, String)> {
        let (expected_warnings, denial): (usize, Option<&str>) = expected;
        count += 1;
        let call_id = format!("action_{count}");
        let mut bodies = Vec::new();
        if denial.is_some() {
            bodies.push(create_escalated_command_execution_sse_response(
                vec!["echo".into(), call_id.clone()],
                /*workdir*/ None,
                /*timeout_ms*/ Some(500),
                &call_id,
            )?);
            if expected == auto_denial {
                bodies.push(deny.clone());
            }
        }
        bodies.push(done.clone());
        let mock = responses::mount_sse_sequence(&model, bodies).await;
        let output = Command::new(&codex)
            .env("CODEX_HOME", home.path())
            .current_dir(home.path())
            .arg("exec")
            .args(args)
            .args(["--skip-git-repo-check", "--json", "test approval"])
            .output()
            .await?;
        let stderr = String::from_utf8(output.stderr)?;
        assert!(output.status.success(), "{args:?}: {stderr}");
        let header = "WARNING: This thread is configured to ask a human";
        let warnings = stderr.matches(header).count();
        assert_eq!(warnings, expected_warnings, "{args:?}: {stderr}");
        if let Some(expected) = denial {
            let denied = mock
                .function_call_output_text(&call_id)
                .context("missing denied tool output")?
                .to_lowercase();
            assert!(denied.contains(expected), "{args:?}: {denied}");
        }
        let events = std::str::from_utf8(&output.stdout)?
            .lines()
            .map(serde_json::from_str::<Value>)
            .collect::<serde_json::Result<Vec<_>>>()?;
        let id = serde_json::from_value(events[0]["thread_id"].clone())?;
        let warning = stderr
            .lines()
            .skip_while(|line| !line.starts_with(header))
            .take_while(|line| line.starts_with(header) || line.starts_with("- "))
            .collect::<Vec<_>>()
            .join("\n");
        Ok((id, warning))
    };
    let (_, warning) = run(&["resume", &human], human_denial).await?;
    insta::assert_snapshot!(warning, @r#"
    WARNING: This thread is configured to ask a human for approval. `codex exec` runs non-interactively and immediately rejects approval requests it receives.
    - To review requests yourself, run this turn from the TUI.
    - To change the thread's saved reviewer, pass `--approvals-reviewer auto-review` to `codex exec resume`.
    - To disable approval prompts for this and future turns, pass `--config 'approval_policy="never"'` to `codex exec resume`.
    "#);
    run(&["resume", &auto], auto_denial).await?;

    // An explicit change persists. Each resume inherits the field left unspecified.
    let on_request = r#"approval_policy="on-request""#;
    let (explicit_fresh, _) = run(&["-c", on_request], human_denial).await?;
    let (fresh, _) = run(&[], never_denial).await?;
    run(&["-c", on_request, "resume", &fresh], human_warning).await?;
    run(
        &["resume", &fresh, "--approvals-reviewer", "auto-review"],
        auto_denial,
    )
    .await?;
    std::fs::write(home.path().join("bot.config.toml"), never)?;
    run(&["--profile", "bot", "resume", &fresh], never_denial).await?;

    // Forks inherit each field independently. The source threads must stay unchanged.
    let (inherited_fork, _) = run(&["fork", &auto], auto_denial).await?;
    let (human_fork, _) = run(&["fork", &human], human_warning).await?;
    let (reviewer_fork, _) = run(&["-c", auto_review, "fork", &human], auto_denial).await?;
    let (never_fork, _) = run(&["-c", never, "fork", &auto], never_denial).await?;

    let socket = codex_app_server::app_server_control_socket_path(home.path())?;
    let endpoint = format!("unix://{}", socket.as_path().display());
    let remote = server().with_args(&["--listen", "unix://"]).build().await?;
    wait_for_socket(socket.as_path()).await?;
    let (remote_fresh, _) = run(&["--remote", &endpoint], never_denial).await?;
    let (_, warning) = run(&["--remote", &endpoint, "resume", &human], human_denial).await?;
    insta::assert_snapshot!(warning, @r#"
    WARNING: This thread is configured to ask a human for approval. `codex exec` runs non-interactively and immediately rejects approval requests it receives.
    - To review requests yourself, run this turn from the TUI.
    "#);
    run(&["--remote", &endpoint, "resume", &auto], auto_denial).await?;

    // Fresh threads use the configured policy and reviewer on the first turn.
    server_config()
        .with_root_config(human_review)
        .with_approval_policy("on-request")
        .write(home.path())?;
    let (local_human, _) = run(&[], human_denial).await?;
    let (remote_human, _) = run(&["--remote", &endpoint], human_denial).await?;
    server_config()
        .with_approval_policy("on-request")
        .with_root_config(auto_review)
        .write(home.path())?;
    let (remote_auto, _) = run(&["--remote", &endpoint], auto_denial).await?;
    drop(remote);

    let automatic = (OnRequest, AutoReview);
    let manual = (OnRequest, User);
    let default = (Never, User);
    let mut cold = server().build_initialized().await?;
    for (id, saved) in [
        (human, manual),
        (auto, automatic),
        (explicit_fresh, manual),
        (fresh, (Never, AutoReview)),
        (remote_fresh, default),
        (local_human, manual),
        (remote_human, manual),
        (remote_auto, automatic),
        (inherited_fork, automatic),
        (human_fork, manual),
        (reviewer_fork, automatic),
        (never_fork, (Never, AutoReview)),
    ] {
        let request = cold
            .send_thread_resume_request(ThreadResumeParams {
                thread_id: id,
                exclude_turns: true,
                ..Default::default()
            })
            .await?;
        let resumed: ThreadResumeResponse = cold.read_response(request).await?;
        assert_eq!((resumed.approval_policy, resumed.approvals_reviewer), saved);
    }
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn remote_session_commands_with_workload_identity_use_server_auth() -> Result<()> {
    use std::time::Duration;

    use codex_app_server_client::AppServerEvent;
    use codex_app_server_protocol::ClientRequest;
    use codex_app_server_protocol::RequestId;
    use codex_app_server_protocol::ServerNotification;
    use codex_app_server_protocol::ThreadListParams;
    use codex_app_server_protocol::ThreadListResponse;
    use codex_app_server_protocol::ThreadQueueListParams;
    use codex_app_server_protocol::ThreadQueueListResponse;
    use codex_app_server_protocol::ThreadReadParams;
    use codex_app_server_protocol::ThreadReadResponse;
    use codex_app_server_protocol::ThreadSetNameParams;
    use codex_app_server_protocol::ThreadSetNameResponse;
    use codex_app_server_protocol::ThreadStatus;
    use codex_app_server_protocol::TurnStatus;
    use codex_protocol::shell_environment::OPENAI_FEDERATION_RULE_ID_ENV_VAR;
    use codex_protocol::shell_environment::OPENAI_IDENTITY_TOKEN_FILE_ENV_VAR;
    use tokio::process::Command;
    use tokio::time::timeout;

    let codex_home = socket_test_home()?;
    let codex = codex_utils_cargo_bin::cargo_bin("codex")?;
    let (fixture, mut app, thread_id) = remote_exec_support::RemoteExecFixture::start(
        &codex,
        codex_home.path(),
        "queued message consumed",
        /*expected_requests*/ 4,
        |config| config.with_provider_config("env_key = \"CODEX_QUEUE_SERVER_API_KEY\""),
        &[
            ("OPENAI_API_KEY", None),
            ("CODEX_API_KEY", None),
            ("CODEX_ACCESS_TOKEN", None),
            (OPENAI_FEDERATION_RULE_ID_ENV_VAR, None),
            (OPENAI_IDENTITY_TOKEN_FILE_ENV_VAR, None),
            ("CODEX_QUEUE_SERVER_API_KEY", Some("server-only-test-key")),
        ],
    )
    .await?;
    let endpoint = &fixture.endpoint;
    let message = "synthetic WIF queue end-to-end message";
    let output = timeout(
        Duration::from_secs(30),
        Command::new(&codex)
            .env("CODEX_HOME", codex_home.path())
            .env(OPENAI_FEDERATION_RULE_ID_ENV_VAR, "rule-test")
            .env(
                OPENAI_IDENTITY_TOKEN_FILE_ENV_VAR,
                codex_home.path().join("missing-identity-token"),
            )
            .env_remove("CODEX_QUEUE_SERVER_API_KEY")
            .kill_on_drop(true)
            .args(["queue", "--resume", "--remote", "unix://"])
            .args(["--thread", &thread_id, "--message", message])
            .output(),
    )
    .await??;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let completed = timeout(Duration::from_secs(30), async {
        while let Some(event) = app.next_event().await {
            if let AppServerEvent::ServerNotification(notification) = event
                && let ServerNotification::TurnCompleted(completed) = *notification
            {
                return Ok::<_, anyhow::Error>(completed);
            }
        }
        anyhow::bail!("app server disconnected before the queued turn completed")
    })
    .await??;
    assert_eq!(completed.thread_id, thread_id);
    assert_eq!(completed.turn.status, TurnStatus::Completed);
    let queue: ThreadQueueListResponse = app
        .request_typed(ClientRequest::ThreadQueueList {
            request_id: RequestId::Integer(2),
            params: ThreadQueueListParams {
                thread_id: thread_id.clone(),
                watch_during_drain: false,
                cursor: None,
                limit: None,
            },
        })
        .await?;
    assert!(queue.data.is_empty());

    let requests = fixture.requests.received_requests().await;
    let request = requests
        .first()
        .context("queued message did not reach the model")?;
    assert!(
        request.body_json::<Value>()?["input"]
            .to_string()
            .contains(message)
    );
    assert_eq!(
        request.headers["authorization"].to_str()?,
        "Bearer server-only-test-key"
    );
    let metadata: Value = serde_json::from_str(request.headers["x-codex-turn-metadata"].to_str()?)?;
    assert_eq!(metadata["turn_trigger"], "queue");

    for args in [
        vec!["exec", "--remote", &endpoint, "--json", "new task"],
        vec![
            "exec",
            "resume",
            "--remote",
            &endpoint,
            &thread_id,
            "continue task",
        ],
    ] {
        let output = fixture
            .caller_command()
            .env_remove("CODEX_QUEUE_SERVER_API_KEY")
            .args(args)
            .output()
            .await?;
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let stdout = String::from_utf8(output.stdout)?;
        assert!(stdout.contains("queued message consumed"));
        if stdout.starts_with('{') {
            let events = stdout
                .lines()
                .map(serde_json::from_str::<Value>)
                .collect::<serde_json::Result<Vec<_>>>()?;
            assert_ne!(events[0]["thread_id"], thread_id);
            assert!(events.iter().any(|event| event["type"] == "turn.completed"));
        } else {
            let stderr = String::from_utf8(output.stderr)?;
            let header = stderr
                .lines()
                .find(|line| line.starts_with("thread id: "))
                .context("missing remote exec header")?
                .replace(&thread_id, "[thread-id]");
            insta::assert_snapshot!(header, @"thread id: [thread-id]");
        }
    }
    let shared: ThreadReadResponse = app
        .request_typed(ClientRequest::ThreadRead {
            request_id: RequestId::Integer(20),
            params: ThreadReadParams {
                thread_id: thread_id.clone(),
                include_turns: true,
            },
        })
        .await?;
    assert_eq!(shared.thread.turns.len(), 2);

    let name = "remote-session-lifecycle";
    let _: ThreadSetNameResponse = app
        .request_typed(ClientRequest::ThreadSetName {
            request_id: RequestId::Integer(3),
            params: ThreadSetNameParams {
                thread_id: thread_id.clone(),
                name: name.to_string(),
            },
        })
        .await?;
    // A separate caller home makes name resolution rely on the selected server.
    let caller_home = TempDir::new()?;
    std::fs::write(
        caller_home.path().join("config.toml"),
        "model_provider = \"server-only\"\n",
    )?;
    let remote_command = || {
        let mut command = Command::new(&codex);
        command
            .env("CODEX_HOME", caller_home.path())
            .current_dir(caller_home.path())
            .env(OPENAI_FEDERATION_RULE_ID_ENV_VAR, "rule-test")
            .env(
                OPENAI_IDENTITY_TOKEN_FILE_ENV_VAR,
                caller_home.path().join("missing-identity-token"),
            )
            .env_remove("CODEX_QUEUE_SERVER_API_KEY")
            .kill_on_drop(true)
            .args(["--remote", endpoint]);
        command
    };
    for (args, expected) in [
        (&["--ids", "--limit", "1"][..], completed.turn.id.as_str()),
        (&["--export", "1"][..], message),
    ] {
        let output = remote_command()
            .env(CODEX_THREAD_ID_ENV_VAR, &thread_id)
            .args(["turns", "--oldest-first"])
            .args(args)
            .output()
            .await?;
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(String::from_utf8(output.stdout)?.contains(expected));
    }
    let output = timeout(
        Duration::from_secs(30),
        remote_command().args(["delete", &thread_id]).output(),
    )
    .await??;
    assert!(!output.status.success());
    assert!(String::from_utf8(output.stderr)?.contains("cannot confirm session deletion"));

    let cold_message = "Continue after the thread was unloaded";
    let cases: &[(&[&str], Option<bool>)] = &[
        (&["archive", name], Some(true)),
        (&["unarchive", name], Some(false)),
        (&["delete", "--force", &thread_id], None),
    ];
    for &(args, expected_archived) in cases {
        let output = timeout(
            Duration::from_secs(30),
            remote_command().args(args).output(),
        )
        .await??;
        assert!(
            output.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        for archived in [false, true] {
            let threads: ThreadListResponse = app
                .request_typed(ClientRequest::ThreadList {
                    request_id: RequestId::Integer(4),
                    params: ThreadListParams {
                        updated_since: None,
                        updated_before: None,
                        created_since: None,
                        created_before: None,
                        git_branch: None,
                        include_attached_threads: false,
                        current_account_only: false,
                        included_thread_ids: None,
                        excluded_thread_ids: None,
                        attached_to_thread_id: None,
                        cursor: None,
                        limit: None,
                        sort_key: None,
                        sort_direction: None,
                        model_providers: None,
                        source_kinds: None,
                        originators: None,
                        archived: Some(archived),
                        section_id: None,
                        project_id: None,
                        cwd: None,
                        use_state_db_only: false,
                        search_term: None,
                        parent_thread_id: None,
                        ancestor_thread_id: None,
                    },
                })
                .await?;
            let thread = threads.data.iter().find(|thread| thread.id == thread_id);
            assert_eq!(
                thread.is_some(),
                expected_archived == Some(archived),
                "{args:?}: archived={archived}"
            );
            if expected_archived == Some(false)
                && let Some(thread) = thread
            {
                assert_eq!(thread.status, ThreadStatus::NotLoaded);
            }
        }
        let Some(archived) = expected_archived else {
            continue;
        };
        // Archived threads are reachable by ID; active threads can also be targeted by name.
        let (target, text) = if archived {
            (thread_id.as_str(), "still archived")
        } else {
            (name, cold_message)
        };
        let output = remote_command()
            .args(["queue", "--resume", "--thread", target, "--message", text])
            .output()
            .await?;
        if archived {
            assert!(!output.status.success());
            assert!(
                String::from_utf8(output.stderr)?
                    .contains(&format!("session {thread_id} is archived"))
            );
        } else {
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            timeout(
                Duration::from_secs(30),
                fixture.requests.wait_until_satisfied(),
            )
            .await?;
            let requests = fixture.requests.received_requests().await;
            assert!(
                requests[3].body_json::<Value>()?["input"]
                    .to_string()
                    .contains(cold_message)
            );
            // The mock receives the request before the resumed turn finishes. Deletion
            // requires an idle thread, and archiving removed our original subscription.
            timeout(Duration::from_secs(30), async {
                loop {
                    let read: ThreadReadResponse = app
                        .request_typed(ClientRequest::ThreadRead {
                            request_id: RequestId::Integer(5),
                            params: ThreadReadParams {
                                thread_id: thread_id.clone(),
                                include_turns: true,
                            },
                        })
                        .await?;
                    if let Some(last) = read.thread.turns.last()
                        && last.id != completed.turn.id
                        && last.status == TurnStatus::Completed
                        && matches!(
                            read.thread.status,
                            ThreadStatus::Idle | ThreadStatus::NotLoaded
                        )
                    {
                        return anyhow::Ok(());
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            })
            .await
            .context("resumed queued turn did not finish before deletion")??;
        }
    }
    Ok(())
}

#[test]
fn remote_exec_rejects_conflicting_endpoints() -> Result<()> {
    for command in [vec!["exec"], vec!["exec", "resume"]] {
        let output = std::process::Command::new(codex_utils_cargo_bin::cargo_bin("codex")?)
            .env_remove("CODEX_TEST_REMOTE_TOKEN")
            .args([
                "--remote",
                "wss://a.example:443",
                "--remote-auth-token-env",
                "CODEX_TEST_REMOTE_TOKEN",
            ])
            .args(command)
            .args(["--remote", "wss://b.example:443"])
            .output()?;
        assert!(!output.status.success());
        assert!(String::from_utf8(output.stderr)?.contains("conflicting remote server endpoints"));
    }
    Ok(())
}

#[test]
fn tui_session_commands_reject_conflicting_remotes_before_token_lookup() -> Result<()> {
    const MISSING_TOKEN: &str = "CODEX_TEST_MISSING_TUI_REMOTE_TOKEN";
    for command in ["resume", "fork"] {
        let output = std::process::Command::new(codex_utils_cargo_bin::cargo_bin("codex")?)
            .env_remove(MISSING_TOKEN)
            .args([
                "--remote",
                "wss://a.example:443",
                "--remote-auth-token-env",
                MISSING_TOKEN,
                command,
                "--remote",
                "wss://b.example:443",
                THREAD_ID,
            ])
            .output()?;
        let stderr = String::from_utf8(output.stderr)?;
        assert!(!output.status.success());
        assert!(
            stderr.contains(&format!(
                "`codex {command}` received conflicting remote server endpoints"
            )),
            "{command}: {stderr}"
        );
        assert!(!stderr.contains(MISSING_TOKEN), "{command}: {stderr}");
    }
    Ok(())
}

#[test]
fn remote_session_commands_validate_config() -> Result<()> {
    let cases: &[(&[&str], &str, &str)] = &[
        (
            &["--strict-config"],
            "config.toml",
            "unknown_queue_option = true\n",
        ),
        (&[], "config.toml", "profile = \"team\"\n"),
        (&[], "config.toml", "approval_policy = \"untrusted\"\n"),
        (
            &["--strict-config"],
            "config.toml",
            "[tui.presets.work]\ninput = 'hello'\n",
        ),
        (&["--profile", "queue"], "queue.config.toml", "model = 42\n"),
        (
            &[],
            "config.toml",
            "experimental_thread_store_endpoint = \"https://example.com\"\n",
        ),
    ];
    let commands: &[&[&str]] = &[
        &["queue", "--thread", THREAD_ID, "--message", "do the thing"],
        &["archive", THREAD_ID],
        &["unarchive", THREAD_ID],
        &["delete", "--force", THREAD_ID],
    ];
    for &command in commands {
        for &(args, config_file, config) in cases {
            let codex_home = TempDir::new()?;
            std::fs::write(codex_home.path().join(config_file), config)?;
            let output = std::process::Command::new(codex_utils_cargo_bin::cargo_bin("codex")?)
                .env("CODEX_HOME", codex_home.path())
                .current_dir(codex_home.path())
                .args(args)
                .args(["--remote", "ws://127.0.0.1:1"])
                .args(command)
                .output()?;
            let stderr = String::from_utf8(output.stderr)?;
            assert!(!output.status.success());
            assert!(
                stderr.contains("failed to load config.toml"),
                "{command:?}, {config:?}: {stderr}"
            );
        }
    }
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn queue_rejects_local_daemon_that_does_not_support_queueing() -> Result<()> {
    let codex_home = socket_test_home()?;
    std::fs::write(
        codex_home.path().join("config.toml"),
        "model_provider = \"daemon-only\"\n",
    )?;
    let socket_path = codex_app_server::app_server_control_socket_path(codex_home.path())?;
    std::fs::create_dir_all(
        socket_path
            .as_path()
            .parent()
            .context("missing socket parent")?,
    )?;
    let listener = tokio::net::UnixListener::bind(socket_path.as_path())?;
    let server_home = codex_home.path().to_path_buf();
    let server = tokio::spawn(async move {
        let (probe, _) = listener.accept().await?;
        drop(probe);
        let (stream, _) = listener.accept().await?;
        respond_to_queue_request(
            stream,
            server_home.as_path(),
            QueueResponse::UnknownMethodVariant,
        )
        .await
    });

    let output = tokio::process::Command::new(codex_utils_cargo_bin::cargo_bin("codex")?)
        .env("CODEX_HOME", codex_home.path())
        .env("CODEX_EXEC_SERVER_NOISE_ENVIRONMENT_ID", "unused")
        .arg("--cd")
        .arg(codex_home.path().join("executor-only"))
        .args(["queue", "--thread", THREAD_ID, "--message", "do the thing"])
        .output()
        .await?;
    tokio::time::timeout(std::time::Duration::from_secs(5), server)
        .await
        .with_context(|| String::from_utf8_lossy(&output.stderr).into_owned())???;

    assert!(!output.status.success());
    assert!(
        String::from_utf8(output.stderr)?
            .contains("local app-server daemon does not support thread/queue/add")
    );
    assert!(!codex_home.path().join("queue_1.sqlite").exists());
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn queue_rejects_overrides_that_bypass_local_daemon() -> Result<()> {
    assert_queue_rejects_daemon_bypass(&["-c", "analytics.enabled=false"]).await
}

#[cfg(unix)]
#[tokio::test]
async fn queue_rejects_fallback_when_daemon_refuses_handshake() -> Result<()> {
    assert_queue_rejects_daemon_bypass(&[]).await
}

#[cfg(unix)]
async fn assert_queue_rejects_daemon_bypass(overrides: &[&str]) -> Result<()> {
    let codex_home = socket_test_home()?;
    let sqlite = codex_state::SqliteConfig::new_for_testing(codex_home.path().try_into()?);
    let socket_path = codex_app_server::app_server_control_socket_path(codex_home.path())?;
    std::fs::create_dir_all(
        socket_path
            .as_path()
            .parent()
            .context("missing socket parent")?,
    )?;
    let listener = tokio::net::UnixListener::bind(socket_path.as_path())?;
    // Stay reachable for probes, but close any connection before initialization.
    let server = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            drop(stream);
        }
    });

    // Inherited workload identity or executor selection would skip the handshake.
    let mut command = tokio::process::Command::new(codex_utils_cargo_bin::cargo_bin("codex")?);
    for key in codex_protocol::shell_environment::NON_INHERITABLE_ENV_VARS {
        command.env_remove(key);
    }
    let output = command
        .env("CODEX_HOME", codex_home.path())
        .env("CODEX_SQLITE_HOME", codex_home.path())
        .env_remove("CODEX_EXEC_SERVER_URL")
        .args(["queue", "-C", "."])
        .args(overrides)
        .args(["--thread", THREAD_ID, "--message", "do the thing"])
        .output()
        .await?;
    server.abort();
    assert!(!output.status.success());
    assert!(
        String::from_utf8(output.stderr)?
            .contains("embedded app server while a local app-server daemon is running")
    );
    assert!(!sqlite.state_db_path().exists());
    Ok(())
}
