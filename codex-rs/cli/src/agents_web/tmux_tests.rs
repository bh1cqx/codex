use super::*;
use std::os::unix::fs::PermissionsExt;
use std::process::Command as StdCommand;

#[test]
fn web_requests_accept_only_thread_and_session_ids() {
    let id = ThreadId::new();
    assert!(Request::parse("web/tmux/list", Some(&json!({}))).is_some());
    assert!(Request::parse("web/tmux/list", Some(&json!({"socket":"custom"}))).is_none());
    assert!(
        Request::parse(
            "web/tmux/open",
            Some(&json!({"threadId":id,"sessionId":"$14"}))
        )
        .is_some()
    );
    for params in [
        json!({"threadId":id,"sessionId":"$1;new"}),
        json!({"threadId":id,"sessionId":"sample"}),
        json!({"threadId":"invalid","sessionId":"$1"}),
        json!({"threadId":id,"sessionId":"$1","command":"unexpected"}),
    ] {
        assert!(Request::parse("web/tmux/open", Some(&params)).is_none());
    }
}

struct Fixture {
    tmux: Tmux,
    home: tempfile::TempDir,
}
impl Fixture {
    fn new() -> Option<Self> {
        let executable = codex_utils_path::system_executable("tmux")?;
        let home = tempfile::tempdir().unwrap();
        let socket = home.path().join("tmux.sock");
        Some(Self {
            tmux: Tmux {
                executable,
                socket: Some(socket),
            },
            home,
        })
    }
    fn setup(&self, args: &[&str]) -> anyhow::Result<()> {
        let output = StdCommand::new(&self.tmux.executable)
            .args(["-f", "/dev/null", "-S"])
            .arg(self.tmux.socket.as_ref().unwrap())
            .env_remove("TMUX")
            .env_remove("TMUX_PANE")
            .args(args)
            .output()?;
        ensure!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        Ok(())
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.setup(&["-N", "kill-server"]);
    }
}

#[tokio::test]
async fn opens_once_in_selected_session_and_finds_the_active_thread_in_a_split()
-> anyhow::Result<()> {
    let Some(f) = Fixture::new() else {
        return Ok(());
    };
    let tmux = &f.tmux;
    assert!(tmux.sessions().await?.is_empty());
    assert!(!tmux.socket.as_ref().unwrap().exists());
    let thread = ThreadId::new();
    let socket = f.home.path().join("daemon socket");
    let _daemon = std::os::unix::net::UnixListener::bind(&socket)?;
    f.setup(&["new-session", "-d", "-s", "first", "/bin/sleep", "60"])?;
    f.setup(&["new-session", "-d", "-s", "second", "/bin/sleep", "60"])?;
    let sessions = tmux.sessions().await?;
    let first = &sessions.iter().find(|s| s.name == "first").unwrap().id;
    let second = &sessions.iter().find(|s| s.name == "second").unwrap().id;
    let cwd = f.home.path().join("work #S with spaces");
    std::fs::create_dir(&cwd)?;
    let codex_home = f.home.path().join("Codex home");
    std::fs::create_dir(&codex_home)?;
    std::os::unix::fs::symlink(&tmux.executable, codex_home.join("tmux"))?;
    let exe = f.home.path().join("fixture ccx");
    std::fs::write(
        &exe,
        r#"#!/bin/sh
printf '%s\n' "$@" "$PWD" "$CODEX_HOME" > "$CODEX_HOME/args"
"$CODEX_HOME/tmux" wait-for -S args-written
exec /bin/sleep 60
"#,
    )?;
    std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o700))?;
    let rollout = f.home.path().join("thread.jsonl");
    let target = Target {
        home: codex_home.clone(),
        cwd: cwd.clone(),
        name: None,
        rollout: Some(rollout.clone()),
    };
    assert!(
        tmux.open(first, thread, &exe, &socket, &target, &cwd)
            .await
            .is_err()
    );
    std::fs::write(&rollout, "{}\n")?;
    let created = tmux
        .open(first, thread, &exe, &socket, &target, &cwd)
        .await?;
    assert!(!created.reused);
    let linked = tmux
        .open(first, thread, &exe, &socket, &target, &cwd)
        .await?;
    assert!(linked.reused);
    let blank = Target {
        home: codex_home.clone(),
        cwd: cwd.clone(),
        name: None,
        rollout: None,
    };
    assert!(
        tmux.open(first, thread, &exe, &socket, &blank, &cwd)
            .await?
            .reused
    );
    assert_eq!(linked.window_id, created.window_id);
    assert_eq!(linked.pane_id, created.pane_id);
    assert_eq!(
        tmux.command(&["list-windows", "-t", first, "-F", "#{window_id}"])
            .await?
            .lines()
            .count(),
        2
    );
    assert_eq!(
        tmux.command(&["list-windows", "-t", second, "-F", "#{window_id}"])
            .await?
            .lines()
            .count(),
        1
    );
    tmux.command(&["wait-for", "args-written"]).await?;
    let args = std::fs::read_to_string(codex_home.join("args"))?;
    assert_eq!(
        args,
        format!(
            "--remote\nunix://{}\nresume\n{thread}\n{}\n{}\n",
            socket.display(),
            cwd.display(),
            codex_home.display()
        )
    );
    // The same TUI can switch to a different thread after launch. Its live marker takes precedence.
    let other = ThreadId::new();
    let split = tmux
        .command(&[
            "split-window",
            "-d",
            "-t",
            &created.pane_id,
            "-P",
            "-F",
            "#{pane_id} #{pane_pid}",
            "--",
            "/bin/sleep",
            "60",
        ])
        .await?;
    let (split, pid) = split.trim().split_once(' ').unwrap();
    let fingerprint = codex_tui::tmux_pane::daemon_fingerprint(&socket)?;
    let marker =
        |id: ThreadId, pid: &str, instance: u64| format!("{pid}:{id}:{fingerprint}:{instance}");
    let start = codex_tui::tmux_pane::process_instance_id(pid.parse()?)
        .await
        .unwrap();
    tmux.command(&[
        "set-option",
        "-p",
        "-t",
        split,
        codex_tui::tmux_pane::THREAD_OPTION,
        &marker(other, pid, start),
    ])
    .await?;
    tmux.command(&["select-window", "-t", &format!("{first}:0")])
        .await?;
    let reused = tmux
        .open(first, other, &exe, &socket, &target, &cwd)
        .await?;
    assert!(reused.reused);
    assert_eq!(reused.pane_id, split);
    assert_eq!(
        tmux.command(&["display-message", "-p", "-t", first, "#{pane_id}"])
            .await?
            .trim(),
        split
    );
    let different_session = tmux
        .open(second, other, &exe, &socket, &target, &cwd)
        .await?;
    assert!(!different_session.reused);
    tmux.command(&[
        "set-option",
        "-p",
        "-t",
        split,
        codex_tui::tmux_pane::THREAD_OPTION,
        &marker(other, pid, start + 1),
    ])
    .await?;
    assert!(
        !tmux
            .open(first, other, &exe, &socket, &target, &cwd)
            .await?
            .reused
    );
    Ok(())
}

#[tokio::test]
async fn verifies_the_exact_row_against_the_shared_daemon_before_opening() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("daemon.sock");
    let source = tokio::net::UnixListener::bind(&path)?;
    let thread = ThreadId::new();
    let expected = dir.path().to_owned();
    let daemon = tokio::spawn(async move {
        for wrong in [false, true] {
            let (socket, _) = source.accept().await?;
            let mut peer = tokio_tungstenite::accept_async(socket).await?;
            let init: Value =
                serde_json::from_str(&peer.next().await.context("initialize")??.into_text()?)?;
            assert_eq!(init["method"], "initialize");
            peer.send(Message::text(
                json!({"id":init["id"],"result":{"codexHome":expected}}).to_string(),
            ))
            .await?;
            let initialized: Value =
                serde_json::from_str(&peer.next().await.context("initialized")??.into_text()?)?;
            assert_eq!(initialized["method"], "initialized");
            let read: Value =
                serde_json::from_str(&peer.next().await.context("metadata read")??.into_text()?)?;
            assert_eq!(read["method"], "thread/read");
            assert_eq!(
                read["params"],
                json!({"threadId":thread,"includeTurns":false})
            );
            let returned = if wrong { ThreadId::new() } else { thread };
            peer.send(Message::text(
                json!({"id":read["id"],"result":{"thread":{"id":returned,"cwd":expected}}})
                    .to_string(),
            ))
            .await?;
        }
        anyhow::Ok(())
    });
    let target = thread_directory(&path, thread).await?;
    assert_eq!(target.home, dir.path());
    assert_eq!(target.cwd, dir.path());
    assert!(thread_directory(&path, thread).await.is_err());
    daemon.await??;
    Ok(())
}
