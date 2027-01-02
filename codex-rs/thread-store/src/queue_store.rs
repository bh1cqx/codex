use std::fmt::Display;
use std::future::Future;

use codex_protocol::ThreadId;
use codex_rollout::StateDbHandle;
use codex_state::QueuedUserSubmissionRecord;
use codex_state::SqliteQueueStore;

use crate::MAX_QUEUE_ITEMS;
use crate::ThreadStoreError;
use crate::ThreadStoreFuture;

/// Storage-neutral persistence for ordered, thread-scoped user messages.
pub trait QueueStore: Send + Sync {
    /// Return a stable revision that changes when another connection updates the queue.
    fn change_version(&self) -> ThreadStoreFuture<'_, i64>;

    /// Return changed, loaded thread IDs and their durable revisions after `revision`.
    fn changes_since<'a>(
        &'a self,
        revision: i64,
        thread_ids: &'a [ThreadId],
    ) -> ThreadStoreFuture<'a, Vec<(ThreadId, i64)>>;

    fn enqueue(
        &self,
        thread_id: ThreadId,
        payload: String,
    ) -> ThreadStoreFuture<'_, QueuedUserSubmissionRecord>;

    /// Reuse a pending drain submission with this ID, including retries on a healthy successor.
    fn enqueue_with_client_id(
        &self,
        thread_id: ThreadId,
        _client_id: String,
        payload: String,
        recover_after_drain: bool,
    ) -> ThreadStoreFuture<'_, QueuedUserSubmissionRecord> {
        if recover_after_drain {
            Box::pin(async {
                Err(ThreadStoreError::InvalidRequest {
                    message: "queue recovery is unavailable".to_string(),
                })
            })
        } else {
            self.enqueue(thread_id, payload)
        }
    }

    fn list_page(
        &self,
        thread_id: ThreadId,
        offset: usize,
        limit: usize,
    ) -> ThreadStoreFuture<'_, Vec<QueuedUserSubmissionRecord>>;

    /// Return up to `limit` submissions and whether another follows them.
    fn list_page_with_more(
        &self,
        thread_id: ThreadId,
        offset: usize,
        limit: usize,
    ) -> ThreadStoreFuture<'_, (Vec<QueuedUserSubmissionRecord>, bool)> {
        Box::pin(async move {
            let mut items = self
                .list_page(thread_id, offset, limit.saturating_add(1))
                .await?;
            let has_more = limit != 0 && items.len() > limit;
            items.truncate(limit);
            Ok((items, has_more))
        })
    }

    /// Return IDs in queue order and whether another follows the page.
    fn list_ids_page(
        &self,
        thread_id: ThreadId,
        offset: usize,
        limit: usize,
    ) -> ThreadStoreFuture<'_, (Vec<String>, bool)> {
        Box::pin(async move {
            let (rows, has_more) = self.list_page_with_more(thread_id, offset, limit).await?;
            Ok((rows.into_iter().map(|row| row.id).collect(), has_more))
        })
    }

    /// Read one queued submission belonging to this thread.
    fn get<'a>(
        &'a self,
        thread_id: ThreadId,
        item_id: &'a str,
    ) -> ThreadStoreFuture<'a, Option<QueuedUserSubmissionRecord>> {
        Box::pin(async move {
            Ok(self
                .list_page(thread_id, 0, MAX_QUEUE_ITEMS)
                .await?
                .into_iter()
                .find(|item| item.id == item_id))
        })
    }

    fn update(
        &self,
        thread_id: ThreadId,
        item_id: String,
        payload: String,
    ) -> ThreadStoreFuture<'_, Option<QueuedUserSubmissionRecord>>;

    fn supports_expected_input(&self) -> bool {
        false
    }

    /// Replace this item only if its exact persisted payload still matches.
    fn update_if_matches(
        &self,
        _thread_id: ThreadId,
        _item_id: String,
        _payload: String,
        _expected_payload: String,
    ) -> ThreadStoreFuture<'_, Option<QueuedUserSubmissionRecord>> {
        Box::pin(async {
            Err(ThreadStoreError::InvalidRequest {
                message: "conditional queue updates are unavailable".to_string(),
            })
        })
    }

    fn delete(&self, thread_id: ThreadId, item_id: String) -> ThreadStoreFuture<'_, bool>;

    /// Atomically replace queue order with every current item ID exactly once.
    ///
    /// Returns [`ThreadStoreError::InvalidRequest`] when `item_ids` is not a
    /// permutation of the complete queue.
    fn reorder(&self, thread_id: ThreadId, item_ids: Vec<String>) -> ThreadStoreFuture<'_, ()>;
}

/// Adapts the local state runtime to the shared queue-storage interface.
#[derive(Clone)]
pub struct LocalQueueStore {
    state_db: StateDbHandle,
}

impl LocalQueueStore {
    pub fn new(state_db: StateDbHandle) -> Self {
        Self { state_db }
    }

    fn queue(&self) -> &SqliteQueueStore {
        self.state_db.thread_queue()
    }
}

fn queue_future<'a, T, E>(
    future: impl Future<Output = Result<T, E>> + Send + 'a,
) -> ThreadStoreFuture<'a, T>
where
    T: Send + 'a,
    E: Display + Send + 'a,
{
    Box::pin(async move {
        future.await.map_err(|error| ThreadStoreError::Internal {
            message: format!("queue storage failed: {error}"),
        })
    })
}

fn enqueue_local<'a>(
    queue: &'a SqliteQueueStore,
    thread_id: ThreadId,
    payload: String,
    client_id: Option<String>,
    recover_after_drain: bool,
) -> ThreadStoreFuture<'a, QueuedUserSubmissionRecord> {
    Box::pin(async move {
        queue
            .enqueue_with_recovery(
                thread_id,
                &payload,
                client_id.as_deref(),
                recover_after_drain,
            )
            .await
            .map_err(|error| match error.downcast_ref::<sqlx::Error>() {
                Some(sqlx::Error::RowNotFound) => ThreadStoreError::InvalidRequest {
                    message: format!(
                        "queue cannot contain more than {MAX_QUEUE_ITEMS} submissions"
                    ),
                },
                _ => ThreadStoreError::Internal {
                    message: format!("queue storage failed: {error}"),
                },
            })
    })
}

impl QueueStore for LocalQueueStore {
    fn change_version(&self) -> ThreadStoreFuture<'_, i64> {
        queue_future(self.queue().change_version())
    }

    fn changes_since<'a>(
        &'a self,
        revision: i64,
        thread_ids: &'a [ThreadId],
    ) -> ThreadStoreFuture<'a, Vec<(ThreadId, i64)>> {
        queue_future(self.queue().changes_since(revision, thread_ids))
    }

    fn enqueue(
        &self,
        thread_id: ThreadId,
        payload: String,
    ) -> ThreadStoreFuture<'_, QueuedUserSubmissionRecord> {
        enqueue_local(self.queue(), thread_id, payload, None, false)
    }

    fn enqueue_with_client_id(
        &self,
        thread_id: ThreadId,
        client_id: String,
        payload: String,
        recover_after_drain: bool,
    ) -> ThreadStoreFuture<'_, QueuedUserSubmissionRecord> {
        enqueue_local(
            self.queue(),
            thread_id,
            payload,
            Some(client_id),
            recover_after_drain,
        )
    }

    fn list_page(
        &self,
        thread_id: ThreadId,
        offset: usize,
        limit: usize,
    ) -> ThreadStoreFuture<'_, Vec<QueuedUserSubmissionRecord>> {
        queue_future(self.queue().list_page(thread_id, offset, limit))
    }

    fn list_page_with_more(
        &self,
        thread_id: ThreadId,
        offset: usize,
        limit: usize,
    ) -> ThreadStoreFuture<'_, (Vec<QueuedUserSubmissionRecord>, bool)> {
        queue_future(self.queue().list_page_with_more(thread_id, offset, limit))
    }

    fn list_ids_page(
        &self,
        thread_id: ThreadId,
        offset: usize,
        limit: usize,
    ) -> ThreadStoreFuture<'_, (Vec<String>, bool)> {
        queue_future(self.queue().list_ids_page(thread_id, offset, limit))
    }

    fn get<'a>(
        &'a self,
        thread_id: ThreadId,
        item_id: &'a str,
    ) -> ThreadStoreFuture<'a, Option<QueuedUserSubmissionRecord>> {
        queue_future(self.queue().get(thread_id, item_id))
    }

    fn update(
        &self,
        thread_id: ThreadId,
        item_id: String,
        payload: String,
    ) -> ThreadStoreFuture<'_, Option<QueuedUserSubmissionRecord>> {
        queue_future(async move { self.queue().update(thread_id, &item_id, &payload).await })
    }

    fn supports_expected_input(&self) -> bool {
        true
    }

    fn update_if_matches(
        &self,
        thread_id: ThreadId,
        item_id: String,
        payload: String,
        expected_payload: String,
    ) -> ThreadStoreFuture<'_, Option<QueuedUserSubmissionRecord>> {
        queue_future(async move {
            self.queue()
                .update_if_matches(thread_id, &item_id, &payload, Some(&expected_payload))
                .await
        })
    }

    fn delete(&self, thread_id: ThreadId, item_id: String) -> ThreadStoreFuture<'_, bool> {
        queue_future(async move { self.queue().delete(thread_id, &item_id).await })
    }

    fn reorder(&self, thread_id: ThreadId, item_ids: Vec<String>) -> ThreadStoreFuture<'_, ()> {
        Box::pin(async move {
            self.queue()
                .reorder(thread_id, &item_ids)
                .await
                .map_err(|error| match error.downcast_ref::<std::io::Error>() {
                    Some(error) if error.kind() == std::io::ErrorKind::InvalidInput => {
                        ThreadStoreError::InvalidRequest {
                            message: error.to_string(),
                        }
                    }
                    _ => ThreadStoreError::Internal {
                        message: format!("queue storage failed: {error}"),
                    },
                })
        })
    }
}
