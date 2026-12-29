//! Writing a file the person chose in the save panel. A failed write never leaves a partial file behind.
use crate::model::Result;
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::Path,
};

/// Writes through a temporary sibling and a rename where the folder allows it. The App Sandbox grants only the
/// chosen file, not its folder, so there the file itself is written and removed again if the write fails.
pub fn write(target: &Path, bytes: &[u8]) -> Result<()> {
    let name = target
        .file_name()
        .ok_or("Choose a file name")?
        .to_string_lossy();
    let sibling = target.with_file_name(format!(".{name}.pin-{}.part", uuid::Uuid::new_v4()));
    match OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&sibling)
    {
        Ok(file) => through_sibling(file, &sibling, target, bytes),
        Err(_) => in_place(target, bytes),
    }
}

/// A file name the page suggested, without any folder part.
pub fn file_name(suggested: &str) -> String {
    let name = suggested.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let usable =
        !name.is_empty() && name != "." && name != ".." && !name.chars().any(char::is_control);
    if usable {
        name.chars().take(200).collect()
    } else {
        "pin-download".into()
    }
}

/// The reason in words the person can act on.
pub fn reason(error: &io::Error) -> String {
    match error.kind() {
        io::ErrorKind::StorageFull => {
            "The disk is full. Free some space or choose another location.".into()
        }
        io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem => {
            "Pin may not write to that location. Choose another one.".into()
        }
        _ => format!("The file could not be written: {error}"),
    }
}

fn through_sibling(mut file: File, sibling: &Path, target: &Path, bytes: &[u8]) -> Result<()> {
    let result = file
        .write_all(bytes)
        .and_then(|_| file.sync_all())
        .and_then(|_| fs::rename(sibling, target));
    result.map_err(|error| {
        let _ = fs::remove_file(sibling);
        reason(&error)
    })
}

fn in_place(target: &Path, bytes: &[u8]) -> Result<()> {
    // Not opened means not touched: an existing file stays as it was.
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(target)
        .map_err(|error| reason(&error))?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|error| {
            let _ = fs::remove_file(target);
            reason(&error)
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(dir: &Path) -> Vec<String> {
        let mut found: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        found.sort();
        found
    }

    #[test]
    fn writes_through_a_sibling_and_leaves_nothing_else() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("evidence.json");
        fs::write(&target, "old").unwrap();
        write(&target, b"new").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "new");
        assert_eq!(names(dir.path()), ["evidence.json"]);
    }

    #[test]
    fn a_missing_folder_is_an_error_without_leftovers() {
        let dir = tempfile::tempdir().unwrap();
        let error = write(&dir.path().join("gone").join("a.pdf"), b"x").unwrap_err();
        assert!(error.contains("could not be written"), "{error}");
        assert!(names(dir.path()).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn writes_in_place_where_only_the_file_may_change_and_refuses_cleanly_otherwise() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("record.html");
        fs::write(&target, "old").unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o500)).unwrap();
        write(&target, b"new").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "new");
        let refused = write(&dir.path().join("other.html"), b"x").unwrap_err();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
        assert!(refused.starts_with("Pin may not write"), "{refused}");
        assert_eq!(names(dir.path()), ["record.html"]);
    }

    #[test]
    fn suggested_names_lose_their_folders() {
        assert_eq!(file_name("../../etc/passwd"), "passwd");
        assert_eq!(file_name("a\\b.pdf"), "b.pdf");
        assert_eq!(file_name(" .. "), "pin-download");
        assert_eq!(file_name(""), "pin-download");
        assert_eq!(file_name("pin-evidence-1.json"), "pin-evidence-1.json");
    }
}
