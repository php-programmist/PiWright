use std::path::PathBuf;

use serde_json::{json, Value};

use crate::git::exec::{arg_str, body, error_of, fail, nested_repos, project_of, repo_arg, repo_cwd, repo_name, run_git, GIT_TIMEOUT, INVALID_BRANCH, INVALID_HASH, INVALID_REQUEST, LONG_TIMEOUT, SSH_ERROR};
use crate::git::ops::conflict_state;
use crate::git::push::hash_regex;
use crate::git::rebase::{has_parent, rebase_onto, rebase_reword, rebase_squash};
use crate::rpc::frames::ServerFrame;

pub async fn git_drop_commit(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({}));
    }
    let hash = arg_str(args, 1);
    if !hash_regex(&hash) {
        return fail(id, INVALID_HASH, json!({}));
    }
    let repo = repo_arg(args, 2);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let verify_arg = format!("{hash}^{{commit}}");
    let resolved = run_git(&project, &["rev-parse", "--verify", verify_arg.as_str()], GIT_TIMEOUT, Some(&cwd), &[]).await;
    if resolved.code != 0 {
        return fail(id, &error_of(&resolved, "rev-parse"), json!({}));
    }
    let resolved = resolved.stdout.trim().to_string();
    if !has_parent(&project, &cwd, &resolved).await {
        return fail(id, "Cannot drop the root commit", json!({}));
    }
    let onto_arg = format!("{resolved}^");
    let result = rebase_onto(&project, &cwd, &onto_arg, &resolved, None).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "rebase"), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_edit_message(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({}));
    }
    let hash = arg_str(args, 1);
    if !hash_regex(&hash) {
        return fail(id, INVALID_HASH, json!({}));
    }
    let message = arg_str(args, 2);
    if message.trim().is_empty() {
        return fail(id, INVALID_REQUEST, json!({}));
    }
    let repo = repo_arg(args, 3);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let verify_arg = format!("{hash}^{{commit}}");
    let resolved = run_git(&project, &["rev-parse", "--verify", verify_arg.as_str()], GIT_TIMEOUT, Some(&cwd), &[]).await;
    if resolved.code != 0 {
        return fail(id, &error_of(&resolved, "rev-parse"), json!({}));
    }
    let resolved = resolved.stdout.trim().to_string();
    let head = run_git(&project, &["rev-parse", "HEAD"], GIT_TIMEOUT, Some(&cwd), &[]).await;
    if head.code == 0 && head.stdout.trim() == resolved {
        let result = run_git(&project, &["commit", "--amend", "--only", "-m", message.as_str()], GIT_TIMEOUT, Some(&cwd), &[]).await;
        if result.code != 0 {
            return fail(id, &error_of(&result, "commit"), json!({}));
        }
        return body(id, json!({"ok": true, "error": null}));
    }
    if !has_parent(&project, &cwd, &resolved).await {
        return fail(id, "Cannot reword the root commit", json!({}));
    }
    let result = rebase_reword(&project, &cwd, &resolved, &message).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "rebase"), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_squash_into(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({}));
    }
    let hash = arg_str(args, 1);
    if !hash_regex(&hash) {
        return fail(id, INVALID_HASH, json!({}));
    }
    let message = arg_str(args, 2);
    if message.trim().is_empty() {
        return fail(id, INVALID_REQUEST, json!({}));
    }
    let repo = repo_arg(args, 3);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let verify_arg = format!("{hash}^{{commit}}");
    let resolved = run_git(&project, &["rev-parse", "--verify", verify_arg.as_str()], GIT_TIMEOUT, Some(&cwd), &[]).await;
    if resolved.code != 0 {
        return fail(id, &error_of(&resolved, "rev-parse"), json!({}));
    }
    let resolved = resolved.stdout.trim().to_string();
    if !has_parent(&project, &cwd, &resolved).await {
        return fail(id, "Root commit has no parent to squash into", json!({}));
    }
    let result = rebase_squash(&project, &cwd, &resolved, &message).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "rebase"), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_conflict_state(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"state": "none", "repoRoot": null})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({"state": "none", "repoRoot": null}));
    }
    let (state, repo_root) = conflict_state(&project).await;
    body(id, json!({"ok": true, "error": null, "state": state, "repoRoot": repo_root}))
}

pub async fn git_conflict_resolve(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({}));
    }
    let path = arg_str(args, 1);
    if path.is_empty() {
        return fail(id, INVALID_REQUEST, json!({}));
    }
    let side = arg_str(args, 2);
    if side != "ours" && side != "theirs" {
        return fail(id, INVALID_REQUEST, json!({}));
    }
    let nested = nested_repos(&project);
    let repo = nested.iter().find(|name| path.starts_with(format!("{name}/").as_str())).cloned();
    let cwd = repo_cwd(&project, repo.as_deref());
    let rel = match &repo {
        Some(name) => path[name.len() + 1..].to_string(),
        None => path.clone(),
    };
    let side_arg = format!("--{side}");
    let result = run_git(&project, &["checkout", side_arg.as_str(), "--", rel.as_str()], GIT_TIMEOUT, Some(&cwd), &[]).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "checkout"), json!({}));
    }
    match crate::git::repo::group_stage(&project, &[path]).await {
        Ok(()) => body(id, json!({"ok": true, "error": null})),
        Err(error) => fail(id, &error, json!({})),
    }
}

pub async fn git_conflict_continue(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({}));
    }
    let (state, repo_root) = conflict_state(&project).await;
    if state == "none" {
        return fail(id, "No rebase or merge in progress", json!({}));
    }
    let command = if state == "rebase" {
        vec!["rebase", "--continue"]
    } else {
        vec!["merge", "--continue"]
    };
    let cwd = repo_root
        .as_deref()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(&project.dir));
    let env: [(&str, &str); 2] = [("GIT_EDITOR", "true"), ("GIT_SEQUENCE_EDITOR", "true")];
    let owned: Vec<&str> = command.iter().copied().collect();
    let result = run_git(&project, &owned, LONG_TIMEOUT, Some(&cwd), &env).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, command[0]), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_conflict_abort(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({}));
    }
    let (state, repo_root) = conflict_state(&project).await;
    if state == "none" {
        return fail(id, "No rebase or merge in progress", json!({}));
    }
    let command = if state == "rebase" {
        vec!["rebase", "--abort"]
    } else {
        vec!["merge", "--abort"]
    };
    let cwd = repo_root
        .as_deref()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(&project.dir));
    let owned: Vec<&str> = command.iter().copied().collect();
    let result = run_git(&project, &owned, LONG_TIMEOUT, Some(&cwd), &[]).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, command[0]), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_rebase(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({}));
    }
    let onto = arg_str(args, 1);
    if onto.trim().is_empty() || onto.trim().chars().any(|ch| ch.is_whitespace()) {
        return fail(id, INVALID_BRANCH, json!({}));
    }
    let repo = repo_arg(args, 2);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let result = run_git(&project, &["rebase", onto.trim()], LONG_TIMEOUT, Some(&cwd), &[]).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "rebase"), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_checkout_rebase(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({}));
    }
    let branch = arg_str(args, 1).trim().to_string();
    if branch.is_empty() || branch.chars().any(|ch| ch.is_whitespace()) {
        return fail(id, INVALID_BRANCH, json!({}));
    }
    let onto = arg_str(args, 2);
    if onto.trim().is_empty() || onto.trim().chars().any(|ch| ch.is_whitespace()) {
        return fail(id, INVALID_BRANCH, json!({}));
    }
    let repo = repo_arg(args, 3);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let checkout = run_git(&project, &["checkout", branch.as_str()], GIT_TIMEOUT, Some(&cwd), &[]).await;
    if checkout.code != 0 {
        return fail(id, &error_of(&checkout, "checkout"), json!({}));
    }
    let result = run_git(&project, &["rebase", onto.trim()], LONG_TIMEOUT, Some(&cwd), &[]).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "rebase"), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_generate_message(id: u64) -> ServerFrame {
    body(id, json!({"ok": false, "error": crate::git::exec::GENERATE_NOT_PORTED, "message": ""}))
}