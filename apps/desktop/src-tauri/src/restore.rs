//! Reopens folders from saved security-scoped bookmarks after a restart, without a new open panel.
//! This restores access only. A folder comes back only when the server still holds a live grant for its
//! fingerprint; nothing is renewed or created, so no authority is extended without the user selecting the folder.
use crate::{
    bookmarks::Bookmarks,
    files, folder,
    model::{Executor, Folder, Grant, Held},
};

impl Executor {
    /// Returns how many folders were restored. Individual failures leave that folder to be selected again.
    pub async fn restore(&mut self, bookmarks: &Bookmarks) -> usize {
        let mut restored = 0;
        for fingerprint in bookmarks.fingerprints() {
            if self.restore_one(bookmarks, &fingerprint).await.is_some() {
                restored += 1;
            }
        }
        restored
    }

    async fn restore_one(&mut self, bookmarks: &Bookmarks, fingerprint: &str) -> Option<()> {
        let resolved = bookmarks.open(fingerprint).ok()??;
        let path = resolved.path.canonicalize().ok()?;
        let root = files::open_root(&path).ok()?;
        // Same canonical path, device and inode as when it was selected; otherwise it is a different folder.
        if folder::of_root(&path, &root).ok()? != fingerprint {
            bookmarks.forget(fingerprint);
            return None;
        }
        let session = self.session().ok()?;
        let live: Vec<Grant> = session
            .get(&format!(
                "/devices/{}/grants?folder={fingerprint}",
                session.device_id
            ))
            .await
            .ok()?;
        let grant = live.into_iter().find(|grant| {
            session.check_grant(grant).is_ok() && !self.grants.contains_key(&grant.id)
        })?;
        self.scopes.insert(
            grant.id.clone(),
            Held {
                fingerprint: fingerprint.into(),
                _access: Some(resolved.access),
            },
        );
        self.grants
            .insert(grant.id.clone(), Folder { root, path, grant });
        Some(())
    }
}
