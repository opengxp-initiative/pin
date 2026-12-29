//! Files the web UI hands out: evidence bundles, signed records, exact drafts and exports. WKWebView drops a
//! download when the app has no handler, so without this nothing would happen in the Mac app. Both routes end in
//! the save panel and the same write, and both report the outcome:
//! - `save_file`: the web UI's own downloads pass their bytes here and get the result back.
//! - `on_download`: any other download a page starts goes to a private temporary file first, then to the save
//!   panel; the outcome is emitted to that window as `pin://download`.
use crate::{model::Result, saved_file, shell};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{webview::DownloadEvent, AppHandle, Emitter, Manager, Runtime, Webview, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

pub const EVENT: &str = "pin://download";
const MAX_BYTES: usize = 256 * 1024 * 1024;

#[tauri::command]
pub async fn save_file(
    window: WebviewWindow,
    app: AppHandle,
    name: String,
    content_base64: String,
) -> Result<Value> {
    shell::only(window.label(), &crate::executor_commands::MAIN)?;
    if content_base64.len() > MAX_BYTES / 3 * 4 + 4 {
        return Err("This file is too large to save from Pin".into());
    }
    let bytes = STANDARD
        .decode(content_base64)
        .map_err(|_| "Invalid file content")?;
    let name = saved_file::file_name(&name);
    let Some(target) = ask(&app, &name).await? else {
        return Ok(json!({"saved":false,"name":name}));
    };
    saved_file::write(&target, &bytes)?;
    Ok(saved(&target))
}

/// Started downloads, by URL, and the private file each is written to until the person picks a place.
#[derive(Default)]
pub struct Pending(Mutex<HashMap<String, PathBuf>>);

/// The webview's download hook (runs on the main thread, so the save panel is shown later from a task).
pub fn on_download<R: Runtime>(webview: Webview<R>, event: DownloadEvent<'_>) -> bool {
    match event {
        DownloadEvent::Requested { url, destination } => {
            let staged = staging(&webview, destination);
            let Some(staged) = staged else {
                emit(
                    &webview,
                    json!({"saved":false,"error":"Pin could not prepare the download"}),
                );
                return false;
            };
            *destination = staged.clone();
            remember(&webview, url.as_str(), staged);
            true
        }
        DownloadEvent::Finished { url, success, .. } => {
            let Some(staged) = take(&webview, url.as_str()) else {
                return true;
            };
            tauri::async_runtime::spawn(async move {
                let outcome = finish(webview.app_handle(), &staged, success).await;
                let _ = std::fs::remove_dir_all(staged.parent().unwrap_or(&staged));
                emit(&webview, outcome);
            });
            true
        }
        _ => true,
    }
}

async fn finish<R: Runtime>(app: &AppHandle<R>, staged: &Path, success: bool) -> Value {
    let name = staged
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    if !success {
        return json!({"saved":false,"name":name,"error":"The download did not complete"});
    }
    let result = match ask(app, &name).await {
        Ok(Some(target)) => std::fs::read(staged)
            .map_err(|e| saved_file::reason(&e))
            .and_then(|bytes| saved_file::write(&target, &bytes))
            .map(|_| saved(&target)),
        Ok(None) => Ok(json!({"saved":false,"name":name})),
        Err(error) => Err(error),
    };
    result.unwrap_or_else(|error| json!({"saved":false,"name":name,"error":error}))
}

/// The save panel, off the main thread. `None` when the person cancels.
async fn ask<R: Runtime>(app: &AppHandle<R>, name: &str) -> Result<Option<PathBuf>> {
    let (app, name) = (app.clone(), name.to_string());
    let chosen = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("Save from Pin")
            .set_file_name(name)
            .blocking_save_file()
    })
    .await
    .map_err(|_| "The save panel failed")?;
    chosen
        .map(|path| {
            path.into_path()
                .map_err(|_| "Choose a location on this Mac".to_string())
        })
        .transpose()
}

/// A fresh folder in the app's own cache for one download, named as the page suggested.
fn staging<R: Runtime>(webview: &Webview<R>, suggested: &Path) -> Option<PathBuf> {
    let name = saved_file::file_name(&suggested.file_name()?.to_string_lossy());
    let folder = webview
        .app_handle()
        .path()
        .app_cache_dir()
        .ok()?
        .join("downloads")
        .join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&folder).ok()?;
    Some(folder.join(name))
}

fn remember<R: Runtime>(webview: &Webview<R>, url: &str, staged: PathBuf) {
    if let Some(pending) = webview.try_state::<Pending>() {
        if let Ok(mut held) = pending.0.lock() {
            held.insert(url.to_string(), staged);
        }
    }
}

fn take<R: Runtime>(webview: &Webview<R>, url: &str) -> Option<PathBuf> {
    let pending = webview.try_state::<Pending>()?;
    let mut held = pending.0.lock().ok()?;
    held.remove(url)
}

fn emit<R: Runtime>(webview: &Webview<R>, payload: Value) {
    let _ = webview.emit_to(webview.label(), EVENT, payload);
}

fn saved(target: &Path) -> Value {
    let name = target.file_name().map(|n| n.to_string_lossy().into_owned());
    let folder = target
        .parent()
        .and_then(|p| p.file_name())
        .map(|n| n.to_string_lossy().into_owned());
    json!({"saved":true,"name":name,"folder":folder})
}
