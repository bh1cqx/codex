//! Selects persistent root threads for managed daemon recovery using normal resume semantics.
//! Only threads successfully persisted through the existing thread store become candidates.

use super::ThreadRequestProcessor;
use codex_app_server_transport::daemon_recovery::InterruptedTurn;
use codex_app_server_transport::daemon_recovery::RecoverySnapshot;
use codex_protocol::ThreadId;
use codex_thread_store::LocalHistoryAccount;
use codex_thread_store::PersistContext;
use codex_thread_store::ReadThreadParams;
use tracing::warn;

pub(super) struct SavedDaemonTurn {
    turn: InterruptedTurn,
    owner_checked: bool,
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
                    },
                );
            }
        }
    }

    pub(super) fn has_saved_daemon_turn(&self, id: ThreadId) -> bool {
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
        if let Some(saved) = saved {
            // Apply the same queue-owner check when a reconnect wins cold resume.
            if !(saved.owner_checked || self.has_drain_queue(id).await)
                || self.can_recover_queued_thread(id, false).await
            {
                self.continue_daemon_turn(&id.to_string(), saved.turn).await;
            }
            thread
                .thread_extension_data()
                .remove::<codex_core::PendingDaemonContinuation>();
        }
    }

    pub(crate) async fn pause_saved_daemon_turns(&self, snapshot: RecoverySnapshot) {
        for (id, saved) in snapshot.interrupted {
            let Ok(id) = ThreadId::from_string(&id) else {
                continue;
            };
            let Ok(thread) = self.thread_manager.get_thread(id).await else {
                continue;
            };
            let Some((turn_id, _, environment)) = thread.interrupted_turn().await else {
                continue;
            };
            let config = thread.configured_snapshot().await;
            // Unnamed per-turn grants can be absent from cold-resume settings.
            let default_permissions = self
                .config
                .permissions
                .permission_profile()
                .clone()
                .materialize_project_roots_with_workspace_roots(&config.workspace_roots);
            let restorable = config.active_permission_profile.is_some()
                || config.permission_profile
                    == codex_protocol::models::PermissionProfile::read_only()
                || config.permission_profile == default_permissions;
            if restorable
                && turn_id == saved.turn_id
                && saved.local_environment.as_ref()
                    == Some(&codex_app_server_protocol::ThreadEnvironment::from(
                        &environment,
                    ))
            {
                thread
                    .pause_after_step_for_daemon_restart(&turn_id, environment)
                    .await;
            }
        }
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

    // Queue admission already checked direct input. Normal resume rechecks parent-owned agents.
    pub(crate) async fn can_recover_queued_thread(&self, id: ThreadId, shared_only: bool) -> bool {
        let Ok(row) = self
            .thread_store
            .read_thread(ReadThreadParams {
                thread_id: id,
                include_archived: false,
                include_history: false,
            })
            .await
        else {
            return false;
        };
        if row.archived_at.is_some() {
            return false;
        }
        // Older successors cannot recheck the current login. Only hand them shared queues.
        let account = if shared_only {
            Some(LocalHistoryAccount {
                user_id: None,
                account_id: None,
            })
        } else {
            self.local_history_account(true)
        };
        match account {
            None => true,
            Some(account) => {
                account
                    .includes(
                        &self.config.codex_home,
                        id,
                        row.rollout_path.as_deref(),
                        &[id],
                        &mut None,
                    )
                    .await
            }
        }
    }

    #[expect(
        clippy::await_holding_invalid_type,
        reason = "snapshot selection must be serialized against pending unloads"
    )]
    pub(crate) async fn daemon_recovery_snapshot(&self) -> RecoverySnapshot {
        let mut snapshot = RecoverySnapshot::default();
        for thread_id in self.thread_manager.list_thread_ids().await {
            let pending_unloads = self.pending_thread_unloads.lock().await;
            if pending_unloads.contains_key(&thread_id) {
                continue;
            }
            let Ok(thread) = self.thread_manager.get_thread(thread_id).await else {
                continue;
            };
            let config = thread.config_snapshot().await;
            if !config.ephemeral
                && config.parent_thread_id.is_none()
                && !config.session_source.is_non_root_agent()
            {
                let interrupted = thread.interrupted_turn().await;
                if let Err(err) = self
                    .thread_store
                    .persist_thread(thread_id, PersistContext::Standard)
                    .await
                {
                    warn!(%thread_id, %err, "skipping daemon restore for thread that could not be persisted");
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
        snapshot
    }
}
