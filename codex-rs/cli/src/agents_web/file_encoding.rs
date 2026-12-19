//! Decode bounded local file previews and identify matching Git worktree encodings.

use serde::Deserialize;
use serde::Serialize;
use std::borrow::Cow;
use std::ops::Range;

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

pub(super) struct TextWindow<'a> {
    pub text: Cow<'a, str>,
    pub range: Range<u64>,
    pub starts_mid_line: bool,
    pub ends_mid_line: bool,
}

pub(super) fn preview_text(
    bytes: &[u8],
    limit: usize,
    size: Option<u64>,
    hint: Option<Encoding>,
) -> Option<(TextWindow<'_>, Encoding)> {
    use Encoding::*;

    let bom = match bytes {
        [0xff, 0xfe, ..] => Some(Utf16Le),
        [0xfe, 0xff, ..] => Some(Utf16Be),
        _ => None,
    };
    let encoding = match hint {
        None => bom.unwrap_or(Utf8),
        Some(Utf16) if bytes.is_empty() => Utf8,
        Some(Utf16) => bom?,
        Some(Utf16LeBom) => bom.unwrap_or(Utf16Le),
        Some(Utf16Le | Utf16Be) if bom.is_some() => return None,
        Some(encoding) => encoding,
    };
    let end = limit.min(bytes.len()) as u64;
    Some((
        preview_text_window(bytes, 0, 0..end, size, encoding)?,
        encoding,
    ))
}

/// Decode whole scalars within an on-disk range. The buffer includes its boundary context.
pub(super) fn preview_text_window(
    bytes: &[u8],
    base: u64,
    range: Range<u64>,
    size: Option<u64>,
    encoding: Encoding,
) -> Option<TextWindow<'_>> {
    use Encoding::*;
    let cut = usize::try_from(range.start.checked_sub(base)?).ok()?;
    let end = usize::try_from(range.end.checked_sub(base)?).ok()?;
    let start = match encoding {
        _ if cut == 0 || cut == bytes.len() => cut,
        Utf8 if bytes.get(cut)? & 0xc0 == 0x80 => {
            let lead = bytes[..cut].iter().rposition(|b| b & 0xc0 != 0x80)?;
            let scalar = bytes[lead..bytes.len().min(lead + 4)]
                .utf8_chunks()
                .next()?
                .valid()
                .chars()
                .next()?;
            let next = lead + scalar.len_utf8();
            (next > cut).then_some(next)?
        }
        Utf16Le | Utf16Be => {
            let decode = if encoding == Utf16Le {
                u16::from_le_bytes
            } else {
                u16::from_be_bytes
            };
            let unit = |at: usize| Some(decode(*bytes.get(at..)?.first_chunk()?));
            let word = cut & !1;
            let lead = if (0xdc00..=0xdfff).contains(&unit(word)?) {
                word.checked_sub(2)?
            } else {
                word
            };
            if lead < cut {
                let (pairs, _) = bytes[lead..].as_chunks::<2>();
                let scalar = char::decode_utf16(pairs.iter().take(2).copied().map(decode))
                    .next()?
                    .ok()?;
                let next = lead + 2 * scalar.len_utf16();
                (next > cut).then_some(next)?
            } else {
                cut
            }
        }
        Utf8 | Latin1 => cut,
        Utf16 | Utf16LeBom => return None,
    };
    let bom = match (base, encoding, bytes) {
        (0, Utf8, [0xef, 0xbb, 0xbf, ..]) => 3,
        (0, Utf16Le, [0xff, 0xfe, ..]) | (0, Utf16Be, [0xfe, 0xff, ..]) => 2,
        _ => 0,
    };
    let data_start = if start == 0 && end >= bom { bom } else { start };
    let (text, used) = decode_text(
        bytes.get(data_start..)?,
        end.checked_sub(data_start)?,
        size,
        encoding,
    )?;
    let starts_mid_line = if base == 0 && start <= bom {
        false
    } else {
        let before = bytes.get(..start)?;
        !match encoding {
            Utf8 | Latin1 => before.ends_with(b"\n"),
            Utf16Le => before.ends_with(b"\n\x00"),
            Utf16Be => before.ends_with(b"\x00\n"),
            Utf16 | Utf16LeBom => return None,
        }
    };
    let range = base + start as u64..base + (data_start + used) as u64;
    let ends_mid_line = size.is_none_or(|size| range.end < size)
        && if text.is_empty() {
            starts_mid_line
        } else {
            !text.ends_with('\n')
        };
    Some(TextWindow {
        text,
        range,
        starts_mid_line,
        ends_mid_line,
    })
}

fn decode_text(
    bytes: &[u8],
    limit: usize,
    size: Option<u64>,
    encoding: Encoding,
) -> Option<(Cow<'_, str>, usize)> {
    use Encoding::*;
    let end = limit.min(bytes.len());
    // A byte budget can end between the two bytes of a UTF-16 code unit.
    let mut end = if matches!(encoding, Utf16Le | Utf16Be) {
        end & !1
    } else {
        end
    };
    let prefix = bytes.get(..end)?;
    let text: Cow<'_, str> = match encoding {
        Utf8 => {
            let text = match std::str::from_utf8(prefix) {
                Ok(text) => text,
                Err(e) if end < bytes.len() && e.error_len().is_none() => {
                    end = e.valid_up_to();
                    std::str::from_utf8(&prefix[..end]).ok()?
                }
                Err(_) => return None,
            };
            text.into()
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
            if size.is_some_and(|n| !n.is_multiple_of(2)) || !remainder.is_empty() {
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
                end -= 2;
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
    Some((text, end))
}
