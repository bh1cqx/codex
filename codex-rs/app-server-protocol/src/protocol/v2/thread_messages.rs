use super::SortDirection;
use super::TextElement;
use super::ThreadItemOutputDeferral;
use super::ThreadItemPayload;
use super::Turn;
use super::TurnStatus;
use super::UserInput;
use crate::JsonSchema;
use crate::TS;
use codex_utils_path_uri::LegacyAppPathString;
use serde::Deserialize;
use serde::Serialize;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadReadMetadataParams {
    pub thread_id: String,
    /// Return an unnamed thread's preview only when it matches this label exactly after trimming.
    #[ts(optional = nullable)]
    pub expected_label: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadPrepareReconnectParams {
    pub thread_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadPrepareReconnectResponse {
    pub ready: bool,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSavedMembershipParams {
    pub thread_id: String,
    /// Check whether a saved parent can reopen attached side conversations.
    #[ts(optional = nullable)]
    pub include_side_workspace: Option<bool>,
    /// Include the latest saved reply after confirming the session is still visible.
    #[ts(optional = nullable)]
    pub include_latest_reply: Option<bool>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSavedMembershipResponse {
    pub visible: bool,
    /// Scoped workspace feature state when requested for a visible saved parent.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub side_workspace_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub latest_reply: Option<SavedReplyPreview>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct SavedReplyPreview {
    /// Null when a visible session has no available saved reply.
    pub message: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadLatestCommandCwdParams {
    pub thread_id: String,
}

impl ThreadLatestCommandCwdParams {
    pub const TURN_LIMIT: u32 = 8;
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadLatestCommandCwdResponse {
    /// The latest recorded absolute command directory in the newest eight visible turns.
    pub cwd: Option<LegacyAppPathString>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export_to = "v2/")]
pub struct ThreadWorktreeReadParams {
    pub thread_id: String,
    /// Require an active main session in the current account's catalog.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub current_account_only: Option<bool>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export_to = "v2/")]
pub struct ThreadWorktreeReadLinkedParams {
    /// The active main session named in the link.
    pub thread_id: String,
    /// Read this saved side chat after checking its current main session and account.
    #[ts(optional = nullable)]
    pub side_thread_id: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadWorktreeReadResponse {
    pub worktree: Option<SessionWorktree>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct SessionWorktree {
    pub path: LegacyAppPathString,
    pub branch: Option<String>,
    pub source: SessionWorktreeSource,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub enum SessionWorktreeSource {
    Session,
    Command,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadFirstPromptParams {
    pub thread_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadFirstPromptResponse {
    pub message: Option<String>,
}

impl ThreadFirstPromptResponse {
    pub fn text_preview(text: &str) -> Option<String> {
        let label = codex_protocol::queue_display::file_preview_alias(text);
        let text = label
            .as_deref()
            .unwrap_or_else(|| codex_protocol::protocol::strip_user_message_prefix(text));
        Some(text.lines().next()?.chars().take(240).collect())
    }

    pub fn from_item(item: &ThreadItemPayload) -> Option<String> {
        let ThreadItemPayload::UserMessage { content, .. } = item else {
            return None;
        };
        content.iter().find_map(|part| match part {
            UserInput::Text { text, .. } => Self::text_preview(text),
            UserInput::Image { .. } | UserInput::LocalImage { .. } => Some("[Image]".to_owned()),
            UserInput::Audio { .. } | UserInput::LocalAudio { .. } => Some("[Audio]".to_owned()),
            UserInput::Skill { .. } | UserInput::Mention { .. } => None,
        })
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadLatestReplyParams {
    pub thread_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadLatestReplyResponse {
    /// Up to 4096 Unicode scalar values of the newest nonempty saved assistant message,
    /// followed by an ellipsis when truncated.
    pub message: Option<String>,
}

impl ThreadLatestReplyResponse {
    pub fn excerpt(text: String) -> String {
        Self::truncated_excerpt(&text).unwrap_or(text)
    }

    pub fn truncated_excerpt(text: &str) -> Option<String> {
        if text.len() <= 4096 {
            return None;
        }
        let (end, _) = text.char_indices().nth(4096)?;
        Some(format!("{}…", &text[..end]))
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadTurnsMessagesParams {
    pub thread_id: String,
    /// A turn page cursor, including the inclusive cursor of a saved search occurrence.
    #[ts(optional = nullable)]
    pub cursor: Option<String>,
    #[ts(optional = nullable)]
    pub limit: Option<u32>,
    #[ts(optional = nullable)]
    pub sort_direction: Option<SortDirection>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadTurnsMessagesResponse {
    pub data: Vec<ThreadMessageTurn>,
    pub next_cursor: Option<String>,
    pub backwards_cursor: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadMessageTurn {
    pub id: String,
    pub status: TurnStatus,
    #[ts(type = "number | null")]
    pub started_at: Option<i64>,
    pub items: Vec<ThreadMessageItem>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(tag = "type", export_to = "v2/")]
pub enum ThreadMessageItem {
    #[serde(rename_all = "camelCase")]
    #[ts(rename_all = "camelCase")]
    UserMessage {
        id: String,
        client_id: Option<String>,
        content: Vec<ThreadMessageInput>,
    },
    AgentMessage {
        id: String,
        text: String,
    },
}

/// Saved prompt parts needed for a transcript, without attachment bodies or file paths.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(tag = "type", export_to = "v2/")]
pub enum ThreadMessageInput {
    Text {
        text: String,
        #[serde(default)]
        text_elements: Vec<TextElement>,
    },
    Image {},
    LocalImage {},
    Audio {},
    LocalAudio {},
    Skill {
        name: String,
    },
    Mention {
        name: String,
    },
}

impl From<Turn> for ThreadMessageTurn {
    fn from(turn: Turn) -> Self {
        Self {
            id: turn.id,
            status: turn.status,
            started_at: turn.started_at,
            items: turn
                .items
                .into_iter()
                .filter_map(|item| match item.payload {
                    ThreadItemPayload::UserMessage {
                        id,
                        client_id,
                        content,
                    } => Some(ThreadMessageItem::UserMessage {
                        id,
                        client_id,
                        content: content.into_iter().map(ThreadMessageInput::from).collect(),
                    }),
                    ThreadItemPayload::AgentMessage { id, text, .. } => {
                        Some(ThreadMessageItem::AgentMessage { id, text })
                    }
                    _ => None,
                })
                .collect(),
        }
    }
}

impl From<UserInput> for ThreadMessageInput {
    fn from(input: UserInput) -> Self {
        match input {
            UserInput::Text {
                text,
                text_elements,
            } => Self::Text {
                text,
                text_elements,
            },
            UserInput::Image { .. } => Self::Image {},
            UserInput::LocalImage { .. } => Self::LocalImage {},
            UserInput::Audio { .. } => Self::Audio {},
            UserInput::LocalAudio { .. } => Self::LocalAudio {},
            UserInput::Skill { name, .. } => Self::Skill { name },
            UserInput::Mention { name, .. } => Self::Mention { name },
        }
    }
}

impl ThreadItemOutputDeferral {
    pub const MESSAGE_PREFIX_CHARS: usize = 256;

    pub fn defer_message_text(&self, item: &mut ThreadItemPayload) -> bool {
        if self.message_text
            && let Some((text, end)) = Self::message_prefix(item)
        {
            text.truncate(end);
            return true;
        }
        false
    }

    /// Stores a bounded preview only when it saves at least one SQLite page of message text.
    pub fn message_preview_json(
        item: &mut ThreadItemPayload,
        original_len: usize,
    ) -> serde_json::Result<Option<String>> {
        const PAGE_BYTES: usize = 4096;
        if original_len <= PAGE_BYTES {
            return Ok(None);
        }
        let Some((text, end)) = Self::message_prefix(item) else {
            return Ok(None);
        };
        if text.len() - end < PAGE_BYTES {
            return Ok(None);
        }
        let prefix = text[..end].to_owned();
        let original = std::mem::replace(text, prefix);
        let mut bytes = [0; PAGE_BYTES];
        let mut rest = &mut bytes[..];
        let written = serde_json::to_writer(&mut rest, &item);
        *Self::plain_message_text(item)
            .expect("same message shape")
            .0 = original;
        match written {
            Ok(()) => {
                let len = PAGE_BYTES - rest.len();
                Ok(Some(
                    String::from_utf8(bytes[..len].to_vec()).expect("JSON is UTF-8"),
                ))
            }
            Err(err) if err.io_error_kind() == Some(std::io::ErrorKind::WriteZero) => Ok(None),
            Err(err) => Err(err),
        }
    }

    fn plain_message_text(item: &mut ThreadItemPayload) -> Option<(&mut String, bool)> {
        match item {
            ThreadItemPayload::AgentMessage { text, .. } => Some((text, false)),
            ThreadItemPayload::UserMessage { content, .. } => match content.as_mut_slice() {
                [
                    UserInput::Text {
                        text,
                        text_elements,
                    },
                ] if text_elements.is_empty() => Some((text, true)),
                _ => None,
            },
            _ => None,
        }
    }

    fn message_prefix(item: &mut ThreadItemPayload) -> Option<(&mut String, usize)> {
        let (text, prompt) = Self::plain_message_text(item)?;
        // The web projection needs one more character to distinguish a prefix from a complete message.
        let (end, _) = text.char_indices().nth(Self::MESSAGE_PREFIX_CHARS + 1)?;
        let prefix = &text[..end];
        if prompt {
            if Self::ends_question_reply(text)
                || Self::ends_question_reply(prefix)
                || !prefix.chars().any(Self::has_catalog_text)
                || codex_protocol::queue_display::file_preview_alias(text).is_some()
            {
                return None;
            }
        } else if prefix.contains(":codex-followup[") {
            return None;
        }
        Some((text, end))
    }

    pub fn has_catalog_text(c: char) -> bool {
        c == '\u{0085}' || (!c.is_whitespace() && c != '\u{feff}')
    }

    pub fn ends_question_reply(text: &str) -> bool {
        text.trim_end_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
            .ends_with("</send_user_message_question_reply>")
    }
}

#[cfg(test)]
mod tests {
    use super::ThreadLatestReplyResponse;

    #[test]
    fn first_prompt_uses_the_first_displayable_part_and_strips_one_context_prefix() {
        use super::ThreadFirstPromptResponse;
        use serde_json::json;

        let text = format!(
            "{}## My request for Codex:   label ## My request for Codex: again   \r\nmore",
            "🧵".repeat(500)
        );
        for (parts, expected) in [
            (
                json!([{"type":"text","text":" \n "},{"type":"text","text":text}]),
                Some("label ## My request for Codex: again   "),
            ),
            (
                json!([{"type":"localImage","path":"/tmp/image"},{"type":"text","text":"caption"}]),
                Some("[Image]"),
            ),
            (
                json!([{"type":"localAudio","path":"/tmp/audio"}]),
                Some("[Audio]"),
            ),
            (
                json!([{"type":"mention","name":"note","path":"note"}]),
                None,
            ),
        ] {
            let item =
                serde_json::from_value(json!({"type":"userMessage","id":"u","content":parts}))
                    .unwrap();
            assert_eq!(
                ThreadFirstPromptResponse::from_item(&item).as_deref(),
                expected
            );
        }
        let text = "🧵".repeat(241);
        assert_eq!(
            ThreadFirstPromptResponse::text_preview(&text),
            Some("🧵".repeat(240))
        );
        let name = r#"Field notes, "東京".docx"#;
        let path = format!(
            "/{}/attachments/prompt-{}/{name}",
            "a".repeat(200),
            "01".repeat(32)
        );
        let file = format!("Attached file {}", json!(path));
        assert_eq!(
            ThreadFirstPromptResponse::text_preview(&file).as_deref(),
            Some(name)
        );
    }

    #[test]
    fn preview_json_bounds_metadata_and_preserves_escaped_messages() {
        for note in [
            "quoted \" and \u{0000}".to_owned(),
            "\u{0001}".repeat(60_000),
        ] {
            let mut item: super::ThreadItemPayload = serde_json::from_value(serde_json::json!({
                "type": "agentMessage", "id": "answer",
                "text": "🧵\0\n\"".repeat(2_000),
                "questions": [{"title": note}],
            }))
            .unwrap();
            let original = item.clone();
            let size = serde_json::to_vec(&item).unwrap().len();
            let saved =
                super::ThreadItemOutputDeferral::message_preview_json(&mut item, size).unwrap();
            assert_eq!(item, original);
            if note.len() > 4096 {
                assert!(saved.is_none());
            } else {
                let mut expected = original;
                let opts = super::ThreadItemOutputDeferral {
                    command_execution: false,
                    mcp_tool_call: false,
                    message_text: true,
                };
                assert!(opts.defer_message_text(&mut expected));
                assert_eq!(saved.unwrap(), serde_json::to_string(&expected).unwrap());
            }
        }
    }

    #[test]
    fn latest_reply_excerpt_ends_at_a_unicode_scalar_boundary() {
        let text = "𐐀".repeat(4095) + "\0";
        assert_eq!(ThreadLatestReplyResponse::excerpt(text.clone()), text);
        assert_eq!(
            ThreadLatestReplyResponse::excerpt(text.clone() + "more"),
            text + "…"
        );
    }
}
