//! The workspace terminal must resize the shell inside a detached Linux session.
#![cfg(target_os = "linux")]

use std::collections::HashMap;
use std::time::Duration;

use anyhow::Context;
use codex_utils_pty::ChildFds;
use codex_utils_pty::SpawnedProcess;
use codex_utils_pty::TerminalSize;
use codex_utils_pty::spawn_pty_process;
use pretty_assertions::assert_eq;
use tokio::sync::mpsc::Receiver;

async fn read_until(output: &mut Receiver<Vec<u8>>, expected: &str) -> anyhow::Result<()> {
    tokio::time::timeout(Duration::from_secs(8), async {
        let mut text = String::new();
        while let Some(bytes) = output.recv().await {
            text.push_str(&String::from_utf8_lossy(&bytes));
            if text.contains(expected) {
                return Ok(());
            }
        }
        anyhow::bail!("shell exited before reporting {expected}")
    })
    .await
    .with_context(|| format!("shell did not report {expected}"))?
}

#[tokio::test]
async fn shell_observes_multiple_window_changes_after_detaching() -> anyhow::Result<()> {
    let Ok(setsid) = which::which("setsid") else {
        return Ok(());
    };
    if which::which("script").is_err() {
        return Ok(());
    }
    let home = tempfile::tempdir()?;
    let codex = codex_utils_cargo_bin::cargo_bin("codex")?;
    let args = vec![
        "--fork".into(),
        "--wait".into(),
        codex.to_string_lossy().into_owned(),
        codex_arg0::TERMINAL_SIZE_RELAY_ARG1.into(),
    ];
    let env = HashMap::from([
        ("HOME".into(), home.path().to_string_lossy().into_owned()),
        ("PATH".into(), std::env::var("PATH")?),
        ("SHELL".into(), "/bin/sh".into()),
        ("TERM".into(), "xterm".into()),
        ("PS1".into(), "shell-ready> ".into()),
    ]);
    let SpawnedProcess {
        session,
        mut stdout_rx,
        exit_rx,
        ..
    } = spawn_pty_process(
        setsid,
        &args,
        home.path(),
        &env,
        &None,
        TerminalSize { rows: 12, cols: 70 },
        ChildFds::Inherited(&[]),
    )
    .await?;
    let writer = session.writer_sender();
    read_until(&mut stdout_rx, "shell-ready> ").await?;
    for (rows, cols) in [(12, 70), (25, 99), (16, 83)] {
        session.resize(TerminalSize { rows, cols })?;
        let expected = format!("shell-size:{rows} {cols}");
        // The split format string keeps the input echo distinct from the actual stty result.
        let command = format!(
            "i=0; while [ \"$(stty size)\" != '{rows} {cols}' ] && [ \"$i\" -lt 60 ]; do i=$((i+1)); sleep 0.05; done; printf '%s%s:%s\\n' shell- size \"$(stty size)\"\r"
        );
        writer.send(command.into_bytes()).await?;
        read_until(&mut stdout_rx, &expected).await?;
    }
    writer.send(b"exit 7\r".to_vec()).await?;
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(5), exit_rx).await??,
        7
    );
    Ok(())
}
