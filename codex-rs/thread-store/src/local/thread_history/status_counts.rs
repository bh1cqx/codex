use codex_app_server_protocol::ThreadTurnErrorFilter;
use codex_app_server_protocol::ThreadTurnStartRange;
use codex_app_server_protocol::ThreadTurnsCountByStatusResponse;
use codex_app_server_protocol::TurnStatus;
use codex_protocol::ThreadId;
use futures::TryStreamExt;
use sqlx::QueryBuilder;
use sqlx::Sqlite;

use super::super::LocalThreadStore;
use super::super::rollout_lineage::LineageWalk;
use super::page_segments::PageSegments;
use super::read::prepare_paginated_read;
use super::read::stored_status;
use super::segment_paging::push_turn_start_range;
use super::segment_paging::push_visible_turns;
use crate::SortDirection;
use crate::ThreadStoreError;
use crate::ThreadStoreResult;

impl LocalThreadStore {
    /// Count visible turn attempts from one SQLite snapshot, including inherited rows.
    pub async fn count_turns_by_status<Fut>(
        &self,
        thread_id: ThreadId,
        direction: SortDirection,
        filter: &ThreadTurnErrorFilter,
        mut remaining: u64,
        running_for_newest: impl FnOnce((String, TurnStatus)) -> Fut,
    ) -> ThreadStoreResult<ThreadTurnsCountByStatusResponse>
    where
        Fut: Future<Output = Option<String>>,
    {
        prepare_paginated_read(
            self,
            thread_id,
            /*include_archived*/ true,
            "count_turns_by_status",
            /*project_unindexed*/ true,
        )
        .await?;
        let pool = self.thread_history_db().await?;
        let mut lineage = LineageWalk::for_history_page(self, thread_id);
        let mut counts = ThreadTurnsCountByStatusResponse::default();
        // The first lookup can refresh the leaf's index in rollback-journal mode.
        if remaining == 0 || lineage.at_depth(0).await?.is_none() {
            return Ok(counts);
        }

        let mut db = pool.begin().await?;
        let mut newest = None;
        let mut head = PageSegments::from_cursor(&mut lineage, SortDirection::Desc, None).await?;
        while let Some(range) = head.next().await? {
            let mut query = QueryBuilder::<Sqlite>::new("SELECT turn_id, status");
            push_visible_turns(&mut query, range.segment, range.newer)?;
            query.push(" ORDER BY rollout_ordinal DESC LIMIT 1");
            if let Some((id, status)) = query
                .build_query_as::<(String, String)>()
                .fetch_optional(&mut *db)
                .await?
            {
                newest = Some((id, stored_status(&status)?.into()));
                break;
            }
        }
        let Some(newest) = newest else {
            return Ok(counts);
        };
        let running = running_for_newest(newest).await;
        let range = ThreadTurnStartRange {
            since: filter.started_since,
            before: filter.started_before,
        };
        let mut segments = PageSegments::from_cursor(&mut lineage, direction, None).await?;
        while let Some(segment) = segments.next().await? {
            let mut query = QueryBuilder::<Sqlite>::new("SELECT turn_id = '', turn_id IS ");
            query
                .push_bind(running.as_deref())
                .push(", status, started_at, duration_ms");
            push_visible_turns(&mut query, segment.segment, segment.newer)?;
            push_turn_start_range(&mut query, range);
            query.push(match direction {
                SortDirection::Asc => " ORDER BY rollout_ordinal ASC",
                SortDirection::Desc => " ORDER BY rollout_ordinal DESC",
            });
            let statement =
                query.build_query_as::<(bool, bool, String, Option<i64>, Option<i64>)>();
            let mut rows = statement.fetch(&mut *db);
            while let Some((empty_id, is_running, status, started_at, duration_ms)) =
                rows.try_next().await?
            {
                let mut status = stored_status(&status)?.into();
                if status == TurnStatus::InProgress && !is_running {
                    status = TurnStatus::Interrupted;
                }
                if filter.matches(&status, started_at, duration_ms) {
                    if empty_id {
                        return Err(ThreadStoreError::Internal {
                            message: "empty saved turn ID".to_owned(),
                        });
                    }
                    counts.add_turn(&status);
                    remaining -= 1;
                    if remaining == 0 {
                        return Ok(counts);
                    }
                }
            }
        }
        db.commit().await?;
        Ok(counts)
    }
}
