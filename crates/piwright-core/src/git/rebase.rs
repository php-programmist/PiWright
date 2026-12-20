use std::path::Path;
use std::path::PathBuf;

use crate::git::exec::{run_git, run_program, run_ssh_command, ssh_exec_override, ExecResult, GIT_TIMEOUT, Project};
use crate::pi::shell::shell_quote;

pub async fn has_parent(project: &Project, cwd: &Path, hash: &str) -> bool {
    let result = run_git(
        project,
        &["rev-list", "--parents", "-n", "1", hash],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    result.code == 0 && result.stdout.split_whitespace().nth(1).is_some()
}

pub async fn current_branch(project: &Project, cwd: &Path) -> Option<String> {
    let result = run_git(
        project,
        &["rev-parse", "--abbrev-ref", "HEAD"],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    if result.code != 0 {
        return None;
    }
    let name = result.stdout.trim().to_string();
    if name.is_empty() {
        None
    } else {
        Some(name)
    }
}

pub async fn rebase_onto(project: &Project, cwd: &Path, onto: &str, base: &str, branch: Option<&str>) -> ExecResult {
    let mut args = vec!["rebase".to_string(), "--autostash".to_string()];
    args.push("--onto".to_string());
    args.push(onto.to_string());
    args.push(base.to_string());
    if let Some(branch) = branch {
        args.push(branch.to_string());
    }
    let owned: Vec<&str> = args.iter().map(String::as_str).collect();
    run_git(project, &owned, crate::git::exec::LONG_TIMEOUT, Some(cwd), &[]).await
}

fn temp_file(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!("pwr-rebase-{name}"))
}

fn unique_tag() -> String {
    format!(
        "{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|since| since.as_nanos())
            .unwrap_or(0)
    )
}

pub async fn rebase_reword(project: &Project, cwd: &Path, resolved: &str, message: &str) -> ExecResult {
    let parents = run_git(
        project,
        &["rev-list", "--parents", "-n", "1", resolved],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    let tokens: Vec<&str> = parents.stdout.split_whitespace().collect();
    let parent = match tokens.get(1) {
        Some(parent) => *parent,
        None => {
            return ExecResult {
                code: -1,
                stdout: String::new(),
                stderr: "Cannot reword the root commit".to_string(),
            };
        }
    };
    let tree_arg = format!("{resolved}^{{tree}}");
    let tree = run_git(
        project,
        &["rev-parse", tree_arg.as_str()],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    if tree.code != 0 {
        return tree;
    }
    let new_commit = run_git(
        project,
        &["commit-tree", tree.stdout.trim(), "-p", parent, "-m", message],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    if new_commit.code != 0 {
        return new_commit;
    }
    let branch = current_branch(project, cwd).await;
    let branch = branch.filter(|name| name != "HEAD");
    rebase_onto(project, cwd, new_commit.stdout.trim(), resolved, branch.as_deref()).await
}

pub async fn rebase_squash(project: &Project, cwd: &Path, resolved: &str, message: &str) -> ExecResult {
    let parents = run_git(
        project,
        &["rev-list", "--parents", "-n", "1", resolved],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    let tokens: Vec<&str> = parents.stdout.split_whitespace().collect();
    let parent = match tokens.get(1) {
        Some(parent) => *parent,
        None => {
            return ExecResult {
                code: -1,
                stdout: String::new(),
                stderr: "Root commit has no parent to squash into".to_string(),
            };
        }
    };
    if !has_parent(project, cwd, parent).await {
        return ExecResult {
            code: -1,
            stdout: String::new(),
            stderr: "Cannot squash into the root commit".to_string(),
        };
    }
    let parent_ref = format!("{parent}^");
    let grandparent = run_git(
        project,
        &["rev-parse", parent_ref.as_str()],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    if grandparent.code != 0 {
        return grandparent;
    }
    // The override runs git locally, so its temp files must be local too.
    if project.kind == "ssh" && ssh_exec_override().is_none() {
        return rebase_squash_remote(project, cwd, parent, grandparent.stdout.trim().to_string(), resolved, message).await;
    }
    let tag = unique_tag();
    let index_path = temp_file(&format!("{tag}.index"));
    let patch_path = temp_file(&format!("{tag}.patch"));
    let index_arg = match index_path.to_str() {
        Some(value) => value,
        None => {
            return ExecResult {
                code: -1,
                stdout: String::new(),
                stderr: "git diff failed".to_string(),
            };
        }
    };
    let read = run_git(
        project,
        &["read-tree", parent],
        GIT_TIMEOUT,
        Some(cwd),
        &[("GIT_INDEX_FILE", index_arg)],
    )
    .await;
    if read.code != 0 {
        let _ = std::fs::remove_file(&index_path);
        return read;
    }
    let diff = run_git(project, &["diff", parent, resolved], GIT_TIMEOUT, Some(cwd), &[]).await;
    if diff.code != 0 {
        let _ = std::fs::remove_file(&index_path);
        return diff;
    }
    if std::fs::write(&patch_path, &diff.stdout).is_err() {
        let _ = std::fs::remove_file(&index_path);
        return ExecResult {
            code: -1,
            stdout: String::new(),
            stderr: "git diff failed".to_string(),
        };
    }
    let patch_arg = match patch_path.to_str() {
        Some(value) => value,
        None => {
            let _ = std::fs::remove_file(&index_path);
            return ExecResult {
                code: -1,
                stdout: String::new(),
                stderr: "git diff failed".to_string(),
            };
        }
    };
    let apply = run_git(
        project,
        &["apply", "--cached", patch_arg],
        GIT_TIMEOUT,
        Some(cwd),
        &[("GIT_INDEX_FILE", index_arg)],
    )
    .await;
    if apply.code != 0 {
        let _ = std::fs::remove_file(&index_path);
        let _ = std::fs::remove_file(&patch_path);
        return apply;
    }
    let tree = run_git(
        project,
        &["write-tree"],
        GIT_TIMEOUT,
        Some(cwd),
        &[("GIT_INDEX_FILE", index_arg)],
    )
    .await;
    let _ = std::fs::remove_file(&index_path);
    let _ = std::fs::remove_file(&patch_path);
    if tree.code != 0 {
        return tree;
    }
    let new_parent = run_git(
        project,
        &[
            "commit-tree",
            tree.stdout.trim(),
            "-p",
            grandparent.stdout.trim(),
            "-m",
            message,
        ],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    if new_parent.code != 0 {
        return new_parent;
    }
    let branch = current_branch(project, cwd).await;
    let branch = branch.filter(|name| name != "HEAD");
    rebase_onto(project, cwd, new_parent.stdout.trim(), resolved, branch.as_deref()).await
}

async fn rebase_squash_remote(
    project: &Project,
    cwd: &Path,
    parent: &str,
    grandparent: String,
    resolved: &str,
    message: &str,
) -> ExecResult {
    let index = match run_program(project, "mktemp", &[], GIT_TIMEOUT, None, &[]).await {
        result if result.code == 0 => result.stdout.trim().to_string(),
        result => return result,
    };
    let patch = match run_program(project, "mktemp", &[], GIT_TIMEOUT, None, &[]).await {
        result if result.code == 0 => result.stdout.trim().to_string(),
        result => return result,
    };
    let index_env = [("GIT_INDEX_FILE", index.as_str())];
    let read = run_git(project, &["read-tree", parent], GIT_TIMEOUT, Some(cwd), &index_env).await;
    if read.code != 0 {
        remove_remote_temp(project, &index, &patch).await;
        return read;
    }
    let diff = run_git(project, &["diff", parent, resolved], GIT_TIMEOUT, Some(cwd), &[]).await;
    if diff.code != 0 {
        remove_remote_temp(project, &index, &patch).await;
        return diff;
    }
    let write = run_ssh_command(project, &format!("cat > {}", shell_quote(&patch)), diff.stdout.as_bytes(), GIT_TIMEOUT).await;
    if write.code != 0 {
        remove_remote_temp(project, &index, &patch).await;
        return write;
    }
    let apply = run_git(project, &["apply", "--cached", patch.as_str()], GIT_TIMEOUT, Some(cwd), &index_env).await;
    if apply.code != 0 {
        remove_remote_temp(project, &index, &patch).await;
        return apply;
    }
    let tree = run_git(project, &["write-tree"], GIT_TIMEOUT, Some(cwd), &index_env).await;
    remove_remote_temp(project, &index, &patch).await;
    if tree.code != 0 {
        return tree;
    }
    let new_parent = run_git(
        project,
        &["commit-tree", tree.stdout.trim(), "-p", grandparent.as_str(), "-m", message],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    if new_parent.code != 0 {
        return new_parent;
    }
    let branch = current_branch(project, cwd).await;
    let branch = branch.filter(|name| name != "HEAD");
    rebase_onto(project, cwd, new_parent.stdout.trim(), resolved, branch.as_deref()).await
}

async fn remove_remote_temp(project: &Project, index: &str, patch: &str) {
    let command = format!("rm -f {} {}", shell_quote(index), shell_quote(patch));
    let _ = run_ssh_command(project, &command, &[], GIT_TIMEOUT).await;
}