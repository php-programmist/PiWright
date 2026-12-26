use piwright_core::git::checkpoints::{capture, restore};
use piwright_core::git::exec::{ExecResult, Project, SshExecHook, SshExecRequest};
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use tokio::io::AsyncWriteExt;

static HOOK_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn fresh_dir(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("pwr-ckpt-{tag}-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).expect("dir");
    dir
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .expect("git spawn");
    assert!(out.status.success(), "git {args:?} failed: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

fn init_repo(dir: &Path) {
    git(dir, &["init", "-b", "main"]);
    git(dir, &["config", "user.email", "test@example.com"]);
    git(dir, &["config", "user.name", "test"]);
    git(dir, &["config", "core.autocrlf", "false"]);
    std::fs::write(dir.join("a.txt"), "base\n").expect("write");
    std::fs::write(dir.join("b.txt"), "base\n").expect("write");
    git(dir, &["add", "."]);
    git(dir, &["commit", "-m", "init"]);
}

fn project(dir: &Path) -> Project {
    Project { kind: "native".to_string(), dir: dir.to_string_lossy().into_owned(), server_id: None }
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

fn ssh_hook() -> SshExecHook {
    Arc::new(|request: SshExecRequest| {
        Box::pin(async move {
            match request.argv.first().map(String::as_str) {
                Some("git") => run_local_git(&request).await,
                Some("rm") => {
                    if let Some(path) = request.argv.get(2) {
                        let _ = std::fs::remove_file(path);
                    }
                    ExecResult { code: 0, stdout: String::new(), stderr: String::new() }
                }
                _ => ExecResult { code: 0, stdout: String::new(), stderr: String::new() },
            }
        })
    })
}

#[tokio::test]
async fn ssh_capture_and_restore_roundtrip() {
    let _guard = HOOK_LOCK.lock().await;
    let dir = fresh_dir("ssh-roundtrip");
    init_repo(&dir);
    std::fs::write(dir.join("a.txt"), "checkpoint state\n").expect("write");
    std::fs::write(dir.join("new.txt"), "untracked at checkpoint\n").expect("write");
    let ssh = Project {
        kind: "ssh".to_string(),
        dir: dir.to_string_lossy().into_owned(),
        server_id: Some("s1".to_string()),
    };
    piwright_core::git::exec::set_ssh_exec_override(Some(ssh_hook()));

    let captured = capture(&ssh).await;
    assert!(captured.ok, "capture failed: {:?}", captured.error);
    let sha = captured.sha.expect("sha");
    assert_eq!(sha.len(), 40);
    assert!(sha.bytes().all(|byte| byte.is_ascii_hexdigit()));
    let leftovers: Vec<String> = std::fs::read_dir(dir.join(".git"))
        .expect("read .git")
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with("piwright-ckpt-") && name.ends_with(".index"))
        .collect();
    assert!(leftovers.is_empty(), "temp index left behind: {leftovers:?}");

    std::fs::write(dir.join("a.txt"), "changed after\n").expect("write");
    std::fs::remove_file(dir.join("new.txt")).expect("remove");
    std::fs::write(dir.join("other.txt"), "created after\n").expect("write");

    restore(&ssh, &sha).await.expect("restore");

    assert_eq!(std::fs::read_to_string(dir.join("a.txt")).expect("a.txt"), "checkpoint state\n");
    assert_eq!(std::fs::read_to_string(dir.join("new.txt")).expect("new.txt"), "untracked at checkpoint\n");
    assert!(!dir.join("other.txt").exists());
    assert!(git(&dir, &["stash", "list"]).contains("PiWright rewind backup"));
    let status = git(&dir, &["status", "--porcelain"]);
    assert!(status.contains(" M a.txt"), "status missing ' M a.txt': {status}");
    assert!(status.contains("?? new.txt"), "status missing '?? new.txt': {status}");

    piwright_core::git::exec::set_ssh_exec_override(None);
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn capture_and_restore_roundtrip_moves_current_changes_to_stash() {
    let dir = fresh_dir("roundtrip");
    init_repo(&dir);
    std::fs::write(dir.join("a.txt"), "checkpoint state\n").expect("write");
    std::fs::write(dir.join("new.txt"), "untracked at checkpoint\n").expect("write");

    let captured = capture(&project(&dir)).await;
    assert!(captured.ok, "capture failed: {:?}", captured.error);
    let sha = captured.sha.expect("sha");
    assert_eq!(sha.len(), 40);
    assert!(sha.bytes().all(|byte| byte.is_ascii_hexdigit()));

    std::fs::write(dir.join("a.txt"), "changed after\n").expect("write");
    std::fs::remove_file(dir.join("new.txt")).expect("remove");
    std::fs::write(dir.join("other.txt"), "created after\n").expect("write");

    restore(&project(&dir), &sha).await.expect("restore");

    assert_eq!(std::fs::read_to_string(dir.join("a.txt")).expect("a.txt"), "checkpoint state\n");
    assert_eq!(std::fs::read_to_string(dir.join("new.txt")).expect("new.txt"), "untracked at checkpoint\n");
    assert!(!dir.join("other.txt").exists());
    assert!(git(&dir, &["stash", "list"]).contains("PiWright rewind backup"));
    let status = git(&dir, &["status", "--porcelain"]);
    assert!(status.contains(" M a.txt"), "status missing ' M a.txt': {status}");
    assert!(status.contains("?? new.txt"), "status missing '?? new.txt': {status}");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn restore_with_clean_worktree_treats_empty_stash_as_ok() {
    let dir = fresh_dir("clean");
    init_repo(&dir);
    std::fs::write(dir.join("a.txt"), "checkpoint state\n").expect("write");

    let captured = capture(&project(&dir)).await;
    assert!(captured.ok, "capture failed: {:?}", captured.error);
    git(&dir, &["checkout", "--", "a.txt"]);

    restore(&project(&dir), &captured.sha.expect("sha")).await.expect("restore");
    assert_eq!(std::fs::read_to_string(dir.join("a.txt")).expect("a.txt"), "checkpoint state\n");
    assert!(!git(&dir, &["stash", "list"]).contains("PiWright rewind backup"));
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn capture_outside_repository_fails() {
    let dir = fresh_dir("nogit");
    let captured = capture(&project(&dir)).await;
    assert!(!captured.ok);
    assert_eq!(captured.error.as_deref(), Some("Not a git repository"));
    assert!(captured.sha.is_none());
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn restore_rejects_invalid_sha() {
    let dir = fresh_dir("bad-sha");
    init_repo(&dir);
    let error = restore(&project(&dir), "zzzz").await.expect_err("invalid sha must fail");
    assert_eq!(error, "Invalid checkpoint sha");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn capture_keeps_user_index_untouched() {
    let dir = fresh_dir("index");
    init_repo(&dir);
    std::fs::write(dir.join("a.txt"), "staged work\n").expect("write");
    git(&dir, &["add", "a.txt"]);

    let captured = capture(&project(&dir)).await;
    assert!(captured.ok, "capture failed: {:?}", captured.error);
    let status = git(&dir, &["status", "--porcelain"]);
    assert!(status.contains("M  a.txt"), "staged a.txt lost: {status}");
    std::fs::remove_dir_all(&dir).ok();
}
