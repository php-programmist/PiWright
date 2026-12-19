use std::path::Path;
use std::path::PathBuf;

use serde_json::{json, Value};

use crate::git::exec::{arg_bool, arg_str, arg_str_list, body, error_of, fail, nested_repos, project_of, repo_arg, repo_cwd, repo_name, run_git, GIT_TIMEOUT, INVALID_REQUEST, SSH_ERROR};
use crate::git::repo::{clean_binary, disk_file, group_stage, head_file, status_json, status_parsed};
use crate::rpc::frames::ServerFrame;

pub async fn git_status(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"status": null})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({"status": null}));
    }
    let repo = repo_arg(args, 1);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({"status": null}));
    }
    match status_parsed(&project, repo_name(&repo)).await {
        Ok(status) => body(id, json!({"ok": true, "error": null, "status": status_json(&status)})),
        Err(error) => fail(id, &error, json!({"status": null})),
    }
}

pub async fn git_file_diff(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"original": "", "modified": ""})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({"original": "", "modified": ""}));
    }
    let path = arg_str(args, 1);
    let nested = nested_repos(&project);
    let repo = nested
        .iter()
        .find(|name| path.starts_with(format!("{name}/").as_str()))
        .cloned();
    let parsed = match status_parsed(&project, repo.as_deref()).await {
        Ok(parsed) => parsed,
        Err(error) => return fail(id, &error, json!({"original": "", "modified": ""})),
    };
    let entry = parsed.entries.iter().find(|entry| entry.path == path.as_str());
    let repo_dir = entry
        .and_then(|entry| entry.repo_root.clone())
        .unwrap_or_else(|| project.dir.clone());
    let rel = match &repo {
        Some(_) => path
            .split_once('/')
            .map(|(_, rest)| rest.to_string())
            .unwrap_or_default(),
        None => path.clone(),
    };
    let original = match entry {
        Some(entry) if entry.untracked || entry.index == "A" => String::new(),
        _ => head_file(&project, &rel, &repo_dir).await,
    };
    let modified = disk_file(&repo_dir, &rel);
    body(id, json!({"ok": true, "error": null, "original": clean_binary(&original), "modified": clean_binary(&modified)}))
}

pub async fn git_stage(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({}));
    }
    let paths = arg_str_list(args, 1);
    if paths.is_empty() {
        return fail(id, "No files to stage", json!({}));
    }
    match group_stage(&project, &paths).await {
        Ok(()) => body(id, json!({"ok": true, "error": null})),
        Err(error) => fail(id, &error, json!({})),
    }
}

pub async fn git_unstage(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({}));
    }
    let paths = arg_str_list(args, 1);
    if paths.is_empty() {
        return fail(id, "No files to unstage", json!({}));
    }
    let nested = nested_repos(&project);
    let mut groups: Vec<(PathBuf, Vec<String>)> = Vec::new();
    for path in &paths {
        let repo = nested
            .iter()
            .find(|name| path.starts_with(format!("{name}/").as_str()));
        let (dir, rel) = match repo {
            Some(name) => (
                Path::new(&project.dir).join(name),
                path[name.len() + 1..].to_string(),
            ),
            None => (PathBuf::from(&project.dir), path.clone()),
        };
        match groups.iter_mut().find(|(group_dir, _)| *group_dir == dir) {
            Some((_, rels)) => rels.push(rel),
            None => groups.push((dir, vec![rel])),
        }
    }
    for (dir, rels) in groups {
        let mut command = vec!["restore".to_string(), "--staged".to_string(), "--".to_string()];
        command.extend(rels);
        let owned: Vec<&str> = command.iter().map(String::as_str).collect();
        let result = run_git(&project, &owned, GIT_TIMEOUT, Some(&dir), &[]).await;
        if result.code != 0 {
            return fail(id, &error_of(&result, "restore"), json!({}));
        }
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_discard(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({}));
    }
    let paths = arg_str_list(args, 1);
    if paths.is_empty() {
        return fail(id, "No files to discard", json!({}));
    }
    let nested = nested_repos(&project);
    let mut status_cache: std::collections::HashMap<String, Vec<crate::git::parse::StatusEntry>> =
        std::collections::HashMap::new();
    let mut restores: Vec<(PathBuf, Vec<String>)> = Vec::new();
    for path in &paths {
        let repo = nested
            .iter()
            .find(|name| path.starts_with(format!("{name}/").as_str()));
        let key = repo.cloned().unwrap_or_default();
        if !status_cache.contains_key(&key) {
            let entries = match status_parsed(&project, repo.as_deref().map(|x| x.as_str())).await {
                Ok(parsed) => parsed.entries,
                Err(_) => Vec::new(),
            };
            status_cache.insert(key.clone(), entries);
        }
        let repo_dir = Path::new(&project.dir).join(&key);
        let rel = match &repo {
            Some(name) => path[name.len() + 1..].to_string(),
            None => path.clone(),
        };
        let entry = status_cache
            .get(&key)
            .and_then(|entries| entries.iter().find(|entry| entry.path == path.as_str()));
        if entry.is_some_and(|entry| entry.untracked) {
            if let Err(error) = std::fs::remove_file(crate::git::repo::split_rel(&repo_dir.to_string_lossy(), &rel)) {
                return fail(id, &error.to_string(), json!({}));
            }
            continue;
        }
        let mut rels = vec![rel];
        if let Some(orig) = entry.and_then(|entry| entry.orig_path.as_deref()) {
            match &repo {
                Some(_) => {
                    if let Some(index) = orig.find('/') {
                        rels.push(orig[index + 1..].to_string());
                    }
                }
                None => rels.push(orig.to_string()),
            }
        }
        match restores.iter_mut().find(|(group_dir, _)| *group_dir == repo_dir) {
            Some((_, group_rels)) => group_rels.extend(rels),
            None => restores.push((repo_dir, rels)),
        }
    }
    for (dir, rels) in restores {
        let mut command = vec![
            "restore".to_string(),
            "--source=HEAD".to_string(),
            "--staged".to_string(),
            "--worktree".to_string(),
            "--".to_string(),
        ];
        command.extend(rels);
        let owned: Vec<&str> = command.iter().map(String::as_str).collect();
        let result = run_git(&project, &owned, GIT_TIMEOUT, Some(&dir), &[]).await;
        if result.code != 0 {
            return fail(id, &error_of(&result, "restore"), json!({}));
        }
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_commit(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({}));
    }
    let message = arg_str(args, 1);
    let amend = arg_bool(args, 2);
    let repo = repo_arg(args, 3);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let command = if amend {
        vec!["commit", "--amend", "-m", message.as_str()]
    } else {
        vec!["commit", "-m", message.as_str()]
    };
    let owned: Vec<&str> = command.iter().copied().collect();
    let result = run_git(&project, &owned, GIT_TIMEOUT, Some(&cwd), &[]).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "commit"), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_head_message(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"message": ""})),
    };
    if project.kind == "ssh" {
        return fail(id, SSH_ERROR, json!({"message": ""}));
    }
    let repo = repo_arg(args, 1);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({"message": ""}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let result = run_git(&project, &["log", "-1", "--pretty=%B"], GIT_TIMEOUT, Some(&cwd), &[]).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "log"), json!({"message": ""}));
    }
    body(id, json!({"ok": true, "error": null, "message": result.stdout.trim_end_matches('\n')}))
}