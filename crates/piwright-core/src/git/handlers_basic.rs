use std::path::Path;
use std::path::PathBuf;

use serde_json::{json, Value};

use crate::git::exec::{arg_bool, arg_str, arg_str_list, body, error_of, fail, nested_repos, project_of, repo_arg, repo_cwd, repo_name, run_git, run_program, run_ssh_command, GIT_TIMEOUT, INVALID_REQUEST};
use crate::git::repo::{clean_binary, disk_file, group_stage, head_file, status_json, status_parsed};
use crate::pi::shell::shell_quote;
use crate::rpc::frames::ServerFrame;

pub async fn git_status(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"status": null})),
    };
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
    let path = arg_str(args, 1);
    let nested = nested_repos(&project).await;
    let repo = nested
        .iter()
        .find(|name| path.starts_with(format!("{name}/").as_str()))
        .cloned();
    let repo_dir = match &repo {
        Some(name) => Path::new(&project.dir).join(name).to_string_lossy().into_owned(),
        None => project.dir.clone(),
    };
    let rel = match &repo {
        Some(_) => path
            .split_once('/')
            .map(|(_, rest)| rest.to_string())
            .unwrap_or_default(),
        None => path.clone(),
    };
    let original = head_file(&project, &rel, &repo_dir).await;
    let modified = disk_file(&project, &repo_dir, &rel).await;
    body(id, json!({"ok": true, "error": null, "original": clean_binary(&original), "modified": clean_binary(&modified)}))
}

pub async fn git_stage(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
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
    let paths = arg_str_list(args, 1);
    if paths.is_empty() {
        return fail(id, "No files to unstage", json!({}));
    }
    let nested = nested_repos(&project).await;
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
    let paths = arg_str_list(args, 1);
    if paths.is_empty() {
        return fail(id, "No files to discard", json!({}));
    }
    let nested = nested_repos(&project).await;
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
            if project.kind == "ssh" {
                let base = repo_dir.to_string_lossy().replace('\\', "/");
                let path = format!("{}/{}", base, rel);
                let result = run_program(&project, "rm", &["-f", "--", path.as_str()], GIT_TIMEOUT, None, &[]).await;
                if result.code != 0 {
                    return fail(id, &error_of(&result, "rm"), json!({}));
                }
                continue;
            }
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

pub async fn git_ignore(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    let paths = arg_str_list(args, 1);
    if paths.is_empty() {
        return fail(id, "No files to ignore", json!({}));
    }
    let repo = repo_arg(args, 2);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let nested = nested_repos(&project).await;
    let mut entries: Vec<String> = Vec::new();
    for path in &paths {
        let nested_name = nested
            .iter()
            .find(|name| path.starts_with(format!("{name}/").as_str()));
        let rel = match nested_name {
            Some(name) => path[name.len() + 1..].to_string(),
            None => path.clone(),
        };
        let is_dir = if project.kind == "ssh" {
            let base = cwd.to_string_lossy().replace('\\', "/");
            let abs = format!("{}/{}", base, rel);
            run_program(&project, "test", &["-d", abs.as_str()], GIT_TIMEOUT, None, &[]).await.code == 0
        } else {
            std::fs::metadata(cwd.join(&rel)).map(|meta| meta.is_dir()).unwrap_or(false)
        };
        entries.push(if is_dir { format!("{rel}/") } else { rel });
    }
    let gitignore = cwd.join(".gitignore");
    let existing = if project.kind == "ssh" {
        let abs = format!("{}/.gitignore", cwd.to_string_lossy().replace('\\', "/"));
        let result = run_program(&project, "cat", &[abs.as_str()], GIT_TIMEOUT, None, &[]).await;
        if result.code == 0 { result.stdout } else { String::new() }
    } else {
        std::fs::read_to_string(&gitignore).unwrap_or_default()
    };
    let mut known: Vec<String> = existing.lines().map(|line| line.trim().to_string()).collect();
    let mut content = existing;
    for entry in entries {
        if known.contains(&entry) {
            continue;
        }
        if !content.is_empty() && !content.ends_with('\n') {
            content.push('\n');
        }
        content.push_str(&entry);
        content.push('\n');
        known.push(entry);
    }
    if project.kind == "ssh" {
        let abs = format!("{}/.gitignore", cwd.to_string_lossy().replace('\\', "/"));
        let result = run_ssh_command(
            &project,
            &format!("cat > {}", shell_quote(&abs)),
            content.as_bytes(),
            GIT_TIMEOUT,
        )
        .await;
        if result.code != 0 {
            return fail(id, &error_of(&result, "cat"), json!({}));
        }
    } else if let Err(error) = std::fs::write(&gitignore, content) {
        return fail(id, &error.to_string(), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_blame(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"entries": []})),
    };
    let path = arg_str(args, 1);
    if path.is_empty() {
        return fail(id, INVALID_REQUEST, json!({"entries": []}));
    }
    let repo = repo_arg(args, 2);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({"entries": []}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let nested = nested_repos(&project).await;
    let rel = match nested
        .iter()
        .find(|name| path.starts_with(format!("{name}/").as_str()))
    {
        Some(name) => path[name.len() + 1..].to_string(),
        None => path.clone(),
    };
    let result = run_git(
        &project,
        &["blame", "--line-porcelain", "--", rel.as_str()],
        GIT_TIMEOUT,
        Some(&cwd),
        &[],
    )
    .await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "blame"), json!({"entries": []}));
    }
    body(id, json!({"ok": true, "error": null, "entries": parse_blame(&result.stdout)}))
}

fn parse_blame(output: &str) -> Vec<Value> {
    let mut entries = Vec::new();
    let mut line_no: i64 = 0;
    let mut hash = String::new();
    let mut author = String::new();
    let mut date: i64 = 0;
    let mut summary = String::new();
    for line in output.lines() {
        if let Some(text) = line.strip_prefix('\t') {
            entries.push(json!({
                "line": line_no,
                "hash": hash,
                "author": author,
                "date": date,
                "summary": summary,
                "text": text,
            }));
            hash = String::new();
            author = String::new();
            date = 0;
            summary = String::new();
            continue;
        }
        if let Some(rest) = line.strip_prefix("author ") {
            author = rest.to_string();
            continue;
        }
        if let Some(rest) = line.strip_prefix("author-time ") {
            date = rest.trim().parse().unwrap_or(0);
            continue;
        }
        if let Some(rest) = line.strip_prefix("summary ") {
            summary = rest.to_string();
            continue;
        }
        let mut parts = line.split(' ');
        let first = parts.next().unwrap_or("");
        if first.len() == 40 && first.chars().all(|ch| ch.is_ascii_hexdigit()) {
            hash = first.to_string();
            line_no = parts.nth(1).and_then(|value| value.parse().ok()).unwrap_or(0);
        }
    }
    entries
}

pub async fn git_commit(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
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