use futures_util::{SinkExt, StreamExt};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn fresh_dir(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("pwr-files-{tag}-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).expect("dir");
    dir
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

async fn next_frame_timeout(socket: &mut Socket, timeout: Duration) -> Option<Value> {
    match tokio::time::timeout(timeout, socket.next()).await {
        Ok(Some(Ok(Message::Text(text)))) => serde_json::from_str(text.as_str()).ok(),
        _ => None,
    }
}

async fn drop_server(server: RpcServer) {
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

fn project(dir: &std::path::Path) -> Value {
    json!({ "kind": "native", "dir": dir })
}

async fn invoke(socket: &mut Socket, id: u64, channel: &str, args: Value) -> Value {
    send_invoke_args(socket, id, channel, args).await;
    let result = next_frame(socket).await;
    assert_eq!(result["t"], "result");
    assert_eq!(result["id"], id);
    assert_eq!(result["ok"], true);
    result["value"].clone()
}

#[tokio::test]
async fn write_read_rename_move_delete_roundtrip() {
    let dir = fresh_dir("roundtrip");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let written = invoke(&mut socket, 1, "files:write", json!([project(&dir), "sub/a.txt", "hello"])).await;
    assert_eq!(written, json!({ "ok": true, "error": null }));
    let read = invoke(&mut socket, 2, "files:read", json!([project(&dir), "sub/a.txt"])).await;
    assert_eq!(read, json!({ "ok": true, "error": null, "content": "hello" }));
    let renamed = invoke(&mut socket, 3, "files:rename", json!([project(&dir), "sub/a.txt", "b.txt"])).await;
    assert_eq!(renamed, json!({ "ok": true, "error": null }));
    assert!(dir.join("sub").join("b.txt").exists());
    let moved = invoke(&mut socket, 4, "files:move", json!([project(&dir), "sub/b.txt", ""])).await;
    assert_eq!(moved, json!({ "ok": true, "error": null }));
    assert!(dir.join("b.txt").exists());
    let read_moved = invoke(&mut socket, 5, "files:read", json!([project(&dir), "b.txt"])).await;
    assert_eq!(read_moved["content"], json!("hello"));
    let deleted = invoke(&mut socket, 6, "files:delete", json!([project(&dir), "b.txt"])).await;
    assert_eq!(deleted, json!({ "ok": true, "error": null }));
    assert!(!dir.join("b.txt").exists());
    let missing = invoke(&mut socket, 7, "files:read", json!([project(&dir), "b.txt"])).await;
    assert_eq!(missing["ok"], json!(false));
    assert_eq!(missing["content"], json!(""));
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn path_escape_rejected_and_list_ordering() {
    let dir = fresh_dir("escape");
    std::fs::create_dir_all(dir.join("sub")).expect("sub");
    std::fs::write(dir.join("sub").join("a.txt"), b"x").expect("a");
    std::fs::write(dir.join("z.txt"), b"z").expect("z");
    std::fs::write(dir.join(".env"), b"env").expect("env");
    std::fs::create_dir_all(dir.join(".git")).expect("git");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let escape = invoke(&mut socket, 1, "files:read", json!([project(&dir), "../outside.txt"])).await;
    assert_eq!(escape, json!({ "ok": false, "error": "Path is outside the project", "content": "" }));
    let absolute = invoke(&mut socket, 2, "files:read", json!([project(&dir), "C:\\outside.txt"])).await;
    assert_eq!(absolute["error"], json!("Path is outside the project"));
    let listed = invoke(&mut socket, 3, "files:list", json!([project(&dir), ""])).await;
    assert_eq!(listed["ok"], json!(true));
    let entries = listed["entries"].as_array().expect("entries").clone();
    assert_eq!(
        entries,
        vec![
            json!({ "name": "sub", "kind": "dir" }),
            json!({ "name": ".env", "kind": "file" }),
            json!({ "name": "z.txt", "kind": "file" }),
        ]
    );
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn binary_and_large_file_placeholders() {
    let dir = fresh_dir("binary");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let written = invoke(&mut socket, 1, "files:write", json!([project(&dir), "nul.txt", "x\u{0}y"])).await;
    assert_eq!(written, json!({ "ok": true, "error": null }));
    let read = invoke(&mut socket, 2, "files:read", json!([project(&dir), "nul.txt"])).await;
    assert_eq!(read, json!({ "ok": true, "error": null, "content": "(binary file)" }));
    let large = "x".repeat(2 * 1024 * 1024 + 1);
    let written_large = invoke(&mut socket, 3, "files:write", json!([project(&dir), "big.txt", large])).await;
    assert_eq!(written_large, json!({ "ok": true, "error": null }));
    let read_large = invoke(&mut socket, 4, "files:read", json!([project(&dir), "big.txt"])).await;
    assert_eq!(read_large, json!({ "ok": true, "error": null, "content": "(file too large to display)" }));
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn read_image_png_and_text_rejection() {
    let dir = fresh_dir("image");
    std::fs::write(
        dir.join("pic.png"),
        [0x89u8, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3],
    )
    .expect("png");
    std::fs::write(dir.join("note.txt"), b"text").expect("txt");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let image = invoke(&mut socket, 1, "files:read-image", json!([project(&dir), "pic.png"])).await;
    assert_eq!(image["ok"], json!(true));
    let data_url = image["dataUrl"].as_str().expect("dataUrl").to_string();
    assert!(data_url.starts_with("data:image/png;base64,"));
    let text = invoke(&mut socket, 2, "files:read-image", json!([project(&dir), "note.txt"])).await;
    assert_eq!(text, json!({ "ok": false, "error": "Not an image file", "dataUrl": "" }));
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn content_search_hits_and_empty_query() {
    let dir = fresh_dir("content");
    std::fs::write(dir.join("a.txt"), b"hello world\nfoo bar\n").expect("a");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let query = json!({ "text": "bar", "matchCase": false, "wholeWord": false, "regex": false, "fileMask": "" });
    let found = invoke(&mut socket, 1, "files:content-search", json!([project(&dir), query])).await;
    assert_eq!(found["ok"], json!(true));
    assert_eq!(found["truncated"], json!(false));
    let hits = found["hits"].as_array().expect("hits").clone();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["path"], json!("a.txt"));
    assert_eq!(hits[0]["line"], json!(2));
    assert_eq!(hits[0]["column"], json!(5));
    let empty = invoke(
        &mut socket,
        2,
        "files:content-search",
        json!([project(&dir), json!({ "text": "   ", "matchCase": false, "wholeWord": false, "regex": false, "fileMask": "" })]),
    )
    .await;
    assert_eq!(empty, json!({ "ok": true, "error": null, "hits": [], "truncated": false }));
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn files_search_skips_node_modules() {
    let dir = fresh_dir("search");
    std::fs::create_dir_all(dir.join("node_modules")).expect("nm");
    std::fs::write(dir.join("node_modules").join("x.txt"), b"x").expect("x");
    std::fs::write(dir.join("a.txt"), b"a").expect("a");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let searched = invoke(&mut socket, 1, "files:search", json!([project(&dir)])).await;
    assert_eq!(searched["ok"], json!(true));
    let files = searched["files"].as_array().expect("files").clone();
    assert_eq!(files, vec![json!("a.txt")]);
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn native_watch_emits_files_changed() {
    let dir = fresh_dir("watch-native");
    std::fs::write(dir.join("a.txt"), b"start").expect("a");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let watched = invoke(&mut socket, 1, "files:watch", json!([project(&dir), ["a.txt"]])).await;
    assert_eq!(watched, json!({ "ok": true, "error": null }));
    std::fs::OpenOptions::new()
        .append(true)
        .open(dir.join("a.txt"))
        .and_then(|mut file| std::io::Write::write_all(&mut file, b"x"))
        .expect("append bytes");
    let mut found = None;
    for _ in 0..50 {
        let frame = match next_frame_timeout(&mut socket, Duration::from_millis(100)).await {
            Some(frame) => frame,
            None => continue,
        };
        if frame["t"] == "event" && frame["channel"] == "files:changed" && frame["value"]["path"] == "a.txt" {
            found = Some(frame);
            break;
        }
    }
    let event = found.expect("files:changed within 5s");
    assert_eq!(event["value"]["project"], project(&dir));
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn poll_fallback_for_wsl_kind_emits_files_changed() {
    let dir = fresh_dir("watch-poll");
    std::fs::write(dir.join("a.txt"), b"start").expect("a");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let watched = invoke(
        &mut socket,
        1,
        "files:watch",
        json!([{ "kind": "wsl", "dir": dir }, ["a.txt"]]),
    )
    .await;
    assert_eq!(watched, json!({ "ok": true, "error": null }));
    tokio::time::sleep(Duration::from_millis(300)).await;
    std::fs::write(dir.join("a.txt"), b"changed").expect("rewrite");
    let mut found = None;
    for _ in 0..50 {
        let frame = match next_frame_timeout(&mut socket, Duration::from_millis(100)).await {
            Some(frame) => frame,
            None => continue,
        };
        if frame["t"] == "event" && frame["channel"] == "files:changed" && frame["value"]["path"] == "a.txt" {
            found = Some(frame);
            break;
        }
    }
    let event = found.expect("poll files:changed within 5s");
    assert_eq!(event["value"]["project"], json!({ "kind": "wsl", "dir": dir }));
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn ssh_returns_error_and_watch_stores_without_watcher() {
    let dir = fresh_dir("ssh");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let listed = invoke(&mut socket, 1, "files:list", json!([{ "kind": "ssh", "dir": "/srv" }, ""])).await;
    assert_eq!(listed, json!({ "ok": false, "error": "SSH project has no local folder", "entries": [] }));
    let read = invoke(&mut socket, 2, "files:read", json!([{ "kind": "ssh", "dir": "/srv" }, "a.txt"])).await;
    assert_eq!(read, json!({ "ok": false, "error": "SSH project has no local folder", "content": "" }));
    let watched = invoke(&mut socket, 3, "files:watch", json!([{ "kind": "ssh", "dir": "/srv" }, ["a.txt"]])).await;
    assert_eq!(watched, json!({ "ok": true, "error": null }));
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn mkdir_and_delete_many() {
    let dir = fresh_dir("mkdir");
    std::fs::write(dir.join("a.txt"), b"a").expect("a");
    std::fs::write(dir.join("b.txt"), b"b").expect("b");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let created = invoke(&mut socket, 1, "files:mkdir", json!([project(&dir), "sub/deep"])).await;
    assert_eq!(created, json!({ "ok": true, "error": null }));
    assert!(dir.join("sub").join("deep").is_dir());
    let deleted = invoke(&mut socket, 2, "files:delete-many", json!([project(&dir), ["a.txt", "b.txt"]])).await;
    assert_eq!(deleted, json!({ "ok": true, "error": null }));
    assert!(!dir.join("a.txt").exists());
    assert!(!dir.join("b.txt").exists());
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}