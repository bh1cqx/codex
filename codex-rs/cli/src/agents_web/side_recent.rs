//! Read recent side-chat labels for a page of session owners.
use super::DaemonError;
use super::DaemonRpc;
use super::catalog_membership;
use super::side;
use anyhow::Context;
use anyhow::ensure;
use codex_protocol::ThreadId;
#[cfg(target_os = "linux")]
use codex_utils_absolute_path::AbsolutePathBuf;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use std::collections::HashMap;
use std::collections::HashSet;
use std::path::Path;
use std::path::PathBuf;
#[cfg(target_os = "linux")]
use std::time::Duration;

const MAX_IDS: usize = 100;
const RECENT_SLOTS: usize = 3;
const RECENT_SECONDS: i64 = 24 * 60 * 60;
// A visible catalog renews its verified owners once a minute.
pub(super) const WATCH_TTL: std::time::Duration = std::time::Duration::from_secs(120);

pub(super) struct Lookup {
    pub(super) id: super::RequestId,
    pub(super) scope: Scope,
    pub(super) changed: HashSet<ThreadId>,
    pub(super) result: futures::future::BoxFuture<'static, anyhow::Result<Page>>,
}

#[derive(Default)]
pub(super) struct Page {
    pub(super) owners: Vec<ThreadId>,
    pub(super) chats: Vec<Chat>,
    pub(super) idle_chats: Vec<Chat>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Chat {
    pub(super) parent_id: ThreadId,
    pub(super) id: ThreadId,
    pub(super) name: Option<String>,
    pub(super) preview: String,
    pub(super) updated_at: i64,
    pub(super) active: bool,
    pub(super) idle: bool,
    pub(super) storage: &'static str,
}

fn id(value: &Value) -> Option<ThreadId> {
    let text = value.as_str()?;
    ThreadId::from_string(text)
        .ok()
        .filter(|id| id.to_string() == text)
}

pub(super) fn changed(parent: ThreadId) -> String {
    json!({"method":"web/sideConversation/changed","params":{"threadId":parent}}).to_string()
}

pub(super) enum Scope {
    Parents(Vec<ThreadId>),
    Active(ThreadId),
}

impl Scope {
    pub(super) fn requests(&self, parent: &ThreadId) -> bool {
        matches!(self, Self::Parents(parents) if parents.contains(parent))
    }
}

pub(super) fn scope(params: Option<&Value>) -> Option<Scope> {
    let fields = params?.as_object()?;
    if fields.len() != 1 {
        return None;
    }
    if let Some(child) = fields.get("activeThreadId") {
        return id(child).map(Scope::Active);
    }
    let values = fields.get("threadIds")?.as_array()?;
    if values.is_empty() || values.len() > MAX_IDS {
        return None;
    }
    let ids: Vec<_> = values.iter().map(id).collect::<Option<_>>()?;
    (ids.iter().collect::<HashSet<_>>().len() == ids.len()).then_some(Scope::Parents(ids))
}

async fn saved_parents(
    peer: &mut DaemonRpc,
    requested: &[ThreadId],
) -> anyhow::Result<HashMap<ThreadId, PathBuf>> {
    let mut saved = HashMap::new();
    let mut missing = requested.to_vec();
    for sources in [catalog_membership::NAMED_SOURCES, &[]] {
        if missing.is_empty() {
            break;
        }
        let page = peer
            .list_thread_metadata(catalog_membership::indexed_params(&missing, sources, true))
            .await?;
        let mut found = HashSet::new();
        for row in page["data"].as_array().context("Invalid session page")? {
            let Some(parent) = id(&row["id"]) else {
                continue;
            };
            if !missing.contains(&parent) {
                continue;
            }
            found.insert(parent);
            if row["archived"] != true
                && row["ephemeral"] == false
                && row["attachedToThreadId"].is_null()
                && row["historyMode"] == "paginated"
                && let Some(path) = row["path"].as_str()
            {
                saved.insert(parent, PathBuf::from(path));
            }
        }
        missing.retain(|id| !found.contains(id));
    }
    Ok(saved)
}

// A legacy daemon only accepts one parent at a time. A verified index can skip empty parents.
#[cfg(target_os = "linux")]
async fn legacy_parents(
    peer: &DaemonRpc,
    home: &Path,
    parents: &HashMap<ThreadId, PathBuf>,
) -> anyhow::Result<Vec<ThreadId>> {
    use std::os::unix::fs::MetadataExt;
    let pid = peer
        .socket
        .get_ref()
        .peer_cred()?
        .pid()
        .context("Missing daemon process ID")?;
    let filename = codex_state::SqliteConfig::from_sqlite_home_with_nfs_enforcement(
        AbsolutePathBuf::from_absolute_path(home)?,
        /*enforce_delete_on_nfs*/ false,
    )
    .state_db_path()
    .file_name()
    .context("Missing state database filename")?
    .to_owned();
    let (path, identity) = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        let mut opened = None;
        for entry in std::fs::read_dir(format!("/proc/{pid}/fd"))? {
            let fd = entry?.path();
            let Ok(path) = std::fs::read_link(&fd) else {
                continue;
            };
            if path.file_name() != Some(&filename) {
                continue;
            }
            let file = std::fs::metadata(&fd)?;
            let identity = (file.dev(), file.ino());
            if let Some((_, previous)) = &opened {
                ensure!(identity == *previous, "Ambiguous daemon state database");
            }
            opened = Some((path, identity));
        }
        opened.context("Cannot identify the daemon's open state database")
    })
    .await??;
    let sqlite = codex_state::SqliteConfig::from_sqlite_home_with_nfs_enforcement(
        AbsolutePathBuf::from_absolute_path(path.parent().context("Missing state directory")?)?,
        /*enforce_delete_on_nfs*/ false,
    );
    let pool = sqlite
        .open_read_only_pool(&path, Some(Duration::from_secs(1)))
        .await?;
    let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
        "SELECT p.id, p.rollout_path FROM threads AS p WHERE p.id IN (",
    );
    let mut ids = query.separated(", ");
    for parent in parents.keys() {
        ids.push_bind(parent.to_string());
    }
    query.push(") AND NOT EXISTS (SELECT 1 FROM threads AS child WHERE child.attached_thread_parent_id = p.id AND child.archived = 0)");
    let empty: Vec<(String, String)> = query.build_query_as().fetch_all(&pool).await?;
    pool.close().await;
    let current = tokio::fs::metadata(&path).await?;
    ensure!(
        (current.dev(), current.ino()) == identity,
        "Daemon state database changed"
    );
    let mut needed: HashSet<_> = parents.keys().copied().collect();
    for (text, path) in empty {
        if let Ok(parent) = ThreadId::from_string(&text)
            && parents.get(&parent).is_some_and(|p| p == Path::new(&path))
        {
            needed.remove(&parent);
        }
    }
    Ok(needed.into_iter().collect())
}

#[cfg(not(target_os = "linux"))]
async fn legacy_parents(
    _: &DaemonRpc,
    _: &Path,
    parents: &HashMap<ThreadId, PathBuf>,
) -> anyhow::Result<Vec<ThreadId>> {
    Ok(parents.keys().copied().collect())
}

fn list_params(
    parents: &[ThreadId],
    batched: bool,
    since: Option<i64>,
    cursor: Option<&str>,
    limit: usize,
) -> Value {
    let mut params = json!({"attachedToThreadId":relation(parents, batched),"currentAccountOnly":true,"archived":false,"modelProviders":[],
           "useStateDbOnly":true,"sortKey":"updated_at","sortDirection":"desc","limit":limit});
    if let Some(since) = since {
        params["updatedSince"] = json!(since);
    }
    if let Some(cursor) = cursor {
        params["cursor"] = json!(cursor);
    }
    params
}

fn first_page_size(owners: usize) -> usize {
    // One extra recent row can establish the cutoff after checking loaded children.
    (owners * (RECENT_SLOTS + 1)).min(MAX_IDS)
}

fn relation(parents: &[ThreadId], batched: bool) -> Value {
    if batched {
        json!(parents)
    } else {
        json!(parents[0])
    }
}

struct Saved {
    chat: Chat,
    boundary: String,
}

impl Chat {
    fn rank(&self, other: &Self) -> std::cmp::Ordering {
        other
            .active
            .cmp(&self.active)
            .then_with(|| other.updated_at.cmp(&self.updated_at))
            .then_with(|| other.id.to_string().cmp(&self.id.to_string()))
    }
}

async fn keep_rows(
    home: &Path,
    rows: &[Value],
    owners: &[ThreadId],
    since: i64,
    loaded_only: bool,
    seen: &mut HashSet<ThreadId>,
    kept: &mut HashMap<ThreadId, Vec<Saved>>,
) -> anyhow::Result<()> {
    for row in rows {
        let Some(parent) = id(&row["attachedToThreadId"]) else {
            continue;
        };
        ensure!(
            owners.contains(&parent),
            "The daemon returned a side chat for another parent"
        );
        let (Some(child), Some(updated_at), Some(path)) = (
            id(&row["id"]),
            row["updatedAt"].as_i64(),
            row["path"].as_str(),
        ) else {
            continue;
        };
        let active = row["status"]["type"] == "active";
        let idle = row["status"]["type"] == "idle";
        if child == parent
            || row["archived"] == true
            || row["ephemeral"] != false
            || (!active && !idle && (loaded_only || updated_at < since))
        {
            continue;
        }
        let mut chat = Chat {
            parent_id: parent,
            id: child,
            name: None,
            preview: String::new(),
            updated_at,
            active,
            idle,
            storage: "attached",
        };
        let siblings = kept.entry(parent).or_default();
        if seen.contains(&child)
            || (!active
                && !idle
                && siblings
                    .get(RECENT_SLOTS - 1)
                    .is_some_and(|last| !chat.rank(&last.chat).is_lt()))
        {
            continue;
        }
        let Ok(Some(boundary)) = side::checkpoint(home, Path::new(path), parent, child).await
        else {
            continue;
        };
        seen.insert(child);
        chat.name = side::listed_name(row).map(str::to_owned);
        siblings.push(Saved { chat, boundary });
        // Keep only the recent prefix ordered while collecting additional loaded chats.
        let last = siblings.len() - 1;
        if last < RECENT_SLOTS {
            siblings.sort_unstable_by(|a, b| a.chat.rank(&b.chat));
        } else if siblings[last]
            .chat
            .rank(&siblings[RECENT_SLOTS - 1].chat)
            .is_lt()
        {
            siblings.swap(last, RECENT_SLOTS - 1);
            if !siblings[last].chat.active && !siblings[last].chat.idle {
                siblings.pop();
            }
            siblings[..RECENT_SLOTS].sort_unstable_by(|a, b| a.chat.rank(&b.chat));
        }
    }
    Ok(())
}

async fn saved_recent(
    peer: &mut DaemonRpc,
    home: &Path,
    owners: &HashMap<ThreadId, PathBuf>,
    since: i64,
) -> anyhow::Result<Vec<Saved>> {
    if owners.is_empty() {
        return Ok(Vec::new());
    }
    let all: Vec<_> = owners.keys().copied().collect();
    let batched = all.len() > 1;
    let first = peer
        .list_thread_metadata(list_params(
            &all,
            batched,
            None,
            None,
            first_page_size(all.len()),
        ))
        .await;
    let (batched, groups, mut initial) = match first {
        Ok(page) => (batched, vec![all], Some(page)),
        Err(error)
            if batched
                && error.downcast_ref::<DaemonError>().is_some_and(|e| {
                    matches!(e.code, -32600 | -32602)
                        && e.message.contains("sequence")
                        && e.message.contains("string")
                }) =>
        {
            let needed = legacy_parents(peer, home, owners).await.unwrap_or(all);
            (
                false,
                needed.into_iter().map(|parent| vec![parent]).collect(),
                None,
            )
        }
        Err(error) => return Err(error),
    };
    if groups.is_empty() {
        return Ok(Vec::new());
    }
    let mut loaded = None;
    let mut kept: HashMap<ThreadId, Vec<Saved>> = HashMap::new();
    let mut seen = HashSet::new();
    for mut group in groups {
        let mut limit = first_page_size(group.len());
        let scope = relation(&group, batched);
        let mut page = match initial.take() {
            Some(page) => page,
            None => {
                peer.list_thread_metadata(list_params(&group, batched, None, None, limit))
                    .await?
            }
        };
        let rows = page["data"]
            .as_array()
            .context("Invalid recent side chat page")?;
        // A complete attachment page already includes older active children.
        if !page["nextCursor"].is_null() {
            let loaded = match &loaded {
                Some(ids) => ids,
                None => {
                    let snapshot = peer.call("thread/loaded/list", json!({})).await?;
                    ensure!(
                        snapshot["nextCursor"].is_null(),
                        "Incomplete loaded session list"
                    );
                    loaded.insert(
                        snapshot["data"]
                            .as_array()
                            .context("Invalid loaded session list")?
                            .iter()
                            .filter_map(id)
                            .filter(|id| !owners.contains_key(id))
                            .collect::<Vec<_>>(),
                    )
                }
            };
            let listed: HashSet<_> = rows.iter().filter_map(|row| id(&row["id"])).collect();
            let unseen: Vec<_> = loaded
                .iter()
                .copied()
                .filter(|id| !listed.contains(id))
                .collect();
            for ids in unseen.chunks(MAX_IDS) {
                let params = json!({"attachedToThreadId":scope,"includedThreadIds":ids,"currentAccountOnly":true,"archived":false,
                              "modelProviders":[],"useStateDbOnly":true,"limit":ids.len()});
                let loaded_page = peer.list_thread_metadata(params).await?;
                let rows = loaded_page["data"]
                    .as_array()
                    .context("Invalid loaded side chat page")?;
                ensure!(
                    rows.iter()
                        .all(|r| id(&r["id"]).is_some_and(|child| ids.contains(&child))),
                    "Unexpected loaded side chat"
                );
                keep_rows(home, rows, &group, since, true, &mut seen, &mut kept).await?;
            }
        }
        let mut cursors = HashSet::new();
        loop {
            let rows = page["data"].as_array().context("Invalid side chat page")?;
            ensure!(
                rows.iter().all(|r| r["attachedToThreadId"].is_string()),
                "Unsupported side chat relation"
            );
            keep_rows(home, rows, &group, since, false, &mut seen, &mut kept).await?;
            if page["nextCursor"].is_null() {
                break;
            }
            let next = page["nextCursor"]
                .as_str()
                .filter(|s| !s.is_empty())
                .context("Invalid side chat cursor")?;
            let oldest = rows.last().and_then(|r| r["updatedAt"].as_i64());
            if oldest.is_some_and(|time| time < since) {
                break;
            }
            let before = group.len();
            // Rows with the same update second can still outrank the last link by ID.
            group.retain(|parent| {
                let Some(last) = kept
                    .get(parent)
                    .and_then(|chats| chats.get(RECENT_SLOTS - 1))
                else {
                    return true;
                };
                !last.chat.active && oldest.is_none_or(|time| last.chat.updated_at <= time)
            });
            if group.is_empty() {
                break;
            }
            let cursor = if group.len() == before {
                ensure!(
                    cursors.insert(next.to_owned()),
                    "Repeated recent side chat cursor"
                );
                // Grow through a long tie or a run of uncommitted chats.
                limit = (limit * 2).min(MAX_IDS);
                Some(next)
            } else {
                // Seek again for the owners still missing links.
                cursors.clear();
                limit = first_page_size(group.len());
                None
            };
            page = peer
                .list_thread_metadata(list_params(&group, batched, Some(since), cursor, limit))
                .await?;
        }
    }
    Ok(kept.into_values().flatten().collect())
}

/// The metadata read is only a routing hint. Both account-scoped lists and the
/// saved checkpoint still have to agree before any child reaches the browser.
async fn active_parent(
    peer: &mut DaemonRpc,
    child: ThreadId,
    watched: &[ThreadId],
) -> Option<ThreadId> {
    let reply = peer.read_thread_metadata(child).await.ok()?;
    let row = &reply["thread"];
    let parent = id(&row["attachedToThreadId"])?;
    (id(&row["id"]) == Some(child)
        && row["threadSource"] == side::SOURCE
        && row["ephemeral"] == false
        && parent != child
        && watched.contains(&parent))
    .then_some(parent)
}

pub(super) async fn list(
    socket: &Path,
    home: &Path,
    mut requested: Vec<ThreadId>,
    active: Option<ThreadId>,
    temporary: Option<Chat>,
) -> anyhow::Result<Page> {
    let (mut peer, info) = DaemonRpc::initialized(socket, "codex_agents_web_side", false).await?;
    ensure!(
        peer.account_lookup == catalog_membership::AccountLookup::Indexed
            && info["codexHome"]
                .as_str()
                .is_some_and(|path| Path::new(path) == home),
        "Session home changed"
    );
    if let Some(child) = active {
        let Some(parent) = active_parent(&mut peer, child, &requested).await else {
            return Ok(Page::default());
        };
        requested = vec![parent];
    }
    let since = chrono::Utc::now().timestamp() - RECENT_SECONDS;
    let owners = saved_parents(&mut peer, &requested).await?;
    let kept = saved_recent(&mut peer, home, &owners, since).await?;
    if let Some(child) = active
        && !kept.iter().any(|row| row.chat.id == child)
    {
        return Ok(Page::default());
    }
    let named = kept
        .iter()
        .filter(|s| s.chat.name.is_some())
        .map(|s| s.chat.id)
        .collect();
    let names = codex_rollout::find_thread_name_entries_by_ids(home, &named).await?;
    let mut chats = Vec::new();
    for Saved { mut chat, boundary } in kept {
        chat.name = side::saved_name(
            chat.name,
            &boundary,
            names
                .get(&chat.id)
                .map(|e| (e.thread_name.as_str(), e.updated_at.as_str())),
        );
        chats.push(chat);
    }
    if let Some(chat) = temporary
        && requested.contains(&chat.parent_id)
        && (chat.active || chat.idle || chat.updated_at >= since)
    {
        chats.push(chat);
    }
    chats.sort_unstable_by(Chat::rank);
    let mut counts = HashMap::<ThreadId, usize>::new();
    let mut page = Page {
        owners: owners.into_keys().collect(),
        ..Page::default()
    };
    for chat in chats {
        let count = counts.entry(chat.parent_id).or_default();
        *count += 1;
        if chat.active || (chat.updated_at >= since && *count <= RECENT_SLOTS) {
            page.chats.push(chat);
        } else if chat.idle {
            page.idle_chats.push(chat);
        }
    }
    let native_preview = peer.matching_build;
    side::fill_prompt_previews(
        &mut peer,
        page.chats
            .iter_mut()
            .chain(&mut page.idle_chats)
            .filter(|chat| chat.storage == "attached" && chat.name.is_none())
            .map(|chat| (chat.id, &mut chat.preview)),
        native_preview,
    )
    .await;
    Ok(page)
}
