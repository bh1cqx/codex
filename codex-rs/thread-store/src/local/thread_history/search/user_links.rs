//! Preserve literal user text outside inline Markdown links in saved search.

use std::borrow::Cow;
use std::ops::Range;

use pulldown_cmark::Event;
use pulldown_cmark::LinkType;
use pulldown_cmark::Parser;
use pulldown_cmark::Tag;
use pulldown_cmark::TagEnd;
use serde::Serialize;

pub(super) fn user_link_labels(source: Cow<'_, str>) -> Cow<'_, str> {
    let mut text = String::new();
    if visit_label_parts(&source, false, |_, value| text.push_str(value)) && !text.trim().is_empty()
    {
        Cow::Owned(text)
    } else {
        source
    }
}

/// A replacement in the literal user text. Both offsets count UTF-16 code units.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct UserSearchEdit {
    pub start: usize,
    pub end: usize,
    pub text: String,
}

/// Map an unannotated prompt to its searchable text without returning link destinations.
pub fn user_search_edits(source: &str) -> Vec<UserSearchEdit> {
    let mut edits = Vec::new();
    let (mut previous_byte, mut utf16) = (0, 0);
    let mut visible = false;
    visit_label_parts(source, true, |span, value| {
        let gap = &source[previous_byte..span.start];
        if !gap.is_empty() {
            let end = utf16 + gap.encode_utf16().count();
            edits.push(UserSearchEdit {
                start: utf16,
                end,
                text: String::new(),
            });
            utf16 = end;
        }
        let literal = &source[span.clone()];
        let end = utf16 + literal.encode_utf16().count();
        if literal != value {
            edits.push(UserSearchEdit {
                start: utf16,
                end,
                text: value.to_owned(),
            });
        }
        utf16 = end;
        previous_byte = span.end;
        visible = visible || !value.trim().is_empty();
    });
    if !visible {
        edits.clear();
    }
    edits
}

fn visit_label_parts(
    source: &str,
    code_spans: bool,
    mut keep: impl FnMut(Range<usize>, &str),
) -> bool {
    if !source.contains("](") {
        return false;
    }
    let mut copied = 0;
    let mut events = Parser::new(source).into_offset_iter();
    while let Some((event, link)) = events.next() {
        if !matches!(
            event,
            Event::Start(Tag::Link {
                link_type: LinkType::Inline,
                ..
            })
        ) {
            continue;
        }
        keep(copied..link.start, &source[copied..link.start]);
        for (event, span) in events.by_ref() {
            match event {
                Event::End(TagEnd::Link) => break,
                Event::Code(value) if code_spans => code_parts(source, span, &value, &mut keep),
                Event::Text(value) | Event::Code(value) | Event::InlineHtml(value) => {
                    keep(span, &value)
                }
                Event::SoftBreak | Event::HardBreak => keep(span, "\n"),
                _ => {}
            }
        }
        copied = link.end;
    }
    if copied == 0 {
        return false;
    }
    keep(copied..source.len(), &source[copied..]);
    true
}

fn code_parts(
    source: &str,
    span: Range<usize>,
    value: &str,
    keep: &mut impl FnMut(Range<usize>, &str),
) {
    let ticks = source[span.clone()]
        .bytes()
        .take_while(|b| *b == b'`')
        .count();
    let inner = span.start + ticks..span.end - ticks;
    let literal = &source[inner.clone()];
    if let Some(offset) = literal.find(value) {
        let start = inner.start + offset;
        keep(start..start + value.len(), value);
        return;
    }
    // The parser can also remove container prefixes from multiline code.
    let normalized = literal.replace(['\r', '\n'], " ");
    let pad = usize::from(
        normalized
            .strip_prefix(' ')
            .and_then(|s| s.strip_suffix(' '))
            == Some(value),
    );
    if normalized.get(pad..normalized.len() - pad) != Some(value) {
        keep(inner, value);
        return;
    }
    let start = inner.start + pad;
    let end = inner.end - pad;
    let mut pos = start;
    for (offset, _) in source[start..end].match_indices(['\r', '\n']) {
        let newline = start + offset;
        keep(pos..newline, &source[pos..newline]);
        pos = newline + 1;
        keep(newline..pos, " ");
    }
    keep(pos..end, &source[pos..end]);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn edits_reconstruct_only_visible_link_labels_at_utf16_offsets() {
        for (source, expected) in [
            (
                "🎣 [**calm bay**](https://example.org/p(a(b)) \"notes\") — calm bay.",
                "🎣 calm bay — calm bay.",
            ),
            (
                "See [river [bend] guide](path) then river [bend] guide.",
                "See river [bend] guide then river [bend] guide.",
            ),
            (
                "[brisk *blue* &amp; ` reef `](<map page> 'notes')",
                "brisk blue & reef",
            ),
            ("[a  \nb\\\nc](p)", "a\nb\nc"),
            ("[`one\ntwo\r\nthree`](p)", "one two  three"),
            ("[` one\ntwo `](p)", "one two"),
            ("[b&#x1F30A;c](p)", "b🌊c"),
            (
                "An example `[x](literal)` and [x](hidden).",
                "An example `[x](literal)` and x.",
            ),
            (
                "~~~\n[x](literal)\n~~~\n\n[x](hidden)",
                "~~~\n[x](literal)\n~~~\n\nx",
            ),
            ("[](/only)", "[](/only)"),
        ] {
            let mut units: Vec<_> = source.encode_utf16().collect();
            let edits = user_search_edits(source);
            assert!(edits.windows(2).all(|pair| pair[0].end <= pair[1].start));
            for edit in edits.into_iter().rev() {
                units.splice(edit.start..edit.end, edit.text.encode_utf16());
            }
            assert_eq!(String::from_utf16(&units).unwrap(), expected, "{source:?}");
            assert_eq!(user_link_labels(Cow::Borrowed(source)), expected);
        }
        let edits = user_search_edits("🎣 [&amp;](p)");
        assert_eq!(
            (edits[1].start, edits[1].end, edits[1].text.as_str()),
            (4, 9, "&")
        );
    }
}
