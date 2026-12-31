//! Read the checkout containing a session's latest command on the daemon host.
use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use codex_app_server_protocol::SessionWorktree;
use codex_app_server_protocol::SessionWorktreeSource;
use codex_app_server_protocol::ThreadWorktreeReadResponse;
use codex_git_utils::registered_worktree_root;
use codex_utils_absolute_path::AbsolutePathBuf;
use codex_utils_path_uri::LegacyAppPathString;
use std::path::Path;
use std::path::PathBuf;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

/// Locate Git independently of the session's PATH.
pub fn git_program() -> Result<PathBuf> {
    #[cfg(not(windows))]
    let program = [
        "/usr/bin/git",
        "/bin/git",
        "/usr/local/bin/git",
        "/opt/homebrew/bin/git",
    ]
    .into_iter()
    .map(PathBuf::from)
    .find(|p| p.is_file());
    #[cfg(windows)]
    let program = codex_utils_path::system_executable("git");
    program.context("A local Git installation is required for worktree review.")
}

pub fn git_command(program: &Path, root: &Path, excludes: Option<&Path>) -> Command {
    let mut command = Command::new(program);
    let null = if cfg!(windows) { "NUL" } else { "/dev/null" };
    command
        .current_dir(root)
        .env_clear()
        .env(
            "PATH",
            if cfg!(windows) {
                program.parent().unwrap_or_else(|| Path::new(""))
            } else {
                Path::new("/usr/bin:/bin")
            },
        )
        .env("LANG", "C")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", null)
        .env("GIT_ATTR_NOSYSTEM", "1")
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .args([
            "--no-pager",
            "--no-replace-objects",
            "--no-optional-locks",
            "--literal-pathspecs",
            "-c",
            "core.fsmonitor=false",
            "-c",
            if cfg!(windows) {
                "core.hooksPath=NUL"
            } else {
                "core.hooksPath=/dev/null"
            },
            "-c",
            "core.untrackedCache=false",
            "-c",
            "submodule.recurse=false",
            "-c",
            "core.alternateRefsCommand=",
            "-c",
            "core.useReplaceRefs=false",
            "-c",
            "protocol.allow=never",
            "-c",
            "maintenance.auto=false",
            "-c",
            "gc.auto=0",
        ]);
    let mut excludes_arg = std::ffi::OsString::from("core.excludesFile=");
    excludes_arg.push(excludes.unwrap_or_else(|| Path::new(null)));
    command.arg("-c").arg(excludes_arg);
    command
        .arg("--work-tree")
        .arg(root)
        .arg("--git-dir")
        .arg(root.join(".git"));
    command
}

pub async fn bounded_output(
    mut command: Command,
    cap: usize,
    remaining: Duration,
) -> Result<(std::process::ExitStatus, Vec<u8>)> {
    let mut child = command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("Could not start Git to read the checkout.")?;
    tokio::time::timeout(remaining, async {
        let mut bytes = Vec::new();
        child
            .stdout
            .take()
            .context("Missing Git output.")?
            .take((cap + 1) as u64)
            .read_to_end(&mut bytes)
            .await?;
        ensure!(
            bytes.len() <= cap,
            "Checkout metadata exceeds the size limit for a browser review."
        );
        Ok((child.wait().await?, bytes))
    })
    .await
    .context("Worktree review timed out.")?
}

/// Return a canonical, registered checkout and its live symbolic branch.
pub async fn resolve(cwd: &Path, command: Option<PathBuf>) -> Result<ThreadWorktreeReadResponse> {
    let cwd = cwd.to_owned();
    let selected = tokio::task::spawn_blocking(move || {
        if let Some(command) = command.as_deref().filter(|p| *p != cwd)
            && let Some(path) = registered_worktree_root(command)
        {
            // Only the selected command checkout needs its administrative links verified.
            let same = cwd
                .canonicalize()
                .and_then(AbsolutePathBuf::from_absolute_path)
                .is_ok_and(|dir| {
                    dir.starts_with(&path)
                        && dir.is_dir()
                        && codex_git_utils::get_git_repo_root(dir.as_path()).as_ref() == Some(&path)
                });
            return Some((
                path,
                if same {
                    SessionWorktreeSource::Session
                } else {
                    SessionWorktreeSource::Command
                },
            ));
        }
        registered_worktree_root(&cwd).map(|path| (path, SessionWorktreeSource::Session))
    })
    .await?;
    let missing = ThreadWorktreeReadResponse { worktree: None };
    let Some((path, source)) = selected else {
        return Ok(missing);
    };
    let mut git = git_command(&git_program()?, &path, None);
    git.args(["symbolic-ref", "--quiet", "HEAD"]);
    let Ok((status, output)) = bounded_output(git, 4096, Duration::from_secs(12)).await else {
        return Ok(missing);
    };
    let branch = if status.success() {
        let Ok(name) = std::str::from_utf8(&output) else {
            return Ok(missing);
        };
        let name = name.trim_end_matches('\n');
        Some(name.strip_prefix("refs/heads/").unwrap_or(name).to_owned())
    } else if status.code() == Some(1) {
        None
    } else {
        return Ok(missing);
    };
    let path = path
        .to_str()
        .context("The checkout path is not valid UTF-8.")?;
    Ok(ThreadWorktreeReadResponse {
        worktree: Some(SessionWorktree {
            path: LegacyAppPathString::from_string(path.to_owned()),
            branch,
            source,
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn nested_command_keeps_the_session_checkout_source() -> Result<()> {
        let root = tempfile::tempdir()?;
        let nested = root.path().join("nested");
        std::fs::create_dir(&nested)?;
        ensure!(
            std::process::Command::new(git_program()?)
                .args(["init", "--quiet"])
                .arg(root.path())
                .status()?
                .success()
        );
        let worktree = resolve(&nested, Some(root.path().to_path_buf()))
            .await?
            .worktree
            .context("missing checkout")?;
        assert_eq!(worktree.source, SessionWorktreeSource::Session);
        Ok(())
    }
}
