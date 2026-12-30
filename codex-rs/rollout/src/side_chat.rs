//! Identify a saved side conversation's own history boundary.
use crate::ResponseItemEnvelope;
use crate::RolloutItem;
use codex_context_fragments::ContextualUserFragment;
use codex_context_fragments::SIDE_BOUNDARY_TITLE;
use codex_context_fragments::SideConversationPolicy;
use codex_protocol::models::ContentItem;
use codex_protocol::models::ResponseItem;
use std::io;
use std::path::Path;

/// Read the timestamp of the side chat’s own inherited-history boundary.
pub async fn side_context_checkpoint(path: Option<&Path>) -> io::Result<Option<String>> {
    let Some(path) = path else {
        return Ok(None);
    };
    let mut reader = crate::open_rollout_line_reader(path).await?;
    // The two bootstrap items are written before the first child turn. Inspect
    // only the child's own records, even when its parent has side context.
    let mut has_policy = false;
    while let Some(line) = reader.next_line().await? {
        let record = crate::parse_rollout_line(&line)?;
        match record.item {
            RolloutItem::SessionMeta(meta) if !meta.meta.attached_thread => return Ok(None),
            RolloutItem::ResponseItem(ResponseItemEnvelope {
                item: ResponseItem::Message { role, content, .. },
                ..
            }) => {
                let [ContentItem::InputText { text }] = content.as_slice() else {
                    continue;
                };
                match role.as_str() {
                    "developer" => has_policy |= SideConversationPolicy::matches_text(text),
                    "user" if has_policy && text.lines().next() == Some(SIDE_BOUNDARY_TITLE) => {
                        return Ok(Some(record.timestamp));
                    }
                    _ => {}
                }
            }
            RolloutItem::EventMsg {
                event: codex_protocol::protocol::EventMsg::TurnStarted(_),
                ..
            } => break,
            _ => {}
        }
    }
    Ok(None)
}

/// A fork-time name predates an explicit rename of the saved side chat.
pub fn name_written_before_side_boundary(written: &str, checkpoint: &str) -> bool {
    chrono::DateTime::parse_from_rfc3339(written)
        .ok()
        .zip(chrono::DateTime::parse_from_rfc3339(checkpoint).ok())
        .is_some_and(|(written, opened)| written <= opened)
}

#[cfg(test)]
mod tests {
    use super::name_written_before_side_boundary;

    #[test]
    fn later_renames_keep_their_name_even_when_the_text_is_unchanged() {
        let boundary = "2026-04-10T10:00:00.500Z";
        assert!(name_written_before_side_boundary(
            "2026-04-10T10:00:00.400Z",
            boundary
        ));
        assert!(name_written_before_side_boundary(boundary, boundary));
        assert!(!name_written_before_side_boundary(
            "2026-04-10T10:00:00.501Z",
            boundary
        ));
    }
}
