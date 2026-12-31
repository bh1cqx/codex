//! Drain observation and escalation on the private managed daemon socket.

use std::io;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

use codex_uds::UnixStream;
use futures::SinkExt;
use futures::StreamExt;
use serde::Deserialize;
use serde::Serialize;
use tokio::sync::watch;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub const PATH: &str = "/daemon/drain";
pub const PROTOCOL: &str = "codex-daemon-drain-v1";
pub const BUILD_COMMIT_HEADER: &str = "x-codex-daemon-build-commit";
pub const CAPABILITY_HEADER: &str = "x-codex-daemon-drain";
/// Only observers request progress. A one-shot force client expects the next frame to be its reply.
pub const PROGRESS_HEADER: &str = "x-codex-drain-progress";

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DrainState {
    pub draining: bool,
    pub drain_id: Option<Uuid>,
    pub can_force: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub running_turns: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_requests: Option<usize>,
    /// Running turns with at least one outstanding approval or user-input request.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub waiting_for_user: Option<usize>,
    /// Running turns in threads spawned by another agent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub child_agent_turns: Option<usize>,
    /// Running turns for which core accepted a saved restart checkpoint.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pause_requested_turns: Option<usize>,
    /// Unix seconds when this daemon entered managed restart.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<u64>,
    /// Unix seconds when the daemon last observed a change to its drain counts.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub counts_changed_at: Option<u64>,
}

fn unix_seconds() -> Option<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_secs())
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ForceRestart {
    pub drain_id: Uuid,
}

#[derive(Clone, Debug)]
pub struct DrainControl {
    state: watch::Sender<DrainState>,
    force: CancellationToken,
}

impl Default for DrainControl {
    fn default() -> Self {
        Self {
            state: watch::channel(DrainState::default()).0,
            force: CancellationToken::new(),
        }
    }
}

impl DrainControl {
    pub fn begin(
        &self,
        running_turns: usize,
        pending_requests: usize,
        waiting_for_user: usize,
        child_agent_turns: usize,
    ) {
        self.state.send_if_modified(|state| {
            if state.draining {
                return false;
            }
            let now = unix_seconds();
            *state = DrainState {
                draining: true,
                drain_id: Some(Uuid::now_v7()),
                can_force: true,
                running_turns: Some(running_turns),
                pending_requests: Some(pending_requests),
                waiting_for_user: Some(waiting_for_user),
                child_agent_turns: Some(child_agent_turns),
                pause_requested_turns: Some(0),
                started_at: now,
                counts_changed_at: now,
            };
            true
        });
    }

    pub fn set_progress(
        &self,
        running_turns: usize,
        pending_requests: usize,
        waiting_for_user: usize,
        child_agent_turns: usize,
        pause_requested_turns: usize,
    ) {
        self.state.send_if_modified(|state| {
            if !state.draining
                || (state.running_turns == Some(running_turns)
                    && state.pending_requests == Some(pending_requests)
                    && state.waiting_for_user == Some(waiting_for_user)
                    && state.child_agent_turns == Some(child_agent_turns)
                    && state.pause_requested_turns == Some(pause_requested_turns))
            {
                return false;
            }
            state.running_turns = Some(running_turns);
            state.pending_requests = Some(pending_requests);
            state.waiting_for_user = Some(waiting_for_user);
            state.child_agent_turns = Some(child_agent_turns);
            state.pause_requested_turns = Some(pause_requested_turns);
            state.counts_changed_at = unix_seconds();
            true
        });
    }

    pub fn is_draining(&self) -> bool {
        self.state.borrow().draining
    }

    pub async fn force_requested(&self) {
        self.force.cancelled().await;
    }

    pub(crate) async fn serve(
        &self,
        mut socket: WebSocketStream<UnixStream>,
        shutdown: CancellationToken,
        progress: bool,
    ) -> io::Result<()> {
        let mut state = self.state.subscribe();
        let mut sent = None;
        loop {
            let mut current = *state.borrow_and_update();
            if !progress {
                current.running_turns = None;
                current.pending_requests = None;
                current.waiting_for_user = None;
                current.child_agent_turns = None;
                current.pause_requested_turns = None;
                current.started_at = None;
                current.counts_changed_at = None;
            }
            if sent != Some(current) {
                let update = serde_json::to_string(&current)?;
                socket
                    .send(Message::text(update))
                    .await
                    .map_err(io::Error::other)?;
                sent = Some(current);
            }
            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => return Ok(()),
                    changed = state.changed() => {
                        if changed.is_err() { return Ok(()); }
                        break;
                    }
                    message = socket.next() => {
                        let text = match message {
                            Some(Ok(Message::Text(text))) => text,
                            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                            _ => return Ok(()),
                        };
                        let Ok(request) = serde_json::from_str::<ForceRestart>(&text) else { return Ok(()) };
                        let current = *state.borrow();
                        let accepted = current.can_force && current.drain_id == Some(request.drain_id);
                        let reply = serde_json::json!({ "accepted": accepted });
                        let sent = socket.send(Message::text(reply.to_string())).await;
                        if accepted { self.force.cancel(); }
                        return sent.map_err(io::Error::other);
                    }
                }
            }
        }
    }
}
