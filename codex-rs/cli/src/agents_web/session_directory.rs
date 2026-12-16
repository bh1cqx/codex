//! Account-bound, crash-safe receipts for explicitly continuing an attached session.

use super::*;
use anyhow::ensure;
use codex_app_server_protocol::THREAD_DIRECTORY_INTEGRATIONS_STARTING;
use codex_app_server_protocol::ThreadDirectoryPreview;
use serde::Serialize;
use serde_json::Value;
use std::fs::File;
use std::fs::{self};
use std::io::Read;
use std::io::Write;
use uuid::Uuid;

// A private request ID keeps the preparation reply on its originating daemon connection.
pub(super) const INTERNAL_ID_PREFIX: &str = "web-session-directory:";
pub(super) fn accept_internal(
    reply: &Value,
    pending: &mut HashMap<
        String,
        tokio::sync::oneshot::Sender<anyhow::Result<ThreadDirectoryPreview>>,
    >,
) -> bool {
    let Some(id) = reply["id"]
        .as_str()
        .filter(|id| id.starts_with(INTERNAL_ID_PREFIX))
    else {
        return false;
    };
    if let Some(sender) = pending.remove(id) {
        let result = if let Some(error) = reply["error"]["message"].as_str() {
            Err(anyhow::anyhow!(error.to_owned()))
        } else {
            serde_json::from_value(reply["result"].clone()).map_err(anyhow::Error::from)
        };
        let _ = sender.send(result);
    }
    true
}
const STALE: &str = "The selected session or directory review changed. Review the directory again.";
pub(super) fn error(id: &RequestId, error: anyhow::Error) -> String {
    let message = error.root_cause().to_string();
    if message == THREAD_DIRECTORY_INTEGRATIONS_STARTING {
        return json!({
            "id": id,
            "error": {
                "code": -32000,
                "message": message,
                "data": { "reason": "integrationsStarting" }
            }
        })
        .to_string();
    }
    let stale = message == STALE
        || message == "The source or destination settings changed. Review the directory again.";
    rpc_error(
        Some(id),
        if stale { -32602 } else { -32000 },
        if stale { STALE } else { &message },
    )
}
const UNKNOWN: &str = "The outcome of the earlier continuation is unknown. Check the session list before starting another continuation.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PreviewParams {
    thread_id: ThreadId,
    directory: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConfirmParams {
    thread_id: ThreadId,
    operation_id: Uuid,
    trust_directory: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StatusParams {
    thread_id: ThreadId,
    operation_id: Uuid,
}
pub(super) enum Operation {
    Preview(ThreadId, String),
    Confirm(ThreadId, Uuid, bool),
    Status(ThreadId, Uuid),
}
impl Operation {
    pub(super) fn parse(method: &str, params: Option<&Value>) -> Option<Self> {
        let p = params?.clone();
        match method {
            "web/sessionDirectory/preview" => {
                let v: PreviewParams = serde_json::from_value(p).ok()?;
                (!v.directory.is_empty() && !v.directory.contains('\0'))
                    .then_some(Self::Preview(v.thread_id, v.directory))
            }
            "web/sessionDirectory/confirm" => {
                let v: ConfirmParams = serde_json::from_value(p).ok()?;
                Some(Self::Confirm(
                    v.thread_id,
                    v.operation_id,
                    v.trust_directory,
                ))
            }
            "web/sessionDirectory/status" => {
                let v: StatusParams = serde_json::from_value(p).ok()?;
                Some(Self::Status(v.thread_id, v.operation_id))
            }
            _ => None,
        }
    }
    pub(super) fn thread(&self) -> ThreadId {
        match self {
            Self::Preview(id, _) | Self::Confirm(id, ..) | Self::Status(id, _) => *id,
        }
    }
    pub(super) fn directory(&self) -> Option<&str> {
        match self {
            Self::Preview(_, directory) => Some(directory),
            _ => None,
        }
    }
    pub(super) fn selected(&self, tab: &BrowserTab) -> bool {
        let id = self.thread().to_string();
        tab.account_attached
            && tab.permission_thread(&id).is_some_and(|t| {
                !t.ephemeral
                    && t.attached_to.is_none()
                    && t.claimed_parent.as_ref().is_none_or(Value::is_null)
                    && t.source.as_deref().is_none_or(|s| s == "user")
                    && t.agent_source.as_ref().is_none_or(|s| !s.is_object())
            })
    }
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum State {
    Ready,
    Trusting,
    Creating,
    Completed,
    Unknown,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    operation_id: Uuid,
    owner: String,
    source: ThreadId,
    preview: codex_app_server_protocol::ThreadDirectoryPreview,
    state: State,
    replacement: Option<Value>,
    #[serde(default)]
    trust_reviewed: bool,
}

fn public_preview(r: &Receipt) -> Value {
    let mut view = json!(&r.preview);
    if let Some(obj) = view.as_object_mut() {
        obj.remove("revision");
        obj.insert("operationId".into(), json!(r.operation_id));
    }
    view
}
fn outcome(r: &Receipt, active: bool) -> Value {
    let state = match r.state {
        State::Ready if active => "pending",
        State::Ready => "ready",
        State::Completed => "completed",
        State::Creating | State::Trusting if active => "pending",
        _ => "unknown",
    };
    let mut v = json!({"state":state,"threadId":r.source,"sourceCwd":r.preview.source_cwd,"destinationCwd":r.preview.destination_cwd,"mode":r.preview.mode});
    if r.state == State::Completed {
        v["replacement"] = json!(r.replacement);
    }
    if state == "ready" {
        v["preview"] = public_preview(r);
    }
    v
}

fn folder(home: &Path) -> anyhow::Result<PathBuf> {
    let folder = home.join("agents-web-directory-continuations");
    let mut opts = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        opts.mode(0o700);
    }
    match opts.create(&folder) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e.into()),
    }
    let meta = fs::symlink_metadata(&folder)?;
    ensure!(
        meta.is_dir() && !meta.is_symlink(),
        "A private receipt directory is required."
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        ensure!(
            meta.permissions().mode() & 0o077 == 0,
            "Directory receipts must be private to the current user."
        );
    }
    Ok(folder)
}
fn read_receipt(folder: &Path, id: Uuid) -> anyhow::Result<Option<Receipt>> {
    let path = folder.join(format!("{id}.json"));
    let mut opt = fs::OpenOptions::new();
    opt.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opt.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = match opt.open(path) {
        Ok(x) => x,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let m = file.metadata()?;
    ensure!(
        m.is_file() && m.len() <= 1024 * 1024,
        "Invalid directory receipt."
    );
    let mut bytes = Vec::new();
    file.take(1024 * 1024 + 1).read_to_end(&mut bytes)?;
    let r: Receipt = serde_json::from_slice(&bytes)?;
    ensure!(r.operation_id == id, "Mismatched directory receipt.");
    Ok(Some(r))
}
fn save_receipt(folder: &Path, r: &Receipt) -> anyhow::Result<()> {
    let mut temp = tempfile::NamedTempFile::new_in(folder)?;
    temp.write_all(&serde_json::to_vec(r)?)?;
    temp.as_file().sync_all()?;
    temp.persist(folder.join(format!("{}.json", r.operation_id)))?;
    #[cfg(unix)]
    File::open(folder)?.sync_all()?;
    Ok(())
}
fn claim(folder: &Path, source: ThreadId) -> anyhow::Result<Option<File>> {
    let mut opt = fs::OpenOptions::new();
    opt.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opt.mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = opt.open(folder.join(format!("{source}.lock")))?;
    ensure!(file.metadata()?.is_file(), "Invalid continuation lock.");
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(e)) => Err(e.into()),
    }
}
async fn plan(
    peer: &mut DaemonRpc,
    id: ThreadId,
    cwd: &str,
    action: &str,
    rev: Option<&str>,
) -> anyhow::Result<Value> {
    peer.call(
        "thread/directory/continue",
        json!({"threadId":id,"directory":cwd,"action":action,"expectedRevision":rev}),
    )
    .await
}
pub(super) struct Checked {
    operation: Operation,
    peer: DaemonRpc,
    folder: PathBuf,
    owner: String,
    reviewed: Option<codex_app_server_protocol::ThreadDirectoryPreview>,
}
impl Checked {
    pub(super) fn source(&self) -> ThreadId {
        self.operation.thread()
    }
    pub(super) fn selected(&self, tab: &BrowserTab) -> bool {
        self.operation.selected(tab)
    }
    pub(super) async fn run(mut self) -> anyhow::Result<Value> {
        let source = self.operation.thread();
        let owner = answer_choices::read_owner_identity(&mut self.peer).await?.0;
        ensure!(owner == self.owner, STALE);
        match self.operation {
            Operation::Preview(_, _) => {
                let preview = self.reviewed.context(STALE)?;
                let receipt = Receipt {
                    operation_id: Uuid::new_v4(),
                    owner,
                    source,
                    preview,
                    state: State::Ready,
                    replacement: None,
                    trust_reviewed: false,
                };
                save_receipt(&self.folder, &receipt)?;
                Ok(public_preview(&receipt))
            }
            Operation::Status(_, id) | Operation::Confirm(_, id, _) => {
                let Some(mut receipt) = read_receipt(&self.folder, id)? else {
                    return Ok(json!({"state":"unknown","threadId":source}));
                };
                ensure!(receipt.source == source && receipt.owner == owner, STALE);
                let lock = claim(&self.folder, source)?;
                let status = outcome(&receipt, lock.is_none());
                let Operation::Confirm(_, _, trust) = self.operation else {
                    return Ok(status);
                };
                if lock.is_none() && receipt.state != State::Completed {
                    return Ok(
                        json!({"state":"pending","threadId":source,"sourceCwd":receipt.preview.source_cwd,"destinationCwd":receipt.preview.destination_cwd,"mode":receipt.preview.mode}),
                    );
                }
                if receipt.state != State::Ready {
                    return Ok(status);
                }
                let _lock = lock;
                receipt = read_receipt(&self.folder, id)?.context(STALE)?;
                ensure!(receipt.source == source && receipt.owner == owner, STALE);
                if receipt.state != State::Ready {
                    return Ok(outcome(&receipt, false));
                }
                let cwd = receipt.preview.destination_cwd.clone();
                if trust && receipt.trust_reviewed {
                    let mut response = outcome(&receipt, false);
                    response["state"] = json!("review");
                    return Ok(response);
                }
                let latest = receipt.preview.clone();
                ensure!(
                    trust == (latest.trust == "unrecorded"),
                    "Review the displayed folder trust choice before continuing."
                );
                receipt.state = if trust {
                    State::Trusting
                } else {
                    State::Creating
                };
                save_receipt(&self.folder, &receipt)?;
                let reply = plan(
                    &mut self.peer,
                    source,
                    &cwd,
                    if trust { "trust" } else { "continue" },
                    Some(&latest.revision),
                )
                .await;
                let value = match reply {
                    Ok(v) => v,
                    Err(e)
                        if e.downcast_ref::<DaemonError>().is_some_and(|r| {
                            r.message
                                .starts_with("The source or destination settings changed.")
                        }) =>
                    {
                        receipt.state = State::Ready;
                        save_receipt(&self.folder, &receipt)?;
                        return Err(anyhow::anyhow!(STALE));
                    }
                    Err(_) => {
                        receipt.state = State::Unknown;
                        save_receipt(&self.folder, &receipt)?;
                        return Err(anyhow::anyhow!(UNKNOWN));
                    }
                };
                if trust {
                    let updated: codex_app_server_protocol::ThreadDirectoryPreview =
                        serde_json::from_value(value)?;
                    ensure!(
                        updated.thread_id == source.to_string()
                            && updated.destination_cwd == cwd
                            && updated.trust_root == latest.trust_root
                            && updated.trust == "trusted",
                        "Folder trust changed unexpectedly. Review it again."
                    );
                    receipt.preview = updated;
                    receipt.trust_reviewed = true;
                    receipt.state = State::Ready;
                    save_receipt(&self.folder, &receipt)?;
                    let mut result = outcome(&receipt, false);
                    result["state"] = json!("review");
                    Ok(result)
                } else {
                    let id = verified_replacement(&latest, &value)?;
                    receipt.replacement = Some(
                        json!({"threadId":id,"sourceThreadId":source,"cwd":cwd,"mode":latest.mode}),
                    );
                    receipt.state = State::Completed;
                    save_receipt(&self.folder, &receipt)?;
                    Ok(outcome(&receipt, false))
                }
            }
        }
    }
}
fn verified_replacement(
    p: &codex_app_server_protocol::ThreadDirectoryPreview,
    reply: &Value,
) -> anyhow::Result<ThreadId> {
    let t = &reply["thread"];
    let id = ThreadId::from_string(t["id"].as_str().context(UNKNOWN)?)?;
    ensure!(
        id.to_string() != p.thread_id
            && t["cwd"] == p.destination_cwd
            && reply["cwd"] == p.destination_cwd
            && t["attachedToThreadId"].is_null()
            && t["ephemeral"] == false
            && t["canAcceptDirectInput"] == true
            && (if p.mode == "fork" {
                t["forkedFromId"] == p.thread_id
            } else {
                t["forkedFromId"].is_null()
            })
            && reply["runtimeWorkspaceRoots"] == json!(p.permissions.workspace_roots)
            && reply["approvalPolicy"] == json!(p.permissions.approval_policy)
            && reply["approvalsReviewer"] == json!(p.permissions.approvals_reviewer)
            && reply["activePermissionProfile"]["id"] == json!(p.permissions.profile_id),
        UNKNOWN
    );
    Ok(id)
}
pub(super) async fn check(
    socket: PathBuf,
    home: PathBuf,
    op: Operation,
    original: Option<ThreadDirectoryPreview>,
) -> anyhow::Result<Checked> {
    let mut peer =
        DaemonRpc::new_with_human_approval(&socket, "codex_agents_web_directory", false).await?;
    let owner = answer_choices::read_owner_identity(&mut peer).await?.0;
    let id = op.thread();
    let folder = folder(&home)?;
    let expected = match &op {
        Operation::Preview(_, _) => original,
        Operation::Confirm(_, operation, _) | Operation::Status(_, operation) => {
            read_receipt(&folder, *operation)?
                .filter(|r| r.source == id && r.owner == owner)
                .map(|r| r.preview)
        }
    };
    let confirmed_empty = expected
        .as_ref()
        .is_some_and(|plan| plan.thread_id == id.to_string() && plan.mode == "start");
    if !confirmed_empty {
        auto_answer_control::check_membership(&mut peer, id, None).await?;
    }
    let reviewed = if matches!(op, Operation::Preview(..)) {
        expected
    } else {
        None
    };
    Ok(Checked {
        operation: op,
        peer,
        folder,
        owner,
        reviewed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifies_integration_startup_separately_from_other_directory_errors() -> anyhow::Result<()>
    {
        let id = RequestId::Integer(3);
        let waiting: Value = serde_json::from_str(&error(
            &id,
            anyhow::anyhow!(THREAD_DIRECTORY_INTEGRATIONS_STARTING),
        ))?;
        assert_eq!(
            waiting["error"]["message"],
            THREAD_DIRECTORY_INTEGRATIONS_STARTING
        );
        assert_eq!(waiting["error"]["code"], -32000);
        assert_eq!(
            waiting["error"]["data"],
            json!({"reason":"integrationsStarting"})
        );
        for message in [STALE, "The destination directory is unavailable."] {
            let result: Value = serde_json::from_str(&error(&id, anyhow::anyhow!(message)))?;
            assert!(result["error"].get("data").is_none());
        }
        Ok(())
    }

    fn receipt() -> Receipt {
        let source = ThreadId::new();
        let preview=serde_json::from_value(json!({
            "threadId":source,"sourceCwd":"/source","destinationCwd":"/destination","trustRoot":"/destination","trust":"trusted","mode":"fork","revision":"bound",
            "permissions":{"profile":"Read-only","profileId":":read-only","approvalPolicy":"untrusted","approvalsReviewer":"user","workspaceRoots":["/destination"],"networkAccess":false}
        })).unwrap();
        Receipt {
            operation_id: Uuid::new_v4(),
            source,
            owner: "fixture".to_owned(),
            preview,
            state: State::Ready,
            replacement: None,
            trust_reviewed: false,
        }
    }
    #[test]
    fn same_preview_survives_reopen_and_uncertain_commits_cannot_look_ready() {
        let dir = tempfile::tempdir().unwrap();
        let path = folder(dir.path()).unwrap();
        let mut r = receipt();
        save_receipt(&path, &r).unwrap();
        let saved = read_receipt(&path, r.operation_id).unwrap().unwrap();
        assert_eq!(outcome(&saved, false)["state"], "ready");
        let holder = claim(&path, r.source).unwrap().unwrap();
        assert!(claim(&path, r.source).unwrap().is_none());
        assert_eq!(outcome(&r, true)["state"], "pending");
        r.state = State::Creating;
        save_receipt(&path, &r).unwrap();
        drop(holder);
        let after = read_receipt(&path, r.operation_id).unwrap().unwrap();
        assert_eq!(outcome(&after, false)["state"], "unknown");
        assert_eq!(outcome(&after, true)["state"], "pending");
        assert!(outcome(&after, false).get("replacement").is_none());
        r.state = State::Completed;
        r.replacement = Some(
            json!({"threadId":ThreadId::new(),"sourceThreadId":r.source,"cwd":"/destination","mode":"fork"}),
        );
        save_receipt(&path, &r).unwrap();
        let after = read_receipt(&path, r.operation_id).unwrap().unwrap();
        assert_eq!(outcome(&r, false), outcome(&after, false));
        assert_eq!(outcome(&after, true)["state"], "completed");
    }
    #[test]
    fn preview_paths_preserve_picker_characters_and_reject_generic_overrides() {
        let t = ThreadId::new();
        for value in [" leading and trailing ", "a\tb\nc", "  "] {
            let Some(Operation::Preview(id, path)) = Operation::parse(
                "web/sessionDirectory/preview",
                Some(&json!({"threadId":t,"directory":value})),
            ) else {
                panic!("valid path")
            };
            assert_eq!(id, t);
            assert_eq!(path, value);
        }
        for p in [
            json!({"threadId":t,"directory":""}),
            json!({"threadId":t,"directory":"x\u{0}y"}),
            json!({"threadId":t,"directory":"/home","permissions":":workspace"}),
        ] {
            assert!(Operation::parse("web/sessionDirectory/preview", Some(&p)).is_none());
        }
        assert!(Operation::parse("web/sessionDirectory/confirm",Some(&json!({"threadId":t,"operationId":Uuid::new_v4(),"trustDirectory":false,"workspaceRoots":["/"]}))).is_none());
    }
    #[test]
    fn replacement_id_lineage_roots_and_effective_settings_must_agree() {
        let r = receipt();
        let new = ThreadId::new();
        let expected = json!({"thread":{"id":new,"cwd":"/destination","forkedFromId":r.source,"attachedToThreadId":null,"ephemeral":false,"canAcceptDirectInput":true},
            "cwd":"/destination","runtimeWorkspaceRoots":["/destination"],"approvalPolicy":"untrusted","approvalsReviewer":"user","activePermissionProfile":{"id":":read-only"}});
        assert_eq!(verified_replacement(&r.preview, &expected).unwrap(), new);
        for (key, value) in [
            ("cwd", json!("/other")),
            ("runtimeWorkspaceRoots", json!(["/"])),
            ("approvalPolicy", json!("never")),
            ("approvalsReviewer", json!("auto_review")),
            ("activePermissionProfile", json!({"id":":full-access"})),
        ] {
            let mut changed = expected.clone();
            changed[key] = value;
            assert!(verified_replacement(&r.preview, &changed).is_err());
        }
        let mut changed = expected;
        changed["thread"]["forkedFromId"] = json!(ThreadId::new());
        assert!(verified_replacement(&r.preview, &changed).is_err());
    }
}
