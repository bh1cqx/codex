use super::verify_existing;
use anyhow::Result;
use codex_utils_path::windows_private::create_private_file;
use codex_utils_path::windows_private::open_private_file;
use codex_utils_path::windows_private::pin_directory_ancestors;
use codex_utils_path::windows_private::pin_disk_path;
use codex_utils_path::windows_private::prepare_private_directory;
use std::fs;
use std::io::ErrorKind;
use std::io::Write;
use std::path::Path;

pub(super) fn store(home: &Path, id: &str, name: &str, bytes: &[u8]) -> Result<()> {
    let _home_guards = pin_directory_ancestors(home)?;
    let root = home.join("attachments");
    match fs::create_dir(&root) {
        Err(err) if err.kind() == ErrorKind::AlreadyExists => {}
        result => result?,
    }
    let _root_guard = pin_disk_path(&root)?;
    let (directory, _guard) = prepare_private_directory(&root.join(id))?;
    let path = directory.join(name);
    match open_private_file(&path) {
        Ok(file) => return verify_existing(file, bytes),
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(err.into()),
    }

    let mut staging = tempfile::Builder::new()
        .prefix(if name.starts_with('.') {
            "upload-"
        } else {
            ".upload-"
        })
        .make_in(directory, create_private_file)?;
    staging.write_all(bytes)?;
    staging.as_file().sync_all()?;
    match staging.persist_noclobber(&path) {
        Ok(_) => Ok(()),
        Err(err) if err.error.kind() == ErrorKind::AlreadyExists => {
            verify_existing(open_private_file(&path)?, bytes)
        }
        Err(err) => Err(err.error.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retries_reuse_the_original_file_without_overwriting_changes() -> Result<()> {
        let home = tempfile::tempdir()?;
        let name = "Résumé.bin";
        store(home.path(), "prompt-example", name, b"a\0b")?;
        store(home.path(), "prompt-example", name, b"a\0b")?;
        let path = home
            .path()
            .join("attachments")
            .join("prompt-example")
            .join(name);
        assert_eq!(fs::read(&path)?, b"a\0b");
        fs::write(&path, b"edited")?;
        assert!(store(home.path(), "prompt-example", name, b"a\0b").is_err());
        assert_eq!(fs::read(path)?, b"edited");
        Ok(())
    }
}
