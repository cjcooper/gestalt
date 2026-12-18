//! Tauri wiring: builds and runs the app. Pure glue (no logic of its own), so
//! it is left out of the coverage target; everything it registers is tested
//! where it is defined.

use crate::cloud::{self, CloudSettings};
use crate::shell_env::ShellEnv;
use crate::windows::{self, Windows};
use crate::{clean, cli_install, diff_window, editor_window, file_edit, file_icon, git, initial_root, range_diff, list_dir, open_root, os_terminal, os_trash, plan_all, reload_shell_env, search, shell_env_status, state_digest, state_lock, system_colors, tofu, watch};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

/// The platform's standard menu plus a Workspace menu. Workspace items other
/// than New Window are handled in the UI of the window in front, which hears
/// about them as `menu://<id>` events.
///
/// The standard About item (app menu on macOS, Help elsewhere) is swapped
/// for one that opens Gestalt's own About window, which also lists the
/// third-party licenses.
///
/// File › Open… (⌘O) picks a folder to open, see [`open_folder`].
///
/// The standard Close Window items (⌘W on macOS, Ctrl+W elsewhere) are
/// swapped for one that closes the front in-app window (a file editor or
/// dialog) or run tab first, see [`close_front`].
///
/// The standard Quit item (⌘Q) is swapped for one that asks first while tofu
/// runs, see [`quit`]: the standard one ends the app without telling it.
fn app_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::default(app)?;
    let about = MenuItem::with_id(app, ABOUT_ID, "About Gestalt", true, None::<&str>)?;
    let close = MenuItem::with_id(app, CLOSE_ID, "Close", true, Some("CmdOrCtrl+W"))?;
    // The same shortcut can only be on one item: the first (File) gets it.
    let close_more = MenuItem::with_id(app, CLOSE_ID, "Close", true, None::<&str>)?;
    let mut closes = [&close, &close_more].into_iter();
    let mut quit = None;
    let open = MenuItem::with_id(app, OPEN_ID, "Open…", true, Some("CmdOrCtrl+O"))?;
    for sub in menu.items()?.iter().filter_map(|i| i.as_submenu()) {
        if sub.text()? == "File" {
            sub.insert_items(&[&open, &PredefinedMenuItem::separator(app)?], 0)?;
        }
        for (at, item) in sub.items()?.iter().enumerate() {
            let text = item.as_predefined_menuitem().and_then(|p| p.text().ok()).unwrap_or_default();
            let replacement = if text.starts_with("About") {
                Some(&about)
            } else if text.starts_with("Close") {
                closes.next()
            } else if ["Quit", "Exit"].iter().any(|q| text.trim_start_matches('&').starts_with(q)) {
                let label = text.replace('&', "");
                Some(&*quit.insert(MenuItem::with_id(app, QUIT_ID, label, true, Some("CmdOrCtrl+Q"))?))
            } else {
                None
            };
            if let Some(r) = replacement {
                sub.remove_at(at)?;
                sub.insert(r, at)?;
            }
        }
    }
    let new_window = MenuItem::with_id(app, NEW_WINDOW_ID, "New Window", true, Some("CmdOrCtrl+Shift+N"))?;
    let clean = MenuItem::with_id(app, "clean-all", "Clean All .terraform Caches…", true, None::<&str>)?;
    let settings = MenuItem::with_id(app, "settings", "Settings…", true, Some("CmdOrCtrl+,"))?;
    let separator = PredefinedMenuItem::separator(app)?;
    let workspace = Submenu::with_items(app, "Workspace", true, &[&new_window, &separator, &clean])?;
    // macOS: Settings… sits under About in the app menu. Elsewhere there is
    // no app menu, so it goes at the end of the Workspace menu.
    let app_submenu = menu.items()?.into_iter().next().and_then(|i| i.as_submenu().cloned());
    match app_submenu {
        Some(sub) if cfg!(target_os = "macos") => {
            sub.insert_items(&[&PredefinedMenuItem::separator(app)?, &settings], 1)?;
        }
        _ => {
            workspace.append_items(&[&PredefinedMenuItem::separator(app)?, &settings])?;
        }
    }
    // Before Window and Help, where macOS expects them to stay.
    let at = menu.items()?.len().saturating_sub(2);
    menu.insert(&workspace, at)?;
    Ok(menu)
}

const ABOUT_ID: &str = "about";
const NEW_WINDOW_ID: &str = "new-window";
const OPEN_ID: &str = "open-folder";
const CLOSE_ID: &str = "close";
const QUIT_ID: &str = "quit";

/// Set once the user has agreed to quit, while runs wind down.
static QUITTING: AtomicBool = AtomicBool::new(false);

/// ⌘Q: quit, but while tofu runs ask first. Agreeing interrupts the runs (as
/// cancelling them would) and waits a little for tofu to stop cleanly, so it
/// doesn't leave state locked; quitting again meanwhile doesn't wait.
fn quit(app: &AppHandle) {
    let runs = app.state::<tofu::Runs>();
    let prompt = tofu::quit_prompt(&runs.active_dirs());
    let Some(prompt) = prompt.filter(|_| !QUITTING.load(Ordering::SeqCst)) else {
        return app.exit(0);
    };
    let app = app.clone();
    app.dialog()
        .message(prompt)
        .title("Quit Gestalt")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom("Cancel runs and quit".into(), "Keep running".into()))
        .show(move |ok| {
            if !ok {
                return;
            }
            QUITTING.store(true, Ordering::SeqCst);
            app.state::<tofu::Runs>().interrupt_all();
            std::thread::spawn(move || {
                app.state::<tofu::Runs>().wait_idle(Duration::from_secs(10));
                app.exit(0);
            });
        });
}

/// File › Open… (⌘O): pick a folder, starting from the front window's, and
/// open it as a workspace, see [`windows::open_picked`].
fn open_folder(app: &AppHandle) {
    let front = windows::front_workspace(app);
    let mut picker = app.dialog().file().set_title("Open Folder");
    if let Some(root) = front.as_deref().and_then(|w| app.state::<Windows>().root_for(w)) {
        picker = picker.set_directory(root);
    }
    let app = app.clone();
    picker.pick_folder(move |picked| {
        if let Some(dir) = picked.and_then(|p| p.into_path().ok()) {
            windows::open_picked(&app, front.as_deref(), dir);
        }
    });
}

/// ⌘W (Ctrl+W off macOS): a secondary window (About, a file editor, a diff)
/// is asked to close; an editor saves or confirms first. A workspace window
/// is asked to close its front dialog, else its selected run tab, and closes
/// itself if it has neither.
fn close_front(app: &AppHandle) {
    let Some((label, window)) = app.webview_windows().into_iter().find(|(_, w)| w.is_focused().unwrap_or(false)) else {
        return;
    };
    if windows::is_workspace(&label) {
        let _ = app.emit_to(label.as_str(), "menu://close", ());
    } else {
        let _ = window.close();
    }
}

/// Open the About window (version, third-party licenses), or bring it
/// forward if it's already open. Its own window, so closing it never
/// closes the app. Label must match `capabilities/about.json`.
fn show_about(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(ABOUT_ID) {
        let _ = window.unminimize();
        return window.set_focus();
    }
    WebviewWindowBuilder::new(app, ABOUT_ID, WebviewUrl::App("about.html".into()))
        .title("About Gestalt")
        .inner_size(640.0, 640.0)
        .min_inner_size(480.0, 420.0)
        .minimizable(false)
        .build()?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // First, so a second launch exits before doing anything else.
        .plugin(tauri_plugin_single_instance::init(windows::second_instance))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(tofu::Runs::default())
        .manage(ShellEnv::default())
        .manage(Windows::default())
        .manage(watch::WorkspaceWatcher::default())
        .menu(app_menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            id @ "clean-all" => {
                if let Some(window) = windows::focused(app) {
                    let _ = app.emit_to(window.as_str(), &format!("menu://{id}"), ());
                }
            }
            // Also from a file editor: its workspace window shows Settings.
            "settings" => {
                if let Some(window) = windows::front_workspace(app) {
                    if let Some(w) = app.get_webview_window(&window) {
                        let _ = w.set_focus();
                    }
                    let _ = app.emit_to(window.as_str(), "menu://settings", ());
                }
            }
            NEW_WINDOW_ID => windows::open_folders(app, Vec::new()),
            OPEN_ID => open_folder(app),
            CLOSE_ID => close_front(app),
            QUIT_ID => quit(app),
            ABOUT_ID => {
                if let Err(e) = show_about(app) {
                    eprintln!("about window: {e}");
                }
            }
            _ => {}
        })
        .on_window_event(|window, event| {
            if let WindowEvent::Destroyed = event {
                windows::closed(window.app_handle(), window.label());
            }
        })
        .setup(|app| {
            let config = app.path().app_config_dir()?;
            app.manage(CloudSettings::load(config.join(cloud::FILE_NAME)));
            app.manage(cli_install::CliPaths::for_app(app.handle()));
            tofu::clear_stale_plans(app.handle());
            let main = app.config().app.windows.iter().find(|w| w.label == windows::MAIN).cloned();
            windows::build_main(app.handle(), &main.expect("tauri.conf.json defines the main window"))?;
            system_colors::watch(app.handle());
            // The launch window takes the first folder named; the rest get their own.
            let home = std::env::var_os("HOME");
            for dir in windows::folder_args(std::env::args_os().skip(1), None, home.as_deref()).into_iter().skip(1) {
                windows::open(app.handle(), Some(dir))?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_dir,
            clean::clean_scan,
            clean::clean_caches,
            cli_install::cli_status,
            cli_install::cli_install,
            cli_install::cli_uninstall,
            open_root,
            initial_root,
            shell_env_status,
            reload_shell_env,
            system_colors::system_colors,
            windows::window_vibrancy,
            file_icon::file_icon,
            cloud::cloud_get,
            cloud::cloud_set,
            cloud::cloud_effective,
            cloud::cloud_folders,
            file_edit::file_read,
            file_edit::file_save,
            editor_window::open_file_editor,
            diff_window::open_range_diff,
            range_diff::git_range_diff,
            os_trash::move_to_trash,
            os_terminal::open_terminal,
            plan_all::plan_all_scan,
            state_digest::state_digest_check,
            state_digest::state_digest_fix,
            state_lock::state_lock_check,
            state_lock::state_lock_remove,
            search::find_files,
            search::find_in_files,
            git::git_log,
            git::git_is_repo,
            git::git_uncommitted,
            tofu::run_plan,
            tofu::run_import,
            tofu::module_info,
            tofu::apply_plan,
            tofu::discard_plan,
            tofu::cancel_tofu,
            tofu::tofu_version,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
