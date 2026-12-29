use anyhow::Context;
use anyhow::ensure;
use codex_protocol::protocol::MAX_THREAD_GOAL_OBJECTIVE_CHARS;
use codex_protocol::user_input::MAX_USER_INPUT_TEXT_CHARS;
use std::path::Path;
use uuid::Uuid;

// This is the stored wire format used by tui::goal_files.
const PREFIX: &str = "Read the Codex goal objective file at ";
const SUFFIX: &str = " before continuing.";
const ATTACHMENTS: &str = "attachments";
const FILENAME: &str = "goal-objective.md";
const FILE_ERROR: &str = "The saved goal objective file could not be opened safely.";
const WRITE_ERROR: &str = "The new goal objective file could not be saved safely.";

fn validate_length(text: &str) -> anyhow::Result<()> {
    ensure!(
        text.chars().count() <= MAX_USER_INPUT_TEXT_CHARS,
        "The goal objective exceeds the {MAX_USER_INPUT_TEXT_CHARS}-character editor limit."
    );
    Ok(())
}

fn referenced_id<'a>(home: &Path, objective: &'a str) -> Option<&'a str> {
    let raw = objective.strip_prefix(PREFIX)?.strip_suffix(SUFFIX)?;
    let path = Path::new(raw);
    let id = path.parent()?.file_name()?.to_str()?;
    let expected = home.join(ATTACHMENTS).join(id).join(FILENAME);
    (home.is_absolute() && Uuid::parse_str(id).is_ok() && expected.as_os_str() == path.as_os_str())
        .then_some(id)
}

pub(super) fn read_text(home: Option<&Path>, verified_objective: &str) -> anyhow::Result<String> {
    if verified_objective.starts_with(PREFIX) && verified_objective.ends_with(SUFFIX) {
        let home = home.context("The daemon did not provide its home for this goal attachment.")?;
        if let Some(id) = referenced_id(home, verified_objective) {
            return platform::read(home, id);
        }
    }
    validate_length(verified_objective)?;
    Ok(verified_objective.to_owned())
}

pub(super) struct PreparedObjective {
    objective: String,
    attachment: Option<platform::Attachment>,
    retain: bool,
}

impl PreparedObjective {
    pub(super) fn objective(&self) -> &str {
        &self.objective
    }

    // Call before sending the native mutation. A lost response can still mean it committed.
    pub(super) fn retain_on_drop(&mut self) {
        self.retain = true;
    }

    pub(super) fn discard(mut self) -> anyhow::Result<()> {
        if let Some(attachment) = self.attachment.take() {
            attachment
                .remove()
                .context("The unused goal attachment could not be removed.")?;
        }
        Ok(())
    }
}

impl Drop for PreparedObjective {
    fn drop(&mut self) {
        if !self.retain
            && let Some(attachment) = self.attachment.take()
        {
            let _ = attachment.remove();
        }
    }
}

pub(super) fn prepare_text(home: Option<&Path>, text: &str) -> anyhow::Result<PreparedObjective> {
    validate_length(text)?;
    let trimmed = text.trim();
    ensure!(!trimmed.is_empty(), "Goal objective must not be empty.");
    // A literal that looks like a TUI reference must not become a pointer on the next edit.
    let looks_like_reference = trimmed.starts_with(PREFIX)
        && trimmed.ends_with(SUFFIX)
        && home.is_none_or(|home| referenced_id(home, trimmed).is_some());
    if !looks_like_reference && text.chars().count() <= MAX_THREAD_GOAL_OBJECTIVE_CHARS {
        return Ok(PreparedObjective {
            objective: trimmed.to_owned(),
            attachment: None,
            retain: false,
        });
    }
    let home = home
        .filter(|p| p.is_absolute())
        .context("The daemon did not provide an absolute home for this goal attachment.")?;
    let id = Uuid::new_v4().to_string();
    let path = home.join(ATTACHMENTS).join(&id).join(FILENAME);
    let path = path
        .to_str()
        .context("The goal attachment path is not valid UTF-8.")?;
    let objective = format!("{PREFIX}{path}{SUFFIX}");
    ensure!(
        objective.chars().count() <= MAX_THREAD_GOAL_OBJECTIVE_CHARS,
        "The goal attachment path is too long."
    );
    let attachment = platform::create(home, &id, text.as_bytes())?;
    Ok(PreparedObjective {
        objective,
        attachment: Some(attachment),
        retain: false,
    })
}

#[cfg(unix)]
pub(super) use platform::attachments;

#[cfg(unix)]
mod platform {
    use super::*;
    use rustix::fs::AtFlags;
    use rustix::fs::CWD;
    use rustix::fs::Mode;
    use rustix::fs::OFlags;
    use rustix::fs::mkdirat;
    use rustix::fs::openat;
    use rustix::fs::statat;
    use rustix::fs::unlinkat;
    use rustix::io::Errno;
    use std::fs::File;
    use std::io::Read;
    use std::io::Write;
    use std::io::{self};
    use std::os::unix::fs::MetadataExt;
    use std::path::Component;

    const DIRECTORY: OFlags = OFlags::RDONLY
        .union(OFlags::DIRECTORY)
        .union(OFlags::NOFOLLOW)
        .union(OFlags::CLOEXEC);
    const FILE: OFlags = OFlags::NOFOLLOW
        .union(OFlags::NONBLOCK)
        .union(OFlags::NOCTTY)
        .union(OFlags::CLOEXEC);

    pub(in super::super) fn attachments(home: &Path, create: bool) -> io::Result<File> {
        let mut components = home.components();
        if components.next() != Some(Component::RootDir) {
            return Err(io::Error::other(FILE_ERROR));
        }
        let mut dir = openat(CWD, "/", DIRECTORY, Mode::empty())?;
        for component in components {
            let Component::Normal(name) = component else {
                return Err(io::Error::other(FILE_ERROR));
            };
            dir = openat(&dir, name, DIRECTORY, Mode::empty())?;
        }
        if create {
            match mkdirat(&dir, ATTACHMENTS, Mode::RWXU) {
                Ok(()) | Err(Errno::EXIST) => (),
                Err(e) => return Err(e.into()),
            }
        }
        Ok(openat(dir, ATTACHMENTS, DIRECTORY, Mode::empty())?.into())
    }

    pub(super) fn read(home: &Path, id: &str) -> anyhow::Result<String> {
        let root = attachments(home, false).context(FILE_ERROR)?;
        let dir = openat(&root, id, DIRECTORY, Mode::empty()).context(FILE_ERROR)?;
        let file: File = openat(&dir, FILENAME, OFlags::RDONLY | FILE, Mode::empty())
            .context(FILE_ERROR)?
            .into();
        let metadata = file.metadata().context(FILE_ERROR)?;
        ensure!(metadata.is_file() && metadata.nlink() == 1, "{FILE_ERROR}");
        const MAX_BYTES: usize = MAX_USER_INPUT_TEXT_CHARS * 4;
        let mut bytes = Vec::new();
        file.take((MAX_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .context(FILE_ERROR)?;
        ensure!(
            bytes.len() <= MAX_BYTES,
            "The goal objective exceeds the {MAX_USER_INPUT_TEXT_CHARS}-character editor limit."
        );
        let text = String::from_utf8(bytes)
            .map_err(|_| anyhow::anyhow!("The saved goal objective file is not valid UTF-8."))?;
        validate_length(&text)?;
        Ok(text)
    }

    pub(super) struct Attachment {
        root: File,
        dir: File,
        id: String,
        file: Option<File>,
    }

    fn same_entry(dir: &File, name: &str, handle: &File) -> io::Result<bool> {
        let stat = match statat(dir, name, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(stat) => stat,
            Err(Errno::NOENT) => return Ok(false),
            Err(e) => return Err(e.into()),
        };
        let original = rustix::fs::fstat(handle)?;
        Ok((stat.st_dev, stat.st_ino) == (original.st_dev, original.st_ino))
    }

    impl Attachment {
        pub(super) fn remove(self) -> io::Result<()> {
            if let Some(file) = &self.file
                && same_entry(&self.dir, FILENAME, file)?
            {
                unlinkat(&self.dir, FILENAME, AtFlags::empty())?;
            }
            if same_entry(&self.root, &self.id, &self.dir)? {
                unlinkat(&self.root, &self.id, AtFlags::REMOVEDIR)?;
            }
            Ok(())
        }
    }

    pub(super) fn create(home: &Path, id: &str, bytes: &[u8]) -> anyhow::Result<Attachment> {
        let root = attachments(home, true).context(WRITE_ERROR)?;
        mkdirat(&root, id, Mode::RWXU).context(WRITE_ERROR)?;
        let dir = openat(&root, id, DIRECTORY, Mode::empty())
            .context(WRITE_ERROR)?
            .into();
        let mut attachment = Attachment {
            root,
            dir,
            id: id.to_owned(),
            file: None,
        };
        let result = (|| -> io::Result<()> {
            let fd = openat(
                &attachment.dir,
                FILENAME,
                OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | FILE,
                Mode::RUSR | Mode::WUSR,
            )?;
            let file = attachment.file.insert(fd.into());
            file.write_all(bytes)?;
            file.sync_all()?;
            attachment.dir.sync_all()?;
            attachment.root.sync_all()?;
            Ok(())
        })();
        if let Err(error) = result {
            let _ = attachment.remove();
            return Err(error).context(WRITE_ERROR);
        }
        Ok(attachment)
    }
}

#[cfg(not(unix))]
mod platform {
    use super::*;
    pub(super) struct Attachment;
    pub(super) fn read(_: &Path, _: &str) -> anyhow::Result<String> {
        anyhow::bail!("File-backed goal editing is unavailable on this host.")
    }
    pub(super) fn create(_: &Path, _: &str, _: &[u8]) -> anyhow::Result<Attachment> {
        anyhow::bail!("File-backed goal editing is unavailable on this host.")
    }
    impl Attachment {
        pub(super) fn remove(self) -> std::io::Result<()> {
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inline_limits_count_unicode_scalars_without_a_home() -> anyhow::Result<()> {
        let text = "🧭".repeat(MAX_THREAD_GOAL_OBJECTIVE_CHARS);
        assert_eq!(prepare_text(None, &text)?.objective(), text);
        assert_eq!(
            prepare_text(None, "  revise\nthis  ")?.objective(),
            "revise\nthis"
        );
        assert_eq!(read_text(None, "quoted example")?, "quoted example");
        assert!(prepare_text(None, " \t\n").is_err());
        assert!(prepare_text(None, &(text + "x")).is_err());
        assert!(prepare_text(None, &"x".repeat(MAX_USER_INPUT_TEXT_CHARS + 1)).is_err());
        Ok(())
    }

    #[cfg(unix)]
    mod unix {
        use super::*;
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::fs::symlink;
        use std::path::PathBuf;

        fn file_path(prepared: &PreparedObjective) -> &Path {
            Path::new(
                prepared
                    .objective()
                    .strip_prefix(PREFIX)
                    .unwrap()
                    .strip_suffix(SUFFIX)
                    .unwrap(),
            )
        }

        fn attachment(home: &Path, bytes: &[u8]) -> anyhow::Result<(PathBuf, String)> {
            let dir = home.join(ATTACHMENTS).join(Uuid::new_v4().to_string());
            fs::create_dir_all(&dir)?;
            let file = dir.join(FILENAME);
            fs::write(&file, bytes)?;
            let reference = format!("{PREFIX}{}{SUFFIX}", file.display());
            Ok((file, reference))
        }

        #[test]
        fn stored_and_new_files_round_trip_whole_editor_text() -> anyhow::Result<()> {
            let temp = tempfile::tempdir()?;
            let home = temp.path().canonicalize()?;
            let original = format!("start\n{}\n", "🧭".repeat(MAX_THREAD_GOAL_OBJECTIVE_CHARS));
            let (old_file, reference) = attachment(&home, original.as_bytes())?;
            assert_eq!(read_text(Some(&home), &reference)?, original);
            let replacement = "🧭".repeat(MAX_USER_INPUT_TEXT_CHARS - 1) + "\n";
            let mut prepared = prepare_text(Some(&home), &replacement)?;
            let new_file = file_path(&prepared).to_owned();
            assert_ne!(new_file, old_file);
            assert_eq!(
                new_file.parent().unwrap().parent(),
                Some(home.join(ATTACHMENTS).as_path())
            );
            Uuid::parse_str(
                new_file
                    .parent()
                    .unwrap()
                    .file_name()
                    .unwrap()
                    .to_str()
                    .unwrap(),
            )?;
            assert_eq!(read_text(Some(&home), prepared.objective())?, replacement);
            assert_eq!(fs::metadata(&new_file)?.permissions().mode() & 0o077, 0);
            assert_eq!(
                fs::metadata(new_file.parent().unwrap())?
                    .permissions()
                    .mode()
                    & 0o077,
                0
            );
            prepared.retain_on_drop();
            drop(prepared);
            assert_eq!(fs::read(&new_file)?, replacement.as_bytes());
            assert_eq!(fs::read(&old_file)?, original.as_bytes());
            Ok(())
        }

        #[test]
        fn typed_reference_round_trips_as_literal_text() -> anyhow::Result<()> {
            let temp = tempfile::tempdir()?;
            let home = temp.path().canonicalize()?;
            let (old, literal) = attachment(&home, b"separate objective")?;
            let prepared = prepare_text(Some(&home), &literal)?;
            assert_ne!(prepared.objective(), literal);
            assert_eq!(read_text(Some(&home), prepared.objective())?, literal);
            assert_eq!(fs::read(old)?, b"separate objective");
            Ok(())
        }

        #[test]
        fn malformed_text_and_unavailable_files_are_not_partially_returned() -> anyhow::Result<()> {
            let temp = tempfile::tempdir()?;
            let home = temp.path().canonicalize()?;
            let (file, reference) = attachment(&home, &[0xff])?;
            assert!(read_text(Some(&home), &reference).is_err());
            fs::write(&file, "a".repeat(MAX_USER_INPUT_TEXT_CHARS + 1))?;
            assert!(read_text(Some(&home), &reference).is_err());
            fs::remove_file(&file)?;
            assert!(read_text(Some(&home), &reference).is_err());
            let outside = format!("{PREFIX}{}/example.md{SUFFIX}", home.display());
            assert_eq!(read_text(Some(&home), &outside)?, outside);
            let alternate = reference.replace("/attachments/", "/attachments/./");
            assert_eq!(read_text(Some(&home), &alternate)?, alternate);
            Ok(())
        }

        #[test]
        fn refuses_redirected_home_attachment_directories_and_files() -> anyhow::Result<()> {
            let temp = tempfile::tempdir()?;
            let dir = temp.path().canonicalize()?;
            let home = dir.join("home");
            let outside = dir.join("outside");
            fs::create_dir(&home)?;
            fs::create_dir(&outside)?;
            let long = "word".repeat(MAX_THREAD_GOAL_OBJECTIVE_CHARS);
            let alias = dir.join("alias");
            symlink(&home, &alias)?;
            assert!(prepare_text(Some(&alias), &long).is_err());
            symlink(&outside, home.join(ATTACHMENTS))?;
            assert!(prepare_text(Some(&home), &long).is_err());
            assert_eq!(fs::read_dir(&outside)?.count(), 0);
            fs::remove_file(home.join(ATTACHMENTS))?;
            let (file, reference) = attachment(&home, b"original")?;
            let target = outside.join("separate");
            fs::write(&target, "separate")?;
            fs::remove_file(&file)?;
            symlink(&target, &file)?;
            assert!(read_text(Some(&home), &reference).is_err());
            fs::remove_file(&file)?;
            fs::hard_link(&target, &file)?;
            assert!(read_text(Some(&home), &reference).is_err());
            let uuid_dir = file.parent().unwrap();
            fs::rename(uuid_dir, outside.join("displaced"))?;
            symlink(outside.join("displaced"), uuid_dir)?;
            assert!(read_text(Some(&home), &reference).is_err());
            assert_eq!(fs::read_to_string(&target)?, "separate");
            Ok(())
        }

        #[test]
        fn a_colliding_attachment_name_never_changes_an_existing_goal() -> anyhow::Result<()> {
            let temp = tempfile::tempdir()?;
            let home = temp.path().canonicalize()?;
            let (old, _) = attachment(&home, b"keep this objective")?;
            let id = old.parent().unwrap().file_name().unwrap().to_str().unwrap();
            assert!(platform::create(&home, id, b"replacement").is_err());
            assert_eq!(fs::read(old)?, b"keep this objective");
            Ok(())
        }

        #[test]
        fn cancellation_and_confirmed_rejection_remove_only_new_artifact() -> anyhow::Result<()> {
            let temp = tempfile::tempdir()?;
            let home = temp.path().canonicalize()?;
            let text = "a".repeat(MAX_THREAD_GOAL_OBJECTIVE_CHARS + 1);
            let (old, _) = attachment(&home, b"earlier objective")?;
            let canceled = prepare_text(Some(&home), &text)?;
            let folder = file_path(&canceled).parent().unwrap().to_owned();
            drop(canceled);
            assert!(!folder.exists());
            let mut rejected = prepare_text(Some(&home), &text)?;
            let folder = file_path(&rejected).parent().unwrap().to_owned();
            rejected.retain_on_drop();
            rejected.discard()?;
            assert!(!folder.exists());
            assert_eq!(fs::read_to_string(old)?, "earlier objective");
            Ok(())
        }

        #[test]
        fn cleanup_leaves_a_replacement_entry_or_directory_alone() -> anyhow::Result<()> {
            let temp = tempfile::tempdir()?;
            let home = temp.path().canonicalize()?;
            let text = "x".repeat(MAX_THREAD_GOAL_OBJECTIVE_CHARS + 1);
            let first = prepare_text(Some(&home), &text)?;
            let file = file_path(&first).to_owned();
            fs::remove_file(&file)?;
            fs::write(&file, "replacement")?;
            assert!(first.discard().is_err());
            assert_eq!(fs::read_to_string(&file)?, "replacement");
            let second = prepare_text(Some(&home), &text)?;
            let dir = file_path(&second).parent().unwrap().to_owned();
            let moved = home.join("original directory");
            fs::rename(&dir, &moved)?;
            fs::create_dir(&dir)?;
            fs::write(dir.join(FILENAME), "other")?;
            second.discard()?;
            assert_eq!(fs::read_to_string(dir.join(FILENAME))?, "other");
            assert!(!moved.join(FILENAME).exists());
            Ok(())
        }
    }
}
