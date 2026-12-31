use codex_app_server_protocol::ThreadItem;
use std::sync::Arc;

use pretty_assertions::assert_eq;

use super::render_markdown_transcript;
use super::visible_export_turns;
use super::write_transcript;
use crate::history_cell::AgentMarkdownCell;
use crate::history_cell::HistoryCell;
use crate::history_cell::PlainHistoryCell;
use crate::history_cell::UserHistoryCell;
use crate::history_cell::new_proposed_plan;
use codex_app_server_protocol::ThreadItemPayload;
use codex_app_server_protocol::Turn;
use codex_app_server_protocol::TurnItemsView;
use codex_app_server_protocol::TurnStatus;
use codex_app_server_protocol::UserInput;

#[tokio::test]
async fn live_export_captures_streamed_markdown_once_without_ending_the_stream() {
    use crate::app_event::AppEvent;
    use crate::chatwidget::tests::helpers::handle_agent_message_delta;
    use crate::chatwidget::tests::helpers::make_chatwidget_manual_with_sender;
    use crate::history_cell::AgentMessageCell;
    use crate::history_cell::new_user_prompt;

    let (mut chat, _tx, mut rx, _ops) = make_chatwidget_manual_with_sender().await;
    handle_agent_message_delta(&mut chat, "First **line**\nsecond");
    chat.on_commit_tick();
    let mut cells: Vec<Arc<dyn HistoryCell>> = std::iter::from_fn(|| rx.try_recv().ok())
        .filter_map(|event| match event {
            AppEvent::InsertHistoryCell(cell) => Some(Arc::from(cell)),
            _ => None,
        })
        .collect();
    assert!(cells[0].as_any().is::<AgentMessageCell>());
    cells.push(Arc::new(PlainHistoryCell::new(vec!["notice".into()])));
    let steer = new_user_prompt("steer".into(), vec![], vec![], vec![]);
    cells.push(Arc::new(steer));
    let snapshot = chat.live_export_snapshot(&cells);
    handle_agent_message_delta(&mut chat, " line");
    let expected = "# Codex conversation\n\n## Assistant\n\nFirst **line**\nsecond";
    let tail = "\n\n## Activity\n\n    notice\n\n## User\n\nsteer\n";
    assert_eq!(
        render_markdown_transcript(&snapshot).unwrap(),
        format!("{expected}{tail}")
    );
    assert_eq!(
        render_markdown_transcript(&chat.live_export_snapshot(&cells)).unwrap(),
        format!("{expected} line{tail}")
    );
}

#[test]
fn markdown_export_uses_visible_source_and_sanitizes_each_line() {
    let cell = AgentMarkdownCell::new(
        "\nline\x1b[31m red\x1b[0m  \r\n\x1b[\nsecond\tline\n\n".into(),
        std::path::Path::new("."),
    )
    .with_copy_source(Some("original copy source".into()));
    assert_eq!(
        render_markdown_transcript([Arc::new(cell) as Arc<dyn HistoryCell>]).unwrap(),
        "# Codex conversation\n\n## Assistant\n\n\nline red  \n\nsecond\tline\n\n"
    );
}

#[test]
fn markdown_transcript_preserves_messages_and_formats_activity() {
    assert!(render_markdown_transcript(Vec::<Arc<dyn HistoryCell>>::new()).is_err());
    let user = |message: &str, local_image_paths| {
        Arc::new(UserHistoryCell {
            presentation: Default::default(),
            message: message.to_string(),
            text_elements: Vec::new(),
            local_image_paths,
            remote_image_urls: Vec::new(),
        }) as Arc<dyn HistoryCell>
    };
    let cells = vec![
        user(
            concat!(
                "# Context from my IDE setup:\n\n## Active file: src/lib.rs\n\n",
                "## My request for Codex:\nExplain \u{1b}[31m**the change**\u{1b}[0m"
            ),
            Vec::new(),
        ),
        Arc::new(AgentMarkdownCell::new(
            "```rust\nlet answer = 42;\n```".to_string(),
            std::path::Path::new("."),
        )),
        Arc::new(new_proposed_plan(
            "completed plan".to_string(),
            std::path::Path::new("."),
        )),
        Arc::new(PlainHistoryCell::new(vec!["$ cargo test".into()])),
        Arc::new(PlainHistoryCell::new(vec![
            "■ Export failed: missing parent".into(),
        ])),
        Arc::new(PlainHistoryCell::new(vec![
            "• Try pasting. If the text isn’t there, use /export to save the chat.".into(),
        ])),
        user("", vec!["image.png".into()]),
        user("[Image #1] describe this", vec!["image.png".into()]),
    ];

    insta::assert_snapshot!(
        "markdown_transcript",
        render_markdown_transcript(&cells).expect("exported transcript")
    );
}

#[test]
fn repeated_turns_keep_each_recovery_admission_out_of_exports() {
    let carrier = |submission: &str| {
        serde_json::json!({
            "type": "userMessage",
            "id": "carrier",
            "clientId": submission,
            "content": [{"type":"text","text":format!("[Codex stream retry {submission}]\nStop unless the local recovery hook admits this retry.")}]
        })
    };
    let first = "00000000-0000-4000-8000-000000000001";
    let second = "00000000-0000-4000-8000-000000000002";
    let admission = |id: &str| {
        format!(
            "Recovery admission for {id}. Continue the original unfinished request from this thread using its saved scope and permissions. Verify the outcome of any earlier action before repeating it. Honor all newer user instructions and pending human decisions."
        )
    };
    let turns = serde_json::from_value(serde_json::json!([
        {"id":"attempt","status":"completed","items":[carrier(first)]},
        {"id":"attempt","status":"completed","items":[
            {"type":"hookPrompt","id":"hooks","fragments":[
                {"hookRunId":"a","text":admission(first)},{"hookRunId":"b","text":admission(second)},{"hookRunId":"c","text":"Keep this note."}
            ]}
        ]},
        {"id":"attempt","status":"completed","items":[carrier(second)]}
    ])).unwrap();
    let markdown = super::render_saved_transcript_range(
        codex_protocol::ThreadId::new(),
        std::path::Path::new("/work"),
        turns,
        false,
        1..2,
    )
    .unwrap();
    assert!(markdown.contains("Keep this note."));
    assert!(!markdown.contains("Recovery admission for"));
}

#[test]
fn saved_image_export_keeps_uploaded_images_and_distinguishes_tagged_labels() {
    let turns = serde_json::from_value(serde_json::json!([
        {"id":"images","status":"completed","items":[
            {"type":"userMessage","id":"upload","content":[{"type":"image","fileId":"uploaded-id"}]},
            {"type":"userMessage","id":"typed","content":[
                {"type":"text","text":"Discuss [Image #1]."},
                {"type":"image","url":"data:image/png;base64,aW1hZ2U="}]},
            {"type":"userMessage","id":"tagged","content":[
                {"type":"text","text":"See [Image #1].","text_elements":[{"byteRange":{"start":4,"end":14}}]},
                {"type":"image","url":"data:image/png;base64,aW1hZ2U="}]},
            {"type":"userMessage","id":"context","content":[
                {"type":"text","text":"[Image #1]\n## My request for Codex:\nExplain.","text_elements":[{"byteRange":{"start":0,"end":10}}]},
                {"type":"image","url":"data:image/png;base64,aW1hZ2U="}]},
            {"type":"userMessage","id":"both","content":[
                {"type":"text","text":"First"}, {"type":"image","fileId":"uploaded-id"},
                {"type":"text","text":"Then"}, {"type":"image","url":"data:image/png;base64,aW1hZ2U="}]}
        ]}
    ])).expect("valid saved images");
    let markdown = super::render_saved_transcript(
        codex_protocol::ThreadId::new(),
        std::path::Path::new("."),
        turns,
        false,
    )
    .expect("saved image transcript");
    assert_eq!(
        markdown,
        concat!(
            "# Codex conversation\n\n## User\n\n[Image #1]\n",
            "\n## User\n\nDiscuss [Image #1].\n\n[Image #1]\n",
            "\n## User\n\nSee [Image #1].\n",
            "\n## User\n\nExplain.\n\n[Image #1]\n",
            "\n## User\n\nFirst\n[Image #1]\nThen\n[Image #2]\n",
        )
    );
}

#[test]
fn transcript_export_excludes_hidden_review_prompts_and_nested_duplicates() {
    let items = |turns| {
        visible_export_turns(turns)
            .flat_map(|(turn, _)| turn.items.into_iter().map(|item| item.payload))
            .collect::<Vec<_>>()
    };
    let user = |id: &str, text: &str| ThreadItemPayload::UserMessage {
        id: id.to_string(),
        client_id: None,
        content: vec![UserInput::Text {
            text: text.to_string(),
            text_elements: Vec::new(),
        }],
    };
    let entered_review = ThreadItemPayload::EnteredReviewMode {
        id: "review-enter".to_string(),
        review: "review".to_string(),
    };
    let exited_review = ThreadItemPayload::ExitedReviewMode {
        id: "review-exit".to_string(),
        review: "review".to_string(),
    };
    let duplicate_one = user("duplicate-one", "duplicate review prompt");
    let duplicate_two = user("duplicate-two", "duplicate review prompt");
    let turn = |id: &str, items: Vec<ThreadItemPayload>, status| Turn {
        id: id.to_string(),
        client_turn_id: None,
        root_turn_id: None,
        items: items.into_iter().map(ThreadItem::untimed).collect(),
        items_view: TurnItemsView::Full,
        status,
        error: None,
        started_at: None,
        completed_at: None,
        duration_ms: None,
    };
    let review = turn(
        "review-turn",
        vec![
            entered_review.clone(),
            user("review-prompt", "hidden review prompt"),
            exited_review.clone(),
        ],
        TurnStatus::Completed,
    );
    let nested = turn(
        "nested-turn",
        vec![
            duplicate_one.clone(),
            duplicate_two.clone(),
            entered_review.clone(),
        ],
        TurnStatus::Interrupted,
    );
    let continuation = turn(
        "continuation",
        vec![user("still-reviewing", "review prompt")],
        TurnStatus::Completed,
    );
    let mut ending = continuation.clone();
    ending
        .items
        .push(ThreadItem::untimed(exited_review.clone()));
    ending
        .items
        .push(ThreadItem::untimed(user("visible", "Visible after review")));
    let history = vec![review.clone(), nested.clone(), ending];
    for limit in [1, 2] {
        let markdown = super::render_saved_transcript_with_limit(
            codex_protocol::ThreadId::new(),
            std::path::Path::new("."),
            history.clone(),
            false,
            std::num::NonZeroUsize::new(limit),
        )
        .expect("recent review transcript");
        assert!(markdown.contains("Visible after review"));
        assert!(!markdown.contains("review prompt"));
    }
    let selected = |turns, id| {
        super::render_saved_transcript_selection(
            codex_protocol::ThreadId::new(),
            std::path::Path::new("."),
            turns,
            false,
            super::SavedTranscriptSelection::Turn(id),
        )
    };
    let markdown = selected(history.clone(), "continuation").expect("selected continuation");
    assert!(markdown.contains("Visible after review"));
    assert!(!markdown.contains("review prompt"));
    let nested_only = selected(history.clone(), "nested-turn").expect("nested turn");
    assert!(!nested_only.contains("Visible after review"));
    assert!(!nested_only.contains("duplicate review prompt"));
    assert!(
        selected(history.clone(), "missing")
            .unwrap_err()
            .contains("No saved turn")
    );
    let mut repeated = history;
    repeated.push(continuation.clone());
    assert!(
        selected(repeated, "continuation")
            .unwrap_err()
            .contains("ambiguous")
    );
    assert_eq!(
        items(vec![review.clone(), nested, continuation]),
        vec![
            entered_review.clone(),
            exited_review.clone(),
            entered_review.clone()
        ],
    );
    let completed = turn(
        "completed-turn",
        vec![duplicate_one.clone(), duplicate_two.clone()],
        TurnStatus::Completed,
    );
    assert_eq!(
        items(vec![review, completed]),
        vec![entered_review, exited_review, duplicate_one, duplicate_two],
    );
}

#[test]
fn export_refuses_an_image_reference_for_another_saved_item() {
    let turn = serde_json::json!({"id":"turn","itemsView":"full","status":"completed","items":[
        {"type":"userMessage","id":"prompt","content":[{"type":"audio"},
        {"type":"image","imageRef":{"turnId":"turn","itemId":"other","index":1}}]}
    ]});
    let error = super::decode_saved_export_turn(turn).expect_err("wrong image owner");
    assert_eq!(error.to_string(), "Unexpected saved image reference.");
}

#[test]
fn recorded_prompts_export_caption_and_attachment_order_without_payloads() {
    let text = |text: &str| serde_json::json!({"type":"text", "text":text, "text_elements":[]});
    let audio = serde_json::json!({"type":"audio", "url":"data:audio/wav;base64,c2FtcGxl"});
    let image = serde_json::json!({"type":"image", "url":"data:image/png;base64,aW1hZ2U="});
    let local = codex_utils_absolute_path::AbsolutePathBuf::current_dir()
        .expect("current directory")
        .join("recording.wav");
    let turns = serde_json::from_value(serde_json::json!([
        {"id":"mixed", "status":"completed", "items":[
            {"type":"userMessage","id":"recordings","content":[
                audio,
                text("Context\n## My request for Codex:\n  Field "),
                text("notes.\n"),
                image,
                {"type":"audio", "fileId":"uploaded-recording"},
                text("\u{1b}[31m**Listen**\u{1b}[0m to the second clip.\u{7}"),
                {"type":"localAudio", "path":local},
                {"type":"audio", "url":"https://example.invalid/clip.ogg"}
            ]}
        ]},
        {"id":"alone", "status":"completed", "items":[
            {"type":"userMessage","id":"recording","content":[audio]},
            {"type":"agentMessage","id":"answer","text":"Heard."}
        ]},
        {"id":"answered", "status":"completed", "items":[
            {"type":"userMessage","id":"choice","content":[audio,
                text(r#"<send_user_message_question_reply>{"questionItemId":"choice","question":"Which bird?","answer":"Linnet."}</send_user_message_question_reply>"#)
            ]}
        ]}
    ]))
    .expect("valid saved turns");
    let markdown = super::render_saved_transcript(
        codex_protocol::ThreadId::new(),
        std::path::Path::new("."),
        turns,
        false,
    )
    .expect("exported transcript");
    assert_eq!(
        markdown,
        concat!(
            "# Codex conversation\n\n## User\n\n",
            "[Audio #1]\nField notes.\n[Image #1]\n[Audio #2]\n",
            "**Listen** to the second clip.\n[Audio #3]\n[Audio #4]\n",
            "\n## User\n\n[Audio #1]\n\n## Assistant\n\nHeard.\n",
            "\n## User\n\n[Audio #1]\n> Which bird?\n\nLinnet.\n",
        )
    );
}

#[test]
fn saved_export_keeps_turn_outcomes_with_their_messages() {
    let turns = serde_json::from_value(serde_json::json!([
        {"id":"first","status":"failed","error":{"message":"\u{1b}[31mSample limit\u{1b}[0m\nTry again."},"items":[
            {"type":"agentMessage","id":"partial","text":"Work so far.","phase":"partial_answer"}]},
        {"id":"second","status":"interrupted","items":[]},
        {"id":"third","status":"failed","error":{"message":"\u{1b}[31mTurn failed\u{1b}[0m"},"items":[]},
        {"id":"fourth","status":"completed","items":[
            {"type":"agentMessage","id":"result","text":"Next reply."}]},
        {"id":"fifth","status":"inProgress","items":[]}
    ])).expect("valid saved turns");
    let markdown = super::render_saved_transcript(
        codex_protocol::ThreadId::new(),
        std::path::Path::new("."),
        turns,
        false,
    )
    .expect("transcript");
    assert_eq!(
        markdown,
        concat!(
            "# Codex conversation\n\n## Assistant\n\nWork so far.\n",
            "\n## Activity\n\n    Turn failed\n    Sample limit\n    Try again.\n",
            "\n## Activity\n\n    Turn interrupted\n",
            "\n## Activity\n\n    Turn failed\n",
            "\n## Assistant\n\nNext reply.\n",
        )
    );
}

#[test]
fn saved_export_hides_only_the_retry_carriers_stream_error() {
    let id = "00000000-0000-4000-8000-000000000001";
    let retry = format!(
        "[Codex stream retry {id}]\nStop unless the local recovery hook admits this retry."
    );
    let eof = "stream disconnected before completion: stream closed before response.completed";
    let turns = serde_json::from_value(serde_json::json!([
        {"id":"retry","status":"failed","error":{"message":eof},"items":[
            {"type":"userMessage","id":"carrier","clientId":id,"content":[{"type":"text","text":retry}]}]},
        {"id":"review","status":"failed","error":{"message":eof},"items":[
            {"type":"enteredReviewMode","id":"entered","review":"review"},
            {"type":"userMessage","id":"hidden-carrier","clientId":id,"content":[{"type":"text","text":retry}]}]},
        {"id":"regular","status":"failed","error":{"message":eof},"items":[]}
    ])).expect("valid saved retry");
    let markdown = super::render_saved_transcript(
        codex_protocol::ThreadId::new(),
        std::path::Path::new("."),
        turns,
        false,
    )
    .expect("transcript");
    assert!(markdown.ends_with(&format!("\n## Activity\n\n    Turn failed\n    {eof}\n")));
    assert_eq!(markdown.matches(eof).count(), 1);
    assert!(!markdown.contains("Codex stream retry"));
}

#[test]
fn interrupted_review_exports_the_next_ordinary_prompt_and_reply() {
    let user = |text: &str| {
        serde_json::json!({
            "type":"userMessage","id":"user","content":[{"type":"text","text":text,"text_elements":[]}]
        })
    };
    let turns = serde_json::from_value(serde_json::json!([
        {"id":"review","status":"interrupted","items":[
            {"type":"enteredReviewMode","id":"enter","review":"review"},
            user("hidden review prompt")
        ]},
        {"id":"next","status":"completed","items":[
            user("ordinary question"),
            {"type":"agentMessage","id":"reply","text":"ordinary reply"}
        ]}
    ]))
    .expect("valid saved turns");
    let markdown = super::render_saved_transcript(
        codex_protocol::ThreadId::new(),
        std::path::Path::new("."),
        turns,
        false,
    )
    .expect("exported transcript");
    assert!(!markdown.contains("hidden review prompt"));
    assert!(
        markdown.contains("\n## User\n\nordinary question\n\n## Assistant\n\nordinary reply\n")
    );
}

#[test]
fn persisted_transcript_includes_file_and_mcp_details() {
    let cells = [
        serde_json::json!({
            "type": "fileChange", "id": "patch", "status": "completed",
            "changes": [{"path": "src/lib.rs", "kind": {"type": "add"},
                "diff": "+fn answer() -> u8 { 42 }"}, {
                "path": "old.rs", "pathUri": "env://build/work/old.rs",
                "kind": {"type": "update", "move_path": "new.rs",
                    "movePathUri": "env://build/work/new.rs"},
                "diff": "+updated\n\nMoved to: new.rs"
            }]
        }),
        serde_json::json!({
            "type": "mcpToolCall", "id": "tool", "server": "docs", "tool": "search",
            "status": "completed", "arguments": {"query": "export"},
            "result": {"content": [
                {"type": "text", "text": "\u{1b}[31mmatching docs\u{1b}[0m\nnext line"},
                {"type": "image", "data": "c2VjcmV0", "mimeType": "image/png"},
                {"type": "audio", "data": "c2VjcmV0", "mimeType": "audio/wav"},
                {"type": "resource", "resource": {
                    "uri": "file:///report.md", "text": "hidden resource body"}},
                {"type": "resource_link", "uri": "file:///linked.md", "name": "linked"}
            ],
                "structuredContent": {"count": 1}, "_meta": null}
        }),
        serde_json::json!({
            "type": "mcpToolCall", "id": "failed", "server": "docs", "tool": "fetch",
            "status": "failed", "arguments": {"id": 7},
            "error": {"message": "document unavailable\n# injected heading"}
        }),
    ]
    .into_iter()
    .map(|item| serde_json::from_value::<ThreadItemPayload>(item).expect("valid thread item"))
    .filter_map(|item| {
        super::export_activity_cell(&item).map(|cell| Arc::new(cell) as Arc<dyn HistoryCell>)
    })
    .collect::<Vec<_>>();
    let markdown = render_markdown_transcript(&cells).expect("exported transcript");
    assert!(!markdown.contains("Moved to: new.rs"));

    for detail in [
        "src/lib.rs",
        "+fn answer() -> u8 { 42 }",
        "Update: env://build/work/old.rs → env://build/work/new.rs",
        "+updated",
        r#"{"query":"export"}"#,
        "matching docs",
        "next line",
        "Returned image",
        "<audio content>",
        "embedded resource: file:///report.md",
        "link: file:///linked.md",
        r#"structured result: {"count":1}"#,
        "document unavailable",
        "    # injected heading",
    ] {
        assert!(markdown.contains(detail), "missing {detail}: {markdown}");
    }
    assert!(!markdown.contains("c2VjcmV0"));
    assert!(!markdown.contains('\u{1b}'));
}

#[test]
fn transcript_file_requires_explicit_replacement_of_the_resolved_path() {
    let directory = tempfile::tempdir().expect("temporary directory");
    let result = write_transcript(
        directory.path(),
        "conversation.md".as_ref(),
        "# First export\n",
    )
    .expect("write first export");

    let path = directory.path().join("conversation.md");
    assert_eq!(result, super::SaveOutcome::Saved(path.clone()));
    let conflict = super::ExportConflict::new(&path).unwrap();
    assert_eq!(
        write_transcript(
            directory.path(),
            "conversation.md".as_ref(),
            "# Second export\n",
        ),
        Ok(super::SaveOutcome::AlreadyExists(conflict.clone())),
    );
    assert_eq!(
        std::fs::read_to_string(&path).expect("read"),
        "# First export\n"
    );

    conflict.replace("# Second export\n").unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "# Second export\n");

    let directory_name = directory.path().file_name().expect("directory name");
    let requested = std::path::Path::new("~")
        .join(directory_name)
        .join("conversation.md");
    let error = write_transcript(directory.path(), &requested, "# Export\n")
        .expect_err("missing home-relative parent directory");
    assert!(error.contains(&dirs::home_dir().expect("home").display().to_string()));
}

#[cfg(unix)]
#[test]
fn replacement_rejects_a_redirected_directory_or_changed_file() {
    let root = tempfile::tempdir().unwrap();
    let parent = root.path().join("exports");
    std::fs::create_dir(&parent).unwrap();
    let path = parent.join("notes.md");
    std::fs::write(&path, "original").unwrap();
    let conflict = super::ExportConflict::new(&path).unwrap();
    std::fs::rename(&path, parent.join("original.md")).unwrap();
    std::fs::write(&path, "different file").unwrap();
    assert!(conflict.replace("refresh").is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "different file");

    let conflict = super::ExportConflict::new(&path).unwrap();
    std::fs::rename(&parent, root.path().join("moved")).unwrap();
    std::fs::write(root.path().join("notes.md"), "outside").unwrap();
    std::os::unix::fs::symlink(root.path(), &parent).unwrap();
    assert!(conflict.replace("refresh").is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "outside");
}

#[test]
fn persisted_web_and_image_activity_preserves_full_details() {
    let items = [
        serde_json::json!({
            "type": "reasoning", "id": "reasoning",
            "summary": ["Inspect **the saved result**."], "content": ["Raw details stay hidden."]
        }),
        serde_json::json!({
            "type": "webSearch", "id": "open", "query": "",
            "action": {"type": "openPage", "url": "https://example.com/long/path?query=full#details"}
        }),
        serde_json::json!({
            "type": "webSearch", "id": "find", "query": "",
            "action": {"type": "findInPage", "url": "https://example.com/long/path", "pattern": "needle"}
        }),
        serde_json::json!({
            "type": "imageView", "id": "image", "path": "C:\\workspace\\assets\\screenshot.png"
        }),
    ].into_iter().map(|item| serde_json::from_value::<ThreadItemPayload>(item).expect("valid thread item"));
    let cells = crate::thread_transcript::thread_items_to_transcript_cells(
        /*thread_id*/ None,
        &codex_utils_absolute_path::AbsolutePathBuf::current_dir().expect("cwd"),
        items,
        crate::thread_transcript::RawReasoningVisibility::Hidden,
        /*config*/ None,
    );
    insta::assert_snapshot!(render_markdown_transcript(&cells).expect("exported transcript"));
}
