use super::super::DaemonRpc;
use super::super::preferences::lock_for_update;
use anyhow::Context;
use anyhow::ensure;
use codex_app_server_protocol::Account;
use codex_protocol::ThreadId;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use sha2::Digest;
use sha2::Sha256;
use std::collections::HashMap;
use std::fs::File;
use std::io;
use std::io::Read;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Mutex;
use tokio::sync::watch;

const MAX_BYTES: u64 = 1024 * 1024;
type Runs = HashMap<ThreadId, Run>;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in super::super) struct Run {
    generation: ThreadId,
    pub(in super::super) owner: String,
    pub(in super::super) turn_id: Option<String>,
    /// Most recent turn when the user armed an idle session.
    pub(in super::super) baseline: Option<String>,
    /// Native client message ID reserved before sending a question reply.
    pub(in super::super) dispatch: Option<String>,
    pub(in super::super) guided: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(in super::super) goal_created_at: Option<i64>,
}

impl Run {
    pub(in super::super) fn new(owner: String, turn_id: Option<String>) -> Self {
        Self {
            generation: ThreadId::new(),
            owner,
            turn_id,
            baseline: None,
            dispatch: None,
            guided: false,
            goal_created_at: None,
        }
    }

    pub(in super::super) fn armed(owner: String, baseline: Option<String>) -> Self {
        Self {
            baseline,
            ..Self::new(owner, None)
        }
    }

    pub(in super::super) fn same_activation(&self, other: &Self) -> bool {
        self.generation == other.generation && self.owner == other.owner
    }
}

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.trim().is_empty())
}

fn identity(account: &Value, sessions: Option<&Value>) -> Option<String> {
    let data = account.get("account")?;
    let provider = if data.is_null() && account["requiresOpenaiAuth"] == false {
        "external"
    } else {
        let kind = nonempty(&data["type"])?;
        if kind != "chatgpt" {
            serde_json::from_value::<Account>(data.clone()).ok()?;
        }
        kind
    };
    let (user, workspace) = if provider == "chatgpt" {
        let active = if let Some(sessions) = sessions {
            let id = nonempty(&sessions["activeSessionId"])?;
            let mut active = sessions["sessions"]
                .as_array()?
                .iter()
                .filter(|s| s["isActive"] == true && s["sessionId"].as_str() == Some(id));
            let session = active.next()?;
            if active.next().is_some() {
                return None;
            }
            Some(session)
        } else {
            None
        };
        let direct_user = nonempty(&account["userId"]);
        let direct_workspace = nonempty(&account["workspaceRouting"]["chatgptAccountId"]);
        let session_user = active.and_then(|s| nonempty(&s["userId"]));
        let session_workspace = active.and_then(|s| nonempty(&s["selectedWorkspaceAccountId"]));
        if direct_user.zip(session_user).is_some_and(|(a, b)| a != b)
            || direct_workspace
                .zip(session_workspace)
                .is_some_and(|(a, b)| a != b)
        {
            return None;
        }
        (
            direct_user.or(session_user)?,
            direct_workspace.or(session_workspace)?,
        )
    } else {
        ("", "")
    };
    let key = json!([provider, user, workspace]).to_string();
    Some(format!("{:x}", Sha256::digest(key.as_bytes())))
}

pub(in super::super) async fn read_owner_identity(
    peer: &mut DaemonRpc,
) -> anyhow::Result<(String, bool)> {
    let account = peer.call("account/read", json!({})).await?;
    if let Some(owner) = identity(&account, None) {
        return Ok((owner, account["account"]["type"] == "chatgpt"));
    }
    if account["account"]["type"] == "chatgpt" {
        let sessions = peer.call("accountSession/list", json!({})).await?;
        if let Some(owner) = identity(&account, Some(&sessions)) {
            return Ok((owner, true));
        }
    }
    anyhow::bail!("Could not identify the active account and workspace for auto-answer.")
}

pub(in super::super) async fn read_owner(peer: &mut DaemonRpc) -> anyhow::Result<String> {
    Ok(read_owner_identity(peer).await?.0)
}

pub(in super::super) struct Store {
    path: PathBuf,
    operations: Mutex<()>,
    changes: watch::Sender<Runs>,
}

impl Store {
    pub(in super::super) fn new(home: &Path) -> Self {
        let path = home.join("agents-web-auto-answer.json");
        let (changes, _) = watch::channel(read(&path).unwrap_or_default());
        Self {
            path,
            operations: Mutex::new(()),
            changes,
        }
    }

    pub(in super::super) fn subscribe(&self) -> watch::Receiver<Runs> {
        self.changes.subscribe()
    }

    pub(in super::super) fn get(&self, thread: ThreadId) -> anyhow::Result<Option<Run>> {
        self.transaction(false, |runs| (runs.get(&thread).cloned(), false))
    }

    pub(in super::super) fn enable(&self, thread: ThreadId, run: Run) -> anyhow::Result<Run> {
        self.transaction(true, |runs| {
            if let Some(existing) = runs.get(&thread)
                && existing.owner == run.owner
            {
                return (existing.clone(), false);
            }
            runs.insert(thread, run.clone());
            (run, true)
        })
    }

    pub(in super::super) fn disable(
        &self,
        thread: ThreadId,
        expected: &Run,
    ) -> anyhow::Result<bool> {
        self.transaction(true, |runs| {
            let matched = runs
                .get(&thread)
                .is_some_and(|run| run.same_activation(expected));
            if matched {
                runs.remove(&thread);
            }
            (matched, matched)
        })
    }

    pub(in super::super) fn finish(
        &self,
        thread: ThreadId,
        expected: &Run,
    ) -> anyhow::Result<bool> {
        self.replace(thread, expected, None)
    }

    pub(in super::super) fn replace(
        &self,
        thread: ThreadId,
        expected: &Run,
        next: Option<Run>,
    ) -> anyhow::Result<bool> {
        ensure!(
            next.as_ref()
                .is_none_or(|run| run.same_activation(expected)),
            "Auto-answer cannot transfer to another activation."
        );
        self.transaction(true, |runs| {
            if runs.get(&thread) != Some(expected) {
                return (false, false);
            }
            if next.as_ref() == Some(expected) {
                return (true, false);
            }
            if let Some(run) = next {
                runs.insert(thread, run);
            } else {
                runs.remove(&thread);
            }
            (true, true)
        })
    }

    fn notify(&self, runs: Runs) {
        self.changes.send_if_modified(|old| {
            if *old == runs {
                return false;
            }
            *old = runs;
            true
        });
    }

    fn transaction<T>(
        &self,
        write: bool,
        edit: impl FnOnce(&mut Runs) -> (T, bool),
    ) -> anyhow::Result<T> {
        let _local = self
            .operations
            .lock()
            .map_err(|_| anyhow::anyhow!("Could not access auto-answer settings."))?;
        let _file = write
            .then(|| lock_for_update(&self.path))
            .transpose()
            .context("Could not lock auto-answer settings")?;
        let mut runs = read(&self.path).inspect_err(|_| self.notify(Runs::new()))?;
        let (result, changed) = edit(&mut runs);
        if changed {
            let data = serde_json::to_string(&runs)?;
            ensure!(
                data.len() as u64 <= MAX_BYTES,
                "Too many active auto-answer settings."
            );
            codex_utils_path::write_atomically(&self.path, &data)
                .context("Could not save auto-answer settings")?;
            File::options().write(true).open(&self.path)?.sync_all()?;
            #[cfg(unix)]
            File::open(self.path.parent().context("Missing Codex home")?)?.sync_all()?;
        }
        self.notify(runs);
        Ok(result)
    }
}

fn read(path: &Path) -> anyhow::Result<Runs> {
    let mut options = File::options();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let file = match options.open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Runs::new()),
        Err(e) => return Err(e).context("Could not read auto-answer settings"),
    };
    let meta = file.metadata()?;
    ensure!(
        meta.is_file(),
        "Auto-answer settings must be a regular file."
    );
    #[cfg(unix)]
    ensure!(
        meta.permissions().mode() & 0o077 == 0,
        "Auto-answer settings must be private to the current user."
    );
    let mut data = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut data)?;
    ensure!(
        data.len() as u64 <= MAX_BYTES,
        "Auto-answer settings exceed the size limit."
    );
    serde_json::from_slice(&data).context("Could not read saved auto-answer settings")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn reads_the_selected_workspace_when_routing_is_unavailable() -> anyhow::Result<()> {
        use futures::SinkExt;
        use futures::StreamExt;
        use tokio_tungstenite::WebSocketStream;
        use tokio_tungstenite::tungstenite::Message;
        use tokio_tungstenite::tungstenite::protocol::Role;
        let (client, server) = tokio::net::UnixStream::pair()?;
        let mut peer = DaemonRpc {
            socket: WebSocketStream::from_raw_socket(client, Role::Client, None).await,
            id: 0,
            account_lookup: Default::default(),
            matching_build: false,
        };
        let mut socket = WebSocketStream::from_raw_socket(server, Role::Server, None).await;
        let daemon = tokio::spawn(async move {
            for (method, result) in [
                (
                    "account/read",
                    json!({"account":{"type":"chatgpt"},"userId":"member"}),
                ),
                (
                    "accountSession/list",
                    json!({"activeSessionId":"login","sessions":[{"sessionId":"login","isActive":true,"userId":"member","selectedWorkspaceAccountId":"team"}]}),
                ),
            ] {
                let frame = socket.next().await.context("missing request")??;
                let request: Value = serde_json::from_str(frame.to_text()?)?;
                assert_eq!(request["method"], method);
                assert_eq!(request["params"], json!({}));
                socket
                    .send(Message::text(
                        json!({"id": request["id"], "result": result}).to_string(),
                    ))
                    .await?;
            }
            anyhow::Ok(())
        });
        let owner = read_owner(&mut peer).await?;
        daemon.await??;
        let routed = json!({"account":{"type":"chatgpt"},"userId":"member","workspaceRouting":{"chatgptAccountId":"team"}});
        assert_eq!(Some(owner), identity(&routed, None));
        Ok(())
    }

    #[test]
    fn account_binding_ignores_quota_and_names_and_distinguishes_users_and_workspaces() {
        let mut account = json!({"account":{"type":"chatgpt"},"userId":"person","workspaceRouting":{"chatgptAccountId":"workspace"}});
        let original = identity(&account, None).expect("identity");
        account["account"]["workspaceName"] = json!("renamed");
        account["account"]["planType"] = json!("pro");
        assert_eq!(identity(&account, None), Some(original.clone()));
        account["workspaceRouting"]["chatgptAccountId"] = json!("other");
        assert_ne!(identity(&account, None), Some(original.clone()));
        account["workspaceRouting"] = Value::Null;
        assert!(identity(&account, None).is_none());
        let mut sessions = json!({"activeSessionId":"login","sessions":[{"isActive":true,"sessionId":"login","userId":"person","selectedWorkspaceAccountId":"workspace"}]});
        assert_eq!(identity(&account, Some(&sessions)), Some(original));
        sessions["sessions"][0]["userId"] = json!("other person");
        assert!(identity(&account, Some(&sessions)).is_none());
        assert!(identity(&json!({"account":null,"requiresOpenaiAuth":true}), None).is_none());
        assert!(identity(&json!({"account":null,"requiresOpenaiAuth":false}), None).is_some());
        assert!(identity(&json!({"account":{"type":"apiKey"}}), None).is_some());
        assert!(identity(&json!({"account":{"type":"unsupported"}}), None).is_none());
    }

    #[test]
    fn restart_and_concurrent_stores_preserve_activation_and_prevent_duplicate_dispatch()
    -> anyhow::Result<()> {
        let home = tempfile::tempdir()?;
        let thread = ThreadId::new();
        let a = Store::new(home.path());
        assert!(a.get(thread)?.is_none());
        let current = a.enable(thread, Run::armed("owner".into(), Some("previous".into())))?;
        let b = Store::new(home.path());
        assert_eq!(b.get(thread)?, Some(current.clone()));
        assert_eq!(b.enable(thread, Run::new("owner".into(), None))?, current);
        let mut dispatched = current.clone();
        dispatched.turn_id = Some("next".into());
        dispatched.dispatch = Some("client-message-id".into());
        assert!(a.replace(thread, &current, Some(dispatched.clone()))?);
        assert!(!b.replace(thread, &current, Some(dispatched.clone()))?);
        assert!(!b.finish(thread, &current)?);
        assert!(b.disable(thread, &current)?);
        let fresh = b.enable(thread, Run::new("owner".into(), None))?;
        assert!(!a.disable(thread, &current)?);
        assert_eq!(a.get(thread)?, Some(fresh.clone()));
        assert!(b.finish(thread, &fresh)?);
        assert!(a.get(thread)?.is_none());
        assert!(a.subscribe().borrow().is_empty());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn state_files_are_private_and_a_corrupt_or_linked_file_cannot_enable_a_session()
    -> anyhow::Result<()> {
        use std::os::unix::fs::symlink;
        let home = tempfile::tempdir()?;
        let store = Store::new(home.path());
        let thread = ThreadId::new();
        store.enable(thread, Run::new("owner".into(), None))?;
        assert_eq!(
            std::fs::metadata(&store.path)?.permissions().mode() & 0o777,
            0o600
        );
        std::fs::write(&store.path, b"{")?;
        assert!(
            store
                .enable(thread, Run::new("owner".into(), None))
                .is_err()
        );
        assert!(store.subscribe().borrow().is_empty());
        std::fs::remove_file(&store.path)?;
        let elsewhere = home.path().join("untouched");
        std::fs::write(&elsewhere, b"{}")?;
        symlink(&elsewhere, &store.path)?;
        assert!(
            store
                .enable(thread, Run::new("owner".into(), None))
                .is_err()
        );
        assert_eq!(std::fs::read(&elsewhere)?, b"{}");
        Ok(())
    }
}
