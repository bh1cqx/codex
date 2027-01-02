//! Reads managed-daemon drain state for the browser and CLI.

use super::UnixStream;
use super::connect_owned_socket;
use crate::sessions_cmd::stream_result;
use crate::sessions_cmd::write_json_line;
use anyhow::Context;
use codex_app_server_transport::daemon_drain::BUILD_COMMIT_HEADER;
use codex_app_server_transport::daemon_drain::DrainState;
use codex_app_server_transport::daemon_drain::ForceRestart;
use codex_app_server_transport::daemon_drain::PATH;
use codex_app_server_transport::daemon_drain::PROGRESS_HEADER;
use codex_app_server_transport::daemon_drain::PROTOCOL;
use futures::SinkExt;
use futures::StreamExt;
use std::io::ErrorKind;
use std::path::Path;
use std::path::PathBuf;
use std::time::Duration;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Error as SocketError;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::error::ProtocolError;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use uuid::Uuid;

#[derive(Default)]
pub(super) struct Monitors(std::sync::Mutex<std::sync::Weak<Monitor>>);

struct Monitor {
    path: PathBuf,
    state: tokio::sync::watch::Receiver<DrainState>,
    _watcher: tokio_util::task::AbortOnDropHandle<()>,
}

pub(super) struct Observer {
    monitor: std::sync::Arc<Monitor>,
    state: tokio::sync::watch::Receiver<DrainState>,
}

impl Monitors {
    pub(super) fn subscribe(&self, path: &Path) -> Observer {
        let mut slot = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let monitor = slot.upgrade().unwrap_or_else(|| {
            let monitor = std::sync::Arc::new(Monitor::new(path.to_owned()));
            *slot = std::sync::Arc::downgrade(&monitor);
            monitor
        });
        let mut state = monitor.state.clone();
        state.mark_changed();
        Observer { monitor, state }
    }
}

impl Monitor {
    fn new(path: PathBuf) -> Self {
        let (state_tx, state) = tokio::sync::watch::channel(DrainState::default());
        let endpoint = path.clone();
        let watcher = tokio::spawn(async move {
            loop {
                if let Ok(mut socket) = connect(&endpoint, true).await {
                    while let Ok(update) = read_state(&mut socket).await {
                        state_tx.send_if_modified(|previous| {
                            let changed = *previous != update;
                            *previous = update;
                            changed
                        });
                    }
                }
                // Keep queueing through a lost observer until the RPC connection changes.
                state_tx.send_if_modified(observer_disconnected);
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        });
        Self {
            path,
            state,
            _watcher: tokio_util::task::AbortOnDropHandle::new(watcher),
        }
    }
}

fn observer_disconnected(state: &mut DrainState) -> bool {
    let could_force = std::mem::take(&mut state.can_force);
    let turns = state.running_turns.take();
    let requests = state.pending_requests.take();
    let waiting = state.waiting_for_user.take();
    let children = state.child_agent_turns.take();
    let pausing = state.pause_requested_turns.take();
    let changed_at = state.counts_changed_at.take();
    turns.is_some()
        || requests.is_some()
        || waiting.is_some()
        || children.is_some()
        || pausing.is_some()
        || changed_at.is_some()
        || could_force
}

impl Observer {
    pub(super) fn endpoint_for(&self, id: Uuid) -> Option<PathBuf> {
        let state = self.state.borrow();
        (state.can_force && state.drain_id == Some(id)).then(|| self.monitor.path.clone())
    }

    pub(super) async fn next(&mut self) -> anyhow::Result<DrainState> {
        self.state.changed().await?;
        Ok(*self.state.borrow_and_update())
    }
}

pub(super) async fn force(path: PathBuf, id: Uuid) -> anyhow::Result<()> {
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut socket = connect(&path, false).await?;
        let state = read_state(&mut socket).await?;
        anyhow::ensure!(
            state.can_force && state.drain_id == Some(id),
            "This drain has ended."
        );
        socket
            .send(Message::text(serde_json::to_string(&ForceRestart {
                drain_id: id,
            })?))
            .await?;
        let reply = read_json::<serde_json::Value>(&mut socket).await?;
        anyhow::ensure!(
            reply.get("accepted").and_then(|value| value.as_bool()) == Some(true),
            "The daemon did not accept this restart."
        );
        Ok(())
    })
    .await
    .context("The restart request timed out.")?
}

async fn connect(path: &Path, progress: bool) -> anyhow::Result<WebSocketStream<UnixStream>> {
    Ok(upgrade(connect_owned_socket(path).await?, progress)
        .await?
        .0)
}

async fn upgrade(
    socket: UnixStream,
    progress: bool,
) -> anyhow::Result<(WebSocketStream<UnixStream>, Option<String>)> {
    let mut request = format!("ws://localhost{PATH}").into_client_request()?;
    request
        .headers_mut()
        .insert("sec-websocket-protocol", HeaderValue::from_static(PROTOCOL));
    if progress {
        request
            .headers_mut()
            .insert(PROGRESS_HEADER, HeaderValue::from_static("1"));
    }
    let config = WebSocketConfig::default()
        .max_frame_size(Some(4096))
        .max_message_size(Some(4096));
    let (socket, response) =
        tokio_tungstenite::client_async_with_config(request, socket, Some(config)).await?;
    anyhow::ensure!(
        response
            .headers()
            .get("sec-websocket-protocol")
            .and_then(|value| value.to_str().ok())
            == Some(PROTOCOL),
        "Unsupported daemon drain socket."
    );
    let commit = response
        .headers()
        .get(BUILD_COMMIT_HEADER)
        .and_then(|value| value.to_str().ok())
        .and_then(codex_build_info::normalized_git_commit);
    Ok((socket, commit))
}

pub(crate) async fn print_status(watch: bool) -> anyhow::Result<()> {
    let home = codex_core::config::find_codex_home()?;
    let path = codex_app_server::app_server_control_socket_path(&home)?;
    report_status(&path, watch, &mut std::io::stdout())
        .await
        .with_context(|| {
            format!(
                "Could not read managed-daemon drain status at {}",
                path.display()
            )
        })
}

async fn report_status(
    path: &Path,
    watch: bool,
    out: &mut impl std::io::Write,
) -> anyhow::Result<()> {
    let mut emit = |state: Option<DrainState>, commit: Option<&str>| {
        let status = match state {
            None => "notListening",
            Some(state) if state.draining => "draining",
            Some(_) => "running",
        };
        let row = serde_json::json!({
            "status": status, "socketPath": path, "drain": state, "daemonBuildCommit": commit,
        });
        stream_result(write_json_line(&mut *out, &row))
    };
    let mut absent = false;
    loop {
        match tokio::time::timeout(Duration::from_secs(5), status_connection(path)).await {
            Err(_) if watch => {}
            Err(error) => return Err(error).context("Timed out reading daemon status"),
            Ok(Ok(Some((mut socket, mut state, commit)))) => {
                absent = false;
                if emit(Some(state), commit.as_deref())?.is_break() || !watch {
                    return Ok(());
                }
                loop {
                    match read_state(&mut socket).await {
                        Ok(next) if next == state => continue,
                        Ok(next) => {
                            if emit(Some(next), commit.as_deref())?.is_break() {
                                return Ok(());
                            }
                            state = next;
                        }
                        Err(error) if disconnected(&error) => break,
                        Err(error) => return Err(error),
                    }
                }
            }
            Ok(Ok(None)) => {
                if !absent && emit(None, None)?.is_break() {
                    return Ok(());
                }
                if !watch {
                    return Ok(());
                }
                absent = true;
            }
            Ok(Err(error)) if watch && disconnected(&error) => {}
            Ok(Err(error)) => return Err(error),
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

fn disconnected(error: &anyhow::Error) -> bool {
    match error.downcast_ref::<SocketError>() {
        Some(
            SocketError::ConnectionClosed
            | SocketError::AlreadyClosed
            | SocketError::Protocol(
                ProtocolError::ResetWithoutClosingHandshake | ProtocolError::HandshakeIncomplete,
            ),
        ) => true,
        Some(SocketError::Io(io)) => matches!(
            io.kind(),
            ErrorKind::ConnectionReset
                | ErrorKind::ConnectionAborted
                | ErrorKind::BrokenPipe
                | ErrorKind::UnexpectedEof
        ),
        _ => false,
    }
}

async fn status_connection(
    path: &Path,
) -> anyhow::Result<Option<(WebSocketStream<UnixStream>, DrainState, Option<String>)>> {
    let stream = match connect_owned_socket(path).await {
        Ok(stream) => stream,
        Err(err)
            if err.downcast_ref::<std::io::Error>().is_some_and(|io| {
                matches!(
                    io.kind(),
                    ErrorKind::NotFound | ErrorKind::ConnectionRefused
                )
            }) =>
        {
            return Ok(None);
        }
        Err(err) => return Err(err),
    };
    let (mut socket, commit) = upgrade(stream, true)
        .await
        .context("The peer did not accept drain reporting")?;
    let state = read_state(&mut socket).await?;
    Ok(Some((socket, state, commit)))
}

async fn read_state(socket: &mut WebSocketStream<UnixStream>) -> anyhow::Result<DrainState> {
    let state: DrainState = read_json(socket).await?;
    anyhow::ensure!(
        state.draining == state.drain_id.is_some() && (!state.can_force || state.draining),
        "Invalid daemon drain state."
    );
    Ok(state)
}

async fn read_json<T: serde::de::DeserializeOwned>(
    socket: &mut WebSocketStream<UnixStream>,
) -> anyhow::Result<T> {
    loop {
        match socket.next().await.ok_or(SocketError::ConnectionClosed)?? {
            Message::Text(text) => return Ok(serde_json::from_str(&text)?),
            Message::Ping(_) | Message::Pong(_) => {}
            Message::Close(_) => return Err(SocketError::ConnectionClosed.into()),
            _ => anyhow::bail!("Unexpected daemon status message."),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn status_without_a_listener_leaves_the_socket_absent() -> anyhow::Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("daemon.sock");
        assert!(status_connection(&path).await?.is_none());
        assert!(!path.exists());
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn status_watch_reconnects_after_its_first_handshake_times_out() -> anyhow::Result<()> {
        use tokio::io::AsyncReadExt;

        let directory = tempfile::tempdir()?;
        let path = directory.path().join("daemon.sock");
        let listener = tokio::net::UnixListener::bind(&path)?;
        let serve = async {
            let (mut stalled, _) = listener.accept().await?;
            let mut request = Vec::new();
            stalled.read_to_end(&mut request).await?;
            assert!(request.starts_with(b"GET /daemon/drain "));
            let (next, _) = listener.accept().await?;
            let mut peer = tokio_tungstenite::accept_hdr_async(next, |
                _: &tokio_tungstenite::tungstenite::handshake::server::Request,
                mut response: tokio_tungstenite::tungstenite::handshake::server::Response,
            | {
                response.headers_mut().insert("sec-websocket-protocol", HeaderValue::from_static(PROTOCOL));
                Ok(response)
            }).await?;
            peer.send(Message::text(
                serde_json::to_string(&DrainState::default())?,
            ))
            .await?;
            peer.send(Message::text(r#"{"draining":true,"canForce":false}"#))
                .await?;
            anyhow::Ok(())
        };
        let mut output = Vec::new();
        let (served, status) = tokio::time::timeout(Duration::from_secs(15), async {
            tokio::join!(serve, report_status(&path, true, &mut output))
        })
        .await?;
        served?;
        assert_eq!(
            status.unwrap_err().to_string(),
            "Invalid daemon drain state."
        );
        let row: serde_json::Value = serde_json::from_slice(&output)?;
        assert_eq!(row["status"], "running");
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn status_watch_streams_distinct_updates_and_rejects_invalid_state() -> anyhow::Result<()>
    {
        let directory = tempfile::tempdir()?;
        let server_path = directory.path().join("daemon.sock");
        let listener = tokio::net::UnixListener::bind(&server_path)?;
        let path = directory.path().join("long-profile".repeat(12));
        std::os::unix::fs::symlink(server_path, &path)?;
        let id = Uuid::now_v7();
        let serve = async {
            let (stream, _) = listener.accept().await?;
            let mut peer = tokio_tungstenite::accept_hdr_async(stream, |request: &tokio_tungstenite::tungstenite::handshake::server::Request, mut response: tokio_tungstenite::tungstenite::handshake::server::Response| {
                assert_eq!(request.headers()[PROGRESS_HEADER], "1");
                response.headers_mut().insert(BUILD_COMMIT_HEADER, HeaderValue::from_static("0123456789abcdef0123456789abcdef01234567"));
                response.headers_mut().insert("sec-websocket-protocol", HeaderValue::from_static(PROTOCOL));
                Ok(response)
            }).await?;
            for state in [
                DrainState::default(),
                DrainState::default(),
                DrainState {
                    draining: true,
                    drain_id: Some(id),
                    running_turns: Some(2),
                    ..Default::default()
                },
                DrainState {
                    draining: true,
                    drain_id: Some(id),
                    running_turns: Some(1),
                    ..Default::default()
                },
                DrainState {
                    draining: true,
                    ..Default::default()
                },
            ] {
                peer.send(Message::text(serde_json::to_string(&state)?))
                    .await?;
            }
            anyhow::Ok(())
        };
        let mut output = Vec::new();
        let (server, client) = tokio::join!(serve, report_status(&path, true, &mut output));
        server?;
        assert_eq!(
            client.unwrap_err().to_string(),
            "Invalid daemon drain state."
        );
        let rows: Vec<serde_json::Value> = serde_json::Deserializer::from_slice(&output)
            .into_iter()
            .collect::<Result<_, _>>()?;
        assert_eq!(rows.len(), 3);
        assert!(
            rows.iter()
                .all(|row| row["daemonBuildCommit"] == "0123456789abcdef0123456789abcdef01234567")
        );
        assert_eq!(rows[0]["status"], "running");
        assert_eq!(rows[1]["drain"]["runningTurns"], 2);
        assert_eq!(rows[2]["drain"]["runningTurns"], 1);
        Ok(())
    }

    #[test]
    fn disconnected_observer_withdraws_only_live_progress_and_force() -> anyhow::Result<()> {
        let id = Uuid::now_v7();
        let legacy = serde_json::json!({"draining": true, "canForce": true, "drainId": id});
        let old: DrainState = serde_json::from_value(legacy.clone())?;
        assert_eq!(serde_json::to_value(old)?, legacy);
        let mut state = DrainState {
            running_turns: Some(0),
            pending_requests: Some(1),
            waiting_for_user: Some(1),
            child_agent_turns: Some(1),
            pause_requested_turns: Some(1),
            started_at: Some(100),
            counts_changed_at: Some(110),
            ..old
        };
        assert!(observer_disconnected(&mut state));
        assert_eq!(
            state,
            DrainState {
                can_force: false,
                running_turns: None,
                started_at: Some(100),
                ..old
            }
        );
        assert!(!observer_disconnected(&mut state));
        Ok(())
    }

    #[tokio::test]
    async fn tabs_share_one_observer_until_the_last_tab_closes() -> anyhow::Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("daemon.sock");
        let monitors = Monitors::default();
        let mut first = monitors.subscribe(&path);
        let second = monitors.subscribe(&path);
        assert!(std::sync::Arc::ptr_eq(&first.monitor, &second.monitor));
        assert_eq!(first.next().await?, DrainState::default());
        let watcher = std::sync::Arc::downgrade(&second.monitor);
        drop(first);
        assert!(watcher.upgrade().is_some());
        drop(second);
        assert!(watcher.upgrade().is_none());
        Ok(())
    }
}
