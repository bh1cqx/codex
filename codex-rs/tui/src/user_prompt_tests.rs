use super::extract_prompt_request_with_offset;
use pretty_assertions::assert_eq;

#[test]
fn extract_prompt_request_returns_text_after_last_delimiter() {
    let message =
        "# Context\n## My request for Codex:\nFirst\n## My request for Codex:\n  Second\n";

    assert_eq!(
        extract_prompt_request_with_offset(message),
        ("Second", message.find("Second").expect("request offset"))
    );
}

#[test]
fn recording_caption_only_supplies_images_with_visible_tagged_placeholders() {
    use codex_app_server_protocol::UserInput;
    let input = |v| serde_json::from_value::<UserInput>(v).expect("valid user input");
    let audio = input(serde_json::json!({"type":"audio","fileId":"recording"}));
    let image = input(serde_json::json!({"type":"image","fileId":"photo"}));
    let caption = |text: &str, starts: &[usize]| UserInput::Text {
        text: text.into(),
        text_elements: starts
            .iter()
            .map(|&start| {
                codex_app_server_protocol::TextElement::new(
                    codex_app_server_protocol::ByteRange {
                        start,
                        end: start + "[Image #1]".len(),
                    },
                    None,
                )
            })
            .collect(),
    };
    let literal = "Discuss [Image #1].";
    assert_eq!(
        super::recorded_prompt_text(&[caption(literal, &[]), audio.clone(), image.clone(),])
            .as_deref(),
        Some("Discuss [Image #1].\n[Audio #1]\n[Image #1]")
    );
    assert_eq!(
        super::recorded_prompt_text(&[image.clone(), audio.clone(), caption(literal, &[8]),])
            .as_deref(),
        Some("[Audio #1]\nDiscuss [Image #1].")
    );
    let hidden = "[Image #1]\n## My request for Codex:\nField notes.";
    assert_eq!(
        super::recorded_prompt_text(&[caption(hidden, &[0]), audio, image,]).as_deref(),
        Some("Field notes.\n[Audio #1]\n[Image #1]")
    );
}
