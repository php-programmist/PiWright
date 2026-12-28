use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use piwright_core::settings;
use piwright_core::RpcServer;
use serde_json::{json, Value};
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
        common::restore_user_data();
        std::env::remove_var("PIWRIGHT_PI_BIN");
        std::env::remove_var("PIWRIGHT_PI_ARGS");
        std::env::remove_var("PIWRIGHT_FAKE_SESSION");
        std::env::remove_var("PIWRIGHT_FAKE_SESSION_PER_PROCESS");
        std::env::remove_var("PIWRIGHT_FAKE_LOG");
        std::env::remove_var("PIWRIGHT_FAKE_IMAGE");
        std::env::remove_var("PIWRIGHT_SCHEDULE_FILE");
        std::env::remove_var("PIWRIGHT_LOOP_GRACE_MS");
        std::env::remove_var("PIWRIGHT_LOOP_WATCHDOG_MS");
        std::env::remove_var("PIWRIGHT_LOST_TURN_END");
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
async fn loop_grace_waits_without_check_and_stop_cancels_it() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("grace");
    std::env::set_var("PIWRIGHT_LOOP_GRACE_MS", "80");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, &env.dir).await;
    let started = rpc(&mut socket, 2, "loop:start", json!([host, "sub-hold", 3, "done"])).await;
    assert_eq!(started["value"]["active"], json!(true), "{started}");
    let prompted = rpc(&mut socket, 3, "session:prompt", json!([host, "sub-hold", [], null])).await;
    assert_eq!(prompted["value"]["ok"], json!(true), "{prompted}");
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    let log = log_text(&env);
    assert!(!log.contains("Проверь условие"), "check prompt sent during grace: {log}");
    let stopped = rpc(&mut socket, 4, "loop:stop", json!([host])).await;
    assert_eq!(stopped["value"]["active"], json!(false), "{stopped}");
    assert_eq!(stopped["value"]["reason"], json!("user"), "{stopped}");
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let log = log_text(&env);
    assert!(!log.contains("Проверь условие"), "check prompt sent after stop: {log}");
    assert!(!log.contains("\"type\":\"abort\""), "abort sent during grace: {log}");
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn watchdog_resolves_lost_turn_end() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("watchdog");
    std::env::set_var("PIWRIGHT_LOOP_WATCHDOG_MS", "40");
    std::env::set_var("PIWRIGHT_LOOP_GRACE_MS", "40");
    std::env::set_var("PIWRIGHT_LOST_TURN_END", "1");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, &env.dir).await;
    let started = rpc(&mut socket, 2, "loop:start", json!([host, "lost-end", 3, "done"])).await;
    assert_eq!(started["value"]["active"], json!(true), "{started}");
    let prompted = rpc(&mut socket, 3, "session:prompt", json!([host, "lost-end", [], null])).await;
    assert_eq!(prompted["value"]["ok"], json!(true), "{prompted}");
    std::env::remove_var("PIWRIGHT_LOST_TURN_END");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut notified = false;
    while tokio::time::Instant::now() < deadline {
        let frame = tokio::time::timeout_at(deadline, next_frame(&mut socket)).await.expect("watchdog notify");
        let event = &frame["value"]["event"];
        if frame["channel"] == "pi:event" && event["type"] == "notify" && event["message"] == "loop: turn resolved by watchdog" {
            notified = true;
            break;
        }
    }
    assert!(notified, "watchdog notify missing");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut checked = false;
    while tokio::time::Instant::now() < deadline {
        if log_text(&env).contains("Проверь условие") {
            checked = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(checked, "watchdog did not lead to a check prompt");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut stopped = false;
    while tokio::time::Instant::now() < deadline {
        let frame = tokio::time::timeout_at(deadline, next_frame(&mut socket)).await.expect("watchdog exit");
        let event = &frame["value"]["event"];
        if event["type"] == "loop_state" && event["info"]["active"] == false && event["info"]["reason"] == "exit" {
            stopped = true;
            break;
        }
    }
    assert!(stopped, "watchdog check did not stop on loop_stop");
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn nudge_turn_end_resolves_work_turn_without_watchdog() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("nudge");
    std::env::set_var("PIWRIGHT_LOOP_WATCHDOG_MS", "80");
    std::env::set_var("PIWRIGHT_LOOP_GRACE_MS", "40");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, &env.dir).await;
    let started = rpc(&mut socket, 2, "loop:start", json!([host, "sub-nudge", 3, "done"])).await;
    assert_eq!(started["value"]["active"], json!(true), "{started}");
    let prompted = rpc(&mut socket, 3, "session:prompt", json!([host, "sub-nudge", [], null])).await;
    assert_eq!(prompted["value"]["ok"], json!(true), "{prompted}");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut stopped = false;
    while tokio::time::Instant::now() < deadline {
        let frame = tokio::time::timeout_at(deadline, next_frame(&mut socket)).await.expect("loop event");
        let event = &frame["value"]["event"];
        if frame["channel"] == "pi:event"
            && event["type"] == "notify"
            && event["message"] == "loop: turn resolved by watchdog"
        {
            panic!("watchdog resolved the work turn");
        }
        if event["type"] == "loop_state" && event["info"]["active"] == false && event["info"]["reason"] == "exit" {
            stopped = true;
            break;
        }
    }
    assert!(stopped, "loop did not stop on exit");
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn watchdog_leaves_live_subagents_waiting() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("sub-live");
    std::env::set_var("PIWRIGHT_LOOP_WATCHDOG_MS", "40");
    std::env::set_var("PIWRIGHT_LOST_TURN_END", "1");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, &env.dir).await;
    let started = rpc(&mut socket, 2, "loop:start", json!([host, "sub-hold", 3, "done"])).await;
    assert_eq!(started["value"]["active"], json!(true), "{started}");
    let prompted = rpc(&mut socket, 3, "session:prompt", json!([host, "sub-hold", [], null])).await;
    assert_eq!(prompted["value"]["ok"], json!(true), "{prompted}");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(200);
    while tokio::time::Instant::now() < deadline {
        let frame = match tokio::time::timeout_at(deadline, next_frame(&mut socket)).await {
            Ok(frame) => frame,
            Err(_) => break,
        };
        let event = &frame["value"]["event"];
        if frame["channel"] == "pi:event"
            && event["type"] == "notify"
            && event["message"] == "loop: turn resolved by watchdog"
        {
            panic!("watchdog resolved a turn that still has a subagent");
        }
    }
    let listed = rpc(&mut socket, 4, "sessions:list", json!([])).await;
    let state = listed["value"]["active"]
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["hostId"] == host))
        .and_then(|row| row.get("state"))
        .cloned()
        .unwrap_or(Value::Null);
    assert_eq!(state, json!("waiting"), "live subagent should keep the session waiting: {listed}");
    assert!(!log_text(&env).contains("Проверь условие"), "check prompt sent while a subagent is alive");
    let info = rpc(&mut socket, 5, "loop:get", json!([host])).await;
    assert_eq!(info["value"]["active"], json!(true), "{info}");
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn loop_spawn_in_worktree_prefixes_prompt_and_notifies_sync_failure() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("wt");
    let wt_dir = env.dir.join(".pi").join("worktrees").join("glm");
    std::fs::create_dir_all(&wt_dir).expect("dir");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, &wt_dir).await;
    let started = rpc(&mut socket, 2, "loop:start", json!([host, "again", 1, ""])).await;
    assert_eq!(started["value"]["active"], json!(true), "{started}");
    let prompted = rpc(&mut socket, 3, "session:prompt", json!([host, "again", [], null])).await;
    assert_eq!(prompted["value"]["ok"], json!(true), "{prompted}");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut notified = false;
    while tokio::time::Instant::now() < deadline {
        let frame = tokio::time::timeout_at(deadline, next_frame(&mut socket)).await.expect("sync notify");
        let event = &frame["value"]["event"];
        if frame["channel"] == "pi:event"
            && event["type"] == "notify"
            && event["message"].as_str().unwrap_or("").starts_with("loop: worktree branch sync failed")
        {
            notified = true;
            break;
        }
    }
    assert!(notified, "worktree sync notify missing");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut prefixed = false;
    while tokio::time::Instant::now() < deadline {
        let log = log_text(&env);
        if log.contains("Ты в git worktree «glm»") && log.contains("worktree-glm") && log.contains("again\"") {
            prefixed = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(prefixed, "worktree prompt prefix missing: {}", log_text(&env));
    let snap = rpc(&mut socket, 4, "loops:snapshot", json!([])).await;
    let active = snap["value"]
        .as_array()
        .map(|items| items.iter().any(|item| item["info"]["active"] == true))
        .unwrap_or(false);
    assert!(active, "sync failure must still leave the loop active: {snap}");
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn loop_spawn_plain_iteration_has_no_worktree_notice() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("plain");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, &env.dir).await;
    let started = rpc(&mut socket, 2, "loop:start", json!([host, "again", 1, ""])).await;
    assert_eq!(started["value"]["active"], json!(true), "{started}");
    let prompted = rpc(&mut socket, 3, "session:prompt", json!([host, "again", [], null])).await;
    assert_eq!(prompted["value"]["ok"], json!(true), "{prompted}");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut spawned = false;
    while tokio::time::Instant::now() < deadline {
        let log = log_text(&env);
        if log.lines().filter(|line| line.contains("\"message\":\"again\"")).count() >= 2 {
            spawned = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(spawned, "plain iteration did not spawn: {}", log_text(&env));
    let log = log_text(&env);
    assert!(!log.contains("Ты в git worktree"), "unexpected worktree notice: {log}");
    assert!(!log.contains("loop: worktree branch sync failed"), "unexpected sync notify: {log}");
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn loop_spawn_inherits_parent_model_and_thinking() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("loop-model");
    std::env::set_var("PIWRIGHT_FAKE_THINKING_LEVELS", "off,low,high");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, &env.dir).await;
    let model = rpc(&mut socket, 2, "session:set-model", json!([host, "other/model"])).await;
    assert_eq!(model["value"], json!({ "ok": true, "error": null }), "{model}");
    let thinking = rpc(&mut socket, 3, "session:set-thinking", json!([host, "high"])).await;
    assert_eq!(thinking["value"], json!({ "ok": true, "error": null }), "{thinking}");
    // Iteration must take the parent's model and level, not the settings defaults.
    settings::set(&json!({
        "lastModel": "stale/model",
        "lastThinkingLevel": "low",
        "thinkingLevelByModel": { "other/model": "low" }
    }))
    .expect("settings");
    let started = rpc(&mut socket, 4, "loop:start", json!([host, "again", 1, ""])).await;
    assert_eq!(started["value"]["active"], json!(true), "{started}");
    let prompted = rpc(&mut socket, 5, "session:prompt", json!([host, "again", [], null])).await;
    assert_eq!(prompted["value"]["ok"], json!(true), "{prompted}");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut inherited = false;
    while tokio::time::Instant::now() < deadline {
        let log = log_text(&env);
        let models = log
            .lines()
            .filter(|line| line.contains("\"type\":\"set_model\"") && line.contains("\"provider\":\"other\""))
            .count();
        let levels = log
            .lines()
            .filter(|line| line.contains("\"type\":\"set_thinking_level\"") && line.contains("\"level\":\"high\""))
            .count();
        if models >= 2 && levels >= 2 {
            inherited = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(inherited, "iteration did not inherit parent model/thinking: {}", log_text(&env));
    std::env::remove_var("PIWRIGHT_FAKE_THINKING_LEVELS");
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn loop_spawn_inherits_parent_toggles() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("loop-toggles");
    std::env::set_var("PIWRIGHT_FAKE_SESSION_PER_PROCESS", "1");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, &env.dir).await;
    let shared = rpc(&mut socket, 2, "remote:share-session", json!([host, true])).await;
    assert_eq!(shared["value"], json!({ "ok": true, "error": null }), "{shared}");
    let telegram = rpc(&mut socket, 3, "telegram:toggle-session", json!([host, true])).await;
    assert_eq!(telegram["value"], json!({ "ok": true, "error": null }), "{telegram}");
    let started = rpc(&mut socket, 4, "loop:start", json!([host, "again", 1, ""])).await;
    assert_eq!(started["value"]["active"], json!(true), "{started}");
    let prompted = rpc(&mut socket, 5, "session:prompt", json!([host, "again", [], null])).await;
    assert_eq!(prompted["value"]["ok"], json!(true), "{prompted}");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut child = String::new();
    while tokio::time::Instant::now() < deadline {
        let frame = tokio::time::timeout_at(deadline, next_frame(&mut socket)).await.expect("loop event");
        let event = &frame["value"]["event"];
        if frame["channel"] == "pi:event"
            && event["type"] == "loop_state"
            && event["previousHostId"] == host
        {
            child = frame["value"]["hostId"].as_str().expect("child host").to_string();
            break;
        }
    }
    assert!(!child.is_empty(), "loop did not spawn an iteration");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut child_row = Value::Null;
    while tokio::time::Instant::now() < deadline {
        let listed = rpc(&mut socket, 6, "sessions:list", json!([])).await;
        let row = listed["value"]["active"]
            .as_array()
            .and_then(|rows| rows.iter().find(|row| row["hostId"] == child))
            .cloned()
            .unwrap_or(Value::Null);
        if row["telegram"] == json!(true) && row["shared"] == json!(true) {
            child_row = row;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(child_row["telegram"], json!(true), "child telegram not inherited: {child_row}");
    assert_eq!(child_row["shared"], json!(true), "child shared not inherited: {child_row}");
    let child_file = child_row["sessionFile"].as_str().expect("child sessionFile").to_string();
    let parent_file = rpc(&mut socket, 7, "sessions:list", json!([])).await["value"]["active"]
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["hostId"] == host))
        .and_then(|row| row["sessionFile"].as_str().map(str::to_string))
        .expect("parent sessionFile");
    assert_ne!(child_file, parent_file, "child sessionFile must differ from parent");
    let raw = std::fs::read_to_string(env.dir.join("settings.json")).expect("settings.json");
    let stored: Value = serde_json::from_str(&raw).expect("settings json");
    assert_eq!(
        stored["sessionToggles"][child_file.as_str()],
        json!({ "telegram": true, "shared": true }),
        "{stored}"
    );
    std::env::remove_var("PIWRIGHT_FAKE_SESSION_PER_PROCESS");
    drop(socket);
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn handoff_inherits_parent_toggles() {
    let _lock = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let env = Env::new("handoff-toggles");
    std::env::set_var("PIWRIGHT_FAKE_SESSION_PER_PROCESS", "1");
    settings::set(&json!({ "handoffEnabled": true })).expect("settings");
    let server = RpcServer::start().expect("start");
    let mut socket = connect(&server).await;
    let host = open_host(&mut socket, &env.dir).await;
    let shared = rpc(&mut socket, 2, "remote:share-session", json!([host, true])).await;
    assert_eq!(shared["value"], json!({ "ok": true, "error": null }), "{shared}");
    let telegram = rpc(&mut socket, 3, "telegram:toggle-session", json!([host, true])).await;
    assert_eq!(telegram["value"], json!({ "ok": true, "error": null }), "{telegram}");
    let prompted = rpc(&mut socket, 4, "session:prompt", json!([host, "emit-handoff", [], null])).await;
    assert_eq!(prompted["value"]["ok"], json!(true), "{prompted}");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut child = String::new();
    while tokio::time::Instant::now() < deadline {
        let frame = tokio::time::timeout_at(deadline, next_frame(&mut socket)).await.expect("handoff event");
        if frame["channel"] == "pi:event" && frame["value"]["event"]["type"] == "handoff_created" {
            child = frame["value"]["hostId"].as_str().expect("child host").to_string();
            break;
        }
    }
    assert!(!child.is_empty(), "handoff did not create a session");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut child_row = Value::Null;
    while tokio::time::Instant::now() < deadline {
        let listed = rpc(&mut socket, 5, "sessions:list", json!([])).await;
        let row = listed["value"]["active"]
            .as_array()
            .and_then(|rows| rows.iter().find(|row| row["hostId"] == child))
            .cloned()
            .unwrap_or(Value::Null);
        if row["telegram"] == json!(true) && row["shared"] == json!(true) {
            child_row = row;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(child_row["telegram"], json!(true), "child telegram not inherited: {child_row}");
    assert_eq!(child_row["shared"], json!(true), "child shared not inherited: {child_row}");
    let child_file = child_row["sessionFile"].as_str().expect("child sessionFile").to_string();
    let raw = std::fs::read_to_string(env.dir.join("settings.json")).expect("settings.json");
    let stored: Value = serde_json::from_str(&raw).expect("settings json");
    assert_eq!(
        stored["sessionToggles"][child_file.as_str()],
        json!({ "telegram": true, "shared": true }),
        "{stored}"
    );
    std::env::remove_var("PIWRIGHT_FAKE_SESSION_PER_PROCESS");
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
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut log = log_text(&env);
    while !log.contains("carry context") && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        log = log_text(&env);
    }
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
    let file = env.dir.join(".piwright").join("attachments").join("pic.png");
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
