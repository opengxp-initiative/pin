//! Commands of the document executor: the device session, granted folders, reading, staging and writing.
//! Only the main window may call them (SR-25). The quick panel and Settings load the same bundle but never
//! touch documents; Settings may only read the device status and disconnect it.
use crate::{
    bookmarks::Bookmarks,
    credential, files, listing,
    model::{Document, Entry, NativeState, Result},
    server_config::ServerState,
    shell,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;
use tauri::{State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

pub const MAIN: [&str; 1] = ["main"];
/// Settings shows the paired device and can disconnect it (apps/web/src/settings/AccountPane.tsx).
pub const MAIN_OR_SETTINGS: [&str; 2] = ["main", "settings"];

#[tauri::command]
pub async fn connect_service(
    window: WebviewWindow,
    state: State<'_, NativeState>,
    server: State<'_, ServerState>,
    bookmarks: State<'_, Bookmarks>,
    base_url: String,
    user_token: String,
) -> Result<Value> {
    shell::only(window.label(), &MAIN)?;
    let base_url = server.bound(&base_url)?;
    let mut executor = state.0.lock().await;
    let result = executor.connect(base_url, user_token).await?;
    // Folders chosen in an earlier launch come back through their saved sandbox access, not a new panel.
    executor.restore(&bookmarks).await;
    Ok(result)
}
/// Local half of "Disconnect This Mac"; the renderer revokes the device on the server first
/// (`DELETE /me/devices/:id`). `actor_id` names the user's Keychain entry when no native session is open
/// (Settings, or offline before pairing), so local removal still works; it only ever addresses the configured server.
#[tauri::command]
pub async fn disconnect_service(
    window: WebviewWindow,
    state: State<'_, NativeState>,
    server: State<'_, ServerState>,
    actor_id: Option<String>,
) -> Result<()> {
    shell::only(window.label(), &MAIN_OR_SETTINGS)?;
    let found = state.0.lock().await.disconnect().await;
    match forget_target(found, server.config().url, actor_id)? {
        Some((base, actor)) => credential::forget(&credential::Native, &base, &actor),
        None => Ok(()),
    }
}

/// The open session's identity wins; otherwise the configured server and the named user.
fn forget_target(
    found: Option<(String, String)>,
    configured: Option<String>,
    actor_id: Option<String>,
) -> Result<Option<(String, String)>> {
    if found.is_some() {
        return Ok(found);
    }
    let Some(actor) = actor_id else {
        return Ok(None);
    };
    // A membership id is `person@workspace`; `|` separates the parts of the Keychain account name.
    if actor.is_empty() || actor.len() > 200 || actor.chars().any(|c| c.is_control() || c == '|') {
        return Err("Invalid user identifier".into());
    }
    Ok(configured.map(|base| (base, actor)))
}
// Signing out ends the user session only; the user's paired device stays in the Keychain (Credential Manager on Windows).
#[tauri::command]
pub async fn end_session(window: WebviewWindow, state: State<'_, NativeState>) -> Result<()> {
    shell::only(window.label(), &MAIN)?;
    state.0.lock().await.end_session();
    Ok(())
}
#[tauri::command]
pub async fn native_status(window: WebviewWindow, state: State<'_, NativeState>) -> Result<Value> {
    shell::only(window.label(), &MAIN_OR_SETTINGS)?;
    state.0.lock().await.status()
}
#[tauri::command]
pub async fn rebind_draft(
    window: WebviewWindow,
    state: State<'_, NativeState>,
    proposal_id: String,
    grant_id: String,
) -> Result<Value> {
    shell::only(window.label(), &MAIN)?;
    state.0.lock().await.rebind(&proposal_id, &grant_id).await
}
#[tauri::command]
pub async fn select_folder(
    window: WebviewWindow,
    app: tauri::AppHandle,
    state: State<'_, NativeState>,
    bookmarks: State<'_, Bookmarks>,
) -> Result<Value> {
    shell::only(window.label(), &MAIN)?;
    let path = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("Grant Pin access to one document folder")
            .blocking_pick_folder()
    })
    .await
    .map_err(|_| "Folder picker failed")?
    .ok_or("Folder selection cancelled")?;
    let path = path.into_path().map_err(|_| "Folder is not a local path")?;
    state
        .0
        .lock()
        .await
        .register_with(path, Some(&bookmarks))
        .await
}
#[tauri::command]
pub async fn list_files(
    window: WebviewWindow,
    state: State<'_, NativeState>,
    grant_id: String,
) -> Result<Vec<Entry>> {
    shell::only(window.label(), &MAIN)?;
    let executor = state.0.lock().await;
    listing::list(executor.validate_folder(&grant_id).await?)
}
#[tauri::command]
pub async fn read_document(
    window: WebviewWindow,
    state: State<'_, NativeState>,
    grant_id: String,
    relative_path: String,
) -> Result<Document> {
    shell::only(window.label(), &MAIN)?;
    let executor = state.0.lock().await;
    let format = files::format(&relative_path)?;
    let bytes = files::read(
        &executor.validate_folder(&grant_id).await?.root,
        &relative_path,
    )?;
    let native_text = ["txt", "md"].contains(&format.as_str());
    let text = if native_text {
        Some(String::from_utf8(bytes.clone()).map_err(|_| "Text document is not UTF-8")?)
    } else {
        None
    };
    Ok(Document {
        name: relative_path.clone(),
        relative_path,
        digest: files::digest(&bytes),
        raw_base64: STANDARD.encode(bytes),
        text,
        extraction: if native_text {
            "native-utf8".into()
        } else {
            "server-extraction-required".into()
        },
        device_id: executor.session()?.device_id.clone(),
        grant_id,
    })
}
#[tauri::command]
pub async fn upload_document(
    window: WebviewWindow,
    state: State<'_, NativeState>,
    run_id: String,
    grant_id: String,
    relative_path: String,
) -> Result<Value> {
    shell::only(window.label(), &MAIN)?;
    state
        .0
        .lock()
        .await
        .upload(&run_id, &grant_id, &relative_path)
        .await
}
#[tauri::command]
pub async fn stage_draft(
    window: WebviewWindow,
    state: State<'_, NativeState>,
    proposal_id: String,
) -> Result<Value> {
    shell::only(window.label(), &MAIN)?;
    state.0.lock().await.stage(&proposal_id).await
}
#[tauri::command]
pub async fn write_reviewed(
    window: WebviewWindow,
    state: State<'_, NativeState>,
    proposal_id: String,
) -> Result<Value> {
    shell::only(window.label(), &MAIN)?;
    state.0.lock().await.write(&proposal_id).await
}
#[tauri::command]
pub async fn reconcile_command(
    window: WebviewWindow,
    state: State<'_, NativeState>,
    command_id: String,
) -> Result<Value> {
    shell::only(window.label(), &MAIN)?;
    state.0.lock().await.reconcile(&command_id).await
}
#[tauri::command]
pub async fn destination_snapshot(
    window: WebviewWindow,
    state: State<'_, NativeState>,
    grant_id: String,
    relative_path: String,
) -> Result<Value> {
    shell::only(window.label(), &MAIN)?;
    files::writable_format(&relative_path)?;
    let executor = state.0.lock().await;
    let folder = executor.validate_folder(&grant_id).await?;
    let bytes = files::destination_bytes(&folder.root, &relative_path)?;
    Ok(serde_json::json!({
        "destinationDigest":bytes.as_ref().map(|value|files::digest(value)),
        "destinationContent":bytes.map(|value|STANDARD.encode(value))
    }))
}
#[tauri::command]
pub async fn revoke_grant(
    window: WebviewWindow,
    state: State<'_, NativeState>,
    bookmarks: State<'_, Bookmarks>,
    grant_id: String,
) -> Result<Value> {
    shell::only(window.label(), &MAIN)?;
    let mut executor = state.0.lock().await;
    executor.grants.remove(&grant_id);
    if let Some(held) = executor.scopes.remove(&grant_id) {
        bookmarks.forget(&held.fingerprint);
    }
    executor
        .staged
        .retain(|_, staged| staged.proposal.grant_id != grant_id);
    executor.session()?.revoke(&grant_id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_main_window_reaches_documents() {
        assert!(shell::only("main", &MAIN).is_ok());
        for label in ["quick", "settings", "", "Main", "main "] {
            assert!(shell::only(label, &MAIN).is_err(), "{label}");
        }
    }
    #[test]
    fn disconnect_forgets_the_open_session_else_the_named_user_on_the_configured_server() {
        let open = Some(("https://a/api/v1".to_string(), "u1".to_string()));
        let configured = Some("https://b/api/v1".to_string());
        assert_eq!(
            forget_target(open.clone(), configured.clone(), Some("u2".into())).unwrap(),
            open
        );
        assert_eq!(
            forget_target(None, configured.clone(), Some("u2@ws".into())).unwrap(),
            Some(("https://b/api/v1".to_string(), "u2@ws".to_string()))
        );
        assert_eq!(forget_target(None, configured.clone(), None).unwrap(), None);
        assert_eq!(forget_target(None, None, Some("u2".into())).unwrap(), None);
        for bad in ["", "a|b", "a\nb"] {
            assert!(forget_target(None, configured.clone(), Some(bad.into())).is_err());
        }
    }
    #[test]
    fn settings_may_read_status_and_disconnect_but_quick_may_not() {
        assert!(shell::only("main", &MAIN_OR_SETTINGS).is_ok());
        assert!(shell::only("settings", &MAIN_OR_SETTINGS).is_ok());
        assert!(shell::only("quick", &MAIN_OR_SETTINGS).is_err());
    }
}
