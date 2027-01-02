//! List and search saved sessions without opening their threads.

mod side_chats;
pub use side_chats::count_saved_side_chats;
pub use side_chats::list_filtered_saved_side_chats;
pub use side_chats::list_limited_saved_side_chats;
pub use side_chats::list_saved_side_chats;
pub use side_chats::list_saved_side_chats_by_activity;
pub use side_chats::list_saved_side_chats_with_parent;
pub use side_chats::saved_side_chat_ids;
pub use side_chats::visit_saved_side_chat_ids;
pub use side_chats::visit_saved_side_chat_targets;
pub use side_chats::visit_saved_side_chats;

use std::collections::HashMap;
use std::collections::HashSet;
use std::collections::VecDeque;
use std::io;
use std::ops::ControlFlow;
use std::sync::LazyLock;

use crate::app_server_session::AppServerSession;
use crate::app_server_session::rejects_cwd_array;
use crate::app_server_session::rejects_field;
use crate::session_archive_commands::SessionArchiveCommandOptions;
use crate::session_archive_commands::SessionCommand;
use crate::session_archive_commands::start_app_server_for_session_command;
use crate::session_export_command::same_history_build;
use codex_app_server_client::TypedRequestError;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::SessionSource;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::Thread;
use codex_app_server_protocol::ThreadListCwdFilter;
use codex_app_server_protocol::ThreadListParams;
use codex_app_server_protocol::ThreadListResponse;
use codex_app_server_protocol::ThreadSavedCountResponse;
use codex_app_server_protocol::ThreadSavedIdsResponse;
use codex_app_server_protocol::ThreadSearchParams;
use codex_app_server_protocol::ThreadSearchResponse;
use codex_app_server_protocol::ThreadSearchRole;
use codex_app_server_protocol::ThreadSearchSortKey;
use codex_app_server_protocol::ThreadSortKey;
use codex_app_server_protocol::ThreadSourceKind;
use codex_app_server_protocol::ThreadStatus;
use codex_thread_store::LiteralMatcher;
use codex_utils_absolute_path::AbsolutePathBuf;
use codex_utils_home_dir::find_codex_home;
use color_eyre::eyre::Result;
use color_eyre::eyre::WrapErr;
use color_eyre::eyre::ensure;
use color_eyre::eyre::eyre;
use regex_lite::Regex;
use serde::Serialize;
use uuid::Uuid;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedSessionRow {
    pub id: String,
    pub name: Option<String>,
    pub preview: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snippet: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub cwd: String,
    #[serde(skip)]
    pub git_branch: Option<String>,
    #[serde(skip)]
    pub status: ThreadStatus,
    pub source: SessionSource,
}

/// Inclusive start and exclusive end of a saved-history range, in Unix seconds.
#[derive(Clone, Copy, Debug, Default)]
pub struct HistoryTimeRange {
    /// Include timestamps at or after this second.
    pub since: Option<i64>,
    /// Exclude timestamps at or after this second.
    pub before: Option<i64>,
}

pub use HistoryTimeRange as SessionUpdateRange;

impl HistoryTimeRange {
    pub(super) fn is_empty(self) -> bool {
        matches!((self.since, self.before), (Some(start), Some(end)) if start >= end)
    }

    fn is_unbounded(self) -> bool {
        self.since.is_none() && self.before.is_none()
    }

    pub(super) fn contains(self, seconds: i64) -> bool {
        self.since.is_none_or(|since| seconds >= since)
            && self.before.is_none_or(|before| seconds < before)
    }
}

impl From<Thread> for SavedSessionRow {
    fn from(thread: Thread) -> Self {
        Self {
            id: thread.id,
            name: thread.name,
            preview: thread.preview,
            snippet: None,
            created_at: thread.created_at,
            updated_at: thread.updated_at,
            cwd: thread.cwd.into_string(),
            git_branch: thread.git_info.and_then(|git| git.branch),
            status: thread.status,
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
    run_session_list_command_with_range(
        archived,
        search,
        cwd,
        SessionUpdateRange::default(),
        limit,
        options,
    )
    .await
}

pub async fn run_session_list_command_with_range(
    archived: bool,
    search: Option<String>,
    cwd: Option<String>,
    range: SessionUpdateRange,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
) -> Result<Vec<SavedSessionRow>> {
    run_saved_session_query(
        archived,
        SavedSessionQuery::Titles(search),
        cwd,
        range,
        SortDirection::Desc,
        limit,
        options,
    )
    .await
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
    run_session_content_search_command_with_range(
        archived,
        search,
        cwd,
        SessionUpdateRange::default(),
        limit,
        options,
    )
    .await
}

pub async fn run_session_content_search_command_with_range(
    archived: bool,
    search: String,
    cwd: Option<String>,
    range: SessionUpdateRange,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
) -> Result<Vec<SavedSessionRow>> {
    run_saved_session_query(
        archived,
        SavedSessionQuery::Content(search),
        cwd,
        range,
        SortDirection::Desc,
        limit,
        options,
    )
    .await
}

pub enum SavedSessionQuery {
    Titles(Option<String>),
    TitlesIgnoringCase(LiteralMatcher),
    Content(String),
    ContentByRole(String, ThreadSearchRole),
}

impl SavedSessionQuery {
    fn role(&self) -> Option<ThreadSearchRole> {
        match self {
            Self::ContentByRole(_, role) => Some(*role),
            _ => None,
        }
    }
}

/// Root session sources accepted by the saved-session command.
#[derive(Clone, Copy, Debug, PartialEq, Eq, clap::ValueEnum)]
pub enum SavedSessionSource {
    Interactive,
    Cli,
    #[value(name = "vscode")]
    VsCode,
    Exec,
    AppServer,
}

impl SavedSessionSource {
    fn kind(self) -> ThreadSourceKind {
        match self {
            Self::Interactive => ThreadSourceKind::Interactive,
            Self::Cli => ThreadSourceKind::Cli,
            Self::VsCode => ThreadSourceKind::VsCode,
            Self::Exec => ThreadSourceKind::Exec,
            Self::AppServer => ThreadSourceKind::AppServer,
        }
    }

    fn matches(self, source: &SessionSource) -> bool {
        match self {
            Self::Interactive => {
                codex_rollout::INTERACTIVE_SESSION_SOURCES.contains(&source.clone().into())
            }
            Self::Cli => matches!(source, SessionSource::Cli),
            Self::VsCode => matches!(source, SessionSource::VsCode),
            Self::Exec => matches!(source, SessionSource::Exec),
            Self::AppServer => matches!(source, SessionSource::AppServer),
        }
    }
}

/// Timestamp used to order saved sessions.
#[derive(Clone, Copy, Debug, PartialEq, Eq, clap::ValueEnum)]
pub enum SavedSessionSort {
    Updated,
    Created,
}

/// Live status reported by the selected session host.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SavedSessionActivity {
    Working,
    Idle,
}

impl SavedSessionActivity {
    fn matches(self, status: &ThreadStatus) -> bool {
        matches!(
            (self, status),
            (Self::Working, ThreadStatus::Active { .. }) | (Self::Idle, ThreadStatus::Idle)
        )
    }
}

#[derive(Clone, Copy)]
pub struct SavedSessionScope<'a> {
    pub archived: bool,
    pub current_account_only: bool,
    pub activity: Option<SavedSessionActivity>,
    pub cwds: &'a [String],
    pub model_providers: &'a [String],
    pub git_branch: Option<&'a str>,
    pub range: SessionUpdateRange,
    pub created: HistoryTimeRange,
    pub sort: SavedSessionSort,
    pub sort_direction: SortDirection,
    pub sources: &'a [SavedSessionSource],
}

/// List matching sessions in last-update order up to the requested limit.
pub async fn run_saved_session_query(
    archived: bool,
    query: SavedSessionQuery,
    cwd: Option<String>,
    range: SessionUpdateRange,
    sort_direction: SortDirection,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
) -> Result<Vec<SavedSessionRow>> {
    SavedSessionScope {
        archived,
        current_account_only: false,
        activity: None,
        cwds: cwd.as_slice(),
        model_providers: &[],
        git_branch: None,
        range,
        created: HistoryTimeRange::default(),
        sort: SavedSessionSort::Updated,
        sort_direction,
        sources: &[],
    }
    .collect(query, limit, options)
    .await
}

/// Visit each matching session in order. Breaking stops pagination. If a later
/// request fails, the caller keeps the rows it has already received.
#[allow(clippy::too_many_arguments)]
pub async fn visit_saved_sessions(
    archived: bool,
    query: SavedSessionQuery,
    cwd: Option<String>,
    range: SessionUpdateRange,
    sort_direction: SortDirection,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
    visit: impl FnMut(SavedSessionRow) -> io::Result<ControlFlow<()>>,
) -> Result<()> {
    SavedSessionScope {
        archived,
        current_account_only: false,
        activity: None,
        cwds: cwd.as_slice(),
        model_providers: &[],
        git_branch: None,
        range,
        created: HistoryTimeRange::default(),
        sort: SavedSessionSort::Updated,
        sort_direction,
        sources: &[],
    }
    .visit(query, limit, options, visit)
    .await
}

impl SavedSessionScope<'_> {
    fn cwd_filter(&self) -> Option<ThreadListCwdFilter> {
        match self.cwds {
            [] => None,
            [cwd] => Some(ThreadListCwdFilter::One(cwd.clone())),
            cwds => Some(ThreadListCwdFilter::Many(cwds.to_vec())),
        }
    }

    fn matches_times(&self, thread: &Thread) -> bool {
        self.range.contains(thread.updated_at) && self.created.contains(thread.created_at)
    }

    /// Visit each distinct saved session ID in listing order.
    pub async fn visit_ids(
        self,
        query: SavedSessionQuery,
        limit: Option<usize>,
        options: SessionArchiveCommandOptions,
        visit: impl FnMut(Uuid) -> io::Result<ControlFlow<()>>,
    ) -> Result<()> {
        let mut output = SessionIds {
            visit,
            emitted: Vec::new(),
            position: 0,
        };
        read_saved_sessions(self, query, limit, options, &mut output, false).await?;
        output.finish()
    }

    /// Visit distinct saved IDs. Reset buffered output before replaying an older daemon's filters.
    pub async fn visit_buffered_ids(
        self,
        query: SavedSessionQuery,
        limit: Option<usize>,
        options: SessionArchiveCommandOptions,
        visit: impl FnMut(Uuid) -> io::Result<ControlFlow<()>>,
        restart: impl FnMut(),
    ) -> Result<()> {
        let mut output = BufferedIds { visit, restart };
        read_saved_sessions(self, query, limit, options, &mut output, false).await
    }

    /// Collect saved session UUIDs, restarting the buffer if the daemon needs older filters.
    pub async fn collect_ids(
        self,
        query: SavedSessionQuery,
        limit: Option<usize>,
        options: SessionArchiveCommandOptions,
    ) -> Result<Vec<Uuid>> {
        let ids = std::cell::RefCell::new(Vec::new());
        self.visit_buffered_ids(
            query,
            limit,
            options,
            |id| {
                ids.borrow_mut().push(id);
                Ok(ControlFlow::Continue(()))
            },
            || ids.borrow_mut().clear(),
        )
        .await?;
        Ok(ids.into_inner())
    }

    pub async fn count(
        self,
        query: SavedSessionQuery,
        limit: Option<usize>,
        options: SessionArchiveCommandOptions,
    ) -> Result<usize> {
        let mut count = 0;
        read_saved_sessions(self, query, limit, options, &mut count, false).await?;
        Ok(count)
    }

    pub async fn collect(
        self,
        query: SavedSessionQuery,
        limit: Option<usize>,
        options: SessionArchiveCommandOptions,
    ) -> Result<Vec<SavedSessionRow>> {
        let mut rows = Vec::new();
        read_saved_sessions(self, query, limit, options, &mut rows, false).await?;
        Ok(rows)
    }

    /// Collect table rows without transferring previews hidden by explicit names.
    pub async fn collect_table(
        self,
        query: SavedSessionQuery,
        limit: Option<usize>,
        options: SessionArchiveCommandOptions,
    ) -> Result<Vec<SavedSessionRow>> {
        let mut rows = Vec::new();
        read_saved_sessions(self, query, limit, options, &mut rows, true).await?;
        Ok(rows)
    }

    pub async fn visit(
        self,
        query: SavedSessionQuery,
        limit: Option<usize>,
        options: SessionArchiveCommandOptions,
        mut visit: impl FnMut(SavedSessionRow) -> io::Result<ControlFlow<()>>,
    ) -> Result<()> {
        read_saved_sessions(self, query, limit, options, &mut visit, false).await
    }

    /// Visit table rows, retaining the full preview only when it provides the displayed title.
    pub async fn visit_table(
        self,
        query: SavedSessionQuery,
        limit: Option<usize>,
        options: SessionArchiveCommandOptions,
        visit: impl FnMut(SavedSessionRow) -> io::Result<ControlFlow<()>>,
        restart: impl FnMut(),
    ) -> Result<()> {
        let mut output = RestartableVisitor { visit, restart };
        read_saved_sessions(self, query, limit, options, &mut output, true).await
    }

    /// Report a source fallback after output so the visitor can verify its displayed prefix.
    pub async fn visit_with_retry(
        self,
        query: SavedSessionQuery,
        limit: Option<usize>,
        options: SessionArchiveCommandOptions,
        visit: impl FnMut(SavedSessionRow) -> io::Result<ControlFlow<()>>,
        restart: impl FnMut(),
    ) -> Result<()> {
        let mut output = RestartableVisitor { visit, restart };
        read_saved_sessions(self, query, limit, options, &mut output, false).await
    }
}

trait SessionOutput {
    fn write_row(&mut self, row: SavedSessionRow) -> io::Result<ControlFlow<()>>;

    fn count_writer(&mut self) -> Option<&mut usize> {
        None
    }

    fn compact_id_writer(&mut self) -> Option<&mut dyn SessionIdOutput> {
        None
    }

    fn restart_for_retry(&mut self) -> bool {
        false
    }
}

trait SessionIdOutput {
    fn write_id(&mut self, id: Uuid) -> io::Result<ControlFlow<()>>;
}

const CHANGED_IDS: &str =
    "The saved session IDs changed during pagination. List the sessions again.";

struct SessionIds<F> {
    visit: F,
    emitted: Vec<Uuid>,
    position: usize,
}

impl<F> SessionIds<F> {
    fn finish(&self) -> Result<()> {
        ensure!(self.position == self.emitted.len(), "{CHANGED_IDS}");
        Ok(())
    }
}

impl<F: FnMut(Uuid) -> io::Result<ControlFlow<()>>> SessionIdOutput for SessionIds<F> {
    fn write_id(&mut self, id: Uuid) -> io::Result<ControlFlow<()>> {
        if let Some(previous) = self.emitted.get(self.position) {
            if *previous != id {
                return Err(io::Error::other(CHANGED_IDS));
            }
            self.position += 1;
            return Ok(ControlFlow::Continue(()));
        }
        let flow = (self.visit)(id)?;
        self.emitted.push(id);
        self.position += 1;
        Ok(flow)
    }
}

impl<F: FnMut(Uuid) -> io::Result<ControlFlow<()>>> SessionOutput for SessionIds<F> {
    fn write_row(&mut self, row: SavedSessionRow) -> io::Result<ControlFlow<()>> {
        let id = Uuid::parse_str(&row.id).map_err(io::Error::other)?;
        self.write_id(id)
    }

    fn compact_id_writer(&mut self) -> Option<&mut dyn SessionIdOutput> {
        Some(self)
    }

    fn restart_for_retry(&mut self) -> bool {
        self.position = 0;
        true
    }
}

impl SessionIdOutput for usize {
    fn write_id(&mut self, _: Uuid) -> io::Result<ControlFlow<()>> {
        *self += 1;
        Ok(ControlFlow::Continue(()))
    }
}

struct BufferedIds<F, R> {
    visit: F,
    restart: R,
}

impl<F: FnMut(Uuid) -> io::Result<ControlFlow<()>>, R> SessionIdOutput for BufferedIds<F, R> {
    fn write_id(&mut self, id: Uuid) -> io::Result<ControlFlow<()>> {
        (self.visit)(id)
    }
}

impl<F: FnMut(Uuid) -> io::Result<ControlFlow<()>>, R: FnMut()> SessionOutput
    for BufferedIds<F, R>
{
    fn write_row(&mut self, row: SavedSessionRow) -> io::Result<ControlFlow<()>> {
        self.write_id(Uuid::parse_str(&row.id).map_err(io::Error::other)?)
    }
    fn compact_id_writer(&mut self) -> Option<&mut dyn SessionIdOutput> {
        Some(self)
    }
    fn restart_for_retry(&mut self) -> bool {
        (self.restart)();
        true
    }
}

struct RestartableVisitor<F, R> {
    visit: F,
    restart: R,
}

impl<F, R> SessionOutput for RestartableVisitor<F, R>
where
    F: FnMut(SavedSessionRow) -> io::Result<ControlFlow<()>>,
    R: FnMut(),
{
    fn write_row(&mut self, row: SavedSessionRow) -> io::Result<ControlFlow<()>> {
        (self.visit)(row)
    }

    fn restart_for_retry(&mut self) -> bool {
        (self.restart)();
        true
    }
}

impl SessionOutput for Vec<SavedSessionRow> {
    fn write_row(&mut self, row: SavedSessionRow) -> io::Result<ControlFlow<()>> {
        self.push(row);
        Ok(ControlFlow::Continue(()))
    }

    fn restart_for_retry(&mut self) -> bool {
        self.clear();
        true
    }
}

impl SessionOutput for usize {
    fn count_writer(&mut self) -> Option<&mut usize> {
        Some(self)
    }

    fn compact_id_writer(&mut self) -> Option<&mut dyn SessionIdOutput> {
        Some(self)
    }

    fn write_row(&mut self, _: SavedSessionRow) -> io::Result<ControlFlow<()>> {
        *self += 1;
        Ok(ControlFlow::Continue(()))
    }

    fn restart_for_retry(&mut self) -> bool {
        *self = 0;
        true
    }
}

impl<F: FnMut(SavedSessionRow) -> io::Result<ControlFlow<()>>> SessionOutput for F {
    fn write_row(&mut self, row: SavedSessionRow) -> io::Result<ControlFlow<()>> {
        self(row)
    }
}

async fn read_saved_sessions(
    scope: SavedSessionScope<'_>,
    query: SavedSessionQuery,
    limit: Option<usize>,
    options: SessionArchiveCommandOptions,
    output: &mut impl SessionOutput,
    table: bool,
) -> Result<()> {
    if let SavedSessionQuery::Content(search) | SavedSessionQuery::ContentByRole(search, _) = &query
    {
        ensure!(
            !search.trim().is_empty(),
            "Provide text to search in saved conversations."
        );
    }
    for (kind, range) in [("update", scope.range), ("creation", scope.created)] {
        if let (Some(since), Some(before)) = (range.since, range.before) {
            ensure!(
                since <= before,
                "The start of the {kind} range is after its end."
            );
        }
    }
    if scope.range.is_empty() || scope.created.is_empty() || limit == Some(0) {
        return Ok(());
    }
    let mut cwds = Vec::with_capacity(scope.cwds.len());
    for path in scope.cwds {
        let cwd = if options.explicit_remote_endpoint.is_none() {
            AbsolutePathBuf::relative_to_current_dir(path)
                .wrap_err_with(|| format!("Could not resolve session directory '{path}'."))?
                .into_path_buf()
                .into_os_string()
                .into_string()
                .map_err(|_| eyre!("Session directory cannot be represented as UTF-8."))?
        } else {
            path.clone()
        };
        if !cwds.contains(&cwd) {
            cwds.push(cwd);
        }
    }
    let home = find_codex_home().wrap_err("failed to find Codex home")?;
    let mut server =
        start_app_server_for_session_command(options, home.to_path_buf(), SessionCommand::List)
            .await?;
    let scope = SavedSessionScope {
        cwds: &cwds,
        ..scope
    };
    read_session_pages(&mut server, &scope, &query, limit, output, table).await
}

pub(super) const SAVED_SOURCE_KINDS: [ThreadSourceKind; 3] = [
    ThreadSourceKind::Interactive,
    ThreadSourceKind::Exec,
    ThreadSourceKind::AppServer,
];

// Up to 100 loaded IDs fit one native catalog filter. Older or larger sets use ordinary pages.
async fn loaded_catalog_ids(server: &mut AppServerSession) -> Result<Option<Vec<String>>> {
    if !same_history_build(server) {
        return Ok(None);
    }
    let loaded = server
        .thread_loaded_list(codex_app_server_protocol::ThreadLoadedListParams {
            cursor: None,
            limit: Some(100),
        })
        .await?;
    Ok((loaded.next_cursor.is_none() && loaded.data.len() <= 100).then_some(loaded.data))
}

async fn read_session_pages(
    server: &mut AppServerSession,
    scope: &SavedSessionScope<'_>,
    query: &SavedSessionQuery,
    limit: Option<usize>,
    output: &mut impl SessionOutput,
    table: bool,
) -> Result<()> {
    if scope.current_account_only {
        server.require_history_account_filter()?;
    }
    let maximum = limit.unwrap_or(usize::MAX);
    let mut seen = HashSet::new();
    let kinds = if scope.sources.is_empty() {
        SAVED_SOURCE_KINDS.to_vec()
    } else {
        scope.sources.iter().map(|source| source.kind()).collect()
    };
    if scope.activity.is_none()
        && let Some(count) = output.count_writer()
        && let Some(total) = native_saved_count(server, scope, query, &kinds, limit).await?
    {
        *count = total;
        return Ok(());
    }
    if scope.activity.is_none()
        && let Some(ids) = output.compact_id_writer()
    {
        if visit_id_pages(server, scope, query, &kinds, maximum, ids).await? {
            return Ok(());
        }
        // A previous daemon may need to apply missing filters or merge sources locally.
        output.restart_for_retry();
    }
    let interactive = kinds.contains(&ThreadSourceKind::Interactive);
    let mut source = SourcePages::new(kinds, scope, table, /*try_title_matches*/ true);
    if scope.activity.is_some() {
        source.loaded_ids = loaded_catalog_ids(server).await?;
        if source.loaded_ids.as_ref().is_some_and(Vec::is_empty) {
            return Ok(());
        }
    }
    let result = visit_sources(
        server,
        scope,
        query,
        std::slice::from_mut(&mut source),
        maximum,
        &mut seen,
        output,
    )
    .await;
    if let Err(error) = &result
        && interactive
        && rejects_interactive_source(error)
        && (seen.is_empty() || output.restart_for_retry())
    {
        // An empty source list requests the legacy server's interactive group.
        let mut sources = vec![SourcePages::new(
            Vec::new(),
            scope,
            source.table,
            source.try_title_matches,
        )];
        source
            .kinds
            .retain(|kind| matches!(kind, ThreadSourceKind::Exec | ThreadSourceKind::AppServer));
        if !source.kinds.is_empty() {
            sources.push(SourcePages::new(
                source.kinds,
                scope,
                source.table,
                source.try_title_matches,
            ));
        }
        seen.clear();
        return visit_sources(
            server,
            scope,
            query,
            &mut sources,
            maximum,
            &mut seen,
            output,
        )
        .await;
    }
    result
}

pub(super) fn compact_method_unavailable(error: &TypedRequestError) -> bool {
    let TypedRequestError::Server { method, source } = error else {
        return false;
    };
    if source.code == -32601 {
        return true;
    }
    let reason = source
        .message
        .split(", expected")
        .next()
        .unwrap_or_default();
    static REJECTED_METHOD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"\bunknown (?:method|variant)[:\s]+[`'"]?([\w./-]+)[`'"]?(?:[\s,]|$)"#)
            .expect("invalid rejected method pattern")
    });
    matches!(source.code, -32600 | -32602)
        && REJECTED_METHOD
            .captures(reason)
            .is_some_and(|captures| &captures[1] == method)
}

fn rejects_session_filter(
    error: &color_eyre::Report,
    scope: &SavedSessionScope<'_>,
    kinds: &[ThreadSourceKind],
    role: Option<ThreadSearchRole>,
) -> bool {
    (role.is_some() && rejects_field(error, "role"))
        || (kinds.contains(&ThreadSourceKind::Interactive) && rejects_interactive_source(error))
        || rejects_range(error, scope.range.since, scope.range.before)
        || (scope.created.since.is_some() && rejects_field(error, "createdSince"))
        || (scope.created.before.is_some() && rejects_field(error, "createdBefore"))
        || (scope.git_branch.is_some() && rejects_field(error, "gitBranch"))
        || (!scope.model_providers.is_empty() && rejects_field(error, "modelProviders"))
        || (!scope.cwds.is_empty() && rejects_field(error, "cwd"))
        || (scope.cwds.len() > 1 && rejects_cwd_array(error))
}

async fn native_saved_count(
    server: &mut AppServerSession,
    scope: &SavedSessionScope<'_>,
    query: &SavedSessionQuery,
    kinds: &[ThreadSourceKind],
    limit: Option<usize>,
) -> Result<Option<usize>> {
    // Counts accept a total cap. Larger client caps apply to the complete scalar response.
    let wire_limit = limit.and_then(|limit| u32::try_from(limit).ok());
    let request_id = server.next_request_id();
    let request = match query {
        SavedSessionQuery::TitlesIgnoringCase(matcher) => {
            let Some(term) = matcher.insensitive_substring() else {
                return Ok(None);
            };
            ClientRequest::ThreadListTitleMatchCount {
                request_id,
                params: list_params(scope, kinds, Some(term.to_owned()), None, wire_limit),
            }
        }
        SavedSessionQuery::Titles(title) => ClientRequest::ThreadListSavedCount {
            request_id,
            params: list_params(scope, kinds, title.clone(), None, wire_limit),
        },
        SavedSessionQuery::Content(term) | SavedSessionQuery::ContentByRole(term, _) => {
            ClientRequest::ThreadSearchSavedCount {
                request_id,
                params: search_params(scope, kinds, term, query.role(), None, wire_limit),
            }
        }
    };
    let response = match server
        .request_handle()
        .request_typed::<ThreadSavedCountResponse>(request)
        .await
    {
        Ok(response) => response,
        Err(error) if compact_method_unavailable(&error) => return Ok(None),
        Err(error) => {
            let error = color_eyre::Report::new(error);
            if rejects_session_filter(&error, scope, kinds, query.role()) {
                return Ok(None);
            }
            return Err(error).wrap_err("Could not count saved sessions.");
        }
    };
    if query.role().is_some() && !response.role_filter_applied {
        return Ok(None);
    }
    ensure!(
        wire_limit.is_none_or(|cap| response.count <= u64::from(cap)),
        "The server counted more saved sessions than requested."
    );
    let total = limit.map_or(response.count, |cap| response.count.min(cap as u64));
    Ok(Some(usize::try_from(total).wrap_err(
        "Saved session count exceeds the supported range.",
    )?))
}

/// Returns false when full rows are needed to apply the request on this peer.
async fn visit_id_pages(
    server: &mut AppServerSession,
    scope: &SavedSessionScope<'_>,
    query: &SavedSessionQuery,
    kinds: &[ThreadSourceKind],
    maximum: usize,
    output: &mut dyn SessionIdOutput,
) -> Result<bool> {
    let mut ids = HashSet::new();
    let mut cursors = HashSet::new();
    let mut cursor = None;
    let max_page = if matches!(query, SavedSessionQuery::Titles(_)) && same_history_build(server) {
        ThreadSavedIdsResponse::MAX_LIST_LIMIT
    } else {
        100
    };
    // Keep the first rows available promptly to streaming callers.
    let mut limit = maximum.min(100) as u32;
    while ids.len() < maximum {
        let request_id = server.next_request_id();
        let request = match query {
            SavedSessionQuery::TitlesIgnoringCase(matcher) => {
                let Some(term) = matcher.insensitive_substring() else {
                    return Ok(false);
                };
                ClientRequest::ThreadListTitleMatchIds {
                    request_id,
                    params: list_params(scope, kinds, Some(term.to_owned()), cursor, Some(limit)),
                }
            }
            SavedSessionQuery::Titles(title) => ClientRequest::ThreadListSavedIds {
                request_id,
                params: list_params(scope, kinds, title.clone(), cursor, Some(limit)),
            },
            SavedSessionQuery::Content(term) | SavedSessionQuery::ContentByRole(term, _) => {
                ClientRequest::ThreadSearchSavedIds {
                    request_id,
                    params: search_params(scope, kinds, term, query.role(), cursor, Some(limit)),
                }
            }
        };
        let page = match server
            .request_handle()
            .request_typed::<ThreadSavedIdsResponse>(request)
            .await
        {
            Ok(page) => page,
            Err(error) if compact_method_unavailable(&error) => return Ok(false),
            Err(error) => {
                let error = color_eyre::Report::new(error);
                if rejects_session_filter(&error, scope, kinds, query.role()) {
                    return Ok(false);
                }
                return Err(error).wrap_err("Could not read saved session IDs.");
            }
        };
        if (!scope.model_providers.is_empty() && !page.model_provider_filter_applied)
            || (query.role().is_some() && !page.role_filter_applied)
        {
            return Ok(false);
        }
        ensure!(
            page.ids.len() <= limit as usize,
            "The server returned more saved session IDs than requested."
        );
        if let Some(next) = &page.next_cursor {
            ensure!(
                !next.is_empty() && cursors.insert(next.clone()),
                "The server returned a repeated or empty session cursor."
            );
        }
        let page_ids = page
            .ids
            .iter()
            .map(|id| Uuid::parse_str(id))
            .collect::<Result<Vec<_>, _>>()
            .wrap_err("The server returned an invalid saved session ID.")?;
        let before = ids.len();
        for id in page_ids {
            if ids.insert(id) && (output.write_id(id)?.is_break() || ids.len() == maximum) {
                return Ok(true);
            }
        }
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
        // Excluded child sessions can fill an entire catalog page.
        limit = if ids.len() == before {
            (limit * 2).min(max_page)
        } else {
            (maximum - ids.len()).min(max_page as usize) as u32
        };
    }
    Ok(true)
}

pub(super) fn rejects_interactive_source(error: &color_eyre::Report) -> bool {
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

fn list_params(
    scope: &SavedSessionScope<'_>,
    kinds: &[ThreadSourceKind],
    search_term: Option<String>,
    cursor: Option<String>,
    limit: Option<u32>,
) -> ThreadListParams {
    ThreadListParams {
        include_attached_threads: false,
        current_account_only: scope.current_account_only,
        included_thread_ids: None,
        excluded_thread_ids: None,
        attached_to_thread_id: None,
        originators: None,
        cursor,
        limit,
        created_since: scope.created.since,
        created_before: scope.created.before,
        updated_since: scope.range.since,
        updated_before: scope.range.before,
        git_branch: scope.git_branch.map(str::to_owned),
        sort_key: Some(match scope.sort {
            SavedSessionSort::Updated => ThreadSortKey::UpdatedAt,
            SavedSessionSort::Created => ThreadSortKey::CreatedAt,
        }),
        sort_direction: Some(scope.sort_direction),
        model_providers: Some(scope.model_providers.to_vec()),
        source_kinds: Some(kinds.to_vec()),
        archived: Some(scope.archived),
        section_id: None,
        project_id: None,
        parent_thread_id: None,
        ancestor_thread_id: None,
        cwd: scope.cwd_filter(),
        use_state_db_only: true,
        search_term,
    }
}

fn search_params(
    scope: &SavedSessionScope<'_>,
    kinds: &[ThreadSourceKind],
    term: &str,
    role: Option<ThreadSearchRole>,
    cursor: Option<String>,
    limit: Option<u32>,
) -> ThreadSearchParams {
    ThreadSearchParams {
        included_thread_ids: None,
        include_attached_threads: false,
        current_account_only: scope.current_account_only,
        cursor,
        limit,
        created_since: scope.created.since,
        created_before: scope.created.before,
        updated_since: scope.range.since,
        updated_before: scope.range.before,
        git_branch: scope.git_branch.map(str::to_owned),
        model_providers: (!scope.model_providers.is_empty())
            .then(|| scope.model_providers.to_vec()),
        sort_key: Some(match scope.sort {
            SavedSessionSort::Updated => ThreadSearchSortKey::UpdatedAt,
            SavedSessionSort::Created => ThreadSearchSortKey::CreatedAt,
        }),
        sort_direction: Some(scope.sort_direction),
        source_kinds: Some(kinds.to_vec()),
        archived: Some(scope.archived),
        cwd: scope.cwd_filter(),
        role,
        search_term: term.to_owned(),
    }
}

fn rejects_range(error: &color_eyre::Report, since: Option<i64>, before: Option<i64>) -> bool {
    (since.is_some() && rejects_field(error, "updatedSince"))
        || (before.is_some() && rejects_field(error, "updatedBefore"))
}

fn drop_rejected_creation_bound(
    error: &color_eyre::Report,
    since: &mut Option<i64>,
    before: &mut Option<i64>,
) -> bool {
    for (bound, field) in [(since, "createdSince"), (before, "createdBefore")] {
        if bound.is_some() && rejects_field(error, field) {
            *bound = None;
            return true;
        }
    }
    false
}

const SEARCH_ROLE_UNSUPPORTED: &str = "This server cannot confirm the message author filter. Update the server to use sessions --role.";
const ALL_PROVIDERS_UNSUPPORTED: &str = "The selected server cannot list sessions across all model providers (thread/list modelProviders).";

struct SourcePages {
    loaded_ids: Option<Vec<String>>,
    table: bool,
    try_title_matches: bool,
    kinds: Vec<ThreadSourceKind>,
    cursor: Option<String>,
    rows: VecDeque<(Thread, Option<String>)>,
    creation_times_ms: HashMap<String, i64>,
    seen_cursors: HashSet<String>,
    exhausted: bool,
    request_range: SessionUpdateRange,
    request_created: HistoryTimeRange,
    scan_full_pages: bool,
    wide_title_pages: bool,
    skipped_since_match: usize,
    unscoped: bool,
    branch_rejected: bool,
    all_providers: bool,
    missing_cwd_confirmation: bool,
    directory_members: Option<HashSet<String>>,
}

impl SourcePages {
    fn new(
        kinds: Vec<ThreadSourceKind>,
        scope: &SavedSessionScope<'_>,
        table: bool,
        try_title_matches: bool,
    ) -> Self {
        Self {
            loaded_ids: None,
            table,
            try_title_matches,
            kinds,
            cursor: None,
            rows: VecDeque::new(),
            creation_times_ms: HashMap::new(),
            seen_cursors: HashSet::new(),
            exhausted: false,
            request_range: scope.range,
            request_created: scope.created,
            scan_full_pages: scope.activity.is_some(),
            wide_title_pages: false,
            skipped_since_match: 0,
            unscoped: false,
            branch_rejected: false,
            all_providers: false,
            missing_cwd_confirmation: false,
            directory_members: None,
        }
    }

    fn retry_without_filter(
        &mut self,
        error: &color_eyre::Report,
        scope: &SavedSessionScope<'_>,
    ) -> bool {
        if scope.cwds.len() > 1 && rejects_cwd_array(error) {
            self.unscoped = true;
        } else if scope.git_branch.is_some() && rejects_field(error, "gitBranch") {
            self.branch_rejected = true;
        } else if !scope.model_providers.is_empty() && rejects_field(error, "modelProviders") {
            self.all_providers = true;
        } else if rejects_range(error, self.request_range.since, self.request_range.before) {
            self.request_range = SessionUpdateRange::default();
        } else if !drop_rejected_creation_bound(
            error,
            &mut self.request_created.since,
            &mut self.request_created.before,
        ) {
            return false;
        }
        self.scan_full_pages = true;
        true
    }

    async fn fill(
        &mut self,
        server: &mut AppServerSession,
        scope: &SavedSessionScope<'_>,
        query: &SavedSessionQuery,
        remaining: usize,
    ) -> Result<()> {
        while self.rows.is_empty() && !self.exhausted {
            // Scanning an unscoped older server one row at a time would waste a round trip per miss.
            let limit = if self.scan_full_pages
                || self.wide_title_pages
                || (self.missing_cwd_confirmation && self.cursor.is_some())
            {
                100
            } else {
                remaining.saturating_add(self.skipped_since_match).min(100) as u32
            };
            let request_scope = SavedSessionScope {
                range: self.request_range,
                created: self.request_created,
                git_branch: scope.git_branch.filter(|_| !self.branch_rejected),
                cwds: if self.unscoped { &[] } else { scope.cwds },
                model_providers: if self.all_providers {
                    &[]
                } else {
                    scope.model_providers
                },
                ..*scope
            };
            let (next, provider_filter_applied) = match query {
                SavedSessionQuery::Titles(_) | SavedSessionQuery::TitlesIgnoringCase(_) => {
                    let search = match query {
                        SavedSessionQuery::Titles(term) => term.clone(),
                        _ => None,
                    };
                    let mut params = list_params(
                        &request_scope,
                        &self.kinds,
                        search,
                        self.cursor.clone(),
                        Some(limit),
                    );
                    params.included_thread_ids.clone_from(&self.loaded_ids);
                    let result = if let SavedSessionQuery::TitlesIgnoringCase(matcher) = query {
                        self.title_matches_page(server, params, matcher).await
                    } else {
                        table_list_page(server, params, &mut self.table).await
                    };
                    let page = match result {
                        Err(error) if self.retry_without_filter(&error, &request_scope) => continue,
                        Err(error) if rejects_field(&error, "modelProviders") => {
                            return Err(error).wrap_err(ALL_PROVIDERS_UNSUPPORTED);
                        }
                        result => result?,
                    };
                    self.missing_cwd_confirmation = self.unscoped;
                    self.creation_times_ms = page.creation_times_ms.unwrap_or_default();
                    self.rows
                        .extend(page.data.into_iter().map(|thread| (thread, None)));
                    (page.next_cursor, page.model_provider_filter_applied)
                }
                SavedSessionQuery::Content(term) | SavedSessionQuery::ContentByRole(term, _) => {
                    let mut params = search_params(
                        &request_scope,
                        &self.kinds,
                        term,
                        query.role(),
                        self.cursor.clone(),
                        Some(limit),
                    );
                    params.included_thread_ids.clone_from(&self.loaded_ids);
                    let page = match search_page(server, params, &mut self.table).await {
                        Err(error) if query.role().is_some() && rejects_field(&error, "role") => {
                            return Err(error).wrap_err(SEARCH_ROLE_UNSUPPORTED);
                        }
                        Err(error) if self.retry_without_filter(&error, &request_scope) => continue,
                        Err(error)
                            if !scope.cwds.is_empty()
                                && !self.unscoped
                                && rejects_field(&error, "cwd") =>
                        {
                            self.unscoped = true;
                            continue;
                        }
                        result => result?,
                    };
                    ensure!(
                        query.role().is_none() || page.role_filter_applied,
                        "{SEARCH_ROLE_UNSUPPORTED}"
                    );
                    self.missing_cwd_confirmation =
                        !scope.cwds.is_empty() && (!page.cwd_filter_applied || self.unscoped);
                    self.rows.extend(
                        page.data
                            .into_iter()
                            .map(|hit| (hit.thread, Some(hit.snippet))),
                    );
                    (page.next_cursor, page.model_provider_filter_applied)
                }
            };
            if !request_scope.model_providers.is_empty() && !provider_filter_applied {
                // Older list filters can drop rows whose empty provider is reported as the default.
                self.all_providers = true;
                self.scan_full_pages = true;
                self.rows.clear();
                continue;
            }
            if let Some(cursor) = &next {
                ensure!(
                    !cursor.is_empty() && self.seen_cursors.insert(cursor.clone()),
                    "The server returned a repeated or empty session cursor."
                );
            }
            if let Some(filter) = scope.activity {
                self.rows
                    .retain(|(thread, _)| filter.matches(&thread.status));
            }
            if !scope.range.is_unbounded() || !scope.created.is_unbounded() {
                // Older catalogs mix second and millisecond storage. A later page can return to the range.
                let count = self.rows.len();
                self.rows.retain(|(thread, _)| scope.matches_times(thread));
                self.scan_full_pages |= self.rows.len() < count;
            }
            if let Some(branch) = scope.git_branch {
                let count = self.rows.len();
                self.rows.retain(|(thread, _)| {
                    thread
                        .git_info
                        .as_ref()
                        .and_then(|git| git.branch.as_deref())
                        == Some(branch)
                });
                self.scan_full_pages |= self.rows.len() < count;
            }
            if !scope.model_providers.is_empty() {
                let count = self.rows.len();
                self.rows
                    .retain(|(thread, _)| scope.model_providers.contains(&thread.model_provider));
                self.scan_full_pages |= self.rows.len() < count;
            }
            if !scope.sources.is_empty() {
                let count = self.rows.len();
                self.rows.retain(|(thread, _)| {
                    scope
                        .sources
                        .iter()
                        .any(|source| source.matches(&thread.source))
                });
                self.scan_full_pages |= self.rows.len() < count;
            }
            if self.missing_cwd_confirmation && !self.rows.is_empty() {
                let ids = self
                    .rows
                    .iter()
                    .map(|(thread, _)| thread.id.clone())
                    .collect();
                let members = self.verify_directory_members(server, scope, ids).await?;
                self.rows.retain(|(thread, _)| members.contains(&thread.id));
            }
            if matches!(query, SavedSessionQuery::TitlesIgnoringCase(_)) {
                let found = self.rows.len();
                let still_needed = remaining.saturating_sub(found);
                // Keep scanning wide after a sparse page until a full page matches.
                self.wide_title_pages =
                    found < limit as usize && (self.wide_title_pages || found < still_needed);
            }
            self.exhausted = next.is_none();
            self.cursor = next;
        }
        Ok(())
    }
    async fn title_matches_page(
        &mut self,
        server: &mut AppServerSession,
        mut params: ThreadListParams,
        matcher: &LiteralMatcher,
    ) -> Result<ThreadListResponse> {
        if self.try_title_matches
            && let Some(term) = matcher.insensitive_substring()
        {
            params.search_term = Some(term.to_owned());
            if self.table {
                let request = ClientRequest::ThreadListTitleMatchTable {
                    request_id: server.next_request_id(),
                    params: params.clone(),
                };
                match server.request_handle().request_typed(request).await {
                    Err(err) if compact_method_unavailable(&err) => self.table = false,
                    result => return result.wrap_err("Could not search saved session titles."),
                }
            }
            let request = ClientRequest::ThreadListTitleMatches {
                request_id: server.next_request_id(),
                params: params.clone(),
            };
            match server.request_handle().request_typed(request).await {
                Err(err) if compact_method_unavailable(&err) => self.try_title_matches = false,
                result => return result.wrap_err("Could not search saved session titles."),
            }
            params.search_term = None;
        }
        params.limit = Some(100);
        let mut page = server.thread_list_exact(params).await?;
        page.data.retain(|thread| {
            matcher.matches_session_title(thread.name.as_deref(), &thread.preview)
        });
        Ok(page)
    }

    fn order_key<'a>(
        &self,
        thread: &'a Thread,
        sort: SavedSessionSort,
    ) -> (i64, Option<(i64, &'a str)>) {
        match sort {
            SavedSessionSort::Updated => (thread.updated_at, None),
            SavedSessionSort::Created => {
                // Creation-ordered list pages can expose the store's exact millisecond and ID order.
                let exact = self
                    .creation_times_ms
                    .get(&thread.id)
                    .filter(|ms| ms.div_euclid(1000) == thread.created_at)
                    .map(|ms| (*ms, thread.id.as_str()));
                (thread.created_at, exact)
            }
        }
    }

    /// An older server may accept cwd in search JSON and silently ignore it. Its list
    /// operation resolves both symlinks and relative paths on the owning machine.
    async fn verify_directory_members(
        &mut self,
        server: &mut AppServerSession,
        scope: &SavedSessionScope<'_>,
        ids: HashSet<String>,
    ) -> Result<HashSet<String>> {
        if let Some(members) = &self.directory_members {
            return Ok(ids.into_iter().filter(|id| members.contains(id)).collect());
        }
        let mut found = HashSet::new();
        let mut full_inventory = true;
        for cwd in scope.cwds {
            let params = list_params(
                &SavedSessionScope {
                    cwds: std::slice::from_ref(cwd),
                    git_branch: None,
                    model_providers: &[],
                    ..*scope
                },
                &self.kinds,
                None,
                None,
                Some(100),
            );
            let (members, complete) = directory_members(server, scope, params, &ids).await?;
            found.extend(members);
            full_inventory &= complete;
        }
        let matched = ids.into_iter().filter(|id| found.contains(id)).collect();
        if full_inventory {
            self.directory_members = Some(found);
        }
        Ok(matched)
    }
}

// Scalar list requests resolve remote paths and work on daemons that reject cwd arrays.
async fn directory_members(
    server: &mut AppServerSession,
    scope: &SavedSessionScope<'_>,
    mut params: ThreadListParams,
    ids: &HashSet<String>,
) -> Result<(HashSet<String>, bool)> {
    let mut inventory = ids.len() > 100;
    if !inventory {
        params.included_thread_ids = Some(ids.iter().cloned().collect());
    }
    let mut found = HashSet::new();
    let mut cursors = HashSet::new();
    loop {
        let page = match server.thread_list_exact(params.clone()).await {
            Err(error) if rejects_field(&error, "modelProviders") => {
                return Err(error).wrap_err(ALL_PROVIDERS_UNSUPPORTED);
            }
            Err(error) if rejects_range(&error, params.updated_since, params.updated_before) => {
                params.updated_since = None;
                params.updated_before = None;
                continue;
            }
            Err(error)
                if drop_rejected_creation_bound(
                    &error,
                    &mut params.created_since,
                    &mut params.created_before,
                ) =>
            {
                continue;
            }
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
        if let Some(cursor) = &page.next_cursor {
            ensure!(
                !cursor.is_empty() && cursors.insert(cursor.clone()),
                "The server returned a repeated or empty directory membership cursor."
            );
        }
        for thread in page.data {
            // Older daemons can ignore includedThreadIds and return the whole directory.
            inventory |= !ids.contains(&thread.id);
            if scope.matches_times(&thread) {
                found.insert(thread.id);
            }
        }
        if page.next_cursor.is_none() {
            break;
        }
        params.cursor = page.next_cursor;
    }
    Ok((found, inventory))
}

pub(crate) async fn table_list_page(
    server: &mut AppServerSession,
    params: ThreadListParams,
    table: &mut bool,
) -> Result<ThreadListResponse> {
    if *table {
        let request = ClientRequest::ThreadListTable {
            request_id: server.next_request_id(),
            params: params.clone(),
        };
        match server.request_handle().request_typed(request).await {
            Err(error) if compact_method_unavailable(&error) => *table = false,
            result => return result.wrap_err("Could not list saved sessions."),
        }
    }
    server.thread_list_exact(params).await
}

async fn search_page(
    server: &mut AppServerSession,
    params: ThreadSearchParams,
    table: &mut bool,
) -> Result<ThreadSearchResponse> {
    if *table {
        let request = ClientRequest::ThreadSearchTable {
            request_id: server.next_request_id(),
            params: params.clone(),
        };
        match server.request_handle().request_typed(request).await {
            Err(error) if compact_method_unavailable(&error) => *table = false,
            result => return result.wrap_err("Could not search saved conversation content."),
        }
    }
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

async fn visit_sources(
    server: &mut AppServerSession,
    scope: &SavedSessionScope<'_>,
    query: &SavedSessionQuery,
    sources: &mut [SourcePages],
    limit: usize,
    seen: &mut HashSet<String>,
    output: &mut impl SessionOutput,
) -> Result<()> {
    while seen.len() < limit {
        let mut next = None;
        for (index, source) in sources.iter_mut().enumerate() {
            source
                .fill(server, scope, query, limit - seen.len())
                .await?;
            let Some((row, _)) = source.rows.front() else {
                continue;
            };
            let key = source.order_key(row, scope.sort);
            if next.is_none_or(|(_, prior)| match scope.sort_direction {
                SortDirection::Asc => key < prior,
                SortDirection::Desc => key > prior,
            }) {
                // Older daemons expose seconds. Equal keys retain each source's native order.
                next = Some((index, key));
            }
        }
        let Some((index, _)) = next else { break };
        let source = &mut sources[index];
        let (thread, snippet) = source.rows.pop_front().expect("selected a nonempty source");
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
            source.skipped_since_match = 0;
            let row = SavedSessionRow {
                snippet,
                ..thread.into()
            };
            if output.write_row(row)?.is_break() {
                break;
            }
        } else {
            source.skipped_since_match = source.skipped_since_match.saturating_add(1);
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "session_list_command_tests.rs"]
mod tests;
