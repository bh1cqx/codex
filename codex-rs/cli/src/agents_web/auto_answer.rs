//! Answers questions on a dedicated subscription for each enabled session.

use super::answer_choices::Run;
use super::answer_choices::{self};
use super::async_replies::Check;
use super::async_replies::Claim;
use super::async_replies::Phase;
use super::async_replies::Submission;
use super::async_replies::{self};
use super::*;
use codex_app_server_protocol::ToolRequestUserInputParams;
use codex_context_fragments::AnsweredQuestion;
use codex_context_fragments::ContextualUserFragment;
use codex_protocol::items::AsyncUserInputQuestion;
use serde_json::Value;
use std::collections::HashSet;
use tokio::task::AbortHandle;
use tokio::task::JoinHandle;
use tokio::task::JoinSet;

const CLIENT: &str = "codex_agents_web_auto_answer";

pub(super) fn start(state: Arc<WebState>) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut changes = state.auto_answers.subscribe();
        let mut active = HashMap::<ThreadId, (Run, AbortHandle)>::new();
        let mut workers = JoinSet::new();
        loop {
            let runs = changes.borrow_and_update().clone();
            active.retain(|id, (run, task)| {
                let keep = runs.get(id).is_some_and(|r| r.same_activation(run));
                if !keep {
                    task.abort();
                }
                keep
            });
            for (id, run) in runs {
                active.entry(id).or_insert_with(|| {
                    let activation = run.clone();
                    let state = Arc::clone(&state);
                    let task = workers.spawn(async move { watch(state, id, &activation).await });
                    (run, task)
                });
            }
            tokio::select! {
                change = changes.changed() => if change.is_err() { break; },
                _ = workers.join_next(), if !workers.is_empty() => (),
            }
        }
    })
}

async fn watch(state: Arc<WebState>, thread: ThreadId, activation: &Run) {
    let Some(worker) = state.admit_request() else {
        return;
    };
    let mut retry = Duration::from_secs(1);
    loop {
        let Ok(Some(mut run)) = state.auto_answers.get(thread) else {
            return;
        };
        if !activation.same_activation(&run) {
            return;
        }
        let connected = tokio::time::Instant::now();
        if let Err(error) = listen(&state, thread, &mut run, worker.task_tracker()).await {
            tracing::debug!(%thread, %error, "auto-answer subscription interrupted");
        }
        if connected.elapsed() >= Duration::from_secs(30) {
            retry = Duration::from_secs(1);
        }
        tokio::time::sleep(retry).await;
        retry = (retry * 2).min(Duration::from_secs(30));
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Question {
    call: String,
    index: usize,
    content: AsyncUserInputQuestion,
}

#[derive(Clone)]
struct Turn {
    id: String,
    status: String,
    questions: Vec<Question>,
    first_user: Option<Vec<String>>,
    first_client: Option<String>,
    receipts: HashSet<String>,
    answer_items: HashSet<String>,
}

impl Turn {
    fn from_wire(turn: &Value) -> Option<Self> {
        let mut view = Self {
            id: turn["id"].as_str()?.to_owned(),
            status: turn["status"].as_str()?.to_owned(),
            questions: Vec::new(),
            first_user: None,
            first_client: None,
            receipts: HashSet::new(),
            answer_items: HashSet::new(),
        };
        for item in turn["items"].as_array()? {
            view.observe(item);
        }
        Some(view)
    }

    fn observe(&mut self, item: &Value) -> bool {
        match item["type"].as_str() {
            Some("userMessage") => {
                if item["content"].as_array().is_some_and(|parts| {
                    parts.len() == 1 && parts[0]["text"] == AUTO_ANSWER_GUIDANCE
                }) {
                    return false;
                }
                let sources = async_replies::answer_sources(&item["content"]);
                if let Some(id) = item["id"].as_str().filter(|_| sources.is_some()) {
                    self.answer_items.insert(id.to_owned());
                }
                if let Some(id) = item["clientId"].as_str().filter(|_| sources.is_some()) {
                    self.receipts.insert(id.to_owned());
                }
                if sources.is_none() {
                    self.questions.clear();
                }
                if self.first_user.is_none() {
                    self.first_client = item["clientId"]
                        .as_str()
                        .filter(|_| sources.is_some())
                        .map(str::to_owned);
                    self.first_user = Some(sources.unwrap_or_default());
                }
                true
            }
            Some("agentMessage") => {
                if let (Some(call), Some(rows)) =
                    (item["id"].as_str(), item["questions"].as_array())
                {
                    if call.is_empty() {
                        return false;
                    }
                    let Ok(questions) = rows
                        .iter()
                        .cloned()
                        .map(serde_json::from_value::<AsyncUserInputQuestion>)
                        .collect::<Result<Vec<_>, _>>()
                    else {
                        return false;
                    };
                    self.questions.retain(|q| q.call != call);
                    self.questions.extend(questions.into_iter().enumerate().map(
                        |(index, content)| Question {
                            call: call.to_owned(),
                            index,
                            content,
                        },
                    ));
                    return true;
                }
                false
            }
            _ => false,
        }
    }

    fn running(&self) -> bool {
        self.status == "inProgress"
    }
    fn terminal(&self) -> bool {
        matches!(self.status.as_str(), "failed" | "interrupted")
    }
}

fn set_run(state: &WebState, thread: ThreadId, run: &mut Run, next: Run) -> anyhow::Result<()> {
    anyhow::ensure!(
        state
            .auto_answers
            .replace(thread, run, Some(next.clone()))?,
        "Auto-answer settings changed."
    );
    *run = next;
    Ok(())
}

fn input_request(
    thread: ThreadId,
    turn: &Turn,
    client: &str,
    rows: &[Value],
) -> Option<Submission> {
    let (start, end) = AnsweredQuestion::type_markers();
    let text = format!("{start}\n{}\n{end}", json!(rows));
    if text.chars().count() > codex_protocol::user_input::MAX_USER_INPUT_TEXT_CHARS {
        return None;
    }
    let mut params = json!({"threadId":thread,"webQuestionTurnId":turn.id,"clientUserMessageId":client,"input":[{"type":"text","text":text}]});
    let method = if turn.running() {
        params["expectedTurnId"] = json!(turn.id);
        "turn/steer"
    } else {
        "turn/start"
    };
    Submission::from_request(
        &serde_json::from_value(json!({"id":client,"method":method,"params":params})).ok()?,
    )
}

struct Prepared {
    request: Option<Submission>,
    claims: Vec<AnswerPreflight>,
    client: String,
    waiting: bool,
    retry: bool,
    recorded: bool,
}

/// Reserve each row before checking history, so a manual answer to one row leaves its siblings eligible.
async fn prepare(
    state: Arc<WebState>,
    thread: ThreadId,
    turn: Turn,
    legacy: bool,
    run: Run,
) -> anyhow::Result<Prepared> {
    let client = ThreadId::new().to_string();
    let mut ready = Prepared {
        request: None,
        claims: Vec::new(),
        client: client.clone(),
        waiting: false,
        retry: false,
        recorded: false,
    };
    if turn.questions.is_empty() && run.dispatch.is_none() {
        return Ok(ready);
    }
    let mut peer = DaemonRpc::new_with_human_approval(&state.socket, CLIENT, false).await?;
    let mut rows = Vec::new();
    for q in turn.questions.iter().filter(|_| run.dispatch.is_none()) {
        let identity = json!(["request_user_input_async", q.call, q.index]).to_string();
        let answer = answer_choices::asynchronous(&q.content);
        let title = &q.content.title;
        let end = title.floor_char_boundary(title.len().min(512));
        let row = json!({"questionItemId":identity,"question":title[..end].replace(['\r','\n']," "),"answer":answer.as_deref().unwrap_or("pending")});
        let Some(one) = input_request(thread, &turn, &client, std::slice::from_ref(&row)) else {
            ready.waiting = true;
            continue;
        };
        let claim = answer.and_then(|_| state.answers.reserve(&one.keys).ok());
        let reservation = claim.map(|claim| AnswerPreflight {
            service: Arc::clone(&state),
            claim: Some(claim),
        });
        match async_replies::check_with_peer(&mut peer, &one, legacy).await? {
            Check::Open => match reservation {
                Some(reservation) => {
                    rows.push(row);
                    ready.claims.push(reservation);
                }
                None => {
                    ready.waiting = true;
                    ready.retry |= state.answers.recorded_claim(&one.keys).is_some();
                }
            },
            Check::Missing => anyhow::bail!("Question history has not caught up with this turn."),
            Check::Answered => (),
        }
    }
    if !rows.is_empty() || run.dispatch.is_some() {
        anyhow::ensure!(
            answer_choices::read_owner(&mut peer).await? == run.owner,
            "The active account changed."
        );
        if !turn.running() && run.dispatch.is_none() {
            match peer
                .call("thread/queue/list", json!({"threadId":thread,"limit":1}))
                .await
            {
                Ok(page)
                    if !page["data"]
                        .as_array()
                        .context("Missing queued messages.")?
                        .is_empty() =>
                {
                    ready.waiting = true;
                    return Ok(ready);
                }
                Ok(_) => (),
                Err(error)
                    if error.downcast_ref::<DaemonError>().is_some_and(|e| {
                        e.code == -32601 || e.message == "user message queue is unavailable"
                    }) =>
                {
                    ()
                }
                Err(error) => return Err(error),
            }
        }
        let page = peer
            .call(
                "thread/turns/list",
                json!({"threadId":thread,"limit":1,"sortDirection":"desc","itemsView":"full"}),
            )
            .await?;
        let latest = Turn::from_wire(&page["data"][0]).context("Missing source turn.")?;
        anyhow::ensure!(
            turn.id == latest.id
                && turn.status == latest.status
                && turn.questions == latest.questions
                && (run.dispatch.is_some() || turn.answer_items == latest.answer_items),
            "The question or active turn changed."
        );
        if let Some(dispatch) = &run.dispatch {
            anyhow::ensure!(
                latest.receipts.contains(dispatch),
                "Waiting for the saved answer."
            );
            ready.recorded = true;
        } else {
            ready.request = input_request(thread, &turn, &client, &rows);
            ready.waiting |= ready.request.is_none();
        }
    }
    Ok(ready)
}

fn waiting_for_person(status: &Value) -> bool {
    status["activeFlags"].as_array().is_some_and(|flags| {
        flags
            .iter()
            .any(|f| f == "waitingOnApproval" || f == "waitingOnUserInput")
    })
}

struct Outgoing {
    id: RequestId,
    claims: Vec<Claim>,
}

struct Session {
    thread: ThreadId,
    latest: Option<Turn>,
    previous: Option<Turn>,
    waiting: bool,
    goal: Option<i64>,
    sent: Option<Outgoing>,
}

#[derive(Debug, PartialEq, Eq)]
enum Step {
    Wait,
    Check,
    Finish,
    Reconnect,
}

fn active_goal(goal: &Value, thread: ThreadId) -> Option<i64> {
    (goal["threadId"] == thread.to_string() && goal["status"] == "active")
        .then(|| goal["createdAt"].as_i64())
        .flatten()
}

impl Session {
    fn plan(&self, state: &WebState, run: &mut Run) -> anyhow::Result<Step> {
        if run.goal_created_at.is_some() && run.goal_created_at != self.goal {
            return Ok(Step::Finish);
        }
        let Some(turn) = &self.latest else {
            return Ok(Step::Wait);
        };
        let baseline =
            run.turn_id.is_none() && run.baseline.as_ref() == Some(&turn.id) && !turn.running();
        if baseline && (turn.terminal() || turn.questions.is_empty()) {
            return Ok(Step::Wait);
        }
        if turn.terminal() {
            return Ok(Step::Finish);
        }
        if !turn.running() && turn.status != "completed" {
            return Ok(Step::Wait);
        }
        if let Some(target) = &run.turn_id
            && target != &turn.id
        {
            let continues_goal = run.goal_created_at.is_some() && self.goal == run.goal_created_at;
            let answered_previous = self.previous.as_ref().is_some_and(|old| {
                old.id == *target
                    && turn.first_user.as_ref().is_some_and(|calls| {
                        !calls.is_empty()
                            && calls
                                .iter()
                                .all(|call| old.questions.iter().any(|q| &q.call == call))
                    })
            });
            let own_reply = run.dispatch.is_some() && run.dispatch == turn.first_client;
            if !continues_goal && !own_reply && !answered_previous {
                // turn/started precedes its first user item. Wait to identify the new turn.
                return Ok(if turn.first_user.is_some() || !turn.running() {
                    Step::Finish
                } else {
                    Step::Wait
                });
            }
        }
        if !baseline {
            let mut next = run.clone();
            next.turn_id = Some(turn.id.clone());
            next.goal_created_at = self.goal;
            if next != *run {
                set_run(state, self.thread, run, next)?;
            }
        }
        if run
            .dispatch
            .as_ref()
            .is_some_and(|id| !turn.receipts.contains(id))
        {
            // A lost acknowledgement may follow an accepted write.
            return Ok(
                if !turn.running() && turn.questions.is_empty() && self.goal.is_none() {
                    Step::Finish
                } else {
                    Step::Wait
                },
            );
        }
        Ok(Step::Check)
    }

    fn on_turn(&mut self, method: &str, turn: &Value) -> Step {
        let Some(new) = Turn::from_wire(turn) else {
            return Step::Wait;
        };
        if let Some(t) = &mut self.latest
            && t.id == new.id
        {
            t.status = new.status;
            for item in turn["items"].as_array().into_iter().flatten() {
                t.observe(item);
            }
        } else if method == "turn/started" {
            self.previous = self.latest.replace(new);
        } else {
            return Step::Wait;
        }
        Step::Check
    }

    async fn receive(
        &mut self,
        state: &Arc<WebState>,
        run: &mut Run,
        peer: &mut DaemonRpc,
        raw: &str,
        tasks: &TaskTracker,
    ) -> anyhow::Result<Step> {
        let env: DaemonEnvelope = serde_json::from_str(raw)?;
        let Some(method) = env.method else {
            if self
                .sent
                .as_ref()
                .is_some_and(|s| Some(&s.id) == env.id.as_ref())
            {
                let delivered = self.sent.take().expect("matched outgoing answer");
                let reply: Value = serde_json::from_str(raw)?;
                let code = reply["error"]["code"].as_i64();
                for claim in &delivered.claims {
                    state.answers.settle_reply(claim, code);
                }
                if matches!(code, Some(-32602..=-32600 | -32001)) {
                    let mut next = run.clone();
                    next.dispatch = None;
                    set_run(state, self.thread, run, next)?;
                    return Ok(Step::Reconnect);
                }
            }
            return Ok(Step::Wait);
        };
        if !matches!(
            method,
            "account/updated"
                | "thread/goal/updated"
                | "thread/goal/cleared"
                | "thread/reverted"
                | "thread/archived"
                | "thread/deleted"
                | "thread/closed"
                | "thread/queue/changed"
                | "thread/status/changed"
                | "turn/started"
                | "turn/completed"
                | "item/completed"
                | "item/tool/requestUserInput"
        ) {
            return Ok(Step::Wait);
        }
        let msg: Value = serde_json::from_str(raw)?;
        let p = &msg["params"];
        if method == "account/updated" && !workspace_routing_ready(p) {
            return Ok(Step::Finish);
        }
        if p["threadId"] != self.thread.to_string() {
            return Ok(Step::Wait);
        }
        let action = match method {
            "thread/archived" | "thread/deleted" | "thread/reverted" => Step::Finish,
            "thread/closed" => Step::Reconnect,
            "thread/goal/updated" | "thread/goal/cleared" => {
                let was = self.goal;
                self.goal = active_goal(&p["goal"], self.thread);
                if was.is_some() && was != self.goal {
                    Step::Finish
                } else {
                    Step::Check
                }
            }
            "thread/queue/changed" => Step::Check,
            "thread/status/changed" => {
                let flag = waiting_for_person(&p["status"]);
                if flag == self.waiting {
                    Step::Wait
                } else {
                    self.waiting = flag;
                    Step::Check
                }
            }
            "turn/started" | "turn/completed" => self.on_turn(method, &p["turn"]),
            "item/completed" => {
                if let Some((thread, turn, item, keys)) = async_replies::recorded_item(raw) {
                    for key in keys {
                        if let Some(claim) =
                            state.answers.recorded_claim(std::slice::from_ref(&key))
                        {
                            let service = Arc::clone(state);
                            let turn = turn.clone();
                            let item = item.clone();
                            tasks.spawn(async move {
                                if let Ok(confirmed) = async_replies::verify_recorded(
                                    &service.socket,
                                    thread,
                                    &turn,
                                    &item,
                                    claim,
                                )
                                .await
                                {
                                    service.answers.release(&confirmed);
                                }
                            });
                        }
                    }
                }
                if self
                    .latest
                    .as_mut()
                    .is_some_and(|turn| p["turnId"] == turn.id && turn.observe(&p["item"]))
                {
                    Step::Check
                } else {
                    Step::Wait
                }
            }
            "item/tool/requestUserInput" => {
                if let (Some(id), Some(turn), Ok(params)) = (
                    env.id,
                    self.latest.as_ref(),
                    serde_json::from_value::<ToolRequestUserInputParams>(p.clone()),
                ) && turn.running()
                    && params.turn_id == turn.id
                    && self.plan(state, run)? == Step::Check
                    && run.turn_id.as_ref() == Some(&turn.id)
                    && let Some(answer) = answer_choices::native(&params)
                    && state.auto_answers.get(self.thread)?.as_ref() == Some(run)
                {
                    peer.socket
                        .send(DaemonMessage::text(
                            json!({"id":id,"result":answer}).to_string(),
                        ))
                        .await?;
                }
                Step::Wait
            }
            _ => Step::Wait,
        };
        Ok(action)
    }

    async fn submit(
        &mut self,
        state: &WebState,
        run: &mut Run,
        peer: &mut DaemonRpc,
        mut ready: Prepared,
    ) -> anyhow::Result<Step> {
        let Some(turn) = self.latest.as_ref() else {
            return Ok(Step::Wait);
        };
        if ready.recorded {
            let mut next = run.clone();
            next.dispatch = None;
            set_run(state, self.thread, run, next)?;
            self.sent = None;
            return Ok(Step::Check);
        }
        if let Some(request) = ready.request {
            let mut next = run.clone();
            next.dispatch = Some(ready.client);
            next.turn_id = Some(turn.id.clone());
            next.goal_created_at = self.goal;
            set_run(state, self.thread, run, next)?;
            let claims = ready
                .claims
                .iter_mut()
                .map(|reservation| {
                    let claim = reservation.claim.take().expect("reserved question");
                    state.answers.phase(&claim, Phase::Sent);
                    claim
                })
                .collect();
            self.sent = Some(Outgoing {
                id: request.id,
                claims,
            });
            peer.socket
                .send(DaemonMessage::text(request.message))
                .await?;
        } else if ready.retry {
            return Ok(Step::Reconnect);
        } else if !ready.waiting {
            if !turn.running() && run.turn_id.is_some() && self.goal.is_none() {
                return Ok(Step::Finish);
            }
            if turn.running() && !self.waiting && !run.guided {
                let mut next = run.clone();
                next.guided = true;
                set_run(state, self.thread, run, next)?;
                let msg = json!({"id":"auto-guidance","method":"turn/steer","params":{"threadId":self.thread,"expectedTurnId":turn.id,"input":[{"type":"text","text":AUTO_ANSWER_GUIDANCE}]}});
                peer.socket
                    .send(DaemonMessage::text(msg.to_string()))
                    .await?;
            }
        }
        Ok(Step::Wait)
    }
}

async fn listen(
    state: &Arc<WebState>,
    thread: ThreadId,
    run: &mut Run,
    tasks: &TaskTracker,
) -> anyhow::Result<()> {
    let mut peer = DaemonRpc::new_with_human_approval(&state.socket, CLIENT, false).await?;
    if answer_choices::read_owner(&mut peer).await? != run.owner {
        state.auto_answers.finish(thread, run)?;
        return Ok(());
    }
    let snapshot = peer.call("thread/resume",json!({"threadId":thread,"excludeTurns":true,"initialTurnsPage":{"limit":2,"sortDirection":"desc","itemsView":"full"}})).await;
    let snapshot = match snapshot {
        Err(error)
            if error.downcast_ref::<DaemonError>().is_some_and(|e| {
                e.message.contains("is archived") || e.message.contains("thread not found")
            }) =>
        {
            state.auto_answers.finish(thread, run)?;
            return Ok(());
        }
        result => result?,
    };
    let metadata = &snapshot["thread"];
    anyhow::ensure!(
        metadata["id"] == thread.to_string(),
        "Unexpected resumed session."
    );
    if metadata["ephemeral"] != false || metadata["canAcceptDirectInput"] != true {
        state.auto_answers.finish(thread, run)?;
        return Ok(());
    }
    // Read ownership again without consuming requests replayed after the resume response.
    let mut verifier = DaemonRpc::new_with_human_approval(&state.socket, CLIENT, false).await?;
    if answer_choices::read_owner(&mut verifier).await? != run.owner {
        state.auto_answers.finish(thread, run)?;
        return Ok(());
    }
    super::auto_answer_control::check_membership(
        &mut verifier,
        thread,
        metadata["attachedToThreadId"].as_str(),
    )
    .await?;
    let goal = match verifier
        .call("thread/goal/get", json!({"threadId":thread}))
        .await
    {
        Ok(result) => active_goal(&result["goal"], thread),
        Err(error)
            if error
                .downcast_ref::<DaemonError>()
                .is_some_and(|e| e.code == -32601 || e.message == "goals feature is disabled") =>
        {
            None
        }
        Err(error) => return Err(error),
    };
    drop(verifier);
    let legacy = metadata["historyMode"] == "legacy";
    let turns = snapshot["initialTurnsPage"]["data"]
        .as_array()
        .context("Missing initial turns page.")?;
    let mut session = Session {
        thread,
        latest: turns
            .first()
            .map(|t| Turn::from_wire(t).context("Invalid current turn."))
            .transpose()?,
        previous: turns.get(1).and_then(Turn::from_wire),
        waiting: waiting_for_person(&metadata["status"]),
        goal,
        sent: None,
    };
    drop(snapshot);
    let mut work = JoinSet::new();
    let mut dirty = true;
    let mut revision = 0u64;
    loop {
        let step = tokio::select! {
            biased;
            frame = peer.socket.next() => match frame.transpose()? {
                Some(DaemonMessage::Text(raw)) => session.receive(state,run,&mut peer,&raw,tasks).await?,
                None | Some(DaemonMessage::Close(_)) => Step::Reconnect,
                _ => Step::Wait,
            },
            Some(done) = work.join_next(), if !work.is_empty() => {
                let (version, prepared) = done?;
                if version==revision {session.submit(state,run,&mut peer,prepared?).await?} else {Step::Wait}
            }
            _ = std::future::ready(()), if dirty && work.is_empty() => {
                dirty = false;
                match session.plan(state,run)? {
                    Step::Check => {
                        let service=Arc::clone(state);
                        let turn=session.latest.clone().expect("confirmed current turn");
                        let run=run.clone();
                        work.spawn(async move {(revision, prepare(service,thread,turn,legacy,run).await)});
                        Step::Wait
                    }
                    step => step,
                }
            }
        };
        match step {
            Step::Check => {
                dirty = true;
                revision = revision.wrapping_add(1);
            }
            Step::Finish => {
                state.auto_answers.finish(thread, run)?;
                break;
            }
            Step::Reconnect => break,
            Step::Wait => (),
        }
    }
    Ok(())
}

#[cfg(all(unix, test))]
#[path = "auto_answer_tests.rs"]
mod tests;
