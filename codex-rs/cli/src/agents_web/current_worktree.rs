//! Resolve the selected session's checkout from daemon-owned directories.
use super::BrowserTab;
use super::DaemonRpc;
use super::WithParams;
use super::WorktreeDirectory;
use super::worktree_diff;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use std::path::Path;
use std::path::PathBuf;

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
struct Page {
    #[serde(default)]
    data: Vec<Turn>,
}

#[derive(Deserialize)]
struct Turn {
    id: Option<String>,
    status: Option<String>,
    #[serde(default)]
    items: Vec<HistoryItem>,
}

impl Page {
    fn command(self, thread: &str) -> Option<Command> {
        self.data.into_iter().find_map(|turn| {
            let id = turn.id?;
            let settled = turn.status.as_deref() == Some("completed");
            turn.items
                .into_iter()
                .rev()
                .find_map(|item| item.command(thread, &id, settled))
        })
    }
}

pub(super) enum Lookup {
    Unavailable,
    Session,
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
            Self::Command(cwd) => Some(cwd),
            Self::Saved { turn, item } => saved_command(socket, thread, &turn, &item).await,
        };
        worktree_diff::current(cwd, command).await
    }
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

pub(super) fn initial_commands(text: Option<&str>, thread: &str) -> Commands {
    let page = text
        .filter(|text| may_contain_command(text))
        .and_then(|text| serde_json::from_str::<Page>(text).ok())
        .and_then(|page| page.command(thread));
    Commands { page, live: None }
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
    struct Reply {
        result: Page,
    }
    if tab.worktree_commands.is_empty()
        && let Some(thread) = &tab.thread
        && tab.owns_readable_thread(&thread.id)
        && may_contain_command(text)
        && let Ok(reply) = serde_json::from_str::<Reply>(text)
    {
        tab.worktree_commands.page = reply.result.command(&thread.id);
    }
}
