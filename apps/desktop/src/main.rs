#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod webview2;

use std::sync::{Arc, Mutex};

use piwright_core::window_state::{sanitize, user_data_dir, WorkArea, WindowState, STATE_FILE};
use piwright_core::{load, save, ShellHost};
use serde_json::Value;
use tauri::menu::{IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{Manager, RunEvent, WindowEvent};
use tauri_plugin_dialog::{DialogExt, FilePath};
use tauri_plugin_opener::OpenerExt;

struct DesktopShell {
    app: tauri::AppHandle,
}

impl ShellHost for DesktopShell {
    fn choose_directory(&self) -> Result<Option<String>, String> {
        picked_path(self.app.dialog().file().blocking_pick_folder())
    }

    fn choose_open_file(&self) -> Result<Option<String>, String> {
        picked_path(
            self.app
                .dialog()
                .file()
                .add_filter("Audio", &["wav", "aif", "aiff", "au"])
                .blocking_pick_file(),
        )
    }

    fn save_file(&self, default_name: &str) -> Result<Option<String>, String> {
        picked_path(self.app.dialog().file().set_file_name(default_name).blocking_save_file())
    }

    fn open_external(&self, url: &str) -> Result<(), String> {
        self.app
            .opener()
            .open_url(url, None::<&str>)
            .map_err(|error| error.to_string())
    }

    fn reveal(&self, path: &str) -> Result<(), String> {
        self.app
            .opener()
            .reveal_item_in_dir(path)
            .map_err(|error| error.to_string())
    }
}

fn picked_path(picked: Option<FilePath>) -> Result<Option<String>, String> {
    match picked {
        Some(path) => Ok(Some(
            path.into_path()
                .map_err(|error| error.to_string())?
                .to_string_lossy()
                .into_owned(),
        )),
        None => Ok(None),
    }
}

fn normal_frame(window: &tauri::WebviewWindow) -> bool {
    !window.is_maximized().unwrap_or(false) && !window.is_minimized().unwrap_or(false)
}

fn persist(geometry: &Mutex<WindowState>) {
    let state = geometry.lock().expect("geometry lock").clone();
    let _ = save(&state, &user_data_dir().join(STATE_FILE));
}

fn build_menu(app: &tauri::App) -> tauri::Result<Menu<tauri::Wry>> {
    let on_windows = cfg!(target_os = "windows");
    let settings = MenuItem::with_id(
        app,
        "settings",
        "Settings",
        true,
        if on_windows {
            None::<&str>
        } else {
            Some("CmdOrCtrl+,")
        },
    )?;
    let stats = MenuItem::with_id(
        app,
        "stats",
        "Statistics",
        true,
        if on_windows {
            None::<&str>
        } else {
            Some("CmdOrCtrl+Shift+S")
        },
    )?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = PredefinedMenuItem::quit(app, None)?;
    let mut file_items: Vec<&dyn IsMenuItem<tauri::Wry>> = vec![&settings, &stats, &separator];
    if !cfg!(target_os = "macos") {
        file_items.push(&quit);
    }
    let file = Submenu::with_items(app, "File", true, &file_items)?;
    let undo = PredefinedMenuItem::undo(app, None)?;
    let redo = PredefinedMenuItem::redo(app, None)?;
    let edit_separator = PredefinedMenuItem::separator(app)?;
    let cut = PredefinedMenuItem::cut(app, None)?;
    let copy = PredefinedMenuItem::copy(app, None)?;
    let paste = PredefinedMenuItem::paste(app, None)?;
    let select_all = PredefinedMenuItem::select_all(app, None)?;
    let edit_items: Vec<&dyn IsMenuItem<tauri::Wry>> =
        vec![&undo, &redo, &edit_separator, &cut, &copy, &paste, &select_all];
    let edit = Submenu::with_items(app, "Edit", true, &edit_items)?;
    Menu::with_items(app, &[&file, &edit])
}

fn main() {
    println!("{}", piwright_core::boot_marker());
    if std::env::args().any(|arg| arg == "--daemon") {
        piwright_core::daemon::run();
        return;
    }
    webview2::require_or_exit();
    let server = piwright_core::RpcServer::start().expect("rpc server failed");
    if piwright_core::settings::get()
        .get("backgroundSessions")
        .and_then(Value::as_bool)
        == Some(true)
    {
        piwright_core::daemon::ensure(&server);
    }
    let bootstrap = server.bootstrap_script();
    let geometry = Arc::new(Mutex::new(load(&user_data_dir().join(STATE_FILE))));
    let run_geometry = geometry.clone();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(server)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "settings" => app.state::<piwright_core::RpcServer>().emit("app:menu-settings", Value::Null),
            "stats" => app.state::<piwright_core::RpcServer>().emit("app:menu-stats", Value::Null),
            _ => {}
        })
        .setup(move |app| {
            app.state::<piwright_core::RpcServer>()
                .set_shell(Arc::new(DesktopShell {
                    app: app.handle().clone(),
                }));
            let url = if cfg!(debug_assertions) {
                tauri::WebviewUrl::External("http://127.0.0.1:1420".try_into().expect("dev url"))
            } else {
                tauri::WebviewUrl::App("index.html".into())
            };
            let work_area = app
                .handle()
                .primary_monitor()
                .ok()
                .flatten()
                .map(|monitor| {
                    let scale = monitor.scale_factor();
                    let rect = monitor.work_area();
                    WorkArea {
                        x: (rect.position.x as f64 / scale).round() as i32,
                        y: (rect.position.y as f64 / scale).round() as i32,
                        width: (rect.size.width as f64 / scale).round() as i32,
                        height: (rect.size.height as f64 / scale).round() as i32,
                    }
                })
                .unwrap_or(WorkArea {
                    x: 0,
                    y: 0,
                    width: 0,
                    height: 0,
                });
            let restored = sanitize(
                &geometry.lock().expect("geometry lock").clone(),
                &work_area,
            );
            // Tauri's WebView2 handler swallows HTML5 DnD on Windows; kanban/sessions/files use the
            // browser API and Tauri file-drop events are unused here.
            let mut builder = tauri::WebviewWindowBuilder::new(app, "main", url)
                .title("PiWright")
                .inner_size(restored.width as f64, restored.height as f64)
                .focused(false)
                .disable_drag_drop_handler()
                .initialization_script(&bootstrap);
            if let (Some(x), Some(y)) = (restored.x, restored.y) {
                builder = builder.position(x as f64, y as f64);
            }
            let window = builder.build().expect("main window failed");
            if restored.maximized {
                window.maximize().expect("maximize failed");
            }
            let menu = build_menu(app)?;
            if cfg!(target_os = "macos") {
                app.set_menu(menu)?;
            } else {
                window.set_menu(menu)?;
                window.hide_menu()?;
            }
            let tracked = geometry.clone();
            let tracked_window = window.clone();
            window.on_window_event(move |event| match event {
                WindowEvent::Moved(position) => {
                    if !normal_frame(&tracked_window) {
                        return;
                    }
                    let scale = tracked_window.scale_factor().unwrap_or(1.0);
                    let mut state = tracked.lock().expect("geometry lock");
                    state.x = Some((position.x as f64 / scale).round() as i32);
                    state.y = Some((position.y as f64 / scale).round() as i32);
                }
                WindowEvent::Resized(size) => {
                    if !normal_frame(&tracked_window) || size.width == 0 || size.height == 0 {
                        return;
                    }
                    let scale = tracked_window.scale_factor().unwrap_or(1.0);
                    let mut state = tracked.lock().expect("geometry lock");
                    state.width = (size.width as f64 / scale).round() as i32;
                    state.height = (size.height as f64 / scale).round() as i32;
                }
                WindowEvent::CloseRequested { .. } => {
                    let maximized = tracked_window.is_maximized().unwrap_or(false);
                    if !maximized && normal_frame(&tracked_window) {
                        let scale = tracked_window.scale_factor().unwrap_or(1.0);
                        let mut state = tracked.lock().expect("geometry lock");
                        if let Ok(position) = tracked_window.outer_position() {
                            state.x = Some((position.x as f64 / scale).round() as i32);
                            state.y = Some((position.y as f64 / scale).round() as i32);
                        }
                        if let Ok(size) = tracked_window.inner_size() {
                            if size.width > 0 && size.height > 0 {
                                state.width = (size.width as f64 / scale).round() as i32;
                                state.height = (size.height as f64 / scale).round() as i32;
                            }
                        }
                        state.maximized = false;
                    } else {
                        tracked.lock().expect("geometry lock").maximized = maximized;
                    }
                    persist(&tracked);
                }
                _ => {}
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("tauri app failed");
    app.run(move |_handle, event| {
        if matches!(event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
            persist(&run_geometry);
        }
    });
}