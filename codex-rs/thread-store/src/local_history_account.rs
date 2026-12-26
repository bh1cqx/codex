//! Account matching for local discovery. Pre-enforcement threads remain shared.

use std::collections::HashMap;
use std::path::Path;
use std::path::PathBuf;

use codex_protocol::ThreadId;
use futures::StreamExt;
use serde::Deserialize;
use serde::Serialize;
use tokio::sync::OnceCell;

use crate::StoredThread;

const CONCURRENT_HEADER_READS: usize = 8;

/// The current ChatGPT identity for account-scoped local history discovery.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalHistoryAccount {
    pub user_id: Option<String>,
    pub account_id: Option<String>,
}

impl LocalHistoryAccount {
    /// Newly scoped threads must match each creator ID; older history stays shared.
    /// Reuse `original_paths` only within the page identified by `page_thread_ids`.
    pub async fn includes(
        &self,
        codex_home: &Path,
        thread_id: ThreadId,
        rollout_path: Option<&Path>,
        page_thread_ids: &[ThreadId],
        original_paths: &OnceCell<HashMap<ThreadId, PathBuf>>,
    ) -> bool {
        let Some(path) = rollout_path else {
            return false;
        };
        let Ok(header) = codex_rollout::read_session_meta_line(path).await else {
            return false;
        };
        let mut meta = header.meta;
        if meta.id != thread_id {
            return false;
        }
        if !meta.account_scoped
            && codex_rollout::rollout_id_from_path(path).is_some_and(|id| id != thread_id)
        {
            // An older binary can drop the marker on revert; consult the original rollout.
            // Resolve the page together so each reverted thread does not rescan all history.
            let paths = original_paths
                .get_or_init(|| {
                    codex_rollout::find_rollout_paths_by_rollout_ids(codex_home, page_thread_ids)
                })
                .await;
            let Some(original) = paths.get(&thread_id) else {
                return false;
            };
            let Ok(header) = codex_rollout::read_session_meta_line(original).await else {
                return false;
            };
            meta = header.meta;
        }
        meta.id == thread_id
            && (!meta.account_scoped
                || ((meta.creator_user_id.is_none() || meta.creator_user_id == self.user_id)
                    && (meta.creator_account_id.is_none()
                        || meta.creator_account_id == self.account_id)))
    }

    /// Check rollout headers concurrently and keep matching threads in catalog order.
    pub async fn filter_threads(
        &self,
        codex_home: &Path,
        threads: Vec<StoredThread>,
    ) -> Vec<StoredThread> {
        let page_thread_ids: Vec<_> = threads.iter().map(|thread| thread.thread_id).collect();
        let original_paths = OnceCell::new();
        let checks = threads.into_iter().map(|thread| async {
            self.includes(
                codex_home,
                thread.thread_id,
                thread.rollout_path.as_deref(),
                &page_thread_ids,
                &original_paths,
            )
            .await
            .then_some(thread)
        });
        futures::stream::iter(checks)
            .buffered(CONCURRENT_HEADER_READS)
            .filter_map(std::future::ready)
            .collect()
            .await
    }
}
