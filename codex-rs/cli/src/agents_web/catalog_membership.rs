use super::DaemonEnvelope;
use super::DaemonRpc;
use anyhow::Context;
use anyhow::ensure;
use codex_app_server_protocol::RequestId;
use codex_app_server_protocol::SavedReplyPreview;
use codex_app_server_protocol::ThreadLatestReplyResponse;
use codex_app_server_protocol::ThreadLoadedListResponse;
use codex_app_server_protocol::ThreadSavedMembershipResponse;
use codex_app_server_protocol::ThreadSearchOccurrencesResponse;
use codex_app_server_protocol::ThreadSearchRole;
use codex_app_server_protocol::rpc::JSONRPCRequest;
use codex_protocol::ThreadId;
use futures::future::BoxFuture;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use std::collections::HashSet;
use std::path::Path;
use std::path::PathBuf;

const LIMIT: usize = 100;
pub(super) const NAMED_SOURCES: &[&str] = &["cli", "vscode", "exec", "appServer", "subAgent"];

#[derive(Default)]
pub(super) struct LoadedSessions {
    listing: Option<RequestId>,
    ids: HashSet<ThreadId>,
}

impl LoadedSessions {
    pub(super) fn listing(&mut self, req: &JSONRPCRequest) {
        if req.params.as_ref().is_none_or(|p| p["cursor"].is_null()) {
            self.ids.clear();
        }
        self.listing = Some(req.id.clone());
    }

    pub(super) fn observe(&mut self, envelope: &DaemonEnvelope<'_>, text: &str) {
        if self.listing.is_none() || envelope.method.is_some() || self.listing != envelope.id {
            return;
        }
        self.listing = None;
        #[derive(Deserialize)]
        struct Reply {
            result: ThreadLoadedListResponse,
        }
        if let Ok(reply) = serde_json::from_str::<Reply>(text) {
            self.ids.extend(
                reply
                    .result
                    .data
                    .iter()
                    .filter_map(|id| ThreadId::from_string(id).ok()),
            );
        }
    }

    pub(super) fn request(&self, params: Option<&Value>) -> Option<Vec<ThreadId>> {
        let params = params?.as_object()?;
        let values = params.get("threadIds")?.as_array()?;
        if params.len() != 1 || !(1..=LIMIT).contains(&values.len()) {
            return None;
        }
        let mut seen = HashSet::new();
        values
            .iter()
            .map(|value| {
                let text = value.as_str()?;
                let id = ThreadId::from_string(text).ok()?;
                (id.to_string() == text && self.ids.contains(&id) && seen.insert(id)).then_some(id)
            })
            .collect()
    }
}

#[derive(Clone, Copy, Default, Debug, Eq, PartialEq)]
pub(super) enum AccountLookup {
    #[default]
    Unavailable,
    Paged,
    Indexed,
}

pub(super) fn daemon_release(initialized: &Value) -> Option<(u32, u32, u32, bool)> {
    let (product, version) = initialized["userAgent"]
        .as_str()?
        .split_ascii_whitespace()
        .next()?
        .rsplit_once('/')?;
    if product.is_empty() {
        return None;
    }
    let (version, pre) = match version.split_once('-') {
        Some((version, suffix)) if !suffix.is_empty() => (version, true),
        Some(_) => return None,
        None => (version, false),
    };
    let mut parts = version.split('.');
    let mut number = || {
        let part = parts.next()?;
        if !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        part.parse::<u32>().ok()
    };
    let release = (number()?, number()?, number()?, !pre);
    parts.next().is_none().then_some(release)
}

pub(super) fn account_lookup(initialized: &Value) -> AccountLookup {
    let release = daemon_release(initialized);
    if release >= Some((0, 171, 0, true)) {
        AccountLookup::Indexed
    } else if release >= Some((0, 170, 0, true)) {
        AccountLookup::Paged
    } else {
        AccountLookup::Unavailable
    }
}

pub(super) fn indexed_params(ids: &[ThreadId], sources: &[&str], current: bool) -> Value {
    json!({
        "includedThreadIds": ids,
        "sourceKinds": sources,
        "modelProviders": [],
        "currentAccountOnly": current,
        "archived": false,
        "useStateDbOnly": true,
        "limit": ids.len(),
    })
}

async fn indexed_page(
    peer: &mut DaemonRpc,
    ids: &[ThreadId],
    sources: &[&str],
    current: bool,
) -> anyhow::Result<Value> {
    peer.call("thread/list", indexed_params(ids, sources, current))
        .await
}

async fn indexed_ids(
    peer: &mut DaemonRpc,
    ids: &[ThreadId],
    sources: &[&str],
    current: bool,
) -> anyhow::Result<HashSet<ThreadId>> {
    listed_ids(&indexed_page(peer, ids, sources, current).await?, ids)
}

pub(super) async fn check_saved_membership(
    peer: &mut DaemonRpc,
    thread: ThreadId,
    parent: Option<&str>,
    cwd: Option<&Path>,
) -> anyhow::Result<()> {
    match peer.account_lookup {
        AccountLookup::Indexed => {
            super::auto_answer_control::check_membership(peer, thread, parent).await
        }
        AccountLookup::Paged => {
            ensure!(
                paged_saved_member(peer, thread, parent, cwd, |_| true).await?,
                "This session is not in the active account’s saved session list."
            );
            Ok(())
        }
        AccountLookup::Unavailable => {
            anyhow::bail!("This daemon cannot verify the session’s account.")
        }
    }
}

async fn check_opening_membership(
    peer: &mut DaemonRpc,
    thread: ThreadId,
    narrow: &mut bool,
    preview: bool,
) -> anyhow::Result<Option<SavedReplyPreview>> {
    if *narrow {
        let method = "thread/savedMembership";
        let mut params = json!({"threadId":thread});
        if preview {
            params["includeLatestReply"] = true.into();
        }
        match peer.call(method, params).await {
            Ok(result) => {
                let result: ThreadSavedMembershipResponse = serde_json::from_value(result)?;
                ensure!(
                    result.visible,
                    "This session is not in the active account’s saved session list."
                );
                return Ok(result.latest_reply);
            }
            Err(err) if super::method_unavailable(&err, method) => *narrow = false,
            Err(err) => return Err(err),
        }
    }
    check_saved_membership(peer, thread, None, None).await?;
    Ok(None)
}

pub(super) async fn saved_opening(
    socket: &Path,
    thread: ThreadId,
    preview: bool,
) -> anyhow::Result<Value> {
    let mut peer =
        DaemonRpc::new_with_human_approval(socket, "codex_agents_web_catalog", false).await?;
    let mut narrow = peer.account_lookup == AccountLookup::Indexed;
    let checked = match check_opening_membership(&mut peer, thread, &mut narrow, preview).await {
        Err(error) if preview && error.is::<tokio::time::error::Elapsed>() => {
            // A slow excerpt can be skipped once a fresh check confirms the session.
            check_opening_membership(&mut peer, thread, &mut narrow, false).await?;
            Some(SavedReplyPreview { message: None })
        }
        result => result?,
    };
    let message = if !preview {
        None
    } else if let Some(reply) = checked {
        reply.message
    } else {
        let message = tokio::time::timeout(
            std::time::Duration::from_secs(30),
            saved_reply(&mut peer, thread),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .flatten();
        check_opening_membership(&mut peer, thread, &mut narrow, false).await?;
        message
    };
    Ok(json!({"threadId":thread,"message":message}))
}

async fn saved_reply(peer: &mut DaemonRpc, thread: ThreadId) -> anyhow::Result<Option<String>> {
    let method = "thread/latestReply";
    match peer.call(method, json!({"threadId":thread})).await {
        Ok(value) => return Ok(serde_json::from_value::<ThreadLatestReplyResponse>(value)?.message),
        Err(err) if super::method_unavailable(&err, method) => {}
        Err(err) => return Err(err),
    }
    let mut params = json!({"threadId":thread,"limit":1,"sortDirection":"desc"});
    let mut seen = HashSet::new();
    loop {
        let page = peer.call("thread/turns/messages", params.clone()).await?;
        let turns = page["data"]
            .as_array()
            .context("Invalid saved message page")?;
        for turn in turns {
            let items = turn["items"]
                .as_array()
                .context("Invalid saved message items")?;
            if let Some(text) = items
                .iter()
                .rev()
                .filter(|item| item["type"] == "agentMessage")
                .find_map(|item| item["text"].as_str().filter(|text| !text.is_empty()))
            {
                return Ok(Some(
                    ThreadLatestReplyResponse::truncated_excerpt(text)
                        .unwrap_or_else(|| text.to_owned()),
                ));
            }
        }
        let Some(next) = page["nextCursor"].as_str() else {
            return Ok(None);
        };
        ensure!(
            !next.is_empty() && seen.insert(next.to_owned()),
            "Invalid saved message cursor"
        );
        params["cursor"] = json!(next);
        params["limit"] = json!(16);
    }
}

async fn paged_saved_member(
    peer: &mut DaemonRpc,
    thread: ThreadId,
    parent: Option<&str>,
    cwd: Option<&Path>,
    matches: impl Fn(&Value) -> bool,
) -> anyhow::Result<bool> {
    let thread = thread.to_string();
    let mut params = json!({"archived":false,"useStateDbOnly":true,"currentAccountOnly":true,"limit":100,"modelProviders":[]});
    if let Some(cwd) = cwd {
        params["cwd"] = json!(cwd);
    }
    if let Some(parent) = parent {
        params["attachedToThreadId"] = json!(parent);
    }
    let lookup = async {
        for sources in [
            &[][..],
            &["cli", "vscode", "exec", "appServer", "subAgent", "unknown"][..],
        ] {
            params["sourceKinds"] = json!(sources);
            if paged_rows_contain(peer, params.clone(), |row| {
                row["id"] == thread && row["attachedToThreadId"].as_str() == parent && matches(row)
            })
            .await?
            {
                return Ok(true);
            }
            if parent.is_some() {
                break;
            }
        }
        Ok(false)
    };
    tokio::time::timeout(std::time::Duration::from_secs(30), lookup)
        .await
        .context("Checking this session’s account took too long. Try again.")?
}

async fn paged_rows_contain(
    peer: &mut DaemonRpc,
    mut params: Value,
    matches: impl Fn(&Value) -> bool,
) -> anyhow::Result<bool> {
    let mut cursors = HashSet::new();
    params["cursor"] = Value::Null;
    loop {
        let page = peer.call("thread/list", params.clone()).await?;
        let rows = page["data"]
            .as_array()
            .filter(|rows| rows.len() <= LIMIT)
            .context("Invalid session list.")?;
        if rows.iter().any(&matches) {
            return Ok(true);
        }
        let next = page.get("nextCursor").context("Invalid session cursor.")?;
        if next.is_null() {
            return Ok(false);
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
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SearchScope {
    Catalog,
    Archive,
}

impl SearchScope {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Catalog => "catalog",
            Self::Archive => "archive",
        }
    }

    pub(super) fn supported(self, account: AccountLookup) -> bool {
        account == AccountLookup::Indexed
            || (self == Self::Catalog && account == AccountLookup::Paged)
    }

    async fn check(self, peer: &mut DaemonRpc, id: ThreadId) -> anyhow::Result<()> {
        if self == Self::Archive {
            return check_archived_membership(peer, id).await;
        }
        let found = match peer.account_lookup {
            AccountLookup::Indexed => has_main(peer, id).await?,
            AccountLookup::Paged => paged_saved_member(peer, id, None, None, is_main).await?,
            AccountLookup::Unavailable => {
                anyhow::bail!("This daemon cannot verify the session’s account.")
            }
        };
        ensure!(found, SearchUnavailable(self));
        Ok(())
    }
}

#[derive(Debug)]
pub(super) struct SearchUnavailable(SearchScope);

impl SearchUnavailable {
    pub(super) fn reason(&self) -> &'static str {
        match self.0 {
            SearchScope::Catalog => "catalogUnavailable",
            SearchScope::Archive => "archiveUnavailable",
        }
    }
}

impl std::fmt::Display for SearchUnavailable {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            output,
            "This session is no longer available in the {}.",
            self.0.name()
        )
    }
}

impl std::error::Error for SearchUnavailable {}

pub(super) async fn check_archived_membership(
    peer: &mut DaemonRpc,
    id: ThreadId,
) -> anyhow::Result<()> {
    let previewable = |row: &Value| {
        let source = &row["source"];
        row["attachedToThreadId"].is_null()
            && matches!(row["ephemeral"], Value::Bool(false) | Value::Null)
            && matches!(row["archived"], Value::Bool(true) | Value::Null)
            && (source.as_str().is_some_and(|s| NAMED_SOURCES.contains(&s))
                || source["subAgent"].is_string()
                || source["subAgent"].is_object())
    };
    let mut params = json!({"archived":true,"useStateDbOnly":true,"currentAccountOnly":true,"sourceKinds":NAMED_SOURCES,"modelProviders":[]});
    let found = match peer.account_lookup {
        AccountLookup::Indexed => {
            params["includedThreadIds"] = json!([id]);
            params["limit"] = json!(1);
            let page = peer.call("thread/list", params).await?;
            indexed_row(&page, id)?.is_some_and(previewable)
        }
        AccountLookup::Paged => {
            params["limit"] = json!(LIMIT);
            let thread = id.to_string();
            tokio::time::timeout(
                std::time::Duration::from_secs(30),
                paged_rows_contain(peer, params, |row| row["id"] == thread && previewable(row)),
            )
            .await
            .context("Checking this session’s account took too long. Try again.")??
        }
        AccountLookup::Unavailable => {
            anyhow::bail!("This daemon cannot verify the session’s account.")
        }
    };
    ensure!(found, SearchUnavailable(SearchScope::Archive));
    Ok(())
}

pub(super) struct SearchLookup {
    pub(super) id: RequestId,
    pub(super) account: u64,
    pub(super) selection: u64,
    pub(super) scope: SearchScope,
    pub(super) result: BoxFuture<'static, anyhow::Result<Option<ThreadSearchOccurrencesResponse>>>,
}

impl SearchLookup {
    pub(super) fn new(
        id: RequestId,
        account: u64,
        selection: u64,
        scope: SearchScope,
        socket: PathBuf,
        search: OccurrenceSearch,
    ) -> Self {
        Self {
            id,
            account,
            selection,
            scope,
            result: Box::pin(async move { search.page(&socket, scope).await }),
        }
    }
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct OccurrenceSearch {
    thread_id: ThreadId,
    search_term: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    role: Option<ThreadSearchRole>,
    cursor: Option<String>,
    limit: u32,
}

impl OccurrenceSearch {
    pub(super) fn parse(params: Option<&Value>, scope: SearchScope) -> Option<Self> {
        let params = params?;
        let search = Self::deserialize(params).ok()?;
        (params["threadId"] == search.thread_id.to_string()
            && !search.search_term.trim().is_empty()
            && !search.cursor.as_deref().is_some_and(str::is_empty)
            && (scope == SearchScope::Archive || search.cursor.is_none())
            && (1..=25).contains(&search.limit))
        .then_some(search)
    }

    async fn page(
        &self,
        socket: &Path,
        scope: SearchScope,
    ) -> anyhow::Result<Option<ThreadSearchOccurrencesResponse>> {
        let mut peer = DaemonRpc::new_with_human_approval(
            socket,
            match scope {
                SearchScope::Archive => "codex_agents_web_archive",
                SearchScope::Catalog => "codex_agents_web_catalog",
            },
            /*required_human_approval*/ false,
        )
        .await?;
        if !scope.supported(peer.account_lookup) {
            return Ok(None);
        }
        scope.check(&mut peer, self.thread_id).await?;
        let method = "thread/searchOccurrences";
        let page = match peer.call(method, json!(self)).await {
            Err(error) if super::method_unavailable(&error, method) => return Ok(None),
            result => result?,
        };
        scope.check(&mut peer, self.thread_id).await?;
        let page: ThreadSearchOccurrencesResponse =
            serde_json::from_value(page).context("Invalid saved message search page.")?;
        ensure!(
            page.data.len() <= self.limit as usize,
            "Invalid saved message search page."
        );
        Ok(Some(page))
    }
}

fn is_main(row: &Value) -> bool {
    row["ephemeral"] == false && row["attachedToThreadId"].is_null() && row["archived"] != true
}

pub(super) async fn has_main(peer: &mut DaemonRpc, id: ThreadId) -> anyhow::Result<bool> {
    Ok(main_row(peer, id, false).await?.is_some())
}

pub(super) async fn main_row(
    peer: &mut DaemonRpc,
    id: ThreadId,
    preview: bool,
) -> anyhow::Result<Option<Value>> {
    anyhow::ensure!(
        peer.account_lookup == AccountLookup::Indexed,
        "Indexed lookup is unavailable"
    );
    for sources in [NAMED_SOURCES, &[]] {
        let mut page = if preview && peer.matching_build {
            peer.call("thread/list/table", indexed_params(&[id], sources, true))
                .await?
        } else if preview {
            indexed_page(peer, &[id], sources, true).await?
        } else {
            peer.list_thread_metadata(indexed_params(&[id], sources, true))
                .await?
        };
        if let Some(row) = indexed_row(&page, id)? {
            return Ok(is_main(row).then(|| page["data"][0].take()));
        }
    }
    Ok(None)
}

pub(super) fn indexed_row(page: &Value, id: ThreadId) -> anyhow::Result<Option<&Value>> {
    Ok(listed_ids(page, &[id])?
        .contains(&id)
        .then(|| &page["data"][0]))
}

fn listed_ids(page: &Value, ids: &[ThreadId]) -> anyhow::Result<HashSet<ThreadId>> {
    let rows = page["data"].as_array().context("Invalid session list")?;
    anyhow::ensure!(
        rows.len() <= ids.len() && page.get("nextCursor").is_some_and(Value::is_null),
        "Incomplete session list"
    );
    let mut matches = HashSet::new();
    for row in rows {
        let id = ThreadId::from_string(row["id"].as_str().context("Missing session ID")?)?;
        anyhow::ensure!(
            ids.contains(&id) && matches.insert(id),
            "Unexpected session ID"
        );
    }
    Ok(matches)
}

pub(super) async fn outside_catalog(
    socket: &Path,
    mut ids: Vec<ThreadId>,
) -> anyhow::Result<Vec<ThreadId>> {
    let mut peer = DaemonRpc::new(socket, "codex_agents_web_catalog").await?;
    if peer.account_lookup != AccountLookup::Indexed {
        return Ok(Vec::new());
    }
    let mut excluded = Vec::new();
    let mut include_attached = true;
    // The empty source filter includes native interactive sources with no named filter variant.
    for sources in [
        &["cli", "vscode", "exec", "appServer", "subAgent", "unknown"][..],
        &[],
    ] {
        if ids.is_empty() {
            break;
        }
        let page = if include_attached {
            let mut params = indexed_params(&ids, sources, false);
            params["includeAttachedThreads"] = Value::Bool(true);
            match peer.call("thread/list", params).await {
                Err(error)
                    if error
                        .downcast_ref::<super::DaemonError>()
                        .is_some_and(|rpc| {
                            rpc.code == -32600
                                && rpc.message
                                    == "includeAttachedThreads requires a non-empty searchTerm"
                        }) =>
                {
                    include_attached = false;
                    indexed_page(&mut peer, &ids, sources, false).await
                }
                result => result,
            }
        } else {
            indexed_page(&mut peer, &ids, sources, false).await
        };
        let Ok(page) = page else { break };
        let Ok(indexed) = listed_ids(&page, &ids) else {
            break;
        };
        if !indexed.is_empty() {
            let matched: Vec<_> = ids
                .iter()
                .copied()
                .filter(|id| indexed.contains(id))
                .collect();
            // Only a saved root in the current account can appear in the catalog.
            let current = indexed_ids(&mut peer, &matched, sources, true)
                .await
                .unwrap_or_default();
            excluded.extend(matched.into_iter().filter(|id| !current.contains(id)));
            ids.retain(|id| !indexed.contains(id));
        }
    }
    Ok(excluded)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents_web::BrowserRequest;
    use crate::agents_web::BrowserTab;
    use crate::agents_web::client_message;
    use crate::agents_web::forward_daemon;

    #[cfg(unix)]
    #[tokio::test]
    async fn opening_withdraws_a_reply_when_final_membership_changes() -> anyhow::Result<()> {
        use futures::SinkExt;
        use futures::StreamExt;
        use tokio_tungstenite::tungstenite::Message;

        let thread = ThreadId::new();
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("opening.sock");
        let listener = tokio::net::UnixListener::bind(&path)?;
        let daemon = tokio::spawn(async move {
            for old in [false, true] {
                let (stream, _) = listener.accept().await?;
                let mut peer = tokio_tungstenite::accept_async(stream).await?;
                let mut read = false;
                let mut probes = 0;
                while let Some(Ok(Message::Text(frame))) = peer.next().await {
                    let request: Value = serde_json::from_str(&frame)?;
                    let mut response = match request["method"].as_str() {
                        Some("initialize") => json!({"result":{"userAgent":"codex/0.181.0"}}),
                        Some("initialized") => continue,
                        Some("thread/savedMembership") => {
                            probes += 1;
                            assert_eq!(request["params"]["threadId"], thread.to_string());
                            assert_eq!(
                                request["params"].get("includeLatestReply"),
                                (!read).then_some(&Value::Bool(true))
                            );
                            if old {
                                json!({"error":{"code":-32601,"message":"unknown method"}})
                            } else {
                                json!({"result":{"visible":!read}})
                            }
                        }
                        Some("thread/list") if old => {
                            assert_eq!(request["params"]["currentAccountOnly"], true);
                            let rows = if read {
                                json!([])
                            } else {
                                json!([{"id":thread}])
                            };
                            json!({"result":{"data":rows,"nextCursor":null}})
                        }
                        Some("thread/latestReply") => {
                            assert!(!read);
                            read = true;
                            json!({"result":{"message":"Saved private reply"}})
                        }
                        other => anyhow::bail!("unexpected opening request: {other:?}"),
                    };
                    response["id"] = request["id"].clone();
                    peer.send(Message::text(response.to_string())).await?;
                }
                assert!(read);
                assert_eq!(probes, if old { 1 } else { 2 });
            }
            anyhow::Ok(())
        });
        for _ in 0..2 {
            let error = saved_opening(&path, thread, true).await.unwrap_err();
            assert!(error.to_string().contains("account’s saved session list"));
        }
        daemon.await??;
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn opening_uses_only_a_visible_checked_excerpt() -> anyhow::Result<()> {
        use futures::SinkExt;
        use futures::StreamExt;
        use tokio_tungstenite::tungstenite::Message;

        let thread = ThreadId::new();
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("opening.sock");
        let listener = tokio::net::UnixListener::bind(&path)?;
        let daemon = tokio::spawn(async move {
            for (visible, text) in [
                (true, Some("Saved reply")),
                (true, None),
                (false, Some("Hidden")),
            ] {
                let (stream, _) = listener.accept().await?;
                let mut peer = tokio_tungstenite::accept_async(stream).await?;
                while let Some(Ok(Message::Text(frame))) = peer.next().await {
                    let req: Value = serde_json::from_str(&frame)?;
                    let result = match req["method"].as_str() {
                        Some("initialize") => json!({"userAgent":"codex/0.181.0"}),
                        Some("initialized") => continue,
                        Some("thread/savedMembership") => {
                            assert_eq!(
                                req["params"],
                                json!({"threadId":thread,"includeLatestReply":true})
                            );
                            json!({"visible":visible,"latestReply":{"message":text}})
                        }
                        _ => panic!("unexpected opening call"),
                    };
                    peer.send(Message::text(
                        json!({"id":req["id"],"result":result}).to_string(),
                    ))
                    .await?;
                }
            }
            anyhow::Ok(())
        });
        for message in [Some("Saved reply"), None] {
            assert_eq!(
                saved_opening(&path, thread, true).await?,
                json!({"threadId":thread,"message":message})
            );
        }
        assert!(saved_opening(&path, thread, true).await.is_err());
        daemon.await??;
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn indexed_sessions_wait_for_a_complete_account_check() -> anyhow::Result<()> {
        use futures::SinkExt;
        use futures::StreamExt;
        use tokio_tungstenite::tungstenite::Message;

        let current = ThreadId::new();
        let foreign = ThreadId::new();
        let live = ThreadId::new();
        let attached = ThreadId::new();
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("catalog.sock");
        let listener = tokio::net::UnixListener::bind(&path)?;
        let daemon = tokio::spawn(async move {
            for (legacy, scoped) in [
                (
                    true,
                    json!({"error":{"code":-32000,"message":"Unavailable"}}),
                ),
                (
                    false,
                    json!({"result":{"data":[{"id":current}],"nextCursor":"more"}}),
                ),
                (
                    false,
                    json!({"result":{"data":[{"id":current}],"nextCursor":null}}),
                ),
            ] {
                let (stream, _) = listener.accept().await?;
                let mut peer = tokio_tungstenite::accept_async(stream).await?;
                let mut replies =
                    vec![json!({"result":{"userAgent":"codex/0.174.0"}}), Value::Null];
                if legacy {
                    replies.push(json!({"error":{"code":-32600,"message":"includeAttachedThreads requires a non-empty searchTerm"}}));
                }
                let mut all = vec![json!({"id":current}), json!({"id":foreign})];
                if !legacy {
                    all.push(json!({"id":attached,"attachedToThreadId":current}));
                }
                replies.extend([
                    json!({"result":{"data":all,"nextCursor":null}}),
                    scoped,
                    json!({"result":{"data":[],"nextCursor":null}}),
                ]);
                let mut first = true;
                for mut reply in replies {
                    let frame = peer.next().await.context("Expected a catalog request")??;
                    let request: Value = serde_json::from_str(frame.to_text()?)?;
                    if request["method"] == "thread/list" {
                        let scoped = request["params"]["currentAccountOnly"] == true;
                        assert_eq!(
                            request["params"]["includeAttachedThreads"] == true,
                            !scoped && (first || !legacy)
                        );
                        first = false;
                    }
                    if reply.is_null() {
                        assert_eq!(request["method"], "initialized");
                        continue;
                    }
                    reply["id"] = request["id"].clone();
                    peer.send(Message::text(reply.to_string())).await?;
                }
            }
            anyhow::Ok(())
        });
        for expected in [
            vec![current, foreign],
            vec![current, foreign, attached],
            vec![foreign, attached],
        ] {
            assert_eq!(
                outside_catalog(&path, vec![current, foreign, attached, live]).await?,
                expected
            );
        }
        daemon.await??;
        Ok(())
    }

    #[test]
    fn occurrence_search_requires_a_bounded_request_and_catalog_membership() {
        let thread = ThreadId::new();
        let params = json!({"threadId":thread,"searchTerm":"map","cursor":null,"limit":25});
        for scope in [SearchScope::Archive, SearchScope::Catalog] {
            let method = format!("web/{}/searchOccurrences", scope.name());
            let request = json!({"id":3,"method":method,"params":params});
            let mut tab = BrowserTab::default();
            assert!(client_message(&request.to_string(), &mut tab, "/sample").is_err());
            tab.account_lookup = AccountLookup::Paged;
            assert_eq!(
                client_message(&request.to_string(), &mut tab, "/sample").is_ok(),
                scope == SearchScope::Catalog
            );
            tab.account_lookup = AccountLookup::Indexed;
            assert!(matches!(
                client_message(&request.to_string(), &mut tab, "/sample"),
                Ok(Some(BrowserRequest::OccurrenceSearch(_, actual, _))) if scope == actual
            ));
            for (key, value) in [
                ("limit", json!(26)),
                ("limit", json!(0)),
                ("cursor", json!("")),
                ("searchTerm", json!("   ")),
                ("role", json!("tool")),
                ("threadId", json!("other")),
                ("archived", json!(false)),
            ] {
                let mut bad = params.clone();
                bad[key] = value;
                assert!(OccurrenceSearch::parse(Some(&bad), scope).is_none());
            }
            let mut after = params.clone();
            after["cursor"] = json!("after");
            assert_eq!(
                OccurrenceSearch::parse(Some(&after), scope).is_some(),
                scope == SearchScope::Archive
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn occurrence_search_checks_membership_before_and_after_reading_the_page()
    -> anyhow::Result<()> {
        use futures::SinkExt;
        use futures::StreamExt;
        use tokio_tungstenite::tungstenite::Message;

        let thread = ThreadId::new();
        let dir = tempfile::tempdir()?;
        let socket = dir.path().join("search.sock");
        let listener = tokio::net::UnixListener::bind(&socket)?;
        let modes = [
            (SearchScope::Archive, AccountLookup::Indexed),
            (SearchScope::Catalog, AccountLookup::Indexed),
            (SearchScope::Catalog, AccountLookup::Paged),
        ];
        let cases = [
            "removed",
            "unsupported",
            "found",
            "absent",
            "empty",
            "oversized",
        ];
        let request = move |scope| {
            json!({"threadId":thread,"searchTerm":"map","role":"user",
            "cursor":if scope==SearchScope::Archive {Some("after")} else {None}, "limit":1})
        };
        let daemon = tokio::spawn(async move {
            for (scope, lookup) in modes {
                let archived = scope == SearchScope::Archive;
                for case in cases {
                    let (stream, _) = listener.accept().await?;
                    let mut peer = tokio_tungstenite::accept_async(stream).await?;
                    let mut methods = vec!["initialize", "initialized", "thread/list"];
                    if case != "absent" {
                        methods.push("thread/searchOccurrences");
                        if case != "unsupported" {
                            methods.push("thread/list");
                        }
                    }
                    if !archived && matches!(case, "absent" | "removed") {
                        methods.push("thread/list");
                    }
                    let mut searched = false;
                    for method in methods {
                        let frame = peer
                            .next()
                            .await
                            .context("Expected saved search request")??;
                        let req: Value = serde_json::from_str(frame.to_text()?)?;
                        assert_eq!(req["method"], method);
                        let mut reply = match method {
                            "initialize" => {
                                let version = if lookup == AccountLookup::Paged {
                                    "0.170.0"
                                } else {
                                    "0.180.0"
                                };
                                json!({"result":{"userAgent":format!("codex/{version}")}})
                            }
                            "initialized" => continue,
                            "thread/list" => {
                                let p = &req["params"];
                                if lookup == AccountLookup::Indexed {
                                    assert_eq!(p["includedThreadIds"], json!([thread]));
                                    assert_eq!(p["limit"], 1);
                                } else {
                                    assert!(p.get("includedThreadIds").is_none());
                                    assert_eq!(p["limit"], LIMIT);
                                }
                                assert_eq!(p["archived"], archived);
                                assert_eq!(p["currentAccountOnly"], true);
                                assert_eq!(p["useStateDbOnly"], true);
                                let rows = if case == "absent" || (case == "removed" && searched) {
                                    json!([])
                                } else {
                                    json!([{"id":thread,"source":"cli","ephemeral":false}])
                                };
                                json!({"result":{"data":rows,"nextCursor":null}})
                            }
                            _ => {
                                searched = true;
                                assert_eq!(req["params"], request(scope));
                                if case == "unsupported" {
                                    json!({"error":{"code":-32601,"message":"search is not supported yet"}})
                                } else {
                                    let hit = json!({"turnId":"t","itemId":"i","turnCursor":"attempt","snippet":"map","snippetMatchRange":{"start":0,"end":3}});
                                    let rows = match case {
                                        "empty" => vec![],
                                        "oversized" => vec![hit.clone(), hit],
                                        _ => vec![hit],
                                    };
                                    json!({"result":{"data":rows,"nextCursor":null}})
                                }
                            }
                        };
                        reply["id"] = req["id"].clone();
                        peer.send(Message::text(reply.to_string())).await?;
                    }
                }
            }
            anyhow::Ok(())
        });
        for (scope, _) in modes {
            let search = OccurrenceSearch::parse(Some(&request(scope)), scope).unwrap();
            for case in cases {
                let page = search.page(&socket, scope).await;
                match case {
                    "absent" | "removed" => assert_eq!(
                        page.unwrap_err().downcast::<SearchUnavailable>().unwrap().0,
                        scope
                    ),
                    "unsupported" => assert!(page?.is_none()),
                    "empty" => assert!(page?.unwrap().data.is_empty()),
                    "oversized" => assert!(
                        page.unwrap_err()
                            .to_string()
                            .contains("Invalid saved message search page")
                    ),
                    _ => assert_eq!(page?.unwrap().data[0].turn_cursor, "attempt"),
                }
            }
        }
        daemon.await??;
        Ok(())
    }

    #[test]
    fn accepts_only_observed_loaded_ids_from_the_current_snapshot() {
        let first = ThreadId::new();
        let second = ThreadId::new();
        let mut tab = BrowserTab::default();
        let query = |tab: &mut BrowserTab, ids: Value| {
            matches!(client_message(&json!({"id":9,"method":"web/catalog/loadedMembership","params":{"threadIds":ids}}).to_string(),tab,"/sample"), Ok(Some(BrowserRequest::CatalogMembership(_, _))))
        };
        let list = |tab: &mut BrowserTab, id: i32, cursor: Option<&str>| {
            assert!(
                client_message(
                    &json!({"id":id,"method":"thread/loaded/list","params":{"cursor":cursor}})
                        .to_string(),
                    tab,
                    "/sample"
                )
                .is_ok()
            );
        };
        let result = |tab: &mut BrowserTab, id: i32, thread: ThreadId| {
            forward_daemon(
                &json!({"id":id,"result":{"data":[thread]}}).to_string(),
                tab,
            );
        };
        assert!(!query(&mut tab, json!([first])));
        list(&mut tab, 1, None);
        result(&mut tab, 99, first);
        assert!(!query(&mut tab, json!([first])));
        result(&mut tab, 1, first);
        list(&mut tab, 2, Some("more"));
        result(&mut tab, 2, second);
        assert!(query(&mut tab, json!([first, second])));
        for bad in [
            json!([]),
            json!(["invalid"]),
            json!([first, first]),
            json!([ThreadId::new()]),
            json!(vec![first; 101]),
        ] {
            assert!(!query(&mut tab, bad));
        }
        list(&mut tab, 3, None);
        assert!(!query(&mut tab, json!([first])));
        result(&mut tab, 3, second);
        forward_daemon(
            r#"{"method":"account/updated","params":{"reason":"workspaceRoutingReady"}}"#,
            &mut tab,
        );
        assert!(query(&mut tab, json!([second])));
        list(&mut tab, 4, Some("more"));
        forward_daemon(r#"{"method":"account/updated","params":{}}"#, &mut tab);
        result(&mut tab, 4, first);
        assert!(!query(&mut tab, json!([second])));
        assert!(!query(&mut tab, json!([first])));
    }

    #[test]
    fn requires_a_supported_daemon_and_a_complete_exact_id_page() {
        for ua in [
            "codex/0.171.0 (test)",
            "codex/0.172.0",
            "codex/1.0.0",
            "editor/client/0.175.0 (test)",
        ] {
            assert_eq!(
                account_lookup(&json!({"userAgent":ua})),
                AccountLookup::Indexed,
                "{ua}"
            );
        }
        for ua in [
            "",
            "codex/0.170.9",
            "editor/client/0.130.0 (test)",
            "codex/0.171.0-alpha.3",
            "codex/unknown",
            "codex/0.171",
        ] {
            assert_ne!(
                account_lookup(&json!({"userAgent":ua})),
                AccountLookup::Indexed,
                "{ua}"
            );
        }
        let id = ThreadId::new();
        let row = json!({"id":id,"name":"not returned"});
        assert_eq!(
            listed_ids(&json!({"data":[row],"nextCursor":null}), &[id]).unwrap(),
            HashSet::from([id])
        );
        for bad in [
            json!({}),
            json!({"data":[]}),
            json!({"data":[],"nextCursor":"more"}),
            json!({"data":[row,row],"nextCursor":null}),
            json!({"data":[{"id":ThreadId::new()}],"nextCursor":null}),
        ] {
            assert!(listed_ids(&bad, &[id]).is_err());
        }
    }
}
