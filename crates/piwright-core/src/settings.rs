use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};

use crate::window_state::user_data_dir;

const SETTINGS_FILE: &str = "settings.json";
const PRODUCTION_DIR: &str = "PiWright";
const CHAT_FONT_MIN: i64 = 10;
const CHAT_FONT_MAX: i64 = 24;
const IDLE_MIN_MINUTES: i64 = 0;
const IDLE_MAX_MINUTES: i64 = 1440;
const DEV_TOOLS_MIN: i64 = 120;
const DEV_TOOLS_MAX: i64 = 2000;
const SSH_SERVERS_MAX: usize = 20;

const STRING_FIELDS: [&str; 6] = [
    "wslDistro",
    "piPathNative",
    "piPathWsl",
    "piPathSsh",
    "piExtraArgs",
    "updateUrl",
];
const BOOL_FIELDS: [&str; 11] = [
    "sendOnEnter",
    "dbSqlPreview",
    "autoCopySelection",
    "loopsEnabled",
    "loopCloseSession",
    "kanbanEnabled",
    "autoSessionRename",
    "handoffEnabled",
    "gitlabEnabled",
    "gitlabAgentMerge",
    "gitlabCheckoutDiff",
];
const OBJECT_MAP_FIELDS: [&str; 15] = [
    "expandedProjects",
    "kanbanBoardsExpanded",
    "kanbanColumnsCollapsed",
    "statusGroupsCollapsed",
    "kanbanCardAttention",
    "terminalTabs",
    "projectTabs",
    "notifications",
    "projectDbConnections",
    "projectDeployTargets",
    "projectBrowserProfiles",
    "projectGitRepos",
    "projectAdvanced",
    "projectKanbanTheme",
    "projectGitlabSounds",
];
const SESSION_TOGGLES_MAX: usize = 200;
const ARRAY_FIELDS: [&str; 2] = ["statusGroupOrder", "loops"];
const PANEL_NAMES: [&str; 10] = [
    "git",
    "files",
    "terminal",
    "kanban",
    "gitlog",
    "transferlog",
    "db",
    "deploy",
    "sessions",
    "gitlab",
];

const PROJECT_MAPS: [(&str, &str); 11] = [
    ("expandedProjects", "expanded"),
    ("terminalTabs", "terminalTabs"),
    ("projectTabs", "projectTabs"),
    ("pinnedBranches", "pinnedBranches"),
    ("projectDbConnections", "dbConnections"),
    ("projectDeployTargets", "deployTargets"),
    ("projectBrowserProfiles", "browserProfile"),
    ("projectGitRepos", "gitRepo"),
    ("projectAdvanced", "advanced"),
    ("projectKanbanTheme", "kanbanTheme"),
    ("projectGitlabSounds", "gitlabSounds"),
];

pub fn settings_path() -> PathBuf {
    user_data_dir().join(SETTINGS_FILE)
}

pub fn production_settings_path() -> Option<PathBuf> {
    std::env::var_os("APPDATA")
        .map(|appdata| Path::new(&appdata).join(PRODUCTION_DIR).join(SETTINGS_FILE))
}

pub fn is_production_path(path: &Path) -> bool {
    match production_settings_path() {
        Some(production) => paths_equal(path, &production),
        None => false,
    }
}

pub fn user_data_protected() -> bool {
    is_production_path(&settings_path())
}

fn paths_equal(left: &Path, right: &Path) -> bool {
    if cfg!(windows) {
        left.to_string_lossy().to_lowercase() == right.to_string_lossy().to_lowercase()
    } else {
        left == right
    }
}

pub fn defaults() -> Value {
    json!({
        "wslDistro": "",
        "piPathNative": "",
        "piPathWsl": "",
        "piPathSsh": "",
        "piExtraArgs": "",
        "updateUrl": "https://github.com/php-programmist/PiWright/releases/latest/download/",
        "kanbanTheme": "slate",
        "language": "en",
        "sendOnEnter": true,
        "dbSqlPreview": true,
        "autoCopySelection": false,
        "loopsEnabled": false,
        "loopCloseSession": false,
        "kanbanEnabled": false,
        "autoSessionRename": false,
        "handoffEnabled": false,
        "gitlabEnabled": false,
        "gitlabAgentMerge": false,
        "gitlabCheckoutDiff": false,
        "selectorPlacement": "top",
        "theme": "dark",
        "leftRailPanel": "projects",
        "chatFontSize": 14,
        "idleProcessMinutes": 10,
        "notifications": {
            "sounds": { "completion": "", "await": "", "error": "", "pipelineSuccess": "", "pipelineFailure": "" },
            "telegram": { "chatId": "", "events": { "turnEnd": true, "permission": true, "question": true, "error": true, "loopEnd": false } },
            "remote": { "enabled": false, "port": 7690, "staticPin": "" }
        },
        "panels": {},
        "expandedProjects": {},
        "kanbanBoardsExpanded": {},
        "kanbanColumnsCollapsed": {},
        "statusGroupOrder": [],
        "statusGroupsCollapsed": {},
        "kanbanCardAttention": {},
        "terminalTabs": {},
        "projectTabs": {},
        "openSessionTabs": [],
        "sessionToggles": {},
        "loops": [],
        "pinnedBranches": {},
        "lastProjectKey": null,
        "dismissedUpdateVersion": null,
        "lastModel": null,
        "lastThinkingLevel": null,
        "thinkingLevelByModel": {},
        "projects": [],
        "sshServers": [],
        "projectDbConnections": {},
        "projectDeployTargets": {},
        "projectBrowserProfiles": {},
        "projectGitRepos": {},
        "projectAdvanced": {},
        "projectKanbanTheme": {},
        "projectGitlabSounds": {}
    })
}

pub fn get() -> Value {
    let path = settings_path();
    let mut merged = defaults();
    if is_production_path(&path) {
        return merged;
    }
    let raw = read_object(&path);
    overlay(&mut merged, &raw);
    clamp_numbers(&mut merged);
    migrate_legacy(&mut merged, &raw);
    project_overlay(&mut merged);
    merged
}

pub fn set(patch: &Value) -> Result<Value, String> {
    let patch = patch
        .as_object()
        .ok_or_else(|| "Invalid patch".to_string())?;
    let path = settings_path();
    if is_production_path(&path) {
        return Err("settings path is protected".to_string());
    }
    let raw = read_object(&path);
    let mut base = defaults();
    overlay(&mut base, &raw);
    {
        let out = base.as_object_mut().expect("object");
        for (key, value) in sanitize_patch(patch) {
            out.insert(key, value);
        }
    }
    clamp_numbers(&mut base);
    route_project_maps(&mut base, patch);
    if patch.contains_key("sshServers") {
        let ids: Vec<String> = base
            .as_object()
            .and_then(|out| out.get("sshServers"))
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter_map(|server| {
                        server.get("id").and_then(Value::as_str).map(str::to_string)
                    })
                    .collect()
            })
            .unwrap_or_default();
        crate::secrets::ssh_prune_missing(&ids)?;
    }
    write_json_atomic(&path, &base, true).map_err(|error| error.to_string())?;
    Ok(get())
}

fn read_object(path: &Path) -> Map<String, Value> {
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default()
}

fn type_matches(default: &Value, value: &Value) -> bool {
    match default {
        Value::Null => value.is_null() || value.is_string(),
        Value::Bool(_) => value.is_boolean(),
        Value::Number(_) => value.is_number(),
        Value::String(_) => value.is_string(),
        Value::Array(_) => value.is_array(),
        Value::Object(_) => value.is_object(),
    }
}

fn overlay(merged: &mut Value, raw: &Map<String, Value>) {
    let out = merged.as_object_mut().expect("object");
    for (key, value) in raw {
        if key == "leftRailPanel" {
            if value.is_null() || matches!(value.as_str(), Some("projects") | Some("status")) {
                out.insert(key.clone(), value.clone());
            }
            continue;
        }
        match out.get(key) {
            Some(default) => {
                if type_matches(default, value) {
                    out.insert(key.clone(), value.clone());
                }
            }
            None => {
                out.insert(key.clone(), value.clone());
            }
        }
    }
}

fn clamp_numbers(merged: &mut Value) {
    let out = merged.as_object_mut().expect("object");
    clamp_field(out, "chatFontSize", CHAT_FONT_MIN, CHAT_FONT_MAX);
    clamp_field(
        out,
        "idleProcessMinutes",
        IDLE_MIN_MINUTES,
        IDLE_MAX_MINUTES,
    );
}

fn clamp_field(out: &mut Map<String, Value>, key: &str, min: i64, max: i64) {
    if let Some(value) = out.get(key).and_then(Value::as_f64) {
        out.insert(
            key.to_string(),
            json!((value.round() as i64).clamp(min, max)),
        );
    }
}

fn migrate_legacy(merged: &mut Value, raw: &Map<String, Value>) {
    let out = merged.as_object_mut().expect("object");
    let projects_empty = out
        .get("projects")
        .and_then(Value::as_array)
        .is_some_and(Vec::is_empty);
    if projects_empty {
        if let Some(dir) = raw
            .get("projectDir")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|dir| !dir.is_empty())
        {
            let kind = if raw.get("backend").and_then(Value::as_str) == Some("native") {
                "native"
            } else {
                "wsl"
            };
            out.insert(
                "projects".to_string(),
                json!([{ "kind": kind, "dir": dir }]),
            );
        }
    }
    let legacy = raw
        .get("piPath")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|path| !path.is_empty());
    if let Some(legacy) = legacy {
        let native_empty = out
            .get("piPathNative")
            .and_then(Value::as_str)
            .unwrap_or("")
            .is_empty();
        let wsl_empty = out
            .get("piPathWsl")
            .and_then(Value::as_str)
            .unwrap_or("")
            .is_empty();
        let posix = legacy.contains('/') && !legacy.contains('\\');
        if posix && wsl_empty {
            out.insert("piPathWsl".to_string(), json!(legacy));
        } else if !posix && native_empty {
            out.insert("piPathNative".to_string(), json!(legacy));
        }
    }
}

fn project_overlay(merged: &mut Value) {
    let out = merged.as_object_mut().expect("object");
    let projects = out
        .get("projects")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for project in projects {
        let kind = project.get("kind").and_then(Value::as_str).unwrap_or("");
        if kind != "native" && kind != "wsl" {
            continue;
        }
        let dir = match project.get("dir").and_then(Value::as_str) {
            Some(dir) => dir,
            None => continue,
        };
        let path = Path::new(dir);
        if !path.is_dir() {
            continue;
        }
        let key = project_key(kind, dir);
        let scoped_key = override_key(kind, dir);
        let raw = read_object(&path.join(".piwright").join(SETTINGS_FILE));
        if let Some(expanded) = raw.get("expanded").filter(|value| value.is_boolean()) {
            set_map_entry(out, "expandedProjects", &key, expanded.clone());
        }
        if let Some(value) = raw.get("kanbanTheme").and_then(Value::as_str) {
            set_map_entry(out, "projectKanbanTheme", &scoped_key, json!(value));
        }
        if let Some(value) = raw.get("gitlabSounds").filter(|value| value.is_object()) {
            set_map_entry(out, "projectGitlabSounds", &scoped_key, value.clone());
        }
        for (field, map_field) in [
            ("terminalTabs", "terminalTabs"),
            ("projectTabs", "projectTabs"),
            ("advanced", "projectAdvanced"),
        ] {
            if let Some(value) = raw.get(field).filter(|value| value.is_object()) {
                set_map_entry(out, map_field, &key, value.clone());
            }
        }
        for (field, map_field) in [
            ("pinnedBranches", "pinnedBranches"),
            ("dbConnections", "projectDbConnections"),
            ("deployTargets", "projectDeployTargets"),
        ] {
            if let Some(value) = raw.get(field).filter(|value| value.is_array()) {
                set_map_entry(out, map_field, &key, value.clone());
            }
        }
        if let Some(value) = raw.get("browserProfile").and_then(Value::as_str) {
            set_map_entry(out, "projectBrowserProfiles", &key, json!(value));
        }
        if let Some(value) = raw.get("gitRepo").and_then(Value::as_str) {
            set_map_entry(out, "projectGitRepos", &key, json!(value));
        }
    }
}

fn set_map_entry(out: &mut Map<String, Value>, map_field: &str, key: &str, value: Value) {
    if let Some(map) = out.get_mut(map_field).and_then(Value::as_object_mut) {
        map.insert(key.to_string(), value);
    }
}

pub fn project_key(kind: &str, dir: &str) -> String {
    format!("{kind}\u{0}{}", normalize_dir(dir))
}

pub(crate) fn override_key(kind: &str, dir: &str) -> String {
    let root = crate::git::ops::split_worktree_host_dir(dir)
        .map(|(root, _)| root)
        .unwrap_or(dir.to_string());
    project_key(kind, &root)
}

pub fn advanced_flag(settings: &Value, project: &Value, key: &str) -> bool {
    let global = settings.get(key).and_then(Value::as_bool).unwrap_or(false);
    let kind = project.get("kind").and_then(Value::as_str).unwrap_or("");
    if kind != "native" && kind != "wsl" {
        return global;
    }
    let dir = project.get("dir").and_then(Value::as_str).unwrap_or("");
    settings
        .get("projectAdvanced")
        .and_then(Value::as_object)
        .and_then(|map| map.get(&override_key(kind, dir)))
        .and_then(Value::as_object)
        .and_then(|map| map.get(key))
        .and_then(Value::as_bool)
        .unwrap_or(global)
}

pub fn normalize_dir(dir: &str) -> String {
    let slashed = dir.replace('\\', "/");
    let trimmed = slashed.trim_end_matches('/');
    let lower = trimmed.to_lowercase();
    for prefix in ["//wsl.localhost/", "//wsl$/"] {
        if lower.starts_with(prefix) {
            let after = &trimmed[prefix.len()..];
            return match after.find('/') {
                Some(index) => after[index..].to_string(),
                None => "/".to_string(),
            };
        }
    }
    trimmed.to_string()
}

fn sanitize_patch(patch: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    for field in STRING_FIELDS {
        if let Some(value) = patch.get(field).and_then(Value::as_str) {
            out.insert(field.to_string(), json!(value));
        }
    }
    if let Some(value) = patch
        .get("kanbanTheme")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|theme| !theme.is_empty())
    {
        let theme: String = value.chars().take(32).collect();
        out.insert("kanbanTheme".to_string(), json!(theme));
    }
    if let Some(value) = patch.get("selectorPlacement").and_then(Value::as_str) {
        if value == "top" || value == "bottom" {
            out.insert("selectorPlacement".to_string(), json!(value));
        }
    }
    if let Some(value) = patch.get("theme").and_then(Value::as_str) {
        if value == "dark" || value == "light" {
            out.insert("theme".to_string(), json!(value));
        }
    }
    if let Some(value) = patch.get("language").and_then(Value::as_str) {
        if value == "en" || value == "ru" {
            out.insert("language".to_string(), json!(value));
        }
    }
    match patch.get("leftRailPanel") {
        Some(value)
            if value.is_null() || matches!(value.as_str(), Some("projects") | Some("status")) =>
        {
            out.insert("leftRailPanel".to_string(), value.clone());
        }
        _ => {}
    }
    if let Some(value) = patch.get("chatFontSize").and_then(Value::as_f64) {
        out.insert(
            "chatFontSize".to_string(),
            json!((value.round() as i64).clamp(CHAT_FONT_MIN, CHAT_FONT_MAX)),
        );
    }
    if let Some(value) = patch.get("idleProcessMinutes").and_then(Value::as_f64) {
        out.insert(
            "idleProcessMinutes".to_string(),
            json!((value.round() as i64).clamp(IDLE_MIN_MINUTES, IDLE_MAX_MINUTES)),
        );
    }
    for field in BOOL_FIELDS {
        if let Some(value) = patch.get(field).and_then(Value::as_bool) {
            out.insert(field.to_string(), json!(value));
        }
    }
    if let Some(panels) = patch.get("panels").and_then(Value::as_object) {
        let mut clean = Map::new();
        for name in PANEL_NAMES {
            if let Some(entry) = panels.get(name).and_then(Value::as_object) {
                let mut fields = Map::new();
                if let Some(value) = entry.get("open").and_then(Value::as_bool) {
                    fields.insert("open".to_string(), json!(value));
                }
                if let Some(value) = entry.get("width").and_then(Value::as_f64) {
                    fields.insert("width".to_string(), json!(value));
                }
                if let Some(value) = entry.get("height").and_then(Value::as_f64) {
                    fields.insert("height".to_string(), json!(value));
                }
                if let Some(value) = entry.get("devTools").and_then(Value::as_bool) {
                    fields.insert("devTools".to_string(), json!(value));
                }
                if let Some(value) = entry.get("devToolsHeight").and_then(Value::as_f64) {
                    fields.insert(
                        "devToolsHeight".to_string(),
                        json!((value.round() as i64).clamp(DEV_TOOLS_MIN, DEV_TOOLS_MAX)),
                    );
                }
                clean.insert(name.to_string(), Value::Object(fields));
            }
        }
        out.insert("panels".to_string(), Value::Object(clean));
    }
    if let Some(list) = patch.get("projects").and_then(Value::as_array) {
        let kept: Vec<Value> = list
            .iter()
            .filter(|project| {
                matches!(
                    project.get("kind").and_then(Value::as_str),
                    Some("native") | Some("wsl") | Some("ssh")
                ) && project.get("dir").and_then(Value::as_str).is_some()
            })
            .cloned()
            .collect();
        out.insert("projects".to_string(), Value::Array(kept));
    }
    if let Some(list) = patch.get("sshServers").and_then(Value::as_array) {
        let kept: Vec<Value> = list
            .iter()
            .filter(|server| {
                server
                    .get("id")
                    .and_then(Value::as_str)
                    .is_some_and(|id| !id.is_empty())
            })
            .take(SSH_SERVERS_MAX)
            .cloned()
            .collect();
        out.insert("sshServers".to_string(), Value::Array(kept));
    }
    for field in OBJECT_MAP_FIELDS {
        if let Some(value) = patch.get(field).filter(|value| value.is_object()) {
            out.insert(field.to_string(), value.clone());
        }
    }
    if patch.contains_key("sessionToggles") {
        if let Some(value) = patch.get("sessionToggles").filter(|value| value.is_object()) {
            out.insert("sessionToggles".to_string(), merge_session_toggles(value));
        }
    }
    for field in ARRAY_FIELDS {
        if let Some(value) = patch.get(field).filter(|value| value.is_array()) {
            out.insert(field.to_string(), value.clone());
        }
    }
    if let Some(value) = patch.get("openSessionTabs").filter(|value| value.is_array()) {
        out.insert("openSessionTabs".to_string(), sanitize_open_tabs(value));
    }
    match patch.get("lastProjectKey") {
        Some(value) if value.is_null() || value.is_string() => {
            out.insert("lastProjectKey".to_string(), value.clone());
        }
        _ => {}
    }
    match patch.get("dismissedUpdateVersion") {
        Some(value) if value.is_null() || value.is_string() => {
            out.insert("dismissedUpdateVersion".to_string(), value.clone());
        }
        _ => {}
    }
    // Как в Electron: успешная смена модели помнит выбранную модель (register.ts: settings.set({lastModel})).
    match patch.get("lastModel") {
        Some(value) if value.is_null() || value.is_string() => {
            out.insert("lastModel".to_string(), value.clone());
        }
        _ => {}
    }
    match patch.get("lastThinkingLevel") {
        Some(value) if value.is_null() || value.is_string() => {
            out.insert("lastThinkingLevel".to_string(), value.clone());
        }
        _ => {}
    }
    // Electron mergeThinkingLevelByModel (settings.ts): string keys and non-empty string levels only.
    if let Some(map) = patch.get("thinkingLevelByModel").and_then(Value::as_object) {
        let mut clean = Map::new();
        for (key, value) in map {
            if key.is_empty() {
                continue;
            }
            if let Some(level) = value.as_str().filter(|level| !level.is_empty()) {
                clean.insert(key.clone(), json!(level));
            }
        }
        out.insert("thinkingLevelByModel".to_string(), Value::Object(clean));
    }
    out
}

const OPEN_SESSION_TABS_MAX: usize = 32;
const SESSION_TAB_FILE_MAX: usize = 2000;
const SESSION_TAB_TITLE_MAX: usize = 300;

fn project_kinds() -> &'static [&'static str] {
    if cfg!(windows) {
        &["native", "wsl", "ssh"]
    } else {
        &["native", "ssh"]
    }
}

fn sanitize_open_tabs(value: &Value) -> Value {
    let list = value.as_array().cloned().unwrap_or_default();
    let mut out: Vec<Value> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for item in list {
        let Some(project) = item.get("project").filter(|project| project.is_object()) else {
            continue;
        };
        let Some(kind) = project.get("kind").and_then(Value::as_str) else {
            continue;
        };
        let Some(dir) = project.get("dir").and_then(Value::as_str).filter(|dir| !dir.is_empty()) else {
            continue;
        };
        if !project_kinds().contains(&kind) {
            continue;
        }
        let Some(session_file) = item
            .get("sessionFile")
            .and_then(Value::as_str)
            .filter(|file| !file.is_empty() && file.chars().count() <= SESSION_TAB_FILE_MAX)
        else {
            continue;
        };
        let mut entry_project = json!({ "kind": kind, "dir": dir });
        if let Some(name) = project.get("name").and_then(Value::as_str).filter(|name| !name.is_empty()) {
            entry_project["name"] = json!(name);
        }
        if kind == "ssh" {
            if let Some(server_id) = project.get("serverId").and_then(Value::as_str).filter(|id| !id.is_empty()) {
                entry_project["serverId"] = json!(server_id);
            }
        }
        let mut entry = json!({ "project": entry_project, "sessionFile": session_file });
        if let Some(title) = item
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|title| !title.is_empty() && title.chars().count() <= SESSION_TAB_TITLE_MAX && *title != "New Chat")
        {
            entry["title"] = json!(title);
        }
        let key = format!("{kind}\u{0}{dir}\u{0}{session_file}");
        if !seen.insert(key) {
            continue;
        }
        out.push(entry);
        if out.len() > OPEN_SESSION_TABS_MAX {
            out.remove(0);
        }
    }
    Value::Array(out)
}

pub fn merge_session_toggles(value: &Value) -> Value {
    let mut out = Map::new();
    let Some(map) = value.as_object() else {
        return Value::Object(out);
    };
    for (key, raw) in map {
        if out.len() >= SESSION_TOGGLES_MAX {
            break;
        }
        if key.is_empty() || key.chars().count() > 2000 {
            continue;
        }
        let Some(record) = raw.as_object() else {
            continue;
        };
        let Some(telegram) = record.get("telegram").and_then(Value::as_bool) else {
            continue;
        };
        let Some(shared) = record.get("shared").and_then(Value::as_bool) else {
            continue;
        };
        if !telegram && !shared {
            continue;
        }
        out.insert(key.clone(), json!({ "telegram": telegram, "shared": shared }));
    }
    Value::Object(out)
}

pub fn patch_session_toggles(
    current: &Value,
    session_file: &str,
    telegram: Option<bool>,
    shared: Option<bool>,
) -> Value {
    let prev = current
        .get(session_file)
        .and_then(Value::as_object)
        .map(|entry| {
            (
                entry.get("telegram").and_then(Value::as_bool).unwrap_or(false),
                entry.get("shared").and_then(Value::as_bool).unwrap_or(false),
            )
        })
        .unwrap_or((false, false));
    let merged_telegram = telegram.unwrap_or(prev.0);
    let merged_shared = shared.unwrap_or(prev.1);
    let mut next = Map::new();
    if merged_telegram || merged_shared {
        next.insert(
            session_file.to_string(),
            json!({ "telegram": merged_telegram, "shared": merged_shared }),
        );
    }
    if let Some(map) = current.as_object() {
        for (key, value) in map {
            if key == session_file {
                continue;
            }
            if next.len() >= SESSION_TOGGLES_MAX {
                break;
            }
            next.insert(key.clone(), value.clone());
        }
    }
    Value::Object(next)
}

fn route_key(project: &(String, String, String), scoped: bool) -> &str {
    if scoped { &project.1 } else { &project.0 }
}

fn route_project_maps(base: &mut Value, patch: &Map<String, Value>) {
    let out = base.as_object_mut().expect("object");
    let projects: Vec<(String, String, String)> = out
        .get("projects")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|project| {
                    let kind = project.get("kind").and_then(Value::as_str)?;
                    if kind != "native" && kind != "wsl" {
                        return None;
                    }
                    let dir = project.get("dir").and_then(Value::as_str)?;
                    Some((project_key(kind, dir), override_key(kind, dir), dir.to_string()))
                })
                .collect()
        })
        .unwrap_or_default();
    for (map_field, flat) in PROJECT_MAPS {
        let Some(map) = patch.get(map_field).and_then(Value::as_object) else {
            continue;
        };
        let scoped = map_field == "projectKanbanTheme" || map_field == "projectGitlabSounds";
        let mut global_part = Map::new();
        let mut slices: HashMap<String, Map<String, Value>> = HashMap::new();
        for (key, value) in map {
            if projects.iter().any(|project| route_key(project, scoped) == key) {
                slices
                    .entry(key.clone())
                    .or_default()
                    .insert(flat.to_string(), value.clone());
            } else {
                global_part.insert(key.clone(), value.clone());
            }
        }
        for project in &projects {
            let key = route_key(project, scoped).to_string();
            if !slices.contains_key(&key) {
                slices
                    .entry(key.clone())
                    .or_default()
                    .insert(flat.to_string(), Value::Null);
            }
        }
        for (key, slice) in slices {
            let dir = match projects
                .iter()
                .find(|project| route_key(project, scoped) == key)
                .map(|project| project.2.clone())
            {
                Some(dir) => dir,
                None => continue,
            };
            if write_project_file(Path::new(&dir), &slice).is_err() {
                for (_, value) in slice {
                    if !value.is_null() {
                        global_part.insert(key.clone(), value);
                    }
                }
            }
        }
        out.insert(map_field.to_string(), Value::Object(global_part));
    }
}

fn write_project_file(dir: &Path, slice: &Map<String, Value>) -> std::io::Result<()> {
    let path = dir.join(".piwright").join(SETTINGS_FILE);
    let mut fields = read_object(&path);
    for (field, value) in slice {
        if value.is_null() {
            fields.remove(field);
        } else {
            fields.insert(field.clone(), value.clone());
        }
    }
    let payload = if fields.is_empty() {
        Value::Object(Map::new())
    } else {
        let mut object = Map::new();
        object.insert("version".to_string(), json!(1));
        for (key, value) in fields {
            object.insert(key, value);
        }
        Value::Object(object)
    };
    write_json_atomic(&path, &payload, true)
}

pub fn write_json_atomic(path: &Path, value: &Value, backup: bool) -> std::io::Result<()> {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    let file_name = path
        .file_name()
        .and_then(OsStr::to_str)
        .unwrap_or(SETTINGS_FILE);
    if backup && path.exists() {
        fs::copy(path, parent.join(format!("{file_name}.bak")))?;
    }
    let tmp = parent.join(format!("{file_name}.tmp"));
    fs::write(
        &tmp,
        format!(
            "{}\n",
            serde_json::to_string_pretty(value).expect("value serializes")
        ),
    )?;
    if path.exists() {
        fs::remove_file(path)?;
    }
    fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::sanitize_open_tabs;
    use serde_json::{json, Value};

    fn tab(dir: &str, file: &str) -> Value {
        json!({ "project": { "kind": "native", "dir": dir }, "sessionFile": file })
    }

    #[test]
    fn sanitize_open_tabs_drops_invalid_and_normalizes() {
        let kept = sanitize_open_tabs(&json!([
            { "project": { "kind": "ftp", "dir": "/x" }, "sessionFile": "/s1" },
            { "project": { "kind": "native", "dir": "" }, "sessionFile": "/s2" },
            { "project": { "kind": "native", "dir": "/x" }, "sessionFile": "" },
            { "project": { "kind": "native", "dir": "/x" }, "sessionFile": "/s4", "title": "New Chat" },
            { "project": { "kind": "native", "dir": "/x", "name": "X" }, "sessionFile": "/s5", "title": "Kept" },
            tab("/x", "/s5")
        ]));
        let tabs = kept.as_array().expect("tabs array");
        assert_eq!(tabs.len(), 2);
        assert_eq!(tabs[0]["sessionFile"], json!("/s4"));
        assert!(tabs[0].get("title").is_none());
        assert_eq!(tabs[1]["sessionFile"], json!("/s5"));
        assert_eq!(tabs[1]["title"], json!("Kept"));
        assert_eq!(tabs[1]["project"]["name"], json!("X"));
    }

    #[test]
    fn sanitize_open_tabs_evicts_oldest_over_cap() {
        let list: Vec<Value> = (0..40).map(|index| tab("/x", &format!("/m{index}"))).collect();
        let kept = sanitize_open_tabs(&Value::Array(list));
        let tabs = kept.as_array().expect("tabs array");
        assert_eq!(tabs.len(), 32);
        assert_eq!(tabs[0]["sessionFile"], json!("/m8"));
        assert_eq!(tabs[31]["sessionFile"], json!("/m39"));
    }
}
