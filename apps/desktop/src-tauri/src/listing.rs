//! Lists the supported documents under a granted folder. The directory walk is per platform
//! (listing_unix.rs, listing_windows.rs); the limits and the entry shape are shared.
use crate::{
    files::{check_root, format},
    model::{Entry, Folder, Result, MAX_FILES},
};

#[cfg(unix)]
#[path = "listing_unix.rs"]
mod os;
#[cfg(windows)]
#[path = "listing_windows.rs"]
mod os;

pub fn list(folder: &Folder) -> Result<Vec<Entry>> {
    check_root(folder)?;
    let mut entries = Vec::new();
    os::walk_root(&folder.root, &mut entries)?;
    entries.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
    Ok(entries)
}
/// Adds a regular file when its format is supported. `path` always uses `/`.
fn push(entries: &mut Vec<Entry>, path: &str, size: u64) -> Result<()> {
    if let Ok(format) = format(path) {
        entries.push(Entry {
            relative_path: path.into(),
            size,
            format,
        });
        if entries.len() > MAX_FILES {
            return Err("Select a folder with at most 1000 documents".into());
        }
    }
    Ok(())
}
