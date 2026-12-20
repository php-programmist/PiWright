use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};

mod oauth;

use crate::rpc::frames::{ClientFrame, ServerFrame};
use crate::settings::{self, is_production_path, project_key};
use crate::window_state::user_data_dir;
use crate::win_spawn::hide_console;

pub struct HttpStore {
    dir: PathBuf,
}

impl HttpStore {
    pub fn open(dir: PathBuf) -> Self {
        Self { dir }
    }

    pub fn user() -> Self {
        Self::open(user_data_dir())
    }

    fn history_path(&self) -> PathBuf {
        self.dir.join("http-history.json")
    }

    fn envs_path(&self) -> PathBuf {
        self.dir.join("http-envs.json")
    }

    pub fn history(&self, project: &str) -> Vec<Value> {
        read_map(&self.history_path()).get(project).and_then(Value::as_array).cloned().unwrap_or_default()
    }

    pub fn push_history(&self, project: &str, entry: Value) -> Result<(), String> {
        let path = self.history_path();
        if is_production_path(&path) {
            return Err("settings path is protected".to_string());
        }
        let mut map = read_map(&path);
        let mut list = map.get(project).and_then(Value::as_array).cloned().unwrap_or_default();
        list.insert(0, entry);
        list.truncate(50);
        map.insert(project.to_string(), Value::Array(list));
        settings::write_json_atomic(&path, &Value::Object(map), false).map_err(|error| error.to_string())
    }

    pub fn clear_history(&self, project: &str) -> Result<(), String> {
        let path = self.history_path();
        if is_production_path(&path) {
            return Err("settings path is protected".to_string());
        }
        let mut map = read_map(&path);
        map.insert(project.to_string(), json!([]));
        settings::write_json_atomic(&path, &Value::Object(map), false).map_err(|error| error.to_string())
    }

    pub fn mirror_env(&self, project: &str, file: &str, body: &Value) -> Result<(), String> {
        let path = self.envs_path();
        if is_production_path(&path) {
            return Err("settings path is protected".to_string());
        }
        let mut map = read_map(&path);
        let mut project_map = map.get(project).and_then(Value::as_object).cloned().unwrap_or_default();
        project_map.insert(file.to_string(), body.clone());
        map.insert(project.to_string(), Value::Object(project_map));
        settings::write_json_atomic(&path, &Value::Object(map), false).map_err(|error| error.to_string())
    }

    pub fn env_names(&self, project: &str) -> Vec<String> {
        let mut names = Vec::new();
        let Some(project_map) = read_map(&self.envs_path()).get(project).and_then(Value::as_object).cloned() else {
            return names;
        };
        for body in project_map.values() {
            if let Some(object) = body.as_object() {
                for key in object.keys() {
                    if !names.iter().any(|name| name == key) {
                        names.push(key.clone());
                    }
                }
            }
        }
        names.sort();
        names
    }
}

fn read_map(path: &Path) -> serde_json::Map<String, Value> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default()
}

pub async fn invoke(frame: &ClientFrame) -> ServerFrame {
    invoke_in(frame, &HttpStore::user()).await
}

pub async fn invoke_in(frame: &ClientFrame, store: &HttpStore) -> ServerFrame {
    match frame.channel.as_str() {
        "http:envs" => envs(frame.id, &frame.args, store),
        "http:ensure-env" => ensure_env(frame.id, &frame.args, store),
        "http:history" => history(frame.id, frame.args.first(), store),
        "http:history-clear" => history_clear(frame.id, frame.args.first(), store),
        "http:run" => run(frame.id, &frame.args, store).await,
        _ => not_ported(frame.id),
    }
}

fn envs(id: u64, args: &[Value], store: &HttpStore) -> ServerFrame {
    let Some(project) = project_of(args.first()) else {
        return value(id, json!({ "ok": false, "error": "Invalid request", "envs": [], "hasPublic": false, "hasPrivate": false }));
    };
    let names = store.env_names(&project);
    value(id, json!({ "ok": true, "error": null, "envs": names, "hasPublic": !names.is_empty(), "hasPrivate": false }))
}

fn ensure_env(id: u64, args: &[Value], store: &HttpStore) -> ServerFrame {
    let Some(project) = project_of(args.first()) else {
        return value(id, json!({ "ok": false, "error": "Invalid request", "path": "" }));
    };
    let kind = args.get(1).and_then(Value::as_str).unwrap_or("");
    let file = args.get(2).and_then(Value::as_str).unwrap_or("");
    if kind != "public" && kind != "private" {
        return value(id, json!({ "ok": false, "error": "Invalid request", "path": "" }));
    }
    let name = if kind == "public" { "http-client.env.json" } else { "http-client.private.env.json" };
    let rel = env_rel(file, name);
    if let Err(error) = store.mirror_env(&project, &rel, &json!({})) {
        return value(id, json!({ "ok": false, "error": error, "path": "" }));
    }
    let project_value = args.first().unwrap();
    if project_value.get("kind").and_then(Value::as_str) == Some("ssh") {
        return value(id, json!({ "ok": false, "error": "SSH project has no local folder", "path": "" }));
    }
    if let Some(dir) = project_value.get("dir").and_then(Value::as_str) {
        let path = Path::new(dir).join(&rel);
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if !path.exists() {
            let _ = std::fs::write(&path, "{\n}\n");
        }
    }
    value(id, json!({ "ok": true, "error": null, "path": rel }))
}

fn history(id: u64, project: Option<&Value>, store: &HttpStore) -> ServerFrame {
    let Some(key) = project_of(project) else {
        return value(id, json!({ "ok": false, "error": "Invalid request", "entries": [] }));
    };
    value(id, json!({ "ok": true, "error": null, "entries": store.history(&key) }))
}

fn history_clear(id: u64, project: Option<&Value>, store: &HttpStore) -> ServerFrame {
    let Some(key) = project_of(project) else {
        return value(id, json!({ "ok": false, "error": "Invalid request" }));
    };
    match store.clear_history(&key) {
        Ok(()) => value(id, json!({ "ok": true, "error": null })),
        Err(error) => value(id, json!({ "ok": false, "error": error })),
    }
}

async fn run(id: u64, args: &[Value], store: &HttpStore) -> ServerFrame {
    let Some(key) = project_of(args.first()) else {
        return value(id, run_error("Invalid request"));
    };
    let Some(input) = args.get(1) else {
        return value(id, run_error("Invalid request"));
    };
    let file = input.get("file").and_then(Value::as_str).unwrap_or("");
    let content = input.get("content").and_then(Value::as_str).unwrap_or("");
    let env_name = input.get("env").and_then(Value::as_str);
    let request = match first_request(content) {
        Some(request) => request,
        None => return value(id, run_error("No request")),
    };
    let project_dir = args
        .first()
        .and_then(|project| project.get("dir"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let env = match merged_env(store, &key, project_dir, file, env_name) {
        Ok(env) => env,
        Err(error) => return value(id, run_error(&error)),
    };
    let mut vars = flat_vars(&env);
    let mut script_error = None;
    if let Some(code) = request.pre_script {
        match run_script(&code, &vars).await {
            Ok(next) => vars = next,
            Err(error) => return value(id, run_error(&error)),
        }
    }
    let mut tokens = HashMap::new();
    let mut unresolved = Vec::new();
    let mut auth_ids = Vec::new();
    for text in std::iter::once(request.url.as_str())
        .chain(request.headers.iter().map(|(_, value)| value.as_str()))
        .chain(request.body.iter().map(|body| body.as_str()))
    {
        for (inner, _, _) in scan_refs(text) {
            if let Some(auth_id) = parse_auth_token_var(&inner) {
                if !auth_ids.contains(&auth_id) {
                    auth_ids.push(auth_id);
                }
            }
        }
    }
    for auth_id in &auth_ids {
        match oauth::acquire_token(&key, &env, auth_id).await {
            Ok(token) => {
                tokens.insert(auth_id.clone(), token);
            }
            Err(error) => unresolved.push(error),
        }
    }
    let (url, names) = substitute(&request.url, &vars, &tokens, false);
    unresolved.extend(names);
    let mut headers = Vec::new();
    for (name, value) in &request.headers {
        let (resolved, names) = substitute(value, &vars, &tokens, false);
        unresolved.extend(names);
        headers.push((name.clone(), resolved));
    }
    let body = match &request.body {
        Some(text) => {
            let (resolved, names) = substitute(text, &vars, &tokens, false);
            unresolved.extend(names);
            Some(resolved)
        }
        None => None,
    };
    let history_url = substitute(&request.url, &vars, &tokens, true).0;
    let mut seen_names = std::collections::HashSet::new();
    unresolved.retain(|item| seen_names.insert(item.clone()));
    let started = std::time::Instant::now();
    let mut sender = reqwest::Client::new().request(method(&request.method), &url);
    for (name, value) in &headers {
        sender = sender.header(name.as_str(), value.as_str());
    }
    if let Some(body) = body {
        sender = sender.body(body);
    }
    let response = sender.send().await;
    let duration = started.elapsed().as_millis() as u64;
    let (status, body, error) = match response {
        Ok(response) => {
            let status = response.status().as_u16();
            let text = response.text().await.unwrap_or_default();
            (Some(status), text, None)
        }
        Err(error) => (None, String::new(), Some(error.to_string())),
    };
    if let Some(code) = request.post_script {
        if let Err(error) = run_script(&code, &vars).await {
            script_error = Some(error);
        }
    }
    let truncated = body.len() > 16 * 1024;
    let stored = if truncated { body.chars().take(16 * 1024).collect() } else { body.clone() };
    if !request.no_log {
        let entry = json!({
            "id": format!("{duration}{history_url}"),
            "at": now_ms(),
            "file": file,
            "requestIndex": input.get("requestIndex").and_then(Value::as_u64).unwrap_or(0),
            "requestName": request.name,
            "method": request.method,
            "url": history_url,
            "env": env_name,
            "status": status,
            "durationMs": duration,
            "error": error
        });
        let _ = store.push_history(&key, entry);
    }
    value(id, json!({
        "ok": error.is_none() && script_error.is_none(),
        "error": error,
        "requestName": request.name,
        "method": request.method,
        "url": url,
        "status": status,
        "statusText": "",
        "durationMs": duration,
        "headers": [],
        "body": stored,
        "bodyTruncated": truncated,
        "contentType": "",
        "requestBody": request.body,
        "logs": [],
        "tests": [],
        "scriptError": script_error,
        "unresolved": unresolved
    }))
}

struct ParsedRequest {
    name: String,
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    body: Option<String>,
    pre_script: Option<String>,
    post_script: Option<String>,
    no_log: bool,
}

fn first_request(content: &str) -> Option<ParsedRequest> {
    let mut name = String::new();
    let mut method = None;
    let mut url = None;
    let mut headers = Vec::new();
    let mut no_log = false;
    let mut scripts = Vec::new();
    let mut in_script = false;
    let mut script = String::new();
    let mut body = String::new();
    let mut in_body = false;
    for line in content.lines() {
        if in_script {
            if line.trim() == "%}" {
                scripts.push(std::mem::take(&mut script));
                in_script = false;
            } else {
                script.push_str(line);
                script.push('\n');
            }
            continue;
        }
        if line.trim().starts_with("{%") {
            in_script = true;
            continue;
        }
        if line.starts_with("# @name ") {
            name = line[8..].trim().to_string();
            continue;
        }
        if line.contains("@no-log") {
            no_log = true;
        }
        if method.is_none() {
            let mut parts = line.split_whitespace();
            let verb = parts.next().unwrap_or("");
            if matches!(verb, "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD") {
                method = Some(verb.to_string());
                url = Some(parts.next().unwrap_or("").to_string());
                in_body = false;
                continue;
            }
        } else if in_body {
            body.push_str(line);
            body.push('\n');
        } else if line.is_empty() {
            in_body = true;
        } else {
            let trimmed = line.trim();
            if trimmed.starts_with('#') || trimmed.starts_with("//") {
                continue;
            }
            if let Some((header_name, header_value)) = trimmed.split_once(':') {
                headers.push((header_name.trim().to_string(), header_value.trim().to_string()));
            }
        }
    }
    Some(ParsedRequest {
        name,
        method: method?,
        url: url?,
        headers,
        body: if body.is_empty() { None } else { Some(body) },
        pre_script: scripts.first().cloned(),
        post_script: scripts.get(1).cloned(),
        no_log,
    })
}

fn merged_env(store: &HttpStore, project: &str, project_dir: &str, file: &str, env_name: Option<&str>) -> Result<Value, String> {
    let Some(name) = env_name.filter(|name| !name.is_empty()) else {
        return Ok(Value::Object(Map::new()));
    };
    let mut merged = Map::new();
    if let Some(project_map) = read_map(&store.envs_path()).get(project).and_then(Value::as_object) {
        for body in project_map.values() {
            merge_env_object(&mut merged, body, name);
        }
    }
    let project_root = Path::new(project_dir);
    if let Some(dir) = project_root.join(file).parent() {
        let mut chain = Vec::new();
        for ancestor in dir.ancestors() {
            if !ancestor.starts_with(project_root) {
                break;
            }
            chain.push(ancestor.to_path_buf());
            if ancestor == project_root {
                break;
            }
        }
        chain.reverse();
        for dir in &chain {
            for env_file in ["http-client.env.json", "http-client.private.env.json"] {
                let path = dir.join(env_file);
                let text = match std::fs::read_to_string(&path) {
                    Ok(text) => text,
                    Err(_) => continue,
                };
                let value: Value = serde_json::from_str(&text)
                    .map_err(|_| "Invalid environment file (JSON parse error)".to_string())?;
                merge_env_object(&mut merged, &value, name);
            }
        }
    }
    Ok(Value::Object(merged))
}

fn merge_env_object(merged: &mut Map<String, Value>, body: &Value, name: &str) {
    if let Some(env) = body.get(name).and_then(Value::as_object) {
        for (key, value) in env {
            merged.insert(key.clone(), value.clone());
        }
    }
}

fn flat_vars(env: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    if let Some(object) = env.as_object() {
        for (key, value) in object {
            if matches!(value, Value::String(_) | Value::Number(_) | Value::Bool(_)) {
                out.insert(key.clone(), value.clone());
            }
        }
    }
    out
}

fn parse_auth_token_var(name: &str) -> Option<String> {
    let rest = name.strip_prefix("$auth.token(")?.trim();
    let rest = rest.strip_suffix(')')?.trim();
    if rest.len() >= 2 && rest.starts_with('"') && rest.ends_with('"') {
        let inner = &rest[1..rest.len() - 1];
        if !inner.is_empty() {
            return Some(inner.to_string());
        }
    }
    None
}

fn scan_refs(text: &str) -> Vec<(String, usize, usize)> {
    let bytes = text.as_bytes();
    let mut refs = Vec::new();
    let mut index = 0;
    while index + 1 < bytes.len() {
        if bytes[index] == b'{' && bytes[index + 1] == b'{' {
            let mut scan = index + 2;
            let mut end = None;
            while scan + 1 < bytes.len() {
                if bytes[scan] == b'}' && bytes[scan + 1] == b'}' {
                    end = Some(scan);
                    break;
                }
                if bytes[scan] == b'{' || bytes[scan] == b'}' {
                    break;
                }
                scan += 1;
            }
            if let Some(end) = end {
                refs.push((text[index + 2..end].to_string(), index, end + 2));
                index = end + 2;
                continue;
            }
        }
        index += 1;
    }
    refs
}

fn substitute(text: &str, vars: &Map<String, Value>, tokens: &HashMap<String, String>, history: bool) -> (String, Vec<String>) {
    let mut out = String::new();
    let mut unresolved: Vec<String> = Vec::new();
    let mut index = 0;
    for (inner, start, end) in scan_refs(text) {
        out.push_str(&text[index..start]);
        let trimmed = inner.trim();
        if let Some(auth_id) = parse_auth_token_var(trimmed) {
            if history {
                out.push_str("{{$auth.token(\"");
                out.push_str(&auth_id);
                out.push_str("\")}}");
            } else if let Some(token) = tokens.get(&auth_id) {
                out.push_str(token);
            } else {
                if !unresolved.contains(&trimmed.to_string()) {
                    unresolved.push(trimmed.to_string());
                }
                out.push_str(&text[start..end]);
            }
        } else if let Some(value) = vars.get(trimmed) {
            out.push_str(value.as_str().unwrap_or(""));
        } else {
            if !unresolved.contains(&trimmed.to_string()) {
                unresolved.push(trimmed.to_string());
            }
            out.push_str(&text[start..end]);
        }
        index = end;
    }
    out.push_str(&text[index..]);
    (out, unresolved)
}

async fn run_script(code: &str, vars: &serde_json::Map<String, Value>) -> Result<serde_json::Map<String, Value>, String> {
    let payload = json!({ "code": code, "variables": vars });
    let mut node_command = tokio::process::Command::new("node");
    hide_console(&mut node_command);
    let mut child = node_command
        .arg("-e")
        .arg(NODE_RUNNER)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|_| "node is not available for HTTP scripts".to_string())?;
    if let Some(mut stdin) = child.stdin.take() {
        use tokio::io::AsyncWriteExt;
        let _ = stdin.write_all(payload.to_string().as_bytes()).await;
    }
    let output = tokio::time::timeout(std::time::Duration::from_secs(30), child.wait_with_output())
        .await
        .map_err(|_| "HTTP script timed out".to_string())?
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(if err.trim().is_empty() { "HTTP script failed".to_string() } else { err.trim().to_string() });
    }
    let parsed: Value = serde_json::from_slice(&output.stdout).map_err(|error| error.to_string())?;
    if let Some(error) = parsed.get("error").and_then(Value::as_str) {
        return Err(error.to_string());
    }
    Ok(parsed.get("variables").and_then(Value::as_object).cloned().unwrap_or_default())
}

const NODE_RUNNER: &str = r#"
const fs = require('fs');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const variables = new Map(Object.entries(input.variables || {}).map(([k,v]) => [k, String(v)]));
const client = { variables: { get: (n) => variables.get(n), set: (n,v) => variables.set(n, String(v)) }, global: { set: (n,v) => variables.set(n, String(v)) }, setGlobalVariable: (n,v) => variables.set(n, String(v)), test() {}, log() {} };
try { eval(input.code); const out = {}; for (const [k,v] of variables) out[k] = v; process.stdout.write(JSON.stringify({ variables: out })); }
catch (error) { process.stdout.write(JSON.stringify({ error: String(error && error.message || error) })); process.exit(0); }
"#;

fn method(name: &str) -> reqwest::Method {
    reqwest::Method::from_bytes(name.as_bytes()).unwrap_or(reqwest::Method::GET)
}

fn env_rel(file: &str, name: &str) -> String {
    let parent = Path::new(file).parent().map(|path| path.to_string_lossy().replace('\\', "/")).unwrap_or_default();
    if parent.is_empty() || parent == "." {
        name.to_string()
    } else {
        format!("{parent}/{name}")
    }
}

fn project_of(value: Option<&Value>) -> Option<String> {
    let value = value?;
    let kind = value.get("kind").and_then(Value::as_str)?;
    let dir = value.get("dir").and_then(Value::as_str)?;
    Some(project_key(kind, dir))
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn run_error(message: &str) -> Value {
    json!({
        "ok": false, "error": message, "requestName": "", "method": "", "url": "",
        "status": null, "statusText": "", "durationMs": 0, "headers": [], "body": "",
        "bodyTruncated": false, "contentType": "", "requestBody": null, "logs": [],
        "tests": [], "scriptError": null, "unresolved": []
    })
}

fn value(id: u64, body: Value) -> ServerFrame {
    ServerFrame::Result { id, ok: true, value: Some(body), error: None }
}

fn not_ported(id: u64) -> ServerFrame {
    ServerFrame::Result { id, ok: false, value: None, error: Some("not_ported".to_string()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_and_env_roundtrip_stay_out_of_production_settings() {
        let dir = std::env::temp_dir().join(format!("pwr-http-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = HttpStore::open(dir.clone());
        assert!(!is_production_path(&store.history_path()));
        assert!(!is_production_path(&store.envs_path()));
        store.mirror_env("native\u{0}c:/proj", "http-client.env.json", &json!({ "dev": { "host": "http://127.0.0.1" } })).unwrap();
        assert_eq!(store.env_names("native\u{0}c:/proj"), vec!["dev".to_string()]);
        store.push_history("native\u{0}c:/proj", json!({ "id": "1", "url": "http://127.0.0.1" })).unwrap();
        assert_eq!(store.history("native\u{0}c:/proj").len(), 1);
        store.clear_history("native\u{0}c:/proj").unwrap();
        assert!(store.history("native\u{0}c:/proj").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn temp_project(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pwr-oauth-{}-{}", name, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_env(dir: &Path, port: u16, pass: &str) {
        let env = json!({
            "dev": {
                "host": "127.0.0.1",
                "user": "ann",
                "pass": pass,
                "Security": {
                    "Auth": {
                        "pw": {
                            "Type": "OAuth2",
                            "Grant Type": "Password",
                            "Token URL": format!("http://127.0.0.1:{}/token", port),
                            "Client ID": "cid",
                            "Username": "{{user}}",
                            "Password": "{{pass}}"
                        },
                        "cc": {
                            "Type": "OAuth2",
                            "Grant Type": "Client Credentials",
                            "Token URL": format!("http://127.0.0.1:{}/token", port),
                            "Client ID": "cid",
                            "Client Secret": "csec"
                        }
                    }
                }
            }
        });
        std::fs::write(dir.join("http-client.env.json"), env.to_string()).unwrap();
    }

    async fn run_request(store: &HttpStore, dir: &Path, content: &str, frame_id: u64) -> Value {
        let project = json!({ "kind": "native", "dir": dir.to_string_lossy() });
        let input = json!({ "file": "req.http", "content": content, "requestIndex": 0, "env": "dev" });
        let frame = ClientFrame {
            t: "call".to_string(),
            id: frame_id,
            channel: "http:run".to_string(),
            args: vec![project, input],
        };
        match invoke_in(&frame, store).await {
            ServerFrame::Result { value: Some(value), .. } => value,
            other => panic!("unexpected frame: {:?}", other),
        }
    }

    async fn write_response(half: &mut tokio::net::tcp::OwnedWriteHalf, body: &str) {
        use tokio::io::AsyncWriteExt;
        let _ = half
            .write_all(
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                )
                .as_bytes(),
            )
            .await;
    }

    async fn spawn_token_server() -> (u16, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let accepted = seen.clone();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let seen = accepted.clone();
                tokio::spawn(async move {
                    let (reader_half, mut writer_half) = stream.into_split();
                    let mut reader = tokio::io::BufReader::new(reader_half);
                    let mut line = String::new();
                    if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                        return;
                    }
                    let request_line = std::mem::take(&mut line);
                    let mut content_length = 0usize;
                    let mut auth_header = None;
                    loop {
                        line.clear();
                        if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                            break;
                        }
                        let trimmed = line.trim_end();
                        if trimmed.is_empty() {
                            break;
                        }
                        if let Some((name, value)) = trimmed.split_once(':') {
                            if name.trim().eq_ignore_ascii_case("authorization") {
                                auth_header = Some(value.trim().to_string());
                            } else if name.trim().eq_ignore_ascii_case("content-length") {
                                content_length = value.trim().parse().unwrap_or(0);
                            }
                        }
                    }
                    let mut body = vec![0u8; content_length];
                    if content_length > 0 {
                        let _ = reader.read_exact(&mut body).await;
                    }
                    let mut parts = request_line.split_whitespace();
                    let url = parts.nth(1).unwrap_or("");
                    let path = match url.split_once("://") {
                        Some((_, rest)) => rest.find('/').map(|index| &rest[index..]).unwrap_or("/"),
                        None => url,
                    };
                    if path == "/token" {
                        let mut grant_type = String::new();
                        for pair in String::from_utf8_lossy(&body).split('&') {
                            if let Some((name, value)) = pair.split_once('=') {
                                if name == "grant_type" {
                                    grant_type = value.to_string();
                                }
                            }
                        }
                        let response = match grant_type.as_str() {
                            "password" => json!({ "access_token": "tok-pw", "refresh_token": "rt1", "expires_in": 30 }).to_string(),
                            "refresh_token" => json!({ "access_token": "tok-pw-2" }).to_string(),
                            "client_credentials" => json!({ "access_token": "tok-cc" }).to_string(),
                            _ => "{}".to_string(),
                        };
                        write_response(&mut writer_half, &response).await;
                    } else if path == "/echo" {
                        if let Some(header) = auth_header {
                            seen.lock().unwrap().push(header);
                        }
                        write_response(&mut writer_half, "ok").await;
                    } else {
                        write_response(&mut writer_half, "not found").await;
                    }
                });
            }
        });
        (port, seen)
    }

    #[tokio::test]
    async fn oauth_password_token_and_refresh() {
        let dir = temp_project("pw");
        let (port, seen) = spawn_token_server().await;
        write_env(&dir, port, "pw");
        let store = HttpStore::open(dir.clone());
        let content = "GET http://127.0.0.1:{port}/echo\nAuthorization: Bearer {{$auth.token(\"pw\")}}\n"
            .replace("{port}", &port.to_string());
        let first = run_request(&store, &dir, &content, 1).await;
        assert_eq!(first.get("ok").and_then(Value::as_bool), Some(true));
        assert_eq!(first.get("unresolved").and_then(Value::as_array).map(Vec::len), Some(0));
        assert!(seen.lock().unwrap().iter().any(|header| header == "Bearer tok-pw"));
        let second = run_request(&store, &dir, &content, 2).await;
        assert_eq!(second.get("ok").and_then(Value::as_bool), Some(true));
        assert!(seen.lock().unwrap().iter().any(|header| header == "Bearer tok-pw-2"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn oauth_client_credentials_token() {
        let dir = temp_project("cc");
        let (port, seen) = spawn_token_server().await;
        write_env(&dir, port, "pw");
        let store = HttpStore::open(dir.clone());
        let content = "GET http://127.0.0.1:{port}/echo\nAuthorization: Bearer {{$auth.token(\"cc\")}}\n"
            .replace("{port}", &port.to_string());
        let result = run_request(&store, &dir, &content, 1).await;
        assert_eq!(result.get("ok").and_then(Value::as_bool), Some(true));
        assert!(seen.lock().unwrap().iter().any(|header| header == "Bearer tok-cc"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn oauth_unknown_auth_id() {
        let dir = temp_project("unknown");
        let (port, _seen) = spawn_token_server().await;
        write_env(&dir, port, "pw");
        let store = HttpStore::open(dir.clone());
        let content = "GET http://127.0.0.1:{port}/echo\nAuthorization: Bearer {{$auth.token(\"missing\")}}\n"
            .replace("{port}", &port.to_string());
        let result = run_request(&store, &dir, &content, 1).await;
        let unresolved = result.get("unresolved").and_then(Value::as_array).cloned().unwrap_or_default();
        let strings: Vec<String> = unresolved.iter().filter_map(Value::as_str).map(str::to_string).collect();
        assert!(strings.iter().any(|item| item == "OAuth2: auth config \"missing\" not found in environment"));
        assert!(strings.iter().any(|item| item == "$auth.token(\"missing\")"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn oauth_history_has_no_secrets() {
        let dir = temp_project("history");
        let (port, _seen) = spawn_token_server().await;
        write_env(&dir, port, "xpass");
        let store = HttpStore::open(dir.clone());
        assert!(!is_production_path(&store.history_path()));
        assert!(!is_production_path(&store.envs_path()));
        let production = std::env::var_os("APPDATA")
            .map(|appdata| Path::new(&appdata).join("PiWright").join("settings.json"));
        let before = production
            .as_ref()
            .and_then(|path| std::fs::metadata(path).ok())
            .map(|meta| (meta.len(), meta.modified().ok()));
        let content = "GET http://127.0.0.1:{port}/echo?t={{$auth.token(\"pw\")}}\nAuthorization: Bearer {{$auth.token(\"pw\")}}\n"
            .replace("{port}", &port.to_string());
        let _result = run_request(&store, &dir, &content, 1).await;
        let history_text = std::fs::read_to_string(store.history_path()).unwrap_or_default();
        for secret in ["tok-pw", "tok-pw-2", "tok-cc", "csec", "xpass", "rt1"] {
            assert!(!history_text.contains(secret), "history leaks {}", secret);
        }
        assert!(history_text.contains(r#"{{$auth.token(\"pw\")}}"#));
        let after = production
            .as_ref()
            .and_then(|path| std::fs::metadata(path).ok())
            .map(|meta| (meta.len(), meta.modified().ok()));
        match (before, after) {
            (Some(left), Some(right)) => assert_eq!(left, right),
            (None, None) => {}
            (None, Some(_)) => panic!("production settings were created"),
            (Some(_), None) => panic!("production settings were removed"),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
