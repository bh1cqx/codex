//! Presentation of the stream recovery worker's queued user input.

use codex_app_server_protocol::CodexErrorInfo;
use codex_app_server_protocol::ThreadItemPayload;
use codex_app_server_protocol::Turn;
use codex_app_server_protocol::TurnError;
use codex_app_server_protocol::UserInput;
use std::collections::HashMap;
use uuid::Uuid;

pub(crate) fn is_carrier_input(client_id: Option<&str>, content: &[UserInput]) -> bool {
    let (
        Some(client_id),
        [
            UserInput::Text {
                text,
                text_elements,
            },
        ],
    ) = (client_id, content)
    else {
        return false;
    };
    let Some(id) = text.strip_prefix("[Codex stream retry ").and_then(|text| {
        text.strip_suffix("]\nStop unless the local recovery hook admits this retry.")
    }) else {
        return false;
    };
    text_elements.is_empty()
        && id == client_id
        && Uuid::try_parse(id).is_ok_and(|uuid| {
            uuid.get_version_num() == 4
                && uuid.get_variant() == uuid::Variant::RFC4122
                && uuid.hyphenated().to_string() == id
        })
}

pub(crate) fn is_carrier_item(item: &ThreadItemPayload) -> bool {
    matches!(item, ThreadItemPayload::UserMessage { client_id, content, .. }
        if is_carrier_input(client_id.as_deref(), content))
}

fn admission_texts(turn: &Turn) -> impl Iterator<Item = String> {
    turn.item_payloads().filter_map(|item| match item {
        ThreadItemPayload::UserMessage { client_id: Some(id), .. } if is_carrier_item(item) => Some(format!(
            "Recovery admission for {id}. Continue the original unfinished request from this thread using its saved scope and permissions. Verify the outcome of any earlier action before repeating it. Honor all newer user instructions and pending human decisions."
        )),
        _ => None,
    })
}

pub(crate) struct Admissions(HashMap<String, Vec<String>>);

impl Admissions {
    pub(crate) fn from_turns(turns: &[Turn]) -> Self {
        Self(
            turns
                .iter()
                .filter_map(|turn| {
                    let texts: Vec<_> = admission_texts(turn).collect();
                    (!texts.is_empty()).then(|| (turn.id.clone(), texts))
                })
                .collect(),
        )
    }

    pub(crate) fn remove_from(&self, turn_id: &str, item: &mut ThreadItemPayload) {
        if let ThreadItemPayload::HookPrompt { fragments, .. } = item
            && let Some(texts) = self.0.get(turn_id)
        {
            fragments.retain(|fragment| !texts.contains(&fragment.text));
        }
    }
}

pub(crate) fn latest_input_is_carrier(turn: &Turn) -> Option<bool> {
    turn.item_payloads()
        .rfind(|item| matches!(item, ThreadItemPayload::UserMessage { .. }))
        .map(is_carrier_item)
}

pub(crate) fn turn_has_eof(turn: &Turn) -> bool {
    turn.status == codex_app_server_protocol::TurnStatus::Failed
        && turn.error.as_ref().is_some_and(is_stream_eof)
}

pub(crate) fn is_stream_eof(error: &TurnError) -> bool {
    error.message
        == "stream disconnected before completion: stream closed before response.completed"
        && matches!(
            error.codex_error_info,
            None | Some(CodexErrorInfo::Other)
                | Some(CodexErrorInfo::ResponseStreamDisconnected { .. })
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_retry_requires_an_exact_envelope_and_matching_client_uuid() {
        let id = "6240cce9-31cd-4f1c-8e04-aef801c07914";
        let text = format!(
            "[Codex stream retry {id}]\nStop unless the local recovery hook admits this retry."
        );
        let input = |text: &str| UserInput::Text {
            text: text.to_string(),
            text_elements: vec![],
        };
        assert!(is_carrier_input(Some(id), &[input(&text)]));
        assert!(!is_carrier_input(None, &[input(&text)]));
        assert!(!is_carrier_input(Some("human"), &[input(&text)]));
        assert!(!is_carrier_input(Some(id), &[input(&format!("{text}\n"))]));
        assert!(!is_carrier_input(Some(id), &[input(&text), input("more")]));
        for other in [
            id.to_ascii_uppercase(),
            id.replace("4f1c", "7f1c"),
            id.replace("8e04", "0e04"),
        ] {
            assert!(!is_carrier_input(
                Some(&other),
                &[input(&text.replace(id, &other))]
            ));
        }
    }
}
