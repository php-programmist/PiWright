#![allow(clippy::await_holding_lock)]

use futures_util::{SinkExt, StreamExt};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

static ENV_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

mod common;

fn fresh_dir(tag: &str) -> PathBuf {
    common::isolate_user_data();
    let dir = std::env::temp_dir().join(format!("pwr-rewind-{tag}-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).expect("dir");
    dir
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .expect("git spawn");
    assert!(
        out.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).to_string()
}

fn init_repo(dir: &Path) {
    git(dir, &["init", "-b", "main"]);
    git(dir, &["config", "user.email", "test@example.com"]);
    git(dir, &["config", "user.name", "test"]);
    git(dir, &["config", "core.autocrlf", "false"]);
    git(dir, &["config", "commit.gpgsign", "false"]);
}

fn commit_init(dir: &Path) {
    std::fs::write(dir.join("a.txt"), "one\n").expect("write");
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-m", "init"]);
}

fn set_pi_env(session: &Path, ckpt: &Path) {
    std::env::set_var("PIWRIGHT_PI_BIN", env!("CARGO_BIN_EXE_pi_fake"));
    std::env::set_var("PIWRIGHT_PI_ARGS", "--rpc");
    std::env::set_var("PIWRIGHT_FAKE_SESSION", session.to_string_lossy().to_string());
    std::env::set_var("PIWRIGHT_CHECKPOINTS_DIR", ckpt);
}

fn clear_pi_env() {
    for key in [
        "PIWRIGHT_PI_BIN",
        "PIWRIGHT_PI_ARGS",
        "PIWRIGHT_FAKE_SESSION",
        "PIWRIGHT_CHECKPOINTS_DIR",
        "PIWRIGHT_FAKE_LOG",
        "PIWRIGHT_FAKE_FORK_MESSAGES",
        "PIWRIGHT_FAKE_FORK_FAIL",
        "PIWRIGHT_FAKE_FORK_CANCELLED",
        "PIWRIGHT_FAKE_FORKED_SESSION",
    ] {
        std::env::remove_var(key);
    }
}

fn checkpoint_json(ckpt: &Path) -> Value {
    let mut files: Vec<PathBuf> = std::fs::read_dir(ckpt)
        .expect("ckpt dir")
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("json"))
        .collect();
    assert_eq!(files.len(), 1, "expected exactly one checkpoint file");
    let text = std::fs::read_to_string(files.pop().expect("file")).expect("read");
    serde_json::from_str(&text).expect("checkpoint json")
}

fn checkpoint_slots(ckpt: &Path) -> Vec<String> {
    let mut keys: Vec<String> = checkpoint_json(ckpt)["slots"]
        .as_object()
        .expect("slots")
        .keys()
        .cloned()
        .collect();
    keys.sort();
    keys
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
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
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
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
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

async fn open_session(socket: &mut Socket, dir: &Path) -> String {
    send_invoke_args(socket, 1, "sessions:new", json!([{ "kind": "native", "dir": dir }])).await;
    let (created, _) = collect(socket, 1, 0).await;
    assert_eq!(created["ok"], json!(true));
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(socket, &host).await;
    host
}

async fn prompt(socket: &mut Socket, id: u64, host: &str, text: &str, events: usize) -> Value {
    send_invoke_args(socket, id, "session:prompt", json!([host, text, [], null])).await;
    let (result, _) = collect(socket, id, events).await;
    result["value"].clone()
}

async fn rewind(socket: &mut Socket, id: u64, host: &str, text: &str, occurrence: u64) -> Value {
    send_invoke_args(socket, id, "session:rewind", json!([host, text, occurrence])).await;
    let (result, _) = collect(socket, id, 0).await;
    result["value"].clone()
}

async fn edit_prompt(socket: &mut Socket, id: u64, host: &str, text: &str, occurrence: u64, new_text: &str, events: usize) -> Value {
    send_invoke_args(socket, id, "session:edit-prompt", json!([host, text, occurrence, new_text])).await;
    let (result, _) = collect(socket, id, events).await;
    result["value"].clone()
}

async fn fork_session(socket: &mut Socket, id: u64, host: &str, user_text: Value, occurrence: Value) -> Value {
    send_invoke_args(socket, id, "session:fork", json!([host, user_text, occurrence])).await;
    let (result, _) = collect(socket, id, 0).await;
    result["value"].clone()
}

#[tokio::test]
async fn fork_session_branches_at_prompt_without_touching_parent() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let repo = fresh_dir("fork");
    init_repo(&repo);
    commit_init(&repo);
    let ckpt = fresh_dir("fork-ckpt");
    set_pi_env(&repo.join("fake.jsonl"), &ckpt);
    let forked = repo.join("forked.jsonl");
    std::env::set_var("PIWRIGHT_FAKE_FORKED_SESSION", &forked);
    // Дочерний pi-resume видит промпт родителя: сидим fork_messages как после resume.
    std::env::set_var("PIWRIGHT_FAKE_FORK_MESSAGES", "[{\"entryId\":\"e1\",\"text\":\"go\"}]");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let parent = open_session(&mut socket, &repo).await;
    assert_eq!(prompt(&mut socket, 2, &parent, "go", 4).await["ok"], json!(true));
    let value = fork_session(&mut socket, 3, &parent, json!("go"), json!(0)).await;
    assert_eq!(value["ok"], json!(true), "{value}");
    let child = value["hostId"].as_str().expect("hostId").to_string();
    assert_ne!(child, parent);
    send_invoke_args(&mut socket, 4, "sessions:list", json!([])).await;
    let (listed, _) = collect(&mut socket, 4, 0).await;
    let active = listed["value"]["active"].as_array().expect("active");
    assert_eq!(active.len(), 2, "parent and fork branch coexist");
    let child_entry = active.iter().find(|entry| entry["hostId"] == json!(child)).expect("child entry");
    assert_eq!(child_entry["sessionFile"], json!(forked.to_string_lossy()), "branch has its own file");
    let parent_entry = active.iter().find(|entry| entry["hostId"] == json!(parent)).expect("parent entry");
    assert_eq!(parent_entry["sessionFile"], json!(repo.join("fake.jsonl").to_string_lossy()), "parent file untouched");
    drop_server(server).await;
    clear_pi_env();
    std::fs::remove_dir_all(&repo).ok();
    std::fs::remove_dir_all(&ckpt).ok();
}

#[tokio::test]
async fn fork_session_clones_whole_session_without_user_text() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let repo = fresh_dir("fork-clone");
    init_repo(&repo);
    commit_init(&repo);
    let ckpt = fresh_dir("fork-clone-ckpt");
    set_pi_env(&repo.join("fake.jsonl"), &ckpt);
    let forked = repo.join("forked.jsonl");
    std::env::set_var("PIWRIGHT_FAKE_FORKED_SESSION", &forked);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let parent = open_session(&mut socket, &repo).await;
    assert_eq!(prompt(&mut socket, 2, &parent, "go", 4).await["ok"], json!(true));
    let value = fork_session(&mut socket, 3, &parent, Value::Null, json!(0)).await;
    assert_eq!(value["ok"], json!(true), "{value}");
    let child = value["hostId"].as_str().expect("hostId").to_string();
    send_invoke_args(&mut socket, 4, "sessions:list", json!([])).await;
    let (listed, _) = collect(&mut socket, 4, 0).await;
    let active = listed["value"]["active"].as_array().expect("active");
    let child_entry = active.iter().find(|entry| entry["hostId"] == json!(child)).expect("child entry");
    assert_eq!(child_entry["sessionFile"], json!(forked.to_string_lossy()));
    assert!(child_entry["title"].as_str().unwrap_or("").starts_with("(fork) "), "title: {:?}", child_entry["title"]);
    drop_server(server).await;
    clear_pi_env();
    std::fs::remove_dir_all(&repo).ok();
    std::fs::remove_dir_all(&ckpt).ok();
}

#[tokio::test]
async fn fork_session_guards_missing_point_busy_and_bad_args() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let repo = fresh_dir("fork-guards");
    init_repo(&repo);
    commit_init(&repo);
    let ckpt = fresh_dir("fork-guards-ckpt");
    set_pi_env(&repo.join("fake.jsonl"), &ckpt);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let parent = open_session(&mut socket, &repo).await;
    assert_eq!(prompt(&mut socket, 2, &parent, "go", 4).await["ok"], json!(true));
    let value = fork_session(&mut socket, 3, &parent, json!("nope"), json!(0)).await;
    assert_eq!(value, json!({ "ok": false, "error": "Prompt not found in session history" }));
    for (id, args, error) in [
        (4, json!([parent, "", 0]), "Invalid fork point"),
        (5, json!([parent, "go", "0"]), "Invalid prompt occurrence"),
        (6, json!([parent, "go", -1]), "Invalid prompt occurrence"),
    ] {
        send_invoke_args(&mut socket, id, "session:fork", args).await;
        let (result, _) = collect(&mut socket, id, 0).await;
        assert_eq!(result["value"], json!({ "ok": false, "error": error }), "case {id}");
    }
    let value = fork_session(&mut socket, 7, "ghost-host", Value::Null, json!(0)).await;
    assert_eq!(value, json!({ "ok": false, "error": "Session not found" }));
    drop_server(server).await;
    clear_pi_env();
    std::fs::remove_dir_all(&repo).ok();
    std::fs::remove_dir_all(&ckpt).ok();
}

#[tokio::test]
async fn fork_session_rejects_while_parent_streams() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let repo = fresh_dir("fork-busy");
    init_repo(&repo);
    commit_init(&repo);
    let ckpt = fresh_dir("fork-busy-ckpt");
    set_pi_env(&repo.join("fake.jsonl"), &ckpt);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let parent = open_session(&mut socket, &repo).await;
    assert_eq!(prompt(&mut socket, 2, &parent, "hold", 1).await["ok"], json!(true));
    let value = fork_session(&mut socket, 3, &parent, json!("go"), json!(0)).await;
    assert_eq!(value, json!({ "ok": false, "error": "Session is busy — wait for the current turn to finish" }));
    drop_server(server).await;
    clear_pi_env();
    std::fs::remove_dir_all(&repo).ok();
    std::fs::remove_dir_all(&ckpt).ok();
}

#[tokio::test]
async fn prompt_captures_checkpoint_slot_zero() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let repo = fresh_dir("capture");
    init_repo(&repo);
    commit_init(&repo);
    let ckpt = fresh_dir("capture-ckpt");
    set_pi_env(&repo.join("fake.jsonl"), &ckpt);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_session(&mut socket, &repo).await;
    let result = prompt(&mut socket, 2, &host, "go", 4).await;
    assert_eq!(result["ok"], json!(true));
    let stored = checkpoint_json(&ckpt);
    let slots = stored["slots"].as_object().expect("slots");
    let entry = &slots["0"];
    assert_eq!(entry["sha"].as_str().expect("sha").len(), 40);
    assert!(entry["ts"].is_number());
    drop_server(server).await;
    clear_pi_env();
    std::fs::remove_dir_all(&repo).ok();
    std::fs::remove_dir_all(&ckpt).ok();
}

#[tokio::test]
async fn edit_prompt_forks_at_match_and_resends_new_text() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let repo = fresh_dir("edit");
    init_repo(&repo);
    commit_init(&repo);
    let ckpt = fresh_dir("edit-ckpt");
    set_pi_env(&repo.join("fake.jsonl"), &ckpt);
    let forked = repo.join("forked.jsonl");
    std::env::set_var("PIWRIGHT_FAKE_FORKED_SESSION", &forked);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_session(&mut socket, &repo).await;
    assert_eq!(prompt(&mut socket, 2, &host, "go", 4).await["ok"], json!(true));
    // Новый текст "go" даёт тот же ход: 4 события — промпт реально отправлен после форка.
    let value = edit_prompt(&mut socket, 3, &host, "go", 0, "go", 4).await;
    assert_eq!(value, json!({ "ok": true, "error": null }));
    send_invoke_args(&mut socket, 4, "sessions:list", json!([])).await;
    let (listed, _) = collect(&mut socket, 4, 0).await;
    let active = listed["value"]["active"].as_array().expect("active");
    assert_eq!(active[0]["sessionFile"], json!(forked.to_string_lossy()), "forked state must apply");
    drop_server(server).await;
    clear_pi_env();
    std::fs::remove_dir_all(&repo).ok();
    std::fs::remove_dir_all(&ckpt).ok();
}

#[tokio::test]
async fn edit_prompt_guards_not_found_busy_and_bad_args() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let repo = fresh_dir("edit-guards");
    init_repo(&repo);
    commit_init(&repo);
    let ckpt = fresh_dir("edit-guards-ckpt");
    set_pi_env(&repo.join("fake.jsonl"), &ckpt);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_session(&mut socket, &repo).await;
    assert_eq!(prompt(&mut socket, 2, &host, "go", 4).await["ok"], json!(true));
    let value = edit_prompt(&mut socket, 3, &host, "nope", 0, "x", 0).await;
    assert_eq!(value, json!({ "ok": false, "error": "Prompt not found in session history" }));
    drop_server(server).await;
    clear_pi_env();
    std::fs::remove_dir_all(&repo).ok();
    std::fs::remove_dir_all(&ckpt).ok();
}

#[tokio::test]
async fn edit_prompt_busy_and_validation_errors() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let repo = fresh_dir("edit-busy");
    init_repo(&repo);
    commit_init(&repo);
    let ckpt = fresh_dir("edit-busy-ckpt");
    set_pi_env(&repo.join("fake.jsonl"), &ckpt);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_session(&mut socket, &repo).await;
    assert_eq!(prompt(&mut socket, 2, &host, "hold", 1).await["ok"], json!(true));
    let value = edit_prompt(&mut socket, 3, &host, "go", 0, "x", 0).await;
    assert_eq!(value, json!({ "ok": false, "error": "Session is busy — wait for the current turn to finish" }));
    drop_server(server).await;
    clear_pi_env();
    std::fs::remove_dir_all(&repo).ok();
    std::fs::remove_dir_all(&ckpt).ok();
}

#[tokio::test]
async fn edit_prompt_rejects_empty_text_and_bad_occurrence() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let repo = fresh_dir("edit-args");
    init_repo(&repo);
    commit_init(&repo);
    let ckpt = fresh_dir("edit-args-ckpt");
    set_pi_env(&repo.join("fake.jsonl"), &ckpt);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_session(&mut socket, &repo).await;
    for (id, args, error) in [
        (2, json!([host, "", 0, "x"]), "Message is empty"),
        (3, json!([host, "go", 0, "  "]), "Message is empty"),
        (4, json!([host, "go", "0", "x"]), "Invalid prompt occurrence"),
        (5, json!([host, "go", -1, "x"]), "Invalid prompt occurrence"),
    ] {
        send_invoke_args(&mut socket, id, "session:edit-prompt", args).await;
        let (result, _) = collect(&mut socket, id, 0).await;
        assert_eq!(result["value"], json!({ "ok": false, "error": error }), "case {id}");
    }
    drop_server(server).await;
    clear_pi_env();
    std::fs::remove_dir_all(&repo).ok();
    std::fs::remove_dir_all(&ckpt).ok();
}

#[tokio::test]
async fn edit_prompt_fork_failure_reports_error() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let repo = fresh_dir("edit-forkfail");
    init_repo(&repo);
    commit_init(&repo);
    let ckpt = fresh_dir("edit-forkfail-ckpt");
    set_pi_env(&repo.join("fake.jsonl"), &ckpt);
    std::env::set_var("PIWRIGHT_FAKE_FORK_FAIL", "1");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_session(&mut socket, &repo).await;
    assert_eq!(prompt(&mut socket, 2, &host, "go", 4).await["ok"], json!(true));
    let value = edit_prompt(&mut socket, 3, &host, "go", 0, "x", 0).await;
    assert_eq!(value["ok"], json!(false));
    assert!(value["error"].as_str().unwrap_or("").starts_with("fork failed:"), "{value}");
    drop_server(server).await;
    clear_pi_env();
    std::fs::remove_dir_all(&repo).ok();
    std::fs::remove_dir_all(&ckpt).ok();
}

#[tokio::test]
async fn rewind_restores_checkpoint_and_stashes_changes() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let repo = fresh_dir("restore");
    init_repo(&repo);
    commit_init(&repo);
    let ckpt = fresh_dir("restore-ckpt");
    let log = fresh_dir("restore-log").join("pi.log");
    set_pi_env(&repo.join("fake.jsonl"), &ckpt);
    std::env::set_var("PIWRIGHT_FAKE_LOG", &log);
    std::env::set_var("PIWRIGHT_FAKE_FORKED_SESSION", repo.join("forked.jsonl").to_string_lossy().to_string());
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_session(&mut socket, &repo).await;
    let result = prompt(&mut socket, 2, &host, "go", 4).await;
    assert_eq!(result["ok"], json!(true));
    std::fs::write(repo.join("a.txt"), "two\n").expect("write");
    std::fs::write(repo.join("new.txt"), "junk\n").expect("write");
    let value = rewind(&mut socket, 3, &host, "go", 0).await;
    assert_eq!(value, json!({ "ok": true, "error": null, "codeRestored": true }));
    assert_eq!(std::fs::read_to_string(repo.join("a.txt")).expect("read a"), "one\n");
    assert!(!repo.join("new.txt").exists(), "untracked file must be stashed away");
    let stash = git(&repo, &["stash", "list"]);
    assert!(stash.contains("PiWright rewind backup"), "stash list: {stash}");
    let log_text = std::fs::read_to_string(&log).expect("pi log");
    assert!(
        log_text.contains("\"type\":\"fork\"") && log_text.contains("\"entryId\":\"e1\""),
        "pi log must contain fork with entryId e1: {log_text}"
    );
    send_invoke_args(&mut socket, 4, "sessions:list", json!([])).await;
    let (listed, _) = collect(&mut socket, 4, 0).await;
    let active = listed["value"]["active"].as_array().expect("active");
    assert_eq!(active[0]["sessionFile"], json!(repo.join("forked.jsonl").to_string_lossy()));
    drop_server(server).await;
    clear_pi_env();
    std::fs::remove_dir_all(&repo).ok();
    std::fs::remove_dir_all(&ckpt).ok();
}

#[tokio::test]
async fn rewind_without_checkpoint_reports_no_code_restore() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("no-checkpoint");
    let ckpt = fresh_dir("no-checkpoint-ckpt");
    set_pi_env(&dir.join("fake.jsonl"), &ckpt);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_session(&mut socket, &dir).await;
    let result = prompt(&mut socket, 2, &host, "go", 4).await;
    assert_eq!(result["ok"], json!(true));
    let value = rewind(&mut socket, 3, &host, "go", 0).await;
    assert_eq!(value, json!({ "ok": true, "error": null, "codeRestored": false }));
    drop_server(server).await;
    clear_pi_env();
    std::fs::remove_dir_all(&dir).ok();
    std::fs::remove_dir_all(&ckpt).ok();
}

#[tokio::test]
async fn rewind_fork_failure_keeps_note_when_code_restored() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let repo = fresh_dir("fork-fail");
    init_repo(&repo);
    commit_init(&repo);
    let ckpt = fresh_dir("fork-fail-ckpt");
    set_pi_env(&repo.join("fake.jsonl"), &ckpt);
    std::env::set_var("PIWRIGHT_FAKE_FORK_FAIL", "1");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_session(&mut socket, &repo).await;
    let result = prompt(&mut socket, 2, &host, "go", 4).await;
    assert_eq!(result["ok"], json!(true));
    std::fs::write(repo.join("a.txt"), "two\n").expect("write");
    let value = rewind(&mut socket, 3, &host, "go", 0).await;
    assert_eq!(value["ok"], json!(false));
    assert_eq!(value["codeRestored"], json!(true));
    let error = value["error"].as_str().expect("error");
    assert!(error.contains("fork failed"), "error: {error}");
    assert!(
        error.contains("(code was rolled back; the previous state is in git stash)"),
        "error must carry the stash note: {error}"
    );
    assert_eq!(std::fs::read_to_string(repo.join("a.txt")).expect("read a"), "one\n");
    drop_server(server).await;
    clear_pi_env();
    std::fs::remove_dir_all(&repo).ok();
    std::fs::remove_dir_all(&ckpt).ok();
}

#[tokio::test]
async fn rewind_cancelled_reports_cancelled() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let repo = fresh_dir("cancelled");
    init_repo(&repo);
    commit_init(&repo);
    let ckpt = fresh_dir("cancelled-ckpt");
    set_pi_env(&repo.join("fake.jsonl"), &ckpt);
    std::env::set_var("PIWRIGHT_FAKE_FORK_CANCELLED", "1");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_session(&mut socket, &repo).await;
    let result = prompt(&mut socket, 2, &host, "go", 4).await;
    assert_eq!(result["ok"], json!(true));
    let value = rewind(&mut socket, 3, &host, "go", 0).await;
    assert_eq!(value["ok"], json!(false));
    assert_eq!(value["codeRestored"], json!(true));
    let error = value["error"].as_str().expect("error");
    assert!(error.starts_with("Rewind was cancelled"), "error: {error}");
    drop_server(server).await;
    clear_pi_env();
    std::fs::remove_dir_all(&repo).ok();
    std::fs::remove_dir_all(&ckpt).ok();
}

#[tokio::test]
async fn rewind_busy_rejects_with_streaming_error() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let repo = fresh_dir("busy");
    init_repo(&repo);
    commit_init(&repo);
    let ckpt = fresh_dir("busy-ckpt");
    set_pi_env(&repo.join("fake.jsonl"), &ckpt);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_session(&mut socket, &repo).await;
    let result = prompt(&mut socket, 2, &host, "hold", 1).await;
    assert_eq!(result["ok"], json!(true));
    let value = rewind(&mut socket, 3, &host, "go", 0).await;
    assert_eq!(
        value,
        json!({
            "ok": false,
            "error": "Session is busy — wait for the current turn to finish",
            "codeRestored": null
        })
    );
    drop_server(server).await;
    clear_pi_env();
    std::fs::remove_dir_all(&repo).ok();
    std::fs::remove_dir_all(&ckpt).ok();
}

#[tokio::test]
async fn rewind_prunes_slots_and_persists() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let repo = fresh_dir("prune");
    init_repo(&repo);
    commit_init(&repo);
    let ckpt = fresh_dir("prune-ckpt");
    set_pi_env(&repo.join("fake.jsonl"), &ckpt);
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_session(&mut socket, &repo).await;
    assert_eq!(prompt(&mut socket, 2, &host, "go", 4).await["ok"], json!(true));
    assert_eq!(prompt(&mut socket, 3, &host, "go", 4).await["ok"], json!(true));
    assert_eq!(checkpoint_slots(&ckpt), vec!["0".to_string(), "1".to_string()]);
    let value = rewind(&mut socket, 4, &host, "go", 0).await;
    assert_eq!(value, json!({ "ok": true, "error": null, "codeRestored": true }));
    assert_eq!(checkpoint_slots(&ckpt), vec!["0".to_string()]);
    let value = rewind(&mut socket, 5, &host, "go", 0).await;
    assert_eq!(value, json!({ "ok": true, "error": null, "codeRestored": true }));
    assert_eq!(checkpoint_slots(&ckpt), Vec::<String>::new());
    drop_server(server).await;
    clear_pi_env();
    std::fs::remove_dir_all(&repo).ok();
    std::fs::remove_dir_all(&ckpt).ok();
}
