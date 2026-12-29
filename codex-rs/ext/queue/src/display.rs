//! Project a stored input onto its displayed text without owning attachment bodies.

use std::collections::HashMap;

use crate::QueueServiceError;
use crate::QueuedItem;
use codex_core::QueuedDaybreak;
use codex_protocol::models::ImageDetail;
use codex_protocol::turn_input::TurnInput;
use codex_protocol::user_input::TextElement;
use codex_protocol::user_input::UserInput;
use codex_thread_store::QueuedUserSubmissionRecord;
use serde::Deserialize;

pub type QueuedItemText = QueuedText<false>;

pub struct QueuedText<const ATTACHMENT_NAMES: bool> {
    pub id: String,
    pub parts: Vec<String>,
}

#[derive(Deserialize)]
enum Payload<'a> {
    UserInput {
        #[serde(borrow)]
        content: Vec<BorrowedPart<'a>>,
        #[serde(rename = "client_id")]
        _client_id: &'a str,
        #[serde(default, rename = "responsesapi_client_metadata")]
        _metadata: HashMap<&'a str, &'a str>,
        #[serde(default, rename = "client_turn_id")]
        _turn: &'a str,
        #[serde(default, rename = "daybreak", deserialize_with = "present_daybreak")]
        _daybreak: Option<QueuedDaybreak>,
    },
}

fn present_daybreak<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<QueuedDaybreak>, D::Error> {
    QueuedDaybreak::deserialize(d).map(Some)
}

#[derive(Deserialize)]
struct BorrowedPart<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    text: Option<String>,
    name: Option<String>,
    path: Option<&'a str>,
    image_url: Option<&'a str>,
    audio_url: Option<&'a str>,
    file_id: Option<&'a str>,
    #[serde(rename = "detail")]
    _detail: Option<ImageDetail>,
    #[serde(default)]
    text_elements: Vec<TextElement>,
}

impl BorrowedPart<'_> {
    fn text(self, attachment_names: bool) -> Option<String> {
        match self.kind {
            "text" if attachment_names && self.text_elements.is_empty() => {
                self.text.map(codex_protocol::queue_display::file_label)
            }
            "text" => self.text,
            "image" if self.image_url.or(self.file_id).is_some() => Some("[Image]".into()),
            "audio" if self.audio_url.or(self.file_id).is_some() => Some("[Audio]".into()),
            "local_image" if self.path.is_some() => Some("[Image]".into()),
            "local_audio" if self.path.is_some() => Some("[Audio]".into()),
            "skill" | "mention" if self.path.is_some() => self.name,
            _ => None,
        }
    }
}

impl<const ATTACHMENT_NAMES: bool> TryFrom<QueuedUserSubmissionRecord>
    for QueuedText<ATTACHMENT_NAMES>
{
    type Error = QueueServiceError;

    fn try_from(row: QueuedUserSubmissionRecord) -> Result<Self, Self::Error> {
        if let Ok(Payload::UserInput { content, .. }) = serde_json::from_str(&row.payload)
            && let Some(parts) = content
                .into_iter()
                .map(|input| input.text(ATTACHMENT_NAMES))
                .collect()
        {
            return Ok(Self { id: row.id, parts });
        }
        // Escaped borrowed fields and unusual records use the full decoder.
        let row = QueuedItem::try_from(row)?;
        let TurnInput::UserInput {
            content,
            client_id: Some(_),
        } = row.input
        else {
            return Err(QueueServiceError::InvalidInput);
        };
        let parts = content
            .into_iter()
            .map(|part| {
                Ok(match part {
                    UserInput::Text {
                        text,
                        text_elements,
                    } if ATTACHMENT_NAMES && text_elements.is_empty() => {
                        codex_protocol::queue_display::file_label(text)
                    }
                    UserInput::Text { text, .. } => text,
                    UserInput::Image { .. } | UserInput::LocalImage { .. } => "[Image]".into(),
                    UserInput::Audio { .. } | UserInput::LocalAudio { .. } => "[Audio]".into(),
                    UserInput::Skill { name, .. } | UserInput::Mention { name, .. } => name,
                    _ => return Err(QueueServiceError::InvalidInput),
                })
            })
            .collect::<Result<_, _>>()?;
        Ok(Self { id: row.id, parts })
    }
}
