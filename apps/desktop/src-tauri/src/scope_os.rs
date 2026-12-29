//! Security-scoped bookmark calls through public Foundation API (`NSURL`). No private API.
use crate::{
    bookmarks::{Access, Resolved, Scope},
    model::Result,
};
use objc2::rc::Retained;
use objc2_foundation::{
    NSData, NSString, NSURLBookmarkCreationOptions, NSURLBookmarkResolutionOptions, NSURL,
};
use std::path::{Path, PathBuf};

pub struct Foundation;

impl Scope for Foundation {
    fn create(&self, path: &Path) -> Result<Vec<u8>> {
        let url = directory_url(path)?;
        let data = url
            .bookmarkDataWithOptions_includingResourceValuesForKeys_relativeToURL_error(
                NSURLBookmarkCreationOptions::WithSecurityScope,
                None,
                None,
            )
            .map_err(|_| "Could not save access to this folder")?;
        Ok(data.to_vec())
    }

    fn resolve(&self, data: &[u8]) -> Result<Resolved> {
        let mut stale = objc2::runtime::Bool::NO;
        let url = unsafe {
            NSURL::URLByResolvingBookmarkData_options_relativeToURL_bookmarkDataIsStale_error(
                &NSData::with_bytes(data),
                NSURLBookmarkResolutionOptions::WithSecurityScope
                    | NSURLBookmarkResolutionOptions::WithoutUI,
                None,
                &mut stale,
            )
        }
        .map_err(|_| "Saved folder access could not be restored")?;
        // Returns false for locations the app can already reach (e.g. outside the sandbox); that is not an error.
        let started = unsafe { url.startAccessingSecurityScopedResource() };
        let path = url
            .path()
            .map(|path| PathBuf::from(path.to_string()))
            .ok_or("Saved folder has no path")?;
        let access = Access::new(move || {
            if started {
                unsafe { url.stopAccessingSecurityScopedResource() };
            }
        });
        Ok(Resolved {
            path,
            stale: stale.as_bool(),
            access,
        })
    }
}

fn directory_url(path: &Path) -> Result<Retained<NSURL>> {
    let text = path.to_str().ok_or("Folder path is not valid text")?;
    Ok(NSURL::fileURLWithPath_isDirectory(
        &NSString::from_str(text),
        true,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Real Foundation round trip. Runs unsandboxed under `cargo test`; the same test passes inside the
    // sandbox when the test binary is signed with Entitlements.plist (see docs/development/mac-app-store.md).
    #[test]
    fn a_bookmark_resolves_to_the_same_folder_and_stops_cleanly() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().canonicalize().unwrap();
        let data = Foundation.create(&path).unwrap();
        assert!(!data.is_empty());
        let resolved = Foundation.resolve(&data).unwrap();
        assert_eq!(resolved.path.canonicalize().unwrap(), path);
        assert!(!resolved.stale);
        drop(resolved);
    }
    #[test]
    fn garbage_does_not_resolve() {
        assert!(Foundation.resolve(b"not a bookmark").is_err());
    }
    #[test]
    fn a_missing_folder_has_no_bookmark() {
        assert!(Foundation
            .create(Path::new("/definitely/not/here-pin"))
            .is_err());
    }
}
