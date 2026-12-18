use super::*;
use rustix::fs::AtFlags;
use rustix::fs::CWD;
use rustix::fs::Dir;
use rustix::fs::FileType;
use rustix::fs::Mode;
use rustix::fs::OFlags;
use rustix::fs::fstat;
use rustix::fs::openat;
use rustix::fs::statat;
use std::collections::HashSet;
use std::ffi::CStr;
use std::ffi::OsStr;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;

const READ: OFlags = OFlags::RDONLY
    .union(OFlags::NONBLOCK)
    .union(OFlags::NOCTTY)
    .union(OFlags::CLOEXEC);

#[cfg(target_os = "linux")]
fn valid_fs(file: &File) -> io::Result<()> {
    {
        // A regular-looking procfs/sysfs entry can generate data or act on the kernel when opened.
        let magic = rustix::fs::fstatfs(file)?.f_type as u32;
        if [
            libc::PROC_SUPER_MAGIC as u32,
            libc::SYSFS_MAGIC as u32,
            libc::CGROUP_SUPER_MAGIC as u32,
            libc::CGROUP2_SUPER_MAGIC as u32,
            libc::DEBUGFS_MAGIC as u32,
            libc::TRACEFS_MAGIC as u32,
            libc::BPF_FS_MAGIC as u32,
            libc::SECURITYFS_MAGIC as u32,
            libc::SELINUX_MAGIC as u32,
            libc::DEVPTS_SUPER_MAGIC as u32,
            libc::NSFS_MAGIC as u32,
        ]
        .contains(&magic)
        {
            return Err(unsupported());
        }
    }
    Ok(())
}

fn restricted(path: &Path) -> bool {
    ["/proc", "/sys", "/dev", "/System/Volumes/VM"]
        .iter()
        .any(|prefix| path.starts_with(prefix))
}

#[cfg(target_os = "linux")]
fn read_pinned(pin: File) -> io::Result<File> {
    use std::os::fd::AsRawFd;
    let meta = pin.metadata()?;
    if !meta.is_dir() && !meta.is_file() {
        return Err(unsupported());
    }
    valid_fs(&pin)?;
    // The proc link here belongs to our newly opened handle, never to the requested path.
    let selected = PathBuf::from(format!("/proc/self/fd/{}", pin.as_raw_fd()));
    Ok(rustix::fs::open(selected, READ, Mode::empty())?.into())
}

pub(super) fn open(path: &Path, regular_file: bool) -> io::Result<File> {
    if restricted(path)
        || (regular_file
            && path
                .components()
                .any(|p| p == std::path::Component::ParentDir))
    {
        return Err(unsupported());
    }
    let canonical = (!regular_file)
        .then(|| std::fs::canonicalize(path))
        .transpose()?;
    if canonical.as_deref().is_some_and(restricted) {
        return Err(unsupported());
    }
    #[cfg(target_os = "linux")]
    {
        // Bind the selected inode before opening it for data. Refuse special files before that open.
        let resolve = if regular_file {
            rustix::fs::ResolveFlags::NO_SYMLINKS
        } else {
            rustix::fs::ResolveFlags::NO_MAGICLINKS
        };
        let pin: File = rustix::fs::openat2(
            CWD,
            path,
            OFlags::PATH | OFlags::CLOEXEC,
            Mode::empty(),
            resolve,
        )
        .map_err(|err| {
            if err == rustix::io::Errno::LOOP {
                unsupported()
            } else {
                io::Error::from(err)
            }
        })?
        .into();
        read_pinned(pin)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let Some(canonical) = canonical else {
            return open_regular(path);
        };
        let meta = std::fs::metadata(&canonical)?;
        if !meta.is_dir() && !meta.is_file() {
            return Err(unsupported());
        }
        let file: File = openat(CWD, &canonical, READ | OFlags::NOFOLLOW, Mode::empty())?.into();
        let actual = file.metadata()?;
        verify_identity((actual.dev(), actual.ino()), (meta.dev(), meta.ino()))?;
        Ok(file)
    }
}

#[cfg(not(target_os = "linux"))]
fn open_regular(path: &Path) -> io::Result<File> {
    use std::path::Component;
    let (name, parent) = path
        .file_name()
        .zip(path.parent())
        .ok_or_else(unsupported)?;
    let directory = READ | OFlags::DIRECTORY | OFlags::NOFOLLOW;
    let mut dir = openat(CWD, "/", directory, Mode::empty())?;
    for component in parent.components() {
        if let Component::Normal(component) = component {
            dir = openat(&dir, component, directory, Mode::empty())?;
        }
    }
    let expected = statat(&dir, name, AtFlags::SYMLINK_NOFOLLOW)?;
    if FileType::from_raw_mode(expected.st_mode) != FileType::RegularFile {
        return Err(unsupported());
    }
    let file = openat(&dir, name, READ | OFlags::NOFOLLOW, Mode::empty())?;
    let actual = fstat(&file)?;
    verify_identity(
        (actual.st_dev, actual.st_ino),
        (expected.st_dev, expected.st_ino),
    )?;
    Ok(file.into())
}

#[cfg(any(not(target_os = "linux"), test))]
fn verify_identity<T: PartialEq>(actual: T, expected: T) -> io::Result<()> {
    if actual != expected {
        return Err(io::Error::new(
            io::ErrorKind::WouldBlock,
            "Selected file changed.",
        ));
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn replaced_inode_or_device_returns_a_retryable_read_error() {
    assert!(verify_identity((1, 2), (1, 2)).is_ok());
    for observed in [(1, 3), (2, 2)] {
        let error = verify_identity(observed, (1, 2)).unwrap_err();
        assert_eq!(Failure::from(error).0, StatusCode::SERVICE_UNAVAILABLE);
    }
}

fn kind(file_type: FileType) -> &'static str {
    match file_type {
        FileType::RegularFile => "file",
        FileType::Directory => "directory",
        FileType::Symlink => "symlink",
        _ => "other",
    }
}
fn child_type(parent: &File, name: &CStr) -> io::Result<FileType> {
    Ok(FileType::from_raw_mode(
        statat(parent, name, AtFlags::SYMLINK_NOFOLLOW)?.st_mode,
    ))
}
fn dot(name: &CStr) -> bool {
    name.to_bytes() == b"." || name.to_bytes() == b".."
}

pub(super) fn listing(file: &File, _: &Path) -> io::Result<(Vec<Entry>, bool)> {
    let mut entries = Vec::new();
    for entry in Dir::read_from(file)? {
        let entry = entry?;
        let name = entry.file_name();
        if dot(name) {
            continue;
        }
        if entries.len() == DIRECTORY_ENTRIES {
            sort_entries(&mut entries);
            return Ok((entries, true));
        }
        let file_type = if entry.file_type() == FileType::Unknown {
            child_type(file, name)?
        } else {
            entry.file_type()
        };
        entries.push(Entry {
            name: name.to_string_lossy().into_owned(),
            kind: kind(file_type),
        });
    }
    sort_entries(&mut entries);
    Ok((entries, false))
}

pub(super) fn archive(writer: &mut impl Write, target: Target) -> io::Result<()> {
    member_name(OsStr::new(&target.name))?;
    let mut archive = tar::Builder::new(io::BufWriter::with_capacity(CHUNK_BYTES, writer));
    let mut ancestors = HashSet::new();
    walk(
        &mut archive,
        &target.file,
        Path::new(&target.name),
        &target.metadata,
        &mut ancestors,
    )?;
    archive.into_inner()?.flush()
}

fn walk<W: Write>(
    archive: &mut tar::Builder<W>,
    file: &File,
    path: &Path,
    meta: &Metadata,
    ancestors: &mut HashSet<(u64, u64)>,
) -> io::Result<()> {
    append(archive, path, file, meta)?;
    if !meta.is_dir() {
        return Ok(());
    }
    if ancestors.len() >= ARCHIVE_DEPTH {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Directory is nested too deeply.",
        ));
    }
    let key = (meta.dev(), meta.ino());
    ancestors.insert(key);
    for item in Dir::read_from(file)? {
        let entry = item?;
        let name = entry.file_name();
        if dot(name) {
            continue;
        }
        let child_stat = statat(file, name, AtFlags::SYMLINK_NOFOLLOW)?;
        let ty = FileType::from_raw_mode(child_stat.st_mode);
        if !matches!(ty, FileType::RegularFile | FileType::Directory)
            || child_stat.st_dev as u64 != meta.dev()
        {
            continue;
        }
        let component = OsStr::from_bytes(name.to_bytes());
        member_name(component)?;
        #[cfg(target_os = "linux")]
        let child = read_pinned(
            openat(
                file,
                name,
                OFlags::PATH | OFlags::CLOEXEC | OFlags::NOFOLLOW,
                Mode::empty(),
            )?
            .into(),
        )?;
        #[cfg(not(target_os = "linux"))]
        let child: File = openat(file, name, READ | OFlags::NOFOLLOW, Mode::empty())?.into();
        let opened = fstat(&child)?;
        if (
            opened.st_dev,
            opened.st_ino,
            FileType::from_raw_mode(opened.st_mode),
        ) != (child_stat.st_dev, child_stat.st_ino, ty)
        {
            return Err(io::Error::other("Directory changed while archiving."));
        }
        let meta = child.metadata()?;
        if !ancestors.contains(&(meta.dev(), meta.ino())) {
            walk(archive, &child, &path.join(component), &meta, ancestors)?;
        }
    }
    ancestors.remove(&key);
    Ok(())
}
