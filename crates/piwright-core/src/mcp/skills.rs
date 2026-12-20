use std::collections::HashSet;
use std::path::Path;

use serde_json::{json, Value};

use crate::git::exec::{body, fail, project_of, INVALID_REQUEST};
use crate::kanban::ShellSlot;
use crate::rpc::frames::ServerFrame;
use crate::settings;

use super::{
    read_object, shell_host, strip_wsl_unc, agent_dir_of, AGENT_RESOLVE_ERROR, SHELL_UNAVAILABLE, SSH_NOT_PORTED,
};

pub async fn list(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, "Invalid project", json!({"skills": []})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_NOT_PORTED, json!({"skills": []}));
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
            let enabled = match disable_key(agent_dir, project_dir, &skill_file) {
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
    let text = std::fs::read_to_string(file).ok()?;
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

fn disable_key(agent_dir: &Path, project_dir: &str, skill_file: &Path) -> Option<String> {
    let normalized = skill_file.to_string_lossy().replace('\\', "/");
    let agent_prefix = format!("{}/", agent_dir.to_string_lossy().replace('\\', "/"));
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

pub async fn toggle(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_NOT_PORTED, json!({}));
    }
    let path = match args.get(1).and_then(Value::as_str) {
        Some(path) => path,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    let enabled = match args.get(2).and_then(Value::as_bool) {
        Some(enabled) => enabled,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    let agent_dir = match agent_dir_of(&project).await {
        Some(agent_dir) => agent_dir,
        None => return fail(id, AGENT_RESOLVE_ERROR, json!({})),
    };
    let key = match disable_key(&agent_dir, &project.dir, Path::new(path)) {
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

pub async fn reveal(id: u64, args: &[Value], shell: &ShellSlot) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_NOT_PORTED, json!({}));
    }
    let source = match args.get(1).and_then(Value::as_str) {
        Some(source) => source,
        None => return fail(id, "Invalid source", json!({})),
    };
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