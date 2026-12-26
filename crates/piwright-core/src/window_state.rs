use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const DEFAULT_WIDTH: i32 = 1200;
pub const DEFAULT_HEIGHT: i32 = 800;
pub const MIN_SIZE: i32 = 200;
pub const STATE_FILE: &str = "window-state.json";
pub const USER_DATA_DIR_NAME: &str = "PiWright";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WindowState {
    #[serde(default)]
    pub x: Option<i32>,
    #[serde(default)]
    pub y: Option<i32>,
    #[serde(default = "default_width")]
    pub width: i32,
    #[serde(default = "default_height")]
    pub height: i32,
    #[serde(default)]
    pub maximized: bool,
}

fn default_width() -> i32 {
    DEFAULT_WIDTH
}

fn default_height() -> i32 {
    DEFAULT_HEIGHT
}

impl Default for WindowState {
    fn default() -> Self {
        Self {
            x: None,
            y: None,
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            maximized: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WorkArea {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

pub fn user_data_dir_from(explicit: Option<&OsStr>, base: Option<&Path>) -> PathBuf {
    if let Some(dir) = explicit {
        if !dir.is_empty() {
            return PathBuf::from(dir);
        }
    }
    match base {
        Some(base) => base.join(USER_DATA_DIR_NAME),
        None => PathBuf::from(USER_DATA_DIR_NAME),
    }
}

#[cfg(any(all(not(windows), not(target_os = "macos")), test))]
fn xdg_config_base(xdg_config_home: Option<&OsStr>, home: Option<&OsStr>) -> Option<PathBuf> {
    if let Some(dir) = xdg_config_home {
        if !dir.is_empty() {
            return Some(PathBuf::from(dir));
        }
    }
    match home {
        Some(dir) if !dir.is_empty() => Some(PathBuf::from(dir).join(".config")),
        _ => None,
    }
}

#[cfg(any(target_os = "macos", test))]
fn macos_data_base(home: Option<&OsStr>) -> Option<PathBuf> {
    match home {
        Some(dir) if !dir.is_empty() => Some(
            PathBuf::from(dir).join("Library").join("Application Support"),
        ),
        _ => None,
    }
}

fn data_base() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("APPDATA").map(PathBuf::from)
    }
    #[cfg(target_os = "macos")]
    {
        macos_data_base(std::env::var_os("HOME").as_deref())
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        xdg_config_base(
            std::env::var_os("XDG_CONFIG_HOME").as_deref(),
            std::env::var_os("HOME").as_deref(),
        )
    }
}

pub fn user_data_dir() -> PathBuf {
    user_data_dir_from(
        std::env::var_os("PIWRIGHT_RUST_USER_DATA").as_deref(),
        data_base().as_deref(),
    )
}

pub fn sanitize(state: &WindowState, work_area: &WorkArea) -> WindowState {
    let width = if work_area.width > 0 {
        clamp(state.width, work_area.width)
    } else {
        DEFAULT_WIDTH
    };
    let height = if work_area.height > 0 {
        clamp(state.height, work_area.height)
    } else {
        DEFAULT_HEIGHT
    };
    let mut sanitized = WindowState {
        x: state.x,
        y: state.y,
        width,
        height,
        maximized: state.maximized,
    };
    if work_area.width > 0 && work_area.height > 0 {
        if let (Some(x), Some(y)) = (sanitized.x, sanitized.y) {
            if !intersects(x, y, width, height, work_area) {
                sanitized.x = Some(work_area.x + (work_area.width - width).max(0) / 2);
                sanitized.y = Some(work_area.y + (work_area.height - height).max(0) / 2);
            }
        }
    }
    sanitized
}

fn clamp(value: i32, work_area: i32) -> i32 {
    value.clamp(MIN_SIZE, work_area.max(MIN_SIZE))
}

fn intersects(x: i32, y: i32, width: i32, height: i32, area: &WorkArea) -> bool {
    let (x, y, w, h) = (x as i64, y as i64, width as i64, height as i64);
    let (ax, ay, aw, ah) = (area.x as i64, area.y as i64, area.width as i64, area.height as i64);
    x < ax + aw && x + w > ax && y < ay + ah && y + h > ay
}

pub fn load(path: &Path) -> WindowState {
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<WindowState>(&text).ok())
        .unwrap_or_default()
}

pub fn save(state: &WindowState, path: &Path) -> std::io::Result<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    let file_name = path.file_name().and_then(OsStr::to_str).unwrap_or(STATE_FILE);
    let tmp = parent.join(format!("{file_name}.tmp"));
    fs::write(&tmp, serde_json::to_string(state).expect("state serializes"))?;
    if path.exists() {
        fs::remove_file(path)?;
    }
    fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn area() -> WorkArea {
        WorkArea { x: 0, y: 0, width: 1920, height: 1040 }
    }

    #[test]
    fn sanitize_clamps_size() {
        let state = WindowState { x: None, y: None, width: 5000, height: 10, maximized: false };
        let out = sanitize(&state, &area());
        assert_eq!(out.width, 1920);
        assert_eq!(out.height, MIN_SIZE);
    }

    #[test]
    fn sanitize_centers_rect_outside_work_area() {
        let state = WindowState { x: Some(5000), y: Some(5000), width: 1200, height: 800, maximized: false };
        let out = sanitize(&state, &area());
        assert_eq!(out.x, Some((1920 - 1200) / 2));
        assert_eq!(out.y, Some((1040 - 800) / 2));
    }

    #[test]
    fn sanitize_keeps_visible_position_and_maximized_flag() {
        let state = WindowState { x: Some(100), y: Some(50), width: 1200, height: 800, maximized: true };
        let out = sanitize(&state, &area());
        assert_eq!(out.x, Some(100));
        assert_eq!(out.y, Some(50));
        assert!(out.maximized);
    }

    #[test]
    fn sanitize_zero_work_area_keeps_defaults_without_inventing_position() {
        let zero = WorkArea { x: 0, y: 0, width: 0, height: 0 };
        let state = WindowState { x: None, y: None, width: 900, height: 700, maximized: true };
        let out = sanitize(&state, &zero);
        assert_eq!(out.width, DEFAULT_WIDTH);
        assert_eq!(out.height, DEFAULT_HEIGHT);
        assert_eq!(out.x, None);
        assert_eq!(out.y, None);
        assert!(out.maximized);
    }

    #[test]
    fn save_and_load_roundtrip() {
        let dir = std::env::temp_dir().join(format!("pwr-window-state-{}", std::process::id()));
        let path = dir.join(STATE_FILE);
        let state = WindowState { x: Some(-1920), y: Some(60), width: 1024, height: 768, maximized: true };
        save(&state, &path).expect("save");
        assert_eq!(load(&path), state);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn save_replaces_existing_file_atomically() {
        let dir = std::env::temp_dir().join(format!("pwr-window-state-replace-{}", std::process::id()));
        let path = dir.join(STATE_FILE);
        let first = WindowState { x: Some(10), y: Some(10), width: 800, height: 600, maximized: false };
        save(&first, &path).expect("first save");
        let second = WindowState { x: Some(20), y: Some(20), width: 900, height: 700, maximized: true };
        save(&second, &path).expect("second save");
        assert_eq!(load(&path), second);
        assert!(!path.with_file_name(format!("{STATE_FILE}.tmp")).exists());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn corrupt_file_falls_back_to_defaults() {
        let dir = std::env::temp_dir().join(format!("pwr-window-state-corrupt-{}", std::process::id()));
        fs::create_dir_all(&dir).expect("dir");
        let path = dir.join(STATE_FILE);
        fs::write(&path, b"{not json").expect("write");
        assert_eq!(load(&path), WindowState::default());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn user_data_dir_prefers_explicit_and_uses_piwright_name() {
        let explicit = Some(OsStr::new("D:\\custom-dir"));
        let appdata = Path::new("C:\\Users\\user\\AppData\\Roaming");
        assert_eq!(user_data_dir_from(explicit, Some(appdata)), PathBuf::from("D:\\custom-dir"));
        let fallback = user_data_dir_from(None, Some(appdata));
        assert_eq!(fallback, appdata.join(USER_DATA_DIR_NAME));
        assert_eq!(fallback.file_name().and_then(OsStr::to_str), Some("PiWright"));
        assert_eq!(user_data_dir_from(Some(OsStr::new("")), Some(appdata)), appdata.join(USER_DATA_DIR_NAME));
    }

    #[test]
    fn xdg_config_base_prefers_xdg_config_then_home_config() {
        let xdg = Some(OsStr::new("/home/user/.xdg"));
        let home = Some(OsStr::new("/home/user"));
        assert_eq!(xdg_config_base(xdg, home), Some(PathBuf::from("/home/user/.xdg")));
        assert_eq!(
            xdg_config_base(None, home),
            Some(PathBuf::from("/home/user/.config"))
        );
        assert_eq!(
            xdg_config_base(Some(OsStr::new("")), home),
            Some(PathBuf::from("/home/user/.config"))
        );
        assert_eq!(xdg_config_base(None, None), None);
        assert_eq!(xdg_config_base(None, Some(OsStr::new(""))), None);
    }

    #[test]
    fn macos_data_base_prefers_home_application_support() {
        assert_eq!(
            macos_data_base(Some(OsStr::new("/Users/me"))),
            Some(PathBuf::from("/Users/me/Library/Application Support"))
        );
        assert_eq!(macos_data_base(None), None);
        assert_eq!(macos_data_base(Some(OsStr::new(""))), None);
    }
}