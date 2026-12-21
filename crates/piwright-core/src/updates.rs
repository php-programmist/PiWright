use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::broadcast;
use tokio::task::JoinHandle;

use crate::rpc::frames::ServerFrame;
use crate::settings;

const UPDATE_STATE_FILE: &str = "update-state.json";
const CHECK_INTERVAL: Duration = Duration::from_secs(4 * 60 * 60);
const UPDATE_EVENT_CHANNEL: &str = "app:update-event";

pub struct Updates {
    update_info: Value,
    status: Arc<Mutex<Value>>,
    task: Option<Option<JoinHandle<()>>>,
}

impl Updates {
    pub fn new(update_info: Value, events: broadcast::Sender<ServerFrame>, runtime: &tokio::runtime::Runtime) -> Self {
        let status = Arc::new(Mutex::new(idle_status()));
        let task = if cfg!(debug_assertions) && std::env::var("PIWRIGHT_UPDATE_CHECK").as_deref() != Ok("1") {
            None
        } else {
            Some(runtime.spawn(check_loop(events, status.clone())))
        };
        Self { update_info, status, task: Some(task) }
    }

    pub fn update_info_value(&self) -> Value {
        self.update_info.clone()
    }

    pub fn status_value(&self) -> Value {
        self.status.lock().expect("update status").clone()
    }

    pub fn shutdown(&self) {
        if let Some(Some(task)) = self.task.as_ref() {
            task.abort();
        }
    }
}

fn idle_status() -> Value {
    json!({ "availableVersion": Value::Null, "phase": "idle" })
}

async fn check_loop(events: broadcast::Sender<ServerFrame>, status: Arc<Mutex<Value>>) {
    let current = env!("CARGO_PKG_VERSION");
    loop {
        let next = check_once(current).await;
        let changed = {
            let mut guard = status.lock().expect("update status");
            let changed = *guard != next;
            *guard = next.clone();
            changed
        };
        if changed {
            let _ = events.send(ServerFrame::Event {
                channel: UPDATE_EVENT_CHANNEL.to_string(),
                value: next,
            });
        }
        tokio::time::sleep(CHECK_INTERVAL).await;
    }
}

async fn check_once(current: &str) -> Value {
    let settings = settings::get();
    let url = settings.get("updateUrl").and_then(Value::as_str).unwrap_or("").trim();
    if url.is_empty() {
        return idle_status();
    }
    let dismissed = settings.get("dismissedUpdateVersion").and_then(Value::as_str);
    let mut available: Option<String> = None;
    if let Some(text) = fetch_latest_yml(url).await {
        if let Some(version) = manifest_version(&text) {
            if is_greater(&version, current) {
                available = Some(version);
            }
        }
    }
    if let Some(version) = &available {
        if dismissed == Some(version.as_str()) {
            available = None;
        }
    }
    json!({ "availableVersion": available, "phase": "idle" })
}

async fn fetch_latest_yml(url: &str) -> Option<String> {
    let trimmed = url.trim_end_matches('/');
    let target = format!("{trimmed}/latest.yml");
    let response = reqwest::Client::new().get(target).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    response.text().await.ok()
}

fn manifest_version(yaml: &str) -> Option<String> {
    for line in yaml.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("version:") {
            let value = rest.trim().trim_matches('"').trim_matches('\'');
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

fn parse_triple(version: &str) -> Option<(u64, u64, u64)> {
    let mut parts = version.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn is_greater(manifest: &str, current: &str) -> bool {
    match (parse_triple(manifest), parse_triple(current)) {
        (Some(candidate), Some(base)) => candidate > base,
        _ => false,
    }
}

pub fn consume_update_info(user_data_dir: &Path, current: &str) -> Value {
    let path = user_data_dir.join(UPDATE_STATE_FILE);
    let last = read_last_version(&path);
    let updated_from = match last {
        Some(previous) if previous != current => Some(previous),
        _ => None,
    };
    let _ = std::fs::create_dir_all(user_data_dir);
    let _ = std::fs::write(&path, json!({ "lastVersion": current }).to_string());
    json!({ "updatedFrom": updated_from })
}

fn read_last_version(path: &Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    let last = value.get("lastVersion").and_then(Value::as_str)?;
    if last.is_empty() {
        None
    } else {
        Some(last.to_string())
    }
}