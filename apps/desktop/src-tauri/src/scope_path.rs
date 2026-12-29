#![cfg_attr(not(windows), allow(dead_code))]
//! Windows has no security-scoped bookmarks and the app is not sandboxed, so a remembered folder is its
//! canonical path. That is safe because the path is never trusted alone: `restore.rs` opens it without following
//! links and accepts it only when its fingerprint (path plus volume serial and file id) is still the one the
//! user selected, so a folder that was deleted and recreated, or swapped for a junction, is forgotten.
use crate::{
    bookmarks::{Access, Resolved, Scope},
    model::Result,
};
use std::path::{Path, PathBuf};

pub struct StoredPath;

impl Scope for StoredPath {
    fn create(&self, path: &Path) -> Result<Vec<u8>> {
        let text = path.to_str().ok_or("Folder path is not valid text")?;
        Ok(text.as_bytes().to_vec())
    }
    fn resolve(&self, data: &[u8]) -> Result<Resolved> {
        let text = std::str::from_utf8(data).map_err(|_| "Saved folder access is damaged")?;
        Ok(Resolved {
            path: PathBuf::from(text),
            stale: false,
            access: Access::new(|| {}),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_saved_location_comes_back_unchanged() {
        let data = StoredPath.create(Path::new(r"C:\Users\ann\Docs")).unwrap();
        let resolved = StoredPath.resolve(&data).unwrap();
        assert_eq!(resolved.path, Path::new(r"C:\Users\ann\Docs"));
        assert!(!resolved.stale);
    }
    #[test]
    fn damaged_data_does_not_resolve() {
        assert!(StoredPath.resolve(&[0xff, 0xfe, 0x00]).is_err());
    }
}
