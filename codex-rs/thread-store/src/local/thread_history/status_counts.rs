use codex_app_server_protocol::ThreadTurnErrorFilter;
use codex_app_server_protocol::ThreadTurnStartRange;
use codex_app_server_protocol::ThreadTurnsCountByStatusResponse;
use codex_app_server_protocol::TurnStatus;
use codex_protocol::ThreadId;
use sqlx::QueryBuilder;
use sqlx::Sqlite;
use sqlx::SqliteConnection;

use super::super::LocalThreadStore;
use super::super::rollout_lineage::LineageWalk;
use super::super::thread_history_materialization::materialize_missing;
use super::page_segments::PageSegment;
use super::page_segments::PageSegments;
use super::read::prepare_paginated_read;
use super::read::stored_status;
use super::segment_paging::push_turn_start_range;
use super::segment_paging::push_visible_turns;
use super::sqlite_integer;
use super::turn_status;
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
        limit: u64,
        running_for_newest: impl FnOnce((String, TurnStatus)) -> Fut + Clone,
    ) -> ThreadStoreResult<ThreadTurnsCountByStatusResponse>
    where
        Fut: Future<Output = Option<String>>,
    {
        self.with_history_recovery(|| async {
            prepare_paginated_read(
                self,
                thread_id,
                /*include_archived*/ true,
                "count_turns_by_status",
                /*project_unindexed*/ true,
            )
            .await?;
            if limit == 0 {
                return Ok(Default::default());
            }
            let mut lineage = LineageWalk::for_history_page(self, thread_id);
            let Some((leaf, _)) = lineage.at_depth(0).await? else {
                return Ok(Default::default());
            };
            materialize_missing(self, leaf).await?;
            let mut prepared_depth = 0;
            loop {
                let mut db = self.thread_history_db().await?.begin().await?;
                let result = CountSnapshot::read(
                    &mut db,
                    &mut lineage,
                    prepared_depth,
                    direction,
                    filter,
                    limit,
                    running_for_newest.clone(),
                )
                .await?;
                db.commit().await?;
                match result {
                    CountSnapshot::Complete(counts) => return Ok(counts),
                    CountSnapshot::MissingPrefix(depth) => {
                        // A read snapshot cannot see rows projected after it began.
                        let last = if direction == SortDirection::Asc || limit == u64::MAX {
                            lineage.resolve_all().await?.len() - 1
                        } else {
                            depth
                        };
                        for depth in depth..=last {
                            let (segment, _) =
                                lineage.at_depth(depth).await?.expect("resolved ancestor");
                            materialize_missing(self, segment).await?;
                        }
                        prepared_depth = last;
                    }
                }
            }
        })
        .await
    }
}

enum CountSnapshot {
    Complete(ThreadTurnsCountByStatusResponse),
    MissingPrefix(usize),
}

async fn first_missing_prefix(
    db: &mut SqliteConnection,
    range: &PageSegment<'_>,
    ready_depth: &mut usize,
) -> ThreadStoreResult<Option<usize>> {
    if range.newer.len() <= *ready_depth {
        return Ok(None);
    }
    // Each newer segment can shadow a turn in this range, even on a one-row page.
    for ancestor in range.newer[*ready_depth + 1..]
        .iter()
        .chain([range.segment])
    {
        let end = ancestor.end.expect("inherited segment has a cutoff");
        let ready: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM thread_history_projection_state
                           WHERE thread_id = ? AND next_rollout_byte_offset >= ?)",
        )
        .bind(end.thread_id.to_string())
        .bind(sqlite_integer(end.end_byte_offset, "rollout byte offset")?)
        .fetch_one(&mut *db)
        .await?;
        if !ready {
            return Ok(Some(*ready_depth + 1));
        }
        *ready_depth += 1;
    }
    Ok(None)
}

impl CountSnapshot {
    async fn read<Fut>(
        db: &mut SqliteConnection,
        lineage: &mut LineageWalk<'_>,
        mut ready_depth: usize,
        direction: SortDirection,
        filter: &ThreadTurnErrorFilter,
        mut remaining: u64,
        running_for_newest: impl FnOnce((String, TurnStatus)) -> Fut,
    ) -> ThreadStoreResult<CountSnapshot>
    where
        Fut: Future<Output = Option<String>>,
    {
        let mut counts = ThreadTurnsCountByStatusResponse::default();
        let mut newest = None;
        let mut head = PageSegments::from_cursor(lineage, SortDirection::Desc, None).await?;
        while let Some(range) = head.next().await? {
            if let Some(depth) = first_missing_prefix(db, &range, &mut ready_depth).await? {
                return Ok(CountSnapshot::MissingPrefix(depth));
            }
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
            return Ok(CountSnapshot::Complete(counts));
        };
        let running = running_for_newest(newest).await;
        let range = ThreadTurnStartRange {
            since: filter.started_since,
            before: filter.started_before,
        };
        let mut segments = PageSegments::from_cursor(lineage, direction, None).await?;
        while let Some(segment) = segments.next().await? {
            if let Some(depth) = first_missing_prefix(db, &segment, &mut ready_depth).await? {
                return Ok(CountSnapshot::MissingPrefix(depth));
            }
            let mut query = QueryBuilder::<Sqlite>::new(
                "WITH headers AS (
                    SELECT rollout_ordinal, turn_id, status, started_at, duration_ms,
                        CASE
                            WHEN typeof(started_at) NOT IN ('integer', 'null')
                              OR typeof(duration_ms) NOT IN ('integer', 'null')
                              OR status NOT IN ('completed', 'interrupted', 'inProgress', 'failed')
                                THEN NULL
                            WHEN status = 'inProgress' AND turn_id IS NOT ",
            );
            query
                .push_bind(running.as_deref())
                .push(" THEN 'interrupted' ELSE status END AS outcome");
            push_visible_turns(&mut query, segment.segment, segment.newer)?;
            push_turn_start_range(&mut query, range);
            query.push("), selected AS (SELECT * FROM headers WHERE outcome IS NULL OR (TRUE");
            if !filter.statuses.is_empty() {
                query.push(" AND outcome IN (");
                let mut statuses = query.separated(", ");
                for value in [
                    TurnStatus::Completed,
                    TurnStatus::Interrupted,
                    TurnStatus::InProgress,
                    TurnStatus::Failed,
                ] {
                    if filter.statuses.contains(&value) {
                        statuses.push_bind(turn_status(&value));
                    }
                }
                query.push(")");
            }
            if let Some(minimum) = filter.min_duration_ms {
                query.push(" AND duration_ms >= ").push_bind(minimum);
            }
            if let Some(maximum) = filter.max_duration_ms {
                query.push(" AND duration_ms <= ").push_bind(maximum);
            }
            query.push(")");
            if let Ok(limit) = i64::try_from(remaining) {
                query
                    .push(match direction {
                        SortDirection::Asc => " ORDER BY rollout_ordinal ASC LIMIT ",
                        SortDirection::Desc => " ORDER BY rollout_ordinal DESC LIMIT ",
                    })
                    .push_bind(limit);
            }
            // SQLite returns the row at the single MIN/MAX for each group. The NULL
            // group carries the first invalid header in scan order through the usual decoder.
            query
                .push(") SELECT turn_id = '', turn_id IS ")
                .push_bind(running.as_deref())
                .push(", status, started_at, duration_ms, COUNT(*), ")
                .push(match direction {
                    SortDirection::Asc => "MIN(rollout_ordinal)",
                    SortDirection::Desc => "MAX(rollout_ordinal)",
                })
                .push(" FROM selected GROUP BY CASE WHEN turn_id != '' THEN outcome END");
            let groups = query
                .build_query_as::<(bool, bool, String, Option<i64>, Option<i64>, u64)>()
                .fetch_all(&mut *db)
                .await?;
            for (empty_id, is_running, status, _started_at, _duration_ms, count) in groups {
                let mut status = stored_status(&status)?.into();
                if empty_id {
                    return Err(ThreadStoreError::Internal {
                        message: "empty saved turn ID".to_owned(),
                    });
                }
                if status == TurnStatus::InProgress && !is_running {
                    status = TurnStatus::Interrupted;
                }
                match status {
                    TurnStatus::Completed => counts.completed += count,
                    TurnStatus::Failed => counts.failed += count,
                    TurnStatus::Interrupted => counts.interrupted += count,
                    TurnStatus::InProgress => counts.in_progress += count,
                }
                remaining -= count;
            }
            if remaining == 0 {
                return Ok(CountSnapshot::Complete(counts));
            }
        }
        Ok(CountSnapshot::Complete(counts))
    }
}
