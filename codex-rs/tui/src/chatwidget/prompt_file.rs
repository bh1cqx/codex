//! Stage ordinary files in the invoking conversation's draft.

use super::*;
use tokio_util::sync::CancellationToken;

impl ChatWidget {
    pub(crate) async fn prepare_initial_prompt_files(
        &mut self,
        server: &mut crate::app_server_session::AppServerSession,
        thread_id: ThreadId,
        writable: bool,
    ) {
        let paths = std::mem::take(&mut self.initial_prompt_files);
        if paths.is_empty() {
            return;
        }
        let same_build =
            paths.len() > 1 && crate::session_export_command::same_history_build(server);
        let result = if writable {
            codex_app_server_client::upload_prompt_files(
                server.request_handle(),
                || server.next_request_id(),
                thread_id,
                &paths,
                same_build,
            )
            .await
            .and_then(|inputs| {
                inputs
                    .into_iter()
                    .map(|input| match input {
                        codex_app_server_protocol::UserInput::Text { text, .. } => Ok(text),
                        _ => Err(color_eyre::eyre::eyre!(
                            "The server did not return an attachment reference."
                        )),
                    })
                    .collect::<color_eyre::Result<Vec<_>>>()
            })
        } else {
            Err(color_eyre::eyre::eyre!(
                "Open this session for writing before attaching {}.",
                paths[0].display()
            ))
        };
        match result {
            Ok(references) => {
                let refs = references.join("\n");
                if let Some(message) = &mut self.initial_user_message {
                    if !message.text.is_empty() {
                        message.text.push('\n');
                    }
                    message.text.push_str(&refs);
                } else {
                    self.restore_user_message_to_composer(refs.into());
                }
            }
            Err(error) => {
                if let Some(message) = self.initial_user_message.take() {
                    self.restore_user_message_to_composer(message);
                }
                self.add_error_message(
                    codex_utils_cli::sanitize_terminal_text(format!("{error:#}").into())
                        .into_owned(),
                );
            }
        }
    }

    pub(super) fn open_prompt_file_path(&mut self) {
        let Some(thread_id) = self.thread_id() else {
            self.add_error_message("Wait for the session to open before attaching a file.".into());
            return;
        };
        let tx = self.event_sender().clone();
        let view = CustomPromptView::new(
            "Attach a local file".into(),
            "Enter a file path on this computer".into(),
            String::new(),
            None,
            Box::new(move |path| {
                tx.send(AppEvent::StagePromptFile {
                    thread_id,
                    path: PathBuf::from(path),
                });
            }),
        );
        self.bottom_pane.show_text_prompt(view);
        self.request_redraw();
    }

    pub(super) fn stage_prompt_file(&mut self, argument: &str) {
        let Some(thread_id) = self.thread_id() else {
            self.add_error_message("Wait for the session to open before attaching a file.".into());
            return;
        };
        let Some(path) = crate::clipboard_paste::normalize_pasted_path(argument) else {
            self.add_error_message(
                "Use /attach with one file path. Quote paths that contain spaces.".into(),
            );
            return;
        };
        self.app_event_tx
            .send(AppEvent::StagePromptFile { thread_id, path });
    }

    pub(crate) fn reserve_prompt_file(&mut self, cancel: CancellationToken) {
        self.bottom_pane.reserve_file_attachment(cancel);
        self.request_redraw();
    }

    pub(crate) fn has_pending_prompt_file(&self) -> bool {
        self.bottom_pane.has_pending_prompt_file()
    }

    pub(crate) fn finish_prompt_file(
        &mut self,
        thread_id: ThreadId,
        cancel: CancellationToken,
        reference: Result<(String, String), String>,
    ) -> bool {
        if cancel.is_cancelled() || self.thread_id() != Some(thread_id) {
            cancel.cancel();
            return false;
        }
        let changed = match reference {
            Ok((name, text)) => self.bottom_pane.finish_file_attachment(&name, text),
            Err(error) => {
                self.add_error_message(
                    codex_utils_cli::sanitize_terminal_text(error.into()).into_owned(),
                );
                false
            }
        };
        cancel.cancel();
        self.request_redraw();
        changed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dropped_prompt_file_completion_releases_its_reservation() {
        let token = CancellationToken::new();
        let completion = AppEvent::PromptFileReady {
            thread_id: ThreadId::new(),
            reservation: token.clone().drop_guard(),
            reference: Err("Upload interrupted".into()),
        };
        assert!(!token.is_cancelled());
        drop(completion);
        assert!(token.is_cancelled());
    }
}
