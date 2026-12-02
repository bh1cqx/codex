//! Discover tmux servers through the same user's primary and named sockets.

use super::Session;
use super::Tmux;
use super::valid_id;
use anyhow::Context;
use anyhow::bail;
use futures::StreamExt;
use futures::stream;
use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::io::ErrorKind;
use std::os::unix::fs::FileTypeExt;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::path::PathBuf;

struct Server {
    socket: PathBuf,
    key: String,
    label: String,
}

fn uid() -> u32 {
    // SAFETY: getuid has no preconditions. tmux uses the real uid in its socket directory name.
    unsafe { libc::getuid() }
}

fn socket_directory() -> PathBuf {
    let tmp = std::env::var_os("TMUX_TMPDIR")
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| OsString::from("/tmp"));
    PathBuf::from(tmp).join(format!("tmux-{}", uid()))
}

fn discover(directory: &Path, inherited: Option<&Path>) -> anyhow::Result<Vec<Server>> {
    let mut paths = Vec::new();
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
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_socket()
            || meta.uid() != uid()
            || !seen.insert((meta.dev(), meta.ino()))
        {
            continue;
        }
        let label = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        let changed = ((meta.ctime() as u128) << 32) | (meta.ctime_nsec() as u128);
        servers.push(Server {
            socket: path,
            key: format!("{:x}.{:x}.{:x}", meta.dev(), meta.ino(), changed),
            label,
        });
    }
    Ok(servers)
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

pub(super) fn resolve(mut primary: Tmux, target: &str) -> anyhow::Result<(Tmux, String)> {
    let Some((key, id)) = target.split_once(':') else {
        anyhow::ensure!(valid_id(target, b'$'), "Invalid tmux session ID.");
        return Ok((primary, target.to_owned()));
    };
    anyhow::ensure!(valid_target(target), "Invalid tmux session ID.");
    primary.socket = Some(
        discover(&socket_directory(), primary.socket.as_deref())?
            .into_iter()
            .find(|server| server.key == key)
            .context("That tmux server is no longer running. Reopen the menu.")?
            .socket,
    );
    Ok((primary, id.to_owned()))
}

pub(super) async fn list(primary: &Tmux) -> anyhow::Result<Vec<Session>> {
    let servers = discover(&socket_directory(), primary.socket.as_deref())?;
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
        let servers = discover(&directory, Some(&first))?;
        assert_eq!(servers.len(), 2);
        let a = format!("{}:$0", servers[0].key);
        let b = format!("{}:$0", servers[1].key);
        assert_ne!(a, b);
        assert!(valid_target(&a) && valid_target(&b));
        assert!(!valid_target("/tmp/elsewhere:$0"));
        let old = servers[0].key.clone();
        fs::remove_file(&first)?;
        let _replacement = UnixListener::bind(&first)?;
        assert!(
            !discover(&directory, Some(&first))?
                .iter()
                .any(|s| s.key == old)
        );
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o755))?;
        assert!(discover(&directory, None).is_err());
        Ok(())
    }
}
