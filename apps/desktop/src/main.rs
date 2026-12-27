#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod headless;
mod webview2;

use std::collections::HashSet;
use std::path::{Path, PathBuf};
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

    fn exit_app(&self) {
        self.app.exit(0);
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

fn publish_remote_ui(app: &tauri::App) {
    let resolver = app.asset_resolver();
    let keys: Vec<String> = resolver.iter().map(|(key, _)| key.into_owned()).collect();
    let mut files: Vec<(String, Vec<u8>)> = Vec::new();
    for key in keys {
        let Some(asset) = resolver.get(key.clone()) else {
            continue;
        };
        files.push((key, asset.bytes));
    }
    if files.is_empty() {
        publish_debug_ui(app);
        return;
    }
    let root = user_data_dir().join("remote-ui");
    let view: Vec<(&str, &[u8])> = files.iter().map(|(key, bytes)| (key.as_str(), bytes.as_slice())).collect();
    match install_remote_ui(&root, &view) {
        Ok(()) => app.state::<piwright_core::RpcServer>().set_static_root(root),
        Err(error) => eprintln!("remote ui extract failed: {error}"),
    }
}

#[cfg(debug_assertions)]
fn publish_debug_ui(app: &tauri::App) {
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../ui/dist");
    if dev.join("index.html").is_file() {
        app.state::<piwright_core::RpcServer>().set_static_root(dev);
    }
}

#[cfg(not(debug_assertions))]
fn publish_debug_ui(_app: &tauri::App) {}

fn install_remote_ui(root: &Path, files: &[(&str, &[u8])]) -> std::io::Result<()> {
    let mut planned: Vec<(PathBuf, &[u8])> = Vec::new();
    let mut keep = HashSet::new();
    let mut has_index = false;
    for (key, bytes) in files {
        let Some(rel) = safe_asset_rel(key) else {
            continue;
        };
        if rel == Path::new("index.html") {
            has_index = true;
        }
        keep.insert(rel.clone());
        planned.push((rel, bytes));
    }
    if !has_index {
        return Err(std::io::Error::new(std::io::ErrorKind::NotFound, "remote ui missing index.html"));
    }
    std::fs::create_dir_all(root)?;
    for (rel, bytes) in &planned {
        let dest = root.join(rel);
        if !dest.starts_with(root) {
            return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "remote ui path escapes root"));
        }
        write_if_changed(root, &dest, bytes)?;
    }
    if !root.join("index.html").is_file() {
        return Err(std::io::Error::new(std::io::ErrorKind::NotFound, "remote ui missing index.html"));
    }
    remove_stale(root, &keep)
}

fn safe_asset_rel(key: &str) -> Option<PathBuf> {
    let rel = key.strip_prefix('/').unwrap_or(key);
    if rel.is_empty() || rel.contains('\\') || rel.contains(':') {
        return None;
    }
    let path = Path::new(rel);
    if path.is_absolute() {
        return None;
    }
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::Normal(part) => out.push(part),
            _ => return None,
        }
    }
    if out.as_os_str().is_empty() { None } else { Some(out) }
}

fn write_if_changed(root: &Path, dest: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)?;
        let root_canon = root.canonicalize()?;
        let parent_canon = parent.canonicalize()?;
        if !parent_canon.starts_with(&root_canon) {
            return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "remote ui path escapes root"));
        }
    }
    match std::fs::symlink_metadata(dest) {
        Ok(meta) if meta.file_type().is_symlink() => std::fs::remove_file(dest)?,
        Ok(meta) if meta.is_file() && std::fs::read(dest).ok().as_deref() == Some(bytes) => return Ok(()),
        _ => {}
    }
    std::fs::write(dest, bytes)
}

fn remove_stale(root: &Path, keep: &HashSet<PathBuf>) -> std::io::Result<()> {
    let root_canon = match root.canonicalize() {
        Ok(path) => path,
        Err(_) => return Ok(()),
    };
    let mut dirs = Vec::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(dir) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(file_type) = entry.file_type() else { continue };
            if file_type.is_symlink() {
                let _ = std::fs::remove_file(&path);
                continue;
            }
            if file_type.is_dir() {
                match path.canonicalize() {
                    Ok(canon) if canon.starts_with(&root_canon) => {
                        pending.push(path.clone());
                        dirs.push(path);
                    }
                    _ => {}
                }
                continue;
            }
            if !file_type.is_file() {
                continue;
            }
            match path.canonicalize() {
                Ok(canon) if canon.starts_with(&root_canon) => {}
                _ => continue,
            }
            let Ok(rel) = path.strip_prefix(root) else { continue };
            if !keep.contains(rel) {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
    dirs.sort_by_key(|dir| std::cmp::Reverse(dir.components().count()));
    for dir in dirs {
        let _ = std::fs::remove_dir(&dir);
    }
    Ok(())
}

fn main() {
    println!("{}", piwright_core::boot_marker());
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|arg| arg == "--headless") {
        headless::run(&args);
    }
    webview2::require_or_exit();
    let server = piwright_core::RpcServer::start().expect("rpc server failed");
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
            publish_remote_ui(app);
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

#[cfg(test)]
mod tests {
    use super::install_remote_ui;
    use std::path::PathBuf;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pwr-remote-ui-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch");
        dir
    }

    #[test]
    fn install_writes_ui_and_drops_stale_files() {
        let root = scratch("write");
        std::fs::create_dir_all(root.join("assets")).expect("assets");
        std::fs::write(root.join("assets").join("old.js"), b"old").expect("old");
        std::fs::write(root.join("index.html"), b"v1").expect("index");
        install_remote_ui(&root, &[("/index.html", b"v1"), ("/assets/app.js", b"app")]).expect("install");
        assert_eq!(std::fs::read(root.join("index.html")).unwrap(), b"v1");
        assert_eq!(std::fs::read(root.join("assets").join("app.js")).unwrap(), b"app");
        assert!(!root.join("assets").join("old.js").exists());
        install_remote_ui(&root, &[("/index.html", b"v1"), ("/assets/app.js", b"app")]).expect("rewrite");
        assert_eq!(std::fs::read(root.join("index.html")).unwrap(), b"v1");
        assert_eq!(std::fs::read(root.join("assets").join("app.js")).unwrap(), b"app");
    }

    #[test]
    fn install_rejects_escape_keys() {
        let base = scratch("escape");
        let root = base.join("sandbox").join("root");
        std::fs::create_dir_all(&root).expect("root");
        install_remote_ui(
            &root,
            &[
                ("/index.html", b"home"),
                ("/../../secret.txt", b"nope"),
                (r"..\x", b"nope"),
                ("/assets/app.js", b"js"),
            ],
        )
        .expect("install");
        assert_eq!(std::fs::read(root.join("index.html")).unwrap(), b"home");
        assert_eq!(std::fs::read(root.join("assets").join("app.js")).unwrap(), b"js");
        assert!(!root.join("x").exists());
        assert!(!root.join("secret.txt").exists());
        assert!(!base.join("secret.txt").exists());
        assert!(!base.join("sandbox").join("secret.txt").exists());
        assert!(!base.join("sandbox").join("x").exists());
        assert!(!base.join("x").exists());
    }

    #[test]
    fn install_without_index_does_not_touch_dir() {
        let root = scratch("no-index");
        std::fs::create_dir_all(root.join("assets")).expect("assets");
        std::fs::write(root.join("index.html"), b"old").expect("index");
        std::fs::write(root.join("assets").join("old.js"), b"oldjs").expect("old");
        let error = install_remote_ui(&root, &[("/assets/new.js", b"new"), ("/../../secret.txt", b"nope")]).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::NotFound);
        assert_eq!(std::fs::read(root.join("index.html")).unwrap(), b"old");
        assert_eq!(std::fs::read(root.join("assets").join("old.js")).unwrap(), b"oldjs");
        assert!(!root.join("assets").join("new.js").exists());
    }
}