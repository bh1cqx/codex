use chrono::DateTime;
use chrono::Utc;
use serde::Deserialize;
use serde::Serialize;
use std::path::Path;
use std::path::PathBuf;

#[derive(Serialize, Deserialize, Debug, Clone)]
pub(crate) struct VersionInfo {
    pub(crate) latest_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) checked_commit: Option<String>,
    // ISO-8601 timestamp (RFC3339)
    pub(crate) last_checked_at: DateTime<Utc>,
    #[serde(default)]
    pub(crate) dismissed_version: Option<String>,
}

const VERSION_FILENAME: &str = "ccx-version.json";

pub(crate) fn version_filepath(codex_home: &Path) -> PathBuf {
    codex_home.join(VERSION_FILENAME)
}

pub(crate) fn read_version_info(version_file: &Path) -> anyhow::Result<VersionInfo> {
    let contents = std::fs::read_to_string(version_file)?;
    Ok(serde_json::from_str(&contents)?)
}

const DISMISSED_FILE: &str = "ccx-dismissed-version";

pub(crate) fn is_dismissed(codex_home: &Path, version: &str) -> bool {
    match std::fs::read_to_string(codex_home.join(DISMISSED_FILE)) {
        Ok(saved) => saved == version,
        // Older CCX builds kept the user's choice inside the network cache.
        Err(_) => read_version_info(&version_filepath(codex_home))
            .is_ok_and(|info| info.dismissed_version.as_deref() == Some(version)),
    }
}

/// Store the user's choice independently of concurrent release checks.
pub(crate) fn dismiss_version(codex_home: &Path, version: &str) -> anyhow::Result<()> {
    Ok(codex_utils_path::write_atomically(
        &codex_home.join(DISMISSED_FILE),
        version,
    )?)
}

#[cfg(test)]
#[path = "updates_cache_tests.rs"]
mod tests;
