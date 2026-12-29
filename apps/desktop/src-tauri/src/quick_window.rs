//! The quick prompt is an ordinary decorated window with an overlay title bar, so macOS draws its rounded
//! corners and shadow. Only the three title-bar buttons are hidden, through public AppKit API. No transparency
//! and no private API (`macOSPrivateApi`), which the Mac App Store does not accept.
use crate::model::Result;
#[cfg(target_os = "macos")]
use objc2_app_kit::{NSWindow, NSWindowButton};
use tauri::WebviewWindow;

/// Windows: no caption buttons or title bar for the panel; its shadow and rounded corners come from DWM.
#[cfg(windows)]
pub fn hide_buttons(window: &WebviewWindow) -> Result<()> {
    window.set_decorations(false).map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
pub fn hide_buttons(window: &WebviewWindow) -> Result<()> {
    let pointer = window.ns_window().map_err(|e| e.to_string())?;
    // SAFETY: Tauri returns the live NSWindow of this window; setup runs on the main thread.
    let ns_window = unsafe { &*pointer.cast::<NSWindow>() };
    for button in [
        NSWindowButton::CloseButton,
        NSWindowButton::MiniaturizeButton,
        NSWindowButton::ZoomButton,
    ] {
        if let Some(view) = ns_window.standardWindowButton(button) {
            view.setHidden(true);
        }
    }
    Ok(())
}
