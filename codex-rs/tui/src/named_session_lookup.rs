//! Resolve a displayed session label through the app server before acting on its thread ID.

use std::borrow::Cow;
use std::collections::HashSet;
use std::path::Path;

use crate::app_server_session::AppServerSession;
use crate::app_server_session::ThreadParamsMode;
use crate::app_server_session::is_method_not_found;
use crate::session_export_command::same_history_build;
use crate::session_list_command::SAVED_SOURCE_KINDS;
use crate::session_list_command::rejects_interactive_source;
use codex_app_server_client::TypedRequestError;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::SessionSource;
use codex_app_server_protocol::Thread;
use codex_app_server_protocol::ThreadHistoryMode;
use codex_app_server_protocol::ThreadListParams;
use codex_app_server_protocol::ThreadListResponse;
use codex_app_server_protocol::ThreadReadMetadataParams;
use codex_app_server_protocol::ThreadReadResponse;
use codex_app_server_protocol::ThreadSavedIdsResponse;
use codex_app_server_protocol::ThreadSortKey;
use codex_app_server_protocol::ThreadSource;
use codex_app_server_protocol::ThreadSourceKind;
use codex_protocol::ThreadId;
use codex_protocol::queue_display::file_preview_label;
use codex_protocol::queue_display::matches_session_label;
use color_eyre::eyre::Result;
use color_eyre::eyre::WrapErr;
use color_eyre::eyre::ensure;
use color_eyre::eyre::eyre;

#[derive(Clone, Copy)]
pub(super) enum SessionCollection {
    Active,
    ActiveAccount,
    Archived,
    SideChats(ThreadId),
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum LabelVerification {
    ReadThread,
    ReadMetadata,
    ReadThreadWithNamedExec,
    CloudStartupInventory,
}

impl LabelVerification {
    pub(super) fn for_session_target(server: &AppServerSession) -> Self {
        if server.thread_params_mode() != ThreadParamsMode::Cloud && same_history_build(server) {
            Self::ReadMetadata
        } else {
            Self::ReadThread
        }
    }
}

impl AppServerSession {
    /// Read fresh target metadata without carrying the first prompt into the TUI.
    pub(crate) async fn read_target_metadata(&mut self, id: ThreadId) -> Result<Thread> {
        let verification = LabelVerification::for_session_target(self);
        crate::boxed_future!(read_verified(self, id, verification, None)).await
    }
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum AmbiguousSessionName {
    #[error(
        "Multiple sessions match '{name}' (including {first_id} and {second_id}); use a session UUID to disambiguate."
    )]
    Multiple {
        name: String,
        first_id: String,
        second_id: String,
    },
    #[error(
        "Cannot verify a unique session label across server pages; matching session UUID: {0}. Use it only if this is the session you want."
    )]
    Paginated(String),
}

pub(super) fn display_label(thread: &Thread) -> Cow<'_, str> {
    thread
        .name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(Cow::Borrowed)
        .unwrap_or_else(|| file_preview_label(thread.preview.trim()))
}

/// A saved conversation addressed by a CLI argument or a web link.
#[derive(Clone, Copy)]
pub enum SavedSessionTarget<'a> {
    NameOrId(&'a str),
    Linked {
        main: ThreadId,
        side: Option<ThreadId>,
    },
}

impl<'a, T: AsRef<str> + ?Sized> From<&'a T> for SavedSessionTarget<'a> {
    fn from(target: &'a T) -> Self {
        Self::NameOrId(target.as_ref())
    }
}

impl SavedSessionTarget<'_> {
    pub(super) async fn read(self, server: &mut AppServerSession, home: &Path) -> Result<Thread> {
        let (main, side) = match self {
            Self::NameOrId(target) => return read_saved_session(server, home, target).await,
            Self::Linked { main, side } => (main, side),
        };
        let parent = read_saved_session(server, home, &main.to_string()).await?;
        ensure!(
            parent.attached_to_thread_id.is_none(),
            "The linked session is attached to another session."
        );
        let Some(side) = side else { return Ok(parent) };
        let child = read_saved_session(server, home, &side.to_string()).await?;
        ensure!(
            child.attached_to_thread_id.as_deref() == Some(parent.id.as_str()),
            "The link points to a different side-chat parent."
        );
        Ok(child)
    }
}

/// Read verified saved-session metadata for history commands.
pub(super) async fn read_saved_session(
    app_server: &mut AppServerSession,
    codex_home: &Path,
    target: &str,
) -> Result<Thread> {
    let metadata = if let Ok(id) = ThreadId::from_string(target) {
        read_verified(app_server, id, LabelVerification::ReadMetadata, None)
            .await
            .map_err(|error| eyre!("Could not read saved session '{target}': {error:#}"))?
    } else {
        lookup_saved_label(
            app_server,
            codex_home,
            target,
            &[SessionCollection::Active, SessionCollection::Archived],
            Some(Vec::new()),
        )
        .await?
        .ok_or_else(|| eyre!("No active or archived session found matching '{target}'."))?
    };
    ensure!(
        !metadata.ephemeral,
        "Session '{target}' is ephemeral and has no saved conversation."
    );
    Ok(metadata)
}

/// Resolve the active account's parent before listing or opening its saved side chats.
pub(super) async fn side_chat_parent(
    server: &mut AppServerSession,
    home: &Path,
    parent: &str,
) -> Result<ThreadId> {
    if let Ok(id) = ThreadId::from_string(parent) {
        return Ok(id);
    }
    let thread = lookup_saved_label(
        server,
        home,
        parent,
        &[SessionCollection::ActiveAccount],
        Some(Vec::new()),
    )
    .await?
    .ok_or_else(|| eyre!("No active session matches parent '{parent}'."))?;
    ensure!(
        !thread.ephemeral && thread.attached_to_thread_id.is_none(),
        "Choose a saved parent session."
    );
    Ok(ThreadId::from_string(&thread.id)?)
}

pub(super) async fn lookup_saved_side_chat(
    server: &mut AppServerSession,
    home: &Path,
    parent: ThreadId,
    selector: &str,
) -> Result<Thread> {
    let child = if let Ok(id) = ThreadId::from_string(selector) {
        server.read_target_metadata(id).await?
    } else {
        let verification = LabelVerification::for_session_target(server);
        lookup(
            server,
            home,
            selector,
            &[SessionCollection::SideChats(parent)],
            &[Vec::new()],
            Some(Vec::new()),
            verification,
        )
        .await?
        .ok_or_else(|| eyre!("No saved side chat named '{selector}' under session {parent}."))?
    };
    ensure!(
        saved_side_of(&child, &parent.to_string()),
        "The selected thread is not a saved side chat of session {parent}."
    );
    Ok(child)
}

pub(super) fn saved_side_of(thread: &Thread, parent: &str) -> bool {
    !thread.ephemeral
        && thread.attached_to_thread_id.as_deref() == Some(parent)
        && matches!(&thread.thread_source, Some(ThreadSource::Feature(source)) if source == crate::app_server_session::SIDE_CHAT_SOURCE)
}

/// Search the interactive, exec and app-server sources, including on older daemons.
pub(super) async fn lookup_saved_label(
    app_server: &mut AppServerSession,
    codex_home: &Path,
    target: &str,
    collections: &[SessionCollection],
    model_providers: Option<Vec<String>>,
) -> Result<Option<Thread>> {
    let mut find = async |sources: &[Vec<ThreadSourceKind>]| {
        lookup(
            app_server,
            codex_home,
            target,
            collections,
            sources,
            model_providers.clone(),
            LabelVerification::ReadMetadata,
        )
        .await
    };
    match find(&[SAVED_SOURCE_KINDS.to_vec()]).await {
        Err(error) if rejects_interactive_source(&error) => {
            find(&[
                crate::resume_source_kinds(/*include_non_interactive*/ true),
                Vec::new(),
            ])
            .await
        }
        result => result,
    }
}

async fn read_verified(
    server: &mut AppServerSession,
    id: ThreadId,
    verification: LabelVerification,
    label: Option<&str>,
) -> Result<Thread> {
    if verification == LabelVerification::ReadMetadata {
        let result = server
            .request_handle()
            .request_typed::<ThreadReadResponse>(ClientRequest::ThreadReadMetadata {
                request_id: server.next_request_id(),
                params: ThreadReadMetadataParams {
                    thread_id: id.to_string(),
                    expected_label: label.map(str::to_owned),
                },
            })
            .await;
        match result {
            Ok(response) => {
                AppServerSession::validate_thread_response(&response.thread, id)?;
                server.remember_read_state(id, response.read_state);
                return Ok(response.thread);
            }
            Err(error) if is_method_not_found(&error) => {}
            Err(error) => return Err(error.into()),
        }
    }
    server.thread_read(id, /*include_turns*/ false).await
}

/// Resolve server-listed labels and reject distinct matches before selecting an ID.
pub(super) async fn lookup(
    app_server: &mut AppServerSession,
    codex_home: &Path,
    name: &str,
    collections: &[SessionCollection],
    source_kind_filters: &[Vec<ThreadSourceKind>],
    model_providers: Option<Vec<String>>,
    verification: LabelVerification,
) -> Result<Option<Thread>> {
    if name.trim().is_empty() {
        return Ok(None);
    }
    let remote = app_server.uses_remote_workspace();
    // Local exec archive commands also consider names held only in the rename index.
    let by_label = verification != LabelVerification::CloudStartupInventory
        && (remote || verification != LabelVerification::ReadThreadWithNamedExec)
        && same_history_build(app_server);
    let needs_index = |thread: &Thread| {
        verification == LabelVerification::ReadThreadWithNamedExec
            && !remote
            && thread.source == SessionSource::Exec
    };
    let stored_matches = |thread: &Thread| {
        thread.history_mode == ThreadHistoryMode::Paginated
            && thread.name.as_deref().map(str::trim) == Some(name)
    };
    let mut matched: Option<Thread> = None;
    let mut unverified_pagination = false;
    // Older daemons filter exact labels before returning the raw upload previews.
    let mut compact_list = verification == LabelVerification::ReadMetadata && by_label;
    for collection in collections {
        let side_parent = match collection {
            SessionCollection::SideChats(parent) => Some(parent.to_string()),
            _ => None,
        };
        for source_kinds in source_kind_filters {
            let mut cursor = None;
            let mut seen_cursors = HashSet::new();
            loop {
                let params = ThreadListParams {
                    updated_since: None,
                    updated_before: None,
                    created_since: None,
                    created_before: None,
                    git_branch: None,
                    include_attached_threads: false,
                    current_account_only: side_parent.is_some()
                        || matches!(collection, SessionCollection::ActiveAccount),
                    included_thread_ids: None,
                    excluded_thread_ids: None,
                    attached_to_thread_id: side_parent.clone().map(Into::into),
                    originators: None,
                    cursor,
                    limit: Some(if compact_list || by_label {
                        ThreadSavedIdsResponse::MAX_LIST_LIMIT
                    } else {
                        100
                    }),
                    // Activity must not move an unread thread ahead of the cursor.
                    sort_key: Some(ThreadSortKey::CreatedAt),
                    sort_direction: None,
                    model_providers: model_providers.clone(),
                    source_kinds: Some(source_kinds.clone()),
                    archived: Some(matches!(collection, SessionCollection::Archived)),
                    section_id: None,
                    project_id: None,
                    parent_thread_id: None,
                    ancestor_thread_id: None,
                    cwd: None,
                    use_state_db_only: true,
                    search_term: (compact_list || by_label).then(|| name.to_owned()),
                };
                let response = if compact_list {
                    let result = app_server
                        .request_handle()
                        .request_typed::<ThreadListResponse>(
                            ClientRequest::ThreadListLabelMetadata {
                                request_id: app_server.next_request_id(),
                                params: params.clone(),
                            },
                        )
                        .await;
                    if result.as_ref().is_err_and(is_method_not_found) {
                        compact_list = false;
                        cursor = params.cursor;
                        continue;
                    }
                    result.map_err(color_eyre::Report::from)
                } else if by_label {
                    app_server
                        .request_handle()
                        .request_typed::<ThreadListResponse>(ClientRequest::ThreadListByLabel {
                            request_id: app_server.next_request_id(),
                            params,
                        })
                        .await
                        .map_err(color_eyre::Report::from)
                } else {
                    app_server.thread_list(params).await
                }
                .wrap_err("failed to list sessions while resolving session label")?;
                if let Some(next) = &response.next_cursor {
                    ensure!(
                        !next.is_empty() && seen_cursors.insert(next.clone()),
                        "The server returned a repeated or empty session cursor."
                    );
                }
                unverified_pagination |= response.next_cursor.as_deref().is_some_and(|cursor| {
                    !cursor.contains('|') || codex_rollout::parse_cursor(cursor).is_none()
                });
                // A derived title can hide an explicit exec name or survive migration
                // as the displayed name. Check the page against the local rename index.
                let ids = response
                    .data
                    .iter()
                    .filter(|thread| {
                        needs_index(thread)
                            && (thread.name.is_some()
                                || (thread.history_mode == ThreadHistoryMode::Legacy
                                    && thread.preview.trim() == name))
                    })
                    .map(|thread| ThreadId::from_string(&thread.id))
                    .collect::<Result<_, _>>()?;
                let exec_names = codex_rollout::find_thread_names_by_ids(codex_home, &ids)
                    .await
                    .wrap_err("failed to verify exec session names")?;
                for thread in response.data {
                    if let Some(parent) = side_parent.as_deref()
                        && (thread.ephemeral
                            || thread.attached_to_thread_id.as_deref() != Some(parent)
                            || thread.name.as_deref().map(str::trim) != Some(name))
                    {
                        continue;
                    }
                    if !needs_index(&thread)
                        && !matches_session_label(thread.name.as_deref(), &thread.preview, name)
                    {
                        continue;
                    }
                    let thread_id = ThreadId::from_string(&thread.id).wrap_err_with(|| {
                        format!("app server returned invalid session id `{}`", thread.id)
                    })?;
                    // A paginated rename can update SQLite even when its index append fails.
                    if needs_index(&thread)
                        && !stored_matches(&thread)
                        && exec_names.get(&thread_id).map(String::as_str) != Some(name)
                    {
                        continue;
                    }
                    if !remote && let Some(path) = thread.path.as_ref() {
                        let expected_root = codex_home.join(match collection {
                            SessionCollection::Active
                            | SessionCollection::ActiveAccount
                            | SessionCollection::SideChats(_) => codex_rollout::SESSIONS_SUBDIR,
                            SessionCollection::Archived => codex_rollout::ARCHIVED_SESSIONS_SUBDIR,
                        });
                        if !path.starts_with(expected_root)
                            || (thread.history_mode == ThreadHistoryMode::Legacy
                                && codex_rollout::existing_rollout_path(path).await.is_none())
                        {
                            continue;
                        }
                    }
                    let verified = match verification {
                        LabelVerification::CloudStartupInventory => Ok(thread.clone()),
                        LabelVerification::ReadThread
                        | LabelVerification::ReadMetadata
                        | LabelVerification::ReadThreadWithNamedExec => {
                            let expected = if compact_list
                                || thread
                                    .name
                                    .as_deref()
                                    .is_some_and(|value| !value.trim().is_empty())
                            {
                                name
                            } else {
                                // Older readMetadata implementations verify the raw preview.
                                thread.preview.trim()
                            };
                            read_verified(app_server, thread_id, verification, Some(expected)).await
                        }
                    };
                    let mut current = match verified {
                        Ok(current) => current,
                        Err(err) => {
                            let Some(TypedRequestError::Server { source, .. }) =
                                err.downcast_ref::<TypedRequestError>()
                            else {
                                return Err(err);
                            };
                            if source.message == format!("thread not loaded: {thread_id}")
                                || (source.message.starts_with("failed to read thread: thread-store internal error: session metadata ")
                                && source.message.contains(" belongs to thread ")
                                && source.message.ends_with(&format!(", expected {thread_id}")))
                                || thread.path.as_ref().is_some_and(|path| {
                                    source.message.starts_with(&format!(
                                        "failed to read thread: thread-store internal error: failed to read session metadata {}: ",
                                        path.display()
                                    ))
                                })
                            {
                                continue;
                            }
                            return Err(err);
                        }
                    };
                    if current.id != thread.id || needs_index(&current) != needs_index(&thread) {
                        continue;
                    }
                    if let Some(parent) = side_parent.as_deref()
                        && (!saved_side_of(&current, parent)
                            || current.name.as_deref().map(str::trim) != Some(name))
                    {
                        continue;
                    }
                    if needs_index(&current) {
                        // Recheck the latest entry, including a rename or clear since listing.
                        let indexed = codex_rollout::find_thread_name_by_id(codex_home, &thread_id)
                            .await
                            .wrap_err("failed to verify exec session name")?;
                        let indexed_matches = indexed.as_deref().map(str::trim) == Some(name);
                        if current.history_mode == ThreadHistoryMode::Paginated
                            && indexed_matches != stored_matches(&current)
                        {
                            color_eyre::eyre::bail!(
                                "Cannot verify the name of exec session {thread_id}. Use a session UUID."
                            );
                        }
                        if !indexed_matches {
                            continue;
                        }
                        current.name = indexed;
                    } else if !matches_session_label(
                        current.name.as_deref(),
                        &current.preview,
                        name,
                    ) {
                        continue;
                    }
                    if let Some(previous) = matched.as_ref()
                        && previous.id != current.id
                    {
                        return Err(AmbiguousSessionName::Multiple {
                            name: name.to_string(),
                            first_id: previous.id.clone(),
                            second_id: current.id,
                        }
                        .into());
                    }
                    matched = Some(current);
                }
                let Some(next_cursor) = response.next_cursor else {
                    break;
                };
                cursor = Some(next_cursor);
            }
        }
    }
    // Older server cursors can skip equal timestamps at a page boundary.
    if let Some(thread) = matched.as_ref()
        && verification != LabelVerification::CloudStartupInventory // Cloud cursors are opaque.
        && unverified_pagination
    {
        return Err(AmbiguousSessionName::Paginated(thread.id.clone()).into());
    }
    Ok(matched)
}

#[cfg(test)]
#[path = "named_session_lookup_tests.rs"]
mod tests;
