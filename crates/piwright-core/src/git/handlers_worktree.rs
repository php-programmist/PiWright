use std::path::Path;

use serde_json::{json, Value};

use crate::git::exec::{arg_str, body, error_of, fail, project_of, run_git, GIT_TIMEOUT, INVALID_REQUEST, INVALID_WORKTREE, SSH_ERROR};
use crate::git::ops::{has_worktree_named, is_uncommitted_changes_error, split_worktree_host_dir, validate_worktree_name, worktree_host_dir, worktree_path_for};
use crate::rpc::frames::ServerFrame;

pub async fn worktree_create(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"dir": null, "name": "", "branch": null})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({"dir": null, "name": "", "branch": null}));
    }
    let name = arg_str(args, 1).trim().to_string();
    if !validate_worktree_name(&name) {
        return fail(id, INVALID_WORKTREE, json!({"dir": null, "name": name, "branch": null}));
    }
    let cwd = Path::new(&project.dir);
    let top = run_git(&project, &["rev-parse", "--show-toplevel"], GIT_TIMEOUT, Some(cwd), &[]).await;
    if top.code != 0 {
        return fail(id, &error_of(&top, "rev-parse"), json!({"dir": null, "name": name, "branch": null}));
    }
    let root = top.stdout.trim().to_string();
    let listed = run_git(&project, &["worktree", "list", "--porcelain"], GIT_TIMEOUT, Some(cwd), &[]).await;
    if listed.code != 0 {
        return fail(id, &error_of(&listed, "worktree"), json!({"dir": null, "name": name, "branch": null}));
    }
    if has_worktree_named(&listed.stdout, &name) {
        let dir = worktree_path_for(&root, &name);
        let host = worktree_host_dir(&project, &dir).await;
        return body(id, json!({"ok": true, "error": null, "dir": host, "name": name, "branch": format!("worktree-{name}")}));
    }
    let path = worktree_path_for(&root, &name);
    let branch_name = format!("worktree-{name}");
    let mut command = vec!["worktree".to_string(), "add".to_string()];
    let branch = run_git(&project, &["branch", "--list", branch_name.as_str()], GIT_TIMEOUT, Some(cwd), &[]).await;
    if branch.code == 0 && !branch.stdout.trim().is_empty() {
        command.push(path.clone());
        command.push(branch_name);
    } else {
        command.extend(["-b".to_string(), branch_name, path.clone(), "HEAD".to_string()]);
    }
    let owned: Vec<&str> = command.iter().map(String::as_str).collect();
    let result = run_git(&project, &owned, GIT_TIMEOUT, Some(cwd), &[]).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "worktree"), json!({"dir": null, "name": name, "branch": null}));
    }
    let host = worktree_host_dir(&project, &path).await;
    body(id, json!({"ok": true, "error": null, "dir": host, "name": name, "branch": format!("worktree-{name}")}))
}

pub async fn worktree_remove(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"uncommitted": false})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({"uncommitted": false}));
    }
    let name = arg_str(args, 1).trim().to_string();
    if !validate_worktree_name(&name) {
        return fail(id, INVALID_WORKTREE, json!({"uncommitted": false}));
    }
    let cwd = split_worktree_host_dir(&project.dir)
        .map(|(root, _)| root)
        .unwrap_or_else(|| project.dir.clone());
    let top = run_git(&project, &["rev-parse", "--show-toplevel"], GIT_TIMEOUT, Some(Path::new(&cwd)), &[]).await;
    if top.code != 0 {
        return fail(id, &error_of(&top, "rev-parse"), json!({"uncommitted": false}));
    }
    let root = top.stdout.trim().to_string();
    let path = worktree_path_for(&root, &name);
    let force = args.get(2).and_then(Value::as_bool).unwrap_or(false);
    let mut command = vec!["worktree".to_string(), "remove".to_string()];
    if force {
        command.push("--force".to_string());
    }
    command.push(path);
    let owned: Vec<&str> = command.iter().map(String::as_str).collect();
    let result = run_git(&project, &owned, GIT_TIMEOUT, Some(Path::new(&cwd)), &[]).await;
    if result.code != 0 {
        let message = error_of(&result, "worktree");
        let uncommitted = is_uncommitted_changes_error(&message);
        return fail(id, &message, json!({"uncommitted": uncommitted}));
    }
    body(id, json!({"ok": true, "error": null, "uncommitted": false}))
}