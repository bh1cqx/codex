use super::*;
use crate::app_server_session::is_method_not_found;
use crate::session_worktree_command::verified_worktree;
use codex_app_server_protocol::SessionWorktreeSource;
use codex_utils_cli::sanitize_terminal_text;

impl App {
    pub(super) fn show_current_worktree(&mut self, server: &mut AppServerSession, id: ThreadId) {
        if self.selected_backend_id() != server.backend_id()
            || self.chat_widget.thread_id() != Some(id)
            || self.thread_unavailable(id)
            || self.backend_registry.is_cloud(server.backend_id())
        {
            return;
        }
        let handle = server.request_handle();
        let rpc_id = server.next_request_id();
        let request_id = uuid::Uuid::new_v4();
        self.chat_widget.worktree_read_id = Some(request_id);
        self.chat_widget.event_sender().send_when_ready(async move {
            let cell = match verified_worktree(&handle, rpc_id, id.to_string()).await {
                Ok(Some(tree)) => {
                    let label = match tree.source {
                        SessionWorktreeSource::Session => "Worktree",
                        SessionWorktreeSource::Command => "Command worktree",
                    };
                    let path = sanitize_terminal_text(tree.path.as_str().into());
                    let branch = tree.branch.as_deref().unwrap_or("detached HEAD");
                    let branch = sanitize_terminal_text(branch.into());
                    history_cell::new_info_event(
                        format!("{label}: {path}"),
                        Some(format!("({branch})")),
                    )
                }
                Ok(None) => history_cell::new_info_event(
                    "No Git worktree found for this session.".into(),
                    None,
                ),
                Err(error) if error.downcast_ref().is_some_and(is_method_not_found) => {
                    history_cell::new_info_event(
                        "This daemon cannot report the session worktree.".into(),
                        None,
                    )
                }
                Err(error) => history_cell::new_error_event(format!(
                    "Could not read the session worktree: {error}"
                )),
            };
            AppEvent::WorktreeRead { request_id, cell }
        });
    }
}

impl ChatWidget {
    pub(crate) fn accept_worktree_read(&mut self, request_id: uuid::Uuid) -> bool {
        if self.worktree_read_id != Some(request_id) {
            return false;
        }
        self.worktree_read_id = None;
        true
    }
}
