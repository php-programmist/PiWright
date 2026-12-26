use std::io::{Read, Write};
use std::net::IpAddr;

use futures_util::{SinkExt, StreamExt};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

static ENV_MUTEX: Mutex<()> = Mutex::const_new(());

mod common;

fn fresh_dir(tag: &str) -> std::path::PathBuf {
    common::isolate_user_data();
    let dir = std::env::temp_dir().join(format!("pwr-headless-{tag}-{}", std::process::id()));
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

async fn ws_with_cookie(port: u16, cookie: Option<&str>) -> Result<Socket, tokio_tungstenite::tungstenite::Error> {
    let mut request = format!("ws://127.0.0.1:{port}/rpc").into_client_request().unwrap();
    if let Some(cookie) = cookie {
        request.headers_mut().insert("Cookie", cookie.parse().unwrap());
    }
    request
        .headers_mut()
        .insert("Origin", format!("http://127.0.0.1:{port}").parse().unwrap());
    connect_async(request).await.map(|pair| pair.0)
}

#[tokio::test]
async fn headless_serves_ui_after_secret_login() {
    let _env = ENV_MUTEX.lock().await;
    let dir = fresh_dir("ui");
    let ui = dir.join("ui");
    std::fs::create_dir_all(ui.join("assets")).unwrap();
    std::fs::write(ui.join("index.html"), "<!doctype html><title>PiWright</title><p>HEADLESS-UI</p>").unwrap();
    std::fs::write(ui.join("assets").join("app.js"), "console.log('HEADLESS-ASSET')").unwrap();
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    std::env::set_var("PIWRIGHT_UI_DIST", &ui);
    let port = free_port();
    let server = RpcServer::start_headless(IpAddr::from([127, 0, 0, 1]), port).expect("start");
    assert!(server.local_addr().ip().is_loopback());
    let secret = server.secret().to_string();

    let anonymous = http(
        port,
        &format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
    );
    assert!(anonymous.starts_with("HTTP/1.1 401 "), "{anonymous}");
    let wrong = http(
        port,
        &format!("GET /?s=wrong HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
    );
    assert!(wrong.starts_with("HTTP/1.1 401 "), "{wrong}");
    let login = http(
        port,
        &format!("GET /?s={secret} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
    );
    assert!(login.starts_with("HTTP/1.1 303 "), "{login}");
    assert!(login.contains("Location: /\r\n"), "{login}");
    let token = cookie_token(&login).expect("cookie");
    assert_eq!(token, secret);
    let page = http(
        port,
        &format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nCookie: pi_remote={token}\r\nConnection: close\r\n\r\n"),
    );
    assert!(page.starts_with("HTTP/1.1 200 "), "{page}");
    assert!(page.contains("HEADLESS-UI"), "{page}");

    let asset = http(
        port,
        &format!(
            "GET /assets/app.js HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nCookie: pi_remote={token}\r\nConnection: close\r\n\r\n"
        ),
    );
    assert!(asset.starts_with("HTTP/1.1 200 "), "{asset}");
    assert!(asset.contains("text/javascript"), "{asset}");
    assert!(asset.contains("HEADLESS-ASSET"), "{asset}");

    let deep_link = http(
        port,
        &format!(
            "GET /session/abc HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nCookie: pi_remote={token}\r\nConnection: close\r\n\r\n"
        ),
    );
    assert!(deep_link.starts_with("HTTP/1.1 200 "), "{deep_link}");
    assert!(deep_link.contains("HEADLESS-UI"), "{deep_link}");

    let missing = http(
        port,
        &format!(
            "GET /assets/missing.js HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nCookie: pi_remote={token}\r\nConnection: close\r\n\r\n"
        ),
    );
    assert!(missing.starts_with("HTTP/1.1 404 "), "{missing}");

    assert!(ws_with_cookie(port, None).await.is_err(), "missing cookie must not authorize");
    let mut socket = ws_with_cookie(port, Some(&format!("pi_remote={token}")))
        .await
        .expect("headless ws");
    let hello = next_frame(&mut socket).await;
    assert_eq!(hello["t"], json!("hello"));
    let pong = invoke(&mut socket, 1, "ping", json!([])).await;
    assert_eq!(pong["value"], json!("pong"));

    std::env::remove_var("PIWRIGHT_UI_DIST");
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn headless_port_in_use_is_an_error() {
    let _env = ENV_MUTEX.lock().await;
    let dir = fresh_dir("busy");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let holder = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("occupy");
    let port = holder.local_addr().expect("addr").port();
    assert!(RpcServer::start_headless(IpAddr::from([127, 0, 0, 1]), port).is_err());
    drop(holder);
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn headless_never_starts_the_phone_remote() {
    let _env = ENV_MUTEX.lock().await;
    let dir = fresh_dir("no-remote");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let headless_port = free_port();
    let remote_port = free_port();
    let server = RpcServer::start_headless(IpAddr::from([127, 0, 0, 1]), headless_port).expect("start");
    let secret = server.secret().to_string();
    let mut socket = ws_with_cookie(headless_port, Some(&format!("pi_remote={secret}")))
        .await
        .expect("headless ws");
    next_frame(&mut socket).await;
    invoke(
        &mut socket,
        1,
        "settings:set",
        json!([json!({ "notifications": notifications(true, remote_port, "123456", "") })]),
    )
    .await;
    let status = invoke(&mut socket, 2, "remote:status", json!([])).await;
    assert_eq!(status["value"]["running"], json!(false), "{status:?}");
    assert!(
        std::net::TcpStream::connect(("127.0.0.1", remote_port)).is_err(),
        "headless must never bind the phone remote"
    );
    invoke(
        &mut socket,
        3,
        "settings:set",
        json!([json!({ "notifications": notifications(false, remote_port, "", "") })]),
    )
    .await;
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}
