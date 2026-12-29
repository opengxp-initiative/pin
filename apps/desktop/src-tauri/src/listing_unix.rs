use super::push;
use crate::{
    files::open_at,
    model::{Entry, Result, MAX_FILES},
};
use std::{
    ffi::{CStr, CString},
    fs::File,
    os::unix::io::AsRawFd,
    path::{Path, PathBuf},
};
pub fn walk_root(directory: &File, entries: &mut Vec<Entry>) -> Result<()> {
    walk(directory, Path::new(""), entries, 0)
}
fn walk(directory: &File, relative: &Path, entries: &mut Vec<Entry>, depth: usize) -> Result<()> {
    if depth > 16 {
        return Err("Folder nesting exceeds 16 levels".into());
    }
    for name in directory_names(directory)? {
        let c_name = CString::new(name.as_bytes()).map_err(|_| "Invalid name")?;
        let file = match open_at(
            directory,
            &c_name,
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK,
        ) {
            Ok(file) => file,
            Err(_) => continue,
        };
        let meta = file.metadata().map_err(|e| e.to_string())?;
        let path: PathBuf = relative.join(name);
        if meta.is_dir() {
            walk(&file, &path, entries, depth + 1)?;
        } else if meta.is_file() {
            push(
                entries,
                path.to_str().ok_or("Non-UTF8 document name")?,
                meta.len(),
            )?;
        }
    }
    Ok(())
}
fn directory_names(directory: &File) -> Result<Vec<String>> {
    let fd = unsafe {
        libc::openat(
            directory.as_raw_fd(),
            c".".as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    let stream = unsafe { libc::fdopendir(fd) };
    if stream.is_null() {
        unsafe {
            libc::close(fd);
        }
        return Err(std::io::Error::last_os_error().to_string());
    }
    let mut names = Vec::new();
    loop {
        let item = unsafe { libc::readdir(stream) };
        if item.is_null() {
            break;
        }
        let name = unsafe { CStr::from_ptr((*item).d_name.as_ptr()) }
            .to_string_lossy()
            .to_string();
        if name != "." && name != ".." {
            names.push(name);
        }
        if names.len() > MAX_FILES * 2 {
            unsafe {
                libc::closedir(stream);
            }
            return Err("Folder entry limit exceeded".into());
        }
    }
    unsafe {
        libc::closedir(stream);
    }
    Ok(names)
}
