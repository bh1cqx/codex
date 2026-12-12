use super::*;
use codex_context_fragments::AnsweredQuestion;
use codex_context_fragments::ContextualUserFragment;
use serde_json::Value;
use std::collections::HashSet;
use std::sync::Mutex;

#[derive(Clone, Hash, PartialEq, Eq)]
pub(super) struct Key {
    thread: ThreadId,
    call: String,
    index: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reply {
    question_item_id: String,
    question: String,
    answer: String,
}
fn replies(parts: &Value) -> Option<Vec<Reply>> {
    let mut content = parts
        .as_array()?
        .iter()
        .filter(|part| !matches!(part["type"].as_str(), Some("skill" | "mention")));
    let part = content.next()?;
    if content.next().is_some() || part["type"] != "text" {
        return None;
    }
    let text = part["text"].as_str()?.trim();
    let text = if text.starts_with("# Context from my IDE setup:\n") {
        text.rsplit_once("\n## My request for Codex:\n")?.1.trim()
    } else {
        text
    };
    let (start, end) = AnsweredQuestion::type_markers();
    let body = text.strip_prefix(start)?.strip_suffix(end)?.trim();
    let batch: Vec<Reply> = if body.starts_with('[') {
        serde_json::from_str(body).ok()?
    } else {
        vec![serde_json::from_str(body).ok()?]
    };
    (!batch.is_empty()
        && batch.iter().all(|r| {
            !r.question_item_id.is_empty()
                && r.question_item_id.len() <= 512
                && !r.answer.trim().is_empty()
        }))
    .then_some(batch)
}

fn identity(id: &str) -> Option<(String, usize)> {
    let (tool, call, index): (String, String, usize) = serde_json::from_str(id).ok()?;
    (tool == "request_user_input_async" && !call.is_empty()).then_some((call, index))
}

pub(super) fn answer_sources(parts: &Value) -> Option<Vec<String>> {
    Some(
        replies(parts)?
            .into_iter()
            .map(|r| identity(&r.question_item_id).map_or(r.question_item_id, |(call, _)| call))
            .collect(),
    )
}

pub(super) struct Submission {
    pub id: RequestId,
    pub thread: ThreadId,
    pub keys: Vec<Key>,
    pub message: String,
    origin_turn: Option<String>,
}
impl Submission {
    pub(super) fn from_request(req: &JSONRPCRequest) -> Option<Self> {
        if !matches!(req.method.as_str(), "turn/start" | "turn/steer") {
            return None;
        }
        let params = req.params.as_ref()?;
        let thread = ThreadId::from_string(params["threadId"].as_str()?).ok()?;
        let batch = replies(&params["input"])?;
        let keys: Option<Vec<_>> = batch
            .iter()
            .map(|r| {
                let (call, index) = identity(&r.question_item_id)?;
                Some(Key {
                    thread,
                    call,
                    index,
                })
            })
            .collect();
        let origin = params.get("webQuestionTurnId").map(Value::as_str);
        if matches!(origin, Some(None | Some("")))
            || (req.method == "turn/steer"
                && origin.is_some()
                && origin.flatten() != params["expectedTurnId"].as_str())
        {
            return None;
        }
        let mut native = req.clone();
        if let Some(params) = native.params.as_mut().and_then(Value::as_object_mut) {
            params.remove("webQuestionTurnId");
        }
        Some(Self {
            id: req.id.clone(),
            thread,
            keys: keys?,
            message: serde_json::to_string(&native).ok()?,
            origin_turn: params["webQuestionTurnId"]
                .as_str()
                .or_else(|| params["expectedTurnId"].as_str())
                .map(str::to_owned),
        })
    }
    pub(super) fn selected(&self, tab: &BrowserTab) -> bool {
        tab.opening.is_none()
            && tab.interactive_attachment
            && tab
                .thread
                .as_ref()
                .is_some_and(|t| t.id == self.thread.to_string() && t.direct_input != Some(false))
    }
}

#[derive(Default)]
pub(super) struct Claims(Mutex<HashMap<Key, (Arc<()>, Phase)>>);
pub(super) struct Claim {
    keys: Vec<Key>,
    owner: Arc<()>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Phase {
    Checking,
    Sent,
    Accepted,
}
impl Claims {
    pub(super) fn reserve(&self, keys: &[Key]) -> Result<Claim, Phase> {
        let owner = Arc::new(());
        let mut claims = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, phase)) = keys.iter().find_map(|k| claims.get(k)) {
            return Err(*phase);
        }
        for key in keys {
            claims.insert(key.clone(), (Arc::clone(&owner), Phase::Checking));
        }
        Ok(Claim {
            keys: keys.to_vec(),
            owner,
        })
    }
    pub(super) fn release(&self, claim: &Claim) {
        let mut claims = self.0.lock().unwrap_or_else(|e| e.into_inner());
        for key in &claim.keys {
            if claims
                .get(key)
                .is_some_and(|v| Arc::ptr_eq(&v.0, &claim.owner))
            {
                claims.remove(key);
            }
        }
    }
    pub(super) fn phase(&self, claim: &Claim, phase: Phase) {
        let mut claims = self.0.lock().unwrap_or_else(|e| e.into_inner());
        for key in &claim.keys {
            if let Some(v) = claims.get_mut(key)
                && Arc::ptr_eq(&v.0, &claim.owner)
            {
                v.1 = phase;
            }
        }
    }

    pub(super) fn settled(&self, outgoing: &mut HashMap<RequestId, Claim>, text: &str) {
        let Ok(envelope) = serde_json::from_str::<DaemonEnvelope>(text) else {
            return;
        };
        if envelope.method.is_none()
            && let Some(id) = envelope.id
            && let Some(claim) = outgoing.remove(&id)
        {
            // Other errors and lost acknowledgements may follow an accepted submission.
            #[derive(Deserialize)]
            struct ErrorReply {
                error: ErrorCode,
            }
            #[derive(Deserialize)]
            struct ErrorCode {
                code: i64,
            }
            let code = serde_json::from_str::<ErrorReply>(text)
                .ok()
                .map(|e| e.error.code);
            self.settle_reply(&claim, code);
        }
    }
    pub(super) fn settle_reply(&self, claim: &Claim, code: Option<i64>) {
        match code {
            Some(-32602..=-32600 | -32001) => self.release(claim),
            None => self.phase(claim, Phase::Accepted),
            _ => (),
        }
    }
    pub(super) fn recorded_claim(&self, keys: &[Key]) -> Option<Claim> {
        let claims = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let (owner, _) = keys.iter().find_map(|k| claims.get(k))?;
        let keys = keys
            .iter()
            .filter(|k| {
                claims
                    .get(*k)
                    .is_some_and(|(value, _)| Arc::ptr_eq(value, owner))
            })
            .cloned()
            .collect();
        Some(Claim {
            keys,
            owner: Arc::clone(owner),
        })
    }
    pub(super) fn has_claims(&self) -> bool {
        !self.0.lock().unwrap_or_else(|e| e.into_inner()).is_empty()
    }
    pub(super) fn forget_thread(&self, thread: ThreadId) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|k, _| k.thread != thread);
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Check {
    Open,
    Answered,
    Missing,
}

// Only native user-message envelopes and typed sources establish answer ownership.
struct History<'a> {
    keys: &'a [Key],
    expected_turn: Option<&'a str>,
    found: HashSet<Key>,
    answered: bool,
    whole: HashMap<String, HashSet<String>>,
}
impl<'a> History<'a> {
    fn new(keys: &'a [Key]) -> Self {
        Self {
            keys,
            expected_turn: None,
            found: HashSet::new(),
            answered: false,
            whole: HashMap::new(),
        }
    }
    fn item(&mut self, item: &Value, turn: Option<&str>) {
        if item["type"] == "userMessage"
            && let Some(batch) = replies(&item["content"])
        {
            for reply in batch {
                if let Some((call, index)) = identity(&reply.question_item_id) {
                    self.answered |= self
                        .keys
                        .iter()
                        .any(|k| k.call == call && k.index == index && !self.found.contains(k));
                } else if self.keys.iter().any(|k| k.call == reply.question_item_id) {
                    self.whole
                        .entry(reply.question_item_id)
                        .or_default()
                        .insert(reply.question);
                }
            }
        } else if item["type"] == "agentMessage"
            && let (Some(call), Some(questions)) =
                (item["id"].as_str(), item["questions"].as_array())
        {
            for key in self.keys {
                if key.call != call
                    || self
                        .expected_turn
                        .is_some_and(|expected| Some(expected) != turn)
                {
                    continue;
                }
                let Some(title) = questions
                    .get(key.index)
                    .and_then(|q| q["title"].as_str())
                    .filter(|s| !s.trim().is_empty())
                else {
                    continue;
                };
                self.found.insert(key.clone());
                self.answered |= self.whole.get(call).is_some_and(|titles| {
                    questions.len() == 1
                        || (titles.contains(title)
                            && questions.iter().filter(|q| q["title"] == title).count() == 1)
                });
            }
        }
    }
    fn status(&self) -> Check {
        if self.answered {
            Check::Answered
        } else if self.keys.iter().all(|k| self.found.contains(k)) {
            Check::Open
        } else {
            Check::Missing
        }
    }
}

pub(super) fn temporary(events: &[String], request: &Submission) -> Check {
    let mut history = History::new(&request.keys);
    history.expected_turn = request.origin_turn.as_deref();
    for event in events.iter().rev() {
        if !event.contains("item/completed") {
            continue;
        }
        if let Ok(note) = serde_json::from_str::<Value>(event)
            && note["method"] == "item/completed"
            && note["params"]["threadId"] == request.thread.to_string()
        {
            history.item(&note["params"]["item"], note["params"]["turnId"].as_str());
        }
        match history.status() {
            Check::Missing => (),
            status => return status,
        }
    }
    Check::Missing
}

fn rows(page: &Value) -> anyhow::Result<&[Value]> {
    page["data"]
        .as_array()
        .map(Vec::as_slice)
        .context("Missing native history page.")
}
fn cursor(page: &Value, seen: &mut HashSet<String>) -> anyhow::Result<Option<String>> {
    let Some(next) = page["nextCursor"].as_str() else {
        return Ok(None);
    };
    anyhow::ensure!(seen.insert(next.into()), "Repeated native history cursor.");
    Ok(Some(next.into()))
}

// Paginated user-message search strips the optional IDE prefix; the closing marker
// remains searchable even when an answer itself includes that prefix.
async fn indexed_answers(
    peer: &mut DaemonRpc,
    req: &Submission,
    history: &mut History<'_>,
) -> anyhow::Result<()> {
    let mut next = None;
    let mut seen = HashSet::new();
    loop {
        let page=peer.call("thread/searchOccurrences",json!({"threadId":req.thread,"searchTerm":AnsweredQuestion::type_markers().1,"limit":25,"cursor":next})).await?;
        let mut items = HashMap::<&str, HashSet<&str>>::new();
        for hit in rows(&page)? {
            items
                .entry(hit["turnId"].as_str().context("Missing turn ID.")?)
                .or_default()
                .insert(hit["itemId"].as_str().context("Missing message ID.")?);
        }
        for (turn, ids) in items {
            let messages = peer
                .call(
                    "thread/items/read",
                    json!({"threadId":req.thread,"turnId":turn,"itemIds":ids}),
                )
                .await?;
            for m in rows(&messages)? {
                if m["turnId"] == turn && m["item"]["type"] == "userMessage" {
                    history.item(&m["item"], Some(turn));
                }
            }
            if history.answered {
                return Ok(());
            }
        }
        next = cursor(&page, &mut seen)?;
        if next.is_none() {
            return Ok(());
        }
    }
}

pub(super) async fn check(path: &Path, req: &Submission, legacy: bool) -> anyhow::Result<Check> {
    let mut peer =
        DaemonRpc::new_with_human_approval(path, "codex_agents_web_questions", false).await?;
    check_with_peer(&mut peer, req, legacy).await
}

pub(super) async fn check_with_peer(
    peer: &mut DaemonRpc,
    req: &Submission,
    legacy: bool,
) -> anyhow::Result<Check> {
    let mut history = History::new(&req.keys);
    history.expected_turn = req.origin_turn.as_deref();
    if !legacy {
        indexed_answers(peer, req, &mut history).await?;
        if history.answered {
            return Ok(Check::Answered);
        }
        if let Some(turn) = &req.origin_turn {
            let ids: HashSet<_> = req.keys.iter().map(|k| &k.call).collect();
            let messages = peer
                .call(
                    "thread/items/read",
                    json!({"threadId":req.thread,"turnId":turn,"itemIds":ids}),
                )
                .await?;
            for m in rows(&messages)? {
                if m["turnId"] == *turn {
                    history.item(&m["item"], Some(turn));
                }
            }
            return Ok(history.status());
        }
    }
    // Earlier browser bundles send the native envelope without a source turn. Legacy
    // histories also lack an item index. Read turn headers and defer saved tool outputs.
    let mut next_turn = None;
    let mut turns_seen = HashSet::new();
    loop {
        let page=peer.call("thread/turns/list",json!({"threadId":req.thread,"limit":8,"sortDirection":"desc","itemsView":if legacy{"full"}else{"notLoaded"},"cursor":next_turn})).await?;
        for turn in rows(&page)? {
            let turn_id = turn["id"].as_str().context("Missing turn ID.")?;
            if legacy {
                for item in turn["items"]
                    .as_array()
                    .context("Missing turn items.")?
                    .iter()
                    .rev()
                {
                    history.item(item, Some(turn_id));
                }
            } else {
                let mut next = None;
                let mut seen = HashSet::new();
                loop {
                    let p=peer.call("thread/items/list",json!({"threadId":req.thread,"turnId":turn_id,"limit":32,"sortDirection":"desc","cursor":next,"deferOutput":{"commandExecution":true,"mcpToolCall":true}})).await?;
                    for m in rows(&p)? {
                        if m["turnId"] == turn_id {
                            history.item(&m["item"], Some(turn_id));
                        }
                    }
                    match history.status() {
                        Check::Missing => (),
                        status => return Ok(status),
                    }
                    next = cursor(&p, &mut seen)?;
                    if next.is_none() {
                        break;
                    }
                }
            }
            match history.status() {
                Check::Missing => (),
                status => return Ok(status),
            }
        }
        next_turn = cursor(&page, &mut turns_seen)?;
        if next_turn.is_none() {
            return Ok(Check::Missing);
        }
    }
}

// Only clear claims after finding the daemon's exact saved user item. Without that
// evidence an interrupted request may still be admitted by the native daemon.
pub(super) fn recorded_item(text: &str) -> Option<(ThreadId, String, String, Vec<Key>)> {
    if !text.contains("item/completed") || !text.contains("send_user_message_question_reply") {
        return None;
    }
    let note: Value = serde_json::from_str(text).ok()?;
    let p = &note["params"];
    if note["method"] != "item/completed" || p["item"]["type"] != "userMessage" {
        return None;
    }
    let thread = ThreadId::from_string(p["threadId"].as_str()?).ok()?;
    let keys = replies(&p["item"]["content"])?
        .into_iter()
        .filter_map(|r| identity(&r.question_item_id))
        .map(|(call, index)| Key {
            thread,
            call,
            index,
        })
        .collect();
    Some((
        thread,
        p["turnId"].as_str()?.into(),
        p["item"]["id"].as_str()?.into(),
        keys,
    ))
}
pub(super) async fn verify_recorded(
    path: &Path,
    thread: ThreadId,
    turn: &str,
    item: &str,
    mut claim: Claim,
) -> anyhow::Result<Claim> {
    let mut peer =
        DaemonRpc::new_with_human_approval(path, "codex_agents_web_questions", false).await?;
    let reply = peer
        .call(
            "thread/items/read",
            json!({"threadId":thread,"turnId":turn,"itemIds":[item]}),
        )
        .await?;
    let mut confirmed = HashSet::new();
    for m in rows(&reply)? {
        if m["turnId"] == turn
            && m["item"]["id"] == item
            && m["item"]["type"] == "userMessage"
            && let Some(batch) = replies(&m["item"]["content"])
        {
            for r in batch {
                if let Some((call, index)) = identity(&r.question_item_id) {
                    confirmed.insert(Key {
                        thread,
                        call,
                        index,
                    });
                }
            }
        }
    }
    claim.keys.retain(|k| confirmed.contains(k));
    Ok(claim)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn key(thread: ThreadId, index: usize) -> Key {
        Key {
            thread,
            call: "choice-call".into(),
            index,
        }
    }
    fn source() -> Value {
        json!({"type":"agentMessage","id":"choice-call","questions":[{"title":"Direction?"},{"title":"Period?"}]})
    }
    fn input(id: &str, title: &str) -> Value {
        let (start, end) = AnsweredQuestion::type_markers();
        let body = json!([{"questionItemId":id,"question":title,"answer":"First option"}]);
        json!({"type":"userMessage","content":[{"type":"text","text":format!("{start}\n{body}\n{end}")}]})
    }
    #[test]
    fn tagged_submissions_resolve_against_the_attached_owner_and_strip_web_hints()
    -> anyhow::Result<()> {
        let thread = ThreadId::default();
        let call = json!(["request_user_input_async", "choice-call", 0]).to_string();
        let user = input(&call, "Direction?");
        let req=json!({"id":4,"method":"turn/steer","params":{"threadId":thread,"expectedTurnId":"t","webQuestionTurnId":"t","input":user["content"]}}).to_string();
        let mut tab = BrowserTab::default();
        assert!(client_message(&req, &mut tab, "/fixture").is_err());
        tab.thread = Some(serde_json::from_value(
            json!({"id":thread,"cwd":"/fixture","canAcceptDirectInput":true}),
        )?);
        tab.interactive_attachment = true;
        let Some(BrowserRequest::AsyncAnswer(answer)) =
            client_message(&req, &mut tab, "/fixture").map_err(anyhow::Error::msg)?
        else {
            anyhow::bail!("missing guarded submission")
        };
        assert_eq!(answer.origin_turn.as_deref(), Some("t"));
        let native: Value = serde_json::from_str(&answer.message)?;
        assert!(native["params"].get("webQuestionTurnId").is_none());
        assert_eq!(native["params"]["expectedTurnId"], "t");
        assert_eq!(native["params"]["input"], user["content"]);
        tab.thread.as_mut().expect("selected").direct_input = Some(false);
        assert!(client_message(&req, &mut tab, "/fixture").is_err());
        Ok(())
    }

    #[test]
    fn confirmed_history_only_releases_the_owner_seen_before_rollback() {
        let claims = Claims::default();
        let thread = ThreadId::default();
        let keys = [key(thread, 0)];
        let sent = claims.reserve(&keys).expect("first");
        claims.phase(&sent, Phase::Sent);
        let recorded = claims.recorded_claim(&keys).expect("observed reply");
        claims.forget_thread(thread);
        let new = claims.reserve(&keys).expect("replacement");
        claims.release(&recorded);
        assert!(matches!(claims.reserve(&keys), Err(Phase::Checking)));
        claims.release(&new);
        assert!(claims.reserve(&keys).is_ok());
    }

    #[test]
    fn claims_exclude_simultaneous_writers_only_in_the_same_thread_and_question() {
        let owners = Arc::new(Claims::default());
        let gate = Arc::new(std::sync::Barrier::new(9));
        let thread = ThreadId::default();
        let tasks = (0..8)
            .map(|_| {
                let owners = Arc::clone(&owners);
                let gate = Arc::clone(&gate);
                std::thread::spawn(move || {
                    gate.wait();
                    owners.reserve(&[key(thread, 0)]).is_ok()
                })
            })
            .collect::<Vec<_>>();
        gate.wait();
        assert_eq!(
            tasks
                .into_iter()
                .map(|task| task.join().expect("writer"))
                .filter(|won| *won)
                .count(),
            1
        );
        assert!(owners.reserve(&[key(thread, 1)]).is_ok());
        assert!(owners.reserve(&[key(ThreadId::default(), 0)]).is_ok());
        assert!(owners.reserve(&[key(thread, 1), key(thread, 2)]).is_err());
        assert!(owners.reserve(&[key(thread, 2)]).is_ok());
    }
    #[test]
    fn only_definite_rejections_release_claims_and_orphaned_requests_stay_claimed() {
        let owners = Claims::default();
        let thread = ThreadId::default();
        for (i, (reply, retry)) in [
            (json!({"id":1,"error":{"code":-32602}}), true),
            (json!({"id":1,"error":{"code":-32603}}), false),
            (json!({"id":1,"result":{}}), false),
            (json!({"method":"item/completed","params":{}}), false),
        ]
        .into_iter()
        .enumerate()
        {
            let questions = [key(thread, i)];
            let claim = owners.reserve(&questions).expect("first writer");
            let mut outgoing = HashMap::from([(RequestId::Integer(1), claim)]);
            owners.settled(&mut outgoing, &reply.to_string());
            drop(outgoing);
            assert_eq!(owners.reserve(&questions).is_ok(), retry);
        }
        owners.forget_thread(thread);
        assert!(owners.reserve(&[key(thread, 2)]).is_ok());
    }
    #[test]
    fn history_matches_exact_items_and_indices_and_earlier_replies_do_not_answer_a_later_source() {
        let thread = ThreadId::default();
        let keys = [key(thread, 1)];
        let id = |idx| json!(["request_user_input_async", "choice-call", idx]).to_string();
        for (other, expected) in [
            (input(&id(0), "Direction?"), Check::Open),
            (input(&id(1), "Other client title"), Check::Answered),
            (input("choice-call", "Direction?"), Check::Open),
            (input("choice-call", "Period?"), Check::Answered),
            (input("another", "Period?"), Check::Open),
        ] {
            let mut h = History::new(&keys);
            h.item(&other, None);
            h.item(&source(), None);
            assert_eq!(h.status(), expected);
        }
        let mut h = History::new(&keys);
        h.item(&source(), None);
        h.item(&input(&id(1), "Period?"), None);
        assert_eq!(h.status(), Check::Open);
        let mut h = History::new(&keys);
        h.item(&json!({"type":"agentMessage","text":"Period?"}), None);
        assert_eq!(h.status(), Check::Missing);
    }
}
