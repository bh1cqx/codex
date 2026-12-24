//! Captures interrupted turns for daemon recovery and restores persisted turn attribution.
//! Callers must flush the rollout after capturing a live turn before persisting its snapshot.

use super::Session;
use super::Submission;
use super::SubmissionOp;
use super::TurnContext;
use crate::CodexThread;
use crate::state::RunningTurn;
use crate::state::TurnKind;
use codex_protocol::ThreadId;
use codex_protocol::error::CodexErr;
use codex_protocol::error::Result as CodexResult;
use codex_protocol::protocol::EnvironmentConfigState;
use codex_protocol::protocol::TurnEnvironmentSelection;
use std::sync::Arc;
use std::sync::Weak;
use tokio::sync::mpsc;
use tokio::sync::oneshot;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

/// Holds queue and goal idle hooks while the successor checks a saved turn.
pub struct PendingDaemonContinuation;

/// The initial input and turn-start injections have entered the rollout writer.
#[derive(Default)]
pub(crate) struct RecordedTurnInput {
    pause: watch::Sender<Option<DaemonPause>>,
}

struct DaemonPause {
    thread: Weak<CodexThread>,
    environment: TurnEnvironmentSelection,
}

struct DaemonCheckpointObserver(mpsc::UnboundedSender<ThreadId>);

impl CodexThread {
    /// Subscribe before inspecting the turn so a concurrently recorded input cannot be missed.
    pub fn watch_daemon_checkpoint(&self, observer: mpsc::UnboundedSender<ThreadId>) {
        self.thread_extension_data()
            .insert(DaemonCheckpointObserver(observer));
    }

    /// Arms a pause after the daemon has saved this exact turn for its successor.
    pub async fn request_pause_for_daemon_restart(
        self: &Arc<Self>,
        turn_id: &str,
        environment: TurnEnvironmentSelection,
    ) {
        if let Some(recorded) = self
            .current_turn_extension_data::<RecordedTurnInput>(turn_id)
            .await
        {
            recorded.pause.send_if_modified(|pause| {
                if pause.is_some() {
                    return false;
                }
                *pause = Some(DaemonPause {
                    thread: Arc::downgrade(self),
                    environment,
                });
                true
            });
        }
    }
}

impl TurnContext {
    pub(crate) fn daemon_pause_is_requested(&self) -> bool {
        self.extension_data
            .get::<RecordedTurnInput>()
            .is_some_and(|recorded| recorded.pause.borrow().is_some())
    }

    pub(crate) async fn daemon_pause_requested(&self) {
        match self.extension_data.get::<RecordedTurnInput>() {
            Some(recorded) => recorded.requested().await,
            None => std::future::pending().await,
        }
    }
}

impl RecordedTurnInput {
    pub(super) fn mark(session: &Session, turn: &TurnContext) -> Arc<Self> {
        turn.extension_data.get_or_init(|| {
            if let Some(observer) = session
                .services
                .thread_extension_data
                .get::<DaemonCheckpointObserver>()
            {
                let _ = observer.0.send(session.thread_id());
            }
            Self::default()
        })
    }

    pub(crate) async fn requested(&self) {
        let mut pause = self.pause.subscribe();
        let _ = pause.wait_for(Option::is_some).await;
    }

    pub(crate) async fn pause_if_requested(
        &self,
        context: &Arc<TurnContext>,
        cancellation: &CancellationToken,
    ) -> CodexResult<()> {
        let thread = self
            .pause
            .borrow()
            .as_ref()
            .and_then(|pause| pause.thread.upgrade());
        let Some(thread) = thread else {
            return Ok(());
        };
        let (reply, result) = oneshot::channel();
        let attempt = async {
            thread
                .io
                .submit_with_id(Box::new(Submission {
                    id: super::new_submission_id(),
                    op: SubmissionOp::PauseForDaemonRestart {
                        context: Arc::clone(context),
                        reply,
                    },
                    turn_extension_init: None,
                    trace: None,
                    parent_turn_id: None,
                    root_turn_id: None,
                    residency_guard: None,
                    message_delivery: None,
                }))
                .await?;
            result.await.map_err(|_| CodexErr::InternalAgentDied)?
        };
        // Accepted suspension cancels this sampler and joins it before closing the writer.
        tokio::select! {
            _ = cancellation.cancelled() => Err(CodexErr::TurnAborted),
            outcome = attempt => {
                if let Err(error) = outcome {
                    tracing::warn!(%error, turn_id = %context.sub_id, "failed to pause at daemon restart checkpoint");
                }
                Ok(())
            }
        }
    }

    pub(super) fn matches_environment(&self, session: &Session) -> bool {
        let pause = self.pause.borrow();
        let Some(pause) = pause.as_ref() else {
            return false;
        };
        let environments = session.services.turn_environments.snapshot_now();
        environments.registrations().len() == 1
            && environments
                .single_local_environment()
                .is_some_and(|local| local.selection() == pause.environment)
    }
}

impl RunningTurn {
    /// A flush can capture this turn's startup input even while later mail is in flight.
    pub(super) fn is_recovery_candidate(&self) -> bool {
        self.kind == TurnKind::Regular
            && !self.cancellation_token.is_cancelled()
            && self
                .turn_context
                .extension_data
                .get::<RecordedTurnInput>()
                .is_some()
    }
}

impl Session {
    pub(crate) async fn recovered_turn_start_options(
        &self,
        turn_id: &str,
    ) -> crate::TurnStartOptions {
        self.state
            .lock()
            .await
            .recovered_turn_start_options(turn_id)
    }

    /// Captures a regular turn only after its input is recorded. The caller must flush the rollout.
    pub(crate) async fn interrupted_turn(
        &self,
    ) -> Option<(String, crate::TurnStartOptions, TurnEnvironmentSelection)> {
        let active = self.active_turn.lock().await;
        let running = active.as_ref()?.running()?;
        if !running.is_recovery_candidate() {
            return None;
        }
        let context = &running.turn_context;
        let settings = context.next_step_settings();
        let environments = self.services.turn_environments.snapshot_now();
        // Remote identities/configuration are not persisted across daemon restarts.
        // TODO(anp): Persist and restore the full selection when recovering interrupted turns.
        if environments.registrations().len() != 1 {
            return None;
        }
        let environment = environments.single_local_environment()?.selection();
        if environment.config != EnvironmentConfigState::FromThread {
            return None;
        }
        Some((
            context.sub_id.clone(),
            crate::TurnStartOptions {
                client_turn_id: context.client_turn_id.clone(),
                final_output_json_schema: context.final_output_json_schema.clone(),
                service_tier: Some(settings.service_tier.clone().unwrap_or_else(|| {
                    codex_protocol::config_types::SERVICE_TIER_DEFAULT_REQUEST_VALUE.to_string()
                })),
                prompt_cache_ttl: context.prompt_cache_ttl,
                cyber_access_program: context.cyber_access_program,
                ..Default::default()
            },
            environment,
        ))
    }
}
