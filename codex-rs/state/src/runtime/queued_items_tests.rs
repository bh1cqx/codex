use super::*;
use crate::migrations::QUEUE_MIGRATOR;
use crate::runtime::test_support::test_thread_metadata;
use crate::runtime::test_support::unique_temp_dir;
use codex_utils_absolute_path::test_support::PathExt;
use pretty_assertions::assert_eq;
use sqlx::migrate::Migrator;
use std::borrow::Cow;

async fn runtime_with_thread() -> (Arc<StateRuntime>, ThreadId) {
    let home = unique_temp_dir();
    let runtime = StateRuntime::init(
        crate::SqliteConfig::new_for_testing(home.as_path().abs()),
        "test-provider".to_string(),
    )
    .await
    .expect("state runtime");
    let thread_id = ThreadId::new();
    let metadata = test_thread_metadata(home.as_path(), thread_id, home.clone());
    runtime.upsert_thread(&metadata).await.unwrap();
    (runtime, thread_id)
}

#[tokio::test]
async fn competing_runtimes_preserve_fifo_queue_order() {
    let (runtime, thread_id) = runtime_with_thread().await;
    let other = StateRuntime::init(runtime.sqlite().clone(), "test-provider".to_string())
        .await
        .unwrap();
    let queue = runtime.thread_queue();
    let other_queue = other.thread_queue();
    let (first, second) = tokio::join!(
        queue.enqueue(thread_id, r#"{"first":true}"#),
        other_queue.enqueue(thread_id, r#"{"second":true}"#),
    );
    let mut expected = vec![first.unwrap(), second.unwrap()];
    expected.sort_by(|first, second| first.id.cmp(&second.id));
    let mut actual = queue
        .list_page(thread_id, /*offset*/ 0, /*limit*/ 2)
        .await
        .unwrap();
    actual.sort_by(|first, second| first.id.cmp(&second.id));
    assert_eq!(expected, actual);
}

#[tokio::test]
async fn migrating_existing_queue_backfills_thread_revisions() {
    let home = unique_temp_dir();
    tokio::fs::create_dir_all(&home).await.unwrap();
    let sqlite = crate::SqliteConfig::new_for_testing(home.as_path().abs());
    let queue_path = sqlite.queue_db_path();
    let old_queue_migrator = Migrator {
        migrations: Cow::Owned(vec![QUEUE_MIGRATOR.migrations[0].clone()]),
        ignore_missing: false,
        locking: true,
        no_tx: false,
        table_name: QUEUE_MIGRATOR.table_name.clone(),
        create_schemas: QUEUE_MIGRATOR.create_schemas.clone(),
    };
    let pool = sqlite.open_read_write_pool(&queue_path).await.unwrap();
    old_queue_migrator.run(&pool).await.unwrap();

    let thread_id = ThreadId::new();
    let queued = QueuedUserSubmissionRecord {
        id: Uuid::now_v7().to_string(),
        thread_id,
        payload: r#"{"existing":true}"#.to_string(),
    };
    sqlx::query(
        "INSERT INTO queued_items
         (id, thread_id, payload_json, queue_order, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, 0, 0, 0)",
    )
    .bind(&queued.id)
    .bind(thread_id.to_string())
    .bind(&queued.payload)
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;

    let runtime = StateRuntime::init(sqlite, "test-provider".to_string())
        .await
        .unwrap();
    let queue = runtime.thread_queue();
    assert_eq!(
        vec![(thread_id, 1)],
        queue
            .changes_since(/*revision*/ 0, &[thread_id])
            .await
            .unwrap()
    );
    assert_eq!(
        vec![queued],
        queue
            .list_page(thread_id, /*offset*/ 0, /*limit*/ 1)
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn queue_revisions_identify_changed_threads_after_updates_and_deletions() {
    let (runtime, thread_id) = runtime_with_thread().await;
    let queue = runtime.thread_queue();
    let first = queue.enqueue(thread_id, r#"{"first":true}"#).await.unwrap();
    let first_revision = queue
        .changes_since(/*revision*/ 0, &[thread_id])
        .await
        .unwrap()[0]
        .1;
    queue
        .update(thread_id, &first.id, r#"{"updated":true}"#)
        .await
        .unwrap();
    let updated_revision = queue
        .changes_since(first_revision, &[thread_id])
        .await
        .unwrap()[0]
        .1;
    let other_thread_id = ThreadId::new();
    queue
        .enqueue(other_thread_id, r#"{"other":true}"#)
        .await
        .unwrap();
    let newly_loaded_changes = queue
        .changes_since(/*revision*/ 0, &[other_thread_id])
        .await
        .unwrap();
    assert_eq!(
        vec![(thread_id, updated_revision), newly_loaded_changes[0]],
        queue
            .changes_since(first_revision, &[thread_id, other_thread_id])
            .await
            .unwrap()
    );
    assert!(queue.delete(thread_id, &first.id).await.unwrap());
    assert!(
        queue
            .changes_since(updated_revision, &[thread_id])
            .await
            .unwrap()
            .iter()
            .any(|(changed_thread, _)| *changed_thread == thread_id)
    );
}

#[tokio::test]
async fn fifo_dispatch_preserves_edits_reordering_and_pagination() {
    let (runtime, thread_id) = runtime_with_thread().await;
    let queue = runtime.thread_queue();
    let first = queue.enqueue(thread_id, r#"{"n":1}"#).await.unwrap();
    let second = queue.enqueue(thread_id, r#"{"n":2}"#).await.unwrap();
    let third = queue.enqueue(thread_id, r#"{"n":3}"#).await.unwrap();

    let updated = queue
        .update(thread_id, &first.id, r#"{"n":"edited"}"#)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(first.id, updated.id);
    let error = queue
        .reorder(thread_id, std::slice::from_ref(&first.id))
        .await
        .unwrap_err();
    assert_eq!(
        std::io::ErrorKind::InvalidInput,
        error.downcast_ref::<std::io::Error>().unwrap().kind()
    );

    let ordered_ids = vec![third.id, first.id, second.id];
    queue.reorder(thread_id, &ordered_ids).await.unwrap();
    for (offset, limit) in [(0, 0), (1, 1), (1, 2), (3, 1)] {
        let (records, more) = queue
            .list_page_with_more(thread_id, offset, limit)
            .await
            .unwrap();
        let ids = records.into_iter().map(|row| row.id).collect();
        assert_eq!(
            queue.list_ids_page(thread_id, offset, limit).await.unwrap(),
            (ids, more)
        );
    }

    let items = queue
        .list_page(thread_id, /*offset*/ 0, /*limit*/ 3)
        .await
        .unwrap();
    let page = queue
        .list_page(thread_id, /*offset*/ 1, /*limit*/ 1)
        .await
        .unwrap();
    assert_eq!(vec![items[1].clone()], page);
    assert_eq!(r#"{"n":"edited"}"#, items[1].payload);
    assert_eq!(
        queue.list_page_with_more(thread_id, 1, 1).await.unwrap(),
        (page, true)
    );
    assert_eq!(
        queue.list_page_with_more(thread_id, 1, 2).await.unwrap(),
        (items[1..].to_vec(), false)
    );
    assert_eq!(
        queue.list_page_with_more(thread_id, 3, 1).await.unwrap(),
        (Vec::new(), false)
    );

    for item in items {
        assert!(queue.delete(thread_id, &item.id).await.unwrap());
    }
    assert!(
        queue
            .list_page(thread_id, /*offset*/ 0, /*limit*/ 1)
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn conditional_queue_updates_preserve_reorders_and_reject_competing_writes() {
    let (runtime, thread) = runtime_with_thread().await;
    let other = StateRuntime::init(runtime.sqlite().clone(), "test-provider".to_string())
        .await
        .unwrap();
    let queue = runtime.thread_queue();
    let peer = other.thread_queue();
    let original = queue
        .enqueue(thread, r#"{ "text": "before" }"#)
        .await
        .unwrap();
    let next = queue
        .enqueue(thread, r#"{"text":"neighbor"}"#)
        .await
        .unwrap();
    peer.reorder(thread, &[next.id.clone(), original.id.clone()])
        .await
        .unwrap();
    let (left, right) = tokio::join!(
        queue.update_if_matches(
            thread,
            &original.id,
            r#"{"text":"left"}"#,
            Some(&original.payload)
        ),
        peer.update_if_matches(
            thread,
            &original.id,
            r#"{"text":"right"}"#,
            Some(&original.payload)
        ),
    );
    let winners: Vec<_> = [left.unwrap(), right.unwrap()]
        .into_iter()
        .flatten()
        .collect();
    assert_eq!(winners.len(), 1);
    assert_eq!(winners[0].id, original.id);
    assert_eq!(
        peer.list_page(thread, 0, 2).await.unwrap(),
        vec![next.clone(), winners[0].clone()]
    );
    assert!(
        queue
            .update_if_matches(
                ThreadId::new(),
                &original.id,
                "{}",
                Some(&winners[0].payload)
            )
            .await
            .unwrap()
            .is_none()
    );
    peer.delete(thread, &original.id).await.unwrap();
    assert!(
        queue
            .update_if_matches(thread, &original.id, "{}", Some(&winners[0].payload))
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(queue.list_page(thread, 0, 2).await.unwrap(), vec![next]);
}

#[tokio::test]
async fn queue_operations_cannot_mutate_another_threads_messages() {
    let (runtime, thread_id) = runtime_with_thread().await;
    let queue = runtime.thread_queue();
    let first = queue.enqueue(thread_id, r#"{"n":1}"#).await.unwrap();
    let other_thread_id = ThreadId::new();
    let other = queue.enqueue(other_thread_id, r#"{"n":2}"#).await.unwrap();
    let other_id = &other.id;

    assert_eq!(
        queue.get(thread_id, &first.id).await.unwrap().as_ref(),
        Some(&first)
    );
    assert_eq!(queue.get(thread_id, other_id).await.unwrap(), None);

    assert_eq!(
        None,
        queue
            .update(thread_id, other_id, r#"{"n":3}"#)
            .await
            .unwrap()
    );
    assert!(!queue.delete(thread_id, other_id).await.unwrap());
    assert!(
        queue
            .reorder(thread_id, std::slice::from_ref(other_id))
            .await
            .is_err()
    );
    let (items, other_items) = tokio::join!(
        queue.list_page(thread_id, /*offset*/ 0, /*limit*/ 1),
        queue.list_page(other_thread_id, /*offset*/ 0, /*limit*/ 1),
    );
    assert_eq!(
        (vec![first], vec![other]),
        (items.unwrap(), other_items.unwrap())
    );
}

#[tokio::test]
async fn deleting_a_thread_removes_its_queue() {
    let (runtime, thread_id) = runtime_with_thread().await;
    runtime
        .thread_queue()
        .enqueue(thread_id, r#"{"n":1}"#)
        .await
        .unwrap();

    assert_eq!(1, runtime.delete_thread(thread_id).await.unwrap());
    assert!(
        runtime
            .thread_queue()
            .list_page(thread_id, /*offset*/ 0, /*limit*/ 1)
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn concurrent_inserts_enforce_the_queue_limit() {
    let (runtime, thread_id) = runtime_with_thread().await;
    let other = StateRuntime::init(runtime.sqlite().clone(), "test-provider".to_string())
        .await
        .unwrap();

    for _ in 0..MAX_QUEUE_ITEMS - 1 {
        runtime
            .thread_queue()
            .enqueue(thread_id, r#"{"n":1}"#)
            .await
            .unwrap();
    }
    let (first, second) = tokio::join!(
        runtime.thread_queue().enqueue(thread_id, r#"{"n":2}"#),
        other.thread_queue().enqueue(thread_id, r#"{"n":3}"#),
    );
    assert_ne!(first.is_ok(), second.is_ok());
    assert_eq!(
        MAX_QUEUE_ITEMS,
        runtime
            .thread_queue()
            .list_page(thread_id, /*offset*/ 0, /*limit*/ MAX_QUEUE_ITEMS)
            .await
            .unwrap()
            .len()
    );
}

#[tokio::test]
async fn retrying_an_ordinary_prompt_during_drain_marks_the_existing_item() {
    let (runtime, thread) = runtime_with_thread().await;
    let queue = runtime.thread_queue();
    let client = "same prompt";
    let first = queue
        .enqueue(
            thread,
            r#"{"UserInput":{"client_id":"same prompt","content":[]}}"#,
        )
        .await
        .unwrap();
    let next = queue.enqueue(thread, "old-format").await.unwrap();
    let healthy_retry = queue
        .enqueue_with_recovery(thread, "retry", Some(client), false)
        .await
        .unwrap();
    assert_eq!(healthy_retry, first);
    assert!(!queue.has_drain_recovery(thread).await.unwrap());
    let retry = queue
        .enqueue_with_recovery(thread, "retry", Some(client), true)
        .await
        .unwrap();
    assert_eq!(retry, first);
    assert!(queue.has_drain_recovery(thread).await.unwrap());
    assert_eq!(queue.list_page(thread, 0, 3).await.unwrap(), [first, next]);
}

#[tokio::test]
async fn only_pending_drain_submissions_trigger_recovery_and_retries_keep_the_first_row() {
    let (runtime, thread) = runtime_with_thread().await;
    let other = StateRuntime::init(runtime.sqlite().clone(), "test-provider".to_owned())
        .await
        .unwrap();
    let queue = runtime.thread_queue();
    let ordinary = ThreadId::new();
    queue.enqueue(ordinary, "old-format").await.unwrap();
    assert!(queue.drain_recovery_threads().await.unwrap().is_empty());
    let client = "same client submission";
    let (a, b) = tokio::join!(
        queue.enqueue_with_recovery(thread, "first payload", Some(client), true),
        other
            .thread_queue()
            .enqueue_with_recovery(thread, "second payload", Some(client), true)
    );
    let row = a.unwrap();
    assert_eq!(row, b.unwrap());
    assert_eq!(vec![thread], queue.drain_recovery_threads().await.unwrap());
    assert_eq!(
        vec![row.clone()],
        queue.list_page(thread, 0, 2).await.unwrap()
    );
    queue
        .update(thread, &row.id, "edited payload")
        .await
        .unwrap();
    assert_eq!(
        "edited payload",
        queue
            .enqueue_with_recovery(thread, "retried payload", Some(client), true)
            .await
            .unwrap()
            .payload
    );
    let healthy_retry = queue
        .enqueue_with_recovery(thread, "retried after restart", Some(client), false)
        .await
        .unwrap();
    assert_eq!(row.id, healthy_retry.id);
    assert_eq!("edited payload", healthy_retry.payload);
    assert!(queue.has_drain_recovery(thread).await.unwrap());
    queue.delete(thread, &row.id).await.unwrap();
    assert!(queue.drain_recovery_threads().await.unwrap().is_empty());
}
