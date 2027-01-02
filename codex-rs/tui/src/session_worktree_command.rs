//! Read a saved session's local execution directory and its newest observed command directory.
use std::path::PathBuf;

use crate::RemoteAppServerEndpoint;
use crate::SavedSessionTarget;
use crate::SessionArchiveCommandOptions;
use crate::app_server_session::AppServerSession;
use crate::app_server_session::is_history_pagination_unsupported;
use crate::app_server_session::is_method_not_found;
use crate::named_session_lookup::lookup_saved_side_chat;
use crate::named_session_lookup::saved_side_of;
use crate::session_archive_commands::SessionCommand;
use crate::session_archive_commands::start_app_server_for_session_command;
use crate::session_export_command::same_history_build;
use crate::session_turn_command::active_link_child;
use codex_app_server_client::AppServerRequestHandle;
use codex_app_server_client::TypedRequestError;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::RequestId;
use codex_app_server_protocol::SessionWorktree;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::ThreadLatestCommandCwdParams;
use codex_app_server_protocol::ThreadLatestCommandCwdResponse;
use codex_app_server_protocol::ThreadSavedIdsResponse;
use codex_app_server_protocol::ThreadSideChatCountParams;
use codex_app_server_protocol::ThreadTurnsListParams;
use codex_app_server_protocol::ThreadWorktreeReadLinkedParams;
use codex_app_server_protocol::ThreadWorktreeReadParams;
use codex_app_server_protocol::ThreadWorktreeReadResponse;
use codex_app_server_protocol::TurnItemsView;
use codex_protocol::ThreadId;
use codex_utils_home_dir::find_codex_home;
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

/// The daemon's verified result or the directories supplied by an older local peer.
pub enum SessionWorktreeLookup {
    Verified(Option<SessionWorktree>),
    Local {
        cwd: PathBuf,
        command: Option<PathBuf>,
    },
}

pub async fn session_worktree<'a>(
    target: impl Into<SavedSessionTarget<'a>>,
    options: SessionArchiveCommandOptions,
) -> Result<SessionWorktreeLookup> {
    let remote = matches!(
        options.explicit_remote_endpoint,
        Some(RemoteAppServerEndpoint::WebSocket { .. })
    );
    let target = target.into();
    let home = find_codex_home().wrap_err("failed to find Codex home")?;
    let mut server =
        start_app_server_for_session_command(options, home.to_path_buf(), SessionCommand::List)
            .await?;
    let mut metadata = None;
    let id = match target {
        SavedSessionTarget::Linked { main, side } => {
            let request = ClientRequest::ThreadWorktreeReadLinked {
                request_id: server.next_request_id(),
                params: ThreadWorktreeReadLinkedParams {
                    thread_id: main.to_string(),
                    side_thread_id: side.map(|id| id.to_string()),
                },
            };
            let result = server
                .request_handle()
                .request_typed::<ThreadWorktreeReadResponse>(request)
                .await;
            match result {
                Ok(result) => {
                    return Ok(SessionWorktreeLookup::Verified(checked_worktree(result)?));
                }
                Err(err) if is_method_not_found(&err) => {}
                Err(err) => {
                    return Err(err).wrap_err("Could not read the linked session worktree.");
                }
            }
            verify_legacy_worktree_link(&mut server, home.as_path(), main, side).await?;
            side.unwrap_or(main).to_string()
        }
        SavedSessionTarget::NameOrId(name) => match ThreadId::from_string(name) {
            Ok(id) => id.to_string(),
            Err(_) => {
                let thread = target.read(&mut server, home.as_path()).await?;
                let id = thread.id.clone();
                metadata = Some(thread);
                id
            }
        },
    };
    let handle = server.request_handle();
    let request = server.next_request_id();
    match verified_worktree(&handle, request, id.clone()).await {
        Ok(worktree) => return Ok(SessionWorktreeLookup::Verified(worktree)),
        Err(err) if err.downcast_ref().is_some_and(is_method_not_found) => {
            ensure!(
                !remote,
                "This daemon cannot verify remote Git worktrees. Update the daemon or run ccx worktree on its host."
            );
        }
        Err(err) => return Err(err).wrap_err("Could not read the session worktree."),
    }
    let thread = match metadata {
        Some(thread) => thread,
        None => {
            SavedSessionTarget::NameOrId(&id)
                .read(&mut server, home.as_path())
                .await?
        }
    };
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
    Ok(SessionWorktreeLookup::Local {
        cwd: cwd.to_owned(),
        command,
    })
}

async fn verify_legacy_worktree_link(
    server: &mut AppServerSession,
    home: &std::path::Path,
    main: ThreadId,
    side: Option<ThreadId>,
) -> Result<()> {
    if let Some(child) = side {
        let request = ClientRequest::ThreadListSideChatIds {
            request_id: server.next_request_id(),
            params: ThreadSideChatCountParams::for_link(main.to_string(), child.to_string()),
        };
        match server
            .request_handle()
            .request_typed::<ThreadSavedIdsResponse>(request)
            .await
        {
            Ok(page) => {
                ensure!(
                    page.ids.as_slice() == [child.to_string()],
                    "The saved side chat is unavailable for this link."
                );
                return Ok(());
            }
            Err(error) if is_method_not_found(&error) => {}
            Err(error) => return Err(error).wrap_err("Could not check the saved side chat."),
        }
    }
    if let Some(child) = active_link_child(server, main, side).await?
        && !saved_side_of(&child, &main.to_string())
    {
        lookup_saved_side_chat(server, home, main, &child.id).await?;
    }
    Ok(())
}

pub(crate) async fn verified_worktree(
    handle: &AppServerRequestHandle,
    request_id: RequestId,
    thread_id: String,
) -> Result<Option<SessionWorktree>> {
    let request = ClientRequest::ThreadWorktreeRead {
        request_id,
        params: ThreadWorktreeReadParams {
            thread_id,
            current_account_only: None,
        },
    };
    checked_worktree(handle.request_typed(request).await?)
}

fn checked_worktree(result: ThreadWorktreeReadResponse) -> Result<Option<SessionWorktree>> {
    if let Some(worktree) = &result.worktree {
        ensure!(
            worktree.path.to_inferred_path_uri().is_some(),
            "The daemon returned an invalid worktree path."
        );
    }
    Ok(result.worktree)
}

async fn read_command_cwd(
    server: &mut AppServerSession,
    thread_id: &str,
) -> Result<Option<PathBuf>, TypedRequestError> {
    let handle = server.request_handle();
    let result = handle
        .request_typed::<ThreadLatestCommandCwdResponse>(ClientRequest::ThreadLatestCommandCwd {
            request_id: server.next_request_id(),
            params: ThreadLatestCommandCwdParams {
                thread_id: thread_id.to_owned(),
            },
        })
        .await;
    match result {
        Err(error) if is_method_not_found(&error) => {}
        other => return other.map(|response| response.cwd.map(|cwd| cwd.to_path_buf())),
    }
    let matched = same_history_build(server);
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
    use super::read_command_cwd;
    use crate::app_server_session::AppServerSession;
    use crate::app_server_session::ThreadParamsMode;
    use codex_app_server_client::AppServerClient;
    use codex_app_server_client::CloudClient;
    use codex_app_server_client::CloudOperation;
    use codex_app_server_protocol::ClientRequest;
    use serde_json::json;
    use std::path::Path;

    #[tokio::test]
    async fn worktree_command_reads_only_the_directory_without_a_matching_build() {
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let cwd = std::env::temp_dir();
        let reply = async {
            let request = requests.recv().await.unwrap();
            assert!(
                matches!(request.operation, CloudOperation::Request(rpc) if matches!(*rpc, ClientRequest::ThreadLatestCommandCwd { .. }))
            );
            request
                .response
                .send(Ok(Ok(json!({ "cwd": cwd }))))
                .unwrap();
        };
        let (directory, ()) = tokio::join!(read_command_cwd(&mut server, "thread"), reply);
        assert_eq!(directory.unwrap(), Some(cwd));
    }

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
