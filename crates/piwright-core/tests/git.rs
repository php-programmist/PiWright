use futures_util::{SinkExt, StreamExt};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use std::path::Path;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn fresh_dir(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("pwr-git-{tag}-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).expect("dir");
    dir
}

fn init_repo(dir: &Path) {
    let run = |args: &[&str]| {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .expect("git spawn");
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run(&["init", "-b", "main"]);
    run(&["config", "user.email", "test@example.com"]);
    run(&["config", "user.name", "test"]);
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
async fn status_stage_commit_branches_checkout_flow() {
    let dir = fresh_dir("flow");
    init_repo(&dir);
    std::fs::write(dir.join("a.txt"), b"hello").expect("write");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let status = invoke(&mut socket, 1, "git:status", json!([project(&dir)])).await;
    assert_eq!(status["ok"], json!(true));
    assert_eq!(status["status"]["branch"], json!("main"));
    let entries = status["status"]["entries"].as_array().expect("entries").clone();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["path"], json!("a.txt"));
    assert_eq!(entries[0]["untracked"], json!(true));
    assert_eq!(entries[0]["worktree"], json!("?"));

    let staged = invoke(&mut socket, 2, "git:stage", json!([project(&dir), ["a.txt"]])).await;
    assert_eq!(staged, json!({ "ok": true, "error": null }));

    let status2 = invoke(&mut socket, 3, "git:status", json!([project(&dir)])).await;
    let staged_entry = &status2["status"]["entries"][0];
    assert_eq!(staged_entry["index"], json!("A"));
    assert_eq!(staged_entry["worktree"], json!("."));

    let committed = invoke(&mut socket, 4, "git:commit", json!([project(&dir), "initial"])).await;
    assert_eq!(committed, json!({ "ok": true, "error": null }));

    let status3 = invoke(&mut socket, 5, "git:status", json!([project(&dir)])).await;
    let clean = status3["status"]["entries"].as_array().expect("entries").clone();
    assert_eq!(clean.len(), 0);

    let branches = invoke(&mut socket, 6, "git:branches", json!([project(&dir), false])).await;
    assert_eq!(branches["branches"], json!(["main"]));

    let created = invoke(
        &mut socket,
        7,
        "git:checkout",
        json!([project(&dir), "feature", true]),
    )
    .await;
    assert_eq!(created, json!({ "ok": true, "error": null }));

    let branches2 = invoke(&mut socket, 8, "git:branches", json!([project(&dir), false])).await;
    let names = branches2["branches"].as_array().expect("branches").clone();
    assert!(names.contains(&json!("feature")));
    assert!(names.contains(&json!("main")));

    let head = invoke(&mut socket, 9, "git:head-message", json!([project(&dir)])).await;
    assert_eq!(head["message"], json!("initial"));

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn log_and_worktree_roundtrip() {
    let dir = fresh_dir("log-wt");
    init_repo(&dir);
    std::fs::write(dir.join("a.txt"), b"hello").expect("write");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    invoke(&mut socket, 1, "git:stage", json!([project(&dir), ["a.txt"]])).await;
    invoke(&mut socket, 2, "git:commit", json!([project(&dir), "first"])).await;

    let log = invoke(&mut socket, 3, "git:log", json!([project(&dir), 0, null])).await;
    assert_eq!(log["ok"], json!(true));
    let entries = log["entries"].as_array().expect("entries").clone();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["subject"], json!("first"));
    assert_eq!(log["hasMore"], json!(false));

    let created = invoke(&mut socket, 4, "worktree:create", json!([project(&dir), "wt1"])).await;
    assert_eq!(created["ok"], json!(true), "worktree create failed: {:?}", created);
    assert_eq!(created["name"], json!("wt1"));
    assert_eq!(created["branch"], json!("worktree-wt1"));
    let dir_str = created["dir"].as_str().expect("dir").to_string();
    assert!(dir_str.ends_with(".pi/worktrees/wt1"), "unexpected dir {dir_str}");
    assert!(Path::new(&dir_str).exists());

    let removed = invoke(&mut socket, 5, "worktree:remove", json!([project(&dir), "wt1"])).await;
    assert_eq!(removed["ok"], json!(true), "worktree remove failed: {:?}", removed);
    assert_eq!(removed["uncommitted"], json!(false));
    assert!(!Path::new(&dir_str).exists());

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn empty_commit_message_fails_and_host_survives() {
    let dir = fresh_dir("empty-msg");
    init_repo(&dir);
    std::fs::write(dir.join("a.txt"), b"hello").expect("write");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    invoke(&mut socket, 1, "git:stage", json!([project(&dir), ["a.txt"]])).await;
    let commit = invoke(&mut socket, 2, "git:commit", json!([project(&dir), ""])).await;
    assert_eq!(commit["ok"], json!(false));
    let error = commit["error"].as_str().expect("error").to_string();
    assert!(!error.is_empty());

    let status = invoke(&mut socket, 3, "git:status", json!([project(&dir)])).await;
    assert_eq!(status["ok"], json!(true));
    assert_eq!(status["status"]["branch"], json!("main"));

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn non_repo_status_fails() {
    let dir = fresh_dir("non-repo");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let status = invoke(&mut socket, 1, "git:status", json!([project(&dir)])).await;
    assert_eq!(status["ok"], json!(false));
    assert!(status["status"].is_null());
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn ssh_project_returns_not_ported() {
    let dir = fresh_dir("ssh-git");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let status = invoke(&mut socket, 1, "git:status", json!([{ "kind": "ssh", "dir": "/srv" }])).await;
    assert_eq!(status, json!({ "ok": false, "error": "SSH git is not ported", "status": null }));
    let generated = invoke(&mut socket, 2, "git:generate-message", json!([{ "kind": "native", "dir": dir }])).await;
    assert_eq!(generated, json!({ "ok": false, "error": "Commit message generation is not ported", "message": "" }));
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}