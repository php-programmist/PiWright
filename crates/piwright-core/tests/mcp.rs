use futures_util::{SinkExt, StreamExt};
use piwright_core::files::{RemoteBoxFuture, RemoteEntry, RemoteFactory, RemoteFs, RemoteMeta};
use piwright_core::git::exec::{set_ssh_exec_override, ExecResult, SshExecRequest};
use piwright_core::pi::ssh::{set_ssh_stdio_override, ProbeStdio};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

static ENV_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(windows)]
const ECHO_SCRIPT: &str = r#"$reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput())
$writer = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput())
$writer.AutoFlush = $true
while ($true) {
    $line = $reader.ReadLine()
    if ($null -eq $line) { break }
    $msg = $null
    try { $msg = $line | ConvertFrom-Json } catch { continue }
    if ($null -eq $msg) { continue }
    if ($msg.id -eq 1) {
        $writer.WriteLine('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{},"serverInfo":{"name":"t","version":"1"}}}')
    } elseif ($msg.id -eq 2) {
        $writer.WriteLine('{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"a"},{"name":"b"}]}}')
    }
}
"#;

#[cfg(windows)]
const TIMEOUT_SCRIPT: &str = "[Console]::Error.WriteLine('probe-timeout-marker')\nStart-Sleep -Seconds 30\n";

mod common;

fn fresh_dir(tag: &str) -> std::path::PathBuf {
    common::isolate_user_data();
    let dir = std::env::temp_dir().join(format!("pwr-mcp-{tag}-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).expect("dir");
    dir
}

async fn next_frame(socket: &mut Socket) -> Value {
    match socket.next().await {
        Some(Ok(Message::Text(text))) => serde_json::from_str(text.as_str()).expect("frame is json"),
        Some(other) => panic!("unexpected frame: {other:?}"),
        None => panic!("socket closed before frame"),
    }
}

async fn invoke(socket: &mut Socket, id: u64, channel: &str, args: Value) -> Value {
    let frame = json!({ "t": "invoke", "id": id, "channel": channel, "args": args });
    socket.send(Message::text(frame.to_string())).await.expect("send");
    socket.flush().await.expect("flush");
    let result = next_frame(socket).await;
    assert_eq!(result["t"], "result");
    assert_eq!(result["id"], id);
    result["value"].clone()
}

fn project(dir: &std::path::Path) -> Value {
    json!({ "kind": "native", "dir": dir })
}

async fn drop_server(server: RpcServer) {
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[cfg(windows)]
fn powershell_count() -> usize {
    match std::process::Command::new("tasklist").args(["/FI", "IMAGENAME eq powershell.exe", "/NH"]).output() {
        Ok(out) => String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter(|line| line.to_ascii_lowercase().contains("powershell.exe"))
            .count(),
        Err(_) => 0,
    }
}

#[tokio::test]
async fn mcp_list_and_save_roundtrip() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("roundtrip-user");
    let agent = fresh_dir("roundtrip-agent");
    let proj = fresh_dir("roundtrip-proj");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    std::fs::create_dir_all(proj.join(".pi")).expect("pi dir");
    std::fs::write(proj.join(".pi").join("mcp.json"), br#"{"other":"keep","mcpServers":{"old":{"command":"x"}}}"#).expect("seed");

    let saved = invoke(&mut socket, 1, "mcp:save", json!([project(&proj), "project", [
        {"name": "one", "config": {"command": "cmd-a", "extra": 1}},
        {"name": "two", "config": {"command": "cmd-b"}}
    ]])).await;
    assert_eq!(saved, json!({"ok": true, "error": null}));

    let listed = invoke(&mut socket, 2, "mcp:list", json!([project(&proj), "project"])).await;
    assert_eq!(listed["ok"], json!(true));
    assert_eq!(listed["error"], json!(Value::Null));
    assert_eq!(listed["exists"], json!(true));
    assert_eq!(listed["file"], json!(proj.join(".pi").join("mcp.json").to_string_lossy()));
    assert_eq!(listed["servers"], json!([
        {"name": "one", "config": {"command": "cmd-a", "extra": 1}},
        {"name": "two", "config": {"command": "cmd-b"}}
    ]));

    let raw = std::fs::read_to_string(proj.join(".pi").join("mcp.json")).expect("read");
    let doc: Value = serde_json::from_str(&raw).expect("json");
    assert_eq!(doc["other"], json!("keep"));
    assert_eq!(doc["mcpServers"]["one"]["extra"], json!(1));

    let saved_user = invoke(&mut socket, 3, "mcp:save", json!([project(&proj), "user", [
        {"name": "u1", "config": {"url": "http://example.com/mcp"}}
    ]])).await;
    assert_eq!(saved_user, json!({"ok": true, "error": null}));
    assert!(agent.join("mcp.json").exists());
    let listed_user = invoke(&mut socket, 4, "mcp:list", json!([project(&proj), "user"])).await;
    assert_eq!(listed_user["file"], json!(agent.join("mcp.json").to_string_lossy()));
    assert_eq!(listed_user["servers"], json!([
        {"name": "u1", "config": {"url": "http://example.com/mcp"}}
    ]));

    let bad = invoke(&mut socket, 5, "mcp:save", json!([project(&proj), "project", [
        {"name": "foo bar", "config": {"command": "x"}}
    ]])).await;
    assert_eq!(bad["ok"], json!(false));
    assert_eq!(bad["error"], json!("Invalid server name: foo bar"));
    let raw_after = std::fs::read_to_string(proj.join(".pi").join("mcp.json")).expect("read");
    assert_eq!(raw, raw_after);

    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::fs::remove_dir_all(&user_data).ok();
    std::fs::remove_dir_all(&agent).ok();
    std::fs::remove_dir_all(&proj).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn mcp_list_missing_file() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("missing-user");
    let agent = fresh_dir("missing-agent");
    let proj = fresh_dir("missing-proj");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let listed = invoke(&mut socket, 1, "mcp:list", json!([project(&proj), "project"])).await;
    assert_eq!(listed, json!({
        "ok": true,
        "error": null,
        "file": proj.join(".pi").join("mcp.json").to_string_lossy(),
        "exists": false,
        "servers": []
    }));

    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::fs::remove_dir_all(&user_data).ok();
    std::fs::remove_dir_all(&agent).ok();
    std::fs::remove_dir_all(&proj).ok();
    drop_server(server).await;
}

#[cfg(windows)]
#[tokio::test]
async fn mcp_probe_stdio_success() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("probe-user");
    let agent = fresh_dir("probe-agent");
    let proj = fresh_dir("probe-proj");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    let script = proj.join("echo-server.ps1");
    std::fs::write(&script, ECHO_SCRIPT).expect("script");
    std::fs::create_dir_all(proj.join(".pi")).expect("pi dir");
    std::fs::write(
        proj.join(".pi").join("mcp.json"),
        json!({"mcpServers": {"echo": {"command": "powershell.exe", "args": ["-NoProfile", "-File", script.to_string_lossy()]}}}).to_string(),
    ).expect("mcp file");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let probed = invoke(&mut socket, 1, "mcp:probe", json!([project(&proj), "project", "echo"])).await;
    assert_eq!(probed["ok"], json!(true));
    assert_eq!(probed["error"], json!(Value::Null));
    assert_eq!(probed["toolCount"], json!(2));
    assert_eq!(probed["serverError"], json!(Value::Null));

    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::fs::remove_dir_all(&user_data).ok();
    std::fs::remove_dir_all(&agent).ok();
    std::fs::remove_dir_all(&proj).ok();
    drop_server(server).await;
}

#[cfg(windows)]
#[tokio::test]
async fn mcp_probe_stdio_timeout_kills_child() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("timeout-user");
    let agent = fresh_dir("timeout-agent");
    let proj = fresh_dir("timeout-proj");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    std::env::set_var("PIWRIGHT_MCP_PROBE_TIMEOUT_MS", "400");
    let _ = std::process::Command::new("powershell.exe").args(["-NoProfile", "-Command", "exit"]).output();
    let before = powershell_count();
    let script = proj.join("hang-server.ps1");
    std::fs::write(&script, TIMEOUT_SCRIPT).expect("script");
    std::fs::create_dir_all(proj.join(".pi")).expect("pi dir");
    std::fs::write(
        proj.join(".pi").join("mcp.json"),
        json!({"mcpServers": {"hang": {"command": "powershell.exe", "args": ["-NoProfile", "-File", script.to_string_lossy()]}}}).to_string(),
    ).expect("mcp file");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let probed = invoke(&mut socket, 1, "mcp:probe", json!([project(&proj), "project", "hang"])).await;
    assert_eq!(probed["ok"], json!(false));
    assert_eq!(probed["error"], json!("timed out after 0s"));
    assert_eq!(probed["toolCount"], json!(0));
    let server_error = probed["serverError"].as_str().expect("serverError present").to_string();
    assert!(server_error.contains("probe-timeout-marker"), "serverError: {server_error}");

    let mut count = before;
    for _ in 0..15 {
        tokio::time::sleep(Duration::from_millis(200)).await;
        count = powershell_count();
        if count <= before {
            break;
        }
    }
    assert!(count <= before, "leftover powershell processes: {count} > {before}");

    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::env::remove_var("PIWRIGHT_MCP_PROBE_TIMEOUT_MS");
    std::fs::remove_dir_all(&user_data).ok();
    std::fs::remove_dir_all(&agent).ok();
    std::fs::remove_dir_all(&proj).ok();
    drop_server(server).await;
}

async fn write_response(stream: &mut TcpStream, status: u16, extra: Option<(&str, &str)>, body: &[u8]) {
    let mut head = format!(
        "HTTP/1.1 {} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
        status,
        body.len()
    );
    if let Some((name, value)) = extra {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(body).await;
    let _ = stream.flush().await;
}

#[tokio::test]
async fn mcp_probe_http_carries_session_id() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("http-user");
    let agent = fresh_dir("http-agent");
    let proj = fresh_dir("http-proj");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let session_seen: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let seen = Arc::clone(&session_seen);
    tokio::spawn(async move {
        let mut chunk = [0_u8; 4096];
        for _ in 0..3 {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let mut buf: Vec<u8> = Vec::new();
            let header_end = loop {
                match stream.read(&mut chunk).await {
                    Ok(0) | Err(_) => break None,
                    Ok(count) => {
                        buf.extend_from_slice(&chunk[..count]);
                        if let Some(pos) = buf.windows(4).position(|window| window == b"\r\n\r\n") {
                            break Some(pos);
                        }
                    }
                }
            };
            let Some(pos) = header_end else {
                continue;
            };
            let head = String::from_utf8_lossy(&buf[..pos]).into_owned();
            let mut body = buf[pos + 4..].to_vec();
            let content_length = head
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    if name.trim().eq_ignore_ascii_case("content-length") {
                        value.trim().parse::<usize>().ok()
                    } else {
                        None
                    }
                })
                .unwrap_or(0);
            while body.len() < content_length {
                match stream.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(count) => body.extend_from_slice(&chunk[..count]),
                }
            }
            let session = head.lines().find_map(|line| {
                let (name, value) = line.split_once(':')?;
                if name.trim().eq_ignore_ascii_case("mcp-session-id") {
                    Some(value.trim().to_string())
                } else {
                    None
                }
            });
            let parsed: Value = serde_json::from_slice(&body[..content_length.min(body.len())]).unwrap_or(Value::Null);
            match parsed.get("method").and_then(Value::as_str).unwrap_or("") {
                "initialize" => {
                    write_response(&mut stream, 200, Some(("mcp-session-id", "abc")), br#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18"}}"#).await;
                }
                "notifications/initialized" => {
                    write_response(&mut stream, 202, None, b"").await;
                }
                "tools/list" => {
                    *seen.lock().unwrap() = session;
                    write_response(&mut stream, 200, None, br#"{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"one"}]}}"#).await;
                }
                _ => {
                    write_response(&mut stream, 404, None, b"").await;
                }
            }
        }
    });
    std::fs::create_dir_all(proj.join(".pi")).expect("pi dir");
    std::fs::write(
        proj.join(".pi").join("mcp.json"),
        json!({"mcpServers": {"http": {"url": format!("http://{}/mcp", addr)}}}).to_string(),
    ).expect("mcp file");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let probed = invoke(&mut socket, 1, "mcp:probe", json!([project(&proj), "project", "http"])).await;
    assert_eq!(probed["ok"], json!(true));
    assert_eq!(probed["error"], json!(Value::Null));
    assert_eq!(probed["toolCount"], json!(1));
    assert_eq!(probed["serverError"], json!(Value::Null));
    assert_eq!(*session_seen.lock().unwrap(), Some("abc".to_string()));

    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::fs::remove_dir_all(&user_data).ok();
    std::fs::remove_dir_all(&agent).ok();
    std::fs::remove_dir_all(&proj).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn skills_list_and_toggle() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("skills-user");
    let agent = fresh_dir("skills-agent");
    let proj = fresh_dir("skills-proj");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    std::fs::create_dir_all(agent.join("skills").join("alpha")).expect("alpha dir");
    std::fs::write(agent.join("skills").join("alpha").join("SKILL.md"), "---\nname: alpha\ndescription: first skill\n---\nbody").expect("alpha skill");
    std::fs::create_dir_all(proj.join(".pi").join("skills").join("beta")).expect("beta dir");
    std::fs::write(proj.join(".pi").join("skills").join("beta").join("SKILL.md"), "---\nname: beta\n---\nbody").expect("beta skill");
    std::fs::create_dir_all(proj.join(".agents").join("skills").join("gamma")).expect("gamma dir");
    std::fs::write(proj.join(".agents").join("skills").join("gamma").join("SKILL.md"), "---\nname: gamma\ndescription: gamma desc\n---\nbody").expect("gamma skill");
    std::fs::write(agent.join("settings.json"), br#"{"keep":"yes"}"#).expect("settings");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let listed = invoke(&mut socket, 1, "skills:list", json!([project(&proj)])).await;
    assert_eq!(listed["ok"], json!(true));
    assert_eq!(listed["error"], json!(Value::Null));
    let skills = listed["skills"].as_array().expect("skills array").clone();
    assert_eq!(skills.len(), 3);
    let alpha = skills.iter().find(|skill| skill["name"] == json!("alpha")).expect("alpha");
    assert_eq!(alpha["description"], json!("first skill"));
    assert_eq!(alpha["source"], json!("user"));
    assert_eq!(alpha["enabled"], json!(true));
    let beta = skills.iter().find(|skill| skill["name"] == json!("beta")).expect("beta");
    assert_eq!(beta["description"], json!(""));
    assert_eq!(beta["source"], json!("project"));
    assert_eq!(beta["enabled"], json!(true));
    let gamma = skills.iter().find(|skill| skill["name"] == json!("gamma")).expect("gamma");
    assert_eq!(gamma["description"], json!("gamma desc"));
    assert_eq!(gamma["source"], json!("project"));
    assert_eq!(gamma["enabled"], json!(true));

    let toggled = invoke(&mut socket, 2, "skills:toggle", json!([project(&proj), alpha["path"].as_str().expect("path"), false])).await;
    assert_eq!(toggled, json!({"ok": true, "error": null}));
    let settings: Value = serde_json::from_str(&std::fs::read_to_string(agent.join("settings.json")).expect("settings file")).expect("settings json");
    assert_eq!(settings["keep"], json!("yes"));
    assert_eq!(settings["skills"], json!(["-skills/alpha/SKILL.md"]));

    let listed_again = invoke(&mut socket, 3, "skills:list", json!([project(&proj)])).await;
    let alpha_again = listed_again["skills"].as_array().expect("skills array").iter().find(|skill| skill["name"] == json!("alpha")).expect("alpha");
    assert_eq!(alpha_again["enabled"], json!(false));

    let toggled_on = invoke(&mut socket, 4, "skills:toggle", json!([project(&proj), alpha["path"].as_str().expect("path"), true])).await;
    assert_eq!(toggled_on, json!({"ok": true, "error": null}));
    let settings_again: Value = serde_json::from_str(&std::fs::read_to_string(agent.join("settings.json")).expect("settings file")).expect("settings json");
    assert_eq!(settings_again["keep"], json!("yes"));
    assert_eq!(settings_again["skills"], json!([]));

    assert!(!user_data.join("settings.json").exists());

    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::fs::remove_dir_all(&user_data).ok();
    std::fs::remove_dir_all(&agent).ok();
    std::fs::remove_dir_all(&proj).ok();
    drop_server(server).await;
}

struct MemNode {
    bytes: Option<Vec<u8>>,
    is_dir: bool,
    mtime: SystemTime,
}

struct MemFs {
    tree: Arc<Mutex<HashMap<String, MemNode>>>,
}

fn mem_tree() -> Arc<Mutex<HashMap<String, MemNode>>> {
    let mut nodes = HashMap::new();
    nodes.insert(
        "/srv".to_string(),
        MemNode { bytes: None, is_dir: true, mtime: SystemTime::now() },
    );
    Arc::new(Mutex::new(nodes))
}

fn mem_opener(tree: Arc<Mutex<HashMap<String, MemNode>>>) -> RemoteFactory {
    Arc::new(move |_server_id: String| -> RemoteBoxFuture<'static, Box<dyn RemoteFs>> {
        let tree = Arc::clone(&tree);
        Box::pin(async move { Ok(Box::new(MemFs { tree }) as Box<dyn RemoteFs>) })
    })
}

impl RemoteFs for MemFs {
    fn metadata<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, RemoteMeta> {
        let tree = Arc::clone(&self.tree);
        let path = path.to_string();
        Box::pin(async move {
            let nodes = tree.lock().expect("tree");
            let node = nodes.get(&path).ok_or_else(|| format!("no such file: {path}"))?;
            Ok(RemoteMeta {
                is_dir: node.is_dir,
                len: node.bytes.as_ref().map(|bytes| bytes.len() as u64).unwrap_or(0),
                mtime: node.mtime,
            })
        })
    }

    fn list<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, Vec<RemoteEntry>> {
        let tree = Arc::clone(&self.tree);
        let path = path.to_string();
        Box::pin(async move {
            let nodes = tree.lock().expect("tree");
            let node = nodes.get(&path).ok_or_else(|| format!("no such file: {path}"))?;
            if !node.is_dir {
                return Err(format!("not a directory: {path}"));
            }
            let prefix = if path.ends_with('/') { path.clone() } else { format!("{path}/") };
            let mut items = Vec::new();
            for (key, node) in nodes.iter() {
                if let Some(name) = key.strip_prefix(&prefix) {
                    if name.is_empty() || name.contains('/') {
                        continue;
                    }
                    items.push(RemoteEntry {
                        name: name.to_string(),
                        is_dir: node.is_dir,
                        len: node.bytes.as_ref().map(|bytes| bytes.len() as u64).unwrap_or(0),
                    });
                }
            }
            Ok(items)
        })
    }

    fn read<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, Vec<u8>> {
        let tree = Arc::clone(&self.tree);
        let path = path.to_string();
        Box::pin(async move {
            let nodes = tree.lock().expect("tree");
            let node = nodes.get(&path).ok_or_else(|| format!("no such file: {path}"))?;
            match &node.bytes {
                Some(bytes) => Ok(bytes.clone()),
                None => Err(format!("is a directory: {path}")),
            }
        })
    }

    fn write<'a>(&'a mut self, path: &'a str, bytes: &'a [u8]) -> RemoteBoxFuture<'a, ()> {
        let tree = Arc::clone(&self.tree);
        let path = path.to_string();
        let bytes = bytes.to_vec();
        Box::pin(async move {
            let mut nodes = tree.lock().expect("tree");
            if let Some(parent) = parent_of(&path) {
                ensure_dir(&mut nodes, &parent);
            }
            nodes.insert(
                path,
                MemNode { bytes: Some(bytes), is_dir: false, mtime: SystemTime::now() },
            );
            Ok(())
        })
    }

    fn mkdir_p<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, ()> {
        let tree = Arc::clone(&self.tree);
        let path = path.to_string();
        Box::pin(async move {
            let mut nodes = tree.lock().expect("tree");
            ensure_dir(&mut nodes, &path);
            Ok(())
        })
    }

    fn rename<'a>(&'a mut self, from: &'a str, to: &'a str) -> RemoteBoxFuture<'a, ()> {
        let tree = Arc::clone(&self.tree);
        let from = from.to_string();
        let to = to.to_string();
        Box::pin(async move {
            let mut nodes = tree.lock().expect("tree");
            let node = nodes.remove(&from).ok_or_else(|| format!("no such file: {from}"))?;
            if let Some(parent) = parent_of(&to) {
                ensure_dir(&mut nodes, &parent);
            }
            nodes.insert(to, MemNode { mtime: SystemTime::now(), ..node });
            Ok(())
        })
    }

    fn remove<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, ()> {
        let tree = Arc::clone(&self.tree);
        let path = path.to_string();
        Box::pin(async move {
            let mut nodes = tree.lock().expect("tree");
            let node = nodes.get_mut(&path).ok_or_else(|| format!("no such file: {path}"))?;
            if node.is_dir {
                let prefix = if path.ends_with('/') { path.clone() } else { format!("{path}/") };
                nodes.retain(|key, _| !key.starts_with(&prefix));
            }
            nodes.remove(&path);
            Ok(())
        })
    }

    fn create_exclusive<'a>(&'a mut self, path: &'a str, bytes: &'a [u8]) -> RemoteBoxFuture<'a, bool> {
        let tree = Arc::clone(&self.tree);
        let path = path.to_string();
        let bytes = bytes.to_vec();
        Box::pin(async move {
            let mut nodes = tree.lock().expect("tree");
            if nodes.contains_key(&path) {
                return Ok(false);
            }
            if let Some(parent) = parent_of(&path) {
                ensure_dir(&mut nodes, &parent);
            }
            nodes.insert(path, MemNode { bytes: Some(bytes), is_dir: false, mtime: SystemTime::now() });
            Ok(true)
        })
    }
}

fn parent_of(path: &str) -> Option<String> {
    let trimmed = path.trim_end_matches('/');
    let index = trimmed.rfind('/')?;
    if index == 0 {
        Some("/".to_string())
    } else {
        Some(trimmed[..index].to_string())
    }
}

fn ensure_dir(nodes: &mut HashMap<String, MemNode>, path: &str) {
    let mut current = String::new();
    for segment in path.split('/') {
        if segment.is_empty() {
            continue;
        }
        current.push('/');
        current.push_str(segment);
        nodes.entry(current.clone()).or_insert_with(|| MemNode {
            bytes: None,
            is_dir: true,
            mtime: SystemTime::now(),
        });
    }
}

fn seed_file(tree: &Arc<Mutex<HashMap<String, MemNode>>>, path: &str, content: &str) {
    tree.lock().expect("tree").insert(
        path.to_string(),
        MemNode { bytes: Some(content.as_bytes().to_vec()), is_dir: false, mtime: SystemTime::now() },
    );
}

fn seed_dir(tree: &Arc<Mutex<HashMap<String, MemNode>>>, path: &str) {
    tree.lock().expect("tree").insert(
        path.to_string(),
        MemNode { bytes: None, is_dir: true, mtime: SystemTime::now() },
    );
}

fn ssh_project(dir: &str, server_id: &str) -> Value {
    json!({ "kind": "ssh", "dir": dir, "serverId": server_id })
}

fn home_hook() -> Arc<dyn Fn(SshExecRequest) -> Pin<Box<dyn Future<Output = ExecResult> + Send>> + Send + Sync> {
    Arc::new(|_request: SshExecRequest| -> Pin<Box<dyn Future<Output = ExecResult> + Send>> {
        Box::pin(async move {
            ExecResult { code: 0, stdout: "/home/pi\n".to_string(), stderr: String::new() }
        })
    })
}

struct FakeProbe {
    lines: Vec<String>,
    index: usize,
    stderr: String,
    exit: Option<u32>,
}

impl ProbeStdio for FakeProbe {
    fn send_line(&mut self, _line: &str) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + '_>> {
        Box::pin(async { Ok(()) })
    }

    fn next_line(&mut self) -> Pin<Box<dyn Future<Output = Result<Option<String>, String>> + Send + '_>> {
        Box::pin(async move {
            if self.index < self.lines.len() {
                let line = self.lines[self.index].clone();
                self.index += 1;
                Ok(Some(line))
            } else {
                Ok(None)
            }
        })
    }

    fn stderr_tail(&self) -> String {
        self.stderr.clone()
    }

    fn exit_code(&self) -> Option<u32> {
        self.exit
    }
}

fn stdio_override(lines: Vec<String>, recorded: Option<Arc<Mutex<Vec<String>>>>) -> piwright_core::pi::ssh::SshStdioHook {
    Arc::new(move |command: String| -> Pin<Box<dyn Future<Output = Result<Box<dyn ProbeStdio>, String>> + Send>> {
        if let Some(recorded) = &recorded {
            recorded.lock().expect("recorded").push(command);
        }
        let fake: Box<dyn ProbeStdio> = Box::new(FakeProbe { lines: lines.clone(), index: 0, stderr: String::new(), exit: None });
        Box::pin(async move { Ok(fake) })
    })
}

fn cleanup_ssh(user_data: &std::path::Path, agent: &std::path::Path) {
    set_ssh_exec_override(None);
    set_ssh_stdio_override(None);
    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::fs::remove_dir_all(user_data).ok();
    std::fs::remove_dir_all(agent).ok();
}

#[tokio::test]
async fn ssh_mcp_project_roundtrip() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("ssh-proj-user");
    let agent = fresh_dir("ssh-proj-agent");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    set_ssh_exec_override(Some(home_hook()));
    let tree = mem_tree();
    seed_file(&tree, "/srv/.pi/mcp.json", r#"{"other":"keep","mcpServers":{"old":{"command":"x","extra":1}}}"#);
    let server = RpcServer::start().expect("start");
    server.set_files_remote_opener(mem_opener(tree.clone()));
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let project = ssh_project("/srv", "s1");
    let saved = invoke(&mut socket, 1, "mcp:save", json!([project, "project", [
        {"name": "one", "config": {"command": "cmd-a", "extra": 1}},
        {"name": "two", "config": {"command": "cmd-b"}}
    ]])).await;
    assert_eq!(saved, json!({"ok": true, "error": null}));

    let listed = invoke(&mut socket, 2, "mcp:list", json!([project, "project"])).await;
    assert_eq!(listed["ok"], json!(true));
    assert_eq!(listed["error"], json!(Value::Null));
    assert_eq!(listed["exists"], json!(true));
    assert_eq!(listed["file"], json!("/srv/.pi/mcp.json"));
    assert_eq!(listed["servers"], json!([
        {"name": "one", "config": {"command": "cmd-a", "extra": 1}},
        {"name": "two", "config": {"command": "cmd-b"}}
    ]));

    let raw = tree.lock().expect("tree").get("/srv/.pi/mcp.json").expect("file").bytes.clone().expect("bytes");
    let doc: Value = serde_json::from_slice(&raw).expect("json");
    assert_eq!(doc["other"], json!("keep"));
    assert_eq!(doc["mcpServers"]["one"]["extra"], json!(1));

    cleanup_ssh(&user_data, &agent);
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_mcp_user_scope_path() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("ssh-user-user");
    let agent = fresh_dir("ssh-user-agent");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    set_ssh_exec_override(Some(home_hook()));
    let tree = mem_tree();
    let server = RpcServer::start().expect("start");
    server.set_files_remote_opener(mem_opener(tree.clone()));
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let project = ssh_project("/srv", "s1");
    let saved = invoke(&mut socket, 1, "mcp:save", json!([project, "user", [
        {"name": "u1", "config": {"url": "http://example.com/mcp"}}
    ]])).await;
    assert_eq!(saved, json!({"ok": true, "error": null}));

    let listed = invoke(&mut socket, 2, "mcp:list", json!([project, "user"])).await;
    assert_eq!(listed["file"], json!("/home/pi/.pi/agent/mcp.json"));
    assert_eq!(listed["exists"], json!(true));
    assert_eq!(listed["servers"], json!([
        {"name": "u1", "config": {"url": "http://example.com/mcp"}}
    ]));

    cleanup_ssh(&user_data, &agent);
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_skills_list_and_toggle() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("ssh-skills-user");
    let agent = fresh_dir("ssh-skills-agent");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    set_ssh_exec_override(Some(home_hook()));
    let tree = mem_tree();
    for dir in [
        "/home/pi", "/home/pi/.pi", "/home/pi/.pi/agent", "/home/pi/.pi/agent/skills",
        "/home/pi/.pi/agent/skills/alpha", "/home/pi/.pi/agent/skills/node_modules",
        "/srv/.pi", "/srv/.pi/skills", "/srv/.pi/skills/gamma",
    ] {
        seed_dir(&tree, dir);
    }
    seed_file(&tree, "/home/pi/.pi/agent/skills/alpha/SKILL.md", "---\nname: alpha\ndescription: first skill\n---\nbody");
    seed_file(&tree, "/home/pi/.pi/agent/settings.json", r#"{"keep":"yes"}"#);
    seed_file(&tree, "/srv/.pi/skills/gamma/SKILL.md", "---\nname: gamma\ndescription: gamma desc\n---\nbody");
    let server = RpcServer::start().expect("start");
    server.set_files_remote_opener(mem_opener(tree.clone()));
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let project = ssh_project("/srv", "s1");
    let listed = invoke(&mut socket, 1, "skills:list", json!([project])).await;
    assert_eq!(listed["ok"], json!(true));
    let skills = listed["skills"].as_array().expect("skills array").clone();
    assert_eq!(skills.len(), 2);
    let alpha = skills.iter().find(|skill| skill["name"] == json!("alpha")).expect("alpha");
    assert_eq!(alpha["description"], json!("first skill"));
    assert_eq!(alpha["source"], json!("user"));
    assert_eq!(alpha["enabled"], json!(true));
    assert_eq!(alpha["path"], json!("/home/pi/.pi/agent/skills/alpha/SKILL.md"));
    let gamma = skills.iter().find(|skill| skill["name"] == json!("gamma")).expect("gamma");
    assert_eq!(gamma["source"], json!("project"));
    assert_eq!(gamma["enabled"], json!(true));

    let toggled = invoke(&mut socket, 2, "skills:toggle", json!([project, alpha["path"].as_str().expect("path"), false])).await;
    assert_eq!(toggled, json!({"ok": true, "error": null}));
    let raw = tree.lock().expect("tree").get("/home/pi/.pi/agent/settings.json").expect("settings").bytes.clone().expect("bytes");
    let settings: Value = serde_json::from_slice(&raw).expect("settings json");
    assert_eq!(settings["keep"], json!("yes"));
    assert_eq!(settings["skills"], json!(["-skills/alpha/SKILL.md"]));

    let listed_again = invoke(&mut socket, 3, "skills:list", json!([project])).await;
    let alpha_again = listed_again["skills"].as_array().expect("skills array").iter().find(|skill| skill["name"] == json!("alpha")).expect("alpha");
    assert_eq!(alpha_again["enabled"], json!(false));

    cleanup_ssh(&user_data, &agent);
    drop_server(server).await;
}

struct FakeShell {
    revealed: Arc<Mutex<Vec<String>>>,
}

impl piwright_core::shell::ShellHost for FakeShell {
    fn choose_directory(&self) -> Result<Option<String>, String> {
        Ok(None)
    }

    fn choose_open_file(&self) -> Result<Option<String>, String> {
        Ok(None)
    }

    fn save_file(&self, _default_name: &str) -> Result<Option<String>, String> {
        Ok(None)
    }

    fn open_external(&self, _url: &str) -> Result<(), String> {
        Ok(())
    }

    fn reveal(&self, path: &str) -> Result<(), String> {
        self.revealed.lock().expect("revealed").push(format!("reveal:{path}"));
        Ok(())
    }

    fn exit_app(&self) {}
}

fn clear_readonly(path: &std::path::Path) {
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
        return;
    };
    if metadata.permissions().readonly() {
        let mut permissions = metadata.permissions();
        permissions.set_readonly(false);
        let _ = std::fs::set_permissions(path, permissions);
    }
    if metadata.is_dir() {
        if let Ok(entries) = std::fs::read_dir(path) {
            for entry in entries.flatten() {
                clear_readonly(&entry.path());
            }
        }
    }
}

#[tokio::test]
async fn ssh_reveals_download_readonly_copy() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("ssh-reveal-user");
    let agent = fresh_dir("ssh-reveal-agent");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    set_ssh_exec_override(Some(home_hook()));
    let tree = mem_tree();
    seed_dir(&tree, "/srv/.pi");
    seed_dir(&tree, "/srv/.pi/skills");
    seed_dir(&tree, "/srv/.pi/skills/gamma");
    seed_dir(&tree, "/home/pi/.pi/agent");
    seed_dir(&tree, "/home/pi/.pi/agent/skills");
    seed_dir(&tree, "/home/pi/.pi/agent/skills/alpha");
    seed_file(&tree, "/srv/.pi/mcp.json", r#"{"mcpServers":{"one":{"command":"cmd-a"}}}"#);
    seed_file(&tree, "/srv/.pi/skills/gamma/SKILL.md", "---\nname: gamma\ndescription: gamma desc\n---\nbody");
    seed_file(&tree, "/home/pi/.pi/agent/skills/alpha/SKILL.md", "---\nname: alpha\ndescription: alpha desc\n---\nbody");
    let server = RpcServer::start().expect("start");
    server.set_files_remote_opener(mem_opener(tree.clone()));
    let shell = Arc::new(FakeShell { revealed: Arc::new(Mutex::new(Vec::new())) });
    server.set_shell(shell.clone());
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let project = ssh_project("/srv", "s1");
    let revealed = invoke(&mut socket, 1, "mcp:reveal", json!([project, "project"])).await;
    assert_eq!(revealed["ok"], json!(true));
    assert_eq!(revealed["error"], json!(Value::Null));
    assert_eq!(revealed["remotePath"], json!("/srv/.pi/mcp.json"));
    let local = user_data.join("ssh-reveal").join("s1").join("srv").join(".pi").join("mcp.json");
    let local_text = local.to_string_lossy().to_string();
    assert_eq!(revealed["localPath"], json!(local_text));
    assert_eq!(
        std::fs::read_to_string(&local).expect("local copy"),
        r#"{"mcpServers":{"one":{"command":"cmd-a"}}}"#
    );
    assert!(std::fs::metadata(&local).expect("meta").permissions().readonly());
    assert_eq!(
        shell.revealed.lock().expect("revealed").as_slice(),
        &[format!("reveal:{local_text}")]
    );

    let again = invoke(&mut socket, 4, "mcp:reveal", json!([project, "project"])).await;
    assert_eq!(again["ok"], json!(true));
    assert_eq!(
        std::fs::read_to_string(&local).expect("local copy"),
        r#"{"mcpServers":{"one":{"command":"cmd-a"}}}"#
    );

    let skills = invoke(&mut socket, 2, "skills:reveal", json!([project, "project"])).await;
    assert_eq!(skills["ok"], json!(true));
    let skills_local = user_data.join("ssh-reveal").join("s1").join("srv").join(".pi").join("skills");
    assert_eq!(skills["localPath"], json!(skills_local.to_string_lossy().to_string()));
    let gamma = skills_local.join("gamma").join("SKILL.md");
    assert!(std::fs::metadata(&gamma).expect("gamma").permissions().readonly());

    let user_skills = invoke(&mut socket, 3, "skills:reveal", json!([project, "user"])).await;
    assert_eq!(user_skills["ok"], json!(true));
    let user_local = user_data
        .join("ssh-reveal")
        .join("s1")
        .join("home")
        .join("pi")
        .join(".pi")
        .join("agent")
        .join("skills");
    assert_eq!(user_skills["localPath"], json!(user_local.to_string_lossy().to_string()));
    let alpha = user_local.join("alpha").join("SKILL.md");
    assert!(std::fs::metadata(&alpha).expect("alpha").permissions().readonly());

    clear_readonly(&user_data.join("ssh-reveal"));
    cleanup_ssh(&user_data, &agent);
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_mcp_probe_http() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("ssh-http-user");
    let agent = fresh_dir("ssh-http-agent");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        for _ in 0..3 {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let mut buf = [0_u8; 4096];
            let mut collected = Vec::new();
            loop {
                match stream.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(count) => collected.extend_from_slice(&buf[..count]),
                }
                if collected.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            let head = String::from_utf8_lossy(&collected).into_owned();
            let body = br#"{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"one"}]}}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                String::from_utf8_lossy(body)
            );
            let _ = head;
            let _ = stream.write_all(response.as_bytes()).await;
            let _ = stream.flush().await;
        }
    });
    let tree = mem_tree();
    seed_file(&tree, "/srv/.pi/mcp.json", &format!(r#"{{"mcpServers":{{"http":{{"url":"http://{}/mcp"}}}}}}"#, addr));
    let server = RpcServer::start().expect("start");
    server.set_files_remote_opener(mem_opener(tree.clone()));
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let probed = invoke(&mut socket, 1, "mcp:probe", json!([ssh_project("/srv", "s1"), "project", "http"])).await;
    assert_eq!(probed["ok"], json!(true));
    assert_eq!(probed["error"], json!(Value::Null));
    assert_eq!(probed["toolCount"], json!(1));
    assert_eq!(probed["serverError"], json!(Value::Null));

    cleanup_ssh(&user_data, &agent);
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_mcp_probe_stdio() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("ssh-stdio-user");
    let agent = fresh_dir("ssh-stdio-agent");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    let tree = mem_tree();
    seed_file(
        &tree,
        "/srv/.pi/mcp.json",
        r#"{"mcpServers":{"pi":{"command":"pi","args":["rpc"]},"bye":{"command":"pi"}}}"#,
    );
    let server = RpcServer::start().expect("start");
    server.set_files_remote_opener(mem_opener(tree.clone()));
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let recorded: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    set_ssh_stdio_override(Some(stdio_override(
        vec![
            r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18"}}"#.to_string(),
            r#"{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"a"},{"name":"b"}]}}"#.to_string(),
        ],
        Some(Arc::clone(&recorded)),
    )));
    let probed = invoke(&mut socket, 1, "mcp:probe", json!([ssh_project("/srv", "s1"), "project", "pi"])).await;
    assert_eq!(probed["ok"], json!(true));
    assert_eq!(probed["toolCount"], json!(2));
    let command = recorded.lock().expect("recorded").first().cloned().expect("command recorded");
    assert!(command.contains("cd"), "command: {command}");
    assert!(command.contains("/srv"), "command: {command}");
    assert!(command.contains("pi"), "command: {command}");

    set_ssh_stdio_override(Some(stdio_override(Vec::new(), None)));
    let closed = invoke(&mut socket, 2, "mcp:probe", json!([ssh_project("/srv", "s1"), "project", "bye"])).await;
    assert_eq!(closed["ok"], json!(false));
    assert_eq!(closed["toolCount"], json!(0));
    let error = closed["error"].as_str().expect("error").to_string();
    assert!(error.starts_with("server exited"), "error: {error}");

    cleanup_ssh(&user_data, &agent);
    drop_server(server).await;
}