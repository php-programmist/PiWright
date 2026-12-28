use futures_util::{SinkExt, StreamExt};
use piwright_core::git::exec::{set_ssh_exec_override, ExecResult, SshExecRequest};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

mod common;

fn fresh_dir(tag: &str) -> std::path::PathBuf {
    common::isolate_user_data();
    let dir = std::env::temp_dir().join(format!("pwr-grep-{tag}-{}", std::process::id()));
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

async fn invoke(socket: &mut Socket, id: u64, channel: &str, args: Value) -> Value {
    let frame = json!({ "t": "invoke", "id": id, "channel": channel, "args": args });
    socket.send(Message::text(frame.to_string())).await.expect("send");
    socket.flush().await.expect("flush");
    let result = next_frame(socket).await;
    assert_eq!(result["t"], "result");
    assert_eq!(result["id"], id);
    assert_eq!(result["ok"], true);
    result["value"].clone()
}

async fn drop_server(server: RpcServer) {
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn ssh_content_search_runs_grep_over_exec_hook() {
    let _dir = fresh_dir("ssh-grep");
    let seen: Arc<Mutex<Vec<Vec<String>>>> = Arc::new(Mutex::new(Vec::new()));
    let hook_seen = Arc::clone(&seen);
    set_ssh_exec_override(Some(Arc::new(move |request: SshExecRequest| {
        let seen = Arc::clone(&hook_seen);
        Box::pin(async move {
            seen.lock().expect("seen").push(request.argv.clone());
            ExecResult {
                code: 0,
                stdout: format!("./a.txt\0{}:foo bar\n", 2),
                stderr: String::new(),
            }
        })
    })));
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let project = json!({ "kind": "ssh", "dir": "/srv", "serverId": "s1" });
    let query = json!({ "text": "bar", "matchCase": false, "wholeWord": false, "regex": false, "fileMask": "" });
    let found = invoke(&mut socket, 1, "files:content-search", json!([project, query])).await;
    assert_eq!(found["ok"], json!(true));
    assert_eq!(found["error"], json!(null));
    assert_eq!(found["truncated"], json!(false));
    let hits = found["hits"].as_array().expect("hits").clone();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["path"], json!("a.txt"));
    assert_eq!(hits[0]["line"], json!(2));
    assert_eq!(hits[0]["column"], json!(5));
    assert_eq!(hits[0]["preview"], json!("foo bar"));
    let argv = seen.lock().expect("seen").first().cloned().expect("hook called");
    assert_eq!(argv.first().map(String::as_str), Some("grep"));
    for expected in ["-rInIZ", "-F", "--", "bar", "."] {
        assert!(argv.iter().any(|arg| arg == expected), "argv missing {expected}: {argv:?}");
    }
    drop_server(server).await;
    set_ssh_exec_override(None);
}

#[tokio::test]
async fn wsl_content_search_runs_grep_inside_distro() {
    let _dir = fresh_dir("wsl-grep");
    let distro = match piwright_core::git::exec::wsl_distro() {
        Some(distro) => distro,
        None => {
            eprintln!("skipping wsl test: no distro");
            return;
        }
    };
    let name = format!("pwr-grep-wsl-{}", std::process::id());
    let unc = format!("\\\\wsl.localhost\\{distro}\\tmp\\{name}");
    std::fs::remove_dir_all(&unc).ok();
    std::fs::create_dir_all(&unc).expect("wsl dir");
    std::fs::write(format!("{unc}\\a.php"), "line one\nneedle here\n").expect("php");
    std::fs::write(format!("{unc}\\b.txt"), "needle in txt\n").expect("txt");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let project = json!({ "kind": "wsl", "dir": unc });
    let query = json!({ "text": "needle", "matchCase": false, "wholeWord": false, "regex": false, "fileMask": "*.php" });
    let found = invoke(&mut socket, 1, "files:content-search", json!([project, query])).await;
    assert_eq!(found["ok"], json!(true));
    assert_eq!(found["truncated"], json!(false));
    let hits = found["hits"].as_array().expect("hits").clone();
    assert_eq!(hits.len(), 1, "hits: {hits:?}");
    assert_eq!(hits[0]["path"], json!("a.php"));
    assert_eq!(hits[0]["line"], json!(2));
    assert_eq!(hits[0]["column"], json!(1));
    drop_server(server).await;
    std::fs::remove_dir_all(&unc).ok();
}
