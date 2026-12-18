use super::spawn_git_command;
use pretty_assertions::assert_eq;
#[cfg(windows)]
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

#[derive(Clone, Copy)]
enum GitWrapperLifetime {
    WaitForChild,
    ExitBeforeTimeout,
}

#[derive(Clone, Copy)]
enum StopGit {
    Timeout,
    CancelOwned,
}

async fn assert_stopped_git_wrapper_does_not_leave_child_process_running(
    wrapper_lifetime: GitWrapperLifetime,
    stop: StopGit,
) {
    let temp_dir = tempfile::tempdir().expect("create temp dir");
    let child_pid_file = temp_dir.path().join("child.pid");
    let child_ready_file = temp_dir.path().join("child-ready");
    let release_child_file = temp_dir.path().join("release-child");
    let child_survived_file = temp_dir.path().join("child-survived");
    let release_wrapper_file = temp_dir.path().join("release-wrapper");
    #[cfg(unix)]
    let mut command = {
        let mut command = Command::new("/bin/sh");
        let wrapper_command = match wrapper_lifetime {
            GitWrapperLifetime::WaitForChild => {
                r#"( : > "$CHILD_READY_FILE"; while [ ! -f "$RELEASE_CHILD_FILE" ]; do sleep 0.01; done; sleep 1; : > "$CHILD_SURVIVED_FILE"; sleep 60 ) & child_pid=$!; printf '%s\n' "$child_pid" > "$CHILD_PID_FILE"; wait "$child_pid""#
            }
            GitWrapperLifetime::ExitBeforeTimeout => {
                r#"( : > "$CHILD_READY_FILE"; while [ ! -f "$RELEASE_CHILD_FILE" ]; do sleep 0.01; done; sleep 1; : > "$CHILD_SURVIVED_FILE"; sleep 60 ) & child_pid=$!; printf '%s\n' "$child_pid" > "$CHILD_PID_FILE"; while [ ! -f "$RELEASE_WRAPPER_FILE" ]; do sleep 0.01; done"#
            }
        };
        command.args(["-c", wrapper_command]);
        command
    };
    #[cfg(windows)]
    let mut command = {
        let script = temp_dir.path().join("git_wrapper.py");
        std::fs::write(
            &script,
            r#"import os
from pathlib import Path
import subprocess
import sys
import time

def wait_for(name):
    while not Path(os.environ[name]).exists():
        time.sleep(0.025)

if sys.argv[1] == "child":
    Path(os.environ["CHILD_READY_FILE"]).touch()
    wait_for("RELEASE_CHILD_FILE")
    time.sleep(1)
    Path(os.environ["CHILD_SURVIVED_FILE"]).touch()
    time.sleep(60)
else:
    child = subprocess.Popen([sys.executable, __file__, "child"])
    Path(os.environ["CHILD_PID_FILE"]).write_text(str(child.pid))
    if sys.argv[1] == "wait":
        child.wait()
    else:
        wait_for("RELEASE_WRAPPER_FILE")
"#,
        )
        .expect("write Git wrapper fixture");
        let mut command = Command::new("python.exe");
        command.arg(script).arg(match wrapper_lifetime {
            GitWrapperLifetime::WaitForChild => "wait",
            GitWrapperLifetime::ExitBeforeTimeout => "exit",
        });
        command
    };
    command
        .env("CHILD_PID_FILE", &child_pid_file)
        .env("CHILD_READY_FILE", &child_ready_file)
        .env("RELEASE_CHILD_FILE", &release_child_file)
        .env("CHILD_SURVIVED_FILE", &child_survived_file)
        .env("RELEASE_WRAPPER_FILE", &release_wrapper_file);

    let wrapper = spawn_git_command(&mut command, matches!(stop, StopGit::CancelOwned))
        .expect("spawn Git wrapper");
    #[cfg(windows)]
    let mut wrapper = wrapper;
    let child_pid = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            if let Ok(child_pid) = std::fs::read_to_string(&child_pid_file)
                && !child_pid.trim().is_empty()
                && child_ready_file.exists()
            {
                break child_pid.trim().to_string();
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("wait for Git wrapper child readiness");

    if matches!(wrapper_lifetime, GitWrapperLifetime::ExitBeforeTimeout) {
        std::fs::write(&release_wrapper_file, "release").expect("release Git wrapper");
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                #[cfg(unix)]
                let exited = {
                    let pid = wrapper.child.id().expect("unreaped Git wrapper PID");
                    let status = std::process::Command::new("ps")
                        .args(["-o", "stat=", "-p", &pid.to_string()])
                        .output()
                        .expect("inspect Git wrapper without reaping it");
                    String::from_utf8_lossy(&status.stdout)
                        .trim_start()
                        .starts_with('Z')
                };
                #[cfg(windows)]
                let exited = wrapper
                    .child
                    .try_wait()
                    .expect("inspect Git wrapper")
                    .is_some();
                if exited {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .expect("wait for Git wrapper exit");
    }

    match stop {
        StopGit::Timeout => assert_eq!(
            wrapper
                .output(Duration::from_millis(100))
                .await
                .expect_err("Git timed out")
                .kind(),
            std::io::ErrorKind::TimedOut
        ),
        StopGit::CancelOwned => {
            let output = tokio::spawn(wrapper.output(Duration::from_secs(30)));
            tokio::task::yield_now().await;
            output.abort();
            assert!(
                output
                    .await
                    .expect_err("output task was canceled")
                    .is_cancelled()
            );
        }
    }

    std::fs::write(&release_child_file, "release").expect("release Git wrapper child");
    tokio::time::sleep(Duration::from_secs(3)).await;
    if !child_survived_file.exists() {
        return;
    }

    #[cfg(unix)]
    let _ = std::process::Command::new("kill")
        .args(["-KILL", &child_pid])
        .status();
    #[cfg(windows)]
    let _ = std::process::Command::new("taskkill")
        .args(["/PID", &child_pid, "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    panic!("Git wrapper child process {child_pid} survived timeout cleanup");
}

#[tokio::test]
async fn timed_out_git_wrapper_does_not_leave_child_process_running() {
    assert_stopped_git_wrapper_does_not_leave_child_process_running(
        GitWrapperLifetime::WaitForChild,
        StopGit::Timeout,
    )
    .await;
}

#[tokio::test]
async fn timed_out_exited_git_wrapper_does_not_leave_child_process_running() {
    assert_stopped_git_wrapper_does_not_leave_child_process_running(
        GitWrapperLifetime::ExitBeforeTimeout,
        StopGit::Timeout,
    )
    .await;
}

#[tokio::test]
async fn canceling_owned_git_reaps_its_helpers_after_the_wrapper_exits() {
    assert_stopped_git_wrapper_does_not_leave_child_process_running(
        GitWrapperLifetime::ExitBeforeTimeout,
        StopGit::CancelOwned,
    )
    .await;
}

#[tokio::test]
async fn owned_git_deadline_keeps_stderr_from_the_running_command() {
    let dir = tempfile::tempdir().expect("temporary Git diagnostic directory");
    let ready = dir.path().join("ready");
    #[cfg(unix)]
    let mut command = {
        let mut command = Command::new("/bin/sh");
        command.args([
            "-c",
            r#"printf '  transport diagnostic\n' >&2; : > "$READY"; exec sleep 30"#,
        ]);
        command
    };
    #[cfg(windows)]
    let mut command = {
        let mut command = Command::new("python.exe");
        command.args(["-c", "import os,pathlib,sys,time;print('  transport diagnostic', file=sys.stderr, flush=True);pathlib.Path(os.environ['READY']).touch();time.sleep(30)"]);
        command
    };
    command.env("READY", &ready);
    let process = spawn_git_command(&mut command, true).expect("spawn Git diagnostic fixture");
    tokio::time::timeout(Duration::from_secs(10), async {
        while !ready.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("Git diagnostic fixture wrote stderr");
    let error = process
        .output(Duration::from_millis(100))
        .await
        .expect_err("Git timed out");
    assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
    assert_eq!(
        error.to_string(),
        "timed out after 100ms: transport diagnostic"
    );
}
