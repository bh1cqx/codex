//! Display stored prompt files in compact listings.

use std::borrow::Cow;

use codex_utils_path_uri::LegacyAppPathString;

/// Display a generated prompt-file reference by its basename in compact lists.
pub fn file_label(text: String) -> String {
    match take_file_label(&text) {
        Some((name, "")) => name,
        _ => text,
    }
}

/// Label a saved prompt whose concatenated text inputs are all uploaded files.
pub fn file_preview_label(text: &str) -> Cow<'_, str> {
    file_preview_alias(text).map_or(Cow::Borrowed(text), Cow::Owned)
}

/// Alternate searchable title for a first prompt composed entirely of uploads.
pub fn file_preview_alias(text: &str) -> Option<String> {
    let (mut label, mut remaining) = take_file_label(text)?;
    while !remaining.is_empty() {
        let (name, rest) = take_file_label(remaining)?;
        label.push_str(", ");
        label.push_str(&name);
        remaining = rest;
    }
    Some(label)
}

fn take_file_label(text: &str) -> Option<(String, &str)> {
    let json = text.strip_prefix("Attached file ")?;
    if !json.starts_with('"') {
        return None;
    }
    let mut values = serde_json::Deserializer::from_str(json).into_iter::<LegacyAppPathString>();
    let path = values.next()?.ok()?;
    let convention = path.infer_absolute_path_convention()?;
    let mut parts = convention.path_segments(path.as_str()).rev();
    let (Some(name), Some(directory), Some("attachments")) =
        (parts.next(), parts.next(), parts.next())
    else {
        return None;
    };
    let hash = directory.strip_prefix("prompt-")?;
    if hash.len() == 64
        && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        && !name.trim().is_empty()
        && !matches!(name, "." | "..")
        && name.len() <= 255
        && !name.contains('\\')
        && !name.chars().any(char::is_control)
    {
        Some((name.to_owned(), &json[values.byte_offset()..]))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn lists_concatenated_uploads_and_preserves_other_previews() {
        let prefix = format!("attachments/prompt-{}", "b1".repeat(32));
        let first = format!(
            "Attached file {}",
            json!(format!("/home/{prefix}/Notes \"東京\".docx"))
        );
        let second = format!("Attached file {}", json!(format!(r"C:\home\{prefix}\data")));
        let both = format!("{first}{second}");
        assert_eq!(file_preview_label(&both), "Notes \"東京\".docx, data");
        for text in [
            format!("{first} and {second}"),
            format!("Read {first}"),
            format!("{first}Attached file broken"),
        ] {
            assert!(matches!(file_preview_label(&text), Cow::Borrowed(value) if value == text));
        }
        assert_eq!(file_label(both.clone()), both);
    }
}
