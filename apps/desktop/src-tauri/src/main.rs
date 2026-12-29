#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod about;
mod app_file;
mod auth_callback;
mod bookmarks;
mod confine;
mod continuity;
mod credential;
mod csp;
mod downloads;
mod executor;
mod executor_commands;
mod files;
mod folder;
mod listing;
mod managed;
mod menus;
mod model;
mod navigate;
mod navigation_guard;
mod pii;
mod placement;
mod quick_window;
#[cfg(all(test, target_os = "macos"))]
mod real_continuity_tests;
#[cfg(all(test, target_os = "macos"))]
mod real_server_tests;
#[cfg(all(test, target_os = "macos"))]
mod real_service_tests;
mod reconcile;
#[cfg(test)]
mod reconcile_tests;
mod restore;
#[cfg(all(test, unix))]
mod retry_tests;
mod saved_file;
#[cfg(target_os = "macos")]
mod scope_os;
mod scope_path;
mod server_commands;
mod server_config;
mod server_health;
mod server_store;
mod server_url;
mod service;
#[cfg(test)]
mod service_tests;
mod session_share;
mod shell;
#[cfg(test)]
mod tests;
mod webviews;
use bookmarks::Bookmarks;
use model::{Executor, NativeState};
#[cfg(target_os = "macos")]
use scope_os::Foundation as NativeScope;
#[cfg(windows)]
use scope_path::StoredPath as NativeScope;
use server_config::ServerState;
use tauri::Manager;
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

/// The installer registers `pin://`; registering again at run time covers unpackaged and development runs, and
/// a link that started this very process arrives as an argument, not as an event.
#[cfg(windows)]
fn register_deep_link(app: &tauri::App) {
    if app.deep_link().register("pin").is_err() {
        eprintln!("The pin:// scheme could not be registered for this user");
    }
    if let Ok(Some(urls)) = app.deep_link().get_current() {
        auth_callback::deliver(app.handle(), urls.into_iter().map(String::from));
    }
}
fn main() {
    let builder = tauri::Builder::default();
    // Must be the first plugin. A second launch (also a pin:// link, which Windows starts as a new process)
    // hands its arguments to the running app, and the deep-link plugin turns them into `on_open_url`.
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        shell::show_main(app, None)
    }));
    // The Mac has an app menu; on Windows the tray menu and the toolbar carry the same commands.
    #[cfg(target_os = "macos")]
    let builder = builder.menu(menus::app_menu);
    let app = builder
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(NativeState(tokio::sync::Mutex::new(Executor::default())))
        .manage(session_share::SharedSession::default())
        .manage(shell::Shell::default())
        .manage(downloads::Pending::default())
        .on_menu_event(|app, event| menus::on_menu_event(app, event.id().as_ref()))
        .on_window_event(shell::on_window_event)
        .setup(|app| {
            let data = app.path().app_data_dir()?;
            app.manage(ServerState::new(
                server_store::Store::new(data.clone()),
                Box::new(managed::system()),
                option_env!("PIN_SERVICE_URL"),
            ));
            app.manage(Bookmarks::new(data, Box::new(NativeScope)));
            // The config only describes the windows; built here, they get the navigation guard and server CSP.
            webviews::create(app)?;
            if let Some(quick) = app.get_webview_window("quick") {
                quick_window::hide_buttons(&quick)?;
            }
            menus::build_tray(app.handle())?;
            // The sign-in return path: pin://auth/callback from the system browser (see auth_callback.rs).
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                auth_callback::deliver(&handle, event.urls().into_iter().map(String::from))
            });
            #[cfg(windows)]
            register_deep_link(app);
            // A taken shortcut must not stop the app; the menu-bar item still opens the panel.
            let registered =
                app.global_shortcut()
                    .on_shortcut(shell::QUICK_SHORTCUT, |app, _, event| {
                        if event.state() == ShortcutState::Pressed {
                            shell::toggle_quick(app, None);
                        }
                    });
            if registered.is_err() {
                eprintln!("Quick prompt shortcut is unavailable");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pii::detect_chat_pii,
            executor_commands::connect_service,
            executor_commands::disconnect_service,
            executor_commands::end_session,
            executor_commands::native_status,
            executor_commands::rebind_draft,
            executor_commands::select_folder,
            executor_commands::list_files,
            executor_commands::read_document,
            executor_commands::upload_document,
            executor_commands::stage_draft,
            executor_commands::write_reviewed,
            executor_commands::revoke_grant,
            executor_commands::destination_snapshot,
            executor_commands::reconcile_command,
            downloads::save_file,
            server_commands::server_config,
            server_commands::set_server,
            session_share::set_quick_session,
            session_share::clear_quick_session,
            session_share::quick_session,
            shell::hide_quick,
            shell::resize_quick,
            shell::navigate_main,
            shell::open_settings,
            shell::open_admin,
            shell::set_settings_title,
            shell::resize_settings,
            shell::set_keep_in_menu_bar,
            shell::request_sign_out,
            about::about_info,
            auth_callback::open_system_browser
        ])
        .build(tauri::generate_context!())
        .expect("Pin desktop failed to start");
    app.run(|app, event| {
        // Clicking the Dock icon with no window showing brings Pin back.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } = event
        {
            shell::show_main(app, None);
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (app, event);
    });
}
