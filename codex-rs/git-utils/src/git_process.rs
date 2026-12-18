use std::io;
#[cfg(windows)]
use std::os::windows::io::BorrowedHandle;
#[cfg(windows)]
use std::os::windows::io::OwnedHandle;
use std::process::Output;
use std::process::Stdio;
use std::time::Duration;
use std::time::Instant;

use codex_protocol::shell_environment::scrub_non_inheritable_env_vars;
#[cfg(windows)]
use codex_utils_pty::JobObject;
#[cfg(unix)]
use codex_utils_pty::process_group::kill_process_group;
#[cfg(unix)]
use codex_utils_pty::process_group::wait_for_process_group_exit;
use tokio::io::AsyncReadExt;
use tokio::process::Child;
use tokio::process::Command;
use tokio::time::timeout;

const CLEANUP_TIMEOUT: Duration = Duration::from_secs(1);

struct GitProcess {
    child: Child,
    #[cfg(windows)]
    job: Option<JobObject>,
    #[cfg(windows)]
    root: Option<OwnedHandle>,
    owned: bool,
    finished: bool,
}

impl Drop for GitProcess {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        #[cfg(unix)]
        let group = self.child.id();
        #[cfg(unix)]
        if let Some(group) = group {
            let _ = kill_process_group(group);
        }
        if !self.owned {
            return;
        }
        let deadline = Instant::now() + CLEANUP_TIMEOUT;
        #[cfg(windows)]
        if let (Some(job), Some(root)) = (&self.job, &self.root) {
            let _ = job.terminate_and_wait(root, CLEANUP_TIMEOUT);
        }
        let _ = self.child.start_kill();
        while matches!(self.child.try_wait(), Ok(None)) {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            std::thread::sleep(remaining.min(Duration::from_millis(5)));
        }
        #[cfg(unix)]
        if let Some(group) = group {
            wait_for_process_group_exit(group, deadline.saturating_duration_since(Instant::now()));
        }
    }
}

fn spawn_git_command(command: &mut Command, owned: bool) -> io::Result<GitProcess> {
    scrub_non_inheritable_env_vars(command.as_std_mut());
    #[cfg(unix)]
    command.process_group(0);
    command
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    let (child, job, root) = if owned {
        let job = JobObject::create_without_breakaway()?;
        let child = job.spawn_contained(command)?;
        let handle = child
            .raw_handle()
            .ok_or_else(|| io::Error::other("Git process has no handle"))?;
        // The child owns this handle until the synchronous duplicate completes.
        let root = unsafe { BorrowedHandle::borrow_raw(handle) }.try_clone_to_owned()?;
        (child, Some(job), Some(root))
    } else {
        let (child, job) = JobObject::spawn_running_background(command)?;
        (child, job, None)
    };
    #[cfg(not(windows))]
    let child = command.spawn()?;

    Ok(GitProcess {
        child,
        #[cfg(windows)]
        job,
        #[cfg(windows)]
        root,
        owned,
        finished: false,
    })
}

impl GitProcess {
    async fn output(mut self, timeout_duration: Duration) -> io::Result<Output> {
        let mut stdout = self
            .child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("Git process has no stdout pipe"))?;
        let mut stderr = self
            .child
            .stderr
            .take()
            .ok_or_else(|| io::Error::other("Git process has no stderr pipe"))?;
        let mut output = Vec::new();
        let mut diagnostics = Vec::new();
        let result = timeout(timeout_duration, async {
            // A helper can keep either pipe open after Git exits. Preserve the leader's ID until EOF.
            tokio::try_join!(
                stdout.read_to_end(&mut output),
                stderr.read_to_end(&mut diagnostics)
            )?;
            self.child.wait().await
        })
        .await;
        let status = result.map_err(|_| {
            let diagnostic = String::from_utf8_lossy(&diagnostics);
            let diagnostic = diagnostic.trim();
            let message = if diagnostic.is_empty() {
                format!("timed out after {timeout_duration:?}")
            } else {
                format!("timed out after {timeout_duration:?}: {diagnostic}")
            };
            io::Error::new(io::ErrorKind::TimedOut, message)
        })??;
        #[cfg(windows)]
        if let Some(job) = &self.job {
            job.preserve_descendants()?;
        }
        self.finished = true;
        Ok(Output {
            status,
            stdout: output,
            stderr: diagnostics,
        })
    }
}

/// Runs Git with its helpers in an owned process group or job. Cancellation stops the tree.
pub async fn run_owned_git_command(
    command: &mut Command,
    timeout_duration: Duration,
) -> io::Result<Output> {
    spawn_git_command(command, true)?
        .output(timeout_duration)
        .await
}

pub(crate) async fn run_git_command_with_timeout_output(
    command: &mut Command,
    timeout_duration: Duration,
) -> Option<Output> {
    let child = spawn_git_command(command, false).ok()?;
    child.output(timeout_duration).await.ok()
}

#[cfg(test)]
#[path = "git_process_tests.rs"]
mod tests;
