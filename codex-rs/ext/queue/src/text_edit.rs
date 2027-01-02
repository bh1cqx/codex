use super::QueueServiceError;
use super::QueuedItemService;
use super::check_text_length;
use codex_protocol::ThreadId;
use codex_protocol::queue_display::uploaded_filename;
use codex_thread_store::QueuedUserSubmissionRecord;
use serde::Deserialize;
use serde_json::value::RawValue;
use sha2::Digest;
use sha2::Sha256;
use std::borrow::Cow;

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
        let Some(updated) = replace_text(&row.payload, part, &text)? else {
            return Ok(false);
        };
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

#[derive(Deserialize)]
struct Payload<'a> {
    #[serde(borrow, rename = "UserInput")]
    user: Input<'a>,
}

#[derive(Deserialize)]
struct Input<'a> {
    #[serde(borrow)]
    content: Vec<&'a RawValue>,
}

#[derive(Deserialize)]
struct Kind<'a> {
    #[serde(borrow, rename = "type")]
    name: Cow<'a, str>,
}

#[derive(Deserialize)]
struct Text<'a> {
    #[serde(borrow)]
    text: &'a RawValue,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Editable<'a> {
    #[serde(borrow, rename = "type")]
    _kind: Cow<'a, str>,
    #[serde(borrow, rename = "text")]
    _text: &'a RawValue,
    #[serde(default, rename = "text_elements")]
    _elements: [(); 0],
}

fn replace_text(
    payload: &str,
    part: Option<u32>,
    replacement: &str,
) -> Result<Option<String>, QueueServiceError> {
    use QueueServiceError::TextEdit;
    let n = part.unwrap_or(1);
    if n == 0 {
        return Err(TextEdit("Text part numbers start at 1."));
    }
    let mut editable_count = 0;
    let mut retained = false;
    let mut total = 0;
    let mut selected = None;
    let parsed: Payload = serde_json::from_str(payload)?;
    for raw in parsed.user.content {
        if serde_json::from_str::<Kind>(raw.get())?.name != "text" {
            retained = true;
            continue;
        }
        let token = serde_json::from_str::<Text>(raw.get())?.text.get();
        let original: String = serde_json::from_str(token)?;
        let editable = serde_json::from_str::<Editable>(raw.get()).is_ok()
            && uploaded_filename(&original).is_none();
        let value = if editable {
            editable_count += 1;
            if editable_count == n {
                selected = Some((token, original == replacement));
                replacement
            } else {
                &original
            }
        } else {
            &original
        };
        total += value.chars().count();
        retained |= !value.trim().is_empty();
    }
    let (token, unchanged) =
        selected.ok_or(TextEdit("There is no editable text at that part number."))?;
    if part.is_none() && editable_count > 1 {
        return Err(TextEdit(
            "This prompt has several editable text parts. Choose one with --part N, starting at 1.",
        ));
    }
    if unchanged {
        return Ok(None);
    }
    if !retained {
        return Err(TextEdit("Enter a message or keep an attachment."));
    }
    check_text_length(total)?;
    let encoded = serde_json::to_string(replacement)?;
    // RawValue borrows the exact token in payload. Preserve all other bytes.
    let start = token.as_ptr() as usize - payload.as_ptr() as usize;
    let mut updated = String::with_capacity(payload.len() - token.len() + encoded.len());
    updated.push_str(&payload[..start]);
    updated.push_str(&encoded);
    updated.push_str(&payload[start + token.len()..]);
    Ok(Some(updated))
}
