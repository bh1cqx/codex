//! Discover the user's primary, named, and custom-path tmux servers.

use super::Session;
use super::Tmux;
use super::valid_id;
use anyhow::Context;
use anyhow::bail;
use futures::StreamExt;
use futures::stream;
use std::collections::HashMap;
use std::collections::HashSet;
use std::fs;
use std::future::Future;
use std::io::ErrorKind;
use std::os::unix::fs::FileTypeExt;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Mutex;

struct Server {
    socket: PathBuf,
    key: String,
    label: String,
}

#[derive(Default)]
pub(super) struct ListedSockets(Mutex<HashMap<String, PathBuf>>);

impl ListedSockets {
    fn remember(&self, servers: &[Server]) {
        *self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = servers
            .iter()
            .map(|s| (s.key.clone(), s.socket.clone()))
            .collect();
    }

    async fn resolve(
        &self,
        key: &str,
        discover: impl Future<Output = anyhow::Result<Vec<Server>>>,
    ) -> anyhow::Result<PathBuf> {
        let listed = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(key)
            .cloned();
        // Recheck the selected socket after taking the window-open lock, even when it was just listed.
        if let Some(path) = listed
            && socket_key(&path).as_deref() == Some(key)
        {
            return Ok(path);
        }
        discover
            .await?
            .into_iter()
            .find(|s| s.key == key)
            .map(|s| s.socket)
            .context("That tmux server is no longer running. Reopen the menu.")
    }
}

fn socket_key(path: &Path) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_socket() || meta.uid() != uid() {
        return None;
    }
    let changed = ((meta.ctime() as u128) << 32) | (meta.ctime_nsec() as u128);
    Some(format!("{:x}.{:x}.{:x}", meta.dev(), meta.ino(), changed))
}

fn uid() -> u32 {
    // SAFETY: getuid has no preconditions. tmux uses the real uid in its socket directory name.
    unsafe { libc::getuid() }
}

fn discover(
    directory: &Path,
    inherited: Option<&Path>,
    mut paths: Vec<PathBuf>,
) -> anyhow::Result<Vec<Server>> {
    match fs::symlink_metadata(directory) {
        Ok(meta) if meta.is_dir() && meta.uid() == uid() && meta.mode() & 0o077 == 0 => {
            for entry in fs::read_dir(directory)? {
                paths.push(entry?.path());
            }
        }
        Ok(_) if inherited.is_none() => bail!("The tmux socket directory is not private."),
        Ok(_) => (),
        Err(err) if err.kind() == ErrorKind::NotFound => (),
        Err(err) => return Err(err.into()),
    }
    paths.sort();
    if let Some(path) = inherited {
        paths.insert(0, path.to_owned());
    }
    let mut seen = HashSet::new();
    let mut servers = Vec::new();
    for path in paths {
        let Some(key) = socket_key(&path) else {
            continue;
        };
        if !seen.insert(key.clone()) {
            continue;
        }
        let label = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        servers.push(Server {
            socket: path,
            key,
            label,
        });
    }
    Ok(servers)
}

#[cfg(target_os = "linux")]
fn listener_paths(output: &str, tmpdir: Option<&Path>) -> Vec<PathBuf> {
    output
        .lines()
        .filter_map(|line| {
            let (endpoints, process) = line.rsplit_once(" users:(")?;
            if !process.contains("(\"tmux: server\",pid=") {
                return None;
            }
            let mut row = endpoints.trim();
            for _ in 0..4 {
                row = row.split_once(char::is_whitespace)?.1.trim_start();
            }
            for _ in 0..3 {
                row = row.rsplit_once(char::is_whitespace)?.0.trim_end();
            }
            let path = Path::new(row);
            (path.is_absolute() && tmpdir.is_none_or(|dir| path.starts_with(dir)))
                .then(|| path.to_owned())
        })
        .collect()
}

#[cfg(target_os = "linux")]
async fn custom_sockets(tmpdir: Option<&Path>) -> Vec<PathBuf> {
    let Some(ss) = codex_utils_path::linux_system_executable("ss") else {
        return Vec::new();
    };
    // tmux -S can place its socket outside the named-server directory.
    let call = tokio::process::Command::new(ss)
        .arg("-Hxlpn")
        .env("LC_ALL", "C")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .output();
    match tokio::time::timeout(super::COMMAND_TIMEOUT, call).await {
        Ok(Ok(out)) if out.status.success() => {
            listener_paths(&String::from_utf8_lossy(&out.stdout), tmpdir)
        }
        _ => Vec::new(),
    }
}

async fn servers(inherited: Option<&Path>) -> anyhow::Result<Vec<Server>> {
    let tmpdir = std::env::var_os("TMUX_TMPDIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    let directory = tmpdir
        .as_deref()
        .unwrap_or(Path::new("/tmp"))
        .join(format!("tmux-{}", uid()));
    #[cfg(target_os = "linux")]
    let custom = custom_sockets(tmpdir.as_deref()).await;
    #[cfg(not(target_os = "linux"))]
    let custom = Vec::new();
    discover(&directory, inherited, custom)
}

pub(super) fn valid_target(value: &str) -> bool {
    if valid_id(value, b'$') {
        return true;
    }
    let Some((key, id)) = value.split_once(':') else {
        return false;
    };
    let mut parts = key.split('.');
    valid_id(id, b'$')
        && (0..3).all(|_| {
            parts.next().is_some_and(|p| {
                !p.is_empty() && p.len() <= 32 && p.bytes().all(|c| c.is_ascii_hexdigit())
            })
        })
        && parts.next().is_none()
}

pub(super) async fn resolve(
    mut primary: Tmux,
    target: &str,
    listed: &ListedSockets,
) -> anyhow::Result<(Tmux, String)> {
    let Some((key, id)) = target.split_once(':') else {
        anyhow::ensure!(valid_id(target, b'$'), "Invalid tmux session ID.");
        return Ok((primary, target.to_owned()));
    };
    anyhow::ensure!(valid_target(target), "Invalid tmux session ID.");
    primary.socket = Some(
        listed
            .resolve(key, servers(primary.socket.as_deref()))
            .await?,
    );
    Ok((primary, id.to_owned()))
}

pub(super) async fn list(primary: &Tmux, listed: &ListedSockets) -> anyhow::Result<Vec<Session>> {
    let servers = servers(primary.socket.as_deref()).await?;
    listed.remember(&servers);
    let mut listings = stream::iter(servers)
        .map(|server| async move {
            let tmux = Tmux {
                executable: primary.executable.clone(),
                socket: Some(server.socket),
            };
            let mut sessions = tmux.sessions().await?;
            for session in &mut sessions {
                session.id = format!("{}:{}", server.key, session.id);
                session.server_name = Some(server.label.clone());
            }
            anyhow::Ok(sessions)
        })
        .buffer_unordered(4);
    let mut sessions = Vec::new();
    while let Some(result) = listings.next().await {
        sessions.extend(result?);
    }
    sessions
        .sort_by(|a, b| (&a.name, &a.server_name, &a.id).cmp(&(&b.name, &b.server_name, &b.id)));
    Ok(sessions)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::fs::symlink;
    use std::os::unix::net::UnixListener;

    #[tokio::test]
    async fn listed_custom_socket_is_rechecked_without_discovering_listeners() -> anyhow::Result<()>
    {
        let temp = tempfile::tempdir()?;
        let option = temp.path().join("arbitrary custom tmux socket");
        let _listener = UnixListener::bind(&option)?;
        let directory = temp.path().join("named-servers");
        let first = discover(&directory, None, vec![option.clone()])?;
        let key = first[0].key.clone();
        let listed = ListedSockets::default();
        listed.remember(&first);
        assert_eq!(
            listed
                .resolve(&key, async { panic!("unexpected full discovery") })
                .await?,
            option
        );

        fs::remove_file(&option)?;
        let _replacement = UnixListener::bind(&option)?;
        let fresh = discover(&directory, None, vec![option.clone()])?;
        let new_key = fresh[0].key.clone();
        assert_ne!(key, new_key);
        assert!(listed.resolve(&key, async { Ok(fresh) }).await.is_err());
        let fresh = discover(&directory, None, vec![option.clone()])?;
        assert_eq!(listed.resolve(&new_key, async { Ok(fresh) }).await?, option);
        Ok(())
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn reads_custom_tmux_listener_paths_with_spaces() {
        let output = concat!(
            "u_str LISTEN 0 128    /some/project/a b.sock 112 * 0 users:((\"tmux: server\",pid=12,fd=6))\n",
            "u_str LISTEN 0 128    /another/tmux.sock 123 * 0 users:((\"tmux: server\",pid=13,fd=7))\n",
            "u_str LISTEN 0 128    /some/project/other 124 * 0 users:((\"terminal\",pid=14,fd=8))\n",
        );
        let inside = PathBuf::from("/some/project/a b.sock");
        assert_eq!(
            listener_paths(output, Some(Path::new("/some/project"))),
            [inside.clone()]
        );
        assert_eq!(
            listener_paths(output, None),
            [inside, PathBuf::from("/another/tmux.sock")]
        );
    }

    #[test]
    fn limits_discovery_to_owned_sockets_and_keeps_equal_session_ids_distinct() -> anyhow::Result<()>
    {
        let temp = tempfile::tempdir()?;
        let directory = temp.path().join("tmux-test");
        fs::create_dir(&directory)?;
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700))?;
        let first = directory.join("default");
        let second = directory.join("work");
        let _first = UnixListener::bind(&first)?;
        let _second = UnixListener::bind(&second)?;
        symlink(&second, directory.join("symlink"))?;
        fs::write(directory.join("ordinary"), "")?;
        let outside = temp.path().join("a custom socket");
        let _outside = UnixListener::bind(&outside)?;
        let servers = discover(&directory, Some(&first), vec![outside])?;
        assert_eq!(servers.len(), 3);
        let a = format!("{}:$0", servers[0].key);
        let b = format!("{}:$0", servers[1].key);
        assert_ne!(a, b);
        assert!(valid_target(&a) && valid_target(&b));
        assert!(!valid_target("/tmp/elsewhere:$0"));
        let old = servers[0].key.clone();
        fs::remove_file(&first)?;
        let _replacement = UnixListener::bind(&first)?;
        assert!(
            !discover(&directory, Some(&first), Vec::new())?
                .iter()
                .any(|s| s.key == old)
        );
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o755))?;
        assert!(discover(&directory, None, Vec::new()).is_err());
        Ok(())
    }
}
