//! Host-local appearance settings shared by the browser tabs connected to this service.

use anyhow::Context;
use anyhow::ensure;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::fs::File;
use std::fs::OpenOptions;
use std::io;
use std::io::Read;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use std::time::Instant;
use tokio::sync::watch;

const FILE_NAME: &str = "agents-web-preferences.json";
const MAX_BYTES: u64 = 4096;

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum ColorScheme {
    #[default]
    System,
    Light,
    Dark,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Palette {
    #[default]
    Bright,
    Classic,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum ActivityGroups {
    #[default]
    Auto,
    Expanded,
    Collapsed,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Preferences {
    color_scheme: ColorScheme,
    palette: Palette,
    #[serde(default)]
    activity_groups: ActivityGroups,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Patch {
    color_scheme: Option<ColorScheme>,
    palette: Option<Palette>,
    activity_groups: Option<ActivityGroups>,
}

pub(super) enum Operation {
    Get,
    Update(Patch),
}

impl Operation {
    pub(super) fn parse(method: &str, params: Option<&Value>) -> Option<Self> {
        let fields = params?.as_object()?;
        match method {
            "web/preferences/get" if fields.is_empty() => Some(Self::Get),
            "web/preferences/update"
                if !fields.is_empty() && fields.values().all(Value::is_string) =>
            {
                serde_json::from_value(params?.clone())
                    .ok()
                    .map(Self::Update)
            }
            _ => None,
        }
    }
}

pub(super) struct Store {
    path: PathBuf,
    // Keep a process's observed version and notifications in the same order as its file operations.
    operations: Mutex<()>,
    changes: watch::Sender<Option<Preferences>>,
}

impl Store {
    pub(super) fn new(home: &Path) -> Self {
        let (changes, _) = watch::channel(None);
        Self {
            path: home.join(FILE_NAME),
            operations: Mutex::new(()),
            changes,
        }
    }

    pub(super) fn subscribe(&self) -> watch::Receiver<Option<Preferences>> {
        self.changes.subscribe()
    }

    // Each caller runs this short disk transaction on the blocking pool.
    pub(super) fn execute(&self, operation: Operation) -> anyhow::Result<Preferences> {
        let _transaction = self
            .operations
            .lock()
            .map_err(|_| anyhow::anyhow!("Could not access web preferences."))?;
        let updating = matches!(operation, Operation::Update(_));
        let prefs = match operation {
            Operation::Get => read(&self.path)?,
            Operation::Update(patch) => {
                // A stable sibling lock also serializes writers from separate web server processes.
                let _lock = lock_for_update(&self.path)
                    .context("Could not lock agents-web-preferences.json for writing")?;
                let saved = read(&self.path)?;
                let updated = Preferences {
                    color_scheme: patch.color_scheme.unwrap_or(saved.color_scheme),
                    palette: patch.palette.unwrap_or(saved.palette),
                    activity_groups: patch.activity_groups.unwrap_or(saved.activity_groups),
                };
                let contents = format!("{}\n", serde_json::to_string_pretty(&updated)?);
                codex_utils_path::write_atomically(&self.path, &contents)
                    .context("Could not replace agents-web-preferences.json")?;
                File::options()
                    .write(true)
                    .open(&self.path)?
                    .sync_all()
                    .context("Could not sync agents-web-preferences.json")?;
                #[cfg(unix)]
                File::open(self.path.parent().context("Missing Codex home")?)?
                    .sync_all()
                    .context("Could not sync the web preferences directory")?;
                updated
            }
        };
        self.changes.send_if_modified(|last| {
            let notify =
                last.is_some_and(|previous| previous != prefs) || (updating && last.is_none());
            *last = Some(prefs);
            notify
        });
        Ok(prefs)
    }
}

fn read(path: &Path) -> anyhow::Result<Preferences> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let file = match opts.open(path) {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Preferences::default()),
        Err(err) => return Err(err).context("Could not open agents-web-preferences.json"),
    };
    ensure!(
        file.metadata()?.is_file(),
        "agents-web-preferences.json must be a regular file."
    );
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .context("Could not read agents-web-preferences.json")?;
    ensure!(
        bytes.len() as u64 <= MAX_BYTES,
        "agents-web-preferences.json is too large. Repair or remove the file before saving preferences."
    );
    serde_json::from_slice(&bytes).context(
        "Invalid agents-web-preferences.json. Repair or remove the file before saving preferences",
    )
}

fn lock_for_update(path: &Path) -> io::Result<File> {
    fs::create_dir_all(
        path.parent()
            .ok_or_else(|| io::Error::other("Missing Codex home"))?,
    )?;
    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(false);
    #[cfg(unix)]
    opts.mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let file = opts.open(path.with_extension("lock"))?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("Invalid preferences lock file"));
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(fs::TryLockError::WouldBlock) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10))
            }
            Err(err) => return Err(err.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Barrier;

    fn update(patch: Value) -> Operation {
        Operation::parse("web/preferences/update", Some(&patch)).expect("valid test patch")
    }

    #[test]
    fn validates_updates_and_leaves_corrupt_files_untouched() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::new(dir.path());
        let mut receiver = store.subscribe();
        assert_eq!(store.execute(Operation::Get)?, Preferences::default());
        assert!(!receiver.has_changed()?);
        assert!(!store.path.exists());
        for value in [
            json!(null),
            json!([]),
            json!({}),
            json!({"colorScheme":null}),
            json!({"palette":"unknown"}),
            json!({"activityGroups":null}),
            json!({"activityGroups":"unknown"}),
            json!({"colorScheme":"dark","path":"/other"}),
        ] {
            assert!(Operation::parse("web/preferences/update", Some(&value)).is_none());
        }
        assert!(Operation::parse("web/preferences/get", Some(&json!({"unknown":true}))).is_none());
        let saved = store.execute(update(json!({"colorScheme":"dark"})))?;
        assert_eq!(
            saved,
            Preferences {
                color_scheme: ColorScheme::Dark,
                palette: Palette::Bright,
                activity_groups: ActivityGroups::Auto,
            }
        );
        assert!(receiver.has_changed()?);
        assert_eq!(*receiver.borrow_and_update(), Some(saved));
        assert_eq!(Store::new(dir.path()).execute(Operation::Get)?, saved);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&store.path)?.permissions().mode() & 0o777,
                0o600
            );
        }
        for bytes in [
            b"bad json".as_slice(),
            br#"{"colorScheme":"dark"}"#,
            br#"{"colorScheme":"dark","palette":"bright","futureOption":true}"#,
        ] {
            fs::write(&store.path, bytes)?;
            assert!(store.execute(Operation::Get).is_err());
            assert!(store.execute(update(json!({"palette":"classic"}))).is_err());
            assert_eq!(fs::read(&store.path)?, bytes);
            assert!(!receiver.has_changed()?);
        }
        Ok(())
    }

    #[test]
    fn reads_older_preferences_then_merges_activity_and_appearance_updates() -> anyhow::Result<()> {
        let home = tempfile::tempdir()?;
        let store = Store::new(home.path());
        let before = br#"{"colorScheme":"dark","palette":"classic"}"#;
        fs::write(&store.path, before)?;
        let migrated = store.execute(Operation::Get)?;
        assert_eq!(
            migrated,
            Preferences {
                color_scheme: ColorScheme::Dark,
                palette: Palette::Classic,
                activity_groups: ActivityGroups::Auto
            }
        );
        assert_eq!(fs::read(&store.path)?, before);
        let expanded = store.execute(update(json!({"activityGroups":"expanded"})))?;
        assert_eq!(
            expanded,
            Preferences {
                activity_groups: ActivityGroups::Expanded,
                ..migrated
            }
        );
        let fresh = Store::new(home.path());
        assert_eq!(fresh.execute(Operation::Get)?, expanded);
        let saved = fresh.execute(update(json!({"colorScheme":"light"})))?;
        assert_eq!(
            saved,
            Preferences {
                color_scheme: ColorScheme::Light,
                ..expanded
            }
        );
        Ok(())
    }

    #[test]
    fn separate_stores_merge_concurrent_partial_updates() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let first = Store::new(dir.path());
        let second = Store::new(dir.path());
        let both_ready = Barrier::new(2);
        std::thread::scope(|s| -> anyhow::Result<()> {
            let dark = s.spawn(|| {
                both_ready.wait();
                first.execute(update(json!({"colorScheme":"dark"})))
            });
            let classic = s.spawn(|| {
                both_ready.wait();
                second.execute(update(json!({"palette":"classic"})))
            });
            dark.join().unwrap()?;
            classic.join().unwrap()?;
            Ok(())
        })?;
        assert_eq!(
            first.execute(Operation::Get)?,
            Preferences {
                color_scheme: ColorScheme::Dark,
                palette: Palette::Classic,
                activity_groups: ActivityGroups::Auto,
            }
        );
        Ok(())
    }
}
