#![allow(clippy::await_holding_lock)]

use futures_util::{SinkExt, StreamExt};
use piwright_core::daemon::{classify_proto, probe, Probe, DAEMON_PROTO_VERSION};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

static ENV_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn fresh_dir(tag: &str) -> std::path::PathBuf {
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

fn event_bodies(values: &[Value]) -> Vec<Value> {
    values.iter().map(|value| value["event"].clone()).collect()
}

async fn drop_server(server: RpcServer) {
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

fn set_pi_env(session_file: &str) {
    std::env::set_var("PIWRIGHT_PI_BIN", env!("CARGO_BIN_EXE_pi_fake"));
    std::env::set_var("PIWRIGHT_PI_ARGS", "--rpc");
    std::env::set_var("PIWRIGHT_FAKE_SESSION", session_file);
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
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "go", [], null])).await;
    let (result, events) = collect(&mut socket, 2, 3).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    let events = event_bodies(&events);
    assert_eq!(events.len(), 3);
    assert_eq!(events[0], json!({ "type": "turn_start", "external": false }));
    assert_eq!(events[1], json!({ "type": "assistant_delta", "text": "pong" }));
    assert_eq!(events[2]["type"], json!("turn_end"));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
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
    send_invoke_args(&mut socket, 2, "session:prompt", json!([host, "hold", [], null])).await;
    let (result, events) = collect(&mut socket, 2, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    assert_eq!(event_bodies(&events), vec![json!({ "type": "turn_start", "external": false })]);
    send_invoke_args(&mut socket, 3, "session:prompt", json!([host, "steer-text", [], "steer"])).await;
    let (result, events) = collect(&mut socket, 3, 1).await;
    assert_eq!(result["value"]["ok"], json!(true));
    assert_eq!(
        event_bodies(&events),
        vec![json!({ "type": "queue_update", "steering": ["steer-text"], "followUp": [] })]
    );
    send_invoke_args(&mut socket, 4, "session:abort", json!([host])).await;
    let (result, events) = collect(&mut socket, 4, 1).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    assert_eq!(event_bodies(&events), vec![json!({ "type": "turn_end" })]);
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
    send_invoke_args(&mut socket, 2, "sessions:open", json!([{ "kind": "native", "dir": dir }, session_file.to_string_lossy(), null])).await;
    let (opened, events) = collect(&mut socket, 2, 1).await;
    assert_eq!(opened["value"], json!({ "ok": true, "error": null, "hostId": host }));
    assert_eq!(events.len(), 1);
    let batch = &events[0]["event"];
    assert_eq!(batch["type"], json!("replay_batch"));
    assert_eq!(batch["events"].as_array().expect("batch").len(), 3);
    assert_eq!(batch["events"][0], json!({ "type": "injected_user_message", "text": "one" }));
    assert_eq!(batch["events"][1], json!({ "type": "injected_user_message", "text": "two" }));
    assert_eq!(batch["events"][2], json!({ "type": "assistant_delta", "text": "pong" }));
    send_invoke_args(&mut socket, 3, "sessions:open", json!([{ "kind": "native", "dir": dir }, session_file.to_string_lossy(), null])).await;
    let (opened_again, events_again) = collect(&mut socket, 3, 1).await;
    assert_eq!(opened_again["value"]["hostId"], json!(host));
    assert_eq!(events_again.len(), 1);
    assert_eq!(events_again[0]["event"]["events"].as_array().expect("batch").len(), 3);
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
async fn daemon_keeps_session_after_client_drop_and_rekeys_on_open() {
    let dir = fresh_dir("daemon");
    let fake_session = dir.join("daemon-fake.jsonl");
    let mut daemon = tokio::process::Command::new(env!("CARGO_BIN_EXE_piwright_daemon"))
        .env("PIWRIGHT_RUST_USER_DATA", &dir)
        .env("PIWRIGHT_PI_BIN", env!("CARGO_BIN_EXE_pi_fake"))
        .env("PIWRIGHT_PI_ARGS", "--rpc")
        .env("PIWRIGHT_FAKE_SESSION", &fake_session)
        .spawn()
        .expect("spawn daemon");
    let info = loop {
        match std::fs::read_to_string(dir.join("daemon.json")) {
            Ok(text) => match serde_json::from_str::<Value>(&text) {
                Ok(info) if info.get("port").is_some() && info.get("secret").is_some() => break info,
                _ => {}
            },
            Err(_) => {}
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    };
    let url = format!(
        "ws://127.0.0.1:{}/rpc?s={}",
        info["port"].as_u64().expect("port"),
        info["secret"].as_str().expect("secret")
    );
    let mut first = connect_async(&url).await.expect("connect first").0;
    next_frame(&mut first).await;
    send_invoke_args(&mut first, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(&mut first, 1, 0).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    send_invoke_args(&mut first, 2, "session:prompt", json!([host, "hold", [], null])).await;
    let (held, events) = collect(&mut first, 2, 1).await;
    assert_eq!(held["value"]["ok"], json!(true));
    assert_eq!(events.len(), 1);
    drop(first);
    let mut second = connect_async(&url).await.expect("connect second").0;
    next_frame(&mut second).await;
    send_invoke_args(&mut second, 1, "sessions:list", json!([])).await;
    let (listed, _) = collect(&mut second, 1, 0).await;
    let active = listed["value"]["active"].as_array().expect("active");
    assert_eq!(active.len(), 1);
    assert_eq!(active[0]["hostId"], json!(host));
    send_invoke_args(&mut second, 2, "session:prompt", json!([host, "steer-text", [], "steer"])).await;
    let (steered, _) = collect(&mut second, 2, 1).await;
    assert_eq!(steered["value"]["ok"], json!(true));
    send_invoke_args(&mut second, 3, "sessions:open", json!([{ "kind": "native", "dir": dir }, fake_session.to_string_lossy(), null])).await;
    let (opened, events) = collect(&mut second, 3, 1).await;
    assert_eq!(opened["value"]["hostId"], json!(host));
    assert_eq!(events[0]["event"]["events"].as_array().expect("batch").len(), 3);
    send_invoke_args(&mut second, 4, "sessions:list", json!([])).await;
    let (listed_again, _) = collect(&mut second, 4, 0).await;
    assert_eq!(listed_again["value"]["active"].as_array().expect("active").len(), 1);
    daemon.kill().await.expect("kill daemon");
    let _ = daemon.wait().await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn proto_skew_is_reported_without_spawn() {
    let dir = fresh_dir("skew");
    std::fs::write(
        dir.join("daemon.json"),
        json!({ "port": 1, "secret": "x", "proto": DAEMON_PROTO_VERSION + 98, "appVersion": "0.0.0", "pid": 0 }).to_string(),
    )
    .expect("daemon.json");
    assert!(matches!(probe(&dir), Probe::Skew { .. }));
    assert!(classify_proto(DAEMON_PROTO_VERSION, DAEMON_PROTO_VERSION, "0.0.0").is_none());
    assert!(matches!(
        classify_proto(DAEMON_PROTO_VERSION + 1, DAEMON_PROTO_VERSION, "0.0.0"),
        Some(Probe::Skew { .. })
    ));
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
    send_invoke_args(&mut first, 2, "session:prompt", json!([host, "go", [], null])).await;
    let (result_first, events_first) = collect(&mut first, 2, 3).await;
    let events_second = collect_events(&mut second, 3).await;
    assert_eq!(result_first["value"], json!({ "ok": true, "error": null }));
    assert_eq!(events_first, events_second);
    assert_eq!(event_bodies(&events_first).len(), 3);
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
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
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