use super::*;
use tokio_util::sync::CancellationToken;

impl App {
    pub(super) fn start_prompt_file_upload(
        &mut self,
        server: &mut AppServerSession,
        thread_id: ThreadId,
        path: PathBuf,
    ) {
        if self.chat_widget.thread_id() != Some(thread_id)
            || self.selected_backend_id() != server.backend_id()
        {
            return;
        }
        if self.reconnect.offline || self.chat_widget.is_read_only_view() {
            self.chat_widget
                .add_error_message("Open this session for writing before attaching a file.".into());
            return;
        }
        let cancel = CancellationToken::new();
        self.chat_widget.reserve_prompt_file(cancel.clone());
        let reservation = cancel.clone().drop_guard();
        let handle = server.request_handle();
        let request = server.next_request_id();
        self.chat_widget.event_sender().send_when_ready(async move {
            let name = path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            let upload =
                codex_app_server_client::upload_prompt_file(handle, request, thread_id, &path);
            let reference = tokio::select! {
                biased;
                _ = cancel.cancelled() => Err("Attachment canceled.".into()),
                result = upload => match result {
                    Ok(codex_app_server_protocol::UserInput::Text { text, .. }) => Ok((name, text)),
                    Ok(_) => Err("The server did not return an attachment reference.".into()),
                    Err(error) => Err(format!("{error:#}")),
                },
            };
            AppEvent::PromptFileReady {
                thread_id,
                reservation,
                reference,
            }
        });
    }
}
