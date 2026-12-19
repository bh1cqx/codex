//! List and search saved sessions without opening their threads.

use std::collections::HashSet;
use std::collections::VecDeque;

use crate::app_server_session::AppServerSession;
use crate::session_archive_commands::SessionArchiveCommandOptions;
use crate::session_archive_commands::SessionCommand;
use crate::session_archive_commands::start_app_server_for_session_command;
use codex_app_server_client::TypedRequestError;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::SessionSource;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::Thread;
use codex_app_server_protocol::ThreadListParams;
use codex_app_server_protocol::ThreadSearchParams;
use codex_app_server_protocol::ThreadSearchResponse;
use codex_app_server_protocol::ThreadSearchSortKey;
use codex_app_server_protocol::ThreadSortKey;
use codex_app_server_protocol::ThreadSourceKind;
use codex_utils_home_dir::find_codex_home;
use color_eyre::eyre::Result;
use color_eyre::eyre::WrapErr;
use color_eyre::eyre::ensure;
use color_eyre::eyre::eyre;
use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedSessionRow {
    pub id: String,
    pub name: Option<String>,
    pub preview: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snippet: Option<String>,
    pub updated_at: i64,
    pub cwd: String,
    pub source: SessionSource,
}

impl From<Thread> for SavedSessionRow {
    fn from(thread: Thread) -> Self {
        Self {
            id: thread.id,
            name: thread.name,
            preview: thread.preview,
            snippet: None,
            updated_at: thread.updated_at,
            cwd: thread.cwd.into_string(),
            source: thread.source,
        }
    }
}

pub async fn run_session_list_command(
    archived: bool,
    search: Option<String>,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
) -> Result<Vec<SavedSessionRow>> {
    run_session_query(archived, Query::Titles(search), limit, options).await
}

pub async fn run_session_content_search_command(
    archived: bool,
    search: String,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
) -> Result<Vec<SavedSessionRow>> {
    ensure!(
        !search.trim().is_empty(),
        "Provide text to search in saved conversations."
    );
    run_session_query(archived, Query::Content(search), limit, options).await
}

enum Query {
    Titles(Option<String>),
    Content(String),
}

async fn run_session_query(
    archived: bool,
    query: Query,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
) -> Result<Vec<SavedSessionRow>> {
    let home = find_codex_home().wrap_err("failed to find Codex home")?;
    let mut server =
        start_app_server_for_session_command(options, home.to_path_buf(), SessionCommand::List)
            .await?;
    list_sessions(&mut server, archived, &query, limit).await
}

async fn list_sessions(
    server: &mut AppServerSession,
    archived: bool,
    query: &Query,
    limit: Option<usize>,
) -> Result<Vec<SavedSessionRow>> {
    let maximum = limit.unwrap_or(usize::MAX);
    let result = collect_sessions(
        server,
        archived,
        query,
        &mut [SourcePages::new(vec![
            ThreadSourceKind::Interactive,
            ThreadSourceKind::Exec,
            ThreadSourceKind::AppServer,
        ])],
        maximum,
    )
    .await;
    if let Err(error) = &result
        && rejects_interactive_source(error)
    {
        let mut sources = [
            Vec::new(),
            vec![ThreadSourceKind::Exec, ThreadSourceKind::AppServer],
        ]
        .map(SourcePages::new);
        return collect_sessions(server, archived, query, &mut sources, maximum).await;
    }
    result
}

fn rejects_interactive_source(error: &color_eyre::Report) -> bool {
    let Some(TypedRequestError::Server { source, .. }) = error.downcast_ref() else {
        return false;
    };
    let reason = source
        .message
        .split(", expected")
        .next()
        .unwrap_or_default();
    matches!(source.code, -32600 | -32602) && reason.contains("unknown variant `interactive`")
}

struct SourcePages {
    kinds: Vec<ThreadSourceKind>,
    cursor: Option<String>,
    rows: VecDeque<(Thread, Option<String>)>,
    seen_cursors: HashSet<String>,
    exhausted: bool,
}

impl SourcePages {
    fn new(kinds: Vec<ThreadSourceKind>) -> Self {
        Self {
            kinds,
            cursor: None,
            rows: VecDeque::new(),
            seen_cursors: HashSet::new(),
            exhausted: false,
        }
    }

    async fn fill(
        &mut self,
        server: &mut AppServerSession,
        archived: bool,
        query: &Query,
        remaining: usize,
    ) -> Result<()> {
        while self.rows.is_empty() && !self.exhausted {
            let limit = remaining.min(100) as u32;
            let next = match query {
                Query::Titles(search) => {
                    let page = server
                        .thread_list(ThreadListParams {
                            include_attached_threads: false,
                            current_account_only: false,
                            included_thread_ids: None,
                            excluded_thread_ids: None,
                            attached_to_thread_id: None,
                            originators: None,
                            cursor: self.cursor.clone(),
                            limit: Some(limit),
                            sort_key: Some(ThreadSortKey::UpdatedAt),
                            sort_direction: Some(SortDirection::Desc),
                            model_providers: Some(Vec::new()),
                            source_kinds: Some(self.kinds.clone()),
                            archived: Some(archived),
                            section_id: None,
                            project_id: None,
                            parent_thread_id: None,
                            ancestor_thread_id: None,
                            cwd: None,
                            use_state_db_only: true,
                            search_term: search.clone(),
                        })
                        .await?;
                    self.rows
                        .extend(page.data.into_iter().map(|thread| (thread, None)));
                    page.next_cursor
                }
                Query::Content(term) => {
                    let params = ThreadSearchParams {
                        cwd: None,
                        include_attached_threads: false,
                        current_account_only: false,
                        cursor: self.cursor.clone(),
                        limit: Some(limit),
                        sort_key: Some(ThreadSearchSortKey::UpdatedAt),
                        sort_direction: Some(SortDirection::Desc),
                        source_kinds: Some(self.kinds.clone()),
                        archived: Some(archived),
                        search_term: term.clone(),
                    };
                    let page = search_page(server, params).await?;
                    self.rows.extend(
                        page.data
                            .into_iter()
                            .map(|hit| (hit.thread, Some(hit.snippet))),
                    );
                    page.next_cursor
                }
            };
            if let Some(cursor) = &next {
                ensure!(
                    !cursor.is_empty() && self.seen_cursors.insert(cursor.clone()),
                    "The server returned a repeated or empty session cursor."
                );
            }
            self.exhausted = next.is_none();
            self.cursor = next;
        }
        Ok(())
    }
}

async fn search_page(
    server: &mut AppServerSession,
    params: ThreadSearchParams,
) -> Result<ThreadSearchResponse> {
    let request = ClientRequest::ThreadSearch {
        request_id: server.next_request_id(),
        params,
    };
    let response = server.request_handle().request_typed(request).await;
    if let Err(TypedRequestError::Server { source, .. }) = &response {
        let unknown_method = matches!(source.code, -32600 | -32602)
            && source
                .message
                .starts_with("Invalid request: unknown variant `thread/search`");
        if source.code == -32601 || unknown_method {
            return Err(eyre!(
                "The selected server does not support saved conversation content search (thread/search)."
            ));
        }
    }
    response.wrap_err("Could not search saved conversation content.")
}

async fn collect_sessions(
    server: &mut AppServerSession,
    archived: bool,
    query: &Query,
    sources: &mut [SourcePages],
    limit: usize,
) -> Result<Vec<SavedSessionRow>> {
    let mut seen = HashSet::new();
    let mut sessions = Vec::new();
    while sessions.len() < limit {
        let mut newest = None;
        for (index, source) in sources.iter_mut().enumerate() {
            source
                .fill(server, archived, query, limit - sessions.len())
                .await?;
            if let Some((row, _)) = source.rows.front()
                && newest.is_none_or(|(_, updated)| row.updated_at > updated)
            {
                // Older daemons expose seconds. Equal timestamps retain each source's native order.
                newest = Some((index, row.updated_at));
            }
        }
        let Some((index, _)) = newest else { break };
        let (thread, snippet) = sources[index]
            .rows
            .pop_front()
            .expect("selected a nonempty source");
        if !thread.ephemeral
            && thread.attached_to_thread_id.is_none()
            && thread.parent_thread_id.is_none()
            && matches!(
                thread.source,
                SessionSource::Cli
                    | SessionSource::VsCode
                    | SessionSource::Exec
                    | SessionSource::AppServer
                    | SessionSource::Custom(_)
            )
            && seen.insert(thread.id.clone())
        {
            sessions.push(SavedSessionRow {
                snippet,
                ..thread.into()
            });
        }
    }
    Ok(sessions)
}

#[cfg(test)]
#[path = "session_list_command_tests.rs"]
mod tests;
