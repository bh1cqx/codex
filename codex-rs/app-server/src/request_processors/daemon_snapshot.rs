//! Selects persistent root threads for managed daemon recovery using normal resume semantics.
//! Only threads successfully persisted through the existing thread store become candidates.

use super::PersistedResumeSettings;
use super::ThreadRequestProcessor;
use super::saved_resume_workspaces;
use crate::message_processor::MAX_CONCURRENT_DAEMON_RECOVERIES;
use codex_app_server_transport::daemon_recovery::InterruptedTurn;
use codex_app_server_transport::daemon_recovery::RecoverySnapshot;
use codex_protocol::ThreadId;
use codex_rollout::InitialHistory;
use codex_rollout::ResumedHistory;
use codex_thread_store::LocalHistoryAccount;
use codex_thread_store::PersistContext;
use codex_thread_store::ReadThreadParams;
use codex_thread_store::StoredThread;
use futures::StreamExt;
use tokio::sync::mpsc;
use tracing::warn;

pub(super) struct SavedDaemonTurn {
    turn: InterruptedTurn,
    owner_checked: bool,
    awaiting_admission: bool,
}

impl ThreadRequestProcessor {
    pub(crate) fn reserve_daemon_turns(&self, snapshot: &mut RecoverySnapshot) {
        let mut pending = self
            .pending_daemon_turns
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for (key, turn) in std::mem::take(&mut snapshot.interrupted) {
            let owner_checked = snapshot.owner_checked.contains(&key);
            if (snapshot.loaded.contains(&key) || owner_checked)
                && let Ok(id) = ThreadId::from_string(&key)
            {
                pending.insert(
                    id,
                    SavedDaemonTurn {
                        turn,
                        owner_checked,
                        awaiting_admission: true,
                    },
                );
            }
        }
    }

    pub(crate) fn admit_saved_daemon_turn(&self, id: ThreadId) {
        if let Some(saved) = self
            .pending_daemon_turns
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get_mut(&id)
        {
            saved.awaiting_admission = false;
        }
    }

    pub(crate) fn has_saved_daemon_turn(&self, id: ThreadId) -> bool {
        self.pending_daemon_turns
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains_key(&id)
    }

    pub(super) async fn finish_daemon_turn_restore(
        &self,
        id: ThreadId,
        thread: &codex_core::CodexThread,
    ) {
        let saved = self
            .pending_daemon_turns
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&id);
        if let Some(mut saved) = saved {
            // Apply the same queue-owner check when a reconnect wins cold resume.
            if (!(saved.owner_checked || self.has_drain_queue(id).await)
                || self.can_recover_queued_thread(id).await)
                && self.continue_daemon_turn(id, &saved.turn).await
                    == Some(codex_core::NotSubmittedReason::ServerDraining)
                && self.turn_admission.recovering_queues()
            {
                saved.awaiting_admission = true;
                self.pending_daemon_turns
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .insert(id, saved);
                return;
            }
            thread
                .thread_extension_data()
                .remove::<codex_core::PendingDaemonContinuation>();
        }
    }

    pub(crate) async fn pause_saved_daemon_turns(
        &self,
        snapshot: RecoverySnapshot,
    ) -> Vec<ThreadId> {
        let checks = snapshot
            .interrupted
            .into_iter()
            .map(|(id, saved)| async move {
                let id = ThreadId::from_string(&id).ok()?;
                if let Err(err) = self.pause_saved_daemon_turn(id, saved).await {
                    warn!(%id, %err, "failed to read saved turn settings for daemon restart");
                    return Some(id);
                }
                None
            });
        futures::stream::iter(checks)
            .buffer_unordered(MAX_CONCURRENT_DAEMON_RECOVERIES)
            .filter_map(std::future::ready)
            .collect()
            .await
    }

    async fn pause_saved_daemon_turn(
        &self,
        id: ThreadId,
        saved: InterruptedTurn,
    ) -> std::io::Result<()> {
        let Ok(thread) = self.thread_manager.get_thread(id).await else {
            return Ok(());
        };
        let Some((turn_id, _, environment)) = thread.interrupted_turn().await else {
            return Ok(());
        };
        let config = thread.configured_snapshot().await;
        if turn_id != saved.turn_id
            || config.environment_selections() != std::slice::from_ref(&environment)
            || saved.local_environment.as_ref()
                != Some(&codex_app_server_protocol::ThreadEnvironment::from(
                    &environment,
                ))
        {
            return Ok(());
        }
        let Some(path) = thread.rollout_path() else {
            return Ok(());
        };
        let Some(history) = resume_metadata(&path, id).await? else {
            return Ok(());
        };
        let settings = PersistedResumeSettings::from_history(history.get_rollout_items(), id);
        let Some(settings) = settings else {
            return Ok(());
        };
        let default_permissions = self
            .config
            .permissions
            .permission_profile()
            .clone()
            .materialize_project_roots_with_workspace_roots(&config.workspace_roots);
        let same_profile = match &settings.active_permission_profile {
            // A named profile may have been defined only in the original request.
            Some(profile) => {
                self.config.permissions.active_permission_profile().as_ref() == Some(profile)
                    && config.permission_profile == default_permissions
            }
            None => {
                settings
                    .unnamed_permission_profile
                    .as_ref()
                    .unwrap_or(&default_permissions)
                    == &config.permission_profile
            }
        };
        if !same_profile
            || settings.approval_policy != config.approval_policy
            || settings.approvals_reviewer != Some(config.approvals_reviewer)
        {
            return Ok(());
        }
        let (cwd, roots) = saved_resume_workspaces(&history);
        let Some(codex_rollout::RolloutItem::SessionMeta(header)) =
            history.get_rollout_items().first()
        else {
            return Ok(());
        };
        // A turn override can update live settings without changing the thread's original workspace.
        let same_cwd = cwd.as_deref() == Some(header.meta.cwd.as_path())
            && environment
                .cwd
                .to_abs_path()
                .ok()
                .is_some_and(|local| Some(local.as_path()) == cwd.as_deref());
        let same_roots = roots.is_some_and(|(_, roots)| {
            environment.workspace_roots.len() == roots.len()
                && environment
                    .workspace_roots
                    .iter()
                    .zip(roots)
                    .all(|(selected, saved)| {
                        selected
                            .to_abs_path()
                            .ok()
                            .is_some_and(|path| path.as_path() == saved)
                    })
        });
        if same_cwd
            && same_roots
            && thread
                .request_pause_for_daemon_restart(&turn_id, environment)
                .await
        {
            self.thread_watch_manager
                .note_daemon_pause_requested(&id.to_string(), turn_id)
                .await;
        }
        Ok(())
    }

    pub(crate) async fn queued_drain_threads(&self) -> Vec<ThreadId> {
        let Some(db) = &self.state_db else {
            return Vec::new();
        };
        db.thread_queue()
            .drain_recovery_threads()
            .await
            .unwrap_or_else(|err| {
                warn!(%err, "failed to read drain-time queued threads");
                Vec::new()
            })
    }

    pub(crate) async fn has_drain_queue(&self, id: ThreadId) -> bool {
        let Some(db) = &self.state_db else {
            return false;
        };
        match db.thread_queue().has_drain_recovery(id).await {
            Ok(pending) => pending,
            Err(err) => {
                warn!(%err, "failed to check pending drain submission");
                false
            }
        }
    }

    async fn active_queued_thread(&self, id: ThreadId) -> Option<StoredThread> {
        self.thread_store
            .read_thread(ReadThreadParams {
                thread_id: id,
                include_archived: false,
                include_history: false,
            })
            .await
            .ok()
            .filter(|row| row.thread_id == id && row.archived_at.is_none())
    }

    // Older successors can safely recover shared queues only.
    pub(crate) async fn legacy_drain_queue_ids(&self) -> Vec<(String, bool)> {
        let ids = self.queued_drain_threads().await;
        let mut checked = Vec::with_capacity(ids.len());
        let mut paths = Vec::new();
        for id in ids {
            if let Some(row) = self.active_queued_thread(id).await
                && let Some(path) = row.rollout_path
            {
                paths.push((checked.len(), id, path));
            }
            checked.push((id.to_string(), false));
        }

        let page_ids: Vec<_> = paths.iter().map(|(_, id, _)| *id).collect();
        let original_paths = Default::default();
        let shared = LocalHistoryAccount {
            user_id: None,
            account_id: None,
        };
        for (index, id, path) in paths {
            checked[index].1 = shared
                .includes(
                    &self.config.codex_home,
                    id,
                    Some(&path),
                    &page_ids,
                    &original_paths,
                )
                .await;
        }
        checked
    }

    // Queue admission already checked direct input. Normal resume rechecks parent-owned agents.
    pub(crate) async fn can_recover_queued_thread(&self, id: ThreadId) -> bool {
        let Some(row) = self.active_queued_thread(id).await else {
            return false;
        };
        match self.local_history_account(true) {
            None => true,
            Some(account) => {
                account
                    .includes(
                        &self.config.codex_home,
                        id,
                        row.rollout_path.as_deref(),
                        &[id],
                        &Default::default(),
                    )
                    .await
            }
        }
    }

    #[expect(
        clippy::await_holding_invalid_type,
        reason = "snapshot selection must be serialized against pending unloads"
    )]
    pub(crate) async fn daemon_recovery_snapshot(
        &self,
        candidates: Vec<ThreadId>,
        observer: Option<&mpsc::UnboundedSender<ThreadId>>,
        initial: bool,
    ) -> (RecoverySnapshot, Vec<ThreadId>) {
        let mut snapshot = RecoverySnapshot::default();
        let mut retry = Vec::new();
        for thread_id in candidates {
            let pending_unloads = self.pending_thread_unloads.lock().await;
            if pending_unloads.contains_key(&thread_id) {
                continue;
            }
            let Ok(thread) = self.thread_manager.get_thread(thread_id).await else {
                continue;
            };
            let config = thread.configured_snapshot().await;
            if !config.ephemeral
                && config.parent_thread_id.is_none()
                && !config.session_source.is_non_root_agent()
            {
                if let Some(observer) = observer {
                    thread.watch_daemon_checkpoint(observer.clone());
                }
                let interrupted = thread.interrupted_turn().await;
                if !initial && interrupted.is_none() {
                    continue;
                }
                if let Err(err) = self
                    .thread_store
                    .persist_thread(thread_id, PersistContext::Standard)
                    .await
                {
                    warn!(%thread_id, %err, "could not persist thread for daemon restore");
                    if interrupted.is_some() {
                        retry.push(thread_id);
                    }
                    continue;
                }
                snapshot.loaded.insert(thread_id.to_string());
                if let Some((turn_id, options, environment)) = interrupted {
                    snapshot.interrupted.insert(
                        thread_id.to_string(),
                        InterruptedTurn {
                            turn_id,
                            client_turn_id: options.client_turn_id,
                            output_schema: options.final_output_json_schema,
                            service_tier: options.service_tier,
                            cyber_access_program: options.cyber_access_program,
                            local_environment: Some((&environment).into()),
                        },
                    );
                }
            }
        }
        if initial {
            let pending = self
                .pending_daemon_turns
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            // A second drain can close admission before the startup restore reaches every turn.
            for (id, saved) in pending.iter().filter(|(_, saved)| saved.awaiting_admission) {
                let id = id.to_string();
                if saved.owner_checked {
                    snapshot.loaded.remove(&id);
                    snapshot.owner_checked.insert(id.clone());
                } else {
                    snapshot.loaded.insert(id.clone());
                }
                snapshot
                    .interrupted
                    .entry(id)
                    .or_insert_with(|| saved.turn.clone());
            }
        }
        (snapshot, retry)
    }
}

/// Reads one line at a time and retains only metadata used by cold resume.
async fn resume_metadata(
    path: &std::path::Path,
    id: ThreadId,
) -> std::io::Result<Option<InitialHistory>> {
    #[derive(serde::Deserialize)]
    struct Kind<'a> {
        #[serde(rename = "type")]
        kind: &'a str,
    }
    #[derive(serde::Deserialize)]
    struct LineType<'a> {
        #[serde(rename = "type")]
        kind: &'a str,
        #[serde(borrow)]
        payload: &'a serde_json::value::RawValue,
    }
    codex_rollout::read_rollout_records(path, move |lines| {
        let mut header = None;
        let mut owned_settings = None;
        let mut latest_context = None;
        let mut uncertain_owner = false;
        for line in lines {
            let line = line?;
            if line.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            let envelope: LineType<'_> = match serde_json::from_slice(&line) {
                Ok(value) => value,
                Err(err) if err.is_eof() && !line.ends_with(b"\n") => return Err(err.into()),
                Err(_) => return Ok(None),
            };
            match envelope.kind {
                "session_meta" if header.is_none() => {
                    let Ok(meta) = serde_json::from_str::<codex_protocol::protocol::SessionMetaLine>(envelope.payload.get()) else {
                        return Ok(None);
                    };
                    if meta.meta.id != id {
                        return Ok(None);
                    }
                    header = Some(codex_rollout::RolloutItem::SessionMeta(Box::new(meta)));
                }
                "turn_context" => {
                    let Ok(context) = serde_json::from_str(envelope.payload.get()) else {
                        return Ok(None);
                    };
                    latest_context = Some(codex_rollout::RolloutItem::TurnContext(context));
                }
                "event_msg" => {
                    let Ok(kind) = serde_json::from_str::<Kind<'_>>(envelope.payload.get()) else {
                        return Ok(None);
                    };
                    if kind.kind != "thread_settings_applied" {
                        continue;
                    }
                    let Ok(event) = serde_json::from_str::<codex_protocol::protocol::EventMsg>(envelope.payload.get()) else {
                        return Ok(None);
                    };
                    if let codex_protocol::protocol::EventMsg::ThreadSettingsApplied(event) = &event
                    {
                        uncertain_owner = event.thread_id != Some(id);
                        if !uncertain_owner {
                            owned_settings = Some(codex_rollout::RolloutItem::EventMsg(
                                codex_protocol::protocol::EventMsg::ThreadSettingsApplied(
                                    event.clone(),
                                ),
                            ));
                        }
                    }
                }
                _ => {}
            }
        }
        let Some(header) = header else {
            return Ok(None);
        };
        if uncertain_owner {
            return Ok(None);
        }
        let items = std::iter::once(header)
            .chain(owned_settings)
            .chain(latest_context)
            .collect();
        Ok(Some(InitialHistory::Resumed(ResumedHistory {
            conversation_id: id,
            history: std::sync::Arc::new(items),
            history_revision: None,
            rollout_path: None,
        })))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn retry_only_incomplete_records_and_io_errors() -> std::io::Result<()> {
        let home = tempfile::tempdir()?;
        let file = home.path().join("rollout.jsonl");
        let id = ThreadId::new();
        assert!(resume_metadata(&file, id).await.is_err());
        for sealed in [
            b"{\n".as_slice(),
            b"{\n{}\n",
            b"bad",
            b"{\"type\":\"session_meta\",\"payload\":{}}\n",
            b"{\"type\":\"event_msg\",\"payload\":{}}\n",
            b"{\"type\":\"turn_context\",\"payload\":{}}\n",
            b"\xff\n",
        ] {
            std::fs::write(&file, sealed)?;
            assert!(resume_metadata(&file, id).await?.is_none(), "{sealed:?}");
        }
        for tail in [b"{".as_slice(), b"{\"type\":\"turn_co"] {
            std::fs::write(&file, tail)?;
            assert_eq!(
                resume_metadata(&file, id).await.unwrap_err().kind(),
                std::io::ErrorKind::UnexpectedEof
            );
        }
        Ok(())
    }
}
