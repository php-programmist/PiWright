mod probe;
mod skills;
mod ssh_copy;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::deploy::{lookup_server, parent_posix, resolve_auth};
use crate::files::{FileHub, RemoteFs};
use crate::git::exec::{body, fail, project_of, Project, ssh_exec_override, SshExecRequest, INVALID_REQUEST};
use crate::kanban::ShellSlot;
use crate::pi::ssh::{ssh_exec_buffered, SshServer};
use crate::rpc::frames::{ClientFrame, ServerFrame};
use crate::secrets;
use crate::settings;
use crate::shell::ShellHost;
use crate::win_spawn::hide_console;
use crate::window_state;

pub(crate) const MCP_RESOLVE_ERROR: &str = "Cannot resolve mcp.json path";
pub(crate) const AGENT_RESOLVE_ERROR: &str = "Cannot resolve agent directory";
pub(crate) const SHELL_UNAVAILABLE: &str = "shell is not available";

pub async fn invoke(frame: &ClientFrame, shell: ShellSlot, hub: &FileHub) -> ServerFrame {
    let id = frame.id;
    let args = &frame.args;
    match frame.channel.as_str() {
        "mcp:list" => list(id, args, hub).await,
        "mcp:save" => save(id, args, hub).await,
        "mcp:probe" => probe::probe(id, args, hub).await,
        "mcp:reveal" => reveal(id, args, &shell, hub).await,
        "skills:list" => skills::list(id, args, hub).await,
        "skills:toggle" => skills::toggle(id, args, hub).await,
        "skills:reveal" => skills::reveal(id, args, &shell, hub).await,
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

pub(crate) fn agent_dir() -> Option<PathBuf> {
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
        "wsl" => wsl_agent_dir(&wsl_distro(project)?).await,
        _ => None,
    }
}

pub(crate) async fn wsl_agent_dir(distro: &str) -> Option<PathBuf> {
    let home = wsl_home(distro).await?;
    Some(PathBuf::from(format!(
        "\\\\wsl.localhost\\{}\\{}\\.pi\\agent",
        distro,
        home.replace('/', "\\")
    )))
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

static WSL_HOME_CACHE: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

async fn wsl_home(distro: &str) -> Option<String> {
    if let Some(home) = WSL_HOME_CACHE.lock().ok().and_then(|cache| cache.get(distro).cloned()) {
        return Some(home);
    }
    let mut command = tokio::process::Command::new("wsl.exe");
    hide_console(&mut command);
    command.args(["-d", distro, "--exec", "bash", "-lc", "printf %s \"$HOME\""]);
    let output = tokio::time::timeout(Duration::from_secs(10), command.output())
        .await
        .ok()?
        .ok()?;
    let home = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !home.starts_with('/') {
        return None;
    }
    if let Ok(mut cache) = WSL_HOME_CACHE.lock() {
        cache.insert(distro.to_string(), home.clone());
    }
    Some(home)
}

pub(crate) async fn mcp_file(project: &Project, scope: Scope) -> Option<PathBuf> {
    match scope {
        Scope::Project => Some(PathBuf::from(&project.dir).join(".pi").join("mcp.json")),
        Scope::User => agent_dir_of(project).await.map(|dir| dir.join("mcp.json")),
    }
}

fn ssh_server_id(project: &Project) -> Result<String, String> {
    project
        .server_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .ok_or_else(|| "SSH server is not set".to_string())
}

fn join_posix(dir: &str, rest: &str) -> String {
    let trimmed = dir.trim_end_matches('/');
    if trimmed.is_empty() {
        format!("/{rest}")
    } else {
        format!("{trimmed}/{rest}")
    }
}

fn clean_home(stdout: &str) -> Option<String> {
    let home = stdout.trim();
    if !home.starts_with('/') || home.contains('\n') {
        return None;
    }
    Some(home.to_string())
}

async fn ssh_home(project: &Project) -> Result<Option<String>, String> {
    if let Some(hook) = ssh_exec_override() {
        let request = SshExecRequest {
            cwd: String::new(),
            argv: vec!["bash".to_string(), "-lc".to_string(), "printf %s \"$HOME\"".to_string()],
            env: vec![],
            stdin: vec![],
        };
        let result = hook(request).await;
        return Ok((result.code == 0).then(|| clean_home(&result.stdout)).flatten());
    }
    let server_id = ssh_server_id(project)?;
    let settings = settings::get();
    let cfg = lookup_server(&settings, &server_id).ok_or_else(|| "SSH server not found in settings".to_string())?;
    let auth = resolve_auth(&cfg, secrets::ssh_secret)?;
    let server = SshServer {
        host: cfg.host.clone(),
        port: cfg.port,
        user: cfg.user.clone(),
    };
    let known_hosts = window_state::user_data_dir().join("ssh-known-hosts.json");
    let result = ssh_exec_buffered(&server, auth, &known_hosts, "printf %s \"$HOME\"", &[]).await?;
    if result.code != 0 {
        let detail = result.stderr.trim();
        return Err(if detail.is_empty() {
            AGENT_RESOLVE_ERROR.to_string()
        } else {
            detail.to_string()
        });
    }
    Ok(clean_home(&result.stdout))
}

pub(crate) async fn ssh_agent_dir(project: &Project) -> Result<Option<String>, String> {
    Ok(ssh_home(project).await?.map(|home| format!("{home}/.pi/agent")))
}

pub(crate) async fn ssh_agent_dir_of(project: &Value) -> Result<Option<String>, String> {
    let Some(project) = project_of(std::slice::from_ref(project)) else {
        return Ok(None);
    };
    ssh_agent_dir(&project).await
}

async fn ssh_open(hub: &FileHub, server_id: &str) -> Result<Box<dyn RemoteFs>, String> {
    hub.remote_factory()(server_id.to_string()).await
}

async fn ssh_mcp_file(project: &Project, scope: Scope) -> Result<String, String> {
    match scope {
        Scope::Project => Ok(join_posix(&project.dir, ".pi/mcp.json")),
        Scope::User => {
            let agent = ssh_agent_dir(project)
                .await?
                .ok_or_else(|| MCP_RESOLVE_ERROR.to_string())?;
            Ok(format!("{agent}/mcp.json"))
        }
    }
}

async fn ssh_read_json(fs: &mut Box<dyn RemoteFs>, path: &str) -> Option<Value> {
    let bytes = fs.read(path).await.ok()?;
    let text = std::str::from_utf8(&bytes).ok()?;
    serde_json::from_str::<Value>(text).ok()
}

async fn ssh_read_object(fs: &mut Box<dyn RemoteFs>, path: &str) -> Map<String, Value> {
    ssh_read_json(fs, path)
        .await
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default()
}

async fn ssh_write_json(fs: &mut Box<dyn RemoteFs>, path: &str, value: &Value) -> Result<(), String> {
    if let Some(parent) = parent_posix(path) {
        fs.mkdir_p(parent).await?;
    }
    let mut text = serde_json::to_string_pretty(value).map_err(|error| error.to_string())?;
    text.push('\n');
    fs.write(path, text.as_bytes()).await
}

fn servers_map(entries: &[Value]) -> Result<Map<String, Value>, String> {
    let mut map = Map::new();
    for entry in entries {
        let record = entry.as_object().ok_or("Invalid server entry")?;
        let name = record
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| is_server_name(name))
            .ok_or_else(|| format!("Invalid server name: {}", display_of(record.get("name"))))?;
        let config = record
            .get("config")
            .and_then(Value::as_object)
            .ok_or_else(|| format!("Invalid config for {name}"))?;
        map.insert(name.to_string(), Value::Object(config.clone()));
    }
    Ok(map)
}

async fn list(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"file": "", "exists": false, "servers": []})),
    };
    let scope = match scope_of(args) {
        Some(scope) => scope,
        None => return fail(id, INVALID_REQUEST, json!({"file": "", "exists": false, "servers": []})),
    };
    if project.kind == "ssh" {
        return ssh_list(id, &project, scope, hub).await;
    }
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

async fn ssh_list(id: u64, project: &Project, scope: Scope, hub: &FileHub) -> ServerFrame {
    let server_id = match ssh_server_id(project) {
        Ok(server_id) => server_id,
        Err(error) => return fail(id, &error, json!({"file": "", "exists": false, "servers": []})),
    };
    let file = match ssh_mcp_file(project, scope).await {
        Ok(file) => file,
        Err(error) => return fail(id, &error, json!({"file": "", "exists": false, "servers": []})),
    };
    let mut fs = match ssh_open(hub, &server_id).await {
        Ok(fs) => fs,
        Err(error) => return fail(id, &error, json!({"file": "", "exists": false, "servers": []})),
    };
    match ssh_read_json(&mut fs, &file).await {
        Some(doc) => body(
            id,
            json!({
                "ok": true,
                "error": null,
                "file": file,
                "exists": true,
                "servers": servers_of(&doc)
            }),
        ),
        None => body(
            id,
            json!({
                "ok": true,
                "error": null,
                "file": file,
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

async fn save(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    let scope = match scope_of(args) {
        Some(scope) => scope,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return ssh_save(id, &project, scope, args, hub).await;
    }
    let file = match mcp_file(&project, scope).await {
        Some(file) => file,
        None => return fail(id, MCP_RESOLVE_ERROR, json!({})),
    };
    let entries = match args.get(2).and_then(Value::as_array) {
        Some(entries) => entries,
        None => return fail(id, "Invalid servers list", json!({})),
    };
    let map = match servers_map(entries) {
        Ok(map) => map,
        Err(error) => return fail(id, &error, json!({})),
    };
    let mut doc = read_object(&file);
    doc.insert("mcpServers".to_string(), Value::Object(map));
    match settings::write_json_atomic(&file, &Value::Object(doc), false) {
        Ok(()) => body(id, json!({"ok": true, "error": null})),
        Err(error) => fail(id, &error.to_string(), json!({})),
    }
}

async fn ssh_save(id: u64, project: &Project, scope: Scope, args: &[Value], hub: &FileHub) -> ServerFrame {
    let server_id = match ssh_server_id(project) {
        Ok(server_id) => server_id,
        Err(error) => return fail(id, &error, json!({})),
    };
    let file = match ssh_mcp_file(project, scope).await {
        Ok(file) => file,
        Err(error) => return fail(id, &error, json!({})),
    };
    let entries = match args.get(2).and_then(Value::as_array) {
        Some(entries) => entries,
        None => return fail(id, "Invalid servers list", json!({})),
    };
    let map = match servers_map(entries) {
        Ok(map) => map,
        Err(error) => return fail(id, &error, json!({})),
    };
    let mut fs = match ssh_open(hub, &server_id).await {
        Ok(fs) => fs,
        Err(error) => return fail(id, &error, json!({})),
    };
    let mut doc = ssh_read_object(&mut fs, &file).await;
    doc.insert("mcpServers".to_string(), Value::Object(map));
    match ssh_write_json(&mut fs, &file, &Value::Object(doc)).await {
        Ok(()) => body(id, json!({"ok": true, "error": null})),
        Err(error) => fail(id, &error, json!({})),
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

async fn reveal(id: u64, args: &[Value], shell: &ShellSlot, hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    let scope = match scope_of(args) {
        Some(scope) => scope,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return ssh_reveal(id, &project, scope, shell, hub).await;
    }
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

async fn ssh_reveal(id: u64, project: &Project, scope: Scope, shell: &ShellSlot, hub: &FileHub) -> ServerFrame {
    let server_id = match ssh_server_id(project) {
        Ok(server_id) => server_id,
        Err(error) => return fail(id, &error, json!({})),
    };
    let remote = match ssh_mcp_file(project, scope).await {
        Ok(remote) => remote,
        Err(error) => return fail(id, &error, json!({})),
    };
    let mut fs = match ssh_open(hub, &server_id).await {
        Ok(fs) => fs,
        Err(error) => return fail(id, &error, json!({})),
    };
    if fs.metadata(&remote).await.is_err() {
        if let Err(error) = ssh_write_json(&mut fs, &remote, &json!({"mcpServers": {}})).await {
            return fail(id, &error, json!({}));
        }
    }
    let local = match ssh_copy::copy_file(&mut *fs, &server_id, &remote).await {
        Ok(local) => local,
        Err(error) => return fail(id, &error, json!({})),
    };
    reveal_copy(id, shell, &local, &remote)
}

pub(crate) fn reveal_copy(id: u64, shell: &ShellSlot, local: &Path, remote: &str) -> ServerFrame {
    let host = match shell_host(shell) {
        Some(host) => host,
        None => return fail(id, SHELL_UNAVAILABLE, json!({})),
    };
    match host.reveal(&local.to_string_lossy()) {
        Ok(()) => body(
            id,
            json!({
                "ok": true,
                "error": null,
                "localPath": local.to_string_lossy(),
                "remotePath": remote
            }),
        ),
        Err(error) => fail(id, &error, json!({})),
    }
}

pub(crate) fn shell_host(shell: &ShellSlot) -> Option<Arc<dyn ShellHost>> {
    shell.read().unwrap().clone()
}