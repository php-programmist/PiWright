use std::collections::HashSet;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;

use serde_json::{json, Value};

use crate::files::{FileHub, RemoteFs};
use crate::git::exec::{body, fail, project_of, Project, INVALID_REQUEST};
use crate::kanban::ShellSlot;
use crate::rpc::frames::ServerFrame;
use crate::settings;

use super::{
    agent_dir_of, join_posix, read_object, reveal_copy, shell_host, ssh_agent_dir, ssh_copy, ssh_open,
    ssh_read_json, ssh_read_object, ssh_server_id, ssh_write_json, strip_wsl_unc, AGENT_RESOLVE_ERROR,
    SHELL_UNAVAILABLE,
};

pub async fn list(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, "Invalid project", json!({"skills": []})),
    };
    if project.kind == "ssh" {
        return ssh_list(id, &project, hub).await;
    }
    let agent_dir = match agent_dir_of(&project).await {
        Some(agent_dir) => agent_dir,
        None => return fail(id, AGENT_RESOLVE_ERROR, json!({"skills": []})),
    };
    let disabled = disabled_keys(&agent_dir.join("settings.json"));
    let mut skills = Vec::new();
    scan_root(&agent_dir.join("skills"), "user", &agent_dir, &project.dir, &disabled, &mut skills);
    scan_root(
        &Path::new(&project.dir).join(".pi").join("skills"),
        "project",
        &agent_dir,
        &project.dir,
        &disabled,
        &mut skills,
    );
    scan_root(
        &Path::new(&project.dir).join(".agents").join("skills"),
        "project",
        &agent_dir,
        &project.dir,
        &disabled,
        &mut skills,
    );
    body(id, json!({"ok": true, "error": null, "skills": skills}))
}

fn scan_root(root: &Path, source: &str, agent_dir: &Path, project_dir: &str, disabled: &HashSet<String>, out: &mut Vec<Value>) {
    walk(root, 0, source, agent_dir, project_dir, disabled, out);
}

fn walk(
    dir: &Path,
    depth: usize,
    source: &str,
    agent_dir: &Path,
    project_dir: &str,
    disabled: &HashSet<String>,
    out: &mut Vec<Value>,
) {
    if depth > 3 {
        return;
    }
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == "node_modules" || name == ".git" {
            continue;
        }
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        if let Some(skill) = parse_skill_md(&path.join("SKILL.md")) {
            let skill_file = path.join("SKILL.md");
            let enabled = match disable_key(&agent_dir.to_string_lossy(), project_dir, &skill_file.to_string_lossy()) {
                Some(key) => !disabled.contains(&key),
                None => true,
            };
            out.push(json!({
                "name": skill.0,
                "description": skill.1,
                "path": skill_file.to_string_lossy(),
                "source": source,
                "enabled": enabled
            }));
        }
        walk(&path, depth + 1, source, agent_dir, project_dir, disabled, out);
    }
}

fn parse_skill_md(file: &Path) -> Option<(String, String)> {
    parse_skill_text(&std::fs::read_to_string(file).ok()?)
}

fn parse_skill_text(text: &str) -> Option<(String, String)> {
    if !text.starts_with("---") {
        return None;
    }
    let end = text.find("\n---")?;
    let mut name: Option<String> = None;
    let mut description = String::new();
    for line in text[3..end].lines() {
        let colon = match line.find(':') {
            Some(colon) if colon > 0 => colon,
            _ => continue,
        };
        let key = line[..colon].trim();
        let value = line[colon + 1..].trim();
        if key == "name" && !value.is_empty() {
            name = Some(value.to_string());
        }
        if key == "description" {
            description = value.to_string();
        }
    }
    Some((name?, description))
}

fn disable_key(agent_dir: &str, project_dir: &str, skill_file: &str) -> Option<String> {
    let normalized = skill_file.replace('\\', "/");
    let agent_prefix = format!("{}/", agent_dir.replace('\\', "/"));
    if let Some(rest) = normalized.strip_prefix(&agent_prefix) {
        return Some(rest.to_string());
    }
    if strip_wsl_unc(project_dir).is_some() {
        return strip_wsl_unc(&normalized);
    }
    if normalized.starts_with(&format!("{}/", project_dir.replace('\\', "/"))) {
        return Some(normalized);
    }
    None
}

fn disabled_keys(settings_file: &Path) -> HashSet<String> {
    std::fs::read_to_string(settings_file)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|doc| doc.get("skills").and_then(Value::as_array).cloned())
        .map(|entries| {
            entries
                .iter()
                .filter_map(Value::as_str)
                .filter(|entry| entry.starts_with('-'))
                .map(|entry| entry[1..].to_string())
                .collect()
        })
        .unwrap_or_default()
}

pub async fn toggle(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    let path = match args.get(1).and_then(Value::as_str) {
        Some(path) => path,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    let enabled = match args.get(2).and_then(Value::as_bool) {
        Some(enabled) => enabled,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return ssh_toggle(id, &project, path, enabled, hub).await;
    }
    let agent_dir = match agent_dir_of(&project).await {
        Some(agent_dir) => agent_dir,
        None => return fail(id, AGENT_RESOLVE_ERROR, json!({})),
    };
    let key = match disable_key(&agent_dir.to_string_lossy(), &project.dir, path) {
        Some(key) => key,
        None => return fail(id, "Skill is outside known skill directories", json!({})),
    };
    let settings_file = agent_dir.join("settings.json");
    let mut doc = read_object(&settings_file);
    let current: Vec<String> = doc
        .get("skills")
        .and_then(Value::as_array)
        .map(|entries| entries.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    let disable_entry = format!("-{key}");
    let mut next: Vec<String> = current.into_iter().filter(|entry| entry != disable_entry.as_str()).collect();
    if !enabled {
        next.push(disable_entry);
    }
    doc.insert("skills".to_string(), json!(next));
    match settings::write_json_atomic(&settings_file, &Value::Object(doc), false) {
        Ok(()) => body(id, json!({"ok": true, "error": null})),
        Err(error) => fail(id, &error.to_string(), json!({})),
    }
}

async fn ssh_list(id: u64, project: &Project, hub: &FileHub) -> ServerFrame {
    let server_id = match ssh_server_id(project) {
        Ok(server_id) => server_id,
        Err(error) => return fail(id, &error, json!({"skills": []})),
    };
    let agent = match ssh_agent_dir(project).await {
        Ok(Some(agent)) => agent,
        Ok(None) => return fail(id, AGENT_RESOLVE_ERROR, json!({"skills": []})),
        Err(error) => return fail(id, &error, json!({"skills": []})),
    };
    let mut fs = match ssh_open(hub, &server_id).await {
        Ok(fs) => fs,
        Err(error) => return fail(id, &error, json!({"skills": []})),
    };
    let disabled = ssh_disabled_keys(&mut fs, &format!("{agent}/settings.json")).await;
    let mut skills = Vec::new();
    ssh_walk(&mut fs, &format!("{agent}/skills"), 0, "user", &agent, &project.dir, &disabled, &mut skills).await;
    ssh_walk(&mut fs, &join_posix(&project.dir, ".pi/skills"), 0, "project", &agent, &project.dir, &disabled, &mut skills).await;
    ssh_walk(&mut fs, &join_posix(&project.dir, ".agents/skills"), 0, "project", &agent, &project.dir, &disabled, &mut skills).await;
    body(id, json!({"ok": true, "error": null, "skills": skills}))
}

fn ssh_walk<'a>(
    fs: &'a mut Box<dyn RemoteFs>,
    dir: &'a str,
    depth: usize,
    source: &'a str,
    agent: &'a str,
    project_dir: &'a str,
    disabled: &'a HashSet<String>,
    out: &'a mut Vec<Value>,
) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
    Box::pin(async move {
        if depth > 3 {
            return;
        }
        let entries = match fs.list(dir).await {
            Ok(entries) => entries,
            Err(_) => return,
        };
        for entry in entries {
            if entry.name == "node_modules" || entry.name == ".git" {
                continue;
            }
            if !entry.is_dir {
                continue;
            }
            let path = join_posix(dir, &entry.name);
            let skill_file = join_posix(&path, "SKILL.md");
            if let Some(skill) = ssh_parse_skill(fs, &skill_file).await {
                let enabled = match disable_key(agent, project_dir, &skill_file) {
                    Some(key) => !disabled.contains(&key),
                    None => true,
                };
                out.push(json!({
                    "name": skill.0,
                    "description": skill.1,
                    "path": skill_file,
                    "source": source,
                    "enabled": enabled
                }));
            }
            ssh_walk(fs, &path, depth + 1, source, agent, project_dir, disabled, out).await;
        }
    })
}

async fn ssh_parse_skill(fs: &mut Box<dyn RemoteFs>, path: &str) -> Option<(String, String)> {
    let bytes = fs.read(path).await.ok()?;
    let text = std::str::from_utf8(&bytes).ok()?;
    parse_skill_text(text)
}

async fn ssh_disabled_keys(fs: &mut Box<dyn RemoteFs>, path: &str) -> HashSet<String> {
    ssh_read_json(fs, path)
        .await
        .and_then(|doc| doc.get("skills").and_then(Value::as_array).cloned())
        .map(|entries| {
            entries
                .iter()
                .filter_map(Value::as_str)
                .filter(|entry| entry.starts_with('-'))
                .map(|entry| entry[1..].to_string())
                .collect()
        })
        .unwrap_or_default()
}

async fn ssh_toggle(id: u64, project: &Project, path: &str, enabled: bool, hub: &FileHub) -> ServerFrame {
    let server_id = match ssh_server_id(project) {
        Ok(server_id) => server_id,
        Err(error) => return fail(id, &error, json!({})),
    };
    let agent = match ssh_agent_dir(project).await {
        Ok(Some(agent)) => agent,
        Ok(None) => return fail(id, AGENT_RESOLVE_ERROR, json!({})),
        Err(error) => return fail(id, &error, json!({})),
    };
    let key = match disable_key(&agent, &project.dir, path) {
        Some(key) => key,
        None => return fail(id, "Skill is outside known skill directories", json!({})),
    };
    let mut fs = match ssh_open(hub, &server_id).await {
        Ok(fs) => fs,
        Err(error) => return fail(id, &error, json!({})),
    };
    let settings_file = format!("{agent}/settings.json");
    let mut doc = ssh_read_object(&mut fs, &settings_file).await;
    let current: Vec<String> = doc
        .get("skills")
        .and_then(Value::as_array)
        .map(|entries| entries.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    let disable_entry = format!("-{key}");
    let mut next: Vec<String> = current.into_iter().filter(|entry| entry != disable_entry.as_str()).collect();
    if !enabled {
        next.push(disable_entry);
    }
    doc.insert("skills".to_string(), json!(next));
    match ssh_write_json(&mut fs, &settings_file, &Value::Object(doc)).await {
        Ok(()) => body(id, json!({"ok": true, "error": null})),
        Err(error) => fail(id, &error, json!({})),
    }
}

pub async fn reveal(id: u64, args: &[Value], shell: &ShellSlot, hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    let source = match args.get(1).and_then(Value::as_str) {
        Some(source) => source,
        None => return fail(id, "Invalid source", json!({})),
    };
    if project.kind == "ssh" {
        return ssh_reveal(id, &project, source, shell, hub).await;
    }
    let dir = match source {
        "user" => match agent_dir_of(&project).await {
            Some(agent_dir) => agent_dir.join("skills"),
            None => return fail(id, AGENT_RESOLVE_ERROR, json!({})),
        },
        "project" => Path::new(&project.dir).join(".pi").join("skills"),
        _ => return fail(id, "Invalid source", json!({})),
    };
    if let Err(error) = std::fs::create_dir_all(&dir) {
        return fail(id, &error.to_string(), json!({}));
    }
    let host = match shell_host(shell) {
        Some(host) => host,
        None => return fail(id, SHELL_UNAVAILABLE, json!({})),
    };
    match host.reveal(&dir.to_string_lossy()) {
        Ok(()) => body(id, json!({"ok": true, "error": null})),
        Err(error) => fail(id, &error, json!({})),
    }
}

async fn ssh_reveal(id: u64, project: &Project, source: &str, shell: &ShellSlot, hub: &FileHub) -> ServerFrame {
    let server_id = match ssh_server_id(project) {
        Ok(server_id) => server_id,
        Err(error) => return fail(id, &error, json!({})),
    };
    let remote = match source {
        "user" => match ssh_agent_dir(project).await {
            Ok(Some(agent)) => format!("{agent}/skills"),
            Ok(None) => return fail(id, AGENT_RESOLVE_ERROR, json!({})),
            Err(error) => return fail(id, &error, json!({})),
        },
        "project" => join_posix(&project.dir, ".pi/skills"),
        _ => return fail(id, "Invalid source", json!({})),
    };
    let mut fs = match ssh_open(hub, &server_id).await {
        Ok(fs) => fs,
        Err(error) => return fail(id, &error, json!({})),
    };
    if let Err(error) = fs.mkdir_p(&remote).await {
        return fail(id, &error, json!({}));
    }
    let local = match ssh_copy::copy_dir(&mut *fs, &server_id, &remote).await {
        Ok(local) => local,
        Err(error) => return fail(id, &error, json!({})),
    };
    reveal_copy(id, shell, &local, &remote)
}