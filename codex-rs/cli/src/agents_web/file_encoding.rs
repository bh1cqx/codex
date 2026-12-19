//! Decode bounded local file previews and identify matching Git worktree encodings.

use serde::Deserialize;
use serde::Serialize;
use std::borrow::Cow;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(super) enum Encoding {
    #[serde(skip_deserializing, rename = "utf-8")]
    Utf8,
    #[serde(rename = "utf-16")]
    Utf16,
    #[serde(rename = "utf-16le")]
    Utf16Le,
    #[serde(rename = "utf-16be")]
    Utf16Be,
    #[serde(rename = "utf-16le-bom")]
    Utf16LeBom,
    #[serde(rename = "iso-8859-1")]
    Latin1,
}

impl Encoding {
    pub(super) fn from_git(value: &str) -> Option<Self> {
        match value.to_ascii_uppercase().as_str() {
            "UTF-16" | "UTF16" => Some(Self::Utf16),
            "UTF-16LE" | "UTF16LE" => Some(Self::Utf16Le),
            "UTF-16BE" | "UTF16BE" => Some(Self::Utf16Be),
            "UTF-16LE-BOM" | "UTF16LE-BOM" => Some(Self::Utf16LeBom),
            "ISO-8859-1" | "ISO8859-1" | "ISO_8859-1" | "LATIN1" | "LATIN-1" => Some(Self::Latin1),
            _ => None,
        }
    }
}

pub(super) fn preview_text(
    bytes: &[u8],
    limit: usize,
    size: u64,
    hint: Option<Encoding>,
) -> Option<(Cow<'_, str>, Encoding)> {
    use Encoding::*;

    let bom = match bytes {
        [0xff, 0xfe, ..] => Some(Utf16Le),
        [0xfe, 0xff, ..] => Some(Utf16Be),
        _ => None,
    };
    let (encoding, skip) = match hint {
        None => bom.map_or((Utf8, 0), |order| (order, 2)),
        Some(Utf16) if bytes.is_empty() => (Utf8, 0),
        Some(Utf16) => (bom?, 2),
        Some(Utf16LeBom) => bom.map_or((Utf16Le, 0), |order| (order, 2)),
        Some(Utf16Le | Utf16Be) if bom.is_some() => return None,
        Some(encoding) => (encoding, 0),
    };
    let end = limit.min(bytes.len());
    // A byte budget can end between the two bytes of a UTF-16 code unit.
    let end = if matches!(encoding, Utf16Le | Utf16Be) {
        end & !1
    } else {
        end
    };
    let prefix = bytes.get(skip..end)?;
    let text: Cow<'_, str> = match encoding {
        Utf8 => {
            let text = match std::str::from_utf8(prefix) {
                Ok(text) => text,
                Err(e) if end < bytes.len() && e.error_len().is_none() => {
                    std::str::from_utf8(&prefix[..e.valid_up_to()]).ok()?
                }
                Err(_) => return None,
            };
            text.strip_prefix('\u{feff}').unwrap_or(text).into()
        }
        Latin1 => prefix
            .iter()
            .copied()
            .map(char::from)
            .collect::<String>()
            .into(),
        Utf16Le | Utf16Be => {
            let decode = if encoding == Utf16Le {
                u16::from_le_bytes
            } else {
                u16::from_be_bytes
            };
            let (pairs, remainder) = prefix.as_chunks::<2>();
            if !size.is_multiple_of(2) || !remainder.is_empty() {
                return None;
            }
            let mut units = pairs.iter().copied().map(decode);
            if end < bytes.len()
                && units
                    .clone()
                    .next_back()
                    .is_some_and(|u| (0xd800..=0xdbff).contains(&u))
            {
                // Omit a split scalar only after verifying its low surrogate past the byte limit.
                let next = decode(bytes.get(end..)?.first_chunk().copied()?);
                if !(0xdc00..=0xdfff).contains(&next) {
                    return None;
                }
                units.next_back();
            }
            char::decode_utf16(units)
                .collect::<Result<String, _>>()
                .ok()?
                .into()
        }
        Utf16 | Utf16LeBom => return None,
    };
    if text
        .chars()
        .any(|c| c.is_ascii_control() && !matches!(c, '\n' | '\t' | '\r' | '\x0c'))
    {
        return None;
    }
    Some((text, encoding))
}
