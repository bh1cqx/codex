//! Reuses older, unmarked Linux TUIs only when their visible title and live daemon connection agree.

use super::Tmux;
use super::foreground_on_tty;
use super::metadata_connection;
use super::rpc;
use super::valid_id;
use codex_protocol::ThreadId;
use serde_json::json;
use std::collections::HashSet;
use std::ffi::OsStr;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;
use tokio::time::timeout;

fn title_match(title: &str, name: &str) -> bool {
    let name = name.trim();
    if name.is_empty()
        || name.chars().count() > 48
        || name.ends_with("...")
        || name.ends_with('…')
        || name.contains(" | ")
        || name.split_whitespace().collect::<Vec<_>>().join(" ") != name
        || name.chars().any(char::is_control)
    {
        return false;
    }
    // Preserve literal leading decorations in names. The uniqueness check compares every candidate.
    if title == name {
        return true;
    }
    let title = title
        .strip_prefix("[ ! ] Action Required | ")
        .or_else(|| title.strip_prefix("[ . ] Action Required | "))
        .unwrap_or(title);
    if title == name {
        return true;
    }
    let title = title.strip_prefix("● ").unwrap_or(title);
    const SPINNERS: &str = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
    let mut chars = title.chars();
    title == name
        || (chars.next().is_some_and(|first| SPINNERS.contains(first))
            && chars.as_str().strip_prefix(' ') == Some(name))
}

/// Return only when every active and archived result page establishes a unique name.
async fn unique(socket: &Path, name: &str, id: ThreadId, pane_title: &str) -> Option<()> {
    let (mut daemon, _) = metadata_connection(socket).await.ok()?;
    let mut found = false;
    let mut serial = 1;
    for archived in [false, true] {
        let mut cursor = None::<String>;
        let mut cursors = HashSet::new();
        loop {
            serial += 1;
            let params = json!({
                "searchTerm":name.split_whitespace().max_by_key(|word| word.len())?, "useStateDbOnly":true, "includeAttachedThreads":true,
                "currentAccountOnly":false, "modelProviders":[], "archived":archived,
                "sortKey":"created_at", "limit":100, "cursor":cursor,
                "sourceKinds":["cli","vscode","exec","appServer","subAgent","subAgentReview",
                    "subAgentCompact","subAgentThreadSpawn","subAgentOther","unknown"]
            });
            let result = rpc(&mut daemon, serial, "thread/list", params).await.ok()?;
            for row in result["data"].as_array()? {
                if let Some(row_name) = row["name"].as_str()
                    && title_match(
                        pane_title,
                        &row_name.split_whitespace().collect::<Vec<_>>().join(" "),
                    )
                {
                    if row["id"].as_str() != Some(&id.to_string()) {
                        return None;
                    }
                    found = true;
                }
            }
            cursor = result["nextCursor"].as_str().map(str::to_owned);
            let Some(next) = &cursor else {
                break;
            };
            if !cursors.insert(next.clone()) {
                return None;
            }
        }
    }
    found.then_some(())
}

// ss displays a named server endpoint and its connected client's inode on the same row.
fn peer_inodes(output: &str, socket: &Path) -> HashSet<u64> {
    let Some(wanted) = socket.to_str() else {
        return HashSet::new();
    };
    output
        .lines()
        .filter_map(|row| {
            let mut rest = row.trim();
            for field in ["u_str", "ESTAB"] {
                let (prefix, tail) = rest.split_once(char::is_whitespace)?;
                if prefix != field {
                    return None;
                }
                rest = tail.trim_start();
            }
            for _ in 0..2 {
                let (n, tail) = rest.split_once(char::is_whitespace)?;
                n.parse::<u64>().ok()?;
                rest = tail.trim_start();
            }
            let (left, client) = rest.rsplit_once(char::is_whitespace)?;
            let (left, remote) = left.trim_end().rsplit_once(char::is_whitespace)?;
            if remote != "*" {
                return None;
            }
            let (address, server) = left.trim_end().rsplit_once(char::is_whitespace)?;
            server.parse::<u64>().ok()?;
            (address.trim_end() == wanted)
                .then(|| client.parse::<u64>().ok())
                .flatten()
        })
        .collect()
}

async fn connected_clients(socket: &Path) -> Option<HashSet<u64>> {
    let absolute = socket.canonicalize().ok()?;
    let ss = codex_utils_path::linux_system_executable("ss")?;
    let out = timeout(
        Duration::from_secs(2),
        Command::new(ss)
            .args(["-xHn"])
            .env("LC_ALL", "C")
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = std::str::from_utf8(&out.stdout).ok()?;
    let mut peers = peer_inodes(text, &absolute);
    if absolute != socket {
        peers.extend(peer_inodes(text, socket));
    }
    Some(peers)
}

fn running_codex(path: &Path, launcher: &Path, argv0: &[u8]) -> bool {
    // ccx may have advanced its symlink since a terminal opened the previous build.
    path == launcher.canonicalize().unwrap_or_default()
        || (path.file_name() == Some(OsStr::new("codex"))
            && matches!(
                Path::new(OsStr::from_bytes(argv0))
                    .file_name()
                    .and_then(OsStr::to_str),
                Some("ccx" | "codex")
            ))
}

fn process_shows_daemon(pid: u32, tty: &Path, launcher: &Path, peers: &HashSet<u64>) -> bool {
    if !foreground_on_tty(pid, tty) {
        return false;
    }
    let root = PathBuf::from(format!("/proc/{pid}"));
    let (Ok(exe), Ok(cmd)) = (
        std::fs::read_link(root.join("exe")),
        std::fs::read(root.join("cmdline")),
    ) else {
        return false;
    };
    let mut args = cmd.split(|c| *c == 0).filter(|item| !item.is_empty());
    if !args
        .next()
        .is_some_and(|argv0| running_codex(&exe, launcher, argv0))
    {
        return false;
    }
    let args: Vec<_> = args.collect();
    if !matches!(
        args.as_slice(),
        [] | [b"agents"] | [b"resume", _] | [b"--remote", _, b"resume", _]
    ) {
        return false;
    }
    std::fs::read_dir(root.join("fd")).is_ok_and(|fds| {
        fds.flatten().any(|entry| {
            std::fs::read_link(entry.path())
                .ok()
                .and_then(|link| {
                    link.to_str()?
                        .strip_prefix("socket:[")?
                        .strip_suffix(']')?
                        .parse::<u64>()
                        .ok()
                })
                .is_some_and(|fd| peers.contains(&fd))
        })
    })
}

fn foreground_codex(shell: u32, tty: &Path, launcher: &Path, peers: &HashSet<u64>) -> Option<u32> {
    // A TUI may be a foreground child of an interactive pane shell. Inspect only this pane's tree.
    let mut children = vec![shell];
    let mut seen = HashSet::new();
    while let Some(pid) = children.pop() {
        if !seen.insert(pid) {
            continue;
        }
        if process_shows_daemon(pid, tty, launcher, peers) {
            return Some(pid);
        }
        // Linux records a parent's children by task. The pane command and shell normally use the main task.
        if let Ok(list) = std::fs::read_to_string(format!("/proc/{pid}/task/{pid}/children")) {
            children.extend(
                list.split_whitespace()
                    .filter_map(|child| child.parse::<u32>().ok()),
            );
        }
        if seen.len() > 256 {
            return None;
        }
    }
    None
}

pub(super) async fn find<'a>(
    tmux: &Tmux,
    panes: &'a str,
    session: &str,
    name: &str,
    thread: ThreadId,
    exe: &Path,
    socket: &Path,
) -> Option<(&'a str, &'a str)> {
    let mut peers = None;
    for row in panes.lines() {
        let parts: Vec<_> = row.splitn(9, '\t').collect();
        let [owner, window, pane, shell, tty, "0", "", "", title] = parts.as_slice() else {
            continue;
        };
        if *owner != session
            || !valid_id(window, b'@')
            || !valid_id(pane, b'%')
            || !title_match(title, name)
        {
            continue;
        }
        if peers.is_none() {
            peers = connected_clients(socket).await;
        }
        let Ok(shell) = shell.parse::<u32>() else {
            continue;
        };
        let tty = Path::new(tty);
        let Some(pid) = foreground_codex(shell, tty, exe, peers.as_ref()?) else {
            continue;
        };
        let Some(start) = codex_tui::tmux_pane::process_instance_id(pid).await else {
            continue;
        };
        timeout(Duration::from_secs(4), unique(socket, name, thread, title))
            .await
            .ok()??;
        let target = format!("{session}:{window}.{pane}");
        let proof = tmux
            .command(&[
                "display-message",
                "-p",
                "-t",
                &target,
                "#{session_id}\t#{pane_id}\t#{@ccx_active_thread}\t#{pane_title}",
            ])
            .await
            .ok()?;
        let verified: Vec<_> = proof.trim_end_matches('\n').splitn(4, '\t').collect();
        if matches!(verified.as_slice(),[s,p,"",visible] if *s==session && *p==*pane && title_match(visible,name))
            && codex_tui::tmux_pane::process_instance_id(pid).await == Some(start)
            && foreground_on_tty(pid, tty)
        {
            return Some((window, pane));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::Context;
    use futures::SinkExt;
    use futures::StreamExt;
    use serde_json::Value;
    use tokio_tungstenite::tungstenite::Message;

    #[test]
    fn matches_only_complete_session_titles_and_documented_activity() {
        assert!(title_match("Working session", "Working session"));
        assert!(title_match("⠙ Working session", "Working session"));
        assert!(title_match("● ⠙ Working session", "Working session"));
        assert!(title_match(
            "[ ! ] Action Required | Working session",
            "Working session"
        ));
        for title in [
            "other Working session",
            "Working",
            "name | Working session",
            "Working session...",
            "X Working session",
        ] {
            assert!(!title_match(title, "Working session"));
        }
        assert!(!title_match("Truncated...", "Truncated..."));
        assert!(running_codex(
            Path::new("/old/build/target/release/codex"),
            Path::new("/new/release"),
            b"/home/user/bin/ccx"
        ));
        assert!(!running_codex(
            Path::new("/bin/bash"),
            Path::new("/new/release"),
            b"ccx"
        ));
        let line = "u_str ESTAB 0 0 /tmp/test socket 100 * 444\nu_str ESTAB 0 0 /tmp/test socket other 200 * 555\nu_str ESTAB 0 0 * 444 * 100";
        assert_eq!(
            peer_inodes(line, Path::new("/tmp/test socket")),
            HashSet::from([444])
        );
        assert!(peer_inodes(line, Path::new("/tmp/test")).is_empty());
    }

    #[tokio::test]
    async fn duplicate_name_on_a_later_page_prevents_legacy_selection() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let socket = temp.path().join("daemon.sock");
        let source = tokio::net::UnixListener::bind(&socket)?;
        let id = ThreadId::new();
        let fake = tokio::spawn(async move {
            let (client, _) = source.accept().await?;
            let mut ws = tokio_tungstenite::accept_async(client).await?;
            let _ = ws.next().await.context("initialize")??;
            ws.send(Message::text(
                json!({"id":1,"result":{"codexHome":"/absolute"}}).to_string(),
            ))
            .await?;
            let _ = ws.next().await.context("initialized")??;
            for (wanted_cursor, row, more) in [
                (None, id, Some("next")),
                (Some("next"), ThreadId::new(), None),
            ] {
                let read: Value =
                    serde_json::from_str(&ws.next().await.context("thread/list")??.into_text()?)?;
                assert_eq!(read["params"]["searchTerm"], "sample");
                assert_eq!(read["params"]["useStateDbOnly"], true);
                assert_eq!(read["params"]["cursor"].as_str(), wanted_cursor);
                ws.send(Message::text(json!({"id":read["id"],"result":{"data":[{"id":row,"name":"sample"}],"nextCursor":more}}).to_string())).await?;
            }
            anyhow::Ok(())
        });
        assert!(unique(&socket, "sample", id, "⠋ sample").await.is_none());
        fake.await??;
        Ok(())
    }
}
