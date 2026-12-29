//! Resolve the selected session's checkout from daemon-owned directories.
use super::BrowserTab;
use super::DaemonRpc;
use super::ThreadScope;
use super::WithParams;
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Command {
    thread_id: String,
    turn_id: String,
    item: Item,
}

#[derive(Deserialize)]
struct Item {
    r#type: String,
    id: String,
    cwd: PathBuf,
}

pub(super) enum Lookup {
    Unavailable,
    Session,
    Command(PathBuf),
    Saved { turn: String, item: String },
}

impl Lookup {
    pub(super) fn parse(value: Value, tab: &BrowserTab) -> Option<(String, Self)> {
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
        let lookup = if !thread.environments.local_checkout {
            Self::Unavailable
        } else if let Some((turn, item)) = hint {
            match &tab.worktree_command {
                Some(cmd)
                    if cmd.thread_id == thread_id && cmd.turn_id == turn && cmd.item.id == item =>
                {
                    Self::Command(cmd.item.cwd.clone())
                }
                _ => Self::Saved { turn, item },
            }
        } else {
            Self::Session
        };
        Some((thread_id, lookup))
    }

    pub(super) async fn read(self, scope: &ThreadScope, socket: &Path) -> anyhow::Result<Value> {
        let command = match self {
            Self::Unavailable => return Ok(json!({"worktree":null})),
            Self::Session => None,
            Self::Command(cwd) => Some(cwd),
            Self::Saved { turn, item } => {
                saved_command(socket, &scope.thread_id, &turn, &item).await
            }
        };
        worktree_diff::current(&scope.cwd, command).await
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

pub(super) fn observe(tab: &mut BrowserTab, text: &str, started: bool) {
    let Ok(WithParams { params: cmd }) = serde_json::from_str::<WithParams<Command>>(text) else {
        return;
    };
    if cmd.item.r#type == "commandExecution"
        && cmd.item.cwd.is_absolute()
        && tab.owns_readable_thread(&cmd.thread_id)
        && (started || tab.worktree_command.is_none())
    {
        tab.worktree_command = Some(cmd);
    }
}
