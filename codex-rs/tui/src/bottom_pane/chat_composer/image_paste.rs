//! Reserve a paste's original insertion point without blocking subsequent draft edits.
//! The hint and submit guard follow the reservation until delivery or cancellation.

use super::*;
use tokio_util::sync::CancellationToken;

impl ChatComposer {
    pub(in crate::bottom_pane) fn accepts_image_paste(&self) -> bool {
        self.input_enabled() && self.image_paste_enabled() && !self.is_bang_shell_command()
    }

    pub(crate) fn reserve_image_paste(&mut self, cancel: CancellationToken, implicit: bool) {
        self.draft.implicit_image_paste = implicit.then(|| cancel.clone());
        self.draft.textarea.reserve_image_paste(cancel);
        self.footer.image_submit_blocked = false;
    }

    pub(crate) fn reserve_file_attachment(&mut self, cancel: CancellationToken) {
        self.draft.implicit_image_paste = None;
        self.draft.textarea.reserve_file_attachment(cancel);
        self.footer.image_submit_blocked = false;
    }

    // Only an explicit image paste can take precedence over a leading shell command.
    pub(super) fn prepare_shell_prefix(&mut self) -> bool {
        if let Some(cancel) = self.draft.implicit_image_paste.take() {
            cancel.cancel();
        }
        self.draft
            .textarea
            .pending_image_target()
            .is_none_or(|target| target.start() != 0)
    }

    pub(crate) fn image_paste_is_current(&self) -> bool {
        self.history_search.is_none()
            && self.draft.textarea.vim_query().is_none()
            && self.draft.textarea.pending_image_target().is_some()
    }

    pub(super) fn guard_pending_image(&mut self) -> bool {
        self.footer.image_submit_blocked = self.draft.textarea.pending_image_target().is_some();
        self.footer.image_submit_blocked
    }

    pub(crate) fn finish_image_paste(&mut self, files: Vec<tempfile::TempPath>) {
        self.flush_pending_paste_burst();
        let Some(target) = self.draft.textarea.pending_image_target() else {
            return;
        };
        let paths = self.app_event_tx.pasted_images.register_clipboard(files);
        self.attach_images_at(paths, target);
        self.sync_popups();
    }

    pub(crate) fn finish_file_attachment(&mut self, name: &str, mut reference: String) -> bool {
        self.flush_pending_paste_burst();
        let Some(target) = self.draft.textarea.pending_image_target() else {
            return false;
        };
        let started = self.begin_direct_edit();
        let mut label = format!("[File: {name}] ");
        let mut number = 1;
        while self
            .draft
            .pending_pastes
            .iter()
            .any(|(key, _)| key.trim_start() == label)
        {
            number += 1;
            label = format!("[File {number}: {name}] ");
        }
        if self.draft.textarea.text()[..target.start()].ends_with(|c: char| !c.is_whitespace()) {
            label.insert(0, ' ');
            reference.insert(0, ' ');
        }
        reference.push(' ');
        self.draft.textarea.insert_image_at(target, &label);
        self.draft.pending_pastes.push((label, reference));
        if started {
            self.finish_edit();
        }
        self.sync_popups();
        true
    }

    pub(crate) fn has_pending_prompt_file(&self) -> bool {
        self.draft.textarea.is_file_attachment_pending()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bottom_pane::chat_composer::test_support::new_test_composer;

    #[test]
    fn file_attachment_shortcut_preserves_the_draft_and_respects_existing_bindings() {
        let (mut composer, _events) = new_test_composer();
        composer.insert_str("Review both");
        let key = KeyCode::F(6).into();
        let (result, _) = composer.handle_key_event_without_popup(key);
        assert!(matches!(result, InputResult::Command(SlashCommand::Attach)));
        assert_eq!(composer.draft.textarea.text(), "Review both");

        let pending = CancellationToken::new();
        composer.reserve_file_attachment(pending.clone());
        assert!(matches!(
            composer.handle_key_event_without_popup(key).0,
            InputResult::None
        ));
        assert!(!pending.is_cancelled());
        pending.cancel();

        let config = toml::from_str(r#"editor.move_left = "f6""#).unwrap();
        composer.set_keymap_bindings(&RuntimeKeymap::from_config(&config).unwrap());
        assert!(composer.footer.shortcut_guide_keys.attach_file.is_none());
        assert!(matches!(
            composer.handle_key_event_without_popup(key).0,
            InputResult::None
        ));
        assert!(composer.draft.textarea.cursor() < composer.draft.textarea.text().len());
        let config = toml::from_str(r#"vim_normal.move_left = "f6 h""#).unwrap();
        composer.set_keymap_bindings(&RuntimeKeymap::from_config(&config).unwrap());
        assert!(composer.footer.shortcut_guide_keys.attach_file.is_none());
    }

    #[test]
    fn file_attachment_preserves_typed_draft_and_distinguishes_equal_names() {
        let (mut composer, _events) = new_test_composer();
        let first = CancellationToken::new();
        composer.reserve_file_attachment(first.clone());
        assert!(composer.guard_pending_image());
        composer.insert_str("Review both");
        composer.finish_file_attachment("memo.docx", r#"Attached file "/a/memo.docx""#.into());
        first.cancel();
        assert_eq!(
            composer.draft.textarea.text(),
            "[File: memo.docx] Review both"
        );
        assert_eq!(
            composer.draft.textarea.cursor(),
            composer.draft.textarea.text().len()
        );
        let second = CancellationToken::new();
        composer.reserve_file_attachment(second.clone());
        composer.finish_file_attachment("memo.docx", r#"Attached file "/b/memo.docx""#.into());
        second.cancel();
        assert!(!composer.guard_pending_image());
        assert!(
            composer
                .draft
                .textarea
                .text()
                .contains("Review both [File 2: memo.docx]")
        );
        let (text, _) = composer
            .prepare_submission_text(false)
            .expect("file prompt");
        assert_eq!(
            text.trim_end(),
            r#"Attached file "/a/memo.docx" Review both Attached file "/b/memo.docx""#
        );
    }
}
