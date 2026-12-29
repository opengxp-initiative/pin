//! Windows document access. There is no `openat`, so every path is opened without following links
//! (`FILE_FLAG_OPEN_REPARSE_POINT`), refused if it is a reparse point (symlink, junction, mount point), and
//! then its real location is read back from the handle and compared with the granted root (confine.rs).
//! The comparison is repeated after reads and before commit, so a parent swapped in between is caught.
use super::{bounded_read, destination_digest, digest};
use crate::{
    confine,
    model::{Folder, Result, MAX_BYTES},
};
use std::{
    fs::{File, OpenOptions},
    io::{self, Write},
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Component, Path, PathBuf},
};
use windows_sys::Win32::{
    Foundation::HANDLE,
    Storage::FileSystem::{
        FileIdInfo, GetFileInformationByHandleEx, GetFinalPathNameByHandleW, MoveFileExW,
        ReplaceFileW, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_ID_INFO, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE, MOVEFILE_WRITE_THROUGH,
    },
};

/// Volume serial and 128-bit file id of an open file: the identity that survives renames.
pub fn file_id(file: &File) -> Result<(u64, u128)> {
    let mut info = unsafe { std::mem::zeroed::<FILE_ID_INFO>() };
    let size = std::mem::size_of::<FILE_ID_INFO>() as u32;
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle() as HANDLE,
            FileIdInfo,
            (&mut info as *mut FILE_ID_INFO).cast(),
            size,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error().to_string());
    }
    Ok((
        info.VolumeSerialNumber,
        u128::from_le_bytes(info.FileId.Identifier),
    ))
}

/// Where the system says an open handle really is, `\\?\C:\...`, with every link resolved.
fn final_path(file: &File) -> Result<String> {
    let handle = file.as_raw_handle() as HANDLE;
    let mut buffer = vec![0_u16; 512];
    loop {
        let length = unsafe {
            GetFinalPathNameByHandleW(handle, buffer.as_mut_ptr(), buffer.len() as u32, 0)
        };
        if length == 0 {
            return Err(io::Error::last_os_error().to_string());
        }
        if (length as usize) < buffer.len() {
            return Ok(String::from_utf16_lossy(&buffer[..length as usize]));
        }
        buffer.resize(length as usize + 1, 0);
    }
}

/// Opens a file or directory itself, never what a link points to. Sharing is permissive so the user can
/// keep working in the folder; changes are detected by identity checks, not prevented by locks.
fn open_raw(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}
fn is_link(file: &File) -> Result<bool> {
    let meta = file.metadata().map_err(|e| e.to_string())?;
    Ok(meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
}

pub fn open_root(path: &Path) -> Result<File> {
    let root = open_raw(path).map_err(|e| e.to_string())?;
    let meta = root.metadata().map_err(|e| e.to_string())?;
    if !meta.is_dir() || is_link(&root)? {
        return Err("Select a real folder, not a link".into());
    }
    Ok(root)
}
pub fn check_root(folder: &Folder) -> Result<()> {
    let current = file_id(&open_root(&folder.path)?)?;
    if current != file_id(&folder.root)? {
        return Err("Selected folder changed; select it again".into());
    }
    Ok(())
}

/// Plain names only; no drive, root, `..`, stream or device names.
fn names(relative: &str) -> Result<Vec<String>> {
    let mut names = Vec::new();
    for component in Path::new(relative).components() {
        let Component::Normal(name) = component else {
            return Err("Relative path must stay inside selected folder".into());
        };
        match name.to_str() {
            Some(name) if confine::name_ok(name) => names.push(name.to_string()),
            _ => return Err("Relative path must stay inside selected folder".into()),
        }
    }
    if names.is_empty() {
        return Err("Relative path must stay inside selected folder".into());
    }
    Ok(names)
}

/// Opens `relative` inside the root without following links, and proves it is where the root says it is.
fn open_inside(root: &File, names: &[String]) -> io::Result<File> {
    let denied = |text: &str| io::Error::new(io::ErrorKind::PermissionDenied, text.to_string());
    let root_path = PathBuf::from(final_path(root).map_err(|e| denied(&e))?);
    let file = open_raw(&names.iter().fold(root_path, |path, name| path.join(name)))?;
    if is_link(&file).map_err(|e| denied(&e))? {
        return Err(denied("Links are not followed"));
    }
    stays_inside(root, &file, names).map_err(|e| denied(&e))?;
    Ok(file)
}
fn stays_inside(root: &File, file: &File, names: &[String]) -> Result<()> {
    if confine::confined(&final_path(root)?, &final_path(file)?, &names.join("\\")) {
        Ok(())
    } else {
        Err("Destination parent moved outside its reviewed path".into())
    }
}

/// For listing: the entry opened and proved inside the root, or an error (link, odd name, gone).
pub fn open_listed(root: &File, names: &[String]) -> Result<File> {
    if !names.iter().all(|name| confine::name_ok(name)) {
        return Err("Name not usable".into());
    }
    open_inside(root, names).map_err(|e| e.to_string())
}
/// Names in the directory `relative` below the root (entries are checked one by one when opened).
pub fn directory_names(root: &File, relative: &[String]) -> Result<Vec<String>> {
    let directory = open_inside(root, relative).map_err(|e| e.to_string())?;
    let path = PathBuf::from(final_path(&directory)?);
    let mut names = Vec::new();
    for entry in std::fs::read_dir(path).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if let Some(name) = entry.file_name().to_str() {
            names.push(name.to_string());
        }
    }
    Ok(names)
}

pub fn read(root: &File, relative: &str) -> Result<Vec<u8>> {
    let names = names(relative)?;
    let file = open_inside(root, &names).map_err(|e| e.to_string())?;
    let handle = file.try_clone().map_err(|e| e.to_string())?;
    let bytes = bounded_read(file)?;
    stays_inside(root, &handle, &names)?;
    Ok(bytes)
}
/// `Ok(None)` only when the file is absent from an existing, confined folder.
pub fn destination_bytes(root: &File, relative: &str) -> Result<Option<Vec<u8>>> {
    let names = names(relative)?;
    match open_inside(root, &names) {
        Ok(file) => {
            let handle = file.try_clone().map_err(|e| e.to_string())?;
            let bytes = bounded_read(file)?;
            stays_inside(root, &handle, &names)?;
            Ok(Some(bytes))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            // Absent is only an answer when the folder that should hold it is itself present and confined.
            open_inside(root, &names[..names.len() - 1]).map_err(|e| e.to_string())?;
            Ok(None)
        }
        Err(error) => Err(error.to_string()),
    }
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
    let names = names(relative)?;
    let parent_names = &names[..names.len() - 1];
    let parent = if parent_names.is_empty() {
        root.try_clone().map_err(|e| e.to_string())?
    } else {
        open_inside(root, parent_names).map_err(|e| e.to_string())?
    };
    let directory = PathBuf::from(final_path(&parent)?);
    let temporary = directory.join(format!(".pin-{}.tmp", uuid::Uuid::new_v4()));
    let destination = directory.join(&names[names.len() - 1]);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&temporary)
        .map_err(|e| e.to_string())?;
    let result = (|| {
        file.write_all(bytes)
            .and_then(|_| file.sync_all())
            .map_err(|e| e.to_string())?;
        drop(file);
        if destination_digest(root, relative)?.as_deref() != expected {
            return Err("Destination changed before commit".into());
        }
        stays_inside(root, &parent, parent_names)?;
        commit(&temporary, &destination, expected)?;
        stays_inside(root, &parent, parent_names)
            .map_err(|e| format!("Uncertain parent changed after commit: {e}"))
    })();
    let _ = std::fs::remove_file(&temporary);
    result
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}

/// A new file appears only if nothing else is there (`MoveFileExW` without replace is atomic and fails on an
/// existing name). Replacing swaps in the draft and keeps the displaced file as a backup; the backup is
/// verified against the reviewed digest and put back if it differs, as the Mac `RENAME_SWAP` path does.
/// Directory durability cannot be asserted on Windows; the file itself is flushed before the swap.
fn commit(temporary: &Path, destination: &Path, expected: Option<&str>) -> Result<()> {
    let (from, to) = (wide(temporary), wide(destination));
    let Some(expected) = expected else {
        let moved = unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_WRITE_THROUGH) };
        if moved == 0 {
            return Err(format!(
                "Destination appeared or commit failed: {}",
                io::Error::last_os_error()
            ));
        }
        return Ok(());
    };
    let backup = destination.with_file_name(format!(".pin-{}.old", uuid::Uuid::new_v4()));
    let kept = wide(&backup);
    let swapped = unsafe {
        ReplaceFileW(
            to.as_ptr(),
            from.as_ptr(),
            kept.as_ptr(),
            0,
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    if swapped == 0 {
        return Err(io::Error::last_os_error().to_string());
    }
    let displaced = open_raw(&backup)
        .map_err(|e| e.to_string())
        .and_then(bounded_read);
    if displaced.as_ref().map(|b| digest(b)).ok().as_deref() != Some(expected) {
        let restored = unsafe {
            ReplaceFileW(
                to.as_ptr(),
                kept.as_ptr(),
                std::ptr::null(),
                0,
                std::ptr::null(),
                std::ptr::null(),
            )
        };
        if restored == 0 {
            return Err(format!(
                "Uncertain rollback failed; preserve displaced content at {} for reconciliation",
                backup.display()
            ));
        }
        return Err("Uncertain destination changed at commit; original restored".into());
    }
    let _ = std::fs::remove_file(&backup);
    Ok(())
}
