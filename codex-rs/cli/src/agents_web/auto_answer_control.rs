use super::BrowserTab;
use super::DaemonRpc;
use super::WebState;
use super::answer_choices;
use super::answer_choices::Run;
use anyhow::Context;
use anyhow::ensure;
use codex_app_server_protocol::RequestId;
use codex_app_server_protocol::rpc::JSONRPCRequest;
use codex_protocol::ThreadId;
use serde_json::Value;
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;

pub(super) struct Operation {
    pub thread: ThreadId,
    enabled: Option<bool>,
    pub parent: Option<String>,
    pub just_created: bool,
}

pub(super) fn writable(tab: &BrowserTab, thread: ThreadId) -> bool {
    tab.account_attached
        && tab
            .permission_thread(&thread.to_string())
            .is_some_and(|t| !t.ephemeral)
}

pub(super) fn error(id: &RequestId, message: &str) -> String {
    json!({"id":id,"error":{"code":-32000,"message":message}}).to_string()
}

impl Operation {
    pub(super) fn parse(req: &JSONRPCRequest) -> Option<Self> {
        let params = req.params.as_ref()?.as_object()?;
        let id = params.get("threadId")?.as_str()?;
        let thread = ThreadId::from_string(id).ok()?;
        let enabled = match req.method.as_str() {
            "web/autoAnswer/get" if params.len() == 1 => None,
            "web/autoAnswer/set" if params.len() == 2 => Some(params.get("enabled")?.as_bool()?),
            _ => return None,
        };
        (thread.to_string() == id).then_some(Self {
            thread,
            enabled,
            parent: None,
            just_created: false,
        })
    }

    pub(super) async fn prepare(
        self,
        state: &Arc<WebState>,
        cached_owner: Option<String>,
    ) -> anyhow::Result<Change> {
        let thread = self.thread;
        let service = Arc::clone(state);
        let stored =
            tokio::task::spawn_blocking(move || service.auto_answers.get(thread)).await??;
        if self.enabled.is_none()
            && let Some(owner) = cached_owner
        {
            return Ok(Change {
                thread,
                owner,
                action: Action::Read,
            });
        }
        let mut peer = DaemonRpc::new_with_human_approval(
            &state.socket,
            "codex_agents_web_auto_answer_settings",
            false,
        )
        .await?;
        let owner = answer_choices::read_owner(&mut peer).await?;
        let current = stored.filter(|run| run.owner == owner);
        let action = match (self.enabled, current) {
            (Some(false), Some(run)) => Action::Disable(run),
            (Some(true), None) => {
                if !self.just_created {
                    check_membership(&mut peer, thread, self.parent.as_deref()).await?;
                }
                let page = peer.call("thread/turns/list", json!({"threadId":thread,"limit":1,"sortDirection":"desc","itemsView":"notLoaded"})).await;
                let run = match page {
                    Ok(page) => initial_run(&page, owner.clone())?,
                    Err(_) if self.just_created => Run::armed(owner.clone(), None),
                    Err(e) => return Err(e),
                };
                Action::Enable(run)
            }
            _ => Action::Read,
        };
        Ok(Change {
            thread,
            owner,
            action,
        })
    }
}

pub(super) async fn check_membership(
    peer: &mut DaemonRpc,
    thread: ThreadId,
    parent: Option<&str>,
) -> anyhow::Result<()> {
    ensure!(
        peer.account_lookup == super::catalog_membership::AccountLookup::Indexed,
        "This daemon does not support account-scoped session lookup."
    );
    let mut params = json!({"includedThreadIds":[thread],"archived":false,"useStateDbOnly":true,"currentAccountOnly":true,"limit":1,"modelProviders":[]});
    if let Some(parent) = parent {
        params["attachedToThreadId"] = json!(parent);
    }
    for sources in [
        &[][..],
        &["cli", "vscode", "exec", "appServer", "subAgent", "unknown"][..],
    ] {
        params["sourceKinds"] = json!(sources);
        let page = peer.list_thread_metadata(params.clone()).await?;
        let rows = page["data"]
            .as_array()
            .context("Could not verify session ownership.")?;
        ensure!(
            page.get("nextCursor").is_some_and(Value::is_null) && rows.len() <= 1,
            "Incomplete session lookup."
        );
        if let [row] = rows.as_slice() {
            ensure!(
                row["id"].as_str() == Some(thread.to_string().as_str())
                    && row["attachedToThreadId"].as_str() == parent,
                "The daemon returned a different session."
            );
            return Ok(());
        }
        if parent.is_some() {
            break;
        }
    }
    anyhow::bail!("This session is not in the active account’s saved session list.")
}

fn initial_run(page: &Value, owner: String) -> anyhow::Result<Run> {
    let turns = page["data"]
        .as_array()
        .context("The session’s current turn is unavailable.")?;
    ensure!(
        turns.len() <= 1,
        "The daemon returned an unexpected turn page."
    );
    let Some(turn) = turns.first() else {
        return Ok(Run::armed(owner, None));
    };
    let id = turn["id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .context("The current turn has no ID.")?
        .to_owned();
    match turn["status"].as_str() {
        Some("inProgress") => Ok(Run::new(owner, Some(id))),
        Some("completed" | "failed" | "interrupted") => Ok(Run::armed(owner, Some(id))),
        _ => anyhow::bail!("The current turn’s status is unavailable."),
    }
}

enum Action {
    Read,
    Enable(Run),
    Disable(Run),
}
pub(super) struct Change {
    pub thread: ThreadId,
    owner: String,
    action: Action,
}
pub(super) struct View {
    pub thread: ThreadId,
    pub owner: String,
    enabled: bool,
}

impl Change {
    pub(super) async fn apply(
        self,
        state: Arc<WebState>,
        tasks: &tokio_util::task::TaskTracker,
    ) -> anyhow::Result<View> {
        let thread = self.thread;
        match self.action {
            Action::Read => (),
            Action::Enable(run) => {
                tokio::task::spawn_blocking(move || state.auto_answers.enable(thread, run))
                    .await??;
            }
            Action::Disable(run) => {
                let service = Arc::clone(&state);
                let removed = tokio::task::spawn_blocking(move || {
                    let Some(current) = service.auto_answers.get(thread)? else {
                        return anyhow::Ok(None);
                    };
                    if current.same_activation(&run)
                        && service.auto_answers.disable(thread, &current)?
                    {
                        Ok(Some(current))
                    } else {
                        Ok(None)
                    }
                })
                .await??;
                if let Some(current) = removed
                    && current.guided
                    && current.turn_id.is_some()
                {
                    tasks.spawn(async move {
                        let _ = withdraw_guidance(&state, thread, &current).await;
                    });
                }
            }
        }
        Ok(View {
            thread,
            owner: self.owner,
            enabled: false,
        })
    }
}

async fn withdraw_guidance(
    state: &Arc<WebState>,
    thread: ThreadId,
    run: &Run,
) -> anyhow::Result<()> {
    let mut peer = DaemonRpc::new_with_human_approval(
        &state.socket,
        "codex_agents_web_auto_answer_settings",
        false,
    )
    .await?;
    if answer_choices::read_owner(&mut peer).await? == run.owner
        && !state
            .auto_answers
            .subscribe()
            .borrow()
            .contains_key(&thread)
    {
        // The native precondition prevents a late Off notice from starting or steering another turn.
        peer.call("turn/steer",json!({"threadId":thread,"expectedTurnId":run.turn_id,"input":[{"type":"text","text":"Auto-answer is off. The earlier auto-answer instruction has ended. Ask me directly when you need a decision."}]})).await?;
    }
    Ok(())
}

impl View {
    pub(super) fn value(&self) -> Value {
        json!({"threadId":self.thread,"enabled":self.enabled})
    }
    pub(super) fn sync(&mut self, runs: &HashMap<ThreadId, Run>) -> bool {
        let enabled = runs
            .get(&self.thread)
            .is_some_and(|run| self.owner == run.owner);
        std::mem::replace(&mut self.enabled, enabled) != enabled
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents_web::BrowserRequest;
    use crate::agents_web::client_message;
    use crate::agents_web::forward_daemon;

    #[cfg(unix)]
    #[tokio::test]
    async fn idle_restart_waits_for_guidance_withdrawal_after_the_browser_leaves()
    -> anyhow::Result<()> {
        let home = tempfile::tempdir()?;
        let path = home.path().join("daemon.sock");
        let listener = tokio::net::UnixListener::bind(&path)?;
        let state = Arc::new(WebState::new(
            &path,
            1,
            "fixture",
            home.path(),
            home.path(),
        )?);
        let thread = ThreadId::new();
        let mut run = Run::new("owner".into(), Some("active".into()));
        run.guided = true;
        let run = state.auto_answers.enable(thread, run)?;
        let connection = state.admit_request().context("browser connection")?;
        Change {
            thread,
            owner: run.owner.clone(),
            action: Action::Disable(run),
        }
        .apply(Arc::clone(&state), connection.task_tracker())
        .await?;
        drop(connection);
        assert!(state.auto_answers.get(thread)?.is_none());
        let (peer, _) = listener.accept().await?;
        assert!(!state.close_if_idle());
        drop(peer);
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !state.close_if_idle() {
                tokio::task::yield_now().await;
            }
        })
        .await?;
        Ok(())
    }

    #[test]
    fn auto_answer_only_controls_the_verified_writable_saved_attachment() -> anyhow::Result<()> {
        let thread = ThreadId::new();
        let other = ThreadId::new();
        let mut tab = BrowserTab::default();
        let request = |method: &str, params: Value| {
            json!({"id":1,"method":method,"params":params}).to_string()
        };
        let set =
            |id: ThreadId| request("web/autoAnswer/set", json!({"threadId":id,"enabled":true}));
        assert!(client_message(&set(thread), &mut tab, "/workspace").is_err());
        for (writable, ephemeral) in [(true, false), (false, false), (true, true)] {
            client_message(
                &request("thread/resume", json!({"threadId":thread})),
                &mut tab,
                "/workspace",
            )
            .map_err(anyhow::Error::msg)?;
            assert!(client_message(&set(thread), &mut tab, "/workspace").is_err());
            assert!(forward_daemon(&json!({"id":1,"result":{"thread":{"id":thread,"cwd":"/workspace","ephemeral":ephemeral,"canAcceptDirectInput":writable}}}).to_string(),&mut tab));
            assert_eq!(
                matches!(
                    client_message(&set(thread), &mut tab, "/workspace"),
                    Ok(Some(BrowserRequest::AutoAnswer(_, _)))
                ),
                writable && !ephemeral
            );
            assert!(client_message(&set(other), &mut tab, "/workspace").is_err());
            for invalid in [
                json!({"threadId":thread}),
                json!({"threadId":thread,"enabled":"true"}),
                json!({"threadId":thread,"enabled":true,"owner":"claimed"}),
                json!({"threadId":"none","enabled":true}),
            ] {
                assert!(
                    client_message(
                        &request("web/autoAnswer/set", invalid),
                        &mut tab,
                        "/workspace"
                    )
                    .is_err()
                );
            }
        }
        Ok(())
    }

    #[test]
    fn finished_turns_are_baselines_and_in_progress_turns_are_watched() -> anyhow::Result<()> {
        let owner = "owner".to_string();
        let latest = |status| json!({"data":[{"id":"t","status":status}]});
        for status in ["failed", "completed", "interrupted"] {
            let run = initial_run(&latest(status), owner.clone())?;
            assert_eq!(run.baseline.as_deref(), Some("t"));
            assert!(run.turn_id.is_none());
        }
        assert_eq!(
            initial_run(&latest("inProgress"), owner.clone())?
                .turn_id
                .as_deref(),
            Some("t")
        );
        assert!(
            initial_run(&json!({"data":[]}), owner.clone())?
                .turn_id
                .is_none()
        );
        assert!(initial_run(&latest("unexpected"), owner).is_err());
        Ok(())
    }

    #[test]
    fn a_watch_shows_only_an_activation_owned_by_its_verified_account() {
        let thread = ThreadId::new();
        let mut view = View {
            thread,
            owner: "first".into(),
            enabled: false,
        };
        let mut runs = HashMap::from([(thread, Run::armed("second".into(), None))]);
        assert!(!view.sync(&runs));
        runs.insert(thread, Run::armed("first".into(), None));
        assert!(view.sync(&runs));
        assert_eq!(view.value()["enabled"], true);
        assert!(!view.sync(&runs));
        runs.clear();
        assert!(view.sync(&runs));
        assert_eq!(view.value()["enabled"], false);
    }
}
