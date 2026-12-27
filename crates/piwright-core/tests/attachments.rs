use futures_util::{SinkExt, StreamExt};
use piwright_core::files::{RemoteBoxFuture, RemoteEntry, RemoteFactory, RemoteFs, RemoteMeta};
use piwright_core::shell::ShellHost;
use piwright_core::RpcServer;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::SystemTime;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

mod common;

fn fresh_dir(tag: &str) -> std::path::PathBuf {
    common::isolate_user_data();
    let dir = std::env::temp_dir().join(format!("pwr-att-{tag}-{}", std::process::id()));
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

async fn invoke(socket: &mut Socket, id: u64, channel: &str, args: Value) -> Value {
    send_invoke_args(socket, id, channel, args).await;
    let result = next_frame(socket).await;
    assert_eq!(result["t"], "result");
    assert_eq!(result["id"], id);
    assert_eq!(result["ok"], true);
    result["value"].clone()
}

async fn drop_server(server: RpcServer) {
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

fn project(dir: &std::path::Path) -> Value {
    json!({ "kind": "native", "dir": dir })
}

struct FakeShell {
    file: std::sync::Mutex<Result<Option<String>, String>>,
}

impl FakeShell {
    fn new() -> Self {
        Self { file: std::sync::Mutex::new(Ok(None)) }
    }
}

impl ShellHost for FakeShell {
    fn choose_directory(&self) -> Result<Option<String>, String> {
        Ok(None)
    }

    fn choose_open_file(&self) -> Result<Option<String>, String> {
        self.file.lock().unwrap().clone()
    }

    fn save_file(&self, _default_name: &str) -> Result<Option<String>, String> {
        Ok(None)
    }

    fn open_external(&self, _url: &str) -> Result<(), String> {
        Ok(())
    }

    fn reveal(&self, _path: &str) -> Result<(), String> {
        Ok(())
    }

    fn exit_app(&self) {}
}

const PNG_B64: &str = "iVBORw0KGgo=";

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
        let path = path.to_string();
        Box::pin(async move { Err(format!("not supported: {path}")) })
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
            nodes.insert(path, MemNode { bytes: Some(bytes), is_dir: false, mtime: SystemTime::now() });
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
        let from = from.to_string();
        let to = to.to_string();
        Box::pin(async move { Err(format!("not supported: {from} -> {to}")) })
    }

    fn remove<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, ()> {
        let path = path.to_string();
        Box::pin(async move { Err(format!("not supported: {path}")) })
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

#[tokio::test]
async fn put_stores_in_piwright_attachments_without_gitignore() {
    let dir = fresh_dir("put");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let put = invoke(&mut socket, 1, "attachments:put", json!([project(&dir), "pic.png", PNG_B64])).await;
    assert_eq!(put["ok"], json!(true), "{put}");
    assert_eq!(put["name"], json!("pic.png"));
    assert_eq!(put["isImage"], json!(true));
    assert_eq!(put["ref"], json!("@.piwright/attachments/pic.png"));
    assert!(put["dataUrl"].as_str().expect("dataUrl").starts_with("data:image/png;base64,"));
    let stored = dir.join(".piwright").join("attachments").join("pic.png");
    assert_eq!(std::fs::read(&stored).expect("stored"), base64_bytes(PNG_B64));
    assert!(!dir.join(".gitignore").exists(), "attachments must not touch .gitignore");
    let again = invoke(&mut socket, 2, "attachments:put", json!([project(&dir), "pic.png", PNG_B64])).await;
    assert_eq!(again["name"], json!("pic-1.png"));
    assert!(dir.join(".piwright").join("attachments").join("pic-1.png").exists());
    drop_server(server).await;
}

fn base64_bytes(text: &str) -> Vec<u8> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(text).expect("b64")
}

#[tokio::test]
async fn put_sanitizes_name_and_stores_ssh() {
    let dir = fresh_dir("sanitize");
    let tree = mem_tree();
    let server = RpcServer::start().expect("start");
    server.set_files_remote_opener(mem_opener(tree.clone()));
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let put = invoke(&mut socket, 1, "attachments:put", json!([project(&dir), "a b.png", PNG_B64])).await;
    assert_eq!(put["name"], json!("a_b.png"));
    let ssh = invoke(
        &mut socket,
        2,
        "attachments:put",
        json!([{ "kind": "ssh", "dir": "/srv", "serverId": "s1" }, "x.png", PNG_B64]),
    )
    .await;
    assert_eq!(ssh["ok"], json!(true), "{ssh}");
    assert_eq!(ssh["ref"], json!("@.piwright/attachments/x.png"));
    let stored = tree
        .lock()
        .expect("tree")
        .get("/srv/.piwright/attachments/x.png")
        .and_then(|node| node.bytes.clone());
    assert_eq!(stored, Some(base64_bytes(PNG_B64)));
    let no_server = invoke(
        &mut socket,
        3,
        "attachments:put",
        json!([{ "kind": "ssh", "dir": "/srv" }, "y.png", PNG_B64]),
    )
    .await;
    assert_eq!(no_server["ok"], json!(false));
    assert_eq!(no_server["error"], json!("SSH server is not set"));
    let bad = invoke(&mut socket, 4, "attachments:put", json!([project(&dir), "x.png", "!!!"])).await;
    assert_eq!(bad["ok"], json!(false));
    assert!(bad["error"].as_str().expect("error").starts_with("Invalid base64"));
    drop_server(server).await;
}

#[tokio::test]
async fn choose_copies_picked_file() {
    let dir = fresh_dir("choose");
    let src_name = format!("pwr-att-src-{}.txt", std::process::id());
    let src = std::env::temp_dir().join(&src_name);
    std::fs::write(&src, b"notes").expect("src");
    let shell = std::sync::Arc::new(FakeShell::new());
    let server = RpcServer::start().expect("start");
    server.set_shell(shell.clone());
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    *shell.file.lock().unwrap() = Ok(None);
    let cancelled = invoke(&mut socket, 1, "attachments:choose", json!([project(&dir)])).await;
    assert_eq!(cancelled["ok"], json!(false));
    assert_eq!(cancelled["error"], json!("cancelled"));
    *shell.file.lock().unwrap() = Ok(Some(src.to_string_lossy().to_string()));
    let chosen = invoke(&mut socket, 2, "attachments:choose", json!([project(&dir)])).await;
    assert_eq!(chosen["ok"], json!(true), "{chosen}");
    assert_eq!(chosen["name"], json!(src_name));
    assert_eq!(chosen["isImage"], json!(false));
    assert_eq!(chosen["dataUrl"], json!(""));
    assert_eq!(chosen["ref"], json!(format!("@.piwright/attachments/{src_name}")));
    assert_eq!(std::fs::read(dir.join(".piwright").join("attachments").join(&src_name)).expect("copy"), b"notes");
    std::fs::remove_file(&src).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn worktree_session_writes_to_repo_root() {
    let root = fresh_dir("wt");
    let worktree = root.join(".pi").join("worktrees").join("feat");
    std::fs::create_dir_all(&worktree).expect("wt");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let put = invoke(&mut socket, 1, "attachments:put", json!([project(&worktree), "shot.png", PNG_B64])).await;
    assert_eq!(put["ok"], json!(true), "{put}");
    assert_eq!(put["ref"], json!("@../../.piwright/attachments/shot.png"));
    assert!(root.join(".piwright").join("attachments").join("shot.png").exists(), "stored at repo root");
    assert!(!worktree.join(".piwright").exists(), "nothing inside the worktree");
    drop_server(server).await;
}
