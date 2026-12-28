use serde_json::{json, Value};

use crate::git::exec::{arg_bool, arg_str, arg_str_list, body, error_of, fail, project_of, repo_arg, repo_cwd, repo_name, run_git, GIT_TIMEOUT, INVALID_BRANCH, INVALID_REQUEST, LONG_TIMEOUT};
use crate::git::graph::attach_graph_marks;
use crate::git::parse::{parse_log_rich, LogEntry};
use crate::git::push::{branch_arg, force_args, hash_regex, parse_push_tags, remote_name, revs_without_upstream, tag_refspecs, tags_missing_on_remote, upstream_of};
use crate::rpc::frames::ServerFrame;

pub async fn git_push(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    let repo = repo_arg(args, 1);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({}));
    }
    let tags = arg_str_list(args, 2);
    let tags_only = arg_bool(args, 3);
    let cwd = repo_cwd(&project, repo_name(&repo));
    let specs = match tag_refspecs(&tags) {
        Ok(specs) => specs,
        Err(error) => return fail(id, &error, json!({})),
    };
    let upstream = upstream_of(&project, &cwd, "HEAD").await;
    let mut command = vec!["push".to_string()];
    if tags_only && !specs.is_empty() {
        command.extend(specs.iter().cloned());
    } else if !specs.is_empty() || !upstream.is_empty() {
        command.push("--follow-tags".to_string());
        if !upstream.is_empty() {
            command.push(upstream.clone());
        }
    }
    let owned: Vec<&str> = command.iter().map(String::as_str).collect();
    let result = run_git(&project, &owned, LONG_TIMEOUT, Some(&cwd), &[]).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "push"), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_push_branch(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    let branch = match branch_arg(&arg_str(args, 1)) {
        Some(branch) => branch,
        None => return fail(id, INVALID_BRANCH, json!({})),
    };
    let force_with_lease = arg_bool(args, 2);
    let repo = repo_arg(args, 3);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({}));
    }
    let tags = arg_str_list(args, 4);
    let tags_only = arg_bool(args, 5);
    let cwd = repo_cwd(&project, repo_name(&repo));
    let specs = match tag_refspecs(&tags) {
        Ok(specs) => specs,
        Err(error) => return fail(id, &error, json!({})),
    };
    let mut command = vec!["push".to_string()];
    command.extend(force_args(force_with_lease, true, &branch));
    command.push("origin".to_string());
    command.push(branch.clone());
    if tags_only && !specs.is_empty() {
        command.extend(specs.iter().cloned());
    }
    let owned: Vec<&str> = command.iter().map(String::as_str).collect();
    let result = run_git(&project, &owned, LONG_TIMEOUT, Some(&cwd), &[]).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "push"), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_pull_branch(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    let branch = match branch_arg(&arg_str(args, 1)) {
        Some(branch) => branch,
        None => return fail(id, INVALID_BRANCH, json!({})),
    };
    let mode = arg_str(args, 2);
    let repo = repo_arg(args, 3);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let upstream = upstream_of(&project, &cwd, &branch).await;
    if upstream.is_empty() {
        return fail(id, &format!("No upstream configured for branch '{branch}'"), json!({}));
    }
    let current = crate::git::rebase::current_branch(&project, &cwd).await;
    let is_current = current.as_deref() == Some(branch.as_str());
    let command: Vec<String> = if !is_current {
        vec!["fetch".to_string(), ".".to_string(), format!("{upstream}:{branch}")]
    } else {
        match mode.as_str() {
            "rebase" => vec!["pull".to_string(), "--rebase".to_string()],
            "merge" => vec!["pull".to_string(), "--no-rebase".to_string()],
            _ => vec!["merge".to_string(), "--ff-only".to_string(), upstream.clone()],
        }
    };
    let timeout = match mode.as_str() {
        "rebase" | "merge" => LONG_TIMEOUT,
        _ => GIT_TIMEOUT,
    };
    let owned: Vec<&str> = command.iter().map(String::as_str).collect();
    let result = run_git(&project, &owned, timeout, Some(&cwd), &[]).await;
    if result.code != 0 {
        let label = command.first().map(String::as_str).unwrap_or("git");
        return fail(id, &error_of(&result, label), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

fn count_after(text: &str, word: &str) -> Option<i64> {
    let index = text.find(word)?;
    let digits: String = text[index + word.len()..]
        .chars()
        .take_while(|ch| ch.is_ascii_digit())
        .collect();
    digits.parse().ok()
}

pub async fn git_branch_sync(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"branches": []})),
    };
    let repo = repo_arg(args, 1);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({"branches": []}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let result = run_git(
        &project,
        &[
            "for-each-ref",
            "refs/heads",
            "--format=%(refname:short)%09%(upstream:short)%09%(upstream:track,nobracket)",
        ],
        GIT_TIMEOUT,
        Some(&cwd),
        &[],
    )
    .await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "for-each-ref"), json!({"branches": []}));
    }
    let mut branches = Vec::new();
    for line in result.stdout.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.trim().is_empty() {
            continue;
        }
        let mut parts = line.split('\t');
        let name = parts.next().unwrap_or("").to_string();
        if name.is_empty() {
            continue;
        }
        let upstream = parts.next().unwrap_or("").trim().to_string();
        let track = parts.next().unwrap_or("").trim().to_string();
        branches.push(json!({
            "name": name,
            "upstream": if upstream.is_empty() { Value::Null } else { json!(upstream) },
            "ahead": count_after(&track, "ahead "),
            "behind": count_after(&track, "behind "),
            "gone": track == "gone"
        }));
    }
    body(id, json!({"ok": true, "error": null, "branches": branches}))
}

pub async fn git_fetch(id: u64, args: &[Value]) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    let repo = repo_arg(args, 1);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, json!({}));
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let result = run_git(&project, &["fetch", "--quiet"], LONG_TIMEOUT, Some(&cwd), &[]).await;
    if result.code != 0 {
        return fail(id, &error_of(&result, "fetch"), json!({}));
    }
    body(id, json!({"ok": true, "error": null}))
}

pub async fn git_log(id: u64, args: &[Value]) -> ServerFrame {
    let empty = || json!({"entries": [], "hasMore": false});
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, empty()),
    };
    let page = args
        .get(1)
        .and_then(Value::as_i64)
        .map(|value| value.max(0) as usize)
        .unwrap_or(0);
    let filter = args.get(2).and_then(Value::as_object);
    let repo = match filter.and_then(|filter| filter.get("repo")) {
        None | Some(Value::Null) => crate::git::exec::RepoArg::Root,
        Some(Value::String(text)) if text.is_empty() => crate::git::exec::RepoArg::Root,
        Some(Value::String(text)) => {
            if text.contains('/') || text.contains('\\') || text.contains("..") || text.starts_with('.')
            {
                crate::git::exec::RepoArg::Bad(crate::git::exec::INVALID_REPO)
            } else {
                crate::git::exec::RepoArg::One(text.clone())
            }
        }
        Some(_) => crate::git::exec::RepoArg::Bad(INVALID_REQUEST),
    };
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, empty());
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let query = filter
        .and_then(|filter| filter.get("query"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let mut command = vec![
        "log".to_string(),
        "--skip".to_string(),
        (page * 50).to_string(),
        "-n".to_string(),
        "51".to_string(),
        "--date-order".to_string(),
        "--pretty=format:%H%x1f%an%x1f%at%x1f%s%x1f%P%x1f%D%x1e".to_string(),
    ];
    if filter.and_then(|filter| filter.get("all")).and_then(Value::as_bool) == Some(true) {
        command.extend([
            "--glob=refs/heads".to_string(),
            "--glob=refs/remotes".to_string(),
            "--glob=refs/tags".to_string(),
            "HEAD".to_string(),
        ]);
    } else if let Some(branch) = filter.and_then(|filter| filter.get("branch")).and_then(Value::as_str) {
        if !branch.is_empty() {
            command.push(branch.to_string());
        }
    }
    if !query.is_empty() {
        command.extend([
            "-i".to_string(),
            "--fixed-strings".to_string(),
            "--grep".to_string(),
            query.clone(),
        ]);
    }
    let path = filter
        .and_then(|filter| filter.get("path"))
        .and_then(Value::as_str);
    if let Some(path) = path {
        if !path.is_empty() {
            command.push("--".to_string());
            command.push(path.to_string());
        }
    }
    let owned: Vec<&str> = command.iter().map(String::as_str).collect();
    let result = run_git(&project, &owned, GIT_TIMEOUT, Some(&cwd), &[]).await;
    if result.code != 0 {
        return body(id, json!({"ok": true, "error": null, "entries": [], "hasMore": false}));
    }
    let parsed = parse_log_rich(&result.stdout);
    let has_more = parsed.len() > 50;
    let mut page_entries: Vec<LogEntry> = parsed.into_iter().take(50).collect();
    if page == 0 && query.len() >= 4 && hash_regex(&query) {
        let known: std::collections::BTreeSet<String> = page_entries
            .iter()
            .map(|entry| entry.hash.clone())
            .collect();
        let already_shown = page_entries
            .iter()
            .any(|entry| entry.hash.to_lowercase().starts_with(&query.to_lowercase()));
        if !already_shown {
            let verify_arg = format!("{query}^{{commit}}");
            let resolve = run_git(
                &project,
                &["rev-parse", "--verify", verify_arg.as_str()],
                GIT_TIMEOUT,
                Some(&cwd),
                &[],
            )
            .await;
            if resolve.code == 0 {
                let hash = resolve.stdout.trim().to_string();
                if !known.contains(&hash) {
                    let single = run_git(
                        &project,
                        &["log", "-n", "1", hash.as_str(), "--pretty=format:%H%x1f%an%x1f%at%x1f%s%x1f%P%x1f%D%x1e"],
                        GIT_TIMEOUT,
                        Some(&cwd),
                        &[],
                    )
                    .await;
                    if single.code == 0 {
                        let mut extra = parse_log_rich(&single.stdout);
                        page_entries.append(&mut extra);
                    }
                }
            }
        }
    }
    let entries = attach_graph_marks(&project, &page_entries, &cwd).await;
    body(id, json!({"ok": true, "error": null, "entries": entries, "hasMore": has_more}))
}

pub async fn git_first_commit_subject(id: u64, args: &[Value]) -> ServerFrame {
    let empty = || json!({"subject": null});
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, empty()),
    };
    let source = match branch_arg(&arg_str(args, 1)) {
        Some(source) => source,
        None => return fail(id, INVALID_BRANCH, empty()),
    };
    let target = match branch_arg(&arg_str(args, 2)) {
        Some(target) => target,
        None => return fail(id, INVALID_BRANCH, empty()),
    };
    let repo = repo_arg(args, 3);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, empty());
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let revs = run_git(
        &project,
        &["rev-list", "--reverse", source.as_str(), "--not", target.as_str()],
        GIT_TIMEOUT,
        Some(&cwd),
        &[],
    )
    .await;
    if revs.code != 0 {
        return fail(id, &error_of(&revs, "rev-list"), empty());
    }
    let hash = revs.stdout.lines().next().unwrap_or("").trim().to_string();
    if hash.is_empty() {
        return body(id, json!({"ok": true, "error": null, "subject": null}));
    }
    if hash.len() != 40 || !hash.chars().all(|ch| ch.is_ascii_hexdigit()) {
        return fail(id, crate::git::exec::INVALID_HASH, empty());
    }
    let subject = run_git(
        &project,
        &["log", "-1", "--pretty=format:%s", hash.as_str()],
        GIT_TIMEOUT,
        Some(&cwd),
        &[],
    )
    .await;
    if subject.code != 0 {
        return fail(id, &error_of(&subject, "log"), empty());
    }
    let first = subject.stdout.split('\n').next().unwrap_or("").trim().to_string();
    let subject = if first.is_empty() {
        None
    } else {
        Some(first.chars().take(255).collect::<String>())
    };
    body(id, json!({"ok": true, "error": null, "subject": subject}))
}

fn push_preview_log_args(revs: &[String]) -> Vec<String> {
    let pretty = "%H%x1f%an%x1f%at%x1f%s%x1f%P%x1f%D%x1e";
    let mut log_command = vec!["log".to_string(), "-n".to_string(), "100".to_string()];
    log_command.extend(revs.iter().cloned());
    log_command.push(format!("--pretty=format:{pretty}"));
    log_command
}

pub async fn git_push_preview(id: u64, args: &[Value]) -> ServerFrame {
    let empty = || json!({"commits": [], "tags": [], "upstream": null, "commitCount": 0});
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, empty()),
    };
    let name = args
        .get(1)
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if !name.is_empty() && (name.chars().any(|ch| ch.is_whitespace()) || name.starts_with('-')) {
        return fail(id, INVALID_BRANCH, empty());
    }
    let repo = repo_arg(args, 2);
    if let crate::git::exec::RepoArg::Bad(text) = &repo {
        return fail(id, text, empty());
    }
    let cwd = repo_cwd(&project, repo_name(&repo));
    let target = if name.is_empty() { "HEAD".to_string() } else { name.clone() };
    let upstream = upstream_of(&project, &cwd, &target).await;
    let has_upstream = !upstream.is_empty();
    let revs: Vec<String> = if has_upstream {
        vec![format!("{upstream}..{target}")]
    } else {
        revs_without_upstream(&project, &cwd, &target).await
    };
    let log_command = push_preview_log_args(&revs);
    let owned_log: Vec<&str> = log_command.iter().map(String::as_str).collect();
    let log = run_git(&project, &owned_log, GIT_TIMEOUT, Some(&cwd), &[]).await;
    if log.code != 0 {
        return fail(id, &error_of(&log, "log"), empty());
    }
    let commits = parse_log_rich(&log.stdout)
        .into_iter()
        .map(|entry| json!({"hash": entry.hash, "subject": entry.subject, "author": entry.author, "date": entry.date}))
        .collect::<Vec<Value>>();
    let mut deco_command = vec!["log".to_string()];
    deco_command.extend(revs.iter().cloned());
    deco_command.extend([
        "--decorate=short".to_string(),
        "--simplify-by-decoration".to_string(),
        "--pretty=format:%H%x1f%D%x1e".to_string(),
    ]);
    let owned_deco: Vec<&str> = deco_command.iter().map(String::as_str).collect();
    let deco = run_git(&project, &owned_deco, GIT_TIMEOUT, Some(&cwd), &[]).await;
    let mut count_command = vec!["rev-list".to_string(), "--count".to_string()];
    count_command.extend(revs.iter().cloned());
    let owned_count: Vec<&str> = count_command.iter().map(String::as_str).collect();
    let count = run_git(&project, &owned_count, GIT_TIMEOUT, Some(&cwd), &[]).await;
    let parsed_count = if count.code == 0 {
        count.stdout.trim().parse::<i64>().unwrap_or(commits.len() as i64)
    } else {
        commits.len() as i64
    };
    let mut tags = if deco.code == 0 {
        parse_push_tags(&deco.stdout)
    } else {
        Vec::new()
    };
    if has_upstream && parsed_count == 0 && commits.is_empty() {
        tags = tags_missing_on_remote(&project, &cwd, &remote_name(&upstream)).await;
    }
    body(id, json!({
        "ok": true,
        "error": null,
        "commits": commits,
        "tags": tags,
        "upstream": if has_upstream { json!(upstream) } else { Value::Null },
        "commitCount": parsed_count
    }))
}

#[cfg(test)]
mod tests {
    use super::push_preview_log_args;

    const PRETTY: &str = "--pretty=format:%H%x1f%an%x1f%at%x1f%s%x1f%P%x1f%D%x1e";
    const BARE: &str = "%H%x1f%an%x1f%at%x1f%s%x1f%P%x1f%D%x1e";

    fn assert_preview_log(revs: &[&str]) {
        let owned: Vec<String> = revs.iter().map(|rev| (*rev).to_string()).collect();
        let argv = push_preview_log_args(&owned);
        assert_eq!(argv.iter().filter(|arg| arg.as_str() == PRETTY).count(), 1);
        assert!(!argv.iter().any(|arg| arg == BARE));
        assert!(!argv.iter().any(|arg| arg == "--pretty=format:"));
        assert_eq!(
            &argv[..3],
            ["log".to_string(), "-n".to_string(), "100".to_string()]
        );
        let pretty_at = argv.iter().position(|arg| arg == PRETTY).unwrap();
        assert_eq!(pretty_at, 3 + revs.len());
        for (index, rev) in revs.iter().enumerate() {
            assert_eq!(argv[3 + index], *rev);
        }
    }

    #[test]
    fn push_preview_log_args_upstream_range() {
        assert_preview_log(&["origin/master..HEAD"]);
    }

    #[test]
    fn push_preview_log_args_no_upstream() {
        assert_preview_log(&["HEAD", "--not", "--remotes=origin"]);
    }
}
