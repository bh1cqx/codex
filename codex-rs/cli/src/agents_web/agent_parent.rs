use super::BrowserTab;
use super::DaemonRpc;
use super::catalog_membership::AccountLookup;
use anyhow::Context;
use codex_protocol::ThreadId;
use serde_json::Value;
use serde_json::json;
use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct Relation {
    pub thread_id: ThreadId,
    pub parent_thread_id: ThreadId,
}

impl Relation {
    pub(super) fn parse(params: &Value) -> Option<Self> {
        let fields = params.as_object()?;
        let thread_id = canonical_id(fields.get("threadId")?.as_str()?)?;
        let parent_thread_id = canonical_id(fields.get("parentThreadId")?.as_str()?)?;
        (fields.len() == 2 && thread_id != parent_thread_id).then_some(Self {
            thread_id,
            parent_thread_id,
        })
    }

    pub(super) fn matches(&self, tab: &BrowserTab) -> bool {
        if !tab.readable_selection || tab.daemon_release < Some((0, 168, 0, true)) {
            return false;
        }
        // The target resume can fail on a cold managed agent. Recheck the same pair before a read.
        tab.confirmed_agent_parent == Some(*self)
            || tab
                .readable_thread(&self.thread_id.to_string())
                .is_some_and(|child| {
                    spawn_parent(
                        child.agent_source.as_ref(),
                        child.source.as_deref(),
                        child.claimed_parent.as_ref(),
                    ) == Some(self.parent_thread_id)
                        && !child.ephemeral
                        && child.attached_to.is_none()
                })
    }

    pub(super) async fn available(self, socket: &Path) -> anyhow::Result<bool> {
        tokio::time::timeout(Duration::from_secs(20), self.lookup(socket))
            .await
            .context("Parent lookup timed out")?
    }

    async fn lookup(self, socket: &Path) -> anyhow::Result<bool> {
        let (mut peer, initialized) =
            DaemonRpc::initialized(socket, "codex_agents_web_parent", false).await?;
        anyhow::ensure!(
            super::catalog_membership::daemon_release(&initialized) >= Some((0, 168, 0, true)),
            "Account-scoped agent discovery is unavailable"
        );
        if !listed_child(&mut peer, self).await? {
            return Ok(false);
        }
        // Only the bridge reads this metadata. A parent may belong to a different account.
        let metadata = peer
            .call(
                "thread/read",
                json!({"threadId":self.parent_thread_id,"includeTurns":false}),
            )
            .await?;
        let parent = &metadata["thread"];
        if !active_agent(parent, self.parent_thread_id) {
            return Ok(false);
        }
        let Some(grandparent) = recorded_parent(parent) else {
            return Ok(false);
        };
        if grandparent == self.thread_id || grandparent == self.parent_thread_id {
            return Ok(false);
        }
        listed_child(
            &mut peer,
            Self {
                thread_id: self.parent_thread_id,
                parent_thread_id: grandparent,
            },
        )
        .await
    }
}

fn canonical_id(value: &str) -> Option<ThreadId> {
    let id = ThreadId::from_string(value).ok()?;
    (id.to_string() == value).then_some(id)
}

fn spawn_parent(
    source: Option<&Value>,
    classification: Option<&str>,
    claimed: Option<&Value>,
) -> Option<ThreadId> {
    if classification.is_some_and(|kind| kind != "subagent") {
        return None;
    }
    let nested = match source {
        Some(source) if !source.is_null() => match source
            .pointer("/subAgent/thread_spawn")?
            .as_object()?
            .get("parent_thread_id")
        {
            Some(Value::String(text)) => Some(text.as_str()),
            None | Some(Value::Null) => None,
            _ => return None,
        },
        _ if classification == Some("subagent") => None,
        _ => return None,
    };
    let claimed = match claimed {
        Some(Value::String(text)) => Some(text.as_str()),
        None | Some(Value::Null) => None,
        _ => return None,
    };
    if let (Some(left), Some(right)) = (claimed, nested)
        && left != right
    {
        return None;
    }
    canonical_id(claimed.or(nested)?)
}

fn recorded_parent(row: &Value) -> Option<ThreadId> {
    spawn_parent(
        row.get("source"),
        row["threadSource"].as_str(),
        row.get("parentThreadId"),
    )
}

fn active_agent(row: &Value, id: ThreadId) -> bool {
    row["id"] == id.to_string()
        && row["ephemeral"] == false
        && row["attachedToThreadId"].is_null()
        && (row["threadSource"].is_null() || row["threadSource"] == "subagent")
        && (row["archived"].is_null() || row["archived"] == false)
}

async fn listed_child(peer: &mut DaemonRpc, relation: Relation) -> anyhow::Result<bool> {
    let indexed = peer.account_lookup == AccountLookup::Indexed;
    let mut params = json!({
        "parentThreadId":relation.parent_thread_id,"currentAccountOnly":true,"archived":false,
        "modelProviders":[],"sourceKinds":["subAgent"],"useStateDbOnly":true,
        "limit":if indexed {1} else {100}
    });
    if indexed {
        params["includedThreadIds"] = json!([relation.thread_id]);
    }
    let mut cursors = HashSet::new();
    loop {
        let page = peer.call("thread/list", params.clone()).await?;
        let rows = page["data"].as_array().context("Missing agent list")?;
        let next = match page.get("nextCursor") {
            Some(Value::Null) => None,
            Some(Value::String(text)) if !text.is_empty() && !indexed => Some(text),
            _ => anyhow::bail!("Invalid agent list cursor"),
        };
        anyhow::ensure!(
            rows.len() <= if indexed { 1 } else { 100 },
            "Invalid agent page"
        );
        let mut found = false;
        for row in rows {
            anyhow::ensure!(
                recorded_parent(row) == Some(relation.parent_thread_id),
                "Wrong agent parent"
            );
            if row["id"] == relation.thread_id.to_string() {
                anyhow::ensure!(!found, "Duplicate agent");
                found = active_agent(row, relation.thread_id);
                if !found {
                    return Ok(false);
                }
            } else {
                anyhow::ensure!(!indexed, "Unexpected agent ID");
            }
        }
        let Some(next) = next.filter(|_| !found) else {
            return Ok(found);
        };
        anyhow::ensure!(cursors.insert(next.to_owned()), "Repeated list cursor");
        params["cursor"] = json!(next);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents_web::BrowserRequest;
    use crate::agents_web::client_message;
    use crate::agents_web::forward_daemon;

    fn agent(id: ThreadId, parent: ThreadId) -> Value {
        json!({
            "id": id, "cwd": "/sample", "ephemeral": false, "parentThreadId": parent,
            "source": {"subAgent": {"thread_spawn": {"parent_thread_id": parent}}}
        })
    }

    #[test]
    fn parent_lookup_requires_the_selected_spawned_agent_and_its_immediate_parent() {
        let child = ThreadId::new();
        let parent = ThreadId::new();
        let relation = Relation {
            thread_id: child,
            parent_thread_id: parent,
        };
        let mut tab = BrowserTab {
            daemon_release: Some((0, 168, 0, true)),
            ..BrowserTab::default()
        };
        let lookup = |tab: &mut BrowserTab, params| {
            matches!(client_message(&json!({"id":6,"method":"web/agentParent/available","params":params}).to_string(), tab, "/sample"),
                Ok(Some(BrowserRequest::AgentParent(_, pair))) if pair == relation)
        };
        let params = json!({"threadId":child,"parentThreadId":parent});
        assert!(!lookup(&mut tab, params.clone()));
        let request = |tab: &mut BrowserTab, id, method, thread| {
            assert!(
                client_message(
                    &json!({"id":id,"method":method,"params":{"threadId":thread}}).to_string(),
                    tab,
                    "/sample"
                )
                .is_ok()
            );
        };
        request(&mut tab, 1, "thread/resume", child);
        forward_daemon(
            &json!({"id":1,"result":{"thread":agent(child,parent)}}).to_string(),
            &mut tab,
        );
        assert!(lookup(&mut tab, params.clone()));
        for bad in [
            json!({"threadId":child,"parentThreadId":child}),
            json!({"threadId":parent,"parentThreadId":child}),
            json!({"threadId":child.to_string().replace('-', ""),"parentThreadId":parent}),
            json!({"threadId":child,"parentThreadId":parent,"other":false}),
        ] {
            assert!(!lookup(&mut tab, bad));
        }
        tab.confirmed_agent_parent = Some(relation);
        request(&mut tab, 2, "thread/resume", parent);
        forward_daemon(
            r#"{"id":2,"error":{"code":-32600,"message":"Parent is unloaded"}}"#,
            &mut tab,
        );
        assert!(lookup(&mut tab, params.clone()));
        request(&mut tab, 3, "thread/read", parent);
        forward_daemon(
            &json!({"id":3,"result":{"thread":agent(parent,ThreadId::new())}}).to_string(),
            &mut tab,
        );
        assert!(lookup(&mut tab, params.clone()));
        forward_daemon(r#"{"method":"account/updated","params":{}}"#, &mut tab);
        assert!(!lookup(&mut tab, params));
    }

    #[test]
    fn recorded_parent_rejects_conflicting_or_malformed_provenance() {
        let id = ThreadId::new();
        let parent = ThreadId::new();
        let row = agent(id, parent);
        assert_eq!(recorded_parent(&row), Some(parent));
        assert_eq!(
            recorded_parent(&json!({"threadSource":"subagent","parentThreadId":parent})),
            Some(parent)
        );
        for (key, value) in [
            ("source", json!("vscode")),
            ("threadSource", json!("tui_side_chat")),
            ("parentThreadId", json!(id)),
            ("parentThreadId", json!(123)),
            (
                "source",
                json!({"subAgent":{"thread_spawn":{"parent_thread_id":42}}}),
            ),
        ] {
            let mut altered = row.clone();
            altered[key] = value;
            assert!(recorded_parent(&altered).is_none());
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn hidden_parent_requires_its_own_active_account_membership() -> anyhow::Result<()> {
        use futures::SinkExt;
        use futures::StreamExt;
        use tokio_tungstenite::tungstenite::Message;

        let root = ThreadId::new();
        let parent = ThreadId::new();
        let child = ThreadId::new();
        let pair = Relation {
            thread_id: child,
            parent_thread_id: parent,
        };
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("parents.sock");
        let listener = tokio::net::UnixListener::bind(&path)?;
        let daemon = tokio::spawn(async move {
            for (version, in_account) in [("0.168.0", true), ("0.174.0", false), ("0.167.2", false)]
            {
                let (socket, _) = listener.accept().await?;
                let mut ws = tokio_tungstenite::accept_async(socket).await?;
                while let Some(frame) = ws.next().await {
                    let frame = frame?;
                    if !frame.is_text() {
                        break;
                    }
                    let req: Value = serde_json::from_str(frame.to_text()?)?;
                    let p = &req["params"];
                    let result = match req["method"].as_str() {
                        Some("initialize") => {
                            assert_eq!(p["capabilities"]["requiredHumanApproval"], false);
                            json!({"userAgent":format!("codex/{version}")})
                        }
                        Some("initialized") if version == "0.167.2" => break,
                        Some("initialized") => continue,
                        Some("thread/read") => {
                            assert_eq!(p, &json!({"threadId":parent,"includeTurns":false}));
                            json!({"thread":agent(parent,root)})
                        }
                        Some("thread/list") => {
                            assert_eq!(p["currentAccountOnly"], true);
                            assert_eq!(p["archived"], false);
                            assert_eq!(p["sourceKinds"], json!(["subAgent"]));
                            let checking_child = p["parentThreadId"] == parent.to_string();
                            let target = if checking_child { child } else { parent };
                            let owner = if checking_child { parent } else { root };
                            assert_eq!(p["parentThreadId"], owner.to_string());
                            if version == "0.174.0" {
                                assert_eq!(p["includedThreadIds"], json!([target]));
                                assert_eq!(p["limit"], 1);
                            } else {
                                assert!(p.get("includedThreadIds").is_none());
                            }
                            if version == "0.168.0" && p["cursor"].is_null() {
                                json!({"data":[],"nextCursor":"next-page"})
                            } else if checking_child || in_account {
                                json!({"data":[agent(target,owner)],"nextCursor":null})
                            } else {
                                json!({"data":[],"nextCursor":null})
                            }
                        }
                        method => anyhow::bail!("Unexpected request {method:?}"),
                    };
                    ws.send(Message::text(
                        json!({"id":req["id"],"result":result}).to_string(),
                    ))
                    .await?;
                    if req["method"] == "thread/list"
                        && p["parentThreadId"] == root.to_string()
                        && result["nextCursor"].is_null()
                    {
                        break;
                    }
                }
            }
            anyhow::Ok(())
        });
        assert!(pair.available(&path).await?);
        assert!(!pair.available(&path).await?);
        assert!(pair.available(&path).await.is_err());
        daemon.await??;
        Ok(())
    }
}
