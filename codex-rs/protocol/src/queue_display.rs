//! Display stored prompt files in compact queue listings.

use codex_utils_path_uri::LegacyAppPathString;

/// Display a generated prompt-file reference by its basename in compact lists.
pub fn file_label(text: String) -> String {
    let Some(json) = text.strip_prefix("Attached file ") else {
        return text;
    };
    if !json.starts_with('"') || !json.ends_with('"') {
        return text;
    }
    let Ok(path) = serde_json::from_str::<LegacyAppPathString>(json) else {
        return text;
    };
    let Some(convention) = path.infer_absolute_path_convention() else {
        return text;
    };
    let mut parts = convention.path_segments(path.as_str()).rev();
    let (Some(name), Some(directory), Some("attachments")) =
        (parts.next(), parts.next(), parts.next())
    else {
        return text;
    };
    let Some(hash) = directory.strip_prefix("prompt-") else {
        return text;
    };
    if hash.len() == 64
        && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        && !name.trim().is_empty()
        && !matches!(name, "." | "..")
        && name.len() <= 255
        && !name.contains('\\')
        && !name.chars().any(char::is_control)
    {
        name.to_owned()
    } else {
        text
    }
}
