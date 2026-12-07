use super::DaemonRpc;
use super::answer_choices::read_owner_identity;
use super::preferences::lock_for_update;
use super::preferences::valid_session_color;
use super::preferences::write_settings;
use anyhow::Context;
use anyhow::ensure;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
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

impl View {
    fn valid(&self) -> bool {
        !self.name.is_empty()
            && self.name.trim() == self.name
            && self.name.chars().count() <= 64
            && !self
                .name
                .chars()
                .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
            && matches!(
                self.filter.as_str(),
                "all" | "working" | "attention" | "unread" | "idle" | "saved" | "failed" | "drafts"
            )
            && (!self.drafts_with_attachments || self.filter == "drafts")
            && (matches!(self.color.as_str(), "" | "any") || valid_session_color(&self.color))
            && (self.directory.is_empty() || valid_directory(&self.directory))
    }
}

fn valid_directory(path: &str) -> bool {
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
}
pub(super) enum Operation {
    Owner,
    List,
    Save(Change),
    Remove(Change),
}

impl Operation {
    pub(super) fn parse(method: &str, params: Option<&Value>) -> Option<Self> {
        let params = params?;
        match method {
            "web/catalogViews/owner" => {
                return params.as_object()?.is_empty().then_some(Self::Owner);
            }
            "web/catalogViews/list" => return params.as_object()?.is_empty().then_some(Self::List),
            _ => (),
        }
        let change: Change = serde_json::from_value(params.clone()).ok()?;
        if change.owner.len() != 64
            || !change
                .owner
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || !change.view.valid()
        {
            return None;
        }
        match method {
            "web/catalogViews/save" => Some(Self::Save(change)),
            "web/catalogViews/remove" => Some(Self::Remove(change)),
            _ => None,
        }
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
        if matches!(self, Self::Owner) {
            return Ok(json!({"owner":owner,"accountPrincipal":account_principal}));
        }
        tokio::task::spawn_blocking(move || self.store(&home, &owner, &write)).await?
    }

    fn store(self, home: &Path, owner: &str, write: &WriteState) -> anyhow::Result<Value> {
        // Only the daemon-derived digest selects the file.
        let path = home.join(format!("agents-web-views-{owner}.json"));
        let change = match self {
            Self::Owner => return Ok(json!({"owner":owner})),
            Self::List => None,
            Self::Save(change) => Some((change, true)),
            Self::Remove(change) => Some((change, false)),
        };
        if let Some((change, _)) = &change {
            ensure!(owner == change.owner, ACCOUNT_CHANGED);
        }
        let _lock = change
            .as_ref()
            .map(|_| lock_for_update(&path))
            .transpose()
            .context("Could not lock saved views.")?;
        let mut views = read(&path)?;
        if let Some((change, save)) = change {
            let pos = views.binary_search_by(|v| v.name.cmp(&change.view.name));
            let changed = match (pos, save) {
                (Ok(i), _) if views[i] != change.view => anyhow::bail!(
                    "A different view uses that name. Reopen Saved views or choose another name."
                ),
                (Ok(i), false) => {
                    views.remove(i);
                    true
                }
                (Err(i), true) => {
                    views.insert(i, change.view);
                    true
                }
                _ => false,
            };
            if changed {
                let contents = serde_json::to_string(&views)?;
                ensure!(
                    contents.len() as u64 <= MAX_BYTES,
                    "Saved views are full. Remove a view before saving another."
                );
                // Only one of an account switch and the file replacement can win this request.
                ensure!(write.take(WriteState::COMMITTING), ACCOUNT_CHANGED);
                write_settings(&path, &contents).context("Could not save session views.")?;
            }
        }
        Ok(json!({"owner":owner,"views":views}))
    }
}

fn read(path: &Path) -> anyhow::Result<Vec<View>> {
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
        views.iter().all(View::valid) && views.windows(2).all(|pair| pair[0].name < pair[1].name),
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
