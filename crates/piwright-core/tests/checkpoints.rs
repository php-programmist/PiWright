use piwright_core::git::checkpoints::{capture, restore};
use piwright_core::git::exec::Project;
use std::path::Path;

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
