use crate::{
    files,
    model::{Folder, Grant},
};
use std::{fs, path::Path};
/// A directory link the file layer must not follow: a symlink, or a junction on Windows (no privilege needed).
fn link_dir(target: &Path, link: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
    #[cfg(windows)]
    assert!(std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .output()
        .unwrap()
        .status
        .success());
}
/// A file symlink; Windows creates these only with developer mode or privilege, so it may be unavailable.
fn link_file(target: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    return std::os::unix::fs::symlink(target, link).is_ok();
    #[cfg(windows)]
    return std::os::windows::fs::symlink_file(target, link).is_ok();
}
fn fixture() -> (tempfile::TempDir, Folder) {
    let tmp = tempfile::tempdir().unwrap();
    let folder = Folder {
        root: files::open_root(tmp.path()).unwrap(),
        path: tmp.path().into(),
        grant: Grant {
            id: "grant".into(),
            expires_at: "2099-01-01T00:00:00Z".into(),
            actor_id: "user".into(),
            workspace: "workspace".into(),
            device_id: "device".into(),
            revoked: false,
        },
    };
    (tmp, folder)
}
#[test]
fn rejects_escape_and_symlinks() {
    let (tmp, folder) = fixture();
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("secret.md"), "secret").unwrap();
    link_dir(outside.path(), &tmp.path().join("linked"));
    let mut denied = vec!["../secret.md", "/etc/passwd", "linked/secret.md", "linked"];
    if link_file(
        &outside.path().join("secret.md"),
        &tmp.path().join("secret.md"),
    ) {
        denied.push("secret.md");
    }
    if cfg!(windows) {
        denied.extend([
            r"..\secret.md",
            r"C:\Windows\win.ini",
            r"linked\secret.md",
            "CON",
            "secret.md:stream",
        ]);
    }
    for path in denied {
        assert!(files::read(&folder.root, path).is_err());
        assert!(files::reviewed_write(&folder.root, path, b"attack", None).is_err());
    }
    assert_eq!(
        fs::read_to_string(outside.path().join("secret.md")).unwrap(),
        "secret"
    );
}
#[test]
fn exact_digest_write_and_destination_drift() {
    let (tmp, folder) = fixture();
    files::reviewed_write(&folder.root, "new.md", b"draft", None).unwrap();
    assert_eq!(files::read(&folder.root, "new.md").unwrap(), b"draft");
    assert!(files::reviewed_write(&folder.root, "new.md", b"replacement", None).is_err());
    assert!(files::reviewed_write(
        &folder.root,
        "new.md",
        b"replacement",
        Some(&files::digest(b"other"))
    )
    .is_err());
    // A replacement keeps the document's permission bits (the temporary file is owner-only).
    #[cfg(target_os = "macos")]
    let mode = {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(tmp.path().join("new.md"), fs::Permissions::from_mode(0o640)).unwrap();
        || {
            fs::metadata(tmp.path().join("new.md"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777
        }
    };
    files::reviewed_write(
        &folder.root,
        "new.md",
        b"replacement",
        Some(&files::digest(b"draft")),
    )
    .unwrap();
    assert_eq!(fs::read(tmp.path().join("new.md")).unwrap(), b"replacement");
    #[cfg(target_os = "macos")]
    assert_eq!(mode(), 0o640);
}
#[test]
fn folder_replacement_detected() {
    let (tmp, folder) = fixture();
    let old = tmp.path().with_extension("old");
    fs::rename(tmp.path(), &old).unwrap();
    fs::create_dir(tmp.path()).unwrap();
    assert!(files::check_root(&folder).is_err());
    fs::remove_dir_all(old).unwrap();
}
#[test]
fn rejects_nonregular_oversized_and_unsupported_documents() {
    let (tmp, folder) = fixture();
    fs::create_dir(tmp.path().join("directory.md")).unwrap();
    assert!(files::read(&folder.root, "directory.md").is_err());
    let file = fs::File::create(tmp.path().join("large.md")).unwrap();
    file.set_len(crate::model::MAX_BYTES + 1).unwrap();
    assert!(files::read(&folder.root, "large.md").is_err());
    assert!(files::format("run.sh").is_err());
    // Destination snapshots read only what Pin can write.
    assert!(files::writable_format("notes.MD").is_ok());
    assert!(files::writable_format("report.docx").is_ok());
    assert!(files::writable_format(".ssh/id_ed25519").is_err());
    assert!(files::writable_format("scan.pdf").is_err());
    assert!(crate::model::identifier("x/../../../runs/abc").is_err());
    assert!(crate::model::identifier("3f1c2b9e-0d4a-4e7b-9c1f-2a6b8d0e4f11").is_ok());
    assert!(crate::model::unexpired("2020-01-01T00:00:00Z").is_err());
}
