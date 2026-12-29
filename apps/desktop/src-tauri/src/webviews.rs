//! Builds Pin's windows from tauri.conf.json, where they are `"create": false`: Tauri takes the navigation,
//! new-window and page-response hooks only on a window builder, not on windows the config creates by itself.
//! Every window gets the navigation guard (SR-27), the per-page server CSP (SR-26) and a download handler.
use crate::{
    auth_callback, csp, downloads,
    navigation_guard::{self, Decision},
    server_config::ServerState,
    server_url,
};
use std::borrow::Cow;
use tauri::{
    http::{header::HeaderValue, Response},
    webview::NewWindowResponse,
    App, AppHandle, Manager, Url, WebviewWindowBuilder,
};

const CSP_HEADER: &str = "Content-Security-Policy";
const LABELS: [&str; 3] = ["main", "quick", "settings"];

/// Call after `ServerState` is managed: the first page already asks for the server's origin.
pub fn create(app: &App) -> tauri::Result<()> {
    let dev = dev_origin(app);
    for config in app.config().app.windows.iter().filter(|w| !w.create) {
        let (handle, on_nav, on_new) = (app.handle().clone(), dev.clone(), dev.clone());
        WebviewWindowBuilder::from_config(app.handle(), config)?
            .on_navigation(move |url| follow(url, on_nav.as_ref()))
            // No second webview: target=_blank links and window.open go to the browser or nowhere.
            .on_new_window(move |url, _| {
                follow(&url, on_new.as_ref());
                NewWindowResponse::Deny
            })
            .on_web_resource_request(move |_, response| add_server(&handle, response))
            // Without a handler WKWebView drops every download; this one asks where to save it.
            .on_download(downloads::on_download)
            .build()?;
    }
    Ok(())
}

/// A page's CSP is fixed when it loads, so after a server change every window loads again to reach the new
/// server. The change has already ended the session, so nothing a window held is lost by this.
pub fn reload_all(app: &AppHandle) {
    for label in LABELS {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.reload();
        }
    }
}

/// True keeps the navigation in the window; a web link is handed to the system browser.
fn follow(url: &Url, dev: Option<&Url>) -> bool {
    match navigation_guard::decide(url, dev) {
        Decision::Stay => true,
        Decision::OpenInBrowser => {
            let _ = auth_callback::open_in_browser(url.as_str());
            false
        }
        Decision::Refuse => false,
    }
}

/// Only HTML pages carry the CSP header. Without a server (or a header Tauri cannot take) it stays unchanged.
fn add_server(app: &AppHandle, response: &mut Response<Cow<'static, [u8]>>) {
    let Some(policy) = response
        .headers()
        .get(CSP_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
    else {
        return;
    };
    let server = app
        .try_state::<ServerState>()
        .and_then(|state| state.config().url);
    let policy = csp::with_server(&policy, server.as_deref().map(server_url::origin));
    if let Ok(value) = HeaderValue::from_str(&policy) {
        response.headers_mut().insert(CSP_HEADER, value);
    }
}

/// The development server stays inside the window only in debug builds; release builds load the bundle.
fn dev_origin(app: &App) -> Option<Url> {
    if cfg!(debug_assertions) {
        app.config().build.dev_url.clone()
    } else {
        None
    }
}
