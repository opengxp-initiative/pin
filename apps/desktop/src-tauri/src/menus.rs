//! The app menu, the menu-bar item and its menu. Windows and panels live in shell.rs.
use crate::navigate::Navigate;
use crate::shell::{show_main, show_settings, toggle_quick};
use tauri::menu::{Menu, MenuItem, MenuItemBuilder, PredefinedMenuItem};
#[cfg(target_os = "macos")]
use tauri::menu::{Submenu, WINDOW_SUBMENU_ID};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{image::Image, AppHandle, Manager};

fn item(app: &AppHandle, id: &str, title: &str) -> tauri::Result<MenuItem<tauri::Wry>> {
    MenuItemBuilder::with_id(id, title).build(app)
}

// Windows keeps the window free of a menu bar; Settings and the sections are reached from the toolbar and tray.
#[cfg(target_os = "macos")]
pub fn app_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let settings = MenuItemBuilder::with_id("settings", "Settings…")
        .accelerator("CmdOrCtrl+,")
        .build(app)?;
    let pin = Submenu::with_items(
        app,
        "Pin",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("About Pin"), None)?,
            &PredefinedMenuItem::separator(app)?,
            &settings,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, Some("Hide Pin"))?,
            &PredefinedMenuItem::hide_others(app, Some("Hide Others"))?,
            &PredefinedMenuItem::show_all(app, Some("Show All"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, Some("Quit Pin"))?,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let window = Submenu::with_id_and_items(
        app,
        WINDOW_SUBMENU_ID,
        "Window",
        true,
        &[
            // Reachable even when another app holds the global shortcut or the notch hides the menu-bar item.
            // No accelerator here: it would fire together with the global shortcut and toggle twice.
            &item(app, "quick", "Quick Prompt")?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, Some("Zoom"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;
    Menu::with_items(app, &[&pin, &edit, &window])
}

fn tray_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let quick = MenuItemBuilder::with_id("quick", "Quick Prompt")
        .accelerator(crate::shell::QUICK_ACCELERATOR)
        .build(app)?;
    Menu::with_items(
        app,
        &[
            &quick,
            &PredefinedMenuItem::separator(app)?,
            &item(app, "chat", "Chat")?,
            &item(app, "documents", "Documents")?,
            &item(app, "apps", "Apps")?,
            &item(app, "agents", "Agents")?,
            &PredefinedMenuItem::separator(app)?,
            &item(app, "open", "Open Pin")?,
            &PredefinedMenuItem::quit(app, Some("Quit Pin"))?,
        ],
    )
}

pub fn on_menu_event(app: &AppHandle, id: &str) {
    match id {
        "quick" => toggle_quick(app, None),
        "settings" => show_settings(app),
        "open" => show_main(app, None),
        section => {
            let nav = Navigate::to(section);
            if nav.validate().is_ok() {
                show_main(app, Some(nav));
            }
        }
    }
}

pub fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let builder = TrayIconBuilder::with_id("pin").tooltip("Pin");
    // Template image: macOS tints it for light and dark menu bars. Tauri takes one resolution; this is the @2x.
    #[cfg(target_os = "macos")]
    let builder = builder.icon_templated(Image::from_bytes(include_bytes!(
        "../icons/tray/trayTemplate@2x.png"
    ))?);
    // Windows draws the notification-area icon as is, so it uses the coloured app icon.
    #[cfg(windows)]
    let builder = builder.icon(Image::from_bytes(include_bytes!("../icons/tray/tray.png"))?);
    builder
        .menu(&tray_menu(app)?)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                rect,
                ..
            } = event
            {
                let scale = tray
                    .app_handle()
                    .get_webview_window("quick")
                    .and_then(|w| w.scale_factor().ok())
                    .unwrap_or(1.0);
                let (pos, size) = (
                    rect.position.to_physical::<f64>(scale),
                    rect.size.to_physical::<f64>(scale),
                );
                toggle_quick(
                    tray.app_handle(),
                    Some((pos.x + size.width / 2.0, pos.y, pos.y + size.height)),
                );
            }
        })
        .build(app)?;
    Ok(())
}
