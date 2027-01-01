//! An authenticated browser connection owns one interactive shell under the daemon's permissions.
use super::BrowserMessage;
use super::DaemonMessage;
use super::JSONRPCRequest;
use super::RequestId;
use super::UnixStream;
use super::WebSocketStream;
use super::catalog_membership;
use super::daemon_rpc;
use super::fresh_terminal;
use super::rpc_error;
use super::workspace_routing_ready;
use anyhow::Context;
use axum::extract::ws::CloseFrame;
use axum::extract::ws::WebSocket;
use axum::extract::ws::close_code;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use codex_protocol::ThreadId;
use codex_protocol::shell_environment::CODEX_THREAD_ID_ENV_VAR;
use futures::SinkExt;
use futures::StreamExt;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use std::borrow::Cow;
use std::path::Path;
use std::time::Duration;
use uuid::Uuid;

const PROCESS: &str = "workspace-terminal";
const START: &str = "terminal-process";
const READY: &str = "terminal-ready";
const DIRECTORY: &str = "terminal-session-directory";
const LIVE_DIRECTORY: &str = "terminal-live-session-directory";
const OUTPUT_WINDOW: usize = 256 * 1024;
const MAX_INPUT: usize = 64 * 1024;

pub(super) struct Open {
    id: RequestId,
    size: Size,
    thread_id: Option<ThreadId>,
    session_ticket: Option<Uuid>,
}

impl Open {
    pub(super) fn parse(request: &JSONRPCRequest) -> Option<Self> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Params {
            rows: u16,
            cols: u16,
            thread_id: Option<ThreadId>,
            session_ticket: Option<Uuid>,
        }
        let Params {
            rows,
            cols,
            thread_id,
            session_ticket,
        } = serde_json::from_value(request.params.clone()?).ok()?;
        let size = Size { rows, cols };
        (size.valid() && (session_ticket.is_none() || thread_id.is_some())).then(|| Self {
            id: request.id.clone(),
            size,
            thread_id,
            session_ticket,
        })
    }
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Size {
    rows: u16,
    cols: u16,
}

impl Size {
    fn valid(self) -> bool {
        self.rows > 0 && self.cols > 0
    }
}

fn interactive_command(shell: &Path) -> Vec<String> {
    // A Linux sandbox starts a new session. Allocate the shell's controlling
    // terminal inside it so foreground jobs receive signals and window changes.
    #[cfg(target_os = "linux")]
    if let Ok(script) = which::which("script") {
        if let Ok(exe) = std::env::current_exe()
            && exe.is_file()
        {
            return vec![
                exe.to_string_lossy().into_owned(),
                codex_arg0::TERMINAL_SIZE_RELAY_ARG1.into(),
            ];
        }
        return vec![
            script.to_string_lossy().into_owned(),
            "-q".into(),
            "-e".into(),
            "/dev/null".into(),
        ];
    }
    vec![shell.to_string_lossy().into_owned()]
}

fn launch(shell: &Path, cwd: &str, size: Size, thread_id: Option<ThreadId>) -> Value {
    json!({"id": START, "method": "command/exec", "params": {
        "command": interactive_command(shell), "cwd": cwd, "processId": PROCESS, "tty": true,
        "size": size, "disableTimeout": true, "disableOutputCap": true,
        "env": {"TERM":"xterm-256color", "COLORTERM":"truecolor", "SHELL":shell, (CODEX_THREAD_ID_ENV_VAR):thread_id}
    }})
}

async fn start_shell(
    daemon: &mut WebSocketStream<UnixStream>,
    shell: &Path,
    cwd: &str,
    size: Size,
    thread_id: Option<ThreadId>,
) -> anyhow::Result<()> {
    daemon
        .send(DaemonMessage::text(
            launch(shell, cwd, size, thread_id).to_string(),
        ))
        .await?;
    // On this connection a successful resize means even a silent shell can accept input.
    daemon.send(DaemonMessage::text(json!({"id":READY,"method":"command/exec/resize","params":{"processId":PROCESS,"size":size}}).to_string())).await?;
    Ok(())
}

fn session_directory(reply: &Value, thread: ThreadId) -> anyhow::Result<Option<&str>> {
    anyhow::ensure!(reply["error"].is_null(), "Could not read the session list");
    let result = reply.get("result").context("Missing session list")?;
    let Some(row) = catalog_membership::indexed_row(result, thread)? else {
        return Ok(None);
    };
    anyhow::ensure!(
        row["ephemeral"] == false && row["archived"] != true && row["attachedToThreadId"].is_null(),
        "Unavailable session"
    );
    let cwd = row["cwd"]
        .as_str()
        .filter(|cwd| Path::new(cwd).is_absolute() && !cwd.contains('\0'))
        .context("Invalid session directory")?;
    Ok(Some(cwd))
}

#[derive(Deserialize)]
#[serde(tag = "method", content = "params", deny_unknown_fields)]
enum Control {
    #[serde(rename = "web/terminal/write")]
    Write { data: String },
    #[serde(rename = "web/terminal/resize")]
    Resize(Size),
    #[serde(rename = "web/terminal/ack")]
    Ack { bytes: usize },
}

fn control(text: &str, in_flight: &mut usize) -> anyhow::Result<Option<Value>> {
    let mut frame: Value = serde_json::from_str(text)?;
    let id = frame
        .as_object_mut()
        .context("Invalid terminal frame")?
        .remove("id");
    let (method, params) = match serde_json::from_value::<Control>(frame)? {
        Control::Ack { bytes } => {
            *in_flight = in_flight
                .checked_sub(bytes)
                .context("Invalid terminal output acknowledgement")?;
            return Ok(None);
        }
        Control::Write { data } => {
            anyhow::ensure!(
                data.len() <= MAX_INPUT && STANDARD.decode(&data).is_ok(),
                "Invalid terminal input"
            );
            (
                "command/exec/write",
                json!({"processId": PROCESS, "deltaBase64": data}),
            )
        }
        Control::Resize(size) => {
            anyhow::ensure!(size.valid(), "Invalid terminal size");
            (
                "command/exec/resize",
                json!({"processId": PROCESS, "size": size}),
            )
        }
    };
    let id = id
        .and_then(|id| id.as_u64())
        .context("Invalid terminal request ID")?;
    Ok(Some(json!({"id":id,"method":method,"params":params})))
}

async fn event(browser: &mut WebSocket, value: Value) -> anyhow::Result<()> {
    browser
        .send(BrowserMessage::text(value.to_string()))
        .await?;
    Ok(())
}

async fn finish_browser(browser: &mut WebSocket, mut outstanding: usize) -> anyhow::Result<()> {
    // The process has exited. Dropping TCP with acknowledgements still arriving can
    // reset the connection and discard its last output and exit notification.
    let grace = Duration::from_secs(30);
    let mut deadline = tokio::time::Instant::now() + grace;
    while outstanding > 0 {
        let Ok(frame) = tokio::time::timeout_at(deadline, browser.recv()).await else {
            break;
        };
        match frame.transpose()? {
            Some(BrowserMessage::Text(text)) => {
                let before = outstanding;
                // Queued input belongs to the finished process. Only acknowledgements
                // advance the drain, including those from a background terminal pane.
                let _ = control(&text, &mut outstanding)?;
                if outstanding < before {
                    deadline = tokio::time::Instant::now() + grace;
                }
            }
            Some(BrowserMessage::Close(_)) => {
                browser.flush().await?;
                return Ok(());
            }
            None => return Ok(()),
            _ => {}
        }
    }
    browser
        .send(BrowserMessage::Close(Some(CloseFrame {
            code: close_code::NORMAL,
            reason: Default::default(),
        })))
        .await?;
    let _ = tokio::time::timeout(grace, async {
        while let Some(Ok(frame)) = browser.recv().await {
            if matches!(frame, BrowserMessage::Close(_)) {
                break;
            }
        }
    })
    .await;
    Ok(())
}

pub(super) async fn serve(
    mut browser: WebSocket,
    mut daemon: WebSocketStream<UnixStream>,
    cwd: &str,
    open: Open,
    fresh: &fresh_terminal::Directories,
) -> anyhow::Result<()> {
    let Open {
        id,
        size,
        thread_id,
        session_ticket,
    } = open;
    let capabilities = if thread_id.is_some() {
        json!({"experimentalApi":true})
    } else {
        json!({})
    };
    let init = json!({"clientInfo":{"name":"codex_web_terminal","version":env!("CARGO_PKG_VERSION")},"capabilities":capabilities});
    let initialized = tokio::time::timeout(
        Duration::from_secs(10),
        daemon_rpc(&mut daemon, 0, "initialize", Some(init)),
    )
    .await;
    let Ok(Ok(initialized)) = initialized else {
        browser
            .send(BrowserMessage::text(rpc_error(
                Some(&id),
                -32000,
                "Could not connect the terminal to the local daemon.",
            )))
            .await?;
        return Ok(());
    };
    let shell = codex_core::shell::default_user_shell();
    daemon
        .send(DaemonMessage::text(r#"{"method":"initialized"}"#))
        .await?;
    let mut cwd = Cow::Borrowed(cwd);
    let mut directory_request = thread_id;
    let mut lookup_id = DIRECTORY;
    if let Some(thread) = directory_request {
        if catalog_membership::account_lookup(&initialized)
            != catalog_membership::AccountLookup::Indexed
        {
            browser
                .send(BrowserMessage::text(rpc_error(
                    Some(&id),
                    -32000,
                    "This daemon cannot verify a session working directory.",
                )))
                .await?;
            return Ok(());
        }
        let params = catalog_membership::indexed_params(
            &[thread],
            &["cli", "vscode", "exec", "appServer", "subAgent", "unknown"],
            true,
        );
        daemon
            .send(DaemonMessage::text(
                json!({"id":DIRECTORY,"method":"thread/list","params":params}).to_string(),
            ))
            .await?;
    } else {
        start_shell(&mut daemon, shell.executable(), &cwd, size, None).await?;
    }
    let lookup_timeout = tokio::time::sleep(Duration::from_secs(10));
    tokio::pin!(lookup_timeout);
    let mut ready = false;
    let mut in_flight = 0;
    loop {
        tokio::select! {
            _ = &mut lookup_timeout, if directory_request.is_some() => {
                browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, "The session directory lookup timed out."))).await?;
                break;
            }
            frame = browser.recv() => match frame.transpose()? {
                Some(BrowserMessage::Text(text)) => {
                    if let Some(message) = control(&text, &mut in_flight)? {
                        anyhow::ensure!(ready, "Terminal has not started");
                        daemon.send(DaemonMessage::text(message.to_string())).await?;
                    }
                }
                Some(BrowserMessage::Ping(_) | BrowserMessage::Pong(_)) => (),
                _ => break,
            },
            frame = daemon.next(), if in_flight < OUTPUT_WINDOW => {
                let Some(frame) = frame.transpose()? else { break };
                let text = match frame {
                    DaemonMessage::Text(text) => text,
                    DaemonMessage::Close(_) => break,
                    _ => continue,
                };
                let msg: Value = serde_json::from_str(&text)?;
                if let Some(method) = msg["method"].as_str() {
                    let params = &msg["params"];
                    if method == "command/exec/outputDelta" && directory_request.is_none() && params["processId"] == PROCESS {
                        let data = params["deltaBase64"].as_str().context("Invalid terminal output")?;
                        in_flight += data.len();
                        event(&mut browser, json!({"method":"web/terminal/output","params":{"data":data}})).await?;
                    } else if method == "account/updated" && !workspace_routing_ready(params) {
                        fresh.clear();
                        event(&mut browser, json!({"method":"web/terminal/accountChanged"})).await?;
                        break;
                    }
                } else if msg["id"] == lookup_id && let Some(thread) = directory_request {
                    let directory = if lookup_id == DIRECTORY {
                        match session_directory(&msg, thread) {
                            Ok(Some(cwd)) => Some(cwd.to_owned()),
                            Ok(None) if fresh.available(session_ticket, thread) => {
                                // A session started in the selected folder may have no saved history yet.
                                lookup_id = LIVE_DIRECTORY;
                                daemon.send(DaemonMessage::text(json!({"id":lookup_id,"method":"thread/read","params":{"threadId":thread,"includeTurns":false}}).to_string())).await?;
                                continue;
                            }
                            _ => None,
                        }
                    } else {
                        fresh.confirmed_cwd(session_ticket, thread, &msg)
                    };
                    let Some(directory) = directory else {
                        browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, "The session working directory is unavailable."))).await?;
                        break;
                    };
                    directory_request = None;
                    cwd = Cow::Owned(directory);
                    start_shell(&mut daemon, shell.executable(), &cwd, size, Some(thread)).await?;
                } else if msg["id"] == START && directory_request.is_none() {
                    if !ready && let Some(message) = msg["error"]["message"].as_str() {
                        browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, message))).await?;
                    } else {
                        event(&mut browser, json!({"method":"web/terminal/exit","params":{"exitCode":msg["result"]["exitCode"],"message":msg["error"]["message"]}})).await?;
                    }
                    let _ = daemon.close(None).await;
                    return finish_browser(&mut browser, in_flight).await;
                } else if msg["id"] == READY && !ready && directory_request.is_none() {
                    if let Some(message) = msg["error"]["message"].as_str() {
                        browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, message))).await?;
                        break;
                    }
                    ready = true;
                    event(&mut browser, json!({"id":id,"result":{
                        "shell":shell.name(),"cwd":cwd,"fileHost":codex_config::os_host_name()
                    }})).await?;
                } else if ready && msg["id"].is_u64() {
                    event(&mut browser, msg).await?;
                }
            }
        }
    }
    // Closing this separate daemon connection terminates the shell and its PTY.
    let _ = daemon.close(None).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_directories_require_one_confirmed_saved_row() {
        let id = ThreadId::new();
        let row = json!({"id":id,"cwd":"/example/project","ephemeral":false});
        let page = |row| json!({"result":{"data":[row],"nextCursor":null}});
        assert_eq!(
            session_directory(&page(row.clone()), id).unwrap(),
            Some("/example/project")
        );
        for (field, value) in [
            ("id", json!(ThreadId::new())),
            ("cwd", json!("relative")),
            ("archived", json!(true)),
            ("ephemeral", json!(true)),
            ("attachedToThreadId", json!(ThreadId::new())),
        ] {
            let mut changed = row.clone();
            changed[field] = value;
            assert!(session_directory(&page(changed), id).is_err());
        }
        assert!(
            session_directory(&json!({"result":{"data":[row],"nextCursor":"more"}}), id).is_err()
        );
        let mut failed = page(row);
        failed["error"] = json!({"code":-32000,"message":"Unavailable"});
        assert!(session_directory(&failed, id).is_err());
        assert!(
            session_directory(&json!({"result":{"data":[],"nextCursor":null}}), id)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn launch_uses_the_console_directory_and_daemon_permissions() {
        let cmd = launch(
            Path::new("/bin/sh"),
            "/fixture/project",
            Size { rows: 24, cols: 80 },
            None,
        );
        let p = &cmd["params"];
        assert_eq!(
            p["command"],
            json!(interactive_command(Path::new("/bin/sh")))
        );
        assert_eq!(p["env"]["SHELL"], "/bin/sh");
        assert_eq!(p["env"].get(CODEX_THREAD_ID_ENV_VAR), Some(&Value::Null));
        let id = ThreadId::new();
        let session = launch(
            Path::new("/bin/sh"),
            "/fixture/project",
            Size { rows: 24, cols: 80 },
            Some(id),
        );
        assert_eq!(session["params"]["env"][CODEX_THREAD_ID_ENV_VAR], json!(id));
        assert_eq!(p["cwd"], "/fixture/project");
        assert_eq!(p["tty"], true);
        assert!(p.get("sandboxPolicy").is_none() && p.get("permissionProfile").is_none());
        assert!(
            serde_json::from_value::<Size>(json!({"rows":24,"cols":80,"cwd":"/other"})).is_err()
        );
    }

    #[test]
    fn terminal_controls_only_address_their_own_process() -> anyhow::Result<()> {
        let mut outstanding = 12;
        let write = control(
            r#"{"id":2,"method":"web/terminal/write","params":{"data":"YQ=="}}"#,
            &mut outstanding,
        )?
        .unwrap();
        assert_eq!(
            write["params"],
            json!({"processId":PROCESS,"deltaBase64":"YQ=="})
        );
        assert!(
            control(
                r#"{"id":3,"method":"web/terminal/resize","params":{"rows":0,"cols":10}}"#,
                &mut outstanding
            )
            .is_err()
        );
        assert!(
            control(
                r#"{"id":3,"method":"command/exec","params":{}}"#,
                &mut outstanding
            )
            .is_err()
        );
        assert!(control(r#"{"id":3,"method":"web/terminal/write","params":{"data":"YQ==","processId":"other"}}"#, &mut outstanding).is_err());
        assert!(
            control(
                r#"{"method":"web/terminal/ack","params":{"bytes":13}}"#,
                &mut outstanding
            )
            .is_err()
        );
        assert!(
            control(
                r#"{"method":"web/terminal/ack","params":{"bytes":12}}"#,
                &mut outstanding
            )?
            .is_none()
        );
        assert_eq!(outstanding, 0);
        Ok(())
    }
}
