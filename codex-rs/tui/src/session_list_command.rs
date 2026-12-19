//! Metadata-only saved session listing for noninteractive clients.

use std::collections::HashSet;
use std::collections::VecDeque;

use crate::app_server_session::AppServerSession;
use crate::session_archive_commands::SessionArchiveCommandOptions;
use crate::session_archive_commands::SessionCommand;
use crate::session_archive_commands::start_app_server_for_session_command;
use codex_app_server_client::TypedRequestError;
use codex_app_server_protocol::SessionSource;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::Thread;
use codex_app_server_protocol::ThreadListParams;
use codex_app_server_protocol::ThreadSortKey;
use codex_app_server_protocol::ThreadSourceKind;
use codex_utils_home_dir::find_codex_home;
use color_eyre::eyre::Result;
use color_eyre::eyre::WrapErr;
use color_eyre::eyre::ensure;
use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedSessionRow {
    pub id: String,
    pub name: Option<String>,
    pub preview: String,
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
    let home = find_codex_home().wrap_err("failed to find Codex home")?;
    let mut server =
        start_app_server_for_session_command(options, home.to_path_buf(), SessionCommand::List)
            .await?;
    list_sessions(&mut server, archived, search, limit).await
}

pub(super) async fn list_sessions(
    server: &mut AppServerSession,
    archived: bool,
    search: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<SavedSessionRow>> {
    let query = ThreadListParams {
        include_attached_threads: false,
        current_account_only: false,
        included_thread_ids: None,
        excluded_thread_ids: None,
        attached_to_thread_id: None,
        originators: None,
        cursor: None,
        limit: None,
        sort_key: Some(ThreadSortKey::UpdatedAt),
        sort_direction: Some(SortDirection::Desc),
        model_providers: Some(Vec::new()),
        source_kinds: Some(vec![
            ThreadSourceKind::Interactive,
            ThreadSourceKind::Exec,
            ThreadSourceKind::AppServer,
        ]),
        archived: Some(archived),
        section_id: None,
        project_id: None,
        parent_thread_id: None,
        ancestor_thread_id: None,
        cwd: None,
        use_state_db_only: true,
        search_term: search,
    };
    let maximum = limit.unwrap_or(usize::MAX);
    let result = collect_sessions(server, &mut [SourcePages::new(query.clone())], maximum).await;
    if let Err(error) = &result
        && rejects_interactive_source(error)
    {
        let mut sources = [
            Vec::new(),
            vec![ThreadSourceKind::Exec, ThreadSourceKind::AppServer],
        ]
        .map(|kinds| {
            SourcePages::new(ThreadListParams {
                source_kinds: Some(kinds),
                ..query.clone()
            })
        });
        return collect_sessions(server, &mut sources, maximum).await;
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
    query: ThreadListParams,
    rows: VecDeque<Thread>,
    seen_cursors: HashSet<String>,
    exhausted: bool,
}

impl SourcePages {
    fn new(query: ThreadListParams) -> Self {
        Self {
            query,
            rows: VecDeque::new(),
            seen_cursors: HashSet::new(),
            exhausted: false,
        }
    }

    async fn fill(&mut self, server: &mut AppServerSession, remaining: usize) -> Result<()> {
        while self.rows.is_empty() && !self.exhausted {
            self.query.limit = Some(remaining.min(100) as u32);
            let page = server.thread_list(self.query.clone()).await?;
            if let Some(cursor) = &page.next_cursor {
                ensure!(
                    !cursor.is_empty() && self.seen_cursors.insert(cursor.clone()),
                    "The server returned a repeated or empty session cursor."
                );
            }
            self.exhausted = page.next_cursor.is_none();
            self.query.cursor = page.next_cursor;
            self.rows = page.data.into();
        }
        Ok(())
    }
}

async fn collect_sessions(
    server: &mut AppServerSession,
    sources: &mut [SourcePages],
    limit: usize,
) -> Result<Vec<SavedSessionRow>> {
    let mut seen = HashSet::new();
    let mut sessions = Vec::new();
    while sessions.len() < limit {
        let mut newest = None;
        for (index, source) in sources.iter_mut().enumerate() {
            source.fill(server, limit - sessions.len()).await?;
            if let Some(row) = source.rows.front()
                && newest.is_none_or(|(_, updated)| row.updated_at > updated)
            {
                // Older daemons expose seconds. Equal timestamps retain each source's native order.
                newest = Some((index, row.updated_at));
            }
        }
        let Some((index, _)) = newest else { break };
        let thread = sources[index]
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
            sessions.push(thread.into());
        }
    }
    Ok(sessions)
}

#[cfg(test)]
#[path = "session_list_command_tests.rs"]
mod tests;
