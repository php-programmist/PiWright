use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use fancy_regex::Regex;
use serde_json::{json, Map, Value};

mod oauth;

use crate::files::resolve_inside;
use crate::rpc::frames::{ClientFrame, ServerFrame};
use crate::settings::{self, project_key};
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
        let mut map = read_map(&path);
        map.insert(project.to_string(), json!({ "variables": variables, "headers": headers }));
        settings::write_json_atomic(&path, &Value::Object(map), false).map_err(|error| error.to_string())
    }

    pub fn history(&self, project: &str) -> Vec<Value> {
        read_map(&self.history_path()).get(project).and_then(Value::as_array).cloned().unwrap_or_default()
    }

    pub fn push_history(&self, project: &str, entry: Value) -> Result<(), String> {
        let path = self.history_path();
        let mut map = read_map(&path);
        let mut list = map.get(project).and_then(Value::as_array).cloned().unwrap_or_default();
        list.insert(0, entry);
        list.truncate(50);
        map.insert(project.to_string(), Value::Array(list));
        settings::write_json_atomic(&path, &Value::Object(map), false).map_err(|error| error.to_string())
    }

    pub fn clear_history(&self, project: &str) -> Result<(), String> {
        let path = self.history_path();
        let mut map = read_map(&path);
        map.insert(project.to_string(), json!([]));
        settings::write_json_atomic(&path, &Value::Object(map), false).map_err(|error| error.to_string())
    }

    pub fn mirror_env(&self, project: &str, file: &str, body: &Value) -> Result<(), String> {
        let path = self.envs_path();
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
    let request_index = input.get("requestIndex").and_then(Value::as_u64).unwrap_or(0) as usize;
    let parsed = parse_http_file(content);
    let Some(request) = parsed.requests.get(request_index) else {
        return value(id, run_error(&format!("Request #{} not found in {}", request_index + 1, file)));
    };
    let request_name = request.name.clone().unwrap_or_else(|| format!("#{}", request_index + 1));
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
    for (name, value) in &parsed.variables {
        vars.entry(name.clone()).or_insert_with(|| Value::String(value.clone()));
    }
    let body_text = match &request.body {
        Some(BodyKind::Text(text)) => Some(text.as_str()),
        _ => None,
    };
    let request_view = json!({
        "method": request.method,
        "url": request.url,
        "headers": request.headers.iter().map(|(name, value)| json!({ "name": name, "value": value })).collect::<Vec<Value>>(),
        "body": body_text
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
        .chain(body_text)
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
        let resolved = if name.eq_ignore_ascii_case("authorization") {
            basic_auth_value(&resolved)
        } else {
            resolved
        };
        headers.push((name.clone(), resolved));
    }
    let request_body = match &request.body {
        None => None,
        Some(BodyKind::Text(text)) => {
            let (resolved, names) = substitute(text, &vars, &tokens, false);
            unresolved.extend(names);
            Some(resolved)
        }
        Some(BodyKind::File(raw)) => {
            let relative = raw.strip_prefix("./").unwrap_or(raw.as_str());
            let path = match resolve_inside(project_dir, relative) {
                Ok(path) => path,
                Err(_) => {
                    return value(
                        id,
                        run_error(&format!("Body file {}: Path escapes project root: {}", raw, relative)),
                    );
                }
            };
            match std::fs::read_to_string(&path) {
                Ok(text) => {
                    let (resolved, names) = substitute(&text, &vars, &tokens, false);
                    unresolved.extend(names);
                    Some(resolved)
                }
                Err(error) => return value(id, run_error(&format!("Body file {}: {}", raw, error))),
            }
        }
    };
    let history_url = substitute(&request.url, &vars, &tokens, true).0;
    let mut seen_names = std::collections::HashSet::new();
    unresolved.retain(|item| seen_names.insert(item.clone()));
    let started = std::time::Instant::now();
    let no_redirect = request.tags.iter().any(|tag| tag.name == "no-redirect");
    let timeout_ms = request
        .tags
        .iter()
        .find(|tag| tag.name == "timeout")
        .and_then(|tag| tag.arg.as_deref())
        .and_then(timeout_tag_ms)
        .unwrap_or(DEFAULT_TIMEOUT_MS);
    let mut client_builder = reqwest::Client::builder().timeout(std::time::Duration::from_millis(timeout_ms));
    if no_redirect {
        client_builder = client_builder.redirect(reqwest::redirect::Policy::none());
    }
    let client = match client_builder.build() {
        Ok(client) => client,
        Err(error) => return value(id, run_error(&error.to_string())),
    };
    let mut sender = client.request(method(&request.method), &url);
    for (name, value) in &headers {
        sender = sender.header(name.as_str(), value.as_str());
    }
    if request.method != "GET" && request.method != "HEAD" {
        if let Some(body) = &request_body {
            sender = sender.body(body.clone());
        }
    }
    let response = sender.send().await;
    let duration = started.elapsed().as_millis() as u64;
    let (status, body, error, response_headers, content_type, status_text) = match response {
        Ok(response) => {
            let status = response.status().as_u16();
            let status_text = response.status().canonical_reason().unwrap_or("").to_string();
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
            (Some(status), text, None, headers, content_type, status_text)
        }
        Err(error) => {
            let message = if error.is_timeout() { "Request timed out".to_string() } else { error.to_string() };
            (None, String::new(), Some(message), Vec::new(), None, String::new())
        }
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
            "statusText": status_text,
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
    if let Some(redirect) = &request.redirect {
        if let Err(error) = write_redirect(project_dir, redirect, &body) {
            return value(id, run_error(&error));
        }
    }
    let truncated = body.len() > 16 * 1024;
    let stored = if truncated { body.chars().take(16 * 1024).collect() } else { body.clone() };
    if !request.tags.iter().any(|tag| tag.name == "no-log") {
        let entry = json!({
            "id": format!("{duration}{history_url}"),
            "at": now_ms(),
            "file": file,
            "requestIndex": request_index,
            "requestName": request_name.clone(),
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
        "requestName": request_name,
        "method": request.method,
        "url": url,
        "status": status,
        "statusText": status_text,
        "durationMs": duration,
        "headers": response_headers,
        "body": stored,
        "bodyTruncated": truncated,
        "contentType": content_type.unwrap_or_default(),
        "requestBody": request_body,
        "logs": logs,
        "tests": tests,
        "scriptError": script_error,
        "unresolved": unresolved
    }))
}

const DEFAULT_TIMEOUT_MS: u64 = 60_000;

enum Section {
    Preamble,
    Headers,
    Body,
}

enum BodyKind {
    Text(String),
    File(String),
}

struct Tag {
    name: String,
    arg: Option<String>,
}

enum RedirectMode {
    Write,
    AppendNew,
    Overwrite,
}

struct Redirect {
    path: String,
    mode: RedirectMode,
}

struct ParsedRequest {
    name: Option<String>,
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    body: Option<BodyKind>,
    pre_script: Option<String>,
    post_script: Option<String>,
    redirect: Option<Redirect>,
    tags: Vec<Tag>,
}

struct ParsedFile {
    requests: Vec<ParsedRequest>,
    variables: Vec<(String, String)>,
}

struct Builder {
    name: Option<String>,
    has_request_line: bool,
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    pre_script: Option<String>,
    post_script: Option<String>,
    redirect: Option<Redirect>,
    tags: Vec<Tag>,
}

impl Builder {
    fn new() -> Self {
        Self {
            name: None,
            has_request_line: false,
            method: String::new(),
            url: String::new(),
            headers: Vec::new(),
            pre_script: None,
            post_script: None,
            redirect: None,
            tags: Vec::new(),
        }
    }
}

struct ScriptBlock {
    code: String,
    next: usize,
}

fn separator_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^#{3,}\s*(.*)$").expect("valid separator regex"))
}

fn comment_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^\s*(?://|#(?!##))\s?(.*)$").expect("valid comment regex"))
}

fn in_place_var_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^@([\w.-]+)\s*=\s*(.*)$").expect("valid in-place variable regex"))
}

fn tag_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^@([\w-]+)(?:\s+(.*))?$").expect("valid tag regex"))
}

fn name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^@name\s*=?\s*(.*)$").expect("valid name regex"))
}

fn request_line_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^([A-Za-z][A-Za-z0-9]*)[ \t]+(.+?)(?:[ \t]+HTTP/[\d.]+)?[ \t]*$").expect("valid request line regex"))
}

fn header_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^([A-Za-z0-9!#$%&'*+\-.^`|~]+)\s*:\s*(.*)$").expect("valid header regex"))
}

fn body_file_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^<\s+(\S+)\s*$").expect("valid body file regex"))
}

fn redirect_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^(>{1,2}!?)\s*(.*)$").expect("valid redirect regex"))
}

fn basic_auth_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^Basic\s+([^\s:]+)\s+([^\s]+)\s*$").expect("valid basic auth regex"))
}

fn timeout_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^(\d+(?:\.\d+)?)\s*(ms|s|m)?$").expect("valid timeout regex"))
}

fn redirect_mode(token: &str) -> RedirectMode {
    match token {
        ">>" => RedirectMode::AppendNew,
        ">>!" => RedirectMode::Overwrite,
        _ => RedirectMode::Write,
    }
}

fn tag_from_comment(text: &str, tags: &mut Vec<Tag>) {
    if let Some(caps) = tag_re().captures(text.trim()).ok().flatten() {
        let name = caps.get(1).map(|m| m.as_str().to_string()).unwrap_or_default();
        let arg = caps.get(2).map(|m| m.as_str().trim().to_string()).filter(|arg| !arg.is_empty());
        tags.push(Tag { name, arg });
    }
}

fn is_bare_url(line: &str) -> bool {
    let trimmed = line.trim();
    !trimmed.is_empty() && !trimmed.chars().any(char::is_whitespace)
}

fn is_indented_continuation(line: &str) -> bool {
    let trimmed = line.trim_start();
    trimmed.len() < line.len() && !trimmed.is_empty()
}

fn collect_script(lines: &[&str], start: usize) -> ScriptBlock {
    let first = lines[start];
    let open = first.find("{%").unwrap_or(0);
    let mut code = first[open + 2..].to_string();
    let mut index = start;
    let mut closed = code.contains("%}");
    if closed {
        let close = code.find("%}").unwrap_or(code.len());
        code.truncate(close);
    }
    while !closed && index + 1 < lines.len() {
        index += 1;
        let line = lines[index];
        match line.find("%}") {
            Some(close) => {
                code.push('\n');
                code.push_str(&line[..close]);
                closed = true;
            }
            None => {
                code.push('\n');
                code.push_str(line);
            }
        }
    }
    ScriptBlock { code: code.trim().to_string(), next: index }
}

fn finalize(builder: &mut Option<Builder>, body_lines: &mut Vec<String>, requests: &mut Vec<ParsedRequest>) {
    let taken = builder.take();
    let body_lines = std::mem::take(body_lines);
    let Some(builder) = taken else {
        return;
    };
    if !builder.has_request_line {
        return;
    }
    let body = if body_lines.is_empty() {
        None
    } else {
        match body_file_re().captures(&body_lines[0]).ok().flatten() {
            Some(caps) => Some(BodyKind::File(caps.get(1).unwrap().as_str().to_string())),
            None => Some(BodyKind::Text(body_lines.join("\n").trim_end_matches('\n').to_string())),
        }
    };
    requests.push(ParsedRequest {
        name: builder.name,
        method: builder.method,
        url: builder.url,
        headers: builder.headers,
        body,
        pre_script: builder.pre_script,
        post_script: builder.post_script,
        redirect: builder.redirect,
        tags: builder.tags,
    });
}

fn parse_body_line(current: &mut Builder, lines: &[&str], index: usize, next: &mut usize, body_lines: &mut Vec<String>) {
    let line = lines[index];
    if line.trim_start().starts_with('>') {
        if let Some(caps) = redirect_re().captures(line.trim()).ok().flatten() {
            let path = caps.get(2).map(|m| m.as_str()).unwrap_or("");
            if path.starts_with("{%") {
                let script = collect_script(lines, index);
                current.post_script = Some(script.code);
                *next = script.next + 1;
                return;
            }
            if !path.is_empty() {
                current.redirect = Some(Redirect {
                    path: path.trim().to_string(),
                    mode: redirect_mode(caps.get(1).unwrap().as_str()),
                });
                return;
            }
        }
    }
    body_lines.push(line.to_string());
}

fn parse_http_file(text: &str) -> ParsedFile {
    let lines: Vec<&str> = text.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect();
    let mut requests: Vec<ParsedRequest> = Vec::new();
    let mut variables: Vec<(String, String)> = Vec::new();
    let mut builder: Option<Builder> = None;
    let mut section = Section::Preamble;
    let mut body_lines: Vec<String> = Vec::new();
    let mut index = 0;
    while index < lines.len() {
        let line = lines[index];
        let mut next = index + 1;
        if let Some(caps) = separator_re().captures(line).ok().flatten() {
            finalize(&mut builder, &mut body_lines, &mut requests);
            section = Section::Preamble;
            let mut fresh = Builder::new();
            let raw_name = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("");
            if !raw_name.is_empty() {
                fresh.name = Some(raw_name.to_string());
            }
            builder = Some(fresh);
            index = next;
            continue;
        }
        if builder.is_none() {
            builder = Some(Builder::new());
            section = Section::Preamble;
        }
        let current = builder.as_mut().unwrap();
        match section {
            Section::Preamble => {
                if line.trim().is_empty() {
                    if current.has_request_line {
                        section = Section::Headers;
                    }
                } else if let Some(caps) = comment_re().captures(line).ok().flatten() {
                    let comment = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("");
                    if comment.starts_with('@') {
                        let name_match = name_re().captures(comment).ok().flatten();
                        let handled = match name_match {
                            Some(caps) if current.name.is_none() => {
                                let name = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("");
                                if !name.is_empty() {
                                    current.name = Some(name.to_string());
                                }
                                true
                            }
                            _ => false,
                        };
                        if !handled {
                            tag_from_comment(comment, &mut current.tags);
                        }
                    } else if current.name.is_none() {
                        current.name = if comment.is_empty() { None } else { Some(comment.to_string()) };
                    }
                } else if let Some(caps) = in_place_var_re().captures(line).ok().flatten().filter(|_| !current.has_request_line) {
                    let name = caps.get(1).unwrap().as_str().to_string();
                    let value = caps.get(2).map(|m| m.as_str().trim()).unwrap_or("").to_string();
                    variables.push((name, value));
                } else if line.contains("{%") && (line.trim_start().starts_with('<') || line.trim_start().starts_with('>')) {
                    let script = collect_script(&lines, index);
                    if line.trim_start().starts_with('>') {
                        current.post_script = Some(script.code);
                        if let Some(caps) = redirect_re().captures(line.trim()).ok().flatten() {
                            let path = caps.get(2).map(|m| m.as_str()).unwrap_or("");
                            if !path.starts_with("{%") {
                                current.redirect = Some(Redirect {
                                    path: path.trim().to_string(),
                                    mode: redirect_mode(caps.get(1).unwrap().as_str()),
                                });
                            }
                        }
                    } else {
                        current.pre_script = Some(script.code);
                    }
                    next = script.next + 1;
                } else if let Some(caps) = request_line_re().captures(line).ok().flatten().filter(|_| !current.has_request_line) {
                    current.has_request_line = true;
                    current.method = caps.get(1).unwrap().as_str().to_ascii_uppercase();
                    current.url = caps.get(2).map(|m| m.as_str().trim()).unwrap_or("").to_string();
                } else if !current.has_request_line && is_bare_url(line) {
                    current.has_request_line = true;
                    current.method = "GET".to_string();
                    current.url = line.trim().to_string();
                } else if current.has_request_line {
                    if let Some(caps) = header_re().captures(line).ok().flatten() {
                        section = Section::Headers;
                        current.headers.push((
                            caps.get(1).unwrap().as_str().to_string(),
                            caps.get(2).map(|m| m.as_str().trim()).unwrap_or("").to_string(),
                        ));
                    } else if is_indented_continuation(line) {
                        current.url.push_str(line.trim());
                    }
                }
            }
            Section::Headers => {
                if line.trim().is_empty() {
                    section = Section::Body;
                } else if let Some(caps) = header_re().captures(line).ok().flatten() {
                    current.headers.push((
                        caps.get(1).unwrap().as_str().to_string(),
                        caps.get(2).map(|m| m.as_str().trim()).unwrap_or("").to_string(),
                    ));
                } else {
                    section = Section::Body;
                    parse_body_line(current, &lines, index, &mut next, &mut body_lines);
                }
            }
            Section::Body => parse_body_line(current, &lines, index, &mut next, &mut body_lines),
        }
        index = next;
    }
    finalize(&mut builder, &mut body_lines, &mut requests);
    ParsedFile { requests, variables }
}

fn basic_auth_value(value: &str) -> String {
    let Some(caps) = basic_auth_re().captures(value).ok().flatten() else {
        return value.to_string();
    };
    let user = caps.get(1).unwrap().as_str();
    let pass = caps.get(2).unwrap().as_str();
    format!("Basic {}", STANDARD.encode(format!("{user}:{pass}")))
}

fn timeout_tag_ms(arg: &str) -> Option<u64> {
    let caps = timeout_re().captures(arg.trim()).ok().flatten()?;
    let value: f64 = caps.get(1)?.as_str().parse().ok()?;
    let millis = match caps.get(2).map(|m| m.as_str()) {
        Some("ms") => value,
        Some("m") => value * 60_000.0,
        _ => value * 1_000.0,
    };
    Some(millis as u64)
}

fn strip_dot_slash(path: &str) -> String {
    match path.strip_prefix("./") {
        Some(rest) => rest.trim_start_matches('/').to_string(),
        None => path.to_string(),
    }
}

fn write_file(path: &Path, body: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    std::fs::write(path, body).map_err(|error| error.to_string())
}

fn write_redirect(project_dir: &str, redirect: &Redirect, body: &str) -> Result<(), String> {
    let path = strip_dot_slash(&redirect.path);
    if matches!(redirect.mode, RedirectMode::AppendNew) {
        let dot = path.rfind('.').filter(|index| *index > 0);
        let (stem, ext) = match dot {
            Some(index) => (&path[..index], &path[index..]),
            None => (path.as_str(), ""),
        };
        for i in 1..1000 {
            let candidate = format!("{stem}-{i}{ext}");
            let resolved = resolve_inside(project_dir, &candidate)
                .map_err(|_| format!("Path escapes project root: {}", candidate))?;
            if resolved.exists() {
                continue;
            }
            return write_file(&resolved, body);
        }
        return Ok(());
    }
    let resolved = resolve_inside(project_dir, &path).map_err(|_| format!("Path escapes project root: {}", path))?;
    write_file(&resolved, body)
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
    fn history_and_env_roundtrip() {
        let dir = std::env::temp_dir().join(format!("pwr-http-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = HttpStore::open(dir.clone());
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

    async fn run_request_at(
        store: &HttpStore,
        dir: &Path,
        content: &str,
        request_index: u64,
        env: Option<&str>,
        frame_id: u64,
    ) -> Value {
        let project = json!({ "kind": "native", "dir": dir.to_string_lossy() });
        let input = json!({ "file": "req.http", "content": content, "requestIndex": request_index, "env": env });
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

    async fn run_request(store: &HttpStore, dir: &Path, content: &str, frame_id: u64) -> Value {
        run_request_at(store, dir, content, 0, Some("dev"), frame_id).await
    }

    async fn write_reply(
        half: &mut tokio::net::tcp::OwnedWriteHalf,
        status: u16,
        reason: &str,
        content_type: &str,
        extra: &[(&str, &str)],
        body: &str,
    ) {
        use tokio::io::AsyncWriteExt;
        let mut head = format!(
            "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n",
            status,
            reason,
            content_type,
            body.len()
        );
        for (name, value) in extra {
            head.push_str(&format!("{}: {}\r\n", name, value));
        }
        head.push_str("\r\n");
        head.push_str(body);
        let _ = half.write_all(head.as_bytes()).await;
    }

    async fn write_response(half: &mut tokio::net::tcp::OwnedWriteHalf, body: &str) {
        write_reply(half, 200, "OK", "text/plain", &[], body).await;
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
                    let mut headers: Vec<(String, String)> = Vec::new();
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
                            headers.push((name.trim().to_ascii_lowercase(), value.trim().to_string()));
                        }
                    }
                    let content_length = headers
                        .iter()
                        .find(|(name, _)| name == "content-length")
                        .and_then(|(_, value)| value.parse().ok())
                        .unwrap_or(0);
                    let mut body = vec![0u8; content_length];
                    if content_length > 0 {
                        let _ = reader.read_exact(&mut body).await;
                    }
                    let auth_header = headers
                        .iter()
                        .find(|(name, _)| name == "authorization")
                        .map(|(_, value)| value.clone());
                    if let Some(header) = &auth_header {
                        seen.lock().unwrap().push(header.clone());
                    }
                    let mut parts = request_line.split_whitespace();
                    let method_name = parts.next().unwrap_or("");
                    let url = parts.next().unwrap_or("");
                    let path = match url.split_once("://") {
                        Some((_, rest)) => rest.find('/').map(|index| &rest[index..]).unwrap_or("/"),
                        None => url,
                    };
                    let body_text = String::from_utf8_lossy(&body).to_string();
                    if path == "/token" {
                        let mut grant_type = String::new();
                        for pair in body_text.split('&') {
                            if let Some((name, value)) = pair.split_once('=') {
                                if name == "grant_type" {
                                    grant_type = value.to_string();
                                }
                            }
                        }
                        let response = match grant_type.as_str() {
                            "password" => json!({ "access_token": "tok-pw", "refresh_token": "rt1", "expires_in": 30 }).to_string(),
                            "refresh_token" => json!({ "access_token": "tok-pw-2" }).to_string(),
                            "client_credentials" if body_text.contains("client_secret=") => {
                                json!({ "access_token": "tok-cc-body" }).to_string()
                            }
                            "client_credentials" => json!({ "access_token": "tok-cc" }).to_string(),
                            _ => "{}".to_string(),
                        };
                        write_reply(&mut writer_half, 200, "OK", "application/json", &[], &response).await;
                    } else if path == "/echo" {
                        if let Some(value) = headers.iter().find(|(name, _)| name == "x-id").map(|(_, value)| value.clone()) {
                            seen.lock().unwrap().push(value);
                        }
                        write_response(&mut writer_half, "ok").await;
                    } else if path == "/inspect" {
                        let header_map: Map<String, Value> = headers
                            .iter()
                            .map(|(name, value)| (name.clone(), json!(value)))
                            .collect();
                        let response = json!({
                            "method": method_name,
                            "body": body_text,
                            "auth": auth_header.clone().unwrap_or_default(),
                            "headers": header_map
                        })
                        .to_string();
                        write_reply(&mut writer_half, 200, "OK", "application/json", &[], &response).await;
                    } else if path == "/redirect" {
                        write_reply(&mut writer_half, 302, "Found", "text/plain", &[("Location", "/target")], "").await;
                    } else if path == "/target" {
                        write_response(&mut writer_half, "target reached").await;
                    } else if path == "/slow" {
                        tokio::time::sleep(std::time::Duration::from_millis(3000)).await;
                        write_response(&mut writer_half, "slow").await;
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
            "GET http://127.0.0.1:{port}/echo\n\n> {{%\nclient.global.set('obj_id', '7'); client.test('status', () => client.assert(response.status === 200, 'bad status'));\n%}}\n"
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
        let content = "GET http://127.0.0.1:{port}/echo?t={{$auth.token(\"pw\")}}\nAuthorization: Bearer {{$auth.token(\"pw\")}}\n"
            .replace("{port}", &port.to_string());
        let _result = run_request(&store, &dir, &content, 1).await;
        let history_text = std::fs::read_to_string(store.history_path()).unwrap_or_default();
        for secret in ["tok-pw", "tok-pw-2", "tok-cc", "csec", "xpass", "rt1"] {
            assert!(!history_text.contains(secret), "history leaks {}", secret);
        }
        assert!(history_text.contains(r#"{{$auth.token(\"pw\")}}"#));
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn inspect_body(result: &Value) -> Value {
        let text = result.get("body").and_then(Value::as_str).unwrap_or("");
        serde_json::from_str(text).unwrap_or(Value::Null)
    }

    #[tokio::test]
    async fn basic_auth_converts_user_pass_to_base64() {
        let dir = temp_project("basic-auth");
        let (port, seen) = spawn_token_server().await;
        let store = HttpStore::open(dir.clone());
        let content = format!("GET http://127.0.0.1:{port}/inspect\nAuthorization: Basic ann secret\n");
        let result = run_request_at(&store, &dir, &content, 0, None, 1).await;
        assert_eq!(result["ok"], json!(true), "{result:?}");
        let expected = format!("Basic {}", STANDARD.encode("ann:secret"));
        assert_eq!(inspect_body(&result)["auth"], json!(expected));
        assert!(seen.lock().unwrap().iter().any(|value| value == &expected));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn body_from_file_is_sent() {
        let dir = temp_project("body-file");
        let (port, _seen) = spawn_token_server().await;
        std::fs::write(dir.join("body.json"), "{\"from\":\"file\"}").unwrap();
        let store = HttpStore::open(dir.clone());
        let content = format!("POST http://127.0.0.1:{port}/inspect\nContent-Type: application/json\n\n< ./body.json\n");
        let result = run_request_at(&store, &dir, &content, 0, None, 1).await;
        assert_eq!(result["ok"], json!(true), "{result:?}");
        assert_eq!(inspect_body(&result)["body"], json!("{\"from\":\"file\"}"));
        assert_eq!(result["requestBody"], json!("{\"from\":\"file\"}"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn no_redirect_tag_returns_302_and_default_follows() {
        let dir = temp_project("redirect-tag");
        let (port, _seen) = spawn_token_server().await;
        let store = HttpStore::open(dir.clone());
        let followed = run_request_at(&store, &dir, &format!("GET http://127.0.0.1:{port}/redirect\n"), 0, None, 1).await;
        assert_eq!(followed["status"], json!(200), "{followed:?}");
        assert_eq!(followed["body"], json!("target reached"));
        let manual = run_request_at(
            &store,
            &dir,
            &format!("// @no-redirect\nGET http://127.0.0.1:{port}/redirect\n"),
            0,
            None,
            2,
        )
        .await;
        assert_eq!(manual["status"], json!(302), "{manual:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn timeout_tag_aborts_slow_request() {
        let dir = temp_project("timeout-tag");
        let (port, _seen) = spawn_token_server().await;
        let store = HttpStore::open(dir.clone());
        let content = format!("# @timeout 1\nGET http://127.0.0.1:{port}/slow\n");
        let result = run_request_at(&store, &dir, &content, 0, None, 1).await;
        assert_eq!(result["ok"], json!(false), "{result:?}");
        assert_eq!(result["error"], json!("Request timed out"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn response_handler_tests_reported() {
        let dir = temp_project("handler-tests");
        let (port, _seen) = spawn_token_server().await;
        let store = HttpStore::open(dir.clone());
        let content = format!(
            "GET http://127.0.0.1:{port}/target\n\n> {{% client.test(\"ok\", () => client.assert(response.status === 200)); client.test(\"bad\", () => client.assert(false, \"nope\")) %}}\n"
        );
        let result = run_request_at(&store, &dir, &content, 0, None, 1).await;
        assert_eq!(result["ok"], json!(true), "{result:?}");
        assert_eq!(
            result["tests"],
            json!([
                { "name": "ok", "passed": true, "error": null },
                { "name": "bad", "passed": false, "error": "nope" }
            ])
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn request_index_selects_request() {
        let dir = temp_project("request-index");
        let (port, _seen) = spawn_token_server().await;
        let store = HttpStore::open(dir.clone());
        let content = format!(
            "### first\nGET http://127.0.0.1:{port}/echo\n\n### second\nGET http://127.0.0.1:{port}/target\n"
        );
        let second = run_request_at(&store, &dir, &content, 1, None, 1).await;
        assert_eq!(second["ok"], json!(true), "{second:?}");
        assert_eq!(second["requestName"], json!("second"));
        assert_eq!(second["body"], json!("target reached"));
        let missing = run_request_at(&store, &dir, &content, 5, None, 2).await;
        assert_eq!(missing["error"], json!("Request #6 not found in req.http"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn response_redirect_writes_file() {
        let dir = temp_project("redirect-write");
        let (port, _seen) = spawn_token_server().await;
        let store = HttpStore::open(dir.clone());
        let numbered = run_request_at(
            &store,
            &dir,
            &format!("GET http://127.0.0.1:{port}/target\n\n>> out/body.txt\n"),
            0,
            None,
            1,
        )
        .await;
        assert_eq!(numbered["ok"], json!(true), "{numbered:?}");
        assert_eq!(std::fs::read_to_string(dir.join("out/body-1.txt")).unwrap(), "target reached");
        let overwritten = run_request_at(
            &store,
            &dir,
            &format!("GET http://127.0.0.1:{port}/echo\n\n>>! out/body.txt\n"),
            0,
            None,
            2,
        )
        .await;
        assert_eq!(overwritten["ok"], json!(true), "{overwritten:?}");
        assert_eq!(std::fs::read_to_string(dir.join("out/body.txt")).unwrap(), "ok");
        let again = run_request_at(
            &store,
            &dir,
            &format!("GET http://127.0.0.1:{port}/echo\n\n>>! out/body.txt\n"),
            0,
            None,
            3,
        )
        .await;
        assert_eq!(again["ok"], json!(true), "{again:?}");
        assert_eq!(std::fs::read_to_string(dir.join("out/body.txt")).unwrap(), "ok");
        assert!(!dir.join("out/body-2.txt").exists());
        let first_num = run_request_at(
            &store,
            &dir,
            &format!("GET http://127.0.0.1:{port}/target\n\n>> out/num.txt\n"),
            0,
            None,
            4,
        )
        .await;
        assert_eq!(first_num["ok"], json!(true), "{first_num:?}");
        let second_num = run_request_at(
            &store,
            &dir,
            &format!("GET http://127.0.0.1:{port}/target\n\n>> out/num.txt\n"),
            0,
            None,
            5,
        )
        .await;
        assert_eq!(second_num["ok"], json!(true), "{second_num:?}");
        assert_eq!(std::fs::read_to_string(dir.join("out/num-1.txt")).unwrap(), "target reached");
        assert_eq!(std::fs::read_to_string(dir.join("out/num-2.txt")).unwrap(), "target reached");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn oauth_client_credentials_in_body_mode() {
        let dir = temp_project("cc-body");
        let (port, seen) = spawn_token_server().await;
        let env = json!({
            "dev": {
                "Security": {
                    "Auth": {
                        "cc": {
                            "Type": "OAuth2",
                            "Grant Type": "Client Credentials",
                            "Client Credentials": "in body",
                            "Token URL": format!("http://127.0.0.1:{port}/token"),
                            "Client ID": "cid",
                            "Client Secret": "csec"
                        }
                    }
                }
            }
        });
        std::fs::write(dir.join("http-client.env.json"), env.to_string()).unwrap();
        let store = HttpStore::open(dir.clone());
        let content = format!("GET http://127.0.0.1:{port}/inspect\nAuthorization: Bearer {{{{$auth.token(\"cc\")}}}}\n");
        let result = run_request(&store, &dir, &content, 1).await;
        assert_eq!(result["ok"], json!(true), "{result:?}");
        assert_eq!(inspect_body(&result)["auth"], json!("Bearer tok-cc-body"));
        assert!(!seen.lock().unwrap().iter().any(|value| value.starts_with("Basic")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn oauth_unsupported_grant_type() {
        let dir = temp_project("unsupported-grant");
        let (port, _seen) = spawn_token_server().await;
        let env = json!({
            "dev": {
                "Security": {
                    "Auth": {
                        "imp": {
                            "Type": "OAuth2",
                            "Grant Type": "Implicit",
                            "Token URL": format!("http://127.0.0.1:{port}/token"),
                            "Client ID": "cid"
                        }
                    }
                }
            }
        });
        std::fs::write(dir.join("http-client.env.json"), env.to_string()).unwrap();
        let store = HttpStore::open(dir.clone());
        let content = format!("GET http://127.0.0.1:{port}/echo\nAuthorization: Bearer {{{{$auth.token(\"imp\")}}}}\n");
        let result = run_request(&store, &dir, &content, 1).await;
        let unresolved = result.get("unresolved").and_then(Value::as_array).cloned().unwrap_or_default();
        let strings: Vec<String> = unresolved.iter().filter_map(Value::as_str).map(str::to_string).collect();
        assert!(
            strings.iter().any(|item| item == "OAuth2: unsupported grant type \"Implicit\""),
            "{strings:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn oauth_missing_token_url() {
        let dir = temp_project("missing-token-url");
        let (port, _seen) = spawn_token_server().await;
        let env = json!({
            "dev": {
                "Security": {
                    "Auth": {
                        "nourl": {
                            "Type": "OAuth2",
                            "Grant Type": "Client Credentials",
                            "Client ID": "cid",
                            "Client Secret": "csec"
                        }
                    }
                }
            }
        });
        std::fs::write(dir.join("http-client.env.json"), env.to_string()).unwrap();
        let store = HttpStore::open(dir.clone());
        let content = format!("GET http://127.0.0.1:{port}/echo\nAuthorization: Bearer {{{{$auth.token(\"nourl\")}}}}\n");
        let result = run_request(&store, &dir, &content, 1).await;
        let unresolved = result.get("unresolved").and_then(Value::as_array).cloned().unwrap_or_default();
        let strings: Vec<String> = unresolved.iter().filter_map(Value::as_str).map(str::to_string).collect();
        assert!(
            strings.iter().any(|item| item == "OAuth2: \"Token URL\" is not configured"),
            "{strings:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
