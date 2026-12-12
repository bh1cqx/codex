use super::*;
use codex_utils_absolute_path::AbsolutePathBuf;
use pretty_assertions::assert_eq;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::fs::symlink;
use std::os::unix::net::UnixListener;

#[test]
fn daemon_paths_match_through_symlinks() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("daemon");
    let alias = dir.path().join("alias");
    let other = dir.path().join("other");
    let _server = UnixListener::bind(&socket).unwrap();
    let _other = UnixListener::bind(&other).unwrap();
    symlink(&socket, &alias).unwrap();
    assert_eq!(
        daemon_fingerprint(&socket).unwrap(),
        daemon_fingerprint(&alias).unwrap()
    );
    assert_ne!(
        daemon_fingerprint(&socket).unwrap(),
        daemon_fingerprint(&other).unwrap()
    );
}

#[tokio::test]
async fn updates_only_on_thread_changes_and_clears_only_its_record() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("daemon");
    let _server = UnixListener::bind(&socket).unwrap();
    let log = dir.path().join("commands");
    let tmux = dir.path().join("tmux");
    std::fs::write(
        &tmux,
        "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"${0%/*}/commands\"\n",
    )
    .unwrap();
    std::fs::set_permissions(&tmux, std::fs::Permissions::from_mode(0o700)).unwrap();
    let instance = process_instance_id(std::process::id()).await.unwrap();
    let mut publisher = PaneThread {
        executable: tmux,
        path: codex_utils_path::system_path().unwrap(),
        pane: "%3".to_owned(),
        instance,
        published: None,
        retry_after: None,
    };
    let endpoint = RemoteAppServerEndpoint::UnixSocket {
        socket_path: AbsolutePathBuf::from_absolute_path_checked(&socket).unwrap(),
    };
    let remote = AppServerTarget::Remote {
        endpoint: endpoint.clone(),
    };
    let local = AppServerTarget::LocalDaemon {
        endpoint,
        allow_embedded_fallback: false,
    };
    let first = ThreadId::new();
    let second = ThreadId::new();
    publisher.update_foreground(&remote, Some(first), || true);
    publisher.update_foreground(&remote, Some(first), || {
        panic!("unchanged thread probed the tty")
    });
    publisher.update_foreground(&local, Some(second), || true);
    publisher.update_foreground(&AppServerTarget::Cloud, Some(second), || true);
    publisher.update_foreground(&remote, Some(first), || true);
    drop(publisher);
    let output = std::fs::read_to_string(log).unwrap();
    let lines: Vec<_> = output.lines().collect();
    let daemon = daemon_fingerprint(&socket).unwrap();
    let pid = std::process::id();
    let record = |thread| format!("{pid}:{thread}:{daemon}:{instance}");
    let set = |thread| {
        format!(
            "set-option -p -t %3 {THREAD_OPTION} {} ; set-option -pu -t %3 {LAUNCH_OPTION}",
            record(thread)
        )
    };
    let unset = |thread| {
        format!(
            "if-shell -F -t %3 #{{==:#{{{THREAD_OPTION}}},{}}} set-option -pu -t %3 {THREAD_OPTION}",
            record(thread)
        )
    };
    assert_eq!(
        lines,
        [
            set(first),
            set(second),
            unset(second),
            set(first),
            unset(first)
        ]
    );
}
