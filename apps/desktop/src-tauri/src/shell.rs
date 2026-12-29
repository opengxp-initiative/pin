//! The quick prompt panel, the Settings window, commands for them and the window-close policy.
use crate::auth_callback::open_in_browser;
use crate::model::Result;
use crate::navigate::{self, Navigate};
use crate::placement::{self, Area};
use crate::server_config::ServerState;
use crate::server_url;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};
use std::time::Instant;
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, Runtime, State, WebviewWindow,
    Window, WindowEvent,
};

const QUICK_WIDTH: f64 = 640.0;
const SETTINGS_WIDTH: f64 = 560.0; // matches tauri.conf.json
const SIGN_OUT_EVENT: &str = "pin://sign-out";
// Tells the main window it is being closed, so it ends an open private chat before it hides or the app quits.
const WINDOW_CLOSING_EVENT: &str = "pin://window-closing";
// Configurable later; the global shortcut is hard-coded to this for now. Windows reserves Alt+Space for the
// window's system menu, and Ctrl+Alt+<key> is AltGr on many European layouts, so Windows uses Ctrl+Shift+Space.
#[cfg(target_os = "macos")]
pub const QUICK_SHORTCUT: &str = "alt+space";
#[cfg(windows)]
pub const QUICK_SHORTCUT: &str = "ctrl+shift+space";
/// The same shortcut as shown beside the tray menu item.
#[cfg(target_os = "macos")]
pub const QUICK_ACCELERATOR: &str = "Alt+Space";
#[cfg(windows)]
pub const QUICK_ACCELERATOR: &str = "Ctrl+Shift+Space";

pub struct Shell {
    keep_in_menu_bar: AtomicBool,
    quick_hidden_at: Mutex<Option<Instant>>,
}
impl Default for Shell {
    fn default() -> Self {
        Self {
            keep_in_menu_bar: AtomicBool::new(true),
            quick_hidden_at: Mutex::new(None),
        }
    }
}

pub fn only(label: &str, allowed: &[&str]) -> Result<()> {
    if allowed.contains(&label) {
        Ok(())
    } else {
        Err("This window cannot do that".into())
    }
}

// ---- main window and Settings ----

fn show(window: &WebviewWindow) {
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}
pub fn show_main(app: &AppHandle, nav: Option<Navigate>) {
    if let Some(window) = app.get_webview_window("main") {
        show(&window);
    }
    if let Some(nav) = nav {
        let _ = app.emit_to("main", navigate::EVENT, nav);
    }
}
pub fn show_settings(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("settings") {
        if !window.is_visible().unwrap_or(false) {
            let _ = window.center();
        }
        show(&window);
    }
}

// ---- quick panel ----

fn screens<R: Runtime>(window: &WebviewWindow<R>) -> Vec<Area> {
    window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| Area {
            x: m.position().x as f64,
            y: m.position().y as f64,
            width: m.size().width as f64,
            height: m.size().height as f64,
        })
        .collect()
}
fn screen_at(screens: &[Area], x: f64, y: f64) -> Option<Area> {
    screens
        .iter()
        .copied()
        .find(|s| x >= s.x && x < s.x + s.width && y >= s.y && y < s.y + s.height)
}

// `icon` is the tray icon's physical (center x, top y, bottom y); without it the panel opens under the pointer's screen.
fn place_quick(app: &AppHandle, window: &WebviewWindow, icon: Option<(f64, f64, f64)>) {
    let screens = screens(window);
    let size = window.outer_size().ok();
    let width = size.map(|s| s.width as f64).unwrap_or(QUICK_WIDTH);
    let height = size.map(|s| s.height as f64).unwrap_or(132.0);
    let pointer = app.cursor_position().ok().map(|p| (p.x, p.y));
    let anchor = icon
        .map(|(x, _, bottom)| (x, bottom))
        .or(pointer)
        .unwrap_or((0.0, 0.0));
    let Some(screen) = screen_at(&screens, anchor.0, anchor.1).or_else(|| screens.first().copied())
    else {
        return;
    };
    let (x, y) = match icon {
        Some((cx, top, bottom)) => placement::near_icon(cx, top, bottom, (width, height), screen),
        None => placement::upper_third(width, screen),
    };
    let _ = window.set_position(PhysicalPosition::new(x, y));
}
pub fn toggle_quick(app: &AppHandle, icon: Option<(f64, f64, f64)>) {
    let Some(window) = app.get_webview_window("quick") else {
        return;
    };
    if window.is_visible().unwrap_or(false) {
        let _ = window.hide();
        return;
    }
    let since = app
        .state::<Shell>()
        .quick_hidden_at
        .lock()
        .ok()
        .and_then(|at| at.map(|t| t.elapsed()));
    if placement::ignore_toggle(since) {
        return;
    }
    place_quick(app, &window, icon);
    let _ = window.show();
    let _ = window.set_focus();
}

// ---- windows policy ----

pub fn on_window_event(window: &Window, event: &WindowEvent) {
    let app = window.app_handle();
    match (window.label(), event) {
        ("main", WindowEvent::CloseRequested { api, .. }) => {
            let _ = app.emit_to("main", WINDOW_CLOSING_EVENT, ());
            if app
                .state::<Shell>()
                .keep_in_menu_bar
                .load(Ordering::Relaxed)
            {
                api.prevent_close();
                let _ = window.hide();
            } else {
                app.exit(0);
            }
        }
        ("settings", WindowEvent::CloseRequested { api, .. }) => {
            api.prevent_close();
            let _ = window.hide();
        }
        ("quick", WindowEvent::Focused(false)) if window.is_visible().unwrap_or(false) => {
            let _ = window.hide();
            if let Ok(mut at) = app.state::<Shell>().quick_hidden_at.lock() {
                *at = Some(Instant::now());
            }
        }
        _ => {}
    }
}

// ---- commands ----

#[tauri::command]
pub fn hide_quick(window: WebviewWindow) -> Result<()> {
    only(window.label(), &["quick"])?;
    window.hide().map_err(|e| e.to_string())
}
#[tauri::command]
pub fn resize_quick(window: WebviewWindow, height: f64) -> Result<()> {
    only(window.label(), &["quick"])?;
    window
        .set_size(LogicalSize::new(
            QUICK_WIDTH,
            placement::clamp_height(height),
        ))
        .map_err(|e| e.to_string())
}
// Hand-off from the quick panel: the panel steps aside and the main window shows the section.
#[tauri::command]
pub fn navigate_main(window: WebviewWindow, app: AppHandle, target: Navigate) -> Result<()> {
    only(window.label(), &["quick", "settings"])?;
    target.validate()?;
    if window.label() == "quick" {
        let _ = window.hide();
    }
    show_main(&app, Some(target));
    Ok(())
}
#[tauri::command]
pub fn open_settings(app: AppHandle) {
    show_settings(&app);
}
/// The Administration console is a web page of the configured server; the app opens it in the browser. `code` is a
/// one-time handoff code from the server (session-handoff.ts) that signs the browser in as the same person; without
/// it the person signs in there. Only the main window offers it, and the server checks every administrator request.
#[tauri::command]
pub fn open_admin(
    window: WebviewWindow,
    server: State<'_, ServerState>,
    page: String,
    code: Option<String>,
) -> Result<()> {
    only(window.label(), &["main"])?;
    if !valid_admin_page(&page) {
        return Err("Unknown page".into());
    }
    let code = code.filter(|code| !code.is_empty());
    if code
        .as_deref()
        .is_some_and(|code| !valid_handoff_code(code))
    {
        return Err("Invalid sign-in code".into());
    }
    let base = server.config().url.ok_or("Choose a Pin server first")?;
    open_in_browser(&admin_url(&base, &page, code.as_deref()))
}
/// `https://pin.example/api/v1`, `people`, `abc…` -> `https://pin.example/?view=admin&pin_handoff=abc…#people`.
pub fn admin_url(api_base: &str, page: &str, code: Option<&str>) -> String {
    let origin = server_url::origin(api_base);
    let handoff = code
        .map(|code| format!("&pin_handoff={code}"))
        .unwrap_or_default();
    let fragment = if page.is_empty() {
        String::new()
    } else {
        format!("#{page}")
    };
    format!("{origin}/?view=admin{handoff}{fragment}")
}
/// Server codes are base64url; anything else could change the address it is put into.
pub fn valid_handoff_code(code: &str) -> bool {
    (20..=200).contains(&code.len())
        && code
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}
pub fn valid_admin_page(page: &str) -> bool {
    page.len() <= 32 && page.chars().all(|c| c.is_ascii_lowercase() || c == '-')
}
#[tauri::command]
pub fn set_settings_title(window: WebviewWindow, title: String) -> Result<()> {
    only(window.label(), &["settings"])?;
    window
        .set_title(&title.chars().take(40).collect::<String>())
        .map_err(|e| e.to_string())
}
// Settings fits its selected pane; width stays fixed and the height is clamped here, not by the renderer.
#[tauri::command]
pub fn resize_settings(window: WebviewWindow, height: f64) -> Result<()> {
    only(window.label(), &["settings"])?;
    window
        .set_size(LogicalSize::new(
            SETTINGS_WIDTH,
            placement::clamp_settings_height(height),
        ))
        .map_err(|e| e.to_string())
}
#[tauri::command]
pub fn set_keep_in_menu_bar(
    window: WebviewWindow,
    state: State<'_, Shell>,
    enabled: bool,
) -> Result<()> {
    only(window.label(), &["main", "settings"])?;
    state.keep_in_menu_bar.store(enabled, Ordering::Relaxed);
    Ok(())
}
// Settings cannot end the session itself (it is held by the main window); it asks.
#[tauri::command]
pub fn request_sign_out(window: WebviewWindow, app: AppHandle) -> Result<()> {
    only(window.label(), &["settings"])?;
    app.emit_to("main", SIGN_OUT_EVENT, ())
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_callers_are_limited_by_label() {
        assert!(only("quick", &["quick"]).is_ok());
        assert!(only("settings", &["quick"]).is_err());
        assert!(only("main", &["settings"]).is_err());
        assert!(only("settings", &["main", "settings"]).is_ok());
        assert!(only("", &["quick"]).is_err());
    }
    #[test]
    fn admin_pages_are_short_lowercase_ids() {
        for page in ["", "people", "audit-review"] {
            assert!(valid_admin_page(page), "{page}");
        }
        for page in ["People", "a/b", "#x", "../", "page 1", &"x".repeat(33)] {
            assert!(!valid_admin_page(page), "{page}");
        }
    }
    #[test]
    fn the_console_opens_at_the_configured_server() {
        assert_eq!(
            admin_url("https://pin.example/api/v1", "", None),
            "https://pin.example/?view=admin"
        );
        assert_eq!(
            admin_url(
                "http://localhost:3000/api/v1",
                "people",
                Some("abcdefghijklmnopqrst_-")
            ),
            "http://localhost:3000/?view=admin&pin_handoff=abcdefghijklmnopqrst_-#people"
        );
    }
    #[test]
    fn handoff_codes_are_plain_base64url() {
        assert!(valid_handoff_code(&"a".repeat(43)));
        for code in [
            "short",
            "abcdefghijklmnopqrst#x",
            "abcdefghijklmnopqrst&a=b",
            &"a".repeat(201),
        ] {
            assert!(!valid_handoff_code(code), "{code}");
        }
    }
    #[test]
    fn keeps_running_in_the_menu_bar_by_default() {
        assert!(Shell::default().keep_in_menu_bar.load(Ordering::Relaxed));
    }
}
