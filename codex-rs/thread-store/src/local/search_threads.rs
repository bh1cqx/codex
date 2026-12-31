use std::collections::HashMap;
use std::collections::HashSet;
use std::path::Path;
use std::path::PathBuf;

use codex_install_context::InstallContext;
use codex_rollout::RolloutConfig;
use codex_rollout::RolloutSnippetMatcher;
use codex_rollout::parse_cursor;
use codex_rollout::search_rollout_matches_with_progress;
use codex_utils_absolute_path::normalize_windows_device_path;
use futures::FutureExt;
use futures::future::pending;
use tokio::sync::OnceCell;
use tokio::sync::mpsc;

use super::LocalThreadStore;
use super::helpers::resolve_thread_names;
use super::helpers::resolve_thread_section_metadata;
use super::helpers::set_thread_name;
use super::helpers::stored_thread_from_rollout_item;
use super::list_threads::list_rollout_threads;
use crate::ListThreadsParams;
use crate::SearchThreadsParams;
use crate::SortDirection;
use crate::StoredThreadSearchResult;
use crate::ThreadSearchObserver;
use crate::ThreadSearchPage;
use crate::ThreadSortKey;
use crate::ThreadStoreError;
use crate::ThreadStoreResult;

#[cfg(test)]
#[path = "search_threads_tests.rs"]
mod tests;

#[path = "search_progress.rs"]
mod progress;

struct ThreadSearchItem {
    item: codex_rollout::ThreadItem,
    snippet: String,
}

pub(super) async fn search_threads(
    store: &LocalThreadStore,
    params: SearchThreadsParams,
) -> ThreadStoreResult<ThreadSearchPage> {
    search_threads_observed(
        store,
        params,
        ThreadSearchObserver {
            progress: None,
            cancelled: Box::pin(pending()),
        },
    )
    .await
}

pub(super) async fn search_threads_observed(
    store: &LocalThreadStore,
    params: SearchThreadsParams,
    observer: ThreadSearchObserver,
) -> ThreadStoreResult<ThreadSearchPage> {
    let mut page = ThreadSearchPage {
        items: Vec::new(),
        next_cursor: None,
    };
    run_search(store, params, observer, SearchOutput::Page(&mut page)).await?;
    Ok(page)
}

pub(super) async fn count_saved_matches(
    store: &LocalThreadStore,
    params: SearchThreadsParams,
    maximum: usize,
    cancelled: futures::future::BoxFuture<'static, ()>,
) -> ThreadStoreResult<u64> {
    let mut ids = HashSet::new();
    run_search(
        store,
        params,
        ThreadSearchObserver {
            progress: None,
            cancelled,
        },
        SearchOutput::SavedCount {
            ids: &mut ids,
            maximum,
        },
    )
    .await?;
    Ok(ids.len() as u64)
}

enum SearchOutput<'a> {
    Page(&'a mut ThreadSearchPage),
    SavedCount {
        ids: &'a mut HashSet<codex_protocol::ThreadId>,
        maximum: usize,
    },
}

async fn run_search(
    store: &LocalThreadStore,
    params: SearchThreadsParams,
    observer: ThreadSearchObserver,
    output: SearchOutput<'_>,
) -> ThreadStoreResult<()> {
    let cancelled = observer.cancelled.shared();
    let search_term = params.search_term.as_str();
    if search_term.is_empty() {
        return Err(ThreadStoreError::InvalidRequest {
            message: "thread/search requires search_term".to_string(),
        });
    }
    let cursor = params
        .cursor
        .as_deref()
        .map(|cursor| {
            parse_cursor(cursor).ok_or_else(|| ThreadStoreError::InvalidRequest {
                message: format!("invalid cursor: {cursor}"),
            })
        })
        .transpose()?;
    let sort_key = match params.sort_key {
        ThreadSortKey::CreatedAt => codex_rollout::ThreadSortKey::CreatedAt,
        ThreadSortKey::UpdatedAt => codex_rollout::ThreadSortKey::UpdatedAt,
        ThreadSortKey::RecencyAt => codex_rollout::ThreadSortKey::RecencyAt,
        ThreadSortKey::SectionPosition => {
            return Err(ThreadStoreError::InvalidRequest {
                message: "section-position sorting requires a section filter".to_owned(),
            });
        }
    };
    let sort_direction = match params.sort_direction {
        SortDirection::Asc => codex_rollout::SortDirection::Asc,
        SortDirection::Desc => codex_rollout::SortDirection::Desc,
    };
    if params
        .included_thread_ids
        .as_ref()
        .is_some_and(Vec::is_empty)
        || params.cwd_filters.as_ref().is_some_and(Vec::is_empty)
        || matches!(output, SearchOutput::SavedCount { maximum: 0, .. })
    {
        return Ok(());
    }
    let state_db = tokio::select! {
        biased;
        () = cancelled.clone() => return Err(search_cancelled()),
        db = store.state_db() => db,
    };
    let rollout_config = RolloutConfig {
        codex_home: store.config.codex_home.clone(),
        sqlite: store.config.sqlite.clone(),
        cwd: store.config.codex_home.clone(),
        model_provider_id: store.config.default_model_provider_id.clone(),
        generate_memories: false,
    };
    let mut matcher = RolloutSnippetMatcher::new(search_term).with_role(params.role);
    if observer.progress.is_some() {
        matcher
            .compile()
            .map_err(|err| ThreadStoreError::InvalidRequest {
                message: format!("invalid rollout search term: {err}"),
            })?;
    }
    let rg_command = InstallContext::current().rg_command();
    let selected = if let Some(db) = state_db.as_deref()
        && (params
            .model_providers
            .as_ref()
            .is_some_and(|ids| !ids.is_empty())
            || params.included_thread_ids.is_some()
            || params.cwd_filters.is_some()
            || params.git_branch.is_some()
            || !params.update_window.is_unbounded()
            || !params.creation_window.is_unbounded())
    {
        tokio::select! {
            biased;
            () = cancelled.clone() => return Err(search_cancelled()),
            paths = small_scoped_rollouts(db, &params) => paths,
        }
    } else {
        None
    };
    let discover = |progress: Option<mpsc::Sender<codex_rollout::RolloutSearchCandidate>>| {
        let selected = &selected;
        let rg = &rg_command;
        let home = &store.config.codex_home;
        let archived = params.archived;
        let cancelled = cancelled.clone();
        async move {
            if let Some(files) = selected {
                let root = home.join(if archived {
                    codex_rollout::ARCHIVED_SESSIONS_SUBDIR
                } else {
                    codex_rollout::SESSIONS_SUBDIR
                });
                if let Some(hits) = codex_rollout::search_selected_rollouts(
                    rg,
                    &root,
                    files,
                    search_term,
                    progress.clone(),
                    Box::pin(cancelled.clone()),
                )
                .await?
                {
                    return Ok(hits);
                }
            }
            search_rollout_matches_with_progress(
                rg,
                home,
                archived,
                search_term,
                progress,
                Box::pin(cancelled),
            )
            .await
        }
    };
    let matching_rollouts = if let Some(progress) = observer.progress {
        let (paths, candidates) = mpsc::channel(16);
        let discovery = discover(Some(paths));
        tokio::pin!(discovery);
        {
            let context = progress::SearchProgressContext {
                store,
                params: &params,
                state_db: state_db.as_deref(),
                cursor: cursor.as_ref(),
                sort_key,
                sort_direction,
                matcher: &mut matcher,
            };
            let reporter = context.report_search_candidates(candidates, progress);
            tokio::pin!(reporter);
            tokio::select! {
                biased;
                matches = &mut discovery => matches,
                () = &mut reporter => discovery.await,
            }
        }
    } else {
        discover(None).await
    };
    let matching_rollouts = matching_rollouts.map_err(|err| ThreadStoreError::Internal {
        message: format!("failed to search rollout contents: {err}"),
    })?;
    tokio::select! {
        biased;
        () = cancelled => Err(search_cancelled()),
        result = finish_search(
            SearchContext { store, params: &params, state_db, rollout_config: &rollout_config, cursor,
                sort_key, sort_direction, matcher: &mut matcher }, matching_rollouts, output,
        ) => result,
    }
}

/// Limit the file arguments passed to ripgrep for a narrow catalog search.
async fn small_scoped_rollouts(
    db: &codex_state::StateRuntime,
    params: &SearchThreadsParams,
) -> Option<Vec<PathBuf>> {
    const FILE_LIMIT: usize = 64;
    let cwds = params.cwd_filters.as_ref().map(|paths| {
        paths
            .iter()
            .map(|p| codex_rollout::state_db::normalize_cwd_for_state_db(p))
            .collect::<Vec<_>>()
    });
    db.rollout_paths_for_search_with_window(
        params.archived,
        cwds.as_deref(),
        params.git_branch.as_deref(),
        params.model_providers.as_deref(),
        params.update_window,
        params.creation_window,
        params.included_thread_ids.as_deref(),
        params
            .included_thread_ids
            .as_ref()
            .map_or(FILE_LIMIT, Vec::len),
    )
    .await
    .ok()
    .flatten()
}

fn search_cancelled() -> ThreadStoreError {
    ThreadStoreError::Internal {
        message: "thread search cancelled".to_string(),
    }
}

struct SearchContext<'a, 'term> {
    store: &'a LocalThreadStore,
    params: &'a SearchThreadsParams,
    state_db: Option<codex_rollout::StateDbHandle>,
    rollout_config: &'a RolloutConfig,
    cursor: Option<codex_rollout::Cursor>,
    sort_key: codex_rollout::ThreadSortKey,
    sort_direction: codex_rollout::SortDirection,
    matcher: &'a mut RolloutSnippetMatcher<'term>,
}

/// SQLite orders the search results. Only paths found by content discovery need a filesystem probe.
async fn search_state_page(
    db: &codex_state::StateRuntime,
    limit: usize,
    filters: codex_state::ThreadFilterOptions<'_>,
    include_attached: bool,
    candidates: &std::collections::HashSet<PathBuf>,
) -> ThreadStoreResult<codex_rollout::ThreadsPage> {
    let mut page = if include_attached {
        db.list_threads_by_relation(
            limit,
            codex_state::ThreadRelationFilter::IncludeAttached,
            filters,
        )
        .await
    } else {
        db.list_threads(limit, filters).await
    }
    .map_err(|err| ThreadStoreError::Internal {
        message: format!("failed to list content search candidates: {err}"),
    })?;
    let mut selected = Vec::new();
    for mut row in page.items {
        if candidates.contains(&rollout_search_path(&row.rollout_path))
            && let Some(path) = codex_rollout::existing_rollout_path(&row.rollout_path).await
        {
            row.rollout_path = path;
            selected.push(row);
        }
    }
    page.items = selected;
    Ok(page.into())
}

async fn finish_search(
    context: SearchContext<'_, '_>,
    matching_rollouts: codex_rollout::RolloutSearchMatches,
    mut output: SearchOutput<'_>,
) -> ThreadStoreResult<()> {
    let SearchContext {
        store,
        params,
        state_db,
        rollout_config,
        cursor,
        sort_key,
        sort_direction,
        matcher,
    } = context;
    if matching_rollouts.is_empty() {
        return Ok(());
    }
    let mut matching_items = Vec::new();
    let mut page_cursor = cursor;
    let scan_page_size = params.page_size.saturating_mul(8).clamp(256, 2048);
    let scan_params = ListThreadsParams {
        git_branch: params.git_branch.clone(),
        update_window: params.update_window,
        creation_window: params.creation_window,
        included_thread_ids: None,
        page_size: scan_page_size,
        cursor: None,
        sort_key: params.sort_key,
        sort_direction: params.sort_direction,
        allowed_sources: params.allowed_sources.clone(),
        model_providers: params.model_providers.clone(),
        cwd_filters: params.cwd_filters.clone(),
        section: None,
        project_id: None,
        archived: params.archived,
        search_term: None,
        relation_filter: params
            .include_attached_threads
            .then_some(crate::ThreadRelationFilter::IncludeAttached),
        use_state_db_only: state_db.is_some(),
    };
    let mut remaining_rollouts = matching_rollouts
        .into_iter()
        .map(|path| rollout_search_path(&path))
        .collect::<std::collections::HashSet<_>>();

    let allowed_sources = codex_rollout::state_db::stored_session_sources(&params.allowed_sources);
    let normalized_cwds = params.cwd_filters.as_ref().map(|paths| {
        paths
            .iter()
            .map(|path| codex_rollout::state_db::normalize_cwd_for_state_db(path))
            .collect::<Vec<_>>()
    });
    loop {
        let page = if let Some(db) = &state_db {
            let anchor = codex_rollout::state_db::cursor_to_anchor(page_cursor.as_ref());
            search_state_page(
                db,
                scan_page_size,
                codex_state::ThreadFilterOptions {
                    git_branch: params.git_branch.as_deref(),
                    update_window: params.update_window,
                    creation_window: params.creation_window,
                    included_thread_ids: params.included_thread_ids.as_deref(),
                    archived_only: params.archived,
                    allowed_sources: &allowed_sources,
                    model_providers: params.model_providers.as_deref(),
                    cwd_filters: normalized_cwds.as_deref(),
                    section: None,
                    project_id: None,
                    anchor: anchor.as_ref(),
                    sort_key: sort_key.into(),
                    sort_direction: sort_direction.into(),
                    search_term: None,
                },
                params.include_attached_threads,
                &remaining_rollouts,
            )
            .await?
        } else {
            list_rollout_threads(
                None,
                rollout_config,
                store.config.default_model_provider_id.as_str(),
                &scan_params,
                page_cursor.as_ref(),
                sort_key,
                sort_direction,
                None,
            )
            .await?
            .into()
        };
        let page_thread_ids: Vec<_> = page
            .items
            .iter()
            .filter_map(|item| item.thread_id)
            .collect();
        let original_paths = OnceCell::new();
        for item in page.items {
            let logical_path = rollout_search_path(item.path.as_path());
            if !remaining_rollouts.remove(logical_path.as_path()) {
                continue;
            }
            if !eligible_search_item(store, params, &item, &page_thread_ids, &original_paths).await
            {
                continue;
            }
            // Discovery can decode an archive, but its earlier match is not authoritative:
            // the archive or the catalog-selected rollout can change before this page is built.
            match &mut output {
                SearchOutput::Page(_) => {
                    let Some(snippet) = verified_snippet(matcher, &item.path).await? else {
                        continue;
                    };
                    matching_items.push(ThreadSearchItem { item, snippet });
                    if matching_items.len() > params.page_size {
                        break;
                    }
                }
                SearchOutput::SavedCount { ids, maximum } => {
                    if ignore_missing_rollout(matcher.contains_match(&item.path).await)?
                        && crate::types::is_saved_root(
                            item.source
                                .as_ref()
                                .unwrap_or(&codex_protocol::protocol::SessionSource::Unknown),
                            item.parent_thread_id,
                            item.attached_to_thread_id,
                        )
                        && let Some(id) = item
                            .thread_id
                            .or_else(|| codex_rollout::thread_id_from_rollout_path(&item.path))
                    {
                        ids.insert(id);
                        if ids.len() >= *maximum {
                            return Ok(());
                        }
                    }
                }
            }
        }
        page_cursor = page.next_cursor;
        if matching_items.len() > params.page_size
            || remaining_rollouts.is_empty()
            || page_cursor.is_none()
        {
            break;
        }
    }

    let SearchOutput::Page(page) = output else {
        return Ok(());
    };
    let more_matches_available = matching_items.len() > params.page_size;
    matching_items.truncate(params.page_size);
    let next_cursor = if more_matches_available {
        matching_items.last().and_then(|item| {
            if scan_params.use_state_db_only {
                cursor_from_thread_search_item(item, params.sort_key)
            } else {
                item.item.filesystem_cursor(sort_key)
            }
        })
    } else {
        None
    }
    .as_ref()
    .and_then(|cursor| serde_json::to_value(cursor).ok())
    .and_then(|value| value.as_str().map(str::to_owned));

    let items =
        materialize_search_results(store, state_db.as_deref(), params.archived, matching_items)
            .await;
    *page = ThreadSearchPage { items, next_cursor };
    Ok(())
}

async fn verified_snippet(
    matcher: &mut RolloutSnippetMatcher<'_>,
    path: &Path,
) -> ThreadStoreResult<Option<String>> {
    ignore_missing_rollout(matcher.first_match(path).await)
}

fn ignore_missing_rollout<T: Default>(value: std::io::Result<T>) -> ThreadStoreResult<T> {
    match value {
        Ok(value) => Ok(value),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(err) => Err(ThreadStoreError::Internal {
            message: format!("failed to read rollout search match: {err}"),
        }),
    }
}

async fn eligible_search_item(
    store: &LocalThreadStore,
    params: &SearchThreadsParams,
    item: &codex_rollout::ThreadItem,
    ids: &[codex_protocol::ThreadId],
    originals: &OnceCell<HashMap<codex_protocol::ThreadId, PathBuf>>,
) -> bool {
    if !matches_source(params, item)
        || params
            .included_thread_ids
            .as_ref()
            .is_some_and(|ids| item.thread_id.is_none_or(|id| !ids.contains(&id)))
    {
        return false;
    }
    if let Some(providers) = &params.model_providers
        && !providers.is_empty()
    {
        let provider = item
            .model_provider
            .as_ref()
            .filter(|id| !id.is_empty())
            .unwrap_or(&store.config.default_model_provider_id);
        if !providers.contains(provider) {
            return false;
        }
    }
    match (&params.account, item.thread_id) {
        (Some(account), Some(id)) => {
            account
                .includes(
                    &store.config.codex_home,
                    id,
                    Some(&item.path),
                    ids,
                    originals,
                )
                .await
        }
        (Some(_), None) => false,
        (None, _) => true,
    }
}

fn matches_source(params: &SearchThreadsParams, item: &codex_rollout::ThreadItem) -> bool {
    params.source_kinds.as_ref().is_none_or(|kinds| {
        kinds.iter().any(|kind| {
            kind.matches(
                item.source
                    .as_ref()
                    .unwrap_or(&codex_protocol::protocol::SessionSource::Unknown),
            )
        })
    })
}

async fn materialize_search_results(
    store: &LocalThreadStore,
    state_db: Option<&codex_state::StateRuntime>,
    archived: bool,
    matching_items: Vec<ThreadSearchItem>,
) -> Vec<StoredThreadSearchResult> {
    let mut items = matching_items
        .into_iter()
        .filter_map(|item| {
            stored_thread_from_rollout_item(
                item.item,
                archived,
                store.config.default_model_provider_id.as_str(),
            )
            .map(|thread| StoredThreadSearchResult {
                thread,
                snippet: item.snippet,
            })
        })
        .collect::<Vec<_>>();
    if let Some(state_db) = state_db {
        let sectioned_thread_ids = items
            .iter()
            .filter(|item| item.thread.section.is_some())
            .map(|item| item.thread.thread_id)
            .collect::<Vec<_>>();
        let mut section_metadata =
            resolve_thread_section_metadata(state_db, &sectioned_thread_ids).await;
        for item in &mut items {
            if let Some((section_position, section_entered_at)) =
                section_metadata.remove(&item.thread.thread_id)
            {
                item.thread.section_position = section_position;
                item.thread.section_entered_at = section_entered_at;
            }
        }
    }
    set_thread_search_result_names(store, &mut items).await;

    items
}

fn rollout_search_path(path: &Path) -> PathBuf {
    let path = codex_rollout::plain_rollout_path(path);
    // Resume can persist a Windows namespace prefix while filesystem search returns the
    // ordinary spelling. Normalize both join keys without requiring the uncompressed file
    // to exist, and retain the filename identifying the selected rollout after a revert.
    if cfg!(windows)
        && let Some(normalized) = path.to_str().and_then(normalize_windows_device_path)
    {
        return PathBuf::from(normalized);
    }
    path
}

fn cursor_from_thread_search_item(
    item: &ThreadSearchItem,
    sort_key: ThreadSortKey,
) -> Option<codex_rollout::Cursor> {
    let timestamp = match sort_key {
        ThreadSortKey::CreatedAt => item.item.created_at.as_deref()?,
        ThreadSortKey::UpdatedAt => item
            .item
            .updated_at
            .as_deref()
            .or(item.item.created_at.as_deref())?,
        ThreadSortKey::RecencyAt => item
            .item
            .recency_at
            .as_deref()
            .or(item.item.updated_at.as_deref())
            .or(item.item.created_at.as_deref())?,
        ThreadSortKey::SectionPosition => return None,
    };
    parse_cursor(&format!("{timestamp}|{}", item.item.thread_id?))
}

async fn set_thread_search_result_names(
    store: &LocalThreadStore,
    items: &mut [StoredThreadSearchResult],
) {
    let thread_history_modes = items
        .iter()
        .map(|item| (item.thread.thread_id, item.thread.history_mode))
        .collect::<HashMap<_, _>>();
    let names = resolve_thread_names(store, &thread_history_modes).await;
    for item in items {
        if let Some(name) = names.get(&item.thread.thread_id).cloned() {
            set_thread_name(&mut item.thread, name);
        }
    }
}
