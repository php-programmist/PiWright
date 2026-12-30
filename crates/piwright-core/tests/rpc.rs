#![allow(clippy::await_holding_lock)]

use futures_util::{SinkExt, StreamExt};
use piwright_core::pi::ndjson::{parse_inbound, Inbound};
use piwright_core::shell::{run_save_dialog, ShellHost};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use std::sync::OnceLock;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

static ENV_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());
static CAPTURE_LINES: OnceLock<std::sync::Arc<std::sync::Mutex<Vec<String>>>> = OnceLock::new();
static CAPTURE_LOGGER: OnceLock<CaptureLogger> = OnceLock::new();

struct CaptureLogger(std::sync::Arc<std::sync::Mutex<Vec<String>>>);

impl log::Log for CaptureLogger {
    fn enabled(&self, _metadata: &log::Metadata) -> bool {
        true
    }
    fn log(&self, record: &log::Record) {
        self.0.lock().unwrap().push(record.args().to_string());
    }
    fn flush(&self) {}
}

fn install_logger() -> std::sync::Arc<std::sync::Mutex<Vec<String>>> {
    let lines = CAPTURE_LINES.get_or_init(|| std::sync::Arc::new(std::sync::Mutex::new(Vec::new()))).clone();
    let _ = unsafe { log::set_logger_racy(CAPTURE_LOGGER.get_or_init(|| CaptureLogger(lines.clone()))) };
    log::set_max_level(log::LevelFilter::Info);
    lines.clone()
}

mod common;

fn temp_dir(tag: &str) -> std::path::PathBuf {
    common::isolate_user_data();
    std::env::temp_dir().join(format!("pwr-{tag}-{}", std::process::id()))
}

fn fresh_dir(tag: &str) -> std::path::PathBuf {
    let dir = temp_dir(tag);
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).expect("dir");
    dir
}

struct FakeShell {
    calls: std::sync::Mutex<Vec<String>>,
    dir: std::sync::Mutex<Result<Option<String>, String>>,
    file: std::sync::Mutex<Result<Option<String>, String>>,
    save: std::sync::Mutex<Result<Option<String>, String>>,
    open: std::sync::Mutex<Result<(), String>>,
    reveal: std::sync::Mutex<Result<(), String>>,
}

impl FakeShell {
    fn new() -> Self {
        Self {
            calls: std::sync::Mutex::new(Vec::new()),
            dir: std::sync::Mutex::new(Ok(None)),
            file: std::sync::Mutex::new(Ok(None)),
            save: std::sync::Mutex::new(Ok(None)),
            open: std::sync::Mutex::new(Ok(())),
            reveal: std::sync::Mutex::new(Ok(())),
        }
    }
}

impl ShellHost for FakeShell {
    fn choose_directory(&self) -> Result<Option<String>, String> {
        self.calls.lock().unwrap().push("dir".to_string());
        self.dir.lock().unwrap().clone()
    }

    fn choose_open_file(&self) -> Result<Option<String>, String> {
        self.calls.lock().unwrap().push("file".to_string());
        self.file.lock().unwrap().clone()
    }

    fn save_file(&self, default_name: &str) -> Result<Option<String>, String> {
        self.calls.lock().unwrap().push(format!("save:{default_name}"));
        self.save.lock().unwrap().clone()
    }

    fn open_external(&self, url: &str) -> Result<(), String> {
        self.calls.lock().unwrap().push(format!("open:{url}"));
        self.open.lock().unwrap().clone()
    }

    fn reveal(&self, path: &str) -> Result<(), String> {
        self.calls.lock().unwrap().push(format!("reveal:{path}"));
        self.reveal.lock().unwrap().clone()
    }

    fn exit_app(&self) {
        self.calls.lock().unwrap().push("exit".to_string());
    }
}

async fn next_frame(socket: &mut Socket) -> Value {
    match socket.next().await {
        Some(Ok(Message::Text(text))) => serde_json::from_str(text.as_str()).expect("frame is json"),
        Some(other) => panic!("unexpected frame: {other:?}"),
        None => panic!("socket closed before frame"),
    }
}

async fn send_invoke(socket: &mut Socket, id: u64, channel: &str) {
    let frame = json!({ "t": "invoke", "id": id, "channel": channel, "args": [] });
    socket.send(Message::text(frame.to_string())).await.expect("send");
    socket.flush().await.expect("flush");
}

async fn send_raw(socket: &mut Socket, text: &str) {
    socket.send(Message::text(text.to_string())).await.expect("send");
    socket.flush().await.expect("flush");
}

async fn send_invoke_args(socket: &mut Socket, id: u64, channel: &str, args: Value) {
    let frame = json!({ "t": "invoke", "id": id, "channel": channel, "args": args });
    socket.send(Message::text(frame.to_string())).await.expect("send");
    socket.flush().await.expect("flush");
}

async fn drop_server(server: RpcServer) {
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[test]
fn local_addr_is_loopback() {
    let server = RpcServer::start().expect("start");
    assert_eq!(server.local_addr().ip().to_string(), "127.0.0.1");
}

#[tokio::test]
async fn missing_secret_is_rejected_before_hello() {
    let server = RpcServer::start().expect("start");
    let url = format!("ws://{}/rpc", server.local_addr());
    connect_async(&url).await.expect_err("handshake must fail without secret");
    drop_server(server).await;
}

#[tokio::test]
async fn wrong_secret_is_rejected() {
    let server = RpcServer::start().expect("start");
    let url = format!("ws://{}/rpc?s=deadbeef", server.local_addr());
    connect_async(&url).await.expect_err("handshake must fail with wrong secret");
    drop_server(server).await;
}

#[tokio::test]
async fn right_secret_receives_hello_first() {
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    let hello = next_frame(&mut socket).await;
    assert_eq!(hello["t"], "hello");
    assert_eq!(hello["platform"], piwright_core::platform());
    assert_eq!(hello["version"], env!("CARGO_PKG_VERSION"));
    drop_server(server).await;
}

#[tokio::test]
async fn ping_returns_pong() {
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke(&mut socket, 7, "ping").await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["t"], "result");
    assert_eq!(result["id"], 7);
    assert_eq!(result["ok"], true);
    assert_eq!(result["value"], "pong");
    drop_server(server).await;
}

#[tokio::test]
async fn unknown_channel_is_not_ported_and_socket_stays_usable() {
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke(&mut socket, 8, "nope").await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["t"], "result");
    assert_eq!(result["id"], 8);
    assert_eq!(result["ok"], false);
    assert_eq!(result["error"], "not_ported");
    send_invoke(&mut socket, 9, "ping").await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["id"], 9);
    assert_eq!(result["value"], "pong");
    drop_server(server).await;
}

#[tokio::test]
async fn malformed_request_keeps_socket_open() {
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_raw(&mut socket, "{}").await;
    let error = next_frame(&mut socket).await;
    assert_eq!(error["t"], "error");
    assert_eq!(error["error"], "Malformed request");
    send_invoke(&mut socket, 7, "ping").await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["id"], 7);
    assert_eq!(result["value"], "pong");
    drop_server(server).await;
}

#[tokio::test]
async fn emit_broadcasts_to_all_clients_without_invoke() {
    let server = RpcServer::start().expect("start");
    let mut first = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut first).await;
    let mut second = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut second).await;
    server.emit("tick", json!(1));
    for socket in [&mut first, &mut second] {
        let event = next_frame(socket).await;
        assert_eq!(event["t"], "event");
        assert_eq!(event["channel"], "tick");
        assert_eq!(event["value"], 1);
    }
    drop_server(server).await;
}

#[tokio::test]
async fn choose_dir_native_and_wsl_return_selected_path() {
    let server = RpcServer::start().expect("start");
    let shell = std::sync::Arc::new(FakeShell::new());
    *shell.dir.lock().unwrap() = Ok(Some("D:\\projects".to_string()));
    server.set_shell(shell.clone());
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke_args(&mut socket, 1, "sessions:choose-dir", json!(["native"])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["ok"], true);
    assert_eq!(result["value"]["ok"], true);
    assert_eq!(result["value"]["dir"], "D:\\projects");
    assert_eq!(*shell.calls.lock().unwrap(), vec!["dir".to_string()]);
    send_invoke_args(&mut socket, 2, "sessions:choose-dir", json!(["wsl"])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"]["dir"], "D:\\projects");
    drop_server(server).await;
}

#[tokio::test]
async fn choose_dir_rejects_unknown_kind_without_shell_call() {
    let server = RpcServer::start().expect("start");
    let shell = std::sync::Arc::new(FakeShell::new());
    server.set_shell(shell.clone());
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke_args(&mut socket, 1, "sessions:choose-dir", json!(["ssh"])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["ok"], true);
    assert_eq!(result["value"]["ok"], false);
    assert_eq!(result["value"]["dir"], Value::Null);
    send_invoke(&mut socket, 2, "sessions:choose-dir").await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"]["ok"], false);
    assert!(shell.calls.lock().unwrap().is_empty());
    drop_server(server).await;
}

#[tokio::test]
async fn sounds_choose_reports_path_or_cancel() {
    let server = RpcServer::start().expect("start");
    let shell = std::sync::Arc::new(FakeShell::new());
    server.set_shell(shell.clone());
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke(&mut socket, 1, "sounds:choose").await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["ok"], true);
    assert_eq!(result["value"]["ok"], false);
    assert_eq!(result["value"]["error"], Value::Null);
    assert_eq!(result["value"]["path"], "");
    *shell.file.lock().unwrap() = Ok(Some("C:\\sounds\\beep.wav".to_string()));
    send_invoke(&mut socket, 2, "sounds:choose").await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"]["ok"], true);
    assert_eq!(result["value"]["path"], "C:\\sounds\\beep.wav");
    drop_server(server).await;
}

#[tokio::test]
async fn sounds_upload_writes_file_into_user_data_sounds() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("sounds-upload");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke_args(&mut socket, 1, "sounds:upload", json!(["../beep one.wav", "UklGRg=="])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["ok"], true);
    assert_eq!(result["value"]["ok"], true);
    assert_eq!(result["value"]["error"], Value::Null);
    let expected = dir.join("sounds").join("beep_one.wav");
    assert_eq!(result["value"]["path"], json!(expected.to_string_lossy()));
    assert_eq!(std::fs::read(&expected).expect("sound file"), b"RIFF");
    send_invoke_args(&mut socket, 2, "sounds:upload", json!(["note.txt", "UklGRg=="])).await;
    let rejected = next_frame(&mut socket).await;
    assert_eq!(rejected["value"]["ok"], false);
    assert_eq!(rejected["value"]["error"], "Only wav / aif / aiff / au are supported");
    send_invoke_args(&mut socket, 3, "sounds:upload", json!(["beep.wav", ""])).await;
    let empty = next_frame(&mut socket).await;
    assert_eq!(empty["value"]["error"], "Empty file");
    send_invoke_args(&mut socket, 4, "sounds:upload", json!([7, "UklGRg=="])).await;
    let invalid = next_frame(&mut socket).await;
    assert_eq!(invalid["value"]["error"], "Invalid request");
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[test]
fn run_save_dialog_reports_path_cancel_and_error() {
    let shell = FakeShell::new();
    let cancelled = run_save_dialog(&shell, "default.txt");
    assert_eq!(cancelled, json!({ "ok": false, "error": "cancelled", "path": "" }));
    *shell.save.lock().unwrap() = Ok(Some("D:\\out.txt".to_string()));
    let saved = run_save_dialog(&shell, "default.txt");
    assert_eq!(saved, json!({ "ok": true, "error": null, "path": "D:\\out.txt" }));
    *shell.save.lock().unwrap() = Err("boom".to_string());
    let failed = run_save_dialog(&shell, "default.txt");
    assert_eq!(failed, json!({ "ok": false, "error": "boom", "path": "" }));
    assert_eq!(*shell.calls.lock().unwrap(), vec!["save:default.txt".to_string(); 3]);
}

#[tokio::test]
async fn open_external_allows_http_https_mailto_and_rejects_other_schemes() {
    let server = RpcServer::start().expect("start");
    let shell = std::sync::Arc::new(FakeShell::new());
    server.set_shell(shell.clone());
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke_args(&mut socket, 1, "shell:open-external", json!(["https://example.com"])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    send_invoke_args(&mut socket, 2, "shell:open-external", json!(["HTTP://example.com"])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"]["ok"], true);
    send_invoke_args(&mut socket, 3, "shell:open-external", json!(["mailto:a@b.c"])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"]["ok"], true);
    send_invoke_args(&mut socket, 4, "shell:open-external", json!(["file:///c:/windows"])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"], json!({ "ok": false, "error": "Invalid url" }));
    assert_eq!(
        *shell.calls.lock().unwrap(),
        vec![
            "open:https://example.com".to_string(),
            "open:HTTP://example.com".to_string(),
            "open:mailto:a@b.c".to_string()
        ]
    );
    drop_server(server).await;
}

#[tokio::test]
async fn projects_reveal_rejects_ssh_and_reveals_local_dir() {
    let server = RpcServer::start().expect("start");
    let shell = std::sync::Arc::new(FakeShell::new());
    server.set_shell(shell.clone());
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke_args(&mut socket, 1, "projects:reveal", json!([{"kind": "ssh", "dir": "\\\\host\\share"}])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"], json!({ "ok": false, "error": "SSH project has no local folder" }));
    send_invoke_args(&mut socket, 2, "projects:reveal", json!([{"kind": "native", "dir": "D:\\projects"}])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    assert_eq!(
        *shell.calls.lock().unwrap(),
        vec!["reveal:D:\\projects".to_string()]
    );
    drop_server(server).await;
}

#[tokio::test]
async fn files_reveal_accepts_inside_paths_and_rejects_escapes() {
    let dir = std::env::temp_dir().join(format!("pwr-files-reveal-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("project dir");
    std::fs::write(dir.join("inner.txt"), b"x").expect("inner file");
    std::fs::write(std::env::temp_dir().join("pwr-files-reveal-outside.txt"), b"x").expect("outer file");
    let server = RpcServer::start().expect("start");
    let shell = std::sync::Arc::new(FakeShell::new());
    server.set_shell(shell.clone());
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke_args(&mut socket, 1, "files:reveal", json!([{"kind": "native", "dir": dir}, "inner.txt"])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"]["ok"], true);
    send_invoke_args(&mut socket, 2, "files:reveal", json!([{"kind": "ssh", "dir": dir}, "inner.txt"])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"], json!({ "ok": false, "error": "SSH project has no local folder" }));
    send_invoke_args(&mut socket, 3, "files:reveal", json!([{"kind": "native", "dir": dir}, "../pwr-files-reveal-outside.txt"])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"]["ok"], false);
    assert_eq!(result["value"]["error"], "path is outside the project directory");
    let calls = shell.calls.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert!(calls[0].starts_with("reveal:") && calls[0].ends_with("inner.txt"));
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
    std::fs::remove_file(std::env::temp_dir().join("pwr-files-reveal-outside.txt")).ok();
}

#[tokio::test]
async fn settings_reveal_uses_user_data_dir_without_creating_settings_json() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = std::env::temp_dir().join(format!("pwr-settings-reveal-{}", std::process::id()));
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let server = RpcServer::start().expect("start");
    let shell = std::sync::Arc::new(FakeShell::new());
    server.set_shell(shell.clone());
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke(&mut socket, 1, "settings:reveal").await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    let calls = shell.calls.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0], format!("reveal:{}", dir.to_string_lossy()));
    assert!(dir.exists());
    assert!(!dir.join("settings.json").exists());
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}
#[tokio::test]
async fn settings_get_returns_defaults_without_creating_file() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("settings-defaults");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke(&mut socket, 1, "settings:get").await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["id"], 1);
    let value = result["value"].as_object().expect("value");
    assert_eq!(value["theme"], json!("dark"));
    assert_eq!(value["chatFontSize"], json!(14));
    assert_eq!(value["leftRailPanel"], json!("projects"));
    assert_eq!(value["selectorPlacement"], json!("top"));
    assert!(value.get("projects").is_some());
    assert!(!dir.join("settings.json").exists());
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn settings_set_clamps_chat_font_size_and_persists() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("settings-set");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke_args(&mut socket, 1, "settings:set", json!([json!({ "chatFontSize": 99 })])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"]["chatFontSize"], json!(24));
    let text = std::fs::read_to_string(dir.join("settings.json")).expect("settings file");
    let saved: Value = serde_json::from_str(&text).expect("valid json");
    assert_eq!(saved["chatFontSize"], json!(24));
    assert!(text.ends_with('\n'));
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn settings_get_overlays_project_file() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let project = fresh_dir("proj-read");
    let project_data = project.join(".piwright");
    std::fs::create_dir_all(&project_data).expect("project data");
    std::fs::write(
        project_data.join("settings.json"),
        br#"{"version":1,"expanded":true,"gitRepo":"repo","pinnedBranches":["main"],"dbConnections":[{"id":"c1"}]}"#,
    )
    .expect("project settings");
    let user = fresh_dir("proj-user");
    std::fs::write(
        user.join("settings.json"),
        json!({ "projects": [{ "kind": "native", "dir": project.to_string_lossy() }] }).to_string().as_bytes(),
    )
    .expect("global settings");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke(&mut socket, 1, "settings:get").await;
    let result = next_frame(&mut socket).await;
    let value = result["value"].as_object().expect("value");
    let key = format!("native\u{0}{}", project.to_string_lossy().replace('\\', "/"));
    assert_eq!(value["expandedProjects"][key.as_str()], json!(true));
    assert_eq!(value["projectGitRepos"][key.as_str()], json!("repo"));
    assert_eq!(value["pinnedBranches"][key.as_str()], json!(["main"]));
    assert_eq!(value["projectDbConnections"][key.as_str()][0]["id"], json!("c1"));
    common::restore_user_data();
    std::fs::remove_dir_all(&project).ok();
    std::fs::remove_dir_all(&user).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_secrets_are_encrypted_and_survive_settings_set() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let lines = install_logger();
    let dir = fresh_dir("ssh-secrets");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke_args(&mut socket, 1, "ssh:set-secret", json!([json!("srv1"), json!({ "password": "pw-one", "keyPassphrase": "kp-one" })])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    let raw = std::fs::read(dir.join("ssh-secrets.json")).expect("secrets file");
    let raw_text = String::from_utf8_lossy(&raw).to_string();
    assert!(!raw_text.contains("pw-one"));
    assert!(!raw_text.contains("kp-one"));
    send_invoke_args(&mut socket, 2, "ssh:secret-status", json!([json!("srv1")])).await;
    let status = next_frame(&mut socket).await;
    assert_eq!(status["value"]["hasPassword"], json!(true));
    assert_eq!(status["value"]["hasKeyPassphrase"], json!(true));
    send_invoke_args(&mut socket, 3, "settings:set", json!([json!({ "theme": "dark" })])).await;
    next_frame(&mut socket).await;
    let settings_text = std::fs::read_to_string(dir.join("settings.json")).expect("settings file");
    assert!(!settings_text.contains("pw-one"));
    assert!(!settings_text.contains("kp-one"));
    send_invoke_args(&mut socket, 4, "ssh:set-secret", json!([json!("srv1"), json!({ "password": "pw-two" })])).await;
    next_frame(&mut socket).await;
    send_invoke_args(&mut socket, 5, "ssh:secret-status", json!([json!("srv1")])).await;
    let status2 = next_frame(&mut socket).await;
    assert_eq!(status2["value"]["hasPassword"], json!(true));
    assert_eq!(status2["value"]["hasKeyPassphrase"], json!(true));
    let captured = lines.lock().unwrap().join("\n");
    assert!(!captured.contains("pw-one"));
    assert!(!captured.contains("kp-one"));
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_forget_host_key_removes_known_hosts_entry() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("ssh-forget-host-key");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    std::fs::create_dir_all(&dir).expect("user data");
    std::fs::write(
        dir.join("ssh-known-hosts.json"),
        json!({ "srv.example:22": "sha256:aaa", "other.example:2222": "sha256:bbb" }).to_string(),
    )
    .expect("known hosts");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let entry = json!({ "id": "s1", "name": "srv", "host": "SRV.example", "port": 22, "user": "dev", "auth": "key" });
    send_invoke_args(&mut socket, 1, "ssh:forget-host-key", json!([entry])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["ok"], json!(true));
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    let saved: Value = serde_json::from_str(
        &std::fs::read_to_string(dir.join("ssh-known-hosts.json")).expect("known hosts"),
    )
    .expect("valid json");
    assert!(saved.get("srv.example:22").is_none(), "forgotten entry must be removed: {saved}");
    assert_eq!(saved["other.example:2222"], json!("sha256:bbb"));
    send_invoke_args(&mut socket, 2, "ssh:forget-host-key", json!([{ "id": "s1", "host": "", "port": 22, "user": "dev", "auth": "key" }])).await;
    let invalid = next_frame(&mut socket).await;
    assert_eq!(invalid["value"], json!({ "ok": false, "error": "Invalid server" }));
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn telegram_token_is_encrypted_and_clearable() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let lines = install_logger();
    let dir = fresh_dir("telegram");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke_args(&mut socket, 1, "telegram:set-token", json!([json!("tok-abc-123")])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    let raw = std::fs::read(dir.join("telegram-token.bin")).expect("token file");
    assert!(!String::from_utf8_lossy(&raw).contains("tok-abc-123"));
    send_invoke(&mut socket, 2, "telegram:token-status").await;
    let status = next_frame(&mut socket).await;
    assert_eq!(status["value"]["configured"], json!(true));
    send_invoke_args(&mut socket, 3, "telegram:set-token", json!([json!("   ")])).await;
    next_frame(&mut socket).await;
    send_invoke(&mut socket, 4, "telegram:token-status").await;
    let cleared = next_frame(&mut socket).await;
    assert_eq!(cleared["value"]["configured"], json!(false));
    send_invoke_args(&mut socket, 5, "telegram:set-token", json!([json!(42)])).await;
    let invalid = next_frame(&mut socket).await;
    assert_eq!(invalid["value"]["ok"], json!(false));
    let captured = lines.lock().unwrap().join("\n");
    assert!(!captured.contains("tok-abc-123"));
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn models_save_and_list_roundtrip_with_native_home() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let lines = install_logger();
    let user = fresh_dir("models-user");
    let home = fresh_dir("models-home");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    std::env::set_var("PIWRIGHT_RUST_MODELS_HOME", &home);
    let server = RpcServer::start().expect("start");
    let shell = std::sync::Arc::new(FakeShell::new());
    server.set_shell(shell.clone());
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let doc = json!({
        "providers": {
            "prov": { "baseUrl": "https://api.example.com", "api": "openai-completions", "apiKey": "sk-test-unique-key", "models": [{ "id": "m1" }] }
        }
    });
    send_invoke_args(&mut socket, 1, "models:save", json!([json!("native"), doc.clone(), json!(null)])).await;
    let saved = next_frame(&mut socket).await;
    assert_eq!(saved["value"], json!({ "ok": true, "error": null }));
    send_invoke_args(&mut socket, 2, "models:list", json!([json!("native"), json!(null)])).await;
    let listed = next_frame(&mut socket).await;
    assert_eq!(listed["value"]["ok"], json!(true));
    assert_eq!(listed["value"]["exists"], json!(true));
    assert_eq!(listed["value"]["doc"], doc);
    let raw = std::fs::read(home.join(".pi").join("agent").join("models.json")).expect("models file");
    assert!(String::from_utf8_lossy(&raw).contains("sk-test-unique-key"));
    send_invoke_args(&mut socket, 3, "models:save", json!([json!("native"), json!({ "providers": [] }), json!(null)])).await;
    let invalid = next_frame(&mut socket).await;
    assert_eq!(invalid["value"]["ok"], json!(false));
    assert_eq!(invalid["value"]["error"], json!("Invalid models.json document"));
    send_invoke_args(&mut socket, 4, "models:list", json!([json!("wsl"), json!(null)])).await;
    let remote = next_frame(&mut socket).await;
    assert_eq!(remote["value"]["ok"], json!(false));
    assert_eq!(remote["value"]["error"], json!("Cannot resolve models.json path"));
    let captured = lines.lock().unwrap().join("\n");
    assert!(!captured.contains("sk-test-unique-key"));
    common::restore_user_data();
    std::env::remove_var("PIWRIGHT_RUST_MODELS_HOME");
    std::fs::remove_dir_all(&user).ok();
    std::fs::remove_dir_all(&home).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn models_reveal_creates_missing_document_and_reveals() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let home = fresh_dir("models-reveal");
    std::env::set_var("PIWRIGHT_RUST_MODELS_HOME", &home);
    let server = RpcServer::start().expect("start");
    let shell = std::sync::Arc::new(FakeShell::new());
    server.set_shell(shell.clone());
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke_args(&mut socket, 1, "models:reveal", json!([json!("native"), json!(null)])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    let file = home.join(".pi").join("agent").join("models.json");
    assert_eq!(
        std::fs::read_to_string(&file).expect("models file"),
        "{\n  \"providers\": {}\n}\n"
    );
    let calls = shell.calls.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0], format!("reveal:{}", file.to_string_lossy()));
    send_invoke_args(&mut socket, 2, "models:reveal", json!([json!("ssh"), json!(null)])).await;
    let remote = next_frame(&mut socket).await;
    assert_eq!(remote["value"]["ok"], json!(false));
    assert_eq!(remote["value"]["error"], json!("Cannot open a remote file in the editor"));
    std::env::remove_var("PIWRIGHT_RUST_MODELS_HOME");
    std::fs::remove_dir_all(&home).ok();
    drop_server(server).await;
}

#[test]
fn advanced_flag_precedence() {
    let settings = json!({
        "kanbanEnabled": false,
        "loopsEnabled": true,
        "projectAdvanced": {
            "native\u{0}d:/repo": { "kanbanEnabled": true },
            "ssh\u{0}/srv/app": { "kanbanEnabled": true }
        }
    });
    assert!(piwright_core::settings::advanced_flag(&settings, &json!({ "kind": "native", "dir": "d:/repo" }), "kanbanEnabled"));
    assert!(piwright_core::settings::advanced_flag(&settings, &json!({ "kind": "native", "dir": "d:/repo" }), "loopsEnabled"));
    assert!(!piwright_core::settings::advanced_flag(&settings, &json!({ "kind": "native", "dir": "d:/repo" }), "handoffEnabled"));
    assert!(!piwright_core::settings::advanced_flag(&settings, &json!({ "kind": "ssh", "dir": "/srv/app", "serverId": "s1" }), "kanbanEnabled"));
}

#[tokio::test]
async fn settings_project_maps_roundtrip() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let project = fresh_dir("proj-maps");
    let project_data = project.join(".piwright");
    std::fs::create_dir_all(&project_data).expect("project data");
    std::fs::write(
        project_data.join("settings.json"),
        br#"{"version":1,"kanbanTheme":"forest","gitlabSounds":{"pipelineSuccess":"s.wav","pipelineFailure":""}}"#,
    )
    .expect("project settings");
    let user = fresh_dir("proj-maps-user");
    std::fs::write(
        user.join("settings.json"),
        json!({ "projects": [{ "kind": "native", "dir": project.to_string_lossy() }, { "kind": "ssh", "dir": "//srv/share", "serverId": "s1" }] })
            .to_string()
            .as_bytes(),
    )
    .expect("global settings");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    send_invoke(&mut socket, 1, "settings:get").await;
    let result = next_frame(&mut socket).await;
    let value = result["value"].as_object().expect("value");
    let key = format!("native\u{0}{}", project.to_string_lossy().replace('\\', "/"));
    assert_eq!(value["projectKanbanTheme"][key.as_str()], json!("forest"));
    assert_eq!(value["projectGitlabSounds"][key.as_str()]["pipelineSuccess"], json!("s.wav"));
    assert_eq!(value["projectGitlabSounds"][key.as_str()]["pipelineFailure"], json!(""));

    send_invoke_args(&mut socket, 2, "settings:set", json!([{ "projectKanbanTheme": { key.clone(): "ocean" }, "projectGitlabSounds": {} }])).await;
    next_frame(&mut socket).await;
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(project_data.join("settings.json")).expect("project settings")).expect("valid json");
    assert_eq!(saved["kanbanTheme"], json!("ocean"));
    assert_eq!(
        saved["gitlabSounds"],
        json!({"pipelineSuccess": "s.wav", "pipelineFailure": ""}),
        "absent project key keeps the field"
    );

    send_invoke(&mut socket, 3, "settings:get").await;
    let fresh = next_frame(&mut socket).await;
    let fresh_value = fresh["value"].as_object().expect("value");
    assert_eq!(fresh_value["projectKanbanTheme"][key.as_str()], json!("ocean"));
    assert_eq!(fresh_value["projectGitlabSounds"][key.as_str()]["pipelineSuccess"], json!("s.wav"));

    send_invoke_args(&mut socket, 4, "settings:set", json!([{ "projectGitlabSounds": { key.clone(): null } }])).await;
    next_frame(&mut socket).await;
    let cleared: Value = serde_json::from_str(&std::fs::read_to_string(project_data.join("settings.json")).expect("project settings")).expect("valid json");
    assert!(cleared.get("gitlabSounds").is_none(), "explicit null removes the field");
    assert_eq!(cleared["kanbanTheme"], json!("ocean"));

    send_invoke_args(&mut socket, 5, "settings:set", json!([{ "projectKanbanTheme": { "ssh\u{0}//srv/share": "mint" } }])).await;
    next_frame(&mut socket).await;
    let global_saved: Value = serde_json::from_str(&std::fs::read_to_string(user.join("settings.json")).expect("global settings")).expect("valid json");
    assert_eq!(global_saved["projectKanbanTheme"]["ssh\u{0}//srv/share"], json!("mint"), "ssh keys stay in the global map");

    common::restore_user_data();
    std::fs::remove_dir_all(&project).ok();
    std::fs::remove_dir_all(&user).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn kanban_theme_project_scope_writes_project_file() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user = fresh_dir("theme-scope-user");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    let repo = fresh_dir("theme-scope-repo");
    let project = json!({ "kind": "native", "dir": repo.to_string_lossy() });
    let theme_doc = json!({
        "version": 1,
        "themes": [{
            "id": "testtheme",
            "name": "Test",
            "accents": ["#38bdf8", "#f59e0b"],
            "columnTint": "#38bdf818",
            "columnBorder": "#38bdf855",
            "cardTint": "#38bdf812",
            "cardBorder": "#38bdf840",
            "badge": "#38bdf8",
        }],
    });
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    send_invoke_args(&mut socket, 1, "kanban:theme-import-data", json!([theme_doc.to_string(), project])).await;
    let imported = next_frame(&mut socket).await;
    assert_eq!(imported["ok"], json!(true));
    assert_eq!(imported["value"]["imported"], json!(1));

    let project_file = repo.join(".piwright").join("kanban-themes.json");
    assert!(project_file.exists(), "project catalog must live under the project root");
    let disk: Value = serde_json::from_str(&std::fs::read_to_string(&project_file).expect("theme file")).expect("json");
    assert_eq!(disk["version"], json!(1));
    assert_eq!(disk["themes"][0]["id"], json!("testtheme"));
    assert!(!user.join("kanban-themes.json").exists(), "global catalog untouched");

    send_invoke_args(&mut socket, 2, "kanban:theme-list", json!([project])).await;
    let listed = next_frame(&mut socket).await;
    assert_eq!(listed["value"]["themes"].as_array().expect("themes").len(), 1);

    send_invoke_args(&mut socket, 3, "kanban:theme-list", json!([])).await;
    let global_listed = next_frame(&mut socket).await;
    assert_eq!(global_listed["value"]["themes"].as_array().expect("themes").len(), 0);

    send_invoke_args(&mut socket, 4, "kanban:theme-delete", json!(["testtheme", project])).await;
    let deleted = next_frame(&mut socket).await;
    assert_eq!(deleted["ok"], json!(true));
    assert_eq!(deleted["value"]["themes"].as_array().expect("themes").len(), 0);
    assert!(!user.join("kanban-themes.json").exists());

    common::restore_user_data();
    std::fs::remove_dir_all(&user).ok();
    std::fs::remove_dir_all(&repo).ok();
    drop_server(server).await;
}

fn write_history_session(sessions: &std::path::Path, dir_name: &str, file_name: &str, body: &str) -> std::path::PathBuf {
    let dir = sessions.join(dir_name);
    std::fs::create_dir_all(&dir).expect("session dir");
    let path = dir.join(file_name);
    std::fs::write(&path, body).expect("session file");
    std::thread::sleep(std::time::Duration::from_millis(15));
    path
}

#[tokio::test]
async fn sessions_history_lists_project_sessions_newest_first() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let home = fresh_dir("sessions-history");
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &home);
    let sessions = home.join("sessions");
    let dir_a = "--D--Proj-A--";
    let dir_wt = "--D--Proj-A-.pi-worktrees-wt--";
    let dir_b = "--D--Proj-B--";
    write_history_session(
        &sessions,
        dir_b,
        "b1.jsonl",
        &(json!({"type":"session","id":"b1","cwd":"D:\\Proj-B"}).to_string() + "\n{\"type\":\"session_info\",\"name\":\"B run\"}\n"),
    );
    write_history_session(&sessions, dir_a, "wrong.jsonl", "{\"type\":\"other\",\"id\":\"x\"}\n");
    write_history_session(&sessions, dir_a, "bad.jsonl", "not json\n");
    std::fs::write(sessions.join(dir_a).join("notes.txt"), "x").expect("notes");
    write_history_session(
        &sessions,
        dir_a,
        "a2.jsonl",
        &(json!({"type":"session","id":"a2","cwd":"D:\\Proj-A"}).to_string()
            + "\n"
            + &json!({"type":"message","message":{"role":"user","content":[{"type":"text","text":"Hi"},{"type":"text","text":"There"}]}}).to_string()
            + "\n"),
    );
    write_history_session(
        &sessions,
        dir_wt,
        "w1.jsonl",
        &(json!({"type":"session","id":"w1","cwd":"D:\\Proj-A\\.pi\\worktrees\\wt"}).to_string()
            + "\n{\"type\":\"session_info\",\"name\":\"Worktree run\"}\n"),
    );
    let a1_path = write_history_session(
        &sessions,
        dir_a,
        "a1.jsonl",
        &(json!({"type":"session","id":"a1","cwd":"D:\\Proj-A"}).to_string()
            + "\n{\"type\":\"session_info\",\"name\":\"First\"}\n{\"type\":\"session_info\",\"name\":\"Renamed\"}\n"),
    );

    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    send_invoke_args(&mut socket, 1, "sessions:history", json!([{ "kind": "native", "dir": "D:\\Proj-A" }])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["ok"], json!(true));
    let value = result["value"].as_array().expect("array");
    let ids: Vec<&str> = value.iter().map(|item| item["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["a1", "w1", "a2"]);
    let mut keys: Vec<&str> = value[0].as_object().expect("object").keys().map(String::as_str).collect();
    keys.sort();
    assert_eq!(keys, ["cwd", "id", "lastActivityEpochMs", "parentSession", "path", "title"]);
    assert_eq!(value[0]["title"], json!("Renamed"));
    assert_eq!(value[0]["cwd"], json!("D:\\Proj-A"));
    assert!(value[0]["parentSession"].is_null());
    assert!(value[0]["lastActivityEpochMs"].as_i64().unwrap() > 0);
    assert_eq!(value[0]["path"], json!(a1_path.to_string_lossy()));
    assert_eq!(value[1]["cwd"], json!("D:\\Proj-A\\.pi\\worktrees\\wt"));
    assert_eq!(value[2]["title"], json!("Hi\nThere"));

    send_invoke_args(&mut socket, 2, "sessions:history", json!([{ "kind": "native", "dir": "D:\\Proj-B" }])).await;
    let result_b = next_frame(&mut socket).await;
    let value_b = result_b["value"].as_array().expect("array");
    assert_eq!(value_b.len(), 1);
    assert_eq!(value_b[0]["id"], json!("b1"));

    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::fs::remove_dir_all(&home).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn sessions_history_limit_keeps_children_of_kept_parents() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let home = fresh_dir("sessions-history-limit");
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &home);
    let sessions = home.join("sessions");
    let dir_a = "--D--Proj-A--";
    let t1_path = sessions.join(dir_a).join("t1.jsonl");
    let t2_path = sessions.join(dir_a).join("t2.jsonl");
    write_history_session(
        &sessions,
        dir_a,
        "c2.jsonl",
        &(json!({"type":"session","id":"c2","cwd":"D:\\Proj-A","parentSession":"C:\\elsewhere\\b1.jsonl"}).to_string()
            + "\n{\"type\":\"session_info\",\"name\":\"C2\"}\n"),
    );
    write_history_session(
        &sessions,
        dir_a,
        "c3.jsonl",
        &(json!({"type":"session","id":"c3","cwd":"D:\\Proj-A","parentSession":t2_path.to_string_lossy().to_string()}).to_string()
            + "\n{\"type\":\"session_info\",\"name\":\"C3\"}\n"),
    );
    write_history_session(
        &sessions,
        dir_a,
        "c1.jsonl",
        &(json!({"type":"session","id":"c1","cwd":"D:\\Proj-A","parentSession":t1_path.to_string_lossy().to_string()}).to_string()
            + "\n{\"type\":\"session_info\",\"name\":\"C1\"}\n"),
    );
    write_history_session(
        &sessions,
        dir_a,
        "t2.jsonl",
        &(json!({"type":"session","id":"t2","cwd":"D:\\Proj-A"}).to_string() + "\n{\"type\":\"session_info\",\"name\":\"T2\"}\n"),
    );
    write_history_session(
        &sessions,
        dir_a,
        "t1.jsonl",
        &(json!({"type":"session","id":"t1","cwd":"D:\\Proj-A"}).to_string() + "\n{\"type\":\"session_info\",\"name\":\"T1\"}\n"),
    );

    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    send_invoke_args(&mut socket, 1, "sessions:history", json!([{ "kind": "native", "dir": "D:\\Proj-A" }, 2])).await;
    let limited = next_frame(&mut socket).await;
    let limited_ids: Vec<&str> = limited["value"].as_array().expect("array").iter().map(|item| item["id"].as_str().unwrap()).collect();
    assert_eq!(limited_ids, ["t1", "t2", "c1", "c3"]);

    send_invoke_args(&mut socket, 2, "sessions:history", json!([{ "kind": "native", "dir": "D:\\Proj-A" }])).await;
    let full = next_frame(&mut socket).await;
    let full_ids: Vec<&str> = full["value"].as_array().expect("array").iter().map(|item| item["id"].as_str().unwrap()).collect();
    assert_eq!(full_ids, ["t1", "t2", "c1", "c3", "c2"]);

    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::fs::remove_dir_all(&home).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn sessions_history_invalid_and_unresolvable_projects_return_empty() {
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let cases: Vec<(u64, Value)> = vec![
        (1, json!([])),
        (2, json!([Value::Null])),
        (3, json!(["D:\\Proj"])),
        (4, json!([{"kind":"native"}])),
        (5, json!([{"kind":"bogus","dir":"D:\\Proj"}])),
        (6, json!([{"kind":"wsl","dir":"\\\\wsl.localhost\\NoSuchDistro999\\root\\Proj"}])),
        (7, json!([{"kind":"ssh","dir":"/home/proj"}])),
        (8, json!([{"kind":"ssh","dir":"/home/proj","serverId":"srv"}])),
    ];
    for (id, args) in cases {
        send_invoke_args(&mut socket, id, "sessions:history", args).await;
        let result = next_frame(&mut socket).await;
        assert_eq!(result["id"], json!(id));
        assert_eq!(result["ok"], json!(true));
        assert_eq!(result["value"], json!([]));
    }
    send_invoke(&mut socket, 9, "ping").await;
    assert_eq!(next_frame(&mut socket).await["value"], json!("pong"));
    drop_server(server).await;
}

#[tokio::test]
async fn sessions_history_lists_wsl_project_sessions() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let root = fresh_dir("wsl-history");
    std::env::set_var("PIWRIGHT_WSL_SESSIONS_ROOT", &root);
    write_history_session(
        &root,
        "--home-dev-proj-.pi-worktrees-wt--",
        "s2.jsonl",
        &(json!({"type":"session","id":"s2","cwd":"/home/dev/proj/.pi/worktrees/wt"}).to_string()
            + "\n{\"type\":\"session_info\",\"name\":\"Worktree\"}\n"),
    );
    write_history_session(
        &root,
        "--home-dev-proj--",
        "s1.jsonl",
        &(json!({"type":"session","id":"s1","cwd":"/home/dev/proj"}).to_string()
            + "\n{\"type\":\"session_info\",\"name\":\"Main\"}\n"),
    );
    write_history_session(
        &root,
        "--home-dev-other--",
        "s3.jsonl",
        &(json!({"type":"session","id":"s3","cwd":"/home/dev/other"}).to_string()
            + "\n{\"type\":\"session_info\",\"name\":\"Other\"}\n"),
    );
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke_args(
        &mut socket,
        1,
        "sessions:history",
        json!([{ "kind": "wsl", "dir": "\\\\wsl.localhost\\Ubuntu\\home\\dev\\proj" }]),
    )
    .await;
    let result = next_frame(&mut socket).await;
    let ids: Vec<&str> = result["value"]
        .as_array()
        .expect("array")
        .iter()
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["s1", "s2"]);
    std::env::remove_var("PIWRIGHT_WSL_SESSIONS_ROOT");
    std::fs::remove_dir_all(&root).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn sessions_transcript_reads_wsl_project_session() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let root = fresh_dir("wsl-transcript");
    std::env::set_var("PIWRIGHT_WSL_SESSIONS_ROOT", &root);
    let body = [
        json!({"type":"session","id":"s1","cwd":"/home/dev/proj"}),
        json!({"type":"message","message":{"role":"user","content":[{"type":"text","text":"do it"}],"timestamp":1000}}),
    ]
    .iter()
    .map(Value::to_string)
    .collect::<Vec<_>>()
    .join("\n")
        + "\n";
    let mine = write_history_session(&root, "--home-dev-proj--", "s1.jsonl", &body);
    let foreign = write_history_session(&root, "--home-dev-other--", "s3.jsonl", &body);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let project = json!({ "kind": "wsl", "dir": "\\\\wsl.localhost\\Ubuntu\\home\\dev\\proj" });
    send_invoke_args(&mut socket, 1, "sessions:transcript", json!([project, mine.to_string_lossy()])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"]["ok"], json!(true));
    assert!(!result["value"]["events"].as_array().expect("events").is_empty());
    send_invoke_args(&mut socket, 2, "sessions:transcript", json!([project, foreign.to_string_lossy()])).await;
    let refused = next_frame(&mut socket).await;
    assert_eq!(refused["value"], json!({ "ok": false, "error": "Path is outside the sessions directory", "events": [] }));
    std::env::remove_var("PIWRIGHT_WSL_SESSIONS_ROOT");
    std::fs::remove_dir_all(&root).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn sessions_delete_history_removes_wsl_project_session() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let root = fresh_dir("wsl-delete");
    std::env::set_var("PIWRIGHT_WSL_SESSIONS_ROOT", &root);
    let body = "{\"type\":\"session\",\"id\":\"s1\",\"cwd\":\"/home/dev/proj\"}\n";
    let mine = write_history_session(&root, "--home-dev-proj--", "s1.jsonl", body);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let project = json!({ "kind": "wsl", "dir": "\\\\wsl.localhost\\Ubuntu\\home\\dev\\proj" });
    send_invoke_args(&mut socket, 1, "sessions:delete-history", json!([project, mine.to_string_lossy()])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    assert!(!mine.exists(), "file must be gone");
    std::env::remove_var("PIWRIGHT_WSL_SESSIONS_ROOT");
    std::fs::remove_dir_all(&root).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn sessions_transcript_replays_closed_session() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let home = fresh_dir("sessions-transcript");
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &home);
    let sessions = home.join("sessions");
    let dir_a = "--D--Proj-A--";
    let dir_b = "--D--Proj-B--";
    let body = [
        json!({"type":"session","id":"s1","cwd":"D:\\Proj-A"}),
        json!({"type":"message","message":{"role":"user","content":[{"type":"text","text":"do it"}],"timestamp":1000}}),
        json!({"type":"message","message":{"role":"assistant","timestamp":51000,"durationMs":2000,"stopReason":"toolUse",
            "usage":{"input":10,"output":12,"cacheRead":4,"cacheWrite":1,"totalTokens":44},
            "content":[{"type":"thinking","thinking":"hmm"},{"type":"text","text":"ok"},{"type":"toolCall","id":"r1","name":"bash","arguments":{"command":"ls"}}]}}),
        json!({"type":"message","message":{"role":"toolResult","toolCallId":"r1","toolName":"bash","content":[{"type":"text","text":"listed"}],
            "isError":false,"timestamp":52000,"durationMs":1000,"details":{"patch":"--- a\n+++ b"}}}),
    ]
    .iter()
    .map(Value::to_string)
    .collect::<Vec<_>>()
    .join("\n")
        + "\n";
    let path = write_history_session(&sessions, dir_a, "s1.jsonl", &body);
    write_history_session(&sessions, dir_b, "other.jsonl", &body);

    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let project = json!({ "kind": "native", "dir": "D:\\Proj-A" });
    send_invoke_args(&mut socket, 1, "sessions:transcript", json!([project, path.to_string_lossy()])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["ok"], json!(true));
    assert_eq!(result["value"]["ok"], json!(true));
    assert!(result["value"]["error"].is_null());
    let events = result["value"]["events"].as_array().expect("events");
    let types: Vec<&str> = events.iter().map(|event| event["type"].as_str().unwrap()).collect();
    assert_eq!(
        types,
        ["injected_user_message", "thought_delta", "assistant_delta", "tool_start", "tool_end", "turn_result"]
    );
    assert_eq!(events[0], json!({ "type": "injected_user_message", "text": "do it" }));
    assert_eq!(events[3], json!({
        "type": "tool_start",
        "call": { "id": "r1", "name": "bash", "args": { "command": "ls" }, "parentToolCallId": null }
    }));
    assert_eq!(events[4], json!({
        "type": "tool_end",
        "call": { "id": "r1", "name": "bash", "args": { "command": "ls" }, "parentToolCallId": null },
        "result": { "text": "listed", "isError": false, "patch": "--- a\n+++ b", "durationMs": 1000 }
    }));
    // Форма turn_result — как в канонических replay_batch_* тестах (sessions.rs).
    assert_eq!(events[5]["type"], json!("turn_result"));
    assert_eq!(events[5]["usage"]["inputTokens"], json!(10));
    assert_eq!(events[5]["usage"]["outputTokens"], json!(12));
    assert_eq!(events[5]["usage"]["cacheReadTokens"], json!(4));
    assert_eq!(events[5]["usage"]["cacheWriteTokens"], json!(1));
    assert_eq!(events[5]["usage"]["reasoningTokens"], json!(null));
    assert_eq!(events[5]["usage"]["contextTokens"], json!(44));
    assert_eq!(events[5]["usage"]["speed"]["ttftMs"], json!(null));
    assert_eq!(events[5]["usage"]["speed"]["tokensPerSecond"].as_f64(), Some(6.0));
    assert_eq!(events[5]["usage"]["durationMs"], json!(52000));
    assert!(events[5].get("durationMs").is_none());

    // Путь вне корня сессий, обход через .. и чужой каталог проекта — отказ.
    let outside = home.join("outside.jsonl");
    send_invoke_args(&mut socket, 2, "sessions:transcript", json!([project, outside.to_string_lossy()])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"], json!({ "ok": false, "error": "Path is outside the sessions directory", "events": [] }));
    let traversal = sessions.join(dir_a).join("..").join("..").join("evil.jsonl");
    send_invoke_args(&mut socket, 3, "sessions:transcript", json!([project, traversal.to_string_lossy()])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"]["error"], json!("Path is outside the sessions directory"));
    assert_eq!(result["value"]["events"], json!([]));
    let foreign = sessions.join(dir_b).join("other.jsonl");
    send_invoke_args(&mut socket, 4, "sessions:transcript", json!([project, foreign.to_string_lossy()])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"]["error"], json!("Path is outside the sessions directory"));

    // Битые аргументы — Invalid request.
    for (id, args) in [
        (5, json!([])),
        (6, json!([project, 42])),
        (7, json!([project, ""])),
        (9, json!([{"kind": "bogus", "dir": "D:\\Proj-A"}, path.to_string_lossy()])),
    ] {
        send_invoke_args(&mut socket, id, "sessions:transcript", args).await;
        let result = next_frame(&mut socket).await;
        assert_eq!(result["value"], json!({ "ok": false, "error": "Invalid request", "events": [] }), "case {id}");
    }
    send_invoke_args(
        &mut socket,
        8,
        "sessions:transcript",
        json!([{"kind": "ssh", "dir": "/home/proj", "serverId": "srv"}, path.to_string_lossy()]),
    )
    .await;
    let result = next_frame(&mut socket).await;
    assert_eq!(
        result["value"],
        json!({ "ok": false, "error": "Sessions directory not found", "events": [] }),
        "case 8"
    );

    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::fs::remove_dir_all(&home).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn sessions_transcript_missing_root_reports_not_found() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let home = fresh_dir("sessions-transcript-missing");
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &home);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke_args(
        &mut socket,
        1,
        "sessions:transcript",
        json!([{ "kind": "native", "dir": "D:\\Proj-A" }, "C:\\anything.jsonl"]),
    )
    .await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"], json!({ "ok": false, "error": "Sessions directory not found", "events": [] }));
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::fs::remove_dir_all(&home).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn settings_set_filters_open_session_tabs() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("tabs-sanitize");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let mut tabs = vec![
        json!({ "project": { "kind": "ftp", "dir": "/x" }, "sessionFile": "/s1" }),
        json!({ "project": { "kind": "native", "dir": "" }, "sessionFile": "/s2" }),
        json!({ "project": { "kind": "native", "dir": "/x" }, "sessionFile": "" }),
        json!({ "project": { "kind": "native", "dir": "/x" }, "sessionFile": "/s4", "title": "New Chat" }),
        json!({ "project": { "kind": "native", "dir": "/x", "name": "X" }, "sessionFile": "/s5", "title": "Kept" }),
    ];
    for index in 0..40 {
        tabs.push(json!({ "project": { "kind": "native", "dir": "/x" }, "sessionFile": format!("/m{index}") }));
    }
    send_invoke_args(&mut socket, 1, "settings:set", json!([json!({ "openSessionTabs": tabs })])).await;
    let result = next_frame(&mut socket).await;
    let kept = result["value"]["openSessionTabs"].as_array().expect("tabs array");
    assert_eq!(kept.len(), 32);
    assert_eq!(kept[0]["sessionFile"], json!("/m8"));
    assert_eq!(kept[31]["sessionFile"], json!("/m39"));
    assert!(kept.iter().all(|tab| tab["sessionFile"] != json!("/s4")));
    assert!(kept.iter().all(|tab| tab["sessionFile"] != json!("/s5")));
    let text = std::fs::read_to_string(dir.join("settings.json")).expect("settings file");
    let saved: Value = serde_json::from_str(&text).expect("valid json");
    assert_eq!(saved["openSessionTabs"].as_array().expect("saved tabs").len(), 32);
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

async fn spawn_feed_server(status: u16, body: &str) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("feed bind");
    let addr = listener.local_addr().expect("feed addr").to_string();
    let body = body.to_string();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf).await;
            let head = if status == 200 {
                format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body)
            } else {
                "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
            };
            let _ = stream.write_all(head.as_bytes()).await;
            let _ = stream.shutdown().await;
        }
    });
    addr
}

async fn spawn_feed_routes(routes: Vec<(&str, u16, Vec<u8>)>) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("feed bind");
    let addr = listener.local_addr().expect("feed addr").to_string();
    let routes: Vec<(String, u16, Vec<u8>)> = routes
        .into_iter()
        .map(|(path, status, body)| (path.to_string(), status, body))
        .collect();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let mut buf = [0u8; 4096];
            let read = stream.read(&mut buf).await.unwrap_or(0);
            let request = String::from_utf8_lossy(&buf[..read]).to_string();
            let path = request.split_whitespace().nth(1).unwrap_or("");
            let route = routes.iter().find(|(route_path, _, _)| route_path == path);
            let head = match route {
                Some((_, status, body)) if *status == 200 => {
                    let mut out = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).into_bytes();
                    out.extend_from_slice(body);
                    out
                }
                _ => b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec(),
            };
            let _ = stream.write_all(&head).await;
            let _ = stream.shutdown().await;
        }
    });
    addr
}

fn sha512_base64(payload: &[u8]) -> String {
    use base64::Engine;
    use sha2::{Digest, Sha512};
    base64::engine::general_purpose::STANDARD.encode(Sha512::digest(payload))
}

async fn invoke_and_read(socket: &mut Socket, id: u64, channel: &str) -> (Value, Vec<Value>) {
    send_invoke(socket, id, channel).await;
    let mut events = Vec::new();
    loop {
        let frame = next_frame(socket).await;
        if frame["t"] == json!("result") && frame["id"] == json!(id) {
            return (frame, events);
        }
        if frame["t"] == json!("event") {
            events.push(frame);
        }
    }
}

#[tokio::test]
async fn app_version_channel_returns_pkg_version() {
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke(&mut socket, 1, "app:version").await;
    assert_eq!(next_frame(&mut socket).await["value"], json!(env!("CARGO_PKG_VERSION")));
    drop_server(server).await;
}

#[tokio::test]
async fn app_update_info_consumes_previous_version_once() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("update-info");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    std::fs::write(dir.join("update-state.json"), json!({ "lastVersion": "0.0.9" }).to_string()).expect("seed state");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke(&mut socket, 1, "app:update-info").await;
    assert_eq!(next_frame(&mut socket).await["value"], json!({ "updatedFrom": "0.0.9" }));
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("update-state.json")).expect("state file")).expect("valid json");
    assert_eq!(saved["lastVersion"], json!(env!("CARGO_PKG_VERSION")));
    drop_server(server).await;
    let server = RpcServer::start().expect("restart");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke(&mut socket, 2, "app:update-info").await;
    assert_eq!(next_frame(&mut socket).await["value"], json!({ "updatedFrom": Value::Null }));
    drop_server(server).await;
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn app_update_status_reports_newer_feed_version() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("update-status");
    let feed = spawn_feed_server(200, "version: 99.0.0\nfiles: setup.exe\n").await;
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    std::fs::write(dir.join("settings.json"), json!({ "updateUrl": format!("http://{feed}/") }).to_string()).expect("seed settings");
    let server = RpcServer::start_with_update_check(true).expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let mut events = Vec::new();
    let mut value = Value::Null;
    for id in 1..=25 {
        let (result, frames) = invoke_and_read(&mut socket, id, "app:update-status").await;
        events.extend(frames);
        value = result["value"].clone();
        if value["availableVersion"] == json!("99.0.0") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    assert_eq!(value["availableVersion"], json!("99.0.0"));
    assert_eq!(value["phase"], json!("idle"));
    assert!(events.iter().any(|event| event["channel"] == json!("app:update-event") && event["value"]["availableVersion"] == json!("99.0.0")), "update event must be broadcast: {events:?}");
    drop_server(server).await;
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn app_update_status_feed_404_stays_idle() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("update-404");
    let feed = spawn_feed_server(404, "").await;
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    std::fs::write(dir.join("settings.json"), json!({ "updateUrl": format!("http://{feed}/") }).to_string()).expect("seed settings");
    let server = RpcServer::start_with_update_check(true).expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    for id in 1..=5 {
        let (result, events) = invoke_and_read(&mut socket, id, "app:update-status").await;
        assert_eq!(result["value"], json!({ "availableVersion": Value::Null, "phase": "idle" }));
        assert!(events.is_empty());
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    drop_server(server).await;
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn app_update_status_dismissed_version_stays_idle() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("update-dismissed");
    let feed = spawn_feed_server(200, "version: 99.0.0\n").await;
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    std::fs::write(
        dir.join("settings.json"),
        json!({ "updateUrl": format!("http://{feed}/"), "dismissedUpdateVersion": "99.0.0" }).to_string(),
    )
    .expect("seed settings");
    let server = RpcServer::start_with_update_check(true).expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    for id in 1..=5 {
        let (result, events) = invoke_and_read(&mut socket, id, "app:update-status").await;
        assert_eq!(result["value"], json!({ "availableVersion": Value::Null, "phase": "idle" }));
        assert!(events.is_empty());
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    drop_server(server).await;
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn app_update_download_fetches_installer_and_verifies_sha512() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("update-download");
    let payload = b"installer-payload-bytes".to_vec();
    let sha = sha512_base64(&payload);
    let manifest = format!(
        "version: 99.0.0\nfiles:\n  - url: PiWright_99.0.0_x64-setup.exe\n    sha512: \"{sha}\"\n    size: {}\npath: PiWright_99.0.0_x64-setup.exe\nsha512: \"{sha}\"\n",
        payload.len()
    );
    let feed = spawn_feed_routes(vec![
        ("/latest.yml", 200, manifest.into_bytes()),
        ("/PiWright_99.0.0_x64-setup.exe", 200, payload.clone()),
    ])
    .await;
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    std::fs::write(dir.join("settings.json"), json!({ "updateUrl": format!("http://{feed}/") }).to_string()).expect("seed settings");
    let server = RpcServer::start_with_update_check(true).expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let mut value = Value::Null;
    for id in 1..=25 {
        let (result, _) = invoke_and_read(&mut socket, id, "app:update-status").await;
        value = result["value"].clone();
        if value["availableVersion"] == json!("99.0.0") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    assert_eq!(value["availableVersion"], json!("99.0.0"));
    assert_eq!(value["phase"], json!("idle"));
    let (result, _) = invoke_and_read(&mut socket, 30, "app:update-download").await;
    assert_eq!(result["value"]["phase"], json!("downloading"));
    let mut events = Vec::new();
    let mut value = Value::Null;
    for id in 31..=60 {
        let (result, frames) = invoke_and_read(&mut socket, id, "app:update-status").await;
        events.extend(frames);
        value = result["value"].clone();
        if value["phase"] == json!("downloaded") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    assert_eq!(value["phase"], json!("downloaded"));
    assert_eq!(value["availableVersion"], json!("99.0.0"));
    let saved = std::fs::read(dir.join("updates").join("PiWright_99.0.0_x64-setup.exe")).expect("installer saved");
    assert_eq!(saved, payload);
    assert!(
        events.iter().any(|event| event["channel"] == json!("app:update-event") && event["value"]["phase"] == json!("downloaded")),
        "downloaded event must be broadcast: {events:?}"
    );
    drop_server(server).await;
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn app_update_download_sha512_mismatch_sets_error() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("update-sha-mismatch");
    let payload = b"installer-payload-bytes".to_vec();
    let wrong = sha512_base64(b"other-bytes");
    let manifest = format!(
        "version: 99.0.0\nfiles:\n  - url: PiWright_99.0.0_x64-setup.exe\n    sha512: \"{wrong}\"\n    size: {}\n",
        payload.len()
    );
    let feed = spawn_feed_routes(vec![
        ("/latest.yml", 200, manifest.into_bytes()),
        ("/PiWright_99.0.0_x64-setup.exe", 200, payload),
    ])
    .await;
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    std::fs::write(dir.join("settings.json"), json!({ "updateUrl": format!("http://{feed}/") }).to_string()).expect("seed settings");
    let server = RpcServer::start_with_update_check(true).expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let mut value = Value::Null;
    for id in 1..=25 {
        let (result, _) = invoke_and_read(&mut socket, id, "app:update-status").await;
        value = result["value"].clone();
        if value["availableVersion"] == json!("99.0.0") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    assert_eq!(value["availableVersion"], json!("99.0.0"));
    let (result, _) = invoke_and_read(&mut socket, 30, "app:update-download").await;
    assert_eq!(result["value"]["phase"], json!("downloading"));
    let mut value = Value::Null;
    for id in 31..=60 {
        let (result, _) = invoke_and_read(&mut socket, id, "app:update-status").await;
        value = result["value"].clone();
        if value["phase"] == json!("error") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    assert_eq!(value["phase"], json!("error"));
    let leftovers: Vec<_> = std::fs::read_dir(dir.join("updates")).expect("updates dir").flatten().collect();
    assert!(leftovers.is_empty(), "partial installer must be removed: {leftovers:?}");
    drop_server(server).await;
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn app_update_dismiss_persists_version_and_hides_banner() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("update-dismiss");
    let feed = spawn_feed_server(200, "version: 99.0.0\n").await;
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    std::fs::write(dir.join("settings.json"), json!({ "updateUrl": format!("http://{feed}/") }).to_string()).expect("seed settings");
    let server = RpcServer::start_with_update_check(true).expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let mut value = Value::Null;
    for id in 1..=25 {
        let (result, _) = invoke_and_read(&mut socket, id, "app:update-status").await;
        value = result["value"].clone();
        if value["availableVersion"] == json!("99.0.0") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    assert_eq!(value["availableVersion"], json!("99.0.0"));
    let result = invoke_args(&mut socket, 30, "app:update-dismiss", json!([])).await;
    assert_eq!(result["value"], json!({ "availableVersion": Value::Null, "phase": "idle" }));
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("settings.json")).expect("settings file")).expect("valid json");
    assert_eq!(saved["dismissedUpdateVersion"], json!("99.0.0"));
    drop_server(server).await;
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
}

#[cfg(debug_assertions)]
#[tokio::test]
async fn app_update_dev_emit_simulates_downloaded_phase() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("update-dev-emit");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let result = invoke_args(&mut socket, 1, "app:update-dev-emit", json!(["99.0.0", "downloaded"])).await;
    assert_eq!(result["value"], json!({ "availableVersion": "99.0.0", "phase": "downloaded" }));
    let result = invoke_args(&mut socket, 2, "app:update-dev-emit", json!([Value::Null])).await;
    assert_eq!(result["value"], json!({ "availableVersion": Value::Null, "phase": "idle" }));
    drop_server(server).await;
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
}

#[cfg(debug_assertions)]
#[tokio::test]
async fn app_update_install_without_downloaded_installer_is_noop() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("update-install-noop");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let result = invoke_args(&mut socket, 1, "app:update-dev-emit", json!(["99.0.0", "downloaded"])).await;
    assert_eq!(result["value"], json!({ "availableVersion": "99.0.0", "phase": "downloaded" }));
    let result = invoke_args(&mut socket, 2, "app:update-install", json!([])).await;
    assert_eq!(result["value"], json!({ "availableVersion": "99.0.0", "phase": "downloaded" }));
    drop_server(server).await;
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
}

async fn invoke_args(socket: &mut Socket, id: u64, channel: &str, args: Value) -> Value {
    send_invoke_args(socket, id, channel, args).await;
    loop {
        let frame = next_frame(socket).await;
        if frame["t"] == json!("result") && frame["id"] == json!(id) {
            return frame;
        }
    }
}

#[tokio::test]
async fn fs_list_dir_returns_sorted_dirs_with_parent() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("fs-list");
    std::fs::create_dir_all(dir.join("a-dir")).unwrap();
    std::fs::create_dir_all(dir.join("b-dir")).unwrap();
    std::fs::create_dir_all(dir.join("nested").join("deep")).unwrap();
    std::fs::write(dir.join("file.txt"), b"x").unwrap();
    std::fs::create_dir_all(dir.join("dir2")).unwrap();
    std::fs::create_dir_all(dir.join("dir10")).unwrap();
    let user = fresh_dir("fs-list-user");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let path = dir.to_string_lossy().into_owned();
    let result = invoke_args(&mut socket, 1, "fs:list-dir", json!([path])).await;
    let value = &result["value"];
    assert_eq!(value["ok"], json!(true));
    assert_eq!(value["error"], Value::Null);
    assert_eq!(value["dirs"], json!(["a-dir", "b-dir", "dir2", "dir10", "nested"]));
    assert_eq!(value["path"], json!(dir.to_string_lossy()));
    assert_eq!(value["parent"], json!(dir.parent().unwrap().to_string_lossy()));
    drop_server(server).await;
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    std::fs::remove_dir_all(&user).ok();
}

#[tokio::test]
async fn fs_list_dir_rejects_relative_and_missing() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user = fresh_dir("fs-rel-user");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let relative = invoke_args(&mut socket, 1, "fs:list-dir", json!(["some/relative/path"])).await;
    assert_eq!(relative["value"]["ok"], json!(false));
    let error = relative["value"]["error"].as_str().unwrap_or("").to_ascii_lowercase();
    assert!(error.contains("absolute"), "{error}");
    let missing_path = user.join("no-such-dir-xyz");
    let missing = invoke_args(
        &mut socket,
        2,
        "fs:list-dir",
        json!([missing_path.to_string_lossy()]),
    )
    .await;
    assert_eq!(missing["value"]["ok"], json!(false));
    assert!(missing["value"]["error"].as_str().is_some_and(|e| !e.is_empty()));
    drop_server(server).await;
    common::restore_user_data();
    std::fs::remove_dir_all(&user).ok();
}

#[tokio::test]
async fn fs_list_dir_empty_arg_browses_home() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user = fresh_dir("fs-home-user");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(std::path::PathBuf::from)
        .expect("home");
    for (id, args) in [(1u64, json!([""])), (2u64, json!([]))] {
        let result = invoke_args(&mut socket, id, "fs:list-dir", args).await;
        assert_eq!(result["value"]["ok"], json!(true), "{result:?}");
        let path = result["value"]["path"].as_str().expect("path");
        assert!(!path.is_empty());
        assert!(std::path::Path::new(path).is_absolute());
        assert_eq!(path, home.to_string_lossy());
    }
    drop_server(server).await;
    common::restore_user_data();
    std::fs::remove_dir_all(&user).ok();
}

#[tokio::test]
async fn fs_list_dir_trailing_separators_and_dot() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("fs-trail");
    std::fs::create_dir_all(dir.join("child")).unwrap();
    let user = fresh_dir("fs-trail-user");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let sep = std::path::MAIN_SEPARATOR;
    let input = format!("{}{}{}{}", dir.display(), sep, ".", sep);
    let result = invoke_args(&mut socket, 1, "fs:list-dir", json!([input])).await;
    assert_eq!(result["value"]["ok"], json!(true), "{result:?}");
    let path = result["value"]["path"].as_str().expect("path");
    assert!(!path.ends_with('/') && !path.ends_with('\\'), "{path}");
    assert_eq!(path, dir.to_string_lossy());
    drop_server(server).await;
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    std::fs::remove_dir_all(&user).ok();
}

#[test]
fn parse_inbound_reads_successful_response_with_data() {
    let line = json!({ "type": "response", "id": 7, "command": "get_messages", "success": true, "data": { "messages": [1, 2] } }).to_string();
    let Inbound::Response(response) = parse_inbound(&line).expect("response") else {
        panic!("expected response kind");
    };
    assert_eq!(response["id"], json!(7));
    assert_eq!(response["command"], json!("get_messages"));
    assert_eq!(response["success"], json!(true));
    assert_eq!(response["data"]["messages"], json!([1, 2]));
    assert!(response.get("error").is_none_or(Value::is_null));
}

#[test]
fn parse_inbound_reads_failed_response_with_string_error() {
    let line = json!({ "type": "response", "id": 3, "command": "prompt", "success": false, "error": "boom" }).to_string();
    let Inbound::Response(response) = parse_inbound(&line).expect("response") else {
        panic!("expected response kind");
    };
    assert_eq!(response["success"], json!(false));
    assert_eq!(response["error"], json!("boom"));
}

#[test]
fn parse_inbound_rejects_garbage_non_objects_and_missing_type() {
    for line in ["not json", "[1,2]", "{\"id\":\"1\"}", "42", "null"] {
        assert!(parse_inbound(line).is_none(), "must reject {line:?}");
    }
}

#[test]
fn parse_inbound_reads_extension_ui_request() {
    let line = json!({ "type": "extension_ui_request", "id": "d1", "method": "confirm", "title": "Confirm?" }).to_string();
    let Inbound::ExtensionUiRequest { id, method, payload } = parse_inbound(&line).expect("ui request") else {
        panic!("expected extension ui request kind");
    };
    assert_eq!(id, "d1");
    assert_eq!(method, "confirm");
    assert_eq!(payload["title"], json!("Confirm?"));
}

#[test]
fn parse_inbound_rejects_extension_ui_request_without_id_or_method() {
    assert!(parse_inbound(json!({ "type": "extension_ui_request", "id": "d1" }).to_string().as_str()).is_none());
    assert!(parse_inbound(json!({ "type": "extension_ui_request", "method": "confirm" }).to_string().as_str()).is_none());
    assert!(parse_inbound(json!({ "type": "extension_ui_request", "id": 5, "method": "confirm" }).to_string().as_str()).is_none());
}

#[test]
fn parse_inbound_treats_any_other_type_as_event() {
    let line = json!({ "type": "agent_start", "foo": 1 }).to_string();
    let Inbound::Event { kind, payload } = parse_inbound(&line).expect("event") else {
        panic!("expected event kind");
    };
    assert_eq!(kind, "agent_start");
    assert_eq!(payload["foo"], json!(1));
}

#[test]
fn parse_inbound_survives_line_separators_inside_json_strings() {
    let line = json!({ "type": "event_like", "text": "first\nsecond" }).to_string();
    assert!(!line.contains('\n'), "json escape keeps one physical line");
    let Inbound::Event { payload, .. } = parse_inbound(&line).expect("event") else {
        panic!("expected event kind");
    };
    assert_eq!(payload["text"], json!("first\nsecond"));
}

#[tokio::test]
async fn emit_fans_out_to_every_subscriber() {
    let server = RpcServer::start().expect("start");
    let mut sockets = Vec::new();
    for _ in 0..3 {
        let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
        next_frame(&mut socket).await;
        sockets.push(socket);
    }
    let payload = json!({ "hostId": "h1", "event": { "type": "agent_start", "nested": [1, 2, 3] } });
    server.emit("pi:event", payload.clone());
    for socket in sockets.iter_mut() {
        let event = next_frame(socket).await;
        assert_eq!(event["t"], "event");
        assert_eq!(event["channel"], "pi:event");
        assert_eq!(event["value"], payload);
    }
    drop_server(server).await;
}

#[tokio::test]
async fn dead_subscriber_does_not_block_the_broadcaster() {
    let server = RpcServer::start().expect("start");
    let mut first = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut first).await;
    let mut dead = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut dead).await;
    let mut third = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut third).await;
    drop(dead);
    server.emit("tick", json!("first"));
    for socket in [&mut first, &mut third] {
        let event = next_frame(socket).await;
        assert_eq!(event["channel"], "tick");
        assert_eq!(event["value"], json!("first"));
    }
    server.emit("tick", json!("second"));
    for socket in [&mut first, &mut third] {
        let event = next_frame(socket).await;
        assert_eq!(event["value"], json!("second"));
    }
    drop_server(server).await;
}

#[tokio::test]
async fn lagged_subscriber_keeps_receiving_after_overflow() {
    let server = RpcServer::start().expect("start");
    let mut slow = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut slow).await;
    let filler = json!("x".repeat(4096));
    for index in 0..300 {
        server.emit("flood", json!({ "index": index, "filler": filler }));
    }
    server.emit("tick-final", json!("done"));
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut saw_events = 0usize;
    loop {
        let frame = tokio::time::timeout_at(deadline, next_frame(&mut slow))
            .await
            .expect("lagged socket must stay alive");
        if frame["t"] != "event" {
            continue;
        }
        if frame["channel"] == "tick-final" {
            assert_eq!(frame["value"], json!("done"));
            assert!(saw_events > 0, "some flood events must still arrive");
            break;
        }
        saw_events += 1;
    }
    drop_server(server).await;
}

#[tokio::test]
async fn invoke_passes_args_to_the_handler() {
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let holder = std::net::TcpListener::bind(("0.0.0.0", 0)).expect("occupy");
    let busy_port = holder.local_addr().expect("addr").port();
    let busy = invoke_args(&mut socket, 1, "remote:check-port", json!([busy_port])).await;
    assert_eq!(busy["value"], json!({ "busy": true }));
    drop(holder);
    let free = invoke_args(&mut socket, 2, "remote:check-port", json!([busy_port])).await;
    assert_eq!(free["value"], json!({ "busy": false }));
    drop_server(server).await;
}

#[test]
fn port_busy_reports_busy_free_zero_and_overflow() {
    let holder = std::net::TcpListener::bind(("0.0.0.0", 0)).expect("occupy");
    let port = holder.local_addr().expect("addr").port() as u64;
    assert!(piwright_core::remote::port_busy(port));
    drop(holder);
    assert!(!piwright_core::remote::port_busy(port));
    assert!(piwright_core::remote::port_busy(0));
    assert!(piwright_core::remote::port_busy(70000));
}

#[tokio::test]
async fn sessions_delete_history_removes_file_and_guards_paths() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let home = fresh_dir("sessions-delete");
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &home);
    let sessions = home.join("sessions");
    let body = "{\"type\":\"session\",\"id\":\"s1\",\"cwd\":\"D:\\Proj-A\"}\n";
    let mine = write_history_session(&sessions, "--D--Proj-A--", "mine.jsonl", body);
    let foreign = write_history_session(&sessions, "--D--Proj-B--", "foreign.jsonl", body);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let project = json!({ "kind": "native", "dir": "D:\\Proj-A" });

    send_invoke_args(&mut socket, 1, "sessions:delete-history", json!([project, foreign.to_string_lossy()])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"], json!({ "ok": false, "error": "Path is outside the sessions directory" }), "foreign project dir must be refused");
    assert!(foreign.exists(), "refused file must survive");

    let outside = home.join("outside.jsonl");
    std::fs::write(&outside, body).expect("outside file");
    send_invoke_args(&mut socket, 2, "sessions:delete-history", json!([project, outside.to_string_lossy()])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"]["error"], json!("Path is outside the sessions directory"));
    assert!(outside.exists());

    let traversal = sessions.join("--D--Proj-A--").join("..").join("..").join("evil.jsonl");
    send_invoke_args(&mut socket, 3, "sessions:delete-history", json!([project, traversal.to_string_lossy()])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"]["error"], json!("Path is outside the sessions directory"));

    let missing = sessions.join("--D--Proj-A--").join("ghost.jsonl");
    send_invoke_args(&mut socket, 4, "sessions:delete-history", json!([project, missing.to_string_lossy()])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"]["ok"], json!(false), "missing file must fail like ENOENT: {result:?}");
    assert!(!result["value"]["error"].as_str().unwrap_or("").is_empty(), "missing file error must be surfaced");

    for (id, args) in [
        (5, json!([])),
        (6, json!([project, 42])),
        (7, json!([project, ""])),
        (9, json!([{"kind": "bogus", "dir": "D:\\Proj-A"}, mine.to_string_lossy()])),
    ] {
        send_invoke_args(&mut socket, id, "sessions:delete-history", args).await;
        let result = next_frame(&mut socket).await;
        assert_eq!(result["value"], json!({ "ok": false, "error": "Invalid request" }), "case {id}");
    }
    send_invoke_args(
        &mut socket,
        8,
        "sessions:delete-history",
        json!([{"kind": "ssh", "dir": "/home/proj", "serverId": "srv"}, mine.to_string_lossy()]),
    )
    .await;
    let result = next_frame(&mut socket).await;
    assert_eq!(
        result["value"],
        json!({ "ok": false, "error": "Sessions directory not found" }),
        "case 8"
    );

    send_invoke_args(&mut socket, 10, "sessions:delete-history", json!([project, mine.to_string_lossy()])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    assert!(!mine.exists(), "file must be gone");

    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::fs::remove_dir_all(&home).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn sessions_delete_history_missing_root_reports_not_found() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let home = fresh_dir("sessions-delete-missing");
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &home);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke_args(
        &mut socket,
        1,
        "sessions:delete-history",
        json!([{ "kind": "native", "dir": "D:\\Proj-A" }, "C:\\anything.jsonl"]),
    )
    .await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["value"], json!({ "ok": false, "error": "Sessions directory not found" }));
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::fs::remove_dir_all(&home).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn db_connection_save_sanitizes_and_never_stores_secrets() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("db-save");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let dirty = json!({
        "id": "c1", "host": " h.example ", "user": "u", "database": "app",
        "port": 70000, "kind": "oracle", "authType": "bogus", "name": "",
        "password": "leak-pass", "sshPassword": "leak-ssh", "sshKeyPassphrase": "leak-kp", "extra": { "x": 1 },
        "ssh": { "host": "bastion", "user": "t", "port": 2222, "auth": "key", "keyPath": "  " },
        "selectedSchemas": ["a", "", 42]
    });
    let result = invoke_args(&mut socket, 1, "db:connection-save", json!(["native\u{0}d:/db-proj", dirty, { "password": "s3cr3t-uniq" }])).await;
    assert_eq!(result["value"]["ok"], json!(true), "{result:?}");
    let connections = result["value"]["connections"].as_array().expect("connections");
    assert_eq!(connections.len(), 1);
    let conn = &connections[0];
    assert_eq!(conn["host"], json!("h.example"));
    assert_eq!(conn["port"], json!(65535));
    assert_eq!(conn["kind"], json!("postgres"));
    assert_eq!(conn["authType"], json!("password"));
    assert_eq!(conn["name"], json!("app"));
    for field in ["password", "sshPassword", "sshKeyPassphrase", "extra"] {
        assert!(conn.get(field).is_none(), "settings entry must not carry {field}");
    }
    assert_eq!(conn["ssh"]["host"], json!("bastion"));
    assert!(conn["ssh"].get("keyPath").is_none());
    assert_eq!(conn["selectedSchemas"], json!(["a"]));
    let settings_text = std::fs::read_to_string(dir.join("settings.json")).expect("settings");
    for secret in ["leak-pass", "leak-ssh", "leak-kp", "s3cr3t-uniq"] {
        assert!(!settings_text.contains(secret), "settings.json leaked {secret}");
    }
    let secrets_text = std::fs::read_to_string(dir.join("db-secrets.json")).expect("secrets file");
    assert!(!secrets_text.contains("s3cr3t-uniq"), "db-secrets.json must store ciphertext");
    let again = invoke_args(&mut socket, 2, "db:connection-save", json!(["native\u{0}d:/db-proj", { "id": "c1", "host": "second.example", "user": "u", "database": "app" }])).await;
    let connections = again["value"]["connections"].as_array().expect("connections");
    assert_eq!(connections.len(), 1, "same id must replace, not append");
    assert_eq!(connections[0]["host"], json!("second.example"));
    drop_server(server).await;
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn db_connection_save_rejects_invalid_and_caps_at_twenty() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("db-save-guard");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let invalid = [
        (1u64, json!([]), "Invalid request"),
        (2, json!(["", { "id": "c1", "host": "h", "user": "u", "database": "d" }]), "Invalid connection"),
        (3, json!(["k", { "host": "h", "user": "u", "database": "d" }]), "Invalid connection"),
        (4, json!(["k", { "id": "bad id!", "host": "h", "user": "u", "database": "d" }]), "Invalid connection"),
        (5, json!(["k", { "id": "c1", "host": "", "user": "u", "database": "d" }]), "Invalid connection"),
        (6, json!(["k", { "id": "c1", "host": "h", "user": "u" }]), "Invalid connection"),
    ];
    for (id, args, want) in invalid {
        let result = invoke_args(&mut socket, id, "db:connection-save", args).await;
        assert_eq!(result["value"]["ok"], json!(false), "case {id}: {result:?}");
        assert_eq!(result["value"]["error"], json!(want), "case {id}");
    }
    for index in 0..21u32 {
        let entry = json!({ "id": format!("c{index}"), "host": "h", "user": "u", "database": "d" });
        let result = invoke_args(&mut socket, 100 + u64::from(index), "db:connection-save", json!(["k", entry])).await;
        assert_eq!(result["value"]["ok"], json!(true), "case {index}");
    }
    let listed = invoke_args(&mut socket, 200, "db:connections-list", json!(["k"])).await;
    let connections = listed["value"]["connections"].as_array().expect("connections");
    assert_eq!(connections.len(), 20, "DB_CONNECTIONS_MAX must cap the list");
    assert!(connections.iter().all(|item| item["id"] != json!("c20")), "the 21st must not be stored");
    drop_server(server).await;
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
}
