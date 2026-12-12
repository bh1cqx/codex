//! One authenticated browser connection owns one interactive shell in the console workspace.
use super::BrowserMessage;
use super::DaemonMessage;
use super::JSONRPCRequest;
use super::RequestId;
use super::UnixStream;
use super::WebSocket;
use super::WebSocketStream;
use super::daemon_rpc;
use super::rpc_error;
use super::workspace_routing_ready;
use anyhow::Context;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use futures::SinkExt;
use futures::StreamExt;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use std::path::Path;
use std::time::Duration;

const PROCESS: &str = "workspace-terminal";
const START: &str = "terminal-process";
const READY: &str = "terminal-ready";
const OUTPUT_WINDOW: usize = 256 * 1024;
const MAX_INPUT: usize = 64 * 1024;

pub(super) struct Open {
    id: RequestId,
    size: Size,
}

impl Open {
    pub(super) fn parse(request: &JSONRPCRequest) -> Option<Self> {
        let size: Size = serde_json::from_value(request.params.clone()?).ok()?;
        size.valid().then(|| Self {
            id: request.id.clone(),
            size,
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

fn launch(shell: &Path, cwd: &str, size: Size) -> Value {
    json!({"id": START, "method": "command/exec", "params": {
        "command": interactive_command(shell), "cwd": cwd, "processId": PROCESS, "tty": true,
        "size": size, "disableTimeout": true, "disableOutputCap": true,
        "env": {"TERM":"xterm-256color", "COLORTERM":"truecolor", "SHELL":shell}
    }})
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

pub(super) async fn serve(
    mut browser: WebSocket,
    mut daemon: WebSocketStream<UnixStream>,
    cwd: &str,
    open: Open,
) -> anyhow::Result<()> {
    let Open { id, size } = open;
    let init = json!({"clientInfo":{"name":"codex_web_terminal","version":env!("CARGO_PKG_VERSION")},"capabilities":{}});
    let initialized = tokio::time::timeout(
        Duration::from_secs(10),
        daemon_rpc(&mut daemon, 0, "initialize", Some(init)),
    )
    .await;
    if !matches!(initialized, Ok(Ok(_))) {
        browser
            .send(BrowserMessage::text(rpc_error(
                Some(&id),
                -32000,
                "Could not connect the terminal to the local daemon.",
            )))
            .await?;
        return Ok(());
    }
    let shell = codex_core::shell::default_user_shell();
    daemon
        .send(DaemonMessage::text(r#"{"method":"initialized"}"#))
        .await?;
    daemon
        .send(DaemonMessage::text(
            launch(shell.executable(), cwd, size).to_string(),
        ))
        .await?;
    // Process controls are serialized with launch for this connection and process ID.
    // A resize acknowledgement proves that stdin is ready, even for a silent shell.
    daemon.send(DaemonMessage::text(json!({"id":READY,"method":"command/exec/resize","params":{"processId":PROCESS,"size":size}}).to_string())).await?;
    let mut ready = false;
    let mut in_flight = 0;
    loop {
        tokio::select! {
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
                    if method == "command/exec/outputDelta" && params["processId"] == PROCESS {
                        let data = params["deltaBase64"].as_str().context("Invalid terminal output")?;
                        in_flight += data.len();
                        event(&mut browser, json!({"method":"web/terminal/output","params":{"data":data}})).await?;
                    } else if method == "account/updated" && !workspace_routing_ready(params) {
                        event(&mut browser, json!({"method":"web/terminal/accountChanged"})).await?;
                        break;
                    }
                } else if msg["id"] == START {
                    if !ready && let Some(message) = msg["error"]["message"].as_str() {
                        browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, message))).await?;
                    } else {
                        event(&mut browser, json!({"method":"web/terminal/exit","params":{"exitCode":msg["result"]["exitCode"],"message":msg["error"]["message"]}})).await?;
                    }
                    break;
                } else if msg["id"] == READY && !ready {
                    if let Some(message) = msg["error"]["message"].as_str() {
                        browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, message))).await?;
                        break;
                    }
                    ready = true;
                    event(&mut browser, json!({"id":id,"result":{"shell": shell.name(),"cwd":cwd}})).await?;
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
    fn launch_uses_the_console_directory_and_daemon_permissions() {
        let cmd = launch(
            Path::new("/bin/sh"),
            "/fixture/project",
            Size { rows: 24, cols: 80 },
        );
        let p = &cmd["params"];
        assert_eq!(
            p["command"],
            json!(interactive_command(Path::new("/bin/sh")))
        );
        assert_eq!(p["env"]["SHELL"], "/bin/sh");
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
