//! Private, byte-preserving storage shared by native and web prompt uploads.

use anyhow::Context;
use anyhow::ensure;
use codex_protocol::ThreadId;
use sha2::Digest;
use sha2::Sha256;
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::path::PathBuf;

#[cfg(windows)]
#[path = "prompt_files_windows.rs"]
mod platform;

/// Decode a prompt file in its upload buffer.
pub fn decode_upload(data_base64: String) -> Result<Vec<u8>, &'static str> {
    let mut bytes = data_base64.into_bytes();
    let len = base64_simd::STANDARD
        .decode_inplace(&mut bytes)
        .map_err(|_| "The file data is not valid base64.")?
        .len();
    bytes.truncate(len);
    Ok(bytes)
}

/// Validate an attachment basename on the storage host.
pub fn validate_name(name: &str) -> Result<(), &'static str> {
    if name.trim().is_empty()
        || name.len() > 255
        || matches!(name, "." | "..")
        || name.contains(['/', '\\'])
        || name.chars().any(char::is_control)
    {
        return Err("Choose a file with a single filename of up to 255 bytes.");
    }
    #[cfg(windows)]
    if name.ends_with(['.', ' '])
        || name.contains(['<', '>', ':', '"', '|', '?', '*'])
        || codex_utils_path_uri::is_windows_device_name(name)
    {
        return Err("Choose a filename supported by Windows.");
    }
    Ok(())
}

/// Reuse an unchanged file, or write its bytes atomically under a private directory.
pub fn store(
    home: &Path,
    thread_id: ThreadId,
    name: &str,
    bytes: &[u8],
) -> anyhow::Result<PathBuf> {
    validate_name(name).map_err(anyhow::Error::msg)?;
    let mut hash = Sha256::new();
    hash.update(thread_id.to_string());
    hash.update(name.as_bytes());
    hash.update([0]);
    hash.update(bytes);
    let id = format!("prompt-{:x}", hash.finalize());
    let home = home
        .canonicalize()
        .context("The daemon's attachment directory is unavailable.")?;
    let path = home.join("attachments").join(&id).join(name);
    ensure!(
        path.to_str().is_some(),
        "The attachment path is not valid UTF-8."
    );
    platform::store(&home, &id, name, bytes)
        .context("Could not save the prompt file in the daemon's private attachments directory.")?;
    Ok(path)
}

#[cfg(unix)]
/// Open the daemon attachment directory without following any component.
pub fn open_attachments(home: &Path, create: bool) -> std::io::Result<File> {
    use rustix::fs::CWD;
    use rustix::fs::Mode;
    use rustix::fs::OFlags;
    use rustix::fs::mkdirat;
    use rustix::fs::openat;
    use rustix::io::Errno;
    use std::io;
    use std::path::Component;

    let directory = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let mut components = home.components();
    if components.next() != Some(Component::RootDir) {
        return Err(io::Error::other("Invalid attachment directory."));
    }
    let mut dir = openat(CWD, "/", directory, Mode::empty())?;
    for component in components {
        let Component::Normal(name) = component else {
            return Err(io::Error::other("Invalid attachment directory."));
        };
        dir = openat(&dir, name, directory, Mode::empty())?;
    }
    if create {
        match mkdirat(&dir, "attachments", Mode::RWXU) {
            Ok(()) | Err(Errno::EXIST) => (),
            Err(e) => return Err(e.into()),
        }
    }
    Ok(openat(dir, "attachments", directory, Mode::empty())?.into())
}

fn verify_existing(mut file: File, bytes: &[u8]) -> anyhow::Result<()> {
    const CHANGED: &str = "The stored attachment has changed.";
    ensure!(file.metadata()?.len() == bytes.len() as u64, CHANGED);
    let mut buffer = vec![0; bytes.len().clamp(1, 128 * 1024)];
    for chunk in bytes.chunks(buffer.len()) {
        let data = &mut buffer[..chunk.len()];
        file.read_exact(data)?;
        ensure!(data == chunk, CHANGED);
    }
    ensure!(file.read(&mut buffer[..1])? == 0, CHANGED);
    Ok(())
}

#[cfg(unix)]
mod platform {
    use super::*;
    use rustix::fs::AtFlags;
    use rustix::fs::FileType;
    use rustix::fs::Mode;
    use rustix::fs::OFlags;
    use rustix::fs::linkat;
    use rustix::fs::mkdirat;
    use rustix::fs::openat;
    use rustix::fs::statat;
    use rustix::fs::unlinkat;
    use rustix::io::Errno;
    use std::io::Write;
    use std::os::unix::fs::MetadataExt;
    use uuid::Uuid;

    pub(super) fn store(home: &Path, id: &str, name: &str, bytes: &[u8]) -> anyhow::Result<()> {
        let root = super::open_attachments(home, true)?;
        let metadata = root.metadata()?;
        // SAFETY: geteuid has no preconditions.
        let uid = unsafe { libc::geteuid() };
        ensure!(
            metadata.uid() == uid && metadata.mode() & 0o022 == 0,
            "Untrusted attachment directory."
        );
        match mkdirat(&root, id, Mode::RWXU) {
            Ok(()) | Err(Errno::EXIST) => (),
            Err(err) => return Err(err.into()),
        }
        let flags = OFlags::CLOEXEC | OFlags::NOFOLLOW;
        let dir: File = openat(
            &root,
            id,
            OFlags::RDONLY | OFlags::DIRECTORY | flags,
            Mode::empty(),
        )?
        .into();
        let metadata = dir.metadata()?;
        ensure!(
            metadata.uid() == uid && metadata.mode() & 0o077 == 0,
            "Untrusted attachment directory."
        );
        let existing = || -> anyhow::Result<()> {
            let file: File = openat(
                &dir,
                name,
                OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOCTTY | flags,
                Mode::empty(),
            )?
            .into();
            let metadata = file.metadata()?;
            ensure!(
                metadata.is_file() && metadata.uid() == uid && metadata.mode() & 0o177 == 0,
                "Untrusted attachment file."
            );
            verify_existing(file, bytes)
        };
        match statat(&dir, name, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(meta) if FileType::from_raw_mode(meta.st_mode) == FileType::RegularFile => {
                return existing();
            }
            Ok(_) => anyhow::bail!("Untrusted attachment file."),
            Err(Errno::NOENT) => (),
            Err(err) => return Err(err.into()),
        }
        let staging = format!(".upload-{}", Uuid::now_v7());
        let mut file: File = openat(
            &root,
            &*staging,
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | flags,
            Mode::RUSR | Mode::WUSR,
        )?
        .into();
        let result = (|| {
            file.write_all(bytes)?;
            file.sync_all()?;
            match linkat(&root, &*staging, &dir, name, AtFlags::empty()) {
                Ok(()) => Ok(()),
                Err(Errno::EXIST) => existing(),
                Err(err) => Err(err.into()),
            }
        })();
        unlinkat(&root, &*staging, AtFlags::empty())?;
        result?;
        dir.sync_all()?;
        root.sync_all()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_upload_preserves_the_buffer_and_requires_canonical_padding() {
        let encoded = String::from("AP8=");
        let original = encoded.as_ptr();
        let bytes = decode_upload(encoded).unwrap();
        assert_eq!(bytes.as_ptr(), original);
        assert_eq!(bytes, [0, 255]);
        assert!(decode_upload(String::new()).unwrap().is_empty());
        for invalid in ["AP8", "AR==", "AP9=", "AP8=\n", "-_=="] {
            assert!(decode_upload(invalid.into()).is_err(), "{invalid:?}");
        }
    }
}
