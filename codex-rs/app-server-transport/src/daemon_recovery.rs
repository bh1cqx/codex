//! Shared on-disk candidate set for managed daemon restarts.

use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::io;
use std::path::Path;

use codex_utils_path::write_atomically;
use serde::Deserialize;
use serde::Serialize;

#[derive(Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct RecoverySnapshot {
    #[serde(skip)]
    pub loaded: BTreeSet<String>,
    pub interrupted: BTreeMap<String, InterruptedTurn>,
    /// Compatibility hints for older daemons. Current daemons consult the live queue instead.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub queue_only: BTreeSet<String>,
    /// Loaded threads with owner-restricted pending input require a matching successor login.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub owner_checked: BTreeSet<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct InterruptedTurn {
    pub turn_id: String,
    /// Caller-assigned ID recorded on the interrupted turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_turn_id: Option<String>,
    pub output_schema: Option<serde_json::Value>,
    pub service_tier: Option<String>,
    pub cyber_access_program: Option<codex_protocol::turn_input::CyberAccessProgram>,
    /// Only local execution with thread-owned configuration can continue automatically.
    /// Older snapshots without this identity are reloaded without continuation.
    pub local_environment: Option<codex_app_server_protocol::ThreadEnvironment>,
}

// Old servers accept the array and skip this non-thread entry during best-effort
// restoration. Keeping metadata in the same atomic file avoids stale sidecars.
const INTERRUPTION_PREFIX: &str = "codex-interrupted-v1:";

pub fn read_snapshot(path: &Path) -> io::Result<RecoverySnapshot> {
    let mut loaded: BTreeSet<String> = match std::fs::read(path) {
        Ok(contents) => serde_json::from_slice(&contents).map_err(io::Error::other)?,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(RecoverySnapshot::default()),
        Err(err) => return Err(err),
    };
    let mut snapshot = RecoverySnapshot::default();
    loaded.retain(|entry| {
        if let Some(metadata) = entry.strip_prefix(INTERRUPTION_PREFIX) {
            if let Ok(saved) = serde_json::from_str::<RecoverySnapshot>(metadata) {
                snapshot = saved;
            }
            false
        } else {
            true
        }
    });
    snapshot.queue_only.retain(|id| loaded.remove(id));
    snapshot
        .interrupted
        .retain(|id, _| loaded.contains(id) || snapshot.owner_checked.contains(id));
    snapshot.loaded = loaded;
    Ok(snapshot)
}

impl RecoverySnapshot {
    /// Only shared drain submissions can safely wake a thread on a legacy successor.
    pub fn include_queued_threads(&mut self, queued: impl IntoIterator<Item = (String, bool)>) {
        for (id, shared) in queued {
            if shared {
                if !self.loaded.contains(&id) {
                    self.queue_only.insert(id);
                }
            } else if self.loaded.remove(&id) {
                self.owner_checked.insert(id);
            }
        }
    }
}

pub fn read_candidates(path: &Path) -> io::Result<BTreeSet<String>> {
    Ok(read_snapshot(path)?.loaded)
}

pub fn write_candidates(path: &Path, candidates: &BTreeSet<String>) -> io::Result<()> {
    write_snapshot(
        path,
        &RecoverySnapshot {
            loaded: candidates.clone(),
            ..Default::default()
        },
    )
}

pub fn write_snapshot(path: &Path, snapshot: &RecoverySnapshot) -> io::Result<()> {
    let mut saved = snapshot.loaded.clone();
    saved.extend(snapshot.queue_only.iter().cloned());
    if !snapshot.interrupted.is_empty()
        || !snapshot.queue_only.is_empty()
        || !snapshot.owner_checked.is_empty()
    {
        saved.insert(format!(
            "{INTERRUPTION_PREFIX}{}",
            serde_json::to_string(snapshot).map_err(io::Error::other)?
        ));
    }
    write_atomically(
        path,
        &serde_json::to_string(&saved).map_err(io::Error::other)?,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rollback_includes_only_safe_queue_hints_and_preserves_loaded_provenance() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("threads.json");
        let mut saved = RecoverySnapshot {
            loaded: BTreeSet::from(["loaded".into(), "warm-private".into()]),
            ..Default::default()
        };
        saved.include_queued_threads([
            ("warm-private".into(), false),
            ("cold-private".into(), false),
            ("shared".into(), true),
        ]);
        write_snapshot(&file, &saved)?;
        let legacy: BTreeSet<String> = serde_json::from_slice(&std::fs::read(&file)?)?;
        assert!(legacy.contains("loaded") && legacy.contains("shared"));
        assert!(!legacy.contains("warm-private") && !legacy.contains("cold-private"));
        assert_eq!(read_snapshot(&file)?, saved);
        assert_eq!(saved.loaded, BTreeSet::from(["loaded".into()]));
        assert_eq!(saved.owner_checked, BTreeSet::from(["warm-private".into()]));
        assert_eq!(saved.queue_only, BTreeSet::from(["shared".into()]));
        Ok(())
    }
}
