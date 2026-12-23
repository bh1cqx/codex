use super::*;
use crate::app_event::ConsolidationScrollbackReflow;

fn item(id: &str, text: &str, phase: Option<MessagePhase>) -> AppServerThreadItemPayload {
    AppServerThreadItemPayload::AgentMessage {
        file_environment: None,
        moderation: None,
        id: id.into(),
        text: text.into(),
        phase,
        memory_citation: None,
        delivery: None,
        questions: None,
        intelligent_ui: None,
    }
}

fn start(chat: &mut ChatWidget, id: &str, text: &str, phase: Option<MessagePhase>) {
    chat.handle_server_notification(
        ServerNotification::ItemStarted(ItemStartedNotification::new(
            chat.thread_id.map(|id| id.to_string()).unwrap_or_default(),
            "turn-1".into(),
            item(id, text, phase),
            0,
        )),
        None,
    );
}

#[tokio::test]
async fn conversation_live_lines_filter_progress_and_keep_answer_text() {
    for (phase, visible) in [
        (None, true),
        (Some(MessagePhase::Commentary), false),
        (Some(MessagePhase::PartialAnswer), true),
        (Some(MessagePhase::FinalAnswer), true),
    ] {
        let (mut chat, _rx, _ops) = make_chatwidget_manual(None).await;
        handle_turn_started(&mut chat, "turn-1");
        start(&mut chat, "msg-1", "", phase);
        handle_agent_message_delta(&mut chat, "Streaming response");
        let lines = chat.active_conversation_lines(60);
        assert_eq!(lines.is_some(), visible);
        if let Some(lines) = lines {
            assert!(
                lines
                    .iter()
                    .any(|line| line.line.to_string().contains("Streaming response"))
            );
        }
        assert!(chat.active_cell_transcript_hyperlink_lines(60).is_some());
    }
}

#[tokio::test]
async fn interleaved_cloud_replies_keep_their_started_phases() {
    let (mut chat, _rx, _ops) = make_chatwidget_manual(None).await;
    chat.thread_params_mode = crate::ThreadParamsMode::Cloud;
    handle_turn_started(&mut chat, "turn-1");
    start(&mut chat, "msg-1", "", Some(MessagePhase::Commentary));
    start(&mut chat, "answer", "", Some(MessagePhase::FinalAnswer));

    handle_agent_message_delta(&mut chat, "Checking");
    assert!(chat.active_conversation_lines(60).is_none());
    complete_assistant_message(
        &mut chat,
        "msg-1",
        "Checking",
        Some(MessagePhase::Commentary),
    );
    chat.handle_server_notification(
        ServerNotification::AgentMessageDelta(
            codex_app_server_protocol::AgentMessageDeltaNotification {
                thread_id: chat.thread_id.map(|id| id.to_string()).unwrap_or_default(),
                turn_id: "turn-1".into(),
                item_id: "answer".into(),
                delta: "Done".into(),
                delta_encoded: None,
            },
        ),
        None,
    );
    let answer = chat.active_conversation_lines(60).expect("live answer");
    assert_eq!(answer[0].line.to_string(), "▌ Done");
}

#[tokio::test]
async fn unfinished_cloud_history_restores_the_live_reply_phase() {
    use codex_app_server_protocol::ThreadItem;

    for late_page in [false, true] {
        let (mut chat, _rx, _ops) = make_chatwidget_manual(None).await;
        chat.thread_params_mode = crate::ThreadParamsMode::Cloud;
        let cloud = &crate::AppServerTarget::Cloud;
        let snapshot = ReplayKind::ThreadSnapshot;
        let entry = ThreadItem::untimed(item("msg-1", "", Some(MessagePhase::Commentary)));

        if late_page {
            chat.replay_backend_thread_turns(Vec::new(), snapshot, cloud);
            handle_agent_message_delta(&mut chat, "First paragraph\n\nChecking");
            chat.on_commit_tick();
            assert!(chat.active_conversation_lines(60).is_some());
            chat.remember_older_cloud_reply("turn-1", &entry, &TurnStatus::InProgress);
        } else {
            let mut turn = app_server_turn("turn-1", TurnStatus::InProgress, None, None);
            turn.items.push(entry);
            chat.replay_backend_thread_turns(vec![turn], snapshot, cloud);
            handle_agent_message_delta(&mut chat, "Checking");
        }

        assert!(chat.active_cell_transcript_hyperlink_lines(60).is_some());
        assert!(chat.active_conversation_lines(60).is_none());
    }
}

#[tokio::test]
async fn message_presentation_carries_phase_from_empty_start_through_replay() {
    for (phase, prefix) in [
        (None, "• "),
        (Some(MessagePhase::Commentary), "· "),
        (Some(MessagePhase::PartialAnswer), "▌ "),
        (Some(MessagePhase::FinalAnswer), "▌ "),
    ] {
        let (mut chat, mut rx, _ops) = make_chatwidget_manual(None).await;
        handle_turn_started(&mut chat, "turn-1");
        start(&mut chat, "msg-1", "", phase.clone());
        handle_agent_message_delta(&mut chat, "A partial reply");
        assert!(
            chat.transcript
                .active_cell
                .as_ref()
                .expect("live tail")
                .display_lines(60)[0]
                .to_string()
                .starts_with(prefix)
        );
        handle_agent_message_delta(&mut chat, ".\n");
        chat.run_commit_tick();
        let committed = drain_insert_history(&mut rx);
        assert!(
            committed
                .iter()
                .flatten()
                .any(|line| line.to_string().starts_with(prefix))
        );
        complete_assistant_message(&mut chat, "msg-1", "A partial reply.", phase.clone());
        let completed_phase = std::iter::from_fn(|| rx.try_recv().ok())
            .find_map(|event| match event {
                AppEvent::ConsolidateAgentMessage { phase, .. } => Some(phase),
                _ => None,
            })
            .expect("consolidation");
        assert_eq!(completed_phase, phase);

        let replayed = crate::thread_transcript::thread_items_to_transcript_cells(
            chat.thread_id,
            &chat.config.cwd,
            [item("msg-1", "A partial reply.", phase)],
            crate::thread_transcript::RawReasoningVisibility::Hidden,
            None,
        );
        assert!(
            replayed[0].display_lines(60)[0]
                .to_string()
                .starts_with(prefix)
        );
    }
}

#[tokio::test]
async fn message_presentation_repairs_late_phase_and_preserves_interrupted_phase() {
    let (mut chat, mut rx, _ops) = make_chatwidget_manual(None).await;
    handle_turn_started(&mut chat, "turn-1");
    handle_agent_message_delta(&mut chat, "Answer.");
    complete_assistant_message(
        &mut chat,
        "msg-1",
        "Answer.",
        Some(MessagePhase::FinalAnswer),
    );
    let events = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
    assert!(events.iter().any(|event| match event {
        AppEvent::InsertHistoryCell(cell) => cell.display_lines(60)[0].to_string() == "▌ Answer.",
        _ => false,
    }));
    let reflow = events
        .into_iter()
        .find_map(|event| match event {
            AppEvent::ConsolidateAgentMessage {
                phase,
                scrollback_reflow,
                ..
            } => Some((phase, scrollback_reflow)),
            _ => None,
        })
        .expect("consolidation");
    assert_eq!(reflow.0, Some(MessagePhase::FinalAnswer));
    assert_eq!(reflow.1, ConsolidationScrollbackReflow::Required);

    start(&mut chat, "msg-1", "", Some(MessagePhase::Commentary));
    handle_agent_message_delta(&mut chat, "Checking.\n");
    chat.flush_answer_stream_with_separator();
    let phase = std::iter::from_fn(|| rx.try_recv().ok())
        .find_map(|event| match event {
            AppEvent::ConsolidateAgentMessage { phase, .. } => Some(phase),
            _ => None,
        })
        .expect("interrupted consolidation");
    assert_eq!(phase, Some(MessagePhase::Commentary));
    handle_agent_message_delta(&mut chat, "Still checking");
    assert!(
        chat.transcript
            .active_cell
            .as_ref()
            .expect("resumed tail")
            .display_lines(60)[0]
            .to_string()
            .starts_with("· ")
    );
}

#[tokio::test]
async fn message_presentation_does_not_reuse_another_items_phase_or_drop_start_text() {
    let (mut chat, _rx, _ops) = make_chatwidget_manual(None).await;
    handle_turn_started(&mut chat, "turn-1");
    start(&mut chat, "other-item", "", Some(MessagePhase::Commentary));
    handle_agent_message_delta(&mut chat, "Unknown phase");
    assert!(
        chat.transcript
            .active_cell
            .as_ref()
            .expect("unclassified tail")
            .display_lines(60)[0]
            .to_string()
            .starts_with("• ")
    );
    chat.flush_answer_stream_with_separator();

    start(&mut chat, "next-item", "", Some(MessagePhase::FinalAnswer));
    start(
        &mut chat,
        "next-item",
        "First text",
        Some(MessagePhase::FinalAnswer),
    );
    assert!(
        chat.transcript
            .active_cell
            .as_ref()
            .expect("start text")
            .display_lines(60)[0]
            .to_string()
            .starts_with("▌ First text")
    );
}
