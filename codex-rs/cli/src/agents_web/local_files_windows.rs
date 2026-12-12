use super::*;
use std::fs::OpenOptions;
use std::os::windows::fs::MetadataExt;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::Component;
use std::path::Prefix;
use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;
use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_WRITE;
use windows_sys::Win32::Storage::FileSystem::FILE_TYPE_DISK;
use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
use windows_sys::Win32::Storage::FileSystem::GetFileType;
use windows_sys::Win32::System::WindowsProgramming::DRIVE_CDROM;
use windows_sys::Win32::System::WindowsProgramming::DRIVE_FIXED;
use windows_sys::Win32::System::WindowsProgramming::DRIVE_RAMDISK;
use windows_sys::Win32::System::WindowsProgramming::DRIVE_REMOVABLE;

fn local_disk(path: &Path) -> io::Result<()> {
    let mut parts = path.components();
    let Some(Component::Prefix(prefix)) = parts.next() else {
        return Err(unsupported());
    };
    let (Prefix::Disk(drive) | Prefix::VerbatimDisk(drive)) = prefix.kind() else {
        return Err(unsupported());
    };
    let root = [u16::from(drive), b':' as u16, b'\\' as u16, 0];
    // SAFETY: root contains a NUL-terminated, absolute drive root.
    if !matches!(
        unsafe { GetDriveTypeW(root.as_ptr()) },
        DRIVE_FIXED | DRIVE_REMOVABLE | DRIVE_CDROM | DRIVE_RAMDISK
    ) {
        return Err(unsupported());
    }
    for part in parts {
        if let Component::Normal(name) = part {
            let text = name.to_string_lossy();
            let start = text
                .split('.')
                .next()
                .unwrap_or_default()
                .trim_end()
                .to_ascii_uppercase();
            if text.contains(':')
                || matches!(
                    start.as_str(),
                    "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
                )
                || (start.starts_with("COM") || start.starts_with("LPT"))
                    && start[3..]
                        .chars()
                        .all(|c| c.is_ascii_digit() || matches!(c, '¹' | '²' | '³'))
            {
                return Err(unsupported());
            }
        }
    }
    Ok(())
}

fn pin(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    // SAFETY: the File owns a live handle for this call.
    if unsafe { GetFileType(file.as_raw_handle()) } != FILE_TYPE_DISK
        || file.metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    {
        return Err(unsupported());
    }
    Ok(file)
}

pub(super) fn open(path: &Path, regular_file: bool) -> io::Result<File> {
    if regular_file {
        return Err(unsupported());
    }
    local_disk(path)?;
    let canonical = std::fs::canonicalize(path)?;
    local_disk(&canonical)?;
    pin(&canonical)
}

// The selected handle disallows renames. Pin every directory component during path-based enumeration.
fn directory_path(path: &Path) -> io::Result<(PathBuf, Vec<File>)> {
    let canonical = std::fs::canonicalize(path)?;
    local_disk(&canonical)?;
    let mut parents = canonical.ancestors().collect::<Vec<_>>();
    parents.reverse();
    let locks = parents
        .into_iter()
        .map(pin)
        .collect::<io::Result<Vec<_>>>()?;
    Ok((canonical, locks))
}
fn kind(m: &Metadata) -> &'static str {
    if m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        "symlink"
    } else if m.is_file() {
        "file"
    } else if m.is_dir() {
        "directory"
    } else {
        "other"
    }
}
pub(super) fn listing(file: &File, path: &Path) -> io::Result<(Vec<Entry>, bool)> {
    let (canonical, _locks) = directory_path(path)?;
    same_file(file, &canonical)?;
    let mut entries = Vec::new();
    for item in std::fs::read_dir(canonical)? {
        let entry = item?;
        if entries.len() == DIRECTORY_ENTRIES {
            sort_entries(&mut entries);
            return Ok((entries, true));
        }
        entries.push(Entry {
            name: entry.file_name().to_string_lossy().into_owned(),
            kind: kind(&std::fs::symlink_metadata(entry.path())?),
        });
    }
    sort_entries(&mut entries);
    Ok((entries, false))
}
fn same_file(selected: &File, path: &Path) -> io::Result<()> {
    use windows_sys::Win32::Storage::FileSystem::BY_HANDLE_FILE_INFORMATION;
    use windows_sys::Win32::Storage::FileSystem::GetFileInformationByHandle;
    fn identity(file: &File) -> io::Result<(u32, u32, u32)> {
        let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
        // SAFETY: file holds a valid handle; successful completion initializes info.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let info = unsafe { info.assume_init() };
        Ok((
            info.dwVolumeSerialNumber,
            info.nFileIndexHigh,
            info.nFileIndexLow,
        ))
    }
    if identity(selected)? != identity(&pin(path)?)? {
        return Err(io::Error::other("Selected directory changed."));
    }
    Ok(())
}
pub(super) fn archive(writer: &mut impl Write, target: Target) -> io::Result<()> {
    let (canonical, _locks) = directory_path(&target.path)?;
    same_file(&target.file, &canonical)?;
    let mut archive = tar::Builder::new(io::BufWriter::with_capacity(CHUNK_BYTES, writer));
    walk(
        &mut archive,
        &canonical,
        Path::new(&target.name),
        &target.file,
        0,
    )?;
    archive.into_inner()?.flush()
}
fn walk<W: Write>(
    archive: &mut tar::Builder<W>,
    disk: &Path,
    member: &Path,
    file: &File,
    depth: usize,
) -> io::Result<()> {
    let meta = file.metadata()?;
    append(archive, member, file, &meta)?;
    if !meta.is_dir() {
        return Ok(());
    }
    if depth >= ARCHIVE_DEPTH {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Directory is nested too deeply.",
        ));
    }
    for entry in std::fs::read_dir(disk)? {
        let entry = entry?;
        let path = entry.path();
        if !matches!(
            kind(&std::fs::symlink_metadata(&path)?),
            "file" | "directory"
        ) {
            continue;
        }
        let name = entry.file_name();
        member_name(&name)?;
        let child = pin(&path)?;
        walk(archive, &path, &member.join(name), &child, depth + 1)?;
    }
    Ok(())
}
