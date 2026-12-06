use super::BrowserTab;
use super::DaemonError;
use super::DaemonRpc;
use super::auto_answer_control::check_membership;
use super::catalog_membership::AccountLookup;
use anyhow::Context;
use anyhow::ensure;
use codex_app_server_protocol::ThreadGoal;
use codex_app_server_protocol::ThreadGoalStatus;
use codex_app_server_protocol::rpc::JSONRPCRequest;
use codex_protocol::ThreadId;
use codex_protocol::protocol::validate_thread_goal_objective;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use std::collections::HashSet;
use std::path::Path;
use std::path::PathBuf;
use std::time::Duration;

pub(super) const CHANGED: &str = "The goal changed. Review its current state and try again.";
pub(super) const SELECT: &str = "Open a writable saved session to change its goal.";

const MAX_SAFE_BROWSER_INTEGER: i64 = (1 << 53) - 1;

pub(super) fn large_browser_budget(budget: Option<i64>) -> Option<String> {
    budget
        .filter(|n| *n > MAX_SAFE_BROWSER_INTEGER)
        .map(|n| n.to_string())
}

pub(super) fn browser_goal(goal: ThreadGoal) -> Value {
    let budget = large_browser_budget(goal.token_budget);
    let mut value = json!(goal);
    if let Some(budget) = budget {
        value["tokenBudget"] = Value::String(budget);
    }
    value
}

fn token_budget(value: &Value) -> Result<i64, &'static str> {
    let parsed = match value.as_str() {
        Some(text) => text.parse::<i64>().ok().filter(|n| n.to_string() == text),
        None => value.as_i64(),
    };
    parsed
        .filter(|n| *n > 0)
        .ok_or("Enter a whole token budget from 1 to 9223372036854775807.")
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Expected {
    created_at: i64,
    objective: String,
    status: ThreadGoalStatus,
}

enum Action {
    Create {
        objective: String,
        token_budget: Option<i64>,
    },
    Pause(Expected),
    Resume(Expected),
    Delete(Expected),
}

pub(super) struct Change {
    pub thread: ThreadId,
    parent: Option<String>,
    just_created: bool,
    cwd: PathBuf,
    action: Action,
}

pub(super) fn writable(tab: &BrowserTab, id: &str) -> bool {
    tab.account_attached
        && (tab.started_here || tab.account_lookup != AccountLookup::Unavailable)
        && tab
            .temporary_owner
            .as_ref()
            .is_none_or(|(child, _)| child != id)
        && tab.permission_thread(id).is_some_and(|t| !t.ephemeral)
}

impl Change {
    pub fn parse(req: &JSONRPCRequest, tab: &BrowserTab) -> Result<Self, &'static str> {
        let invalid = "Invalid goal action.";
        let params = req
            .params
            .as_ref()
            .and_then(Value::as_object)
            .ok_or(invalid)?;
        let budget = params.get("tokenBudget");
        if params.len() != 3 + usize::from(budget.is_some())
            || (budget.is_some() && params["action"] != "create")
        {
            return Err(invalid);
        }
        let id = params
            .get("threadId")
            .and_then(Value::as_str)
            .ok_or(invalid)?;
        let thread = ThreadId::from_string(id)
            .ok()
            .filter(|value| value.to_string() == id)
            .ok_or(invalid)?;
        if !writable(tab, id) {
            return Err(SELECT);
        }
        let expected = || {
            serde_json::from_value::<Expected>(params.get("expected").ok_or(invalid)?.clone())
                .map_err(|_| invalid)
        };
        let action = match params.get("action").and_then(Value::as_str) {
            Some("create") => {
                let objective = params
                    .get("objective")
                    .and_then(Value::as_str)
                    .ok_or(invalid)?
                    .trim();
                validate_thread_goal_objective(objective)
                    .map_err(|_| "Enter a goal of 1 to 4,000 characters.")?;
                Action::Create {
                    objective: objective.to_owned(),
                    token_budget: budget.map(token_budget).transpose()?,
                }
            }
            Some("pause") => Action::Pause(expected()?),
            Some("resume") => Action::Resume(expected()?),
            Some("delete") => Action::Delete(expected()?),
            _ => return Err(invalid),
        };
        let selected = tab.permission_thread(id).ok_or(SELECT)?;
        Ok(Self {
            thread,
            parent: selected.attached_to.clone(),
            cwd: selected.cwd.clone(),
            just_created: tab.started_here,
            action,
        })
    }

    fn matches(&self, current: Option<&ThreadGoal>) -> bool {
        let Some(goal) = current else {
            return matches!(self.action, Action::Create { .. });
        };
        let expected = match &self.action {
            Action::Pause(e) if goal.status == ThreadGoalStatus::Active => e,
            Action::Resume(e)
                if matches!(
                    goal.status,
                    ThreadGoalStatus::Paused
                        | ThreadGoalStatus::Blocked
                        | ThreadGoalStatus::UsageLimited
                ) =>
            {
                e
            }
            Action::Delete(e) => e,
            _ => return false,
        };
        goal.thread_id == self.thread.to_string()
            && goal.created_at == expected.created_at
            && goal.objective == expected.objective
            && goal.status == expected.status
    }

    pub async fn prepare(&self, socket: &Path) -> anyhow::Result<DaemonRpc> {
        let mut peer =
            DaemonRpc::new_with_human_approval(socket, "codex_agents_web_goal", false).await?;
        if !self.just_created {
            match peer.account_lookup {
                AccountLookup::Indexed => {
                    check_membership(&mut peer, self.thread, self.parent.as_deref()).await?
                }
                AccountLookup::Paged => tokio::time::timeout(
                    Duration::from_secs(30),
                    self.check_paged_membership(&mut peer),
                )
                .await
                .context("Checking this session’s account took too long. Try again.")??,
                AccountLookup::Unavailable => {
                    anyhow::bail!("This daemon cannot verify the session’s account.")
                }
            }
        }
        let result = peer
            .call("thread/goal/get", json!({"threadId":self.thread}))
            .await
            .context("Could not read the goal from this daemon.")?;
        let current: Option<ThreadGoal> =
            serde_json::from_value(result.get("goal").context(CHANGED)?.clone())
                .context(CHANGED)?;
        ensure!(self.matches(current.as_ref()), CHANGED);
        Ok(peer)
    }

    async fn check_paged_membership(&self, peer: &mut DaemonRpc) -> anyhow::Result<()> {
        let thread = self.thread.to_string();
        let mut params = json!({"archived":false,"cwd":self.cwd,"useStateDbOnly":true,"currentAccountOnly":true,"limit":100,"modelProviders":[]});
        if let Some(parent) = &self.parent {
            params["attachedToThreadId"] = json!(parent);
        }
        for sources in [
            &[][..],
            &["cli", "vscode", "exec", "appServer", "subAgent", "unknown"][..],
        ] {
            params["sourceKinds"] = json!(sources);
            params["cursor"] = Value::Null;
            let mut cursors = HashSet::new();
            loop {
                let page = peer.call("thread/list", params.clone()).await?;
                let rows = page["data"]
                    .as_array()
                    .filter(|rows| rows.len() <= 100)
                    .context("Invalid session list.")?;
                if rows.iter().any(|row| {
                    row["id"] == thread
                        && row["attachedToThreadId"].as_str() == self.parent.as_deref()
                }) {
                    return Ok(());
                }
                let next = page.get("nextCursor").context("Invalid session cursor.")?;
                if next.is_null() {
                    break;
                }
                let cursor = next
                    .as_str()
                    .filter(|cursor| !cursor.is_empty())
                    .context("Invalid session cursor.")?;
                ensure!(
                    cursors.insert(cursor.to_owned()),
                    "Repeated session cursor."
                );
                params["cursor"] = json!(cursor);
            }
            if self.parent.is_some() {
                break;
            }
        }
        anyhow::bail!("This session is not in the active account’s saved session list.")
    }

    fn mutation(&self) -> (&'static str, Value) {
        let mut params = json!({"threadId":self.thread,"origin":"user"});
        match &self.action {
            Action::Create {
                objective,
                token_budget,
            } => {
                params["objective"] = json!(objective);
                params["status"] = json!("active");
                if let Some(budget) = token_budget {
                    params["tokenBudget"] = json!(budget);
                }
            }
            Action::Pause(_) => params["status"] = json!("paused"),
            Action::Resume(_) => params["status"] = json!("active"),
            Action::Delete(_) => return ("thread/goal/clear", params),
        }
        ("thread/goal/set", params)
    }

    pub async fn apply(&self, mut peer: DaemonRpc) -> anyhow::Result<Value> {
        let (method, params) = self.mutation();
        let result = peer.call(method, params).await.map_err(|error| {
            if let Some(native) = error.downcast_ref::<DaemonError>() {
                anyhow::Error::msg(native.message.clone())
            } else {
                error.context(
                    "Could not confirm the goal change. Check the current goal before trying again.",
                )
            }
        })?;
        if matches!(self.action, Action::Delete(_)) {
            ensure!(result["cleared"] == true, CHANGED);
            return Ok(json!({"goal":null}));
        }
        let goal: ThreadGoal = serde_json::from_value(result["goal"].clone()).context(CHANGED)?;
        ensure!(goal.thread_id == self.thread.to_string(), CHANGED);
        Ok(json!({"goal":browser_goal(goal)}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents_web::BrowserRequest;
    use crate::agents_web::client_message;
    use crate::agents_web::forward_daemon;
    use serde_json::from_value;

    fn rpc(
        tab: &mut BrowserTab,
        method: &str,
        params: Value,
    ) -> Result<Option<BrowserRequest>, String> {
        client_message(
            &json!({"id":1,"method":method,"params":params}).to_string(),
            tab,
            "/workspace",
        )
    }

    fn attach(tab: &mut BrowserTab, thread: ThreadId, direct: bool, ephemeral: bool) {
        rpc(tab, "initialize", json!({})).unwrap();
        assert!(forward_daemon(
            r#"{"id":1,"result":{"userAgent":"fixture/0.174.0"}}"#,
            tab
        ));
        rpc(tab, "thread/resume", json!({"threadId":thread})).unwrap();
        assert!(forward_daemon(&json!({"id":1,"result":{"thread":{"id":thread,"cwd":"/workspace","canAcceptDirectInput":direct,"ephemeral":ephemeral}}}).to_string(),tab));
    }

    #[test]
    fn only_writable_saved_session_accepts_a_scoped_goal_change() {
        let thread = ThreadId::new();
        let mut tab = BrowserTab::default();
        let create = json!({"threadId":thread,"action":"create","objective":"  Fix the list  "});
        let change = |tab: &mut BrowserTab, p: Value| rpc(tab, "web/goal/change", p);
        assert!(change(&mut tab, create.clone()).is_err());
        for (direct, ephemeral) in [(false, false), (true, true)] {
            attach(&mut tab, thread, direct, ephemeral);
            assert!(change(&mut tab, create.clone()).is_err());
        }
        attach(&mut tab, thread, true, false);
        let Some(BrowserRequest::Goal(_, op)) = change(&mut tab, create.clone()).unwrap() else {
            panic!("missing action")
        };
        assert!(op.matches(None));
        assert_eq!(
            op.mutation(),
            (
                "thread/goal/set",
                json!({"threadId":thread,"origin":"user","objective":"Fix the list","status":"active"})
            )
        );
        for (field, value) in [
            ("action", json!("set")),
            ("threadId", json!(ThreadId::new())),
            ("origin", json!("user")),
            ("status", json!("active")),
            ("objective", json!("  \n")),
            ("objective", json!("a".repeat(4001))),
        ] {
            let mut invalid = create.clone();
            invalid[field] = value;
            assert!(change(&mut tab, invalid).is_err());
        }
        tab.account_lookup = AccountLookup::Unavailable;
        assert!(!writable(&tab, &thread.to_string()));
        assert!(change(&mut tab, create.clone()).is_err());
        tab.started_here = true;
        assert!(change(&mut tab, create.clone()).is_ok());
        tab.temporary_owner = Some((thread.to_string(), ThreadId::new().to_string()));
        assert!(change(&mut tab, create.clone()).is_err());
        tab.temporary_owner = None;
        assert!(forward_daemon(
            r#"{"method":"account/updated","params":{}}"#,
            &mut tab
        ));
        assert!(change(&mut tab, create).is_err());
    }

    #[test]
    fn goal_changes_match_the_confirmed_goal_and_native_status_transitions() {
        let thread = ThreadId::new();
        let mut tab = BrowserTab::default();
        attach(&mut tab, thread, true, false);
        for state in [
            "active",
            "paused",
            "blocked",
            "usageLimited",
            "budgetLimited",
            "complete",
        ] {
            let expected = json!({"objective":"Fix the list","status":state,"createdAt":10});
            let current = json!({"threadId":thread,"createdAt":10,"updatedAt":12,"tokensUsed":12,"timeUsedSeconds":2,"tokenBudget":80,"objective":"Fix the list","status":state});
            for action in ["pause", "resume", "delete"] {
                let params = json!({"threadId":thread,"action":action,"expected":expected});
                let Some(BrowserRequest::Goal(_, change)) =
                    rpc(&mut tab, "web/goal/change", params.clone()).unwrap()
                else {
                    panic!("missing action")
                };
                assert!(!change.matches(None));
                let allowed = action == "delete"
                    || action == "pause" && state == "active"
                    || action == "resume" && matches!(state, "paused" | "blocked" | "usageLimited");
                assert_eq!(
                    change.matches(Some(&from_value(current.clone()).unwrap())),
                    allowed
                );
                let (native, mut arguments) = change.mutation();
                assert_eq!(arguments["origin"], "user");
                assert_eq!(arguments["threadId"], thread.to_string());
                if action == "delete" {
                    assert_eq!(native, "thread/goal/clear");
                } else {
                    assert_eq!(native, "thread/goal/set");
                    assert_eq!(
                        arguments.as_object_mut().unwrap().remove("status"),
                        Some(json!(if action == "pause" {
                            "paused"
                        } else {
                            "active"
                        }))
                    );
                }
                assert_eq!(arguments.as_object().unwrap().len(), 2);
                for (field, value) in [
                    ("threadId", json!(ThreadId::new())),
                    ("createdAt", json!(11)),
                    ("objective", json!("A different goal")),
                ] {
                    let mut newer = current.clone();
                    newer[field] = value;
                    assert!(!change.matches(Some(&from_value(newer).unwrap())));
                }
                let mut invalid = params;
                invalid["expected"]["unknown"] = json!(true);
                assert!(rpc(&mut tab, "web/goal/change", invalid).is_err());
            }
            let Some(BrowserRequest::Goal(_, create)) = rpc(
                &mut tab,
                "web/goal/change",
                json!({"threadId":thread,"action":"create","objective":"A new goal"}),
            )
            .unwrap() else {
                panic!("missing action")
            };
            assert!(!create.matches(Some(&from_value(current).unwrap())));
        }
    }

    #[test]
    fn create_forwards_only_a_positive_exact_token_budget() {
        let thread = ThreadId::new();
        let mut tab = BrowserTab::default();
        attach(&mut tab, thread, true, false);
        let create = json!({"threadId":thread,"action":"create","objective":"Finish the report"});
        for budget in [1, 9_007_199_254_740_991, 9_007_199_254_740_993, i64::MAX] {
            for value in [json!(budget), json!(budget.to_string())] {
                let mut request = create.clone();
                request["tokenBudget"] = value;
                let Some(BrowserRequest::Goal(_, change)) =
                    rpc(&mut tab, "web/goal/change", request).unwrap()
                else {
                    panic!("expected goal creation")
                };
                assert_eq!(change.mutation().1["tokenBudget"].as_i64(), Some(budget));
            }
        }
        for bad in [
            json!(null),
            json!(false),
            json!(0),
            json!(-1),
            json!(2.5),
            json!(i64::MAX as u64 + 1),
            json!("9223372036854775808"),
            json!("9e2"),
            json!("+1"),
            json!("01"),
            json!("0"),
            json!(" 1"),
            json!(""),
        ] {
            let mut request = create.clone();
            request["tokenBudget"] = bad;
            assert!(rpc(&mut tab, "web/goal/change", request).is_err());
        }
        let expected = json!({"createdAt":1,"objective":"Finish the report","status":"active"});
        for action in ["pause", "resume", "delete"] {
            let change =
                json!({"threadId":thread,"action":action,"expected":expected,"tokenBudget":"2"});
            assert!(rpc(&mut tab, "web/goal/change", change).is_err());
        }
    }
}
