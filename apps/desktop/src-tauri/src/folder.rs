use crate::model::Result;
use sha2::{Digest, Sha256};
use std::{fs::File, path::Path};

/// Identity of a granted folder: canonical path plus the volume and file id of the opened root (device and
/// inode on the Mac, volume serial and file id on Windows). The path alone survives a replaced directory; the
/// id alone survives a rename. Both must match. Neither platform keeps a stored sandbox grant for this:
/// the Mac bookmark only restores access, and Windows has none, so the canonical path is the saved location.
pub fn fingerprint(canonical_path: &Path, volume: u64, id: u128) -> String {
    let mut hash = Sha256::new();
    hash.update(b"pin-folder-v1\0");
    hash.update(canonical_path.as_os_str().as_encoded_bytes());
    hash.update(format!("\0{volume}\0{id}"));
    format!("{:x}", hash.finalize())
}

pub fn of_root(canonical_path: &Path, root: &File) -> Result<String> {
    let (volume, id) = crate::files::file_id(root)?;
    Ok(fingerprint(canonical_path, volume, id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files;

    fn identity(path: &Path) -> String {
        of_root(path, &files::open_root(path).unwrap()).unwrap()
    }

    #[test]
    fn the_same_folder_has_the_same_identity_when_opened_again() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().canonicalize().unwrap();
        assert_eq!(identity(&path), identity(&path));
        assert_eq!(identity(&path).len(), 64);
    }

    #[test]
    fn a_different_folder_has_a_different_identity() {
        let (a, b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        assert_ne!(
            identity(&a.path().canonicalize().unwrap()),
            identity(&b.path().canonicalize().unwrap())
        );
    }

    #[test]
    fn path_device_and_inode_each_change_the_identity() {
        let base = fingerprint(Path::new("/Users/u/docs"), 1, 10);
        assert_eq!(base, fingerprint(Path::new("/Users/u/docs"), 1, 10));
        assert_ne!(
            base,
            fingerprint(Path::new("/Users/u/other"), 1, 10),
            "moved or renamed"
        );
        assert_ne!(
            base,
            fingerprint(Path::new("/Users/u/docs"), 1, 11),
            "replaced by another directory"
        );
        assert_ne!(
            base,
            fingerprint(Path::new("/Users/u/docs"), 2, 10),
            "another volume"
        );
    }

    #[test]
    fn a_renamed_then_recreated_folder_is_not_the_same_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().canonicalize().unwrap().join("docs");
        std::fs::create_dir(&path).unwrap();
        let before = identity(&path);
        std::fs::rename(&path, path.with_file_name("docs-old")).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert_ne!(before, identity(&path));
    }
}
