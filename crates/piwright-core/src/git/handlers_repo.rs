use serde_json::{json, Value};

use crate::git::exec::{arg_bool, arg_str, body, error_of, fail, is_root_repo, nested_repos, project_of, repo_arg, repo_cwd, repo_name, run_git, GIT_TIMEOUT, INVALID_BRANCH, INVALID_HASH, INVALID_REQUEST, INVALID_TAG, SSH_ERROR};
use crate::git::ops::smart_checkout;
use crate::git::parse::parse_name_status;
use crate::git::push::hash_regex;
use crate::rpc::frames::ServerFrame;

pub async fn git_repos(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"repos": []})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({"repos": []}));
    }
    let base = project
        .dir
        .split(['/', '\\'])
        .filter(|part| !part.is_empty())
        .last()
        .unwrap_or(project.dir.as_str())
        .to_string();
    let mut repos = Vec::new();
    if is_root_repo(&project) {
        repos.push(json!({"rel": "", "name": base}));
    }
    for name in nested_repos(&project) {
        repos.push(json!({"rel": name.clone(), "name": name}));
    }
    body(id, json!({"ok": true, "error": null, "repos": repos}))
}

pub async fn git_commit_files(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"files": []})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({"files": []}));
    }
    let hash = arg_str(args, 1);
    if !hash_regex(&hash) {
        return fail(id, INVALID_HASH, json!({"files": []}));
    }
    let repo = repo_arg(args, 2);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({"files": []}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let result = run_git(
        &project,
        &[
            "diff-tree",
            "--no-commit-id",
            "--name-status",
            "-r",
            "--root",
            "-m",
            "--first-parent",
            hash.as_str(),
        ],
        GIT_TIMEOUT,
        Some(&cwd),
        &[],
    )
    .await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "diff-tree"), json!({"files": []}));
    }
    let files: Vec<Value> = parse_name_status(&result.stdout)
        .into_iter()
        .map(|entry| json!({"status": entry.status, "path": entry.path, "origPath": entry.orig_path}))
        .collect();
    body(id, json!({"ok": true, "error": null, "files": files}))
}

fn show_missing_error(result: &crate::git::exec::ExecResult) -> bool {
    let text = format!("{}{}", result.stderr, result.stdout).to_lowercase();
    text.contains("exists on disk, but not in")
        || text.contains("does not exist")
        || text.contains("can't be found")
        || text.contains("unknown revision")
}

pub async fn git_commit_file_diff(id: u64, args: &[Value]) -> ServerFrame {
    let empty = || json!({"original": "", "modified": ""});
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, empty()),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, empty());
    }
    let hash = arg_str(args, 1);
    if !hash_regex(&hash) {
        return fail(id, INVALID_HASH, empty());
    }
    let path = arg_str(args, 2);
    if path.is_empty() {
        return fail(id, INVALID_REQUEST, empty());
    }
    let repo = repo_arg(args, 3);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, empty());
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let parents = run_git(
        &project,
        &["rev-list", "--parents", "-n", "1", hash.as_str()],
        GIT_TIMEOUT,
        Some(&cwd),
        &[],
    )
    .await;
    if parents.code != 0 {
        return fail(id, &error_of(&parents, "rev-list"), empty());
    }
    let tokens: Vec<&str> = parents.stdout.split_whitespace().collect();
    let parent = tokens.get(1).copied();
    let mut original = String::new();
    if let Some(parent) = parent {
        let parent_arg = format!("{parent}:{path}");
        let show = run_git(
            &project,
            &["show", parent_arg.as_str()],
            GIT_TIMEOUT,
            Some(&cwd),
            &[],
        )
        .await;
        if show.code != 0 {
            if !show_missing_error(&show) {
                return fail(id, &error_of(&show, "show"), empty());
            }
        } else {
            original = show.stdout;
        }
    }
    let modified_arg = format!("{hash}:{path}");
    let modified_result = run_git(
        &project,
        &["show", modified_arg.as_str()],
        GIT_TIMEOUT,
        Some(&cwd),
        &[],
    )
    .await;
    if modified_result.code != 0 && !show_missing_error(&modified_result) {
        return fail(id, &error_of(&modified_result, "show"), empty());
    }
    let modified = modified_result.stdout;
    body(id, json!({
        "ok": true,
        "error": null,
        "original": crate::git::repo::clean_binary(&original),
        "modified": crate::git::repo::clean_binary(&modified)
    }))
}

pub async fn git_branches(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"branches": []})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({"branches": []}));
    }
    let all = arg_bool(args, 1);
    let repo = repo_arg(args, 2);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({"branches": []}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let command = if all {
        vec!["branch", "--all", "--format=%(refname:short)"]
    } else {
        vec!["branch", "--list", "--format=%(refname:short)"]
    };
    let owned: Vec<&str> = command.iter().copied().collect();
    let result = run_git(&project, &owned, GIT_TIMEOUT, Some(&cwd), &[]).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "branch"), json!({"branches": []}));
    }
    let branches: Vec<String> = result
        .stdout
        .split('\n')
        .map(str::trim)
        .filter(|name| !name.is_empty() && *name != "HEAD")
        .map(str::to_string)
        .collect();
    body(id, json!({"ok": true, "error": null, "branches": branches}))
}

pub async fn git_checkout(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({}));
    }
    let name = arg_str(args, 1).trim().to_string();
    if name.is_empty() || name.chars().any(|ch| ch.is_whitespace()) {
        return fail(id, INVALID_BRANCH, json!({}));
    }
    let create = arg_bool(args, 2);
    let start = arg_str(args, 3).trim().to_string();
    if !start.is_empty() && start.chars().any(|ch| ch.is_whitespace()) {
        return fail(id, INVALID_BRANCH, json!({}));
    }
    let repo = repo_arg(args, 4);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({}));
    }
    let mode = arg_str(args, 5);
    let cwd = repo_cwd(&project, repo_name(&repo));
    if mode == "force" && !create {
        let result = run_git(&project, &["checkout", "-f", name.as_str()], GIT_TIMEOUT, Some(&cwd), &[]).await;
        if result.code != 0 {
            return fail(id, &error_of(&result, "checkout"), json!({}));
        }
        return body(id, json!({"ok": true, "error": null}));
    }
    if mode == "smart" && !create {
        return match smart_checkout(&project, &name, &cwd).await {
            Ok(()) => body(id, json!({"ok": true, "error": null})),
            Err(error) => fail(id, &error, json!({})),
        };
    }
    if create {
        let mut command = vec!["checkout".to_string(), "-b".to_string(), name.clone()];
        if !start.is_empty() {
            command.push(start);
        }
        let owned: Vec<&str> = command.iter().map(String::as_str).collect();
        let result = run_git(&project, &owned, GIT_TIMEOUT, Some(&cwd), &[]).await;
        if result.code != 0 {
            return fail(id, &error_of(&result, "checkout"), json!({}));
        }
        return body(id, json!({"ok": true, "error": null}));
    }
    let result = run_git(&project, &["checkout", name.as_str()], GIT_TIMEOUT, Some(&cwd), &[]).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "checkout"), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_branch_rename(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({}));
    }
    let from = arg_str(args, 1).trim().to_string();
    let to = arg_str(args, 2).trim().to_string();
    if from.is_empty() || from.chars().any(|ch| ch.is_whitespace()) {
        return fail(id, INVALID_BRANCH, json!({}));
    }
    if to.is_empty() || to.chars().any(|ch| ch.is_whitespace()) {
        return fail(id, INVALID_BRANCH, json!({}));
    }
    let repo = repo_arg(args, 3);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let result = run_git(&project, &["branch", "-m", from.as_str(), to.as_str()], GIT_TIMEOUT, Some(&cwd), &[]).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "branch"), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_branch_delete(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({}));
    }
    let name = arg_str(args, 1).trim().to_string();
    if name.is_empty() || name.chars().any(|ch| ch.is_whitespace()) {
        return fail(id, INVALID_BRANCH, json!({}));
    }
    let repo = repo_arg(args, 2);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let result = run_git(&project, &["branch", "-d", name.as_str()], GIT_TIMEOUT, Some(&cwd), &[]).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "branch"), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_cherry_pick(id: u64, args: &[Value]) -> ServerFrame {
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
    let result = run_git(&project, &["cherry-pick", hash.as_str()], GIT_TIMEOUT, Some(&cwd), &[]).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "cherry-pick"), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_revert(id: u64, args: &[Value]) -> ServerFrame {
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
    let result = run_git(&project, &["revert", "--no-edit", hash.as_str()], GIT_TIMEOUT, Some(&cwd), &[]).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "revert"), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_reset(id: u64, args: &[Value]) -> ServerFrame {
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
    let mode = arg_str(args, 2);
    if mode != "soft" && mode != "mixed" && mode != "hard" {
        return fail(id, INVALID_REQUEST, json!({}));
    }
    let repo = repo_arg(args, 3);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let mode_arg = format!("--{mode}");
    let result = run_git(&project, &["reset", mode_arg.as_str(), hash.as_str()], GIT_TIMEOUT, Some(&cwd), &[]).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "reset"), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

fn tag_name_ok(name: &str) -> bool {
    !name.is_empty() && !name.chars().any(|ch| ch.is_whitespace()) && !name.starts_with('-')
}

pub async fn git_tag_create(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({}));
    }
    let name = arg_str(args, 1).trim().to_string();
    if !tag_name_ok(&name) {
        return fail(id, INVALID_TAG, json!({}));
    }
    let hash = arg_str(args, 2);
    if !hash_regex(&hash) {
        return fail(id, INVALID_HASH, json!({}));
    }
    let repo = repo_arg(args, 3);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let result = run_git(&project, &["tag", name.as_str(), hash.as_str()], GIT_TIMEOUT, Some(&cwd), &[]).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "tag"), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_tag_rename(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({}));
    }
    let from = arg_str(args, 1).trim().to_string();
    let to = arg_str(args, 2).trim().to_string();
    if !tag_name_ok(&from) || !tag_name_ok(&to) {
        return fail(id, INVALID_TAG, json!({}));
    }
    let repo = repo_arg(args, 3);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({}));
    }
    if from == to {
        return body(id, json!({"ok": true, "error": null}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let format_arg = format!("refs/tags/{to}");
    let format_result = run_git(&project, &["check-ref-format", format_arg.as_str()], GIT_TIMEOUT, Some(&cwd), &[]).await;
    if format_result.code != 0 {
        return fail(id, INVALID_TAG, json!({}));
    }
    let old_ref = format!("refs/tags/{from}");
    let zero = "0000000000000000000000000000000000000000";
    let update = run_git(&project, &["update-ref", format_arg.as_str(), old_ref.as_str(), zero], GIT_TIMEOUT, Some(&cwd), &[]).await;
    if update.code != 0 {
        return fail(id, &error_of(&update, "update-ref"), json!({}));
    }
    let delete = run_git(&project, &["tag", "-d", from.as_str()], GIT_TIMEOUT, Some(&cwd), &[]).await;
    if delete.code != 0 {
        let delete_new = format!("refs/tags/{to}");
        run_git(&project, &["update-ref", "-d", delete_new.as_str()], GIT_TIMEOUT, Some(&cwd), &[]).await;
        return fail(id, &error_of(&delete, "tag"), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_tag_delete(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({}));
    }
    let name = arg_str(args, 1).trim().to_string();
    if !tag_name_ok(&name) {
        return fail(id, INVALID_TAG, json!({}));
    }
    let repo = repo_arg(args, 2);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let result = run_git(&project, &["tag", "-d", name.as_str()], GIT_TIMEOUT, Some(&cwd), &[]).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "tag"), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}