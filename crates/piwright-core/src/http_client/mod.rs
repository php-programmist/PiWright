use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::rpc::frames::{ClientFrame, ServerFrame};
use crate::settings::{self, is_production_path, project_key};
use crate::window_state::user_data_dir;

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
    let mut vars = env_vars(store, &key, env_name);
    let mut script_error = None;
    if let Some(code) = request.pre_script {
        match run_script(&code, &vars).await {
            Ok(next) => vars = next,
            Err(error) => return value(id, run_error(&error)),
        }
    }
    let url = subst(&request.url, &vars);
    let started = std::time::Instant::now();
    let response = reqwest::Client::new().request(method(&request.method), &url).send().await;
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
            "id": format!("{duration}{url}"),
            "at": now_ms(),
            "file": file,
            "requestIndex": input.get("requestIndex").and_then(Value::as_u64).unwrap_or(0),
            "requestName": request.name,
            "method": request.method,
            "url": url,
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
        "unresolved": unresolved(&request.url, &vars)
    }))
}

struct ParsedRequest {
    name: String,
    method: String,
    url: String,
    body: Option<String>,
    pre_script: Option<String>,
    post_script: Option<String>,
    no_log: bool,
}

fn first_request(content: &str) -> Option<ParsedRequest> {
    let mut name = String::new();
    let mut method = None;
    let mut url = None;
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
        } else if line.is_empty() {
            in_body = true;
        } else if in_body {
            body.push_str(line);
            body.push('\n');
        }
    }
    Some(ParsedRequest {
        name,
        method: method?,
        url: url?,
        body: if body.is_empty() { None } else { Some(body) },
        pre_script: scripts.first().cloned(),
        post_script: scripts.get(1).cloned(),
        no_log,
    })
}

fn env_vars(store: &HttpStore, project: &str, env_name: Option<&str>) -> serde_json::Map<String, Value> {
    let Some(name) = env_name else {
        return serde_json::Map::new();
    };
    let mut out = serde_json::Map::new();
    let Some(project_map) = read_map(&store.envs_path()).get(project).and_then(Value::as_object).cloned() else {
        return out;
    };
    for body in project_map.values() {
        if let Some(env) = body.get(name).and_then(Value::as_object) {
            for (key, value) in env {
                out.insert(key.clone(), value.clone());
            }
        }
    }
    out
}

fn subst(text: &str, vars: &serde_json::Map<String, Value>) -> String {
    let mut out = text.to_string();
    for (key, value) in vars {
        let replacement = value.as_str().unwrap_or("");
        out = out.replace(&format!("{{{{{key}}}}}"), replacement);
    }
    out
}

fn unresolved(text: &str, vars: &serde_json::Map<String, Value>) -> Vec<String> {
    let rendered = subst(text, vars);
    if rendered.contains("$auth.token") {
        vec!["$auth.token".to_string()]
    } else {
        Vec::new()
    }
}

async fn run_script(code: &str, vars: &serde_json::Map<String, Value>) -> Result<serde_json::Map<String, Value>, String> {
    let payload = json!({ "code": code, "variables": vars });
    let mut child = tokio::process::Command::new("node")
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

fn now_ms() -> u64 {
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
}
