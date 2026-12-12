use super::BrowserTab;
use super::DaemonError;
use super::DaemonRpc;
use super::auto_answer_control::check_membership;
use super::catalog_membership::AccountLookup;
use super::goal_objective;
use super::goal_objective::PreparedObjective;
use anyhow::Context;
use anyhow::ensure;
use codex_app_server_protocol::ThreadGoal;
use codex_app_server_protocol::ThreadGoalStatus;
use codex_app_server_protocol::rpc::JSONRPCRequest;
use codex_protocol::ThreadId;
use codex_protocol::protocol::validate_thread_goal_objective;
use codex_protocol::user_input::MAX_USER_INPUT_TEXT_CHARS;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use sha2::Digest;
use sha2::Sha256;
use std::collections::HashSet;
use std::path::Path;
use std::path::PathBuf;
use std::time::Duration;

pub(super) const CHANGED: &str = "The goal changed. Review its current state and try again.";
pub(super) const SELECT: &str = "Open a writable saved session to change its goal.";

const MAX_SAFE_BROWSER_INTEGER: i64 = (1 << 53) - 1;

pub(super) fn wide_token_counts(goal: &ThreadGoal) -> impl Iterator<Item = (&'static str, String)> {
    [
        ("tokenBudget", goal.token_budget),
        ("tokensUsed", Some(goal.tokens_used)),
    ]
    .into_iter()
    .filter_map(|(field, n)| {
        n.filter(|n| *n > MAX_SAFE_BROWSER_INTEGER)
            .map(|n| (field, n.to_string()))
    })
}

pub(super) fn browser_goal(goal: ThreadGoal) -> Value {
    let mut value = json!(goal);
    for (field, number) in wide_token_counts(&goal) {
        value[field] = Value::String(number);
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

fn edit_token_budget(value: &Value) -> Result<Option<i64>, &'static str> {
    match value {
        Value::Null => Ok(None),
        Value::String(_) => token_budget(value).map(Some),
        _ => Err("Expected a token budget as decimal text or null."),
    }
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
    ReadObjective(Expected),
    EditObjective {
        expected: Expected,
        text: String,
        revision: String,
    },
    EditBudget {
        expected: Expected,
        original: Option<i64>,
        budget: Option<i64>,
        resume: bool,
    },
}

pub(super) struct Change {
    pub thread: ThreadId,
    parent: Option<String>,
    just_created: bool,
    cwd: PathBuf,
    action: Action,
}

pub(super) enum Prepared {
    Read(Value),
    Write {
        peer: DaemonRpc,
        thread: ThreadId,
        method: &'static str,
        params: Value,
        objective: Option<PreparedObjective>,
    },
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
        let kind = params.get("action").and_then(Value::as_str);
        let fields = if kind == Some("editObjective") {
            5
        } else {
            3 + usize::from(budget.is_some())
        };
        if params.len() != fields {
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
        let action = match kind {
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
            Some("pause") if budget.is_none() => Action::Pause(expected()?),
            Some("resume") if budget.is_none() => Action::Resume(expected()?),
            Some("delete") if budget.is_none() => Action::Delete(expected()?),
            Some("readObjective") if budget.is_none() => Action::ReadObjective(expected()?),
            Some("editObjective") => {
                let text = params
                    .get("objective")
                    .and_then(Value::as_str)
                    .ok_or(invalid)?;
                if text.trim().is_empty() || text.chars().count() > MAX_USER_INPUT_TEXT_CHARS {
                    return Err("Enter an objective within the editor’s character limit.");
                }
                let revision = params
                    .get("revision")
                    .and_then(Value::as_str)
                    .filter(|s| {
                        s.len() == 64
                            && s.bytes()
                                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                    })
                    .ok_or(invalid)?;
                Action::EditObjective {
                    expected: expected()?,
                    text: text.to_owned(),
                    revision: revision.to_owned(),
                }
            }
            Some(kind @ ("editBudget" | "resumeWithBudget")) => {
                let mut prior = params.get("expected").cloned().ok_or(invalid)?;
                let original = prior
                    .as_object_mut()
                    .and_then(|fields| fields.remove("tokenBudget"))
                    .ok_or(invalid)?;
                let expected: Expected = serde_json::from_value(prior).map_err(|_| invalid)?;
                let budget = edit_token_budget(budget.ok_or(invalid)?)?;
                let resume = kind == "resumeWithBudget";
                if resume
                    && (expected.status != ThreadGoalStatus::BudgetLimited || budget.is_none())
                {
                    return Err(invalid);
                }
                Action::EditBudget {
                    expected,
                    original: edit_token_budget(&original)?,
                    budget,
                    resume,
                }
            }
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
            Action::Delete(e)
            | Action::ReadObjective(e)
            | Action::EditObjective { expected: e, .. } => e,
            Action::EditBudget {
                expected, original, ..
            } if *original == goal.token_budget => expected,
            _ => return false,
        };
        goal.thread_id == self.thread.to_string()
            && goal.created_at == expected.created_at
            && goal.objective == expected.objective
            && goal.status == expected.status
    }

    pub async fn prepare(mut self, socket: &Path) -> anyhow::Result<Prepared> {
        let (mut peer, init) =
            DaemonRpc::initialized(socket, "codex_agents_web_goal", false).await?;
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
        let current = self.current(&mut peer).await?;
        let mut objective = None;
        if matches!(
            self.action,
            Action::ReadObjective(_) | Action::EditObjective { .. }
        ) {
            let home = init["codexHome"]
                .as_str()
                .map(PathBuf::from)
                .filter(|p| p.is_absolute());
            let saved = current.context(CHANGED)?.objective;
            if let Action::EditObjective { revision, text, .. } = &mut self.action {
                let text = std::mem::take(text);
                let revision = std::mem::take(revision);
                objective = Some(
                    tokio::task::spawn_blocking(move || {
                        prepare_edit(home.as_deref(), &saved, &text, &revision)
                    })
                    .await??,
                );
                self.current(&mut peer).await?;
            } else {
                let view = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
                    let text = goal_objective::read_text(home.as_deref(), &saved)?;
                    let revision = objective_revision(&text);
                    Ok(json!({"objective":text,"revision":revision}))
                })
                .await??;
                self.current(&mut peer).await?;
                return Ok(Prepared::Read(view));
            }
        }
        let (method, params) = self
            .mutation(objective.as_ref().map(PreparedObjective::objective))
            .context(CHANGED)?;
        Ok(Prepared::Write {
            peer,
            thread: self.thread,
            method,
            params,
            objective,
        })
    }

    async fn current(&self, peer: &mut DaemonRpc) -> anyhow::Result<Option<ThreadGoal>> {
        let result = peer
            .call("thread/goal/get", json!({"threadId":self.thread}))
            .await
            .context("Could not read the goal from this daemon.")?;
        let current: Option<ThreadGoal> =
            serde_json::from_value(result.get("goal").context(CHANGED)?.clone())
                .context(CHANGED)?;
        ensure!(self.matches(current.as_ref()), CHANGED);
        if let Action::EditBudget {
            budget: Some(limit),
            resume: true,
            ..
        } = &self.action
            && let Some(goal) = &current
        {
            ensure!(
                *limit > goal.tokens_used,
                "The goal has used {} tokens. Enter a higher total to resume.",
                goal.tokens_used,
            );
        }
        Ok(current)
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

    fn mutation(&self, objective: Option<&str>) -> Option<(&'static str, Value)> {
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
            Action::Delete(_) => return Some(("thread/goal/clear", params)),
            Action::ReadObjective(_) => return None,
            Action::EditObjective { .. } => params["objective"] = json!(objective?),
            Action::EditBudget { budget, resume, .. } => {
                params["tokenBudget"] = json!(budget);
                if *resume {
                    params["status"] = json!("active");
                }
            }
        }
        Some(("thread/goal/set", params))
    }
}

fn objective_revision(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn prepare_edit(
    home: Option<&Path>,
    saved: &str,
    text: &str,
    revision: &str,
) -> anyhow::Result<PreparedObjective> {
    let original = goal_objective::read_text(home, saved)?;
    ensure!(objective_revision(&original) == revision, CHANGED);
    ensure!(text != original, "The objective is unchanged.");
    let prepared = goal_objective::prepare_text(home, text)?;
    ensure!(prepared.objective() != saved, "The objective is unchanged.");
    // Another editor may change the old file while the new attachment is being written.
    ensure!(goal_objective::read_text(home, saved)? == original, CHANGED);
    Ok(prepared)
}

impl Prepared {
    pub async fn apply(self) -> anyhow::Result<Value> {
        let (mut peer, thread, method, params, mut objective) = match self {
            Self::Read(value) => return Ok(value),
            Self::Write {
                peer,
                thread,
                method,
                params,
                objective,
            } => (peer, thread, method, params, objective),
        };
        if let Some(file) = &mut objective {
            file.retain_on_drop();
        }
        let result = match peer.call(method, params).await {
            Ok(result) => result,
            Err(error) => {
                if let Some(native) = error.downcast_ref::<DaemonError>() {
                    // An application error may follow a recorded user instruction referencing the file.
                    if matches!(native.code, -32602 | -32601)
                        && let Some(file) = objective
                    {
                        tokio::task::spawn_blocking(move || file.discard()).await??;
                    }
                    anyhow::bail!("{}", native.message);
                }
                return Err(error.context(
                    "Could not confirm the goal change. Check the current goal before trying again.",
                ));
            }
        };
        if method == "thread/goal/clear" {
            ensure!(result["cleared"] == true, CHANGED);
            return Ok(json!({"goal":null}));
        }
        let goal: ThreadGoal = serde_json::from_value(result["goal"].clone()).context(CHANGED)?;
        ensure!(goal.thread_id == thread.to_string(), CHANGED);
        if let Some(file) = objective {
            ensure!(goal.objective == file.objective(), CHANGED);
        }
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
    fn objective_edits_require_the_current_goal_and_change_only_its_text() {
        let thread = ThreadId::new();
        let mut tab = BrowserTab::default();
        attach(&mut tab, thread, true, false);
        for status in [
            "active",
            "paused",
            "blocked",
            "usageLimited",
            "budgetLimited",
            "complete",
        ] {
            let expected = json!({"objective":"Review","status":status,"createdAt":2});
            let mut current = json!({"threadId":thread,"objective":"Review","status":status,
                "createdAt":2,"updatedAt":20,"tokensUsed":900,"timeUsedSeconds":50,"tokenBudget":1000});
            let read = json!({"threadId":thread,"action":"readObjective","expected":expected});
            let edit = json!({"threadId":thread,"action":"editObjective","expected":expected,
                "objective":"Review both files","revision":"a".repeat(64)});
            for request in [&read, &edit] {
                let Some(BrowserRequest::Goal(_, change)) =
                    rpc(&mut tab, "web/goal/change", request.clone()).unwrap()
                else {
                    panic!("expected a scoped goal request")
                };
                assert!(change.matches(Some(&from_value(current.clone()).unwrap())));
                assert!(!change.matches(None));
                assert_eq!(change.mutation(None), None);
                if request == &edit {
                    assert_eq!(
                        change.mutation(Some("Review both files")),
                        Some((
                            "thread/goal/set",
                            json!({"threadId":thread,"origin":"user","objective":"Review both files"})
                        ))
                    );
                }
                let mut unexpected_budget = request.clone();
                unexpected_budget["tokenBudget"] = json!("2");
                assert!(rpc(&mut tab, "web/goal/change", unexpected_budget).is_err());
            }
            current["objective"] = json!("Another objective");
            let Some(BrowserRequest::Goal(_, change)) =
                rpc(&mut tab, "web/goal/change", edit.clone()).unwrap()
            else {
                panic!("expected a scoped goal edit")
            };
            assert!(!change.matches(Some(&from_value(current).unwrap())));
            for (field, value) in [
                ("objective", json!("  ")),
                ("revision", json!("not a revision")),
            ] {
                let mut invalid = edit.clone();
                invalid[field] = value;
                assert!(rpc(&mut tab, "web/goal/change", invalid).is_err());
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stale_or_unchanged_objective_never_reaches_native_set() -> anyhow::Result<()> {
        use futures::SinkExt;
        use futures::StreamExt;
        use tokio_tungstenite::tungstenite::Message;

        let thread = ThreadId::new();
        let expected = json!({"objective":"Review","status":"paused","createdAt":2});
        for (input, revision, expected_error, expected_reads) in [
            (
                "  Review\n".to_owned(),
                format!("{:x}", Sha256::digest("Review")),
                "unchanged",
                1,
            ),
            ("Updated".to_owned(), "a".repeat(64), CHANGED, 1),
            (
                "x".repeat(4001),
                format!("{:x}", Sha256::digest("Review")),
                CHANGED,
                2,
            ),
        ] {
            let mut tab = BrowserTab::default();
            attach(&mut tab, thread, true, false);
            let params = json!({"threadId":thread,"action":"editObjective","expected":expected,
                "objective":input,"revision":revision});
            let Some(BrowserRequest::Goal(_, change)) =
                rpc(&mut tab, "web/goal/change", params).unwrap()
            else {
                panic!("expected an edit")
            };
            let home = tempfile::tempdir()?;
            let directory = home.path().to_owned();
            let socket = directory.join("goal.sock");
            let listener = tokio::net::UnixListener::bind(&socket)?;
            let fake = tokio::spawn(async move {
                let (client, _) = listener.accept().await?;
                let mut peer = tokio_tungstenite::accept_async(client).await?;
                let mut reads = 0;
                while let Some(Ok(Message::Text(text))) = peer.next().await {
                    let q: Value = serde_json::from_str(&text)?;
                    let result = match q["method"].as_str() {
                        Some("initialize") => {
                            json!({"userAgent":"fixture/0.174.0","codexHome":directory})
                        }
                        Some("initialized") => continue,
                        Some("thread/list") => json!({"data":[{"id":thread}],"nextCursor":null}),
                        Some("thread/goal/get") => {
                            reads += 1;
                            if reads == 1 {
                                json!({"goal":{"threadId":thread,"objective":"Review","status":"paused",
                                    "createdAt":2,"updatedAt":20,"tokensUsed":50,"timeUsedSeconds":2}})
                            } else {
                                json!({"goal":null})
                            }
                        }
                        other => anyhow::bail!("unexpected method {other:?}"),
                    };
                    peer.send(Message::text(
                        json!({"id":q["id"],"result":result}).to_string(),
                    ))
                    .await?;
                }
                anyhow::Ok(reads)
            });
            let prepared = change.prepare(&socket).await;
            let error = prepared.err().context("expected the edit to be rejected")?;
            assert!(error.to_string().contains(expected_error), "{error}");
            assert_eq!(fake.await??, expected_reads);
            let attachments = home.path().join("attachments");
            assert!(!attachments.exists() || std::fs::read_dir(attachments)?.next().is_none());
        }
        Ok(())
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
            op.mutation(None).unwrap(),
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
                let (native, mut arguments) = change.mutation(None).unwrap();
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
                assert_eq!(
                    change.mutation(None).unwrap().1["tokenBudget"].as_i64(),
                    Some(budget)
                );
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

    #[test]
    fn existing_budget_edits_check_the_prior_value_and_preserve_other_fields() {
        let thread = ThreadId::new();
        let mut tab = BrowserTab::default();
        attach(&mut tab, thread, true, false);
        for status in [
            "active",
            "paused",
            "blocked",
            "usageLimited",
            "budgetLimited",
            "complete",
        ] {
            for previous in [None, Some(9_007_199_254_740_993_i64)] {
                let expected = json!({
                    "createdAt":1, "objective":"Finish", "status":status,
                    "tokenBudget":previous.map(|n| n.to_string())
                });
                let current = json!({
                    "threadId":thread,"createdAt":1,"updatedAt":20,"tokensUsed":25,
                    "timeUsedSeconds":3,"objective":"Finish","status":status,"tokenBudget":previous
                });
                for budget in [None, Some(i64::MAX)] {
                    let request = json!({"threadId":thread,"action":"editBudget",
                        "expected":expected,"tokenBudget":budget.map(|n|n.to_string())});
                    let Some(BrowserRequest::Goal(_, change)) =
                        rpc(&mut tab, "web/goal/change", request).unwrap()
                    else {
                        panic!("expected budget edit")
                    };
                    assert!(change.matches(Some(&from_value(current.clone()).unwrap())));
                    assert!(!change.matches(None));
                    let mut changed = current.clone();
                    changed["tokenBudget"] = json!(22);
                    assert!(!change.matches(Some(&from_value(changed).unwrap())));
                    assert_eq!(
                        change.mutation(None).unwrap().1,
                        json!({"threadId":thread,"origin":"user","tokenBudget":budget})
                    );
                }
                let resume = json!({"threadId":thread,"action":"resumeWithBudget","expected":expected,
                    "tokenBudget":i64::MAX.to_string()});
                if status == "budgetLimited" {
                    let Some(BrowserRequest::Goal(_, change)) =
                        rpc(&mut tab, "web/goal/change", resume).unwrap()
                    else {
                        panic!("expected budgeted resume")
                    };
                    assert!(change.matches(Some(&from_value(current).unwrap())));
                    assert_eq!(
                        change.mutation(None).unwrap().1,
                        json!({"threadId":thread,"origin":"user","tokenBudget":i64::MAX,"status":"active"})
                    );
                } else {
                    assert!(rpc(&mut tab, "web/goal/change", resume).is_err());
                }
            }
        }
    }

    #[test]
    fn edit_budget_requires_both_explicit_canonical_budget_fields() {
        let thread = ThreadId::new();
        let mut tab = BrowserTab::default();
        attach(&mut tab, thread, true, false);
        let request = json!({"threadId":thread,"action":"editBudget","tokenBudget":"120",
            "expected":{"createdAt":1,"objective":"Finish","status":"budgetLimited","tokenBudget":null}});
        for field in ["/expected/tokenBudget", "/tokenBudget"] {
            for bad in [
                json!(10),
                json!("010"),
                json!(false),
                json!("-2"),
                json!("9223372036854775808"),
            ] {
                let mut invalid = request.clone();
                *invalid.pointer_mut(field).unwrap() = bad;
                assert!(rpc(&mut tab, "web/goal/change", invalid).is_err());
            }
        }
        for key in ["expected", "tokenBudget"] {
            let mut invalid = request.clone();
            invalid.as_object_mut().unwrap().remove(key);
            assert!(rpc(&mut tab, "web/goal/change", invalid).is_err());
        }
        let mut missing = request.clone();
        missing["expected"]
            .as_object_mut()
            .unwrap()
            .remove("tokenBudget");
        assert!(rpc(&mut tab, "web/goal/change", missing).is_err());
        let mut extra = request.clone();
        extra["expected"]["tokensUsed"] = json!(25);
        assert!(rpc(&mut tab, "web/goal/change", extra).is_err());
        let mut resume = request;
        resume["action"] = json!("resumeWithBudget");
        resume["tokenBudget"] = Value::Null;
        assert!(rpc(&mut tab, "web/goal/change", resume).is_err());
    }
}
