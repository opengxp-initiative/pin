//! The user session the main window shares with the quick prompt and Settings windows.
//! Each webview has its own sessionStorage, so those windows ask native for it. It lives in memory only:
//! never on disk, in the Keychain or in logs. Only `main` may publish it; only `quick` and `settings` may read it.
use crate::model::Result;
use crate::server_config::ServerState;
use serde::Serialize;
use std::sync::Mutex;
use tauri::State;

const PUBLISHER: &str = "main";
const READERS: [&str; 2] = ["quick", "settings"];
const MAX_TOKEN: usize = 4096;

pub fn may_publish(label: &str) -> bool {
    label == PUBLISHER
}
pub fn may_read(label: &str) -> bool {
    READERS.contains(&label)
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Shared {
    pub base_url: String,
    pub token: String,
}

#[derive(Default)]
pub struct SharedSession(Mutex<Option<Shared>>);

impl SharedSession {
    /// `base_url` must already be checked against the configured server (see `set_quick_session`).
    pub fn set(&self, base_url: String, token: String) -> Result<()> {
        if token.is_empty() || token.len() > MAX_TOKEN {
            return Err("Invalid session".into());
        }
        *self.0.lock().map_err(|_| "Session unavailable")? = Some(Shared { base_url, token });
        Ok(())
    }
    pub fn clear(&self) {
        if let Ok(mut held) = self.0.lock() {
            *held = None;
        }
    }
    pub fn read(&self, label: &str) -> Result<Shared> {
        if !may_read(label) {
            return Err("This window cannot read the session".into());
        }
        self.0
            .lock()
            .map_err(|_| "Session unavailable")?
            .clone()
            .ok_or_else(|| "Signed out".into())
    }
}

#[tauri::command]
pub fn set_quick_session(
    window: tauri::WebviewWindow,
    state: State<'_, SharedSession>,
    server: State<'_, ServerState>,
    base_url: String,
    token: String,
) -> Result<()> {
    if !may_publish(window.label()) {
        return Err("This window cannot publish the session".into());
    }
    state.set(server.bound(&base_url)?, token)
}
#[tauri::command]
pub fn clear_quick_session(
    window: tauri::WebviewWindow,
    state: State<'_, SharedSession>,
) -> Result<()> {
    if !may_publish(window.label()) {
        return Err("This window cannot clear the session".into());
    }
    state.clear();
    Ok(())
}
#[tauri::command]
pub fn quick_session(
    window: tauri::WebviewWindow,
    state: State<'_, SharedSession>,
) -> Result<Shared> {
    state.read(window.label())
}

#[cfg(test)]
mod tests {
    use super::*;
    const BASE: &str = "http://localhost:3000/api/v1";

    #[test]
    fn only_main_publishes_and_only_quick_and_settings_read() {
        assert!(may_publish("main"));
        for label in ["quick", "settings", "", "Main", "main2"] {
            assert!(!may_publish(label), "{label}");
        }
        assert!(may_read("quick") && may_read("settings"));
        for label in ["main", "", "Quick", "quick ", "other"] {
            assert!(!may_read(label), "{label}");
        }
    }
    #[test]
    fn set_read_clear() {
        let session = SharedSession::default();
        assert_eq!(session.read("quick").unwrap_err(), "Signed out");
        session.set(BASE.into(), "token-1".into()).unwrap();
        let shared = session.read("settings").unwrap();
        assert_eq!(
            (shared.base_url.as_str(), shared.token.as_str()),
            (BASE, "token-1")
        );
        session.set(BASE.into(), "token-2".into()).unwrap();
        assert_eq!(session.read("quick").unwrap().token, "token-2");
        session.clear();
        assert!(session.read("quick").is_err());
    }
    #[test]
    fn readers_outside_the_allowlist_get_nothing() {
        let session = SharedSession::default();
        session.set(BASE.into(), "token".into()).unwrap();
        assert!(session.read("main").is_err());
        assert!(session.read("evil").is_err());
    }
    #[test]
    fn rejects_bad_tokens_without_replacing_the_held_one() {
        let session = SharedSession::default();
        session.set(BASE.into(), "token".into()).unwrap();
        assert!(session.set(BASE.into(), String::new()).is_err());
        assert!(session.set(BASE.into(), "x".repeat(MAX_TOKEN + 1)).is_err());
        assert_eq!(session.read("quick").unwrap().token, "token");
    }
}
