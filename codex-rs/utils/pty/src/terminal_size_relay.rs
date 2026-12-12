//! Forward window changes to an interactive shell's inner PTY on Linux.
use std::io;
use std::os::fd::AsFd;
use std::os::fd::AsRawFd;
use std::os::fd::BorrowedFd;
use std::os::unix::process::CommandExt;
use std::os::unix::process::ExitStatusExt;
use std::process::Child;
use std::process::Command;
use std::process::ExitStatus;
use std::time::Duration;
use std::time::Instant;

fn window_size(input: BorrowedFd<'_>) -> Option<(u16, u16, u16, u16)> {
    let mut size = libc::winsize {
        ws_row: 0,
        ws_col: 0,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: input is open and the kernel writes one winsize into the provided value.
    let rc = unsafe { libc::ioctl(input.as_raw_fd(), libc::TIOCGWINSZ, &mut size) };
    (rc == 0).then_some((size.ws_row, size.ws_col, size.ws_xpixel, size.ws_ypixel))
}

fn wait_for_script(input: BorrowedFd<'_>, mut child: Child) -> io::Result<ExitStatus> {
    let pid = libc::pid_t::try_from(child.id()).map_err(io::Error::other)?;
    let mut sent = None;
    let mut last_signal = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        let size = window_size(input);
        // script rereads its input PTY on SIGWINCH. A detached process group never
        // receives that signal from the outer PTY. An occasional retry also covers
        // a resize between script's initial size read and its signal-handler setup.
        if size.is_some() && (size != sent || last_signal.elapsed() >= Duration::from_secs(5)) {
            // SAFETY: this is our own unreaped child, whose PID cannot be reused.
            let rc = unsafe { libc::kill(pid, libc::SIGWINCH) };
            if rc == -1 {
                let error = io::Error::last_os_error();
                if error.raw_os_error() == Some(libc::ESRCH) {
                    return child.wait();
                }
                return Err(error);
            }
            sent = size;
            last_signal = Instant::now();
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn run() -> io::Result<ExitStatus> {
    let stdin = io::stdin();
    let input = stdin.as_fd();
    let mut script = Command::new("script");
    script.args(["-q", "-e", "/dev/null"]);
    // SAFETY: both calls only inspect process group membership.
    let foreground = unsafe { libc::tcgetpgrp(input.as_raw_fd()) == libc::getpgrp() };
    if foreground || window_size(input).is_none() {
        return Err(script.exec());
    }
    let parent = libc::pid_t::try_from(std::process::id()).map_err(io::Error::other)?;
    // SAFETY: the hook only sets the parent-death signal and checks the parent PID.
    unsafe { script.pre_exec(move || crate::process_group::set_parent_death_signal(parent)) };
    wait_for_script(input, script.spawn()?)
}

/// Run inside the daemon-launched command with its existing working directory and permissions.
pub fn run_terminal_size_relay() -> ! {
    let error = match run() {
        Ok(status) => std::process::exit(
            status
                .code()
                .or_else(|| status.signal().map(|s| 128 + s))
                .unwrap_or(1),
        ),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let shell = std::env::var_os("SHELL").unwrap_or_else(|| "/bin/sh".into());
            Command::new(shell).exec()
        }
        Err(error) => error,
    };
    eprintln!("Could not start the workspace terminal: {error}");
    std::process::exit(1);
}
