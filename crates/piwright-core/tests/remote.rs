use std::io::{Read, Write};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use futures_util::{SinkExt, StreamExt};
use piwright_core::notify;
use piwright_core::RpcServer;
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

static ENV_MUTEX: Mutex<()> = Mutex::new(());
static LINES: OnceLock<Arc<Mutex<Vec<String>>>> = OnceLock::new();
static LOGGER: OnceLock<Capture> = OnceLock::new();

struct Capture(Arc<Mutex<Vec<String>>>);

impl log::Log for Capture {
    fn enabled(&self, _: &log::Metadata) -> bool {
        true
    }
    fn log(&self, record: &log::Record) {
        self.0.lock().unwrap().push(record.args().to_string());
    }
    fn flush(&self) {}
}

fn logger() -> Arc<Mutex<Vec<String>>> {
    let lines = LINES.get_or_init(|| Arc::new(Mutex::new(Vec::new()))).clone();
    let _ = unsafe { log::set_logger_racy(LOGGER.get_or_init(|| Capture(lines.clone()))) };
    log::set_max_level(log::LevelFilter::Info);
    lines
}

fn fresh_dir(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("pwr-remote-{tag}-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).expect("dir");
    dir
}

fn free_port() -> u16 {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("port");
    listener.local_addr().expect("addr").port()
}

fn notifications(enabled: bool, port: u16, pin: &str, chat_id: &str) -> Value {
    json!({
        "sounds": { "completion": "", "await": "", "error": "", "pipelineSuccess": "", "pipelineFailure": "" },
        "telegram": {
            "chatId": chat_id,
            "events": { "turnEnd": true, "permission": true, "question": true, "error": true, "loopEnd": false }
        },
        "remote": { "enabled": enabled, "port": port, "staticPin": pin }
    })
}

async fn next_frame(socket: &mut Socket) -> Value {
    match socket.next().await {
        Some(Ok(Message::Text(text))) => serde_json::from_str(text.as_str()).expect("json"),
        other => panic!("unexpected frame: {other:?}"),
    }
}

async fn invoke(socket: &mut Socket, id: u64, channel: &str, args: Value) -> Value {
    let frame = json!({ "t": "invoke", "id": id, "channel": channel, "args": args });
    socket.send(Message::text(frame.to_string())).await.expect("send");
    socket.flush().await.expect("flush");
    next_frame(socket).await
}

async fn drop_server(server: RpcServer) {
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop");
}

fn http(port: u16, request: &str) -> String {
    let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).expect("connect");
    stream.set_read_timeout(Some(std::time::Duration::from_secs(3))).expect("timeout");
    stream.write_all(request.as_bytes()).expect("write");
    let _ = stream.shutdown(std::net::Shutdown::Write);
    let mut text = String::new();
    let _ = stream.read_to_string(&mut text);
    text
}

fn cookie_token(response: &str) -> Option<String> {
    for line in response.lines() {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        if !name.eq_ignore_ascii_case("set-cookie") {
            continue;
        }
        let token = value.trim().trim_start_matches("pi_remote=").split(';').next()?.trim();
        if !token.is_empty() && token != value.trim() {
            return Some(token.to_string());
        }
    }
    None
}

struct Mock {
    url: String,
    hits: Arc<AtomicUsize>,
    texts: Arc<Mutex<Vec<String>>>,
}

impl Mock {
    fn start() -> Self {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("mock");
        let port = listener.local_addr().expect("addr").port();
        let hits = Arc::new(AtomicUsize::new(0));
        let texts = Arc::new(Mutex::new(Vec::new()));
        let hits_task = hits.clone();
        let texts_task = texts.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let buf = read_request(&mut stream);
                if let Some(text) = request_text(&buf) {
                    texts_task.lock().unwrap().push(text);
                }
                hits_task.fetch_add(1, Ordering::SeqCst);
                let body = b"no";
                let head = format!(
                    "HTTP/1.1 500 ERR\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(body);
            }
        });
        Self {
            url: format!("http://127.0.0.1:{port}"),
            hits,
            texts,
        }
    }
}

fn read_request(stream: &mut std::net::TcpStream) -> Vec<u8> {
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(500)));
    let mut buf = Vec::new();
    let mut tmp = [0u8; 2048];
    loop {
        match stream.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&tmp[..n]);
                if request_complete(&buf) {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    buf
}

fn request_complete(buf: &[u8]) -> bool {
    let Some(split) = buf.windows(4).position(|window| window == b"\r\n\r\n") else {
        return false;
    };
    let Some(length) = content_length(&buf[..split]) else {
        return false;
    };
    buf.len() >= split + 4 + length
}

fn content_length(head: &[u8]) -> Option<usize> {
    for line in head.split(|&byte| byte == b'\n') {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let Some(split) = line.iter().position(|byte| *byte == b':') else {
            continue;
        };
        if !line[..split].eq_ignore_ascii_case(b"content-length") {
            continue;
        }
        let value = std::str::from_utf8(&line[split + 1..]).unwrap_or("").trim();
        return value.parse().ok();
    }
    None
}

fn request_text(buf: &[u8]) -> Option<String> {
    let split = buf.windows(4).position(|window| window == b"\r\n\r\n")?;
    let body = &buf[split + 4..];
    let end = body.iter().rposition(|byte| *byte == b'}')?;
    let value: Value = serde_json::from_slice(&body[..=end]).ok()?;
    value.get("text").and_then(Value::as_str).map(str::to_string)
}

#[tokio::test]
async fn remote_off_does_not_bind_external_interface() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("off");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let port = free_port();
    std::fs::write(
        dir.join("settings.json"),
        serde_json::to_string(&json!({ "notifications": notifications(false, port, "", "") })).unwrap(),
    )
    .unwrap();
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut socket).await;
    let mut status = Value::Null;
    for _ in 0..50 {
        status = invoke(&mut socket, 1, "remote:status", json!([])).await["value"].clone();
        if status["port"] == json!(port) && status["running"] == json!(false) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(status["running"], json!(false));
    let probe = std::net::TcpListener::bind(("0.0.0.0", port));
    assert!(probe.is_ok(), "remote listener must stay down");
    drop(probe);
    invoke(
        &mut socket,
        2,
        "settings:set",
        json!([json!({ "notifications": notifications(true, port, "123456", "") })]),
    )
    .await;
    let mut running = false;
    for _ in 0..50 {
        status = invoke(&mut socket, 3, "remote:status", json!([])).await["value"].clone();
        running = status["running"] == json!(true);
        if running {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(running, "remote should listen after enable");
    assert!(std::net::TcpListener::bind(("0.0.0.0", port)).is_err());
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn pin_opens_same_ui_and_bad_pin_does_not() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("pin");
    let ui = dir.join("ui");
    std::fs::create_dir_all(&ui).unwrap();
    std::fs::write(ui.join("index.html"), "<!doctype html><title>PiWright</title><p>SAME-UI</p>").unwrap();
    std::fs::write(ui.join("icon.ico"), b"ICO").unwrap();
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    std::env::set_var("PIWRIGHT_UI_DIST", &ui);
    let port = free_port();
    std::fs::write(
        dir.join("settings.json"),
        serde_json::to_string(&json!({ "notifications": notifications(true, port, "123456", "") })).unwrap(),
    )
    .unwrap();
    let server = RpcServer::start().expect("start");
    server.set_static_root(ui.clone());
    let mut rpc = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut rpc).await;
    let mut running = false;
    for _ in 0..50 {
        let status = invoke(&mut rpc, 1, "remote:status", json!([])).await;
        running = status["value"]["running"] == json!(true);
        if running {
            assert_eq!(status["value"]["pin"], json!("123456"));
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(running);
    let login_page = http(
        port,
        &format!("GET /login HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
    );
    assert!(login_page.contains("#101014"), "{login_page}");
    assert!(login_page.contains("viewport"), "{login_page}");
    let login_err = http(
        port,
        &format!("GET /login?e=1 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
    );
    assert!(login_err.contains("Wrong PIN or too many attempts."), "{login_err}");
    let icon = http(
        port,
        &format!("GET /icon.ico HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
    );
    assert!(icon.starts_with("HTTP/1.1 200 "), "icon must be public: {icon}");
    assert!(!icon.contains("Location: /login"), "icon must not redirect to login: {icon}");
    let bad = http(
        port,
        &format!(
            "POST /login HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 10\r\nConnection: close\r\n\r\npin=000000"
        ),
    );
    assert!(cookie_token(&bad).is_none(), "bad pin must not set a cookie");
    assert!(bad.contains("/login?e=1"));
    let bad_ws = format!("ws://127.0.0.1:{port}/rpc").into_client_request().unwrap();
    assert!(connect_async(bad_ws).await.is_err(), "missing cookie must not authorize");
    let good = http(
        port,
        &format!(
            "POST /login HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 10\r\nConnection: close\r\n\r\npin=123456"
        ),
    );
    let token = cookie_token(&good).expect("cookie");
    assert!(good.starts_with("HTTP/1.1 200 "), "good pin must return 200: {good}");
    let page = http(
        port,
        &format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nCookie: pi_remote={token}\r\nConnection: close\r\n\r\n"),
    );
    assert!(page.contains("SAME-UI"), "phone should get the same ui files");
    assert!(page.contains("no-store"), "html must not be cached: {page}");
    let spa = http(
        port,
        &format!("GET /chat/1 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nCookie: pi_remote={token}\r\nConnection: close\r\n\r\n"),
    );
    assert!(spa.contains("SAME-UI"), "extensionless paths fall back to index.html: {spa}");
    let missing = http(
        port,
        &format!("GET /missing.js HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nCookie: pi_remote={token}\r\nConnection: close\r\n\r\n"),
    );
    assert!(missing.starts_with("HTTP/1.1 404"), "paths with an extension stay 404: {missing}");
    let mut request = format!("ws://127.0.0.1:{port}/rpc").into_client_request().unwrap();
    request.headers_mut().insert("Cookie", format!("pi_remote={token}").parse().unwrap());
    request
        .headers_mut()
        .insert("Origin", format!("http://127.0.0.1:{port}").parse().unwrap());
    let mut phone = connect_async(request).await.expect("phone ws").0;
    let hello = next_frame(&mut phone).await;
    assert_eq!(hello["t"], json!("hello"));
    // Гейт шаринга: телефон получает pi:event только для расшаренных хостов, а session_unshared — только телефон.
    server.emit("pi:event", json!({ "hostId": "h1", "event": { "type": "session_unshared" } }));
    let event = next_frame(&mut phone).await;
    assert_eq!(event["channel"], json!("pi:event"));
    assert_eq!(event["value"]["event"]["type"], json!("session_unshared"));
    std::env::remove_var("PIWRIGHT_UI_DIST");
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn sounds_read_returns_file_bytes() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("sound");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let wav = dir.join("done.wav");
    std::fs::write(&wav, b"RIFF").unwrap();
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut socket).await;
    let result = invoke(&mut socket, 1, "sounds:read", json!([wav.to_string_lossy()])).await;
    assert_eq!(result["value"]["ok"], json!(true));
    assert_eq!(result["value"]["mime"], json!("audio/wav"));
    assert_eq!(result["value"]["base64"], json!("UklGRg=="));
    let rejected = invoke(&mut socket, 2, "sounds:read", json!(["note.txt"])).await;
    assert_eq!(rejected["value"]["ok"], json!(false));
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn telegram_token_never_reaches_the_log_and_owner_sends() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let lines = logger();
    let dir = fresh_dir("tg");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let mock = Mock::start();
    std::env::set_var("PIWRIGHT_TELEGRAM_API", &mock.url);
    let token = "tok-UNIQUE-9f3a-not-a-real-token".to_string();
    lines.lock().unwrap().clear();
    let error = notify::send(&token, "42", "hello").await.expect_err("http 500");
    let logged = lines.lock().unwrap().clone();
    let redacted: Vec<String> = logged.iter().map(|line| line.replace(&token, "[redacted]")).collect();
    assert!(!error.contains(&token), "{redacted:?}");
    assert!(logged.iter().all(|line| !line.contains(&token)), "{redacted:?}");
    assert!(mock.hits.load(Ordering::SeqCst) >= 1);

    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut socket).await;
    let port = free_port();
    invoke(
        &mut socket,
        1,
        "settings:set",
        json!([json!({ "notifications": notifications(false, port, "", "42") })]),
    )
    .await;
    invoke(&mut socket, 2, "telegram:set-token", json!([token])).await;
    notify::clear_phone();
    let before = mock.hits.load(Ordering::SeqCst);
    notify::from_owner("proj", "session", "turnEnd", None, true);
    let mut sent = false;
    for _ in 0..50 {
        if mock.hits.load(Ordering::SeqCst) > before {
            sent = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(sent, "core sends with the stored token when no phone client is attached");
    let texts = mock.texts.lock().unwrap().clone();
    assert_eq!(texts.last().map(String::as_str), Some("proj \u{00b7} session: ход завершён"), "{texts:?}");
    let after = mock.hits.load(Ordering::SeqCst);
    notify::phone_inc();
    notify::from_owner("proj", "session", "turnEnd", None, true);
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    notify::phone_dec();
    assert_eq!(mock.hits.load(Ordering::SeqCst), after, "phone attached: core stays quiet");
    lines.lock().unwrap().clear();
    let _ = notify::send(&token, "42", "again").await;
    let logged = lines.lock().unwrap().clone();
    assert!(logged.iter().all(|line| !line.contains(&token)));
    notify::clear_phone();
    std::env::remove_var("PIWRIGHT_TELEGRAM_API");
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

fn set_pi_env(session_file: &str) {
    std::env::set_var("PIWRIGHT_PI_BIN", env!("CARGO_BIN_EXE_pi_fake"));
    std::env::set_var("PIWRIGHT_PI_ARGS", "--rpc");
    std::env::set_var("PIWRIGHT_FAKE_SESSION", session_file);
}

fn clear_pi_env() {
    std::env::remove_var("PIWRIGHT_PI_BIN");
    std::env::remove_var("PIWRIGHT_PI_ARGS");
    std::env::remove_var("PIWRIGHT_FAKE_SESSION");
}

async fn wait_ready(socket: &mut Socket, host: &str) -> Value {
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

async fn wait_status_flag(socket: &mut Socket, host: &str, key: &str, want: bool) -> Value {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let frame = tokio::time::timeout_at(deadline, next_frame(socket))
            .await
            .expect("status timeout");
        if frame["t"].as_str() == Some("event")
            && frame["channel"].as_str() == Some("pi:status")
            && frame["value"]["hostId"].as_str() == Some(host)
            && frame["value"][key].as_bool() == Some(want)
        {
            return frame["value"].clone();
        }
    }
}

async fn invoke_result(socket: &mut Socket, id: u64, channel: &str, args: Value) -> Value {
    invoke_result_with_statuses(socket, id, channel, args).await.0
}

async fn invoke_result_with_statuses(
    socket: &mut Socket,
    id: u64,
    channel: &str,
    args: Value,
) -> (Value, Vec<Value>) {
    let frame = json!({ "t": "invoke", "id": id, "channel": channel, "args": args });
    socket.send(Message::text(frame.to_string())).await.expect("send");
    socket.flush().await.expect("flush");
    let mut statuses = Vec::new();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let frame = tokio::time::timeout_at(deadline, next_frame(socket))
            .await
            .expect("result timeout");
        if frame["t"] == json!("result") && frame["id"] == json!(id) {
            return (frame, statuses);
        }
        if frame["t"].as_str() == Some("event") && frame["channel"].as_str() == Some("pi:status") {
            statuses.push(frame["value"].clone());
        }
    }
}

#[tokio::test]
async fn share_session_requires_valid_arguments() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("share-args");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut socket).await;
    for (id, args) in [
        (1u64, json!(["h1"])),
        (2u64, json!([123, true])),
        (3u64, json!(["h1", "yes"])),
    ] {
        let result = invoke_result(&mut socket, id, "remote:share-session", args).await;
        assert_eq!(
            result["value"],
            json!({ "ok": false, "error": "Invalid arguments" }),
            "{result:?}"
        );
    }
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn share_unknown_session_not_found() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("share-unknown");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut socket).await;
    let result = invoke_result(&mut socket, 1, "remote:share-session", json!(["nope", true])).await;
    assert_eq!(result["value"], json!({ "ok": false, "error": "Session not found" }));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn telegram_toggle_errors_parity() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("tg-parity");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut socket).await;
    let invalid = invoke_result(&mut socket, 1, "telegram:toggle-session", json!(["h1"])).await;
    assert_eq!(invalid["value"], json!({ "ok": false, "error": "Invalid arguments" }));
    let missing = invoke_result(&mut socket, 2, "telegram:toggle-session", json!(["nope", true])).await;
    assert_eq!(missing["value"], json!({ "ok": false, "error": "Session not found" }));
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn share_session_sets_flag_persists_and_restores() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let project = fresh_dir("share-proj");
    let user = fresh_dir("share-user");
    let session_file = project.join("fake.jsonl");
    std::fs::write(&session_file, "").unwrap();
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    set_pi_env(&session_file.to_string_lossy());
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut socket).await;
    let created = invoke_result(
        &mut socket,
        1,
        "sessions:new",
        json!([{ "kind": "native", "dir": project }]),
    )
    .await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let ready = wait_ready(&mut socket, &host).await;
    assert_eq!(ready["shared"], json!(false));
    assert_eq!(ready["telegram"], json!(false));
    let session_file_status = ready["sessionFile"].as_str().expect("sessionFile").to_string();
    assert!(!session_file_status.is_empty());

    let (shared_ok, shared_statuses) =
        invoke_result_with_statuses(&mut socket, 2, "remote:share-session", json!([&host, true])).await;
    assert_eq!(shared_ok["value"], json!({ "ok": true, "error": null }));
    if !shared_statuses.iter().any(|status| status["shared"] == json!(true)) {
        let status = wait_status_flag(&mut socket, &host, "shared", true).await;
        assert_eq!(status["shared"], json!(true));
    }

    let (tg_ok, tg_statuses) =
        invoke_result_with_statuses(&mut socket, 3, "telegram:toggle-session", json!([&host, true])).await;
    assert_eq!(tg_ok["value"], json!({ "ok": true, "error": null }));
    if !tg_statuses.iter().any(|status| status["telegram"] == json!(true)) {
        let status = wait_status_flag(&mut socket, &host, "telegram", true).await;
        assert_eq!(status["telegram"], json!(true));
    }

    let settings_text = std::fs::read_to_string(user.join("settings.json")).expect("settings");
    let settings: Value = serde_json::from_str(&settings_text).expect("json");
    assert_eq!(
        settings["sessionToggles"][&session_file_status],
        json!({ "telegram": true, "shared": true })
    );

    let _ = invoke_result(&mut socket, 4, "sessions:close", json!([&host])).await;
    let opened = invoke_result(
        &mut socket,
        5,
        "sessions:open",
        json!([{ "kind": "native", "dir": project }, session_file_status, null]),
    )
    .await;
    assert_eq!(opened["value"]["ok"], json!(true));
    let host2 = opened["value"]["hostId"].as_str().expect("hostId").to_string();
    let restored = wait_ready(&mut socket, &host2).await;
    assert_eq!(restored["shared"], json!(true), "{restored:?}");
    assert_eq!(restored["telegram"], json!(true), "{restored:?}");

    let (_, off_shared) =
        invoke_result_with_statuses(&mut socket, 6, "remote:share-session", json!([&host2, false])).await;
    if !off_shared.iter().any(|status| status["shared"] == json!(false)) {
        let _ = wait_status_flag(&mut socket, &host2, "shared", false).await;
    }
    let (_, off_tg) =
        invoke_result_with_statuses(&mut socket, 7, "telegram:toggle-session", json!([&host2, false])).await;
    if !off_tg.iter().any(|status| status["telegram"] == json!(false)) {
        let _ = wait_status_flag(&mut socket, &host2, "telegram", false).await;
    }

    let settings_text = std::fs::read_to_string(user.join("settings.json")).expect("settings");
    let settings: Value = serde_json::from_str(&settings_text).expect("json");
    assert!(
        settings["sessionToggles"].get(&session_file_status).is_none(),
        "{settings:?}"
    );

    drop_server(server).await;
    clear_pi_env();
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&project).ok();
    std::fs::remove_dir_all(&user).ok();
}

async fn wait_remote(socket: &mut Socket, attempts: u32, want: impl Fn(&Value) -> bool) -> Value {
    let mut status = Value::Null;
    for id in 0..attempts {
        status = invoke(socket, u64::from(id) + 100, "remote:status", json!([])).await["value"].clone();
        if want(&status) {
            return status;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    status
}

#[tokio::test]
async fn remote_check_port_reports_own_listener_free() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("check-port");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let port = free_port();
    std::fs::write(
        dir.join("settings.json"),
        serde_json::to_string(&json!({ "notifications": notifications(true, port, "123456", "") })).unwrap(),
    )
    .unwrap();
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut socket).await;
    let running = wait_remote(&mut socket, 150, |v| v["running"] == json!(true)).await;
    assert_eq!(running["running"], json!(true), "{running:?}");
    let own = invoke(&mut socket, 1, "remote:check-port", json!([port])).await;
    assert_eq!(own["value"], json!({ "busy": false }), "own listener must not count as busy");
    let mut other = free_port();
    while other == port {
        other = free_port();
    }
    let holder = std::net::TcpListener::bind(("0.0.0.0", other)).expect("occupy");
    let foreign = invoke(&mut socket, 2, "remote:check-port", json!([other])).await;
    assert_eq!(foreign["value"], json!({ "busy": true }), "foreign listener must report busy");
    drop(holder);
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn settings_save_keeps_remote_running_on_same_port() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("same-port");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let port = free_port();
    let remote = notifications(true, port, "123456", "");
    std::fs::write(
        dir.join("settings.json"),
        serde_json::to_string(&json!({ "notifications": remote })).unwrap(),
    )
    .unwrap();
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut socket).await;
    let running = wait_remote(&mut socket, 150, |v| v["running"] == json!(true)).await;
    assert_eq!(running["running"], json!(true), "{running:?}");
    invoke(
        &mut socket,
        1,
        "settings:set",
        json!([json!({ "notifications": remote, "theme": "dark" })]),
    )
    .await;
    for id in 0..15u64 {
        let status = invoke(&mut socket, id + 10, "remote:status", json!([])).await["value"].clone();
        assert_eq!(status["running"], json!(true), "remote must stay up: {status:?}");
        assert!(status["error"].is_null(), "remote must not report a bind error: {status:?}");
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let page = http(
        port,
        &format!("GET /login HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
    );
    assert!(page.contains("<form"), "port must stay reachable: {page:?}");
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn remote_retries_busy_port_and_binds_after_release() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("retry-bind");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let port = free_port();
    let holder = std::net::TcpListener::bind(("0.0.0.0", port)).expect("occupy");
    std::fs::write(
        dir.join("settings.json"),
        serde_json::to_string(&json!({ "notifications": notifications(true, port, "123456", "") })).unwrap(),
    )
    .unwrap();
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut socket).await;
    let failed = wait_remote(&mut socket, 50, |v| v["error"].as_str().is_some_and(|error| !error.is_empty())).await;
    assert_eq!(failed["running"], json!(false));
    assert!(failed["error"].as_str().is_some_and(|error| !error.is_empty()), "{failed:?}");
    drop(holder);
    let bound = wait_remote(&mut socket, 150, |v| v["running"] == json!(true)).await;
    assert_eq!(bound["running"], json!(true), "backoff retry must bind after the port frees");
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn remote_retry_now_binds_immediately_after_port_free() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("retry-now");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let port = free_port();
    let holder = std::net::TcpListener::bind(("0.0.0.0", port)).expect("occupy");
    std::fs::write(
        dir.join("settings.json"),
        serde_json::to_string(&json!({ "notifications": notifications(true, port, "123456", "") })).unwrap(),
    )
    .unwrap();
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut socket).await;
    let failed = wait_remote(&mut socket, 50, |v| v["error"].as_str().is_some_and(|error| !error.is_empty())).await;
    assert!(failed["error"].as_str().is_some_and(|error| !error.is_empty()), "{failed:?}");
    drop(holder);
    invoke(&mut socket, 90, "remote:retry", json!([])).await;
    let bound = wait_remote(&mut socket, 15, |v| v["running"] == json!(true)).await;
    assert_eq!(bound["running"], json!(true), "remote:retry must attempt immediately");
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn remote_disable_kills_server_and_retries() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("retry-disable");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let port = free_port();
    let holder = std::net::TcpListener::bind(("0.0.0.0", port)).expect("occupy");
    std::fs::write(
        dir.join("settings.json"),
        serde_json::to_string(&json!({ "notifications": notifications(true, port, "123456", "") })).unwrap(),
    )
    .unwrap();
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut socket).await;
    let failed = wait_remote(&mut socket, 50, |v| v["error"].as_str().is_some_and(|error| !error.is_empty())).await;
    assert!(failed["error"].as_str().is_some_and(|error| !error.is_empty()), "{failed:?}");
    invoke(
        &mut socket,
        91,
        "settings:set",
        json!([json!({ "notifications": notifications(false, port, "123456", "") })]),
    )
    .await;
    let stopped = wait_remote(&mut socket, 50, |v| v["running"] == json!(false) && v["error"].is_null()).await;
    assert!(stopped["error"].is_null(), "{stopped:?}");
    drop(holder);
    invoke(&mut socket, 92, "remote:retry", json!([])).await;
    tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
    let still_off = invoke(&mut socket, 93, "remote:status", json!([])).await["value"].clone();
    assert_eq!(still_off["running"], json!(false), "disabled remote must not resurrect");
    assert!(std::net::TcpListener::bind(("0.0.0.0", port)).is_ok(), "port must stay free");
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn remote_retry_when_disabled_binds_nothing() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("retry-off");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let port = free_port();
    std::fs::write(
        dir.join("settings.json"),
        serde_json::to_string(&json!({ "notifications": notifications(false, port, "", "") })).unwrap(),
    )
    .unwrap();
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut socket).await;
    invoke(&mut socket, 1, "remote:retry", json!([])).await;
    let status = invoke(&mut socket, 2, "remote:status", json!([])).await["value"].clone();
    assert_eq!(status["running"], json!(false));
    assert!(std::net::TcpListener::bind(("0.0.0.0", port)).is_ok());
    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&dir).ok();
}

async fn invoke_collect_events(socket: &mut Socket, id: u64, channel: &str, args: Value) -> (Value, Vec<Value>) {
    let frame = json!({ "t": "invoke", "id": id, "channel": channel, "args": args });
    socket.send(Message::text(frame.to_string())).await.expect("send");
    socket.flush().await.expect("flush");
    let mut events = Vec::new();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let frame = tokio::time::timeout_at(deadline, next_frame(socket))
            .await
            .expect("result timeout");
        if frame["t"] == json!("result") && frame["id"] == json!(id) {
            return (frame, events);
        }
        if frame["t"].as_str() == Some("event") && frame["channel"].as_str() == Some("pi:event") {
            events.push(frame["value"].clone());
        }
    }
}

async fn phone_socket(port: u16, pin: &str) -> Socket {
    let login = http(
        port,
        &format!(
            "POST /login HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 10\r\nConnection: close\r\n\r\npin={pin}"
        ),
    );
    let token = cookie_token(&login).expect("phone cookie");
    let mut request = format!("ws://127.0.0.1:{port}/rpc").into_client_request().unwrap();
    request.headers_mut().insert("Cookie", format!("pi_remote={token}").parse().unwrap());
    request
        .headers_mut()
        .insert("Origin", format!("http://127.0.0.1:{port}").parse().unwrap());
    let mut phone = connect_async(request).await.expect("phone ws").0;
    let hello = next_frame(&mut phone).await;
    assert_eq!(hello["t"], json!("hello"));
    phone
}

async fn collect_event_until(socket: &mut Socket, host: &str, want: &str, mut events: Vec<Value>) -> Vec<Value> {
    if events
        .iter()
        .any(|value| value["hostId"] == json!(host) && value["event"]["type"] == json!(want))
    {
        return events;
    }
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let frame = tokio::time::timeout_at(deadline, next_frame(socket))
            .await
            .unwrap_or_else(|_| panic!("{want} timeout"));
        if frame["t"].as_str() == Some("event")
            && frame["channel"].as_str() == Some("pi:event")
            && frame["value"]["hostId"] == json!(host)
        {
            if frame["value"]["event"]["type"] == json!(want) {
                events.push(frame["value"].clone());
                return events;
            }
            events.push(frame["value"].clone());
        }
    }
}

#[tokio::test]
async fn phone_sees_shared_session_and_prompts_it() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let project = fresh_dir("bridge-proj");
    let user = fresh_dir("bridge-user");
    let session_file = project.join("fake.jsonl");
    std::fs::write(&session_file, "").unwrap();
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    set_pi_env(&session_file.to_string_lossy());
    let port = free_port();
    std::fs::write(
        user.join("settings.json"),
        serde_json::to_string(&json!({ "notifications": notifications(true, port, "123456", "") })).unwrap(),
    )
    .unwrap();
    let server = RpcServer::start().expect("start");
    let mut rpc = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut rpc).await;
    let running = wait_remote(&mut rpc, 50, |v| v["running"] == json!(true)).await;
    assert_eq!(running["running"], json!(true));

    let created = invoke_result(&mut rpc, 1, "sessions:new", json!([{ "kind": "native", "dir": project }])).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut rpc, &host).await;
    let shared = invoke_result_with_statuses(&mut rpc, 2, "remote:share-session", json!([&host, true])).await.0;
    assert_eq!(shared["value"], json!({ "ok": true, "error": null }));

    let mut phone = phone_socket(port, "123456").await;
    let listed = invoke(&mut phone, 10, "sessions:list", json!([])).await;
    let active = listed["value"]["active"].as_array().expect("active").clone();
    let entry = active
        .iter()
        .find(|item| item["hostId"] == json!(&host))
        .expect("shared session visible to the phone");
    assert_eq!(entry["shared"], json!(true));
    assert_eq!(entry["state"], json!("ready"));
    assert_eq!(entry["project"]["dir"], json!(project.to_string_lossy()));

    let (result, events) = invoke_collect_events(&mut phone, 11, "session:prompt", json!([&host, "go"])).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }));
    let events = collect_event_until(&mut phone, &host, "turn_end", events).await;
    let types: Vec<&str> = events
        .iter()
        .filter(|value| value["hostId"] == json!(&host))
        .filter_map(|value| value["event"]["type"].as_str())
        .collect();
    assert!(types.contains(&"turn_start"), "phone must receive turn_start: {types:?}");
    assert!(types.contains(&"assistant_delta"), "phone must receive assistant_delta: {types:?}");
    assert!(types.contains(&"turn_end"), "phone must receive turn_end: {types:?}");

    drop_server(server).await;
    clear_pi_env();
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&project).ok();
    std::fs::remove_dir_all(&user).ok();
}

#[tokio::test]
async fn phone_loop_on_brand_new_session_runs_first_turn() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let project = fresh_dir("bridge-loop");
    let user = fresh_dir("bridge-loop-user");
    let session_file = project.join("fake.jsonl");
    std::fs::write(&session_file, "").unwrap();
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    set_pi_env(&session_file.to_string_lossy());
    std::env::set_var("PIWRIGHT_FAKE_LOG", user.join("pi.log"));
    let port = free_port();
    std::fs::write(
        user.join("settings.json"),
        serde_json::to_string(&json!({ "notifications": notifications(true, port, "123456", "") })).unwrap(),
    )
    .unwrap();
    let server = RpcServer::start().expect("start");
    let mut rpc = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut rpc).await;
    let running = wait_remote(&mut rpc, 50, |v| v["running"] == json!(true)).await;
    assert_eq!(running["running"], json!(true));

    let mut phone = phone_socket(port, "123456").await;
    // Тот же порядок, что у ChatView.send с поднятой галкой: new → loop:start → prompt, без ожидания ready.
    let created = invoke_result(&mut phone, 1, "sessions:new", json!([{ "kind": "native", "dir": project }])).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    let started = invoke_result(&mut phone, 2, "loop:start", json!([&host, "again", 3, ""])).await;
    assert_eq!(started["value"]["active"], json!(true), "loop must arm on a starting host: {started}");
    let (result, events) = invoke_collect_events(&mut phone, 3, "session:prompt", json!([&host, "again"])).await;
    assert_eq!(result["value"], json!({ "ok": true, "error": null }), "first turn must run");
    let events = collect_event_until(&mut phone, &host, "turn_end", events).await;
    let types: Vec<&str> = events
        .iter()
        .filter(|value| value["hostId"] == json!(&host))
        .filter_map(|value| value["event"]["type"].as_str())
        .collect();
    assert!(types.contains(&"turn_start"), "looped turn must run: {types:?}");
    assert!(types.contains(&"turn_end"), "looped turn must end: {types:?}");

    // Петля обязана дойти до второй итерации: "again" содержит toolCall → tool_seen → spawn новой сессии.
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
    let mut twice = false;
    while tokio::time::Instant::now() < deadline {
        let log = std::fs::read_to_string(user.join("pi.log")).unwrap_or_default();
        if log.lines().filter(|line| line.contains("\"message\":\"again\"")).count() >= 2 {
            twice = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(twice, "loop must reach iteration 2 on a session created from the phone: {}", std::fs::read_to_string(user.join("pi.log")).unwrap_or_default());

    drop_server(server).await;
    clear_pi_env();
    std::env::remove_var("PIWRIGHT_FAKE_LOG");
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&project).ok();
    std::fs::remove_dir_all(&user).ok();
}

#[tokio::test]
async fn phone_cannot_see_or_prompt_unshared_session() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let project = fresh_dir("bridge-unshared");
    let user = fresh_dir("bridge-unshared-user");
    let session_file = project.join("fake.jsonl");
    std::fs::write(&session_file, "").unwrap();
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    set_pi_env(&session_file.to_string_lossy());
    let port = free_port();
    std::fs::write(
        user.join("settings.json"),
        serde_json::to_string(&json!({ "notifications": notifications(true, port, "123456", "") })).unwrap(),
    )
    .unwrap();
    let server = RpcServer::start().expect("start");
    let mut rpc = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut rpc).await;
    let running = wait_remote(&mut rpc, 50, |v| v["running"] == json!(true)).await;
    assert_eq!(running["running"], json!(true));

    let created = invoke_result(&mut rpc, 1, "sessions:new", json!([{ "kind": "native", "dir": project }])).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut rpc, &host).await;

    let mut phone = phone_socket(port, "123456").await;
    let listed = invoke_result(&mut phone, 10, "sessions:list", json!([])).await;
    let active = listed["value"]["active"].as_array().expect("active").clone();
    assert!(
        active.iter().all(|item| item["hostId"] != json!(&host)),
        "unshared session must not be listed to the phone: {active:?}"
    );

    let denied = json!({ "ok": false, "error": "session is no longer shared" });
    let prompt = invoke_result(&mut phone, 11, "session:prompt", json!([&host, "go"])).await;
    assert_eq!(prompt["value"], denied);
    let abort = invoke_result(&mut phone, 12, "session:abort", json!([&host])).await;
    assert_eq!(abort["value"], denied);

    let desktop = invoke_result(&mut rpc, 2, "sessions:list", json!([])).await;
    let desktop_active = desktop["value"]["active"].as_array().expect("active").clone();
    assert!(
        desktop_active.iter().any(|item| item["hostId"] == json!(&host)),
        "desktop must still see the unshared session: {desktop_active:?}"
    );

    drop_server(server).await;
    clear_pi_env();
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&project).ok();
    std::fs::remove_dir_all(&user).ok();
}

#[tokio::test]
async fn phone_unshare_removes_session_and_notifies_only_phone() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let project = fresh_dir("bridge-unshare");
    let user = fresh_dir("bridge-unshare-user");
    let session_file = project.join("fake.jsonl");
    std::fs::write(&session_file, "").unwrap();
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    set_pi_env(&session_file.to_string_lossy());
    let port = free_port();
    std::fs::write(
        user.join("settings.json"),
        serde_json::to_string(&json!({ "notifications": notifications(true, port, "123456", "") })).unwrap(),
    )
    .unwrap();
    let server = RpcServer::start().expect("start");
    let mut rpc = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut rpc).await;
    let running = wait_remote(&mut rpc, 50, |v| v["running"] == json!(true)).await;
    assert_eq!(running["running"], json!(true));

    let created = invoke_result(&mut rpc, 1, "sessions:new", json!([{ "kind": "native", "dir": project }])).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut rpc, &host).await;
    let shared = invoke_result_with_statuses(&mut rpc, 2, "remote:share-session", json!([&host, true])).await.0;
    assert_eq!(shared["value"], json!({ "ok": true, "error": null }));

    let mut phone = phone_socket(port, "123456").await;
    let listed = invoke_result(&mut phone, 10, "sessions:list", json!([])).await;
    let active = listed["value"]["active"].as_array().expect("active").clone();
    let entry = active
        .iter()
        .find(|item| item["hostId"] == json!(&host))
        .expect("shared session visible to the phone");
    assert_eq!(entry["shared"], json!(true));

    // Все кадры десктопа до result собираем вручную: иначе утечка session_unshared спрячется в invoke_result_with_statuses.
    let frame = json!({ "t": "invoke", "id": 3, "channel": "remote:share-session", "args": json!([&host, false]) });
    rpc.send(Message::text(frame.to_string())).await.expect("send");
    rpc.flush().await.expect("flush");
    let mut desktop_frames = Vec::new();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let frame = tokio::time::timeout_at(deadline, next_frame(&mut rpc))
            .await
            .expect("unshare result timeout");
        if frame["t"] == json!("result") && frame["id"] == json!(3) {
            assert_eq!(frame["value"], json!({ "ok": true, "error": null }));
            break;
        }
        desktop_frames.push(frame);
    }

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut notified = false;
    while !notified {
        tokio::select! {
            frame = tokio::time::timeout_at(deadline, next_frame(&mut phone)) => {
                let frame = frame.expect("session_unshared timeout");
                if frame["t"].as_str() == Some("event")
                    && frame["channel"].as_str() == Some("pi:event")
                    && frame["value"]["hostId"] == json!(&host)
                    && frame["value"]["event"]["type"] == json!("session_unshared")
                {
                    notified = true;
                }
            }
            frame = tokio::time::timeout(tokio::time::Duration::from_millis(50), next_frame(&mut rpc)) => {
                if let Ok(frame) = frame {
                    desktop_frames.push(frame);
                }
            }
        }
    }
    assert!(
        desktop_frames
            .iter()
            .all(|frame| frame["value"]["event"]["type"] != json!("session_unshared")),
        "desktop must not receive session_unshared: {desktop_frames:?}"
    );

    let listed = invoke_result(&mut phone, 11, "sessions:list", json!([])).await;
    let active = listed["value"]["active"].as_array().expect("active").clone();
    assert!(
        active.iter().all(|item| item["hostId"] != json!(&host)),
        "unshared session must vanish from the phone list: {active:?}"
    );

    drop_server(server).await;
    clear_pi_env();
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&project).ok();
    std::fs::remove_dir_all(&user).ok();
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
async fn phone_history_and_transcript_gated_by_shared() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let home = fresh_dir("bridge-history-home");
    let user = fresh_dir("bridge-history-user");
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &home);
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    let sessions = home.join("sessions");
    let dir_a = "--D--Proj-A--";
    let body = [
        json!({ "type": "session", "id": "s1", "cwd": "D:\\Proj-A" }),
        json!({ "type": "message", "message": { "role": "user", "content": [{ "type": "text", "text": "hi" }], "timestamp": 1000 } }),
    ]
    .iter()
    .map(Value::to_string)
    .collect::<Vec<_>>()
    .join("\n")
        + "\n";
    let shared_path = write_history_session(&sessions, dir_a, "shared.jsonl", &body);
    let plain_path = write_history_session(&sessions, dir_a, "plain.jsonl", &body);
    let port = free_port();
    let shared_text = shared_path.to_string_lossy().into_owned();
    let plain_text = plain_path.to_string_lossy().into_owned();
    let mut toggles = serde_json::Map::new();
    toggles.insert(shared_text.clone(), json!({ "telegram": false, "shared": true }));
    let mut settings = json!({ "notifications": notifications(true, port, "123456", "") });
    settings["sessionToggles"] = Value::Object(toggles);
    std::fs::write(user.join("settings.json"), serde_json::to_string(&settings).unwrap()).unwrap();

    let server = RpcServer::start().expect("start");
    let mut rpc = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut rpc).await;
    let running = wait_remote(&mut rpc, 50, |v| v["running"] == json!(true)).await;
    assert_eq!(running["running"], json!(true));
    let mut phone = phone_socket(port, "123456").await;

    let project = json!({ "kind": "native", "dir": "D:\\Proj-A" });
    let phone_history = invoke_result(&mut phone, 10, "sessions:history", json!([project])).await;
    let phone_paths: Vec<&str> = phone_history["value"]
        .as_array()
        .expect("array")
        .iter()
        .filter_map(|item| item["path"].as_str())
        .collect();
    assert_eq!(phone_paths, [shared_text.as_str()], "{phone_history:?}");

    let desktop_history = invoke_result(&mut rpc, 1, "sessions:history", json!([project])).await;
    let desktop_paths: Vec<&str> = desktop_history["value"]
        .as_array()
        .expect("array")
        .iter()
        .filter_map(|item| item["path"].as_str())
        .collect();
    assert!(desktop_paths.contains(&shared_text.as_str()), "{desktop_paths:?}");
    assert!(desktop_paths.contains(&plain_text.as_str()), "{desktop_paths:?}");
    assert_eq!(desktop_paths.len(), 2, "{desktop_paths:?}");

    let shared_transcript = invoke_result(&mut phone, 11, "sessions:transcript", json!([project, shared_text])).await;
    assert_eq!(shared_transcript["value"]["ok"], json!(true), "{shared_transcript:?}");
    let plain_transcript = invoke_result(&mut phone, 12, "sessions:transcript", json!([project, plain_text])).await;
    assert_eq!(
        plain_transcript["value"],
        json!({ "ok": false, "error": "session is no longer shared", "events": [] })
    );

    drop_server(server).await;
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&home).ok();
    std::fs::remove_dir_all(&user).ok();
}

fn is_replay_batch(frame: &Value) -> bool {
    frame["t"].as_str() == Some("event")
        && frame["channel"].as_str() == Some("pi:event")
        && frame["value"]["event"]["type"].as_str() == Some("replay_batch")
}

async fn next_replay(socket: &mut Socket, host: &str) -> Value {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let frame = tokio::time::timeout_at(deadline, next_frame(socket))
            .await
            .unwrap_or_else(|_| panic!("replay_batch timeout"));
        if is_replay_batch(&frame) && frame["value"]["hostId"] == json!(host) {
            return frame["value"].clone();
        }
    }
}

async fn share_without_replay(socket: &mut Socket, id: u64, host: &str) {
    let frame = json!({ "t": "invoke", "id": id, "channel": "remote:share-session", "args": json!([host, true]) });
    socket.send(Message::text(frame.to_string())).await.expect("send");
    socket.flush().await.expect("flush");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let frame = tokio::time::timeout_at(deadline, next_frame(socket))
            .await
            .expect("share timeout");
        assert!(!is_replay_batch(&frame), "desktop replay_batch: {frame}");
        if frame["t"] == json!("result") && frame["id"] == json!(id) {
            assert_eq!(frame["value"], json!({ "ok": true, "error": null }));
            return;
        }
    }
}

async fn assert_no_replay(socket: &mut Socket) {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(400);
    loop {
        match tokio::time::timeout_at(deadline, next_frame(socket)).await {
            Ok(frame) => assert!(!is_replay_batch(&frame), "desktop replay_batch: {frame}"),
            Err(_) => return,
        }
    }
}

async fn next_phone_status(socket: &mut Socket, host: &str) -> Value {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let frame = tokio::time::timeout_at(deadline, next_frame(socket))
            .await
            .unwrap_or_else(|_| panic!("phone status timeout"));
        if frame["t"].as_str() == Some("event")
            && frame["channel"].as_str() == Some("pi:status")
            && frame["value"]["hostId"] == json!(host)
        {
            return frame["value"].clone();
        }
    }
}

fn pin_remote(user: &std::path::Path, port: u16) {
    std::fs::write(
        user.join("settings.json"),
        serde_json::to_string(&json!({ "notifications": notifications(true, port, "123456", "") })).unwrap(),
    )
    .unwrap();
}

#[tokio::test]
async fn phone_history_on_connect() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let project = fresh_dir("hist-connect");
    let user = fresh_dir("hist-connect-user");
    let session_file = project.join("fake.jsonl");
    std::fs::write(&session_file, "").unwrap();
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    set_pi_env(&session_file.to_string_lossy());
    let port = free_port();
    pin_remote(&user, port);
    let server = RpcServer::start().expect("start");
    let mut rpc = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut rpc).await;
    let running = wait_remote(&mut rpc, 50, |v| v["running"] == json!(true)).await;
    assert_eq!(running["running"], json!(true));

    let created = invoke_result(&mut rpc, 1, "sessions:new", json!([{ "kind": "native", "dir": project }])).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut rpc, &host).await;
    share_without_replay(&mut rpc, 2, &host).await;

    let mut phone = phone_socket(port, "123456").await;
    let batch = next_replay(&mut phone, &host).await;
    assert_eq!(batch["event"]["events"][0]["text"], json!("one"), "{batch}");
    assert_no_replay(&mut rpc).await;

    drop_server(server).await;
    clear_pi_env();
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&project).ok();
    std::fs::remove_dir_all(&user).ok();
}

#[tokio::test]
async fn phone_status_on_connect() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let project = fresh_dir("status-connect");
    let user = fresh_dir("status-connect-user");
    let session_file = project.join("fake.jsonl");
    std::fs::write(&session_file, "").unwrap();
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    set_pi_env(&session_file.to_string_lossy());
    let port = free_port();
    pin_remote(&user, port);
    let server = RpcServer::start().expect("start");
    let mut rpc = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut rpc).await;
    let running = wait_remote(&mut rpc, 50, |v| v["running"] == json!(true)).await;
    assert_eq!(running["running"], json!(true));

    let created = invoke_result(&mut rpc, 1, "sessions:new", json!([{ "kind": "native", "dir": project }])).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut rpc, &host).await;
    share_without_replay(&mut rpc, 2, &host).await;

    let mut phone = phone_socket(port, "123456").await;
    let status = next_phone_status(&mut phone, &host).await;
    assert_eq!(status["state"], json!("ready"), "{status}");
    assert_eq!(status["shared"], json!(true), "{status}");

    drop_server(server).await;
    clear_pi_env();
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&project).ok();
    std::fs::remove_dir_all(&user).ok();
}

#[tokio::test]
async fn phone_history_on_share() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let project = fresh_dir("hist-share");
    let user = fresh_dir("hist-share-user");
    let session_file = project.join("fake.jsonl");
    std::fs::write(&session_file, "").unwrap();
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    set_pi_env(&session_file.to_string_lossy());
    let port = free_port();
    pin_remote(&user, port);
    let server = RpcServer::start().expect("start");
    let mut rpc = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut rpc).await;
    let running = wait_remote(&mut rpc, 50, |v| v["running"] == json!(true)).await;
    assert_eq!(running["running"], json!(true));

    let mut phone = phone_socket(port, "123456").await;
    let created = invoke_result(&mut rpc, 1, "sessions:new", json!([{ "kind": "native", "dir": project }])).await;
    let host = created["value"]["hostId"].as_str().expect("hostId").to_string();
    wait_ready(&mut rpc, &host).await;
    share_without_replay(&mut rpc, 2, &host).await;

    let batch = next_replay(&mut phone, &host).await;
    assert_eq!(batch["event"]["events"][0]["text"], json!("one"), "{batch}");
    assert_no_replay(&mut rpc).await;

    drop_server(server).await;
    clear_pi_env();
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&project).ok();
    std::fs::remove_dir_all(&user).ok();
}
