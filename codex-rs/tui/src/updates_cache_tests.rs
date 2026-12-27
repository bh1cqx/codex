use super::*;
use tempfile::tempdir;

#[test]
fn a_refresh_cannot_undo_dismissal_and_old_cache_choices_still_work() -> anyhow::Result<()> {
    let home = tempdir()?;
    let path = version_filepath(home.path());
    let old = r#"{"latest_version":"old","dismissed_version":"old","last_checked_at":"2026-05-01T00:00:00Z"}"#;
    std::fs::write(&path, old)?;
    assert!(is_dismissed(home.path(), "old"));
    dismiss_version(home.path(), "new")?;
    std::fs::write(path, old)?;
    assert!(is_dismissed(home.path(), "new"));
    assert!(!is_dismissed(home.path(), "old"));
    Ok(())
}
