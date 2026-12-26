#![allow(clippy::await_holding_lock)]

use futures_util::{SinkExt, StreamExt};
use piwright_core::files::{RemoteBoxFuture, RemoteEntry, RemoteFactory, RemoteFs, RemoteMeta};
use piwright_core::git::exec::{set_ssh_exec_override, ExecResult, SshExecRequest};
use piwright_core::pi::ssh::{set_ssh_session_override, SshSession, SshSessionHook};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::process::Command;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

static ENV_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

mod common;

fn fresh_dir(tag: &str) -> std::path::PathBuf {
    common::isolate_user_data();
    let dir = std::env::temp_dir().join(format!("pwr-ssh-sessions-{tag}-{}", std::process::id()));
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

async fn send_invoke_args(socket: &mut Socket, id: u64, channel: &str, args: Value) {
    let frame = json!({ "t": "invoke", "id": id, "channel": channel, "args": args });
    socket.send(Message::text(frame.to_string())).await.expect("send");
    socket.flush().await.expect("flush");
}

async fn connect(server: &RpcServer) -> Socket {
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    socket
}

async fn collect(socket: &mut Socket, id: u64, min_events: usize) -> (Value, Vec<Value>) {
    let mut events = Vec::new();
    let mut result = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        if result.is_some() && events.len() >= min_events {
            return (result.expect("result"), events);
        }
        let frame = tokio::time::timeout_at(deadline, next_frame(socket))
            .await
            .expect("frame timeout");
        match frame["t"].as_str() {
            Some("result") if frame["id"].as_u64() == Some(id) => result = Some(frame),
            Some("event") if frame["channel"].as_str() == Some("pi:event") => {
                events.push(frame["value"].clone());
            }
            _ => {}
        }
    }
}

async fn wait_ready(socket: &mut Socket, host: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let frame = tokio::time::timeout_at(deadline, next_frame(socket))
            .await
            .expect("ready timeout");
        if frame["t"].as_str() == Some("event")
            && frame["channel"].as_str() == Some("pi:status")
            && frame["value"]["hostId"].as_str() == Some(host)
            && frame["value"]["state"].as_str() == Some("ready")
        {
            return;
        }
    }
}

async fn drop_server(server: RpcServer) {
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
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

fn fake_ssh_session(recorded: Arc<Mutex<Vec<String>>>) -> SshSessionHook {
    Arc::new(move |command: String| -> Pin<Box<dyn Future<Output = Result<SshSession, String>> + Send>> {
        recorded.lock().expect("recorded").push(command);
        let mut child = Command::new(env!("CARGO_BIN_EXE_pi_fake"))
            .arg("--rpc")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn pi_fake");
        let mut child_stdin = child.stdin.take().expect("stdin");
        let mut child_stdout = child.stdout.take().expect("stdout");
        let (stream, bridge) = tokio::io::duplex(64 * 1024);
        let (kill_tx, mut kill_rx) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            let (mut from_session, mut to_session) = tokio::io::split(bridge);
            let mut session_chunk = vec![0u8; 32 * 1024];
            let mut child_chunk = vec![0u8; 32 * 1024];
            loop {
                tokio::select! {
                    _ = &mut kill_rx => {
                        let _ = child.start_kill();
                        break;
                    }
                    read = from_session.read(&mut session_chunk) => {
                        let Ok(read) = read else { break };
                        if read == 0 {
                            break;
                        }
                        if child_stdin.write_all(&session_chunk[..read]).await.is_err() {
                            break;
                        }
                        if child_stdin.flush().await.is_err() {
                            break;
                        }
                    }
                    read = child_stdout.read(&mut child_chunk) => {
                        let Ok(read) = read else { break };
                        if read == 0 {
                            break;
                        }
                        if to_session.write_all(&child_chunk[..read]).await.is_err() {
                            break;
                        }
                    }
                }
            }
        });
        Box::pin(async move { Ok(SshSession::local(stream, kill_tx)) })
    })
}

fn cleanup_ssh(dirs: &[&std::path::Path]) {
    set_ssh_session_override(None);
    set_ssh_exec_override(None);
    for name in ["PIWRIGHT_RUST_USER_DATA", "PIWRIGHT_FAKE_SESSION", "PIWRIGHT_PI_ARGS", "PIWRIGHT_PI_BIN"] {
        std::env::remove_var(name);
    }
    for dir in dirs {
        std::fs::remove_dir_all(dir).ok();
    }
}

#[tokio::test]
async fn ssh_session_spawns_pi_over_ssh_and_streams_turn() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("spawn-user");
    let session_dir = fresh_dir("spawn-session");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_FAKE_SESSION", session_dir.join("fake.jsonl"));
    piwright_core::settings::set(&json!({ "piPathSsh": "/usr/bin/pi" })).expect("settings");
    let tree = mem_tree();
    seed_dir(&tree, "/home/pi");
    let recorded: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let server = RpcServer::start().expect("start");
    server.set_files_remote_opener(mem_opener(tree.clone()));
    set_ssh_exec_override(Some(home_hook()));
    set_ssh_session_override(Some(fake_ssh_session(Arc::clone(&recorded))));
    let mut socket = connect(&server).await;

    send_invoke_args(&mut socket, 1, "sessions:new", json!([ssh_project("/srv/app", "s1")])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true), "{created:?}");
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;

    let command = recorded.lock().expect("recorded").first().cloned().expect("command recorded");
    assert!(command.contains("bash -lic"), "command: {command}");
    assert!(command.contains("cd '\\''/srv/app'\\''"), "command: {command}");
    assert!(command.contains("'\\''/usr/bin/pi'\\''"), "command: {command}");
    assert!(command.contains("'\\''--mode'\\''"), "command: {command}");
    assert!(command.contains("'\\''rpc'\\''"), "command: {command}");
    assert!(command.contains("/home/pi/.pi/agent/piwright/ask-question"), "command: {command}");

    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "go", [], null])).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let mut text = String::new();
    let mut saw_turn_end = false;
    while !saw_turn_end {
        let frame = tokio::time::timeout_at(deadline, next_frame(&mut socket))
            .await
            .expect("turn timeout");
        if frame["t"].as_str() == Some("event") && frame["channel"].as_str() == Some("pi:event") {
            let body = &frame["value"]["event"];
            if body["type"] == json!("assistant_delta") {
                text.push_str(body["text"].as_str().unwrap_or(""));
            }
            if body["type"] == json!("turn_end") {
                saw_turn_end = true;
            }
        }
    }
    assert!(!text.trim().is_empty(), "assistant_delta carried no text");

    send_invoke_args(&mut socket, 3, "sessions:close", json!([host])).await;
    let (closed, _) = collect(&mut socket, 3, 0).await;
    assert_eq!(closed["value"], json!({ "ok": true, "error": null }));

    cleanup_ssh(&[&user_data, &session_dir]);
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_session_installs_bundled_extensions_over_sftp() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("ext-user");
    let session_dir = fresh_dir("ext-session");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_FAKE_SESSION", session_dir.join("fake.jsonl"));
    piwright_core::settings::set(&json!({ "piPathSsh": "/usr/bin/pi" })).expect("settings");
    let tree = mem_tree();
    seed_dir(&tree, "/home/pi");
    let recorded: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let server = RpcServer::start().expect("start");
    server.set_files_remote_opener(mem_opener(tree.clone()));
    set_ssh_exec_override(Some(home_hook()));
    set_ssh_session_override(Some(fake_ssh_session(Arc::clone(&recorded))));
    let mut socket = connect(&server).await;

    send_invoke_args(&mut socket, 1, "sessions:new", json!([ssh_project("/srv/app", "s1")])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true), "{created:?}");
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;

    {
        let nodes = tree.lock().expect("tree");
        let index = nodes
            .get("/home/pi/.pi/agent/piwright/ask-question/index.ts")
            .expect("ask-question index")
            .bytes
            .clone()
            .expect("index bytes");
        assert!(!index.is_empty(), "ask-question index must not be empty");
        let version = nodes
            .get("/home/pi/.pi/agent/piwright/ask-question/.version")
            .expect("ask-question version")
            .bytes
            .clone()
            .expect("version bytes");
        assert_eq!(String::from_utf8_lossy(&version), "ask-question-1\n");
        assert!(!nodes.contains_key("/home/pi/.pi/agent/piwright/kanban"), "kanban must stay uninstalled");
    }
    let command = recorded.lock().expect("recorded").first().cloned().expect("command recorded");
    assert!(command.contains("/home/pi/.pi/agent/piwright/ask-question"), "command: {command}");

    cleanup_ssh(&[&user_data, &session_dir]);
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_pi_probe_finds_pi_when_setting_empty() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("probe-user");
    let session_dir = fresh_dir("probe-session");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_FAKE_SESSION", session_dir.join("fake.jsonl"));
    piwright_core::settings::set(&json!({ "piPathSsh": "" })).expect("settings");
    let tree = mem_tree();
    seed_dir(&tree, "/home/pi");
    let recorded: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let server = RpcServer::start().expect("start");
    server.set_files_remote_opener(mem_opener(tree.clone()));
    set_ssh_exec_override(Some(Arc::new(
        |request: SshExecRequest| -> Pin<Box<dyn Future<Output = ExecResult> + Send>> {
            Box::pin(async move {
                let probe = request.argv.last().is_some_and(|arg| arg.contains("command -v pi"));
                ExecResult {
                    code: 0,
                    stdout: if probe { "/usr/bin/pi\n".to_string() } else { "/home/pi\n".to_string() },
                    stderr: String::new(),
                }
            })
        },
    )));
    set_ssh_session_override(Some(fake_ssh_session(Arc::clone(&recorded))));
    let mut socket = connect(&server).await;

    send_invoke_args(&mut socket, 1, "sessions:new", json!([ssh_project("/srv/app", "s1")])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true), "{created:?}");
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;

    let command = recorded.lock().expect("recorded").first().cloned().expect("command recorded");
    assert!(command.contains("/usr/bin/pi"), "command: {command}");

    cleanup_ssh(&[&user_data, &session_dir]);
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_session_missing_server_reports_error() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("missing-user");
    let session_dir = fresh_dir("missing-session");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_FAKE_SESSION", session_dir.join("fake.jsonl"));
    piwright_core::settings::set(&json!({ "piPathSsh": "/usr/bin/pi" })).expect("settings");
    let tree = mem_tree();
    seed_dir(&tree, "/home/pi");
    let recorded: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let server = RpcServer::start().expect("start");
    server.set_files_remote_opener(mem_opener(tree.clone()));
    set_ssh_exec_override(Some(home_hook()));
    set_ssh_session_override(Some(fake_ssh_session(Arc::clone(&recorded))));
    let mut socket = connect(&server).await;

    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "ssh", "dir": "/srv/app" }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true), "{created:?}");
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let frame = tokio::time::timeout_at(deadline, next_frame(&mut socket))
            .await
            .expect("notify timeout");
        if frame["t"].as_str() == Some("event")
            && frame["channel"].as_str() == Some("pi:event")
            && frame["value"]["hostId"].as_str() == Some(host.as_str())
            && frame["value"]["event"]["type"] == json!("notify")
        {
            assert_eq!(
                frame["value"]["event"]["message"],
                json!("pi startup failed: SSH server for this project is missing. Check settings.")
            );
            break;
        }
    }

    cleanup_ssh(&[&user_data, &session_dir]);
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_history_transcript_delete_over_sftp() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("history-user");
    let session_dir = fresh_dir("history-session");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_FAKE_SESSION", session_dir.join("fake.jsonl"));
    piwright_core::settings::set(&json!({ "piPathSsh": "/usr/bin/pi" })).expect("settings");
    let tree = mem_tree();
    for dir in [
        "/home/pi",
        "/home/pi/.pi",
        "/home/pi/.pi/agent",
        "/home/pi/.pi/agent/sessions",
        "/home/pi/.pi/agent/sessions/--srv-app--",
    ] {
        seed_dir(&tree, dir);
    }
    let path = "/home/pi/.pi/agent/sessions/--srv-app--/s1.jsonl";
    seed_file(
        &tree,
        path,
        concat!(
            "{\"type\":\"session\",\"id\":\"s1\",\"cwd\":\"/srv/app\"}\n",
            "{\"type\":\"session_info\",\"name\":\"Remote chat\"}\n",
            "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"hi\"}]}}\n",
            "{\"type\":\"message\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"hello\"}]}}\n",
        ),
    );
    let server = RpcServer::start().expect("start");
    server.set_files_remote_opener(mem_opener(tree.clone()));
    set_ssh_exec_override(Some(home_hook()));
    let mut socket = connect(&server).await;
    let project = ssh_project("/srv/app", "s1");

    send_invoke_args(&mut socket, 1, "sessions:history", json!([project, null])).await;
    let (listed, _) = collect(&mut socket, 1, 0).await;
    let entries = listed["value"].as_array().expect("history array").clone();
    assert_eq!(entries.len(), 1, "history: {entries:?}");
    let entry = &entries[0];
    assert_eq!(entry["id"], json!("s1"));
    assert_eq!(entry["title"], json!("Remote chat"));
    assert_eq!(entry["cwd"], json!("/srv/app"));
    assert_eq!(entry["path"], json!(path));
    assert_eq!(entry["parentSession"], json!(Value::Null));
    assert!(entry["lastActivityEpochMs"].is_number(), "lastActivityEpochMs: {entry:?}");

    send_invoke_args(&mut socket, 2, "sessions:transcript", json!([project, path])).await;
    let (transcript, _) = collect(&mut socket, 2, 0).await;
    assert_eq!(transcript["value"]["ok"], json!(true));
    assert_eq!(transcript["value"]["error"], json!(Value::Null));
    let events = transcript["value"]["events"].as_array().expect("events array");
    assert!(
        events.iter().any(|event| event["type"] == json!("injected_user_message")),
        "events: {events:?}"
    );
    assert!(
        events.iter().any(|event| event["type"] == json!("assistant_delta") && event["text"] == json!("hello")),
        "events: {events:?}"
    );

    send_invoke_args(&mut socket, 3, "sessions:transcript", json!([project, "/etc/passwd"])).await;
    let (rejected, _) = collect(&mut socket, 3, 0).await;
    assert_eq!(
        rejected["value"],
        json!({ "ok": false, "error": "Path is outside the sessions directory", "events": [] })
    );

    send_invoke_args(&mut socket, 4, "sessions:delete-history", json!([project, path])).await;
    let (deleted, _) = collect(&mut socket, 4, 0).await;
    assert_eq!(deleted["value"], json!({ "ok": true, "error": null }));
    assert!(!tree.lock().expect("tree").contains_key(path), "session file must be removed");

    cleanup_ssh(&[&user_data, &session_dir]);
    drop_server(server).await;
}
