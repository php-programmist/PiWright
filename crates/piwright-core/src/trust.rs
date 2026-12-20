//! pi project trust store (`trust.json`): nearest-decision lookup and grant write.
//! Mirrors pi 1.10.0 `trust-manager.js`: keys are canonical paths, values true | false | null.

use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use crate::git::exec::{wsl_cwd_for, wsl_distro, Project, NO_WSL_DISTRO};
use crate::mcp::{wsl_distro as mcp_wsl_distro, AGENT_RESOLVE_ERROR};
use crate::win_spawn::hide_console;

const TRUST_FILE: &str = "trust.json";
const LOCK_MAX_ATTEMPTS: usize = 10;
const LOCK_RETRY_MS: u64 = 20;
const LOCK_STALE: std::time::Duration = std::time::Duration::from_secs(10);
const BAD_KIND: &str = "Trust is supported for Win/Local and WSL projects";
const MISSING_DIR: &str = "Missing project directory";
const NO_WSL_HOME: &str = "Cannot resolve WSL home directory";
const NO_WSL_CWD: &str = "Cannot resolve project directory in WSL";

/// Path comparison rules: Windows paths are case- and slash-insensitive, posix paths are exact.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Flavor {
    Windows,
    Posix,
}

pub fn host_flavor() -> Flavor {
    if cfg!(windows) {
        Flavor::Windows
    } else {
        Flavor::Posix
    }
}

/// Where the trust store lives and which key names the project inside it.
pub struct Target {
    pub file: PathBuf,
    pub key: String,
    pub flavor: Flavor,
}

pub fn status(kind: &str, dir: &str) -> Result<bool, String> {
    let target = resolve(kind, dir)?;
    trusted_at(&target.file, &target.key, target.flavor)
}

pub fn grant(kind: &str, dir: &str) -> Result<(), String> {
    let target = resolve(kind, dir)?;
    grant_file(&target.file, &target.key, target.flavor)
}

fn resolve(kind: &str, dir: &str) -> Result<Target, String> {
    let dir = dir.trim();
    if dir.is_empty() {
        return Err(MISSING_DIR.to_string());
    }
    match kind {
        "native" => {
            let agent = crate::mcp::agent_dir().ok_or(AGENT_RESOLVE_ERROR.to_string())?;
            Ok(Target {
                file: agent.join(TRUST_FILE),
                key: canonical_native(dir),
                flavor: host_flavor(),
            })
        }
        "wsl" => wsl_target(dir),
        _ => Err(BAD_KIND.to_string()),
    }
}

fn wsl_target(dir: &str) -> Result<Target, String> {
    let project = Project {
        kind: "wsl".to_string(),
        dir: dir.to_string(),
        server_id: None,
    };
    let distro = mcp_wsl_distro(&project).or_else(wsl_distro).ok_or(NO_WSL_DISTRO.to_string())?;
    let home = wsl_home(&distro).ok_or(NO_WSL_HOME.to_string())?;
    let posix = wsl_cwd_for(&distro, dir).ok_or(NO_WSL_CWD.to_string())?;
    let key = wsl_realpath(&distro, &posix).unwrap_or(posix);
    Ok(Target {
        file: PathBuf::from(format!(
            "\\\\wsl.localhost\\{}\\{}\\.pi\\agent\\{}",
            distro,
            home.replace('/', "\\"),
            TRUST_FILE
        )),
        key,
        flavor: Flavor::Posix,
    })
}

/// Absolute path with symlinks resolved, like node `realpathSync`; the raw absolute path on failure.
pub fn canonical_native(dir: &str) -> String {
    match std::fs::canonicalize(Path::new(dir)) {
        Ok(resolved) => strip_verbatim(&resolved.to_string_lossy()),
        Err(_) => absolute_fallback(dir),
    }
}

fn strip_verbatim(text: &str) -> String {
    if let Some(rest) = text.strip_prefix("\\\\?\\UNC\\") {
        return format!("\\\\{}", rest);
    }
    if let Some(rest) = text.strip_prefix("\\\\?\\") {
        return rest.to_string();
    }
    text.to_string()
}

fn absolute_fallback(dir: &str) -> String {
    std::path::absolute(Path::new(dir))
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_else(|_| dir.to_string())
}

fn comparison_key(path: &str, flavor: Flavor) -> String {
    match flavor {
        Flavor::Windows => path.replace('\\', "/").to_lowercase(),
        Flavor::Posix => path.to_string(),
    }
}

pub fn paths_equal(left: &str, right: &str, flavor: Flavor) -> bool {
    comparison_key(left, flavor) == comparison_key(right, flavor)
}

/// node `path.dirname`. None at the root (`C:\`, `\\server\share`, `/`), so the walk stops.
pub fn parent_dir(path: &str, flavor: Flavor) -> Option<String> {
    match flavor {
        Flavor::Windows => win_parent(path),
        Flavor::Posix => posix_parent(path),
    }
}

fn posix_parent(path: &str) -> Option<String> {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    match trimmed.rfind('/') {
        None => None,
        Some(0) => Some("/".to_string()),
        Some(index) => Some(trimmed[..index].to_string()),
    }
}

fn win_parent(path: &str) -> Option<String> {
    let chars: Vec<char> = path.chars().collect();
    if chars.is_empty() {
        return None;
    }
    let root_end = win_root_end(&chars);
    let mut end = chars.len();
    while end > root_end && is_win_sep(chars[end - 1]) {
        end -= 1;
    }
    if end == root_end {
        return None;
    }
    let mut split = end;
    while split > root_end && !is_win_sep(chars[split - 1]) {
        split -= 1;
    }
    if split == root_end {
        return Some(chars[..root_end].iter().collect());
    }
    Some(chars[..split - 1].iter().collect())
}

fn win_root_end(chars: &[char]) -> usize {
    if chars.len() >= 2 && is_win_sep(chars[0]) && is_win_sep(chars[1]) {
        let mut index = 2;
        while index < chars.len() && !is_win_sep(chars[index]) {
            index += 1;
        }
        if index >= chars.len() {
            return chars.len();
        }
        index += 1;
        while index < chars.len() && !is_win_sep(chars[index]) {
            index += 1;
        }
        return index;
    }
    if chars.len() >= 2 && chars[0].is_ascii_alphabetic() && chars[1] == ':' {
        if chars.len() >= 3 && is_win_sep(chars[2]) {
            return 3;
        }
        return 2;
    }
    0
}

fn is_win_sep(ch: char) -> bool {
    ch == '\\' || ch == '/'
}

/// First true/false entry on the walk from `key` up to the root; null entries do not count.
pub fn nearest_decision(data: &Map<String, Value>, key: &str, flavor: Flavor) -> Option<bool> {
    let mut current = key.to_string();
    loop {
        for (existing, value) in data {
            if paths_equal(existing, &current, flavor) {
                if let Some(decision) = value.as_bool() {
                    return Some(decision);
                }
            }
        }
        match parent_dir(&current, flavor) {
            Some(parent) if !paths_equal(&parent, &current, flavor) => current = parent,
            _ => return None,
        }
    }
}

pub fn read_store(file: &Path) -> Result<Map<String, Value>, String> {
    let text = match std::fs::read_to_string(file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(error) => return Err(format!("Failed to read trust store {}: {}", file.display(), error)),
    };
    let text = text.trim_start_matches('\u{feff}');
    let parsed: Value =
        serde_json::from_str(text).map_err(|error| format!("Invalid trust store {}: {}", file.display(), error))?;
    let object = parsed
        .as_object()
        .ok_or_else(|| format!("Invalid trust store {}: expected an object", file.display()))?;
    for (key, value) in object {
        if !value.is_boolean() && !value.is_null() {
            return Err(format!(
                "Invalid trust store {}: value for {} must be true, false, or null",
                file.display(),
                key
            ));
        }
    }
    Ok(object.clone())
}

/// Writes true for `key`, dropping any existing keys that name the same path. Sorted keys, 2-space
/// indent, trailing newline; unrelated keys (including null) are kept.
pub fn grant_file(file: &Path, key: &str, flavor: Flavor) -> Result<(), String> {
    with_lock(file, || {
        let mut data = read_store(file)?;
        if nearest_decision(&data, key, flavor) == Some(true) {
            return Ok(());
        }
        data.retain(|existing, _| !paths_equal(existing, key, flavor));
        data.insert(key.to_string(), Value::Bool(true));
        let mut names: Vec<String> = data.keys().cloned().collect();
        names.sort();
        let mut sorted = Map::new();
        for name in names {
            if let Some(value) = data.remove(&name) {
                sorted.insert(name, value);
            }
        }
        crate::settings::write_json_atomic(file, &Value::Object(sorted), false).map_err(|error| error.to_string())
    })
}

pub fn trusted_at(file: &Path, key: &str, flavor: Flavor) -> Result<bool, String> {
    with_lock(file, || Ok(nearest_decision(&read_store(file)?, key, flavor) == Some(true)))
}

fn with_lock<T>(file: &Path, action: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let lock = lock_path(file);
    acquire(&lock)?;
    let result = action();
    let _ = std::fs::remove_file(&lock);
    result
}

fn lock_path(file: &Path) -> PathBuf {
    let mut path = file.as_os_str().to_os_string();
    path.push(".lock");
    PathBuf::from(path)
}

fn acquire(lock: &Path) -> Result<(), String> {
    if let Some(parent) = lock.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
    }
    for attempt in 1..=LOCK_MAX_ATTEMPTS {
        match std::fs::OpenOptions::new().write(true).create_new(true).open(lock) {
            Ok(_) => return Ok(()),
            Err(error) => {
                if error.kind() == std::io::ErrorKind::NotFound {
                    std::fs::create_dir_all(lock.parent().unwrap_or(Path::new("."))).map_err(|err| err.to_string())?;
                }
                if stale(lock) {
                    let _ = std::fs::remove_file(lock);
                }
                if attempt == LOCK_MAX_ATTEMPTS {
                    return Err(format!("Failed to acquire trust store lock: {}", error));
                }
                std::thread::sleep(std::time::Duration::from_millis(LOCK_RETRY_MS));
            }
        }
    }
    Err("Failed to acquire trust store lock".to_string())
}

fn stale(lock: &Path) -> bool {
    std::fs::metadata(lock)
        .ok()
        .and_then(|meta| meta.modified().ok())
        .map(|modified| modified.elapsed().unwrap_or_default() > LOCK_STALE)
        .unwrap_or(false)
}

fn wsl_home(distro: &str) -> Option<String> {
    let mut command = std::process::Command::new("wsl.exe");
    hide_console(&mut command);
    command.args(["-d", distro, "--exec", "bash", "-lc", "printf %s \"$HOME\""]);
    let output = command.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let home = String::from_utf8_lossy(&output.stdout).trim().to_string();
    home.starts_with('/').then_some(home)
}

fn wsl_realpath(distro: &str, posix: &str) -> Option<String> {
    let mut command = std::process::Command::new("wsl.exe");
    hide_console(&mut command);
    command.args(["-d", distro, "--exec", "realpath", "--", posix]);
    let output = command.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
    path.starts_with('/').then_some(path)
}

#[cfg(test)]
mod tests {
    use super::{grant_file, nearest_decision, parent_dir, read_store, trusted_at, Flavor};
    use serde_json::{Map, Value};

    fn temp_file(tag: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!("pwr-trust-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("temp dir");
        path.join("trust.json")
    }

    #[test]
    fn dirname_keeps_drive_root_and_stops() {
        assert_eq!(parent_dir(r"C:\foo\bar", Flavor::Windows).as_deref(), Some(r"C:\foo"));
        assert_eq!(parent_dir(r"C:\foo", Flavor::Windows).as_deref(), Some(r"C:\"));
        assert_eq!(parent_dir(r"C:\", Flavor::Windows), None);
        assert_eq!(parent_dir(r"\\server\share\a", Flavor::Windows).as_deref(), Some(r"\\server\share"));
        assert_eq!(parent_dir(r"\\server\share", Flavor::Windows), None);
        assert_eq!(parent_dir("/a/b", Flavor::Posix).as_deref(), Some("/a"));
        assert_eq!(parent_dir("/a", Flavor::Posix).as_deref(), Some("/"));
        assert_eq!(parent_dir("/", Flavor::Posix), None);
    }

    #[test]
    fn nearest_skips_null_and_prefers_closer_entry() {
        let mut data = Map::new();
        data.insert(r"C:\Work".to_string(), Value::Bool(false));
        data.insert(r"C:\Work\app".to_string(), Value::Null);
        assert_eq!(nearest_decision(&data, r"C:\Work\app", Flavor::Windows), Some(false));
        data.insert(r"C:\Work\app".to_string(), Value::Bool(true));
        assert_eq!(nearest_decision(&data, r"C:\Work\app\src", Flavor::Windows), Some(true));
        assert_eq!(nearest_decision(&Map::new(), r"C:\", Flavor::Windows), None);
    }

    #[test]
    fn missing_store_is_not_trusted() {
        let file = temp_file("missing");
        assert!(!trusted_at(&file, r"C:\Work", Flavor::Windows).unwrap());
        assert!(!file.exists());
    }

    #[test]
    fn ancestor_true_does_not_rewrite() {
        let file = temp_file("ancestor");
        let raw = "{\n  \"C:\\\\\": true\n}\n";
        std::fs::write(&file, raw).unwrap();
        grant_file(&file, r"C:\Work", Flavor::Windows).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), raw);
        assert!(trusted_at(&file, r"C:\Work\app", Flavor::Windows).unwrap());
    }

    #[test]
    fn grant_sorts_keys_and_drops_case_duplicates() {
        let file = temp_file("grant");
        std::fs::write(&file, "{\n  \"c:\\\\work\": false,\n  \"D:\\\\Other\": null\n}\n").unwrap();
        grant_file(&file, r"C:\Work", Flavor::Windows).unwrap();
        let text = std::fs::read_to_string(&file).unwrap();
        let value: Value = serde_json::from_str(&text).unwrap();
        let object = value.as_object().unwrap();
        assert_eq!(object.get(r"C:\Work"), Some(&Value::Bool(true)));
        assert!(object.get(r"c:\work").is_none());
        assert!(object.get(r"D:\Other").unwrap().is_null());
        let keys: Vec<&String> = object.keys().collect();
        assert_eq!(keys, vec![r"C:\Work", r"D:\Other"]);
        assert!(text.ends_with('\n'));
        assert!(!file.with_extension("json.lock").exists());
        let _ = std::fs::remove_dir_all(file.parent().unwrap());
    }

    #[test]
    fn invalid_json_is_not_rewritten() {
        let file = temp_file("bad");
        std::fs::write(&file, "{").unwrap();
        let error = grant_file(&file, r"C:\Work", Flavor::Windows).unwrap_err();
        assert!(error.contains("Invalid"), "{error}");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{");
        assert!(read_store(&file).is_err());
    }
}