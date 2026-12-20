mod probe;
mod skills;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::git::exec::{body, fail, project_of, Project, INVALID_REQUEST};
use crate::kanban::ShellSlot;
use crate::rpc::frames::{ClientFrame, ServerFrame};
use crate::settings;
use crate::shell::ShellHost;

pub(crate) const SSH_NOT_PORTED: &str = "SSH MCP is not ported";
pub(crate) const MCP_RESOLVE_ERROR: &str = "Cannot resolve mcp.json path";
pub(crate) const AGENT_RESOLVE_ERROR: &str = "Cannot resolve agent directory";
pub(crate) const SHELL_UNAVAILABLE: &str = "shell is not available";

pub async fn invoke(frame: &ClientFrame, shell: ShellSlot) -> ServerFrame {
    let id = frame.id;
    let args = &frame.args;
    match frame.channel.as_str() {
        "mcp:list" => list(id, args).await,
        "mcp:save" => save(id, args).await,
        "mcp:probe" => probe::probe(id, args).await,
        "mcp:reveal" => reveal(id, args, &shell).await,
        "skills:list" => skills::list(id, args).await,
        "skills:toggle" => skills::toggle(id, args).await,
        "skills:reveal" => skills::reveal(id, args, &shell).await,
        _ => ServerFrame::Result {
            id,
            ok: false,
            value: None,
            error: Some("not_ported".to_string()),
        },
    }
}

pub(crate) enum Scope {
    User,
    Project,
}

pub(crate) fn scope_of(args: &[Value]) -> Option<Scope> {
    match args.get(1).and_then(Value::as_str)? {
        "user" => Some(Scope::User),
        "project" => Some(Scope::Project),
        _ => None,
    }
}

fn agent_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("PIWRIGHT_RUST_AGENT_HOME").filter(|dir| !dir.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    std::env::var_os("USERPROFILE")
        .filter(|home| !home.is_empty())
        .or_else(|| std::env::var_os("HOME").filter(|home| !home.is_empty()))
        .map(|home| PathBuf::from(home).join(".pi").join("agent"))
}

pub(crate) async fn agent_dir_of(project: &Project) -> Option<PathBuf> {
    match project.kind.as_str() {
        "native" => agent_dir(),
        "wsl" => {
            let distro = wsl_distro(project)?;
            let home = wsl_home(&distro).await?;
            Some(PathBuf::from(format!(
                "\\\\wsl.localhost\\{}\\{}\\.pi\\agent",
                distro,
                home.replace('/', "\\")
            )))
        }
        _ => None,
    }
}

pub(crate) fn wsl_distro(project: &Project) -> Option<String> {
    let settings = settings::get();
    let configured = settings.get("wslDistro").and_then(Value::as_str).unwrap_or("").trim();
    if !configured.is_empty() {
        return Some(configured.to_string());
    }
    unc_distro(&project.dir)
}

fn unc_distro(dir: &str) -> Option<String> {
    let rest = dir.strip_prefix("\\\\wsl.localhost\\")?;
    let distro = rest.split('\\').next()?.to_string();
    (!distro.is_empty()).then_some(distro)
}

pub(crate) fn strip_wsl_unc(path: &str) -> Option<String> {
    let normalized = path.replace('\\', "/");
    let lower = normalized.to_lowercase();
    for prefix in ["//wsl.localhost/", "//wsl$/"] {
        if lower.starts_with(prefix) {
            let rest = &normalized[prefix.len()..];
            let tail = match rest.find('/') {
                Some(index) => &rest[index + 1..],
                None => "",
            };
            let result = format!("/{tail}");
            return Some(if result == "//" { "/".to_string() } else { result });
        }
    }
    None
}

async fn wsl_home(distro: &str) -> Option<String> {
    let mut command = tokio::process::Command::new("wsl.exe");
    command.args(["-d", distro, "--exec", "bash", "-lc", "printf %s \"$HOME\""]);
    let output = tokio::time::timeout(Duration::from_secs(10), command.output())
        .await
        .ok()?
        .ok()?;
    let home = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !home.starts_with('/') {
        return None;
    }
    Some(home)
}

pub(crate) async fn mcp_file(project: &Project, scope: Scope) -> Option<PathBuf> {
    match scope {
        Scope::Project => Some(PathBuf::from(&project.dir).join(".pi").join("mcp.json")),
        Scope::User => agent_dir_of(project).await.map(|dir| dir.join("mcp.json")),
    }
}

async fn list(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"file": "", "exists": false, "servers": []})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_NOT_PORTED, json!({"file": "", "exists": false, "servers": []}));
    }
    let scope = match scope_of(args) {
        Some(scope) => scope,
        None => return fail(id, INVALID_REQUEST, json!({"file": "", "exists": false, "servers": []})),
    };
    let file = match mcp_file(&project, scope).await {
        Some(file) => file,
        None => return fail(id, MCP_RESOLVE_ERROR, json!({"file": "", "exists": false, "servers": []})),
    };
    let parsed = std::fs::read_to_string(&file)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok());
    match parsed {
        Some(doc) => body(
            id,
            json!({
                "ok": true,
                "error": null,
                "file": file.to_string_lossy(),
                "exists": true,
                "servers": servers_of(&doc)
            }),
        ),
        None => body(
            id,
            json!({
                "ok": true,
                "error": null,
                "file": file.to_string_lossy(),
                "exists": false,
                "servers": []
            }),
        ),
    }
}

fn servers_of(doc: &Value) -> Vec<Value> {
    doc.get("mcpServers")
        .and_then(Value::as_object)
        .map(|map| {
            map.iter()
                .filter(|(_, config)| config.is_object())
                .map(|(name, config)| json!({"name": name, "config": config}))
                .collect()
        })
        .unwrap_or_default()
}

async fn save(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_NOT_PORTED, json!({}));
    }
    let scope = match scope_of(args) {
        Some(scope) => scope,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    let file = match mcp_file(&project, scope).await {
        Some(file) => file,
        None => return fail(id, MCP_RESOLVE_ERROR, json!({})),
    };
    let entries = match args.get(2).and_then(Value::as_array) {
        Some(entries) => entries,
        None => return fail(id, "Invalid servers list", json!({})),
    };
    let mut map = Map::new();
    for entry in entries {
        let record = match entry.as_object() {
            Some(record) => record,
            None => return fail(id, "Invalid server entry", json!({})),
        };
        let name = match record.get("name").and_then(Value::as_str) {
            Some(name) if is_server_name(name) => name,
            _ => {
                return fail(id, &format!("Invalid server name: {}", display_of(record.get("name"))), json!({}))
            }
        };
        let config = match record.get("config").and_then(Value::as_object) {
            Some(config) => config,
            None => return fail(id, &format!("Invalid config for {name}"), json!({})),
        };
        map.insert(name.to_string(), Value::Object(config.clone()));
    }
    let mut doc = read_object(&file);
    doc.insert("mcpServers".to_string(), Value::Object(map));
    match settings::write_json_atomic(&file, &Value::Object(doc), false) {
        Ok(()) => body(id, json!({"ok": true, "error": null})),
        Err(error) => fail(id, &error.to_string(), json!({})),
    }
}

fn is_server_name(name: &str) -> bool {
    !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn display_of(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Null) | None => "null".to_string(),
        Some(other) => other.to_string(),
    }
}

pub(crate) fn read_object(path: &Path) -> Map<String, Value> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default()
}

async fn reveal(id: u64, args: &[Value], shell: &ShellSlot) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_NOT_PORTED, json!({}));
    }
    let scope = match scope_of(args) {
        Some(scope) => scope,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    let file = match mcp_file(&project, scope).await {
        Some(file) => file,
        None => return fail(id, MCP_RESOLVE_ERROR, json!({})),
    };
    if !file.exists() {
        if let Err(error) = settings::write_json_atomic(&file, &json!({"mcpServers": {}}), false) {
            return fail(id, &error.to_string(), json!({}));
        }
    }
    let host = match shell_host(shell) {
        Some(host) => host,
        None => return fail(id, SHELL_UNAVAILABLE, json!({})),
    };
    match host.reveal(&file.to_string_lossy()) {
        Ok(()) => body(id, json!({"ok": true, "error": null})),
        Err(error) => fail(id, &error, json!({})),
    }
}

pub(crate) fn shell_host(shell: &ShellSlot) -> Option<Arc<dyn ShellHost>> {
    shell.read().unwrap().clone()
}