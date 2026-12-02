use codex_app_server_protocol::ThreadTokenUsage;
use codex_protocol::ThreadId;
use codex_protocol::protocol::EventMsg;
use codex_rollout::ARCHIVED_SESSIONS_SUBDIR;
use codex_rollout::ReverseJsonlScanner;
use codex_rollout::RolloutItem;
use codex_rollout::SESSIONS_SUBDIR;
use codex_rollout::ScanOutcome;
use codex_rollout::plain_rollout_path;
use codex_rollout::read_rollout_prefix;
use codex_rollout::thread_id_from_rollout_path;
use std::fs::File;
use std::io::Cursor;
use std::io::Read;
use std::io::Seek;
use std::io::SeekFrom;
use std::path::Path;

const TAIL_BYTES: usize = 8 * 1024 * 1024;
const RECORD_BYTES: usize = 128 * 1024;

/// Warm metadata-only resumes do not replay the last TokenCount. Read only the selected rollout.
pub(super) fn saved_usage(home: &Path, path: &Path, id: ThreadId) -> Option<ThreadTokenUsage> {
    if thread_id_from_rollout_path(path) != Some(id) || !path.is_absolute() {
        return None;
    }
    let plain = plain_rollout_path(path);
    let stored = std::fs::canonicalize(&plain)
        .or_else(|_| std::fs::canonicalize(plain.with_extension("jsonl.zst")))
        .ok()?;
    if thread_id_from_rollout_path(&stored) != Some(id)
        || ![SESSIONS_SUBDIR, ARCHIVED_SESSIONS_SUBDIR]
            .iter()
            .any(|root| {
                home.join(root)
                    .canonicalize()
                    .is_ok_and(|root| stored.starts_with(root))
            })
        || !stored.metadata().ok()?.is_file()
    {
        return None;
    }
    let mut bytes;
    let mut start = 0;
    if stored
        .extension()
        .is_some_and(|extension| extension == "zst")
    {
        // The native seekable reader expands compressed files to disk. Decode only small sessions.
        bytes = read_rollout_prefix(&stored, TAIL_BYTES + 1).ok()??;
        if bytes.len() > TAIL_BYTES {
            return None;
        }
    } else {
        let mut file = File::open(stored).ok()?;
        let len = file.metadata().ok()?.len();
        let offset = len.saturating_sub(TAIL_BYTES as u64);
        file.seek(SeekFrom::Start(offset)).ok()?;
        bytes = Vec::new();
        file.take(len - offset).read_to_end(&mut bytes).ok()?;
        if offset != 0 {
            // The first record may begin before the retained suffix.
            start = bytes.iter().position(|&b| b == b'\n')? + 1;
        }
    }
    let mut scanner = ReverseJsonlScanner::new(Cursor::new(&bytes[start..]))
        .ok()?
        .with_max_record_bytes(RECORD_BYTES);
    while let Some(record) = scanner.scan_next_rollout_line().ok()? {
        if let ScanOutcome::Parsed(line) = record
            && let RolloutItem::EventMsg(EventMsg::TokenCount(count)) = line.item
            && let Some(info) = count.info
        {
            return Some(info.into());
        }
    }
    None
}
