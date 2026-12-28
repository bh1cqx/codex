use super::SortDirection;
use super::TextElement;
use super::ThreadItemOutputDeferral;
use super::ThreadItemPayload;
use super::Turn;
use super::TurnStatus;
use super::UserInput;
use crate::JsonSchema;
use crate::TS;
use serde::Deserialize;
use serde::Serialize;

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
    pub fn excerpt(mut text: String) -> String {
        if let Some((end, _)) = text.char_indices().nth(4096) {
            text.truncate(end);
            text.push('…');
        }
        text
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
        if !self.message_text {
            return false;
        }
        let (text, prompt) = match item {
            ThreadItemPayload::AgentMessage { text, .. } => (text, false),
            ThreadItemPayload::UserMessage { content, .. } => {
                let [
                    UserInput::Text {
                        text,
                        text_elements,
                    },
                ] = content.as_mut_slice()
                else {
                    return false;
                };
                if !text_elements.is_empty() {
                    return false;
                }
                (text, true)
            }
            _ => return false,
        };
        // The web projection needs one more character to distinguish a prefix from a complete message.
        let Some((end, _)) = text.char_indices().nth(Self::MESSAGE_PREFIX_CHARS + 1) else {
            return false;
        };
        let prefix = &text[..end];
        if prompt {
            if Self::ends_question_reply(text)
                || Self::ends_question_reply(prefix)
                || !prefix.chars().any(Self::has_catalog_text)
            {
                return false;
            }
        } else if prefix.contains(":codex-followup[") {
            return false;
        }
        text.truncate(end);
        true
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
    fn latest_reply_excerpt_ends_at_a_unicode_scalar_boundary() {
        let text = "𐐀".repeat(4095) + "\0";
        assert_eq!(ThreadLatestReplyResponse::excerpt(text.clone()), text);
        assert_eq!(
            ThreadLatestReplyResponse::excerpt(text.clone() + "more"),
            text + "…"
        );
    }
}
