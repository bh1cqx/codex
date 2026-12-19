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
use codex_app_server_protocol::ThreadListCwdFilter;
use codex_app_server_protocol::ThreadListParams;
use codex_app_server_protocol::ThreadSearchParams;
use codex_app_server_protocol::ThreadSearchResponse;
use codex_app_server_protocol::ThreadSearchSortKey;
use codex_app_server_protocol::ThreadSortKey;
use codex_app_server_protocol::ThreadSourceKind;
use codex_utils_absolute_path::AbsolutePathBuf;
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
    run_session_list_command_in_directory(archived, search, None, limit, options).await
}

pub async fn run_session_list_command_in_directory(
    archived: bool,
    search: Option<String>,
    cwd: Option<String>,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
) -> Result<Vec<SavedSessionRow>> {
    run_session_query(archived, Query::Titles(search), cwd, limit, options).await
}

pub async fn run_session_content_search_command(
    archived: bool,
    search: String,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
) -> Result<Vec<SavedSessionRow>> {
    run_session_content_search_command_in_directory(archived, search, None, limit, options).await
}

pub async fn run_session_content_search_command_in_directory(
    archived: bool,
    search: String,
    cwd: Option<String>,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
) -> Result<Vec<SavedSessionRow>> {
    ensure!(
        !search.trim().is_empty(),
        "Provide text to search in saved conversations."
    );
    run_session_query(archived, Query::Content(search), cwd, limit, options).await
}

enum Query {
    Titles(Option<String>),
    Content(String),
}

async fn run_session_query(
    archived: bool,
    query: Query,
    cwd: Option<String>,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
) -> Result<Vec<SavedSessionRow>> {
    let cwd = match cwd {
        Some(path) if options.explicit_remote_endpoint.is_none() => {
            let absolute = AbsolutePathBuf::relative_to_current_dir(&path)
                .wrap_err_with(|| format!("Could not resolve session directory '{path}'."))?;
            Some(
                absolute
                    .as_path()
                    .to_str()
                    .ok_or_else(|| eyre!("Session directory cannot be represented as UTF-8."))?
                    .to_owned(),
            )
        }
        other => other,
    };
    let home = find_codex_home().wrap_err("failed to find Codex home")?;
    let mut server =
        start_app_server_for_session_command(options, home.to_path_buf(), SessionCommand::List)
            .await?;
    list_sessions(&mut server, archived, &query, cwd.as_deref(), limit).await
}

async fn list_sessions(
    server: &mut AppServerSession,
    archived: bool,
    query: &Query,
    cwd: Option<&str>,
    limit: Option<usize>,
) -> Result<Vec<SavedSessionRow>> {
    let maximum = limit.unwrap_or(usize::MAX);
    let scope = Scope { archived, cwd };
    let result = collect_sessions(
        server,
        &scope,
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
        return collect_sessions(server, &scope, query, &mut sources, maximum).await;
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

struct Scope<'a> {
    archived: bool,
    cwd: Option<&'a str>,
}

fn list_params(
    scope: &Scope<'_>,
    kinds: &[ThreadSourceKind],
    search_term: Option<String>,
    cursor: Option<String>,
    limit: u32,
) -> ThreadListParams {
    ThreadListParams {
        updated_since: None,
        updated_before: None,
        include_attached_threads: false,
        current_account_only: false,
        included_thread_ids: None,
        excluded_thread_ids: None,
        attached_to_thread_id: None,
        originators: None,
        cursor,
        limit: Some(limit),
        sort_key: Some(ThreadSortKey::UpdatedAt),
        sort_direction: Some(SortDirection::Desc),
        model_providers: Some(Vec::new()),
        source_kinds: Some(kinds.to_vec()),
        archived: Some(scope.archived),
        section_id: None,
        project_id: None,
        parent_thread_id: None,
        ancestor_thread_id: None,
        cwd: scope
            .cwd
            .map(|path| ThreadListCwdFilter::One(path.to_owned())),
        use_state_db_only: true,
        search_term,
    }
}

fn rejects_field(error: &color_eyre::Report, field: &str) -> bool {
    let Some(TypedRequestError::Server { source, .. }) = error.downcast_ref() else {
        return false;
    };
    let reason = source
        .message
        .split(", expected")
        .next()
        .unwrap_or_default();
    matches!(source.code, -32600 | -32602) && reason.contains(&format!("unknown field `{field}`"))
}

struct SourcePages {
    kinds: Vec<ThreadSourceKind>,
    cursor: Option<String>,
    rows: VecDeque<(Thread, Option<String>)>,
    seen_cursors: HashSet<String>,
    exhausted: bool,
    unscoped_search: bool,
    missing_cwd_confirmation: bool,
    directory_members: Option<HashSet<String>>,
}

impl SourcePages {
    fn new(kinds: Vec<ThreadSourceKind>) -> Self {
        Self {
            kinds,
            cursor: None,
            rows: VecDeque::new(),
            seen_cursors: HashSet::new(),
            exhausted: false,
            unscoped_search: false,
            missing_cwd_confirmation: false,
            directory_members: None,
        }
    }

    async fn fill(
        &mut self,
        server: &mut AppServerSession,
        scope: &Scope<'_>,
        query: &Query,
        remaining: usize,
    ) -> Result<()> {
        while self.rows.is_empty() && !self.exhausted {
            // Scanning an unscoped older server one row at a time would waste a round trip per miss.
            let limit = if self.missing_cwd_confirmation && self.cursor.is_some() {
                100
            } else {
                remaining.min(100) as u32
            };
            let next = match query {
                Query::Titles(search) => {
                    let params = list_params(
                        scope,
                        &self.kinds,
                        search.clone(),
                        self.cursor.clone(),
                        limit,
                    );
                    let page = server.thread_list(params).await?;
                    self.rows
                        .extend(page.data.into_iter().map(|thread| (thread, None)));
                    page.next_cursor
                }
                Query::Content(term) => {
                    let params = ThreadSearchParams {
                        updated_since: None,
                        updated_before: None,
                        include_attached_threads: false,
                        current_account_only: false,
                        cursor: self.cursor.clone(),
                        limit: Some(limit),
                        sort_key: Some(ThreadSearchSortKey::UpdatedAt),
                        sort_direction: Some(SortDirection::Desc),
                        source_kinds: Some(self.kinds.clone()),
                        archived: Some(scope.archived),
                        cwd: scope
                            .cwd
                            .filter(|_| !self.unscoped_search)
                            .map(|path| ThreadListCwdFilter::One(path.to_owned())),
                        search_term: term.clone(),
                    };
                    let mut page = match search_page(server, params).await {
                        Err(error)
                            if scope.cwd.is_some()
                                && !self.unscoped_search
                                && rejects_field(&error, "cwd") =>
                        {
                            self.unscoped_search = true;
                            continue;
                        }
                        result => result?,
                    };
                    self.missing_cwd_confirmation =
                        scope.cwd.is_some() && (!page.cwd_filter_applied || self.unscoped_search);
                    if self.missing_cwd_confirmation && !page.data.is_empty() {
                        let ids = page.data.iter().map(|hit| hit.thread.id.clone()).collect();
                        let members = self.verify_directory_members(server, scope, ids).await?;
                        page.data.retain(|hit| members.contains(&hit.thread.id));
                    }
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
    /// An older server may accept cwd in search JSON and silently ignore it. Its list
    /// operation resolves both symlinks and relative paths on the owning machine.
    async fn verify_directory_members(
        &mut self,
        server: &mut AppServerSession,
        scope: &Scope<'_>,
        ids: HashSet<String>,
    ) -> Result<HashSet<String>> {
        if let Some(members) = &self.directory_members {
            return Ok(ids.into_iter().filter(|id| members.contains(id)).collect());
        }
        let mut params = list_params(scope, &self.kinds, None, None, 100);
        let mut inventory = ids.len() > 100;
        if !inventory {
            params.included_thread_ids = Some(ids.iter().cloned().collect());
        }
        let mut found = HashSet::new();
        let mut cursors = HashSet::new();
        loop {
            let page = match server.thread_list(params.clone()).await {
                Err(error)
                    if params.included_thread_ids.is_some()
                        && rejects_field(&error, "includedThreadIds") =>
                {
                    inventory = true;
                    params.included_thread_ids = None;
                    params.cursor = None;
                    found.clear();
                    cursors.clear();
                    continue;
                }
                result => result?,
            };
            for thread in page.data {
                found.insert(thread.id);
            }
            // Keep the ID list on subsequent pages even when an older server ignores it.
            inventory |= found.iter().any(|id| !ids.contains(id));
            let Some(cursor) = page.next_cursor else {
                break;
            };
            ensure!(
                !cursor.is_empty() && cursors.insert(cursor.clone()),
                "The server returned a repeated or empty directory membership cursor."
            );
            params.cursor = Some(cursor);
        }
        let matched = ids.into_iter().filter(|id| found.contains(id)).collect();
        if inventory {
            self.directory_members = Some(found);
        }
        Ok(matched)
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
    scope: &Scope<'_>,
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
                .fill(server, scope, query, limit - sessions.len())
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
