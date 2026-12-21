//! Read Git blobs through bounded, per-comparison cat-file pipes.

use super::FILE_BYTES;
use super::Git;
use super::valid_oid;
use anyhow::Context;
use anyhow::Result;
use anyhow::bail;
use anyhow::ensure;
use std::path::Path;
use std::process::Stdio;
use tokio::io::AsyncBufReadExt;
use tokio::io::AsyncReadExt;
use tokio::io::AsyncWriteExt;
use tokio::io::BufReader;
use tokio::process::Child;
use tokio::process::ChildStdin;
use tokio::process::ChildStdout;
use tokio::process::Command;

const HEADER_BYTES: u64 = 128;

struct Batch {
    _child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

impl Batch {
    fn start(mut command: Command) -> Result<Self> {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .context("Could not start Git to read checkout objects.")?;
        let input = child.stdin.take().context("Missing Git object input.")?;
        let output = child.stdout.take().context("Missing Git object output.")?;
        Ok(Self {
            _child: child,
            input,
            output: BufReader::new(output),
        })
    }

    async fn header(&mut self, id: &str) -> Result<Option<u64>> {
        self.input.write_all(format!("{id}\n").as_bytes()).await?;
        let mut line = Vec::new();
        (&mut self.output)
            .take(HEADER_BYTES)
            .read_until(b'\n', &mut line)
            .await?;
        let header = std::str::from_utf8(&line)?
            .strip_suffix('\n')
            .context("Invalid or incomplete Git object header.")?;
        let (object, rest) = header
            .split_once(' ')
            .context("Invalid Git object header.")?;
        ensure!(object == id, "Git returned a different object.");
        if rest == "missing" {
            return Ok(None);
        }
        let size = rest
            .strip_prefix("blob ")
            .context("Expected a Git blob.")?
            .parse()?;
        Ok(Some(size))
    }
}

pub(super) struct Objects<'a> {
    pub(super) git: &'a Git,
    root: &'a Path,
    sizes: Option<Batch>,
    bodies: Option<Batch>,
}

impl<'a> Objects<'a> {
    pub(super) fn new(git: &'a Git, root: &'a Path) -> Self {
        Self {
            git,
            root,
            sizes: None,
            bodies: None,
        }
    }

    fn batch(&self, option: &str) -> Result<Batch> {
        let mut command = self.git.command(self.root);
        command.args(["cat-file", option]);
        Batch::start(command)
    }

    pub(super) async fn blob(&mut self, id: &str) -> Result<Option<Vec<u8>>> {
        ensure!(valid_oid(id), "Invalid Git object name.");
        tokio::time::timeout(self.git.remaining()?, self.read(id))
            .await
            .context("Worktree review timed out.")?
    }

    async fn read(&mut self, id: &str) -> Result<Option<Vec<u8>>> {
        // A cancelled request drops its half-read pipe. Only complete frames are reused.
        let mut sizes = match self.sizes.take() {
            Some(batch) => batch,
            None => self.batch("--batch-check")?,
        };
        let size = sizes.header(id).await?;
        self.sizes = Some(sizes);
        let Some(size) = size else {
            bail!("Git blob is missing.");
        };
        if size > FILE_BYTES as u64 {
            return Ok(None);
        }

        let mut bodies = match self.bodies.take() {
            Some(batch) => batch,
            None => self.batch("--batch")?,
        };
        let actual = bodies.header(id).await?;
        ensure!(actual == Some(size), "Git blob changed during review.");
        let mut bytes = vec![0; size as usize];
        bodies.output.read_exact(&mut bytes).await?;
        ensure!(
            bodies.output.read_u8().await? == b'\n',
            "Invalid Git blob delimiter."
        );
        self.bodies = Some(bodies);
        Ok(Some(bytes))
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs;
    use std::time::Duration;

    fn store_blob(root: &Path, data: &[u8]) -> Result<String> {
        fs::write(root.join("input"), data)?;
        let output = std::process::Command::new("/usr/bin/git")
            .current_dir(root)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .args(["hash-object", "-w", "--", "input"])
            .output()?;
        ensure!(output.status.success(), "Could not store fixture blob.");
        Ok(std::str::from_utf8(&output.stdout)?.trim_end().into())
    }

    fn init(root: &Path, format: &str) -> Result<()> {
        let status = std::process::Command::new("/usr/bin/git")
            .current_dir(root)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .args(["init", "-q", "--object-format", format])
            .status()?;
        ensure!(status.success(), "Could not initialize fixture.");
        Ok(())
    }

    #[tokio::test]
    async fn missing_and_oversized_blobs_leave_the_batch_aligned() -> Result<()> {
        for format in ["sha1", "sha256"] {
            let directory = tempfile::tempdir()?;
            let root = directory.path();
            init(root, format)?;
            let git = Git::new()?;
            let mut objects = Objects::new(&git, root);
            let large = store_blob(root, &vec![b'x'; FILE_BYTES + 1])?;
            assert!(objects.blob(&large).await?.is_none());
            assert!(objects.bodies.is_none());
            let sizes = objects.sizes.as_ref().unwrap()._child.id();

            let missing = "f".repeat(large.len());
            assert!(objects.blob(&missing).await.is_err());
            assert_eq!(objects.sizes.as_ref().unwrap()._child.id(), sizes);
            assert!(objects.bodies.is_none());
            let binary = [0, 10, 255, 10, 0];
            let full = vec![42; FILE_BYTES];
            let mut first_body = None;
            for bytes in [binary.as_slice(), &[], &full, &binary] {
                let id = store_blob(root, bytes)?;
                assert_eq!(objects.blob(&id).await?.as_deref(), Some(bytes));
                let pid = objects.bodies.as_ref().unwrap()._child.id();
                assert_eq!(objects.sizes.as_ref().unwrap()._child.id(), sizes);
                assert_eq!(*first_body.get_or_insert(pid), pid);
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn each_comparison_reads_only_its_own_git_objects() -> Result<()> {
        let left = tempfile::tempdir()?;
        let right = tempfile::tempdir()?;
        init(left.path(), "sha1")?;
        init(right.path(), "sha1")?;
        let id = store_blob(left.path(), b"left checkout")?;
        let git = Git::new()?;
        let mut own = Objects::new(&git, left.path());
        let mut other = Objects::new(&git, right.path());
        assert_eq!(
            own.blob(&id).await?.as_deref(),
            Some(b"left checkout".as_slice())
        );
        assert!(other.blob(&id).await.is_err());
        assert!(other.bodies.is_none());
        assert_ne!(
            own.sizes.as_ref().unwrap()._child.id(),
            other.sizes.as_ref().unwrap()._child.id()
        );
        Ok(())
    }

    #[cfg(target_os = "linux")]
    async fn gone(pid: u32) -> Result<()> {
        tokio::time::timeout(Duration::from_secs(3), async {
            while Path::new("/proc").join(pid.to_string()).exists() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .context("Git child was not reaped.")?;
        Ok(())
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_cancelled_or_failed_body_discards_its_pipe_and_reaps_git() -> Result<()> {
        let dir = tempfile::tempdir()?;
        init(dir.path(), "sha1")?;
        let id = store_blob(dir.path(), b"body\n")?;
        let git = Git::new()?;
        let mut objects = Objects::new(&git, dir.path());
        for (script, marker, cancel) in [
            (
                "read oid; printf '%s blob 5\\n!\\n' \"$oid\"; exit",
                "",
                false,
            ),
            (
                "read oid; printf '%s blob 5\\nbody\\nX' \"$oid\"; exit",
                "",
                false,
            ),
            (
                "read oid; printf '%s blob 5\\n!' \"$oid\"; : > \"$1\"; exec /bin/sleep 60",
                "partial",
                true,
            ),
        ] {
            let mut command = Command::new("/bin/sh");
            command
                .args(["-c", script, "sh"])
                .arg(dir.path().join(marker));
            let batch = Batch::start(command)?;
            let pid = batch._child.id().unwrap();
            objects.bodies = Some(batch);
            if cancel {
                let mut read = Box::pin(objects.blob(&id));
                tokio::select! {
                    result = &mut read => panic!("Incomplete Git blob returned {result:?}"),
                    seen = tokio::time::timeout(Duration::from_secs(3), async {
                        while !dir.path().join(marker).exists() {
                            tokio::time::sleep(Duration::from_millis(5)).await;
                        }
                    }) => seen?,
                }
                drop(read);
            } else {
                assert!(objects.blob(&id).await.is_err());
            }
            assert!(objects.bodies.is_none());
            gone(pid).await?;
            assert_eq!(
                objects.blob(&id).await?.as_deref(),
                Some(b"body\n".as_slice())
            );
        }
        let sizes = objects.sizes.as_ref().unwrap()._child.id().unwrap();
        let bodies = objects.bodies.as_ref().unwrap()._child.id().unwrap();
        drop(objects);
        gone(sizes).await?;
        gone(bodies).await?;
        Ok(())
    }

    #[tokio::test]
    async fn malformed_size_headers_are_bounded_and_never_open_body_output() -> Result<()> {
        let dir = tempfile::tempdir()?;
        init(dir.path(), "sha1")?;
        let id = store_blob(dir.path(), b"verified")?;
        let git = Git::new()?;
        let mut objects = Objects::new(&git, dir.path());
        for header in [
            format!("{id} tree 4\n"),
            format!("{} blob 4\n", "0".repeat(id.len())),
            format!("{id} blob -1\n"),
            "x".repeat(HEADER_BYTES as usize),
        ] {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", "read oid; printf '%s' \"$1\"", "sh", &header]);
            objects.sizes = Some(Batch::start(command)?);
            assert!(objects.blob(&id).await.is_err());
            assert!(objects.sizes.is_none());
            assert!(objects.bodies.is_none());
        }
        assert_eq!(
            objects.blob(&id).await?.as_deref(),
            Some(b"verified".as_slice())
        );
        Ok(())
    }
}
