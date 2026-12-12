use codex_app_server_protocol::ThreadTokenUsage;
use codex_protocol::ThreadId;
use codex_protocol::protocol::EventMsg;
use codex_rollout::ARCHIVED_SESSIONS_SUBDIR;
use codex_rollout::ReverseJsonlScanner;
use codex_rollout::RolloutItem;
use codex_rollout::SESSIONS_SUBDIR;
use codex_rollout::ScanOutcome;
use codex_rollout::open_rollout_seekable_reader;
use codex_rollout::plain_rollout_path;
use codex_rollout::thread_id_from_rollout_path;
use std::path::Path;
use std::path::PathBuf;

const RECORD_BYTES: usize = 128 * 1024;

/// Warm metadata-only resumes do not replay the last TokenCount. Read only the selected rollout.
pub(super) fn saved_usage(
    home: &Path,
    path: &Path,
    id: ThreadId,
    expected_model: Option<&str>,
    is_cancelled: impl Fn() -> bool,
) -> Option<ThreadTokenUsage> {
    let stored = owned_rollout(home, path, id)?;
    let reader = open_rollout_seekable_reader(&stored, is_cancelled).ok()?;
    let mut scanner = ReverseJsonlScanner::new(reader)
        .ok()?
        .with_max_record_bytes(RECORD_BYTES);
    let mut usage = None;
    while let Some(record) = scanner.scan_next_rollout_line().ok()? {
        let ScanOutcome::Parsed(line) = record else {
            continue;
        };
        match line.item {
            RolloutItem::EventMsg {
                event: EventMsg::TokenCount(count),
                ..
            } if usage.is_none() => {
                if let Some(info) = count.info {
                    usage = Some(ThreadTokenUsage::from(info));
                    if expected_model.is_none() {
                        break;
                    }
                }
            }
            // The latest model marker preceding TokenCount identifies the window it measured.
            RolloutItem::TurnContext(context) if usage.is_some() => {
                if expected_model.is_some_and(|model| context.model != model) {
                    return None;
                }
                break;
            }
            RolloutItem::EventMsg {
                event: EventMsg::ThreadSettingsApplied(event),
                ..
            } if usage.is_some() && event.thread_id.is_none_or(|owner| owner == id) => {
                if expected_model.is_some_and(|model| event.thread_settings.model != model) {
                    return None;
                }
                break;
            }
            _ => (),
        }
    }
    usage
}

pub(super) fn owned_rollout(home: &Path, path: &Path, id: ThreadId) -> Option<PathBuf> {
    if thread_id_from_rollout_path(path) != Some(id) || !path.is_absolute() {
        return None;
    }
    let plain = plain_rollout_path(path);
    let stored = std::fs::canonicalize(&plain)
        .or_else(|_| std::fs::canonicalize(plain.with_extension("jsonl.zst")))
        .ok()?;
    (thread_id_from_rollout_path(&stored) == Some(id)
        && [SESSIONS_SUBDIR, ARCHIVED_SESSIONS_SUBDIR]
            .iter()
            .any(|root| {
                home.join(root)
                    .canonicalize()
                    .is_ok_and(|root| stored.starts_with(root))
            })
        && stored.metadata().ok()?.is_file())
    .then_some(stored)
}
