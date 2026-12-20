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
        "remote": { "enabled": enabled, "port": port, "staticPin": pin },
        "backgroundGraceMinutes": 10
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
}

impl Mock {
    fn start() -> Self {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("mock");
        let port = listener.local_addr().expect("addr").port();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_task = hits.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf);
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
        }
    }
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
    let page = http(
        port,
        &format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nCookie: pi_remote={token}\r\nConnection: close\r\n\r\n"),
    );
    assert!(page.contains("SAME-UI"), "phone should get the same ui files");
    let mut request = format!("ws://127.0.0.1:{port}/rpc").into_client_request().unwrap();
    request.headers_mut().insert("Cookie", format!("pi_remote={token}").parse().unwrap());
    request
        .headers_mut()
        .insert("Origin", format!("http://127.0.0.1:{port}").parse().unwrap());
    let mut phone = connect_async(request).await.expect("phone ws").0;
    let hello = next_frame(&mut phone).await;
    assert_eq!(hello["t"], json!("hello"));
    server.emit("pi:event", json!({ "hostId": "h1", "event": { "type": "turn_end" } }));
    let event = next_frame(&mut phone).await;
    assert_eq!(event["channel"], json!("pi:event"));
    assert_eq!(event["value"]["event"]["type"], json!("turn_end"));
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
async fn telegram_token_never_reaches_the_log_and_daemon_sends() {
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
    notify::set_daemon(true);
    notify::clear_phone();
    let before = mock.hits.load(Ordering::SeqCst);
    notify::from_owner("host-1", "turn_end", true, 0);
    let mut sent = false;
    for _ in 0..50 {
        if mock.hits.load(Ordering::SeqCst) > before {
            sent = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(sent, "daemon sends with the stored token when no window client is attached");
    let after = mock.hits.load(Ordering::SeqCst);
    notify::from_owner("host-1", "turn_end", true, 1);
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert_eq!(mock.hits.load(Ordering::SeqCst), after, "window attached: daemon stays quiet");
    lines.lock().unwrap().clear();
    let _ = notify::send(&token, "42", "again").await;
    let logged = lines.lock().unwrap().clone();
    assert!(logged.iter().all(|line| !line.contains(&token)));
    notify::set_daemon(false);
    notify::clear_phone();
    std::env::remove_var("PIWRIGHT_TELEGRAM_API");
    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}
