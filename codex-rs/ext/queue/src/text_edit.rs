use super::QueueServiceError;
use super::QueuedItemService;
use super::check_text_length;
use codex_protocol::ThreadId;
use codex_protocol::queue_display::uploaded_filename;
use codex_thread_store::QueuedUserSubmissionRecord;
use serde_json::Value;
use sha2::Digest;
use sha2::Sha256;

fn revision(payload: &str) -> String {
    format!("{:x}", Sha256::digest(payload.as_bytes()))
}

impl QueuedItemService {
    async fn pending_for_edit(
        &self,
        thread: ThreadId,
        id: &str,
    ) -> Result<QueuedUserSubmissionRecord, QueueServiceError> {
        self.queue
            .get(thread, id)
            .await?
            .ok_or(QueueServiceError::InputChanged)
    }

    pub async fn edit_revision(
        &self,
        thread: ThreadId,
        id: &str,
    ) -> Result<String, QueueServiceError> {
        Ok(revision(&self.pending_for_edit(thread, id).await?.payload))
    }

    pub async fn update_text(
        &self,
        thread: ThreadId,
        id: String,
        expected: &str,
        part: Option<u32>,
        text: String,
    ) -> Result<bool, QueueServiceError> {
        let _guard = self.dispatch_guard(thread).await;
        let row = self.pending_for_edit(thread, &id).await?;
        if revision(&row.payload) != expected {
            return Err(QueueServiceError::InputChanged);
        }
        let mut payload: Value = serde_json::from_str(&row.payload)?;
        let content = payload
            .get_mut("UserInput")
            .and_then(|user| user.get_mut("content"))
            .and_then(Value::as_array_mut)
            .ok_or(QueueServiceError::InvalidInput)?;
        if !replace_text(content, part, text)? {
            return Ok(false);
        }
        let updated = serde_json::to_string(&payload)?;
        let saved = self
            .queue
            .update_if_matches(thread, id, updated, row.payload)
            .await?;
        if saved.is_none() {
            return Err(QueueServiceError::InputChanged);
        }
        self.emit_changed(thread);
        Ok(true)
    }
}

fn editable(part: &Value) -> bool {
    part["type"] == "text"
        && part["text"]
            .as_str()
            .is_some_and(|s| uploaded_filename(s).is_none())
        && part
            .get("text_elements")
            .is_none_or(|v| v.as_array().is_some_and(Vec::is_empty))
        && part.as_object().is_some_and(|o| {
            o.keys()
                .all(|k| matches!(k.as_str(), "type" | "text" | "text_elements"))
        })
}

fn replace_text(
    parts: &mut [Value],
    part: Option<u32>,
    text: String,
) -> Result<bool, QueueServiceError> {
    use QueueServiceError::TextEdit;
    let mut slots = parts
        .iter()
        .enumerate()
        .filter(|(_, p)| editable(p))
        .map(|(i, _)| i);
    let n = part
        .unwrap_or(1)
        .checked_sub(1)
        .ok_or(TextEdit("Text part numbers start at 1."))?;
    let index = slots
        .nth(n as usize)
        .ok_or(TextEdit("There is no editable text at that part number."))?;
    if part.is_none() && slots.next().is_some() {
        return Err(TextEdit(
            "This prompt has several editable text parts. Choose one with --part N, starting at 1.",
        ));
    }
    if parts[index]["text"] == text {
        return Ok(false);
    }
    parts[index]["text"] = Value::String(text);
    let mut total = 0;
    let mut retained = false;
    for part in parts {
        if part["type"] == "text" {
            let text = part["text"]
                .as_str()
                .ok_or(QueueServiceError::InvalidInput)?;
            total += text.chars().count();
            retained |= !text.trim().is_empty();
        } else {
            retained = true;
        }
    }
    if !retained {
        return Err(TextEdit("Enter a message or keep an attachment."));
    }
    check_text_length(total)?;
    Ok(true)
}
