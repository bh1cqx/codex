use super::BrowserTab;
use super::DaemonError;
use super::DaemonRpc;
use super::auto_answer_control::check_membership;
use anyhow::Context;
use anyhow::ensure;
use codex_app_server_protocol::RequestId;
use codex_app_server_protocol::rpc::JSONRPCRequest;
use codex_protocol::ThreadId;
use serde_json::Value;
use serde_json::json;
use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;

pub(super) const CHANGED: &str = "Session history changed. Reopen checkpoints and choose again.";
const BUSY: &str =
    "Wait for the active turn and its requests to finish before restoring a checkpoint.";
const OWNER: &str = "Open a writable saved session with paginated history to restore a checkpoint.";

pub(super) struct Request {
    pub thread: ThreadId,
    before: String,
    latest: String,
    parent: Option<String>,
}

fn canonical_id(value: &Value) -> Option<ThreadId> {
    let text = value.as_str()?;
    let id = ThreadId::from_string(text).ok()?;
    (id.to_string() == text).then_some(id)
}

impl Request {
    pub fn parse(req: &JSONRPCRequest, tab: &BrowserTab) -> Result<Self, &'static str> {
        let params = req.params.as_ref().ok_or("Missing checkpoint.")?;
        let param_error = "Invalid checkpoint identifiers.";
        let thread = canonical_id(&params["threadId"]).ok_or(param_error)?;
        let turn_id = |name: &str| {
            params[name]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 512 && !s.chars().any(char::is_control))
                .map(str::to_owned)
                .ok_or(param_error)
        };
        let request = Self {
            thread,
            before: turn_id("beforeTurnId")?,
            latest: turn_id("expectedLatestTurnId")?,
            parent: tab.thread.as_ref().and_then(|t| t.attached_to.clone()),
        };
        if !params.as_object().is_some_and(|p| p.len() == 3) {
            return Err(param_error);
        }
        if !request.selected(tab) {
            return Err(OWNER);
        }
        Ok(request)
    }

    pub fn selected(&self, tab: &BrowserTab) -> bool {
        let id = self.thread.to_string();
        tab.account_attached
            && tab
                .temporary_owner
                .as_ref()
                .is_none_or(|(child, _)| child != &id)
            && tab.permission_thread(&id).is_some_and(|t| {
                !t.ephemeral
                    && t.history_mode.as_deref() == Some("paginated")
                    && t.attached_to == self.parent
            })
    }

    pub async fn check(&self, socket: &Path) -> anyhow::Result<DaemonRpc> {
        tokio::time::timeout(Duration::from_secs(30), self.check_history(socket))
            .await
            .context("Checkpoint verification timed out. Reopen checkpoints and try again.")?
    }

    async fn check_history(&self, socket: &Path) -> anyhow::Result<DaemonRpc> {
        let mut peer =
            DaemonRpc::new_with_human_approval(socket, "codex_agents_web_revert", false).await?;
        check_membership(&mut peer, self.thread, self.parent.as_deref()).await?;
        let mut cursor = None;
        let mut seen = HashSet::new();
        loop {
            let page = peer.call("thread/turns/list", json!({"threadId":self.thread,"itemsView":"notLoaded","sortDirection":"desc","limit":100,"cursor":cursor})).await?;
            let data = page["data"].as_array().context(CHANGED)?;
            if cursor.is_none() {
                self.check_tail(data.first())?;
            }
            if data
                .iter()
                .any(|turn| turn["id"].as_str() == Some(self.before.as_str()))
            {
                break;
            }
            let next = page["nextCursor"]
                .as_str()
                .context("This checkpoint is no longer in the session.")?;
            ensure!(!data.is_empty() && seen.insert(next.to_owned()), CHANGED);
            cursor = Some(next.to_owned());
        }
        let queue = peer
            .call(
                "thread/queue/list",
                json!({"threadId":self.thread,"limit":1}),
            )
            .await?;
        ensure!(
            queue["data"].as_array().is_some_and(Vec::is_empty)
                && queue.get("nextCursor").is_some_and(Value::is_null),
            "Send or remove queued messages before restoring a checkpoint."
        );
        let meta = peer
            .call(
                "thread/read",
                json!({"threadId":self.thread,"includeTurns":false}),
            )
            .await?;
        let meta = &meta["thread"];
        ensure!(
            meta["id"] == self.thread.to_string()
                && meta["ephemeral"] == false
                && meta["canAcceptDirectInput"] == true
                && meta["historyMode"] == "paginated"
                && meta["attachedToThreadId"].as_str() == self.parent.as_deref(),
            OWNER
        );
        ensure!(
            matches!(
                meta["status"]["type"].as_str(),
                Some("idle" | "systemError")
            ),
            BUSY
        );
        let tail = peer.call("thread/turns/list", json!({"threadId":self.thread,"itemsView":"notLoaded","sortDirection":"desc","limit":1})).await?;
        self.check_tail(tail["data"].as_array().and_then(|data| data.first()))?;
        Ok(peer)
    }

    fn check_tail(&self, turn: Option<&Value>) -> anyhow::Result<()> {
        let turn = turn.context(CHANGED)?;
        ensure!(turn["id"].as_str() == Some(self.latest.as_str()), CHANGED);
        ensure!(
            matches!(
                turn["status"].as_str(),
                Some("completed" | "failed" | "interrupted")
            ),
            BUSY
        );
        Ok(())
    }

    pub async fn apply(self, mut peer: DaemonRpc, id: &RequestId) -> String {
        let params = json!({"threadId":self.thread,"beforeTurnId":self.before});
        match peer.call("thread/revert", params.clone()).await {
            Ok(value) if value["thread"]["id"] == self.thread.to_string() => {
                json!({"id":id,"result":params}).to_string()
            }
            Err(err) if err.downcast_ref::<DaemonError>().is_some_and(|e| e.code == -32601) => {
                json!({"id":id,"error":{"code":-32601,"message":"This daemon does not support restoring conversation checkpoints."}}).to_string()
            }
            _ => error(id, "Could not confirm the checkpoint restore. Reopen the session to check its history."),
        }
    }
}

pub(super) fn error(id: &RequestId, message: &str) -> String {
    json!({"id":id,"error":{"code":-32000,"message":message}}).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents_web::BrowserRequest;
    use crate::agents_web::client_message;
    use crate::agents_web::forward_daemon;

    #[test]
    fn restores_only_the_current_writable_saved_attachment() {
        let thread = ThreadId::new();
        let before = ThreadId::new();
        let latest = ThreadId::new();
        let mut tab = BrowserTab::default();
        let request = |method, params| json!({"id":4,"method":method,"params":params}).to_string();
        let params = json!({"threadId":thread,"beforeTurnId":before,"expectedLatestTurnId":latest});
        let submit = |tab: &mut BrowserTab, p: Value| {
            client_message(&request("web/thread/revert", p), tab, "/workspace")
        };
        assert!(submit(&mut tab, params.clone()).is_err());
        let attach = |tab: &mut BrowserTab, direct, ephemeral, history, parent: Value| {
            client_message(
                &request("thread/resume", json!({"threadId":thread})),
                tab,
                "/workspace",
            )
            .unwrap();
            assert!(forward_daemon(&json!({"id":4,"result":{"thread":{"id":thread,"cwd":"/workspace","historyMode":history,"canAcceptDirectInput":direct,"ephemeral":ephemeral,"attachedToThreadId":parent}}}).to_string(),tab));
        };
        for (writable, ephemeral, history) in [
            (false, false, "paginated"),
            (true, true, "paginated"),
            (true, false, "legacy"),
        ] {
            attach(&mut tab, writable, ephemeral, history, Value::Null);
            assert!(submit(&mut tab, params.clone()).is_err());
        }
        for parent in [Value::Null, json!(ThreadId::new())] {
            attach(&mut tab, true, false, "paginated", parent);
            assert!(matches!(
                submit(&mut tab, params.clone()),
                Ok(Some(BrowserRequest::Revert(..)))
            ));
        }
        for method in ["turn/started", "thread/queue/changed", "thread/reverted"] {
            let prior = tab.checkpoint_activity;
            let notify = |tab: &mut BrowserTab, owner: ThreadId| {
                assert!(forward_daemon(
                    &json!({"method":method,"params":{"threadId":owner}}).to_string(),
                    tab
                ));
            };
            notify(&mut tab, ThreadId::new());
            assert_eq!(tab.checkpoint_activity, prior);
            notify(&mut tab, thread);
            assert_ne!(tab.checkpoint_activity, prior);
        }
        for (field, value) in [
            ("threadId", json!(ThreadId::new())),
            ("expectedLatestTurnId", json!(null)),
            ("beforeTurnId", json!("")),
            ("beforeTurnId", json!("a".repeat(513))),
            ("extra", json!(true)),
        ] {
            let mut changed = params.clone();
            changed[field] = value;
            assert!(submit(&mut tab, changed).is_err());
        }
        assert!(
            client_message(
                &request(
                    "thread/revert",
                    json!({"threadId":thread,"beforeTurnId":before})
                ),
                &mut tab,
                "/workspace"
            )
            .is_err()
        );
        assert!(forward_daemon(
            &json!({"method":"account/updated","params":{}}).to_string(),
            &mut tab
        ));
        assert!(submit(&mut tab, params).is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn verifies_queue_history_and_late_activity_before_native_revert() -> anyhow::Result<()> {
        use futures::SinkExt;
        use futures::StreamExt;
        use tokio_tungstenite::tungstenite::Message;
        let thread = ThreadId::new();
        let before = ThreadId::new().to_string();
        let latest = ThreadId::new().to_string();
        let request = || Request {
            thread,
            before: before.clone(),
            latest: latest.clone(),
            parent: None,
        };
        for case in [
            "ok",
            "newTurn",
            "active",
            "queued",
            "missing",
            "unsupported",
        ] {
            let dir = tempfile::tempdir()?;
            let path = dir.path().join("checkpoint.sock");
            let listener = tokio::net::UnixListener::bind(&path)?;
            let (boundary, head) = (before.clone(), latest.clone());
            let fake = tokio::spawn(async move {
                let (socket, _) = listener.accept().await?;
                let mut ws = tokio_tungstenite::accept_async(socket).await?;
                let mut dispatched = 0;
                while let Some(Ok(Message::Text(raw))) = ws.next().await {
                    let q: Value = serde_json::from_str(&raw)?;
                    let p = &q["params"];
                    let result = match q["method"].as_str() {
                        Some("initialize") => {
                            assert_eq!(p["capabilities"]["requiredHumanApproval"], false);
                            json!({"userAgent":"codex/0.174.0"})
                        }
                        Some("initialized") => continue,
                        Some("thread/list") => {
                            assert_eq!(p["includedThreadIds"], json!([thread]));
                            assert_eq!(p["currentAccountOnly"], true);
                            json!({"data":[{"id":thread}],"nextCursor":null})
                        }
                        Some("thread/turns/list") => {
                            assert_eq!(p["itemsView"], "notLoaded");
                            assert_eq!(p["threadId"], thread.to_string());
                            if p["limit"] == 1 {
                                json!({"data":[{"id":if case=="newTurn" {"other"} else {&head},"status":"completed"}]})
                            } else if p["cursor"].is_null() {
                                json!({"data":[{"id":head,"status":"failed"}],"nextCursor":"older-page"})
                            } else {
                                assert_eq!(p["cursor"], "older-page");
                                json!({"data":[{"id":if case=="missing" {"different"}else{&boundary},"status":"completed"}],"nextCursor":null})
                            }
                        }
                        Some("thread/queue/list") => {
                            assert_eq!(p["limit"], 1);
                            json!({"data":if case=="queued"{json!([{}])}else{json!([])},"nextCursor":null})
                        }
                        Some("thread/read") => {
                            assert_eq!(p["includeTurns"], false);
                            json!({"thread":{"id":thread,"ephemeral":false,"canAcceptDirectInput":true,"historyMode":"paginated","status":{"type":if case=="active" {"active"}else{"systemError"}}}})
                        }
                        Some("thread/revert") => {
                            assert_eq!(p, &json!({"threadId":thread,"beforeTurnId":boundary}));
                            dispatched += 1;
                            if case == "unsupported" {
                                ws.send(Message::text(json!({"id":q["id"],"error":{"code":-32601,"message":"unknown method"}}).to_string())).await?;
                                continue;
                            }
                            json!({"thread":{"id":thread,"turns":[],"privateDetail":"omitted"},"turnsBackwardsCursor":"opaque"})
                        }
                        m => anyhow::bail!("unexpected method {m:?}"),
                    };
                    ws.send(Message::text(
                        json!({"id":q["id"],"result":result}).to_string(),
                    ))
                    .await?;
                }
                anyhow::Ok(dispatched)
            });
            let req = request();
            let check = req.check(&path).await;
            if matches!(case, "ok" | "unsupported") {
                let reply: Value =
                    serde_json::from_str(&req.apply(check?, &RequestId::Integer(9)).await)?;
                if case == "unsupported" {
                    assert_eq!(reply["error"]["code"], -32601);
                } else {
                    assert_eq!(
                        reply,
                        json!({"id":9,"result":{"threadId":thread,"beforeTurnId":before}})
                    );
                }
                assert_eq!(fake.await??, 1);
            } else {
                assert!(check.is_err());
                assert_eq!(fake.await??, 0);
            }
        }
        Ok(())
    }
}
