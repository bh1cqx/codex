//! Queue user messages through a local or remote app server.

use crate::app_server_session::AppServerSession;
use crate::app_server_session::is_method_not_found;
use crate::app_server_session::rejects_typed_field;
use crate::named_session_lookup::LabelVerification;
use crate::named_session_lookup::SavedSessionTarget;
use crate::named_session_lookup::SessionCollection;
use crate::named_session_lookup::lookup_saved_label;
use crate::named_session_lookup::lookup_saved_side_chat;
use crate::named_session_lookup::saved_side_of;
use crate::session_archive_commands::SessionArchiveCommandOptions;
use crate::session_archive_commands::SessionCommand;
use crate::session_archive_commands::start_app_server_for_session_command;
use crate::session_export_command::same_history_build;
use crate::session_turn_command::active_link_child;
use codex_app_server_client::TypedRequestError;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::QueuedSubmission;
use codex_app_server_protocol::QueuedSubmissionText;
use codex_app_server_protocol::ThreadQueueAddParams;
use codex_app_server_protocol::ThreadQueueAddResponse;
use codex_app_server_protocol::ThreadQueueDeleteParams;
use codex_app_server_protocol::ThreadQueueDeleteResponse;
use codex_app_server_protocol::ThreadQueueListParams;
use codex_app_server_protocol::ThreadQueueListResponse;
use codex_app_server_protocol::ThreadQueueListTextParams;
use codex_app_server_protocol::ThreadQueueListTextResponse;
use codex_app_server_protocol::ThreadQueueReadParams;
use codex_app_server_protocol::ThreadQueueReadResponse;
use codex_app_server_protocol::ThreadQueueReadTextResponse;
use codex_app_server_protocol::ThreadReadMetadataParams;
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
use std::path::PathBuf;
use uuid::Uuid;

#[path = "session_queue_edit.rs"]
mod edit;
pub use edit::edit_session_queue_text;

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
    run_session_queue_command_with_files(
        target,
        Some(message),
        &[],
        client_message_id,
        resume,
        options,
        on_queued,
    )
    .await
}

pub async fn run_session_queue_command_with_files<T>(
    target: String,
    message: Option<String>,
    attachments: &[PathBuf],
    client_message_id: Option<String>,
    resume: bool,
    options: SessionArchiveCommandOptions,
    on_queued: impl FnOnce(String) -> T,
) -> Result<T> {
    run_session_queue_for_target(
        SavedSessionTarget::NameOrId(&target),
        message,
        attachments,
        client_message_id,
        resume,
        options,
        on_queued,
    )
    .await
}

pub async fn run_session_queue_for_target<T>(
    target: SavedSessionTarget<'_>,
    message: Option<String>,
    attachments: &[PathBuf],
    client_message_id: Option<String>,
    resume: bool,
    options: SessionArchiveCommandOptions,
    on_queued: impl FnOnce(String) -> T,
) -> Result<T> {
    let explicit_remote = options.explicit_remote_endpoint.is_some();
    let (codex_home, mut app_server) = connect_queue_server(options).await?;
    let implicit_local_daemon = !explicit_remote && !app_server.uses_embedded_app_server();

    let (thread_id, response) = match run_session_queue_action_with_app_server(
        &mut app_server,
        codex_home.as_path(),
        target,
        message.as_deref(),
        attachments,
        client_message_id.as_deref(),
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

pub async fn remove_session_queue_item(
    target: SavedSessionTarget<'_>,
    id: String,
    options: SessionArchiveCommandOptions,
) -> Result<bool> {
    let (mut server, thread_id) = connect_queue_target(target, options).await?;
    let result = server
        .request_handle()
        .request_typed::<ThreadQueueDeleteResponse>(ClientRequest::ThreadQueueDelete {
            request_id: server.next_request_id(),
            params: ThreadQueueDeleteParams {
                thread_id: thread_id.to_string(),
                queued_submission_id: id,
            },
        })
        .await;
    match result {
        Ok(response) => Ok(response.deleted),
        Err(error) if is_method_not_found(&error) => {
            Err(error).wrap_err("this server does not support thread/queue/delete")
        }
        Err(error) => Err(error).wrap_err("failed to remove queued message"),
    }
}

pub async fn list_session_queue<'a, T: PartialEq>(
    target: impl Into<SavedSessionTarget<'a>>,
    options: SessionArchiveCommandOptions,
    mut project: impl FnMut(QueuedSubmission) -> T,
) -> Result<Vec<T>> {
    let (mut server, thread_id) = connect_queue_target(target.into(), options).await?;
    list_queue_pages(&mut server, thread_id, async |server, params| {
        let page = queue_full_page(server, params).await?;
        Ok((
            page.data.into_iter().map(&mut project).collect(),
            page.next_cursor,
        ))
    })
    .await
}

pub async fn list_session_queue_text<'a, T: PartialEq>(
    target: impl Into<SavedSessionTarget<'a>>,
    options: SessionArchiveCommandOptions,
    mut project: impl FnMut(QueuedSubmissionText) -> T,
) -> Result<Vec<T>> {
    let (mut server, thread_id) = connect_queue_target(target.into(), options).await?;
    let same_build = same_history_build(&server);
    let mut compact = true;
    list_queue_pages(&mut server, thread_id, async |server, params| {
        if compact {
            match queue_text_page::<ThreadQueueListTextResponse>(
                server,
                params.clone(),
                QueueTextMode::AttachmentNames,
            )
            .await
            {
                Ok(page) => {
                    // An older daemon can ignore attachmentNames. Raw references need their annotations.
                    let labels_known = same_build
                        || page.data.iter().flat_map(|row| &row.parts).all(|part| {
                            codex_protocol::queue_display::uploaded_filename(part).is_none()
                        });
                    if labels_known {
                        return Ok((
                            page.data.into_iter().map(&mut project).collect(),
                            page.next_cursor,
                        ));
                    }
                }
                Err(error)
                    if is_method_not_found(&error)
                        || rejects_typed_field(&error, "attachmentNames") =>
                {
                    compact = false;
                }
                Err(error) => return Err(error),
            }
        }
        let mut page = queue_full_page(server, params).await?;
        for input in page.data.iter_mut().flat_map(|row| &mut row.input) {
            if let UserInput::Text {
                text,
                text_elements,
            } = input
                && text_elements.is_empty()
            {
                *text = codex_protocol::queue_display::file_label(std::mem::take(text));
            }
        }
        Ok((
            page.data
                .into_iter()
                .map(QueuedSubmissionText::from)
                .map(&mut project)
                .collect(),
            page.next_cursor,
        ))
    })
    .await
}

#[derive(Clone, Copy, PartialEq)]
enum QueueTextMode {
    Text,
    AttachmentNames,
    Ids,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueueIdsPage {
    data: Vec<QueueId>,
    next_cursor: Option<String>,
}

#[derive(Deserialize)]
struct QueueId {
    id: String,
}

pub async fn list_session_queue_ids<'a>(
    target: impl Into<SavedSessionTarget<'a>>,
    options: SessionArchiveCommandOptions,
) -> Result<Vec<String>> {
    let (mut server, thread_id) = connect_queue_target(target.into(), options).await?;
    let mut mode = Some(QueueTextMode::Ids);
    list_queue_pages(&mut server, thread_id, async |server, params| {
        loop {
            let page = if let Some(mode) = mode {
                queue_text_page::<QueueIdsPage>(server, params.clone(), mode).await
            } else {
                server
                    .request_handle()
                    .request_typed(ClientRequest::ThreadQueueList {
                        request_id: server.next_request_id(),
                        params: params.clone(),
                    })
                    .await
            };
            match page {
                Ok(page) => {
                    return Ok((
                        page.data.into_iter().map(|row| row.id).collect(),
                        page.next_cursor,
                    ));
                }
                Err(error)
                    if mode == Some(QueueTextMode::Ids)
                        && rejects_typed_field(&error, "idsOnly") =>
                {
                    mode = Some(QueueTextMode::Text);
                }
                Err(error) if mode.is_some() && is_method_not_found(&error) => mode = None,
                Err(error) => return Err(error),
            }
        }
    })
    .await
}

async fn queue_text_page<T: serde::de::DeserializeOwned>(
    server: &mut AppServerSession,
    params: ThreadQueueListParams,
    mode: QueueTextMode,
) -> Result<T, TypedRequestError> {
    server
        .request_handle()
        .request_typed(ClientRequest::ThreadQueueListText {
            request_id: server.next_request_id(),
            params: ThreadQueueListTextParams {
                page: params,
                attachment_names: mode == QueueTextMode::AttachmentNames,
                ids_only: mode == QueueTextMode::Ids,
            },
        })
        .await
}

async fn queue_full_page(
    server: &mut AppServerSession,
    params: ThreadQueueListParams,
) -> Result<ThreadQueueListResponse, TypedRequestError> {
    server
        .request_handle()
        .request_typed(ClientRequest::ThreadQueueList {
            request_id: server.next_request_id(),
            params,
        })
        .await
}

#[derive(PartialEq)]
pub enum SessionQueueItem {
    Full(QueuedSubmission),
    Text(QueuedSubmissionText),
}

pub async fn read_session_queue_item<'a>(
    target: impl Into<SavedSessionTarget<'a>>,
    id: &str,
    options: SessionArchiveCommandOptions,
    full: bool,
) -> Result<SessionQueueItem> {
    let (mut server, thread_id) = connect_queue_target(target.into(), options).await?;
    let handle = server.request_handle();
    let params = ThreadQueueReadParams {
        thread_id: thread_id.to_string(),
        queued_submission_id: id.to_owned(),
    };
    if !full {
        match handle
            .request_typed::<ThreadQueueReadTextResponse>(ClientRequest::ThreadQueueReadText {
                request_id: server.next_request_id(),
                params: params.clone(),
            })
            .await
        {
            Ok(response) => {
                let row = response.queued_submission;
                ensure!(
                    row.id == id,
                    "The server returned a different queued submission."
                );
                return Ok(SessionQueueItem::Text(row));
            }
            Err(err) if is_method_not_found(&err) => {}
            Err(err) => return Err(err).wrap_err("failed to read queued submission"),
        }
    }
    let read = handle
        .request_typed::<ThreadQueueReadResponse>(ClientRequest::ThreadQueueRead {
            request_id: server.next_request_id(),
            params,
        })
        .await;
    match read {
        Ok(result) => {
            let row = result.queued_submission;
            ensure!(
                row.id == id,
                "The server returned a different queued submission."
            );
            return Ok(if full {
                SessionQueueItem::Full(row)
            } else {
                SessionQueueItem::Text(row.into())
            });
        }
        Err(error) if is_method_not_found(&error) => {}
        Err(error) => return Err(error).wrap_err("failed to read queued submission"),
    }
    let mut compact = true;
    let pages = list_queue_pages(&mut server, thread_id, async |server, params| {
        if full {
            let page = queue_full_page(server, params).await?;
            Ok((
                page.data
                    .into_iter()
                    .map(|row| (row.id == id).then_some(SessionQueueItem::Full(row)))
                    .collect(),
                page.next_cursor,
            ))
        } else {
            let page = if compact {
                match queue_text_page::<ThreadQueueListTextResponse>(
                    server,
                    params.clone(),
                    QueueTextMode::Text,
                )
                .await
                {
                    Err(err) if is_method_not_found(&err) => {
                        compact = false;
                        queue_full_page(server, params).await?.into()
                    }
                    result => result?,
                }
            } else {
                queue_full_page(server, params).await?.into()
            };
            Ok((
                page.data
                    .into_iter()
                    .map(|row| (row.id == id).then_some(SessionQueueItem::Text(row)))
                    .collect(),
                page.next_cursor,
            ))
        }
    })
    .await?;
    let mut matches = pages.into_iter().flatten();
    let row = matches
        .next()
        .ok_or_else(|| eyre!("queued submission not found: {id}"))?;
    ensure!(
        matches.next().is_none(),
        "The server returned the same queued submission more than once."
    );
    Ok(row)
}

async fn connect_queue_target(
    target: SavedSessionTarget<'_>,
    options: SessionArchiveCommandOptions,
) -> Result<(AppServerSession, ThreadId)> {
    let (codex_home, mut server) = connect_queue_server(options).await?;
    let thread_id = resolve_queue_target(&mut server, codex_home.as_path(), target).await?;
    Ok((server, thread_id))
}

async fn list_queue_pages<T: PartialEq>(
    app_server: &mut AppServerSession,
    thread_id: ThreadId,
    mut fetch: impl AsyncFnMut(
        &mut AppServerSession,
        ThreadQueueListParams,
    ) -> Result<(Vec<T>, Option<String>), TypedRequestError>,
) -> Result<Vec<T>> {
    const QUEUE_CHANGED: &str = "The queue changed while listing it. Try again.";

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
        let (page, next_cursor) = match fetch(app_server, params).await {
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
    target: SavedSessionTarget<'_>,
) -> Result<ThreadId> {
    let target = match target {
        SavedSessionTarget::Linked { main, side } => {
            if let Some(child) = active_link_child(app_server, main, side).await?
                && !saved_side_of(&child, &main.to_string())
            {
                lookup_saved_side_chat(app_server, codex_home, main, &child.id).await?;
            }
            return Ok(side.unwrap_or(main));
        }
        SavedSessionTarget::NameOrId(target) => target,
    };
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

pub(super) async fn run_session_queue_action_with_app_server<'a>(
    app_server: &mut AppServerSession,
    codex_home: &Path,
    target: impl Into<SavedSessionTarget<'a>>,
    message: Option<&str>,
    attachments: &[PathBuf],
    client_message_id: Option<&str>,
) -> Result<(ThreadId, ThreadQueueAddResponse)> {
    let thread_id = resolve_queue_target(app_server, codex_home, target.into()).await?;
    let mut input = Vec::with_capacity(attachments.len() + usize::from(message.is_some()));
    if let Some(text) = message {
        input.push(UserInput::Text {
            text: text.to_owned(),
            text_elements: Vec::new(),
        });
    }
    if !attachments.is_empty() {
        let same_build = attachments.len() > 1 && same_history_build(app_server);
        let files = codex_app_server_client::upload_prompt_files(
            app_server.request_handle(),
            || app_server.next_request_id(),
            thread_id,
            attachments,
            same_build,
        )
        .await?;
        input.extend(files);
    }
    let expected_input = client_message_id.map(|key| (key, input.clone()));
    let request_id = app_server.next_request_id();
    let response: ThreadQueueAddResponse = app_server
        .request_handle()
        .request_typed(ClientRequest::ThreadQueueAdd {
            request_id,
            params: ThreadQueueAddParams {
                responsesapi_client_metadata: None,
                thread_id: thread_id.to_string(),
                input,
                client_user_message_id: client_message_id
                    .map(str::to_owned)
                    .unwrap_or_else(|| Uuid::now_v7().to_string()),
            },
        })
        .await
        .wrap_err("failed to queue session message")?;
    if let Some((key, expected)) = expected_input {
        let receipt = &response.queued_submission;
        ensure!(
            receipt.client_user_message_id == key,
            "The queue receipt for thread {thread_id} has a different client message ID."
        );
        ensure!(
            receipt.input == expected,
            "Client message ID '{key}' is already associated with different input in thread {thread_id}."
        );
    }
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
    let mut compact =
        LabelVerification::for_session_target(app_server) == LabelVerification::ReadMetadata;
    let response: ReadResponse = loop {
        let request_id = app_server.next_request_id();
        let request = if compact {
            ClientRequest::ThreadReadMetadata {
                request_id,
                params: ThreadReadMetadataParams {
                    thread_id: thread_id.to_string(),
                    expected_label: None,
                },
            }
        } else {
            ClientRequest::ThreadRead {
                request_id,
                params: ThreadReadParams {
                    thread_id: thread_id.to_string(),
                    include_turns: false,
                },
            }
        };
        match handle.request_typed(request).await {
            Err(err) if compact && is_method_not_found(&err) => compact = false,
            result => break result,
        }
    }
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
