//! Recover directory observations without adding command contents to legacy transcript views.
use codex_app_server_protocol::ThreadHistoryBuilder;
use codex_app_server_protocol::ThreadItemPayload;
use codex_app_server_protocol::Turn;
use codex_protocol::ThreadId;
use codex_protocol::items::TurnItem;
use codex_protocol::protocol::EventMsg;
use codex_protocol::protocol::ThreadHistoryMode;
use codex_rollout::RolloutItem;
use codex_utils_path::RegularFileMode;
use codex_utils_path::open_regular_file;
use codex_utils_path_uri::LegacyAppPathString;
use codex_utils_path_uri::PathUri;
use std::io::Read;
use std::io::Seek;
use std::io::SeekFrom;
use std::path::Path;
use std::path::PathBuf;

pub(super) fn latest(turns: Vec<Turn>, limit: usize) -> Option<LegacyAppPathString> {
    turns.into_iter().rev().take(limit).find_map(|turn| {
        turn.items
            .into_iter()
            .rev()
            .find_map(|item| match item.payload {
                ThreadItemPayload::CommandExecution { cwd, .. } if cwd.as_path().is_absolute() => {
                    Some(cwd)
                }
                _ => None,
            })
    })
}

fn observe(builder: &mut ThreadHistoryBuilder, item: &RolloutItem) {
    let observed = match item {
        RolloutItem::EventMsg { event, .. } => match event {
            EventMsg::ExecCommandBegin(_) | EventMsg::ExecCommandEnd(_) => true,
            EventMsg::ItemStarted(start) => matches!(&start.item, TurnItem::CommandExecution(_)),
            EventMsg::ItemCompleted(done) => matches!(&done.item, TurnItem::CommandExecution(_)),
            _ => false,
        },
        _ => false,
    };
    if observed {
        builder.handle_rollout_item(item);
    } else if let Some(saved) =
        codex_rollout::persisted_rollout_item(item, ThreadHistoryMode::Legacy)
    {
        builder.handle_rollout_item(saved.as_ref());
    }
}

pub(super) fn replay(items: &[RolloutItem]) -> Vec<Turn> {
    let mut builder = ThreadHistoryBuilder::new();
    for item in items {
        observe(&mut builder, item);
    }
    builder.finish()
}

fn decode(line: &[u8]) -> Option<RolloutItem> {
    let mut value: serde_json::Value = serde_json::from_slice(line).ok()?;
    if value["type"] == "event_msg" {
        let event = value.get_mut("payload")?;
        let command = match event["type"].as_str() {
            Some("exec_command_begin" | "exec_command_end") => Some(event),
            Some("item_started" | "item_completed")
                if event["item"]["type"] == "CommandExecution" =>
            {
                event.get_mut("item")
            }
            _ => None,
        };
        if let Some(command) = command {
            // Older recorders wrote native paths before commands acquired file URIs.
            if let Some(cwd) = command["cwd"]
                .as_str()
                .filter(|cwd| !cwd.starts_with("file:"))
            {
                let uri = PathUri::try_from(LegacyAppPathString::from_string(cwd)).ok()?;
                command["cwd"] = serde_json::to_value(uri).ok()?;
            }
            if command["aggregated_output"].is_string() {
                command.as_object_mut()?.remove("aggregated_output");
            }
        }
    }
    codex_rollout::decode_rollout_line(value)
        .ok()
        .map(|line| line.item)
}

// A run of complete explicit turns is independent of the prefix. Replay ambiguous tails in full.
fn fenced_tail(path: &Path, id: ThreadId, limit: usize) -> Option<Vec<Turn>> {
    const WINDOW: u64 = 64 * 1024;
    let mut file = open_regular_file(path, RegularFileMode::Read).ok()?;
    let len = file.metadata().ok()?.len();
    if len <= WINDOW {
        return None;
    }
    let mut bytes = Vec::new();
    (&mut file).take(WINDOW).read_to_end(&mut bytes).ok()?;
    let header = codex_rollout::read_session_meta_from_bytes(path, &bytes).ok()?;
    if header.meta.id != id || header.meta.history_mode != ThreadHistoryMode::Legacy {
        return None;
    }
    file.seek(SeekFrom::Start(len - WINDOW)).ok()?;
    bytes.clear();
    file.take(WINDOW).read_to_end(&mut bytes).ok()?;
    let (_, tail) = bytes.split_at(bytes.iter().position(|b| *b == b'\n')? + 1);
    let mut items = Vec::new();
    let mut starts = 0;
    let mut since_start = 0;
    for line in tail.rsplit(|b| *b == b'\n').filter(|row| !row.is_empty()) {
        let item = decode(line)?;
        if matches!(
            item,
            RolloutItem::EventMsg {
                event: EventMsg::TurnStarted(_),
                ..
            }
        ) {
            starts += 1;
            since_start = items.len() + 1;
        }
        items.push(item);
        if starts == limit {
            break;
        }
    }
    if starts == 0 {
        return None;
    }
    items.truncate(since_start);
    let mut builder = ThreadHistoryBuilder::new();
    let mut open: Option<&str> = None;
    for item in items.iter().rev() {
        match item {
            RolloutItem::EventMsg { event, .. } => match event {
                EventMsg::TurnStarted(turn) => open = Some(&turn.turn_id),
                EventMsg::TurnComplete(turn) if open == Some(&turn.turn_id) => open = None,
                EventMsg::ExecCommandBegin(cmd)
                    if open == Some(&cmd.turn_id) && !cmd.call_id.starts_with("item-") => {}
                EventMsg::ExecCommandEnd(cmd)
                    if open == Some(&cmd.turn_id) && !cmd.call_id.starts_with("item-") => {}
                EventMsg::ItemStarted(start)
                    if open == Some(&start.turn_id) && !start.item.id().starts_with("item-") => {}
                EventMsg::ItemCompleted(done)
                    if open == Some(&done.turn_id) && !done.item.id().starts_with("item-") => {}
                EventMsg::UserMessage(_)
                | EventMsg::AgentMessage(_)
                | EventMsg::AgentReasoning(_)
                | EventMsg::AgentReasoningRawContent(_)
                    if open.is_some() => {}
                EventMsg::TokenCount(_) | EventMsg::ThreadSettingsApplied(_) => {}
                _ => return None,
            },
            RolloutItem::ResponseItem(_) if open.is_some() => {}
            RolloutItem::TurnContext(_)
            | RolloutItem::WorldState(_)
            | RolloutItem::TokenUsageRecord(_) => {}
            _ => return None,
        }
        observe(&mut builder, item);
    }
    let turns = builder.finish();
    if starts < limit && !turns.iter().any(|turn| turn.items.iter().any(|item|
        matches!(&item.payload, ThreadItemPayload::CommandExecution {cwd, ..} if cwd.as_path().is_absolute()))) {
        return None;
    }
    Some(turns)
}

pub(super) async fn read(
    path: PathBuf,
    id: ThreadId,
    limit: usize,
    cold: bool,
) -> Option<Vec<Turn>> {
    if cold && path.extension().is_some_and(|ext| ext == "jsonl") {
        let plain = path.clone();
        if let Some(turns) = tokio::task::spawn_blocking(move || fenced_tail(&plain, id, limit))
            .await
            .ok()?
        {
            return Some(turns);
        }
    }
    codex_rollout::read_rollout_records(&path, move |records| {
        let mut verified = false;
        let mut builder = ThreadHistoryBuilder::new();
        for record in records {
            let bytes = record?;
            if bytes.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            std::str::from_utf8(&bytes).map_err(std::io::Error::other)?;
            let item = decode(&bytes);
            if !verified {
                let Some(RolloutItem::SessionMeta(header)) = &item else {
                    return Ok(None);
                };
                if header.meta.id != id || header.meta.history_mode != ThreadHistoryMode::Legacy {
                    return Ok(None);
                }
                verified = true;
            }
            if let Some(item) = item {
                observe(&mut builder, &item);
            }
        }
        Ok(verified.then(|| builder.finish()))
    })
    .await
    .ok()
    .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;
    use codex_protocol::protocol::SessionMeta;
    use serde_json::{Value, json};
    use std::io::Write;

    #[test]
    fn typed_command_start_accepts_native_paths_before_completion() {
        let cwd = std::env::temp_dir();
        let mut builder = ThreadHistoryBuilder::new();
        let thread = ThreadId::new();
        for payload in [
            json!({"type":"task_started","turn_id":"turn","collaboration_mode_kind":"default"}),
            json!({"type":"item_started","turn_id":"turn","thread_id":thread,"started_at_ms":1,
                   "item":{"type":"CommandExecution","id":"call","command":["pwd"],"cwd":cwd,"parsed_cmd":[],"source":"agent","status":"in_progress"}}),
        ] {
            let row =
                serde_json::to_vec(&json!({"timestamp":"t","type":"event_msg","payload":payload}))
                    .unwrap();
            observe(&mut builder, &decode(&row).unwrap());
        }
        assert_eq!(latest(builder.finish(), 1).unwrap().as_path(), cwd);
    }

    #[tokio::test]
    async fn legacy_replay_refuses_a_paginated_replacement() -> std::io::Result<()> {
        let temp = tempfile::tempdir()?;
        let path = temp.path().join("rollout.jsonl");
        let id = ThreadId::new();
        for mode in [ThreadHistoryMode::Legacy, ThreadHistoryMode::Paginated] {
            let header = SessionMeta {
                session_id: id.into(),
                id,
                history_mode: mode,
                ..Default::default()
            };
            let line = json!({"timestamp":"t","type":"session_meta","payload":header});
            writeln!(std::fs::File::create(&path)?, "{line}")?;
            let turns = read(path.clone(), id, 8, true).await;
            match mode {
                ThreadHistoryMode::Legacy => assert!(turns.is_some_and(|turns| turns.is_empty())),
                ThreadHistoryMode::Paginated => assert!(turns.is_none()),
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn directory_replay_keeps_execution_order_and_rollback_boundaries() -> std::io::Result<()>
    {
        let temp = tempfile::tempdir()?;
        let path = temp.path().join("rollout.jsonl");
        let id = ThreadId::new();
        let old = temp.path().join("before");
        let current = temp.path().join("after");
        let mut file = std::fs::File::create(&path)?;
        let header = SessionMeta {
            session_id: id.into(),
            id,
            history_mode: ThreadHistoryMode::Legacy,
            ..Default::default()
        };
        writeln!(
            file,
            "{}",
            json!({"timestamp":"t","type":"session_meta","payload":header})
        )?;
        let mut event = |payload: Value| {
            writeln!(
                file,
                "{}",
                json!({"timestamp":"t","type":"event_msg","payload":payload})
            )
        };
        let start = |turn| json!({"type":"task_started","turn_id":turn,"collaboration_mode_kind":"default"});
        let end = |turn| json!({"type":"task_complete","turn_id":turn});
        let cmd = |turn, call_id, cwd: &Path, output: &str| json!({"type":"exec_command_end","turn_id":turn,"call_id":call_id,"command":["pwd"],"cwd":cwd,"parsed_cmd":[],"exit_code":0,"status":"completed","duration":{"secs":0,"nanos":1},"aggregated_output":output});
        event(start("first"))?;
        event(cmd("first", "early", &old, &"z".repeat(150_000)))?;
        event(end("first"))?;
        event(start("second"))?;
        event(cmd("second", "first-call", &old, ""))?;
        event(cmd("second", "second-call", &current, ""))?;
        event(cmd("second", "first-call", &old, ""))?;
        event(end("second"))?;
        event(start("last"))?;
        event(end("last"))?;
        let rows = fenced_tail(&path, id, 2).unwrap();
        assert_eq!(latest(rows, 2).unwrap().as_path(), current);
        assert!(latest(read(path.clone(), id, 1, true).await.unwrap(), 1).is_none());
        // A rollback at the end requires full replay, including the older large record.
        event(json!({"type":"thread_rolled_back","num_turns":2}))?;
        assert!(fenced_tail(&path, id, 2).is_none());
        assert_eq!(
            latest(read(path.clone(), id, 2, true).await.unwrap(), 2)
                .unwrap()
                .as_path(),
            old
        );
        assert!(read(path, ThreadId::new(), 2, true).await.is_none());
        Ok(())
    }
}
