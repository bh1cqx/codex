//! Saves persistent root thread IDs and restores them through the shared internal resume path.
//! Recovery uses normal cold-resume semantics without delaying readiness for runtime loading.
//! Already-loaded runtimes remain owned by their current clients.

use std::io;
use std::path::PathBuf;

use codex_app_server_transport::daemon_recovery;

pub(crate) async fn snapshot(
    path: PathBuf,
    saved: daemon_recovery::RecoverySnapshot,
    initial: bool,
) -> io::Result<daemon_recovery::RecoverySnapshot> {
    // A forced exit must not wait for file I/O in Tokio's blocking pool.
    let (result_tx, result_rx) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("daemon-snapshot".into())
        .spawn(move || {
            let result = if initial {
                daemon_recovery::write_snapshot(&path, &saved)
            } else {
                daemon_recovery::read_snapshot(&path).and_then(|mut previous| {
                    previous.loaded.extend(saved.loaded.iter().cloned());
                    previous.interrupted.extend(saved.interrupted.clone());
                    daemon_recovery::write_snapshot(&path, &previous)
                })
            };
            if initial
                && result.is_err()
                && let Err(err) = std::fs::remove_file(&path)
                && err.kind() != io::ErrorKind::NotFound
            {
                tracing::warn!("failed to clear stale daemon recovery file: {err}");
            }
            let _ = result_tx.send(result.map(|()| saved));
        })?;
    result_rx.await.map_err(io::Error::other)?
}

/// Older successors discover queued threads through the same snapshot as loaded roots.
pub(crate) async fn finish_queue_handoff(
    path: PathBuf,
    processor: std::sync::Arc<crate::message_processor::MessageProcessor>,
) {
    let queued = processor.legacy_drain_queue_ids().await;
    if queued.is_empty() {
        return;
    }
    // A second signal can still force exit without joining a blocked filesystem operation.
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let job = std::thread::Builder::new()
        .name("daemon-queue-snapshot".into())
        .spawn(move || {
            let result = (|| {
                let mut snapshot = daemon_recovery::read_snapshot(&path)?;
                snapshot.include_queued_threads(queued);
                if !snapshot.queue_only.is_empty() || !snapshot.owner_checked.is_empty() {
                    daemon_recovery::write_snapshot(&path, &snapshot)?;
                }
                Ok::<_, io::Error>(())
            })();
            let _ = sender.send(result);
        });
    let result = match job {
        Ok(_) => receiver.await.map_err(io::Error::other).and_then(|r| r),
        Err(err) => Err(err),
    };
    if let Err(err) = result {
        tracing::warn!(%err, "failed to include queued threads in the shutdown snapshot");
    }
}

/// Consume the handoff before serving requests, then restore runtimes in the background.
pub(crate) async fn start_recovery(
    path: PathBuf,
    processor: std::sync::Arc<crate::message_processor::MessageProcessor>,
) -> tokio::task::JoinHandle<()> {
    let mut candidates = tokio::task::spawn_blocking(move || {
        let candidates = daemon_recovery::read_snapshot(&path);
        // Even malformed or temporarily unreadable snapshots belong to this generation only.
        match std::fs::remove_file(&path) {
            Ok(()) => candidates,
            Err(err) if err.kind() == io::ErrorKind::NotFound => candidates,
            Err(err) => Err(err),
        }
    })
    .await
    .map_err(io::Error::other)
    .and_then(|result| result)
    .unwrap_or_else(|err| {
        tracing::warn!(%err, "failed to consume daemon recovery snapshot; checking the durable queue");
        Default::default()
    });
    processor.reserve_daemon_turns(&mut candidates);
    tokio::spawn(async move {
        processor.restore_daemon_threads(candidates).await;
    })
}
