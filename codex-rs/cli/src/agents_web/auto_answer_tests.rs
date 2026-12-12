use super::*;
use tokio::net::UnixListener;
use tokio::sync::broadcast;
use tokio::sync::mpsc;
use tokio::sync::watch;

struct Daemon {
    home: tempfile::TempDir,
    state: Arc<WebState>,
    thread: ThreadId,
    requests: mpsc::UnboundedReceiver<Value>,
    events: broadcast::Sender<Value>,
    turns: watch::Sender<Vec<Value>>,
    goal: watch::Sender<Value>,
    queued: watch::Sender<bool>,
    server: JoinHandle<()>,
}

impl Daemon {
    fn new(turn: Value) -> anyhow::Result<Self> {
        let home = tempfile::tempdir()?;
        let path = home.path().join("daemon.sock");
        let listener = UnixListener::bind(&path)?;
        let thread = ThreadId::new();
        let state = Arc::new(WebState::new(
            &path,
            8765,
            "fixture",
            home.path(),
            home.path(),
        )?);
        let (out, requests) = mpsc::unbounded_channel();
        let (events, _) = broadcast::channel::<Value>(32);
        let (turns, _) = watch::channel(vec![turn]);
        let (goal, _) = watch::channel(Value::Null);
        let (queued, _) = watch::channel(false);
        let queue = queued.clone();
        let publisher = events.clone();
        let fixtures = turns.clone();
        let goals = goal.clone();
        let server = tokio::spawn(async move {
            let mut peers = JoinSet::new();
            while let Ok((socket, _)) = listener.accept().await {
                let events = publisher.subscribe();
                let turns = fixtures.subscribe();
                let goal = goals.subscribe();
                let out = out.clone();
                peers.spawn(serve_peer(
                    socket,
                    thread,
                    events,
                    turns,
                    goal,
                    queue.subscribe(),
                    out,
                ));
            }
        });
        Ok(Self {
            home,
            state,
            thread,
            requests,
            events,
            turns,
            goal,
            queued,
            server,
        })
    }

    fn owner() -> String {
        format!(
            "{:x}",
            Sha256::digest(json!(["apiKey", "", ""]).to_string().as_bytes())
        )
    }

    // Seed through one service and restore the run through another, with no browser relay.
    fn restore(&mut self, run: Run) -> anyhow::Result<JoinHandle<()>> {
        self.state.auto_answers.enable(self.thread, run)?;
        self.state = Arc::new(WebState::new(
            &self.home.path().join("daemon.sock"),
            8765,
            "fixture",
            self.home.path(),
            self.home.path(),
        )?);
        Ok(start(Arc::clone(&self.state)))
    }

    async fn next(&mut self, method: &str) -> anyhow::Result<Value> {
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(msg) = self.requests.recv().await {
                if msg["method"] == method || (method == "reply" && msg.get("result").is_some()) {
                    return Ok(msg);
                }
                anyhow::ensure!(
                    !matches!(msg["method"].as_str(), Some("turn/start" | "turn/steer"))
                        && msg.get("result").is_none(),
                    "unexpected write {msg}"
                );
            }
            anyhow::bail!("mock closed")
        })
        .await?
    }

    fn emit(&self, method: &str, params: Value) {
        self.events
            .send(json!({"method":method,"params":params}))
            .expect("listener");
    }

    async fn disabled(&self) -> anyhow::Result<()> {
        tokio::time::timeout(
            Duration::from_secs(5),
            self.state
                .auto_answers
                .subscribe()
                .wait_for(|m| !m.contains_key(&self.thread)),
        )
        .await??;
        Ok(())
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn serve_peer(
    socket: UnixStream,
    thread: ThreadId,
    mut events: broadcast::Receiver<Value>,
    turns: watch::Receiver<Vec<Value>>,
    goal: watch::Receiver<Value>,
    queue: watch::Receiver<bool>,
    out: mpsc::UnboundedSender<Value>,
) -> anyhow::Result<()> {
    let mut ws = tokio_tungstenite::accept_async(socket).await?;
    let mut attached = false;
    loop {
        tokio::select! {
            frame=ws.next()=>{
                let Some(DaemonMessage::Text(raw))=frame.transpose()? else {return Ok(())};
                let msg:Value=serde_json::from_str(&raw)?;
                let p=&msg["params"];
                let id=msg["id"].clone();
                let source=turns.borrow().clone();
                let result=match msg["method"].as_str() {
                    Some("initialize")=>{assert_ne!(p["capabilities"]["requiredHumanApproval"],true);json!({"userAgent":"codex/0.174.0"})}
                    Some("initialized")=>continue,
                    Some("account/read")=>json!({"account":{"type":"apiKey"},"requiresOpenaiAuth":true}),
                    Some("thread/list")=>{
                        assert_eq!(p["currentAccountOnly"],true);
                        assert_eq!(p["includedThreadIds"],json!([thread]));
                        json!({"data":[{"id":thread,"ephemeral":false,"attachedToThreadId":null}],"nextCursor":null})
                    }
                    Some("thread/queue/list")=>if *queue.borrow(){json!({"data":[{"id":"queued-human-prompt"}]})} else {json!({"data":[]})},
                    Some("thread/goal/get")=>json!({"goal":*goal.borrow()}),
                    Some("thread/resume")=>{
                        assert_eq!(p["threadId"],thread.to_string());
                        attached=true;
                        json!({"thread":{"id":thread,"ephemeral":false,"canAcceptDirectInput":true,"historyMode":"paginated","status":{"type":"active","activeFlags":["waitingOnUserInput"]}},"initialTurnsPage":{"data":source}})
                    }
                    Some("thread/turns/list")=>json!({"data":source.iter().take(1).collect::<Vec<_>>() }),
                    Some("thread/searchOccurrences")=>json!({"data":[],"nextCursor":null}),
                    Some("thread/items/read")=>{
                        let matches=source.iter().filter(|t| t["id"]==p["turnId"]).flat_map(|turn|turn["items"].as_array().into_iter().flatten()).filter(|item|p["itemIds"].as_array().unwrap().contains(&item["id"])).map(|item|json!({"turnId":p["turnId"],"item":item})).collect::<Vec<_>>();
                        json!({"data":matches})
                    }
                    _=>{out.send(msg)?;continue;}
                };
                ws.send(DaemonMessage::text(json!({"id":id,"result":result}).to_string())).await?;
                out.send(msg)?;
            }
            Ok(event)=events.recv(),if attached=>{
                if event=="disconnect" {ws.close(None).await?;return Ok(());}
                ws.send(DaemonMessage::text(event.to_string())).await?;
            }
        }
    }
}

fn turn(id: &str, status: &str, items: Vec<Value>) -> Value {
    json!({"id":id,"status":status,"items":items})
}
fn question(id: &str, thread: ThreadId) -> Value {
    json!({"id":id,"method":"item/tool/requestUserInput","params":{"threadId":thread,"turnId":"active","itemId":"call","questions":[{"id":"layout","header":"Layout","question":"Which layout?","options":[{"label":"List","description":""},{"label":"Grid (Recommended)","description":""}]}]}})
}

#[tokio::test]
async fn restored_listener_answers_replayed_questions_after_socket_loss() -> anyhow::Result<()> {
    let mut d = Daemon::new(turn("active", "inProgress", vec![]))?;
    let task = d.restore(Run::new(Daemon::owner(), Some("active".into())))?;
    d.next("thread/resume").await?;
    d.events.send(json!("disconnect"))?;
    d.next("thread/resume").await?;
    let foreign = question("foreign", ThreadId::new());
    d.events.send(foreign)?;
    let mut approval = question("approval", d.thread);
    approval["params"]["questions"][0]["id"] = json!("mcp_tool_call_approval_7");
    d.events.send(approval)?;
    d.emit(
        "item/commandExecution/requestApproval",
        json!({"threadId":d.thread,"turnId":"active"}),
    );
    let mut secret = question("secret", d.thread);
    secret["params"]["questions"][0]["isSecret"] = json!(true);
    d.events.send(secret)?;
    d.events.send(question("ordinary", d.thread))?;
    let answer = d.next("reply").await?;
    assert_eq!(answer["id"], "ordinary");
    assert_eq!(
        answer["result"]["answers"]["layout"]["answers"][0],
        "Grid (Recommended)"
    );
    d.emit(
        "turn/completed",
        json!({"threadId":d.thread,"turn":turn("active","completed",vec![])}),
    );
    d.disabled().await?;
    task.abort();
    Ok(())
}

#[tokio::test]
async fn async_batch_starts_one_turn_and_survives_a_lost_acknowledgement() -> anyhow::Result<()> {
    let choices = json!({"id":"call","type":"agentMessage","delivery":"async","questions":[{"title":"Which layout?","options":["List","Grid (Recommended)"]},{"title":"Which color?","options":["Red","Blue"]}]});
    let source = turn("original", "completed", vec![choices]);
    let mut d = Daemon::new(source.clone())?;
    d.queued.send_replace(true);
    let task = d.restore(Run::armed(Daemon::owner(), Some("original".into())))?;
    d.next("thread/queue/list").await?;
    d.queued.send_replace(false);
    d.emit("thread/queue/changed", json!({"threadId":d.thread}));
    let submit = d.next("turn/start").await?;
    let content = submit["params"]["input"].clone();
    assert_eq!(
        async_replies::answer_sources(&content),
        Some(vec!["call".into(), "call".into()])
    );
    let client = submit["params"]["clientUserMessageId"].clone();
    assert_eq!(
        d.state
            .auto_answers
            .get(d.thread)?
            .unwrap()
            .dispatch
            .as_deref(),
        client.as_str()
    );
    let continued = turn(
        "continued",
        "inProgress",
        vec![json!({"id":"recorded","type":"userMessage","clientId":client,"content":content})],
    );
    d.turns.send_replace(vec![continued, source]);
    d.events.send(json!("disconnect"))?;
    d.next("thread/resume").await?;
    let mut rx = d.state.auto_answers.subscribe();
    let saved = tokio::time::timeout(
        Duration::from_secs(5),
        rx.wait_for(|r| {
            r.get(&d.thread).is_some_and(|run| {
                run.turn_id.as_deref() == Some("continued") && run.dispatch.is_none()
            })
        }),
    )
    .await??;
    drop(saved);
    d.emit(
        "turn/completed",
        json!({"threadId":d.thread,"turn":turn("continued","completed",vec![])}),
    );
    d.disabled().await?;
    while let Ok(msg) = d.requests.try_recv() {
        assert_ne!(msg["method"], "turn/start");
    }
    task.abort();
    Ok(())
}

#[tokio::test]
async fn goal_steps_stay_enabled_until_the_goal_is_complete() -> anyhow::Result<()> {
    let mut d = Daemon::new(turn("first", "inProgress", vec![]))?;
    d.goal
        .send_replace(json!({"threadId":d.thread,"status":"active","createdAt":3}));
    let task = d.restore(Run::new(Daemon::owner(), Some("first".into())))?;
    let mut rx = d.state.auto_answers.subscribe();
    drop(
        tokio::time::timeout(
            Duration::from_secs(5),
            rx.wait_for(|r| {
                r.get(&d.thread)
                    .is_some_and(|run| run.goal_created_at == Some(3))
            }),
        )
        .await??,
    );
    d.emit(
        "turn/completed",
        json!({"threadId":d.thread,"turn":turn("first","completed",vec![])}),
    );
    d.emit(
        "turn/started",
        json!({"threadId":d.thread,"turn":turn("second","inProgress",vec![])}),
    );
    drop(
        tokio::time::timeout(
            Duration::from_secs(5),
            rx.wait_for(|r| {
                r.get(&d.thread)
                    .is_some_and(|run| run.turn_id.as_deref() == Some("second"))
            }),
        )
        .await??,
    );
    d.emit(
        "thread/goal/updated",
        json!({"threadId":d.thread,"goal":{"threadId":d.thread,"createdAt":3,"status":"complete"}}),
    );
    d.disabled().await?;
    task.abort();
    Ok(())
}

#[tokio::test]
async fn idle_activation_guides_only_the_next_turn_and_off_stops_pending_questions()
-> anyhow::Result<()> {
    let mut d = Daemon::new(turn(
        "old",
        "completed",
        vec![
            json!({"id":"final","type":"agentMessage","text":"Done. Any questions?","phase":"final_answer"}),
        ],
    ))?;
    let run = Run::armed(Daemon::owner(), Some("old".into()));
    let task = d.restore(run.clone())?;
    d.next("thread/goal/get").await?;
    d.emit(
        "thread/status/changed",
        json!({"threadId":d.thread,"status":{"type":"active","activeFlags":[]}}),
    );
    d.emit(
        "turn/started",
        json!({"threadId":d.thread,"turn":turn("active","inProgress",vec![])}),
    );
    let steer = d.next("turn/steer").await?;
    assert_eq!(steer["params"]["expectedTurnId"], "active");
    assert_eq!(steer["params"]["input"][0]["text"], AUTO_ANSWER_GUIDANCE);
    assert!(d.state.auto_answers.disable(d.thread, &run)?);
    let _ = d.events.send(question("late", d.thread));
    d.disabled().await?;
    task.abort();
    while let Ok(msg) = d.requests.try_recv() {
        assert!(msg.get("result").is_none());
        assert_ne!(msg["method"], "turn/start");
    }
    Ok(())
}

#[test]
fn answers_only_typed_questions_after_final_prose_and_stops_at_a_new_human_message() {
    let source = json!({"id":"call","type":"agentMessage","questions":[{"title":"Which layout?","options":["Grid","List"]}]});
    for text in ["Which do you prefer?", "The work is complete."] {
        let final_answer =
            json!({"id":"done","type":"agentMessage","phase":"final_answer","text":text});
        let asked = Turn::from_wire(&turn(
            "t",
            "completed",
            vec![source.clone(), final_answer.clone()],
        ))
        .unwrap();
        assert_eq!(asked.questions.len(), 1);
        let finished = Turn::from_wire(&turn("t", "completed", vec![final_answer])).unwrap();
        assert!(finished.questions.is_empty());
    }
    let user = json!({"id":"next","type":"userMessage","content":[{"type":"text","text":"Skip that choice"}]});
    let newer = Turn::from_wire(&turn("t", "completed", vec![source, user])).unwrap();
    assert!(newer.questions.is_empty());
}

#[tokio::test]
async fn last_preflight_read_catches_a_manual_reply_before_its_notification() -> anyhow::Result<()>
{
    let question = json!({"id":"call","type":"agentMessage","questions":[{"title":"Which layout?","options":["List","Grid"]}]});
    let source = turn("current", "inProgress", vec![question.clone()]);
    let id = json!(["request_user_input_async", "call", 0]).to_string();
    let answer = AnsweredQuestion::new(&id, "Which layout?", "List")
        .render()
        .into_text()
        .unwrap();
    let manual =
        json!({"id":"manual","type":"userMessage","content":[{"type":"text","text":answer}]});
    let d = Daemon::new(turn("current", "inProgress", vec![question, manual]))?;
    // The index still returns no hits, while the later turn read already includes the manual reply.
    let error = prepare(
        Arc::clone(&d.state),
        d.thread,
        Turn::from_wire(&source).unwrap(),
        false,
        Run::new(Daemon::owner(), Some("current".into())),
    )
    .await
    .err()
    .context("stale answer was accepted")?;
    assert!(
        error
            .to_string()
            .contains("question or active turn changed")
    );
    assert!(!d.state.answers.has_claims());
    Ok(())
}
