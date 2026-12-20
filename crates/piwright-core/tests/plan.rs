use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use piwright_core::settings;
use piwright_core::RpcServer;
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

static ENV_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

struct Env {
    dir: PathBuf,
}

impl Env {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("pwr-plan-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("dir");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
        std::env::set_var("PIWRIGHT_PI_BIN", env!("CARGO_BIN_EXE_pi_fake"));
        std::env::set_var("PIWRIGHT_PI_ARGS", "--rpc");
        std::env::set_var("PIWRIGHT_FAKE_SESSION", dir.join("parent.jsonl"));
        std::env::set_var("PIWRIGHT_FAKE_LOG", dir.join("pi.log"));
        std::env::set_var("PIWRIGHT_SCHEDULE_FILE", dir.join("scheduled-prompts.json"));
        Self { dir }
    }
}

impl Drop for Env {
    fn drop(&mut self) {
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::env::remove_var("PIWRIGHT_PI_BIN");
        std::env::remove_var("PIWRIGHT_PI_ARGS");
        std::env::remove_var("PIWRIGHT_FAKE_SESSION");
        std::env::remove_var("PIWRIGHT_FAKE_LOG");
        std::env::remove_var("PIWRIGHT_FAKE_IMAGE");
        std::env::remove_var("PIWRIGHT_SCHEDULE_FILE");
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn next_frame(socket: &mut Socket) -> Value {
    match socket.next().await {
        Some(Ok(Message::Text(text))) => serde_json::from_str(text.as_str()).expect("frame"),
        other => panic!("unexpected frame: {other:?}"),
    }
}

async fn send(socket: &mut Socket, id: u64, channel: &str, args: Value) {
    let frame = json!({ "t": "invoke", "id": id, "channel": channel, "args": args });
    socket.send(Message::text(frame.to_string())).await.expect("send");
    socket.flush().await.expect("flush");
}

async fn connect(server: &RpcServer) -> Socket {
    let mut socket = connect_async(server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    socket
}

async fn rpc(socket: &mut Socket, id: u64, channel: &str, args: Value) -> Value {
    send(socket, id, channel, args).await;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    loop {
        let frame = tokio::time::timeout_at(deadline, next_frame(socket)).await.expect("timeout");
        if frame["t"] == "result" && frame["id"].as_u64() == Some(id) {
            return frame;
        }
    }
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|time| time.as_millis() as i64).unwrap_or(0)
}

fn log_text(env: &Env) -> String {
    std::fs::read_to_string(env.dir.join("pi.log")).unwrap_or_default()
}

async fn open_host(socket: &mut Socket, dir: &PathBuf) -> String {
    let created = rpc(socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    assert_eq!(created["ok"], json!(true), "{created}");
    created["value"]["hostId"].as_str().expect("host").to_string()
}

#[tokio::test]
async fn scheduled_prompt_fires_once() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("sched");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, &env.dir).await;
    let at = now_ms() + 300;
    let scheduled = rpc(
        &mut socket,
        2,
        "session:schedule",
        json!([{
            "targetHostId": host,
            "text": "go",
            "images": [],
            "trigger": { "kind": "at", "atEpochMs": at }
        }]),
    )
    .await;
    assert_eq!(scheduled["value"]["ok"], json!(true), "{scheduled}");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    let mut saw = false;
    while tokio::time::Instant::now() < deadline {
        let frame = tokio::time::timeout_at(deadline, next_frame(&mut socket)).await.expect("wait prompt");
        if frame["channel"] == "pi:event" && frame["value"]["event"]["type"] == "assistant_delta" {
            saw = true;
            break;
        }
    }
    assert!(saw, "scheduled prompt did not run");
    let list = rpc(&mut socket, 3, "session:scheduled-list", json!([])).await;
    assert_eq!(list["value"]["items"].as_array().map(|items| items.len()), Some(0));
    tokio::time::sleep(std::time::Duration::from_millis(700)).await;
    let goes = log_text(&env).lines().filter(|line| line.contains("\"message\":\"go\"")).count();
    assert_eq!(goes, 1);
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn loop_stops_when_agent_calls_loop_stop() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("loop");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, &env.dir).await;
    let started = rpc(&mut socket, 2, "loop:start", json!([host, "again", 3, "done"])).await;
    assert_eq!(started["value"]["active"], json!(true), "{started}");
    let prompted = rpc(&mut socket, 3, "session:prompt", json!([host, "again", [], null])).await;
    assert_eq!(prompted["value"]["ok"], json!(true), "{prompted}");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut stopped = false;
    while tokio::time::Instant::now() < deadline {
        let frame = tokio::time::timeout_at(deadline, next_frame(&mut socket)).await.expect("loop event");
        let event = &frame["value"]["event"];
        if event["type"] == "loop_state" && event["info"]["active"] == false && event["info"]["reason"] == "exit" {
            stopped = true;
            break;
        }
    }
    assert!(stopped, "loop did not stop on loop_stop");
    let again = log_text(&env).lines().filter(|line| line.contains("\"message\":\"again\"")).count();
    assert_eq!(again, 1, "loop spawned another iteration after stop");
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn handoff_opens_linked_session_with_prompt() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("handoff");
    settings::set(&json!({ "handoffEnabled": true })).expect("settings");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, &env.dir).await;
    let prompted = rpc(&mut socket, 2, "session:prompt", json!([host, "emit-handoff", [], null])).await;
    assert_eq!(prompted["value"]["ok"], json!(true), "{prompted}");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut created = false;
    while tokio::time::Instant::now() < deadline {
        let frame = tokio::time::timeout_at(deadline, next_frame(&mut socket)).await.expect("handoff");
        if frame["channel"] == "pi:event" && frame["value"]["event"]["type"] == "handoff_created" {
            created = true;
            break;
        }
    }
    assert!(created, "handoff_created missing");
    let log = log_text(&env);
    assert!(log.contains("\"parentSession\":"), "lineage missing: {log}");
    assert!(log.contains("carry context"), "handoff prompt missing: {log}");
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn prompt_sends_attachment_as_base64_and_keeps_file() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("img");
    std::env::set_var("PIWRIGHT_FAKE_IMAGE", "1");
    let file = env.dir.join(".pi").join("attachments").join("pic.png");
    std::fs::create_dir_all(file.parent().expect("parent")).expect("dir");
    std::fs::write(&file, b"PNGDATA").expect("write");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, &env.dir).await;
    let prompted = rpc(&mut socket, 2, "session:prompt", json!([host, "look", ["pic.png"], null])).await;
    assert_eq!(prompted["value"]["ok"], json!(true), "{prompted}");
    let log = log_text(&env);
    assert!(log.contains("UE5HREFUQQ=="), "base64 missing: {log}");
    assert_eq!(std::fs::read(&file).expect("file"), b"PNGDATA");
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}
