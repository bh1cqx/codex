//! Count verified catalog membership without resolving display labels.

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
        let parent_text = parent.to_string();
        let mut cursors = HashSet::new();
        while ids.len() < maximum {
            let (page, next) = self
                .list_threads_common(
                    (maximum - ids.len()).min(THREAD_LIST_MAX_LIMIT),
                    cursor,
                    sort_key,
                    sort_direction,
                    filters,
                    |stored| (stored.attached_to_thread_id == Some(parent)).then_some(stored),
                )
                .await?;
            let mut candidates = Vec::new();
            for stored in page {
                let child = stored.thread_id;
                let source = stored.thread_source.as_ref().map(|s| s.as_str());
                if source == Some(codex_protocol::protocol::ThreadSource::TUI_SIDE_CHAT) {
                    if status.is_none() {
                        ids.insert(child);
                    } else {
                        candidates.push(stored);
                    }
                } else if source.is_none() {
                    // Legacy catalog rows can omit the side-chat origin.
                    let read = self
                        .thread_read_response_inner(ThreadReadParams {
                            thread_id: child.to_string(),
                            include_turns: false,
                        })
                        .await?;
                    let thread = read.thread;
                    if thread.id == child.to_string()
                        && !thread.ephemeral
                        && thread.attached_to_thread_id.as_deref() == Some(parent_text.as_str())
                        && matches!(&thread.thread_source,Some(codex_app_server_protocol::ThreadSource::Feature(kind)) if kind==codex_protocol::protocol::ThreadSource::TUI_SIDE_CHAT)
                        && side_count_status(status, &thread.status)
                    {
                        ids.insert(child);
                    }
                }
            }
            if !candidates.is_empty() {
                let mut rows = Vec::with_capacity(candidates.len());
                for stored in candidates {
                    let id = stored.thread_id;
                    let thread = thread_from_stored_thread(
                        stored,
                        &self.config.model_provider_id,
                        &self.config.cwd,
                    )?
                    .0;
                    rows.push((id, thread));
                }
                enrich_loaded_threads(
                    &self.thread_manager,
                    &self.thread_watch_manager,
                    &mut rows,
                    |(_, thread)| thread,
                )
                .await;
                ids.extend(rows.into_iter().filter_map(|(id, thread)| {
                    side_count_status(status, &thread.status).then_some(id)
                }));
            }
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
