use super::connect_queue_target;
use crate::app_server_session::AppServerSession;
use crate::app_server_session::is_method_not_found;
use crate::named_session_lookup::SavedSessionTarget;
use crate::session_archive_commands::SessionArchiveCommandOptions;
use crate::session_export_command::same_history_build;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::ThreadQueueListParams;
use codex_app_server_protocol::ThreadQueueReadParams;
use codex_app_server_protocol::ThreadQueueReadRevisionResponse;
use codex_app_server_protocol::ThreadQueueUpdateParams;
use codex_app_server_protocol::ThreadQueueUpdateTextParams;
use codex_app_server_protocol::ThreadQueueUpdateTextResponse;
use codex_app_server_protocol::UserInput;
use codex_protocol::ThreadId;
use codex_protocol::queue_display::uploaded_filename;
use color_eyre::eyre::OptionExt;
use color_eyre::eyre::Result;
use color_eyre::eyre::WrapErr;
use color_eyre::eyre::ensure;
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashSet;
use std::num::NonZeroUsize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    id: String,
    input: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reply {
    queued_submission: Entry,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EditSupport {
    #[serde(default)]
    supports_expected_input: bool,
}

async fn edit_snapshot(server: &mut AppServerSession, thread: ThreadId, id: &str) -> Result<Entry> {
    let handle = server.request_handle();
    let targeted = {
        // Only the capability matters here. The preview omits inline attachment bytes.
        match handle
            .request_typed::<EditSupport>(ClientRequest::ThreadQueueListPreview {
                request_id: server.next_request_id(),
                params: ThreadQueueListParams {
                    thread_id: thread.to_string(),
                    limit: Some(1),
                    cursor: None,
                    watch_during_drain: false,
                },
            })
            .await
        {
            Ok(support) => {
                ensure!(support.supports_expected_input, GUARDED);
                true
            }
            Err(error) if is_method_not_found(&error) => false,
            Err(error) => {
                return Err(error)
                    .wrap_err("Could not verify support for conditional queue edits.");
            }
        }
    };
    if targeted {
        let row = handle
            .request_typed::<Reply>(ClientRequest::ThreadQueueRead {
                request_id: server.next_request_id(),
                params: ThreadQueueReadParams {
                    thread_id: thread.to_string(),
                    queued_submission_id: id.to_owned(),
                },
            })
            .await
            .wrap_err("Could not read the pending message.")?
            .queued_submission;
        ensure!(
            row.id == id,
            "The server returned a different queued message."
        );
        return Ok(row);
    }
    // Older daemons can ignore expectedInput. The queue page advertises support.
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Page {
        data: Vec<Entry>,
        #[serde(default)]
        supports_expected_input: bool,
        next_cursor: Option<String>,
    }
    let mut cursor = None;
    let mut seen = HashSet::new();
    loop {
        let page = handle
            .request_typed::<Page>(ClientRequest::ThreadQueueList {
                request_id: server.next_request_id(),
                params: ThreadQueueListParams {
                    thread_id: thread.to_string(),
                    limit: Some(1),
                    cursor,
                    watch_during_drain: false,
                },
            })
            .await
            .wrap_err("Could not verify support for conditional queue edits.")?;
        ensure!(page.supports_expected_input, GUARDED);
        if let Some(row) = page.data.into_iter().find(|row| row.id == id) {
            return Ok(row);
        }
        let next = page
            .next_cursor
            .ok_or_eyre("No pending message matched that ID.")?;
        ensure!(
            !next.is_empty() && seen.insert(next.clone()),
            "The server returned an invalid queue cursor."
        );
        cursor = Some(next);
    }
}

const GUARDED: &str =
    "This server does not support conditional queue edits. Update the server to use --edit.";

pub async fn edit_session_queue_text(
    target: SavedSessionTarget<'_>,
    id: &str,
    part: Option<NonZeroUsize>,
    text: String,
    options: SessionArchiveCommandOptions,
) -> Result<bool> {
    let (mut server, thread) = connect_queue_target(target, options).await?;
    if same_history_build(&server) {
        let handle = server.request_handle();
        let expected = handle
            .request_typed::<ThreadQueueReadRevisionResponse>(
                ClientRequest::ThreadQueueReadRevision {
                    request_id: server.next_request_id(),
                    params: ThreadQueueReadParams {
                        thread_id: thread.to_string(),
                        queued_submission_id: id.to_owned(),
                    },
                },
            )
            .await
            .wrap_err("Could not read the pending message.")?;
        let changed = handle
            .request_typed::<ThreadQueueUpdateTextResponse>(ClientRequest::ThreadQueueUpdateText {
                request_id: server.next_request_id(),
                params: ThreadQueueUpdateTextParams {
                    thread_id: thread.to_string(),
                    queued_submission_id: id.to_owned(),
                    expected_revision: expected.revision,
                    part: part.map(|n| u32::try_from(n.get())).transpose()?,
                    text,
                },
            })
            .await
            .wrap_err(
                "Could not confirm this queue edit. Check the current message before retrying.",
            )?;
        return Ok(changed.changed);
    }
    let row = edit_snapshot(&mut server, thread, id).await?;
    // Retain the raw snapshot until the typed protocol proves it can round-trip the input.
    let expected: Vec<UserInput> = serde_json::from_value(row.input.clone())?;
    ensure!(
        serde_json::to_value(&expected)? == row.input,
        "This client cannot preserve all fields in the queued input."
    );
    drop(row);
    let mut input = expected.clone();
    let mut editable = input.iter_mut().filter_map(|item| match item {
        UserInput::Text {
            text,
            text_elements,
        } if text_elements.is_empty() && uploaded_filename(text).is_none() => Some(text),
        _ => None,
    });
    let n = part.map_or(1, NonZeroUsize::get);
    let selected = editable
        .nth(n - 1)
        .ok_or_eyre("There is no editable text at that part number.")?;
    ensure!(
        part.is_some() || editable.next().is_none(),
        "This prompt has several editable text parts. Choose one with --part N, starting at 1."
    );
    if *selected == text {
        return Ok(false);
    }
    *selected = text;
    ensure!(
        input
            .iter()
            .any(|item| !matches!(item, UserInput::Text { text, .. } if text.trim().is_empty())),
        "Enter a message or keep an attachment."
    );
    let result = server
        .request_handle()
        .request_typed::<Reply>(ClientRequest::ThreadQueueUpdate {
            request_id: server.next_request_id(),
            params: ThreadQueueUpdateParams {
                thread_id: thread.to_string(),
                queued_submission_id: id.to_owned(),
                input: input.clone(),
                expected_input: Some(expected),
                responsesapi_client_metadata: None,
            },
        })
        .await;
    let updated =
        match result {
            Err(error) if is_method_not_found(&error) => {
                return Err(error).wrap_err("This server does not support thread/queue/update.");
            }
            result => result
                .wrap_err(
                    "Could not confirm this queue edit. Check the current message before retrying.",
                )?
                .queued_submission,
        };
    ensure!(
        updated.id == id && updated.input == serde_json::to_value(input)?,
        "The server did not confirm this queue edit. Check the current message before retrying."
    );
    Ok(true)
}
