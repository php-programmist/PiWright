#![allow(clippy::await_holding_lock)]

use futures_util::{SinkExt, StreamExt};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

mod common;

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
        common::restore_user_data();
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
    collect_until(socket, id, None, min_events).await
}

async fn collect_until(socket: &mut Socket, id: u64, kind: Option<&str>, min_events: usize) -> (Value, Vec<Value>) {
    let mut events: Vec<Value> = Vec::new();
    let mut result = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let kind_seen = kind.is_none_or(|kind| events.iter().any(|event| event["event"]["type"] == json!(kind)));
        if result.is_some() && events.len() >= min_events && kind_seen {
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

async fn prompt_collect(socket: &mut Socket, id: u64, host: &str, marker: &str, kind: &str) -> (Value, Vec<Value>) {
    send(socket, id, "session:prompt", json!([host, marker, [], null])).await;
    collect_until(socket, id, Some(kind), 1).await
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

fn init_repo(dir: &std::path::Path) {
    let out = std::process::Command::new("git").args(["init", "-b", "main"]).current_dir(dir).output().expect("git init");
    assert!(out.status.success(), "git init failed: {}", String::from_utf8_lossy(&out.stderr));
    let out = std::process::Command::new("git").args(["config", "user.email", "test@example.com"]).current_dir(dir).output().expect("git config");
    assert!(out.status.success());
    let out = std::process::Command::new("git").args(["config", "user.name", "test"]).current_dir(dir).output().expect("git config");
    assert!(out.status.success());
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

    let (prompt, events) = prompt_collect(&mut socket, 2, &host, "dlg-confirm", "dialog_open").await;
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

    let (prompt, events) = prompt_collect(&mut socket, 2, &host, "dlg-ask", "dialog_open").await;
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

    let (prompt, events) = prompt_collect(&mut socket, 2, &host, "dlg-input", "dialog_open").await;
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

    let (_prompt, _events) = prompt_collect(&mut socket, 2, &host, "dlg-confirm", "dialog_open").await;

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

    let (prompt, events) = prompt_collect(&mut socket, 2, &host, "dlg-timeout", "dialog_open").await;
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

    let (prompt, events) = prompt_collect(&mut socket, 2, &host, "dlg-status", "extension_status").await;
    assert_eq!(prompt["ok"], json!(true), "{prompt}");
    let status = event(&events, "extension_status");
    assert_eq!(status["key"], json!("k"));
    assert_eq!(status["text"], json!("red"));
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn notify_emits_chat_event() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("notify");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, 1, &env).await;

    let (prompt, events) = prompt_collect(&mut socket, 2, &host, "dlg-notify", "notify").await;
    assert_eq!(prompt["ok"], json!(true), "{prompt}");
    let notify = event(&events, "notify");
    assert_eq!(notify["message"], json!("line1\nline2"));
    assert_eq!(notify["isError"], json!(true));

    let (prompt, events) = prompt_collect(&mut socket, 3, &host, "dlg-notify-info", "notify").await;
    assert_eq!(prompt["ok"], json!(true), "{prompt}");
    let info = event(&events, "notify");
    assert_eq!(info["message"], json!("info line"));
    assert_eq!(info["isError"], json!(false));
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn ask_answer_records_qa_into_linked_card() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("qa-record");
    init_repo(&env.dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let project = json!({ "kind": "native", "dir": env.dir });

    let created = rpc(&mut socket, 1, "kanban:board-create", json!([project.clone(), "Board"])).await;
    assert_eq!(created["value"]["ok"], json!(true));
    let board_id = created["value"]["board"]["id"].as_str().expect("board id").to_string();

    let card_created = rpc(&mut socket, 2, "kanban:card-create", json!([project.clone(), board_id, { "title": "Card" }])).await;
    assert_eq!(card_created["value"]["ok"], json!(true));
    let card_id = card_created["value"]["board"]["cards"][0]["id"].as_str().expect("card id").to_string();

    let commented = rpc(&mut socket, 3, "kanban:card-comment", json!([project.clone(), board_id, {
        "cardId": card_id,
        "text": "Session linked.",
        "session": { "id": "fake", "title": "Fake" }
    }])).await;
    assert_eq!(commented["value"]["ok"], json!(true));

    let host = open_host(&mut socket, 4, &env).await;
    let (prompt, events) = prompt_collect(&mut socket, 5, &host, "dlg-ask", "dialog_open").await;
    assert_eq!(prompt["ok"], json!(true));
    let open = event(&events, "dialog_open");
    let dialog_id = open["id"].as_str().expect("dialog id").to_string();

    let value = json!({
        "answers": [{ "questionIndex": 0, "question": "Q?", "kind": "option", "answer": "A" }],
        "cancelled": false
    });
    let answered = rpc(&mut socket, 6, "session:respond-dialog", json!([host, dialog_id, {
        "kind": "value",
        "value": value.to_string()
    }])).await;
    assert_eq!(answered["value"]["ok"], json!(true));

    let mut qa_found = false;
    for i in 7..17u64 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let fetched = rpc(&mut socket, i, "kanban:board-get", json!([project.clone(), board_id])).await;
        if let Some(cards) = fetched["value"]["board"]["cards"].as_array() {
            for card in cards {
                if card["id"].as_str() == Some(card_id.as_str()) {
                    if let Some(qa) = card["qa"].as_array() {
                        if qa.len() == 1 {
                            assert_eq!(qa[0]["question"], json!("Q?"));
                            assert_eq!(qa[0]["answer"], json!("A"));
                            assert!(qa[0]["id"].as_str().unwrap_or("").starts_with("q-"));
                            qa_found = true;
                            break;
                        }
                    }
                }
            }
        }
        if qa_found {
            break;
        }
    }
    assert!(qa_found, "qa not recorded after polling");
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn ask_cancelled_answer_records_nothing() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("qa-cancel");
    init_repo(&env.dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let project = json!({ "kind": "native", "dir": env.dir });

    let created = rpc(&mut socket, 1, "kanban:board-create", json!([project.clone(), "Board"])).await;
    assert_eq!(created["value"]["ok"], json!(true));
    let board_id = created["value"]["board"]["id"].as_str().expect("board id").to_string();

    let card_created = rpc(&mut socket, 2, "kanban:card-create", json!([project.clone(), board_id, { "title": "Card" }])).await;
    assert_eq!(card_created["value"]["ok"], json!(true));
    let card_id = card_created["value"]["board"]["cards"][0]["id"].as_str().expect("card id").to_string();

    let commented = rpc(&mut socket, 3, "kanban:card-comment", json!([project.clone(), board_id, {
        "cardId": card_id,
        "text": "Session linked.",
        "session": { "id": "fake", "title": "Fake" }
    }])).await;
    assert_eq!(commented["value"]["ok"], json!(true));

    let host = open_host(&mut socket, 4, &env).await;
    let (prompt, events) = prompt_collect(&mut socket, 5, &host, "dlg-ask", "dialog_open").await;
    assert_eq!(prompt["ok"], json!(true));
    let open = event(&events, "dialog_open");
    let dialog_id = open["id"].as_str().expect("dialog id").to_string();

    let answered = rpc(&mut socket, 6, "session:respond-dialog", json!([host, dialog_id, {}])).await;
    assert_eq!(answered["value"]["ok"], json!(true));

    tokio::time::sleep(Duration::from_millis(300)).await;
    let fetched = rpc(&mut socket, 7, "kanban:board-get", json!([project.clone(), board_id])).await;
    if let Some(cards) = fetched["value"]["board"]["cards"].as_array() {
        for card in cards {
            if card["id"].as_str() == Some(card_id.as_str()) {
                assert!(card.get("qa").is_none() || card["qa"].is_null(), "qa should be absent: {card}");
            }
        }
    }
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}
