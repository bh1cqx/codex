//! Complete, Markdown-preserving conversation exports.

use std::io;
use std::io::Write;
use std::num::NonZeroUsize;
use std::ops::Range;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Context;
use cap_fs_ext::DirExt;
use cap_fs_ext::MetadataExt;
use cap_std::fs::Dir;
use codex_app_server_client::TypedRequestError;
use codex_app_server_protocol::PatchChangeKind;
use codex_app_server_protocol::ThreadImageRef;
use codex_app_server_protocol::ThreadItemPayload;
use codex_app_server_protocol::Turn;
use codex_app_server_protocol::TurnItemsView;
use codex_app_server_protocol::TurnStatus;
use codex_protocol::ThreadId;
use serde_json::Value;

use super::App;
use crate::app_event::TranscriptExportDestination;
use crate::app_server_session::AppServerSession;
use crate::app_server_session::HistoryHydrationScope;
use crate::app_server_session::IncompleteExport;
use crate::app_server_session::is_history_pagination_unsupported;
use crate::history_cell::AgentMarkdownCell;
use crate::history_cell::HistoryCell;
use crate::history_cell::PlainHistoryCell;
use crate::history_cell::ProposedPlanCell;
use crate::history_cell::ReasoningSummaryCell;
use crate::history_cell::SessionInfoCell;
use crate::history_cell::UserHistoryCell;
use crate::history_cell::raw_lines_from_source;
use crate::legacy_core::config::Config;
use crate::thread_transcript::RawReasoningVisibility;
use crate::thread_transcript::thread_items_to_transcript_cells;

impl App {
    pub(super) async fn export_transcript(
        &mut self,
        tui: &mut crate::tui::Tui,
        app_server: &mut AppServerSession,
        destination: TranscriptExportDestination,
        loaded_only: bool,
    ) -> Result<(), String> {
        let thread_id = self
            .chat_widget
            .thread_id()
            .ok_or_else(|| "No active conversation to export.".to_string())?;
        let visibility = if self.config.show_raw_agent_reasoning {
            RawReasoningVisibility::Visible
        } else {
            RawReasoningVisibility::Hidden
        };
        let running = self.chat_widget.is_user_turn_pending_or_running();
        if running && !loaded_only {
            return Err(
                "A turn started. Wait for it to finish to export the full conversation.".into(),
            );
        }
        let markdown = if loaded_only {
            render_markdown_transcript(
                self.chat_widget
                    .live_export_snapshot(&self.transcript_cells),
            )?
        } else {
            load_export_transcript(
                app_server,
                thread_id,
                visibility,
                Some(&self.config),
                &self.transcript_cells,
            )
            .await?
        };
        let path = match destination {
            TranscriptExportDestination::Clipboard => {
                let result = tui.copy_transcript_selection(
                    &markdown,
                    crate::clipboard_copy::CopyFormat::PlainText,
                );
                if running {
                    self.chat_widget.show_selection_copy_result(result);
                } else {
                    self.chat_widget.show_copy_result("conversation", result);
                }
                return Ok(());
            }
            TranscriptExportDestination::File(path) => {
                let cwd = if self.app_server_target.uses_remote_workspace() {
                    self.launch_cwd.as_path()
                } else {
                    self.chat_widget.config_ref().cwd.as_path()
                };
                match write_transcript(cwd, &path, &markdown)? {
                    SaveOutcome::Saved(path) => path,
                    SaveOutcome::AlreadyExists(conflict) => {
                        self.chat_widget
                            .show_transcript_export_conflict(conflict, loaded_only);
                        return Ok(());
                    }
                }
            }
            TranscriptExportDestination::ReplaceFile(conflict) => {
                conflict.replace(&markdown).map_err(|error| {
                    format!("could not replace {}: {error}", conflict.path.display())
                })?;
                conflict.path
            }
        };
        let what = if loaded_only {
            "loaded conversation"
        } else {
            "conversation"
        };
        self.chat_widget
            .add_command_feedback(Ok(format!("Saved {what} to {}", path.display())));
        Ok(())
    }
}

pub(super) async fn load_export_transcript(
    app_server: &mut AppServerSession,
    thread_id: ThreadId,
    visibility: RawReasoningVisibility,
    config: Option<&Config>,
    visible_transcript: &[Arc<dyn HistoryCell>],
) -> Result<String, String> {
    let mut thread = app_server
        .thread_read(thread_id, /*include_turns*/ false)
        .await
        .map_err(|error| format!("could not load conversation: {error}"))?;
    if thread.ephemeral {
        return render_markdown_transcript(visible_transcript);
    }
    if let Err(error) = app_server
        .hydrate_initial_thread_history(
            &mut thread,
            /*turn_cursor*/ None,
            /*item_cursor*/ None,
            /*config*/ None,
            /*local_settings*/ None,
            HistoryHydrationScope::Export,
        )
        .await
    {
        if matches!(
            error.downcast_ref::<TypedRequestError>(),
            Some(TypedRequestError::Server { source, .. })
                if is_history_pagination_unsupported(source)
        ) {
            let allow_excerpt = !error.is::<IncompleteExport>();
            let full = |turn: &Turn| turn.items_view == TurnItemsView::Full;
            match app_server
                .thread_read(thread_id, /*include_turns*/ true)
                .await
            {
                Ok(legacy)
                    if !legacy.turns.is_empty()
                        && (allow_excerpt || legacy.turns.iter().all(full)) =>
                {
                    thread = legacy
                }
                _ if allow_excerpt => return render_markdown_transcript(visible_transcript),
                _ => return Err(format!("could not load conversation history: {error}")),
            }
        } else {
            return Err(format!("could not load conversation history: {error}"));
        }
    }
    saved_markdown(
        thread_id,
        thread.cwd.as_path(),
        0..thread.turns.len(),
        thread.turns,
        visibility,
        config,
    )
}

/// Decode a full saved turn that may contain media references instead of inline bytes.
pub fn decode_saved_export_turn(mut row: Value) -> anyhow::Result<Turn> {
    let id = row["id"]
        .as_str()
        .context("Missing saved turn ID.")?
        .to_owned();
    if let Some(items) = row.get_mut("items").and_then(Value::as_array_mut) {
        for item in items {
            project_saved_export_media(&id, item)?;
        }
    }
    serde_json::from_value(row).context("Could not read the saved turn contents.")
}

/// Restore the renderer’s media labels from a saved history response.
pub fn project_saved_export_media(turn: &str, item: &mut Value) -> anyhow::Result<()> {
    let id = item["id"]
        .as_str()
        .context("Missing saved item ID.")?
        .to_owned();
    let check = |reference: Value, index: usize| -> anyhow::Result<()> {
        let image: ThreadImageRef =
            serde_json::from_value(reference).context("Invalid saved image reference.")?;
        anyhow::ensure!(
            image.turn_id == turn && image.item_id == id && usize::try_from(image.index)? == index,
            "Unexpected saved image reference."
        );
        Ok(())
    };
    // The Markdown formatter uses the attachment count and generated-image status, without raster bytes.
    if item["type"] == "userMessage" {
        if let Some(parts) = item.get_mut("content").and_then(Value::as_array_mut) {
            for (index, part) in parts.iter_mut().enumerate() {
                if part["type"] == "image"
                    && let Some(reference) = part.get_mut("imageRef")
                {
                    check(reference.take(), index)?;
                    part["url"] = Value::String(String::new());
                } else if part["type"] == "audio"
                    && part.as_object().is_some_and(|fields| fields.len() == 1)
                {
                    part["url"] = Value::String(String::new());
                }
            }
        }
    } else if item["type"] == "imageGeneration"
        && let Some(reference) = item.get_mut("imageRef")
    {
        check(reference.take(), 0)?;
        item["result"] = Value::String(String::new());
    }
    Ok(())
}

/// Renders saved turns with the same Markdown and visibility rules as the terminal export.
pub fn render_saved_transcript(
    thread_id: ThreadId,
    cwd: &Path,
    turns: Vec<Turn>,
    show_raw_reasoning: bool,
) -> Result<String, String> {
    render_saved_transcript_with_limit(thread_id, cwd, turns, show_raw_reasoning, None)
}

/// Apply transcript visibility over the supplied history before rendering its latest saved turns.
pub fn render_saved_transcript_with_limit(
    thread_id: ThreadId,
    cwd: &Path,
    turns: Vec<Turn>,
    show_raw_reasoning: bool,
    last_turns: Option<NonZeroUsize>,
) -> Result<String, String> {
    render_saved_transcript_selection(
        thread_id,
        cwd,
        turns,
        show_raw_reasoning,
        last_turns.map_or(
            SavedTranscriptSelection::All,
            SavedTranscriptSelection::Last,
        ),
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SavedTranscriptSelection<'a> {
    All,
    Last(NonZeroUsize),
    Turn(&'a str),
}

impl<'a> SavedTranscriptSelection<'a> {
    pub fn new(
        last_turns: Option<NonZeroUsize>,
        turn_id: Option<&'a str>,
    ) -> Result<Self, &'static str> {
        match (last_turns, turn_id) {
            (Some(_), Some(_)) => Err("Choose either one turn or a latest-turn count."),
            (None, Some(id))
                if id.trim().is_empty()
                    || id.chars().count() > 512
                    || id.chars().any(char::is_control) =>
            {
                Err("Invalid saved turn ID.")
            }
            (None, Some(id)) => Ok(Self::Turn(id)),
            (Some(count), None) => Ok(Self::Last(count)),
            (None, None) => Ok(Self::All),
        }
    }

    /// Resolve the selection against saved turn IDs in their supplied order.
    pub fn range(self, turns: &[Turn]) -> Result<Range<usize>, String> {
        match self {
            Self::All => Ok(0..turns.len()),
            Self::Last(count) => Ok(turns.len().saturating_sub(count.get())..turns.len()),
            Self::Turn(id) => {
                let index = turns
                    .iter()
                    .position(|turn| turn.id == id)
                    .ok_or("No saved turn matches that ID.")?;
                if turns[index + 1..].iter().any(|turn| turn.id == id) {
                    return Err("The saved turn ID is ambiguous.".to_string());
                }
                Ok(index..index + 1)
            }
        }
    }
}

pub fn render_saved_transcript_selection(
    thread_id: ThreadId,
    cwd: &Path,
    turns: Vec<Turn>,
    show_raw_reasoning: bool,
    selection: SavedTranscriptSelection<'_>,
) -> Result<String, String> {
    let range = selection.range(&turns)?;
    render_saved_transcript_range(thread_id, cwd, turns, show_raw_reasoning, range)
}

pub(crate) fn render_saved_transcript_range(
    thread_id: ThreadId,
    cwd: &Path,
    turns: Vec<Turn>,
    show_raw_reasoning: bool,
    range: Range<usize>,
) -> Result<String, String> {
    let visibility = if show_raw_reasoning {
        RawReasoningVisibility::Visible
    } else {
        RawReasoningVisibility::Hidden
    };
    saved_markdown(thread_id, cwd, range, turns, visibility, None)
}

fn saved_markdown(
    thread_id: ThreadId,
    cwd: &Path,
    range: Range<usize>,
    turns: Vec<Turn>,
    visibility: RawReasoningVisibility,
    config: Option<&Config>,
) -> Result<String, String> {
    let cells = visible_export_turns(turns)
        .skip(range.start)
        .take(range.len())
        .flat_map(|(turn, outcome)| {
            turn.items
                .into_iter()
                .flat_map(|item| {
                    if let Some(cell) = export_activity_cell(&item.payload) {
                        vec![Arc::new(cell) as Arc<dyn HistoryCell>]
                    } else {
                        thread_items_to_transcript_cells(
                            Some(thread_id),
                            cwd,
                            [item.payload],
                            visibility,
                            config,
                        )
                    }
                })
                .chain(outcome)
        });
    render_markdown_transcript(cells)
}

fn turn_outcome_cell(turn: &Turn) -> Option<Arc<dyn HistoryCell>> {
    let message = match turn.status {
        TurnStatus::Failed => "Turn failed",
        TurnStatus::Interrupted => "Turn interrupted",
        _ => return None,
    };
    if crate::stream_retry::latest_input_is_carrier(turn) == Some(true)
        && turn
            .error
            .as_ref()
            .is_some_and(crate::stream_retry::is_stream_eof)
    {
        return None;
    }
    let mut lines = vec![message.into()];
    if let Some(detail) = turn
        .error
        .as_ref()
        .map(|error| crate::history_cell::sanitize_user_text(error.message.as_str().into()))
        && !detail.trim().is_empty()
        && detail.trim() != message
    {
        lines.extend(raw_lines_from_source(&detail));
    }
    Some(Arc::new(PlainHistoryCell::new(lines)))
}

fn export_activity_cell(item: &ThreadItemPayload) -> Option<PlainHistoryCell> {
    let lines = match item {
        ThreadItemPayload::FileChange {
            changes, status, ..
        } => {
            let mut lines =
                vec![format!("file changes: {status:?} · {} changes", changes.len()).into()];
            for change in changes {
                let action = match change.kind {
                    PatchChangeKind::Add => "Add",
                    PatchChangeKind::Delete => "Delete",
                    PatchChangeKind::Update { .. } => "Update",
                };
                lines.push(format!("{action}: {}", change.display_label(None)).into());
                lines.extend(
                    change
                        .diff_body()
                        .lines()
                        .map(|line| line.to_string().into()),
                );
            }
            lines
        }
        ThreadItemPayload::McpToolCall {
            server,
            tool,
            status,
            arguments,
            result,
            error,
            ..
        } => {
            let mut lines =
                vec![format!("mcp tool: {server}/{tool}({arguments}) · {status:?}").into()];
            if let Some(result) = result {
                for content in &result.content {
                    match serde_json::from_value::<rmcp::model::ContentBlock>(content.clone()) {
                        Ok(rmcp::model::ContentBlock::Text(text)) => {
                            lines.extend(raw_lines_from_source(&text.text));
                        }
                        Ok(rmcp::model::ContentBlock::Image(_)) => {
                            lines.push("Returned image".into());
                        }
                        Ok(rmcp::model::ContentBlock::Audio(_)) => {
                            lines.push("<audio content>".into());
                        }
                        Ok(rmcp::model::ContentBlock::Resource(_)) => {
                            let uri = content
                                .pointer("/resource/uri")
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or("<unknown embedded resource>");
                            lines.push(format!("embedded resource: {uri}").into());
                        }
                        Ok(rmcp::model::ContentBlock::ResourceLink(link)) => {
                            lines.push(format!("link: {}", link.uri).into());
                        }
                        _ => lines.push(content.to_string().into()),
                    }
                }
                if let Some(content) = &result.structured_content {
                    lines.push(format!("structured result: {content}").into());
                }
            }
            if let Some(error) = error {
                lines.extend(raw_lines_from_source(&format!("error: {}", error.message)));
            }
            lines
        }
        _ => return None,
    };
    Some(PlainHistoryCell::new(lines))
}

fn visible_export_turns(
    turns: Vec<Turn>,
) -> impl Iterator<Item = (Turn, Option<Arc<dyn HistoryCell>>)> {
    let admissions = crate::stream_retry::Admissions::from_turns(&turns);
    let mut review_mode = false;
    let mut hidden_nested_review = false;
    let mut history = turns.into_iter().peekable();
    std::iter::from_fn(move || {
        let mut turn = history.next()?;
        let outcome = turn_outcome_cell(&turn);
        let hide_next = history
            .peek()
            .is_some_and(|next| crate::app_backtrack::is_hidden_nested_review_turn(&turn, next));
        turn.items.retain_mut(|item| {
            admissions.remove_from(&turn.id, &mut item.payload);
            match &item.payload {
                ThreadItemPayload::EnteredReviewMode { .. } => review_mode = true,
                ThreadItemPayload::ExitedReviewMode { .. } => review_mode = false,
                ThreadItemPayload::UserMessage { .. } => {
                    return !review_mode && !hidden_nested_review;
                }
                _ => {}
            }
            true
        });
        if turn.status == TurnStatus::Interrupted && !hidden_nested_review {
            review_mode = false;
        }
        hidden_nested_review = hide_next;
        Some((turn, outcome))
    })
}

fn render_markdown_transcript(
    cells: impl IntoIterator<Item = impl AsRef<dyn HistoryCell>>,
) -> Result<String, String> {
    let mut markdown = String::from("# Codex conversation\n");
    for cell in cells {
        let cell = cell.as_ref();
        let source = if let Some(reply) = cell.as_any().downcast_ref::<AgentMarkdownCell>() {
            Some(("Assistant", reply.markdown_source()))
        } else if let Some(plan) = cell.as_any().downcast_ref::<ProposedPlanCell>() {
            Some(("Plan", plan.markdown_source()))
        } else {
            cell.as_any()
                .downcast_ref::<ReasoningSummaryCell>()
                .map(|reasoning| ("Reasoning", reasoning.markdown_source().trim()))
        };
        if let Some((heading, source)) = source {
            if !source.is_empty() {
                markdown.push_str(&format!("\n## {heading}\n\n"));
                for line in source.split_terminator('\n') {
                    markdown.push_str(&crate::history_cell::sanitize_user_text(line.into()));
                    markdown.push('\n');
                }
            }
            continue;
        }
        let user = cell.as_any().downcast_ref::<UserHistoryCell>();
        let lines = if user.is_some_and(|user| user.recorded_prompt().is_some()) {
            cell.raw_lines()
        } else if let Some(user) = user {
            let (message, start) =
                crate::user_prompt::extract_prompt_request_with_offset(&user.message);
            let mut image_labels = user
                .image_labels_not_in_message(start, start + message.len())
                .peekable();
            let message = crate::history_cell::sanitize_user_text(message.into());
            let mut lines = raw_lines_from_source(&message);
            if image_labels.peek().is_some() && !lines.is_empty() {
                lines.push("".into());
            }
            lines.extend(image_labels.map(Into::into));
            lines
        } else {
            cell.raw_lines()
        };
        if lines.is_empty()
            || cell.as_any().is::<SessionInfoCell>()
            || cell.as_any().is::<PlainHistoryCell>()
                && lines.first().is_some_and(|line| {
                    let text = line.to_string();
                    [
                        "• Saved conversation to ",
                        "• Saved loaded conversation to ",
                        "• Copied conversation to clipboard",
                        "■ Export failed: ",
                        "■ Copy failed: ",
                    ]
                    .iter()
                    .any(|prefix| text.starts_with(prefix))
                        || text.strip_prefix("• ")
                            == Some(crate::clipboard_copy::UNCONFIRMED_COPY_MESSAGE)
                })
        {
            continue;
        }
        let (heading, indent) = if user.is_some() {
            ("User", false)
        } else {
            ("Activity", true)
        };
        markdown.push_str(&format!("\n## {heading}\n\n"));
        for line in lines {
            if indent {
                markdown.push_str("    ");
            }
            for span in line.spans {
                markdown.push_str(&crate::history_cell::sanitize_user_text(span.content));
            }
            markdown.push('\n');
        }
    }
    if markdown != "# Codex conversation\n" {
        Ok(markdown)
    } else {
        Err("No conversation content to export.".to_string())
    }
}

/// The resolved path and filesystem identities presented for overwrite confirmation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ExportConflict {
    pub(crate) path: PathBuf,
    directory: (u64, u64),
    file: Option<(u64, u64)>,
}

// Open each component of an already resolved path without following new symlinks.
pub(super) fn open_directory_nofollow(path: &Path) -> io::Result<Dir> {
    let mut components = path.ancestors().collect::<Vec<_>>();
    let root = components.pop().ok_or(io::ErrorKind::InvalidInput)?;
    let mut dir = Dir::open_ambient_dir(root, cap_std::ambient_authority())?;
    for component in components.into_iter().rev() {
        dir = dir.open_dir_nofollow(component.file_name().ok_or(io::ErrorKind::InvalidInput)?)?;
    }
    Ok(dir)
}

impl ExportConflict {
    pub(crate) fn new(path: &Path) -> io::Result<Self> {
        let parent = dunce::canonicalize(path.parent().ok_or(io::ErrorKind::InvalidInput)?)?;
        let name = path.file_name().ok_or(io::ErrorKind::InvalidInput)?;
        let dir = open_directory_nofollow(&parent)?;
        let directory = dir.dir_metadata()?;
        let file = dir.symlink_metadata(name)?;
        Ok(Self {
            path: parent.join(name),
            directory: (directory.dev(), directory.ino()),
            file: file.is_file().then(|| (file.dev(), file.ino())),
        })
    }

    pub(crate) fn can_replace(&self) -> bool {
        self.file.is_some()
    }

    fn replace(&self, markdown: &str) -> io::Result<()> {
        let parent = self.path.parent().ok_or(io::ErrorKind::InvalidInput)?;
        let name = self.path.file_name().ok_or(io::ErrorKind::InvalidInput)?;
        // cap-std's Windows rename and cleanup strip the verbatim prefix, which
        // would turn a UNC share into a relative path.
        #[cfg(windows)]
        if !matches!(parent.components().next(), Some(std::path::Component::Prefix(prefix))
            if matches!(prefix.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)))
        {
            return Err(io::Error::other(
                "cannot replace exports on network shares. Choose another name",
            ));
        }
        let dir = open_directory_nofollow(parent)?;
        let directory = dir.dir_metadata()?;
        if self.directory != (directory.dev(), directory.ino()) {
            return Err(io::Error::other(
                "export directory changed. Run /export again",
            ));
        }

        // Keep staging, cleanup and the atomic rename relative to the same directory handle.
        let temp = format!(".codex-export-{}", uuid::Uuid::new_v4());
        let mut options = cap_std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = dir.open_with(&temp, &options)?;
        let result = (|| {
            file.write_all(markdown.as_bytes())?;
            let target = dir.symlink_metadata(name)?;
            if !target.is_file() || self.file != Some((target.dev(), target.ino())) {
                return Err(io::Error::other(
                    "export destination changed. Run /export again",
                ));
            }
            dir.rename(&temp, &dir, name)
        })();
        if result.is_err() {
            let _ = dir.remove_file(&temp);
        }
        result
    }
}

#[derive(Debug, PartialEq)]
enum SaveOutcome {
    Saved(PathBuf),
    AlreadyExists(ExportConflict),
}

fn write_transcript(
    cwd: &Path,
    requested_path: &Path,
    markdown: &str,
) -> Result<SaveOutcome, String> {
    let path = if let Ok(relative) = requested_path.strip_prefix("~") {
        dirs::home_dir()
            .ok_or_else(|| "could not determine the home directory".to_string())?
            .join(relative)
    } else if requested_path.is_absolute() {
        requested_path.to_path_buf()
    } else {
        cwd.join(requested_path)
    };
    let parent = path.parent().unwrap_or(cwd);
    let mut file = tempfile::NamedTempFile::new_in(parent)
        .map_err(|error| format!("could not create {}: {error}", path.display()))?;
    file.write_all(markdown.as_bytes())
        .map_err(|error| format!("could not write {}: {error}", path.display()))?;
    match file.persist_noclobber(&path) {
        Ok(_) => Ok(SaveOutcome::Saved(path)),
        Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => {
            ExportConflict::new(&path)
                .map(SaveOutcome::AlreadyExists)
                .map_err(|error| format!("could not inspect {}: {error}", path.display()))
        }
        Err(error) => Err(format!("could not create {}: {error}", path.display())),
    }
}

#[cfg(test)]
#[path = "transcript_export_tests.rs"]
mod tests;
