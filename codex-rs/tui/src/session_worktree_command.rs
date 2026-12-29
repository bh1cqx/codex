//! Read a saved session's local execution directory and its newest observed command directory.
use std::path::PathBuf;

use crate::RemoteAppServerEndpoint;
use crate::SessionArchiveCommandOptions;
use crate::app_server_session::AppServerSession;
use crate::app_server_session::is_history_pagination_unsupported;
use crate::app_server_session::is_method_not_found;
use crate::session_export_command::same_history_build;
use crate::session_turn_command::open_saved_turns;
use codex_app_server_client::TypedRequestError;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::ThreadLatestCommandCwdParams;
use codex_app_server_protocol::ThreadLatestCommandCwdResponse;
use codex_app_server_protocol::ThreadTurnsListParams;
use codex_app_server_protocol::TurnItemsView;
use color_eyre::eyre::Result;
use color_eyre::eyre::WrapErr;
use color_eyre::eyre::ensure;
use serde::Deserialize;

#[derive(Deserialize)]
struct Page {
    data: Vec<Turn>,
}

#[derive(Deserialize)]
struct Turn {
    #[serde(default)]
    items: Vec<Item>,
}

#[derive(Deserialize)]
struct Item {
    #[serde(rename = "type", default)]
    kind: String,
    cwd: Option<PathBuf>,
}

impl Page {
    fn latest_command(self) -> Option<PathBuf> {
        self.data.into_iter().find_map(|turn| {
            turn.items.into_iter().rev().find_map(|item| {
                item.cwd
                    .filter(|path| item.kind == "commandExecution" && path.is_absolute())
            })
        })
    }
}

/// Returns the local execution directory and the last command cwd in the newest eight turns.
pub async fn session_worktree_directories(
    target: &str,
    options: SessionArchiveCommandOptions,
) -> Result<(PathBuf, Option<PathBuf>)> {
    ensure!(
        !matches!(
            options.explicit_remote_endpoint,
            Some(RemoteAppServerEndpoint::WebSocket { .. })
        ),
        "Worktree paths can only be verified on the app server's host. Run this command there."
    );
    let (mut server, thread) = open_saved_turns(target, options).await?;
    let cwd = match thread.environments.as_deref() {
        None | Some([]) => thread.cwd.as_path(),
        Some([environment])
            if environment.environment_id == codex_exec_server::LOCAL_ENVIRONMENT_ID =>
        {
            environment.cwd.as_path()
        }
        _ => {
            color_eyre::eyre::bail!("This session has no single local execution environment.");
        }
    };
    ensure!(
        cwd.is_absolute(),
        "The session returned a non-absolute working directory."
    );
    let result = read_command_cwd(&mut server, &thread.id).await;
    let command = match result {
        Ok(cwd) => cwd,
        Err(TypedRequestError::Server { source, .. })
            if is_history_pagination_unsupported(&source)
                || source.message == format!("no rollout found for thread id {}", thread.id) =>
        {
            None
        }
        Err(error) => return Err(error).wrap_err("Could not read recent command directories."),
    };
    Ok((cwd.to_owned(), command))
}

async fn read_command_cwd(
    server: &mut AppServerSession,
    thread_id: &str,
) -> Result<Option<PathBuf>, TypedRequestError> {
    let handle = server.request_handle();
    let matched = same_history_build(server);
    if matched {
        let result = handle
            .request_typed::<ThreadLatestCommandCwdResponse>(
                ClientRequest::ThreadLatestCommandCwd {
                    request_id: server.next_request_id(),
                    params: ThreadLatestCommandCwdParams {
                        thread_id: thread_id.to_owned(),
                    },
                },
            )
            .await;
        match result {
            Err(error) if is_method_not_found(&error) => {}
            other => return other.map(|response| response.cwd.map(|cwd| cwd.to_path_buf())),
        }
    }
    handle
        .request_typed::<Page>(ClientRequest::ThreadTurnsList {
            request_id: server.next_request_id(),
            params: ThreadTurnsListParams {
                thread_id: thread_id.to_owned(),
                cursor: None,
                limit: Some(ThreadLatestCommandCwdParams::TURN_LIMIT),
                sort_direction: Some(SortDirection::Desc),
                items_view: Some(TurnItemsView::Full),
                defer_tool_output: matched,
                defer_images: matched,
                omit_audio_data: matched,
                omit_errors: false,
                error_filter: None,
                started_at_range: None,
            },
        })
        .await
        .map(Page::latest_command)
}

#[cfg(test)]
mod tests {
    use super::Page;
    use std::path::Path;

    #[test]
    fn worktree_command_uses_newest_turn_and_latest_command_in_item_order() {
        let root = std::env::temp_dir();
        let first = root.join("first");
        let latest = root.join("latest");
        let previous = root.join("previous");
        let page: Page = serde_json::from_value(serde_json::json!({"data":[
            {"items":[{"type":"futureItem", "cwd":previous}]},
            {"items":[{"type":"commandExecution","cwd":first}, {"type":"commandExecution","cwd":latest},
                      {"type":"commandExecution","cwd":"relative"}]},
            {"items":[{"type":"commandExecution","cwd":previous}]}
        ]})).unwrap();
        assert_eq!(page.latest_command().as_deref(), Some(Path::new(&latest)));
    }
}
