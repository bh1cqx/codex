//! Queue user messages through a local or remote app server.

use crate::app_server_session::AppServerSession;
use crate::named_session_lookup::SessionCollection;
use crate::named_session_lookup::lookup_saved_label;
use crate::session_archive_commands::SessionArchiveCommandOptions;
use crate::session_archive_commands::SessionCommand;
use crate::session_archive_commands::start_app_server_for_session_command;
use crate::session_export_command::same_history_build;
use codex_app_server_client::TypedRequestError;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::QueuedSubmission;
use codex_app_server_protocol::QueuedSubmissionText;
use codex_app_server_protocol::ThreadQueueAddParams;
use codex_app_server_protocol::ThreadQueueAddResponse;
use codex_app_server_protocol::ThreadQueueListParams;
use codex_app_server_protocol::ThreadQueueListResponse;
use codex_app_server_protocol::ThreadQueueListTextResponse;
use codex_app_server_protocol::ThreadReadParams;
use codex_app_server_protocol::ThreadResumeParams;
use codex_app_server_protocol::ThreadStatus;
use codex_app_server_protocol::UserInput;
use codex_app_server_protocol::experimental_required_message;
use codex_protocol::ThreadId;
use codex_utils_absolute_path::AbsolutePathBuf;
use codex_utils_home_dir::find_codex_home;
use color_eyre::Report;
use color_eyre::eyre::Result;
use color_eyre::eyre::WrapErr;
use color_eyre::eyre::ensure;
use color_eyre::eyre::eyre;
use serde::Deserialize;
use serde::de::IgnoredAny;
use std::collections::HashSet;
use std::io::Write;
use std::path::Path;
use uuid::Uuid;

const JSONRPC_INVALID_REQUEST: i64 = -32600;
const JSONRPC_METHOD_NOT_FOUND: i64 = -32601;
const THREAD_QUEUE_ADD_METHOD: &str = "thread/queue/add";

pub(super) async fn ensure_no_local_daemon(codex_home: &Path) -> Result<()> {
    if super::maybe_probe_default_daemon_socket(codex_home)
        .await
        .is_some()
    {
        return Err(eyre!(
            "cannot queue through an embedded app server while a local app-server daemon is running; remove configuration overrides or use --remote"
        ));
    }
    Ok(())
}

pub async fn run_session_queue_command(
    target: String,
    message: String,
    resume: bool,
    options: SessionArchiveCommandOptions,
) -> Result<String> {
    run_session_queue_command_with_client_id(target, message, None, resume, options).await
}

pub async fn run_session_queue_command_with_client_id(
    target: String,
    message: String,
    client_message_id: Option<String>,
    resume: bool,
    options: SessionArchiveCommandOptions,
) -> Result<String> {
    run_session_queue_command_with_receipt(
        target,
        message,
        client_message_id,
        resume,
        options,
        std::convert::identity,
    )
    .await
}

pub async fn run_session_queue_command_with_receipt<T>(
    target: String,
    message: String,
    client_message_id: Option<String>,
    resume: bool,
    options: SessionArchiveCommandOptions,
    on_queued: impl FnOnce(String) -> T,
) -> Result<T> {
    let explicit_remote = options.explicit_remote_endpoint.is_some();
    let (codex_home, mut app_server) = connect_queue_server(options).await?;
    let implicit_local_daemon = !explicit_remote && !app_server.uses_embedded_app_server();
    let supplied_id = client_message_id.is_some();
    let client_message_id = client_message_id.unwrap_or_else(|| Uuid::now_v7().to_string());

    let (thread_id, response) = match run_session_queue_action_with_app_server(
        &mut app_server,
        codex_home.as_path(),
        &target,
        &message,
        &client_message_id,
    )
    .await
    {
        Err(error)
            if (implicit_local_daemon || explicit_remote) && is_unsupported_queue_error(&error) =>
        {
            let server = if explicit_remote {
                "remote app server"
            } else {
                "local app-server daemon"
            };
            return Err(error.wrap_err(format!(
                "the {server} does not support thread/queue/add; update or restart the {server}"
            )));
        }
        result => result?,
    };
    if supplied_id {
        let receipt = &response.queued_submission;
        ensure!(
            receipt.client_user_message_id == client_message_id,
            "The queue receipt for thread {thread_id} has a different client message ID."
        );
        ensure!(
            matches!(receipt.input.as_slice(), [UserInput::Text { text, text_elements }] if text == &message && text_elements.is_empty()),
            "Client message ID '{client_message_id}' is already associated with different input in thread {thread_id}."
        );
    }
    let receipt = on_queued(format!(
        "Queued message {} for thread {thread_id}.",
        response.queued_submission.id
    ));
    if resume && let Err(err) = resume_if_unloaded(&mut app_server, thread_id).await {
        let _ = writeln!(
            std::io::stderr().lock(),
            "Warning: message was queued, but could not resume thread {thread_id}: {err:#}"
        );
    }

    Ok(receipt)
}

async fn connect_queue_server(
    options: SessionArchiveCommandOptions,
) -> Result<(AbsolutePathBuf, AppServerSession)> {
    if options.cli.no_daemon && options.explicit_remote_endpoint.is_none() {
        return Err(eyre!(
            "--no-daemon cannot be used with codex queue. Queuing must discover the shared server to avoid writing through a separate server."
        ));
    }
    let codex_home = find_codex_home().wrap_err("failed to find Codex home")?;
    let app_server = start_app_server_for_session_command(
        options,
        codex_home.to_path_buf(),
        SessionCommand::Queue,
    )
    .await?;
    // A daemon may have started during embedded initialization.
    if app_server.uses_embedded_app_server() {
        ensure_no_local_daemon(codex_home.as_path()).await?;
    }
    Ok((codex_home, app_server))
}

pub async fn list_session_queue<T: PartialEq>(
    target: &str,
    options: SessionArchiveCommandOptions,
    mut project: impl FnMut(QueuedSubmission) -> T,
) -> Result<Vec<T>> {
    list_queue_pages(target, options, async |server, params| {
        let page = server
            .request_handle()
            .request_typed::<ThreadQueueListResponse>(ClientRequest::ThreadQueueList {
                request_id: server.next_request_id(),
                params,
            })
            .await?;
        Ok((
            page.data.into_iter().map(&mut project).collect(),
            page.next_cursor,
        ))
    })
    .await
}

pub async fn list_session_queue_text<T: PartialEq>(
    target: &str,
    options: SessionArchiveCommandOptions,
    mut project: impl FnMut(QueuedSubmissionText) -> T,
) -> Result<Vec<T>> {
    list_queue_pages(target, options, async |server, params| {
        let handle = server.request_handle();
        let request_id = server.next_request_id();
        let page = if same_history_build(server) {
            handle
                .request_typed::<ThreadQueueListTextResponse>(ClientRequest::ThreadQueueListText {
                    request_id,
                    params,
                })
                .await?
        } else {
            handle
                .request_typed::<ThreadQueueListResponse>(ClientRequest::ThreadQueueList {
                    request_id,
                    params,
                })
                .await?
                .into()
        };
        Ok((
            page.data.into_iter().map(&mut project).collect(),
            page.next_cursor,
        ))
    })
    .await
}

async fn list_queue_pages<T: PartialEq>(
    target: &str,
    options: SessionArchiveCommandOptions,
    mut fetch: impl AsyncFnMut(
        &mut AppServerSession,
        ThreadQueueListParams,
    ) -> Result<(Vec<T>, Option<String>), TypedRequestError>,
) -> Result<Vec<T>> {
    const QUEUE_CHANGED: &str = "The queue changed while listing it. Try again.";

    let (codex_home, mut app_server) = connect_queue_server(options).await?;
    let thread_id = resolve_queue_target(&mut app_server, codex_home.as_path(), target).await?;
    let mut rows = Vec::new();
    let mut cursor = None;
    let mut seen = HashSet::new();
    let mut verified = None;
    let mut limit = codex_state::MAX_QUEUE_ITEMS as u32;
    loop {
        let params = ThreadQueueListParams {
            thread_id: thread_id.to_string(),
            limit: Some(limit),
            cursor: cursor.clone(),
            watch_during_drain: false,
        };
        let (page, next_cursor) = match fetch(&mut app_server, params).await {
            Err(error) if limit > 1 && error.is_response_too_large() => {
                app_server.reconnect_after_oversized_page().await?;
                limit /= 2;
                continue;
            }
            result => result.wrap_err("failed to list queued messages")?,
        };
        if let Some(offset) = verified.as_mut() {
            for row in page {
                ensure!(rows.get(*offset) == Some(&row), QUEUE_CHANGED);
                *offset += 1;
            }
        } else {
            rows.extend(page);
        }
        if let Some(next) = next_cursor {
            ensure!(
                !next.is_empty() && seen.insert(next.clone()),
                "The server returned a repeated or empty queue cursor."
            );
            cursor = Some(next);
        } else if let Some(verified) = verified {
            ensure!(verified == rows.len(), QUEUE_CHANGED);
            return Ok(rows);
        } else if cursor.is_none() {
            return Ok(rows);
        } else {
            // Queue cursors are offsets. Verify a multi-page listing before printing it.
            verified = Some(0);
            cursor = None;
            seen.clear();
        }
    }
}

async fn resolve_queue_target(
    app_server: &mut AppServerSession,
    codex_home: &Path,
    target: &str,
) -> Result<ThreadId> {
    if let Ok(thread_id) = ThreadId::from_string(target) {
        return Ok(thread_id);
    }
    let thread = lookup_saved_label(
        app_server,
        codex_home,
        target,
        &[SessionCollection::Active],
        /*model_providers*/ None,
    )
    .await?
    .ok_or_else(|| eyre!("No active session found matching '{target}'."))?;
    ThreadId::from_string(&thread.id)
        .wrap_err_with(|| format!("app server returned invalid session id `{}`", thread.id))
}

pub(super) async fn run_session_queue_action_with_app_server(
    app_server: &mut AppServerSession,
    codex_home: &Path,
    target: &str,
    message: &str,
    client_message_id: &str,
) -> Result<(ThreadId, ThreadQueueAddResponse)> {
    let thread_id = resolve_queue_target(app_server, codex_home, target).await?;
    let request_id = app_server.next_request_id();
    let response = app_server
        .request_handle()
        .request_typed(ClientRequest::ThreadQueueAdd {
            request_id,
            params: ThreadQueueAddParams {
                responsesapi_client_metadata: None,
                thread_id: thread_id.to_string(),
                input: vec![UserInput::Text {
                    text: message.to_string(),
                    text_elements: Vec::new(),
                }],
                client_user_message_id: client_message_id.to_string(),
            },
        })
        .await
        .wrap_err("failed to queue session message")?;
    Ok((thread_id, response))
}

async fn resume_if_unloaded(app_server: &mut AppServerSession, thread_id: ThreadId) -> Result<()> {
    if app_server.uses_embedded_app_server() {
        return Err(eyre!(
            "start a local daemon or specify a server with --remote"
        ));
    }
    // Only decode the status: remote thread metadata can contain paths from another OS.
    #[derive(Deserialize)]
    struct ReadResponse {
        thread: Status,
    }
    #[derive(Deserialize)]
    struct Status {
        status: ThreadStatus,
    }

    let handle = app_server.request_handle();
    let response: ReadResponse = handle
        .request_typed(ClientRequest::ThreadRead {
            request_id: app_server.next_request_id(),
            params: ThreadReadParams {
                thread_id: thread_id.to_string(),
                include_turns: false,
            },
        })
        .await
        .wrap_err_with(|| format!("failed to read thread {thread_id}"))?;
    if response.thread.status != ThreadStatus::NotLoaded {
        // A fresh loaded thread can accept input before it has any history to resume.
        return Ok(());
    }
    handle
        .request_typed::<IgnoredAny>(ClientRequest::ThreadResume {
            request_id: app_server.next_request_id(),
            params: ThreadResumeParams {
                thread_id: thread_id.to_string(),
                exclude_turns: true,
                ..Default::default()
            },
        })
        .await?;
    Ok(())
}

fn is_unsupported_queue_error(error: &Report) -> bool {
    matches!(
        error.downcast_ref::<TypedRequestError>(),
        Some(TypedRequestError::Server { method, source })
            if method == THREAD_QUEUE_ADD_METHOD
                && (source.code == JSONRPC_METHOD_NOT_FOUND
                    || (source.code == JSONRPC_INVALID_REQUEST
                        && (source.message == experimental_required_message(THREAD_QUEUE_ADD_METHOD)
                            || source.message.starts_with(
                                "Invalid request: unknown variant `thread/queue/add`",
                            ))))
    )
}

#[cfg(test)]
#[path = "session_queue_commands_tests.rs"]
mod tests;
