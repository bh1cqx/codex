//! Read verified side-chat IDs and counts without resolving display labels.

use super::*;

impl ThreadRequestProcessor {
    pub(super) async fn count_saved_side_rows(
        &self,
        parent: ThreadId,
        status: Option<codex_app_server_protocol::SideChatCountStatus>,
        maximum: usize,
        sort_key: StoreThreadSortKey,
        sort_direction: SortDirection,
        filters: &ThreadListFilters,
    ) -> Result<usize, JSONRPCErrorError> {
        let mut ids = HashSet::new();
        let mut cursor = None;
        let mut cursors = HashSet::new();
        while ids.len() < maximum {
            let (page, next) = self
                .saved_side_id_page(
                    parent,
                    status,
                    (maximum - ids.len()).min(THREAD_LIST_MAX_LIMIT),
                    cursor,
                    sort_key,
                    sort_direction,
                    filters,
                )
                .await?;
            ids.extend(page);
            let Some(next) = next else { break };
            if next.is_empty() || !cursors.insert(next.clone()) {
                return Err(internal_error(
                    "side chat count returned an empty or repeated cursor",
                ));
            }
            cursor = Some(next);
        }
        Ok(ids.len())
    }
    pub(super) async fn saved_side_id_page(
        &self,
        parent: ThreadId,
        status: Option<codex_app_server_protocol::SideChatCountStatus>,
        size: usize,
        cursor: Option<String>,
        sort_key: StoreThreadSortKey,
        sort_direction: SortDirection,
        filters: &ThreadListFilters,
    ) -> Result<(Vec<ThreadId>, Option<String>), JSONRPCErrorError> {
        let (page, next) = self
            .list_threads_common(size, cursor, sort_key, sort_direction, filters, |stored| {
                (stored.attached_to_thread_id == Some(parent)).then_some(stored)
            })
            .await?;
        let parent_text = parent.to_string();
        let mut ids = Vec::with_capacity(page.len());
        let mut live_rows = Vec::new();
        for stored in page {
            let child = stored.thread_id;
            let source = stored.thread_source.as_ref().map(|s| s.as_str());
            if source == Some(codex_protocol::protocol::ThreadSource::TUI_SIDE_CHAT) {
                if status.is_some() {
                    let thread = thread_from_stored_thread(
                        stored,
                        &self.config.model_provider_id,
                        &self.config.cwd,
                    )?
                    .0;
                    live_rows.push((ids.len(), thread));
                }
                ids.push(Some(child));
            } else if source.is_none() {
                // Legacy catalog rows can omit the side-chat origin.
                let thread = self
                    .thread_read_response_inner(ThreadReadParams {
                        thread_id: child.to_string(),
                        include_turns: false,
                    })
                    .await?
                    .thread;
                if thread.id == child.to_string()
                    && !thread.ephemeral
                    && thread.attached_to_thread_id.as_deref() == Some(parent_text.as_str())
                    && matches!(&thread.thread_source,Some(codex_app_server_protocol::ThreadSource::Feature(kind)) if kind==codex_protocol::protocol::ThreadSource::TUI_SIDE_CHAT)
                    && side_count_status(status, &thread.status)
                {
                    ids.push(Some(child));
                }
            }
        }
        if !live_rows.is_empty() {
            enrich_loaded_threads(
                &self.thread_manager,
                &self.thread_watch_manager,
                &mut live_rows,
                |(_, thread)| thread,
            )
            .await;
            for (index, thread) in live_rows {
                if !side_count_status(status, &thread.status) {
                    ids[index] = None;
                }
            }
        }
        Ok((ids.into_iter().flatten().collect(), next))
    }
}

fn side_count_status(
    filter: Option<codex_app_server_protocol::SideChatCountStatus>,
    status: &ThreadStatus,
) -> bool {
    use codex_app_server_protocol::SideChatCountStatus;
    match filter {
        None => true,
        Some(SideChatCountStatus::Working) => matches!(status, ThreadStatus::Active { .. }),
        Some(SideChatCountStatus::Idle) => *status == ThreadStatus::Idle,
    }
}
