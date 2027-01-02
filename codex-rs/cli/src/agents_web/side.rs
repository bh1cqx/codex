//! Open native side conversations only after their inherited-history boundary is ready.

use super::*;
use anyhow::ensure;
use codex_app_server_protocol::ThreadFirstPromptResponse;
use codex_app_server_protocol::ThreadLatestReplyResponse;
use codex_app_server_protocol::ThreadSideChatCountParams;
use codex_context_fragments::ContextualUserFragment;
use codex_context_fragments::SIDE_BOUNDARY_TITLE;
use codex_context_fragments::SideConversationPolicy;
use codex_protocol::models::ContentItem;
use codex_protocol::models::ResponseItem;
use codex_protocol::protocol::EventMsg;
use codex_protocol::protocol::HistoryPosition;
use codex_rollout::ResponseItemEnvelope;
use codex_rollout::RolloutItem;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;

#[path = "side_queue.rs"]
mod side_queue;
pub(super) const SOURCE: &str = "tui_side_chat";
const INVALID_RELATION: &str =
    "attachedToThreadId cannot be combined with parentThreadId or ancestorThreadId";

#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ParentSettings {
    pub(super) runtime_workspace_roots: Option<Vec<String>>,
    pub(super) service_tier: Option<String>,
}

impl ParentSettings {
    pub(super) fn update(&mut self, settings: &Value) {
        if let Some(tier) = settings.get("serviceTier") {
            self.service_tier = tier.as_str().map(str::to_owned);
        }
        if let Some(roots) = settings
            .get("runtimeWorkspaceRoots")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
        {
            self.runtime_workspace_roots = Some(roots);
        }
    }
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Mode {
    New,
    Reuse,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Open {
    thread_id: ThreadId,
    mode: Mode,
    side_thread_id: Option<ThreadId>,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum Read {
    Availability,
    List,
}

pub(super) enum Request {
    Read(Read, ThreadId),
    Open(Open),
    Archive { parent: ThreadId, child: ThreadId },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Resume {
    thread_id: ThreadId,
    side_thread_id: ThreadId,
    #[serde(default)]
    project_items: bool,
}

impl Resume {
    pub(super) fn open(&self) -> Request {
        Request::Open(Open {
            thread_id: self.thread_id,
            mode: Mode::Reuse,
            side_thread_id: Some(self.side_thread_id),
        })
    }

    pub(super) fn parent(&self) -> ThreadId {
        self.thread_id
    }

    pub(super) fn child(&self) -> ThreadId {
        self.side_thread_id
    }

    pub(super) fn request(&self, id: RequestId) -> JSONRPCRequest {
        resume_request(id, self.side_thread_id, self.project_items)
    }
}

pub(super) fn resume_request(
    id: RequestId,
    thread: ThreadId,
    project_items: bool,
) -> JSONRPCRequest {
    let mut page = json!({"limit": 1, "itemsView": "full", "sortDirection": "desc"});
    if project_items {
        page["webToolOutput"] = true.into();
        page["webSavedImages"] = true.into();
    }
    JSONRPCRequest {
        id,
        method: "thread/resume".into(),
        params: Some(json!({
            "threadId":thread, "excludeTurns":true, "initialTurnsPage":page
        })),
        trace: None,
    }
}

impl Request {
    pub(super) fn parse(method: &str, params: Option<&Value>) -> Option<Self> {
        let params = params?;
        match method {
            "web/sideConversation/availability" if params.as_object()?.len() == 1 => {
                let id = params["threadId"].as_str()?;
                let parent = ThreadId::from_string(id).ok()?;
                (parent.to_string() == id).then_some(Self::Read(Read::Availability, parent))
            }
            "web/sideConversation/list" if params.as_object()?.len() == 1 => Some(Self::Read(
                Read::List,
                ThreadId::from_string(params["threadId"].as_str()?).ok()?,
            )),
            "web/sideConversation/archive" if params.as_object()?.len() == 2 => {
                let parent = ThreadId::from_string(params["threadId"].as_str()?).ok()?;
                let child = ThreadId::from_string(params["sideThreadId"].as_str()?).ok()?;
                (parent != child).then_some(Self::Archive { parent, child })
            }
            "web/sideConversation/open" => {
                let open: Open = serde_json::from_value(params.clone()).ok()?;
                (open.side_thread_id.is_none() || open.mode == Mode::Reuse)
                    .then_some(Self::Open(open))
            }
            _ => None,
        }
    }

    pub(super) fn parent(&self) -> ThreadId {
        match self {
            Self::Read(_, id) => *id,
            Self::Open(open) => open.thread_id,
            Self::Archive { parent, .. } => *parent,
        }
    }
}

#[derive(Clone, Serialize)]
pub(super) struct Chat {
    pub(super) id: ThreadId,
    name: Option<String>,
    preview: String,
}

pub(super) enum ResultView {
    Reply(Value),
    Temporary(Temporary),
}

pub(super) struct Temporary {
    pub(super) parent: ThreadId,
    pub(super) id: ThreadId,
    pub(super) socket: WebSocketStream<UnixStream>,
    snapshot: Value,
    events: Vec<String>,
    bytes: usize,
    visible: bool,
    overflow: bool,
    active_turn: Option<Value>,
    updated_at: i64,
    queue: side_queue::Queue,
    preview: String,
    pub(super) requests: HashSet<RequestId>,
    approvals: HashMap<RequestId, (RequestId, String)>,
}

impl Temporary {
    pub(super) fn check_answer(
        &self,
        request: &super::async_replies::Submission,
    ) -> super::async_replies::Check {
        if self.visible && !self.overflow {
            super::async_replies::temporary(&self.events, request)
        } else {
            super::async_replies::Check::Missing
        }
    }
    pub(super) fn chat(&self) -> Chat {
        Chat {
            id: self.id,
            name: None,
            preview: self.preview.clone(),
        }
    }

    pub(super) fn recent_chat(&self) -> super::side_recent::Chat {
        super::side_recent::Chat {
            parent_id: self.parent,
            id: self.id,
            name: None,
            preview: self.preview.clone(),
            updated_at: self.updated_at,
            active: self.active_turn.is_some(),
            idle: self.active_turn.is_none() && self.snapshot["thread"]["status"]["type"] == "idle",
            storage: "temporary",
        }
    }

    pub(super) async fn disconnected(
        self,
        service: &WebState,
        tab: &mut BrowserTab,
        browser: &mut WebSocket,
    ) -> anyhow::Result<()> {
        tab.temporary_owner = None;
        for id in self.approvals.keys() {
            tab.pending.remove(id);
        }
        service.answers.forget_thread(self.id);
        self.forget_queue(browser).await?;
        for wire_id in self.requests {
            let id = tab.interrupted_read_id(&wire_id).unwrap_or(wire_id);
            browser
                .send(BrowserMessage::text(rpc_error(
                    Some(&id),
                    -32000,
                    "The temporary side conversation disconnected.",
                )))
                .await?;
        }
        let closed = json!({"method":"thread/closed","params":{"threadId":self.id}}).to_string();
        if let Some(message) = browser_daemon_message(&closed, tab, false) {
            browser
                .send(BrowserMessage::text(message.into_owned()))
                .await?;
        }
        Ok(())
    }

    pub(super) fn record(&mut self, text: &str) {
        // A temporary fork has no rollout. Retain only its visible post-boundary frames on this connection.
        if self.overflow {
            return;
        }
        if self.bytes + text.len() > 16 * 1024 * 1024 || self.events.len() >= 65536 {
            self.overflow = true;
            self.events.clear();
            return;
        }
        self.bytes += text.len();
        self.events.push(text.to_owned());
    }

    pub(super) async fn outgoing(
        &mut self,
        message: &str,
        tab: &mut BrowserTab,
        browser: &mut WebSocket,
    ) -> anyhow::Result<bool> {
        let value: Value = serde_json::from_str(message)?;
        let method = value["method"].as_str();
        let id = value
            .get("id")
            .and_then(|v| serde_json::from_value::<RequestId>(v.clone()).ok());
        if method.is_none() {
            if let Some((native, _)) = id.as_ref().and_then(|id| self.approvals.remove(id)) {
                let mut reply = value;
                reply["id"] = json!(native);
                self.socket
                    .send(DaemonMessage::text(reply.to_string()))
                    .await?;
                return Ok(true);
            }
            return Ok(false);
        }
        if value["params"]["threadId"] != self.id.to_string() {
            return Ok(false);
        }
        let Some(id) = id else { return Ok(false) };
        if matches!(&id, RequestId::String(s) if s == side_queue::START) {
            browser
                .send(BrowserMessage::text(
                    json!({"id":id,"error":{"code":-32600,"message":"Reserved request ID."}})
                        .to_string(),
                ))
                .await?;
            return Ok(true);
        }
        match method {
            Some(
                method @ ("thread/queue/add"
                | "thread/queue/list"
                | "thread/queue/delete"
                | "thread/queue/reorder"),
            ) => {
                self.queue_request(method, &value["params"], &id, message.len(), tab, browser)
                    .await?;
            }
            Some("thread/resume") => {
                if self.overflow {
                    browser.send(BrowserMessage::text(json!({"id":id,"error":{"code":-32000,"message":"The temporary side conversation exceeded its history limit."}}).to_string())).await?;
                    return Ok(true);
                }
                self.visible = true;
                tab.temporary_owner = Some((self.id.to_string(), self.parent.to_string()));
                self.snapshot["initialTurnsPage"]["data"] =
                    json!(self.active_turn.iter().collect::<Vec<_>>());
                let response = json!({"id":id,"result":self.snapshot}).to_string();
                forward_daemon(&response, tab);
                browser.send(BrowserMessage::text(response)).await?;
                for event in self
                    .events
                    .iter()
                    .chain(self.approvals.values().map(|(_, frame)| frame))
                {
                    if let Some(message) = browser_daemon_message(event, tab, false) {
                        browser
                            .send(BrowserMessage::text(message.into_owned()))
                            .await?
                    }
                }
            }
            Some("thread/unsubscribe") => {
                self.visible = false;
                for id in self.approvals.keys() {
                    tab.pending.remove(id);
                }
                browser
                    .send(BrowserMessage::text(
                        json!({"id":id,"result":{"status":"unsubscribed"}}).to_string(),
                    ))
                    .await?;
            }
            Some("thread/name/set" | "thread/archive" | "thread/section/move") => {
                browser.send(BrowserMessage::text(json!({"id":id,"error":{"code":-32602,"message":"Temporary side conversations cannot be renamed, pinned, or archived."}}).to_string())).await?;
            }
            Some(
                "thread/turns/list"
                | "thread/items/list"
                | "thread/items/read"
                | "thread/turns/countByStatus",
            ) => {
                let id = tab.interrupted_read_id(&id).unwrap_or(id);
                browser.send(BrowserMessage::text(json!({"id":id,"error":{"code":-32600,"message":"Temporary side conversations have no stored history pages."}}).to_string())).await?;
            }
            _ => {
                if !self.visible
                    && matches!(
                        method,
                        Some("turn/start" | "turn/steer" | "thread/queue/add")
                    )
                {
                    browser.send(BrowserMessage::text(json!({"id":id,"error":{"code":-32602,"message":"Open the side conversation before sending a message."}}).to_string())).await?;
                    return Ok(true);
                }
                self.requests.insert(id);
                self.socket
                    .send(DaemonMessage::text(message.to_owned()))
                    .await?;
            }
        }
        Ok(true)
    }

    pub(super) async fn incoming(
        &mut self,
        text: &str,
        tab: &mut BrowserTab,
        browser: &mut WebSocket,
    ) -> anyhow::Result<()> {
        let mut msg: Value = serde_json::from_str(text)?;
        let id = msg
            .get("id")
            .and_then(|v| serde_json::from_value::<RequestId>(v.clone()).ok());
        let Some(method) = msg["method"].as_str() else {
            if self.queue_reply(&msg, browser).await? {
                return Ok(());
            }
            if id.is_some_and(|id| self.requests.remove(&id)) {
                if let Some(response) = tab.terminal_response(text) {
                    browser.send(BrowserMessage::text(response)).await?;
                } else if let Some(message) = browser_daemon_message(text, tab, false) {
                    browser
                        .send(BrowserMessage::text(message.into_owned()))
                        .await?;
                }
            }
            return Ok(());
        };
        if msg["params"]["threadId"] != self.id.to_string() {
            return Ok(());
        }
        let mapped = |id: &RequestId| {
            RequestId::String(format!(
                "side-{}-{}",
                self.id,
                serde_json::to_string(id).expect("RPC ID serializes")
            ))
        };
        if let Some(native) = id {
            let key = mapped(&native);
            msg["id"] = json!(key);
            let frame = msg.to_string();
            self.approvals.insert(key, (native, frame.clone()));
            if self.visible
                && let Some(message) = browser_daemon_message(&frame, tab, false)
            {
                browser
                    .send(BrowserMessage::text(message.into_owned()))
                    .await?
            }
        } else if method == "serverRequest/resolved" {
            if let Ok(native) =
                serde_json::from_value::<RequestId>(msg["params"]["requestId"].clone())
            {
                let key = mapped(&native);
                self.approvals.remove(&key);
                msg["params"]["requestId"] = json!(key);
                let frame = msg.to_string();
                if forward_daemon(&frame, tab) && self.visible {
                    browser.send(BrowserMessage::text(frame)).await?
                }
            }
        } else if matches!(
            method,
            "model/safetyBuffering/updated" | "item/mcpToolCall/progress"
        ) {
            // Send transient status only to the visible side.
            if self.visible && forward_daemon(text, tab) {
                browser.send(BrowserMessage::text(text.to_owned())).await?;
            }
        } else if method.starts_with("turn/")
            || method.starts_with("item/")
            || matches!(
                method,
                "error"
                    | "thread/status/changed"
                    | "thread/tokenUsage/updated"
                    | "thread/settings/updated"
                    | "thread/queue/changed"
            )
        {
            let params = &msg["params"];
            if method == "thread/status/changed" {
                self.snapshot["thread"]["status"] = params["status"].clone();
            } else if method == "turn/started" {
                if self.snapshot["thread"]["status"]["type"] != "active" {
                    self.snapshot["thread"]["status"] = json!({"type":"active","activeFlags":[]});
                }
                self.active_turn =
                    Some(json!({"id":params["turn"]["id"],"status":"inProgress","items":[]}));
            } else if method == "turn/completed"
                && self
                    .active_turn
                    .as_ref()
                    .is_some_and(|t| t["id"] == params["turn"]["id"])
            {
                self.active_turn = None;
                if self.snapshot["thread"]["status"]["type"] == "active" {
                    self.snapshot["thread"]["status"] = json!({"type":"idle"});
                }
            } else if self.preview.is_empty()
                && method == "item/completed"
                && params["item"]["type"] == "userMessage"
            {
                self.preview = prompt_preview(&params["item"]).unwrap_or_default();
            }
            if matches!(method, "turn/started" | "turn/completed" | "item/completed") {
                self.updated_at = chrono::Utc::now().timestamp();
            }
            self.record(text);
            if self.visible && forward_daemon(text, tab) {
                browser.send(BrowserMessage::text(text.to_owned())).await?
            }
            if method == "turn/completed" {
                self.start_next_queued().await?;
            }
        }
        Ok(())
    }
}

pub(super) fn opened(id: ThreadId, temporary: bool) -> Value {
    json!({"threadId":id,"storage":if temporary{"temporary"}else{"attached"}})
}

enum SideBoundary {
    Found(String),
    Inherited(HistoryPosition),
    Missing,
}

pub(super) async fn checkpoint(
    home: &Path,
    path: &Path,
    parent: ThreadId,
    child: ThreadId,
) -> anyhow::Result<Option<String>> {
    let Some(mut path) = super::context::owned_rollout(home, path, child) else {
        return Ok(None);
    };
    let mut prefix: Option<HistoryPosition> = None;
    let mut visited = HashSet::new();
    loop {
        let boundary = codex_rollout::read_rollout_records(&path, move |records| {
            let mut identified = false;
            let mut policy = false;
            let mut base = None;
            let mut offset = 0;
            for record in records {
                let raw = record?;
                offset += raw.len() as u64;
                if prefix.is_some_and(|end| offset > end.end_byte_offset) {
                    break;
                }
                let line = codex_rollout::parse_rollout_line_bytes(&raw)?;
                if prefix.is_some_and(|end| {
                    line.ordinal
                        .is_none_or(|ordinal| ordinal >= end.end_ordinal_exclusive)
                }) {
                    break;
                }
                match line.item {
                    RolloutItem::SessionMeta(meta) => {
                        if meta.meta.id != child
                            || !meta.meta.attached_thread
                            || meta.meta.forked_from_id != Some(parent)
                            || meta.meta.thread_source.as_ref().map(|s| s.as_str()) != Some(SOURCE)
                        {
                            return Ok(SideBoundary::Missing);
                        }
                        identified = true;
                        base = meta.meta.history_base;
                    }
                    RolloutItem::ResponseItem(ResponseItemEnvelope {
                        item: ResponseItem::Message { role, content, .. },
                        ..
                    }) if identified => {
                        let [ContentItem::InputText { text }] = content.as_slice() else {
                            continue;
                        };
                        if role == "developer" {
                            policy |= SideConversationPolicy::matches_text(text)
                        }
                        if policy
                            && role == "user"
                            && text.lines().next() == Some(SIDE_BOUNDARY_TITLE)
                        {
                            return Ok(SideBoundary::Found(line.timestamp));
                        }
                    }
                    RolloutItem::EventMsg {
                        event: EventMsg::TurnStarted(_),
                        ..
                    } => break,
                    _ => {}
                }
            }
            Ok(base.map_or(SideBoundary::Missing, SideBoundary::Inherited))
        })
        .await?;
        let base = match boundary {
            SideBoundary::Found(timestamp) => return Ok(Some(timestamp)),
            SideBoundary::Inherited(base) => base,
            SideBoundary::Missing => return Ok(None),
        };
        // A reverted chat keeps its boundary in the retained prefix of an earlier child rollout.
        if codex_rollout::rollout_id_from_path(&path) == Some(child)
            || base.thread_id == parent
            || !visited.insert(base.thread_id)
        {
            return Ok(None);
        }
        let Some(previous) = codex_rollout::find_rollout_path_by_rollout_id(home, base.thread_id)
            .await?
            .and_then(|p| super::context::owned_rollout(home, &p, child))
            .filter(|p| codex_rollout::rollout_id_from_path(p) == Some(base.thread_id))
        else {
            return Ok(None);
        };
        path = previous;
        prefix = Some(base);
    }
}

pub(super) fn matching_build(initialized: &Value) -> bool {
    BuildInfo::get()
        .git_commit()
        .is_some_and(|commit| initialized["buildCommit"].as_str() == Some(commit.as_str()))
}

async fn saved_workspace(peer: &mut super::DaemonRpc, parent: ThreadId) -> anyhow::Result<bool> {
    let saved = peer
        .call(
            "thread/savedMembership",
            json!({"threadId":parent,"includeSideWorkspace":true}),
        )
        .await?;
    Ok(saved["visible"] == true && saved["sideWorkspaceEnabled"] == true)
}

async fn supports_attached(
    peer: &mut super::DaemonRpc,
    parent: ThreadId,
    meta: &Value,
    initialized: &Value,
) -> anyhow::Result<bool> {
    if meta["ephemeral"] == true || meta["historyMode"] != "paginated" {
        return Ok(false);
    }
    let mut cursor = Value::Null;
    let mut seen = HashSet::new();
    let workspace = loop {
        let page = peer
            .call(
                "experimentalFeature/list",
                json!({"threadId":parent,"cursor":cursor,"limit":100,"names":["tui_workspace"]}),
            )
            .await;
        let page = match page {
            Err(e)
                if e.downcast_ref::<DaemonError>().is_some_and(|err| {
                    err.code == -32600 && err.message == format!("thread not found: {parent}")
                }) =>
            {
                // Another daemon can own this saved parent. Its workspace still needs a scoped feature check.
                break saved_workspace(peer, parent).await?;
            }
            Err(e)
                if e.downcast_ref::<DaemonError>()
                    .is_some_and(|e| e.code == -32601) =>
            {
                return Ok(false);
            }
            other => other?,
        };
        if let Some(feature) = page["data"]
            .as_array()
            .context("Invalid feature catalog")?
            .iter()
            .find(|f| f["name"] == "tui_workspace")
        {
            break feature["enabled"] == true;
        }
        let Some(next) = page["nextCursor"].as_str() else {
            break false;
        };
        ensure!(seen.insert(next.to_owned()), "Repeated feature cursor");
        cursor = json!(next);
    };
    if !workspace {
        return Ok(false);
    }
    // A matching daemon implements the attachment filter without a compatibility probe.
    if matching_build(initialized) {
        return Ok(true);
    }
    let result=peer.call("thread/list",json!({"attachedToThreadId":parent,"parentThreadId":parent,"limit":1,"currentAccountOnly":true})).await;
    match result {
        Ok(_) => Ok(false), // An older server can silently ignore the relation filter.
        Err(e)
            if e.downcast_ref::<DaemonError>()
                .is_some_and(|d| d.code == -32600 && d.message == INVALID_RELATION) =>
        {
            Ok(true)
        }
        Err(e)
            if e.downcast_ref::<DaemonError>()
                .is_some_and(|d| d.code == -32601) =>
        {
            Ok(false)
        }
        Err(e) => Err(e),
    }
}

pub(super) async fn fill_prompt_previews<'a>(
    peer: &mut super::DaemonRpc,
    mut previews: impl Iterator<Item = (ThreadId, &'a mut String)>,
    native_preview: bool,
) {
    loop {
        let mut next: Vec<_> = previews
            .by_ref()
            .take(4)
            .map(|(id, preview)| (id, preview, Value::Null))
            .collect();
        if next.is_empty() {
            return;
        }
        // Most chats start with a prompt. Look through the first 16 items when they don't.
        for limit in [1, 15] {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
            let mut waiting = HashMap::new();
            for (id, preview, cursor) in next.drain(..) {
                let (method, params) = if native_preview {
                    ("thread/firstPrompt", json!({"threadId":id}))
                } else {
                    let mut params = json!({"threadId":id, "sortDirection":"asc", "limit":limit,
                        "deferImages":true, "omitAudioData":true,
                        "deferOutput":{"commandExecution":true, "mcpToolCall":true}});
                    if !cursor.is_null() {
                        params["cursor"] = cursor;
                    }
                    ("thread/items/list", params)
                };
                peer.id += 1;
                let request = json!({"id": peer.id, "method":method, "params":params});
                let send = peer.socket.send(DaemonMessage::text(request.to_string()));
                if !matches!(tokio::time::timeout_at(deadline, send).await, Ok(Ok(()))) {
                    return;
                }
                waiting.insert(u64::from(peer.id), (id, preview));
            }
            while !waiting.is_empty() {
                let frame = tokio::time::timeout_at(deadline, peer.socket.next()).await;
                let Ok(Some(Ok(frame))) = frame else { return };
                let DaemonMessage::Text(text) = frame else {
                    continue;
                };
                let Ok(reply) = serde_json::from_str::<Value>(&text) else {
                    return;
                };
                if reply.get("method").is_some() {
                    continue;
                }
                let Some((id, preview)) = reply["id"].as_u64().and_then(|id| waiting.remove(&id))
                else {
                    continue;
                };
                let page = &reply["result"];
                if native_preview {
                    if let Some(text) = page["message"].as_str() {
                        *preview = text.to_owned();
                    }
                    continue;
                }
                let Some(rows) = page["data"].as_array() else {
                    continue;
                };
                if let Some(text) = rows
                    .iter()
                    .map(|entry| &entry["item"])
                    .filter(|item| item["type"] == "userMessage")
                    .find_map(prompt_preview)
                {
                    *preview = text;
                } else if limit == 1 && page["nextCursor"].is_string() {
                    next.push((id, preview, page["nextCursor"].clone()));
                }
            }
        }
    }
}

fn prompt_preview(item: &Value) -> Option<String> {
    for part in item["content"].as_array().into_iter().flatten() {
        match part["type"].as_str() {
            Some("text") => {
                if let Some(text) = part["text"]
                    .as_str()
                    .and_then(ThreadFirstPromptResponse::text_preview)
                {
                    return Some(text);
                }
            }
            Some("image" | "localImage") => return Some("[Image]".into()),
            Some("audio" | "localAudio") => return Some("[Audio]".into()),
            _ => {}
        }
    }
    None
}

async fn saved_chats(
    peer: &mut super::DaemonRpc,
    home: &Path,
    parent: ThreadId,
    request: &Request,
    target: Option<ThreadId>,
    native_preview: bool,
) -> anyhow::Result<Vec<Chat>> {
    let full_list = matches!(request, Request::Read(Read::List, _));
    let newest = matches!(request, Request::Open(_)) && target.is_none();
    let direction = if newest { "desc" } else { "asc" };
    let mut limit = if full_list || target.is_some() {
        100
    } else {
        1
    };
    let mut cursor = Value::Null;
    let mut cursors = HashSet::new();
    let mut saved = Vec::new();
    let mut named = HashSet::new();
    let mut ids = HashSet::new();
    loop {
        let page = peer.list_thread_metadata(json!({
            "attachedToThreadId":parent,"currentAccountOnly":true,"archived":false,"modelProviders":[],
            "useStateDbOnly":true,"sortDirection":direction,"cursor":cursor,"limit":limit
        })).await?;
        let rows = page["data"]
            .as_array()
            .context("Invalid attached session list")?;
        for row in rows {
            // State-DB-only lists can omit threadSource. The child's own metadata identifies it.
            if row["attachedToThreadId"] != parent.to_string()
                || row["archived"] == true
                || row["ephemeral"] == true
            {
                continue;
            }
            let id = ThreadId::from_string(row["id"].as_str().context("Missing side chat ID")?)?;
            if target.is_some_and(|target| target != id) {
                continue;
            }
            let Some(path) = row["path"].as_str() else {
                continue;
            };
            if !ids.insert(id) {
                continue;
            }
            let Ok(Some(saved_at)) = checkpoint(home, Path::new(path), parent, id).await else {
                continue;
            };
            if !full_list {
                return Ok(vec![Chat {
                    id,
                    name: None,
                    preview: String::new(),
                }]);
            }
            let name = listed_name(row);
            if name.is_some() {
                named.insert(id);
            }
            saved.push((id, name.map(str::to_owned), saved_at));
        }
        let Some(next) = page["nextCursor"].as_str() else {
            break;
        };
        ensure!(
            cursors.insert(next.to_owned()),
            "Repeated side conversation list cursor"
        );
        cursor = json!(next);
        limit = 100;
    }
    let names = codex_rollout::find_thread_name_entries_by_ids(home, &named).await?;
    let mut chats: Vec<_> = saved
        .into_iter()
        .map(|(id, name, boundary)| Chat {
            id,
            name: saved_name(
                name,
                &boundary,
                names
                    .get(&id)
                    .map(|e| (e.thread_name.as_str(), e.updated_at.as_str())),
            ),
            preview: String::new(),
        })
        .collect();
    fill_prompt_previews(
        peer,
        chats
            .iter_mut()
            .filter(|chat| chat.name.is_none())
            .map(|chat| (chat.id, &mut chat.preview)),
        native_preview,
    )
    .await;
    Ok(chats)
}

pub(super) fn listed_name(row: &Value) -> Option<&str> {
    row["name"].as_str().filter(|name| !name.is_empty())
}

pub(super) fn saved_name(
    name: Option<String>,
    saved_at: &str,
    indexed: Option<(&str, &str)>,
) -> Option<String> {
    name.filter(|name| {
        !indexed.is_some_and(|(indexed, updated)| {
            indexed == name
                && chrono::DateTime::parse_from_rfc3339(updated)
                    .ok()
                    .zip(chrono::DateTime::parse_from_rfc3339(saved_at).ok())
                    .is_some_and(|(named, saved)| named <= saved)
        })
    })
}

#[derive(Clone, Copy)]
enum SavedSideQuery {
    Link,
    Archive { archived: bool },
}

// State-only lists can omit threadSource. The same durable boundary used by the chooser
// proves this relationship even when an older daemon ignores a list filter.
async fn saved_side(
    peer: &mut super::DaemonRpc,
    home: &Path,
    parent: ThreadId,
    child: ThreadId,
    query: SavedSideQuery,
) -> anyhow::Result<Option<(Value, String)>> {
    let archived = matches!(query, SavedSideQuery::Archive { archived: true });
    let page = peer
        .list_thread_metadata(json!({
            "attachedToThreadId":parent,"includedThreadIds":[child],"archived":archived,
            "currentAccountOnly":true,"modelProviders":[],"useStateDbOnly":true,"limit":1
        }))
        .await?;
    let rows = page["data"]
        .as_array()
        .context("Invalid attached session list")?;
    let [row] = rows.as_slice() else {
        return Ok(None);
    };
    if (matches!(query, SavedSideQuery::Link)
        && (!page["nextCursor"].is_null() || row["archived"] == true))
        || row["id"] != child.to_string()
        || row["attachedToThreadId"] != parent.to_string()
        || row["ephemeral"] != false
    {
        return Ok(None);
    }
    let Some(path) = row["path"].as_str() else {
        return Ok(None);
    };
    Ok(checkpoint(home, Path::new(path), parent, child)
        .await?
        .map(|saved_at| (row.clone(), saved_at)))
}

pub(super) async fn read_saved_roster(
    socket: &Path,
    home: &Path,
    parent: ThreadId,
    kind: Read,
) -> anyhow::Result<ResultView> {
    let (mut peer, initialized) =
        DaemonRpc::initialized(socket, "codex_agents_web_catalog", true).await?;
    ensure!(
        catalog_membership::has_main(&mut peer, parent).await?,
        "The saved session is unavailable."
    );
    let chats = saved_chats(
        &mut peer,
        home,
        parent,
        &Request::Read(kind, parent),
        None,
        matching_build(&initialized),
    )
    .await?;
    Ok(ResultView::Reply(match kind {
        Read::Availability => json!({"sideThreadId": chats.first().map(|chat| chat.id)}),
        Read::List => json!({"storage":"attached","chats":chats}),
    }))
}

pub(super) async fn linked_side(
    socket: &Path,
    home: &Path,
    parent: ThreadId,
    child: ThreadId,
    for_open: bool,
    preview: bool,
) -> anyhow::Result<Value> {
    let (mut peer, initialized) =
        DaemonRpc::initialized(socket, "codex_agents_web_catalog", true).await?;
    let Some(listed) = catalog_membership::main_row(&mut peer, parent, for_open).await? else {
        return Ok(Value::Null);
    };
    let parent_thread = if !for_open {
        None
    } else if listed["status"]["type"] == "notLoaded" && matching_build(&initialized) {
        if listed["historyMode"] != "paginated"
            || listed["threadSource"] == SOURCE
            || !saved_workspace(&mut peer, parent).await?
        {
            return Ok(Value::Null);
        }
        Some(listed)
    } else {
        let named = peer.matching_build && listed_name(&listed).is_some();
        let mut read = if named {
            peer.read_thread_metadata(parent).await?
        } else {
            peer.call(
                "thread/read",
                json!({"threadId":parent,"includeTurns":false}),
            )
            .await?
        };
        if named && listed_name(&read["thread"]).is_none() {
            // A concurrent rename can remove the name and make the first prompt the display title.
            read = peer
                .call(
                    "thread/read",
                    json!({"threadId":parent,"includeTurns":false}),
                )
                .await?;
        }
        let meta = &read["thread"];
        if meta["id"] != parent.to_string()
            || !meta["attachedToThreadId"].is_null()
            || meta["threadSource"] == SOURCE
            || !supports_attached(&mut peer, parent, meta, &initialized).await?
        {
            return Ok(Value::Null);
        }
        Some(read["thread"].take())
    };
    let Some((row, saved_at)) =
        saved_side(&mut peer, home, parent, child, SavedSideQuery::Link).await?
    else {
        return Ok(Value::Null);
    };
    let name = if !for_open && let Some(name) = listed_name(&row) {
        let names =
            codex_rollout::find_thread_name_entries_by_ids(home, &HashSet::from([child])).await?;
        saved_name(
            Some(name.to_owned()),
            &saved_at,
            names
                .get(&child)
                .map(|e| (e.thread_name.as_str(), e.updated_at.as_str())),
        )
    } else {
        None
    };
    let mut side = json!({"id":child,"attachedToThreadId":parent,"name":name});
    if let Some(parent_thread) = parent_thread {
        side["parentThread"] = parent_thread;
    }
    if preview && peer.matching_build && row["historyMode"] == "paginated" {
        // Paginated history omits the side chat's inherited parent turns.
        if let Ok(value) = peer
            .call("thread/latestReply", json!({"threadId":child}))
            .await
            && let Ok(ThreadLatestReplyResponse {
                message: Some(message),
            }) = serde_json::from_value(value)
            && !message.is_empty()
        {
            let query = ThreadSideChatCountParams::for_link(parent.to_string(), child.to_string());
            let visible = peer
                .call("thread/list/sideChatIds", serde_json::to_value(query)?)
                .await?;
            if visible["ids"] != json!([child]) {
                return Ok(Value::Null);
            }
            side["message"] = ThreadLatestReplyResponse::excerpt(message).into();
        }
    }
    Ok(side)
}

async fn has_saved_side(
    peer: &mut DaemonRpc,
    home: &Path,
    parent: ThreadId,
    child: ThreadId,
    archived: bool,
) -> anyhow::Result<bool> {
    Ok(saved_side(
        peer,
        home,
        parent,
        child,
        SavedSideQuery::Archive { archived },
    )
    .await?
    .is_some())
}

async fn archive_saved_side(
    peer: &mut super::DaemonRpc,
    home: &Path,
    parent: ThreadId,
    child: ThreadId,
    resume_parent: bool,
) -> anyhow::Result<ResultView> {
    let mut active = has_saved_side(peer, home, parent, child, false).await?;
    if active && resume_parent {
        ensure!(
            saved_workspace(peer, parent).await?,
            "The saved parent workspace is unavailable."
        );
        let resumed = peer
            .call(
                "thread/resume",
                json!({"threadId":parent,"excludeTurns":true}),
            )
            .await?;
        let thread = &resumed["thread"];
        ensure!(
            thread["id"] == parent.to_string()
                && thread["ephemeral"] == false
                && thread["attachedToThreadId"].is_null()
                && thread["threadSource"] != SOURCE
                && thread["canAcceptDirectInput"] == true,
            "This session cannot archive side conversations."
        );
        active = has_saved_side(peer, home, parent, child, false).await?;
    }
    if active {
        if let Err(error) = peer.call("thread/archive", json!({"threadId":child})).await {
            // A native client may have archived the same child after our active check.
            if !has_saved_side(peer, home, parent, child, true)
                .await
                .unwrap_or(false)
            {
                return Err(error);
            }
        }
    } else {
        ensure!(
            has_saved_side(peer, home, parent, child, true).await?,
            "This is not a saved side conversation of this session."
        );
    }
    Ok(ResultView::Reply(json!({})))
}

pub(super) async fn run(
    service: Arc<WebState>,
    home: PathBuf,
    request: Request,
    temporary: Option<Chat>,
    settings: Option<ParentSettings>,
) -> anyhow::Result<ResultView> {
    let parent = request.parent();
    let details = match request {
        Request::Read(kind, _) => kind,
        _ => Read::List,
    };
    let _guard = match request {
        Request::Open(_) | Request::Archive { .. } => {
            Some(service.side_locks.for_thread(parent).lock_owned().await)
        }
        Request::Read(..) => None,
    };
    let reads_saved = matches!(
        request,
        Request::Read(..)
            | Request::Open(Open {
                mode: Mode::Reuse,
                side_thread_id: Some(_),
                ..
            })
    );
    let (mut peer, initialized) =
        super::DaemonRpc::initialized(&service.socket, "codex_agents_web_side", !reads_saved)
            .await?;
    let read = peer.read_thread_metadata(parent).await?;
    let meta = &read["thread"];
    ensure!(
        meta["id"] == parent.to_string()
            && meta["attachedToThreadId"].is_null()
            && meta["threadSource"] != SOURCE,
        "Open the main conversation before starting a side chat."
    );
    if let Request::Archive { child, .. } = request {
        let resume_parent = matching_build(&initialized)
            && meta["status"]["type"] == "notLoaded"
            && meta["canAcceptDirectInput"].is_null()
            && meta["historyMode"] == "paginated"
            && meta["ephemeral"] == false
            && matches!(
                meta["source"].as_str(),
                Some("cli" | "vscode" | "appServer" | "exec")
            );
        ensure!(
            meta["canAcceptDirectInput"] == true || resume_parent,
            "This session cannot archive side conversations."
        );
        ensure!(
            temporary.as_ref().is_none_or(|chat| chat.id != child),
            "Temporary side conversations cannot be archived."
        );
        return archive_saved_side(&mut peer, &home, parent, child, resume_parent).await;
    }
    if details == Read::Availability
        && let Some(chat) = &temporary
    {
        return Ok(ResultView::Reply(json!({"sideThreadId": chat.id})));
    }
    let target = match &request {
        Request::Open(open) => open.side_thread_id,
        _ => None,
    };
    if let Some(child) = target
        && temporary.as_ref().is_some_and(|chat| chat.id == child)
    {
        return Ok(ResultView::Reply(opened(child, true)));
    }
    let attached = supports_attached(&mut peer, parent, meta, &initialized).await?;
    if let Some(child) = target
        && peer.account_lookup == super::catalog_membership::AccountLookup::Indexed
    {
        ensure!(
            attached
                && saved_side(&mut peer, &home, parent, child, SavedSideQuery::Link)
                    .await?
                    .is_some(),
            "This side conversation is no longer available."
        );
        return Ok(ResultView::Reply(opened(child, false)));
    }
    let discover = !matches!(
        &request,
        Request::Open(Open {
            mode: Mode::New,
            ..
        })
    );
    let (mut chats, attached) = if attached && discover {
        match saved_chats(
            &mut peer,
            &home,
            parent,
            &request,
            target,
            matching_build(&initialized),
        )
        .await
        {
            Err(e)
                if e.downcast_ref::<DaemonError>().is_some_and(|d| {
                    d.code == -32601 && d.message == "attached threads is not supported yet"
                }) =>
            {
                (Vec::new(), false)
            }
            other => (other?, true),
        }
    } else {
        (Vec::new(), attached)
    };
    if details == Read::Availability {
        return Ok(ResultView::Reply(
            json!({"sideThreadId": chats.first().map(|chat| chat.id)}),
        ));
    }
    if let Some(id) = target {
        ensure!(
            !chats.is_empty(),
            "This side conversation is no longer available."
        );
        return Ok(ResultView::Reply(opened(id, false)));
    }
    if let Some(ref saved) = temporary {
        chats.push(saved.clone());
    }
    let Request::Open(open) = request else {
        return Ok(ResultView::Reply(
            json!({"storage":if attached{"attached"}else{"temporary"},"chats":chats}),
        ));
    };
    ensure!(
        meta["canAcceptDirectInput"] == true,
        "This session cannot start a side conversation."
    );
    if let Some(chat) = chats
        .last()
        .filter(|_| open.mode == Mode::Reuse || !attached)
    {
        return Ok(ResultView::Reply(opened(
            chat.id,
            temporary.as_ref().is_some_and(|t| t.id == chat.id),
        )));
    }
    let cwd = meta["cwd"].as_str().context("Missing parent directory")?;
    // A user can open a second side while focused on the first. Read the main's settings in that case.
    let settings = if let Some(settings) = settings {
        settings
    } else {
        let current = peer
            .call(
                "thread/resume",
                json!({"threadId":parent,"excludeTurns":true}),
            )
            .await?;
        ensure!(
            current["thread"]["id"] == parent.to_string(),
            "The daemon returned a different parent."
        );
        serde_json::from_value(current)?
    };
    let config = peer
        .call("config/read", json!({"cwd":cwd,"includeLayers":false}))
        .await?;
    let configured = config["config"]
        .as_object()
        .context("Missing side conversation configuration")?
        .get("developer_instructions")
        .and_then(Value::as_str);
    let fork_params = |attached: bool| {
        let policy = if attached {
            SideConversationPolicy::Attached
        } else {
            SideConversationPolicy::Temporary
        };
        let mut params = json!({"threadId":parent,"excludeTurns":true,"developerInstructions":policy.instructions(configured),"ephemeral":!attached});
        params["cwd"] = json!(cwd);
        if let Some(roots) = &settings.runtime_workspace_roots {
            params["runtimeWorkspaceRoots"] = json!(roots)
        }
        params["serviceTier"] = json!(settings.service_tier);
        if attached {
            params["attachToSource"] = json!(true);
            params["threadSource"] = json!(SOURCE)
        }
        if let Some(model) = meta["model"].as_str() {
            params["model"] = json!(model)
        }
        if let Some(provider) = meta["modelProvider"].as_str() {
            params["modelProvider"] = json!(provider)
        }
        if let Some(effort) = meta["reasoningEffort"].as_str() {
            params["config"] = json!({"model_reasoning_effort":effort});
        }
        params
    };
    let fork = peer.call("thread/fork", fork_params(attached)).await;
    let (mut fork, attached) = match fork {
        Err(e)
            if attached
                && e.downcast_ref::<DaemonError>().is_some_and(|d| {
                    d.code == -32601 && d.message == "attached threads is not supported yet"
                }) =>
        {
            (peer.call("thread/fork", fork_params(false)).await?, false)
        }
        other => (other?, attached),
    };
    let child = &fork["thread"];
    let id = ThreadId::from_string(child["id"].as_str().context("Missing fork ID")?)?;
    ensure!(
        id != parent && child["forkedFromId"] == parent.to_string(),
        "The daemon returned a different fork."
    );
    let prepare = async {
        ensure!(
            if attached {
                child["attachedToThreadId"] == parent.to_string()
                    && child["threadSource"] == SOURCE
                    && child["ephemeral"] == false
            } else {
                child["ephemeral"] == true && child["attachedToThreadId"].is_null()
            },
            "The daemon did not create the requested kind of side chat."
        );
        let policy = if attached {
            SideConversationPolicy::Attached
        } else {
            SideConversationPolicy::Temporary
        };
        peer.call(
            "thread/inject_items",
            json!({"threadId":id,"items":policy.fork_items()}),
        )
        .await?;
        if attached {
            let path = child["path"]
                .as_str()
                .context("No rollout for the attached side chat")?;
            ensure!(
                checkpoint(&home, Path::new(path), parent, id)
                    .await?
                    .is_some(),
                "Side conversation boundary was not saved."
            );
        }
        anyhow::Ok(())
    }
    .await;
    if let Err(e) = prepare {
        if child["ephemeral"] == false {
            peer.call("thread/delete",json!({"threadId":id})).await.with_context(||format!("Side chat initialization failed ({e:#}); could not remove incomplete child {id}"))?;
        }
        return Err(e);
    }
    if attached {
        let _ = service.side_changes.send(parent);
        return Ok(ResultView::Reply(opened(id, false)));
    }
    fork["thread"]["turns"] = json!([]);
    fork["initialTurnsPage"] = json!({"data":[],"nextCursor":null});
    Ok(ResultView::Temporary(Temporary {
        parent,
        id,
        socket: peer.socket,
        snapshot: fork,
        events: Vec::new(),
        bytes: 0,
        visible: false,
        overflow: false,
        active_turn: None,
        updated_at: chrono::Utc::now().timestamp(),
        queue: side_queue::Queue::default(),
        preview: String::new(),
        requests: HashSet::new(),
        approvals: HashMap::new(),
    }))
}

#[cfg(test)]
#[path = "side_tests.rs"]
mod tests;
