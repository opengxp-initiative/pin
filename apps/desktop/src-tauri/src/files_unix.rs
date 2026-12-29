use super::{bounded_read, destination_digest, digest};
use crate::model::{Folder, Result, MAX_BYTES};
use std::{
    ffi::CString,
    fs::{File, OpenOptions},
    io::Write,
    os::unix::{
        fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
        io::{AsRawFd, FromRawFd},
    },
    path::{Component, Path},
};

/// Device and inode of an open file: the identity that survives renames.
pub fn file_id(file: &File) -> Result<(u64, u128)> {
    let meta = file.metadata().map_err(|e| e.to_string())?;
    Ok((meta.dev(), meta.ino() as u128))
}
pub fn open_root(path: &Path) -> Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)
        .map_err(|e| e.to_string())
}
pub fn check_root(folder: &Folder) -> Result<()> {
    let current = open_root(&folder.path)?
        .metadata()
        .map_err(|e| e.to_string())?;
    let original = folder.root.metadata().map_err(|e| e.to_string())?;
    if current.dev() != original.dev() || current.ino() != original.ino() {
        return Err("Selected folder changed; select it again".into());
    }
    Ok(())
}
pub fn read(root: &File, relative: &str) -> Result<Vec<u8>> {
    let (parent, name) = parent(root, relative)?;
    let file = open_at(
        &parent,
        &name,
        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK,
    )?;
    let bytes = bounded_read(file)?;
    verify_parent(root, relative, &parent)?;
    Ok(bytes)
}
pub fn destination_bytes(root: &File, relative: &str) -> Result<Option<Vec<u8>>> {
    let (directory, name) = parent(root, relative)?;
    let fd = unsafe {
        libc::openat(
            directory.as_raw_fd(),
            name.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::ENOENT) {
            return Ok(None);
        }
        return Err(error.to_string());
    }
    let bytes = bounded_read(unsafe { File::from_raw_fd(fd) })?;
    verify_parent(root, relative, &directory)?;
    Ok(Some(bytes))
}
pub fn reviewed_write(
    root: &File,
    relative: &str,
    bytes: &[u8],
    expected: Option<&str>,
) -> Result<()> {
    if bytes.len() as u64 > MAX_BYTES {
        return Err("Draft exceeds file size limit".into());
    }
    if destination_digest(root, relative)?.as_deref() != expected {
        return Err("Destination changed since proposal".into());
    }
    let (directory, name) = parent(root, relative)?;
    let temporary = CString::new(format!(".pin-{}.tmp", uuid::Uuid::new_v4())).unwrap();
    let fd = unsafe {
        libc::openat(
            directory.as_raw_fd(),
            temporary.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o600,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    let mut file = unsafe { File::from_raw_fd(fd) };
    let result = (|| {
        file.write_all(bytes)
            .and_then(|_| file.sync_all())
            .map_err(|e| e.to_string())?;
        if destination_digest(root, relative)?.as_deref() != expected {
            return Err("Destination changed before commit".into());
        }
        verify_parent(root, relative, &directory)?;
        if expected.is_some() {
            keep_mode(&directory, &name, &file)?;
        }
        commit(&directory, &temporary, &name, expected)?;
        verify_parent(root, relative, &directory)
            .map_err(|e| format!("Uncertain parent changed after commit: {e}"))?;
        directory
            .sync_all()
            .map_err(|e| format!("Uncertain directory durability: {e}"))
    })();
    if !result
        .as_ref()
        .is_err_and(|error| error.starts_with("Uncertain rollback failed"))
    {
        unsafe {
            libc::unlinkat(directory.as_raw_fd(), temporary.as_ptr(), 0);
        }
    }
    result
}
/// A replacement keeps the permission bits of the document it replaces; the temporary file is created owner-only.
fn keep_mode(directory: &File, name: &CString, temporary: &File) -> Result<()> {
    let flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK;
    let existing = open_at(directory, name, flags)?
        .metadata()
        .map_err(|e| e.to_string())?;
    let mode = std::fs::Permissions::from_mode(existing.permissions().mode() & 0o777);
    temporary.set_permissions(mode).map_err(|e| e.to_string())
}
fn commit(
    directory: &File,
    temporary: &CString,
    name: &CString,
    expected: Option<&str>,
) -> Result<()> {
    let fd = directory.as_raw_fd();
    if expected.is_none() {
        let status = unsafe { libc::linkat(fd, temporary.as_ptr(), fd, name.as_ptr(), 0) };
        if status != 0 {
            return Err(format!(
                "Destination appeared or commit failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        let status = unsafe {
            libc::renameatx_np(fd, temporary.as_ptr(), fd, name.as_ptr(), libc::RENAME_SWAP)
        };
        if status != 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let old = open_at(
            directory,
            temporary,
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK,
        )
        .and_then(bounded_read);
        if old.as_ref().map(|b| digest(b)).ok().as_deref() != expected {
            let rollback = unsafe {
                libc::renameatx_np(fd, temporary.as_ptr(), fd, name.as_ptr(), libc::RENAME_SWAP)
            };
            if rollback != 0 {
                return Err(format!("Uncertain rollback failed; preserve displaced content at {} for reconciliation", temporary.to_string_lossy()));
            }
            return Err("Uncertain destination changed at commit; original restored".into());
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("Existing document replacement is supported only on macOS".into())
    }
}
fn parent(root: &File, relative: &str) -> Result<(File, CString)> {
    let components: Vec<_> = Path::new(relative).components().collect();
    if components.is_empty()
        || components
            .iter()
            .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err("Relative path must stay inside selected folder".into());
    }
    let mut directory = root.try_clone().map_err(|e| e.to_string())?;
    for component in &components[..components.len() - 1] {
        let name =
            CString::new(component.as_os_str().as_encoded_bytes()).map_err(|_| "Invalid path")?;
        directory = open_at(
            &directory,
            &name,
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
        )?;
    }
    let name = CString::new(components.last().unwrap().as_os_str().as_encoded_bytes())
        .map_err(|_| "Invalid path")?;
    Ok((directory, name))
}
fn verify_parent(root: &File, relative: &str, opened: &File) -> Result<()> {
    let (current, _) = parent(root, relative)?;
    let current = current.metadata().map_err(|e| e.to_string())?;
    let original = opened.metadata().map_err(|e| e.to_string())?;
    if current.dev() != original.dev() || current.ino() != original.ino() {
        return Err("Destination parent moved outside its reviewed path".into());
    }
    Ok(())
}
pub(crate) fn open_at(directory: &File, name: &CString, flags: i32) -> Result<File> {
    let fd = unsafe {
        libc::openat(
            directory.as_raw_fd(),
            name.as_ptr(),
            flags | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}
