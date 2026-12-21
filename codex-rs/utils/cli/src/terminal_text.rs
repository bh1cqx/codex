//! Sanitize untrusted text before displaying it in a terminal.

use std::borrow::Cow;
use std::ops::Range;

/// Strip CSI formatting, OSC 8 hyperlink markup, and controls except tabs and newlines.
pub fn sanitize_terminal_text(text: Cow<'_, str>) -> Cow<'_, str> {
    match text {
        Cow::Borrowed(text) => sanitize_borrowed(text, |_| {}),
        Cow::Owned(mut text) => match sanitize_borrowed(&text, |_| {}) {
            Cow::Owned(sanitized) => Cow::Owned(sanitized),
            Cow::Borrowed(retained) => {
                if retained.is_empty() {
                    text.clear();
                } else if retained.len() != text.len() {
                    // Cannot underflow because retained is a subslice of text.
                    // I'd normally assert that here but this crate denies
                    // clippy::expect_used.
                    let start = retained.as_ptr().addr() - text.as_ptr().addr();
                    let end = start + retained.len();

                    // Truncate before draining because truncate is constant
                    // time while drain is linear in the size of the receiver.
                    text.truncate(end);
                    drop(text.drain(..start));
                }
                Cow::Owned(text)
            }
        },
    }
}

/// Map a UTF-8 byte range to the text retained by the terminal sanitizer.
pub fn sanitize_terminal_text_with_range(
    text: &str,
    range: Range<usize>,
) -> (Cow<'_, str>, Range<usize>) {
    let mut visible = 0..0;
    let sanitized = sanitize_borrowed(text, |span| {
        let offset = span.as_ptr().addr() - text.as_ptr().addr();
        visible.start += range.start.saturating_sub(offset).min(span.len());
        visible.end += range.end.saturating_sub(offset).min(span.len());
    });
    (sanitized, visible)
}

fn sanitize_borrowed(text: &str, mut keep: impl FnMut(&str)) -> Cow<'_, str> {
    let mut remaining = Some(text);
    let mut spans = std::iter::from_fn(move || {
        let current = remaining.take()?;
        let Some(index) = current.find(|ch: char| ch.is_control() && !matches!(ch, '\n' | '\t'))
        else {
            return Some(current);
        };
        let (prefix, control) = current.split_at(index);
        remaining = if let Some(sequence) = control
            .strip_prefix("\x1b[")
            .or_else(|| control.strip_prefix('\u{9b}'))
        {
            sequence
                .split_once(|ch: char| ('@'..='~').contains(&ch))
                .map(|(_, tail)| tail)
        } else if let Some(link) = control
            .strip_prefix("\x1b]8;")
            .or_else(|| control.strip_prefix("\u{9d}8;"))
        {
            // Both the opening and closing OSC 8 commands end with BEL or ST.
            // Leave the visible text between them (including literal URLs) intact.
            link.char_indices().find_map(|(index, ch)| match ch {
                '\x07' | '\u{9c}' => Some(&link[index + ch.len_utf8()..]),
                '\x1b' => link[index..].strip_prefix("\x1b\\"),
                _ => None,
            })
        } else {
            control.split_once(char::is_control).map(|(_, tail)| tail)
        };
        Some(prefix)
    })
    .filter(|span| !span.is_empty())
    .inspect(|span| keep(span));

    let first = spans.next().unwrap_or_default();
    let Some(second) = spans.next() else {
        return Cow::Borrowed(first);
    };

    Cow::Owned([first, second].into_iter().chain(spans).fold(
        String::with_capacity(text.len()),
        |mut acc, span| {
            acc.push_str(span);
            acc
        },
    ))
}
