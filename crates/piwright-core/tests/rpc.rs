use futures_util::{SinkExt, StreamExt};
use piwright_core::shell::{run_save_dialog, ShellHost};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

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
    assert_eq!(hello["version"], "0.1.0");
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
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}