//! Commands for reading and changing the server. Changing is allowed only from the main window and Settings,
//! and always ends the session with the old server: the renderer cannot carry a login across a switch.
use crate::{
    model::{NativeState, Result},
    server_config::{ServerConfig, ServerState},
    session_share::SharedSession,
    shell, webviews,
};
use tauri::{AppHandle, Emitter, State, WebviewWindow};

pub const CHANGED_EVENT: &str = "pin://server-changed";
const WINDOWS: [&str; 2] = ["main", "settings"];

#[tauri::command]
pub fn server_config(window: WebviewWindow, state: State<'_, ServerState>) -> Result<ServerConfig> {
    shell::only(window.label(), &WINDOWS)?;
    Ok(state.config())
}

/// Validates, health-checks and persists the new server, then disconnects from the old one: folders opened
/// on it are revoked, the native session and the quick-prompt session are dropped. Paired devices stay in
/// the Keychain under their own server, so switching back restores the pairing. Every window then reloads,
/// because a page's CSP names the server it loaded with (SR-26).
#[tauri::command]
pub async fn set_server(
    window: WebviewWindow,
    app: AppHandle,
    server: State<'_, ServerState>,
    native: State<'_, NativeState>,
    shared: State<'_, SharedSession>,
    url: String,
) -> Result<ServerConfig> {
    shell::only(window.label(), &WINDOWS)?;
    let config = server.change(&url).await?;
    native.0.lock().await.disconnect().await;
    shared.clear();
    app.emit(CHANGED_EVENT, &config)
        .map_err(|_| "Server changed, but windows could not be told")?;
    webviews::reload_all(&app);
    Ok(config)
}
