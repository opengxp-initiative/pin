//! Windows directory walk: names come from `read_dir`, every entry is then opened without following links
//! and proved to be inside the root (files_windows.rs), so a junction or symlink is skipped, not entered.
use super::push;
use crate::{
    files::{directory_names, open_listed},
    model::{Entry, Result, MAX_FILES},
};
use std::fs::File;

pub fn walk_root(root: &File, entries: &mut Vec<Entry>) -> Result<()> {
    walk(root, &[], entries)
}
fn walk(root: &File, relative: &[String], entries: &mut Vec<Entry>) -> Result<()> {
    if relative.len() > 16 {
        return Err("Folder nesting exceeds 16 levels".into());
    }
    let names = directory_names(root, relative)?;
    if names.len() > MAX_FILES * 2 {
        return Err("Folder entry limit exceeded".into());
    }
    for name in names {
        let mut path = relative.to_vec();
        path.push(name);
        let Ok(file) = open_listed(root, &path) else {
            continue; // a link, a stream or device name, or something that vanished
        };
        let meta = file.metadata().map_err(|e| e.to_string())?;
        if meta.is_dir() {
            walk(root, &path, entries)?;
        } else if meta.is_file() {
            push(entries, &path.join("/"), meta.len())?;
        }
    }
    Ok(())
}
