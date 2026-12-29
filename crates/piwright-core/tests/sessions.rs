#![allow(clippy::await_holding_lock)]

use futures_util::{SinkExt, StreamExt};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

static ENV_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

mod common;

fn fresh_dir(tag: &str) -> std::path::PathBuf {
    common::isolate_user_data();
    let dir = std::env::temp_dir().join(format!("pwr-sessions-{tag}-{}", std::process::id()));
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
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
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

async fn collect_events(socket: &mut Socket, count: usize) -> Vec<Value> {
    let mut events = Vec::new();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    while events.len() < count {
        let frame = tokio::time::timeout_at(deadline, next_frame(socket))
            .await
            .expect("event timeout");
        if frame["t"].as_str() == Some("event") && frame["channel"].as_str() == Some("pi:event") {
            events.push(frame["value"].clone());
        }
    }
    events
}

async fn wait_status(socket: &mut Socket, host: &str) -> Value {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let frame = tokio::time::timeout_at(deadline, next_frame(socket))
            .await
            .expect("status timeout");
        if frame["t"].as_str() == Some("event")
            && frame["channel"].as_str() == Some("pi:status")
            && frame["value"]["hostId"].as_str() == Some(host)
        {
            return frame["value"].clone();
        }
    }
}

async fn wait_ready(socket: &mut Socket, host: &str) {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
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

async fn wait_ready_all(socket: &mut Socket, hosts: &[String]) {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
    let mut ready: std::collections::HashSet<String> = std::collections::HashSet::new();
    while ready.len() < hosts.len() {
        let frame = tokio::time::timeout_at(deadline, next_frame(socket))
            .await
            .expect("ready timeout");
        if frame["t"].as_str() == Some("event")
            && frame["channel"].as_str() == Some("pi:status")
            && frame["value"]["state"].as_str() == Some("ready")
            && frame["value"]["hostId"].as_str().is_some_and(|host| hosts.contains(&host.to_string()))
        {
            ready.insert(frame["value"]["hostId"].as_str().expect("hostId").to_string());
        }
    }
}

async fn wait_title(socket: &mut Socket, host: &str, title: &str, seen: &[Value]) {
    if seen
        .iter()
        .any(|status| status["hostId"].as_str() == Some(host) && status["title"].as_str() == Some(title))
    {
        return;
    }
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let frame = tokio::time::timeout_at(deadline, next_frame(socket))
            .await
            .expect("title timeout");
        if frame["t"].as_str() == Some("event")
            && frame["channel"].as_str() == Some("pi:status")
            && frame["value"]["hostId"].as_str() == Some(host)
            && frame["value"]["title"].as_str() == Some(title)
        {
            return;
        }
    }
}

async fn collect_frames(socket: &mut Socket, id: u64, min_events: usize, min_statuses: usize) -> (Value, Vec<Value>, Vec<Value>) {
    let mut events = Vec::new();
    let mut statuses = Vec::new();
    let mut result = None;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        if result.is_some() && events.len() >= min_events && statuses.len() >= min_statuses {
            return (result.expect("result"), events, statuses);
        }
        let frame = tokio::time::timeout_at(deadline, next_frame(socket))
            .await
            .expect("frame timeout");
        match frame["t"].as_str() {
            Some("result") if frame["id"].as_u64() == Some(id) => result = Some(frame),
            Some("event") => match frame["channel"].as_str() {
                Some("pi:event") => events.push(frame["value"].clone()),
                Some("pi:status") => statuses.push(frame["value"].clone()),
                _ => {}
            },
            _ => {}
        }
    }
}

fn event_bodies(values: &[Value]) -> Vec<Value> {
    values.iter().map(|value| value["event"].clone()).collect()
}

fn turn_bodies(values: &[Value]) -> Vec<Value> {
    event_bodies(values).into_iter().filter(|body| body["type"] != json!("session_stats")).collect()
}

fn read_tabs(user: &std::path::Path) -> Vec<Value> {
    let text = std::fs::read_to_string(user.join("settings.json")).unwrap_or_default();
    let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    value.get("openSessionTabs").and_then(Value::as_array).cloned().unwrap_or_default()
}

async fn drop_server(server: RpcServer) {
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

fn set_pi_env(session_file: &str) {
    std::env::set_var("PIWRIGHT_PI_BIN", env!("CARGO_BIN_EXE_pi_fake"));
    std::env::set_var("PIWRIGHT_PI_ARGS", "--rpc");
    std::env::set_var("PIWRIGHT_FAKE_SESSION", session_file);
}

async fn live_smoke_backend(tag: &str, kind: &str) {
    if std::env::var("PIWRIGHT_LIVE_SMOKE").as_deref() != Ok("1") {
        return;
    }
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    for name in ["PIWRIGHT_PI_BIN", "PIWRIGHT_PI_ARGS", "PIWRIGHT_FAKE_SESSION"] {
        std::env::remove_var(name);
    }
    let dir = fresh_dir(tag);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": kind, "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true), "live session must start: {created:?}");
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let _ = collect_events(&mut socket, 1).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "Reply with exactly one word: ping", [], null])).await;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(150);
    let mut text = String::new();
    let mut saw_turn_end = false;
    while !saw_turn_end {
        let frame = tokio::time::timeout_at(deadline, next_frame(&mut socket))
            .await
            .expect("live turn timeout");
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
    assert!(!text.trim().is_empty(), "live pi must stream assistant text");
    let listed = invoke_list(&mut socket, 3, &host).await;
    assert!(matches!(listed["state"].as_str(), Some("ready") | Some("idle")), "session must be settled after the turn: {listed:?}");
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

async fn invoke_list(socket: &mut Socket, id: u64, host: &str) -> Value {
    send_invoke_args(socket, id, "sessions:list", json!([])).await;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let frame = tokio::time::timeout_at(deadline, next_frame(socket)).await.expect("list timeout");
        if frame["t"].as_str() == Some("result") && frame["id"].as_u64() == Some(id) {
            let active = frame["value"]["active"].as_array().cloned().unwrap_or_default();
            return active.into_iter().find(|entry| entry["hostId"].as_str() == Some(host)).unwrap_or(Value::Null);
        }
    }
}

#[tokio::test]
async fn live_smoke_native() {
    live_smoke_backend("live-native", "native").await;
}

#[tokio::test]
async fn live_smoke_wsl() {
    if !cfg!(windows) {
        return;
    }
    live_smoke_backend("live-wsl", "wsl").await;
}

#[tokio::test]
async fn delete_history_refuses_active_session_file() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("delete-active");
    let agent_home = fresh_dir("delete-active-home");
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent_home);
    let encoded = dir
        .to_string_lossy()
        .trim_start_matches(['/', '\\'])
        .replace([':', '\\', '/'], "-");
    let session_path = agent_home.join("sessions").join(format!("--{encoded}--")).join("s.jsonl");
    std::fs::create_dir_all(session_path.parent().expect("parent")).expect("dir");
    std::fs::write(&session_path, "{\"type\":\"session\",\"id\":\"s\",\"cwd\":\"x\"}\n").expect("file");
    set_pi_env(&session_path.to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir.to_string_lossy() }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true), "{created:?}");
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let _ = collect_events(&mut socket, 1).await;
    let project = json!({ "kind": "native", "dir": dir.to_string_lossy() });
    send_invoke_args(&mut socket, 2, "sessions:delete-history", json!([project, session_path.to_string_lossy()])).await;
    let (result, _) = collect(&mut socket, 2, 0).await;
    assert_eq!(result["value"]["error"], json!("Session is active — close it first"));
    assert!(session_path.exists(), "active session file must survive");
    send_invoke_args(&mut socket, 3, "sessions:close", json!([host])).await;
    let (closed, _) = collect(&mut socket, 3, 0).await;
    assert_eq!(closed["value"]["ok"], json!(true), "{closed:?}");
    send_invoke_args(&mut socket, 4, "sessions:delete-history", json!([project, session_path.to_string_lossy()])).await;
    let (result, _) = collect(&mut socket, 4, 0).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    assert!(!session_path.exists(), "closed session file must be deleted");
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
    std::fs::remove_dir_all(&agent_home).ok();
}

#[tokio::test]
async fn prompt_go_streams_turn_and_deltas() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("go");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true));
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let handshake = collect_events(&mut socket, 1).await;
    assert_eq!(
        handshake[0]["event"],
        json!({ "type": "session_stats", "tokens": { "input": 1200, "output": 340, "cacheRead": 500, "cacheWrite": 12 } })
    );
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "go", [], null])).await;
    let (result, events) = collect(&mut socket, 2, 4).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    let events = turn_bodies(&events);
    assert_eq!(events.len(), 4);
    assert_eq!(events[0], json!({ "type": "turn_start", "external": false }));
    assert_eq!(events[1], json!({ "type": "assistant_delta", "text": "pong" }));
    assert_eq!(events[2], json!({ "type": "stream_speed", "kind": "text", "tps": null }));
    assert_eq!(events[3]["type"], json!("turn_end"));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn native_session_starts_from_pi_path_setting() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("native-path");
    let user = fresh_dir("native-path-user");
    let agent = fresh_dir("native-path-agent");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::set_var("PIWRIGHT_PI_ARGS", "--rpc");
    std::env::set_var("PIWRIGHT_FAKE_SESSION", dir.join("fake.jsonl"));
    piwright_core::settings::set(&json!({ "piPathNative": env!("CARGO_BIN_EXE_pi_fake") })).expect("settings");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true), "{created:?}");
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let _ = collect_events(&mut socket, 1).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "go", [], null])).await;
    let (result, events) = collect(&mut socket, 2, 4).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    assert!(turn_bodies(&events).iter().any(|body| body["type"] == json!("turn_end")));
    drop_server(server).await;
    common::restore_user_data();
    for name in ["PIWRIGHT_RUST_AGENT_HOME", "PIWRIGHT_PI_ARGS", "PIWRIGHT_FAKE_SESSION"] {
        std::env::remove_var(name);
    }
    std::fs::remove_dir_all(&dir).ok();
    std::fs::remove_dir_all(&user).ok();
    std::fs::remove_dir_all(&agent).ok();
}

#[tokio::test]
async fn replay_edit_turn_fixture_translates_full_turn() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("replay-edit");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_FAKE_REPLAY", concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/pi/edit-turn.jsonl"));
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true));
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let _ = collect_events(&mut socket, 1).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "replay", [], null])).await;
    let mut events: Vec<Value> = Vec::new();
    let mut result: Option<Value> = None;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(20);
    while result.is_none() || !events.iter().any(|value| value["event"]["type"] == json!("turn_result")) {
        let frame = tokio::time::timeout_at(deadline, next_frame(&mut socket))
            .await
            .unwrap_or_else(|_| panic!("frame timeout; result={:?} count={} last={:?}", result.is_some(), events.len(), events.last()));
        match frame["t"].as_str() {
            Some("result") if frame["id"].as_u64() == Some(2) => result = Some(frame),
            Some("event") if frame["channel"].as_str() == Some("pi:event") => events.push(frame["value"].clone()),
            _ => {}
        }
    }
    let result = result.expect("result");
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    let bodies = turn_bodies(&events);
    let user = bodies.iter().find(|body| body["type"] == json!("user_message")).expect("user_message");
    assert_eq!(user["text"], json!("Read a.txt, then use the edit tool to replace world with there in a.txt. Then reply done."));
    let text: String = bodies
        .iter()
        .filter(|body| body["type"] == json!("assistant_delta"))
        .map(|body| body["text"].as_str().unwrap_or(""))
        .collect();
    assert_eq!(text, "done");
    let thought: String = bodies
        .iter()
        .filter(|body| body["type"] == json!("thought_delta"))
        .map(|body| body["text"].as_str().unwrap_or(""))
        .collect();
    assert!(thought.starts_with("The user wants me to"), "unexpected thinking: {thought}");
    let starts: Vec<&str> = bodies
        .iter()
        .filter(|body| body["type"] == json!("tool_start"))
        .map(|body| body["call"]["name"].as_str().unwrap_or(""))
        .collect();
    assert_eq!(starts, vec!["read", "edit"]);
    let ends: Vec<&Value> = bodies.iter().filter(|body| body["type"] == json!("tool_end")).collect();
    assert_eq!(ends.len(), 2);
    assert_eq!(ends[0]["call"]["args"], json!({ "path": "a.txt" }), "tool_end must reuse tool_start args");
    assert_eq!(ends[0]["result"]["text"], json!("hello\nworld\n"));
    let patch = ends[1]["result"]["patch"].as_str().expect("edit patch");
    assert!(patch.contains("-world") && patch.contains("+there"), "patch: {patch}");
    let context = bodies.iter().rev().find(|body| body["type"] == json!("context_usage")).expect("context_usage");
    assert_eq!(context["used"], json!(1895));
    assert!(bodies.iter().any(|body| body["type"] == json!("turn_end")), "turn_end must arrive");
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::env::remove_var("PIWRIGHT_FAKE_REPLAY");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn hold_then_steer_queues_and_abort_ends_turn() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("hold-steer-abort");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let _ = collect_events(&mut socket, 1).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "hold", [], null])).await;
    let (result, events) = collect(&mut socket, 2, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    assert_eq!(turn_bodies(&events), vec![json!({ "type": "turn_start", "external": false })]);
    send_invoke_args(&mut socket, 3, "session:prompt", json!([host, "steer-text", [], "steer"])).await;
    let (result, events) = collect(&mut socket, 3, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    assert_eq!(
        turn_bodies(&events),
        vec![json!({ "type": "queue_update", "steering": ["steer-text"], "followUp": [] })]
    );
    send_invoke_args(&mut socket, 4, "session:abort", json!([host])).await;
    let (result, events) = collect(&mut socket, 4, 1).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    assert_eq!(turn_bodies(&events), vec![json!({ "type": "turn_end" })]);
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn queue_clear_returns_texts_and_emits_empty_update() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("queue-clear");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let _ = collect_events(&mut socket, 1).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "hold", [], null])).await;
    let (result, _) = collect(&mut socket, 2, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    send_invoke_args(&mut socket, 3, "session:prompt", json!([host, "one", [], "steer"])).await;
    let (result, _) = collect(&mut socket, 3, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    send_invoke_args(&mut socket, 4, "session:prompt", json!([host, "two", [], "followUp"])).await;
    let (result, _) = collect(&mut socket, 4, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    send_invoke_args(&mut socket, 5, "session:queue-clear", json!([host])).await;
    let (result, events) = collect(&mut socket, 5, 1).await;
    assert_eq!(
        result["value"],
        json!({ "ok": true, "error": null, "cleared": { "steering": ["one"], "followUp": ["two"] } })
    );
    assert_eq!(
        turn_bodies(&events),
        vec![json!({ "type": "queue_update", "steering": [], "followUp": [] })]
    );
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn queue_remove_while_streaming_requeues_rest() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("queue-remove");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let _ = collect_events(&mut socket, 1).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "hold", [], null])).await;
    let (result, _) = collect(&mut socket, 2, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    send_invoke_args(&mut socket, 3, "session:prompt", json!([host, "a", [], "steer"])).await;
    let (result, _) = collect(&mut socket, 3, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    send_invoke_args(&mut socket, 4, "session:prompt", json!([host, "b", [], "steer"])).await;
    let (result, _) = collect(&mut socket, 4, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    send_invoke_args(&mut socket, 5, "session:prompt", json!([host, "c", [], "followUp"])).await;
    let (result, _) = collect(&mut socket, 5, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    send_invoke_args(&mut socket, 6, "session:queue-remove", json!([host, "steering", 0])).await;
    let (result, _) = collect(&mut socket, 6, 0).await;
    assert_eq!(
        result["value"],
        json!({ "ok": true, "error": null, "cleared": { "steering": [], "followUp": [] } })
    );
    send_invoke_args(&mut socket, 7, "session:queue-clear", json!([host])).await;
    let (result, _) = collect(&mut socket, 7, 0).await;
    assert_eq!(
        result["value"],
        json!({ "ok": true, "error": null, "cleared": { "steering": ["b"], "followUp": ["c"] } })
    );
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn queue_take_while_streaming_returns_removed() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("queue-take");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let _ = collect_events(&mut socket, 1).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "hold", [], null])).await;
    let (result, _) = collect(&mut socket, 2, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    send_invoke_args(&mut socket, 3, "session:prompt", json!([host, "a", [], "steer"])).await;
    let (result, _) = collect(&mut socket, 3, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    send_invoke_args(&mut socket, 4, "session:prompt", json!([host, "b", [], "steer"])).await;
    let (result, _) = collect(&mut socket, 4, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    send_invoke_args(&mut socket, 5, "session:queue-take", json!([host, "steering", 0])).await;
    let (result, _) = collect(&mut socket, 5, 0).await;
    assert_eq!(
        result["value"],
        json!({ "ok": true, "error": null, "cleared": { "steering": ["a"], "followUp": [] } })
    );
    send_invoke_args(&mut socket, 6, "session:queue-clear", json!([host])).await;
    let (result, _) = collect(&mut socket, 6, 0).await;
    assert_eq!(
        result["value"],
        json!({ "ok": true, "error": null, "cleared": { "steering": ["b"], "followUp": [] } })
    );
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn queue_convert_while_streaming_moves_item() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("queue-convert");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let _ = collect_events(&mut socket, 1).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "hold", [], null])).await;
    let (result, _) = collect(&mut socket, 2, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    send_invoke_args(&mut socket, 3, "session:prompt", json!([host, "a", [], "steer"])).await;
    let (result, _) = collect(&mut socket, 3, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    send_invoke_args(&mut socket, 4, "session:prompt", json!([host, "b", [], "steer"])).await;
    let (result, _) = collect(&mut socket, 4, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    send_invoke_args(&mut socket, 5, "session:queue-convert", json!([host, "steering", 0, "followUp"])).await;
    let (result, _) = collect(&mut socket, 5, 0).await;
    assert_eq!(
        result["value"],
        json!({ "ok": true, "error": null, "cleared": { "steering": [], "followUp": [] } })
    );
    send_invoke_args(&mut socket, 6, "session:queue-clear", json!([host])).await;
    let (result, _) = collect(&mut socket, 6, 0).await;
    assert_eq!(
        result["value"],
        json!({ "ok": true, "error": null, "cleared": { "steering": ["b"], "followUp": ["a"] } })
    );
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn queue_take_when_idle_returns_whole_queue() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("queue-idle");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_FAKE_QUEUE", r#"{"steering":["a"],"followUp":["c"]}"#);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let _ = collect_events(&mut socket, 1).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "go", [], null])).await;
    let (result, _) = collect(&mut socket, 2, 0).await;
    assert_eq!(result["value"]["ok"], json!(true));
    send_invoke_args(&mut socket, 3, "session:queue-take", json!([host, "steering", 0])).await;
    let (result, _) = collect(&mut socket, 3, 0).await;
    assert_eq!(
        result["value"],
        json!({ "ok": true, "error": null, "cleared": { "steering": ["a"], "followUp": ["c"] } })
    );
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::env::remove_var("PIWRIGHT_FAKE_QUEUE");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn queue_validation_rejects_bad_kind_index_and_host() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("queue-validation");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let _ = collect_events(&mut socket, 1).await;
    send_invoke_args(&mut socket, 2, "session:queue-remove", json!([host, "bogus", 0])).await;
    let (result, _) = collect(&mut socket, 2, 0).await;
    assert_eq!(result["value"], json!({ "ok": false, "error": "Unknown queue kind" }));
    send_invoke_args(&mut socket, 3, "session:queue-remove", json!([host, "steering", -1])).await;
    let (result, _) = collect(&mut socket, 3, 0).await;
    assert_eq!(result["value"], json!({ "ok": false, "error": "Invalid queue index" }));
    send_invoke_args(&mut socket, 4, "session:queue-convert", json!([host, "steering", 0, "bogus"])).await;
    let (result, _) = collect(&mut socket, 4, 0).await;
    assert_eq!(result["value"], json!({ "ok": false, "error": "Unknown queue kind" }));
    send_invoke_args(&mut socket, 5, "session:queue-clear", json!(["nope"])).await;
    let (result, _) = collect(&mut socket, 5, 0).await;
    assert_eq!(result["value"], json!({ "ok": false, "error": "Session not found" }));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn abort_retry_cancels_pending_retry() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("abort-retry");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let _ = collect_events(&mut socket, 1).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "hold-retry", [], null])).await;
    let (result, events) = collect(&mut socket, 2, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    assert_eq!(
        turn_bodies(&events),
        vec![json!({
            "type": "retry_start",
            "retry": { "attempt": 1, "maxAttempts": 3, "delayMs": 60000, "errorMessage": "boom" }
        })]
    );
    send_invoke_args(&mut socket, 3, "session:abort-retry", json!([host])).await;
    let (result, events) = collect(&mut socket, 3, 2).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    assert_eq!(
        turn_bodies(&events),
        vec![
            json!({ "type": "retry_end", "end": { "success": false, "attempt": 1, "finalError": "Retry cancelled" } }),
            json!({ "type": "turn_end" })
        ]
    );
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn tool_update_and_end_reach_ui_events() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("tool-events");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let _ = collect_events(&mut socket, 1).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "again", [], null])).await;
    let (result, events) = collect(&mut socket, 2, 5).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    let events = turn_bodies(&events);
    assert_eq!(events[0]["type"], json!("turn_start"));
    assert_eq!(events[1], json!({
        "type": "tool_start",
        "call": { "id": "t1", "name": "bash", "args": {}, "parentToolCallId": null }
    }));
    assert_eq!(events[2], json!({ "type": "tool_update", "id": "t1", "text": "partial output" }));
    assert_eq!(events[3], json!({
        "type": "tool_end",
        "call": { "id": "t1", "name": "bash", "args": {}, "parentToolCallId": null },
        "result": { "text": "done output", "isError": true, "patch": "--- a\n+++ b", "durationMs": 1234 }
    }));
    assert_eq!(events[4]["type"], json!("turn_end"));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn replay_batches_stay_one_per_open() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("replay");
    let session_file = dir.join("fake.jsonl");
    set_pi_env(&session_file.to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    // sessions:new отвечает до handshake; файл сессии прописывает get_state, поэтому открытие ждём ready.
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "sessions:open", json!([{ "kind": "native", "dir": dir }, session_file.to_string_lossy(), null])).await;
    let (opened, events) = collect(&mut socket, 2, 1).await;
    assert_eq!(opened["value"], json!({ "ok": true, "error": null, "hostId": host }));
    assert_eq!(events.len(), 1);
    let batch = &events[0]["event"];
    assert_eq!(batch["type"], json!("replay_batch"));
    assert_eq!(batch["events"].as_array().expect("batch").len(), 9);
    assert_eq!(batch["events"][0], json!({ "type": "injected_user_message", "text": "one" }));
    assert_eq!(batch["events"][1], json!({ "type": "injected_user_message", "text": "two" }));
    assert_eq!(batch["events"][2], json!({ "type": "assistant_delta", "text": "pong" }));
    assert_eq!(batch["events"][3], json!({
        "type": "tool_start",
        "call": { "id": "r1", "name": "bash", "args": { "command": "ls" }, "parentToolCallId": null }
    }));
    assert_eq!(batch["events"][4], json!({
        "type": "tool_end",
        "call": { "id": "r1", "name": "bash", "args": { "command": "ls" }, "parentToolCallId": null },
        "result": { "text": "listed", "isError": false, "patch": "--- a\n+++ b", "durationMs": 42 }
    }));
    send_invoke_args(&mut socket, 3, "sessions:open", json!([{ "kind": "native", "dir": dir }, session_file.to_string_lossy(), null])).await;
    let (opened_again, events_again) = collect(&mut socket, 3, 1).await;
    assert_eq!(opened_again["value"]["hostId"], json!(host));
    assert_eq!(events_again.len(), 1);
    assert_eq!(events_again[0]["event"]["events"].as_array().expect("batch").len(), 9);
    send_invoke_args(&mut socket, 4, "sessions:list", json!([])).await;
    let (listed, _) = collect(&mut socket, 4, 0).await;
    assert_eq!(listed["value"]["active"].as_array().expect("active").len(), 1);
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn replay_batch_reconstructs_thoughts_compaction_and_turn_result() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("replay-reconstruct");
    let session_file = dir.join("fake.jsonl");
    set_pi_env(&session_file.to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "sessions:open", json!([{ "kind": "native", "dir": dir }, session_file.to_string_lossy(), null])).await;
    let (opened, events) = collect(&mut socket, 2, 1).await;
    assert_eq!(opened["value"]["hostId"], json!(host));
    let batch = events[0]["event"]["events"].as_array().expect("batch").clone();
    assert_eq!(batch.len(), 9);
    assert_eq!(batch[5], json!({ "type": "thought_delta", "text": "deep thought" }));
    assert_eq!(batch[6], json!({ "type": "assistant_delta", "text": "after" }));
    assert_eq!(batch[7], json!({
        "type": "compaction_end",
        "end": { "reason": "manual", "tokensBefore": 1234, "tokensAfter": null, "aborted": false, "error": null, "willRetry": false }
    }));
    assert_eq!(batch[8]["type"], json!("turn_result"));
    assert_eq!(batch[8]["usage"]["inputTokens"], json!(30));
    assert_eq!(batch[8]["usage"]["outputTokens"], json!(12));
    assert_eq!(batch[8]["usage"]["cacheReadTokens"], json!(4));
    assert_eq!(batch[8]["usage"]["cacheWriteTokens"], json!(1));
    assert_eq!(batch[8]["usage"]["reasoningTokens"], json!(null));
    assert_eq!(batch[8]["usage"]["contextTokens"], json!(44));
    let speed = &batch[8]["usage"]["speed"];
    assert_eq!(speed["ttftMs"], json!(null));
    assert_eq!(speed["tokensPerSecond"].as_f64(), Some(6.0));
    assert_eq!(batch[8]["usage"]["durationMs"], json!(52000));
    assert!(batch[8].get("durationMs").is_none());
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn new_session_replies_before_pi_startup_and_socket_stays_live() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("slow-start");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_FAKE_STARTUP_MS", "6000");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let began = tokio::time::Instant::now();
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true));
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    assert!(began.elapsed() < std::time::Duration::from_secs(4), "sessions:new waited for the pi handshake");
    send_invoke_args(&mut socket, 2, "ping", json!([])).await;
    let (pong, _) = collect(&mut socket, 2, 0).await;
    assert_eq!(pong["value"], json!("pong"));
    send_invoke_args(&mut socket, 3, "sessions:list", json!([])).await;
    let (listed, _) = collect(&mut socket, 3, 0).await;
    let active = listed["value"]["active"].as_array().expect("active").clone();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0]["state"], json!("starting"));
    wait_ready(&mut socket, &host).await;
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_FAKE_STARTUP_MS");
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn two_clients_receive_identical_pi_events() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("two-clients");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut first = connect(&server).await;
    let mut second = connect(&server).await;
    send_invoke_args(&mut first, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut first, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let _ = collect_events(&mut first, 1).await;
    let _ = collect_events(&mut second, 1).await;
    send_invoke_args(&mut first, 2, "session:prompt", json!([host, "go", [], null])).await;
    let (result_first, events_first) = collect(&mut first, 2, 4).await;
    let events_second = collect_events(&mut second, 4).await;
    assert_eq!(result_first["value"], json!({ "ok": true, "error": null }));
    // session_stats после хода приходит асинхронно, поэтому окно collect у двух клиентов может
    // захватить разное его количество: сравниваем перевод pi-событий без него.
    assert_eq!(turn_bodies(&events_first), turn_bodies(&events_second));
    assert_eq!(turn_bodies(&events_first).len(), 4);
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn set_model_updates_status_and_rejects_empty_key() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("set-model");
    let user = fresh_dir("set-model-user");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let status = wait_status(&mut socket, &host).await;
    assert_eq!(status["hostId"], json!(host));
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut model = Value::Null;
    while model.is_null() {
        send_invoke_args(&mut socket, 2, "sessions:list", json!([])).await;
        let (listed, _) = collect(&mut socket, 2, 0).await;
        let active = listed["value"]["active"].as_array().expect("active").clone();
        assert_eq!(active.len(), 1);
        model = active[0]["model"].clone();
        if model.is_null() {
            if tokio::time::Instant::now() >= deadline {
                panic!("sessions:list never reported a model");
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }
    assert_eq!(model, json!("fake/fake"));
    send_invoke_args(&mut socket, 3, "session:set-model", json!([host, ""])).await;
    let (empty, _) = collect(&mut socket, 3, 0).await;
    assert_eq!(empty["value"], json!({ "ok": false, "error": "Model key is empty" }));
    send_invoke_args(&mut socket, 4, "session:set-model", json!([host, "other/model"])).await;
    let (result, _) = collect(&mut socket, 4, 0).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    send_invoke_args(&mut socket, 5, "sessions:list", json!([])).await;
    let (listed, _) = collect(&mut socket, 5, 0).await;
    let active = listed["value"]["active"].as_array().expect("active").clone();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0]["model"], json!("other/model"));
    let saved: Value = serde_json::from_str(
        &std::fs::read_to_string(user.join("settings.json")).expect("settings file"),
    )
    .expect("valid json");
    assert_eq!(saved["lastModel"], json!("other/model"));
    drop_server(server).await;
    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&user).ok();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn close_stops_session_and_forgets_it() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("close");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let status = wait_status(&mut socket, &host).await;
    assert_eq!(status["hostId"], json!(host));
    send_invoke_args(&mut socket, 2, "sessions:close", json!([host, false])).await;
    let (result, _) = collect(&mut socket, 2, 0).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    let quiet = tokio::time::timeout(std::time::Duration::from_secs(3), next_frame(&mut socket)).await;
    assert!(quiet.is_err(), "closed host must not emit further frames");
    send_invoke_args(&mut socket, 3, "sessions:list", json!([])).await;
    let (listed, _) = collect(&mut socket, 3, 0).await;
    assert_eq!(listed["value"]["active"], json!([]));
    send_invoke_args(&mut socket, 4, "session:prompt", json!([host, "go", [], null])).await;
    let (prompt, _) = collect(&mut socket, 4, 0).await;
    assert_eq!(prompt["value"]["ok"], json!(false));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn rename_updates_title_and_rejects_empty_name() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("rename");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    send_invoke_args(&mut socket, 2, "sessions:rename", json!([host, ""])).await;
    let (empty, _) = collect(&mut socket, 2, 0).await;
    assert_eq!(empty["value"], json!({ "ok": false, "error": "Session name is empty" }));
    send_invoke_args(&mut socket, 3, "sessions:rename", json!([host, "New Name"])).await;
    let (result, events) = collect(&mut socket, 3, 1).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    assert_eq!(
        event_bodies(&events),
        vec![json!({ "type": "session_name", "name": "New Name" })]
    );
    send_invoke_args(&mut socket, 4, "sessions:list", json!([])).await;
    let (listed, _) = collect(&mut socket, 4, 0).await;
    let active = listed["value"]["active"].as_array().expect("active").clone();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0]["title"], json!("New Name"));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn set_thinking_updates_status_and_persists_choice() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("set-thinking");
    let user = fresh_dir("set-thinking-user");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_FAKE_THINKING_LEVELS", "off,low,high");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let status = wait_status(&mut socket, &host).await;
    assert_eq!(status["hostId"], json!(host));
    send_invoke_args(&mut socket, 2, "session:set-thinking", json!([host, "high"])).await;
    let (result, _) = collect(&mut socket, 2, 0).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    send_invoke_args(&mut socket, 3, "sessions:list", json!([])).await;
    let (listed, _) = collect(&mut socket, 3, 0).await;
    let active = listed["value"]["active"].as_array().expect("active").clone();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0]["thinkingLevel"], json!("high"));
    let saved: Value = serde_json::from_str(
        &std::fs::read_to_string(user.join("settings.json")).expect("settings file"),
    )
    .expect("valid json");
    assert_eq!(saved["lastThinkingLevel"], json!("high"));
    assert_eq!(saved["thinkingLevelByModel"], json!({ "fake/fake": "high" }));
    send_invoke_args(&mut socket, 4, "session:set-thinking", json!([host, ""])).await;
    let (empty, _) = collect(&mut socket, 4, 0).await;
    assert_eq!(empty["value"], json!({ "ok": false, "error": "Thinking level is empty" }));
    send_invoke_args(&mut socket, 5, "session:set-thinking", json!([host, "max"])).await;
    let (rejected, _) = collect(&mut socket, 5, 0).await;
    assert_eq!(rejected["value"]["ok"], json!(false));
    assert!(rejected["value"]["error"].as_str().is_some_and(|error| !error.is_empty()));
    send_invoke_args(&mut socket, 6, "sessions:list", json!([])).await;
    let (listed_again, _) = collect(&mut socket, 6, 0).await;
    let active_again = listed_again["value"]["active"].as_array().expect("active").clone();
    assert_eq!(active_again[0]["thinkingLevel"], json!("high"));
    drop_server(server).await;
    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_FAKE_THINKING_LEVELS");
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&user).ok();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn new_session_seeds_thinking_from_settings() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("seed-thinking");
    let user = fresh_dir("seed-thinking-user");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_FAKE_THINKING_LEVELS", "off,low,high");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    std::fs::write(user.join("settings.json"), json!({ "lastThinkingLevel": "low" }).to_string()).expect("seed settings");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "sessions:list", json!([])).await;
    let (listed, _) = collect(&mut socket, 2, 0).await;
    let active = listed["value"]["active"].as_array().expect("active").clone();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0]["thinkingLevel"], json!("low"));
    let saved: Value = serde_json::from_str(
        &std::fs::read_to_string(user.join("settings.json")).expect("settings file"),
    )
    .expect("valid json");
    assert_eq!(saved["thinkingLevelByModel"], json!({}));
    drop_server(server).await;
    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_FAKE_THINKING_LEVELS");
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&user).ok();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn new_session_inherits_last_model_and_its_thinking_level() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("inherit-model");
    let user = fresh_dir("inherit-model-user");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_FAKE_THINKING_LEVELS", "off,low,high");
    std::env::set_var(
        "PIWRIGHT_FAKE_MODELS",
        r#"[{"provider":"fake","id":"fake","name":"fake"},{"provider":"other","id":"model","name":"model","reasoning":true}]"#,
    );
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    std::fs::write(
        user.join("settings.json"),
        json!({ "lastModel": "other/model", "thinkingLevelByModel": { "other/model": "low" } }).to_string(),
    )
    .expect("seed settings");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "sessions:list", json!([])).await;
    let (listed, _) = collect(&mut socket, 2, 0).await;
    let active = listed["value"]["active"].as_array().expect("active").clone();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0]["model"], json!("other/model"));
    assert_eq!(active[0]["thinkingLevel"], json!("low"));
    drop_server(server).await;
    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_FAKE_THINKING_LEVELS");
    std::env::remove_var("PIWRIGHT_FAKE_MODELS");
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&user).ok();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn set_model_restores_thinking_for_new_model() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("restore-thinking");
    let user = fresh_dir("restore-thinking-user");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_FAKE_THINKING_LEVELS", "off,low,high");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    std::fs::write(user.join("settings.json"), json!({ "thinkingLevelByModel": { "other/model": "low" } }).to_string()).expect("seed settings");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let status = wait_status(&mut socket, &host).await;
    assert_eq!(status["hostId"], json!(host));
    send_invoke_args(&mut socket, 2, "session:set-thinking", json!([host, "high"])).await;
    let (result, _) = collect(&mut socket, 2, 0).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    send_invoke_args(&mut socket, 3, "session:set-model", json!([host, "other/model"])).await;
    let (switched, _) = collect(&mut socket, 3, 0).await;
    assert_eq!(switched["value"], json!({ "ok": true, "error": null }));
    send_invoke_args(&mut socket, 4, "sessions:list", json!([])).await;
    let (listed, _) = collect(&mut socket, 4, 0).await;
    let active = listed["value"]["active"].as_array().expect("active").clone();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0]["model"], json!("other/model"));
    assert_eq!(active[0]["thinkingLevel"], json!("low"));
    drop_server(server).await;
    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_FAKE_THINKING_LEVELS");
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&user).ok();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn set_thinking_unknown_host_fails() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("thinking-unknown");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "session:set-thinking", json!(["no-such-host", "high"])).await;
    let (result, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(result["value"], json!({ "ok": false, "error": "Session not found" }));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn session_commands_returns_decoded_entries() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("commands-list");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_FAKE_COMMANDS", "help,usage");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:commands", json!([host])).await;
    let (result, _) = collect(&mut socket, 2, 0).await;
    assert_eq!(
        result["value"],
        json!({ "ok": true, "error": null, "commands": [
            { "name": "help", "description": "", "source": "extension" },
            { "name": "usage", "description": "", "source": "extension" }
        ] })
    );
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_FAKE_COMMANDS");
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn session_commands_unknown_host_fails() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("commands-unknown");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "session:commands", json!(["no-such-host"])).await;
    let (result, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(result["value"], json!({ "ok": false, "error": "Session not found", "commands": [] }));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn session_context_breakdown_returns_estimate() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("context-breakdown");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:context-breakdown", json!([host])).await;
    let (result, _) = collect(&mut socket, 2, 0).await;
    assert_eq!(
        result["value"],
        json!({
            "ok": true,
            "error": null,
            "breakdown": {
                "contextTokens": 44,
                "userMessages": 2,
                "assistantText": 6,
                "assistantToolCalls": 5,
                "toolResults": 2,
                "other": 23,
                "systemAndTools": 6
            }
        })
    );
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn session_context_breakdown_unknown_host_fails() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("context-breakdown-unknown");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "session:context-breakdown", json!(["no-such-host"])).await;
    let (result, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(result["value"], json!({ "ok": false, "error": "Session not found", "breakdown": null }));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

async fn collect_result_and_first_status(socket: &mut Socket, id: u64) -> (Value, Value) {
    let mut result = None;
    let mut status = None;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    while result.is_none() || status.is_none() {
        let frame = tokio::time::timeout_at(deadline, next_frame(socket))
            .await
            .expect("frame timeout");
        match frame["t"].as_str() {
            Some("result") if frame["id"].as_u64() == Some(id) => result = Some(frame),
            Some("event") if frame["channel"].as_str() == Some("pi:status") && status.is_none() => {
                status = Some(frame["value"].clone());
            }
            _ => {}
        }
    }
    (result.expect("result"), status.expect("status"))
}

async fn wait_ready_status(socket: &mut Socket, host: &str) -> Value {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let frame = tokio::time::timeout_at(deadline, next_frame(socket))
            .await
            .expect("ready timeout");
        if frame["t"].as_str() == Some("event")
            && frame["channel"].as_str() == Some("pi:status")
            && frame["value"]["hostId"].as_str() == Some(host)
            && frame["value"]["state"].as_str() == Some("ready")
        {
            return frame["value"].clone();
        }
    }
}

async fn collect_result_and_status(socket: &mut Socket, id: u64) -> (Value, Option<Value>) {
    let mut result = None;
    let mut status = None;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    while result.is_none() || status.is_none() {
        let frame = tokio::time::timeout_at(deadline, next_frame(socket))
            .await
            .expect("frame timeout");
        match frame["t"].as_str() {
            Some("result") if frame["id"].as_u64() == Some(id) => result = Some(frame),
            Some("event") if frame["channel"].as_str() == Some("pi:status") => status = Some(frame["value"].clone()),
            _ => {}
        }
    }
    (result.expect("result"), status)
}

#[tokio::test]
async fn models_refresh_reloads_catalog_with_command() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("refresh-cmd");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_FAKE_COMMANDS", "piwright-refresh-models");
    std::env::set_var("PIWRIGHT_FAKE_MODELS", r#"[{"provider":"fake","id":"refreshed","name":"refreshed"}]"#);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "models:refresh", json!([])).await;
    let (result, status) = collect_result_and_status(&mut socket, 2).await;
    assert_eq!(result["ok"], json!(true));
    assert!(result["value"].is_null());
    let status = status.expect("status event");
    let models = status["models"].as_array().expect("models array");
    assert_eq!(models.len(), 1);
    assert_eq!(models[0]["provider"], json!("fake"));
    assert_eq!(models[0]["id"], json!("refreshed"));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_FAKE_COMMANDS");
    std::env::remove_var("PIWRIGHT_FAKE_MODELS");
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn models_refresh_without_command_still_reloads_models() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("refresh-nocmd");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_FAKE_MODELS", r#"[{"provider":"fake","id":"refreshed","name":"refreshed"}]"#);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "models:refresh", json!([])).await;
    let (result, status) = collect_result_and_status(&mut socket, 2).await;
    assert_eq!(result["ok"], json!(true));
    let status = status.expect("status event");
    let models = status["models"].as_array().expect("models array");
    assert_eq!(models.len(), 1);
    assert_eq!(models[0]["id"], json!("refreshed"));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_FAKE_MODELS");
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn new_session_seeds_models_from_cache_before_handshake() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("cache-seed");
    let user = fresh_dir("cache-seed-user");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    std::env::set_var("PIWRIGHT_FAKE_STARTUP_MS", "1500");
    std::env::set_var("PIWRIGHT_FAKE_MODELS", r#"[{"provider":"live","id":"m2","name":"live"}]"#);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_secs();
    std::fs::write(
        user.join("models-cache.json"),
        json!({
            "version": 1,
            "entries": {
                "native": {
                    "updatedAt": now,
                    "sourceMtime": null,
                    "models": [{ "provider": "cached", "id": "m1", "name": "cached", "contextWindow": 0, "imageInput": false, "thinkingLevels": ["off"] }],
                    "thinkingLevels": ["off"]
                }
            }
        })
        .to_string(),
    )
    .expect("cache file");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, first) = collect_result_and_first_status(&mut socket, 1).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    assert_eq!(first["models"][0]["provider"], json!("cached"));
    let ready = wait_ready_status(&mut socket, &host).await;
    assert_eq!(ready["models"][0]["provider"], json!("live"));
    drop_server(server).await;
    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_FAKE_STARTUP_MS");
    std::env::remove_var("PIWRIGHT_FAKE_MODELS");
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
    std::fs::remove_dir_all(&user).ok();
}

#[tokio::test]
async fn open_tabs_persist_rename_and_close() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("tabs-basic");
    let user = fresh_dir("tabs-basic-user");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    let tabs = read_tabs(&user);
    assert_eq!(tabs.len(), 1);
    assert_eq!(tabs[0]["project"]["kind"], json!("native"));
    assert_eq!(tabs[0]["project"]["dir"], json!(dir.to_string_lossy()));
    assert_eq!(tabs[0]["sessionFile"], json!(dir.join("fake.jsonl").to_string_lossy()));
    assert_eq!(tabs[0]["title"], json!("Fake"));
    send_invoke_args(&mut socket, 2, "sessions:rename", json!([host, "Renamed"])).await;
    let (result, _) = collect(&mut socket, 2, 0).await;
    assert_eq!(result["value"]["ok"], json!(true));
    let tabs = read_tabs(&user);
    assert_eq!(tabs.len(), 1);
    assert_eq!(tabs[0]["title"], json!("Renamed"));
    send_invoke_args(&mut socket, 3, "sessions:close", json!([host, false])).await;
    let (result, _) = collect(&mut socket, 3, 0).await;
    assert_eq!(result["value"]["ok"], json!(true));
    assert!(read_tabs(&user).is_empty());
    drop_server(server).await;
    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
    std::fs::remove_dir_all(&user).ok();
}

#[tokio::test]
async fn activate_project_restores_deferred_tabs() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir_a = fresh_dir("tabs-a");
    let dir_b = fresh_dir("tabs-b");
    let user = fresh_dir("tabs-user");
    let fake = dir_a.join("fake.jsonl");
    set_pi_env(&fake.to_string_lossy());
    std::env::set_var("PIWRIGHT_FAKE_STARTUP_MS", "1500");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    let key_a = format!("native\u{0}{}", dir_a.to_string_lossy().replace('\\', "/"));
    let tab_b_path = dir_b.join("fake.jsonl");
    let tab_b_file = tab_b_path.to_string_lossy();
    let tab_b = json!({ "project": { "kind": "native", "dir": dir_b }, "sessionFile": tab_b_file });
    std::fs::write(
        user.join("settings.json"),
        json!({
            "openSessionTabs": [
                { "project": { "kind": "native", "dir": dir_a }, "sessionFile": fake.to_string_lossy(), "title": "Tab One" },
                { "project": { "kind": "native", "dir": dir_a }, "sessionFile": dir_a.join("second.jsonl").to_string_lossy() },
                tab_b
            ]
        })
        .to_string(),
    )
    .expect("seed settings");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:activate-project", json!([key_a])).await;
    let (result, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(result["ok"], json!(true));
    send_invoke_args(&mut socket, 2, "sessions:list", json!([])).await;
    let (listed, _) = collect(&mut socket, 2, 0).await;
    let active = listed["value"]["active"].as_array().expect("active").clone();
    assert_eq!(active.len(), 2);
    let titles: Vec<String> = active.iter().map(|s| s["title"].as_str().unwrap_or("").to_string()).collect();
    assert!(titles.contains(&"Tab One".to_string()), "seeded title must show before handshake: {titles:?}");
    let mut hosts: Vec<String> = active.iter().map(|s| s["hostId"].as_str().unwrap_or("").to_string()).collect();
    hosts.sort();
    wait_ready_all(&mut socket, &hosts).await;
    send_invoke_args(&mut socket, 3, "sessions:list", json!([])).await;
    let (listed, _) = collect(&mut socket, 3, 0).await;
    let active = listed["value"]["active"].as_array().expect("active").clone();
    assert_eq!(active.len(), 2);
    assert!(active.iter().all(|s| s["sessionFile"].as_str() == Some(fake.to_string_lossy().as_ref())));
    let tabs = read_tabs(&user);
    assert_eq!(tabs.len(), 2);
    assert!(tabs.iter().any(|tab| tab["project"]["dir"].as_str() == Some(dir_b.to_string_lossy().as_ref())));
    assert!(tabs.iter().any(|tab| tab["project"]["dir"].as_str() == Some(dir_a.to_string_lossy().as_ref())));
    send_invoke_args(&mut socket, 4, "sessions:activate-project", json!([key_a])).await;
    let (result, _) = collect(&mut socket, 4, 0).await;
    assert_eq!(result["ok"], json!(true));
    send_invoke_args(&mut socket, 5, "sessions:list", json!([])).await;
    let (listed, _) = collect(&mut socket, 5, 0).await;
    let active = listed["value"]["active"].as_array().expect("active").clone();
    assert_eq!(active.len(), 2);
    let mut again: Vec<String> = active.iter().map(|s| s["hostId"].as_str().unwrap_or("").to_string()).collect();
    again.sort();
    assert_eq!(again, hosts);
    let tabs = read_tabs(&user);
    assert_eq!(tabs.len(), 2);
    assert!(tabs.iter().any(|tab| tab["sessionFile"] == json!(tab_b_file)));
    assert!(tabs.iter().any(|tab| tab["sessionFile"] == json!(fake.to_string_lossy().as_ref())));
    send_invoke_args(&mut socket, 6, "sessions:activate-project", json!(["native\u{0}/nowhere"])).await;
    let (result, _) = collect(&mut socket, 6, 0).await;
    assert_eq!(result["ok"], json!(true));
    assert_eq!(read_tabs(&user).len(), 2);
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_FAKE_STARTUP_MS");
    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir_a).ok();
    std::fs::remove_dir_all(&dir_b).ok();
    std::fs::remove_dir_all(&user).ok();
}

#[tokio::test]
async fn agent_rename_updates_title_and_status() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("agent-rename");
    let user = fresh_dir("agent-rename-user");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "rename-me", [], null])).await;
    let (result, events, statuses) = collect_frames(&mut socket, 2, 1, 1).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    assert!(
        event_bodies(&events).contains(&json!({ "type": "session_name", "name": "Agent Named" })),
        "agent rename must reach the ui: {events:?}"
    );
    assert_eq!(statuses[0]["title"], json!("Agent Named"));
    drop_server(server).await;
    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
    std::fs::remove_dir_all(&user).ok();
}

#[tokio::test]
async fn auto_session_rename_applies_generated_title() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("auto-rename");
    let user = fresh_dir("auto-rename-user");
    let agent = fresh_dir("auto-rename-agent");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    std::env::set_var("PIWRIGHT_FAKE_NAME", "");
    std::env::set_var("PIWRIGHT_FAKE_LOG", user.join("pi.log"));
    std::fs::write(user.join("settings.json"), json!({ "autoSessionRename": true }).to_string()).expect("seed settings");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "hello world foo bar", [], null])).await;
    let (result, _events, statuses) = collect_frames(&mut socket, 2, 0, 1).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    wait_title(&mut socket, &host, "Auto Title", &statuses).await;
    let log = std::fs::read_to_string(user.join("pi.log")).expect("pi log");
    assert!(log.contains("set_session_name"), "rename must reach pi: {log}");
    drop_server(server).await;
    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::env::remove_var("PIWRIGHT_FAKE_NAME");
    std::env::remove_var("PIWRIGHT_FAKE_LOG");
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
    std::fs::remove_dir_all(&user).ok();
    std::fs::remove_dir_all(&agent).ok();
}

#[tokio::test]
async fn auto_session_rename_does_not_block_prompt() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("auto-rename-async");
    let user = fresh_dir("auto-rename-async-user");
    let agent = fresh_dir("auto-rename-async-agent");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    std::env::set_var("PIWRIGHT_FAKE_NAME", "");
    std::env::set_var("PIWRIGHT_FAKE_LOG", user.join("pi.log"));
    std::fs::write(user.join("settings.json"), json!({ "autoSessionRename": true }).to_string()).expect("seed settings");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    std::env::set_var("PIWRIGHT_FAKE_STARTUP_MS", "1500");
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "hello world foo bar", [], null])).await;
    let (result, events, _statuses) = collect_frames(&mut socket, 2, 0, 0).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    assert!(
        !event_bodies(&events).iter().any(|body| body["type"] == json!("session_name")),
        "rename must not land before the prompt result: {events:?}"
    );
    wait_title(&mut socket, &host, "Auto Title", &[]).await;
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_FAKE_STARTUP_MS");
    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::env::remove_var("PIWRIGHT_FAKE_NAME");
    std::env::remove_var("PIWRIGHT_FAKE_LOG");
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
    std::fs::remove_dir_all(&user).ok();
    std::fs::remove_dir_all(&agent).ok();
}

#[tokio::test]
async fn title_spawn_loads_provider_extensions() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("provext-title");
    let user = fresh_dir("provext-title-user");
    let agent = fresh_dir("provext-title-agent");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    std::env::set_var("PIWRIGHT_FAKE_NAME", "");
    std::env::set_var("PIWRIGHT_FAKE_LOG", user.join("pi.log"));
    std::env::set_var("PIWRIGHT_FAKE_ARGV", user.join("pi-argv.log"));
    std::fs::write(user.join("settings.json"), json!({ "autoSessionRename": true }).to_string()).expect("seed settings");
    std::fs::create_dir_all(agent.join("extensions")).expect("extensions dir");
    std::fs::write(agent.join("extensions").join("prov.ts"), "pi.registerProvider(\"prov\", {})\n").expect("prov");
    std::fs::write(agent.join("extensions").join("plain.ts"), "export const note = 1\n").expect("plain");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "hello world foo bar", [], null])).await;
    let (result, _events, statuses) = collect_frames(&mut socket, 2, 0, 1).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    wait_title(&mut socket, &host, "Auto Title", &statuses).await;
    let argv = std::fs::read_to_string(user.join("pi-argv.log")).expect("argv log");
    let prov = agent.join("extensions").join("prov.ts").to_string_lossy().into_owned();
    assert!(argv.contains(&prov), "title spawn must load provider extension: {argv}");
    assert!(!argv.contains("plain.ts"), "non-provider extension must stay out: {argv}");
    drop_server(server).await;
    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::env::remove_var("PIWRIGHT_FAKE_NAME");
    std::env::remove_var("PIWRIGHT_FAKE_LOG");
    std::env::remove_var("PIWRIGHT_FAKE_ARGV");
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
    std::fs::remove_dir_all(&user).ok();
    std::fs::remove_dir_all(&agent).ok();
}

#[tokio::test]
async fn auto_session_rename_disabled_keeps_seed_title() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("auto-rename-off");
    let user = fresh_dir("auto-rename-off-user");
    let agent = fresh_dir("auto-rename-off-agent");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    std::env::set_var("PIWRIGHT_FAKE_NAME", "");
    std::env::set_var("PIWRIGHT_FAKE_LOG", user.join("pi.log"));
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "hello world foo bar", [], null])).await;
    let (result, _events, _statuses) = collect_frames(&mut socket, 2, 0, 0).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    send_invoke_args(&mut socket, 3, "sessions:list", json!([])).await;
    let (listed, _) = collect(&mut socket, 3, 0).await;
    let active = listed["value"]["active"].as_array().expect("active").clone();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0]["title"], json!("New Chat"));
    let log = std::fs::read_to_string(user.join("pi.log")).expect("pi log");
    assert!(!log.contains("set_session_name"), "no rename without the flag: {log}");
    drop_server(server).await;
    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::env::remove_var("PIWRIGHT_FAKE_NAME");
    std::env::remove_var("PIWRIGHT_FAKE_LOG");
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
    std::fs::remove_dir_all(&user).ok();
    std::fs::remove_dir_all(&agent).ok();
}

#[tokio::test]
async fn turn_boundary_status_streaming_then_ready() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("status-turn");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "go", [], null])).await;
    let (result, events, statuses) = collect_frames(&mut socket, 2, 4, 2).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    let bodies = turn_bodies(&events);
    assert_eq!(bodies.len(), 4);
    assert_eq!(bodies[2], json!({ "type": "stream_speed", "kind": "text", "tps": null }));
    assert_eq!(bodies[3]["type"], json!("turn_end"));
    assert_eq!(statuses[0]["state"], json!("streaming"));
    assert_eq!(statuses[0]["dot"], json!("busy"));
    assert_eq!(statuses[1]["state"], json!("ready"));
    assert_eq!(statuses[1]["dot"], json!("idle"));
    assert_eq!(statuses[1]["error"], Value::Null);
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn subagent_hold_reports_waiting_dot() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("status-sub-hold");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "sub-hold", [], null])).await;
    let (result, _events, statuses) = collect_frames(&mut socket, 2, 0, 2).await;
    assert_eq!(result["value"]["ok"], json!(true));
    assert_eq!(statuses[1]["state"], json!("waiting"));
    assert_eq!(statuses[1]["dot"], json!("waiting"));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn subagent_completion_returns_ready() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("status-sub-done");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_LOOP_GRACE_MS", "50");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "sub-done", [], null])).await;
    let (result, _events, statuses) = collect_frames(&mut socket, 2, 0, 3).await;
    assert_eq!(result["value"]["ok"], json!(true));
    assert_eq!(statuses[1]["state"], json!("waiting"));
    assert_eq!(statuses[1]["dot"], json!("waiting"));
    assert_eq!(statuses[2]["state"], json!("ready"));
    assert_eq!(statuses[2]["dot"], json!("idle"));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_LOOP_GRACE_MS");
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn dialog_confirm_dot_roundtrip() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("status-dlg-confirm");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "dlg-confirm", [], null])).await;
    let (result, _events, statuses) = collect_frames(&mut socket, 2, 0, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    assert_eq!(statuses[0]["dot"], json!("confirm"));
    send_invoke_args(
        &mut socket,
        3,
        "session:respond-dialog",
        json!([host, "d1", { "kind": "confirmed", "confirmed": true }]),
    )
    .await;
    let (answered, _events, statuses) = collect_frames(&mut socket, 3, 0, 1).await;
    assert_eq!(answered["value"]["ok"], json!(true));
    assert_eq!(statuses[0]["dot"], json!("idle"));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn dialog_input_dot_question() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("status-dlg-input");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "dlg-input", [], null])).await;
    let (result, _events, statuses) = collect_frames(&mut socket, 2, 0, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    assert_eq!(statuses[0]["dot"], json!("question"));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn error_turn_status_and_recovery() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("status-err");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "err-turn", [], null])).await;
    let (result, events, statuses) = collect_frames(&mut socket, 2, 2, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    let bodies = turn_bodies(&events);
    let turn_error = bodies
        .iter()
        .find(|event| event["type"] == json!("turn_error"))
        .unwrap_or_else(|| panic!("no turn_error event in {bodies:?}"));
    assert_eq!(turn_error["message"], json!("boom"));
    let turn_end = bodies
        .iter()
        .find(|event| event["type"] == json!("turn_end"))
        .unwrap_or_else(|| panic!("no turn_end event in {bodies:?}"));
    assert_eq!(turn_end["error"], json!("boom"));
    assert_eq!(statuses[0]["state"], json!("error"));
    assert_eq!(statuses[0]["dot"], json!("error"));
    assert_eq!(statuses[0]["error"], json!("boom"));
    send_invoke_args(&mut socket, 3, "session:prompt", json!([host, "go", [], null])).await;
    let (recovery, _events, statuses) = collect_frames(&mut socket, 3, 0, 1).await;
    assert_eq!(recovery["value"]["ok"], json!(true));
    assert_eq!(statuses[0]["state"], json!("streaming"));
    assert_eq!(statuses[0]["dot"], json!("busy"));
    assert_eq!(statuses[0]["error"], Value::Null);
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn evt_usage_emits_context_usage_and_turn_result() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("evt-usage");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true));
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "evt-usage", [], null])).await;
    let (result, events) = collect(&mut socket, 2, 7).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    let bodies = turn_bodies(&events);
    assert_eq!(bodies.len(), 7);
    assert_eq!(bodies[0], json!({ "type": "turn_start", "external": false }));
    assert_eq!(bodies[1], json!({ "type": "assistant_message_start" }));
    assert_eq!(bodies[2], json!({ "type": "assistant_delta", "text": "hello" }));
    assert_eq!(bodies[3], json!({ "type": "stream_speed", "kind": "text", "tps": null }));
    assert_eq!(bodies[4], json!({ "type": "context_usage", "used": 500, "size": 1000 }));
    assert_eq!(bodies[5]["type"], json!("turn_end"));
    assert_eq!(bodies[6]["type"], json!("turn_result"));
    let usage = &bodies[6]["usage"];
    assert_eq!(usage["inputTokens"], json!(100));
    assert_eq!(usage["outputTokens"], json!(20));
    assert_eq!(usage["cacheReadTokens"], json!(5));
    assert_eq!(usage["cacheWriteTokens"], json!(2));
    assert_eq!(usage["reasoningTokens"], json!(7));
    assert_eq!(usage["contextTokens"], json!(500));
    let speed = &usage["speed"];
    assert!(speed.is_object(), "speed must be an object: {speed}");
    let ttft = &speed["ttftMs"];
    assert!(ttft.is_number() && ttft.as_f64().expect("number") > 0.0, "ttftMs must be positive: {ttft}");
    let tps = &speed["tokensPerSecond"];
    assert!(tps.is_number() && tps.as_f64().expect("number") > 0.0, "tokensPerSecond must be positive: {tps}");
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn evt_compact_emits_context_usage_before_compaction_end() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("evt-compact");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true));
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "evt-compact", [], null])).await;
    let (result, events) = collect(&mut socket, 2, 3).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    let bodies = turn_bodies(&events);
    assert_eq!(bodies.len(), 3);
    assert_eq!(bodies[0], json!({ "type": "compaction_start", "reason": "threshold" }));
    assert_eq!(bodies[1], json!({ "type": "context_usage", "used": 500, "size": 1000 }));
    assert_eq!(bodies[2], json!({
        "type": "compaction_end",
        "end": { "reason": "threshold", "tokensBefore": 900, "tokensAfter": 500, "aborted": false, "error": null, "willRetry": false }
    }));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn evt_retry_emits_retry_start_and_end() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("evt-retry");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true));
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "evt-retry", [], null])).await;
    let (result, events) = collect(&mut socket, 2, 2).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    let bodies = turn_bodies(&events);
    assert_eq!(bodies.len(), 2);
    assert_eq!(bodies[0], json!({
        "type": "retry_start",
        "retry": { "attempt": 1, "maxAttempts": 3, "delayMs": 1500, "errorMessage": "boom" }
    }));
    assert_eq!(bodies[1], json!({
        "type": "retry_end",
        "end": { "success": true, "attempt": 2, "finalError": null }
    }));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn evt_speed_emits_numeric_then_null_stream_speed() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("evt-speed");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true));
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "evt-speed", [], null])).await;
    let (result, events) = collect(&mut socket, 2, 7).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    let bodies = turn_bodies(&events);
    assert_eq!(bodies.len(), 7);
    assert_eq!(bodies[0]["type"], json!("turn_start"));
    assert_eq!(bodies[1]["type"], json!("assistant_message_start"));
    assert_eq!(bodies[2]["type"], json!("thought_delta"));
    assert_eq!(bodies[3]["type"], json!("thought_delta"));
    let numeric = &bodies[4];
    assert_eq!(numeric["type"], json!("stream_speed"));
    assert_eq!(numeric["kind"], json!("thinking"));
    let tps = &numeric["tps"];
    assert!(tps.is_number() && tps.as_f64().expect("number") > 0.0, "numeric tps must be positive: {tps}");
    assert_eq!(bodies[5], json!({ "type": "stream_speed", "kind": "thinking", "tps": null }));
    assert_eq!(bodies[6]["type"], json!("turn_end"));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn evt_extension_error_becomes_notify() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("evt-ext-err");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true));
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "evt-ext-err", [], null])).await;
    let (result, events) = collect(&mut socket, 2, 1).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    assert_eq!(turn_bodies(&events), vec![json!({ "type": "notify", "message": "bad ext", "isError": true })]);
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn evt_error_turn_has_no_turn_result() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("evt-turn-err");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true));
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "evt-turn-err", [], null])).await;
    let (result, events) = collect(&mut socket, 2, 6).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    let bodies = turn_bodies(&events);
    assert_eq!(bodies.len(), 6);
    let types: Vec<&str> = bodies.iter().map(|body| body["type"].as_str().expect("type")).collect();
    assert_eq!(types, vec!["turn_start", "assistant_message_start", "assistant_delta", "stream_speed", "turn_error", "turn_end"]);
    assert_eq!(bodies[3], json!({ "type": "stream_speed", "kind": "text", "tps": null }));
    assert_eq!(bodies[4], json!({ "type": "turn_error", "message": "kaboom" }));
    assert_eq!(bodies[5], json!({ "type": "turn_end", "error": "kaboom" }));
    assert!(
        !bodies.iter().any(|body| body["type"] == json!("turn_result")),
        "error turn must not emit turn_result: {bodies:?}"
    );
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn session_stats_arrives_at_handshake_before_prompt() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("stats-handshake");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true));
    let events = collect_events(&mut socket, 1).await;
    assert_eq!(
        events,
        vec![json!({
            "hostId": created["value"]["hostId"],
            "event": { "type": "session_stats", "tokens": { "input": 1200, "output": 340, "cacheRead": 500, "cacheWrite": 12 } }
        })]
    );
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

fn prompt_messages(log: &std::path::Path) -> Vec<String> {
    let Ok(text) = std::fs::read_to_string(log) else {
        return Vec::new();
    };
    text.lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|frame| frame["type"].as_str() == Some("prompt"))
        .filter_map(|frame| frame["message"].as_str().map(str::to_string))
        .collect()
}

fn count_usage_prompts(log: &std::path::Path) -> usize {
    prompt_messages(log)
        .iter()
        .filter(|message| message.as_str() == "/xai-usage status on")
        .count()
}

fn count_slash_prompts(log: &std::path::Path) -> usize {
    prompt_messages(log).iter().filter(|message| message.starts_with('/')).count()
}

#[tokio::test]
async fn usage_probe_fires_for_xai_providers_once_per_visit() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("usage-probe");
    let user = fresh_dir("usage-probe-user");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    let log = dir.join("fake.log");
    std::env::set_var("PIWRIGHT_FAKE_LOG", &log);
    std::env::set_var(
        "PIWRIGHT_FAKE_MODELS",
        r#"[{"provider":"p","id":"m","name":"m","contextWindow":1000},{"provider":"xai","id":"grok-4.7","name":"Grok 4.7","contextWindow":1000},{"provider":"xai-auth","id":"grok-4.7","name":"Grok 4.7","contextWindow":1000}]"#,
    );
    std::env::set_var("PIWRIGHT_FAKE_COMMANDS", "xai-usage");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true));
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "go", [], null])).await;
    let (result, _) = collect(&mut socket, 2, 0).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    assert_eq!(count_usage_prompts(&log), 0, "default fake model must not be probed");
    let mut id = 3;
    for (key, expected) in [("xai/grok-4.7", 1), ("xai/grok-4.7", 1), ("p/m", 1), ("xai-auth/grok-4.7", 2)] {
        send_invoke_args(&mut socket, id, "session:set-model", json!([host.clone(), key])).await;
        let (result, _) = collect(&mut socket, id, 0).await;
        assert_eq!(result["value"], json!({ "ok": true, "error": null }), "set-model {key}");
        assert_eq!(count_usage_prompts(&log), expected, "probe count after set-model {key}");
        id += 1;
    }
    std::env::set_var("PIWRIGHT_FAKE_SESSION", dir.join("fake2.jsonl"));
    std::env::remove_var("PIWRIGHT_FAKE_COMMANDS");
    let log2 = dir.join("fake2.log");
    std::env::set_var("PIWRIGHT_FAKE_LOG", &log2);
    send_invoke_args(&mut socket, id, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, id, 0).await;
    let host2 = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host2).await;
    id += 1;
    send_invoke_args(&mut socket, id, "session:set-model", json!([host2, "xai/grok-4.7"])).await;
    let (result, _) = collect(&mut socket, id, 0).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    assert_eq!(count_usage_prompts(&log2), 0, "no probe without the extension command");
    assert_eq!(count_slash_prompts(&log2), 0, "no slash prompt without the extension command");
    std::env::set_var("PIWRIGHT_FAKE_SESSION", dir.join("fake3.jsonl"));
    std::env::set_var("PIWRIGHT_FAKE_MODEL", "xai/grok-4.7");
    std::env::set_var("PIWRIGHT_FAKE_COMMANDS", "xai-usage");
    let log3 = dir.join("fake3.log");
    std::env::set_var("PIWRIGHT_FAKE_LOG", &log3);
    send_invoke_args(&mut socket, id, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, id, 0).await;
    let host3 = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host3).await;
    assert_eq!(count_usage_prompts(&log3), 0, "startup must not probe");
    id += 1;
    send_invoke_args(&mut socket, id, "session:prompt", json!([host3, "go", [], null])).await;
    let (result, _) = collect(&mut socket, id, 0).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    assert_eq!(count_usage_prompts(&log3), 1, "first prompt probes the xAI model pi reports");
    id += 1;
    send_invoke_args(&mut socket, id, "session:prompt", json!([host3, "go", [], null])).await;
    let (result, _) = collect(&mut socket, id, 0).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    assert_eq!(count_usage_prompts(&log3), 1, "once per provider");
    drop_server(server).await;
    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::env::remove_var("PIWRIGHT_FAKE_LOG");
    std::env::remove_var("PIWRIGHT_FAKE_MODELS");
    std::env::remove_var("PIWRIGHT_FAKE_COMMANDS");
    std::env::remove_var("PIWRIGHT_FAKE_MODEL");
    std::fs::remove_dir_all(&user).ok();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn session_stats_arrives_again_after_turn_end() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("stats-turn");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    send_invoke_args(&mut socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true));
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut socket, &host).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "go", [], null])).await;
    let (result, events) = collect(&mut socket, 2, 5).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    let bodies = event_bodies(&events);
    let end = bodies
        .iter()
        .position(|body| body["type"] == json!("turn_end"))
        .unwrap_or_else(|| panic!("no turn_end event in {bodies:?}"));
    let tokens = json!({ "input": 1200, "output": 340, "cacheRead": 500, "cacheWrite": 12 });
    assert_eq!(
        bodies[end + 1..],
        [json!({ "type": "session_stats", "tokens": tokens })][..],
        "session_stats must follow turn_end: {bodies:?}"
    );
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

async fn wait_frame(socket: &mut Socket, channel: &str, predicate: impl Fn(&Value) -> bool) -> Value {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let frame = tokio::time::timeout_at(deadline, next_frame(socket))
            .await
            .expect("frame timeout");
        if frame["t"].as_str() == Some("event")
            && frame["channel"].as_str() == Some(channel)
            && predicate(&frame["value"])
        {
            return frame["value"].clone();
        }
    }
}

async fn open_native_host(socket: &mut Socket, dir: &std::path::Path) -> String {
    send_invoke_args(socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true), "{created:?}");
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(socket, &host).await;
    host
}

async fn wait_list_state(socket: &mut Socket, host: &str, state: &str) -> Value {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut id = 500;
    loop {
        id += 1;
        send_invoke_args(socket, id, "sessions:list", json!([])).await;
        let (list, _) = collect(socket, id, 0).await;
        let rows = list["value"]["active"].as_array().cloned().unwrap_or_default();
        if let Some(row) = rows.iter().find(|row| row["hostId"] == json!(host)) {
            if row["state"] == json!(state) {
                return row.clone();
            }
        }
        assert!(tokio::time::Instant::now() < deadline, "no {state} state in {list:?}");
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn pi_exit_mid_turn_keeps_entry_and_ends_turn() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("pi-exit");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_native_host(&mut socket, &dir).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "die-mid-turn", [], null])).await;
    let (prompted, _) = collect(&mut socket, 2, 0).await;
    assert_eq!(prompted["value"], json!({ "ok": true, "error": null }), "{prompted:?}");
    let error = wait_frame(&mut socket, "pi:event", |value| {
        value["hostId"] == json!(host) && value["event"]["type"] == json!("turn_error")
    })
    .await;
    assert_eq!(error["event"]["message"], json!("pi exited"), "{error:?}");
    let end = wait_frame(&mut socket, "pi:event", |value| {
        value["hostId"] == json!(host) && value["event"]["type"] == json!("turn_end")
    })
    .await;
    assert_eq!(end["event"]["error"], json!("pi exited"), "{end:?}");
    let status = wait_frame(&mut socket, "pi:status", |value| {
        value["hostId"] == json!(host) && value["state"] == json!("disconnected")
    })
    .await;
    assert_eq!(status["error"], json!("pi exited"), "{status:?}");
    send_invoke_args(&mut socket, 3, "sessions:list", json!([])).await;
    let (list, _) = collect(&mut socket, 3, 0).await;
    let rows = list["value"]["active"].as_array().cloned().unwrap_or_default();
    assert!(rows.iter().any(|row| row["hostId"] == json!(host)), "entry must stay: {list:?}");
    send_invoke_args(&mut socket, 4, "session:abort", json!([host])).await;
    let (aborted, _) = collect(&mut socket, 4, 0).await;
    assert_eq!(
        aborted["value"],
        json!({ "ok": false, "error": "pi connection is not running" }),
        "{aborted:?}"
    );
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn prompt_after_pi_exit_restarts_pi_with_session_file() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("pi-restart");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    let argv_log = dir.join("argv.log");
    std::env::set_var("PIWRIGHT_FAKE_ARGV", &argv_log);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_native_host(&mut socket, &dir).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "die-mid-turn", [], null])).await;
    let (_, _) = collect(&mut socket, 2, 0).await;
    wait_list_state(&mut socket, &host, "disconnected").await;
    send_invoke_args(&mut socket, 3, "session:prompt", json!([host, "go", [], null])).await;
    let (restarted, events) = collect(&mut socket, 3, 4).await;
    assert_eq!(restarted["value"], json!({ "ok": true, "error": null }), "{restarted:?}");
    let bodies = turn_bodies(&events);
    assert!(
        bodies.iter().any(|body| body["type"] == json!("turn_start")),
        "{bodies:?}"
    );
    wait_frame(&mut socket, "pi:event", |value| {
        value["hostId"] == json!(host) && value["event"]["type"] == json!("turn_end")
    })
    .await;
    let argv = std::fs::read_to_string(&argv_log).unwrap_or_default();
    let lines: Vec<&str> = argv.lines().collect();
    assert!(lines.len() >= 2, "pi must be spawned again: {argv:?}");
    assert!(
        lines.iter().any(|line| line.contains("--session")),
        "restart must resume the session file: {argv:?}"
    );
    drop_server(server).await;
    for name in ["PIWRIGHT_PI_BIN", "PIWRIGHT_PI_ARGS", "PIWRIGHT_FAKE_SESSION", "PIWRIGHT_FAKE_ARGV"] {
        std::env::remove_var(name);
    }
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn abort_timeout_kills_hung_pi_and_next_prompt_restarts() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("abort-timeout");
    set_pi_env(&dir.join("fake.jsonl").to_string_lossy());
    std::env::set_var("PIWRIGHT_ABORT_TIMEOUT_MS", "200");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_native_host(&mut socket, &dir).await;
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "hang-abort", [], null])).await;
    let (prompted, _) = collect(&mut socket, 2, 0).await;
    assert_eq!(prompted["value"], json!({ "ok": true, "error": null }), "{prompted:?}");
    send_invoke_args(&mut socket, 3, "session:abort", json!([host])).await;
    let (aborted, _) = collect(&mut socket, 3, 0).await;
    assert_eq!(
        aborted["value"],
        json!({ "ok": false, "error": "pi is not responding — connection restarted" }),
        "{aborted:?}"
    );
    wait_list_state(&mut socket, &host, "disconnected").await;
    send_invoke_args(&mut socket, 4, "session:prompt", json!([host, "go", [], null])).await;
    let (restarted, events) = collect(&mut socket, 4, 4).await;
    assert_eq!(restarted["value"], json!({ "ok": true, "error": null }), "{restarted:?}");
    let bodies = turn_bodies(&events);
    assert!(
        bodies.iter().any(|body| body["type"] == json!("turn_start")),
        "{bodies:?}"
    );
    wait_frame(&mut socket, "pi:event", |value| {
        value["hostId"] == json!(host) && value["event"]["type"] == json!("turn_end")
    })
    .await;
    drop_server(server).await;
    for name in ["PIWRIGHT_PI_BIN", "PIWRIGHT_PI_ARGS", "PIWRIGHT_FAKE_SESSION", "PIWRIGHT_ABORT_TIMEOUT_MS"] {
        std::env::remove_var(name);
    }
    std::fs::remove_dir_all(&dir).ok();
}
