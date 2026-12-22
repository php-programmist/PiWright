#![allow(clippy::await_holding_lock)]

use futures_util::{SinkExt, StreamExt};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Duration;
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
        let dir = std::env::temp_dir().join(format!("pwr-dlg-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("dir");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
        std::env::set_var("PIWRIGHT_PI_BIN", env!("CARGO_BIN_EXE_pi_fake"));
        std::env::set_var("PIWRIGHT_PI_ARGS", "--rpc");
        std::env::set_var("PIWRIGHT_FAKE_SESSION", dir.join("fake.jsonl"));
        std::env::set_var("PIWRIGHT_FAKE_LOG", dir.join("pi.log"));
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
    loop {
        let frame = next_frame(socket).await;
        if frame["t"] == json!("result") && frame["id"].as_u64() == Some(id) {
            return frame;
        }
    }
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
            Some("event") if frame["channel"].as_str() == Some("pi:event") => events.push(frame["value"].clone()),
            _ => {}
        }
    }
}

async fn prompt_collect(socket: &mut Socket, id: u64, host: &str, marker: &str) -> (Value, Vec<Value>) {
    send(socket, id, "session:prompt", json!([host, marker, [], null])).await;
    collect(socket, id, 1).await
}

async fn wait_event(socket: &mut Socket, kind: &str) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let frame = tokio::time::timeout_at(deadline, next_frame(socket))
            .await
            .unwrap_or_else(|_| panic!("timeout waiting for {kind}"));
        if frame["t"] == json!("event") && frame["value"]["event"]["type"] == json!(kind) {
            return frame["value"]["event"].clone();
        }
    }
}

fn event<'a>(events: &'a [Value], kind: &str) -> &'a Value {
    events
        .iter()
        .find(|event| event["event"]["type"] == json!(kind))
        .map(|event| &event["event"])
        .unwrap_or_else(|| panic!("no {kind} event in {events:?}"))
}

fn log_text(env: &Env) -> String {
    std::fs::read_to_string(env.dir.join("pi.log")).unwrap_or_default()
}

async fn open_host(socket: &mut Socket, id: u64, env: &Env) -> String {
    let created = rpc(socket, id, "sessions:new", json!([{ "kind": "native", "dir": env.dir }])).await;
    assert_eq!(created["ok"], json!(true), "{created}");
    created["value"]["hostId"].as_str().expect("host").to_string()
}

#[tokio::test]
async fn confirm_roundtrip_and_first_wins() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("confirm");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, 1, &env).await;

    let (prompt, events) = prompt_collect(&mut socket, 2, &host, "dlg-confirm").await;
    assert_eq!(prompt["ok"], json!(true), "{prompt}");
    let open = event(&events, "dialog_open");
    assert_eq!(open["id"], json!("d1"));
    assert_eq!(open["dialog"]["kind"], json!("confirm"));
    assert_eq!(open["dialog"]["title"], json!("Confirm?"));
    assert_eq!(open["dialog"]["message"], json!("sure?"));
    assert!(open["dialog"]["timeoutMs"].is_null());

    let answered = rpc(
        &mut socket,
        3,
        "session:respond-dialog",
        json!([host, "d1", { "kind": "confirmed", "confirmed": true }]),
    )
    .await;
    assert_eq!(answered["value"]["ok"], json!(true), "{answered}");

    let again = rpc(
        &mut socket,
        4,
        "session:respond-dialog",
        json!([host, "d1", { "kind": "confirmed", "confirmed": true }]),
    )
    .await;
    assert_eq!(again["value"]["ok"], json!(false));
    assert_eq!(again["value"]["error"], json!("dialog already answered or expired"));

    tokio::time::sleep(Duration::from_millis(300)).await;
    let log = log_text(&env);
    assert!(log.contains("\"extension_ui_response\""), "{log}");
    assert!(log.contains("\"confirmed\":true"), "{log}");
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn ask_dialog_decodes_and_roundtrips_answers() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("ask");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, 1, &env).await;

    let (prompt, events) = prompt_collect(&mut socket, 2, &host, "dlg-ask").await;
    assert_eq!(prompt["ok"], json!(true), "{prompt}");
    let open = event(&events, "dialog_open");
    assert_eq!(open["dialog"]["kind"], json!("ask"));
    let question = &open["dialog"]["request"]["questions"][0];
    assert_eq!(question["header"], json!("H"));
    assert_eq!(question["question"], json!("Q?"));
    assert_eq!(question["options"][0]["preview"], json!("p"));
    assert_eq!(question["options"][0]["recommendedReason"], json!("r"));
    assert_eq!(question["options"][1]["preview"], Value::Null);

    let value = json!({
        "answers": [{ "questionIndex": 0, "question": "Q?", "kind": "option", "answer": "A", "preview": "p" }],
        "cancelled": false
    });
    let answered = rpc(
        &mut socket,
        3,
        "session:respond-dialog",
        json!([host, "d2", { "kind": "value", "value": value.to_string() }]),
    )
    .await;
    assert_eq!(answered["value"]["ok"], json!(true), "{answered}");

    tokio::time::sleep(Duration::from_millis(300)).await;
    let log = log_text(&env);
    assert!(log.contains("questionIndex"), "{log}");
    assert!(log.contains("option"), "{log}");
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn input_dialog_carries_placeholder() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("input");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, 1, &env).await;

    let (prompt, events) = prompt_collect(&mut socket, 2, &host, "dlg-input").await;
    assert_eq!(prompt["ok"], json!(true), "{prompt}");
    let open = event(&events, "dialog_open");
    assert_eq!(open["dialog"]["kind"], json!("input"));
    assert_eq!(open["dialog"]["title"], json!("Type"));
    assert_eq!(open["dialog"]["placeholder"], json!("ph"));

    let answered = rpc(
        &mut socket,
        3,
        "session:respond-dialog",
        json!([host, "d3", { "kind": "value", "value": "hello" }]),
    )
    .await;
    assert_eq!(answered["value"]["ok"], json!(true), "{answered}");

    tokio::time::sleep(Duration::from_millis(300)).await;
    let log = log_text(&env);
    assert!(log.contains("\"value\":\"hello\""), "{log}");
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

async fn gitlab_request_is_answered_without_dialog(tag: &str, marker: &str) {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new(tag);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, 1, &env).await;

    send(&mut socket, 2, "session:prompt", json!([host, marker, [], null])).await;
    let (prompt, events) = collect(&mut socket, 2, 0).await;
    assert_eq!(prompt["ok"], json!(true), "{prompt}");
    assert!(
        events.iter().all(|event| event["event"]["type"] != json!("dialog_open")),
        "{events:?}"
    );

    let value = json!({ "ok": false, "error": "Invalid request." });
    let needle = format!("\"value\":{}", json!(value.to_string()));
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let log = log_text(&env);
        if log.contains(&needle) {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "gitlab response missing from log: {log}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn gitlab_title_is_answered_without_dialog_card() {
    gitlab_request_is_answered_without_dialog("gitlab", "dlg-gitlab").await;
}

#[tokio::test]
async fn gitlab_broken_title_is_answered_without_dialog_card() {
    gitlab_request_is_answered_without_dialog("gitlab-broken", "dlg-gitlab-broken").await;
}

#[tokio::test]
async fn pending_dialogs_lists_open_dialogs() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("pending");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, 1, &env).await;

    let (_prompt, _events) = prompt_collect(&mut socket, 2, &host, "dlg-confirm").await;

    let pending = rpc(&mut socket, 3, "session:pending-dialogs", json!([])).await;
    let list = pending["value"].as_array().expect("array").clone();
    assert_eq!(list.len(), 1, "{pending}");
    assert_eq!(list[0]["hostId"], json!(host));
    assert_eq!(list[0]["id"], json!("d1"));
    assert_eq!(list[0]["dialog"]["kind"], json!("confirm"));
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn dialog_expires_after_timeout() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("timeout");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, 1, &env).await;

    let (prompt, events) = prompt_collect(&mut socket, 2, &host, "dlg-timeout").await;
    assert_eq!(prompt["ok"], json!(true), "{prompt}");
    let open = event(&events, "dialog_open");
    assert_eq!(open["id"], json!("d4"));
    assert_eq!(open["dialog"]["timeoutMs"], json!(50));

    tokio::time::sleep(Duration::from_millis(2400)).await;
    let expired = wait_event(&mut socket, "dialog_expired").await;
    assert_eq!(expired["id"], json!("d4"));

    let late = rpc(
        &mut socket,
        3,
        "session:respond-dialog",
        json!([host, "d4", { "kind": "cancelled" }]),
    )
    .await;
    assert_eq!(late["value"]["ok"], json!(false));
    assert_eq!(late["value"]["error"], json!("dialog already answered or expired"));
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn set_status_strips_ansi() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("status");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, 1, &env).await;

    let (prompt, events) = prompt_collect(&mut socket, 2, &host, "dlg-status").await;
    assert_eq!(prompt["ok"], json!(true), "{prompt}");
    let status = event(&events, "extension_status");
    assert_eq!(status["key"], json!("k"));
    assert_eq!(status["text"], json!("red"));
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}