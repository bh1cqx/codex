use super::DaemonRpc;
use super::answer_choices::read_owner_identity;
use super::preferences::lock_for_update;
use super::preferences::valid_session_color;
use super::preferences::write_settings;
use anyhow::Context;
use anyhow::ensure;
use codex_utils_absolute_path::AbsolutePathBuf;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use sha2::Digest;
use sha2::Sha256;
use std::fs::File;
use std::io::ErrorKind;
use std::io::Read;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::AtomicU8;
use std::sync::atomic::Ordering;

pub(super) const ACCOUNT_CHANGED: &str = "The account changed. Reopen Saved views.";
const MAX_BYTES: u64 = 256 * 1024;

#[derive(Default)]
pub(super) struct WriteState(AtomicU8);

impl WriteState {
    const PENDING: u8 = 0;
    const COMMITTING: u8 = 1;
    const CANCELLED: u8 = 2;

    fn take(&self, state: u8) -> bool {
        self.0
            .compare_exchange(Self::PENDING, state, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
    }

    pub(super) fn cancel(&self) -> bool {
        self.take(Self::CANCELLED)
    }

    pub(super) fn cancelled(&self) -> bool {
        self.0.load(Ordering::Relaxed) == Self::CANCELLED
    }
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct View {
    name: String,
    filter: String,
    color: String,
    directory: String,
    drafts_with_attachments: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ViewKind {
    Ordinary,
    NoColor,
    Terminals,
    Ringing,
}

impl View {
    fn kind(&self) -> ViewKind {
        if self.filter == "ringing" {
            ViewKind::Ringing
        } else if self.filter == "terminals" {
            ViewKind::Terminals
        } else if self.color == "none" {
            ViewKind::NoColor
        } else {
            ViewKind::Ordinary
        }
    }

    fn valid(&self) -> bool {
        valid_name(&self.name)
            && matches!(
                self.filter.as_str(),
                "all"
                    | "working"
                    | "attention"
                    | "unread"
                    | "idle"
                    | "saved"
                    | "failed"
                    | "drafts"
                    | "terminals"
                    | "ringing"
            )
            && (!self.drafts_with_attachments || self.filter == "drafts")
            && (matches!(self.color.as_str(), "" | "any" | "none")
                || valid_session_color(&self.color))
            && (self.directory.is_empty() || valid_directory(&self.directory))
    }
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.trim() == name
        && name.chars().count() <= 64
        && !name
            .chars()
            .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
}

pub(super) fn valid_directory(path: &str) -> bool {
    if path.starts_with('/') {
        return !path.contains('\0');
    }
    let absolute = matches!(path.as_bytes(), [drive, b':', b'\\' | b'/', ..] if drive.is_ascii_alphabetic())
        || path.strip_prefix(r"\\").is_some_and(|unc| {
            let mut parts = unc.split(['\\', '/']);
            parts.next().is_some_and(|p| !p.is_empty())
                && parts.next().is_some_and(|p| !p.is_empty())
        });
    absolute && !path.chars().any(char::is_control)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Change {
    owner: String,
    view: View,
    #[serde(rename = "includeNoColor", default)]
    include_no_color: bool,
    #[serde(rename = "includeTerminals", default)]
    include_terminals: bool,
    #[serde(rename = "includeRinging", default)]
    include_ringing: bool,
}
pub(super) enum Edit {
    Save,
    Remove,
    Rename(String),
}

pub(super) enum Operation {
    Owner,
    OwnerWithDeviceScope,
    List,
    ListIncludingNoColor,
    ListIncludingTerminals,
    ListIncludingRinging,
    Change(Change, Edit),
}

impl Operation {
    pub(super) fn parse(method: &str, params: Option<&Value>) -> Option<Self> {
        let params = params?;
        match method {
            "web/catalogViews/owner" => {
                return match params {
                    value if value.as_object()?.is_empty() => Some(Self::Owner),
                    value if value == &json!({"includeDeviceScope": true}) => {
                        Some(Self::OwnerWithDeviceScope)
                    }
                    _ => None,
                };
            }
            "web/catalogViews/list" => {
                return match params {
                    value if value.as_object()?.is_empty() => Some(Self::List),
                    value if value == &json!({"includeNoColor": true}) => {
                        Some(Self::ListIncludingNoColor)
                    }
                    value
                        if value == &json!({"includeNoColor": true, "includeTerminals": true}) =>
                    {
                        Some(Self::ListIncludingTerminals)
                    }
                    value
                        if value
                            == &json!({"includeNoColor": true, "includeTerminals": true, "includeRinging": true}) =>
                    {
                        Some(Self::ListIncludingRinging)
                    }
                    _ => None,
                };
            }
            _ => (),
        }
        let mut params = params.clone();
        let edit = match method {
            "web/catalogViews/save" => Edit::Save,
            "web/catalogViews/remove" => Edit::Remove,
            "web/catalogViews/rename" => {
                let Value::String(name) = params.as_object_mut()?.remove("newName")? else {
                    return None;
                };
                if !valid_name(&name) {
                    return None;
                }
                Edit::Rename(name)
            }
            _ => return None,
        };
        let change: Change = serde_json::from_value(params).ok()?;
        if change.owner.len() != 64
            || !change
                .owner
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || !change.view.valid()
            || (change.include_ringing && !change.include_terminals)
            || (change.view.kind() == ViewKind::Ringing && !change.include_ringing)
            || (change.include_terminals && !change.include_no_color)
            || (change.view.kind() == ViewKind::Terminals && !change.include_terminals)
            || ((change.view.color == "none" || matches!(edit, Edit::Rename(_)))
                && !change.include_no_color)
        {
            return None;
        }
        Some(Self::Change(change, edit))
    }

    pub(super) async fn run(
        self,
        socket: &Path,
        home: PathBuf,
        write: Arc<WriteState>,
    ) -> anyhow::Result<Value> {
        let mut peer =
            DaemonRpc::new_with_human_approval(socket, "codex_agents_web_saved_views", false)
                .await?;
        let (owner, account_principal) = read_owner_identity(&mut peer)
            .await
            .context("Could not identify the current account and workspace for saved views.")?;
        if matches!(self, Self::Owner | Self::OwnerWithDeviceScope) {
            let mut reply = json!({"owner":owner,"accountPrincipal":account_principal});
            if matches!(self, Self::OwnerWithDeviceScope) && account_principal {
                let home = AbsolutePathBuf::from_absolute_path(&home)?;
                let installation = codex_core::resolve_installation_id(&home)
                    .await
                    .context("Could not identify this installation for device pins.")?;
                let key = json!([installation, owner]).to_string();
                reply["deviceScope"] = json!(format!("{:x}", Sha256::digest(key.as_bytes())));
            }
            return Ok(reply);
        }
        tokio::task::spawn_blocking(move || self.store(&home, &owner, &write)).await?
    }

    fn store(self, home: &Path, owner: &str, write: &WriteState) -> anyhow::Result<Value> {
        // Only the daemon-derived digest selects the file.
        let path = home.join(format!("agents-web-views-{owner}.json"));
        let (change, include_no_color, include_terminals, include_ringing) = match self {
            Self::Owner | Self::OwnerWithDeviceScope => return Ok(json!({"owner":owner})),
            Self::List => (None, false, false, false),
            Self::ListIncludingNoColor => (None, true, false, false),
            Self::ListIncludingTerminals => (None, true, true, false),
            Self::ListIncludingRinging => (None, true, true, true),
            Self::Change(change, edit) => {
                let no_color = change.include_no_color;
                let terminals = change.include_terminals;
                let ringing = change.include_ringing;
                (Some((change, edit)), no_color, terminals, ringing)
            }
        };
        if let Some((change, _)) = &change {
            ensure!(owner == change.owner, ACCOUNT_CHANGED);
        }
        // Legacy and extended writers serialize through the existing owner's lock.
        let _lock = change
            .as_ref()
            .map(|_| lock_for_update(&path))
            .transpose()
            .context("Could not lock saved views.")?;
        // Earlier hosts validate every row in the files they know. Keep newer
        // filters in separate files and use the same owner lock for edits.
        let mut files = vec![StoredViews::open(path, ViewKind::Ordinary)?];
        if include_no_color {
            files.push(StoredViews::open(
                home.join(format!("agents-web-views-nocolor-{owner}.json")),
                ViewKind::NoColor,
            )?);
        }
        if include_terminals {
            files.push(StoredViews::open(
                home.join(format!("agents-web-views-terminals-{owner}.json")),
                ViewKind::Terminals,
            )?);
        }
        if include_ringing {
            files.push(StoredViews::open(
                home.join(format!("agents-web-views-ringing-{owner}.json")),
                ViewKind::Ringing,
            )?);
        }
        if let Some((change, edit)) = change {
            if let Edit::Rename(ref new_name) = edit
                && new_name != &change.view.name
            {
                ensure!(
                    files.iter().all(|file| file.position(new_name).is_err()),
                    "A saved view already uses that name. Choose another name."
                );
            }
            let name = &change.view.name;
            let kind = change.view.kind();
            let index = files
                .iter()
                .position(|file| file.kind == kind)
                .context("This saved view filter is unavailable.")?;
            let existing = files.iter().position(|file| file.position(name).is_ok());
            ensure!(
                existing.is_none_or(|winner| winner == index),
                "A different view uses that name. Reopen Saved views or choose another name."
            );
            let pos = files[index].position(name);
            let target = &mut files[index].views;
            let check_combined = include_no_color && !matches!(edit, Edit::Remove);
            let changed = match (pos, edit) {
                (Ok(i), _) if target[i] != change.view => anyhow::bail!(
                    "A different view uses that name. Reopen Saved views or choose another name."
                ),
                (Ok(i), Edit::Remove) => {
                    target.remove(i);
                    true
                }
                (Err(i), Edit::Save) => {
                    target.insert(i, change.view);
                    true
                }
                (Ok(i), Edit::Rename(new_name)) if new_name != *name => {
                    target[i].name = new_name;
                    target.sort_unstable_by(|a, b| a.name.cmp(&b.name));
                    true
                }
                (Err(_), Edit::Rename(_)) => {
                    anyhow::bail!("This saved view was removed. Refresh views.")
                }
                _ => false,
            };
            if changed {
                let contents = serde_json::to_string(&target)?;
                ensure!(
                    contents.len() as u64 <= MAX_BYTES,
                    "Saved views are full. Remove a view before saving another."
                );
                if check_combined {
                    let all: Vec<&View> = files.iter().flat_map(|file| &file.views).collect();
                    let bytes = serde_json::to_vec(&all)?.len();
                    ensure!(
                        bytes as u64 <= MAX_BYTES,
                        "Saved views are full. Remove a view before saving another."
                    );
                }
                ensure!(write.take(WriteState::COMMITTING), ACCOUNT_CHANGED);
                let destination = &files[index].path;
                if kind != ViewKind::Ordinary && files[index].views.is_empty() {
                    std::fs::remove_file(destination)
                        .context("Could not remove empty saved views.")?;
                    File::open(home)?.sync_all()?;
                } else {
                    write_settings(destination, &contents)
                        .context("Could not save session views.")?;
                }
            }
        }
        // A legacy writer can introduce a duplicate. Stable sorting preserves
        // priority for the older file until its entry is removed.
        let mut views: Vec<View> = files.into_iter().flat_map(|file| file.views).collect();
        views.sort_by(|a, b| a.name.cmp(&b.name));
        views.dedup_by(|a, b| a.name == b.name);
        let mut response = json!({"owner":owner,"views":views});
        if include_no_color {
            response["supportsNoColor"] = json!(true);
            response["supportsRename"] = json!(true);
            response["supportsTerminalViews"] = json!(true);
        }
        if include_terminals {
            response["supportsRingingTerminalViews"] = json!(true);
        }
        Ok(response)
    }
}

struct StoredViews {
    kind: ViewKind,
    path: PathBuf,
    views: Vec<View>,
}

impl StoredViews {
    fn open(path: PathBuf, kind: ViewKind) -> anyhow::Result<Self> {
        let views = read(&path, kind)?;
        Ok(Self { kind, path, views })
    }

    fn position(&self, name: &str) -> Result<usize, usize> {
        self.views
            .binary_search_by(|view| view.name.as_str().cmp(name))
    }
}

fn read(path: &Path, kind: ViewKind) -> anyhow::Result<Vec<View>> {
    let mut options = File::options();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let file = match options.open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e).context("Could not open saved views."),
    };
    let meta = file.metadata()?;
    ensure!(meta.is_file(), "Saved views must be a regular file.");
    #[cfg(unix)]
    ensure!(
        meta.permissions().mode() & 0o077 == 0,
        "Saved views must be private to the current user."
    );
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= MAX_BYTES,
        "Saved views exceed the size limit."
    );
    let views: Vec<View> = serde_json::from_slice(&bytes).context("Could not read saved views.")?;
    ensure!(
        views.iter().all(|v| v.valid() && v.kind() == kind)
            && views.windows(2).all(|pair| pair[0].name < pair[1].name),
        "Invalid saved views file."
    );
    Ok(views)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view(name: &str) -> Value {
        json!({"name":name,"filter":"working","directory":"/projects/first run","color":"blue","draftsWithAttachments":false})
    }

    fn edit(method: &str, owner: &str, view: Value) -> Operation {
        Operation::parse(method, Some(&json!({"owner":owner,"view":view}))).unwrap()
    }

    #[test]
    fn concurrent_edits_are_private_idempotent_and_conflict_checked() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let home = dir.path();
        let owner = "a".repeat(64);
        let other = "b".repeat(64);
        let save = "web/catalogViews/save";
        let remove = "web/catalogViews/remove";
        let first = view("First");
        let second = view("Second");
        let operations = [
            edit(save, &owner, first.clone()),
            edit(save, &owner, second.clone()),
        ];
        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            for op in operations {
                let owner = &owner;
                let barrier = &barrier;
                scope.spawn(move || {
                    barrier.wait();
                    op.store(home, owner, &WriteState::default()).unwrap();
                });
            }
        });
        let after = json!({"owner":owner,"views":[first,second]});
        assert_eq!(
            Operation::List.store(home, &owner, &WriteState::default())?,
            after
        );
        assert_eq!(
            edit(save, &owner, first.clone()).store(home, &owner, &WriteState::default())?,
            after
        );
        assert_eq!(
            Operation::List.store(home, &other, &WriteState::default())?,
            json!({"owner":other,"views":[]})
        );
        let mut stale = first.clone();
        stale["directory"] = json!("/different");
        for method in [save, remove] {
            assert!(
                edit(method, &owner, stale.clone())
                    .store(home, &owner, &WriteState::default())
                    .is_err()
            );
            assert!(
                edit(method, &other, first.clone())
                    .store(home, &owner, &WriteState::default())
                    .is_err()
            );
        }
        for _ in 0..2 {
            assert_eq!(
                edit(remove, &owner, first.clone()).store(home, &owner, &WriteState::default())?,
                json!({"owner":owner,"views":[second]})
            );
        }
        let path = home.join(format!("agents-web-views-{owner}.json"));
        #[cfg(unix)]
        assert_eq!(
            std::fs::metadata(&path)?.permissions().mode() & 0o777,
            0o600
        );
        let corrupt = json!([view("Duplicate"), view("Duplicate")]).to_string();
        write_settings(&path, &corrupt)?;
        let identity = Operation::parse("web/catalogViews/owner", Some(&json!({}))).unwrap();
        assert_eq!(
            identity.store(home, &owner, &WriteState::default())?,
            json!({"owner":owner})
        );
        assert!(
            edit(save, &owner, first)
                .store(home, &owner, &WriteState::default())
                .is_err()
        );
        assert_eq!(std::fs::read_to_string(&path)?, corrupt);
        Ok(())
    }

    #[test]
    fn older_clients_keep_their_file_and_win_name_collisions() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let home = dir.path();
        let owner = "a".repeat(64);
        let other = "b".repeat(64);
        let old = view("Original");
        let mut uncolored = view("Queue");
        uncolored["color"] = json!("none");
        let mut ordinary = view("Queue");
        ordinary["color"] = json!("rose");
        let apply = |operation: Operation| operation.store(home, &owner, &WriteState::default());
        let update = |save: bool, view: &Value, extended: bool| {
            let method = if save {
                "web/catalogViews/save"
            } else {
                "web/catalogViews/remove"
            };
            let mut input = json!({"owner":owner,"view":view});
            if extended {
                input["includeNoColor"] = json!(true);
            }
            apply(Operation::parse(method, Some(&input)).unwrap())
        };
        let path = home.join(format!("agents-web-views-{owner}.json"));
        let extras = home.join(format!("agents-web-views-nocolor-{owner}.json"));
        update(true, &old, false)?;
        let before = std::fs::read(&path)?;
        assert!(!extras.exists());
        assert!(
            !apply(Operation::List)?["views"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        assert!(
            Operation::parse(
                "web/catalogViews/save",
                Some(&json!({"owner":owner,"view":uncolored}))
            )
            .is_none()
        );
        update(true, &uncolored, true)?;
        assert_eq!(std::fs::read(&path)?, before);
        assert_eq!(
            apply(Operation::List)?,
            json!({"owner":owner,"views":[old]})
        );
        assert_eq!(
            apply(Operation::ListIncludingNoColor)?,
            json!({"owner":owner,"views":[old,uncolored],"supportsNoColor":true,"supportsRename":true,"supportsTerminalViews":true})
        );
        assert_eq!(
            Operation::ListIncludingNoColor.store(home, &other, &WriteState::default())?["views"],
            json!([])
        );
        #[cfg(unix)]
        assert_eq!(
            std::fs::metadata(&extras)?.permissions().mode() & 0o777,
            0o600
        );
        assert!(update(true, &ordinary, true).is_err());
        assert!(update(false, &ordinary, true).is_err());
        let saved_extra = std::fs::read(&extras)?;
        update(true, &ordinary, false)?;
        assert_eq!(std::fs::read(&extras)?, saved_extra);
        assert_eq!(
            apply(Operation::ListIncludingNoColor)?["views"],
            json!([old, ordinary])
        );
        assert!(update(false, &uncolored, true).is_err());
        assert!(update(true, &uncolored, true).is_err());
        update(false, &ordinary, true)?;
        assert_eq!(
            apply(Operation::ListIncludingNoColor)?["views"],
            json!([old, uncolored])
        );
        update(false, &uncolored, true)?;
        assert!(!extras.exists());
        assert_eq!(std::fs::read(&path)?, before);
        Ok(())
    }

    #[test]
    fn ringing_views_negotiate_separate_storage_and_share_owner_limits() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let home = dir.path();
        let owner = "a".repeat(64);
        let store = |op: Operation| op.store(home, &owner, &WriteState::default());
        let save = "web/catalogViews/save";
        let mut terminal = view("All shells");
        terminal["filter"] = json!("terminals");
        let mut ringing = view("Waiting shells");
        ringing["filter"] = json!("ringing");
        ringing["color"] = json!("none");
        ringing["directory"] = json!("/workspace");
        let params = |v: &Value| json!({"owner":owner,"view":v,"includeNoColor":true,"includeTerminals":true});
        let legacy = params(&terminal);
        store(Operation::parse(save, Some(&legacy)).unwrap())?;
        let path = home.join(format!("agents-web-views-terminals-{owner}.json"));
        let original = std::fs::read(&path)?;
        let mut incoming = params(&ringing);
        assert!(Operation::parse(save, Some(&incoming)).is_none());
        incoming["includeRinging"] = json!(true);
        let listed = store(Operation::parse(save, Some(&incoming)).unwrap())?;
        assert_eq!(listed["views"], json!([terminal, ringing]));
        assert_eq!(std::fs::read(&path)?, original);
        let old = store(Operation::ListIncludingTerminals)?;
        assert_eq!(old["views"], json!([terminal]));
        assert_eq!(old["supportsRingingTerminalViews"], true);
        assert_eq!(
            store(Operation::ListIncludingRinging)?["views"],
            listed["views"]
        );
        let mut conflict = incoming.clone();
        conflict["newName"] = json!("All shells");
        let rename = Operation::parse("web/catalogViews/rename", Some(&conflict)).unwrap();
        assert!(store(rename).is_err());
        let mut incomplete = incoming.clone();
        incomplete["includeTerminals"] = json!(false);
        assert!(Operation::parse(save, Some(&incomplete)).is_none());
        store(Operation::parse("web/catalogViews/remove", Some(&incoming)).unwrap())?;
        assert!(
            !home
                .join(format!("agents-web-views-ringing-{owner}.json"))
                .exists()
        );
        assert_eq!(std::fs::read(path)?, original);
        Ok(())
    }

    #[test]
    fn terminal_views_share_names_and_budget_without_changing_older_files() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let home = dir.path();
        let owner = "a".repeat(64);
        let store = |op: Operation| op.store(home, &owner, &WriteState::default());
        let save = "web/catalogViews/save";
        let remove = "web/catalogViews/remove";
        let base = view("Earlier");
        store(edit(save, &owner, base.clone()))?;
        let mut no_color = view("Uncolored");
        no_color["color"] = json!("none");
        let change =
            |method: &str, view: &Value, terminals: bool| {
                Operation::parse(method, Some(&json!({
                "owner":owner, "view":view, "includeNoColor":true, "includeTerminals":terminals
            }))).unwrap()
            };
        store(change(save, &no_color, false))?;
        let ordinary_file = home.join(format!("agents-web-views-{owner}.json"));
        let uncolored_file = home.join(format!("agents-web-views-nocolor-{owner}.json"));
        let terminal_file = home.join(format!("agents-web-views-terminals-{owner}.json"));
        let ordinary_bytes = std::fs::read(&ordinary_file)?;
        let uncolored_bytes = std::fs::read(&uncolored_file)?;
        let mut terminal = view("Shells");
        terminal["filter"] = json!("terminals");
        terminal["color"] = json!("none");
        assert_eq!(
            store(change(save, &terminal, true))?["views"],
            json!([base, terminal, no_color])
        );
        assert_eq!(std::fs::read(&ordinary_file)?, ordinary_bytes);
        assert_eq!(std::fs::read(&uncolored_file)?, uncolored_bytes);
        assert_eq!(store(Operation::List)?["views"], json!([base]));
        assert_eq!(
            store(Operation::ListIncludingNoColor)?["views"],
            json!([base, no_color])
        );
        let shadow = view("Shells");
        store(edit(save, &owner, shadow.clone()))?;
        assert_eq!(
            store(Operation::ListIncludingTerminals)?["views"],
            json!([base, shadow, no_color])
        );
        assert!(store(change(remove, &terminal, true)).is_err());
        store(edit(remove, &owner, shadow))?;
        assert_eq!(
            store(Operation::ListIncludingTerminals)?["views"],
            json!([base, terminal, no_color])
        );
        let mut large = terminal.clone();
        large["name"] = json!("Large");
        large["directory"] = json!(format!("/{}", "x".repeat(MAX_BYTES as usize - 200)));
        assert!(store(change(save, &large, true)).is_err());
        store(change(remove, &terminal, true))?;
        assert!(!terminal_file.exists());
        assert_eq!(std::fs::read(ordinary_file)?, ordinary_bytes);
        assert_eq!(std::fs::read(uncolored_file)?, uncolored_bytes);
        Ok(())
    }

    #[test]
    fn extended_saves_share_the_ordinary_budget() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let home = dir.path();
        let owner = "a".repeat(64);
        let path = home.join(format!("agents-web-views-{owner}.json"));
        let extended = home.join(format!("agents-web-views-nocolor-{owner}.json"));
        let mut ordinary = view("Existing");
        ordinary["directory"] = json!(format!("/{}", "a".repeat(MAX_BYTES as usize - 180)));
        let current_file = serde_json::to_string(&vec![&ordinary])?;
        assert!(current_file.len() < MAX_BYTES as usize);
        write_settings(&path, &current_file)?;
        let mut side = view("Extra");
        side["color"] = json!("none");
        side["directory"] = json!(format!("/{}", "b".repeat(256)));
        let update = Operation::parse(
            "web/catalogViews/save",
            Some(&json!({"owner":owner,"view":side,"includeNoColor":true})),
        )
        .unwrap();
        let error = update
            .store(home, &owner, &WriteState::default())
            .unwrap_err();
        assert!(error.to_string().contains("full"));
        assert!(!extended.exists());
        assert_eq!(std::fs::read_to_string(&path)?, current_file);
        Ok(())
    }

    fn rename(owner: &str, old: &Value, new_name: &str) -> Operation {
        Operation::parse(
            "web/catalogViews/rename",
            Some(&json!({"owner":owner,"view":old,"newName":new_name,"includeNoColor":true})),
        )
        .unwrap()
    }

    #[test]
    fn rename_preserves_filters_and_checks_old_view_and_both_name_sets() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let home = dir.path();
        let owner = "a".repeat(64);
        let file = home.join(format!("agents-web-views-{owner}.json"));
        let extra = home.join(format!("agents-web-views-nocolor-{owner}.json"));
        let apply = |op: Operation| op.store(home, &owner, &WriteState::default());
        let mut old = view("Draftss");
        old["filter"] = json!("drafts");
        old["draftsWithAttachments"] = json!(true);
        old["color"] = json!("none");
        old["directory"] = json!("/projects/Å\tβ");
        let ordinary = view("Existing");
        apply(edit("web/catalogViews/save", &owner, ordinary.clone()))?;
        write_settings(&extra, &json!([old]).to_string())?;
        let original = std::fs::read(&file)?;
        let saved = std::fs::read(&extra)?;
        let mut changed = old.clone();
        changed["directory"] = json!("/different");
        for op in [
            rename(&owner, &old, "Existing"),
            rename(&owner, &ordinary, "Draftss"),
            rename(&owner, &changed, "Different"),
            rename(&"b".repeat(64), &old, "Other owner"),
        ] {
            assert!(apply(op).is_err());
        }
        assert_eq!(std::fs::read(&extra)?, saved);
        assert_eq!(std::fs::read(&file)?, original);
        let mut desired = old.clone();
        desired["name"] = json!("Drafts");
        assert_eq!(
            apply(rename(&owner, &old, "Drafts"))?["views"],
            json!([desired, ordinary])
        );
        assert_eq!(apply(Operation::List)?["views"], json!([ordinary]));
        assert_eq!(std::fs::read(&file)?, original);
        assert!(apply(rename(&owner, &old, "Stale copy")).is_err());
        for name in ["", " leading", "trailing ", "bad\nname", &"α".repeat(65)] {
            let params = json!({"owner":owner,"view":desired,"newName":name,"includeNoColor":true});
            assert!(Operation::parse("web/catalogViews/rename", Some(&params)).is_none());
        }
        let params = json!({"owner":owner,"view":ordinary,"newName":"Different"});
        assert!(Operation::parse("web/catalogViews/rename", Some(&params)).is_none());
        let params =
            json!({"owner":owner,"view":ordinary,"newName":"Different","includeNoColor":true});
        assert!(Operation::parse("web/catalogViews/save", Some(&params)).is_none());
        Ok(())
    }

    #[test]
    fn rename_at_capacity_allows_one_concurrent_writer_and_preserves_rejected_changes()
    -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let home = dir.path();
        let owner = "a".repeat(64);
        let path = home.join(format!("agents-web-views-{owner}.json"));
        let mut old = view("Older");
        old["directory"] = json!("/");
        let room = MAX_BYTES as usize - serde_json::to_vec(&json!([old]))?.len();
        old["directory"] = json!(format!("/{}", "x".repeat(room)));
        let bytes = serde_json::to_vec(&json!([old]))?;
        assert_eq!(bytes.len(), MAX_BYTES as usize);
        write_settings(&path, std::str::from_utf8(&bytes)?)?;
        let apply = |op: Operation| op.store(home, &owner, &WriteState::default());
        assert!(apply(rename(&owner, &old, "Longer")).is_err());
        assert_eq!(std::fs::read(&path)?, bytes);
        let cancelled = WriteState::default();
        assert!(cancelled.cancel());
        assert!(
            rename(&owner, &old, "First")
                .store(home, &owner, &cancelled)
                .is_err()
        );
        assert_eq!(std::fs::read(&path)?, bytes);
        let gate = std::sync::Barrier::new(2);
        let winner = std::thread::scope(|scope| {
            let first = scope.spawn(|| {
                gate.wait();
                apply(rename(&owner, &old, "First"))
            });
            gate.wait();
            let other = apply(rename(&owner, &old, "Other"));
            let first = first.join().unwrap();
            assert_ne!(first.is_ok(), other.is_ok());
            if first.is_ok() { "First" } else { "Other" }
        });
        old["name"] = json!(winner);
        assert_eq!(
            apply(Operation::ListIncludingNoColor)?["views"],
            json!([old])
        );
        Ok(())
    }

    #[test]
    fn validates_stored_and_wire_values_including_native_paths() {
        let parse = |v| {
            Operation::parse(
                "web/catalogViews/save",
                Some(&json!({"owner":"a".repeat(64),"view":v})),
            )
        };
        for path in [
            "",
            "/",
            "/with spaces",
            "/work/a\tb\nc",
            "C:/",
            r"C:\Project One",
            r"\\host\share",
        ] {
            let mut data = view("α");
            data["directory"] = json!(path);
            assert!(parse(data).is_some(), "{path}");
        }
        for (key, bad) in [
            ("filter", json!("ready")),
            ("color", json!("yellow")),
            ("name", json!("  ")),
            ("name", json!("a\nb")),
            ("name", json!("x".repeat(65))),
            ("directory", json!("relative/path")),
            ("directory", json!("/a\0b")),
            ("directory", json!("C:\\a\tb")),
            ("directory", json!("C:relative")),
            ("directory", json!(r"\\host")),
            ("draftsWithAttachments", json!(true)),
            ("draftsWithAttachments", json!(1)),
            ("unexpected", json!(true)),
        ] {
            let mut data = view("Filtered");
            data[key] = bad;
            assert!(parse(data).is_none(), "{key}");
        }
        let mut drafts = view("Files");
        drafts["color"] = json!("any");
        drafts["filter"] = json!("drafts");
        drafts["draftsWithAttachments"] = json!(true);
        assert!(parse(drafts).is_some());
        let mut terminals = view("Local shells");
        terminals["filter"] = json!("terminals");
        assert!(parse(terminals.clone()).is_none());
        assert!(Operation::parse("web/catalogViews/save", Some(&json!({
            "owner":"a".repeat(64),"includeNoColor":true,"includeTerminals":true,"view":terminals
        }))).is_some());
        assert!(
            Operation::parse("web/catalogViews/list", Some(&json!({"owner":"other"}))).is_none()
        );
        assert!(
            Operation::parse("web/catalogViews/owner", Some(&json!({"owner":"other"}))).is_none()
        );
        assert!(
            Operation::parse(
                "web/catalogViews/remove",
                Some(&json!({"owner":"../../bad","view":view("x")}))
            )
            .is_none()
        );
    }

    #[test]
    fn cancelled_edits_waiting_on_file_lock_cannot_commit() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let home = dir.path();
        let owner = "a".repeat(64);
        let path = home.join(format!("agents-web-views-{owner}.json"));
        let original = view("Original");
        let write = WriteState::default();
        let before =
            edit("web/catalogViews/save", &owner, original.clone()).store(home, &owner, &write)?;
        assert!(!write.cancel());
        for op in [
            edit("web/catalogViews/save", &owner, view("Late")),
            edit("web/catalogViews/remove", &owner, original),
        ] {
            let write = WriteState::default();
            let started = std::sync::Barrier::new(2);
            let lock = lock_for_update(&path)?;
            std::thread::scope(|s| {
                let waiter = s.spawn(|| {
                    started.wait();
                    op.store(home, &owner, &write)
                });
                started.wait();
                assert!(write.cancel());
                drop(lock);
                let result = waiter.join().unwrap();
                assert_eq!(result.unwrap_err().to_string(), ACCOUNT_CHANGED);
            });
            assert_eq!(
                Operation::List.store(home, &owner, &WriteState::default())?,
                before
            );
        }
        Ok(())
    }
}
