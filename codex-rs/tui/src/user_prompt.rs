//! Combines model-visible context with the user request while preserving transcript rendering.

use codex_app_server_protocol::ByteRange;
use codex_app_server_protocol::ImageReference;
use codex_app_server_protocol::TextElement;
use codex_app_server_protocol::UserInput;
use codex_protocol::models::local_audio_label_text;
use codex_protocol::models::local_image_label_text;
use std::collections::HashSet;

// Context precedes this delimiter so transcript rendering across Codex surfaces can show the user's request.
pub(crate) const REQUEST_HEADING: &str = "## My request for Codex:";

/// Return the byte offset of our heading so other context can be added without
/// mistaking a heading in the user's prompt or IDE selection for the delimiter.
pub(crate) fn apply_prompt_context_to_user_input(
    context_text: &str,
    items: &mut Vec<UserInput>,
) -> usize {
    let prefix = format!("{context_text}\n{REQUEST_HEADING}\n");
    if let Some(text_index) = items
        .iter()
        .position(|item| matches!(item, UserInput::Text { .. }))
    {
        // Prefix the existing text item in place so image and text items keep
        // the same relative order they had in the user's original submission.
        let item = std::mem::replace(
            &mut items[text_index],
            UserInput::Text {
                text: String::new(),
                text_elements: Vec::new(),
            },
        );
        let UserInput::Text {
            text,
            text_elements,
        } = item
        else {
            unreachable!("position matched a text item");
        };
        items[text_index] = prefixed_text_input(prefix, text, text_elements);
    } else {
        items.insert(
            0,
            UserInput::Text {
                text: prefix,
                text_elements: Vec::new(),
            },
        );
    }
    context_text.len() + 1
}

pub(crate) fn extract_prompt_request_with_offset(message: &str) -> (&str, usize) {
    let Some((before_request, request)) = message.rsplit_once(REQUEST_HEADING) else {
        return (message, 0);
    };

    let request_start = before_request.len() + REQUEST_HEADING.len();
    let trimmed_request = request.trim();
    let leading_trimmed_len = request.len() - request.trim_start().len();
    (trimmed_request, request_start + leading_trimmed_len)
}

/// Render recorded inputs in their received order without retaining attachment payloads.
pub(crate) fn recorded_prompt_text(items: &[UserInput]) -> Option<String> {
    if !items.iter().any(|part| {
        matches!(
            part,
            UserInput::Audio { .. }
                | UserInput::LocalAudio { .. }
                | UserInput::Image {
                    image: ImageReference::File { .. },
                    ..
                }
        )
    }) {
        return None;
    }

    let mut caption = String::new();
    let mut placeholders = Vec::new();
    for part in items {
        if let UserInput::Text {
            text,
            text_elements,
        } = part
        {
            for element in text_elements {
                let range = &element.byte_range;
                if let Some(slice) = text.get(range.start..range.end) {
                    placeholders.push((
                        caption.len() + range.start..caption.len() + range.end,
                        element.placeholder().unwrap_or(slice),
                    ));
                }
            }
            caption.push_str(text);
        }
    }
    let (request, mut skip) = extract_prompt_request_with_offset(&caption);
    let placeholders: HashSet<_> = placeholders
        .into_iter()
        .filter_map(|(range, label)| {
            (range.start >= skip && range.end <= skip + request.len()).then_some(label)
        })
        .collect();
    let mut remaining = request.len();
    let mut audio = 0;
    let mut images = 0;
    let mut text = String::new();
    let mut after_attachment = false;
    for part in items {
        let caption_part = matches!(part, UserInput::Text { .. });
        let value = match part {
            UserInput::Text {
                text,
                text_elements,
            } => {
                let start = skip.min(text.len());
                skip -= start;
                let end = start + remaining.min(text.len() - start);
                remaining -= end - start;
                if start == end {
                    continue;
                }
                let visible = &text[start..end];
                let elements = text_elements
                    .iter()
                    .filter(|e| start <= e.byte_range.start && e.byte_range.end <= end)
                    .cloned()
                    .map(|element| {
                        let mut element: codex_protocol::user_input::TextElement = element.into();
                        element.byte_range.start -= start;
                        element.byte_range.end -= start;
                        element
                    })
                    .collect();
                let (visible, _) = crate::task_mentions::decode_mention_links(visible, elements);
                crate::async_question_reply::display_text(&visible).unwrap_or(visible)
            }
            UserInput::Audio { .. } | UserInput::LocalAudio { .. } => {
                audio += 1;
                local_audio_label_text(audio)
            }
            UserInput::Image { .. } | UserInput::LocalImage { .. } => {
                images += 1;
                let label = local_image_label_text(images);
                if placeholders.contains(label.as_str()) {
                    continue;
                }
                label
            }
            UserInput::Skill { .. } | UserInput::Mention { .. } => continue,
        };
        if (after_attachment || !caption_part)
            && !text.is_empty()
            && !text.ends_with('\n')
            && !value.starts_with('\n')
        {
            text.push('\n');
        }
        text.push_str(&value);
        after_attachment = !caption_part;
    }
    Some(text)
}

fn prefixed_text_input(prefix: String, text: String, text_elements: Vec<TextElement>) -> UserInput {
    let prefix_len = prefix.len();
    UserInput::Text {
        text: format!("{prefix}{text}"),
        text_elements: text_elements
            .into_iter()
            .map(|element| {
                let range = element.byte_range.clone();
                TextElement::new(
                    ByteRange {
                        start: range.start + prefix_len,
                        end: range.end + prefix_len,
                    },
                    element.placeholder().map(str::to_string),
                )
            })
            .collect(),
    }
}

#[cfg(test)]
#[path = "user_prompt_tests.rs"]
mod tests;
