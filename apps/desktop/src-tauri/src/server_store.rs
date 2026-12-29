//! The user's chosen server, kept in the app's Application Support folder (the sandbox container when sandboxed).
//! Only native code writes it, and only after validation and a health check; the renderer cannot reach the file.
use crate::{app_file, model::Result, server_url};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

const FILE: &str = "server.json";

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stored {
    pub server_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_hint: Option<String>,
}

pub struct Store {
    file: PathBuf,
}

impl Store {
    pub fn new(directory: PathBuf) -> Self {
        Self {
            file: directory.join(FILE),
        }
    }
    /// A missing, unreadable or tampered file is "nothing chosen yet"; the URL is re-validated on every load.
    pub fn load(&self) -> Option<Stored> {
        let bytes = app_file::read(&self.file).ok()??;
        let mut stored: Stored = serde_json::from_slice(&bytes).ok()?;
        stored.server_url = server_url::normalise(&stored.server_url).ok()?;
        Some(stored)
    }
    pub fn save(&self, stored: &Stored) -> Result<()> {
        let bytes = serde_json::to_vec_pretty(stored).map_err(|e| e.to_string())?;
        app_file::write_private(&self.file, &bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stored(url: &str) -> Stored {
        Stored {
            server_url: url.into(),
            workspace_hint: None,
        }
    }

    #[test]
    fn saves_and_loads() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        assert_eq!(store.load(), None);
        store.save(&stored("https://pin.example/api/v1")).unwrap();
        assert_eq!(store.load(), Some(stored("https://pin.example/api/v1")));
        let text = std::fs::read_to_string(dir.path().join("server.json")).unwrap();
        assert!(text.contains("serverUrl") && !text.contains("workspaceHint"));
    }
    #[test]
    fn a_tampered_file_is_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        for bad in [
            "not json",
            r#"{"serverUrl":"http://evil.example/api/v1"}"#,
            r#"{"serverUrl":"https://u:p@pin.example"}"#,
            r#"{}"#,
        ] {
            std::fs::write(dir.path().join("server.json"), bad).unwrap();
            assert_eq!(store.load(), None, "{bad}");
        }
    }
    #[test]
    fn a_hand_edited_origin_is_normalised() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("server.json"),
            r#"{"serverUrl":"https://PIN.example/","workspaceHint":"acme"}"#,
        )
        .unwrap();
        let loaded = Store::new(dir.path().into()).load().unwrap();
        assert_eq!(loaded.server_url, "https://pin.example/api/v1");
        assert_eq!(loaded.workspace_hint.as_deref(), Some("acme"));
    }
}
