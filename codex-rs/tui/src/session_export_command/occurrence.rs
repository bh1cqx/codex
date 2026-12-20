//! Export one search result using the inclusive turn cursor returned with its message.

use super::ExportBoundary;
use super::full_turn_page;
use super::history_boundary;
use super::load_selected_items;
use super::same_history_build;
use super::show_raw_reasoning;
use crate::app::transcript_export::render_saved_transcript_range;
use crate::app_server_session::AppServerSession;
use crate::session_find_command::nth_occurrence;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::Thread;
use codex_app_server_protocol::ThreadHistoryMode;
use codex_app_server_protocol::ThreadSearchOccurrence;
use codex_app_server_protocol::ThreadSearchRole;
use codex_app_server_protocol::ThreadTurnsListPage;
use codex_app_server_protocol::Turn;
use codex_app_server_protocol::TurnItemsView;
use codex_protocol::ThreadId;
use color_eyre::eyre::Result;
use color_eyre::eyre::WrapErr;
use color_eyre::eyre::ensure;
use color_eyre::eyre::eyre;
use std::collections::HashSet;
use std::num::NonZeroUsize;

const CHANGED: &str = "The saved search match changed during export. Search again.";

pub(crate) async fn export_occurrence(
    server: &mut AppServerSession,
    thread: &Thread,
    query: &str,
    role: Option<ThreadSearchRole>,
    ordinal: NonZeroUsize,
) -> Result<String> {
    let id = ThreadId::from_string(&thread.id).wrap_err("invalid saved session ID")?;
    let before = history_boundary(server, id).await?;
    let hit = nth_occurrence(server, thread, query, role, ordinal).await?;
    let (turns, index) = matched_turn(server, id, thread.history_mode, &hit, &before).await?;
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
            && history_boundary(server, id).await? == before,
        CHANGED
    );
    let raw = show_raw_reasoning(server, thread).await?;
    render_saved_transcript_range(id, thread.cwd.as_path(), turns, raw, index..index + 1)
        .map_err(|message| eyre!(message))
}

async fn matched_turn(
    server: &mut AppServerSession,
    id: ThreadId,
    mode: ThreadHistoryMode,
    hit: &ThreadSearchOccurrence,
    boundary: &ExportBoundary,
) -> Result<(Vec<Turn>, usize)> {
    let cursor = &hit.turn_cursor;
    let page: ThreadTurnsListPage<Vec<Turn>> = server
        .read_turns_page(id, Some(cursor.clone()), 1, TurnItemsView::NotLoaded)
        .await?;
    let [mut anchor] = <[Turn; 1]>::try_from(page.data).map_err(|_| eyre!(CHANGED))?;
    ensure!(
        anchor.id == hit.turn_id
            && page.backwards_cursor.as_ref() == Some(cursor)
            && page.items_revision == boundary.page.items_revision,
        CHANGED
    );

    let independent = boundary.has_review_history == Some(false);
    if independent
        && mode == ThreadHistoryMode::Paginated
        && load_selected_items(server, id, &mut anchor).await?
    {
        return Ok((vec![anchor], 0));
    }

    let mut turns = Vec::new();
    let mut index = 0;
    let mut compact = true;
    let same_build = same_history_build(server);
    // Earlier review markers and recovery inputs on either side can change the selected Markdown.
    for (direction, mut next) in [
        (
            SortDirection::Desc,
            page.next_cursor.filter(|_| !independent),
        ),
        (SortDirection::Asc, Some(cursor.clone())),
    ] {
        let mut seen = HashSet::new();
        while let Some(start) = next {
            ensure!(
                !start.is_empty() && seen.insert(start.clone()),
                "Invalid saved history cursor."
            );
            let limit = if independent { 1 } else { usize::MAX };
            let page = full_turn_page(
                server,
                id,
                Some(&start),
                direction,
                limit,
                same_build,
                &mut compact,
            )
            .await?;
            ensure!(!page.data.is_empty(), CHANGED);
            if direction == SortDirection::Asc && seen.len() == 1 {
                ensure!(page.backwards_cursor.as_ref() == Some(cursor), CHANGED);
            }
            turns.extend(page.data);
            next = page.next_cursor.filter(|_| !independent);
        }
        if direction == SortDirection::Desc {
            turns.reverse();
            index = turns.len();
        }
    }
    let selected = turns.get(index).ok_or_else(|| eyre!(CHANGED))?;
    ensure!(
        selected.id == anchor.id
            && selected.started_at == anchor.started_at
            && selected.status == anchor.status
            && selected.completed_at == anchor.completed_at
            && selected.client_turn_id == anchor.client_turn_id
            && selected.root_turn_id == anchor.root_turn_id
            && (independent
                || turns.last().map(|t| &t.id) == boundary.page.data.first().map(|t| &t.id)),
        CHANGED
    );
    Ok((turns, index))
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
