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

    fn globals_path(&self) -> PathBuf {
        self.dir.join("http-globals.json")
    }

    pub fn globals(&self, project: &str) -> (Map<String, Value>, Map<String, Value>) {
        let stored = read_map(&self.globals_path()).get(project).cloned().unwrap_or(Value::Null);
        let variables = stored.get("variables").and_then(Value::as_object).cloned().unwrap_or_default();
        let headers = stored.get("headers").and_then(Value::as_object).cloned().unwrap_or_default();
        (variables, headers)
    }

    fn set_globals(&self, project: &str, variables: &Map<String, Value>, headers: &Map<String, Value>) -> Result<(), String> {
        let path = self.globals_path();
        if is_production_path(&path) {
            return Err("settings path is protected".to_string());
        }
        let mut map = read_map(&path);
        map.insert(project.to_string(), json!({ "variables": variables, "headers": headers }));
        settings::write_json_atomic(&path, &Value::Object(map), false).map_err(|error| error.to_string())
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
    let env_object = env.as_object().cloned().unwrap_or_default();
    let (mut globals, mut global_headers) = store.globals(&key);
    for (name, value) in &globals {
        vars.insert(name.clone(), value.clone());
    }
    let request_view = json!({
        "method": request.method,
        "url": request.url,
        "headers": request.headers.iter().map(|(name, value)| json!({ "name": name, "value": value })).collect::<Vec<Value>>(),
        "body": request.body
    });
    let mut logs: Vec<Value> = Vec::new();
    let mut tests: Vec<Value> = Vec::new();
    let mut script_error: Option<String> = None;
    if let Some(code) = request.pre_script.as_deref() {
        let context = ScriptContext {
            variables: vars.clone(),
            env_vars: env_object.clone(),
            globals: globals.clone(),
            global_headers: global_headers.clone(),
            request_vars: Map::new(),
            response: None,
            request: Some(request_view.clone()),
        };
        match run_script(code, &context).await {
            Ok(outcome) => {
                for (name, value) in outcome.variables {
                    vars.insert(name, value);
                }
                for (name, value) in outcome.request_vars {
                    vars.insert(name, value);
                }
                globals = outcome.globals;
                global_headers = outcome.global_headers;
                logs.extend(outcome.logs);
                tests.extend(outcome.tests);
                script_error = outcome.error.clone();
                let _ = store.set_globals(&key, &globals, &global_headers);
                if let Some(error) = outcome.error {
                    return value(id, run_error(&error));
                }
            }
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
    let (status, body, error, response_headers, content_type) = match response {
        Ok(response) => {
            let status = response.status().as_u16();
            let mut headers = Vec::new();
            let mut content_type = None;
            for (name, value) in response.headers() {
                let value = value.to_str().unwrap_or("").to_string();
                if name.as_str().eq_ignore_ascii_case("content-type") {
                    content_type = Some(value.clone());
                }
                headers.push(json!({ "name": name.as_str().to_string(), "value": value }));
            }
            let text = response.text().await.unwrap_or_default();
            (Some(status), text, None, headers, content_type)
        }
        Err(error) => (None, String::new(), Some(error.to_string()), Vec::new(), None),
    };
    if let Some(code) = request.post_script.as_deref() {
        let body_view = serde_json::from_str::<Value>(&body).unwrap_or(Value::String(body.clone()));
        let content_type_view = content_type.as_deref().map(|raw| {
            let mut parts = raw.split(';');
            let mime = parts.next().unwrap_or("").trim().to_string();
            let charset = parts.filter_map(|part| part.trim().strip_prefix("charset=")).next().map(str::to_string);
            json!({ "mimeType": mime, "charset": charset })
        });
        let response_view = json!({
            "body": body_view,
            "status": status,
            "statusText": "",
            "headers": response_headers,
            "contentType": content_type_view.unwrap_or_else(|| json!({ "mimeType": null, "charset": null }))
        });
        let context = ScriptContext {
            variables: vars.clone(),
            env_vars: env_object.clone(),
            globals: globals.clone(),
            global_headers: global_headers.clone(),
            request_vars: Map::new(),
            response: Some(response_view),
            request: Some(request_view.clone()),
        };
        match run_script(code, &context).await {
            Ok(outcome) => {
                for (name, value) in outcome.variables {
                    vars.insert(name, value);
                }
                for (name, value) in outcome.request_vars {
                    vars.insert(name, value);
                }
                globals = outcome.globals;
                global_headers = outcome.global_headers;
                logs.extend(outcome.logs);
                tests.extend(outcome.tests);
                script_error = outcome.error;
            }
            Err(error) => script_error = Some(error),
        }
        let _ = store.set_globals(&key, &globals, &global_headers);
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
        "headers": response_headers,
        "body": stored,
        "bodyTruncated": truncated,
        "contentType": content_type.unwrap_or_default(),
        "requestBody": request.body,
        "logs": logs,
        "tests": tests,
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

struct ScriptContext {
    variables: Map<String, Value>,
    env_vars: Map<String, Value>,
    globals: Map<String, Value>,
    global_headers: Map<String, Value>,
    request_vars: Map<String, Value>,
    response: Option<Value>,
    request: Option<Value>,
}

struct ScriptOutcome {
    variables: Map<String, Value>,
    globals: Map<String, Value>,
    global_headers: Map<String, Value>,
    request_vars: Map<String, Value>,
    logs: Vec<Value>,
    tests: Vec<Value>,
    #[allow(dead_code)]
    exited: bool,
    error: Option<String>,
}

fn object_field(parsed: &Value, field: &str) -> Map<String, Value> {
    parsed.get(field).and_then(Value::as_object).cloned().unwrap_or_default()
}

fn array_field(parsed: &Value, field: &str) -> Vec<Value> {
    parsed.get(field).and_then(Value::as_array).cloned().unwrap_or_default()
}

async fn run_script(code: &str, context: &ScriptContext) -> Result<ScriptOutcome, String> {
    let payload = json!({
        "code": code,
        "variables": context.variables,
        "envVars": context.env_vars,
        "globals": context.globals,
        "globalHeaders": context.global_headers,
        "requestVars": context.request_vars,
        "response": context.response,
        "request": context.request
    });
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
    Ok(ScriptOutcome {
        variables: object_field(&parsed, "variables"),
        globals: object_field(&parsed, "globals"),
        global_headers: object_field(&parsed, "globalHeaders"),
        request_vars: object_field(&parsed, "requestVars"),
        logs: array_field(&parsed, "logs"),
        tests: array_field(&parsed, "tests"),
        exited: parsed.get("exited").and_then(Value::as_bool).unwrap_or(false),
        error: parsed.get("error").and_then(Value::as_str).map(str::to_string),
    })
}

const NODE_RUNNER: &str = r#"
const fs = require('fs');
const nodeCrypto = require('crypto');
const vm = require('vm');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const variables = new Map(Object.entries(input.variables || {}).map(([k, v]) => [k, String(v)]));
const envVars = Object.fromEntries(Object.entries(input.envVars || {}).map(([k, v]) => [k, String(v)]));
const globals = Object.assign({}, input.globals || {});
const globalHeaders = Object.assign({}, input.globalHeaders || {});
const requestVars = Object.assign({}, input.requestVars || {});
class ScriptExit extends Error {}
const logs = [];
const tests = [];
const scopeGet = (map, name) => { const value = map[name]; return value === undefined || value === null ? undefined : String(value); };
const headerValue = (list, name) => { const lower = String(name).toLowerCase(); const found = (list || []).find((h) => String(h.name).toLowerCase() === lower); return found === undefined ? null : found.value; };
const headerValues = (list, name) => { const lower = String(name).toLowerCase(); return (list || []).filter((h) => String(h.name).toLowerCase() === lower).map((h) => h.value); };
const client = {
  log: (...args) => { logs.push(args.map((a) => String(a)).join(' ')); },
  assert: (condition, message) => { if (!condition) throw new Error(message || 'Assertion failed'); },
  test: (name, fn) => { try { fn(); tests.push({ name, passed: true, error: null }); } catch (err) { tests.push({ name, passed: false, error: err instanceof Error ? err.message : String(err) }); } },
  exit: () => { throw new ScriptExit('exit'); },
  variables: {
    environment: { get: (name) => scopeGet(envVars, name) },
    global: { get: (name) => scopeGet(globals, name) },
    file: { get: (name) => { const value = variables.get(name); return value === undefined ? undefined : value; } },
    request: { get: (name) => scopeGet(requestVars, name) },
    set: (name, value) => { variables.set(name, String(value)); }
  },
  global: {
    set: (name, value) => { globals[name] = String(value); },
    get: (name) => globals[name],
    clear: (name) => { delete globals[name]; },
    clearAll: () => { for (const key of Object.keys(globals)) delete globals[key]; },
    isEmpty: () => Object.keys(globals).length === 0,
    headers: {
      set: (name, value) => { if (value === null) delete globalHeaders[name]; else globalHeaders[name] = String(value); },
      clear: (name) => { delete globalHeaders[name]; }
    }
  }
};
const rawRequest = input.request === undefined ? null : input.request;
const request = rawRequest === null ? null : {
  method: rawRequest.method,
  url: () => rawRequest.url || '',
  headers: { valueOf: (name) => headerValue(rawRequest.headers, name) },
  body: { tryGetSubstituted: () => (rawRequest.body === null || rawRequest.body === undefined ? '' : rawRequest.body) },
  variables: { set: (name, value) => { requestVars[name] = String(value); variables.set(name, String(value)); }, get: (name) => scopeGet(requestVars, name) },
  environment: { get: (name) => scopeGet(envVars, name) }
};
const rawResponse = input.response === undefined ? null : input.response;
const response = rawResponse === null ? null : {
  body: rawResponse.body,
  status: rawResponse.status,
  statusText: rawResponse.statusText,
  headers: { valueOf: (name) => headerValue(rawResponse.headers, name), valuesOf: (name) => headerValues(rawResponse.headers, name) },
  contentType: rawResponse.contentType
};
function digestStage(buffer) { return { toHex: () => buffer.toString('hex'), toBase64: () => buffer.toString('base64') }; }
function updateStage(hash) { const stage = { updateWithText: (text) => { hash.update(text, 'utf8'); return stage; }, updateWithHex: (hex) => { hash.update(Buffer.from(hex, 'hex')); return stage; }, digest: () => digestStage(hash.digest()) }; return stage; }
function withSecret(kind, algorithm) {
  if (kind === 'hash') return updateStage(nodeCrypto.createHash(algorithm));
  return {
    withTextSecret: (secret) => updateStage(nodeCrypto.createHmac(algorithm, Buffer.from(secret, 'utf8'))),
    withHexSecret: (hex) => updateStage(nodeCrypto.createHmac(algorithm, Buffer.from(hex, 'hex')))
  };
}
const cryptoApi = {};
const hmacApi = {};
for (const algorithm of ['sha1', 'sha256', 'sha512', 'md5']) {
  hmacApi[algorithm] = () => withSecret('hmac', algorithm);
  cryptoApi[algorithm] = () => withSecret('hash', algorithm);
}
cryptoApi.hmac = hmacApi;
const pick = (alphabet, length) => Array.from({ length }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
const sandbox = {
  client,
  request,
  response,
  crypto: cryptoApi,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  setTimeout,
  clearTimeout,
  $uuid: nodeCrypto.randomUUID(),
  $timestamp: String(Math.floor(Date.now() / 1000)),
  $isoTimestamp: new Date().toISOString(),
  $randomInt: String(Math.floor(Math.random() * 1001)),
  $random: {
    uuid: () => nodeCrypto.randomUUID(),
    integer: (from, to) => Math.floor(from + Math.random() * (to - from + 1)),
    float: (from, to) => from + Math.random() * (to - from),
    alphabetic: (length) => pick('abcdefghijklmnopqrstuvwxyz', length),
    alphanumeric: (length) => pick('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', length),
    hexadecimal: (length) => pick('0123456789abcdef', length),
    email: () => 'user' + Math.floor(Math.random() * 1000) + '@example.com'
  },
  $env: new Proxy({}, { get: (_target, name) => scopeGet(envVars, String(name)) })
};
(async () => {
  let error = null;
  let exited = false;
  try {
    const context = vm.createContext(sandbox);
    const script = new vm.Script(`(async () => {\n${input.code}\n})()`, { filename: 'http-handler.js' });
    const promise = script.runInContext(context, { timeout: 5000 });
    await Promise.race([promise, new Promise((_resolve, reject) => { const timer = setTimeout(() => reject(new Error('Script timed out')), 25000); if (timer.unref) timer.unref(); })]);
  } catch (err) {
    if (err instanceof ScriptExit) { exited = true; } else { error = String((err && err.message) || err); }
  }
  const outVars = {};
  for (const [k, v] of variables) outVars[k] = v;
  process.stdout.write(JSON.stringify({ variables: outVars, globals, globalHeaders, requestVars, logs, tests, exited, error }));
})();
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
                    let mut x_id = None;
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
                            } else if name.trim().eq_ignore_ascii_case("x-id") {
                                x_id = Some(value.trim().to_string());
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
                        if let Some(value) = x_id {
                            seen.lock().unwrap().push(value);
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

    fn empty_ctx() -> ScriptContext {
        ScriptContext {
            variables: Map::new(),
            env_vars: Map::new(),
            globals: Map::new(),
            global_headers: Map::new(),
            request_vars: Map::new(),
            response: None,
            request: None,
        }
    }

    fn response_ctx() -> ScriptContext {
        ScriptContext {
            response: Some(json!({
                "body": json!({ "id": 7 }),
                "status": 200,
                "statusText": "",
                "headers": [{ "name": "X-Tok", "value": "abc" }, { "name": "Set-Cookie", "value": "a=1" }, { "name": "Set-Cookie", "value": "b=2" }],
                "contentType": { "mimeType": "application/json", "charset": null }
            })),
            ..empty_ctx()
        }
    }

    fn string_vars(map: &Map<String, Value>) -> Vec<String> {
        map.iter().map(|(key, value)| format!("{key}={}", value.as_str().unwrap_or(""))).collect()
    }

    #[tokio::test]
    async fn script_global_set_response_access_and_logs() {
        let outcome = run_script(
            "client.global.set('id', response.body.id); client.log('status', response.status); client.test('tok', () => client.assert(response.headers.valueOf('x-tok') === 'abc', 'bad token'));",
            &response_ctx(),
        )
        .await
        .expect("run");
        assert_eq!(outcome.error, None);
        assert_eq!(string_vars(&outcome.globals), vec!["id=7".to_string()]);
        assert_eq!(outcome.logs, vec![json!("status 200")]);
        assert_eq!(outcome.tests[0], json!({ "name": "tok", "passed": true, "error": null }));
        assert_eq!(outcome.tests.len(), 1);
    }

    #[tokio::test]
    async fn script_test_collects_pass_and_fail() {
        let outcome = run_script(
            "client.test('ok', () => client.assert(1 === 1)); client.test('bad', () => client.assert(false, 'nope'));",
            &empty_ctx(),
        )
        .await
        .expect("run");
        assert_eq!(outcome.error, None);
        assert_eq!(
            outcome.tests,
            vec![
                json!({ "name": "ok", "passed": true, "error": null }),
                json!({ "name": "bad", "passed": false, "error": "nope" })
            ]
        );
    }

    #[tokio::test]
    async fn script_pre_request_variables_and_views() {
        let context = ScriptContext {
            env_vars: Map::from_iter([("region".to_string(), json!("eu"))]),
            request: Some(json!({ "method": "GET", "url": "http://x/y", "headers": [{ "name": "A", "value": "1" }], "body": null })),
            ..empty_ctx()
        };
        let outcome = run_script(
            "request.variables.set('sig', 'abc'); client.assert(request.environment.get('region') === 'eu'); client.assert(request.headers.valueOf('a') === '1'); client.assert(request.url() === 'http://x/y'); client.assert(request.variables.get('sig') === 'abc');",
            &context,
        )
        .await
        .expect("run");
        assert_eq!(outcome.error, None, "tests: {:?}", outcome.tests);
        assert_eq!(string_vars(&outcome.request_vars), vec!["sig=abc".to_string()]);
        assert_eq!(string_vars(&outcome.variables), vec!["sig=abc".to_string()]);
    }

    #[tokio::test]
    async fn script_crypto_hmac_and_hash() {
        let outcome = run_script(
            "client.global.set('h', crypto.hmac.sha256().withTextSecret('key').updateWithText('msg').digest().toHex()); client.global.set('b', crypto.sha256().updateWithText('msg').digest().toBase64());",
            &empty_ctx(),
        )
        .await
        .expect("run");
        assert_eq!(outcome.error, None);
        assert_eq!(outcome.globals["h"], json!("2d93cbc1be167bcb1637a4a23cbff01a7878f0c50ee833954ea5221bb1b8c628"));
        assert_eq!(outcome.globals["b"], json!("5GsyAWXuyR5jRPoQNA1bMggwTWytKdDVrtGEZtHZ2A4="));
    }

    #[tokio::test]
    async fn script_dynamic_vars_and_sleep() {
        let outcome = run_script(
            "client.assert(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test($uuid)); client.assert(Number($randomInt) >= 0 && Number($randomInt) <= 1000); client.assert(Number($timestamp) > 1700000000); client.assert($random.integer(10, 12) >= 10 && $random.integer(10, 12) <= 12); client.assert(/^[a-z]{5}$/.test($random.alphabetic(5))); client.assert($env.region === 'eu'); await sleep(10); client.global.set('ok', '1');",
            &ScriptContext { env_vars: Map::from_iter([("region".to_string(), json!("eu"))]), ..empty_ctx() },
        )
        .await
        .expect("run");
        assert_eq!(outcome.error, None);
        assert_eq!(string_vars(&outcome.globals), vec!["ok=1".to_string()]);
    }

    #[tokio::test]
    async fn script_exit_stops_without_error() {
        let outcome = run_script("client.global.set('before', '1'); client.exit(); client.global.set('after', '2');", &empty_ctx()).await.expect("run");
        assert_eq!(outcome.error, None);
        assert!(outcome.exited);
        assert_eq!(string_vars(&outcome.globals), vec!["before=1".to_string()]);
    }

    #[tokio::test]
    async fn script_syntax_error_reported() {
        let outcome = run_script("const ;", &empty_ctx()).await.expect("run");
        assert!(outcome.error.is_some(), "syntax error must be reported");
        assert!(!outcome.exited);
    }

    #[tokio::test]
    async fn script_globals_persist_across_runs_and_feed_substitution() {
        let dir = temp_project("script-chain");
        let (port, seen) = spawn_token_server().await;
        write_env(&dir, port, "pw");
        let store = HttpStore::open(dir.clone());
        let first_content = format!(
            "GET http://127.0.0.1:{port}/echo\n{{%\n%}}\n\n{{%\nclient.global.set('obj_id', '7'); client.test('status', () => client.assert(response.status === 200, 'bad status'));\n%}}\n"
        );
        let first = run_request(&store, &dir, &first_content, 1).await;
        assert_eq!(first["ok"], json!(true), "{first:?}");
        assert_eq!(first["tests"], json!([{ "name": "status", "passed": true, "error": null }]));
        assert_eq!(first["logs"], json!([]));
        assert_eq!(first["body"], json!("ok"));
        let second_content = format!("GET http://127.0.0.1:{port}/echo\nX-Id: {{{{obj_id}}}}\n");
        let second = run_request(&store, &dir, &second_content, 2).await;
        assert_eq!(second["ok"], json!(true), "{second:?}");
        assert_eq!(second["unresolved"], json!([]));
        assert!(seen.lock().unwrap().iter().any(|value| value == "7"), "chained header must arrive: {:?}", seen.lock().unwrap());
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
