use futures_util::{SinkExt, StreamExt};
use piwright_core::git::exec::{ExecResult, SshExecHook, SshExecRequest};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

static HOOK_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

mod common;

fn fresh_dir(tag: &str) -> std::path::PathBuf {
    common::isolate_user_data();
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
    run(&["config", "core.autocrlf", "false"]);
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

fn ssh_project(dir: &std::path::Path) -> Value {
    json!({ "kind": "ssh", "dir": dir, "serverId": "s1" })
}

struct FakeProbe {
    lines: Vec<String>,
    index: usize,
    stderr: String,
    exit: Option<u32>,
}

impl piwright_core::pi::ssh::ProbeStdio for FakeProbe {
    fn send_line(&mut self, _line: &str) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + '_>> {
        Box::pin(async { Ok(()) })
    }

    fn next_line(&mut self) -> Pin<Box<dyn Future<Output = Result<Option<String>, String>> + Send + '_>> {
        Box::pin(async move {
            if self.index < self.lines.len() {
                let line = self.lines[self.index].clone();
                self.index += 1;
                Ok(Some(line))
            } else {
                Ok(None)
            }
        })
    }

    fn stderr_tail(&self) -> String {
        self.stderr.clone()
    }

    fn exit_code(&self) -> Option<u32> {
        self.exit
    }
}

fn ssh_stdio_hook(lines: Vec<String>, recorded: Arc<Mutex<Vec<String>>>) -> piwright_core::pi::ssh::SshStdioHook {
    Arc::new(move |command: String| -> Pin<Box<dyn Future<Output = Result<Box<dyn piwright_core::pi::ssh::ProbeStdio>, String>> + Send>> {
        recorded.lock().expect("recorded").push(command);
        let fake: Box<dyn piwright_core::pi::ssh::ProbeStdio> =
            Box::new(FakeProbe { lines: lines.clone(), index: 0, stderr: String::new(), exit: None });
        Box::pin(async move { Ok(fake) })
    })
}

async fn run_local_git(request: &SshExecRequest) -> ExecResult {
    let mut cmd = tokio::process::Command::new("git");
    cmd.args(&request.argv[1..])
        .current_dir(&request.cwd)
        .stdin(if request.stdin.is_empty() { Stdio::null() } else { Stdio::piped() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, value) in &request.env {
        cmd.env(key, value);
    }
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(error) => {
            return ExecResult {
                code: -1,
                stdout: String::new(),
                stderr: error.to_string(),
            };
        }
    };
    if !request.stdin.is_empty() {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(&request.stdin).await;
        }
    }
    match child.wait_with_output().await {
        Ok(output) => ExecResult {
            code: output.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        },
        Err(error) => ExecResult {
            code: -1,
            stdout: String::new(),
            stderr: error.to_string(),
        },
    }
}

fn local_git_hook() -> SshExecHook {
    Arc::new(|request: SshExecRequest| {
        Box::pin(async move {
            if request.argv.first().map(String::as_str) != Some("git") {
                return ExecResult {
                    code: 0,
                    stdout: String::new(),
                    stderr: String::new(),
                };
            }
            run_local_git(&request).await
        })
    })
}

#[tokio::test]
async fn ssh_status_runs_git_through_exec_hook() {
    let _guard = HOOK_LOCK.lock().await;
    let dir = fresh_dir("ssh-status");
    init_repo(&dir);
    std::fs::write(dir.join("a.txt"), b"hello").expect("write");
    piwright_core::git::exec::set_ssh_exec_override(Some(local_git_hook()));
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let status = invoke(&mut socket, 1, "git:status", json!([ssh_project(&dir)])).await;
    assert_eq!(status["ok"], json!(true));
    assert_eq!(status["status"]["branch"], json!("main"));
    let entries = status["status"]["entries"].as_array().expect("entries").clone();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["path"], json!("a.txt"));
    assert_eq!(entries[0]["untracked"], json!(true));
    drop_server(server).await;
    piwright_core::git::exec::set_ssh_exec_override(None);
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn ssh_git_failure_stderr_reaches_rpc_and_host_survives() {
    let _guard = HOOK_LOCK.lock().await;
    let dir = fresh_dir("ssh-fail");
    init_repo(&dir);
    let hook: SshExecHook = Arc::new(|request: SshExecRequest| {
        Box::pin(async move {
            if request.argv.get(1).map(String::as_str) == Some("commit") {
                return ExecResult {
                    code: 128,
                    stdout: "stdout-a\nstdout-b\n".to_string(),
                    stderr: "err-a\nfatal: refuse to update\nerr-c\n".to_string(),
                };
            }
            if request.argv.first().map(String::as_str) != Some("git") {
                return ExecResult {
                    code: 0,
                    stdout: String::new(),
                    stderr: String::new(),
                };
            }
            run_local_git(&request).await
        })
    });
    piwright_core::git::exec::set_ssh_exec_override(Some(hook));
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let commit = invoke(&mut socket, 1, "git:commit", json!([ssh_project(&dir), "msg"])).await;
    assert_eq!(commit["ok"], json!(false));
    let error = commit["error"].as_str().expect("error").to_string();
    assert!(error.contains("err-a"), "error missing err-a: {error}");
    assert!(error.contains("fatal: refuse to update"), "error missing fatal line: {error}");
    assert!(error.contains("err-c"), "error missing err-c: {error}");
    let status = invoke(&mut socket, 2, "git:status", json!([ssh_project(&dir)])).await;
    assert_eq!(status["ok"], json!(true));
    assert_eq!(status["status"]["branch"], json!("main"));
    drop_server(server).await;
    piwright_core::git::exec::set_ssh_exec_override(None);
    std::fs::remove_dir_all(&dir).ok();
}

static GEN_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct GenEnv;

impl Drop for GenEnv {
    fn drop(&mut self) {
        std::env::remove_var("PIWRIGHT_PI_BIN");
        std::env::remove_var("PIWRIGHT_FAKE_COMMIT");
        std::env::remove_var("PIWRIGHT_FAKE_EXIT");
    }
}

fn stage_file(dir: &Path, name: &str) {
    std::fs::write(dir.join(name), "content\n").expect("write");
    let out = std::process::Command::new("git")
        .args(["add", name])
        .current_dir(dir)
        .output()
        .expect("git add");
    assert!(out.status.success(), "git add: {}", String::from_utf8_lossy(&out.stderr));
}

#[tokio::test]
async fn generate_message_returns_cleaned_model_text() {
    let _guard = GEN_LOCK.lock().await;
    let _env = GenEnv;
    std::env::set_var("PIWRIGHT_PI_BIN", env!("CARGO_BIN_EXE_pi_fake"));
    let dir = fresh_dir("gen-ok");
    init_repo(&dir);
    stage_file(&dir, "a.txt");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let generated = invoke(&mut socket, 1, "git:generate-message", json!([project(&dir)])).await;
    assert_eq!(generated, json!({ "ok": true, "error": null, "message": "fix: generated message" }));
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn generate_message_no_staged_changes() {
    let _guard = GEN_LOCK.lock().await;
    let _env = GenEnv;
    std::env::set_var("PIWRIGHT_PI_BIN", env!("CARGO_BIN_EXE_pi_fake"));
    let dir = fresh_dir("gen-empty");
    init_repo(&dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let generated = invoke(&mut socket, 1, "git:generate-message", json!([project(&dir)])).await;
    assert_eq!(generated, json!({ "ok": false, "error": "No staged changes", "message": "" }));
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn generate_message_reports_pi_exit() {
    let _guard = GEN_LOCK.lock().await;
    let _env = GenEnv;
    std::env::set_var("PIWRIGHT_PI_BIN", env!("CARGO_BIN_EXE_pi_fake"));
    std::env::set_var("PIWRIGHT_FAKE_EXIT", "3");
    let dir = fresh_dir("gen-exit");
    init_repo(&dir);
    stage_file(&dir, "a.txt");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let generated = invoke(&mut socket, 1, "git:generate-message", json!([project(&dir)])).await;
    assert_eq!(generated["ok"], json!(false));
    let error = generated["error"].as_str().expect("error").to_string();
    assert!(error.contains("pi exited (code 3)"), "error missing exit code: {error}");
    assert!(error.contains("fake pi died"), "error missing stderr tail: {error}");
    assert_eq!(generated["message"], json!(""));
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn generate_message_empty_model_reply() {
    let _guard = GEN_LOCK.lock().await;
    let _env = GenEnv;
    std::env::set_var("PIWRIGHT_PI_BIN", env!("CARGO_BIN_EXE_pi_fake"));
    std::env::set_var("PIWRIGHT_FAKE_COMMIT", "   ");
    let dir = fresh_dir("gen-blank");
    init_repo(&dir);
    stage_file(&dir, "a.txt");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let generated = invoke(&mut socket, 1, "git:generate-message", json!([project(&dir)])).await;
    assert_eq!(generated, json!({ "ok": false, "error": "Model returned an empty message", "message": "" }));
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn worktree_merge_base_merges_root_and_aborts_conflict() {
    let root = fresh_dir("wt-merge");
    init_repo(&root);
    let git = |dir: &Path, args: &[&str]| {
        let out = std::process::Command::new("git").args(args).current_dir(dir).output().expect("git");
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    };
    std::fs::write(root.join("a.txt"), "v1\n").unwrap();
    git(&root, &["add", "a.txt"]);
    git(&root, &["commit", "-m", "base"]);
    let wt = root.join(".pi").join("worktrees").join("glm");
    git(&root, &["worktree", "add", "-b", "worktree-glm", wt.to_str().unwrap()]);
    std::fs::write(root.join("b.txt"), "from-main\n").unwrap();
    git(&root, &["add", "b.txt"]);
    git(&root, &["commit", "-m", "main move"]);
    let project = piwright_core::git::exec::Project {
        kind: "native".to_string(),
        dir: wt.to_string_lossy().replace('\\', "/"),
        server_id: None,
    };
    piwright_core::git::ops::worktree_merge_base(&project).await.expect("merge base");
    assert_eq!(std::fs::read_to_string(wt.join("b.txt")).unwrap(), "from-main\n");
    std::fs::write(root.join("a.txt"), "main\n").unwrap();
    git(&root, &["add", "a.txt"]);
    git(&root, &["commit", "-m", "main edit"]);
    std::fs::write(wt.join("a.txt"), "wt\n").unwrap();
    git(&wt, &["add", "a.txt"]);
    git(&wt, &["commit", "-m", "wt edit"]);
    let err = piwright_core::git::ops::worktree_merge_base(&project).await.expect_err("conflict");
    assert!(err.contains("merge") || err.contains("CONFLICT") || err.contains("conflict"), "{err}");
    let merge_head = std::process::Command::new("git")
        .args(["rev-parse", "-q", "--verify", "MERGE_HEAD"])
        .current_dir(&wt)
        .status()
        .expect("rev-parse");
    assert!(!merge_head.success(), "merge --abort left MERGE_HEAD");
    std::fs::remove_dir_all(&root).ok();
}
fn git_in(dir: &Path, args: &[&str]) {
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
}

#[tokio::test]
async fn log_graph_marks_follow_branch_push_state() {
    let dir = fresh_dir("graph-marks");
    init_repo(&dir);
    std::fs::write(dir.join("a.txt"), b"hello").expect("write");
    git_in(&dir, &["add", "a.txt"]);
    git_in(&dir, &["commit", "-m", "first"]);
    git_in(&dir, &["checkout", "-b", "feature"]);
    std::fs::write(dir.join("b.txt"), b"two").expect("write");
    git_in(&dir, &["add", "b.txt"]);
    git_in(&dir, &["commit", "-m", "feature work"]);

    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let log = invoke(&mut socket, 1, "git:log", json!([project(&dir), 0, {"all": true}])).await;
    let entries = log["entries"].as_array().expect("entries").clone();
    let feature = entries
        .iter()
        .find(|entry| entry["subject"] == json!("feature work"))
        .expect("feature commit");
    assert_eq!(feature["graph"], json!({"branch": "feature", "pushed": false}));

    let remote = fresh_dir("graph-marks-remote");
    git_in(&remote, &["init", "--bare"]);
    git_in(&dir, &["remote", "add", "origin", remote.to_str().expect("remote path")]);
    git_in(&dir, &["push", "-u", "origin", "main"]);
    git_in(&dir, &["push", "-u", "origin", "feature"]);

    let log2 = invoke(&mut socket, 2, "git:log", json!([project(&dir), 0, {"all": true}])).await;
    let entries2 = log2["entries"].as_array().expect("entries").clone();
    let feature2 = entries2
        .iter()
        .find(|entry| entry["subject"] == json!("feature work"))
        .expect("feature commit");
    assert_eq!(feature2["graph"], json!({"branch": "feature", "pushed": true}));

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
    std::fs::remove_dir_all(&remote).ok();
}

fn git_out(dir: &Path, args: &[&str]) -> String {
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
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

#[tokio::test]
async fn commit_file_diff_reads_parent_and_commit_blobs() {
    let dir = fresh_dir("commit-diff");
    init_repo(&dir);
    std::fs::write(dir.join("a.txt"), b"one\n").expect("write");
    std::fs::write(dir.join("bin.dat"), b"a\0b").expect("write");
    git_in(&dir, &["add", "."]);
    git_in(&dir, &["commit", "-m", "first"]);
    std::fs::write(dir.join("a.txt"), b"two\n").expect("write");
    std::fs::write(dir.join("added.txt"), b"fresh\n").expect("write");
    std::fs::write(dir.join("empty.txt"), b"").expect("write");
    std::fs::remove_file(dir.join("bin.dat")).expect("remove");
    git_in(&dir, &["add", "-A"]);
    git_in(&dir, &["commit", "-m", "second"]);
    let head = git_out(&dir, &["rev-parse", "HEAD"]);

    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let modified = invoke(&mut socket, 1, "git:commit-file-diff", json!([project(&dir), head, "a.txt"])).await;
    assert_eq!(modified["ok"], json!(true));
    assert_eq!(modified["original"], json!("one\n"));
    assert_eq!(modified["modified"], json!("two\n"));

    let added = invoke(&mut socket, 2, "git:commit-file-diff", json!([project(&dir), head, "added.txt"])).await;
    assert_eq!(added["ok"], json!(true));
    assert_eq!(added["original"], json!(""));
    assert_eq!(added["modified"], json!("fresh\n"));

    let empty = invoke(&mut socket, 3, "git:commit-file-diff", json!([project(&dir), head, "empty.txt"])).await;
    assert_eq!(empty["ok"], json!(true));
    assert_eq!(empty["original"], json!(""));
    assert_eq!(empty["modified"], json!(""));

    let deleted = invoke(&mut socket, 4, "git:commit-file-diff", json!([project(&dir), head, "bin.dat"])).await;
    assert_eq!(deleted["ok"], json!(true));
    assert_eq!(deleted["original"], json!("(binary file)"));
    assert_eq!(deleted["modified"], json!(""));

    let absent = invoke(&mut socket, 5, "git:commit-file-diff", json!([project(&dir), head, "nope.txt"])).await;
    assert_eq!(absent["ok"], json!(false));

    let unknown = invoke(
        &mut socket,
        6,
        "git:commit-file-diff",
        json!([project(&dir), "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef", "a.txt"]),
    )
    .await;
    assert_eq!(unknown["ok"], json!(false));

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn file_diff_reads_head_and_worktree_content() {
    let dir = fresh_dir("file-diff");
    init_repo(&dir);
    std::fs::write(dir.join("a.txt"), b"one\n").expect("write");
    git_in(&dir, &["add", "."]);
    git_in(&dir, &["commit", "-m", "first"]);
    std::fs::write(dir.join("a.txt"), b"two\n").expect("write");
    std::fs::write(dir.join("new.txt"), b"fresh\n").expect("write");

    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let tracked = invoke(&mut socket, 1, "git:file-diff", json!([project(&dir), "a.txt"])).await;
    assert_eq!(tracked["ok"], json!(true));
    assert_eq!(tracked["original"], json!("one\n"));
    assert_eq!(tracked["modified"], json!("two\n"));

    let untracked = invoke(&mut socket, 2, "git:file-diff", json!([project(&dir), "new.txt"])).await;
    assert_eq!(untracked["ok"], json!(true));
    assert_eq!(untracked["original"], json!(""));
    assert_eq!(untracked["modified"], json!("fresh\n"));

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn conflict_state_detects_merge_and_rebase() {
    let dir = fresh_dir("conflict-state");
    init_repo(&dir);
    std::fs::write(dir.join("a.txt"), b"base\n").expect("write");
    git_in(&dir, &["add", "."]);
    git_in(&dir, &["commit", "-m", "base"]);
    git_in(&dir, &["checkout", "-b", "other"]);
    std::fs::write(dir.join("a.txt"), b"other\n").expect("write");
    git_in(&dir, &["commit", "-am", "other"]);
    git_in(&dir, &["checkout", "main"]);
    std::fs::write(dir.join("a.txt"), b"main\n").expect("write");
    git_in(&dir, &["commit", "-am", "main"]);

    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let clean = invoke(&mut socket, 1, "git:conflict-state", json!([project(&dir)])).await;
    assert_eq!(clean["state"], json!("none"));

    let merge = std::process::Command::new("git")
        .args(["merge", "other"])
        .current_dir(&dir)
        .output()
        .expect("merge");
    assert!(!merge.status.success(), "merge should conflict");
    let merged = invoke(&mut socket, 2, "git:conflict-state", json!([project(&dir)])).await;
    assert_eq!(merged["state"], json!("merge"));
    git_in(&dir, &["merge", "--abort"]);

    std::fs::create_dir_all(dir.join(".git").join("rebase-merge")).expect("mkdir");
    let rebased = invoke(&mut socket, 3, "git:conflict-state", json!([project(&dir)])).await;
    assert_eq!(rebased["state"], json!("rebase"));
    std::fs::remove_dir_all(dir.join(".git").join("rebase-merge")).expect("rmdir");

    let clean_again = invoke(&mut socket, 4, "git:conflict-state", json!([project(&dir)])).await;
    assert_eq!(clean_again["state"], json!("none"));

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn closest_local_branch_picks_nearest_branch() {
    let dir = fresh_dir("closest-branch");
    init_repo(&dir);
    std::fs::write(dir.join("a.txt"), b"base\n").expect("write");
    git_in(&dir, &["add", "."]);
    git_in(&dir, &["commit", "-m", "base"]);
    git_in(&dir, &["checkout", "-b", "feature"]);
    std::fs::write(dir.join("b.txt"), b"one\n").expect("write");
    git_in(&dir, &["add", "b.txt"]);
    git_in(&dir, &["commit", "-m", "feature one"]);
    let first = git_out(&dir, &["rev-parse", "HEAD"]);
    git_in(&dir, &["checkout", "-b", "other", first.as_str()]);
    std::fs::write(dir.join("c.txt"), b"other\n").expect("write");
    git_in(&dir, &["add", "c.txt"]);
    git_in(&dir, &["commit", "-m", "other work"]);
    git_in(&dir, &["checkout", "feature"]);
    std::fs::write(dir.join("d.txt"), b"two\n").expect("write");
    git_in(&dir, &["add", "d.txt"]);
    git_in(&dir, &["commit", "-m", "feature two"]);

    let native = piwright_core::git::exec::Project {
        kind: "native".to_string(),
        dir: dir.to_string_lossy().into_owned(),
        server_id: None,
    };
    assert_eq!(
        piwright_core::git::push::closest_local_branch(&native, &dir, "feature").await.as_deref(),
        Some("other")
    );
    assert_eq!(
        piwright_core::git::push::closest_local_branch(&native, &dir, "HEAD").await.as_deref(),
        Some("other")
    );
    assert_eq!(
        piwright_core::git::push::closest_local_branch(&native, &dir, "other").await.as_deref(),
        Some("feature")
    );
    assert_eq!(piwright_core::git::push::closest_local_branch(&native, &dir, "nope").await, None);
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn push_preview_without_remote_uses_closest_local_branch() {
    let dir = fresh_dir("push-preview-local");
    init_repo(&dir);
    std::fs::write(dir.join("a.txt"), b"base\n").expect("write");
    git_in(&dir, &["add", "."]);
    git_in(&dir, &["commit", "-m", "base"]);
    git_in(&dir, &["checkout", "-b", "feature"]);
    std::fs::write(dir.join("b.txt"), b"one\n").expect("write");
    git_in(&dir, &["add", "b.txt"]);
    git_in(&dir, &["commit", "-m", "feature one"]);
    std::fs::write(dir.join("c.txt"), b"two\n").expect("write");
    git_in(&dir, &["add", "c.txt"]);
    git_in(&dir, &["commit", "-m", "feature two"]);

    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let preview = invoke(&mut socket, 1, "git:push-preview", json!([project(&dir), "feature"])).await;
    assert_eq!(preview["ok"], json!(true));
    assert_eq!(preview["upstream"], Value::Null);
    assert_eq!(preview["commitCount"], json!(2));
    let subjects: Vec<String> = preview["commits"]
        .as_array()
        .expect("commits")
        .iter()
        .map(|entry| entry["subject"].as_str().unwrap_or("").to_string())
        .collect();
    assert_eq!(subjects, vec!["feature two".to_string(), "feature one".to_string()]);

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn ignore_appends_paths_and_dedupes() {
    let dir = fresh_dir("ignore");
    init_repo(&dir);
    std::fs::write(dir.join("tracked.txt"), b"hello").expect("write");
    git_in(&dir, &["add", "tracked.txt"]);
    git_in(&dir, &["commit", "-m", "first"]);
    std::fs::write(dir.join("skip.txt"), b"x").expect("write");
    std::fs::create_dir_all(dir.join("build")).expect("mkdir");
    std::fs::write(dir.join("build").join("out.o"), b"x").expect("write");

    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let ignored = invoke(&mut socket, 1, "git:ignore", json!([project(&dir), ["skip.txt", "build"]])).await;
    assert_eq!(ignored, json!({"ok": true, "error": null}));
    let content = std::fs::read_to_string(dir.join(".gitignore")).expect("gitignore");
    let lines: Vec<&str> = content.lines().collect();
    assert!(lines.contains(&"skip.txt"), "missing file entry: {content:?}");
    assert!(lines.contains(&"build/"), "missing dir entry: {content:?}");

    let again = invoke(&mut socket, 2, "git:ignore", json!([project(&dir), ["skip.txt", "build"]])).await;
    assert_eq!(again, json!({"ok": true, "error": null}));
    let content2 = std::fs::read_to_string(dir.join(".gitignore")).expect("gitignore");
    assert_eq!(content2.matches("skip.txt").count(), 1, "duplicate file entry: {content2:?}");
    assert_eq!(content2.matches("build/").count(), 1, "duplicate dir entry: {content2:?}");

    let status = git_out(&dir, &["status", "--porcelain"]);
    assert!(!status.contains("skip.txt"), "status still lists file: {status}");
    assert!(!status.contains("build"), "status still lists dir: {status}");

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn blame_returns_line_entries() {
    let dir = fresh_dir("blame");
    init_repo(&dir);
    std::fs::write(dir.join("a.txt"), b"first line\nsecond line\n").expect("write");
    git_in(&dir, &["add", "a.txt"]);
    git_in(&dir, &["commit", "-m", "first"]);

    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let blamed = invoke(&mut socket, 1, "git:blame", json!([project(&dir), "a.txt"])).await;
    assert_eq!(blamed["ok"], json!(true));
    let entries = blamed["entries"].as_array().expect("entries");
    assert!(!entries.is_empty());
    assert_eq!(entries[0]["line"], json!(1));
    assert_eq!(entries[0]["hash"].as_str().expect("hash").len(), 40);
    assert_eq!(entries[0]["author"], json!("test"));
    assert_eq!(entries[0]["text"], json!("first line"));
    assert_eq!(entries[1]["line"], json!(2));
    assert_eq!(entries[1]["text"], json!("second line"));

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn log_filters_by_path() {
    let dir = fresh_dir("log-path");
    init_repo(&dir);
    std::fs::write(dir.join("a.txt"), b"one\n").expect("write");
    git_in(&dir, &["add", "a.txt"]);
    git_in(&dir, &["commit", "-m", "touch a"]);
    std::fs::write(dir.join("b.txt"), b"two\n").expect("write");
    git_in(&dir, &["add", "b.txt"]);
    git_in(&dir, &["commit", "-m", "touch b"]);

    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let filtered = invoke(&mut socket, 1, "git:log", json!([project(&dir), 0, {"path": "a.txt"}])).await;
    let subjects: Vec<String> = filtered["entries"]
        .as_array()
        .expect("entries")
        .iter()
        .map(|entry| entry["subject"].as_str().unwrap_or("").to_string())
        .collect();
    assert_eq!(subjects, vec!["touch a".to_string()]);

    let all = invoke(&mut socket, 2, "git:log", json!([project(&dir), 0, {}])).await;
    assert_eq!(all["entries"].as_array().expect("entries").len(), 2);

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn generate_message_over_ssh_uses_ssh_pi() {
    let _guard = GEN_LOCK.lock().await;
    let dir = fresh_dir("gen-ssh");
    init_repo(&dir);
    stage_file(&dir, "a.txt");
    piwright_core::git::exec::set_ssh_exec_override(Some(Arc::new(|_request: SshExecRequest| {
        Box::pin(async move {
            ExecResult { code: 0, stdout: "/usr/local/bin/pi\n".to_string(), stderr: String::new() }
        })
    })));
    let recorded: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let lines = vec![
        json!({"type": "response", "id": 0, "success": true}).to_string(),
        json!({"type": "message_update", "assistantMessageEvent": {"type": "text_delta", "delta": "fix: over ssh"}}).to_string(),
        json!({"type": "agent_settled"}).to_string(),
    ];
    piwright_core::pi::ssh::set_ssh_stdio_override(Some(ssh_stdio_hook(lines, Arc::clone(&recorded))));
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let generated = invoke(&mut socket, 1, "git:generate-message", json!([ssh_project(&dir)])).await;
    assert_eq!(generated, json!({ "ok": true, "error": null, "message": "fix: over ssh" }));
    let commands = recorded.lock().expect("recorded").clone();
    assert_eq!(commands.len(), 1);
    assert!(commands[0].contains("/usr/local/bin/pi"), "command missing pi path: {}", commands[0]);
    assert!(commands[0].contains("--mode"), "command missing --mode: {}", commands[0]);
    assert!(commands[0].contains("rpc"), "command missing rpc: {}", commands[0]);
    drop_server(server).await;
    piwright_core::git::exec::set_ssh_exec_override(None);
    piwright_core::pi::ssh::set_ssh_stdio_override(None);
    std::fs::remove_dir_all(&dir).ok();
}