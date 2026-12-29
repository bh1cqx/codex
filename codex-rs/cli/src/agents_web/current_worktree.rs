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

pub(super) struct Command {
    thread_id: String,
    turn_id: String,
    id: String,
    cwd: PathBuf,
}

#[derive(Deserialize)]
struct HistoryItem {
    #[serde(default, rename = "type")]
    kind: String,
    id: Option<String>,
    cwd: Option<PathBuf>,
}

impl HistoryItem {
    fn command(self, thread: &str, turn: &str) -> Option<Command> {
        let cwd = self.cwd?;
        if self.kind != "commandExecution" || !cwd.is_absolute() {
            return None;
        }
        Some(Command {
            thread_id: thread.into(),
            turn_id: turn.into(),
            id: self.id?,
            cwd,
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
    #[serde(default)]
    items: Vec<HistoryItem>,
}

impl Page {
    fn command(self, thread: &str) -> Option<Command> {
        self.data.into_iter().find_map(|turn| {
            let id = turn.id?;
            turn.items
                .into_iter()
                .rev()
                .find_map(|item| item.command(thread, &id))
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
            match &tab.worktree_command {
                Some(cmd)
                    if cmd.thread_id == thread_id && cmd.turn_id == turn && cmd.id == item =>
                {
                    Self::Command(cmd.cwd.clone())
                }
                _ if thread.history_mode.as_deref() == Some("legacy") || thread.ephemeral => {
                    Self::Session
                }
                _ => Self::Saved { turn, item },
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

pub(super) fn initial_command(text: &str, thread: &str) -> Option<Command> {
    if !may_contain_command(text) {
        return None;
    }
    serde_json::from_str::<Page>(text).ok()?.command(thread)
}

pub(super) fn observe(tab: &mut BrowserTab, text: &str, started: bool) {
    if !tab.readable_selection
        || (!started && tab.worktree_command.is_some())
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
        && let Some(command) = note.item.command(&note.thread_id, &note.turn_id)
    {
        tab.worktree_command = Some(command);
    }
}

pub(super) fn observe_read_page(tab: &mut BrowserTab, text: &str) {
    #[derive(Deserialize)]
    struct Reply {
        result: Page,
    }
    if tab.worktree_command.is_none()
        && let Some(thread) = &tab.thread
        && tab.owns_readable_thread(&thread.id)
        && may_contain_command(text)
        && let Ok(reply) = serde_json::from_str::<Reply>(text)
    {
        tab.worktree_command = reply.result.command(&thread.id);
    }
}
