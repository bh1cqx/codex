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
    // Block quotes and list indentation can disappear between words in multiline code.
    let separators = [' ', '\t', '\r', '\n', '>'];
    let words = literal.split(separators).filter(|word| !word.is_empty());
    if !words
        .clone()
        .eq(value.split(separators).filter(|word| !word.is_empty()))
    {
        keep(inner, value);
        return;
    }
    let mut raw = inner.start;
    let mut shown = 0;
    for word in words {
        let start = inner.end - source[raw..inner.end].trim_start_matches(separators).len();
        let at = value.len() - value[shown..].trim_start_matches(separators).len();
        keep_code_separator(source, raw..start, &value[shown..at], keep);
        raw = start + word.len();
        keep(start..raw, word);
        shown = at + word.len();
    }
    keep_code_separator(source, raw..inner.end, &value[shown..], keep);
}

fn keep_code_separator(
    source: &str,
    span: Range<usize>,
    projected: &str,
    keep: &mut impl FnMut(Range<usize>, &str),
) {
    let raw = &source[span.clone()];
    if raw.ends_with(projected) {
        keep(span.end - projected.len()..span.end, projected);
    } else if raw.starts_with(projected) {
        keep(span.start..span.start + projected.len(), projected);
    } else if raw.len() == projected.len()
        && raw
            .bytes()
            .zip(projected.bytes())
            .all(|(a, b)| a == b || (matches!(a, b'\r' | b'\n') && b == b' '))
    {
        for index in 0..projected.len() {
            keep(
                span.start + index..span.start + index + 1,
                &projected[index..index + 1],
            );
        }
    } else {
        keep(span, projected);
    }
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
        let quoted = "> [`tide\n> blue\n> reef`](p)";
        let edits = user_search_edits(quoted);
        assert_eq!(user_link_labels(Cow::Borrowed(quoted)), "> tide blue reef");
        for word in ["tide", "blue", "reef"] {
            let start = quoted.find(word).unwrap();
            assert!(
                edits
                    .iter()
                    .all(|edit| edit.end <= start || start + word.len() <= edit.start)
            );
        }
        let edits = user_search_edits("🎣 [&amp;](p)");
        assert_eq!(
            (edits[1].start, edits[1].end, edits[1].text.as_str()),
            (4, 9, "&")
        );
    }
}
