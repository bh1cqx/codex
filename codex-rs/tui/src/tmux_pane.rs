//! Identifies the shared daemon and thread displayed by a foreground TUI in tmux.

use crate::AppServerTarget;
use crate::RemoteAppServerEndpoint;
use crate::command_output::command_stdout_before_deadline;
use codex_protocol::ThreadId;
use std::ffi::OsString;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::path::PathBuf;
use std::process::Command;
use std::process::Stdio;
use std::time::Duration;
use std::time::Instant;

pub use codex_app_server_daemon::process_instance_id;
use sha2::Digest;
use sha2::Sha256;

/// The tmux pane option containing `pid:thread UUID:daemon fingerprint:process instance`.
pub const THREAD_OPTION: &str = "@ccx_active_thread";

/// Identifies a browser-launched TUI until it registers its displayed thread.
pub const LAUNCH_OPTION: &str = "@ccx_launching_thread";

/// Hashes the canonical socket pathname, including non-UTF-8 path bytes.
pub fn daemon_fingerprint(socket: &Path) -> io::Result<String> {
    let socket = socket.canonicalize()?;
    Ok(format!(
        "{:x}",
        Sha256::digest(socket.as_os_str().as_bytes())
    ))
}

pub(crate) struct PaneThread {
    executable: PathBuf,
    path: OsString,
    pane: String,
    instance: u64,
    published: Option<(ThreadId, PathBuf, String)>,
    retry_after: Option<Instant>,
}

impl PaneThread {
    pub(crate) async fn detect() -> Option<Self> {
        std::env::var_os("TMUX")?;
        let pane = std::env::var("TMUX_PANE").ok()?;
        let digits = pane.strip_prefix('%')?;
        if digits.is_empty() || !digits.bytes().all(|c| c.is_ascii_digit()) || !in_foreground() {
            return None;
        }
        let publisher = Self {
            executable: codex_utils_path::system_executable("tmux")?,
            path: codex_utils_path::system_path().ok()?,
            pane,
            instance: process_instance_id(std::process::id()).await?,
            published: None,
            retry_after: None,
        };
        // A child TUI can inherit TMUX_PANE while running on another PTY.
        let output = publisher.run(&[
            "display-message",
            "-p",
            "-t",
            &publisher.pane,
            "#{pane_tty}",
        ])?;
        let tty = Path::new(std::str::from_utf8(&output).ok()?.trim_end());
        let stdin = std::fs::metadata("/dev/fd/0").ok()?;
        (tty.is_absolute() && std::fs::metadata(tty).ok()?.rdev() == stdin.rdev())
            .then_some(publisher)
    }

    fn run(&self, args: &[&str]) -> Option<Vec<u8>> {
        let mut command = Command::new(&self.executable);
        command
            .env("PATH", &self.path)
            .args(args)
            .stdin(Stdio::null())
            .stderr(Stdio::null());
        command_stdout_before_deadline(&mut command, Instant::now() + Duration::from_millis(300))
    }

    pub(crate) fn update(&mut self, target: &AppServerTarget, thread: Option<ThreadId>) {
        self.update_foreground(target, thread, in_foreground);
    }

    fn update_foreground(
        &mut self,
        target: &AppServerTarget,
        thread: Option<ThreadId>,
        foreground: impl FnOnce() -> bool,
    ) {
        let socket = match target {
            AppServerTarget::LocalDaemon {
                endpoint: RemoteAppServerEndpoint::UnixSocket { socket_path },
                ..
            }
            | AppServerTarget::Remote {
                endpoint: RemoteAppServerEndpoint::UnixSocket { socket_path },
            } => Some(socket_path.as_path()),
            _ => None,
        };
        if self.retry_after.is_some_and(|until| Instant::now() < until) {
            return;
        }
        let Some((thread, socket)) = thread.zip(socket) else {
            self.clear();
            return;
        };
        if self
            .published
            .as_ref()
            .is_some_and(|(id, path, _)| *id == thread && path == socket)
        {
            return;
        }
        let pid = std::process::id();
        if foreground()
            && let Ok(daemon) = daemon_fingerprint(socket)
        {
            let value = format!("{pid}:{thread}:{daemon}:{}", self.instance);
            if self
                .run(&[
                    "set-option",
                    "-p",
                    "-t",
                    &self.pane,
                    THREAD_OPTION,
                    &value,
                    ";",
                    "set-option",
                    "-pu",
                    "-t",
                    &self.pane,
                    LAUNCH_OPTION,
                ])
                .is_some()
            {
                self.published = Some((thread, socket.to_owned(), value));
                self.retry_after = None;
                return;
            }
        }
        self.clear();
        self.retry_after = Some(Instant::now() + Duration::from_secs(2));
    }

    pub(crate) fn clear(&mut self) {
        if let Some((_, _, value)) = &self.published {
            // A resumed foreground process may have replaced the same pane's option.
            let ours = format!("#{{==:#{{{THREAD_OPTION}}},{value}}}");
            let unset = format!("set-option -pu -t {} {THREAD_OPTION}", self.pane);
            if self
                .run(&["if-shell", "-F", "-t", &self.pane, &ours, &unset])
                .is_some()
            {
                self.published = None;
                self.retry_after = None;
            } else {
                self.retry_after = Some(Instant::now() + Duration::from_secs(2));
            }
        }
    }
}

impl Drop for PaneThread {
    fn drop(&mut self) {
        self.clear();
    }
}

fn in_foreground() -> bool {
    // SAFETY: both calls only read process groups and take no pointers.
    unsafe { libc::tcgetpgrp(libc::STDIN_FILENO) == libc::getpgrp() }
}

#[cfg(test)]
#[path = "tmux_pane_tests.rs"]
mod tests;
