use crate::RolloutItem;
use crate::parse_rollout_line;
use codex_protocol::ThreadId;
use codex_protocol::protocol::EventMsg;
use std::io::Read;
use std::path::Path;

/// Read whether this thread already applied the model. Ambiguous or unbounded histories return None.
pub fn recorded_model_selection(path: &Path, id: ThreadId, model: &str) -> Option<bool> {
    const LIMIT: u64 = 16 * 1024 * 1024;
    if !std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.len() < LIMIT) {
        return None;
    }
    let history = std::io::read_to_string(std::fs::File::open(path).ok()?.take(LIMIT)).ok()?;
    if history.len() as u64 == LIMIT || !history.ends_with('\n') {
        return None;
    }
    let mut lines = history.lines();
    let head = parse_rollout_line(lines.next()?).ok()?;
    if !matches!(head.item, RolloutItem::SessionMeta(m) if m.meta.id == id && m.meta.history_base.is_none())
    {
        return None;
    }
    for line in lines.filter(|l| l.contains("thread_settings_applied")) {
        let item = parse_rollout_line(line).ok()?.item;
        if matches!(item, RolloutItem::EventMsg { event: EventMsg::ThreadSettingsApplied(e), .. }
            if e.thread_id.is_none_or(|owner| owner == id) && e.thread_settings.model == model)
        {
            return Some(true);
        }
    }
    Some(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SessionMeta;
    use codex_protocol::protocol::HistoryPosition;
    use serde_json::json;

    #[test]
    fn absent_selection_requires_a_complete_original_history_for_this_thread() -> std::io::Result<()>
    {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("session.jsonl");
        let owner = ThreadId::new();
        let meta = SessionMeta {
            id: owner,
            session_id: owner.into(),
            ..Default::default()
        };
        let mut first =
            json!({"timestamp":"2026-01-01T00:00:00Z","type":"session_meta","payload":meta});
        let original = first.to_string();
        let read = |thread| recorded_model_selection(&path, thread, "test-model");
        std::fs::write(&path, format!("{first}\n"))?;
        assert_eq!(read(owner), Some(false));
        assert_eq!(read(ThreadId::new()), None);
        std::fs::write(&path, first.to_string())?;
        assert_eq!(read(owner), None);
        std::fs::write(&path, format!("{first}\n{{thread_settings_applied\n"))?;
        assert_eq!(read(owner), None);
        first["payload"]["history_base"] = json!(HistoryPosition {
            thread_id: ThreadId::new(),
            end_ordinal_exclusive: 4,
            end_byte_offset: 128
        });
        assert!(
            matches!(parse_rollout_line(&first.to_string()).unwrap().item, RolloutItem::SessionMeta(meta) if meta.meta.history_base.is_some())
        );
        std::fs::write(&path, format!("{first}\n"))?;
        assert_eq!(read(owner), None);
        std::fs::write(&path, format!("{original}\n"))?;
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)?
            .set_len(16 * 1024 * 1024)?;
        assert_eq!(read(owner), None);
        Ok(())
    }
}
