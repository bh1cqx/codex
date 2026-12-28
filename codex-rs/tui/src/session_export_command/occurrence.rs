//! Export one search result using the inclusive turn cursor returned with its message.

use super::history_boundary;
use super::show_raw_reasoning;
use super::turn_at_cursor;
use crate::app::transcript_export::render_saved_transcript_range;
use crate::app_server_session::AppServerSession;
use crate::session_find_command::SavedOccurrenceFilter;
use crate::session_find_command::nth_occurrence;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::Thread;
use codex_app_server_protocol::ThreadSearchOccurrence;

use codex_protocol::ThreadId;
use color_eyre::eyre::Result;
use color_eyre::eyre::WrapErr;
use color_eyre::eyre::ensure;
use color_eyre::eyre::eyre;
use std::num::NonZeroUsize;

const CHANGED: &str = "The saved search match changed during export. Search again.";

pub(crate) async fn export_occurrence(
    server: &mut AppServerSession,
    thread: &Thread,
    query: &str,
    filter: SavedOccurrenceFilter<'_>,
    direction: SortDirection,
    ordinal: NonZeroUsize,
) -> Result<String> {
    let id = ThreadId::from_string(&thread.id).wrap_err("invalid saved session ID")?;
    let before = history_boundary(server, id, thread.history_mode).await?;
    let hit = nth_occurrence(server, thread, query, filter, direction, ordinal).await?;
    let (turns, index) = turn_at_cursor(
        server,
        id,
        thread.history_mode,
        &hit.turn_cursor,
        &hit.turn_id,
        &before,
    )
    .await?;
    let selected = &turns[index];
    let mut items = selected
        .items
        .iter()
        .filter(|item| item.id() == hit.item_id);
    ensure!(
        selected.id == hit.turn_id
            && items.next().is_some_and(|item| {
                codex_thread_store::message_search_text(&item.payload).is_some_and(
                    |(role, text)| {
                        hit.role.is_none_or(|expected| role == expected)
                            && contains_excerpt(&text, &hit)
                    },
                )
            })
            && items.next().is_none()
            && history_boundary(server, id, thread.history_mode).await? == before,
        CHANGED
    );
    let raw = show_raw_reasoning(server, thread, std::slice::from_ref(selected)).await?;
    render_saved_transcript_range(id, thread.cwd.as_path(), turns, raw, index..index + 1)
        .map_err(|message| eyre!(message))
}

fn contains_excerpt(text: &str, hit: &ThreadSearchOccurrence) -> bool {
    crate::session_find_command::snippet_match_bytes(hit).is_some_and(|matched| {
        codex_thread_store::search_excerpt_matches(text, &hit.snippet, matched)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use codex_app_server_protocol::ThreadSearchTextRange;

    #[test]
    fn clipped_search_context_must_still_belong_to_the_selected_message() {
        let hit = |snippet: &str| {
            let before = snippet.find("tide").unwrap();
            let start = snippet[..before].encode_utf16().count() as u32;
            ThreadSearchOccurrence {
                turn_id: "t".into(),
                item_id: "i".into(),
                role: None,
                snippet: snippet.into(),
                snippet_match_range: ThreadSearchTextRange {
                    start,
                    end: start + 4,
                },
                turn_cursor: "anchor".into(),
            }
        };
        for (snippet, edited) in [
            ("... tide", "new tide"),
            ("tide ...", "tide changed"),
            ("... 🌊tide ...", "before 🌊tide after"),
        ] {
            assert!(contains_excerpt(snippet, &hit(snippet)));
            assert!(!contains_excerpt(edited, &hit(snippet)));
        }
        let left = "🌊".repeat(49);
        let right = "🐚".repeat(96);
        for (prefix, suffix) in [("... ", ""), ("", " ..."), ("... ", " ...")] {
            let body = format!("{left}tide{right}");
            let hit = hit(&format!("{prefix}{body}{suffix}"));
            let before = if prefix.is_empty() { "" } else { "before" };
            let after = if suffix.is_empty() { "" } else { "after" };
            assert!(contains_excerpt(&format!("{before}{body}{after}"), &hit));
            assert!(!contains_excerpt(&body, &hit));
        }
    }
}
