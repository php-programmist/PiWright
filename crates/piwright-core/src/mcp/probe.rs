use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Map, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

use crate::deploy::{lookup_server, resolve_auth};
use crate::files::FileHub;
use crate::git::exec::{body, fail, project_of, Project, INVALID_REQUEST};
use crate::pi::ssh::{
    login_shell_command, remote_command, ssh_exec_stdio, ssh_stdio_override, ProbeStdio, SshServer,
};
use crate::pi::wsl::{build_wsl_bash_command, build_wsl_spawn_args};
use crate::rpc::frames::ServerFrame;
use crate::secrets;
use crate::settings;
use crate::win_spawn::hide_console;
use crate::window_state;

use super::{
    mcp_file, scope_of, ssh_mcp_file, ssh_open, ssh_read_json, ssh_server_id, strip_wsl_unc, wsl_distro, Scope,
};

pub async fn probe(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"toolCount": 0, "serverError": null})),
    };
    let scope = match scope_of(args) {
        Some(scope) => scope,
        None => return fail(id, INVALID_REQUEST, json!({"toolCount": 0, "serverError": null})),
    };
    let name = match args.get(2).and_then(Value::as_str) {
        Some(name) => name,
        None => return fail(id, INVALID_REQUEST, json!({"toolCount": 0, "serverError": null})),
    };
    let not_found = json!({"toolCount": 0, "serverError": null});
    if project.kind == "ssh" {
        if let Err(error) = ssh_server_id(&project) {
            return fail(id, &error, not_found);
        }
    }
    let config = match load_config(&project, scope, name, hub).await {
        Ok(Some(config)) => config,
        Ok(None) => return fail(id, "Server not found", not_found),
        Err(error) => return fail(id, &error, not_found),
    };
    let url = config.get("url").and_then(Value::as_str).filter(|url| !url.is_empty());
    if url.is_some() {
        return body(id, probe_http(&config, timeout_ms()).await);
    }
    let command = config.get("command").and_then(Value::as_str).filter(|command| !command.is_empty());
    match command {
        Some(command) => {
            if project.kind == "ssh" {
                return body(id, probe_stdio_ssh(&project, command, &config, timeout_ms()).await);
            }
            body(id, probe_stdio(&project, command, &config, timeout_ms()).await)
        }
        None => fail(id, "Server has neither command nor url", not_found),
    }
}

async fn load_config(
    project: &Project,
    scope: Scope,
    name: &str,
    hub: &FileHub,
) -> Result<Option<Map<String, Value>>, String> {
    if project.kind == "ssh" {
        let file = ssh_mcp_file(project, scope).await?;
        let server_id = ssh_server_id(project)?;
        let mut fs = ssh_open(hub, &server_id).await?;
        let Some(doc) = ssh_read_json(&mut fs, &file).await else {
            return Ok(None);
        };
        return Ok(doc
            .get("mcpServers")
            .and_then(Value::as_object)
            .and_then(|servers| servers.get(name))
            .and_then(Value::as_object)
            .cloned());
    }
    let Some(file) = mcp_file(project, scope).await else {
        return Ok(None);
    };
    let Some(doc) = std::fs::read_to_string(file)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
    else {
        return Ok(None);
    };
    Ok(doc
        .get("mcpServers")
        .and_then(Value::as_object)
        .and_then(|servers| servers.get(name))
        .and_then(Value::as_object)
        .cloned())
}

fn timeout_ms() -> u64 {
    std::env::var("PIWRIGHT_MCP_PROBE_TIMEOUT_MS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(10_000)
}

async fn probe_stdio(project: &Project, command: &str, config: &Map<String, Value>, timeout_ms: u64) -> Value {
    let args: Vec<String> = config
        .get("args")
        .and_then(Value::as_array)
        .map(|args| args.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    let env: Vec<(String, String)> = string_pairs(config.get("env"));
    let mut child_command = if project.kind == "wsl" {
        let bash = build_wsl_bash_command(if env.is_empty() { None } else { Some(&env) }, command, &args);
        let mut command = Command::new("wsl.exe");
        hide_console(&mut command);
        command.args(build_wsl_spawn_args(
            &wsl_distro(project).unwrap_or_default(),
            strip_wsl_unc(&project.dir).as_deref(),
            &bash,
        ));
        command
    } else {
        let mut command = Command::new(command);
        hide_console(&mut command);
        command.args(&args);
        if !env.is_empty() {
            command.envs(env);
        }
        if let Some(cwd) = config.get("cwd").and_then(Value::as_str).filter(|cwd| !cwd.is_empty()) {
            command.current_dir(cwd);
        }
        command
    };
    child_command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = match child_command.spawn() {
        Ok(child) => child,
        Err(error) => return json!({"ok": false, "error": error.to_string(), "toolCount": 0, "serverError": null}),
    };
    let mut stdin = child.stdin.take().expect("stdin piped");
    let stdout = child.stdout.take().expect("stdout piped");
    let stderr = child.stderr.take().expect("stderr piped");

    let (lines_tx, mut lines_rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if lines_tx.send(line.clone()).is_err() {
                        break;
                    }
                }
            }
        }
    });

    let stderr_tail = Arc::new(Mutex::new(String::new()));
    {
        let tail = Arc::clone(&stderr_tail);
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr);
            let mut chunk = [0_u8; 4096];
            loop {
                match reader.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(count) => {
                        let mut tail = tail.lock().unwrap();
                        tail.push_str(&String::from_utf8_lossy(&chunk[..count]));
                        let chars = tail.chars().count();
                        if chars > 400 {
                            *tail = tail.chars().skip(chars - 400).collect();
                        }
                    }
                }
            }
        });
    }

    write_line(&mut stdin, &initialize_payload()).await;
    let deadline = tokio::time::sleep(Duration::from_millis(timeout_ms));
    tokio::pin!(deadline);
    let mut stdout_open = true;
    loop {
        tokio::select! {
            line = lines_rx.recv(), if stdout_open => {
                let line = match line {
                    Some(line) => line,
                    None => {
                        stdout_open = false;
                        continue;
                    }
                };
                let parsed = match serde_json::from_str::<Value>(line.trim()) {
                    Ok(parsed) => parsed,
                    Err(_) => continue,
                };
                match parsed.get("id").and_then(Value::as_u64) {
                    Some(1) => {
                        if let Some(message) = rpc_error_message(&parsed) {
                            return json!({"ok": false, "error": message, "toolCount": 0, "serverError": null});
                        }
                        write_line(&mut stdin, &json!({"jsonrpc": "2.0", "method": "notifications/initialized"})).await;
                        write_line(&mut stdin, &json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})).await;
                    }
                    Some(2) => {
                        if let Some(message) = rpc_error_message(&parsed) {
                            return json!({"ok": true, "error": null, "toolCount": 0, "serverError": message});
                        }
                        return json!({"ok": true, "error": null, "toolCount": tool_count(parsed.get("result").unwrap_or(&Value::Null)), "serverError": null});
                    }
                    _ => {}
                }
            }
            status = child.wait() => {
                let code = status
                    .ok()
                    .and_then(|status| status.code())
                    .map(|code| code.to_string())
                    .unwrap_or_else(|| "?".to_string());
                return json!({"ok": false, "error": format!("server exited (code {code})"), "toolCount": 0, "serverError": stderr_tail_of(&stderr_tail)});
            }
            _ = &mut deadline => {
                let _ = child.kill().await;
                return json!({"ok": false, "error": format!("timed out after {}s", timeout_ms / 1000), "toolCount": 0, "serverError": stderr_tail_of(&stderr_tail)});
            }
        }
    }
}

async fn probe_stdio_ssh(project: &Project, command: &str, config: &Map<String, Value>, timeout_ms: u64) -> Value {
    let args: Vec<String> = config
        .get("args")
        .and_then(Value::as_array)
        .map(|args| args.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    let env: Vec<(String, String)> = string_pairs(config.get("env"));
    let inner = build_wsl_bash_command(if env.is_empty() { None } else { Some(&env) }, command, &args);
    let cwd = config
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|cwd| !cwd.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| project.dir.clone());
    let remote = login_shell_command(&remote_command(&inner, Some(&cwd)));
    let mut io = match open_probe_stdio(project, &remote).await {
        Ok(io) => io,
        Err(error) => return json!({"ok": false, "error": error, "toolCount": 0, "serverError": null}),
    };
    ssh_handshake(&mut io, timeout_ms).await
}

async fn open_probe_stdio(project: &Project, command: &str) -> Result<Box<dyn ProbeStdio>, String> {
    if let Some(hook) = ssh_stdio_override() {
        return hook(command.to_string()).await;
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
    ssh_exec_stdio(&server, auth, &known_hosts, command)
        .await
        .map(|io| Box::new(io) as Box<dyn ProbeStdio>)
}

async fn ssh_handshake(io: &mut Box<dyn ProbeStdio>, timeout_ms: u64) -> Value {
    write_io_line(io, &initialize_payload()).await;
    let deadline = tokio::time::sleep(Duration::from_millis(timeout_ms));
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            line = io.next_line() => {
                let line = match line {
                    Ok(Some(line)) => line,
                    Ok(None) | Err(_) => {
                        let code = io
                            .exit_code()
                            .map(|code| code.to_string())
                            .unwrap_or_else(|| "?".to_string());
                        return json!({"ok": false, "error": format!("server exited (code {code})"), "toolCount": 0, "serverError": stderr_tail_str(&io.stderr_tail())});
                    }
                };
                let parsed = match serde_json::from_str::<Value>(line.trim()) {
                    Ok(parsed) => parsed,
                    Err(_) => continue,
                };
                match parsed.get("id").and_then(Value::as_u64) {
                    Some(1) => {
                        if let Some(message) = rpc_error_message(&parsed) {
                            return json!({"ok": false, "error": message, "toolCount": 0, "serverError": null});
                        }
                        write_io_line(io, &json!({"jsonrpc": "2.0", "method": "notifications/initialized"})).await;
                        write_io_line(io, &json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})).await;
                    }
                    Some(2) => {
                        if let Some(message) = rpc_error_message(&parsed) {
                            return json!({"ok": true, "error": null, "toolCount": 0, "serverError": message});
                        }
                        return json!({"ok": true, "error": null, "toolCount": tool_count(parsed.get("result").unwrap_or(&Value::Null)), "serverError": null});
                    }
                    _ => {}
                }
            }
            _ = &mut deadline => {
                return json!({"ok": false, "error": format!("timed out after {}s", timeout_ms / 1000), "toolCount": 0, "serverError": stderr_tail_str(&io.stderr_tail())});
            }
        }
    }
}

async fn write_io_line(io: &mut Box<dyn ProbeStdio>, payload: &Value) {
    let _ = io.send_line(&payload.to_string()).await;
}

fn stderr_tail_str(text: &str) -> Option<String> {
    let chars = text.chars().count();
    if chars == 0 {
        return None;
    }
    Some(text.chars().skip(chars.saturating_sub(200)).collect())
}

fn initialize_payload() -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": {"name": "piwright", "version": "0.1.0"}
        }
    })
}

async fn write_line(stdin: &mut tokio::process::ChildStdin, payload: &Value) {
    let _ = stdin.write_all(format!("{}\n", payload).as_bytes()).await;
    let _ = stdin.flush().await;
}

fn string_pairs(value: Option<&Value>) -> Vec<(String, String)> {
    value
        .and_then(Value::as_object)
        .map(|map| {
            map.iter()
                .filter_map(|(key, value)| value.as_str().map(|text| (key.clone(), text.to_string())))
                .collect()
        })
        .unwrap_or_default()
}

fn rpc_error_message(parsed: &Value) -> Option<String> {
    let error = parsed.get("error").filter(|error| error.is_object())?;
    Some(error.get("message").and_then(Value::as_str).unwrap_or("error").to_string())
}

fn tool_count(result: &Value) -> usize {
    result
        .get("tools")
        .and_then(Value::as_array)
        .map(|tools| tools.iter().filter(|tool| tool.is_object()).count())
        .unwrap_or(0)
}

fn stderr_tail_of(tail: &Mutex<String>) -> Option<String> {
    let tail = tail.lock().unwrap();
    let chars = tail.chars().count();
    if chars == 0 {
        return None;
    }
    Some(tail.chars().skip(chars.saturating_sub(200)).collect())
}

async fn probe_http(config: &Map<String, Value>, timeout_ms: u64) -> Value {
    let url = config.get("url").and_then(Value::as_str).expect("url checked").to_string();
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(reqwest::header::CONTENT_TYPE, reqwest::header::HeaderValue::from_static("application/json"));
    headers.insert(reqwest::header::ACCEPT, reqwest::header::HeaderValue::from_static("application/json, text/event-stream"));
    if let Some(map) = config.get("headers").and_then(Value::as_object) {
        for (key, value) in map {
            if let (Ok(name), Some(text)) = (reqwest::header::HeaderName::from_bytes(key.as_bytes()), value.as_str()) {
                if let Ok(header) = reqwest::header::HeaderValue::from_str(text) {
                    headers.insert(name, header);
                }
            }
        }
    }
    let client = reqwest::Client::new();
    let mut session_id: Option<String> = None;

    let init = http_post(&client, &url, &headers, &mut session_id, &initialize_payload(), timeout_ms).await;
    let init = match init {
        Ok(result) => result,
        Err(error) => return json!({"ok": false, "error": error, "toolCount": 0, "serverError": null}),
    };
    if init.is_null() {
        return json!({"ok": false, "error": "empty initialize response", "toolCount": 0, "serverError": null});
    }
    let _ = http_post(&client, &url, &headers, &mut session_id, &json!({"jsonrpc": "2.0", "method": "notifications/initialized"}), timeout_ms).await;
    match http_post(&client, &url, &headers, &mut session_id, &json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}), timeout_ms).await {
        Ok(result) => json!({"ok": true, "error": null, "toolCount": tool_count(&result), "serverError": null}),
        Err(error) => json!({"ok": false, "error": error, "toolCount": 0, "serverError": null}),
    }
}

async fn http_post(
    client: &reqwest::Client,
    url: &str,
    headers: &reqwest::header::HeaderMap,
    session_id: &mut Option<String>,
    payload: &Value,
    timeout_ms: u64,
) -> Result<Value, String> {
    let mut request = client.post(url).headers(headers.clone()).json(payload);
    if let Some(session_id) = session_id {
        request = request.header("Mcp-Session-Id", session_id.as_str());
    }
    let response = tokio::time::timeout(Duration::from_millis(timeout_ms), request.send())
        .await
        .map_err(|_| format!("timed out after {}s", timeout_ms / 1000))?
        .map_err(|error| error.to_string())?;
    if let Some(id) = response.headers().get("mcp-session-id").and_then(|id| id.to_str().ok()) {
        *session_id = Some(id.to_string());
    }
    let status = response.status();
    let text = response.text().await.map_err(|error| error.to_string())?;
    if !status.is_success() {
        return Err(if text.is_empty() {
            format!("HTTP {}", status.as_u16())
        } else {
            text.chars().take(200).collect()
        });
    }
    rpc_body(&text)
}

fn rpc_body(text: &str) -> Result<Value, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(Value::Null);
    }
    let parsed = if trimmed.starts_with('{') {
        serde_json::from_str::<Value>(trimmed).ok()
    } else {
        trimmed.lines().rev().find_map(|line| {
            let data = line.strip_prefix("data:")?.trim();
            serde_json::from_str::<Value>(data).ok().filter(|parsed| parsed.is_object())
        })
    };
    let Some(parsed) = parsed else {
        return Ok(Value::Null);
    };
    if let Some(message) = rpc_error_message(&parsed) {
        return Err(message);
    }
    Ok(parsed
        .get("result")
        .filter(|result| result.is_object())
        .cloned()
        .unwrap_or(Value::Null))
}