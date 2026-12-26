use futures_util::{SinkExt, StreamExt};
use piwright_core::files::{RemoteBoxFuture, RemoteEntry, RemoteFactory, RemoteFs, RemoteMeta};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

mod common;

fn fresh_dir(tag: &str) -> std::path::PathBuf {
    common::isolate_user_data();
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

struct MemNode {
    bytes: Option<Vec<u8>>,
    is_dir: bool,
    mtime: SystemTime,
}

struct MemFs {
    tree: Arc<Mutex<HashMap<String, MemNode>>>,
}

fn mem_tree() -> Arc<Mutex<HashMap<String, MemNode>>> {
    let mut nodes = HashMap::new();
    nodes.insert(
        "/srv".to_string(),
        MemNode { bytes: None, is_dir: true, mtime: SystemTime::now() },
    );
    Arc::new(Mutex::new(nodes))
}

fn mem_opener(tree: Arc<Mutex<HashMap<String, MemNode>>>) -> RemoteFactory {
    Arc::new(move |_server_id: String| -> RemoteBoxFuture<'static, Box<dyn RemoteFs>> {
        let tree = Arc::clone(&tree);
        Box::pin(async move { Ok(Box::new(MemFs { tree }) as Box<dyn RemoteFs>) })
    })
}

fn ssh_project(dir: &str, server_id: &str) -> Value {
    json!({ "kind": "ssh", "dir": dir, "serverId": server_id })
}

impl RemoteFs for MemFs {
    fn metadata<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, RemoteMeta> {
        let tree = Arc::clone(&self.tree);
        let path = path.to_string();
        Box::pin(async move {
            let nodes = tree.lock().expect("tree");
            let node = nodes.get(&path).ok_or_else(|| format!("no such file: {path}"))?;
            Ok(RemoteMeta {
                is_dir: node.is_dir,
                len: node.bytes.as_ref().map(|bytes| bytes.len() as u64).unwrap_or(0),
                mtime: node.mtime,
            })
        })
    }

    fn list<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, Vec<RemoteEntry>> {
        let tree = Arc::clone(&self.tree);
        let path = path.to_string();
        Box::pin(async move {
            let nodes = tree.lock().expect("tree");
            let node = nodes.get(&path).ok_or_else(|| format!("no such file: {path}"))?;
            if !node.is_dir {
                return Err(format!("not a directory: {path}"));
            }
            let prefix = if path.ends_with('/') { path.clone() } else { format!("{path}/") };
            let mut items = Vec::new();
            for (key, node) in nodes.iter() {
                if let Some(name) = key.strip_prefix(&prefix) {
                    if name.is_empty() || name.contains('/') {
                        continue;
                    }
                    items.push(RemoteEntry {
                        name: name.to_string(),
                        is_dir: node.is_dir,
                        len: node.bytes.as_ref().map(|bytes| bytes.len() as u64).unwrap_or(0),
                    });
                }
            }
            Ok(items)
        })
    }

    fn read<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, Vec<u8>> {
        let tree = Arc::clone(&self.tree);
        let path = path.to_string();
        Box::pin(async move {
            let nodes = tree.lock().expect("tree");
            let node = nodes.get(&path).ok_or_else(|| format!("no such file: {path}"))?;
            match &node.bytes {
                Some(bytes) => Ok(bytes.clone()),
                None => Err(format!("is a directory: {path}")),
            }
        })
    }

    fn write<'a>(&'a mut self, path: &'a str, bytes: &'a [u8]) -> RemoteBoxFuture<'a, ()> {
        let tree = Arc::clone(&self.tree);
        let path = path.to_string();
        let bytes = bytes.to_vec();
        Box::pin(async move {
            let mut nodes = tree.lock().expect("tree");
            if let Some(parent) = parent_of(&path) {
                ensure_dir(&mut nodes, &parent);
            }
            nodes.insert(
                path,
                MemNode { bytes: Some(bytes), is_dir: false, mtime: SystemTime::now() },
            );
            Ok(())
        })
    }

    fn mkdir_p<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, ()> {
        let tree = Arc::clone(&self.tree);
        let path = path.to_string();
        Box::pin(async move {
            let mut nodes = tree.lock().expect("tree");
            ensure_dir(&mut nodes, &path);
            Ok(())
        })
    }

    fn rename<'a>(&'a mut self, from: &'a str, to: &'a str) -> RemoteBoxFuture<'a, ()> {
        let tree = Arc::clone(&self.tree);
        let from = from.to_string();
        let to = to.to_string();
        Box::pin(async move {
            let mut nodes = tree.lock().expect("tree");
            let node = nodes.remove(&from).ok_or_else(|| format!("no such file: {from}"))?;
            if let Some(parent) = parent_of(&to) {
                ensure_dir(&mut nodes, &parent);
            }
            nodes.insert(to, MemNode { mtime: SystemTime::now(), ..node });
            Ok(())
        })
    }

    fn remove<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, ()> {
        let tree = Arc::clone(&self.tree);
        let path = path.to_string();
        Box::pin(async move {
            let mut nodes = tree.lock().expect("tree");
            let node = nodes.get(&path).ok_or_else(|| format!("no such file: {path}"))?;
            if node.is_dir {
                let prefix = if path.ends_with('/') { path.clone() } else { format!("{path}/") };
                nodes.retain(|key, _| !key.starts_with(&prefix));
            }
            nodes.remove(&path);
            Ok(())
        })
    }

    fn create_exclusive<'a>(&'a mut self, path: &'a str, bytes: &'a [u8]) -> RemoteBoxFuture<'a, bool> {
        let tree = Arc::clone(&self.tree);
        let path = path.to_string();
        let bytes = bytes.to_vec();
        Box::pin(async move {
            let mut nodes = tree.lock().expect("tree");
            if nodes.contains_key(&path) {
                return Ok(false);
            }
            if let Some(parent) = parent_of(&path) {
                ensure_dir(&mut nodes, &parent);
            }
            nodes.insert(path, MemNode { bytes: Some(bytes), is_dir: false, mtime: SystemTime::now() });
            Ok(true)
        })
    }
}

fn parent_of(path: &str) -> Option<String> {
    let trimmed = path.trim_end_matches('/');
    let index = trimmed.rfind('/')?;
    if index == 0 {
        Some("/".to_string())
    } else {
        Some(trimmed[..index].to_string())
    }
}

fn ensure_dir(nodes: &mut HashMap<String, MemNode>, path: &str) {
    let mut current = String::new();
    for segment in path.split('/') {
        if segment.is_empty() {
            continue;
        }
        current.push('/');
        current.push_str(segment);
        nodes.entry(current.clone()).or_insert_with(|| MemNode {
            bytes: None,
            is_dir: true,
            mtime: SystemTime::now(),
        });
    }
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
            json!({ "name": "sub", "kind": "dir", "ignored": false }),
            json!({ "name": ".env", "kind": "file", "ignored": false }),
            json!({ "name": "z.txt", "kind": "file", "ignored": false }),
        ]
    );
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

fn git(dir: &std::path::Path, args: &[&str]) {
    let status = std::process::Command::new("git")
        .current_dir(dir)
        .args(args)
        .status()
        .expect("git");
    assert!(status.success(), "git {args:?} failed");
}

#[tokio::test]
async fn list_marks_git_ignored_entries() {
    let dir = fresh_dir("ignored");
    git(&dir, &["init", "-q"]);
    git(&dir, &["config", "core.autocrlf", "false"]);
    std::fs::write(dir.join(".gitignore"), "ignored.txt\nignored-dir/\ntracked.txt\n").expect("gitignore");
    std::fs::create_dir_all(dir.join("ignored-dir")).expect("ignored-dir");
    std::fs::write(dir.join("ignored.txt"), b"i").expect("ignored");
    std::fs::write(dir.join("ignored-dir").join("inner.txt"), b"i").expect("inner");
    std::fs::write(dir.join("tracked.txt"), b"t").expect("tracked");
    std::fs::write(dir.join("normal.txt"), b"n").expect("normal");
    git(&dir, &["add", "-f", "tracked.txt"]);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let listed = invoke(&mut socket, 1, "files:list", json!([project(&dir), ""])).await;
    assert_eq!(listed["ok"], json!(true));
    let entries = listed["entries"].as_array().expect("entries").clone();
    let ignored_of = |name: &str| {
        entries
            .iter()
            .find(|entry| entry["name"] == json!(name))
            .unwrap_or_else(|| panic!("missing entry {name}"))["ignored"]
            .as_bool()
            .expect("ignored bool")
    };
    assert!(ignored_of("ignored.txt"));
    assert!(ignored_of("ignored-dir"));
    assert!(!ignored_of("tracked.txt"));
    assert!(!ignored_of("normal.txt"));
    let nested = invoke(&mut socket, 2, "files:list", json!([project(&dir), "ignored-dir"])).await;
    assert_eq!(
        nested["entries"],
        json!([{ "name": "inner.txt", "kind": "file", "ignored": true }])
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
async fn ssh_file_roundtrip_via_opener() {
    let server = RpcServer::start().expect("start");
    server.set_files_remote_opener(mem_opener(mem_tree()));
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let project = ssh_project("/srv", "s1");
    let written = invoke(&mut socket, 1, "files:write", json!([project.clone(), "sub/a.txt", "hello"])).await;
    assert_eq!(written, json!({ "ok": true, "error": null }));
    let read = invoke(&mut socket, 2, "files:read", json!([project.clone(), "sub/a.txt"])).await;
    assert_eq!(read, json!({ "ok": true, "error": null, "content": "hello" }));
    let renamed = invoke(&mut socket, 3, "files:rename", json!([project.clone(), "sub/a.txt", "b.txt"])).await;
    assert_eq!(renamed, json!({ "ok": true, "error": null }));
    let moved = invoke(&mut socket, 4, "files:move", json!([project.clone(), "sub/b.txt", ""])).await;
    assert_eq!(moved, json!({ "ok": true, "error": null }));
    let read_moved = invoke(&mut socket, 5, "files:read", json!([project.clone(), "b.txt"])).await;
    assert_eq!(read_moved["content"], json!("hello"));
    let deleted = invoke(&mut socket, 6, "files:delete", json!([project.clone(), "b.txt"])).await;
    assert_eq!(deleted, json!({ "ok": true, "error": null }));
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_mkdir_delete_many_and_search_via_opener() {
    let server = RpcServer::start().expect("start");
    server.set_files_remote_opener(mem_opener(mem_tree()));
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let project = ssh_project("/srv", "s1");
    invoke(&mut socket, 1, "files:write", json!([project.clone(), "a.txt", "a"])).await;
    invoke(&mut socket, 2, "files:write", json!([project.clone(), "b.txt", "b"])).await;
    invoke(&mut socket, 3, "files:write", json!([project.clone(), "keep.txt", "k"])).await;
    invoke(&mut socket, 4, "files:write", json!([project.clone(), "node_modules/x.txt", "x"])).await;
    let created = invoke(&mut socket, 5, "files:mkdir", json!([project.clone(), "sub/deep"])).await;
    assert_eq!(created, json!({ "ok": true, "error": null }));
    let deleted = invoke(&mut socket, 6, "files:delete-many", json!([project.clone(), ["a.txt", "b.txt"]])).await;
    assert_eq!(deleted, json!({ "ok": true, "error": null }));
    let searched = invoke(&mut socket, 7, "files:search", json!([project])).await;
    assert_eq!(searched["ok"], json!(true));
    let files = searched["files"].as_array().expect("files").clone();
    assert_eq!(files, vec![json!("keep.txt")]);
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_content_search_and_escape_via_opener() {
    let server = RpcServer::start().expect("start");
    server.set_files_remote_opener(mem_opener(mem_tree()));
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let project = ssh_project("/srv", "s1");
    invoke(&mut socket, 1, "files:write", json!([project.clone(), "a.txt", "hello world\nfoo bar\n"])).await;
    let query = json!({ "text": "bar", "matchCase": false, "wholeWord": false, "regex": false, "fileMask": "" });
    let found = invoke(&mut socket, 2, "files:content-search", json!([project.clone(), query])).await;
    assert_eq!(found["ok"], json!(true));
    assert_eq!(found["truncated"], json!(false));
    let hits = found["hits"].as_array().expect("hits").clone();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["path"], json!("a.txt"));
    assert_eq!(hits[0]["line"], json!(2));
    assert_eq!(hits[0]["column"], json!(5));
    let escape = invoke(&mut socket, 3, "files:read", json!([project, "../outside.txt"])).await;
    assert_eq!(escape, json!({ "ok": false, "error": "Path is outside the project", "content": "" }));
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_watch_poll_emits_files_changed() {
    let server = RpcServer::start().expect("start");
    let tree = mem_tree();
    {
        let mut nodes = tree.lock().expect("tree");
        nodes.insert(
            "/srv/a.txt".to_string(),
            MemNode { bytes: Some(b"start".to_vec()), is_dir: false, mtime: SystemTime::now() },
        );
    }
    server.set_files_remote_opener(mem_opener(tree.clone()));
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let project = ssh_project("/srv", "s1");
    let watched = invoke(&mut socket, 1, "files:watch", json!([project.clone(), ["a.txt"]])).await;
    assert_eq!(watched, json!({ "ok": true, "error": null }));
    tokio::time::sleep(Duration::from_millis(400)).await;
    let quiet = next_frame_timeout(&mut socket, Duration::from_millis(100)).await;
    assert!(
        quiet.is_none() || quiet.as_ref().map(|frame| frame["channel"] != "files:changed").unwrap_or(true),
        "first snapshot must not emit files:changed, got {quiet:?}"
    );
    {
        let mut nodes = tree.lock().expect("tree");
        nodes.get_mut("/srv/a.txt").expect("a.txt").bytes = Some(b"changed".to_vec());
        nodes.get_mut("/srv/a.txt").expect("a.txt").mtime = SystemTime::now();
    }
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
    let event = found.expect("ssh poll files:changed within 5s");
    assert_eq!(event["value"]["project"], project);
    drop_server(server).await;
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