//! Resolve the selected session's checkout from daemon-owned directories.
use super::BrowserTab;
use super::DaemonRpc;
use super::JSONRPCRequest;
use super::RequestId;
use super::WithParams;
use super::WorktreeDirectory;
use super::rpc_error;
use super::rpc_method_unavailable;
use super::worktree_diff;
use codex_protocol::ThreadId;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use std::path::Path;
use std::path::PathBuf;

pub(super) const CATALOG_PREFIX: &str = "web-catalog-worktree:";
const READ_WORKTREE: &str = "thread/worktree/read";

#[derive(Default)]
pub(super) struct CatalogPreview {
    visit: u64,
    pub(super) thread: Option<String>,
}

impl CatalogPreview {
    pub(super) fn request(&mut self, request: &JSONRPCRequest) -> Option<String> {
        let params = request.params.as_ref()?.as_object()?;
        let thread = params.get("threadId")?.as_str()?;
        if params.len() != 1 || ThreadId::from_string(thread).ok()?.to_string() != thread {
            return None;
        }
        self.visit = self.visit.wrapping_add(1);
        self.thread = Some(thread.to_owned());
        let id = format!("{CATALOG_PREFIX}{}", json!([self.visit, request.id]));
        Some(
            json!({
                "id": id,
                "method": READ_WORKTREE,
                "params": {"threadId": thread, "currentAccountOnly": true},
            })
            .to_string(),
        )
    }

    pub(super) fn response(&mut self, key: &str, text: &str) -> Option<String> {
        let (visit, id): (u64, RequestId) = serde_json::from_str(key).ok()?;
        if visit != self.visit || self.thread.take().is_none() {
            return Some(rpc_error(Some(&id), -32602, "The session preview changed."));
        }
        let mut reply: Value = serde_json::from_str(text).ok()?;
        if let Some(code) = reply["error"]["code"].as_i64()
            && let Some(message) = reply["error"]["message"].as_str()
            && rpc_method_unavailable(code, message, READ_WORKTREE)
        {
            return Some(rpc_error(
                Some(&id),
                -32601,
                "This daemon does not support worktree previews.",
            ));
        }
        reply["id"] = json!(id);
        Some(reply.to_string())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    thread_id: String,
    turn_id: Option<String>,
    item_id: Option<String>,
}

struct Command {
    thread_id: String,
    turn_id: String,
    id: String,
    cwd: PathBuf,
    settled: bool,
}

#[derive(Default)]
pub(super) struct Commands {
    page: Option<Command>,
    live: Option<Command>,
    older_turns: bool,
}

impl Commands {
    pub(super) fn is_empty(&self) -> bool {
        self.page.is_none() && self.live.is_none()
    }

    fn directory(&self, thread: &str, turn: &str, item: &str, paginated: bool) -> Option<&Path> {
        // A focus request for the settled page can cross the next live command.
        let page = self
            .page
            .as_ref()
            .filter(|cmd| self.live.is_none() || paginated && cmd.settled);
        self.live
            .iter()
            .chain(page)
            .find(|cmd| cmd.thread_id == thread && cmd.turn_id == turn && cmd.id == item)
            .map(|cmd| cmd.cwd.as_path())
    }
}

#[derive(Deserialize)]
struct HistoryItem {
    #[serde(default, rename = "type")]
    kind: String,
    id: Option<String>,
    cwd: Option<PathBuf>,
}

impl HistoryItem {
    fn command(self, thread: &str, turn: &str, settled: bool) -> Option<Command> {
        let cwd = self.cwd?;
        if self.kind != "commandExecution" || !cwd.is_absolute() {
            return None;
        }
        Some(Command {
            thread_id: thread.into(),
            turn_id: turn.into(),
            id: self.id?,
            cwd,
            settled,
        })
    }
}

// Read only command identity and directory from the bounded page already sent to the tab.
#[derive(Deserialize)]
struct Turn {
    id: Option<String>,
    status: Option<String>,
    #[serde(default)]
    items: Vec<HistoryItem>,
}

fn newest_command(turns: Vec<Turn>, thread: &str) -> Option<Command> {
    turns.into_iter().find_map(|turn| {
        let id = turn.id?;
        let settled = turn.status.as_deref() == Some("completed");
        turn.items
            .into_iter()
            .rev()
            .find_map(|item| item.command(thread, &id, settled))
    })
}

pub(super) enum Lookup {
    Unavailable,
    Session,
    Recent,
    Command(PathBuf),
    Saved { turn: String, item: String },
}

impl Lookup {
    pub(super) fn parse(value: Value, tab: &BrowserTab) -> Option<(String, Self, PathBuf)> {
        let Request {
            thread_id,
            turn_id,
            item_id,
        } = serde_json::from_value(value).ok()?;
        let hint = match (turn_id, item_id) {
            (None, None) => None,
            (Some(turn), Some(item)) if !turn.is_empty() && !item.is_empty() => Some((turn, item)),
            _ => return None,
        };
        if !tab.owns_readable_thread(&thread_id) {
            return None;
        }
        let thread = tab.readable_thread(&thread_id)?;
        let cwd = match &thread.environments.checkout {
            WorktreeDirectory::Session => &thread.cwd,
            WorktreeDirectory::Local(cwd) => cwd,
            WorktreeDirectory::Unavailable => {
                return Some((thread_id, Self::Unavailable, thread.cwd.clone()));
            }
        };
        let lookup = if let Some((turn, item)) = hint {
            let mode = thread.history_mode.as_deref();
            let paginated = mode == Some("paginated") && !thread.ephemeral;
            if let Some(dir) = tab
                .worktree_commands
                .directory(&thread_id, &turn, &item, paginated)
            {
                Self::Command(dir.to_owned())
            } else if mode == Some("legacy") || thread.ephemeral {
                Self::Session
            } else {
                Self::Saved { turn, item }
            }
        } else if tab.worktree_commands.older_turns
            && tab.worktree_commands.is_empty()
            && !thread.ephemeral
        {
            Self::Recent
        } else {
            Self::Session
        };
        Some((thread_id, lookup, cwd.clone()))
    }

    pub(super) async fn read(
        self,
        thread: &str,
        cwd: &Path,
        socket: &Path,
    ) -> anyhow::Result<Value> {
        let command = match self {
            Self::Unavailable => return Ok(json!({"worktree":null})),
            Self::Session => None,
            Self::Recent => recent_command(socket, thread).await,
            Self::Command(cwd) => Some(cwd),
            Self::Saved { turn, item } => saved_command(socket, thread, &turn, &item).await,
        };
        worktree_diff::current(cwd, command).await
    }
}

async fn recent_command(socket: &Path, thread: &str) -> Option<PathBuf> {
    let mut peer = DaemonRpc::new_with_human_approval(socket, "codex_agents_web_worktree", false)
        .await
        .ok()?;
    let result = peer
        .call("thread/latestCommandCwd", json!({"threadId":thread}))
        .await
        .ok()?;
    let cwd = PathBuf::from(result["cwd"].as_str()?);
    cwd.is_absolute().then_some(cwd)
}

async fn saved_command(socket: &Path, thread: &str, turn: &str, item: &str) -> Option<PathBuf> {
    let mut peer = DaemonRpc::new_with_human_approval(socket, "codex_agents_web_worktree", false)
        .await
        .ok()?;
    let result = peer
        .call(
            "thread/items/read",
            json!({
                "threadId":thread, "turnId":turn, "itemIds":[item], "deferImages":true,
                "deferOutput":{"commandExecution":true}
            }),
        )
        .await
        .ok()?;
    let [entry] = result["data"].as_array()?.as_slice() else {
        return None;
    };
    let command = &entry["item"];
    if entry["turnId"] != turn || command["id"] != item || command["type"] != "commandExecution" {
        return None;
    }
    let cwd = PathBuf::from(command["cwd"].as_str()?);
    cwd.is_absolute().then_some(cwd)
}

fn may_contain_command(text: &str) -> bool {
    // Escaped JSON can spell the discriminator without its literal bytes.
    text.contains("commandExecution") || text.contains(r"\u")
}

#[derive(Deserialize)]
pub(super) struct OpeningPage<'a> {
    #[serde(borrow)]
    data: &'a serde_json::value::RawValue,
    #[serde(rename = "nextCursor")]
    next_cursor: Option<String>,
}

pub(super) fn initial_commands(opening: Option<OpeningPage<'_>>, thread: &str) -> Commands {
    let Some(opening) = opening else {
        return Commands::default();
    };
    let text = opening.data.get();
    let page = if may_contain_command(text) {
        serde_json::from_str(text)
            .ok()
            .and_then(|turns| newest_command(turns, thread))
    } else {
        None
    };
    Commands {
        page,
        live: None,
        older_turns: opening.next_cursor.is_some(),
    }
}

pub(super) fn observe(tab: &mut BrowserTab, text: &str, started: bool) {
    if !tab.readable_selection
        || (!started && !tab.worktree_commands.is_empty())
        || !may_contain_command(text)
    {
        return;
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Note {
        thread_id: String,
        turn_id: String,
        item: HistoryItem,
    }
    let Ok(WithParams { params: note }) = serde_json::from_str::<WithParams<Note>>(text) else {
        return;
    };
    if tab.owns_readable_thread(&note.thread_id)
        && let Some(command) = note.item.command(&note.thread_id, &note.turn_id, false)
    {
        tab.worktree_commands.live = Some(command);
    }
}

pub(super) fn observe_read_page(tab: &mut BrowserTab, text: &str) {
    #[derive(Deserialize)]
    struct Reply<'a> {
        #[serde(borrow)]
        result: OpeningPage<'a>,
    }
    if tab.worktree_commands.is_empty()
        && let Some(thread) = &tab.thread
        && tab.owns_readable_thread(&thread.id)
        && let Ok(reply) = serde_json::from_str::<Reply>(text)
    {
        tab.worktree_commands = initial_commands(Some(reply.result), &thread.id);
    }
}
