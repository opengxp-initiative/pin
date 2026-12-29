//! Security-scoped bookmarks. Under the App Sandbox a folder chosen in the open panel is reachable only until
//! the app quits. A bookmark made at selection time, stored here by folder fingerprint, lets a later launch
//! reach the same folder again without a new panel. A bookmark is access, not authority: the server grant,
//! the fingerprint and every file check still apply before anything is read or written.
use crate::{app_file, model::Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Mutex,
};

const FILE: &str = "folder-bookmarks.json";
const VERSION: u32 = 1;

/// Keeps a resolved folder reachable. Dropping it ends the access (`stopAccessingSecurityScopedResource`).
pub struct Access(Option<Box<dyn FnOnce() + Send + Sync>>);

impl Access {
    pub fn new(release: impl FnOnce() + Send + Sync + 'static) -> Self {
        Self(Some(Box::new(release)))
    }
}
impl Drop for Access {
    fn drop(&mut self) {
        if let Some(release) = self.0.take() {
            release();
        }
    }
}

pub struct Resolved {
    pub path: PathBuf,
    /// The system says the bookmark should be recreated from the resolved location.
    pub stale: bool,
    pub access: Access,
}

/// The two operating-system calls. Foundation in the app, a table in tests.
pub trait Scope: Send + Sync {
    fn create(&self, path: &Path) -> Result<Vec<u8>>;
    /// Resolves the bookmark and starts accessing the folder.
    fn resolve(&self, data: &[u8]) -> Result<Resolved>;
}

#[derive(Default, Deserialize, Serialize)]
struct Saved {
    version: u32,
    /// Folder fingerprint -> bookmark data (base64).
    folders: BTreeMap<String, String>,
}

pub struct Bookmarks {
    file: PathBuf,
    os: Box<dyn Scope>,
    lock: Mutex<()>,
}

impl Bookmarks {
    pub fn new(directory: PathBuf, os: Box<dyn Scope>) -> Self {
        Self {
            file: directory.join(FILE),
            os,
            lock: Mutex::new(()),
        }
    }
    /// Called when the user selects a folder. `path` is the canonical location that was just fingerprinted.
    pub fn remember(&self, fingerprint: &str, path: &Path) -> Result<()> {
        let data = self.os.create(path)?;
        self.update(|saved| {
            saved
                .folders
                .insert(fingerprint.into(), STANDARD.encode(data));
        })
    }
    pub fn forget(&self, fingerprint: &str) {
        let _ = self.update(|saved| {
            saved.folders.remove(fingerprint);
        });
    }
    pub fn fingerprints(&self) -> Vec<String> {
        self.load().folders.into_keys().collect()
    }
    /// Resolves and starts accessing the folder. The caller must confirm it is still the same folder.
    pub fn open(&self, fingerprint: &str) -> Result<Option<Resolved>> {
        let Some(encoded) = self.load().folders.remove(fingerprint) else {
            return Ok(None);
        };
        let data = STANDARD
            .decode(encoded)
            .map_err(|_| "Saved folder access is damaged")?;
        let resolved = self.os.resolve(&data)?;
        if resolved.stale {
            // Moved or renamed since it was saved: refresh the bookmark so access keeps working.
            self.remember(fingerprint, &resolved.path)?;
        }
        Ok(Some(resolved))
    }
    fn load(&self) -> Saved {
        app_file::read(&self.file)
            .ok()
            .flatten()
            .and_then(|bytes| serde_json::from_slice::<Saved>(&bytes).ok())
            .filter(|saved| saved.version == VERSION)
            .unwrap_or_else(|| Saved {
                version: VERSION,
                folders: BTreeMap::new(),
            })
    }
    fn update(&self, change: impl FnOnce(&mut Saved)) -> Result<()> {
        let _guard = self.lock.lock().map_err(|_| "Folder storage unavailable")?;
        let mut saved = self.load();
        change(&mut saved);
        let bytes = serde_json::to_vec_pretty(&saved).map_err(|e| e.to_string())?;
        app_file::write_private(&self.file, &bytes)
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    };

    /// Bookmark data is the path itself; `stale` and the stop counter are observable.
    #[derive(Clone, Default)]
    pub struct Fake {
        pub stale: Arc<AtomicBool>,
        pub stopped: Arc<AtomicUsize>,
    }
    impl Scope for Fake {
        fn create(&self, path: &Path) -> Result<Vec<u8>> {
            Ok(path.as_os_str().as_encoded_bytes().to_vec())
        }
        fn resolve(&self, data: &[u8]) -> Result<Resolved> {
            let path = PathBuf::from(String::from_utf8(data.to_vec()).map_err(|_| "bad")?);
            let stopped = self.stopped.clone();
            Ok(Resolved {
                path,
                stale: self.stale.load(Ordering::SeqCst),
                access: Access::new(move || {
                    stopped.fetch_add(1, Ordering::SeqCst);
                }),
            })
        }
    }
    pub fn store(dir: &Path, fake: &Fake) -> Bookmarks {
        Bookmarks::new(dir.into(), Box::new(fake.clone()))
    }

    #[test]
    fn remembers_by_fingerprint_and_reopens_in_a_later_run() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Fake::default();
        store(dir.path(), &fake)
            .remember("fp-1", Path::new("/Users/u/docs"))
            .unwrap();
        let later = store(dir.path(), &fake);
        assert_eq!(later.fingerprints(), vec!["fp-1".to_string()]);
        let resolved = later.open("fp-1").unwrap().unwrap();
        assert_eq!(resolved.path, Path::new("/Users/u/docs"));
        assert!(later.open("fp-2").unwrap().is_none());
    }
    #[test]
    fn dropping_the_access_stops_it_exactly_once() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Fake::default();
        let bookmarks = store(dir.path(), &fake);
        bookmarks.remember("fp", Path::new("/a")).unwrap();
        let resolved = bookmarks.open("fp").unwrap().unwrap();
        assert_eq!(fake.stopped.load(Ordering::SeqCst), 0);
        drop(resolved);
        assert_eq!(fake.stopped.load(Ordering::SeqCst), 1);
    }
    #[test]
    fn forgetting_removes_only_that_folder() {
        let dir = tempfile::tempdir().unwrap();
        let bookmarks = store(dir.path(), &Fake::default());
        bookmarks.remember("a", Path::new("/a")).unwrap();
        bookmarks.remember("b", Path::new("/b")).unwrap();
        bookmarks.forget("a");
        assert_eq!(bookmarks.fingerprints(), vec!["b".to_string()]);
    }
    #[test]
    fn a_stale_bookmark_is_refreshed_from_the_resolved_location() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Fake::default();
        let bookmarks = store(dir.path(), &fake);
        bookmarks.remember("fp", Path::new("/old")).unwrap();
        fake.stale.store(true, Ordering::SeqCst);
        assert!(bookmarks.open("fp").unwrap().is_some());
        let text = std::fs::read_to_string(dir.path().join(FILE)).unwrap();
        assert!(text.contains("fp"));
    }
    #[test]
    fn damaged_or_foreign_files_read_as_empty() {
        let dir = tempfile::tempdir().unwrap();
        let bookmarks = store(dir.path(), &Fake::default());
        for bad in ["nope", r#"{"version":99,"folders":{"x":"AA=="}}"#] {
            std::fs::write(dir.path().join(FILE), bad).unwrap();
            assert!(bookmarks.fingerprints().is_empty(), "{bad}");
        }
        bookmarks.remember("a", Path::new("/a")).unwrap();
        assert_eq!(bookmarks.fingerprints().len(), 1);
    }
    #[test]
    fn the_file_holds_no_path_in_the_clear() {
        let dir = tempfile::tempdir().unwrap();
        store(dir.path(), &Fake::default())
            .remember("fp", Path::new("/Users/u/secret-docs"))
            .unwrap();
        let text = std::fs::read_to_string(dir.path().join(FILE)).unwrap();
        assert!(!text.contains("secret-docs"));
    }
}
