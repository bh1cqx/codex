//! Next activations of user timers that target a Codex thread.

use codex_protocol::ThreadId;
use futures::StreamExt;
use futures::stream;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;
use std::time::Instant;
use tokio::process::Command;
use tokio::sync::watch;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Wake {
    at_ms: u64,
    unit: String,
    check: bool,
}

pub(super) type Schedule = BTreeMap<String, Wake>;

pub(super) fn watch_timers(socket: &Path) -> watch::Receiver<Schedule> {
    let (tx, rx) = watch::channel(Schedule::new());
    let default_socket = codex_core::config::find_codex_home()
        .and_then(|home| codex_app_server::app_server_control_socket_path(&home));
    if !default_socket.is_ok_and(|path| path.as_path() == socket) {
        return rx;
    }
    tokio::spawn(async move {
        let mut targets = BTreeMap::new();
        let mut refreshed = Instant::now();
        loop {
            if refreshed.elapsed() >= Duration::from_secs(60) {
                targets.clear();
                refreshed = Instant::now();
            }
            let next = read_timers(&mut targets).await.unwrap_or_default();
            tx.send_if_modified(|current| {
                if *current == next {
                    false
                } else {
                    *current = next;
                    true
                }
            });
            tokio::select! {
                _ = tx.closed() => break,
                _ = tokio::time::sleep(Duration::from_secs(5)) => {}
            }
        }
    });
    rx
}

async fn output(program: &str, args: &[&str]) -> Option<Vec<u8>> {
    let mut cmd = Command::new(program);
    cmd.args(args).kill_on_drop(true);
    let result = tokio::time::timeout(Duration::from_secs(2), cmd.output())
        .await
        .ok()?
        .ok()?;
    result.status.success().then_some(result.stdout)
}

#[derive(Deserialize)]
struct Timer {
    unit: String,
    activates: String,
    next: Option<u64>,
}

impl Timer {
    fn next_ms(&self) -> Option<u64> {
        self.next
            .filter(|us| *us > 0 && *us != u64::MAX)
            .map(|us| us / 1000)
    }
}

async fn read_timers(targets: &mut BTreeMap<String, Option<(String, bool)>>) -> Option<Schedule> {
    let bytes = output(
        "systemctl",
        &["--user", "list-timers", "--output=json", "--no-pager"],
    )
    .await?;
    let timers: Vec<Timer> = serde_json::from_slice(&bytes).ok()?;
    let missing: std::collections::BTreeSet<_> = timers
        .iter()
        .filter(|timer| {
            timer.next_ms().is_some()
                && timer.activates.ends_with(".service")
                && !targets.contains_key(&timer.activates)
        })
        .map(|timer| timer.activates.clone())
        .collect();
    let discovered: Vec<_> = stream::iter(missing)
        .map(|name| async move {
            let target = thread_target(&name).await;
            (name, target)
        })
        .buffer_unordered(4)
        .collect()
        .await;
    targets.extend(discovered);
    let mut next = Schedule::new();
    for timer in timers {
        let Some((thread, check)) = targets.get(&timer.activates).and_then(Option::as_ref) else {
            continue;
        };
        let Some(at_ms) = timer.next_ms() else {
            continue;
        };
        let wake = Wake {
            at_ms,
            unit: timer.unit,
            check: *check,
        };
        if next.get(thread).is_none_or(|old| {
            (wake.at_ms, wake.check, &wake.unit) < (old.at_ms, old.check, &old.unit)
        }) {
            next.insert(thread.clone(), wake);
        }
    }
    Some(next)
}

const SYSTEMD: &str = "org.freedesktop.systemd1";
const SERVICE: &str = "org.freedesktop.systemd1.Service";

async fn thread_target(service: &str) -> Option<(String, bool)> {
    // systemd encodes each non-alphanumeric byte in unit object paths as _hh.
    let mut path = String::from("/org/freedesktop/systemd1/unit/");
    for c in service.bytes() {
        if c.is_ascii_alphanumeric() {
            path.push(char::from(c));
        } else {
            use std::fmt::Write;
            write!(&mut path, "_{c:02x}").ok()?;
        }
    }
    let property = |name| {
        let p = &path;
        async move {
            let bytes = output(
                "busctl",
                &[
                    "--user",
                    "--json=short",
                    "get-property",
                    SYSTEMD,
                    p,
                    SERVICE,
                    name,
                ],
            )
            .await?;
            serde_json::from_slice::<Value>(&bytes).ok()
        }
    };
    let (command, environment) = tokio::join!(property("ExecStart"), property("Environment"));
    if let Some(entries) = command.as_ref().and_then(|data| data["data"].as_array()) {
        for entry in entries {
            if let Some((thread, check)) = command_target(entry) {
                return Some((thread, check));
            }
        }
    }
    environment?["data"].as_array()?.iter().find_map(|value| {
        let entry = value.as_str()?;
        let (name, id) = entry.split_once('=')?;
        let check = match name {
            "CODEX_WAKE_THREAD_ID" => false,
            "CODEX_CHECK_THREAD_ID" => true,
            _ => return None,
        };
        Some((ThreadId::from_string(id).ok()?.to_string(), check))
    })
}

fn command_target(entry: &Value) -> Option<(String, bool)> {
    let executable = Path::new(entry[0].as_str()?).file_name()?.to_str()?;
    if !matches!(executable, "codex" | "ccx") {
        return None;
    }
    let args: Vec<&str> = entry[1]
        .as_array()?
        .iter()
        .map(Value::as_str)
        .collect::<Option<_>>()?;
    let args = args.get(1..)?;
    let id = match args {
        ["queue", options @ ..] => {
            let mut iter = options.iter().copied();
            let mut thread = None;
            let mut resume = false;
            while let Some(arg) = iter.next() {
                match arg {
                    "--thread" => thread = iter.next(),
                    "--resume" => resume = true,
                    "--message" | "--cd" | "-C" | "--client-message-id" => {
                        iter.next()?;
                    }
                    _ if arg.starts_with("--thread=") => thread = arg.strip_prefix("--thread="),
                    _ => {}
                }
            }
            resume.then_some(thread?)?
        }
        ["resume", id, ..] | ["exec", "resume", id, ..] => id,
        _ => return None,
    };
    Some((ThreadId::from_string(id).ok()?.to_string(), false))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn recognizes_wakes_without_matching_message_text_or_other_jobs() {
        let id = "00000000-0000-4000-8000-000000000001";
        let check = |args: Value| command_target(&json!(["/home/person/.local/bin/ccx", args]));
        assert_eq!(
            check(json!([
                "ccx",
                "queue",
                "--thread",
                id,
                "--message",
                "check",
                "--resume"
            ])),
            Some((id.to_owned(), false))
        );
        assert!(
            check(json!([
                "ccx",
                "queue",
                "--thread",
                id,
                "--message",
                "--resume"
            ]))
            .is_none()
        );
        assert!(check(json!(["ccx", "queue", "--thread", id])).is_none());
        assert_eq!(
            check(json!(["ccx", "exec", "resume", id, "hello"])),
            Some((id.to_owned(), false))
        );
        assert!(command_target(&json!(["/usr/bin/other", ["ccx", "resume", id]])).is_none());
    }
}
