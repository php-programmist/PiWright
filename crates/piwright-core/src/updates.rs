use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha512};
use tokio::sync::broadcast;
use tokio::task::JoinHandle;

use crate::rpc::frames::ServerFrame;
use crate::settings;
use crate::shell::ShellHost;

const UPDATE_STATE_FILE: &str = "update-state.json";
const CHECK_INTERVAL: Duration = Duration::from_secs(4 * 60 * 60);
const UPDATE_EVENT_CHANNEL: &str = "app:update-event";

pub struct Updates {
    update_info: Value,
    status: Arc<Mutex<Value>>,
    events: broadcast::Sender<ServerFrame>,
    installer: Arc<Mutex<Option<PathBuf>>>,
    task: Option<JoinHandle<()>>,
}

impl Updates {
    pub fn new(update_info: Value, events: broadcast::Sender<ServerFrame>, runtime: &tokio::runtime::Runtime, check: bool) -> Self {
        let status = Arc::new(Mutex::new(idle_status()));
        let task = if check {
            Some(runtime.spawn(check_loop(events.clone(), status.clone())))
        } else {
            None
        };
        Self {
            update_info,
            status,
            events,
            installer: Arc::new(Mutex::new(None)),
            task,
        }
    }

    pub fn update_info_value(&self) -> Value {
        self.update_info.clone()
    }

    pub fn status_value(&self) -> Value {
        self.status.lock().expect("update status").clone()
    }

    pub fn shutdown(&self) {
        if let Some(task) = self.task.as_ref() {
            task.abort();
        }
    }

    fn set_status(&self, next: Value) {
        publish(&self.status, &self.events, next);
    }

    pub async fn download(&self) -> Value {
        let status = self.status_value();
        let Some(version) = status.get("availableVersion").and_then(Value::as_str).map(str::to_string) else {
            return status;
        };
        let phase = status.get("phase").and_then(Value::as_str).unwrap_or("");
        if phase != "idle" && phase != "error" {
            return status;
        }
        let downloading = json!({ "availableVersion": version, "phase": "downloading" });
        self.set_status(downloading.clone());
        let status_slot = self.status.clone();
        let events = self.events.clone();
        let installer = self.installer.clone();
        tokio::spawn(async move {
            match download_installer().await {
                Ok(path) => {
                    *installer.lock().expect("installer") = Some(path);
                    publish(&status_slot, &events, json!({ "availableVersion": version, "phase": "downloaded" }));
                }
                Err(()) => {
                    publish(&status_slot, &events, json!({ "availableVersion": version, "phase": "error" }));
                }
            }
        });
        downloading
    }

    pub fn install(&self, shell: Option<Arc<dyn ShellHost>>) -> Value {
        let status = self.status_value();
        if status.get("phase").and_then(Value::as_str) != Some("downloaded") {
            return status;
        }
        let Some(path) = self.installer.lock().expect("installer").clone() else {
            return status;
        };
        if !path.is_file() {
            return status;
        }
        let Some(shell) = shell else {
            return status;
        };
        #[cfg(windows)]
        {
            let mut command = std::process::Command::new(&path);
            command.args(["/S", "/UPDATE", "/R"]);
            crate::win_spawn::hide_console(&mut command);
            if command.spawn().is_err() {
                return status;
            }
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(300)).await;
                shell.exit_app();
            });
        }
        #[cfg(not(windows))]
        let _ = (&path, &shell);
        status
    }

    pub fn dismiss(&self) -> Value {
        let status = self.status_value();
        if let Some(version) = status.get("availableVersion").and_then(Value::as_str) {
            let _ = settings::set(&json!({ "dismissedUpdateVersion": version }));
        }
        let phase = status.get("phase").cloned().unwrap_or(json!("idle"));
        self.set_status(json!({ "availableVersion": Value::Null, "phase": phase }));
        self.status_value()
    }

    pub fn dev_emit(&self, version: Option<&str>, phase: &str) -> Value {
        if !cfg!(debug_assertions) {
            return self.status_value();
        }
        let next = match version {
            None => idle_status(),
            Some(version) => {
                let dismissed = settings::get().get("dismissedUpdateVersion").and_then(Value::as_str) == Some(version);
                if dismissed {
                    idle_status()
                } else {
                    let phase = if phase == "downloaded" { "downloaded" } else { "idle" };
                    json!({ "availableVersion": version, "phase": phase })
                }
            }
        };
        self.set_status(next);
        self.status_value()
    }
}

fn publish(status: &Mutex<Value>, events: &broadcast::Sender<ServerFrame>, next: Value) {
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
}

fn idle_status() -> Value {
    json!({ "availableVersion": Value::Null, "phase": "idle" })
}

async fn check_loop(events: broadcast::Sender<ServerFrame>, status: Arc<Mutex<Value>>) {
    let current = env!("CARGO_PKG_VERSION");
    loop {
        let available = check_once(current).await;
        let next = {
            let guard = status.lock().expect("update status");
            let previous = guard.get("availableVersion").cloned().unwrap_or(Value::Null);
            let candidate = available.map(Value::String).unwrap_or(Value::Null);
            if previous == candidate {
                json!({
                    "availableVersion": previous,
                    "phase": guard.get("phase").cloned().unwrap_or(json!("idle")),
                })
            } else {
                json!({ "availableVersion": candidate, "phase": "idle" })
            }
        };
        publish(&status, &events, next);
        tokio::time::sleep(CHECK_INTERVAL).await;
    }
}

async fn check_once(current: &str) -> Option<String> {
    let settings = settings::get();
    let url = settings.get("updateUrl").and_then(Value::as_str).unwrap_or("").trim();
    if url.is_empty() {
        return None;
    }
    let dismissed = settings.get("dismissedUpdateVersion").and_then(Value::as_str);
    let text = fetch_latest_yml(url).await?;
    let version = manifest_version(&text)?;
    if !is_greater(&version, current) {
        return None;
    }
    if dismissed == Some(version.as_str()) {
        return None;
    }
    Some(version)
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

fn manifest_file(yaml: &str) -> Option<(String, String)> {
    let mut file_url: Option<String> = None;
    let mut file_sha: Option<String> = None;
    let mut path: Option<String> = None;
    let mut top_sha: Option<String> = None;
    for line in yaml.lines() {
        let indented = line.starts_with(' ') || line.starts_with('\t');
        let trimmed = line.trim();
        let trimmed = trimmed.strip_prefix("- ").unwrap_or(trimmed);
        if indented {
            if let Some(rest) = trimmed.strip_prefix("url:") {
                if file_url.is_none() {
                    file_url = unquote(rest);
                }
            } else if let Some(rest) = trimmed.strip_prefix("sha512:") {
                if file_sha.is_none() {
                    file_sha = unquote(rest);
                }
            }
        } else if let Some(rest) = trimmed.strip_prefix("path:") {
            if path.is_none() {
                path = unquote(rest);
            }
        } else if let Some(rest) = trimmed.strip_prefix("sha512:") {
            if top_sha.is_none() {
                top_sha = unquote(rest);
            }
        }
    }
    match (file_url, file_sha) {
        (Some(url), Some(sha)) => Some((url, sha)),
        _ => match (path, top_sha) {
            (Some(url), Some(sha)) => Some((url, sha)),
            _ => None,
        },
    }
}

fn unquote(text: &str) -> Option<String> {
    let value = text.trim().trim_matches('"').trim_matches('\'');
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

async fn download_installer() -> Result<PathBuf, ()> {
    let settings = settings::get();
    let url = settings.get("updateUrl").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if url.is_empty() {
        return Err(());
    }
    let base = url.trim_end_matches('/').to_string();
    let manifest = fetch_latest_yml(&url).await.ok_or(())?;
    let (file_url, expected) = manifest_file(&manifest).ok_or(())?;
    let target = if file_url.starts_with("http://") || file_url.starts_with("https://") {
        file_url
    } else {
        format!("{base}/{}", file_url.trim_start_matches('/'))
    };
    let basename = target.rsplit('/').next().unwrap_or("").to_string();
    if basename.is_empty() {
        return Err(());
    }
    let dir = crate::user_data_dir().join("updates");
    std::fs::create_dir_all(&dir).map_err(|_| ())?;
    let part = dir.join(format!("{basename}.part"));
    let mut response = reqwest::Client::new().get(&target).send().await.map_err(|_| ())?;
    if !response.status().is_success() {
        return Err(());
    }
    let mut file = std::fs::File::create(&part).map_err(|_| ())?;
    let mut hasher = Sha512::new();
    let streamed = loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                hasher.update(&chunk);
                if std::io::Write::write_all(&mut file, &chunk).is_err() {
                    break false;
                }
            }
            Ok(None) => break true,
            Err(_) => break false,
        }
    };
    drop(file);
    if !streamed {
        let _ = std::fs::remove_file(&part);
        return Err(());
    }
    let digest = base64::engine::general_purpose::STANDARD.encode(hasher.finalize());
    if digest != expected {
        let _ = std::fs::remove_file(&part);
        return Err(());
    }
    let final_path = dir.join(&basename);
    std::fs::rename(&part, &final_path).map_err(|_| ())?;
    Ok(final_path)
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

#[cfg(test)]
mod tests {
    use super::manifest_file;

    #[test]
    fn manifest_file_reads_first_files_entry() {
        let yaml = "version: 1.0.0\nfiles:\n  - url: PiWright_1.0.0_x64-setup.exe\n    sha512: \"BASE64==\"\n    size: 131458353\npath: PiWright_1.0.0_x64-setup.exe\nsha512: \"TOP==\"\n";
        assert_eq!(
            manifest_file(yaml),
            Some(("PiWright_1.0.0_x64-setup.exe".to_string(), "BASE64==".to_string()))
        );
    }

    #[test]
    fn manifest_file_falls_back_to_top_level_path_and_sha512() {
        let yaml = "version: 1.0.0\npath: PiWright_1.0.0_x64-setup.exe\nsha512: \"TOP==\"\n";
        assert_eq!(
            manifest_file(yaml),
            Some(("PiWright_1.0.0_x64-setup.exe".to_string(), "TOP==".to_string()))
        );
    }

    #[test]
    fn manifest_file_without_sha512_is_none() {
        let yaml = "version: 1.0.0\nfiles:\n  - url: PiWright_1.0.0_x64-setup.exe\npath: PiWright_1.0.0_x64-setup.exe\n";
        assert_eq!(manifest_file(yaml), None);
    }
}
