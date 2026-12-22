use std::path::Path;
use std::time::Duration;

use crate::git::exec::{error_of, run_git, wsl_distro, Project, NOT_A_REPO, SSH_ERROR};
use crate::kanban::model::now_iso;
use crate::win_spawn::hide_console;

pub const CHECKPOINT_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone)]
pub struct CheckpointCapture {
    pub ok: bool,
    pub error: Option<String>,
    pub sha: Option<String>,
}

fn fail_capture(error: String) -> CheckpointCapture {
    CheckpointCapture { ok: false, error: Some(error), sha: None }
}

fn is_sha(text: &str) -> bool {
    text.len() == 40 && text.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn random_suffix() -> String {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).expect("system RNG unavailable");
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

async fn repo_root(project: &Project) -> Option<String> {
    let top = run_git(
        project,
        &["rev-parse", "--show-toplevel"],
        CHECKPOINT_TIMEOUT,
        Some(Path::new(&project.dir)),
        &[],
    )
    .await;
    if top.code != 0 {
        return None;
    }
    let root = top.stdout.trim();
    (!root.is_empty()).then(|| root.to_string())
}

async fn capture_tree(project: &Project, root: &str, index: &str) -> CheckpointCapture {
    let cwd = Path::new(root);
    let env = [("GIT_INDEX_FILE", index)];
    let add = run_git(project, &["add", "-A"], CHECKPOINT_TIMEOUT, Some(cwd), &env).await;
    if add.code != 0 {
        return fail_capture(error_of(&add, "add -A"));
    }
    let tree = run_git(project, &["write-tree"], CHECKPOINT_TIMEOUT, Some(cwd), &env).await;
    if tree.code != 0 {
        return fail_capture(error_of(&tree, "write-tree"));
    }
    let sha = tree.stdout.trim();
    if !is_sha(sha) {
        return fail_capture("write-tree returned no tree sha".to_string());
    }
    CheckpointCapture { ok: true, error: None, sha: Some(sha.to_string()) }
}

async fn cleanup_index(project: &Project, index: &str) {
    if project.kind == "wsl" {
        let Some(distro) = wsl_distro() else { return };
        let _ = hide_console(&mut tokio::process::Command::new("wsl.exe"))
            .args(["-d", &distro, "--", "rm", "-f", index])
            .stdin(std::process::Stdio::null())
            .output()
            .await;
    } else {
        let _ = std::fs::remove_file(index);
    }
}

pub async fn capture(project: &Project) -> CheckpointCapture {
    if project.kind == "ssh" {
        return fail_capture(SSH_ERROR.to_string());
    }
    let Some(root) = repo_root(project).await else {
        return fail_capture(NOT_A_REPO.to_string());
    };
    let index = format!("{root}/.git/piwright-ckpt-{}.index", random_suffix());
    let result = capture_tree(project, &root, &index).await;
    cleanup_index(project, &index).await;
    result
}

pub async fn restore(project: &Project, sha: &str) -> Result<(), String> {
    if project.kind == "ssh" {
        return Err(SSH_ERROR.to_string());
    }
    if !is_sha(sha) {
        return Err("Invalid checkpoint sha".to_string());
    }
    let Some(root) = repo_root(project).await else {
        return Err(NOT_A_REPO.to_string());
    };
    let cwd = Path::new(&root);
    let message = format!("PiWright rewind backup {}", now_iso());
    let stash = run_git(
        project,
        &["stash", "push", "-u", "-m", message.as_str()],
        CHECKPOINT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    let refused =
        format!("{}\n{}", stash.stdout, stash.stderr).to_lowercase().contains("no local changes to save");
    if stash.code != 0 && !refused {
        return Err(error_of(&stash, "stash push"));
    }
    let restored =
        run_git(project, &["read-tree", "-u", "--reset", sha], CHECKPOINT_TIMEOUT, Some(cwd), &[]).await;
    if restored.code != 0 {
        return Err(error_of(&restored, "read-tree"));
    }
    let head = run_git(project, &["rev-parse", "--verify", "-q", "HEAD"], CHECKPOINT_TIMEOUT, Some(cwd), &[]).await;
    if head.code == 0 {
        let reset = run_git(project, &["reset"], CHECKPOINT_TIMEOUT, Some(cwd), &[]).await;
        if reset.code != 0 {
            return Err(error_of(&reset, "reset"));
        }
    }
    Ok(())
}
