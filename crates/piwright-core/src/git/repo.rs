use std::path::Path;
use std::path::PathBuf;

use serde_json::{json, Value};

use crate::git::exec::{error_of, nested_repos, repo_cwd, run_program, run_git, BINARY_PLACEHOLDER, GIT_TIMEOUT, Project};
use crate::git::parse::{parse_status_output, GitStatus, LogEntry};

pub fn split_rel(base: &str, rel: &str) -> PathBuf {
    let mut path = PathBuf::from(base);
    for part in rel.split('/') {
        path.push(part);
    }
    path
}

pub fn clean_binary(text: &str) -> String {
    if text.contains('\0') {
        BINARY_PLACEHOLDER.to_string()
    } else {
        text.to_string()
    }
}

pub async fn status_parsed(project: &Project, repo: Option<&str>) -> Result<GitStatus, String> {
    let cwd = repo_cwd(project, repo);
    let result = run_git(
        project,
        &["status", "--porcelain=v2", "--branch", "-uall"],
        GIT_TIMEOUT,
        Some(&cwd),
        &[],
    )
    .await;
    if result.code != 0 {
        return Err(error_of(&result, "status"));
    }
    let mut parsed = parse_status_output(&result.stdout);
    let nested = nested_repos(project).await;
    parsed.entries.retain(|entry| {
        let path = entry.path.strip_suffix('/').unwrap_or(&entry.path);
        !nested.iter().any(|name| name == path)
    });
    if let Some(name) = repo {
        let root = Path::new(&project.dir).join(name);
        for entry in &mut parsed.entries {
            entry.path = format!("{name}/{}", entry.path);
            if let Some(orig) = entry.orig_path.take() {
                entry.orig_path = Some(format!("{name}/{orig}"));
            }
            entry.repo_root = Some(root.to_string_lossy().into_owned());
        }
    }
    Ok(parsed)
}

pub fn status_json(status: &GitStatus) -> Value {
    let entries: Vec<Value> = status
        .entries
        .iter()
        .map(|entry| {
            let mut value = json!({
                "path": entry.path,
                "origPath": entry.orig_path,
                "index": entry.index,
                "worktree": entry.worktree,
                "untracked": entry.untracked
            });
            if let Some(root) = &entry.repo_root {
                value
                    .as_object_mut()
                    .expect("object")
                    .insert("repoRoot".to_string(), json!(root));
            }
            value
        })
        .collect();
    json!({
        "branch": status.branch,
        "upstream": status.upstream,
        "ahead": status.ahead,
        "behind": status.behind,
        "detached": status.detached,
        "entries": entries
    })
}

pub async fn head_file(project: &Project, rel: &str, repo_dir: &str) -> String {
    let show_arg = format!("HEAD:{rel}");
    let result = run_git(
        project,
        &["show", show_arg.as_str()],
        GIT_TIMEOUT,
        Some(Path::new(repo_dir)),
        &[],
    )
    .await;
    if result.code == 0 {
        result.stdout
    } else {
        String::new()
    }
}

pub async fn disk_file(project: &Project, repo_dir: &str, rel: &str) -> String {
    if project.kind == "ssh" {
        let base = repo_dir.replace('\\', "/");
        let path = format!("{}/{}", base, rel);
        let result = run_program(project, "cat", &["--", path.as_str()], GIT_TIMEOUT, None, &[]).await;
        if result.code == 0 {
            return result.stdout;
        }
        return String::new();
    }
    match std::fs::read(split_rel(repo_dir, rel)) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(_) => String::new(),
    }
}

pub fn log_entry_json(entry: &LogEntry, mark: Option<(String, bool)>) -> Value {
    let mut value = json!({
        "hash": entry.hash,
        "subject": entry.subject,
        "author": entry.author,
        "date": entry.date,
        "parents": entry.parents,
        "refs": entry.refs
    });
    if let Some((branch, pushed)) = mark {
        value
            .as_object_mut()
            .expect("object")
            .insert("graph".to_string(), json!({"branch": branch, "pushed": pushed}));
    }
    value
}

pub async fn group_stage(project: &Project, paths: &[String]) -> Result<(), String> {
    let nested = nested_repos(project).await;
    let mut groups: Vec<(PathBuf, Vec<String>)> = Vec::new();
    for path in paths {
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
        let mut args = vec!["add".to_string(), "--".to_string()];
        args.extend(rels);
        let owned: Vec<&str> = args.iter().map(String::as_str).collect();
        let result = run_git(project, &owned, GIT_TIMEOUT, Some(&dir), &[]).await;
        if result.code != 0 {
            return Err(error_of(&result, "add"));
        }
    }
    Ok(())
}