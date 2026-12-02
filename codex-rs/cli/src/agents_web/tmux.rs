//! Selects an existing tmux pane or resumes the same daemon thread in a new window.

use super::UnixStream;
use super::connect_daemon;
use anyhow::Context;
use anyhow::bail;
use anyhow::ensure;
use codex_protocol::ThreadId;
use codex_tui::tmux_pane::LAUNCH_OPTION;
use futures::SinkExt;
use futures::StreamExt;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use std::path::Path;
use std::path::PathBuf;
use std::process::Output;
use std::process::Stdio;
use std::time::Duration;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;
use tokio::process::Command;
use tokio::sync::Mutex;
use tokio::time::timeout;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;

#[cfg(target_os = "linux")]
#[path = "tmux_legacy.rs"]
mod legacy;

#[path = "tmux_servers.rs"]
mod servers;

const COMMAND_TIMEOUT: Duration = Duration::from_secs(3);
const LAUNCH_GRACE: Duration = Duration::from_secs(120);

#[derive(Default)]
pub(super) struct TmuxState {
    opens: Mutex<()>,
    listed: servers::ListedSockets,
}

#[derive(Deserialize)]
#[serde(tag = "method", content = "params", deny_unknown_fields)]
enum Operation {
    #[serde(rename = "web/tmux/list")]
    List {},
    #[serde(rename = "web/tmux/open", rename_all = "camelCase")]
    Open {
        thread_id: ThreadId,
        session_id: String,
    },
}

pub(super) struct Request {
    operation: Operation,
}

impl Request {
    pub(super) fn parse(method: &str, params: Option<&Value>) -> Option<Self> {
        let op = serde_json::from_value(json!({"method":method,"params":params})).ok()?;
        if let Operation::Open { session_id, .. } = &op
            && !servers::valid_target(session_id)
        {
            return None;
        }
        Some(Self { operation: op })
    }

    pub(super) async fn run(
        self,
        socket: &Path,
        service_cwd: &Path,
        state: &TmuxState,
    ) -> anyhow::Result<Value> {
        let tmux = Tmux::installed()?;
        match self.operation {
            Operation::List {} => {
                Ok(json!({"sessions":servers::list(&tmux, &state.listed).await?}))
            }
            Operation::Open {
                thread_id,
                session_id,
            } => {
                let target = timeout(Duration::from_secs(8), thread_directory(socket, thread_id))
                    .await
                    .context("The shared daemon did not respond in time.")??;
                let _lock = timeout(Duration::from_secs(10), state.opens.lock())
                    .await
                    .context("Another tmux window is still opening. Try again.")?;
                let (tmux, session_id) = servers::resolve(tmux, &session_id, &state.listed).await?;
                let exe = launcher()?;
                let opened = tmux
                    .open(&session_id, thread_id, &exe, socket, &target, service_cwd)
                    .await?;
                Ok(serde_json::to_value(opened)?)
            }
        }
    }
}

fn launcher() -> anyhow::Result<PathBuf> {
    let current =
        std::env::current_exe().context("Could not locate the running Codex executable.")?;
    Ok(std::env::args_os()
        .next()
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && p.canonicalize().is_ok_and(|path| path == current))
        .unwrap_or(current))
}

struct Target {
    rollout: Option<PathBuf>,
    home: PathBuf,
    cwd: PathBuf,
    name: Option<String>,
}

async fn rpc(
    daemon: &mut WebSocketStream<UnixStream>,
    id: u64,
    method: &str,
    params: Value,
) -> anyhow::Result<Value> {
    daemon
        .send(Message::text(
            json!({"id":id,"method":method,"params":params}).to_string(),
        ))
        .await?;
    while let Some(frame) = daemon.next().await {
        let Message::Text(text) = frame? else {
            continue;
        };
        let mut reply: Value = serde_json::from_str(&text)?;
        if reply["id"].as_u64() == Some(id) && reply.get("method").is_none() {
            ensure!(
                reply.get("result").is_some(),
                "The shared daemon could not confirm the requested session."
            );
            return Ok(reply["result"].take());
        }
    }
    bail!("The shared daemon closed the connection.")
}

async fn metadata_connection(
    socket: &Path,
) -> anyhow::Result<(WebSocketStream<UnixStream>, PathBuf)> {
    let mut daemon = connect_daemon(socket).await?;
    let init=rpc(&mut daemon,1,"initialize",json!({"clientInfo":{"name":"codex_agents_web_tmux","version":env!("CARGO_PKG_VERSION")},"capabilities":{"experimentalApi":true}})).await?;
    let home = PathBuf::from(
        init["codexHome"]
            .as_str()
            .context("The shared daemon did not confirm its Codex home.")?,
    );
    ensure!(
        home.is_absolute(),
        "The daemon returned an invalid Codex home."
    );
    daemon
        .send(Message::text(r#"{"method":"initialized"}"#))
        .await?;
    Ok((daemon, home))
}

async fn thread_directory(socket: &Path, thread_id: ThreadId) -> anyhow::Result<Target> {
    let (mut daemon, home) = metadata_connection(socket).await?;
    let result = rpc(
        &mut daemon,
        2,
        "thread/read",
        json!({"threadId":thread_id,"includeTurns":false}),
    )
    .await?;
    let thread = &result["thread"];
    ensure!(
        thread["id"].as_str() == Some(thread_id.to_string().as_str()),
        "This session is unavailable on the shared daemon."
    );
    let cwd = PathBuf::from(
        thread["cwd"]
            .as_str()
            .context("The session has no local working directory.")?,
    );
    ensure!(
        cwd.is_absolute(),
        "The session has no local working directory."
    );
    Ok(Target {
        rollout: thread["path"]
            .as_str()
            .filter(|_| thread["ephemeral"].as_bool() != Some(true))
            .map(PathBuf::from),
        home,
        cwd,
        name: thread["name"].as_str().map(str::to_owned),
    })
}

fn valid_id(value: &str, prefix: u8) -> bool {
    let bytes = value.as_bytes();
    bytes.first() == Some(&prefix)
        && bytes.len() > 1
        && bytes.len() <= 11
        && bytes[1..].iter().all(u8::is_ascii_digit)
}

#[derive(Serialize)]
struct Session {
    #[serde(skip_serializing_if = "Option::is_none", rename = "serverName")]
    server_name: Option<String>,
    id: String,
    name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Opened {
    reused: bool,
    window_id: String,
    pane_id: String,
}

#[derive(Clone)]
struct Tmux {
    executable: PathBuf,
    socket: Option<PathBuf>,
}

impl Tmux {
    fn installed() -> anyhow::Result<Self> {
        let executable = codex_utils_path::system_executable("tmux")
            .context("tmux is not installed on this host.")?;
        let socket = std::env::var("TMUX")
            .ok()
            .and_then(|tmux| tmux.rsplitn(3, ',').nth(2).map(PathBuf::from))
            .filter(|p| p.is_absolute());
        Ok(Self { executable, socket })
    }

    async fn output(&self, args: &[&str]) -> anyhow::Result<Output> {
        let mut cmd = Command::new(&self.executable);
        cmd.args(["-u", "-N"])
            .env("LC_ALL", "C")
            .env_remove("TMUX")
            .env_remove("TMUX_PANE");
        if let Some(socket) = &self.socket {
            cmd.arg("-S").arg(socket);
        }
        let output = timeout(
            COMMAND_TIMEOUT,
            cmd.args(args)
                .stdin(Stdio::null())
                .kill_on_drop(true)
                .output(),
        )
        .await
        .context("tmux did not respond in time.")??;
        Ok(output)
    }

    async fn command(&self, args: &[&str]) -> anyhow::Result<String> {
        let output = self.output(args).await?;
        ensure!(
            output.status.success(),
            "tmux: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
        Ok(String::from_utf8(output.stdout)?)
    }

    async fn sessions(&self) -> anyhow::Result<Vec<Session>> {
        let output = self
            .output(&["list-sessions", "-F", "#{session_id}\t#{session_name}"])
            .await?;
        let err = String::from_utf8_lossy(&output.stderr);
        if !output.status.success()
            && (err.contains("no server running")
                || err.contains("No such file or directory")
                || err.contains("no sessions"))
        {
            return Ok(Vec::new());
        }
        ensure!(output.status.success(), "tmux: {}", err.trim());
        Ok(std::str::from_utf8(&output.stdout)?
            .lines()
            .filter_map(|line| {
                let (id, name) = line.split_once('\t')?;
                valid_id(id, b'$').then(|| Session {
                    server_name: None,
                    id: id.to_owned(),
                    name: name.to_owned(),
                })
            })
            .collect())
    }

    async fn open(
        &self,
        session: &str,
        thread: ThreadId,
        exe: &Path,
        socket: &Path,
        target: &Target,
        service_cwd: &Path,
    ) -> anyhow::Result<Opened> {
        ensure!(valid_id(session, b'$'), "Invalid tmux session ID.");
        let fingerprint = codex_tui::tmux_pane::daemon_fingerprint(socket)?;
        let format = format!(
            "#{{session_id}}\t#{{window_id}}\t#{{pane_id}}\t#{{pane_pid}}\t#{{pane_tty}}\t#{{pane_dead}}\t#{{{}}}\t#{{{LAUNCH_OPTION}}}\t#{{pane_title}}",
            codex_tui::tmux_pane::THREAD_OPTION
        );
        let panes = self
            .command(&["list-panes", "-s", "-t", session, "-F", &format])
            .await?;
        for line in panes.lines() {
            let parts: Vec<_> = line.splitn(9, '\t').collect();
            let [owner, window, pane, pid, tty, "0", marker, launch, _] = parts.as_slice() else {
                continue;
            };
            if *owner != session || !valid_id(window, b'@') || !valid_id(pane, b'%') {
                continue;
            }
            let matches = if !marker.is_empty() {
                active_marker(marker, thread, &fingerprint, Path::new(tty)).await
            } else {
                launching_marker(launch, thread, &fingerprint, pid, Path::new(tty))
            };
            if matches {
                if let Err(error) = self.focus(session, window, pane).await {
                    let remaining = self
                        .command(&["list-panes", "-s", "-t", session, "-F", "#{pane_id}"])
                        .await?;
                    if remaining.lines().any(|id| id == *pane) {
                        return Err(error);
                    }
                    continue;
                }
                return Ok(Opened {
                    reused: true,
                    window_id: (*window).to_owned(),
                    pane_id: (*pane).to_owned(),
                });
            }
        }
        #[cfg(target_os = "linux")]
        if let Some(name) = target.name.as_deref()
            && let Some((window, pane)) =
                legacy::find(self, &panes, session, name, thread, exe, socket).await
        {
            self.focus(session, window, pane).await?;
            return Ok(Opened {
                reused: true,
                window_id: window.to_owned(),
                pane_id: pane.to_owned(),
            });
        }
        let rollout = target
            .rollout
            .as_deref()
            .context("This session has no saved conversation to resume in another window.")?;
        ensure!(
            codex_rollout::existing_rollout_path(rollout)
                .await
                .is_some(),
            "This session has no saved conversation yet. Send its first message before opening another window."
        );
        let cwd = if target.cwd.is_dir() {
            target.cwd.as_path()
        } else {
            service_cwd
        };
        let home = &target.home;
        let env = format!(
            "CODEX_HOME={}",
            home.to_str().context("Invalid Codex home")?
        );
        let remote = format!(
            "unix://{}",
            socket.to_str().context("Invalid daemon socket")?
        );
        let dest = format!("{session}:");
        let uuid = thread.to_string();
        // tmux expands -c as a format. Escape the one format introducer in a literal directory.
        let start = cwd
            .to_str()
            .context("Invalid working directory")?
            .replace('#', "##");
        let launched = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        let marker = format!("#{{pane_pid}}:{uuid}:{fingerprint}:{launched}");
        let output = self
            .command(&[
                "new-window",
                "-P",
                "-F",
                "#{window_id}\t#{pane_id}",
                "-t",
                &dest,
                "-c",
                &start,
                "-e",
                &env,
                "--",
                exe.to_str().context("Invalid Codex executable path")?,
                "--remote",
                &remote,
                "resume",
                &uuid,
                ";",
                "set-option",
                "-pF",
                "-t",
                &dest,
                LAUNCH_OPTION,
                &marker,
            ])
            .await?;
        let (window, pane) = output
            .trim_end_matches('\n')
            .split_once('\t')
            .context("tmux did not return the new window and pane")?;
        ensure!(
            valid_id(window, b'@') && valid_id(pane, b'%'),
            "tmux returned invalid window or pane IDs"
        );
        Ok(Opened {
            reused: false,
            window_id: window.to_owned(),
            pane_id: pane.to_owned(),
        })
    }

    async fn focus(&self, session: &str, window: &str, pane: &str) -> anyhow::Result<()> {
        self.command(&[
            "select-window",
            "-t",
            &format!("{session}:{window}"),
            ";",
            "select-pane",
            "-t",
            &format!("{session}:{window}.{pane}"),
        ])
        .await?;
        Ok(())
    }
}

async fn active_marker(marker: &str, thread: ThreadId, fingerprint: &str, tty: &Path) -> bool {
    let mut fields = marker.split(':');
    let (Some(pid), Some(id), Some(daemon), Some(instance), None) = (
        fields.next().and_then(|p| p.parse::<u32>().ok()),
        fields.next(),
        fields.next(),
        fields.next().and_then(|n| n.parse::<u64>().ok()),
        fields.next(),
    ) else {
        return false;
    };
    id == thread.to_string()
        && daemon == fingerprint
        && foreground_on_tty(pid, tty)
        && codex_tui::tmux_pane::process_instance_id(pid).await == Some(instance)
}

fn launching_marker(
    marker: &str,
    thread: ThreadId,
    fingerprint: &str,
    pane_pid: &str,
    tty: &Path,
) -> bool {
    let mut fields = marker.split(':');
    let (Some(pid), Some(id), Some(daemon), Some(time), None) = (
        fields.next(),
        fields.next(),
        fields.next(),
        fields.next().and_then(|n| n.parse::<u64>().ok()),
        fields.next(),
    ) else {
        return false;
    };
    let Some(now) = SystemTime::now().duration_since(UNIX_EPOCH).ok() else {
        return false;
    };
    pid == pane_pid
        && id == thread.to_string()
        && daemon == fingerprint
        && now
            .checked_sub(Duration::from_secs(time))
            .is_some_and(|elapsed| elapsed <= LAUNCH_GRACE)
        && pid
            .parse::<u32>()
            .ok()
            .is_some_and(|pid| foreground_on_tty(pid, tty))
}

#[cfg(target_os = "linux")]
fn foreground_on_tty(pid: u32, tty: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
        return false;
    };
    let Some((_, fields)) = stat.rsplit_once(") ") else {
        return false;
    };
    let mut fields = fields.split_whitespace();
    let group = fields.nth(2).and_then(|n| n.parse::<u32>().ok());
    let device = fields
        .nth(1)
        .and_then(|n| n.parse::<i32>().ok())
        .map(|n| u64::from(n as u32));
    let foreground = fields.next().and_then(|n| n.parse::<u32>().ok());
    group.is_some_and(|g| g > 0 && Some(g) == foreground)
        && tty
            .metadata()
            .ok()
            .is_some_and(|m| Some(m.rdev()) == device)
}

#[cfg(target_os = "macos")]
fn foreground_on_tty(pid: u32, tty: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let Ok(pid) = i32::try_from(pid) else {
        return false;
    };
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
    // SAFETY: the buffer is valid for a single proc_bsdinfo. Only a complete result is initialized.
    if unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        )
    } != size
    {
        return false;
    }
    let info = unsafe { info.assume_init() };
    info.pbi_pgid != 0
        && info.pbi_pgid == info.e_tpgid
        && tty
            .metadata()
            .is_ok_and(|m| m.rdev() == u64::from(info.e_tdev))
}

#[cfg(test)]
#[path = "tmux_tests.rs"]
mod tests;
