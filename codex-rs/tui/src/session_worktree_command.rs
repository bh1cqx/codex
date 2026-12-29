//! Read a saved session's local execution directory and its newest observed command directory.
use std::path::PathBuf;

use crate::RemoteAppServerEndpoint;
use crate::SessionArchiveCommandOptions;
use crate::app_server_session::AppServerSession;
use crate::app_server_session::is_history_pagination_unsupported;
use crate::app_server_session::is_method_not_found;
use crate::named_session_lookup::LabelVerification;
use crate::named_session_lookup::read_saved;
use crate::session_archive_commands::SessionCommand;
use crate::session_archive_commands::start_app_server_for_session_command;
use crate::session_export_command::same_history_build;
use codex_app_server_client::TypedRequestError;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::ThreadLatestCommandCwdParams;
use codex_app_server_protocol::ThreadLatestCommandCwdResponse;
use codex_app_server_protocol::ThreadTurnsListParams;
use codex_app_server_protocol::TurnItemsView;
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
    let home = find_codex_home().wrap_err("failed to find Codex home")?;
    let mut server =
        start_app_server_for_session_command(options, home.to_path_buf(), SessionCommand::List)
            .await?;
    let thread = read_saved(
        &mut server,
        home.as_path(),
        target,
        LabelVerification::ReadMetadata,
    )
    .await?;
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
