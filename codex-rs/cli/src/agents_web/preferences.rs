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
#[serde(rename_all = "kebab-case")]
enum Palette {
    #[default]
    Github,
    GithubDimmed,
    GithubContrast,
    Catppuccin,
    Nord,
    Solarized,
    TokyoNight,
    Codex,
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
#[serde(rename_all = "lowercase")]
enum CopyFormat {
    #[default]
    Raw,
    Markdown,
}

impl CopyFormat {
    fn is_raw(&self) -> bool {
        *self == Self::Raw
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum DiffLayout {
    #[default]
    Auto,
    Unified,
    Split,
}

impl DiffLayout {
    fn is_auto(&self) -> bool {
        *self == Self::Auto
    }
}

impl<'de> Deserialize<'de> for DiffLayout {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let layout = String::deserialize(deserializer)?;
        match layout.as_str() {
            "auto" => Ok(Self::Auto),
            "unified" => Ok(Self::Unified),
            "split" => Ok(Self::Split),
            other => Err(serde::de::Error::unknown_variant(
                other,
                &["auto", "unified", "split"],
            )),
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(try_from = "u16", into = "u16")]
struct SessionListWidth(u16);

impl TryFrom<u16> for SessionListWidth {
    type Error = &'static str;

    fn try_from(value: u16) -> Result<Self, Self::Error> {
        if (240..=4096).contains(&value) {
            Ok(Self(value))
        } else {
            Err("Session list width must be between 240 and 4096 pixels.")
        }
    }
}

impl From<SessionListWidth> for u16 {
    fn from(value: SessionListWidth) -> Self {
        value.0
    }
}

// An omitted patch leaves the width alone. A present null restores automatic sizing.
fn width_patch<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<SessionListWidth>>, D::Error> {
    Option::<SessionListWidth>::deserialize(deserializer).map(Some)
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Preferences {
    color_scheme: ColorScheme,
    palette: Palette,
    #[serde(default)]
    activity_groups: ActivityGroups,
    #[serde(default, skip_serializing_if = "CopyFormat::is_raw")]
    copy_format: CopyFormat,
    #[serde(default, skip_serializing_if = "DiffLayout::is_auto")]
    diff_layout: DiffLayout,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    diff_wrap: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_list_width: Option<SessionListWidth>,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Patch {
    color_scheme: Option<ColorScheme>,
    palette: Option<Palette>,
    activity_groups: Option<ActivityGroups>,
    copy_format: Option<CopyFormat>,
    diff_layout: Option<DiffLayout>,
    diff_wrap: Option<bool>,
    #[serde(default, deserialize_with = "width_patch")]
    session_list_width: Option<Option<SessionListWidth>>,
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
                if !fields.is_empty()
                    && fields.iter().all(|(key, value)| match key.as_str() {
                        "sessionListWidth" => value.is_null() || value.is_u64(),
                        "diffWrap" => value.is_boolean(),
                        _ => value.is_string(),
                    }) =>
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
                    copy_format: patch.copy_format.unwrap_or(saved.copy_format),
                    diff_layout: patch.diff_layout.unwrap_or(saved.diff_layout),
                    diff_wrap: patch.diff_wrap.unwrap_or(saved.diff_wrap),
                    session_list_width: patch
                        .session_list_width
                        .unwrap_or(saved.session_list_width),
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
            json!({"palette":"githubDimmed"}),
            json!({"palette":null}),
            json!({"activityGroups":null}),
            json!({"activityGroups":"unknown"}),
            json!({"copyFormat":null}),
            json!({"copyFormat":"html"}),
            json!({"diffLayout":null}),
            json!({"diffLayout":"side-by-side"}),
            json!({"diffLayout":"Split"}),
            json!({"diffLayout":{"split":null}}),
            json!({"copyFormat":{"markdown":null}}),
            json!({"diffWrap":null}),
            json!({"diffWrap":"true","diffLayout":"split"}),
            json!({"diffWrap":1}),
            json!({"diffWrap":true,"wrap":false}),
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
                palette: Palette::Github,
                activity_groups: ActivityGroups::Auto,
                copy_format: CopyFormat::Raw,
                diff_layout: DiffLayout::Auto,
                diff_wrap: false,
                session_list_width: None,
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
            br#"{"colorScheme":"dark","palette":"bright","copyFormat":"html"}"#,
            br#"{"colorScheme":"dark","palette":"bright","diffLayout":true}"#,
            br#"{"colorScheme":"dark","palette":"bright","diffLayout":{"split":null}}"#,
            br#"{"colorScheme":"dark","palette":"bright","diffWrap":"false"}"#,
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
    fn saves_each_palette_without_changing_other_settings() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::new(dir.path());
        let original = br#"{"colorScheme":"dark","palette":"bright","activityGroups":"expanded","sessionListWidth":480}"#;
        fs::write(&store.path, original)?;
        let mut expected: Value = serde_json::from_slice(original)?;
        assert_eq!(
            serde_json::to_value(store.execute(Operation::Get)?)?,
            expected
        );
        assert_eq!(fs::read(&store.path)?, original);

        for palette in [
            "github",
            "github-dimmed",
            "github-contrast",
            "catppuccin",
            "nord",
            "solarized",
            "tokyo-night",
            "codex",
            "classic",
            "bright",
        ] {
            expected["palette"] = json!(palette);
            let updated = store.execute(update(json!({"palette":palette})))?;
            assert_eq!(serde_json::to_value(updated)?, expected);
            assert_eq!(Store::new(dir.path()).execute(Operation::Get)?, updated);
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
                activity_groups: ActivityGroups::Auto,
                copy_format: CopyFormat::Raw,
                diff_layout: DiffLayout::Auto,
                diff_wrap: false,
                session_list_width: None,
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
    fn saves_and_resets_width_without_changing_other_preferences() -> anyhow::Result<()> {
        let home = tempfile::tempdir()?;
        let store = Store::new(home.path());
        let old = br#"{"colorScheme":"dark","palette":"classic","activityGroups":"expanded"}"#;
        fs::write(&store.path, old)?;
        let auto = store.execute(Operation::Get)?;
        assert_eq!(auto.session_list_width, None);
        assert_eq!(fs::read(&store.path)?, old);
        for width in [240, 401, 4096] {
            let set = store.execute(update(json!({"sessionListWidth":width})))?;
            assert_eq!(
                set,
                Preferences {
                    session_list_width: Some(SessionListWidth(width)),
                    ..auto
                }
            );
            assert_eq!(Store::new(home.path()).execute(Operation::Get)?, set);
        }
        for bad in [
            json!(0),
            json!(239),
            json!(4097),
            json!(-1),
            json!(500.5),
            json!("500"),
            json!(true),
        ] {
            assert!(
                Operation::parse(
                    "web/preferences/update",
                    Some(&json!({"sessionListWidth":bad}))
                )
                .is_none()
            );
            let mut disk = serde_json::to_value(auto)?;
            disk["sessionListWidth"] = bad;
            assert!(serde_json::from_value::<Preferences>(disk).is_err());
        }
        let retained = store.execute(update(json!({"colorScheme":"light"})))?;
        assert_eq!(retained.session_list_width, Some(SessionListWidth(4096)));
        let cleared = store.execute(update(json!({"sessionListWidth":null})))?;
        assert_eq!(
            cleared,
            Preferences {
                color_scheme: ColorScheme::Light,
                ..auto
            }
        );
        assert_eq!(Store::new(home.path()).execute(Operation::Get)?, cleared);
        let saved: Value = serde_json::from_slice(&fs::read(&store.path)?)?;
        assert!(!saved.as_object().unwrap().contains_key("sessionListWidth"));
        Ok(())
    }

    #[test]
    fn copy_format_defaults_to_raw_without_rewriting_existing_preferences() -> anyhow::Result<()> {
        let home = tempfile::tempdir()?;
        let store = Store::new(home.path());
        let original = br#"{"colorScheme":"dark","palette":"bright","activityGroups":"expanded","sessionListWidth":480}"#;
        fs::write(&store.path, original)?;
        let prefs = store.execute(Operation::Get)?;
        assert_eq!(prefs.copy_format, CopyFormat::Raw);
        assert_eq!(fs::read(&store.path)?, original);
        let markdown = store.execute(update(json!({"copyFormat":"markdown"})))?;
        assert_eq!(
            markdown,
            Preferences {
                copy_format: CopyFormat::Markdown,
                ..prefs
            }
        );
        let reopened = Store::new(home.path());
        assert_eq!(reopened.execute(Operation::Get)?, markdown);
        let changed = reopened.execute(update(json!({"palette":"nord"})))?;
        assert_eq!(
            changed,
            Preferences {
                palette: Palette::Nord,
                ..markdown
            }
        );
        let raw = reopened.execute(update(json!({"copyFormat":"raw"})))?;
        assert_eq!(
            raw,
            Preferences {
                palette: Palette::Nord,
                ..prefs
            }
        );
        let disk: Value = serde_json::from_slice(&fs::read(&store.path)?)?;
        assert!(disk.get("copyFormat").is_none());
        Ok(())
    }

    #[test]
    fn diff_settings_migrate_without_writing_then_save_and_reset_independently()
    -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::new(dir.path());
        let old = br#"{"colorScheme":"light","palette":"nord","activityGroups":"expanded","sessionListWidth":580,"copyFormat":"markdown"}"#;
        fs::write(&store.path, old)?;
        let baseline = store.execute(Operation::Get)?;
        assert_eq!(baseline.diff_layout, DiffLayout::Auto);
        assert!(!baseline.diff_wrap);
        assert_eq!(fs::read(&store.path)?, old);

        let wrapped = store.execute(update(json!({"diffLayout":"split","diffWrap":true})))?;
        assert_eq!(
            wrapped,
            Preferences {
                diff_layout: DiffLayout::Split,
                diff_wrap: true,
                ..baseline
            }
        );
        let reopened = Store::new(dir.path());
        assert_eq!(reopened.execute(Operation::Get)?, wrapped);
        let unified = reopened.execute(update(json!({"diffLayout":"unified"})))?;
        assert_eq!(
            unified,
            Preferences {
                diff_layout: DiffLayout::Unified,
                ..wrapped
            }
        );
        let nowrap = reopened.execute(update(json!({"diffWrap":false})))?;
        assert_eq!(
            nowrap,
            Preferences {
                diff_wrap: false,
                ..unified
            }
        );
        assert_eq!(
            reopened.execute(update(json!({"diffLayout":"auto"})))?,
            baseline
        );
        let disk: Value = serde_json::from_slice(&fs::read(&store.path)?)?;
        assert_eq!(disk, serde_json::from_slice::<Value>(old)?);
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
                first.execute(update(json!({"colorScheme":"dark","diffLayout":"split"})))
            });
            let classic = s.spawn(|| {
                both_ready.wait();
                second.execute(update(json!({"palette":"classic","diffWrap":true})))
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
                copy_format: CopyFormat::Raw,
                diff_layout: DiffLayout::Split,
                diff_wrap: true,
                session_list_width: None,
            }
        );
        Ok(())
    }
}
