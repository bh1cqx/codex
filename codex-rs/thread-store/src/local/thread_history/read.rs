use codex_app_server_protocol::ThreadLatestReplyResponse;
use codex_app_server_protocol::ThreadMessageItem;
use codex_app_server_protocol::ThreadMessageTurn;
use codex_protocol::ThreadId;
use codex_protocol::protocol::ThreadHistoryMode;
use futures::TryStreamExt;
use serde::Deserialize;
use serde::Serialize;
use sqlx::QueryBuilder;
use sqlx::Row;
use sqlx::Sqlite;
use std::collections::HashMap;
use std::path::Path;

use super::super::LocalThreadStore;
use super::super::rollout_lineage::LineageWalk;
use super::super::rollout_lineage::RolloutLineage;
use super::super::rollout_lineage::RolloutLineageSegment;
use super::ImageHydration;
use super::TurnReadOptions;
use super::images::hydrate_projected_payloads;
use super::segment_paging::page_item_rows;
use super::segment_paging::page_turn_rows;
use super::segment_paging::read_history_head_from_segments;
use super::segment_paging::validate_page_size;
use super::sqlite_integer;
use super::turn_lookup::find_turn;
use crate::ItemPage;
use crate::ListItemsParams;
use crate::ListTurnsParams;
use crate::StoredThreadItem;
use crate::StoredTurn;
use crate::StoredTurnError;
use crate::StoredTurnItemsView;
use crate::StoredTurnStatus;
use crate::ThreadHistoryHead;
use crate::ThreadStoreError;
use crate::ThreadStoreResult;
use crate::TurnPage;

#[cfg(test)]
#[path = "read_tests.rs"]
mod tests;

#[derive(Clone, Deserialize, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(super) enum CursorScope {
    Turns,
    ItemsByCreatedAtOrdinal,
    ItemsByUpdatedAtOrdinal,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct HistoryCursor {
    pub requested_thread_id: ThreadId,
    pub rollout_ordinal: u64,
    pub include_anchor: bool,
    pub scope: CursorScope,
}

#[derive(Clone, Copy)]
pub(super) struct RolloutHistoryPosition {
    pub rollout_ordinal: i64,
}

pub(super) struct StoredTurnRow {
    pub metadata_source: Option<(ThreadId, i64)>,
    pub position: RolloutHistoryPosition,
    pub turn_id: String,
    pub client_turn_id: Option<String>,
    pub root_turn_id: Option<String>,
    pub status: StoredTurnStatus,
    pub error: Option<StoredTurnError>,
    pub started_at: Option<i64>,
    pub completed_at: Option<i64>,
    pub duration_ms: Option<i64>,
    pub first_user_item_id: Option<String>,
    pub final_agent_item_id: Option<String>,
    pub summary_items: Vec<StoredThreadItem>,
}

#[derive(sqlx_macros::FromRow)]
pub(super) struct StoredSummaryColumns {
    summary_first_user_turn_id: Option<String>,
    summary_first_user_item_id: Option<String>,
    summary_first_user_rollout_ordinal: Option<i64>,
    summary_first_user_updated_at_ordinal: Option<i64>,
    summary_first_user_created_at_ms: Option<i64>,
    summary_first_user_started_at_ms: Option<i64>,
    summary_first_user_completed_at_ms: Option<i64>,
    summary_first_user_item_json: Option<String>,
    summary_final_agent_turn_id: Option<String>,
    summary_final_agent_item_id: Option<String>,
    summary_final_agent_rollout_ordinal: Option<i64>,
    summary_final_agent_updated_at_ordinal: Option<i64>,
    summary_final_agent_created_at_ms: Option<i64>,
    summary_final_agent_started_at_ms: Option<i64>,
    summary_final_agent_completed_at_ms: Option<i64>,
    summary_final_agent_item_json: Option<String>,
}

struct StoredSummaryItemColumns {
    turn_id: Option<String>,
    item_id: Option<String>,
    rollout_ordinal: Option<i64>,
    updated_at_ordinal: Option<i64>,
    created_at_ms: Option<i64>,
    started_at_ms: Option<i64>,
    completed_at_ms: Option<i64>,
    item_json: Option<String>,
}

pub(super) struct StoredThreadItemRow {
    pub position: RolloutHistoryPosition,
    pub item: StoredThreadItem,
}

pub(in crate::local) async fn read_history_head(
    store: &LocalThreadStore,
    thread_id: ThreadId,
) -> ThreadStoreResult<ThreadHistoryHead> {
    prepare_paginated_read(
        store,
        thread_id,
        /*include_archived*/ true,
        "read_history_head",
        /*project_unindexed*/ true,
    )
    .await?;
    let pool = store.thread_history_db().await?;
    let mut lineage = LineageWalk::for_history_page(store, thread_id).with_missing_history_replay();
    read_history_head_from_segments(pool, &mut lineage, thread_id).await
}

pub(in crate::local) async fn list_turns(
    store: &LocalThreadStore,
    params: ListTurnsParams,
    options: TurnReadOptions<'_>,
) -> ThreadStoreResult<TurnPage> {
    prepare_paginated_read(
        store,
        params.thread_id,
        params.include_archived,
        "list_turns",
        /*project_unindexed*/ true,
    )
    .await?;
    validate_page_size(params.page_size)?;
    let pool = store.thread_history_db().await?;
    let mut lineage =
        LineageWalk::for_history_page(store, params.thread_id).with_missing_history_replay();
    let page_options = TurnReadOptions {
        include_sources: options.include_sources && store.turn_metadata_enabled().await,
        ..options
    };
    let (page, items_revision, has_review_history) =
        page_turn_rows(pool, &mut lineage, &params, page_options).await?;
    if let Some(turn_id) = options.turn_id
        && page.rows.is_empty()
    {
        return Err(ThreadStoreError::InvalidRequest {
            message: format!("turn not found: {turn_id}"),
        });
    }
    let mut turns = Vec::with_capacity(page.rows.len());
    for turn in page.rows {
        let (ordinal, items) = match params.items_view {
            StoredTurnItemsView::NotLoaded => (None, Vec::new()),
            StoredTurnItemsView::Summary
                if matches!(turn.status, StoredTurnStatus::Interrupted)
                    && turn.first_user_item_id.is_none()
                    && turn.final_agent_item_id.is_none() =>
            {
                // Synthetic fork-boundary rows are interrupted without local summary IDs.
                // Load their summary from the earliest visible source turn.
                load_inherited_summary_items(pool, &mut lineage, &turn).await?
            }
            StoredTurnItemsView::Summary => (
                u64::try_from(turn.position.rollout_ordinal).ok(),
                turn.summary_items,
            ),
        };
        let cursor = if options.include_sources
            && options.turn_id.is_none()
            && params.items_view == StoredTurnItemsView::NotLoaded
        {
            Some(serialize_cursor(
                params.thread_id,
                CursorScope::Turns,
                turn.position.rollout_ordinal,
                /*include_anchor*/ true,
            )?)
        } else {
            None
        };
        turns.push((
            ordinal,
            StoredTurn {
                metadata_source: turn.metadata_source,
                cursor,
                turn_id: turn.turn_id,
                client_turn_id: turn.client_turn_id,
                root_turn_id: turn.root_turn_id,
                items,
                items_view: params.items_view,
                status: turn.status,
                error: turn.error,
                started_at: turn.started_at,
                completed_at: turn.completed_at,
                duration_ms: turn.duration_ms,
            },
        ));
    }
    if options.full_items && !turns.is_empty() {
        let lineage = lineage.finish().await?;
        load_full_turn_items(store, pool, &lineage, &mut turns, options.images).await?;
    } else {
        let items = turns
            .iter_mut()
            .flat_map(|(ordinal, turn)| {
                turn.items
                    .iter_mut()
                    .map(move |item| (*ordinal, &mut item.payload))
            })
            .collect::<Vec<_>>();
        hydrate_projected_payloads(
            store,
            &lineage.into_resolved_lineage(),
            items,
            options.images,
        )
        .await?;
    }

    Ok(TurnPage {
        turns: turns.into_iter().map(|(_, turn)| turn).collect(),
        has_review_history,
        items_revision,
        next_cursor: page.next_cursor,
        backwards_cursor: page.backwards_cursor,
    })
}

impl LocalThreadStore {
    /// Read a command directory from the newest visible turns without hydrating their items.
    pub async fn latest_command_cwd(
        &self,
        thread_id: ThreadId,
        limit: u32,
    ) -> ThreadStoreResult<Option<String>> {
        self.with_history_recovery(|| self.load_latest_command_cwd(thread_id, limit))
            .await
    }

    async fn load_latest_command_cwd(
        &self,
        thread_id: ThreadId,
        limit: u32,
    ) -> ThreadStoreResult<Option<String>> {
        prepare_paginated_read(
            self,
            thread_id,
            /*include_archived*/ true,
            "thread/latestCommandCwd",
            /*project_unindexed*/ true,
        )
        .await?;
        let pool = self.thread_history_db().await?;
        let mut walk = LineageWalk::for_history_page(self, thread_id).with_missing_history_replay();
        let params = ListTurnsParams {
            thread_id,
            include_archived: true,
            cursor: None,
            page_size: limit as usize,
            sort_direction: crate::SortDirection::Desc,
            items_view: StoredTurnItemsView::NotLoaded,
        };
        let options = TurnReadOptions {
            errors: super::TurnErrorProjection::Omit,
            ..Default::default()
        };
        let (page, _, _) = page_turn_rows(pool, &mut walk, &params, options).await?;
        if page.rows.is_empty() {
            return Ok(None);
        }
        let lineage = walk.finish().await?;
        let mut db = pool.begin().await?;
        let mut best = page.rows.len();
        let mut cwd = None;
        for segment in lineage.segments().iter().rev() {
            let mut start = 0;
            while start < best {
                let end = best.min(start + 8);
                let turns = &page.rows[start..end];
                let mut query = segment_items(
                    "WITH commands AS NOT MATERIALIZED (SELECT turn_id, rollout_ordinal, item_json",
                    segment,
                )?;
                query.push(" AND (item_type = 'commandExecution' OR (item_type = '' AND json_extract(item_json, '$.type') = 'commandExecution'))
                             AND json_type(item_json, '$.cwd') != 'null')
                             SELECT turn_id, item_json -> '$.cwd' FROM commands WHERE turn_id = COALESCE(");
                // COALESCE stops the indexed seeks at the newest turn containing a candidate.
                for turn in turns {
                    query
                        .push("(SELECT turn_id FROM commands WHERE turn_id = ")
                        .push_bind(&turn.turn_id)
                        .push(" ORDER BY rollout_ordinal DESC LIMIT 1),");
                }
                query.push("NULL) ORDER BY rollout_ordinal DESC");
                let mut rows = query.build_query_as::<(String, String)>().fetch(&mut *db);
                let mut rank = None;
                while let Some((turn, raw)) = rows.try_next().await? {
                    let rank = *rank.get_or_insert_with(|| {
                        start
                            + turns
                                .iter()
                                .position(|row| row.turn_id == turn)
                                .expect("query selected a requested turn")
                    });
                    let path: String =
                        serde_json::from_str(&raw).map_err(super::thread_history_error)?;
                    if Path::new(&path).is_absolute() {
                        best = rank;
                        cwd = Some(path);
                        break;
                    }
                }
                // All paths in the selected turn can be relative in older histories.
                start = rank.map_or(end, |rank| rank + 1);
            }
            if best == 0 {
                break;
            }
        }
        db.commit().await?;
        Ok(cwd)
    }

    /// Find the latest saved assistant excerpt within the visible rollout ranges.
    pub async fn latest_reply_excerpt(
        &self,
        thread_id: ThreadId,
    ) -> ThreadStoreResult<Option<String>> {
        self.with_history_recovery(|| self.load_latest_reply(thread_id))
            .await
    }

    async fn load_latest_reply(&self, thread_id: ThreadId) -> ThreadStoreResult<Option<String>> {
        prepare_paginated_read(self, thread_id, true, "thread/latestReply", true).await?;
        let pool = self.thread_history_db().await?;
        let mut lineage =
            LineageWalk::for_history_page(self, thread_id).with_missing_history_replay();
        let mut depth = 0;
        while let Some((segment, _)) = lineage.at_depth(depth).await? {
            let start = sqlite_integer(segment.start_ordinal(), "rollout ordinal")?;
            let end = segment
                .end_ordinal()
                .map(|ord| sqlite_integer(ord, "rollout ordinal"))
                .transpose()?
                .unwrap_or(i64::MAX);
            // Keep the uncached text JSON-encoded so embedded NULs survive.
            let mut connection = pool.acquire().await?;
            let rollout = segment.rollout_id().to_string();
            let latest = sqlx::query_as::<_, (i64, bool, Option<i64>, String)>(
                r#"SELECT i.rollout_ordinal, p.opening_reply IS NOT NULL,
                          CASE WHEN p.opening_reply IS NULL AND octet_length(i.item_json) > 4096
                               THEN (SELECT data_version FROM pragma_data_version) END,
                          COALESCE(p.opening_reply, i.item_json -> '$.text')
                   FROM thread_items i INDEXED BY idx_thread_items_message_page
                   JOIN thread_turns t ON t.thread_id = i.thread_id AND t.turn_id = i.turn_id
                   LEFT JOIN thread_message_previews p
                       ON p.thread_id = i.thread_id AND p.turn_id = i.turn_id AND p.item_id = i.item_id
                   WHERE i.thread_id = ?1 AND i.rollout_ordinal >= ?2 AND i.rollout_ordinal < ?3
                     AND t.rollout_ordinal >= ?2 AND t.rollout_ordinal < ?3
                     AND i.item_type IN ('userMessage', 'agentMessage', '')
                     AND (i.item_type = 'agentMessage' OR
                          (i.item_type = '' AND json_extract(i.item_json, '$.type') = 'agentMessage'))
                     AND (p.opening_reply IS NOT NULL OR (i.item_json -> '$.text') <> '""')
                   ORDER BY i.rollout_ordinal DESC LIMIT 1"#,
            )
            .bind(&rollout)
            .bind(start)
            .bind(end)
            .fetch_optional(&mut *connection).await?;
            if let Some((ordinal, cached, version, value)) = latest {
                if cached {
                    return Ok(Some(value));
                }
                let text: String =
                    serde_json::from_str(&value).map_err(super::thread_history_error)?;
                let Some(excerpt) = ThreadLatestReplyResponse::truncated_excerpt(&text) else {
                    return Ok(Some(text));
                };
                // Backfill only when the excerpt saves at least one SQLite page.
                if let Some(version) = version
                    && text.len().saturating_sub(excerpt.len()) >= 4096
                {
                    cache_opening_reply(connection, &rollout, ordinal, version, &excerpt).await;
                }
                return Ok(Some(excerpt));
            }
            depth += 1;
        }
        Ok(None)
    }

    /// Load the saved messages for a page of turn headers without hydrating attachment bodies.
    pub async fn read_turn_messages(
        &self,
        thread_id: ThreadId,
        turns: &mut [ThreadMessageTurn],
    ) -> ThreadStoreResult<()> {
        if turns.is_empty() {
            return Ok(());
        }
        let messages = self
            .with_history_recovery(|| self.load_turn_messages(thread_id, turns))
            .await?;
        for (turn, items) in turns.iter_mut().zip(messages) {
            turn.items.extend(items);
        }
        Ok(())
    }

    async fn load_turn_messages(
        &self,
        thread_id: ThreadId,
        turns: &[ThreadMessageTurn],
    ) -> ThreadStoreResult<Vec<Vec<ThreadMessageItem>>> {
        let lineage = LineageWalk::for_history_page(self, thread_id)
            .with_missing_history_replay()
            .finish()
            .await?;
        let turn_indices: HashMap<_, _> = turns
            .iter()
            .enumerate()
            .map(|(index, turn)| (turn.id.as_str(), index))
            .collect();
        let mut items = vec![Vec::new(); turns.len()];
        let mut db = self.thread_history_db().await?.begin().await?;
        for segment in lineage.segments() {
            let mut query = selected_turn_items(
                "SELECT turn_id, item_json",
                segment,
                turn_indices.keys().copied(),
            )?;
            // Older index rows store the kind only inside the payload.
            query.push(
                " AND (item_type IN ('userMessage', 'agentMessage')
                       OR (item_type = '' AND json_extract(item_json, '$.type') IN ('userMessage', 'agentMessage')))
                  ORDER BY turn_id, rollout_ordinal",
            );
            let mut rows = query.build().fetch(&mut *db);
            while let Some(row) = rows.try_next().await? {
                let id: &str = row.try_get("turn_id")?;
                let message: ThreadMessageItem = serde_json::from_str(row.try_get("item_json")?)
                    .map_err(super::thread_history_error)?;
                items[turn_indices[id]].push(message);
            }
        }
        db.commit().await?;
        Ok(items)
    }
}

async fn cache_opening_reply(
    mut connection: sqlx::pool::PoolConnection<Sqlite>,
    rollout: &str,
    ordinal: i64,
    version: i64,
    excerpt: &str,
) {
    // Keep the zero lock timeout local to this optional write.
    connection.close_on_drop();
    if sqlx::query("PRAGMA busy_timeout = 0")
        .execute(&mut *connection)
        .await
        .is_err()
    {
        return;
    }

    // data_version is comparable only on the connection that read this item.
    let _ = sqlx::query(
        r#"INSERT INTO thread_message_previews (thread_id, turn_id, item_id, opening_reply)
           SELECT thread_id, turn_id, item_id, ?4 FROM thread_items
           WHERE thread_id = ?1 AND rollout_ordinal = ?2
             AND (SELECT data_version FROM pragma_data_version) = ?3
           ON CONFLICT(thread_id, turn_id, item_id) DO UPDATE
           SET opening_reply = excluded.opening_reply
           WHERE thread_message_previews.opening_reply IS NULL"#,
    )
    .bind(rollout)
    .bind(ordinal)
    .bind(version)
    .bind(excerpt)
    .execute(&mut *connection)
    .await;
}

async fn load_full_turn_items(
    store: &LocalThreadStore,
    pool: &sqlx::SqlitePool,
    lineage: &RolloutLineage,
    turns: &mut [(Option<u64>, StoredTurn)],
    images: ImageHydration,
) -> ThreadStoreResult<()> {
    let indices: HashMap<_, _> = turns
        .iter()
        .enumerate()
        .map(|(index, (_, turn))| (turn.turn_id.as_str(), index))
        .collect();
    let mut items: Vec<Vec<StoredThreadItemRow>> = turns.iter().map(|_| Vec::new()).collect();
    let mut db = pool.begin().await?;
    for segment in lineage.segments() {
        let mut query = selected_turn_items(
            "SELECT turn_id, item_id, rollout_ordinal, updated_at_ordinal, created_at_ms, started_at_ms, completed_at_ms, item_json",
            segment,
            indices.keys().copied(),
        )?;
        query.push(" ORDER BY turn_id, rollout_ordinal");
        let mut rows = query.build().fetch(&mut *db);
        while let Some(row) = rows.try_next().await? {
            let row = stored_thread_item_row(row)?;
            items[indices[row.item.turn_id.as_str()]].push(row);
        }
    }
    db.commit().await?;
    for ((_, turn), mut rows) in turns.iter_mut().zip(items) {
        let policy = if matches!(turn.status, StoredTurnStatus::InProgress) {
            ImageHydration::Eager
        } else {
            images
        };
        hydrate_projected_payloads(
            store,
            lineage,
            rows.iter_mut().map(|row| {
                (
                    u64::try_from(row.position.rollout_ordinal).ok(),
                    &mut row.item.payload,
                )
            }),
            policy,
        )
        .await?;
        turn.items = rows.into_iter().map(|row| row.item).collect();
    }
    Ok(())
}

fn segment_items(
    columns: &'static str,
    segment: &RolloutLineageSegment,
) -> ThreadStoreResult<QueryBuilder<Sqlite>> {
    let mut query = QueryBuilder::new(columns);
    query
        .push(" FROM thread_items INDEXED BY idx_thread_items_by_turn_page WHERE thread_id = ")
        .push_bind(segment.rollout_id().to_string())
        .push(" AND rollout_ordinal >= ")
        .push_bind(sqlite_integer(segment.start_ordinal(), "rollout ordinal")?);
    if let Some(end) = segment.end_ordinal() {
        query
            .push(" AND rollout_ordinal < ")
            .push_bind(sqlite_integer(end, "rollout ordinal")?);
    }
    Ok(query)
}

fn selected_turn_items<'a>(
    columns: &'static str,
    segment: &RolloutLineageSegment,
    turn_ids: impl Iterator<Item = &'a str>,
) -> ThreadStoreResult<QueryBuilder<Sqlite>> {
    let mut query = segment_items(columns, segment)?;
    query.push(" AND turn_id IN (");
    let mut ids = query.separated(", ");
    for id in turn_ids {
        ids.push_bind(id);
    }
    ids.push_unseparated(")");
    Ok(query)
}

pub(in crate::local) async fn list_items(
    store: &LocalThreadStore,
    mut params: ListItemsParams,
    images: ImageHydration,
    message_previews: bool,
) -> ThreadStoreResult<ItemPage> {
    prepare_paginated_read(
        store,
        params.thread_id,
        params.include_archived,
        "list_items",
        /*project_unindexed*/ true,
    )
    .await?;
    if let Some(ids) = &params.item_ids {
        if params.turn_id.is_none()
            || params.position.is_some()
            || params.after_updated_at_ordinal.is_some()
            || params.before_updated_at_ordinal.is_some()
            || params.sort_key != crate::ItemSortKey::CreatedAtOrdinal
            || !(1..=100).contains(&ids.len())
        {
            return Err(ThreadStoreError::InvalidRequest {
                message: "itemIds requires turnId, 1 to 100 IDs, and no cursor or update replay"
                    .to_string(),
            });
        }
        params.page_size = ids.len();
        params.sort_direction = crate::SortDirection::Asc;
    }
    validate_page_size(params.page_size)?;
    let pool = store.thread_history_db().await?;
    let mut lineage =
        LineageWalk::for_history_page(store, params.thread_id).with_missing_history_replay();
    let mut page = page_item_rows(pool, &mut lineage, &params, message_previews).await?;
    hydrate_projected_payloads(
        store,
        &lineage.into_resolved_lineage(),
        page.rows.iter_mut().map(|row| {
            (
                u64::try_from(row.position.rollout_ordinal).ok(),
                &mut row.item.payload,
            )
        }),
        images,
    )
    .await?;

    Ok(ItemPage {
        items: page.rows.into_iter().map(|row| row.item).collect(),
        next_cursor: page.next_cursor,
        backwards_cursor: page.backwards_cursor,
    })
}

pub(super) async fn validate_thread_for_paginated_reads(
    store: &LocalThreadStore,
    thread_id: ThreadId,
    include_archived: bool,
    operation: &'static str,
) -> ThreadStoreResult<()> {
    prepare_paginated_read(
        store,
        thread_id,
        include_archived,
        operation,
        /*project_unindexed*/ false,
    )
    .await
}

pub(super) async fn prepare_paginated_read(
    store: &LocalThreadStore,
    thread_id: ThreadId,
    include_archived: bool,
    operation: &'static str,
    project_unindexed: bool,
) -> ThreadStoreResult<()> {
    let Some(state_db) = store.state_db().await else {
        return Err(ThreadStoreError::Unsupported { operation });
    };
    let check_index = || async {
        let Some((mode, archived)) =
            state_db
                .thread_history_access(thread_id)
                .await
                .map_err(|err| ThreadStoreError::Internal {
                    message: format!("failed to read thread metadata: {err}"),
                })?
        else {
            return Ok(false);
        };
        if archived && !include_archived {
            return Err(ThreadStoreError::InvalidRequest {
                message: format!("thread {thread_id} is archived"),
            });
        }
        match mode {
            ThreadHistoryMode::Legacy => Err(ThreadStoreError::Unsupported { operation }),
            ThreadHistoryMode::Paginated => Ok(true),
        }
    };
    if check_index().await? {
        return Ok(());
    }
    if project_unindexed && store.live_recorders.lock().await.contains_key(&thread_id) {
        // The index can appear even if projecting the first append failed. Recheck
        // access under the writer lock, then catch up the live rollout either way.
        let _guard = store.live_writer_locks.lock(thread_id).await;
        let indexed = check_index().await?;
        if let Ok((recorder, rollout_id, ThreadHistoryMode::Paginated)) =
            crate::local::live_writer::live_writer_parts(store, thread_id).await
            && recorder.has_flushed_creation_meta()
        {
            // LineageWalk already projects each history page in rollback mode.
            if store.config.sqlite.prefers_rollback_journal().await {
                return Ok(());
            }
            return crate::local::thread_history_materialization::materialize_to_sqlite(
                store,
                rollout_id,
                recorder.rollout_path(),
            )
            .await;
        }
        if indexed {
            return Ok(());
        }
    }
    Err(ThreadStoreError::Unsupported { operation })
}

async fn load_inherited_summary_items(
    pool: &sqlx::SqlitePool,
    lineage: &mut LineageWalk<'_>,
    turn: &StoredTurnRow,
) -> ThreadStoreResult<(Option<u64>, Vec<StoredThreadItem>)> {
    let lineage = lineage.resolve_all().await?;
    let source = find_turn(pool, lineage.iter().rev(), turn.turn_id.as_str()).await?;
    let Some(segment) = lineage
        .iter()
        .find(|segment| segment.rollout_id() == source.rollout_id)
    else {
        return Ok((None, Vec::new()));
    };
    let start_ordinal = sqlite_integer(segment.start_ordinal(), "rollout ordinal")?;
    let end_ordinal = segment
        .end_ordinal()
        .map(|ordinal| sqlite_integer(ordinal, "rollout ordinal"))
        .transpose()?;
    let rows = sqlx::query(
        r#"
SELECT turn_id, item_id, updated_at_ordinal, created_at_ms, started_at_ms, completed_at_ms, item_json
FROM thread_items
WHERE thread_id = ?
  AND turn_id = ?
  AND rollout_ordinal >= ?
  AND (? IS NULL OR rollout_ordinal < ?)
  AND (item_id = ? OR item_id = ?)
ORDER BY rollout_ordinal ASC
        "#,
    )
    .bind(source.rollout_id.to_string())
    .bind(turn.turn_id.as_str())
    .bind(start_ordinal)
    .bind(end_ordinal)
    .bind(end_ordinal)
    .bind(source.first_user_item_id)
    .bind(source.final_agent_item_id)
    .fetch_all(pool)
    .await
    .map_err(super::thread_history_error)?;
    let items = rows
        .into_iter()
        .map(stored_thread_item)
        .collect::<ThreadStoreResult<_>>()?;
    Ok((u64::try_from(source.rollout_ordinal).ok(), items))
}

pub(super) fn parse_cursor(
    cursor: Option<&str>,
    requested_thread_id: ThreadId,
    scope: CursorScope,
) -> ThreadStoreResult<Option<HistoryCursor>> {
    let Some(cursor) = cursor else {
        return Ok(None);
    };
    let cursor_value: HistoryCursor =
        serde_json::from_str(cursor).map_err(|_| invalid_cursor(cursor))?;
    if cursor_value.requested_thread_id != requested_thread_id || cursor_value.scope != scope {
        return Err(invalid_cursor(cursor));
    }
    Ok(Some(cursor_value))
}

pub(super) fn serialize_cursor(
    requested_thread_id: ThreadId,
    scope: CursorScope,
    rollout_ordinal: i64,
    include_anchor: bool,
) -> ThreadStoreResult<String> {
    let rollout_ordinal =
        u64::try_from(rollout_ordinal).map_err(|_| invalid_cursor("negative rollout ordinal"))?;
    serde_json::to_string(&HistoryCursor {
        requested_thread_id,
        rollout_ordinal,
        include_anchor,
        scope,
    })
    .map_err(super::thread_history_error)
}

pub(super) fn stored_status(name: &str) -> ThreadStoreResult<StoredTurnStatus> {
    Ok(match name {
        "completed" => StoredTurnStatus::Completed,
        "interrupted" => StoredTurnStatus::Interrupted,
        "failed" => StoredTurnStatus::Failed,
        "inProgress" => StoredTurnStatus::InProgress,
        status => {
            return Err(ThreadStoreError::Internal {
                message: format!("unknown stored turn status: {status}"),
            });
        }
    })
}

pub(super) fn stored_turn_row(
    rollout: ThreadId,
    row: sqlx::sqlite::SqliteRow,
) -> ThreadStoreResult<StoredTurnRow> {
    let status = stored_status(&row.try_get::<String, _>("status")?)?;
    let error_json = row.try_get::<Option<String>, _>("error_json")?;
    let error = error_json
        .as_deref()
        .map(serde_json::from_str)
        .transpose()
        .map_err(super::thread_history_error)?;
    Ok(StoredTurnRow {
        metadata_source: row
            .try_get::<Option<i64>, _>("metadata_position")?
            .map(|position| (rollout, position)),
        position: RolloutHistoryPosition {
            rollout_ordinal: row.try_get("rollout_ordinal")?,
        },
        turn_id: row.try_get("turn_id")?,
        client_turn_id: row.try_get("client_turn_id")?,
        root_turn_id: row.try_get("root_turn_id")?,
        status,
        error,
        started_at: row.try_get("started_at")?,
        completed_at: row.try_get("completed_at")?,
        duration_ms: row.try_get("duration_ms")?,
        first_user_item_id: row.try_get("first_user_item_id")?,
        final_agent_item_id: row.try_get("final_agent_item_id")?,
        summary_items: Vec::new(),
    })
}

impl StoredSummaryColumns {
    pub(super) fn into_stored_items(self) -> ThreadStoreResult<Vec<StoredThreadItem>> {
        let mut summary_items = [
            StoredSummaryItemColumns {
                turn_id: self.summary_first_user_turn_id,
                item_id: self.summary_first_user_item_id,
                rollout_ordinal: self.summary_first_user_rollout_ordinal,
                updated_at_ordinal: self.summary_first_user_updated_at_ordinal,
                created_at_ms: self.summary_first_user_created_at_ms,
                started_at_ms: self.summary_first_user_started_at_ms,
                completed_at_ms: self.summary_first_user_completed_at_ms,
                item_json: self.summary_first_user_item_json,
            }
            .into_stored_item()?,
            StoredSummaryItemColumns {
                turn_id: self.summary_final_agent_turn_id,
                item_id: self.summary_final_agent_item_id,
                rollout_ordinal: self.summary_final_agent_rollout_ordinal,
                updated_at_ordinal: self.summary_final_agent_updated_at_ordinal,
                created_at_ms: self.summary_final_agent_created_at_ms,
                started_at_ms: self.summary_final_agent_started_at_ms,
                completed_at_ms: self.summary_final_agent_completed_at_ms,
                item_json: self.summary_final_agent_item_json,
            }
            .into_stored_item()?,
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
        summary_items.sort_by_key(|(rollout_ordinal, _)| *rollout_ordinal);
        Ok(summary_items.into_iter().map(|(_, item)| item).collect())
    }
}

impl StoredSummaryItemColumns {
    fn into_stored_item(self) -> ThreadStoreResult<Option<(i64, StoredThreadItem)>> {
        let Some(item_id) = self.item_id else {
            return Ok(None);
        };
        let (
            Some(turn_id),
            Some(rollout_ordinal),
            Some(updated_at_ordinal),
            Some(created_at_ms),
            Some(item_json),
        ) = (
            self.turn_id,
            self.rollout_ordinal,
            self.updated_at_ordinal,
            self.created_at_ms,
            self.item_json,
        )
        else {
            return Err(ThreadStoreError::Internal {
                message: "stored summary item is missing joined columns".to_string(),
            });
        };
        Ok(Some((
            rollout_ordinal,
            StoredThreadItem {
                message_text_deferred: false,
                turn_id,
                item_id,
                updated_at_ordinal: stored_updated_at_ordinal(updated_at_ordinal)?,
                created_at_ms,
                started_at_ms: self.started_at_ms,
                completed_at_ms: self.completed_at_ms,
                payload: serde_json::from_str(&item_json).map_err(super::thread_history_error)?,
            },
        )))
    }
}

pub(super) fn stored_thread_item_row(
    row: sqlx::sqlite::SqliteRow,
) -> ThreadStoreResult<StoredThreadItemRow> {
    let rollout_ordinal = row.try_get::<i64, _>("rollout_ordinal")?;
    if rollout_ordinal < 0 {
        return Err(ThreadStoreError::Internal {
            message: format!("invalid stored item rollout ordinal: {rollout_ordinal}"),
        });
    }
    Ok(StoredThreadItemRow {
        position: RolloutHistoryPosition { rollout_ordinal },
        item: stored_thread_item(row)?,
    })
}

fn stored_thread_item(row: sqlx::sqlite::SqliteRow) -> ThreadStoreResult<StoredThreadItem> {
    let updated_at_ordinal = stored_updated_at_ordinal(row.try_get("updated_at_ordinal")?)?;
    Ok(StoredThreadItem {
        message_text_deferred: false,
        turn_id: row.try_get("turn_id")?,
        item_id: row.try_get("item_id")?,
        updated_at_ordinal,
        created_at_ms: row.try_get("created_at_ms")?,
        started_at_ms: row.try_get("started_at_ms")?,
        completed_at_ms: row.try_get("completed_at_ms")?,
        payload: serde_json::from_str(row.try_get::<&str, _>("item_json")?)
            .map_err(super::thread_history_error)?,
    })
}

fn stored_updated_at_ordinal(updated_at_ordinal: i64) -> ThreadStoreResult<u64> {
    u64::try_from(updated_at_ordinal).map_err(|_| ThreadStoreError::Internal {
        message: format!("invalid stored item updated-at ordinal: {updated_at_ordinal}"),
    })
}

pub(super) fn invalid_cursor(cursor: &str) -> ThreadStoreError {
    ThreadStoreError::InvalidRequest {
        message: format!("invalid cursor: {cursor}"),
    }
}
