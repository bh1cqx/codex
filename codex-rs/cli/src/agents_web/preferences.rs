//! Host-local appearance settings shared by the browser tabs connected to this service.

use anyhow::Context;
use anyhow::ensure;
use codex_protocol::ThreadId;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::collections::HashSet;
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
const MAX_APPEARANCE_BYTES: usize = 4096;
const MAX_BYTES: u64 = 256 * 1024;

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
    Aurora,
    Ember,
    Lagoon,
    Velvet,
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

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum DeviceGroups {
    Expanded,
    Collapsed,
}

impl ActivityGroups {
    fn devices(self) -> (DeviceGroups, DeviceGroups) {
        use DeviceGroups::Collapsed;
        use DeviceGroups::Expanded;
        match self {
            Self::Auto => (Expanded, Collapsed),
            Self::Expanded => (Expanded, Expanded),
            Self::Collapsed => (Collapsed, Collapsed),
        }
    }
}

// Decode the string first so Serde rejects object-encoded unit variants.
fn string_enum<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    let value = String::deserialize(deserializer)?;
    T::deserialize(serde::de::value::StringDeserializer::new(value))
}

fn device_grouping<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<DeviceGroups>, D::Error> {
    string_enum(deserializer).map(Some)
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

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(try_from = "u8")]
struct FontSize(u8);

impl TryFrom<u8> for FontSize {
    type Error = &'static str;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        if (11..=24).contains(&value) {
            Ok(Self(value))
        } else {
            Err("Font size must be between 11 and 24 pixels.")
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "lowercase")]
enum FontCategory {
    Prompt,
    Reply,
    Other,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "lowercase")]
enum FontRole {
    General,
    Title,
    List,
    Session,
    Code,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(try_from = "String")]
struct FontFamily(String);

impl TryFrom<String> for FontFamily {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        matches!(
            value.as_str(),
            "system" | "inter" | "verdana" | "georgia" | "palatino" | "mono"
        )
        .then_some(Self(value))
        .ok_or("Unknown font family.")
    }
}

fn apply_overrides<K: Ord, V>(saved: &mut BTreeMap<K, V>, patch: BTreeMap<K, Option<V>>) {
    for (key, value) in patch {
        if let Some(value) = value {
            saved.insert(key, value);
        } else {
            saved.remove(&key);
        }
    }
}

// An omitted value inherits its default. An explicit null is an invalid stored preference.
fn present_value<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

// A present null clears the override.
fn nullable_patch<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "camelCase")]
enum HeaderItem {
    Usage5h,
    UsageWeekly,
    UsageSpend,
    Resources,
    Activity,
    Connection,
    Status,
    Directory,
    Model,
    Effort,
    Context,
    Permissions,
}

type HeaderItems = BTreeMap<HeaderItem, bool>;

// Every item is visible by default; persist only explicit differences.
fn apply_header(items: &mut HeaderItems, patch: HeaderItems) {
    for (item, visible) in patch {
        if visible {
            items.remove(&item);
        } else {
            items.insert(item, false);
        }
    }
}

const NAME_ERROR: &str =
    "Use one line of up to 64 characters for the installation name, without control characters.";

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(try_from = "String")]
struct InstallationName(String);

impl TryFrom<String> for InstallationName {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        if value
            .chars()
            .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
        {
            return Err(NAME_ERROR);
        }
        let trimmed = value.trim();
        if trimmed.chars().count() > 64 {
            return Err(NAME_ERROR);
        }
        Ok(Self(trimmed.to_owned()))
    }
}

impl InstallationName {
    fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

const RECIPIENTS_ERROR: &str =
    "Enter each Slack recipient on one line, without control characters.";

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(try_from = "Vec<String>")]
struct SlackRecipients(Vec<String>);

impl SlackRecipients {
    fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl TryFrom<Vec<String>> for SlackRecipients {
    type Error = &'static str;

    fn try_from(values: Vec<String>) -> Result<Self, Self::Error> {
        let mut recipients = Vec::new();
        let mut seen = HashSet::new();
        for value in &values {
            if value
                .chars()
                .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
            {
                return Err(RECIPIENTS_ERROR);
            }
            let name = value.trim();
            if !name.is_empty() && seen.insert(name) {
                recipients.push(name.to_owned());
            }
        }
        Ok(Self(recipients))
    }
}

const MOUNTS_ERROR: &str = "Choose disk volumes by their absolute mount paths, without duplicates.";

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(try_from = "Vec<String>")]
struct ResourceMounts(Vec<String>);

impl Default for ResourceMounts {
    fn default() -> Self {
        Self(vec!["/".to_owned()])
    }
}

impl ResourceMounts {
    fn is_default(&self) -> bool {
        self.0.len() == 1 && self.0[0] == "/"
    }
}

impl TryFrom<Vec<String>> for ResourceMounts {
    type Error = &'static str;

    fn try_from(paths: Vec<String>) -> Result<Self, Self::Error> {
        let mut seen = HashSet::new();
        for path in &paths {
            if !path.starts_with('/')
                || path.len() >= 4096
                || path.chars().any(char::is_control)
                || (path != "/"
                    && path[1..]
                        .split('/')
                        .any(|part| matches!(part, "" | "." | "..")))
                || !seen.insert(path)
            {
                return Err(MOUNTS_ERROR);
            }
        }
        Ok(Self(paths))
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(try_from = "String")]
struct SessionColor(String);

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum SessionColorStyle {
    #[default]
    Marker,
    Background,
}

impl SessionColorStyle {
    fn is_marker(&self) -> bool {
        *self == Self::Marker
    }
}

impl TryFrom<String> for SessionColor {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        valid_session_color(&value)
            .then_some(Self(value))
            .ok_or("Unknown session color.")
    }
}

pub(super) fn valid_session_color(value: &str) -> bool {
    matches!(
        value,
        "blue" | "teal" | "green" | "amber" | "orange" | "rose" | "violet"
    )
}

fn session_colors<'de, D, T>(deserializer: D) -> Result<BTreeMap<String, T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    let colors = BTreeMap::<String, T>::deserialize(deserializer)?;
    if !colors
        .keys()
        .all(|key| ThreadId::from_string(key).is_ok_and(|id| id.to_string() == *key))
    {
        return Err(serde::de::Error::custom("Invalid session ID."));
    }
    Ok(colors)
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Preferences {
    color_scheme: ColorScheme,
    palette: Palette,
    #[serde(
        default,
        deserialize_with = "session_colors",
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    session_colors: BTreeMap<String, SessionColor>,
    #[serde(
        default,
        deserialize_with = "string_enum",
        skip_serializing_if = "SessionColorStyle::is_marker"
    )]
    session_color_style: SessionColorStyle,
    #[serde(default, skip_serializing_if = "InstallationName::is_empty")]
    installation_name: InstallationName,
    #[serde(default, skip_serializing_if = "SlackRecipients::is_empty")]
    slack_recipients: SlackRecipients,
    #[serde(default, skip_serializing_if = "ResourceMounts::is_default")]
    resource_mounts: ResourceMounts,
    #[serde(default, deserialize_with = "string_enum")]
    activity_groups: ActivityGroups,
    #[serde(
        default,
        deserialize_with = "device_grouping",
        skip_serializing_if = "Option::is_none"
    )]
    desktop_activity_groups: Option<DeviceGroups>,
    #[serde(
        default,
        deserialize_with = "device_grouping",
        skip_serializing_if = "Option::is_none"
    )]
    mobile_activity_groups: Option<DeviceGroups>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    desktop_keep_current_group_collapsed: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    mobile_keep_current_group_collapsed: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    desktop_pin_turn_prompt: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    mobile_pin_turn_prompt: bool,
    #[serde(default, skip_serializing_if = "CopyFormat::is_raw")]
    copy_format: CopyFormat,
    #[serde(default, skip_serializing_if = "DiffLayout::is_auto")]
    diff_layout: DiffLayout,
    #[serde(
        default,
        deserialize_with = "present_value",
        skip_serializing_if = "Option::is_none"
    )]
    diff_wrap: Option<bool>,
    #[serde(
        default,
        deserialize_with = "present_value",
        skip_serializing_if = "Option::is_none"
    )]
    desktop_viewer_wrap: Option<bool>,
    #[serde(
        default,
        deserialize_with = "present_value",
        skip_serializing_if = "Option::is_none"
    )]
    mobile_viewer_wrap: Option<bool>,
    #[serde(
        default,
        deserialize_with = "present_value",
        skip_serializing_if = "Option::is_none"
    )]
    desktop_viewer_font_size: Option<FontSize>,
    #[serde(
        default,
        deserialize_with = "present_value",
        skip_serializing_if = "Option::is_none"
    )]
    mobile_viewer_font_size: Option<FontSize>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    desktop_font_sizes: BTreeMap<FontCategory, FontSize>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    mobile_font_sizes: BTreeMap<FontCategory, FontSize>,
    #[serde(
        default,
        deserialize_with = "present_value",
        skip_serializing_if = "Option::is_none"
    )]
    font_families: Option<BTreeMap<FontRole, FontFamily>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_list_width: Option<SessionListWidth>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    desktop_header: HeaderItems,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    mobile_header: HeaderItems,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Patch {
    color_scheme: Option<ColorScheme>,
    palette: Option<Palette>,
    #[serde(default, deserialize_with = "session_colors")]
    session_colors: BTreeMap<String, Option<SessionColor>>,
    session_color_style: Option<SessionColorStyle>,
    installation_name: Option<InstallationName>,
    slack_recipients: Option<SlackRecipients>,
    resource_mounts: Option<ResourceMounts>,
    activity_groups: Option<ActivityGroups>,
    desktop_activity_groups: Option<DeviceGroups>,
    mobile_activity_groups: Option<DeviceGroups>,
    desktop_keep_current_group_collapsed: Option<bool>,
    mobile_keep_current_group_collapsed: Option<bool>,
    desktop_pin_turn_prompt: Option<bool>,
    mobile_pin_turn_prompt: Option<bool>,
    copy_format: Option<CopyFormat>,
    diff_layout: Option<DiffLayout>,
    diff_wrap: Option<bool>,
    desktop_viewer_wrap: Option<bool>,
    mobile_viewer_wrap: Option<bool>,
    #[serde(default, deserialize_with = "nullable_patch")]
    desktop_viewer_font_size: Option<Option<FontSize>>,
    #[serde(default, deserialize_with = "nullable_patch")]
    mobile_viewer_font_size: Option<Option<FontSize>>,
    #[serde(default)]
    desktop_font_sizes: BTreeMap<FontCategory, Option<FontSize>>,
    #[serde(default)]
    mobile_font_sizes: BTreeMap<FontCategory, Option<FontSize>>,
    #[serde(default)]
    font_families: BTreeMap<FontRole, Option<FontFamily>>,
    #[serde(default, deserialize_with = "nullable_patch")]
    session_list_width: Option<Option<SessionListWidth>>,
    #[serde(default)]
    desktop_header: HeaderItems,
    #[serde(default)]
    mobile_header: HeaderItems,
}

impl Preferences {
    pub(super) fn for_browser(mut self) -> Self {
        // An empty map advertises support without changing an older settings file.
        self.font_families.get_or_insert_default();
        self
    }

    fn check_size(&mut self, bytes: usize) -> anyhow::Result<()> {
        ensure!(
            bytes as u64 <= MAX_BYTES,
            "Web preferences exceed the size limit. Remove some recipients or session colors."
        );
        if bytes > MAX_APPEARANCE_BYTES {
            ensure!(
                !self.session_colors.is_empty() || !self.slack_recipients.is_empty(),
                "These preferences exceed the size limit. Select fewer disk volumes."
            );
            let colors = std::mem::take(&mut self.session_colors);
            let recipients = std::mem::take(&mut self.slack_recipients);
            let appearance = serde_json::to_vec_pretty(&*self);
            self.slack_recipients = recipients;
            self.session_colors = colors;
            ensure!(
                appearance?.len() < MAX_APPEARANCE_BYTES,
                "These preferences exceed the size limit. Select fewer disk volumes."
            );
        }
        Ok(())
    }

    pub(super) fn resource_mounts(&self) -> &[String] {
        &self.resource_mounts.0
    }

    fn groups(&self) -> (DeviceGroups, DeviceGroups) {
        let (desktop, mobile) = self.activity_groups.devices();
        (
            self.desktop_activity_groups.unwrap_or(desktop),
            self.mobile_activity_groups.unwrap_or(mobile),
        )
    }

    fn apply_grouping(&mut self, patch: &Patch) {
        use DeviceGroups::Collapsed;
        use DeviceGroups::Expanded;
        let (desktop, mobile) = patch
            .activity_groups
            .map(ActivityGroups::devices)
            .unwrap_or_else(|| self.groups());
        let desktop = patch.desktop_activity_groups.unwrap_or(desktop);
        let mobile = patch.mobile_activity_groups.unwrap_or(mobile);
        // Three pairs already have exact legacy equivalents. The reverse pair needs one override.
        (self.activity_groups, self.mobile_activity_groups) = match (desktop, mobile) {
            (Expanded, Collapsed) => (ActivityGroups::Auto, None),
            (Expanded, Expanded) => (ActivityGroups::Expanded, None),
            (Collapsed, Collapsed) => (ActivityGroups::Collapsed, None),
            (Collapsed, Expanded) => (ActivityGroups::Collapsed, Some(Expanded)),
        };
        self.desktop_activity_groups = None;
    }
}

pub(super) enum Operation {
    Get,
    Update(Patch),
}

impl Operation {
    pub(super) fn invalid_message(params: Option<&Value>) -> &'static str {
        if params
            .and_then(|p| p.get("installationName"))
            .is_some_and(|name| serde_json::from_value::<InstallationName>(name.clone()).is_err())
        {
            NAME_ERROR
        } else if params
            .and_then(|p| p.get("slackRecipients"))
            .is_some_and(|value| serde_json::from_value::<SlackRecipients>(value.clone()).is_err())
        {
            RECIPIENTS_ERROR
        } else if params
            .and_then(|p| p.get("resourceMounts"))
            .is_some_and(|value| serde_json::from_value::<ResourceMounts>(value.clone()).is_err())
        {
            MOUNTS_ERROR
        } else {
            "Invalid web preference fields or values."
        }
    }

    pub(super) fn parse(method: &str, params: Option<&Value>) -> Option<Self> {
        let fields = params?.as_object()?;
        match method {
            "web/preferences/get" if fields.is_empty() => Some(Self::Get),
            "web/preferences/update"
                if !fields.is_empty()
                    && fields.iter().all(|(key, value)| match key.as_str() {
                        "sessionListWidth" => value.is_null() || value.is_u64(),
                        "diffWrap"
                        | "desktopViewerWrap"
                        | "mobileViewerWrap"
                        | "desktopKeepCurrentGroupCollapsed"
                        | "mobileKeepCurrentGroupCollapsed"
                        | "desktopPinTurnPrompt"
                        | "mobilePinTurnPrompt" => value.is_boolean(),
                        "desktopViewerFontSize" | "mobileViewerFontSize" => {
                            value.is_u64() || value.is_null()
                        }
                        "desktopHeader" | "mobileHeader" | "desktopFontSizes"
                        | "mobileFontSizes" | "fontFamilies" => value.is_object(),
                        "sessionColors" => value.as_object().is_some_and(|map| {
                            !map.is_empty() && map.len() <= MAX_BYTES as usize / 36
                        }),
                        "resourceMounts" | "slackRecipients" => value.is_array(),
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
        let path = home.join(FILE_NAME);
        let (changes, _) = watch::channel(read(&path).ok());
        Self {
            path,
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
                let mut saved = read(&self.path)?;
                if let Some(wrap) = patch.diff_wrap {
                    // A legacy client sets one wrap mode for both devices.
                    saved.diff_wrap = Some(wrap);
                    saved.desktop_viewer_wrap = None;
                    saved.mobile_viewer_wrap = None;
                }
                let mut updated = Preferences {
                    color_scheme: patch.color_scheme.unwrap_or(saved.color_scheme),
                    palette: patch.palette.unwrap_or(saved.palette),
                    session_color_style: patch
                        .session_color_style
                        .unwrap_or(saved.session_color_style),
                    desktop_keep_current_group_collapsed: patch
                        .desktop_keep_current_group_collapsed
                        .unwrap_or(saved.desktop_keep_current_group_collapsed),
                    mobile_keep_current_group_collapsed: patch
                        .mobile_keep_current_group_collapsed
                        .unwrap_or(saved.mobile_keep_current_group_collapsed),
                    desktop_pin_turn_prompt: patch
                        .desktop_pin_turn_prompt
                        .unwrap_or(saved.desktop_pin_turn_prompt),
                    mobile_pin_turn_prompt: patch
                        .mobile_pin_turn_prompt
                        .unwrap_or(saved.mobile_pin_turn_prompt),
                    copy_format: patch.copy_format.unwrap_or(saved.copy_format),
                    diff_layout: patch.diff_layout.unwrap_or(saved.diff_layout),
                    desktop_viewer_wrap: patch.desktop_viewer_wrap.or(saved.desktop_viewer_wrap),
                    mobile_viewer_wrap: patch.mobile_viewer_wrap.or(saved.mobile_viewer_wrap),
                    desktop_viewer_font_size: patch
                        .desktop_viewer_font_size
                        .unwrap_or(saved.desktop_viewer_font_size),
                    mobile_viewer_font_size: patch
                        .mobile_viewer_font_size
                        .unwrap_or(saved.mobile_viewer_font_size),
                    session_list_width: patch
                        .session_list_width
                        .unwrap_or(saved.session_list_width),
                    ..saved
                };
                updated.apply_grouping(&patch);
                if let Some(name) = patch.installation_name {
                    updated.installation_name = name;
                }
                if let Some(recipients) = patch.slack_recipients {
                    updated.slack_recipients = recipients;
                }
                if let Some(mounts) = patch.resource_mounts {
                    updated.resource_mounts = mounts;
                }
                apply_overrides(&mut updated.session_colors, patch.session_colors);
                apply_overrides(&mut updated.desktop_font_sizes, patch.desktop_font_sizes);
                apply_overrides(&mut updated.mobile_font_sizes, patch.mobile_font_sizes);
                let mut families = updated.font_families.take().unwrap_or_default();
                apply_overrides(&mut families, patch.font_families);
                updated.font_families = (!families.is_empty()).then_some(families);
                apply_header(&mut updated.desktop_header, patch.desktop_header);
                apply_header(&mut updated.mobile_header, patch.mobile_header);
                let contents = format!("{}\n", serde_json::to_string_pretty(&updated)?);
                updated.check_size(contents.len())?;
                write_settings(&self.path, &contents)
                    .context("Could not save agents-web-preferences.json")?;
                updated
            }
        };
        self.changes.send_if_modified(|last| {
            let notify = last.as_ref().is_some_and(|previous| previous != &prefs)
                || (updating && last.is_none());
            *last = Some(prefs.clone());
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
    let mut prefs: Preferences = serde_json::from_slice(&bytes).context(
        "Invalid agents-web-preferences.json. Repair or remove the file before saving preferences",
    )?;
    prefs.check_size(bytes.len())?;
    Ok(prefs)
}

pub(super) fn write_settings(path: &Path, contents: &str) -> io::Result<()> {
    codex_utils_path::write_atomically(path, contents)?;
    File::options().write(true).open(path)?.sync_all()?;
    #[cfg(unix)]
    File::open(
        path.parent()
            .ok_or_else(|| io::Error::other("Missing Codex home"))?,
    )?
    .sync_all()?;
    Ok(())
}

pub(super) fn lock_for_update(path: &Path) -> io::Result<File> {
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
        return Err(io::Error::other("Invalid settings lock file"));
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
    fn patches_session_colors_by_id_and_persists_them_across_restarts() -> anyhow::Result<()> {
        let home = tempfile::tempdir()?;
        let store = Store::new(home.path());
        let initial = br#"{"colorScheme":"light","palette":"classic","resourceMounts":["/disk"]}"#;
        fs::write(&store.path, initial)?;
        let before = store.execute(Operation::Get)?;
        assert!(
            serde_json::to_value(&before)?
                .get("sessionColors")
                .is_none()
        );
        assert_eq!(fs::read(&store.path)?, initial);
        let mut subscriber = store.subscribe();
        let ids = [
            "00000000-0000-4000-8000-0000000000aa",
            "00000000-0000-4000-8000-0000000000bb",
        ];
        let colors = json!({(ids[0]):"teal",(ids[1]):"violet"});
        let saved = store.execute(update(json!({"sessionColors":colors})))?;
        assert_eq!(serde_json::to_value(&saved)?["sessionColors"], colors);
        assert!(subscriber.has_changed()?);
        assert_eq!(subscriber.borrow_and_update().as_ref(), Some(&saved));
        assert_eq!(saved.resource_mounts(), ["/disk"]);
        assert_eq!(Store::new(home.path()).execute(Operation::Get)?, saved);
        let one = store.execute(update(
            json!({"sessionColors":{(ids[0]):"blue",(ids[1]):null}}),
        ))?;
        assert_eq!(
            serde_json::to_value(&one)?["sessionColors"],
            json!({(ids[0]):"blue"})
        );
        subscriber.borrow_and_update();
        store.execute(update(
            json!({"sessionColors":{(ids[0]):"blue",(ids[1]):null}}),
        ))?;
        assert!(!subscriber.has_changed()?);
        assert_eq!(
            store.execute(update(json!({"sessionColors":{(ids[0]):null}})))?,
            before
        );
        let disk: Value = serde_json::from_slice(&fs::read(&store.path)?)?;
        assert!(disk.get("sessionColors").is_none());
        Ok(())
    }

    #[test]
    fn rejects_invalid_session_colors_without_partial_updates() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::new(dir.path());
        let id = "00000000-0000-4000-8000-0000000000aa";
        let colors = json!({(id):"amber"});
        store.execute(update(json!({"sessionColors":colors})))?;
        let receiver = store.subscribe();
        let original = fs::read(&store.path)?;
        for invalid in [
            json!(null),
            json!(true),
            json!([]),
            json!({}),
            json!({"other":"blue"}),
            json!({(id.to_uppercase()):null}),
            json!({(id.replace('-', "")):"blue"}),
            json!({(id):"unknown"}),
            json!({(id):12}),
            json!({(id):{"blue":null}}),
        ] {
            assert!(
                Operation::parse(
                    "web/preferences/update",
                    Some(&json!({"palette":"aurora","sessionColors":invalid}))
                )
                .is_none()
            );
        }
        let mut corrupt: Value = serde_json::from_slice(&original)?;
        corrupt["sessionColors"][id] = Value::Null;
        let bad = serde_json::to_vec(&corrupt)?;
        fs::write(&store.path, &bad)?;
        assert!(store.execute(Operation::Get).is_err());
        assert!(store.execute(update(json!({"palette":"aurora"}))).is_err());
        assert_eq!(fs::read(&store.path)?, bad);
        assert!(!receiver.has_changed()?);
        Ok(())
    }

    #[test]
    fn toggling_session_color_style_preserves_colors_and_other_preferences() -> anyhow::Result<()> {
        let home = tempfile::tempdir()?;
        let store = Store::new(home.path());
        let original = br#"{"colorScheme":"dark","palette":"nord","sessionColors":{"00000000-0000-4000-8000-000000000001":"rose"}}"#;
        fs::write(&store.path, original)?;
        let before = store.execute(Operation::Get)?;
        assert_eq!(before.session_color_style, SessionColorStyle::Marker);
        assert!(
            serde_json::to_value(&before)?
                .get("sessionColorStyle")
                .is_none()
        );
        assert_eq!(fs::read(&store.path)?, original);
        let mut subscriber = store.subscribe();
        let tinted = store.execute(update(json!({"sessionColorStyle":"background"})))?;
        assert!(subscriber.has_changed()?);
        assert_eq!(subscriber.borrow_and_update().as_ref(), Some(&tinted));
        let restarted = Store::new(home.path());
        assert_eq!(restarted.execute(Operation::Get)?, tinted);
        let mut expected = serde_json::to_value(&before)?;
        expected["sessionColorStyle"] = json!("background");
        assert_eq!(serde_json::to_value(&tinted)?, expected);
        let recolored = restarted.execute(update(
            json!({"sessionColors":{"00000000-0000-4000-8000-000000000001":"violet"}}),
        ))?;
        assert_eq!(recolored.session_color_style, SessionColorStyle::Background);
        let reset = store.execute(update(json!({"sessionColorStyle":"marker"})))?;
        let mut expected = serde_json::to_value(&before)?;
        expected["sessionColors"]["00000000-0000-4000-8000-000000000001"] = json!("violet");
        assert_eq!(serde_json::to_value(reset)?, expected);
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(&store.path)?)?,
            expected
        );
        Ok(())
    }

    #[test]
    fn session_colors_have_a_separate_bounded_file_budget() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::new(dir.path());
        let catalog = |range: std::ops::Range<u128>| {
            Value::Object(
                range
                    .map(|n| (ThreadId::from_u128(n).to_string(), json!("orange")))
                    .collect(),
            )
        };
        let colors = catalog(0..256);
        let saved = store.execute(update(json!({"sessionColors":colors})))?;
        assert!(fs::metadata(&store.path)?.len() > MAX_APPEARANCE_BYTES as u64);
        assert_eq!(Store::new(dir.path()).execute(Operation::Get)?, saved);
        assert!(
            store
                .execute(update(json!({
                    "sessionColors":catalog(256..6256), "palette":"velvet"
                })))
                .is_err()
        );
        assert!(store.execute(update(json!({
            "resourceMounts":[format!("/{}", "x".repeat(3000)), format!("/{}", "y".repeat(3000))],
            "sessionColors":{(ThreadId::from_u128(0).to_string()):null}
        }))).is_err());
        assert_eq!(store.execute(Operation::Get)?, saved);
        Ok(())
    }

    #[test]
    fn disk_selection_survives_restart_and_can_be_empty() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::new(dir.path());
        assert_eq!(store.execute(Operation::Get)?.resource_mounts(), ["/"]);
        let selected = store.execute(update(json!({
            "resourceMounts":["/","/mounted data"], "mobileHeader":{"resources":false}
        })))?;
        let restarted = Store::new(dir.path());
        assert_eq!(restarted.subscribe().borrow().as_ref(), Some(&selected));
        assert_eq!(
            restarted
                .execute(update(json!({"palette":"aurora"})))?
                .resource_mounts(),
            ["/", "/mounted data"]
        );
        for paths in [
            json!(null),
            json!(["relative"]),
            json!(["/disk/.."]),
            json!(["/", "/"]),
            json!(["/a\nb"]),
        ] {
            assert!(
                Operation::parse(
                    "web/preferences/update",
                    Some(&json!({"resourceMounts":paths}))
                )
                .is_none()
            );
        }
        let too_large = vec![
            format!("/{}", "a".repeat(3000)),
            format!("/{}", "b".repeat(3000)),
        ];
        assert!(
            restarted
                .execute(update(json!({"resourceMounts":too_large})))
                .is_err()
        );
        assert_eq!(
            restarted.execute(Operation::Get)?.resource_mounts(),
            selected.resource_mounts()
        );
        let no_disks = restarted.execute(update(json!({"resourceMounts":[]})))?;
        assert!(no_disks.resource_mounts().is_empty());
        assert_eq!(
            serde_json::to_value(no_disks)?["mobileHeader"]["resources"],
            false
        );
        assert!(
            Store::new(dir.path())
                .execute(Operation::Get)?
                .resource_mounts()
                .is_empty()
        );
        Ok(())
    }

    #[test]
    fn slack_recipients_keep_order_and_spelling_across_saves_and_restarts() -> anyhow::Result<()> {
        let home = tempfile::tempdir()?;
        let store = Store::new(home.path());
        let legacy = r#"{"colorScheme":"light","palette":"classic"}"#;
        fs::write(&store.path, legacy)?;
        let mut changes = store.subscribe();
        assert!(store.execute(Operation::Get)?.slack_recipients.is_empty());
        assert_eq!(fs::read_to_string(&store.path)?, legacy);
        let names = json!(["@Morgan", "#project", "Renée  Li", "@morgan"]);
        let saved = store.execute(update(json!({
            "slackRecipients":["  @Morgan", "#project", "", "Renée  Li\u{2002}", "@Morgan", "@morgan"]
        })))?;
        assert_eq!(serde_json::to_value(&saved)?["slackRecipients"], names);
        assert!(changes.has_changed()?);
        assert_eq!(changes.borrow_and_update().as_ref(), Some(&saved));
        store.execute(update(json!({"slackRecipients":names})))?;
        assert!(!changes.has_changed()?);
        let restarted = Store::new(home.path());
        assert_eq!(restarted.execute(Operation::Get)?, saved);
        let other = restarted.execute(update(json!({"copyFormat":"markdown"})))?;
        assert_eq!(other.slack_recipients, saved.slack_recipients);
        let contents = fs::read(&store.path)?;
        for invalid in [
            json!(null),
            json!("#channel"),
            json!([3]),
            json!(["a\nb"]),
            json!(["a\u{2029}b"]),
            json!(["\tname"]),
        ] {
            let patch = json!({"slackRecipients":invalid});
            assert!(Operation::parse("web/preferences/update", Some(&patch)).is_none());
            assert_eq!(Operation::invalid_message(Some(&patch)), RECIPIENTS_ERROR);
            let file =
                json!({"colorScheme":"light", "palette":"classic", "slackRecipients":invalid});
            let bad = serde_json::to_vec(&file)?;
            fs::write(&store.path, &bad)?;
            assert!(store.execute(Operation::Get).is_err());
            assert!(store.execute(update(json!({"palette":"bright"}))).is_err());
            assert_eq!(fs::read(&store.path)?, bad);
        }
        fs::write(&store.path, contents)?;
        let cleared = store.execute(update(json!({"slackRecipients":[]})))?;
        assert_eq!(cleared.copy_format, CopyFormat::Markdown);
        assert_eq!(cleared.palette, Palette::Classic);
        assert!(
            serde_json::to_value(&cleared)?
                .get("slackRecipients")
                .is_none()
        );
        assert_eq!(restarted.execute(Operation::Get)?, cleared);
        Ok(())
    }

    #[test]
    fn recipient_lists_share_the_bounded_preference_file() -> anyhow::Result<()> {
        let home = tempfile::tempdir()?;
        let store = Store::new(home.path());
        let names: Vec<_> = (0..256).map(|n| format!("Project channel {n}")).collect();
        let saved = store.execute(update(json!({"slackRecipients": names})))?;
        assert!(fs::metadata(&store.path)?.len() > MAX_APPEARANCE_BYTES as u64);
        assert_eq!(Store::new(home.path()).execute(Operation::Get)?, saved);
        let oversized = "x".repeat(MAX_BYTES as usize);
        assert!(
            store
                .execute(update(json!({"slackRecipients": [oversized]})))
                .is_err()
        );
        assert_eq!(store.execute(Operation::Get)?, saved);
        Ok(())
    }

    #[test]
    fn installation_name_is_shared_trimmed_and_reset_independently() -> anyhow::Result<()> {
        let home = tempfile::tempdir()?;
        let path = home.path().join(FILE_NAME);
        let legacy =
            r#"{"colorScheme":"light","palette":"classic","mobileHeader":{"status":false}}"#;
        fs::write(&path, legacy)?;
        let first = Store::new(home.path());
        let second = Store::new(home.path());
        let mut receiver = first.subscribe();
        let before = first.execute(Operation::Get)?;
        assert!(before.installation_name.is_empty());
        assert_eq!(fs::read_to_string(&path)?, legacy);
        let name = "🌵".repeat(64);
        let saved = first.execute(update(
            json!({"installationName":format!("  {name}\u{2002}")}),
        ))?;
        assert_eq!(serde_json::to_value(&saved)?["installationName"], name);
        assert!(receiver.has_changed()?);
        assert_eq!(receiver.borrow_and_update().as_ref(), Some(&saved));
        let other = second.execute(update(json!({"diffWrap":true})))?;
        assert_eq!(other.installation_name, saved.installation_name);
        assert_eq!(other.mobile_header, saved.mobile_header);
        let contents = fs::read(&path)?;
        for bad in [
            json!(name.clone() + "x"),
            json!(null),
            json!(7),
            json!(["x"]),
            json!("line\nnext"),
            json!("before\u{2028}after"),
            json!("\ttrim"),
            json!("\u{85}"),
        ] {
            let patch = json!({"installationName":bad});
            assert!(Operation::parse("web/preferences/update", Some(&patch)).is_none());
            assert_eq!(Operation::invalid_message(Some(&patch)), NAME_ERROR);
        }
        assert_eq!(fs::read(&path)?, contents);
        let reset = first.execute(update(json!({"installationName":"  "})))?;
        assert!(
            serde_json::to_value(&reset)?
                .get("installationName")
                .is_none()
        );
        assert_eq!(reset.diff_wrap, Some(true));
        assert_eq!(second.execute(Operation::Get)?, reset);
        assert!(!fs::read_to_string(&path)?.contains("installationName"));
        let corrupt =
            r#"{"colorScheme":"light","palette":"classic","installationName":"two\nlines"}"#;
        fs::write(&path, corrupt)?;
        assert!(first.execute(Operation::Get).is_err());
        assert!(first.execute(update(json!({"palette":"github"}))).is_err());
        assert_eq!(fs::read_to_string(&path)?, corrupt);
        Ok(())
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
            json!({"palette":"aurora","sessionColorStyle":null}),
            json!({"sessionColorStyle":"stripe"}),
            json!({"sessionColorStyle":false}),
            json!({"sessionColorStyle":{"marker":null}}),
            json!({"palette":"unknown"}),
            json!({"palette":"githubDimmed"}),
            json!({"palette":null}),
            json!({"activityGroups":null}),
            json!({"activityGroups":"unknown"}),
            json!({"activityGroups":{"auto":null}}),
            json!({"desktopActivityGroups":null}),
            json!({"desktopActivityGroups":"auto"}),
            json!({"desktopActivityGroups":{"expanded":null}}),
            json!({"mobileActivityGroups":"Expanded","desktopActivityGroups":"collapsed"}),
            json!({"mobileActivityGroups":false}),
            json!({"mobileKeepCurrentGroupCollapsed":null}),
            json!({"desktopKeepCurrentGroupCollapsed":"true"}),
            json!({"desktopPinTurnPrompt":null}),
            json!({"mobilePinTurnPrompt":"true","desktopPinTurnPrompt":true}),
            json!({"mobilePinTurnPrompt":1}),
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
            json!({"desktopHeader":{"status":null}}),
            json!({"desktopHeader":{"usage5h":0}}),
            json!({"mobileHeader":{"permissions":"false"}}),
            json!({"mobileHeader":{"other":true}}),
            json!({"desktopHeader":null}),
            json!({"mobileHeader":["usageWeekly"]}),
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
                desktop_activity_groups: None,
                mobile_activity_groups: None,
                copy_format: CopyFormat::Raw,
                diff_layout: DiffLayout::Auto,
                diff_wrap: None,
                session_list_width: None,
                ..Preferences::default()
            }
        );
        assert!(receiver.has_changed()?);
        assert_eq!(receiver.borrow_and_update().as_ref(), Some(&saved));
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
            br#"{"colorScheme":"dark","palette":"bright","sessionColorStyle":null}"#,
            br#"{"colorScheme":"dark","palette":"bright","sessionColorStyle":"unknown"}"#,
            br#"{"colorScheme":"dark","palette":"bright","sessionColorStyle":{"background":null}}"#,
            br#"{"colorScheme":"dark","palette":"bright","activityGroups":{"auto":null}}"#,
            br#"{"colorScheme":"dark","palette":"bright","desktopActivityGroups":null}"#,
            br#"{"colorScheme":"dark","palette":"bright","mobileActivityGroups":{"collapsed":null}}"#,
            br#"{"colorScheme":"dark","palette":"bright","desktopActivityGroups":"auto"}"#,
            br#"{"colorScheme":"dark","palette":"bright","mobileActivityGroups":"open"}"#,
            br#"{"colorScheme":"dark","palette":"bright","copyFormat":"html"}"#,
            br#"{"colorScheme":"dark","palette":"bright","diffLayout":true}"#,
            br#"{"colorScheme":"dark","palette":"bright","diffLayout":{"split":null}}"#,
            br#"{"colorScheme":"dark","palette":"bright","diffWrap":"false"}"#,
            br#"{"colorScheme":"dark","palette":"bright","desktopHeader":{"usageWeekly":null}}"#,
            br#"{"colorScheme":"dark","palette":"bright","mobileHeader":{"unexpected":false}}"#,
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
            "aurora",
            "ember",
            "lagoon",
            "velvet",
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
            assert_eq!(serde_json::to_value(&updated)?, expected);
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
                desktop_activity_groups: None,
                mobile_activity_groups: None,
                copy_format: CopyFormat::Raw,
                diff_layout: DiffLayout::Auto,
                diff_wrap: None,
                session_list_width: None,
                ..Preferences::default()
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
                    ..auto.clone()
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
            let mut disk = serde_json::to_value(&auto)?;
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
                ..prefs.clone()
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
        assert_eq!(baseline.diff_wrap, None);
        assert_eq!(fs::read(&store.path)?, old);

        let wrapped = store.execute(update(json!({"diffLayout":"split","diffWrap":true})))?;
        assert_eq!(
            wrapped,
            Preferences {
                diff_layout: DiffLayout::Split,
                diff_wrap: Some(true),
                ..baseline.clone()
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
                diff_wrap: Some(false),
                ..unified
            }
        );
        assert_eq!(
            reopened.execute(update(json!({"diffLayout":"auto"})))?,
            Preferences {
                diff_wrap: Some(false),
                ..baseline
            }
        );
        let disk: Value = serde_json::from_slice(&fs::read(&store.path)?)?;
        let mut expected: Value = serde_json::from_slice(old)?;
        expected["diffWrap"] = json!(false);
        assert_eq!(disk, expected);
        Ok(())
    }

    #[test]
    fn viewer_wrap_preserves_omitted_and_explicit_legacy_settings() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::new(dir.path());
        for wrap in [None, Some(false), Some(true)] {
            let mut snapshot = json!({"colorScheme":"light","palette":"nord"});
            if let Some(wrap) = wrap {
                snapshot["diffWrap"] = json!(wrap);
            }
            let original = serde_json::to_vec(&snapshot)?;
            fs::write(&store.path, &original)?;
            let saved = store.execute(Operation::Get)?;
            snapshot["activityGroups"] = json!("auto");
            assert_eq!(serde_json::to_value(saved)?, snapshot);
            assert_eq!(fs::read(&store.path)?, original);
            let updated = store.execute(update(
                json!({"mobileViewerWrap":false,"desktopViewerFontSize":24}),
            ))?;
            snapshot["mobileViewerWrap"] = json!(false);
            snapshot["desktopViewerFontSize"] = json!(24);
            assert_eq!(serde_json::to_value(&updated)?, snapshot);
            assert_eq!(Store::new(dir.path()).execute(Operation::Get)?, updated);
        }
        let together = store.execute(update(json!({"diffWrap":true})))?;
        assert_eq!(together.diff_wrap, Some(true));
        assert_eq!(together.mobile_viewer_wrap, None);
        assert_eq!(together.desktop_viewer_font_size, Some(FontSize(24)));
        let split = store.execute(update(
            json!({"diffWrap":false,"desktopViewerWrap":true,"mobileViewerFontSize":11}),
        ))?;
        assert_eq!(split.diff_wrap, Some(false));
        assert_eq!(split.desktop_viewer_wrap, Some(true));
        assert_eq!(split.mobile_viewer_wrap, None);
        assert_eq!(split.desktop_viewer_font_size, Some(FontSize(24)));
        assert_eq!(split.mobile_viewer_font_size, Some(FontSize(11)));
        Ok(())
    }

    #[test]
    fn invalid_viewer_values_reject_patches_and_leave_corrupt_files_untouched() -> anyhow::Result<()>
    {
        let dir = tempfile::tempdir()?;
        let store = Store::new(dir.path());
        for key in [
            "desktopViewerWrap",
            "mobileViewerWrap",
            "diffWrap",
            "desktopViewerFontSize",
            "mobileViewerFontSize",
        ] {
            let values = if key.ends_with("Wrap") {
                vec![Value::Null, json!("true"), json!(0)]
            } else {
                vec![
                    Value::Null,
                    json!(false),
                    json!("14"),
                    json!(12.5),
                    json!(10),
                    json!(25),
                    json!(256),
                ]
            };
            for value in values {
                let patch = json!({key:value});
                assert_eq!(
                    Operation::parse("web/preferences/update", Some(&patch)).is_some(),
                    key.ends_with("FontSize") && value.is_null()
                );
                let bad =
                    serde_json::to_vec(&json!({"colorScheme":"light","palette":"nord",key:value}))?;
                fs::write(&store.path, &bad)?;
                assert!(store.execute(Operation::Get).is_err());
                assert!(store.execute(update(json!({"palette":"classic"}))).is_err());
                assert_eq!(fs::read(&store.path)?, bad);
            }
        }
        Ok(())
    }

    #[test]
    fn font_sizes_merge_and_reset_by_device_and_category() -> anyhow::Result<()> {
        let home = tempfile::tempdir()?;
        let store = Store::new(home.path());
        let old = br#"{"palette":"nord","colorScheme":"light","desktopViewerFontSize":12,"mobileViewerWrap":false}"#;
        fs::write(&store.path, old)?;
        let baseline = store.execute(Operation::Get)?;
        let original = serde_json::to_value(&baseline)?;
        assert!(original.get("desktopFontSizes").is_none());
        assert!(original.get("mobileFontSizes").is_none());
        assert_eq!(fs::read(&store.path)?, old);

        let saved = store.execute(update(json!({
            "desktopFontSizes": {"prompt": 24, "reply": 19},
            "mobileFontSizes": {"prompt": 11, "reply": 14}
        })))?;
        let reopened = Store::new(home.path());
        assert_eq!(reopened.execute(Operation::Get)?, saved);
        let partial = reopened.execute(update(json!({
            "desktopFontSizes": {"reply": 21, "other": 12},
            "mobileFontSizes": {"reply": null}
        })))?;
        let mut expected = original.clone();
        expected["desktopFontSizes"] = json!({"prompt":24,"reply":21,"other":12});
        expected["mobileFontSizes"] = json!({"prompt":11});
        assert_eq!(serde_json::to_value(&partial)?, expected);
        assert_eq!(store.execute(Operation::Get)?, partial);

        let reset = store.execute(update(json!({
            "desktopFontSizes": {"prompt": null, "reply": null, "other": null}
        })))?;
        assert!(reset.desktop_font_sizes.is_empty());
        assert_eq!(reset.mobile_font_sizes, partial.mobile_font_sizes);
        assert_eq!(
            reopened.execute(update(json!({"mobileFontSizes":{"prompt":null}})))?,
            baseline
        );
        let disk: Value = serde_json::from_slice(&fs::read(&store.path)?)?;
        assert_eq!(disk, original);
        assert_eq!(Store::new(home.path()).execute(Operation::Get)?, baseline);
        Ok(())
    }

    #[test]
    fn font_families_merge_by_role_and_font_resets_preserve_other_settings() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::new(dir.path());
        let original = store.execute(update(json!({
            "palette": "aurora", "colorScheme": "dark", "copyFormat": "markdown",
            "desktopViewerWrap": false, "mobileHeader": {"resources": false}
        })))?;
        let contents = fs::read(&store.path)?;
        assert!(
            serde_json::to_value(&original)?
                .get("fontFamilies")
                .is_none()
        );
        assert_eq!(
            serde_json::to_value(original.clone().for_browser())?["fontFamilies"],
            json!({})
        );
        store.execute(update(json!({
            "fontFamilies": {"general": "inter", "title": "palatino", "list": "verdana"},
            "desktopFontSizes": {"prompt": 24}, "mobileFontSizes": {"other": 17},
            "desktopViewerFontSize": 14, "mobileViewerFontSize": 20
        })))?;
        let reopened = Store::new(dir.path());
        let saved = reopened.execute(update(json!({
            "fontFamilies": {"title": null, "list": "system", "session": "georgia", "code": "mono"}
        })))?;
        assert_eq!(
            serde_json::to_value(&saved)?["fontFamilies"],
            json!({
                "general": "inter", "list": "system", "session": "georgia", "code": "mono"
            })
        );
        let reset = store.execute(update(json!({
            "fontFamilies": {"general": null, "title": null, "list": null, "session": null, "code": null},
            "desktopFontSizes": {"prompt": null, "reply": null, "other": null},
            "mobileFontSizes": {"prompt": null, "reply": null, "other": null},
            "desktopViewerFontSize": null, "mobileViewerFontSize": null
        })))?;
        assert_eq!(reset, original);
        assert_eq!(reopened.execute(Operation::Get)?, original);
        assert_eq!(fs::read(&store.path)?, contents);
        Ok(())
    }

    #[test]
    fn invalid_fonts_reject_the_whole_patch_and_stored_nulls() {
        for invalid in [
            Value::Null,
            json!([]),
            json!("serif"),
            json!({"unknown": "inter"}),
            json!({"title": "unset"}),
            json!({"general": false}),
            json!({"code": {"mono": null}}),
        ] {
            let patch = json!({"palette":"nord", "fontFamilies":invalid});
            assert!(Operation::parse("web/preferences/update", Some(&patch)).is_none());
            let stored =
                json!({"colorScheme":"system", "palette":"github", "fontFamilies":invalid});
            assert!(serde_json::from_value::<Preferences>(stored).is_err());
        }
        assert!(
            serde_json::from_value::<Preferences>(json!({
                "colorScheme":"system", "palette":"github", "fontFamilies":{"title":null}
            }))
            .is_err()
        );
    }

    #[test]
    fn font_sizes_reject_invalid_maps_and_stored_nulls() {
        for device in ["desktopFontSizes", "mobileFontSizes"] {
            for invalid in [
                Value::Null,
                json!([]),
                json!(14),
                json!({"unexpected":15}),
                json!({"prompt":true}),
                json!({"reply":"15"}),
                json!({"other":12.5}),
                json!({"other":10}),
                json!({"prompt":25}),
                json!({"reply":{"size":14}}),
            ] {
                let patch = json!({device:invalid, "palette":"aurora"});
                assert!(Operation::parse("web/preferences/update", Some(&patch)).is_none());
                let stored = json!({device:invalid, "palette":"aurora", "colorScheme":"system"});
                assert!(serde_json::from_value::<Preferences>(stored).is_err());
            }
            let stored = json!({device:{"prompt":null}, "palette":"nord", "colorScheme":"light"});
            assert!(serde_json::from_value::<Preferences>(stored).is_err());
        }
    }

    #[test]
    fn per_device_grouping_inherits_legacy_defaults_and_preserves_the_other_device()
    -> anyhow::Result<()> {
        use DeviceGroups::Collapsed;
        use DeviceGroups::Expanded;
        let home = tempfile::tempdir()?;
        let store = Store::new(home.path());
        for (old, desktop, mobile) in [
            (None, Expanded, Collapsed),
            (Some("auto"), Expanded, Collapsed),
            (Some("expanded"), Expanded, Expanded),
            (Some("collapsed"), Collapsed, Collapsed),
        ] {
            let mut base = json!({"colorScheme":"dark","palette":"classic","diffWrap":true});
            if let Some(old) = old {
                base["activityGroups"] = json!(old);
            }
            let bytes = serde_json::to_vec(&base)?;
            fs::write(&store.path, &bytes)?;
            assert_eq!(store.execute(Operation::Get)?.groups(), (desktop, mobile));
            assert_eq!(fs::read(&store.path)?, bytes);
            let updated = store.execute(update(json!({"mobileActivityGroups":"expanded"})))?;
            assert_eq!(updated.groups(), (desktop, Expanded));
            assert_eq!(updated.diff_wrap, Some(true));
        }

        let reverse = store.execute(update(json!({"desktopActivityGroups":"collapsed"})))?;
        assert_eq!(reverse.groups(), (Collapsed, Expanded));
        let reopened = Store::new(home.path());
        assert_eq!(reopened.execute(Operation::Get)?, reverse);
        let json = serde_json::to_value(&reverse)?;
        assert_eq!(json["activityGroups"], "collapsed");
        assert_eq!(json["mobileActivityGroups"], "expanded");
        assert!(json.get("desktopActivityGroups").is_none());
        let legacy = reopened.execute(update(json!({"activityGroups":"expanded"})))?;
        assert_eq!(legacy.groups(), (Expanded, Expanded));
        assert!(
            serde_json::to_value(legacy)?
                .get("mobileActivityGroups")
                .is_none()
        );
        let mixed = reopened.execute(update(json!({
            "activityGroups": "auto",
            "desktopActivityGroups": "collapsed",
            "mobileActivityGroups": "expanded"
        })))?;
        assert_eq!(mixed, reverse);
        let base = reopened.execute(update(json!({"activityGroups":"auto"})))?;
        assert_eq!(base.groups(), (Expanded, Collapsed));
        Ok(())
    }

    #[test]
    fn current_group_choices_survive_independent_device_and_legacy_updates() -> anyhow::Result<()> {
        let home = tempfile::tempdir()?;
        let store = Store::new(home.path());
        let original =
            br#"{"colorScheme":"dark","palette":"classic","activityGroups":"collapsed"}"#;
        fs::write(&store.path, original)?;
        let old = store.execute(Operation::Get)?;
        assert!(
            !old.desktop_keep_current_group_collapsed && !old.mobile_keep_current_group_collapsed
        );
        assert_eq!(fs::read(&store.path)?, original);

        let mobile = store.execute(update(json!({"mobileKeepCurrentGroupCollapsed": true})))?;
        assert!(
            mobile.mobile_keep_current_group_collapsed
                && !mobile.desktop_keep_current_group_collapsed
        );
        let reopened = Store::new(home.path());
        reopened.execute(update(json!({"activityGroups": "expanded"})))?;
        let both = reopened.execute(update(json!({"desktopKeepCurrentGroupCollapsed": true})))?;
        assert!(
            both.desktop_keep_current_group_collapsed && both.mobile_keep_current_group_collapsed
        );
        let reset = store.execute(update(json!({"mobileKeepCurrentGroupCollapsed": false})))?;
        assert!(
            reset.desktop_keep_current_group_collapsed
                && !reset.mobile_keep_current_group_collapsed
        );
        assert_eq!(reopened.execute(Operation::Get)?, reset);
        assert!(
            serde_json::to_value(reset)?
                .get("mobileKeepCurrentGroupCollapsed")
                .is_none()
        );
        Ok(())
    }

    #[test]
    fn prompt_pinning_preserves_legacy_fields_and_omits_disabled_devices() -> anyhow::Result<()> {
        let home = tempfile::tempdir()?;
        let store = Store::new(home.path());
        let original = br#"{"colorScheme":"dark","palette":"nord","activityGroups":"collapsed","mobileKeepCurrentGroupCollapsed":true}"#;
        fs::write(&store.path, original)?;
        let old = store.execute(Operation::Get)?;
        assert!(!old.desktop_pin_turn_prompt && !old.mobile_pin_turn_prompt);
        assert_eq!(fs::read(&store.path)?, original);

        let mobile = store.execute(update(json!({"mobilePinTurnPrompt": true})))?;
        assert!(!mobile.desktop_pin_turn_prompt && mobile.mobile_pin_turn_prompt);
        let reopened = Store::new(home.path());
        assert_eq!(reopened.execute(Operation::Get)?, mobile);
        let both = reopened.execute(update(json!({"desktopPinTurnPrompt": true})))?;
        assert!(both.desktop_pin_turn_prompt && both.mobile_pin_turn_prompt);
        let desktop = store.execute(update(json!({"mobilePinTurnPrompt": false})))?;
        assert!(desktop.desktop_pin_turn_prompt && !desktop.mobile_pin_turn_prompt);
        let mut expected: Value = serde_json::from_slice(original)?;
        expected["desktopPinTurnPrompt"] = json!(true);
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(&store.path)?)?,
            expected
        );
        assert_eq!(
            reopened.execute(update(json!({"desktopPinTurnPrompt": false})))?,
            old
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(&store.path)?)?,
            serde_json::from_slice::<Value>(original)?
        );
        Ok(())
    }

    #[test]
    fn header_overrides_merge_by_device_and_field_and_reset_without_rewriting_old_files()
    -> anyhow::Result<()> {
        let home = tempfile::tempdir()?;
        let store = Store::new(home.path());
        let original = br#"{"colorScheme":"dark","palette":"nord","activityGroups":"auto"}"#;
        fs::write(&store.path, original)?;
        let prefs = store.execute(Operation::Get)?;
        assert!(prefs.desktop_header.is_empty() && prefs.mobile_header.is_empty());
        assert_eq!(fs::read(&store.path)?, original);
        let mut receiver = store.subscribe();
        let keys = [
            "usage5h",
            "usageWeekly",
            "usageSpend",
            "activity",
            "connection",
            "status",
            "directory",
            "model",
            "effort",
            "context",
            "permissions",
        ];
        let disabled: Value = keys
            .into_iter()
            .map(|key| (key.to_owned(), Value::Bool(false)))
            .collect();
        let enabled: Value = keys
            .into_iter()
            .map(|key| (key.to_owned(), Value::Bool(true)))
            .collect();
        let changed = store.execute(update(
            json!({"desktopHeader":disabled, "mobileHeader":{"usageWeekly":false}}),
        ))?;
        assert_eq!(serde_json::to_value(&changed.desktop_header)?, disabled);
        assert!(receiver.has_changed()?);
        assert_eq!(receiver.borrow_and_update().as_ref(), Some(&changed));
        let reopened = Store::new(home.path());
        assert_eq!(reopened.execute(Operation::Get)?, changed);
        let preserved = reopened.execute(update(
            json!({"desktopHeader":{"status":true},"diffWrap":true}),
        ))?;
        assert_eq!(preserved.desktop_header.len(), keys.len() - 1);
        assert!(!preserved.desktop_header.contains_key(&HeaderItem::Status));
        assert_eq!(
            serde_json::to_value(&preserved.mobile_header)?,
            json!({"usageWeekly":false})
        );
        let reset = reopened.execute(update(
            json!({"desktopHeader":enabled,"mobileHeader":{"usageWeekly":true},"diffWrap":false}),
        ))?;
        assert_eq!(
            reset,
            Preferences {
                diff_wrap: Some(false),
                ..prefs
            }
        );
        let disk: Value = serde_json::from_slice(&fs::read(&store.path)?)?;
        let mut expected: Value = serde_json::from_slice(original)?;
        expected["diffWrap"] = json!(false);
        assert_eq!(disk, expected);
        Ok(())
    }

    #[test]
    fn separate_stores_merge_concurrent_partial_updates() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let first = Store::new(dir.path());
        let second = Store::new(dir.path());
        let both_ready = Barrier::new(2);
        let first_id = ThreadId::from_u128(10).to_string();
        let second_id = ThreadId::from_u128(11).to_string();
        std::thread::scope(|s| -> anyhow::Result<()> {
            let dark = s.spawn(|| {
                both_ready.wait();
                first.execute(update(json!({"colorScheme":"dark","diffLayout":"split","desktopViewerWrap":true,"desktopViewerFontSize":15,"desktopFontSizes":{"prompt":24},"desktopActivityGroups":"collapsed","desktopKeepCurrentGroupCollapsed":true,"desktopPinTurnPrompt":true,"desktopHeader":{"directory":false},"sessionColors":{(first_id.clone()):"amber"}})))
            });
            let classic = s.spawn(|| {
                both_ready.wait();
                second.execute(update(
                    json!({"palette":"classic","mobileViewerWrap":false,"mobileViewerFontSize":11,"desktopFontSizes":{"reply":18},"mobileFontSizes":{"prompt":11},"mobileActivityGroups":"expanded","mobileKeepCurrentGroupCollapsed":true,"mobilePinTurnPrompt":true,"desktopHeader":{"effort":false},"mobileHeader":{"status":false},"sessionColors":{(second_id.clone()):"green"}}),
                ))
            });
            dark.join().unwrap()?;
            classic.join().unwrap()?;
            Ok(())
        })?;
        assert_eq!(
            first.execute(Operation::Get)?,
            Preferences {
                color_scheme: ColorScheme::Dark,
                installation_name: InstallationName::default(),
                slack_recipients: SlackRecipients::default(),
                session_colors: [
                    (first_id, SessionColor("amber".into())),
                    (second_id, SessionColor("green".into()))
                ]
                .into(),
                session_color_style: SessionColorStyle::Marker,
                palette: Palette::Classic,
                activity_groups: ActivityGroups::Collapsed,
                resource_mounts: ResourceMounts::default(),
                desktop_activity_groups: None,
                desktop_keep_current_group_collapsed: true,
                mobile_keep_current_group_collapsed: true,
                desktop_pin_turn_prompt: true,
                mobile_pin_turn_prompt: true,
                mobile_activity_groups: Some(DeviceGroups::Expanded),
                copy_format: CopyFormat::Raw,
                diff_layout: DiffLayout::Split,
                diff_wrap: None,
                desktop_viewer_wrap: Some(true),
                mobile_viewer_wrap: Some(false),
                desktop_viewer_font_size: Some(FontSize(15)),
                mobile_viewer_font_size: Some(FontSize(11)),
                desktop_font_sizes: [
                    (FontCategory::Prompt, FontSize(24)),
                    (FontCategory::Reply, FontSize(18)),
                ]
                .into(),
                mobile_font_sizes: [(FontCategory::Prompt, FontSize(11))].into(),
                font_families: None,
                session_list_width: None,
                desktop_header: [(HeaderItem::Directory, false), (HeaderItem::Effort, false)]
                    .into(),
                mobile_header: [(HeaderItem::Status, false)].into(),
            }
        );
        Ok(())
    }
}
