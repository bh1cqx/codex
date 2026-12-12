//! Working tree diffs use the invoking session’s Git runner. The visible reader polls for edits.

use super::*;
use crate::backend_id::BackendId;
use crate::get_git_diff::get_git_diff;
use itertools::Itertools;
use tokio_util::task::AbortOnDropHandle;
use uuid::Uuid;

#[cfg(test)]
#[path = "diff_tests.rs"]
mod tests;

const REFRESH_INTERVAL: Duration = Duration::from_secs(2);

pub(super) struct DiffSource {
    thread: Option<ThreadId>,
    pending: Option<Pending>,
    next_refresh: Instant,
    snapshot: Option<String>,
    error: Option<String>,
}

struct Pending {
    id: Uuid,
    automatic: bool,
    _task: AbortOnDropHandle<()>,
}

async fn read_diff(
    runner: Option<WorkspaceCommandRunner>,
    cwd: PathUri,
    profile: Option<String>,
) -> Result<String, String> {
    let runner = runner.ok_or_else(|| "workspace command runner unavailable".to_owned())?;
    match get_git_diff(runner.as_ref(), &cwd.to_path_buf(), profile.as_deref()).await? {
        (true, text) => Ok(text),
        (false, _) => Ok("`/diff` — _not inside a git repository_".into()),
    }
}

impl DiffSource {
    fn request(
        &mut self,
        runner: Option<WorkspaceCommandRunner>,
        cwd: PathUri,
        profile: Option<String>,
        tx: AppEventSender,
        automatic: bool,
    ) {
        let id = Uuid::new_v4();
        let task = tokio::spawn(async move {
            let result = read_diff(runner, cwd, profile).await;
            tx.send(AppEvent::SidebarDiffLoaded {
                request: id,
                result,
            });
        });
        self.pending = Some(Pending {
            id,
            automatic,
            _task: AbortOnDropHandle::new(task),
        });
    }

    pub(super) fn status(&self) -> Option<Line<'_>> {
        if let Some(error) = &self.error {
            return Some(Line::from(error.as_str()).style(crate::style::status_style(
                crate::style::StatusTone::Attention,
            )));
        }
        self.pending
            .as_ref()
            .filter(|pending| !pending.automatic)
            .map(|_| Line::from("Refreshing…".dim()))
    }
}

impl Document {
    pub(in crate::app) fn pause_diff_refresh(&mut self) {
        if let DocumentSource::Diff(source) = &mut self.source
            && source
                .pending
                .as_ref()
                .is_some_and(|pending| pending.automatic)
        {
            source.pending = None;
            source.next_refresh = Instant::now();
        }
    }
}

/// Keep the entire patch in order, but only decode ANSI and lay out nearby lines
/// as the reader scrolls. Continuations avoid blank rows between chunks.
#[derive(Debug)]
struct DiffChunk(String);

impl HistoryCell for DiffChunk {
    fn display_lines(&self, _width: u16) -> Vec<Line<'static>> {
        self.raw_lines()
    }

    fn raw_lines(&self) -> Vec<Line<'static>> {
        if self.0.is_empty() {
            vec!["No changes detected.".italic().into()]
        } else {
            self.0.lines().map(ansi_escape_line).collect()
        }
    }

    fn is_stream_continuation(&self) -> bool {
        true
    }
}

fn cells(text: &str) -> Vec<Arc<dyn HistoryCell>> {
    const LINES_PER_CHUNK: usize = 128;
    if text.trim().is_empty() {
        return vec![Arc::new(DiffChunk(String::new()))];
    }
    text.split_inclusive('\n')
        .chunks(LINES_PER_CHUNK)
        .into_iter()
        .map(|chunk| Arc::new(DiffChunk(chunk.collect())) as Arc<dyn HistoryCell>)
        .collect()
}

impl App {
    pub(in crate::app) async fn open_diff(
        &mut self,
        tui: &mut tui::Tui,
        server: &mut AppServerSession,
        thread_id: Option<ThreadId>,
        cwd: PathUri,
    ) -> Result<()> {
        let runner = self.workspace_command_runner.clone();
        let profile = self.chat_widget.diff_permission_profile();
        let tx = self.app_event_tx.clone();
        let request = Uuid::new_v4();
        if !self.side_retention_enabled(tui) || !self.sidebar_chooser_available() {
            self.sidebar_mut().pending_inline_diff = Some(request);
            tokio::spawn(async move {
                let text = read_diff(runner, cwd.clone(), profile)
                    .await
                    .unwrap_or_else(|err| format!("Failed to compute diff: {err}"));
                tx.send(AppEvent::DiffResult {
                    request,
                    thread_id,
                    cwd,
                    text,
                });
            });
            return Ok(());
        }

        let backend = server.backend_id();
        let parent = self.sidebar_parent();
        let pane = self.sidebar_mut();
        pane.pending_inline_diff = None;
        let tab = pane.diff_tab().unwrap_or(request);
        let same_workspace = pane.documents.get(&tab).is_some_and(|doc| doc.backend == backend && doc.path == cwd && matches!(&doc.source, DocumentSource::Diff(s) if s.thread.or(parent) == thread_id));
        if !same_workspace {
            let source = DocumentSource::Diff(DiffSource {
                thread: thread_id,
                pending: None,
                next_refresh: Instant::now(),
                snapshot: None,
                error: None,
            });
            pane.documents.insert(
                tab,
                Document::new(
                    source,
                    cwd.clone(),
                    backend,
                    super::PreviewTarget::Unknown,
                    State::Loading(Instant::now(), /*position*/ None),
                    DocumentAccess::User,
                ),
            );
        }
        if let Some(Document {
            source: DocumentSource::Diff(source),
            ..
        }) = pane.documents.get_mut(&tab)
        {
            source.request(runner, cwd, profile, tx, /*automatic*/ false);
        }
        pane.add_document_tab(tab);
        self.activate_sidebar_tab(tui, server, SidebarTab::Document(tab))
            .await
    }

    fn visible_diff_tab(&self) -> Option<Uuid> {
        let pane = self.sidebar()?;
        if self.overlay.is_some()
            || self.chat_widget.has_active_view()
            || pane.close.is_some()
            || self
                .conversation_frame
                .panel_area()
                .is_none_or(|area| area.is_empty())
        {
            return None;
        }
        match pane.visible_content()? {
            SidebarContent::Document(id) => Some(id),
            _ => None,
        }
    }

    pub(in crate::app) fn refresh_visible_diff(
        &mut self,
        frames: &tui::FrameRequester,
        now: Instant,
    ) {
        let Some(tab) = self.visible_diff_tab() else {
            return;
        };
        let parent = self.sidebar_parent();
        let chat_widget = &self.thread_views.current().chat_widget;
        let thread = chat_widget.thread_id();
        let backend = thread
            .and_then(|id| self.thread_backend_id(id))
            .unwrap_or_else(|| self.selected_backend_id());
        let Some(doc) = self
            .threads
            .sidebars
            .get_mut(&parent)
            .and_then(|pane| pane.documents.get_mut(&tab))
        else {
            return;
        };
        let DocumentSource::Diff(source) = &mut doc.source else {
            return;
        };
        if source.thread.or(parent) != thread
            || &doc.path != chat_widget.session_cwd()
            || backend != doc.backend
            || source.pending.is_some()
        {
            return;
        }
        if now < source.next_refresh {
            frames.schedule_frame_in(source.next_refresh - now);
            return;
        }
        source.request(
            self.workspace_command_runner.clone(),
            doc.path.clone(),
            chat_widget.diff_permission_profile(),
            self.app_event_tx.clone(),
            /*automatic*/ true,
        );
    }

    pub(in crate::app) async fn finish_sidebar_diff(
        &mut self,
        tui: &mut tui::Tui,
        backend: BackendId,
        request: Uuid,
        result: Result<String, String>,
    ) {
        // Looking up the request in its pane also covers the startup pane moving to the
        // first thread while Git runs.
        let Some((parent, tab, thread, owner, cwd, automatic)) =
            self.threads.sidebars.iter().find_map(|(&parent, pane)| {
                pane.documents.iter().find_map(|(&tab, doc)| {
                    let DocumentSource::Diff(source) = &doc.source else {
                        return None;
                    };
                    let pending = source.pending.as_ref()?;
                    (pending.id == request).then_some((
                        parent,
                        tab,
                        source.thread.or(parent),
                        doc.backend,
                        &doc.path,
                        pending.automatic,
                    ))
                })
            })
        else {
            return;
        };
        let current = if thread == self.chat_widget.thread_id() {
            owner == backend && cwd == self.chat_widget.session_cwd()
        } else if let Some(id) = thread {
            self.thread_backend_id(id).unwrap_or(backend) == owner
                && self.thread_cwd(id).await.as_ref() == Some(cwd)
        } else {
            false
        };
        let visible = self.sidebar_parent() == parent && self.visible_diff_tab() == Some(tab);
        let Some(pane) = self.threads.sidebars.get_mut(&parent) else {
            return;
        };
        let Some(doc) = pane.documents.get_mut(&tab) else {
            return;
        };
        let DocumentSource::Diff(source) = &mut doc.source else {
            return;
        };
        source.pending = None;
        if automatic && !visible {
            source.next_refresh = Instant::now();
            return;
        }
        if !current {
            pane.remove_document(tab);
        } else {
            source.next_refresh = Instant::now() + REFRESH_INTERVAL;
            match result {
                Ok(text) => {
                    source.error = None;
                    if source.snapshot.as_ref() != Some(&text) {
                        let content = cells(&text);
                        source.snapshot = Some(text);
                        doc.state = doc.ready(content, Vec::new(), /*target*/ None);
                    }
                }
                Err(error) if source.snapshot.is_some() => {
                    source.error = Some(format!(
                        "Refresh failed: {}",
                        error.replace(char::is_control, " ")
                    ));
                }
                Err(error) => {
                    doc.state = doc.ready(
                        cells(&format!("Failed to compute diff: {error}")),
                        Vec::new(),
                        /*target*/ None,
                    );
                }
            }
        }
        tui.frame_requester().schedule_frame();
    }
}
