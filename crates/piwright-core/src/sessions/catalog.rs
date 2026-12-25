use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use notify::{RecursiveMode, Watcher};
use serde_json::{json, Value};

use crate::models;
use crate::window_state::user_data_dir;

const CACHE_FILE: &str = "models-cache.json";
const TTL_SECS: u64 = 24 * 60 * 60;

pub struct CatalogCache {
    path: PathBuf,
    entries: Arc<Mutex<HashMap<String, Entry>>>,
    _watcher: Mutex<Option<notify::RecommendedWatcher>>,
}

#[derive(Clone)]
struct Entry {
    updated_at: u64,
    source_mtime: Option<u64>,
    models: Vec<Value>,
    thinking_levels: Vec<String>,
}

pub fn key_for(project: &Value) -> String {
    let kind = project.get("kind").and_then(Value::as_str).unwrap_or("native");
    if kind == "ssh" {
        format!("ssh:{}", project.get("serverId").and_then(Value::as_str).unwrap_or(""))
    } else {
        kind.to_string()
    }
}

impl CatalogCache {
    pub fn load() -> Self {
        let path = user_data_dir().join(CACHE_FILE);
        let entries = Arc::new(Mutex::new(read_entries(&path)));
        let watcher = start_watcher(Arc::clone(&entries), path.clone());
        Self { path, entries, _watcher: Mutex::new(watcher) }
    }

    pub fn get(&self, key: &str) -> Option<(Vec<Value>, Vec<String>)> {
        let now = now_secs();
        let mut entries = self.entries.lock().expect("catalog cache");
        let fresh = entries
            .get(key)
            .is_some_and(|entry| now.saturating_sub(entry.updated_at) <= TTL_SECS);
        if !fresh {
            if entries.remove(key).is_some() {
                write_entries(&self.path, &entries);
            }
            return None;
        }
        let entry = entries.get(key).expect("checked above");
        Some((entry.models.clone(), entry.thinking_levels.clone()))
    }

    pub fn set(&self, key: &str, models: Vec<Value>, thinking_levels: Vec<String>) {
        let source_mtime = if key == "native" { models_file_mtime() } else { None };
        let mut entries = self.entries.lock().expect("catalog cache");
        entries.insert(
            key.to_string(),
            Entry { updated_at: now_secs(), source_mtime, models, thinking_levels },
        );
        write_entries(&self.path, &entries);
    }
}

fn start_watcher(
    entries: Arc<Mutex<HashMap<String, Entry>>>,
    path: PathBuf,
) -> Option<notify::RecommendedWatcher> {
    let dir = models::models_file()?.parent()?.to_path_buf();
    if !dir.exists() {
        return None;
    }
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        let Ok(event) = event else { return };
        if matches!(event.kind, notify::EventKind::Access(_)) {
            return;
        }
        let hit = event.paths.iter().any(|changed| {
            changed
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("models.json"))
        });
        if !hit {
            return;
        }
        let current = models_file_mtime();
        let mut guard = entries.lock().expect("catalog cache");
        let stale = guard.get("native").is_some_and(|entry| entry.source_mtime != current);
        if stale {
            guard.remove("native");
            write_entries(&path, &guard);
        }
    })
    .ok()?;
    watcher.watch(&dir, RecursiveMode::NonRecursive).ok()?;
    Some(watcher)
}

fn models_file_mtime() -> Option<u64> {
    let file = models::models_file()?;
    let modified = std::fs::metadata(&file).ok()?.modified().ok()?;
    Some(modified.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64)
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|elapsed| elapsed.as_secs()).unwrap_or(0)
}

fn read_entries(path: &Path) -> HashMap<String, Entry> {
    let mut entries = HashMap::new();
    let Some(doc) = std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
    else {
        return entries;
    };
    let Some(map) = doc.get("entries").and_then(Value::as_object) else {
        return entries;
    };
    for (key, value) in map {
        if let Some(entry) = decode_entry(value) {
            entries.insert(key.clone(), entry);
        }
    }
    entries
}

fn decode_entry(value: &Value) -> Option<Entry> {
    let updated_at = value.get("updatedAt").and_then(Value::as_u64)?;
    let models = value.get("models").and_then(Value::as_array)?.clone();
    let thinking_levels = value
        .get("thinkingLevels")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    let source_mtime = value.get("sourceMtime").and_then(Value::as_u64);
    Some(Entry { updated_at, source_mtime, models, thinking_levels })
}

fn write_entries(path: &Path, entries: &HashMap<String, Entry>) {
    let mut map = serde_json::Map::new();
    for (key, entry) in entries {
        map.insert(
            key.clone(),
            json!({
                "updatedAt": entry.updated_at,
                "sourceMtime": entry.source_mtime,
                "models": entry.models,
                "thinkingLevels": entry.thinking_levels,
            }),
        );
    }
    let payload = format!(
        "{}\n",
        serde_json::to_string_pretty(&json!({ "version": 1, "entries": map }))
            .expect("catalog cache serializes")
    );
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = path.with_file_name(format!("{CACHE_FILE}.tmp"));
    if std::fs::write(&tmp, payload).is_err() {
        return;
    }
    if path.exists() && std::fs::remove_file(path).is_err() {
        return;
    }
    let _ = std::fs::rename(&tmp, path);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::ENV_MUTEX;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pwr-catalog-{tag}-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).expect("dir");
        dir
    }

    fn models_home_with_file(dir: &Path) -> PathBuf {
        let home = dir.join("models-home");
        let agent = home.join(".pi").join("agent");
        std::fs::create_dir_all(&agent).expect("agent dir");
        std::fs::write(agent.join("models.json"), "{}\n").expect("models file");
        home
    }

    #[test]
    fn cache_roundtrips_models_and_thinking_levels() {
        let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
        let dir = temp_dir("roundtrip");
        let user = dir.join("user");
        std::fs::create_dir_all(&user).expect("user");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
        let cache = CatalogCache::load();
        let models = vec![json!({ "provider": "p", "id": "m", "name": "M" })];
        cache.set("native", models.clone(), vec!["off".to_string()]);
        let (got_models, got_levels) = cache.get("native").expect("cached");
        assert_eq!(got_models, models);
        assert_eq!(got_levels, vec!["off".to_string()]);
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn cache_expires_after_ttl() {
        let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
        let dir = temp_dir("ttl");
        let user = dir.join("user");
        std::fs::create_dir_all(&user).expect("user");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
        std::fs::write(
            user.join(CACHE_FILE),
            json!({ "version": 1, "entries": { "native": {
                "updatedAt": 0,
                "sourceMtime": null,
                "models": [{ "provider": "p", "id": "m" }],
                "thinkingLevels": ["off"]
            } } })
            .to_string(),
        )
        .expect("cache file");
        let cache = CatalogCache::load();
        assert!(cache.get("native").is_none());
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn cache_loads_from_disk() {
        let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
        let dir = temp_dir("disk");
        let user = dir.join("user");
        std::fs::create_dir_all(&user).expect("user");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
        std::fs::write(
            user.join(CACHE_FILE),
            json!({ "version": 1, "entries": { "ssh:srv": {
                "updatedAt": now_secs(),
                "sourceMtime": null,
                "models": [{ "provider": "p", "id": "m" }],
                "thinkingLevels": ["off"]
            } } })
            .to_string(),
        )
        .expect("cache file");
        let cache = CatalogCache::load();
        let (models, levels) = cache.get("ssh:srv").expect("cached");
        assert_eq!(models.len(), 1);
        assert_eq!(levels, vec!["off".to_string()]);
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn key_for_separates_ssh_servers() {
        assert_eq!(key_for(&json!({ "kind": "native" })), "native");
        assert_eq!(key_for(&json!({ "kind": "wsl" })), "wsl");
        assert_eq!(key_for(&json!({ "kind": "ssh", "serverId": "a" })), "ssh:a");
        assert_eq!(key_for(&json!({ "kind": "ssh", "serverId": "b" })), "ssh:b");
    }

    #[test]
    fn watcher_invalidates_native_cache_when_models_file_changes() {
        let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
        let dir = temp_dir("watch");
        let user = dir.join("user");
        std::fs::create_dir_all(&user).expect("user");
        let models_home = models_home_with_file(&dir);
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
        std::env::set_var("PIWRIGHT_RUST_MODELS_HOME", &models_home);
        let cache = CatalogCache::load();
        std::thread::sleep(std::time::Duration::from_millis(100));
        cache.set("native", vec![json!({ "provider": "p", "id": "m" })], vec!["off".to_string()]);
        assert!(cache.get("native").is_some());
        std::thread::sleep(std::time::Duration::from_millis(100));
        let models_file = models_home.join(".pi").join("agent").join("models.json");
        std::fs::write(&models_file, "{\"providers\":{}}\n").expect("rewrite models");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let mut invalidated = false;
        while std::time::Instant::now() < deadline {
            if cache.get("native").is_none() {
                invalidated = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::env::remove_var("PIWRIGHT_RUST_MODELS_HOME");
        std::fs::remove_dir_all(&dir).ok();
        assert!(invalidated, "watcher did not invalidate the native cache");
    }
}
