//! Older pages must preserve newer events and identify repeated hidden prompts precisely.

use super::page_view::hidden_transcript_indices;
use super::*;
use crate::app::test_support::make_test_app;
use crate::history_cell::ComputerActivityCell;
use crate::history_cell::FinalMessageSeparator;
use crate::history_cell::ForkedThreadHistoryCell;
use crate::history_cell::UserHistoryCell;
use codex_app_server_protocol::ThreadItem;
use codex_app_server_protocol::TurnItemsView;
use codex_app_server_protocol::UserInput;
use pretty_assertions::assert_eq;

fn turn(id: &str, status: TurnStatus, item_ids: &[&str]) -> Turn {
    Turn {
        id: id.to_string(),
        client_turn_id: None,
        root_turn_id: None,
        items: item_ids
            .iter()
            .map(|id| ThreadItemPayload::UserMessage {
                id: id.to_string(),
                client_id: None,
                content: Vec::new(),
            })
            .map(ThreadItem::untimed)
            .collect(),
        items_view: TurnItemsView::Full,
        status,
        error: None,
        started_at: None,
        completed_at: None,
        duration_ms: None,
    }
}

#[test]
fn overlapping_history_keeps_live_turn_state_and_newer_items() {
    let mut current = vec![turn("shared", TurnStatus::InProgress, &["overlap", "live"])];
    let older = vec![
        turn("old", TurnStatus::Completed, &["first"]),
        turn("shared", TurnStatus::Completed, &["before", "overlap"]),
    ];
    merge_older_turns(&mut current, older);
    assert_eq!(
        current,
        vec![
            turn("old", TurnStatus::Completed, &["first"]),
            turn(
                "shared",
                TurnStatus::InProgress,
                &["before", "overlap", "live"]
            ),
        ],
    );
}

fn user_cell(message: &str) -> Arc<dyn HistoryCell> {
    Arc::new(UserHistoryCell {
        presentation: Default::default(),
        message: message.to_string(),
        text_elements: Vec::new(),
        local_image_paths: Vec::new(),
        remote_image_urls: Vec::new(),
    })
}

#[tokio::test]
async fn owned_paged_yank_only_copies_for_the_focused_thread() -> Result<()> {
    use crate::clipboard_copy::worker::PasteSource;
    use crate::history_cell::PlainHistoryCell;
    use crossterm::event::KeyCode;
    use ratatui::buffer::Buffer;
    use ratatui::layout::Rect;

    let mut app = make_test_app().await;
    let mut server = Box::pin(crate::start_embedded_app_server_for_picker(&app.config)).await?;
    let mut tui = crate::tui::test_support::make_test_tui()?;
    let current = ThreadId::new();
    app.bind_thread_view(Some(current));
    let other = app.thread_view_key(ThreadId::new());
    let widget = ChatWidget::new_with_app_event(app.chatwidget_init_for_forked_or_resumed_thread(
        &mut tui,
        app.config.clone(),
        /*initial_user_message*/ None,
    ));
    app.insert_attached_widget(other, widget, app.task_root);
    for (id, expected) in [(other.thread_id, ""), (current, "old\nnew")] {
        let (target, overlay) = app.history_page_target(id).unwrap();
        target.transcript_cells = vec![Arc::new(PlainHistoryCell::new(vec!["new".into()]))];
        let area = Rect::new(
            /*x*/ 0, /*y*/ 0, /*width*/ 60, /*height*/ 8,
        );
        let cells = &target.transcript_cells;
        let view = &mut target.transcript_view;
        view.history = TranscriptHistoryState::Partial;
        view.render(area, &mut Buffer::empty(area), cells);
        assert!(view.begin_select_mode(cells));
        for key in ['y', 'g'] {
            view.handle_key(KeyCode::Char(key).into(), cells);
        }
        assert_eq!(view.history, TranscriptHistoryState::LoadingBeginning);
        let (inserted, _) = target.insert_older_page(
            overlay,
            vec![Arc::new(PlainHistoryCell::new(vec!["old".into()]))],
            Vec::new(),
            /*split_insertion*/ None,
            &[],
            /*has_older*/ false,
        );
        app.finish_owned_history_page(&mut tui, &mut server, id, inserted);
        assert_eq!(tui.clipboard.copied_text(PasteSource::Clipboard), expected);
    }
    server.shutdown().await?;
    Ok(())
}

#[tokio::test]
async fn answers_only_paging_preserves_interleaved_turn_items() {
    let mut app = make_test_app().await;
    let thread_view = app.thread_views.current_mut();
    thread_view.transcript_cells = vec![
        user_cell("recent prompt"),
        Arc::new(crate::history_cell::PlainHistoryCell::new(
            (0..40)
                .map(|index| format!("tool output {index}").into())
                .collect(),
        )),
    ];
    thread_view.transcript_view.history = TranscriptHistoryState::Partial;
    let area = ratatui::layout::Rect::new(0, 0, 80, 8);
    thread_view.transcript_view.render(
        area,
        &mut ratatui::buffer::Buffer::empty(area),
        &thread_view.transcript_cells,
    );
    assert!(!thread_view.transcript_needs_history());
    thread_view.transcript_view.handle_key(
        crossterm::event::KeyEvent::new(
            crossterm::event::KeyCode::Char('a'),
            crossterm::event::KeyModifiers::ALT,
        ),
        &thread_view.transcript_cells,
    );
    assert!(thread_view.transcript_view.is_answers_only());
    assert!(thread_view.transcript_needs_history());

    let items = (0..69)
        .map(|index| ThreadItemPayload::UserMessage {
            id: format!("item-{index}"),
            client_id: None,
            content: vec![UserInput::Text {
                text: format!("prompt-{index}"),
                text_elements: Vec::new(),
            }],
        })
        .collect::<Vec<_>>();
    let mut parent = turn("parent", TurnStatus::Completed, &[]);
    parent.items = items
        .iter()
        .enumerate()
        .filter(|(index, _)| *index != 65)
        .map(|(_, item)| ThreadItem::untimed(item.clone()))
        .collect();
    let mut follow_up = turn("follow-up", TurnStatus::Completed, &[]);
    follow_up.root_turn_id = Some(parent.id.clone());
    follow_up.items = vec![ThreadItem::untimed(items[65].clone())];
    let cwd = app.config.cwd.clone();
    let (cells, _) = app.project_older_history_cells(
        items
            .into_iter()
            .enumerate()
            .map(|(index, item)| {
                let turn = if index == 65 { &follow_up } else { &parent };
                (turn.id.clone(), item)
            })
            .collect(),
        &[parent, follow_up],
        &HashSet::new(),
        ThreadId::new(),
        &cwd,
        RawReasoningVisibility::Hidden,
        /*relocate_split_images*/ false,
        /*preloaded*/ false,
    );
    let prompts = cells
        .iter()
        .filter_map(|cell| cell.as_any().downcast_ref::<UserHistoryCell>())
        .map(|cell| cell.message.clone())
        .collect::<Vec<_>>();
    assert_eq!(
        prompts,
        (0..69)
            .map(|index| format!("prompt-{index}"))
            .collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn fork_lineage_stays_before_repeated_older_history_pages() {
    let mut app = make_test_app().await;
    app.transcript_cells = vec![
        Arc::new(ForkedThreadHistoryCell(
            crate::history_cell::PlainHistoryCell::new(vec!["Thread forked from parent".into()]),
        )),
        Arc::new(crate::history_cell::PlainHistoryCell::new(vec![
            "recent history".into(),
        ])),
    ];

    app.prepend_older_transcript_cells(vec![Arc::new(crate::history_cell::PlainHistoryCell::new(
        vec!["older history".into()],
    ))]);
    app.prepend_older_transcript_cells(vec![Arc::new(crate::history_cell::PlainHistoryCell::new(
        vec!["oldest history".into()],
    ))]);

    let rendered = app
        .transcript_cells
        .iter()
        .flat_map(|cell| cell.display_lines(/*width*/ 80))
        .map(|line| {
            line.spans
                .into_iter()
                .map(|span| span.content.into_owned())
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join("\n");
    insta::assert_snapshot!(rendered, @r###"
    Thread forked from parent
    oldest history
    older history
    recent history
    "###);
}

#[test]
fn repeated_prompt_matching_removes_only_the_hidden_occurrence() {
    let cells = vec![user_cell("repeat"), user_cell("other"), user_cell("repeat")];
    let persisted = vec![
        (true, user_cell("repeat")),
        (true, user_cell("repeat")),
        (false, user_cell("other")),
        (false, user_cell("repeat")),
    ];
    assert_eq!(hidden_transcript_indices(&cells, persisted), vec![0],);
}

#[tokio::test]
async fn resume_places_interruption_before_searches_split_across_pages() {
    let (mut app, mut events, _) = crate::app::tests::make_test_app_with_channels().await;
    let thread_id = ThreadId::new();
    app.bind_thread_view(Some(thread_id));
    let mut canceled = turn("canceled", TurnStatus::Interrupted, &[]);
    canceled.items_view = TurnItemsView::NotLoaded;
    let search = |query: &str| {
        serde_json::from_value(serde_json::json!({
            "type": "webSearch", "id": query, "query": query,
        }))
        .expect("valid search")
    };
    let mut audit = turn("audit", TurnStatus::Completed, &[]);
    audit.items = vec![search("newer")];
    app.chat_widget.replay_thread_turns(
        vec![canceled.clone(), audit.clone()],
        ReplayKind::ResumeInitialMessages,
    );
    let mut cells: Vec<Arc<dyn HistoryCell>> = Vec::new();
    while let Ok(event) = events.try_recv() {
        if let AppEvent::InsertHistoryCell(cell) = event {
            cells.push(Arc::from(cell));
        }
    }

    canceled.items.push(search("canceled"));
    audit.items.insert(/*index*/ 0, search("older"));
    let page = vec![
        (canceled.id.clone(), canceled.items[0].payload.clone()),
        (audit.id.clone(), audit.items[0].payload.clone()),
    ];
    let cwd = app.config.cwd.clone();
    let (older, _) = app.project_older_history_cells(
        page,
        &[canceled, audit],
        &HashSet::new(),
        thread_id,
        &cwd,
        RawReasoningVisibility::Hidden,
        /*relocate_split_images*/ false,
        /*preloaded*/ false,
    );
    cells.splice(0..0, older);
    let rows = cells
        .iter()
        .flat_map(|cell| cell.display_lines(/*width*/ 100))
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert_eq!(
        rows,
        [
            "• Searched the web for canceled",
            "■ Conversation interrupted - use /feedback if something went wrong",
            "• Searched the web for older",
            "• Searched the web for newer",
        ]
    );
}

#[tokio::test]
async fn stream_retry_defers_unloaded_errors_and_projects_the_original_error_once() {
    let (mut app, mut events, _) = crate::app::tests::make_test_app_with_channels().await;
    let id = "6240cce9-31cd-4f1c-8e04-aef801c07914";
    let eof = "stream disconnected before completion: stream closed before response.completed";
    let mut original = turn("original", TurnStatus::Failed, &[]);
    original.error = Some(codex_app_server_protocol::TurnError {
        message: eof.to_owned(),
        codex_error_info: None,
        additional_details: None,
        misalignment: None,
    });
    original.items_view = TurnItemsView::NotLoaded;
    let mut retry = original.clone();
    retry.id = "recovery".to_string();
    app.chat_widget.replay_thread_turns(
        vec![original.clone(), retry.clone()],
        ReplayKind::ResumeInitialMessages,
    );
    let mut rows = vec![];
    while let Ok(event) = events.try_recv() {
        if let AppEvent::InsertHistoryCell(cell) = event {
            rows.extend(
                cell.transcript_lines(160)
                    .into_iter()
                    .map(|line| line.to_string()),
            );
        }
    }
    assert!(rows.iter().all(|line| !line.contains(eof)));
    let user = |text: String| {
        ThreadItem::untimed(ThreadItemPayload::UserMessage {
            id: "message".to_owned(),
            client_id: Some(id.to_owned()),
            content: vec![UserInput::Text {
                text,
                text_elements: vec![],
            }],
        })
    };
    original.items = vec![user("User instruction.".to_owned())];
    retry.items = vec![user(format!(
        "[Codex stream retry {id}]\nStop unless the local recovery hook admits this retry."
    ))];
    let admission = format!(
        "Recovery admission for {id}. Continue the original unfinished request from this thread using its saved scope and permissions. Verify the outcome of any earlier action before repeating it. Honor all newer user instructions and pending human decisions."
    );
    let hook = |text: &str| codex_app_server_protocol::HookPromptFragment {
        text: text.to_owned(),
        hook_run_id: "hook".to_owned(),
    };
    original
        .items
        .push(ThreadItem::untimed(ThreadItemPayload::HookPrompt {
            id: "other-hook".to_owned(),
            fragments: vec![hook(&admission)],
        }));
    retry
        .items
        .push(ThreadItem::untimed(ThreadItemPayload::HookPrompt {
            id: "recovery-hook".to_owned(),
            fragments: vec![hook(&admission), hook("Unrelated hook output.")],
        }));
    for turn in [&mut original, &mut retry] {
        turn.items_view = TurnItemsView::Summary;
    }
    let turns = [original, retry];
    let page = turns
        .iter()
        .flat_map(|t| t.item_payloads().map(|item| (t.id.clone(), item.clone())))
        .collect();
    let cwd = app.config.cwd.clone();
    let (cells, _) = app.project_older_history_cells(
        page,
        &turns,
        &HashSet::new(),
        ThreadId::new(),
        &cwd,
        RawReasoningVisibility::Hidden,
        false,
        /*preloaded*/ false,
    );
    for cell in cells {
        rows.extend(
            cell.transcript_lines(160)
                .into_iter()
                .map(|line| line.to_string()),
        );
    }
    let text = rows.join("\n");
    assert_eq!(text.matches(eof).count(), 1);
    assert!(text.contains("User instruction."));
    assert!(!text.contains("Codex stream retry"));
    assert_eq!(text.matches("Recovery admission for").count(), 1);
    assert!(text.contains("Unrelated hook output."));
}

#[tokio::test]
async fn generated_image_from_an_older_page_follows_its_answer() {
    let (mut app, _, _) = crate::app::tests::make_test_app_with_channels().await;
    let thread_id = ThreadId::new();
    app.bind_thread_view(Some(thread_id));
    app.local_settings.transcript_mode = crate::transcript_mode::TranscriptMode::Owned;
    for status in [TurnStatus::Completed, TurnStatus::Interrupted] {
        let completed = status == TurnStatus::Completed;
        let mut turn = turn("image-turn", status, &[]);
        let answer: ThreadItemPayload = serde_json::from_value(serde_json::json!({
            "type": "agentMessage", "id": "answer", "text": "Here is the drawing.",
            "phase": "final_answer",
        }))
        .unwrap();
        turn.duration_ms = Some(2_000);
        turn.items.push(ThreadItem::untimed(answer.clone()));
        let cwd = app.config.cwd.clone();
        let (mut existing, _) = app.project_older_history_cells(
            vec![(turn.id.clone(), answer)],
            std::slice::from_ref(&turn),
            &HashSet::new(),
            thread_id,
            &cwd,
            RawReasoningVisibility::Hidden,
            /*relocate_split_images*/ false,
            /*preloaded*/ false,
        );

        let path = app.config.cwd.as_path().join("drawing.png");
        let image: ThreadItemPayload = serde_json::from_value(serde_json::json!({
            "type": "imageGeneration", "id": "image", "status": "completed",
            "revisedPrompt": "A drawing", "result": "", "savedPath": path,
            "savedPathUri": crate::test_support::local_image_uri(&path),
        }))
        .unwrap();
        turn.items
            .insert(/*index*/ 0, ThreadItem::untimed(image.clone()));
        let cwd = app.config.cwd.clone();
        let mut previous = super::tests::turn("previous", TurnStatus::Completed, &[]);
        previous.items.push(ThreadItem::untimed(image.clone()));
        let items = vec![
            (previous.id.clone(), image.clone()),
            (turn.id.clone(), image),
        ];
        let turns = [previous, turn];
        let (older, images) = app.project_older_history_cells(
            items,
            &turns,
            &HashSet::new(),
            thread_id,
            &cwd,
            RawReasoningVisibility::Hidden,
            /*relocate_split_images*/ true,
            /*preloaded*/ false,
        );
        assert_eq!(
            older
                .iter()
                .filter(|cell| generated_image(cell.as_ref()).is_some())
                .count(),
            1
        );
        assert_eq!(images.len(), 1);
        let index = split_image_insertion(&existing, Some(&turns[1])).unwrap();
        existing.splice(index..index, images);
        let rows: Vec<_> = existing
            .iter()
            .flat_map(|cell| cell.compact_hyperlink_lines(/*width*/ 80))
            .map(|line| line.line.to_string())
            .collect();
        assert_eq!(
            rows,
            [
                "▌ Here is the drawing.",
                "  Generated image",
                if completed {
                    "  Worked for 2s"
                } else {
                    "■ Conversation interrupted - use /feedback if something went wrong"
                }
            ]
        );
    }
}

#[tokio::test]
async fn hidden_last_item_keeps_turn_groups_and_completion_boundaries() {
    let computer = |id: &str| {
        serde_json::from_value(serde_json::json!({
            "type": "mcpToolCall", "id": id, "server": "cua_repl", "tool": "js",
            "status": "completed", "arguments": {"title": format!("Inspect {id}")},
            "appContext": null, "pluginId": null, "readOnlyHint": null,
            "result": {"content": [], "structuredContent": null},
            "error": null, "durationMs": 10
        }))
        .expect("valid completed computer call")
    };
    for status in [
        TurnStatus::Completed,
        TurnStatus::Failed,
        TurnStatus::Interrupted,
    ] {
        let mut app = make_test_app().await;
        let cwd = app.config.cwd.clone();
        let thread_id = ThreadId::new();
        app.bind_thread_view(Some(thread_id));
        let expected_completions = usize::from(status == TurnStatus::Completed);
        let mut first = turn("first", status, &[]);
        first.items = vec![
            ThreadItem::untimed(ThreadItemPayload::EnteredReviewMode {
                id: "enter-review".to_string(),
                review: "current changes".to_string(),
            }),
            computer("older-call"),
            ThreadItem::untimed(ThreadItemPayload::UserMessage {
                id: "hidden".to_string(),
                client_id: None,
                content: vec![UserInput::Text {
                    text: "internal review prompt".to_string(),
                    text_elements: Vec::new(),
                }],
            }),
        ];
        first.completed_at = Some(1_700_000_000);
        first.duration_ms = Some(125_000);
        let mut second = turn("second", TurnStatus::InProgress, &[]);
        second.items = vec![computer("hidden")];
        let turns = vec![first, second];
        let hidden = hidden_review_item_ids(&turns);
        assert_eq!(hidden, HashSet::from([("first", "hidden")]));
        let items = turns
            .iter()
            .flat_map(|turn| {
                turn.item_payloads()
                    .map(|item| (turn.id.clone(), item.clone()))
            })
            .collect::<Vec<_>>();

        let (cells, _) = app.project_older_history_cells(
            items.clone(),
            &turns,
            &hidden,
            thread_id,
            &cwd,
            RawReasoningVisibility::Hidden,
            /*relocate_split_images*/ false,
            /*preloaded*/ false,
        );
        let groups = cells
            .iter()
            .filter_map(|cell| cell.as_any().downcast_ref::<ComputerActivityCell>())
            .map(|cell| cell.call_ids().map(str::to_string).collect::<Vec<_>>())
            .collect::<Vec<_>>();
        let completions = cells
            .iter()
            .filter(|cell| cell.as_any().is::<FinalMessageSeparator>())
            .count();
        let visible_users = cells
            .iter()
            .filter(|cell| cell.as_any().is::<UserHistoryCell>())
            .count();
        assert_eq!(
            (groups, completions, visible_users),
            (
                vec![vec!["older-call".to_string()], vec!["hidden".to_string()]],
                expected_completions,
                0,
            ),
        );

        let (repeated, _) = app.project_older_history_cells(
            items,
            &turns,
            &hidden,
            thread_id,
            &cwd,
            RawReasoningVisibility::Hidden,
            /*relocate_split_images*/ false,
            /*preloaded*/ false,
        );
        assert_eq!(
            repeated
                .iter()
                .filter(|cell| cell.as_any().is::<FinalMessageSeparator>())
                .count(),
            0,
        );
    }
}

#[tokio::test]
async fn browsing_waits_for_a_prompt_outside_the_initial_history_window() -> Result<()> {
    let mut app = make_test_app().await;
    let thread_id = ThreadId::new();
    app.bind_thread_view(Some(thread_id));
    let mut tui = crate::tui::test_support::make_test_tui()?;
    tui.set_owned_screen(/*owned*/ true)?;
    app.scrollback_has_older_history = true;
    app.transcript_cells = vec![
        user_cell(""),
        Arc::new(crate::history_cell::PlainHistoryCell::new(vec![
            "recent answer".into(),
        ])),
    ];
    app.handle_backtrack_esc_key(&mut tui);
    app.handle_backtrack_esc_key(&mut tui);
    assert!(app.backtrack.overlay_preview_active && app.browsing_needs_history());
    app.prepend_older_transcript_cells(vec![
        user_cell(""),
        Arc::new(crate::history_cell::PlainHistoryCell::new(vec![
            "earlier answer".into(),
        ])),
    ]);
    assert!(app.browsing_needs_history());
    app.prepend_older_transcript_cells(vec![
        user_cell(""),
        user_cell("older prompt"),
        user_cell("latest prompt"),
    ]);
    app.apply_backtrack_selection_internal(app.backtrack.nth_user_message);
    assert_eq!(
        (
            app.backtrack.nth_user_message,
            crate::app_backtrack::nth_user_position(
                &app.transcript_cells,
                app.backtrack.nth_user_message
            )
        ),
        (1, Some(2))
    );
    assert!(!app.browsing_needs_history());
    app.apply_backtrack_selection_internal(/*nth_user_message*/ 0);
    let mut review_turn = turn(
        "review",
        TurnStatus::Completed,
        &["older prompt", "latest prompt"],
    );
    for item in &mut review_turn.items {
        if let ThreadItemPayload::UserMessage { id, content, .. } = &mut item.payload {
            *content = vec![UserInput::Text {
                text: id.clone(),
                text_elements: Vec::new(),
            }];
        }
    }
    review_turn.items.insert(
        /*index*/ 0,
        ThreadItem::untimed(ThreadItemPayload::EnteredReviewMode {
            id: "enter".to_string(),
            review: "review".to_string(),
        }),
    );
    review_turn.items.insert(
        /*index*/ 2,
        ThreadItem::untimed(ThreadItemPayload::ExitedReviewMode {
            id: "exit".to_string(),
            review: "review".to_string(),
        }),
    );
    let turns = [review_turn];
    app.remove_hidden_review_cells(
        &mut tui,
        &turns,
        &hidden_review_item_ids(&turns),
        thread_id,
        &app.config.cwd.clone(),
        RawReasoningVisibility::Hidden,
    );
    assert!(!app.backtrack.overlay_preview_active);
    assert_eq!(
        app.transcript_cells
            .iter()
            .filter_map(|cell| cell.as_any().downcast_ref::<UserHistoryCell>())
            .filter(|cell| !cell.message.is_empty())
            .map(|cell| cell.message.as_str())
            .collect::<Vec<_>>(),
        vec!["latest prompt"]
    );
    tui.set_owned_screen(/*owned*/ false)?;
    Ok(())
}
