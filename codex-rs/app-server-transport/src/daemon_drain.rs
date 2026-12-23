//! Drain observation and escalation on the private managed daemon socket.

use std::io;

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
pub const CAPABILITY_HEADER: &str = "x-codex-daemon-drain";

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DrainState {
    pub draining: bool,
    pub drain_id: Option<Uuid>,
    pub can_force: bool,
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
    pub fn begin(&self) {
        self.state.send_if_modified(|state| {
            if state.draining {
                return false;
            }
            *state = DrainState {
                draining: true,
                drain_id: Some(Uuid::now_v7()),
                can_force: true,
            };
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
    ) -> io::Result<()> {
        let mut state = self.state.subscribe();
        loop {
            let current = *state.borrow_and_update();
            let update = serde_json::to_string(&current)?;
            socket
                .send(Message::text(update))
                .await
                .map_err(io::Error::other)?;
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
