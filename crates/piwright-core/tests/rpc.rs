use futures_util::{SinkExt, StreamExt};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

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