//! Read-only comparison of registered checkouts belonging to the selected session's repository.

use super::file_encoding::Encoding;
#[cfg(unix)]
use super::local_files::can_preview_text;
use anyhow::Context;
use anyhow::Result;
use anyhow::bail;
use anyhow::ensure;
use serde::Deserialize;
use serde::Serialize;
use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::path::Component;
use std::path::Path;
use std::path::PathBuf;
#[cfg(unix)]
use std::sync::Arc;
use std::time::Duration;
use std::time::Instant;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

#[path = "worktree_conversions.rs"]
mod conversions;
#[path = "worktree_objects.rs"]
mod objects;
use objects::Objects;
#[cfg(unix)]
#[path = "worktree_renames.rs"]
mod renames;

const TIME_LIMIT: Duration = Duration::from_secs(12);
const FILE_BYTES: usize = 1024 * 1024;
const PATCH_BYTES: usize = 4 * FILE_BYTES;
const METADATA_BYTES: usize = 32 * FILE_BYTES;
const MAX_CHANGES: usize = 200;
const MAX_HASHED_FILE: u64 = 32 * 1024 * 1024;
const MAX_HASHED_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Mode {
    #[default]
    Branch,
    Working,
    Staged,
    Unstaged,
}

#[derive(Debug, Serialize)]
pub(super) struct Worktree {
    pub(super) path: PathBuf,
    pub(super) branch: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Review {
    pub(super) root: PathBuf,
    mode: Mode,
    branch: Option<String>,
    base_label: String,
    base_oid: Option<String>,
    head_oid: Option<String>,
    diff: String,
    source_files: Vec<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    source_encodings: BTreeMap<String, Encoding>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    source_ident_paths: Vec<String>,
    warnings: Vec<String>,
}

struct Git {
    program: PathBuf,
    until: Instant,
    excludes: Option<tempfile::NamedTempFile>,
}
impl Git {
    fn new() -> Result<Self> {
        // Only system-installed Git is used. Neither the current directory nor a
        // session-provided PATH participates in executable or helper discovery.
        let program = [
            "/usr/bin/git",
            "/bin/git",
            "/usr/local/bin/git",
            "/opt/homebrew/bin/git",
        ]
        .into_iter()
        .map(PathBuf::from)
        .find(|p| p.is_file())
        .context("A local Git installation is required for worktree review.")?;
        Ok(Self {
            program,
            until: Instant::now() + TIME_LIMIT,
            excludes: None,
        })
    }
    fn remaining(&self) -> Result<Duration> {
        self.until
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())
            .context("Worktree review timed out.")
    }
    fn command(&self, root: &Path) -> Command {
        let mut command = Command::new(&self.program);
        command
            .current_dir(root)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("LANG", "C")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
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
                "core.hooksPath=/dev/null",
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
        excludes_arg.push(
            self.excludes
                .as_ref()
                .map(|file| file.path())
                .unwrap_or_else(|| Path::new("/dev/null")),
        );
        command.arg("-c").arg(excludes_arg);
        command
            .arg("--work-tree")
            .arg(root)
            .arg("--git-dir")
            .arg(root.join(".git"));
        command
    }

    async fn run(
        &self,
        root: &Path,
        argv: &[&str],
        cap: usize,
    ) -> Result<(std::process::ExitStatus, Vec<u8>)> {
        let mut command = self.command(root);
        command.args(argv);
        self.output(command, cap).await
    }

    async fn output(
        &self,
        mut command: Command,
        cap: usize,
    ) -> Result<(std::process::ExitStatus, Vec<u8>)> {
        let remaining = self.remaining()?;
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
    async fn bytes(&self, root: &Path, args: &[&str], cap: usize) -> Result<Vec<u8>> {
        let (status, out) = self.run(root, args, cap).await?;
        ensure!(
            status.success(),
            "Could not read Git {} for this checkout.",
            args[0]
        );
        Ok(out)
    }
    pub(super) async fn attributes(
        &self,
        root: &Path,
        names: &[u8],
        source: Option<&Path>,
    ) -> Result<Vec<u8>> {
        let mut command = self.command(root);
        let mut file = std::ffi::OsString::from("core.attributesFile=");
        file.push(source.unwrap_or_else(|| Path::new("/dev/null")));
        command.arg("-c").arg(file);
        command.args(["check-attr", "--all", "--stdin", "-z"]);
        self.transform(command, names, METADATA_BYTES).await
    }
    async fn transform(
        &self,
        mut command: Command,
        input_bytes: &[u8],
        cap: usize,
    ) -> Result<Vec<u8>> {
        use tokio::io::AsyncWriteExt;
        let mut child = command
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let mut input = child.stdin.take().context("Missing Git input.")?;
        let mut output = child
            .stdout
            .take()
            .context("Missing Git output.")?
            .take(cap as u64 + 1);
        let mut bytes = Vec::new();
        tokio::time::timeout(self.remaining()?, async {
            let send = async move {
                input.write_all(input_bytes).await?;
                input.shutdown().await?;
                anyhow::Ok(())
            };
            let receive = async {
                output.read_to_end(&mut bytes).await?;
                ensure!(bytes.len() <= cap, "Output exceeds the review limit.");
                anyhow::Ok(())
            };
            tokio::try_join!(send, receive)?;
            ensure!(
                child.wait().await?.success(),
                "Could not convert the input."
            );
            anyhow::Ok(bytes)
        })
        .await?
    }
    async fn optional(&self, root: &Path, args: &[&str]) -> Result<Option<String>> {
        let (status, out) = self.run(root, args, 4096).await?;
        if status.code() == Some(1) {
            return Ok(None);
        }
        ensure!(
            status.success(),
            "Git could not resolve the checkout reference ({}).",
            args[0]
        );
        let text = String::from_utf8(out).context("Git returned a non-UTF-8 reference.")?;
        Ok(Some(text.trim_end_matches('\n').to_owned()))
    }
    async fn branch(&self, root: &Path) -> Result<Option<String>> {
        let name = self
            .optional(root, &["symbolic-ref", "--quiet", "HEAD"])
            .await?;
        Ok(name.map(|s| s.strip_prefix("refs/heads/").unwrap_or(&s).to_owned()))
    }
    async fn head(&self, root: &Path, branch: Option<&str>) -> Result<Option<String>> {
        let id = self.oid(root, "HEAD").await?;
        if id.is_none() {
            let branch = branch.context("The detached checkout HEAD is unavailable.")?;
            let (status, _) = self
                .run(
                    root,
                    &[
                        "show-ref",
                        "--verify",
                        "--quiet",
                        &format!("refs/heads/{branch}"),
                    ],
                    128,
                )
                .await?;
            ensure!(
                status.code() == Some(1),
                "The checkout HEAD object is unavailable."
            );
        }
        Ok(id)
    }
    async fn oid(&self, root: &Path, name: &str) -> Result<Option<String>> {
        let id = self
            .optional(
                root,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    "--end-of-options",
                    &format!("{name}^{{commit}}"),
                ],
            )
            .await?;
        if let Some(v) = &id {
            ensure!(valid_oid(v), "Invalid commit identifier.");
        }
        Ok(id)
    }
}

#[derive(Default)]
struct IgnoreConfig {
    home: Option<PathBuf>,
    xdg: Option<PathBuf>,
    global: Option<PathBuf>,
}

impl IgnoreConfig {
    fn host() -> Self {
        // These are service account locations, never supplied by the browser or session process.
        let absolute = |key| {
            std::env::var_os(key)
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
        };
        Self {
            home: absolute("HOME"),
            xdg: absolute("XDG_CONFIG_HOME"),
            global: absolute("GIT_CONFIG_GLOBAL"),
        }
    }
    fn xdg_dir(&self) -> Option<PathBuf> {
        self.xdg
            .clone()
            .or_else(|| self.home.as_ref().map(|p| p.join(".config")))
    }
    fn config_command(&self, git: &Git, root: &Path) -> Command {
        // Only config-key reads see service account settings.
        let mut command = Command::new(&git.program);
        command
            .current_dir(root)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("LANG", "C")
            .env("GIT_CONFIG_NOSYSTEM", "1");
        for (key, value) in [
            ("HOME", &self.home),
            ("XDG_CONFIG_HOME", &self.xdg),
            ("GIT_CONFIG_GLOBAL", &self.global),
        ] {
            if let Some(value) = value {
                command.env(key, value);
            }
        }
        command
            .arg("--no-pager")
            .arg("--git-dir")
            .arg(root.join(".git"))
            .arg("--work-tree")
            .arg(root)
            .args(["config", "--includes"]);
        command
    }
    async fn snapshot(
        &self,
        git: &Git,
        root: &Path,
        key: &str,
        default: &str,
    ) -> Result<Option<tempfile::NamedTempFile>> {
        let mut command = self.config_command(git, root);
        command.args(["--path", "--show-scope", "--null", "--get", key]);
        let (status, value) = tokio::time::timeout(
            git.remaining()?.min(Duration::from_secs(1)),
            git.output(command, 8192),
        )
        .await
        .context("Git config file lookup timed out.")??;
        let (path, allowed_root) = if status.code() == Some(1) {
            let Some(dir) = self.xdg_dir() else {
                return Ok(None);
            };
            (dir.join(default), None)
        } else {
            ensure!(
                status.success(),
                "Git could not resolve the configured Git file."
            );
            let mut fields = value.split(|b| *b == 0);
            let scope = fields.next().context("Missing Git configuration scope.")?;
            let raw = std::str::from_utf8(fields.next().context("Missing configured Git path.")?)
                .context("The configured Git path is not UTF-8.")?;
            ensure!(
                fields.next() == Some(&[][..]) && fields.next().is_none(),
                "Invalid Git file setting."
            );
            let restriction = match scope {
                b"global" => None,
                b"local" | b"worktree" => Some(root.to_owned()),
                _ => bail!("Unrecognized Git configuration scope."),
            };
            if raw.is_empty() || raw == "/dev/null" {
                return Ok(None);
            }
            (root.join(raw), restriction)
        };
        bounded_copy(&path, FILE_BYTES, git.remaining()?, allowed_root).await
    }
}

async fn bounded_copy(
    path: &Path,
    cap: usize,
    timeout: Duration,
    allowed_root: Option<PathBuf>,
) -> Result<Option<tempfile::NamedTempFile>> {
    let path = path.to_owned();
    let copy =
        tokio::task::spawn_blocking(move || copy_regular(&path, cap, allowed_root.as_deref()));
    tokio::time::timeout(timeout, copy)
        .await
        .context("Reading Git configuration timed out.")??
}

fn copy_regular(
    path: &Path,
    cap: usize,
    allowed_root: Option<&Path>,
) -> Result<Option<tempfile::NamedTempFile>> {
    use std::io::Read;
    use std::io::Write;
    if let Some(root) = allowed_root {
        ensure!(
            path.starts_with(root) && !path.components().any(|c| c == Component::ParentDir),
            "The repository's configured Git file is outside its checkout."
        );
    }
    let pinned = match path.canonicalize() {
        Ok(p) => p,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => bail!("The configured Git ignore path could not be resolved."),
    };
    if let Some(root) = allowed_root {
        ensure!(
            pinned.starts_with(root),
            "The repository's configured Git file is outside its checkout."
        );
    }
    // Reject special files before opening and verify the opened handle matches the selected file.
    let meta =
        std::fs::symlink_metadata(&pinned).context("The configured Git file could not be read.")?;
    ensure!(
        meta.is_file() && meta.len() <= cap as u64,
        "The configured Git file exceeds its size limit or is not a regular file."
    );
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }
    let mut source = options
        .open(&pinned)
        .context("The configured Git file could not be read.")?;
    let actual = source.metadata()?;
    ensure!(
        actual.is_file() && actual.len() <= cap as u64,
        "The configured Git file changed during review."
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            meta.dev() == actual.dev() && meta.ino() == actual.ino(),
            "The configured Git file changed during review."
        );
    }
    let mut data = Vec::with_capacity(actual.len() as usize);
    (&mut source).take(cap as u64 + 1).read_to_end(&mut data)?;
    let after = source.metadata()?;
    ensure!(
        data.len() as u64 == actual.len()
            && after.len() == actual.len()
            && after.modified().ok() == actual.modified().ok(),
        "The configured Git file changed during review."
    );
    let mut copy = tempfile::NamedTempFile::new()?;
    copy.write_all(&data)?;
    Ok(Some(copy))
}

fn valid_oid(id: &str) -> bool {
    matches!(id.len(), 40 | 64) && id.bytes().all(|b| b.is_ascii_hexdigit())
}

struct Checkouts {
    current: PathBuf,
    primary: PathBuf,
    roots: Vec<PathBuf>,
}
fn checkout_roots(cwd: &Path) -> Result<(PathBuf, PathBuf)> {
    let mut current = cwd
        .canonicalize()
        .context("The session working directory is unavailable.")?;
    let identity = codex_git_utils::repository_identity(&current)
        .context("The session directory does not belong to a registered Git checkout.")?;
    for _ in identity.relative_cwd.components() {
        current.pop();
    }
    Ok((current, identity.primary_root.into_path_buf()))
}

fn discover(location: &Path) -> Result<Checkouts> {
    ensure!(
        location.is_absolute(),
        "The session working directory must be absolute."
    );
    let dir = if location.is_file() {
        location.parent().context("Missing session directory.")?
    } else {
        location
    };
    let (current, primary) = checkout_roots(dir)?;
    // Discover from the checkout root so a missing subdirectory in a sibling does not hide it.
    let roots = codex_git_utils::linked_worktree_cwds(&current)
        .context("Could not enumerate the repository's registered worktrees.")?;
    Ok(Checkouts {
        current,
        primary,
        roots,
    })
}

async fn checkouts(location: &Path) -> Result<Checkouts> {
    let path = location.to_owned();
    tokio::task::spawn_blocking(move || discover(&path)).await?
}

fn registered_branches(data: &[u8]) -> Result<BTreeMap<PathBuf, Option<String>>> {
    let mut entries = BTreeMap::new();
    let mut path = None;
    let mut branch = None;
    for field in data.split(|b| *b == 0) {
        if field.is_empty() {
            if let Some(root) = path.take() {
                entries.insert(root, branch.take());
            }
            continue;
        }
        if let Some(root) = field.strip_prefix(b"worktree ") {
            path = std::str::from_utf8(root).ok().map(PathBuf::from);
            branch = None;
        }
        if let Some(name) = field.strip_prefix(b"branch refs/heads/") {
            branch = Some(
                std::str::from_utf8(name)
                    .context("A worktree branch is not valid UTF-8.")?
                    .to_owned(),
            );
        }
    }
    Ok(entries)
}

pub(crate) async fn current(cwd: &Path, command: Option<PathBuf>) -> Result<serde_json::Value> {
    let cwd = cwd.to_owned();
    let selected = tokio::task::spawn_blocking(move || {
        let root = |path: &Path| checkout_roots(path).ok().map(|(current, _)| current);
        if let Some(command) = command.as_deref().filter(|p| *p != cwd)
            && let Some(path) = root(command)
        {
            // Only the selected command checkout needs its administrative links verified.
            let same = cwd.canonicalize().is_ok_and(|dir| {
                dir.starts_with(&path)
                    && dir.is_dir()
                    && codex_git_utils::get_git_repo_root(&dir).as_ref() == Some(&path)
            });
            return Some((path, if same { "session" } else { "command" }));
        }
        root(&cwd).map(|path| (path, "session"))
    })
    .await?;
    let Some((path, source)) = selected else {
        return Ok(serde_json::json!({"worktree":null}));
    };
    let Ok(branch) = Git::new()?.branch(&path).await else {
        return Ok(serde_json::json!({"worktree":null}));
    };
    Ok(serde_json::json!({"worktree":{"path":path,"branch":branch,"source":source}}))
}

pub(super) async fn list(cwd: &Path) -> Result<Vec<Worktree>> {
    ensure!(cfg!(unix), "Worktree review is available on Unix hosts.");
    let git = Git::new()?;
    let trees = tokio::time::timeout(git.remaining()?, checkouts(cwd))
        .await
        .context("Git worktree discovery timed out.")??;
    let data = git
        .bytes(
            &trees.current,
            &["worktree", "list", "--porcelain", "-z"],
            METADATA_BYTES,
        )
        .await?;
    let mut branches = registered_branches(&data)?;
    Ok(trees
        .roots
        .into_iter()
        .filter_map(|path| {
            branches
                .remove(&path)
                .map(|branch| Worktree { path, branch })
        })
        .collect())
}

async fn baseline(
    git: &Git,
    trees: &Checkouts,
    root: &Path,
    head: Option<&str>,
    mode: Mode,
) -> Result<(Option<String>, String)> {
    if mode == Mode::Unstaged {
        return Ok((None, "Git index (unstaged and untracked changes)".into()));
    }
    let Some(head) = head else {
        return Ok((None, "Empty tree (unborn HEAD)".into()));
    };
    if mode == Mode::Working {
        return Ok((Some(head.into()), "HEAD (uncommitted changes)".into()));
    }
    if mode == Mode::Staged {
        return Ok((Some(head.into()), "HEAD (staged changes)".into()));
    }
    let mut candidates = Vec::new();
    let other = if root != trees.current {
        Some((&trees.current, "session checkout"))
    } else if root != trees.primary {
        Some((&trees.primary, "primary checkout"))
    } else {
        None
    };
    if let Some((path, label)) = other
        && let Some(oid) = git.oid(path, "HEAD").await?
    {
        let branch = git
            .branch(path)
            .await?
            .unwrap_or_else(|| oid[..12].to_owned());
        candidates.push((oid, format!("{label} {branch}")));
    }
    if other.is_none() || candidates.is_empty() {
        // A default branch at HEAD is still the correct base for an already-merged checkout.
        if let Some(name) = git
            .optional(
                root,
                &["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
            )
            .await?
            && let Some(oid) = git.oid(root, &name).await?
        {
            candidates.push((oid, name.trim_start_matches("refs/remotes/").to_owned()));
        }
        for name in ["main", "master"] {
            if let Some(oid) = git.oid(root, &format!("refs/heads/{name}")).await? {
                candidates.push((oid, name.into()));
            }
        }
        if let Ok(Some(oid)) = git.oid(root, "@{upstream}").await {
            candidates.push((oid, "local upstream reference".into()));
        }
    }
    for (other, label) in candidates {
        if let Some(base) = git.optional(root, &["merge-base", head, &other]).await?
            && valid_oid(&base)
        {
            return Ok((Some(base), format!("Merge base with {label}")));
        }
    }
    Ok((
        Some(head.into()),
        "HEAD (no comparison branch; uncommitted changes)".into(),
    ))
}

#[derive(Clone, PartialEq, Eq)]
struct Entry {
    mode: u32,
    oid: String,
}
#[derive(Default)]
struct Index {
    entry: Option<Entry>,
    skip: bool,
    conflict: bool,
    stamp: Option<Stamp>,
}
#[derive(Clone, PartialEq, Eq)]
struct Stamp {
    mtime: (u32, u32),
    ctime: (u32, u32),
    size: u32,
    ino: u32,
    dev: u32,
}

fn parse_stamp(details: &[u8]) -> Option<Stamp> {
    let s = std::str::from_utf8(details).ok()?;
    let mut lines = s.lines();
    let time = |s: &str| {
        let (a, b) = s.split_once(':')?;
        Some((a.parse().ok()?, b.parse().ok()?))
    };
    let ctime = time(lines.next()?.strip_prefix("  ctime: ")?)?;
    let mtime = time(lines.next()?.strip_prefix("  mtime: ")?)?;
    let (dev, ino) = lines
        .next()?
        .strip_prefix("  dev: ")?
        .split_once("\tino: ")?;
    let _owners = lines.next()?;
    let (size, _flags) = lines
        .next()?
        .strip_prefix("  size: ")?
        .split_once("\tflags: ")?;
    Some(Stamp {
        ctime,
        mtime,
        size: size.parse().ok()?,
        ino: ino.parse().ok()?,
        dev: dev.parse().ok()?,
    })
}
#[cfg(unix)]
async fn index_mtime(git: &Git, root: &Path) -> Option<u32> {
    use std::os::unix::fs::MetadataExt;
    let path = git
        .optional(root, &["rev-parse", "--git-path", "index"])
        .await
        .ok()??;
    let meta = tokio::time::timeout(
        git.remaining().ok()?,
        tokio::fs::symlink_metadata(root.join(path)),
    )
    .await
    .ok()?
    .ok()?;
    if !meta.is_file() {
        return None;
    }
    meta.mtime().try_into().ok()
}

fn index_map(mut input: &[u8], index_mtime: Option<u32>) -> Result<BTreeMap<String, Index>> {
    let mut out = BTreeMap::<String, Index>::new();
    while !input.is_empty() {
        let end = input
            .iter()
            .position(|c| *c == 0)
            .context("Invalid Git index listing.")?;
        let record = &input[..end];
        input = &input[end + 1..];
        let bytes = input
            .iter()
            .enumerate()
            .filter(|(_, b)| **b == b'\n')
            .nth(4)
            .map(|(i, _)| i + 1)
            .context("Unsupported Git index stat format.")?;
        let stamp = parse_stamp(&input[..bytes]);
        // Git's CE_INTENT_TO_ADD entry reserves a name without staging an empty blob.
        let flags = std::str::from_utf8(&input[..bytes])?
            .lines()
            .last()
            .and_then(|line| line.split_once("\tflags: "))
            .and_then(|(_, value)| u32::from_str_radix(value, 16).ok())
            .context("Unsupported Git index flags.")?;
        input = &input[bytes..];
        let tab = record
            .iter()
            .position(|c| *c == b'\t')
            .context("Invalid Git index path.")?;
        let name = std::str::from_utf8(&record[tab + 1..])
            .context("A checkout path is not valid UTF-8.")?
            .to_owned();
        valid_name(&name)?;
        let mut meta = std::str::from_utf8(&record[..tab])?.split_whitespace();
        let flag = meta.next().context("Missing index flags.")?;
        let mode = u32::from_str_radix(meta.next().context("Missing index mode.")?, 8)?;
        let oid = meta
            .next()
            .filter(|id| valid_oid(id))
            .context("Invalid index object name.")?
            .to_owned();
        let stage = meta.next().context("Missing index stage.")?;
        let entry = out.entry(name).or_default();
        if stage == "0" {
            if flags & (1 << 29) == 0 {
                entry.entry = Some(Entry { mode, oid });
            }
            entry.skip = flag.eq_ignore_ascii_case("S");
            // Git can compare index and file timestamps at whole-second precision.
            entry.stamp =
                stamp.filter(|s| index_mtime.is_some_and(|time| s.mtime.0.max(s.ctime.0) < time));
        } else {
            entry.conflict = true;
        }
    }
    Ok(out)
}
fn valid_name(name: &str) -> Result<()> {
    ensure!(
        !name.is_empty()
            && Path::new(name)
                .components()
                .all(|c| matches!(c,Component::Normal(n) if !n.eq_ignore_ascii_case(".git"))),
        "Invalid path in Git metadata."
    );
    Ok(())
}
fn tree_map(bytes: &[u8]) -> Result<BTreeMap<String, Entry>> {
    let mut out = BTreeMap::new();
    for record in bytes.split(|c| *c == 0).filter(|r| !r.is_empty()) {
        let (meta, name) = std::str::from_utf8(record)
            .context("A Git tree path is not valid UTF-8.")?
            .split_once('\t')
            .context("Invalid Git tree entry.")?;
        valid_name(name)?;
        let mut fields = meta.split_whitespace();
        let mode = u32::from_str_radix(fields.next().context("Missing Git mode.")?, 8)?;
        let kind = fields.next().context("Missing Git entry type.")?;
        let oid = fields
            .next()
            .filter(|s| valid_oid(s))
            .context("Invalid tree object name.")?;
        ensure!(
            matches!(kind, "blob" | "commit"),
            "Unsupported Git tree entry."
        );
        out.insert(
            name.to_owned(),
            Entry {
                mode,
                oid: oid.to_owned(),
            },
        );
    }
    Ok(out)
}

#[derive(Clone)]
enum Content {
    Blob(String),
    Raw(Vec<u8>),
    Link(String),
    Omitted(String),
    Unverified,
}
#[derive(Clone)]
struct FileVersion {
    mode: u32,
    content: Content,
}
impl FileVersion {
    fn working_bytes(&self) -> bool {
        matches!(self.mode, 0o100644 | 0o100755) && matches!(self.content, Content::Raw(_))
    }
}
fn from_entry(e: &Entry) -> FileVersion {
    FileVersion {
        mode: e.mode,
        content: if e.mode == 0o160000 {
            Content::Link(e.oid.clone())
        } else {
            Content::Blob(e.oid.clone())
        },
    }
}

#[cfg(unix)]
mod live {
    use super::*;
    use rustix::fs::AtFlags;
    use rustix::fs::FileType;
    use rustix::fs::Mode as FsMode;
    use rustix::fs::OFlags;
    use rustix::fs::openat;
    use rustix::fs::readlinkat;
    use rustix::fs::statat;
    use sha2::Digest;
    use std::fs::File;
    use std::io::ErrorKind;
    use std::io::Read;
    use std::os::unix::fs::MetadataExt;
    type Fd = rustix::fd::OwnedFd;
    const DIRECTORY: OFlags = OFlags::RDONLY
        .union(OFlags::DIRECTORY)
        .union(OFlags::NOFOLLOW)
        .union(OFlags::CLOEXEC);
    // Git blob IDs include their byte length and a NUL-terminated object header.
    // Keep only displayable bytes while hashing, and leave oversized uncertain
    // entries out of the patch if either the per-file or per-review budget runs out.
    fn hash_blob<D: Digest>(
        file: &mut File,
        length: u64,
        until: Instant,
    ) -> Result<(String, Vec<u8>)> {
        let mut hash = D::new();
        hash.update(format!("blob {length}\0").as_bytes());
        let display = length <= FILE_BYTES as u64;
        let mut bytes = Vec::with_capacity(if display { length as usize } else { 0 });
        let mut buffer = [0u8; 32 * 1024];
        let mut total = 0;
        while total < length {
            ensure!(Instant::now() < until, "Worktree review timed out.");
            let need = (length - total).min(buffer.len() as u64) as usize;
            let n = file.read(&mut buffer[..need])?;
            ensure!(n > 0, "File changed during review.");
            hash.update(&buffer[..n]);
            if display {
                bytes.extend_from_slice(&buffer[..n]);
            }
            total += n as u64;
        }
        let digest = hash.finalize();
        let mut oid = String::with_capacity(digest.len() * 2);
        for byte in digest {
            use std::fmt::Write;
            write!(&mut oid, "{byte:02x}")?;
        }
        Ok((oid, bytes))
    }
    pub(super) struct Root {
        fd: Fd,
    }
    impl Root {
        pub(super) fn open(path: &Path) -> Result<Self> {
            Ok(Self {
                fd: rustix::fs::open(path, DIRECTORY, FsMode::empty())?,
            })
        }
        fn parent(&self, name: &Path) -> Result<Option<Fd>> {
            let mut fd = rustix::io::dup(&self.fd)?;
            for component in name
                .parent()
                .context("Missing parent directory.")?
                .components()
            {
                let Component::Normal(dir) = component else {
                    bail!("Invalid Git path.")
                };
                match openat(&fd, dir, DIRECTORY, FsMode::empty()) {
                    Ok(child) => {
                        if Self::nested(&child)? {
                            bail!("Nested repository.");
                        }
                        fd = child;
                    }
                    Err(e)
                        if matches!(
                            e,
                            rustix::io::Errno::NOENT
                                | rustix::io::Errno::NOTDIR
                                | rustix::io::Errno::LOOP
                        ) =>
                    {
                        return Ok(None);
                    }
                    Err(e) => return Err(e.into()),
                }
            }
            Ok(Some(fd))
        }
        fn nested(parent: &Fd) -> Result<bool> {
            match statat(parent, ".git", AtFlags::SYMLINK_NOFOLLOW) {
                Ok(_) => Ok(true),
                Err(rustix::io::Errno::NOENT) => Ok(false),
                Err(e) => Err(e.into()),
            }
        }
        pub(super) fn version(
            &self,
            name: &str,
            index: Option<&Index>,
            base: Option<&Entry>,
            conversions: &conversions::Settings,
            remaining_hash: &mut u64,
            until: Instant,
        ) -> Result<Option<FileVersion>> {
            let convert = conversions.changes_bytes(name);
            let name = Path::new(name);
            let Some(parent) = self.parent(name)? else {
                return Ok(index
                    .filter(|i| i.skip)
                    .and_then(|i| i.entry.as_ref())
                    .map(from_entry));
            };
            let leaf = name.file_name().context("Missing filename.")?;
            let st = match statat(&parent, leaf, AtFlags::SYMLINK_NOFOLLOW) {
                Ok(s) => s,
                Err(rustix::io::Errno::NOENT) => {
                    return Ok(index
                        .filter(|i| i.skip)
                        .and_then(|i| i.entry.as_ref())
                        .map(from_entry));
                }
                Err(e) => return Err(e.into()),
            };
            let kind = FileType::from_raw_mode(st.st_mode);
            if kind == FileType::Directory {
                return Ok(index
                    .and_then(|i| i.entry.as_ref())
                    .filter(|e| e.mode == 0o160000)
                    .map(from_entry));
            }
            if kind == FileType::Symlink {
                let data = readlinkat(&parent, leaf, Vec::new())?.into_bytes();
                return Ok(Some(FileVersion {
                    mode: 0o120000,
                    content: Content::Raw(data),
                }));
            }
            if kind != FileType::RegularFile {
                return Ok(Some(FileVersion {
                    mode: 0o100644,
                    content: Content::Omitted("special file".into()),
                }));
            }
            let mode = if st.st_mode & 0o100 == 0 {
                0o100644
            } else {
                0o100755
            };
            if let Some(index) = index
                && let Some(entry) = &index.entry
                && entry.mode == mode
                && let Some(stamp) = &index.stamp
            {
                let live = Stamp {
                    mtime: (st.st_mtime as u32, st.st_mtime_nsec as u32),
                    ctime: (st.st_ctime as u32, st.st_ctime_nsec as u32),
                    size: st.st_size as u32,
                    ino: st.st_ino as u32,
                    dev: st.st_dev as u32,
                };
                if stamp == &live && stamp.ctime.0 != 0 {
                    return Ok(Some(from_entry(entry)));
                }
            }
            let size = u64::try_from(st.st_size).context("Invalid file size.")?;
            let omitted = || FileVersion {
                mode,
                content: Content::Omitted("file exceeds 1 MiB".into()),
            };
            if base.is_none() && size > FILE_BYTES as u64 {
                return Ok(Some(omitted()));
            }
            if let Some(base) = base
                && (size > MAX_HASHED_FILE || size > *remaining_hash)
            {
                return Ok(Some(if base.mode == mode {
                    FileVersion {
                        mode,
                        content: Content::Unverified,
                    }
                } else {
                    omitted()
                }));
            }
            let mut file: File = openat(
                &parent,
                leaf,
                OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
                FsMode::empty(),
            )?
            .into();
            let meta = file.metadata()?;
            if !meta.is_file()
                || meta.dev() != st.st_dev as u64
                || meta.ino() != st.st_ino as u64
                || meta.len() != size
            {
                return Err(std::io::Error::new(
                    ErrorKind::InvalidData,
                    "File changed during review.",
                )
                .into());
            }
            let version = if let Some(base) = base {
                *remaining_hash -= size;
                let (oid, raw) = if base.oid.len() == 64 {
                    hash_blob::<sha2::Sha256>(&mut file, size, until)?
                } else {
                    hash_blob::<sha1::Sha1>(&mut file, size, until)?
                };
                if oid == base.oid && !convert {
                    FileVersion {
                        mode,
                        content: Content::Blob(oid),
                    }
                } else if size > FILE_BYTES as u64 && mode == base.mode && convert {
                    FileVersion {
                        mode,
                        content: Content::Unverified,
                    }
                } else if size > FILE_BYTES as u64 {
                    omitted()
                } else {
                    FileVersion {
                        mode,
                        content: Content::Raw(raw),
                    }
                }
            } else {
                let mut raw = Vec::with_capacity(size as usize);
                (&mut file)
                    .take((FILE_BYTES + 1) as u64)
                    .read_to_end(&mut raw)?;
                ensure!(raw.len() as u64 == size, "File changed during review.");
                FileVersion {
                    mode,
                    content: Content::Raw(raw),
                }
            };
            let after = file.metadata()?;
            ensure!(
                after.len() == size
                    && after.mtime() == meta.mtime()
                    && after.mtime_nsec() == meta.mtime_nsec()
                    && after.ctime() == meta.ctime()
                    && after.ctime_nsec() == meta.ctime_nsec(),
                "File changed during review."
            );
            Ok(Some(version))
        }
    }
}

fn quoted(raw: &str) -> String {
    if raw
        .bytes()
        .all(|c| c.is_ascii_graphic() && !matches!(c, b'"' | b'\\'))
    {
        return raw.to_owned();
    }
    let mut out = String::from("\"");
    for byte in raw.bytes() {
        match byte {
            b'"' => out.push_str("\\\""),
            b'\\' => out.push_str("\\\\"),
            b' '..=b'~' => out.push(byte as char),
            _ => {
                use std::fmt::Write;
                let _ = write!(out, "\\{byte:03o}");
            }
        }
    }
    out.push('"');
    out
}
async fn contents(objects: &mut Objects<'_>, version: &FileVersion) -> Result<Option<Vec<u8>>> {
    match &version.content {
        Content::Raw(data) => Ok(Some(data.clone())),
        Content::Link(id) => Ok(Some(format!("Subproject commit {id}\n").into_bytes())),
        Content::Omitted(_) | Content::Unverified => Ok(None),
        Content::Blob(id) => objects.blob(id).await,
    }
}

#[cfg(unix)]
struct Patch {
    name: String,
    old_mode: Option<u32>,
    new_mode: Option<u32>,
    old_data: Option<Arc<[u8]>>,
    new_data: Option<Vec<u8>>,
    reason: Option<String>,
    raw_filter: bool,
    object: Option<String>,
    rename: Option<(String, u8)>,
}

#[cfg(unix)]
enum Prepared {
    Unchanged,
    Changed(Patch),
    Omitted(String),
}

#[cfg(unix)]
async fn prepare_patch(
    objects: &mut Objects<'_>,
    old_blobs: &mut BTreeMap<String, Option<Arc<[u8]>>>,
    name: &str,
    old: Option<&Entry>,
    new: Option<&FileVersion>,
    staged: Option<&Entry>,
    conversions: &conversions::Settings,
) -> Result<Prepared> {
    if let (Some(a), Some(b)) = (old, new)
        && a.mode == b.mode
        && matches!(&b.content,Content::Blob(id)|Content::Link(id) if id==&a.oid)
    {
        return Ok(Prepared::Unchanged);
    }
    let old_data = match old {
        Some(e) if new.is_none() && e.mode != 0o160000 => {
            if let Some(cached) = old_blobs.get(&e.oid) {
                cached.clone()
            } else {
                let bytes = contents(objects, &from_entry(e)).await?.map(Arc::from);
                old_blobs.insert(e.oid.clone(), bytes.clone());
                bytes
            }
        }
        Some(e) => contents(objects, &from_entry(e)).await?.map(Arc::from),
        None => Some(Arc::from([])),
    };
    let mut new_data = if let Some(e) = new {
        contents(objects, e).await?
    } else {
        Some(Vec::new())
    };
    if new.is_some_and(FileVersion::working_bytes)
        && !conversions.has_filter(name)
        && let Some(bytes) = new_data.as_mut()
        && conversions
            .clean(objects, name, bytes, staged, old, old_data.as_deref())
            .await
            .is_err()
    {
        return Ok(Prepared::Omitted(format!(
            "Skipped {name} after its Git working-tree conversion failed."
        )));
    }
    if old.is_some()
        && new.is_some()
        && old.map(|e| e.mode) == new.map(|e| e.mode)
        && old_data.is_some()
        && old_data.as_deref() == new_data.as_deref()
    {
        return Ok(Prepared::Unchanged);
    }
    if old.is_none() && new.is_none() {
        return Ok(Prepared::Unchanged);
    }
    let reason = match new.map(|e| &e.content) {
        Some(Content::Omitted(reason)) => Some(reason.clone()),
        _ if old_data.is_none() || new_data.is_none() => Some("large file omitted".into()),
        _ => None,
    };
    Ok(Prepared::Changed(Patch {
        name: name.to_owned(),
        old_mode: old.map(|e| e.mode),
        new_mode: new.map(|e| e.mode),
        old_data,
        new_data,
        reason,
        raw_filter: new.is_some_and(FileVersion::working_bytes) && conversions.has_filter(name),
        object: match (old, new) {
            (Some(entry), None) => Some(entry.oid.clone()),
            (
                None,
                Some(FileVersion {
                    content: Content::Blob(id) | Content::Link(id),
                    ..
                }),
            ) => Some(id.clone()),
            _ => None,
        },
        rename: None,
    }))
}

#[cfg(unix)]
async fn render_patch(git: &Git, patch: Patch) -> Result<(String, Option<String>)> {
    let Patch {
        name,
        old_mode,
        new_mode,
        old_data,
        new_data,
        reason,
        rename,
        ..
    } = patch;
    let source = rename
        .as_ref()
        .map_or(name.as_str(), |(from, _)| from.as_str());
    let a = quoted(&format!("a/{source}"));
    let b = quoted(&format!("b/{name}"));
    let mut out = format!("diff --git {a} {b}\n");
    match (old_mode, new_mode) {
        (None, Some(n)) => out.push_str(&format!("new file mode {n:06o}\n")),
        (Some(o), None) => out.push_str(&format!("deleted file mode {o:06o}\n")),
        (Some(o), Some(n)) if o != n => {
            out.push_str(&format!("old mode {o:06o}\nnew mode {n:06o}\n"))
        }
        _ => {}
    }
    let left = if old_mode.is_some() { &a } else { "/dev/null" };
    let right = if new_mode.is_some() { &b } else { "/dev/null" };
    if let Some((from, score)) = &rename {
        out.push_str(&format!(
            "similarity index {score}%\nrename from {}\nrename to {}\n",
            quoted(from),
            quoted(&name)
        ));
    }
    if let Some(reason) = reason {
        out.push_str(&format!("File content omitted: {reason}.\n"));
        return Ok((out, Some(format!("{name}: {reason}."))));
    }
    let old_data = old_data.context("Missing old data.")?;
    let new_data = new_data.context("Missing new data.")?;
    let binary = old_data.contains(&0)
        || new_data.contains(&0)
        || std::str::from_utf8(&old_data).is_err()
        || std::str::from_utf8(&new_data).is_err();
    if *old_data == *new_data {
        let warning =
            (rename.is_some() && binary).then(|| format!("{name}: binary content omitted."));
        return Ok((out, warning));
    }
    if binary {
        out.push_str(&format!("Binary files {left} and {right} differ\n"));
        return Ok((out, Some(format!("{name}: binary content omitted."))));
    }
    let budget = git.remaining()?.min(Duration::from_millis(200));
    let left = left.to_owned();
    let right = right.to_owned();
    let hunk = tokio::task::spawn_blocking(move || -> Result<String> {
        let from = std::str::from_utf8(&old_data)?;
        let to = std::str::from_utf8(&new_data)?;
        let mut options = similar::TextDiff::configure();
        options.timeout(budget);
        let diff = options.diff_lines(from, to);
        Ok(diff.unified_diff().header(&left, &right).to_string())
    });
    out.push_str(
        &tokio::time::timeout(git.remaining()?, hunk)
            .await
            .context("Worktree review timed out.")???,
    );
    Ok((out, None))
}

fn push_warning(out: &mut Vec<String>, omitted: &mut usize, message: String) {
    if out.len() < MAX_CHANGES {
        out.push(message);
    } else {
        *omitted += 1;
    }
}

#[cfg(unix)]
impl Review {
    async fn append_patch(
        &mut self,
        git: &Git,
        conversions: &conversions::Settings,
        patch: Patch,
        omitted: &mut usize,
    ) -> Result<bool> {
        let raw_filter = patch.raw_filter;
        let regular = matches!(patch.new_mode, Some(0o100644 | 0o100755));
        let name = patch.name.clone();
        let (record, warning) = render_patch(git, patch).await?;
        if self.diff.len() + record.len() > PATCH_BYTES {
            return Ok(false);
        }
        self.diff.push_str(&record);
        if let Some(warning) = warning {
            push_warning(&mut self.warnings, omitted, warning);
        } else if self.mode != Mode::Staged
            && regular
            && let Some(encoding) = conversions.preview_encoding(&name)
            && tokio::time::timeout(
                git.remaining()?,
                can_preview_text(self.root.join(&name), encoding),
            )
            .await
            .context("Worktree review timed out.")?
        {
            if encoding != Encoding::Utf8 {
                self.source_encodings.insert(name.clone(), encoding);
            }
            if conversions.has_ident(&name) && !raw_filter {
                self.source_ident_paths.push(name.clone());
            }
            self.source_files.push(name);
        }
        Ok(true)
    }
}

pub(super) async fn read(cwd: &Path, target: &Path, mode: Mode) -> Result<Review> {
    read_with_config(cwd, target, mode, IgnoreConfig::host()).await
}
async fn read_with_config(
    cwd: &Path,
    target: &Path,
    mode: Mode,
    config: IgnoreConfig,
) -> Result<Review> {
    ensure!(cfg!(unix), "Worktree review is available on Unix hosts.");
    let mut git = Git::new()?;
    let trees = tokio::time::timeout(git.remaining()?, checkouts(cwd))
        .await
        .context("Git worktree discovery timed out.")??;
    ensure!(
        target.is_absolute() && trees.roots.iter().any(|root| root == target),
        "Choose a registered worktree of this session repository."
    );
    let branch = git.branch(target).await?;
    let head = git.head(target, branch.as_deref()).await?;
    let (base, label) = baseline(&git, &trees, target, head.as_deref(), mode).await?;
    let mut review = Review {
        root: target.to_owned(),
        mode,
        branch,
        base_label: label,
        base_oid: base.clone(),
        head_oid: head,
        diff: String::new(),
        source_files: Vec::new(),
        source_encodings: BTreeMap::new(),
        source_ident_paths: Vec::new(),
        warnings: vec![],
    };
    #[cfg(unix)]
    {
        let base = if let Some(base) = base {
            tree_map(
                &git.bytes(target, &["ls-tree", "-r", "-z", &base], METADATA_BYTES)
                    .await?,
            )?
        } else {
            BTreeMap::new()
        };
        // Sample before ls-files so an index replacement cannot give older entries a later cutoff.
        let index_mtime = if mode == Mode::Staged {
            None
        } else {
            index_mtime(&git, target).await
        };
        let index = index_map(
            &git.bytes(
                target,
                &[
                    "ls-files",
                    "-v",
                    "--stage",
                    "--debug",
                    "-z",
                    "--no-recurse-submodules",
                ],
                METADATA_BYTES,
            )
            .await?,
            index_mtime,
        )?;
        // An unverifiable ignore file must not expose untracked paths. Tracked
        // paths and the committed branch comparison can still be reviewed.
        let untracked = if mode == Mode::Staged {
            Vec::new()
        } else {
            match config
                .snapshot(&git, target, "core.excludesFile", "git/ignore")
                .await
            {
                Ok(excludes) => {
                    git.excludes = excludes;
                    git.bytes(
                        target,
                        &[
                            "ls-files",
                            "--others",
                            "--exclude-standard",
                            "--no-recurse-submodules",
                            "-z",
                        ],
                        METADATA_BYTES,
                    )
                    .await?
                }
                Err(_) => {
                    review.warnings.push("Untracked files were omitted because the Git ignore rules could not be verified.".into());
                    Vec::new()
                }
            }
        };
        let mut names: BTreeSet<String> = base.keys().chain(index.keys()).cloned().collect();
        let mut omitted_warnings = 0;
        for raw in untracked.split(|b| *b == 0).filter(|r| !r.is_empty()) {
            let name =
                std::str::from_utf8(raw).context("An untracked filename is not valid UTF-8.")?;
            valid_name(name)?;
            if name.ends_with('/') {
                push_warning(
                    &mut review.warnings,
                    &mut omitted_warnings,
                    format!("{name}: nested repository omitted."),
                );
            } else {
                names.insert(name.to_owned());
            }
        }
        if omitted_warnings > 0 {
            review.warnings.push(format!(
                "{omitted_warnings} additional nested repositories omitted."
            ));
        }
        let paths: Vec<_> = if mode == Mode::Staged {
            Vec::new()
        } else {
            names.iter().map(String::as_str).collect()
        };
        let conversions = conversions::Settings::read(&git, &config, target, &paths).await?;
        let selected = target.to_owned();
        let until = git.until;
        let conversions = std::sync::Arc::new(conversions);
        let scan_conversions = std::sync::Arc::clone(&conversions);
        let (send, mut pending) = tokio::sync::mpsc::channel(1);
        let can_rename = if mode == Mode::Unstaged {
            !index.is_empty()
        } else {
            !base.is_empty()
        };
        let mut count = 0;
        let scan = tokio::task::spawn_blocking(move || -> Result<_> {
            let root = live::Root::open(&selected)?;

            let mut warnings = Vec::new();
            let mut skipped = 0usize;
            let mut saw_gitlink = false;
            let mut remaining_hash = MAX_HASHED_BYTES;
            for name in names {
                ensure!(Instant::now() < until, "Worktree review timed out.");
                let idx = index.get(&name);
                if idx.is_some_and(|i| i.conflict) {
                    if matches!(mode, Mode::Staged | Mode::Unstaged) {
                        push_warning(
                            &mut warnings,
                            &mut skipped,
                            format!("{name}: unresolved index conflict; this entry was omitted."),
                        );
                        continue;
                    }
                    push_warning(
                        &mut warnings,
                        &mut skipped,
                        format!(
                            "{name}: unresolved index conflict; showing current working contents."
                        ),
                    );
                }
                if idx.is_some_and(|i| i.entry.as_ref().is_some_and(|e| e.mode == 0o160000)) {
                    saw_gitlink = true;
                }
                let staged = idx.and_then(|i| i.entry.as_ref());
                let old = if mode == Mode::Unstaged {
                    staged
                } else {
                    base.get(&name)
                };
                let version = if mode == Mode::Staged {
                    staged.map(from_entry)
                } else {
                    match root.version(
                        &name,
                        idx,
                        old,
                        &scan_conversions,
                        &mut remaining_hash,
                        until,
                    ) {
                        Ok(v) => v,
                        Err(_) => {
                            push_warning(
                                &mut warnings,
                                &mut skipped,
                                format!(
                                    "{name}: could not read this entry consistently; refresh to retry."
                                ),
                            );
                            continue;
                        }
                    }
                };
                if version
                    .as_ref()
                    .is_some_and(|v| matches!(v.content, Content::Unverified))
                {
                    push_warning(
                        &mut warnings,
                        &mut skipped,
                        format!(
                            "{name}: content verification exceeded its byte budget; this entry was omitted."
                        ),
                    );
                    continue;
                }
                let same = match (old, version.as_ref()) {
                    (None, None) => true,
                    (Some(e), Some(v)) if e.mode == v.mode => {
                        matches!(&v.content,Content::Blob(id)|Content::Link(id) if id==&e.oid)
                    }
                    _ => false,
                };
                if same {
                    continue;
                }
                if send
                    .blocking_send((name, old.cloned(), version, staged.cloned()))
                    .is_err()
                {
                    break;
                }
            }
            if saw_gitlink && mode != Mode::Staged {
                warnings.push("Submodule working directories are not inspected; gitlink changes use the staged commit.".into());
            }
            if skipped > 0 {
                warnings.push(format!("{skipped} additional warnings omitted."));
            }
            Ok(warnings)
        });
        let mut patches = Vec::new();
        let mut old_blobs = BTreeMap::new();
        let mut objects = Objects::new(&git, target);
        let mut buffered_bytes = 0;
        let (mut updates, mut additions, mut deletions) = (0, 0, 0);
        let mut truncated = false;
        let mut content_limited = false;
        let mut omitted = 0;
        while let Some((name, old, new, staged)) =
            tokio::time::timeout(git.remaining()?, pending.recv())
                .await
                .context("Worktree review timed out.")?
        {
            git.remaining()?;
            let raw_filter = new.as_ref().is_some_and(FileVersion::working_bytes)
                && conversions.has_filter(&name);
            let prepared = match prepare_patch(
                &mut objects,
                &mut old_blobs,
                &name,
                old.as_ref(),
                new.as_ref(),
                staged.as_ref(),
                &conversions,
            )
            .await
            {
                Ok(patch) => patch,
                Err(_) if matches!(mode, Mode::Staged | Mode::Unstaged) => {
                    git.remaining()?;
                    push_warning(
                        &mut review.warnings,
                        &mut omitted,
                        format!("{name}: could not read the Git changes; this entry was omitted."),
                    );
                    continue;
                }
                Err(error) => return Err(error),
            };
            if raw_filter {
                push_warning(
                    &mut review.warnings,
                    &mut omitted,
                    format!(
                        "Showing raw working bytes for {name}. Git uses a named filter for this file."
                    ),
                );
            }
            match prepared {
                Prepared::Changed(patch) => {
                    if !can_rename
                        || (patches.is_empty()
                            && patch.old_mode.is_some()
                            && patch.new_mode.is_some())
                    {
                        if count >= MAX_CHANGES
                            || !review
                                .append_patch(&git, &conversions, patch, &mut omitted)
                                .await?
                        {
                            truncated = true;
                            break;
                        }
                        count += 1;
                        continue;
                    }
                    match (patch.old_mode, patch.new_mode) {
                        (None, _) => additions += 1,
                        (_, None) => deletions += 1,
                        _ => updates += 1,
                    }
                    let bytes = patch.old_data.as_deref().map_or(0, <[u8]>::len)
                        + patch.new_data.as_ref().map_or(0, Vec::len);
                    // A rename consumes one addition and one deletion.
                    content_limited = buffered_bytes + bytes > MAX_HASHED_BYTES as usize;
                    if content_limited || count + updates + additions.max(deletions) > MAX_CHANGES {
                        truncated = true;
                        break;
                    }
                    buffered_bytes += bytes;
                    patches.push(patch);
                }
                Prepared::Unchanged => {}
                Prepared::Omitted(warning) => {
                    push_warning(&mut review.warnings, &mut omitted, warning)
                }
            }
        }
        drop(pending);
        drop(old_blobs);
        drop(objects);
        let warnings = tokio::time::timeout(git.remaining()?, scan)
            .await
            .context("Worktree review timed out.")???;
        if tokio::time::timeout(git.remaining()?, renames::pair(&git, &mut patches))
            .await
            .context("Worktree review timed out.")?
            .is_err()
        {
            git.remaining()?;
            review.warnings.push("Rename detection was incomplete. Remaining additions and deletions are shown separately.".into());
        }
        patches.retain(|patch| patch.old_mode.is_some() || patch.new_mode.is_some());
        for patch in patches {
            if count >= MAX_CHANGES
                || !review
                    .append_patch(&git, &conversions, patch, &mut omitted)
                    .await?
            {
                truncated = true;
                break;
            }
            count += 1;
        }
        if content_limited {
            review.warnings.push(format!(
                "Review truncated after {count} files (maximum 128 MiB of comparison content)."
            ));
        } else if truncated {
            review.warnings.push(format!("Review truncated after {count} files (maximum {MAX_CHANGES} files or 4 MiB of patch text)."));
        }
        review.warnings.extend(warnings);
        if omitted > 0 {
            review
                .warnings
                .push(format!("{omitted} additional warnings omitted."));
        }
    }
    let verified = tokio::time::timeout(git.remaining()?, checkouts(cwd))
        .await
        .context("Git worktree discovery timed out.")??;
    ensure!(
        verified.primary == trees.primary && verified.roots.iter().any(|root| root == target),
        "The worktree registration changed. Refresh the worktree list."
    );
    ensure!(
        git.oid(target, "HEAD").await? == review.head_oid
            && git.branch(target).await? == review.branch,
        "The worktree HEAD changed during review. Refresh to see the current diff."
    );
    Ok(review)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::symlink;
    fn git(root: &Path, args: &[&str]) -> String {
        let result = std::process::Command::new("/usr/bin/git")
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .arg("-c")
            .arg("user.name=Fixture")
            .arg("-c")
            .arg("user.email=example@example.invalid")
            .current_dir(root)
            .args(args)
            .output()
            .expect("git");
        assert!(
            result.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        String::from_utf8(result.stdout)
            .unwrap()
            .trim_end()
            .to_owned()
    }
    fn init(root: &Path) {
        fs::create_dir_all(root).unwrap();
        git(root, &["init", "-q", "-b", "main"]);
    }
    struct Fixture {
        _dir: tempfile::TempDir,
        main: PathBuf,
        linked: PathBuf,
        base: String,
    }
    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let main = dir.path().join("main repo");
        let linked = dir.path().join("secondary checkout");
        init(&main);
        fs::write(main.join("report.txt"), "original\nshared\n").unwrap();
        fs::write(main.join(".gitignore"), "*.ignored\n").unwrap();
        git(&main, &["add", "."]);
        git(&main, &["commit", "-qm", "Initialize examples"]);
        let base = git(&main, &["rev-parse", "HEAD"]);
        git(
            &main,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "feature",
                linked.to_str().unwrap(),
            ],
        );
        Fixture {
            _dir: dir,
            main,
            linked,
            base,
        }
    }
    #[tokio::test]
    async fn current_worktree_uses_the_checkout_of_an_observed_command() -> Result<()> {
        let f = fixture();
        let nested = f.linked.join("nested");
        fs::create_dir(&nested)?;
        let root = |cwd: PathBuf, branch: Option<&str>, source: &str| serde_json::json!({"worktree":{"path":cwd.canonicalize().unwrap(),"branch":branch,"source":source}});
        assert_eq!(
            current(&nested, None).await?,
            root(f.linked.clone(), Some("feature"), "session")
        );
        assert_eq!(
            current(&f.linked, Some(nested.clone())).await?,
            root(f.linked.clone(), Some("feature"), "session")
        );
        let subrepo = f.linked.join("subproject");
        fs::create_dir(&subrepo)?;
        git(&subrepo, &["init", "-q", "-b", "sub"]);
        assert_eq!(
            current(&subrepo, Some(nested.clone())).await?,
            root(f.linked.clone(), Some("feature"), "command")
        );
        fs::write(f.linked.join("file"), "contents")?;
        assert_eq!(
            current(&f.linked.join("file"), Some(nested.clone())).await?,
            root(f.linked.clone(), Some("feature"), "command")
        );
        let outside = f._dir.path();
        assert_eq!(
            current(outside, Some(nested.clone())).await?,
            root(f.linked.clone(), Some("feature"), "command")
        );
        git(&f.linked, &["switch", "--detach", "HEAD"]);
        assert_eq!(
            current(&f.main, Some(nested)).await?,
            root(f.linked, None, "command")
        );
        assert_eq!(
            current(&f.main, Some(outside.to_owned())).await?,
            root(f.main, Some("main"), "session")
        );
        assert!(current(outside, Some(outside.join("missing"))).await?["worktree"].is_null());
        Ok(())
    }

    #[tokio::test]
    async fn linked_branch_review_keeps_committed_changes_and_compares_net_working_bytes()
    -> Result<()> {
        let f = fixture();
        fs::write(f.linked.join("report.txt"), "committed\nshared\n").unwrap();
        fs::write(f.linked.join("spaced file.txt"), "added on branch\n").unwrap();
        git(&f.linked, &["add", "."]);
        git(&f.linked, &["commit", "-qm", "Update report"]);
        fs::create_dir(f.main.join("subdirectory")).unwrap();
        fs::write(f.main.join("subdirectory/note"), "local").unwrap();
        let location = f.main.join("subdirectory/note");
        let options = list(&location).await?;
        assert_eq!(options.len(), 2);
        assert_eq!(options[0].path, f.main);
        assert_eq!(options[1].branch.as_deref(), Some("feature"));
        let branch = read(&location, &f.linked, Mode::Branch).await?;
        assert_eq!(branch.base_oid.as_deref(), Some(f.base.as_str()));
        assert_eq!(
            branch.head_oid.as_deref(),
            Some(git(&f.linked, &["rev-parse", "HEAD"]).as_str())
        );
        assert!(branch.diff.contains("-original\n+committed\n"));
        assert!(branch.diff.contains("\"b/spaced file.txt\""));
        assert!(branch.warnings.is_empty());
        assert_eq!(branch.source_files, ["report.txt", "spaced file.txt"]);
        assert!(
            read(&location, &f.linked, Mode::Working)
                .await?
                .diff
                .is_empty()
        );
        fs::write(f.linked.join("report.txt"), "staged\nshared\n").unwrap();
        git(&f.linked, &["add", "report.txt"]);
        fs::write(f.linked.join("report.txt"), "working\nshared\n").unwrap();
        fs::write(f.linked.join("new file"), "new\n").unwrap();
        fs::write(f.linked.join("skip.ignored"), "ignored\n").unwrap();
        fs::remove_file(f.linked.join("spaced file.txt")).unwrap();
        let index = git(&f.linked, &["rev-parse", "--git-path", "index"]);
        let path = f.linked.join(index);
        let before = fs::read(&path)?;
        let full = read(&location, &f.linked, Mode::Branch).await?;
        let work = read(&location, &f.linked, Mode::Working).await?;
        assert_eq!(fs::read(path)?, before);
        assert!(full.diff.contains("-original\n+working\n"));
        assert!(work.diff.contains("-committed\n+working\n"));
        assert!(work.diff.contains("deleted file mode 100644"));
        assert!(!full.diff.contains("spaced file"));
        assert!(full.diff.contains("+new\n"));
        assert!(!full.diff.contains("skip.ignored"));
        assert!(!full.diff.contains("staged\n"));
        Ok(())
    }

    #[tokio::test]
    async fn account_attributes_input_mode_and_utf16_alias_apply_in_worktree_reviews() -> Result<()>
    {
        let f = fixture();
        let global = f._dir.path().join("config");
        let xdg = f._dir.path().join("xdg");
        let source = f._dir.path().join("host-attributes");
        fs::create_dir_all(xdg.join("git"))?;
        let config = || IgnoreConfig {
            global: Some(global.clone()),
            xdg: Some(xdg.clone()),
            ..Default::default()
        };
        fs::write(f.main.join("host.txt"), "first\nsecond\n")?;
        git(&f.main, &["add", "host.txt"]);
        git(&f.main, &["commit", "-qm", "Record normalized text"]);
        fs::write(f.main.join("host.txt"), "first\r\nsecond\r\n")?;
        let rules = "*.txt text eol=crlf\n";
        fs::write(&source, rules)?;
        for (settings, xdg_rules) in [
            (
                format!("[core]\n attributesFile = {}\n", source.display()),
                "",
            ),
            (String::new(), rules),
            ("[core]\n autocrlf = INPUT\n".to_owned(), ""),
        ] {
            fs::write(&global, settings)?;
            fs::write(xdg.join("git/attributes"), xdg_rules)?;
            let view = read_with_config(&f.main, &f.main, Mode::Working, config()).await?;
            assert!(view.diff.is_empty() && view.warnings.is_empty(), "{view:?}");
        }
        fs::write(&global, "")?;
        fs::write(
            f.main.join(".gitattributes"),
            "wide working-tree-encoding=UTF-16LE-BOM\n",
        )?;
        let encode = |s: &str| {
            [0xfeff]
                .into_iter()
                .chain(s.encode_utf16())
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>()
        };
        fs::write(f.main.join("wide"), encode("old\n"))?;
        git(&f.main, &["add", ".gitattributes", "wide"]);
        git(&f.main, &["commit", "-qm", "Record UTF-16LE-BOM text"]);
        fs::write(f.main.join("wide"), encode("new\n"))?;
        let native = git(&f.main, &["diff", "HEAD", "--", "wide"]);
        assert!(native.contains("-old\n+new"));
        let view = read_with_config(&f.main, &f.main, Mode::Working, config()).await?;
        assert!(view.diff.contains("-old\n+new"), "{view:?}");
        assert_eq!(
            view.source_encodings.get("wide"),
            Some(&Encoding::Utf16LeBom)
        );
        Ok(())
    }

    #[tokio::test]
    async fn working_file_links_use_supported_encodings_for_the_live_file() -> Result<()> {
        let f = fixture();
        fs::write(
            f.main.join(".gitattributes"),
            "little working-tree-encoding=UTF16LE\nbig working-tree-encoding=UTF-16BE\nother working-tree-encoding=CP1252\nfiltered working-tree-encoding=ISO-8859-1 filter=example\n",
        )?;
        let text = "Résumé 🌵\n";
        let little: Vec<_> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
        let big: Vec<_> = text.encode_utf16().flat_map(u16::to_be_bytes).collect();
        fs::write(f.main.join("little"), &little)?;
        fs::write(f.main.join("big"), &big)?;
        fs::write(f.main.join("other"), b"price \x80\n")?;
        fs::write(f.main.join("filtered"), "raw bytes\n")?;
        let view = read(&f.main, &f.main, Mode::Working).await?;
        assert!(view.diff.contains("+price €\n"));
        assert_eq!(view.diff.matches("+Résumé 🌵\n").count(), 2);
        assert!(view.source_files.iter().any(|name| name == "little"));
        assert!(view.source_files.iter().any(|name| name == "big"));
        assert!(
            !view
                .source_files
                .iter()
                .any(|name| name == "other" || name == "filtered")
        );
        assert_eq!(
            serde_json::to_value(&view)?["sourceEncodings"],
            serde_json::json!({"big": "utf-16be", "little": "utf-16le"})
        );
        let marked: Vec<_> = [0xff, 0xfe].into_iter().chain(little).collect();
        fs::write(f.main.join("little"), marked)?;
        let malformed = read(&f.main, &f.main, Mode::Working).await?;
        assert!(!malformed.source_files.iter().any(|name| name == "little"));
        assert!(!malformed.source_encodings.contains_key("little"));
        git(&f.main, &["add", ".gitattributes", "big"]);
        let staged = read(&f.main, &f.main, Mode::Staged).await?;
        assert!(staged.diff.contains("+Résumé 🌵\n"));
        assert!(staged.source_files.is_empty());
        assert!(
            serde_json::to_value(&staged)?
                .get("sourceEncodings")
                .is_none()
        );
        Ok(())
    }

    #[tokio::test]
    async fn source_links_require_live_previewable_text_for_cached_and_working_bytes() -> Result<()>
    {
        let f = fixture();
        let root = &f.linked;
        fs::create_dir(root.join("hidden"))?;
        fs::create_dir(root.join("kept"))?;
        fs::write(
            root.join(".gitattributes"),
            "*.wide working-tree-encoding=UTF-16LE ident\n*.raw -ident\n*.filtered ident filter=sample\n",
        )?;
        let wide = |text: &str| {
            text.encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>()
        };
        fs::write(
            root.join("hidden/missing.wide"),
            wide("omitted from disk\n"),
        )?;
        fs::write(
            root.join("kept/id.wide"),
            wide("Header $Id: checked out $\nline\n"),
        )?;
        fs::write(
            root.join("kept/escape.wide"),
            wide("cached price\n\x1b[32mamount\n"),
        )?;
        fs::write(root.join("kept/literal.raw"), "Header $Id$\n")?;
        git(root, &["add", "."]);
        git(root, &["commit", "-qm", "Record encoded text"]);
        git(root, &["sparse-checkout", "init", "--cone"]);
        git(root, &["sparse-checkout", "set", "kept"]);
        assert!(!root.join("hidden/missing.wide").exists());
        assert!(git(root, &["ls-files", "-v", "hidden/missing.wide"]).starts_with("S "));

        fs::write(
            root.join("kept/working.wide"),
            wide("raw price\n\x1b[32mamount\n"),
        )?;
        fs::write(
            root.join("kept/example.filtered"),
            "Header $Id: literal $\n",
        )?;
        let index = root.join(git(root, &["rev-parse", "--git-path", "index"]));
        fs::File::open(index)?
            .set_modified(std::time::SystemTime::now() + Duration::from_secs(5))?;
        let view = read(&f.main, root, Mode::Branch).await?;
        assert!(view.diff.contains("+omitted from disk\n"));
        assert!(view.diff.contains("+cached price\n+\x1b[32mamount\n"));
        assert!(view.diff.contains("+raw price\n+\x1b[32mamount\n"));
        assert!(view.diff.contains("+Header $Id$\n+line\n"));
        assert!(view.diff.contains("+Header $Id: literal $\n"));
        assert_eq!(
            view.source_files,
            [
                ".gitattributes",
                "kept/example.filtered",
                "kept/id.wide",
                "kept/literal.raw"
            ]
        );
        let wire = serde_json::to_value(view)?;
        assert_eq!(
            wire["sourceEncodings"],
            serde_json::json!({"kept/id.wide":"utf-16le"})
        );
        assert_eq!(
            wire["sourceIdentPaths"],
            serde_json::json!(["kept/id.wide"])
        );
        Ok(())
    }

    #[tokio::test]
    async fn latin1_attribute_aliases_match_git_and_use_the_canonical_preview_encoding()
    -> Result<()> {
        let f = fixture();
        fs::write(
            f.main.join(".gitattributes"),
            "latin working-tree-encoding=Latin-1\nunder working-tree-encoding=ISO_8859-1\n",
        )?;
        for name in ["latin", "under"] {
            fs::write(f.main.join(name), b"caf\xe9\x80\n")?;
            git(&f.main, &["add", name]);
            assert_eq!(git(&f.main, &["show", &format!(":{name}")]), "café\u{80}");
            fs::write(f.main.join(name), b"caf\xe9\x80!\n")?;
        }
        let view = read(&f.main, &f.main, Mode::Unstaged).await?;
        assert_eq!(view.diff.matches("-café\u{80}\n+café\u{80}!\n").count(), 2);
        assert!(view.warnings.is_empty(), "{:?}", view.warnings);
        let wire = serde_json::to_value(view)?;
        assert_eq!(
            wire["sourceEncodings"],
            serde_json::json!({"latin":"iso-8859-1", "under":"iso-8859-1"})
        );
        assert!(wire.get("sourceIdentPaths").is_none());
        Ok(())
    }

    #[tokio::test]
    async fn unspecified_attributes_are_sparse_and_bounded_output_interrupts_stdin() -> Result<()> {
        let f = fixture();
        let git = Git::new()?;
        let labels: Vec<_> = (0..29_001)
            .map(|i| format!("{i:06}-{}", "x".repeat(185)))
            .collect();
        let result = git
            .attributes(&f.main, format!("{}\0", labels[0]).as_bytes(), None)
            .await?;
        assert!(result.is_empty());
        let settings = conversions::Settings::read(
            &git,
            &IgnoreConfig::default(),
            &f.main,
            &labels.iter().map(String::as_str).collect::<Vec<_>>(),
        )
        .await?;
        assert!(!settings.changes_bytes(&labels[29_000]));

        let input = vec![0; FILE_BYTES];
        let mut cat = Command::new("cat");
        cat.env_clear().env("PATH", "/usr/bin:/bin");
        let error = tokio::time::timeout(Duration::from_secs(2), git.transform(cat, &input, 8))
            .await?
            .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("Output exceeds the review limit")
        );
        Ok(())
    }

    #[tokio::test]
    async fn clean_converted_files_leave_room_for_later_edits() -> Result<()> {
        let f = fixture();
        fs::write(f.main.join(".gitattributes"), "*.txt text eol=crlf\n")?;
        let mut contents = vec![b'x'; FILE_BYTES - 2];
        contents.extend_from_slice(b"\r\n");
        for i in 0..34 {
            fs::write(f.main.join(format!("clean-{i:02}.txt")), &contents)?;
        }
        fs::write(f.main.join("z-last.txt"), "old\r\n")?;
        git(&f.main, &["add", "."]);
        git(&f.main, &["commit", "-qm", "Record CRLF files"]);
        fs::write(f.main.join("z-last.txt"), "edited\r\n")?;
        fs::File::open(f.main.join(".git/index"))?
            .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1))?;
        assert_eq!(git(&f.main, &["diff", "HEAD", "--name-only"]), "z-last.txt");
        let view = read(&f.main, &f.main, Mode::Working).await?;
        assert!(view.warnings.is_empty(), "{:?}", view.warnings);
        assert_eq!(view.source_files, ["z-last.txt"]);
        assert!(
            serde_json::to_value(&view)?
                .get("sourceEncodings")
                .is_none()
        );
        assert!(view.diff.contains("-old\n+edited\n"));
        Ok(())
    }

    #[tokio::test]
    async fn worktree_encodings_global_autocrlf_and_large_plain_edits_match_git() -> Result<()> {
        let f = fixture();
        let global = f._dir.path().join("user.gitconfig");
        fs::write(&global, "[core]\n autocrlf = true\n")?;
        let config = || IgnoreConfig {
            global: Some(global.clone()),
            ..Default::default()
        };
        let attrs =
            "*.latin working-tree-encoding=ISO-8859-1\nplain -working-tree-encoding\nlarge -text\n";
        fs::write(f.main.join(".gitattributes"), attrs)?;
        fs::write(f.main.join("guard.latin"), b"cost \x80\ncaf\xe9\n")?;
        fs::write(f.main.join("plain"), "original\n")?;
        fs::write(f.main.join("global"), "first\nsecond\n")?;
        let mut large = vec![b'x'; FILE_BYTES + 9];
        fs::write(f.main.join("large"), &large)?;
        git(&f.main, &["add", "."]);
        git(&f.main, &["commit", "-qm", "Record conversion inputs"]);
        let stored = git(&f.main, &["show", "HEAD:guard.latin"]);
        assert_eq!(stored, "cost \u{80}\ncafé");
        fs::write(f.main.join("global"), "first\r\nsecond\r\n")?;
        let index = fs::File::open(f.main.join(".git/index"))?;
        index.set_modified(std::time::SystemTime::UNIX_EPOCH + Duration::from_secs(1))?;
        let clean = read_with_config(&f.main, &f.main, Mode::Working, config()).await?;
        assert!(clean.diff.is_empty(), "{}", clean.diff);
        assert!(clean.warnings.is_empty(), "{:?}", clean.warnings);

        fs::write(f.main.join("guard.latin"), format!("{stored}\n"))?;
        fs::write(f.main.join("plain"), "revised\n")?;
        fs::write(f.main.join("global"), "first\r\nchanged\r\n")?;
        large[FILE_BYTES] = b'y';
        fs::write(f.main.join("large"), large)?;
        let native = git(
            &f.main,
            &[
                "-c",
                "core.autocrlf=true",
                "diff",
                "HEAD",
                "--",
                "guard.latin",
            ],
        );
        assert!(native.contains("+cafÃ©"));
        let changed = read_with_config(&f.main, &f.main, Mode::Working, config()).await?;
        assert!(changed.diff.contains("+cafÃ©"), "{}", changed.diff);
        assert!(changed.diff.contains("-original\n+revised\n"));
        assert!(changed.diff.contains("-second\n+changed\n"));
        assert!(
            changed
                .source_files
                .iter()
                .any(|name| name == "guard.latin")
        );
        assert_eq!(
            serde_json::to_value(&changed)?["sourceEncodings"],
            serde_json::json!({"guard.latin": "iso-8859-1"})
        );
        assert!(changed.source_files.iter().any(|name| name == "plain"));
        assert!(
            changed
                .diff
                .contains("diff --git a/large b/large\nFile content omitted")
        );
        Ok(())
    }

    #[tokio::test]
    async fn working_diffs_compare_git_converted_bytes_and_preserve_literal_line_endings()
    -> Result<()> {
        let f = fixture();
        git(&f.main, &["config", "core.autocrlf", "true"]);
        fs::write(
            f.main.join(".gitattributes"),
            "*.txt text eol=crlf\n*.raw -text\n*.id ident\n*.utf text working-tree-encoding=UTF-16\n",
        )?;
        let utf16 = |s: &str| {
            [0xfeff]
                .into_iter()
                .chain(s.encode_utf16())
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>()
        };
        for name in ["explicit.txt", "default"] {
            fs::write(f.main.join(name), "first\nsecond\n")?;
        }
        let literal = "first\r\nsecond\r\n";
        fs::write(f.main.join("auto.txt"), literal)?;
        fs::write(f.main.join("auto.raw"), literal)?;
        fs::write(f.main.join("keep.raw"), "first\r\nsecond\r\n")?;
        fs::write(f.main.join("sample.id"), "$Id$\nsecond\n")?;
        fs::write(f.main.join("wide.utf"), utf16("first\nsecond\n"))?;
        git(&f.main, &["add", "."]);
        let stored = git(&f.main, &["rev-parse", ":auto.raw"]);
        git(
            &f.main,
            &[
                "update-index",
                "--cacheinfo",
                &format!("100644,{stored},auto.txt"),
            ],
        );
        let mut attributes = fs::read_to_string(f.main.join(".gitattributes"))?;
        attributes.push_str("auto.txt text=auto\n");
        fs::write(f.main.join(".gitattributes"), attributes)?;
        git(&f.main, &["add", ".gitattributes"]);
        git(&f.main, &["commit", "-qm", "Record converted files"]);
        let checkout = f._dir.path().join("converted");
        git(
            &f.main,
            &[
                "worktree",
                "add",
                "-q",
                "--detach",
                checkout.to_str().unwrap(),
            ],
        );
        let index =
            fs::File::open(checkout.join(git(&checkout, &["rev-parse", "--git-path", "index"])))?;
        index.set_modified(std::time::SystemTime::UNIX_EPOCH + Duration::from_secs(1))?;
        assert_eq!(
            fs::read(checkout.join("explicit.txt"))?,
            b"first\r\nsecond\r\n"
        );
        assert_eq!(fs::read(checkout.join("default"))?, b"first\r\nsecond\r\n");
        assert_eq!(fs::read(checkout.join("auto.txt"))?, literal.as_bytes());
        assert!(fs::read(checkout.join("wide.utf"))?.contains(&0));
        let ident = fs::read_to_string(checkout.join("sample.id"))?;
        assert!(ident.starts_with("$Id: "));
        for mode in [Mode::Working, Mode::Unstaged] {
            let view = read(&f.main, &checkout, mode).await?;
            assert!(view.diff.is_empty(), "{}", view.diff);
            assert!(view.warnings.is_empty(), "{:?}", view.warnings);
        }
        for name in ["explicit.txt", "default"] {
            fs::write(checkout.join(name), "first\r\nchanged\r\n")?;
        }
        fs::write(checkout.join("keep.raw"), "first\nsecond\n")?;
        fs::write(
            checkout.join("sample.id"),
            ident.replace("second", "changed"),
        )?;
        fs::write(checkout.join("wide.utf"), utf16("first\r\nchanged\r\n"))?;
        fs::write(checkout.join("auto.txt"), "first\nsecond\n")?;
        fs::write(checkout.join("auto.raw"), "first\nsecond\n")?;
        for mode in [Mode::Working, Mode::Unstaged] {
            let view = read(&f.main, &checkout, mode).await?;
            assert!(view.warnings.is_empty(), "{:?}", view.warnings);
            assert_eq!(view.diff.matches("diff --git ").count(), 7);
            assert!(view.source_files.iter().any(|name| name == "wide.utf"));
            assert_eq!(
                view.source_encodings.get("wide.utf"),
                Some(&Encoding::Utf16)
            );
            assert!(view.source_files.iter().any(|name| name == "explicit.txt"));
            assert_eq!(view.diff.matches("-second\n+changed\n").count(), 4);
            assert!(view.diff.contains("-first\r\n-second\r\n+first\n+second\n"));
            assert!(view.diff.contains(" $Id$\n"));
            assert_eq!(
                view.diff
                    .matches("-first\r\n-second\r\n+first\n+second\n")
                    .count(),
                3
            );
        }
        let attrs = fs::read_to_string(checkout.join(".gitattributes"))?;
        fs::write(
            checkout.join(".gitattributes"),
            attrs + "wide.utf working-tree-encoding=unsupported-fixture\n",
        )?;
        let view = read(&f.main, &checkout, Mode::Working).await?;
        assert!(!view.diff.contains("diff --git a/wide.utf"));
        assert!(
            view.warnings
                .iter()
                .any(|w| w == "Skipped wide.utf after its Git working-tree conversion failed.")
        );
        assert!(view.diff.contains("-second\n+changed\n"));
        Ok(())
    }

    #[tokio::test]
    async fn an_index_timestamp_collision_verifies_working_bytes() -> Result<()> {
        use std::os::unix::fs::MetadataExt;

        let f = fixture();
        let file = f.linked.join("report.txt");
        fs::write(&file, "prepared\nshared\n")?;
        git(&f.linked, &["add", "report.txt"]);
        let staged = git(&f.linked, &["rev-parse", ":report.txt"]);
        let git_reader = Git::new()?;
        let conversions = conversions::Settings::read(
            &git_reader,
            &IgnoreConfig::default(),
            &f.linked,
            &["report.txt"],
        )
        .await?;
        let rows = git(&f.linked, &["ls-files", "-v", "--stage", "--debug", "-z"]) + "\n";
        let old = index_map(rows.as_bytes(), Some(u32::MAX))?;
        let root = live::Root::open(&f.linked)?;
        let base = Entry {
            mode: 0o100644,
            oid: git(&f.linked, &["rev-parse", "HEAD:report.txt"]),
        };
        let mut remaining = 0;
        let unchanged = root
            .version(
                "report.txt",
                old.get("report.txt"),
                Some(&base),
                &conversions,
                &mut remaining,
                git_reader.until,
            )?
            .context("missing staged file")?;
        assert!(matches!(unchanged.content, Content::Blob(oid) if oid == staged));

        fs::write(&file, "original\nshared\n")?;
        let working = git(&f.linked, &["hash-object", "report.txt"]);
        assert_eq!(working, base.oid);
        assert_ne!(working, staged);
        assert!(git(&f.linked, &["diff", "HEAD", "--", "report.txt"]).is_empty());
        assert!(
            git(&f.linked, &["diff", "--cached", "--", "report.txt"])
                .contains("-original\n+prepared")
        );
        assert!(git(&f.linked, &["diff", "--", "report.txt"]).contains("-prepared\n+original"));

        let stat = fs::metadata(&file)?;
        let timestamp = stat.mtime().try_into()?;
        let index_file = f
            .linked
            .join(git(&f.linked, &["rev-parse", "--git-path", "index"]));
        let end_of_second =
            std::time::SystemTime::UNIX_EPOCH + Duration::new(u64::from(timestamp), 999_999_999);
        fs::File::open(index_file)?.set_modified(end_of_second)?;
        assert_eq!(index_mtime(&git_reader, &f.linked).await, Some(timestamp));

        // Supply matching cached stat data independent of filesystem clock resolution.
        let listing = format!(
            "H 100644 {staged} 0\treport.txt\0  ctime: {}:{}\n  mtime: {}:{}\n  dev: {}\tino: {}\n  uid: 0\tgid: 0\n  size: {}\tflags: 0\n",
            stat.ctime(),
            stat.ctime_nsec(),
            stat.mtime(),
            stat.mtime_nsec(),
            stat.dev() as u32,
            stat.ino() as u32,
            stat.len(),
        );
        let preserved_mtime = listing.replace(
            &format!("  mtime: {}:{}\n", stat.mtime(), stat.mtime_nsec()),
            "  mtime: 1:0\n",
        );
        let changed = stat.ctime().try_into()?;
        assert!(
            index_map(preserved_mtime.as_bytes(), Some(changed))?["report.txt"]
                .stamp
                .is_none()
        );
        remaining = stat.len();
        let index = index_map(listing.as_bytes(), Some(timestamp))?;
        let version = root
            .version(
                "report.txt",
                index.get("report.txt"),
                Some(&base),
                &conversions,
                &mut remaining,
                git_reader.until,
            )?
            .context("missing file")?;
        assert!(matches!(version.content, Content::Blob(oid) if oid == working));
        assert_eq!(remaining, 0);
        Ok(())
    }

    #[tokio::test]
    async fn edited_moves_compare_the_correct_content_in_all_four_snapshots() -> Result<()> {
        let f = fixture();
        let from = "before.txt";
        let into = "after.txt";
        let baseline: String = (0..50)
            .map(|n| format!("Stable comparison line {n:02}\n"))
            .collect();
        let staged = baseline.replace("line 25", "edit 25");
        let working = baseline.replace("line 25", "disk 25");
        fs::write(f.main.join(from), &baseline)?;
        git(&f.main, &["add", from]);
        git(&f.main, &["commit", "-qm", "Record move source"]);
        git(&f.linked, &["merge", "--ff-only", "main"]);
        fs::rename(f.linked.join(from), f.linked.join(into))?;
        fs::write(f.linked.join(into), &staged)?;
        let unstaged = read(&f.main, &f.linked, Mode::Unstaged).await?;
        assert!(
            read(&f.main, &f.linked, Mode::Staged)
                .await?
                .diff
                .is_empty()
        );
        git(&f.linked, &["add", "-A"]);
        let status = git(
            &f.linked,
            &["diff", "--cached", "--find-renames", "--name-status"],
        );
        let score: u8 = status
            .split_whitespace()
            .next()
            .unwrap()
            .trim_start_matches('R')
            .parse()?;
        assert!((50..100).contains(&score));
        let header = format!("similarity index {score}%\nrename from {from}\nrename to {into}\n");
        let assert_move = |r: &Review, line: &str| {
            assert_eq!(r.diff.matches("diff --git ").count(), 1);
            assert!(r.diff.contains(&header), "{}", r.diff);
            assert!(r.diff.contains("--- a/before.txt\n+++ b/after.txt\n"));
            assert!(r.diff.contains("-Stable comparison line 25\n"));
            assert!(r.diff.contains(line));
            assert!(!r.diff.contains("new file mode") && !r.diff.contains("deleted file mode"));
            assert!(r.warnings.is_empty(), "{:?}", r.warnings);
        };
        assert_move(&unstaged, "+Stable comparison edit 25\n");
        assert_eq!(unstaged.source_files, [into]);
        fs::write(f.linked.join(into), &working)?;
        let index = f
            .linked
            .join(git(&f.linked, &["rev-parse", "--git-path", "index"]));
        let index_before = fs::read(&index)?;
        let cached = read(&f.main, &f.linked, Mode::Staged).await?;
        assert_move(&cached, "+Stable comparison edit 25\n");
        assert!(cached.source_files.is_empty());
        let disk = read(&f.main, &f.linked, Mode::Working).await?;
        assert_move(&disk, "+Stable comparison disk 25\n");
        assert_eq!(disk.source_files, [into]);
        let delta = read(&f.main, &f.linked, Mode::Unstaged).await?;
        assert!(
            delta
                .diff
                .contains("-Stable comparison edit 25\n+Stable comparison disk 25\n")
        );
        assert!(!delta.diff.contains("rename from"));
        assert_eq!(fs::read(&index)?, index_before);
        git(&f.linked, &["commit", "-qm", "Move on branch"]);
        let branch = read(&f.main, &f.linked, Mode::Branch).await?;
        assert_move(&branch, "+Stable comparison disk 25\n");
        assert_eq!(branch.source_files, [into]);
        Ok(())
    }

    #[tokio::test]
    async fn identical_rename_sources_use_git_order_across_index_and_working_bytes() -> Result<()> {
        let f = fixture();
        fs::create_dir(f.linked.join("old"))?;
        for name in ["old/aaa.txt", "old/bbb.txt"] {
            fs::write(f.linked.join(name), "same content\n")?;
        }
        git(&f.linked, &["add", "old"]);
        git(
            &f.linked,
            &["commit", "-qm", "Record identical source files"],
        );
        fs::create_dir(f.linked.join("new"))?;
        git(&f.linked, &["mv", "old/aaa.txt", "new/aaa.txt"]);
        git(&f.linked, &["mv", "old/bbb.txt", "new/zz.txt"]);
        let git_status = git(&f.linked, &["diff", "--cached", "-M", "--name-status"]);
        assert_eq!(
            git_status,
            "R100\told/aaa.txt\tnew/aaa.txt\nR100\told/bbb.txt\tnew/zz.txt"
        );

        let now = std::time::SystemTime::now();
        fs::File::open(f.linked.join("new/zz.txt"))?.set_modified(now - Duration::from_secs(30))?;
        git(&f.linked, &["add", "--refresh", "--", "new/zz.txt"]);
        let index = f
            .linked
            .join(git(&f.linked, &["rev-parse", "--git-path", "index"]));
        fs::File::open(index)?.set_modified(now + Duration::from_secs(1))?;
        fs::File::open(f.linked.join("new/aaa.txt"))?
            .set_modified(now - Duration::from_secs(31))?;
        let reader = Git::new()?;
        let listing = git(&f.linked, &["ls-files", "-v", "--stage", "--debug", "-z"]) + "\n";
        let entries = index_map(listing.as_bytes(), index_mtime(&reader, &f.linked).await)?;
        let root = live::Root::open(&f.linked)?;
        let settings =
            conversions::Settings::read(&reader, &IgnoreConfig::default(), &f.linked, &[]).await?;
        let mut remaining = MAX_HASHED_BYTES;
        for (name, from_index) in [("new/aaa.txt", false), ("new/zz.txt", true)] {
            let version = root
                .version(
                    name,
                    entries.get(name),
                    None,
                    &settings,
                    &mut remaining,
                    reader.until,
                )?
                .unwrap();
            assert_eq!(
                matches!(version.content, Content::Blob(_)),
                from_index,
                "{name}"
            );
        }
        for mode in [Mode::Staged, Mode::Working] {
            let review = read(&f.main, &f.linked, mode).await?;
            assert_eq!(review.diff.matches("rename from ").count(), 2);
            assert!(
                review
                    .diff
                    .contains("rename from old/aaa.txt\nrename to new/aaa.txt\n")
            );
            assert!(
                review
                    .diff
                    .contains("rename from old/bbb.txt\nrename to new/zz.txt\n")
            );
            assert!(review.warnings.is_empty());
        }
        Ok(())
    }

    #[tokio::test]
    async fn rename_uses_destination_conversions_and_quotes_both_paths() -> Result<()> {
        let f = fixture();
        let from = "old \"name\"";
        let into = "new\té.txt";
        let lines: String = (0..40).map(|i| format!("Café {i:02}\n")).collect();
        fs::write(f.linked.join(from), &lines)?;
        fs::write(
            f.linked.join(".gitattributes"),
            "new* working-tree-encoding=UTF-16LE ident text eol=crlf\n",
        )?;
        git(&f.linked, &["add", from, ".gitattributes"]);
        git(&f.linked, &["commit", "-qm", "Record conversion source"]);
        fs::remove_file(f.linked.join(from))?;
        let text = lines
            .replace("Café 01", "$Id: expanded $")
            .replace('\n', "\r\n");
        fs::write(
            f.linked.join(into),
            text.encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>(),
        )?;
        let review = read(&f.main, &f.linked, Mode::Working).await?;
        assert_eq!(
            review.diff.matches("diff --git ").count(),
            1,
            "{}",
            review.diff
        );
        assert!(review.diff.contains(&format!(
            "rename from {}\nrename to {}\n",
            quoted(from),
            quoted(into)
        )));
        assert!(review.diff.contains("-Café 01\n+$Id$\n"));
        assert_eq!(review.source_files, [into]);
        assert_eq!(review.source_ident_paths, [into]);
        assert_eq!(review.source_encodings[into], Encoding::Utf16Le);
        assert!(review.warnings.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn edited_moves_do_not_read_through_unavailable_working_conversions() -> Result<()> {
        let f = fixture();
        let common = "a stable line\n".repeat(50);
        fs::write(f.linked.join("old"), &common)?;
        fs::write(
            f.linked.join(".gitattributes"),
            "dest* filter=custom\nbroken* working-tree-encoding=UTF-16LE\n",
        )?;
        git(&f.linked, &["add", "old", ".gitattributes"]);
        git(
            &f.linked,
            &["commit", "-qm", "Record source and attributes"],
        );
        fs::rename(f.linked.join("old"), f.linked.join("dest"))?;
        fs::write(f.linked.join("broken"), [0xfe])?;
        let review = read(&f.main, &f.linked, Mode::Working).await?;
        assert!(!review.diff.contains("rename from old"));
        assert!(review.diff.contains("deleted file mode") && review.diff.contains("new file mode"));
        assert!(review.source_files.contains(&"dest".to_owned()));
        assert!(!review.source_files.contains(&"broken".to_owned()));
        assert!(
            review
                .warnings
                .iter()
                .any(|s| s.contains("raw working bytes for dest"))
        );
        assert!(review.warnings.iter().any(|s| s.contains("Skipped broken")));
        Ok(())
    }

    #[tokio::test]
    async fn exact_moves_keep_file_types_preview_limits_and_omission_warnings() -> Result<()> {
        let f = fixture();
        for (name, bytes) in [
            ("a-large", vec![b'x'; FILE_BYTES + 1]),
            ("a-binary", b"before\0end\n".to_vec()),
            ("a-copy", b"unchanged original\n".to_vec()),
        ] {
            fs::write(f.linked.join(name), bytes)?;
        }
        symlink("a-copy", f.linked.join("a-link"))?;
        symlink("old-target", f.linked.join("a-retargeted"))?;
        git(&f.linked, &["add", "-A"]);
        git(
            &f.linked,
            &["commit", "-qm", "Record different object types"],
        );
        for suffix in ["large", "binary", "link"] {
            fs::rename(
                f.linked.join(format!("a-{suffix}")),
                f.linked.join(format!("z-{suffix}")),
            )?;
        }
        fs::write(f.linked.join("z-copy"), b"unchanged original\n")?;
        fs::remove_file(f.linked.join("a-retargeted"))?;
        symlink("different-target", f.linked.join("z-retargeted"))?;
        let loose = read(&f.main, &f.linked, Mode::Unstaged).await?;
        assert!(
            loose
                .diff
                .contains("rename from a-link\nrename to z-link\n")
        );
        assert!(
            loose
                .diff
                .contains("rename from a-binary\nrename to z-binary\n")
        );
        assert!(!loose.diff.contains("rename from a-copy"));
        assert!(!loose.diff.contains("rename from a-retargeted"));
        assert!(!loose.diff.contains("rename to z-retargeted"));
        assert!(loose.diff.contains("deleted file mode 120000"));
        assert!(loose.diff.contains("new file mode 120000"));
        assert!(!loose.diff.contains("rename to z-large"));
        assert!(loose.warnings.iter().any(|s| s.contains("z-large")));
        assert!(
            loose
                .warnings
                .iter()
                .any(|s| s.contains("z-binary: binary content omitted"))
        );
        assert_eq!(loose.source_files, ["z-copy"]);
        git(&f.linked, &["add", "-A"]);
        let staged = read(&f.main, &f.linked, Mode::Staged).await?;
        assert!(staged.diff.contains(
            "rename from a-large\nrename to z-large\nFile content omitted: large file omitted."
        ));
        assert!(staged.warnings.iter().any(|s| s.contains("z-large")));
        assert!(staged.source_files.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn ordinary_updates_stop_at_the_existing_patch_byte_limit() -> Result<()> {
        let f = fixture();
        let old = format!("{}\n", "a".repeat(FILE_BYTES - 1));
        let new = format!("{}\n", "b".repeat(FILE_BYTES - 1));
        for name in ["large-a", "large-b", "large-c"] {
            fs::write(f.linked.join(name), &old)?;
        }
        git(&f.linked, &["add", "."]);
        git(&f.linked, &["commit", "-qm", "Record large text sources"]);
        for name in ["large-a", "large-b", "large-c"] {
            fs::write(f.linked.join(name), &new)?;
        }
        let review = read(&f.main, &f.linked, Mode::Working).await?;
        assert_eq!(review.diff.matches("diff --git ").count(), 1);
        assert!(review.diff.len() <= PATCH_BYTES);
        assert!(
            review
                .warnings
                .iter()
                .any(|s| s.contains("Review truncated after 1 files")
                    && s.contains("4 MiB of patch text"))
        );
        Ok(())
    }

    #[tokio::test]
    async fn move_pairs_respect_the_file_limit_and_leave_unrelated_paths_separate() -> Result<()> {
        let f = fixture();
        for i in 0..MAX_CHANGES {
            fs::write(
                f.linked.join(format!("old-{i:03}")),
                format!("record number {i:03}\n"),
            )?;
        }
        git(&f.linked, &["add", "."]);
        git(&f.linked, &["commit", "-qm", "Record rename sources"]);
        for i in 0..MAX_CHANGES {
            fs::rename(
                f.linked.join(format!("old-{i:03}")),
                f.linked.join(format!("new-{i:03}")),
            )?;
        }
        let moves = read(&f.main, &f.linked, Mode::Unstaged).await?;
        assert_eq!(
            moves.diff.matches("similarity index 100%\n").count(),
            MAX_CHANGES
        );
        assert_eq!(moves.source_files.len(), MAX_CHANGES);
        assert!(moves.warnings.is_empty(), "{:?}", moves.warnings);
        fs::write(f.linked.join("new-000"), "completely different data\n")?;
        let limited = read(&f.main, &f.linked, Mode::Working).await?;
        assert_eq!(limited.diff.matches("diff --git ").count(), MAX_CHANGES);
        assert!(limited.diff.contains("new file mode"));
        assert!(!limited.diff.contains("rename to new-000"));
        assert!(
            limited
                .warnings
                .iter()
                .any(|s| s.contains("Review truncated after 200 files"))
        );
        Ok(())
    }

    #[tokio::test]
    async fn staged_reversal_and_unstaged_additions_use_separate_snapshots() -> Result<()> {
        let f = fixture();
        let cwd = f.main.join("subdirectory");
        fs::create_dir(&cwd)?;
        fs::write(f.linked.join("report.txt"), "prepared\nshared\n")?;
        git(&f.linked, &["add", "report.txt"]);
        fs::write(f.linked.join("report.txt"), "original\nshared\n")?;
        assert!(read(&cwd, &f.linked, Mode::Working).await?.diff.is_empty());
        fs::write(f.linked.join("future notes.txt"), "intent only\n")?;
        git(&f.linked, &["add", "-N", "future notes.txt"]);
        fs::write(f.linked.join("local.txt"), "untracked\n")?;
        fs::write(f.linked.join("private.ignored"), "ignored\n")?;
        let path = f
            .linked
            .join(git(&f.linked, &["rev-parse", "--git-path", "index"]));
        let original_index = fs::read(&path)?;
        let staged = read(&cwd, &f.linked, Mode::Staged).await?;
        assert_eq!(staged.mode, Mode::Staged);
        assert_eq!(staged.base_oid.as_ref(), staged.head_oid.as_ref());
        assert!(staged.diff.contains("-original\n+prepared\n"));
        assert_eq!(staged.diff.matches("diff --git ").count(), 1);
        assert!(staged.source_files.is_empty() && staged.warnings.is_empty());
        let unstaged = read(&cwd, &f.linked, Mode::Unstaged).await?;
        assert_eq!(unstaged.mode, Mode::Unstaged);
        assert!(unstaged.base_oid.is_none());
        assert!(unstaged.diff.contains("-prepared\n+original\n"));
        assert!(
            unstaged
                .diff
                .contains("--- /dev/null\n+++ \"b/future notes.txt\"")
        );
        assert!(unstaged.diff.contains("+untracked\n"));
        assert_eq!(
            unstaged.source_files,
            ["future notes.txt", "local.txt", "report.txt"]
        );
        assert!(unstaged.warnings.is_empty());
        assert_eq!(fs::read(path)?, original_index);
        Ok(())
    }

    #[tokio::test]
    async fn split_comparisons_distinguish_real_empty_files_on_an_unborn_branch() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        init(root);
        fs::write(root.join("empty.txt"), "")?;
        fs::write(root.join("reserved.txt"), "later")?;
        git(root, &["add", "empty.txt"]);
        git(root, &["add", "-N", "reserved.txt"]);
        let staged = read(root, root, Mode::Staged).await?;
        assert!(staged.head_oid.is_none());
        assert!(
            staged
                .diff
                .contains("a/empty.txt b/empty.txt\nnew file mode")
        );
        assert!(!staged.diff.contains("reserved"));
        let unstaged = read(root, root, Mode::Unstaged).await?;
        assert!(
            unstaged
                .diff
                .contains("a/reserved.txt b/reserved.txt\nnew file mode")
        );
        assert!(!unstaged.diff.contains("empty.txt"));
        Ok(())
    }

    #[tokio::test]
    async fn split_comparisons_keep_complete_files_when_an_index_blob_is_missing() -> Result<()> {
        let f = fixture();
        fs::write(f.linked.join("report.txt"), "saved\n")?;
        fs::write(f.linked.join("late.txt"), "unavailable staged blob\n")?;
        git(&f.linked, &["add", "report.txt", "late.txt"]);
        let missing = git(&f.linked, &["rev-parse", ":late.txt"]);
        fs::remove_file(
            f.main
                .join(".git/objects")
                .join(&missing[..2])
                .join(&missing[2..]),
        )?;
        fs::write(f.linked.join("late.txt"), "subsequent change\n")?;
        fs::write(f.linked.join("report.txt"), "working\n")?;
        for (mode, expected) in [(Mode::Staged, "+saved\n"), (Mode::Unstaged, "+working\n")] {
            let review = read(&f.main, &f.linked, mode).await?;
            assert!(review.diff.contains(expected));
            assert!(!review.diff.contains("late.txt"));
            assert!(review.warnings.iter().any(|w| w.contains("late.txt")));
        }
        Ok(())
    }

    #[tokio::test]
    async fn split_comparisons_report_unmerged_paths_without_fabricating_a_deletion() -> Result<()>
    {
        let f = fixture();
        git(&f.linked, &["checkout", "-qb", "other"]);
        fs::write(f.linked.join("report.txt"), "theirs\n")?;
        git(&f.linked, &["commit", "-qam", "Other report"]);
        git(&f.linked, &["checkout", "-q", "feature"]);
        fs::write(f.linked.join("report.txt"), "ours\n")?;
        git(&f.linked, &["commit", "-qam", "Our report"]);
        let merged = std::process::Command::new("git")
            .current_dir(&f.linked)
            .args([
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "merge",
                "--no-edit",
                "other",
            ])
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()?;
        assert_eq!(merged.status.code(), Some(1));
        fs::write(f.linked.join("normal.txt"), "staged\n")?;
        git(&f.linked, &["add", "normal.txt"]);
        fs::write(f.linked.join("normal.txt"), "disk\n")?;
        for (mode, expected) in [(Mode::Staged, "+staged\n"), (Mode::Unstaged, "+disk\n")] {
            let review = read(&f.main, &f.linked, mode).await?;
            assert!(review.diff.contains(expected));
            assert!(!review.diff.contains("report.txt"));
            assert!(
                review
                    .warnings
                    .iter()
                    .any(|w| w.contains("unresolved index conflict"))
            );
        }
        Ok(())
    }
    #[tokio::test]
    async fn rejects_other_repositories_subdirectories_unregistered_roots_and_nested_links()
    -> Result<()> {
        let f = fixture();
        let dir = f._dir.path().join("unrelated");
        init(&dir);
        let nested = f.linked.join("nested");
        init(&nested);
        let alias = f._dir.path().join("alias");
        symlink(&f.linked, &alias)?;
        let missing = f._dir.path().join("missing");
        let file = f.linked.join("report.txt");
        for wrong in [&dir, &nested, &alias, &missing, &file] {
            assert!(
                read(&f.main, wrong, Mode::Branch).await.is_err(),
                "{wrong:?}"
            );
        }
        let outsider = f._dir.path().join("outside");
        fs::write(&outsider, "contents outside the checkout").unwrap();
        symlink(&outsider, f.linked.join("symlink.txt"))?;
        let change = read(&f.main, &f.linked, Mode::Working).await?;
        assert!(change.diff.contains("new file mode 120000"));
        assert!(!change.source_files.iter().any(|name| name == "symlink.txt"));
        assert!(!change.diff.contains("contents outside the checkout"));
        assert!(change.warnings.iter().any(|w| w.contains("nested")));
        let current = read(&f.linked, &f.linked, Mode::Branch).await?;
        assert!(current.base_label.contains("primary checkout"));
        git(&f.linked, &["switch", "--detach", "--quiet"]);
        assert!(
            list(&f.main)
                .await?
                .iter()
                .find(|w| w.path == f.linked)
                .unwrap()
                .branch
                .is_none()
        );
        Ok(())
    }
    #[tokio::test]
    async fn repository_filters_are_not_invoked_and_binary_large_and_empty_files_are_reported()
    -> Result<()> {
        let f = fixture();
        fs::write(
            f.linked.join(".gitattributes"),
            "*.txt filter=sample diff=sample\n",
        )
        .unwrap();
        git(
            &f.linked,
            &["config", "filter.sample.clean", "touch filter-invoked; cat"],
        );
        git(&f.linked, &["config", "filter.sample.required", "true"]);
        git(&f.linked, &["config", "diff.sample.textconv", "false"]);
        git(&f.linked, &["config", "core.fsmonitor", "false"]);
        fs::write(f.linked.join("report.txt"), "literal modified bytes\n").unwrap();
        fs::write(f.linked.join("binary"), b"\x00abc").unwrap();
        fs::write(f.linked.join("empty"), []).unwrap();
        fs::write(f.linked.join("large"), vec![b'x'; FILE_BYTES + 1]).unwrap();
        let view = read(&f.main, &f.linked, Mode::Working).await?;
        assert!(view.diff.contains("+literal modified bytes"));
        assert!(
            view.warnings
                .iter()
                .any(|w| w.contains("Showing raw working bytes for report.txt"))
        );
        assert!(!f.linked.join("filter-invoked").exists());
        assert!(
            view.diff
                .contains("Binary files /dev/null and b/binary differ")
        );
        assert!(view.diff.contains("diff --git a/empty b/empty"));
        assert!(view.warnings.iter().any(|s| s.contains("large")));
        assert!(view.warnings.iter().any(|s| s.contains("binary")));
        Ok(())
    }
    #[tokio::test]
    async fn gitlinks_are_commit_entries_and_a_replaced_directory_never_opens_its_target()
    -> Result<()> {
        let f = fixture();
        fs::create_dir(f.main.join("assets"))?;
        fs::write(f.main.join("assets/example"), "old\n")?;
        git(&f.main, &["add", "assets"]);
        git(
            &f.main,
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("160000,{},module", f.base),
            ],
        );
        git(
            &f.main,
            &["commit", "-qm", "Track an opaque submodule and asset"],
        );
        let updated = git(&f.main, &["rev-parse", "HEAD"]);
        git(
            &f.main,
            &[
                "update-index",
                "--cacheinfo",
                &format!("160000,{updated},module"),
            ],
        );
        fs::create_dir(f.main.join("module"))?;
        let outside = f._dir.path().join("elsewhere");
        fs::create_dir_all(&outside)?;
        fs::write(outside.join("example"), "outside content\n")?;
        fs::remove_dir_all(f.main.join("assets"))?;
        symlink(&outside, f.main.join("assets"))?;
        let view = read(&f.main, &f.main, Mode::Working).await?;
        assert!(
            view.diff
                .contains(&format!("-Subproject commit {}", f.base))
                && view.diff.contains(&format!("+Subproject commit {updated}"))
        );
        assert!(view.diff.contains("deleted file mode 100644"));
        assert!(!view.diff.contains("outside content"));
        Ok(())
    }

    #[tokio::test]
    async fn unborn_checkout_shows_visible_files_against_empty_tree_and_caps_the_response()
    -> Result<()> {
        let d = tempfile::tempdir().unwrap();
        init(d.path());
        fs::write(d.path().join("sample"), "one\n")?;
        let view = read(d.path(), d.path(), Mode::Branch).await?;
        assert!(view.base_oid.is_none() && view.head_oid.is_none());
        assert!(view.base_label.contains("unborn"));
        assert!(view.diff.contains("+one\n"));
        for n in 0..250 {
            fs::write(d.path().join(format!("file-{n}")), "new\n")?;
        }
        let big = read(d.path(), d.path(), Mode::Working).await?;
        assert_eq!(big.diff.matches("diff --git ").count(), MAX_CHANGES);
        assert!(big.warnings.iter().any(|s| s.contains("truncated")));
        Ok(())
    }
    #[tokio::test]
    async fn default_branch_with_equal_head_precedes_obsolete_fallback_branch() -> Result<()> {
        let f = fixture();
        git(&f.main, &["branch", "master"]);
        fs::write(f.main.join("report.txt"), "already on the default branch\n")?;
        git(&f.main, &["commit", "-qam", "Move default branch"]);
        let head = git(&f.main, &["rev-parse", "HEAD"]);
        git(&f.main, &["update-ref", "refs/remotes/origin/main", &head]);
        git(
            &f.main,
            &[
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/main",
            ],
        );
        git(&f.main, &["switch", "-q", "-c", "already-integrated"]);
        let view = read(&f.main, &f.main, Mode::Branch).await?;
        assert_eq!(view.base_oid.as_deref(), Some(head.as_str()));
        assert!(view.diff.is_empty());
        Ok(())
    }
    #[tokio::test]
    async fn identical_oversized_tracked_file_with_new_stat_data_stays_clean() -> Result<()> {
        let f = fixture();
        let data = vec![b'x'; FILE_BYTES + 1024];
        let file = f.main.join("large");
        fs::write(&file, &data)?;
        git(&f.main, &["add", "large"]);
        git(&f.main, &["commit", "-qm", "Add a large binary fixture"]);
        fs::remove_file(&file)?;
        fs::write(&file, &data)?;
        assert!(git(&f.main, &["diff", "--name-only", "HEAD"]).is_empty());
        fs::remove_file(&file)?;
        fs::write(&file, &data)?;
        let view = read(&f.main, &f.main, Mode::Working).await?;
        assert!(
            view.diff.is_empty() && view.warnings.is_empty(),
            "identical bytes became a change"
        );
        Ok(())
    }
    #[tokio::test]
    async fn sparse_file_above_hash_budget_is_omitted_without_claiming_content_changed()
    -> Result<()> {
        let f = fixture();
        let file = f.main.join("sparse");
        std::fs::File::create(&file)?.set_len(MAX_HASHED_FILE + 1)?;
        git(&f.main, &["add", "sparse"]);
        git(&f.main, &["commit", "-qm", "Record a sparse fixture"]);
        std::fs::File::create(&file)?.set_len(MAX_HASHED_FILE + 1)?;
        let result = read(&f.main, &f.main, Mode::Working).await?;
        assert!(result.diff.is_empty());
        assert!(
            result
                .warnings
                .iter()
                .any(|w| w.contains("sparse") && w.contains("byte budget"))
        );
        Ok(())
    }

    #[tokio::test]
    async fn ordinary_metadata_churn_does_not_hide_an_unrelated_real_change() -> Result<()> {
        let f = fixture();
        let dir = f.main.join("pages");
        fs::create_dir(&dir)?;
        for i in 0..512 {
            fs::write(
                dir.join(format!("note-{i:04}")),
                format!("fixture line {i}\n"),
            )?;
        }
        git(&f.main, &["add", "pages"]);
        git(&f.main, &["commit", "-qm", "Add a sample collection"]);
        for i in 0..512 {
            fs::write(
                dir.join(format!("note-{i:04}")),
                format!("fixture line {i}\n"),
            )?;
        }
        fs::write(f.main.join("z-last"), "actual change\n")?;
        let view = read(&f.main, &f.main, Mode::Working).await?;
        assert_eq!(view.diff.matches("diff --git ").count(), 1);
        assert!(view.diff.contains("z-last"));
        assert!(view.warnings.is_empty());
        Ok(())
    }
    #[tokio::test]
    async fn untracked_review_uses_frozen_host_exclusions_at_git_precedence() -> Result<()> {
        let f = fixture();
        let home = f._dir.path().join("owner-home");
        let xdg = f._dir.path().join("config-home");
        fs::create_dir_all(xdg.join("git"))?;
        fs::create_dir_all(&home)?;
        let settings = || IgnoreConfig {
            home: Some(home.clone()),
            xdg: Some(xdg.clone()),
            global: None,
        };
        fs::write(xdg.join("git/ignore"), "*.private\n")?;
        fs::write(f.main.join(".git/info/exclude"), "*.scratch\n")?;
        fs::write(f.main.join(".gitignore"), "*.ignored\n!open.private\n")?;
        for name in [
            "hidden.private",
            "open.private",
            "local.ignored",
            "temp.scratch",
            "visible",
            "hidden.custom",
        ] {
            fs::write(f.main.join(name), "sample\n")?;
        }
        let first = read_with_config(&f.main, &f.main, Mode::Working, settings()).await?;
        for name in ["hidden.private", "local.ignored", "temp.scratch"] {
            assert!(!first.diff.contains(&format!("a/{name} ")));
        }
        for name in ["visible", "open.private", "hidden.custom"] {
            assert!(first.diff.contains(&format!("a/{name} ")));
        }
        fs::write(
            home.join(".gitconfig"),
            "[core]\nexcludesFile = ~/custom ignore\n[diff]\nexternal = unused-command\n",
        )?;
        fs::write(home.join("custom ignore"), "*.custom\n")?;
        let second = read_with_config(&f.main, &f.main, Mode::Working, settings()).await?;
        assert!(!second.diff.contains("a/hidden.custom "));
        assert!(second.diff.contains("a/hidden.private "));
        assert!(second.diff.contains("a/visible "));
        fs::write(home.join(".gitconfig"), "[include]\npath = settings\n")?;
        fs::write(
            home.join("settings"),
            "[core]\nexcludesFile = ~/custom ignore\n",
        )?;
        let included = read_with_config(&f.main, &f.main, Mode::Working, settings()).await?;
        assert!(!included.diff.contains("a/hidden.custom "));
        fs::write(
            home.join(".gitconfig"),
            format!(
                "[includeIf \"gitdir:{}\"]\npath=settings\n[includeIf \"gitdir:/some-other-checkout/\"]\npath=unrelated\n",
                f.main.join(".git").display()
            ),
        )?;
        fs::write(
            home.join("unrelated"),
            "[core]\nexcludesFile = /unused/file\n",
        )?;
        let conditional = read_with_config(&f.main, &f.main, Mode::Working, settings()).await?;
        assert!(!conditional.diff.contains("a/hidden.custom "));
        assert!(conditional.diff.contains("a/visible "));
        fs::write(home.join("settings"), "[user]\nname=Fixture\n")?;
        let simple = read_with_config(&f.main, &f.main, Mode::Working, settings()).await?;
        assert!(!simple.diff.contains("a/hidden.private "));
        assert!(simple.diff.contains("a/visible "));
        git(&f.main, &["config", "core.excludesFile", ".local-rules"]);
        fs::write(f.main.join(".local-rules"), "visible\n")?;
        let local = read_with_config(&f.main, &f.main, Mode::Working, settings()).await?;
        assert!(!local.diff.contains("a/visible "));
        assert!(local.diff.contains("a/hidden.custom "));
        fs::write(f.main.join(".local-rules"), vec![b' '; FILE_BYTES + 1])?;
        fs::write(f.main.join("report.txt"), "tracked revision\n")?;
        let omitted = read_with_config(&f.main, &f.main, Mode::Working, settings()).await?;
        assert!(omitted.diff.contains("+tracked revision"));
        assert!(!omitted.diff.contains("a/visible "));
        assert!(
            omitted
                .warnings
                .iter()
                .any(|s| s.starts_with("Untracked files were omitted"))
        );
        Ok(())
    }
    #[tokio::test]
    async fn unsafe_local_ignore_paths_omit_untracked_files_and_keep_tracked_changes() -> Result<()>
    {
        let f = fixture();
        let settings = || IgnoreConfig {
            home: Some(f._dir.path().join("empty-home")),
            ..Default::default()
        };
        fs::write(f.main.join("report.txt"), "tracked content\n")?;
        fs::write(f.main.join("private-file"), "hidden\n")?;
        let elsewhere = f._dir.path().join("external-rules");
        fs::write(&elsewhere, "private-file\n")?;
        symlink(&elsewhere, f.main.join("local-link"))?;
        std::os::unix::net::UnixListener::bind(f.main.join("special-rules"))?;
        for setting in ["local-link", "special-rules"] {
            git(&f.main, &["config", "core.excludesFile", setting]);
            let result = read_with_config(&f.main, &f.main, Mode::Working, settings()).await?;
            assert!(result.diff.contains("+tracked content"));
            assert!(!result.diff.contains("private-file"));
            assert!(
                result
                    .warnings
                    .iter()
                    .any(|w| w.starts_with("Untracked files were omitted"))
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn a_large_registered_worktree_set_includes_late_entries_and_omits_prunable_paths()
    -> Result<()> {
        let f = fixture();
        let admin = f.main.join(".git/worktrees");
        for n in 0..260 {
            let name = format!("fixture-{n:03}");
            let checkout = f._dir.path().join(format!("new {n:03}"));
            let metadata = admin.join(&name);
            fs::create_dir(&checkout)?;
            fs::create_dir(&metadata)?;
            fs::write(
                checkout.join(".git"),
                format!("gitdir: {}\n", metadata.display()),
            )?;
            fs::write(
                metadata.join("gitdir"),
                format!("{}\n", checkout.join(".git").display()),
            )?;
            fs::write(metadata.join("commondir"), "../..\n")?;
            fs::write(metadata.join("HEAD"), format!("ref: refs/heads/{name}\n"))?;
            fs::write(
                f.main.join(".git/refs/heads").join(name),
                format!("{}\n", f.base),
            )?;
        }
        fs::remove_dir_all(f._dir.path().join("new 100"))?;
        let got = list(&f.main).await?;
        assert_eq!(got.len(), 261);
        assert_eq!(got[0].path, f.main);
        assert!(
            got.iter()
                .any(|w| w.branch.as_deref() == Some("fixture-259"))
        );
        assert!(
            !got.iter()
                .any(|w| w.branch.as_deref() == Some("fixture-100"))
        );
        Ok(())
    }
}
