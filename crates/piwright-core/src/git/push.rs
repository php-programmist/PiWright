use std::collections::BTreeSet;
use std::path::Path;

use serde_json::{json, Value};

use crate::git::exec::{run_git, LONG_TIMEOUT, GIT_TIMEOUT, Project};

pub fn is_safe_tag_name(name: &str) -> bool {
    if name.is_empty() || name.len() > 250 {
        return false;
    }
    if name.starts_with('-') || name.starts_with('/') || name.ends_with('/') || name.ends_with('.') {
        return false;
    }
    if name.contains("..") || name.contains("@{") || name.contains("//") || name.ends_with(".lock") {
        return false;
    }
    if name
        .chars()
        .any(|ch| ch.is_whitespace() || matches!(ch, '~' | '^' | ':' | '?' | '*' | '[' | '\\'))
    {
        return false;
    }
    name.split('/').all(|part| {
        !part.is_empty() && !part.starts_with('.') && !part.ends_with(".lock")
    })
}

pub fn tag_refspecs(tags: &[String]) -> Result<Vec<String>, String> {
    let mut specs = Vec::new();
    let mut seen = BTreeSet::new();
    for raw in tags {
        let name = raw.trim();
        if !is_safe_tag_name(name) {
            return Err(format!("Invalid tag name: {name}"));
        }
        if seen.insert(name.to_string()) {
            specs.push(format!("refs/tags/{name}:refs/tags/{name}"));
        }
    }
    Ok(specs)
}

pub fn parse_push_tags(output: &str) -> Vec<Value> {
    let mut tags: Vec<Value> = Vec::new();
    let mut seen = BTreeSet::new();
    for record in output.split('\x1e') {
        let record = record.trim();
        if record.is_empty() {
            continue;
        }
        let mut fields = record.split('\x1f');
        let hash = fields.next().unwrap_or("").trim().to_string();
        if hash.is_empty() {
            continue;
        }
        let decorations = fields.next().unwrap_or("");
        for part in decorations.split(',') {
            let part = part.trim();
            if let Some(name) = part.strip_prefix("tag:") {
                let name = name.trim();
                if name.is_empty() || !seen.insert(name.to_string()) {
                    continue;
                }
                tags.push(json!({"name": name, "hash": hash}));
            }
        }
    }
    tags
}

fn remote_tag_names(output: &str) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    for line in output.split('\n') {
        let tab = match line.find('\t') {
            Some(index) => index,
            None => continue,
        };
        let mut reference = line[tab + 1..].trim().to_string();
        if reference.ends_with("{}") {
            reference.truncate(reference.len() - 2);
        }
        if let Some(name) = reference.strip_prefix("refs/tags/") {
            names.insert(name.to_string());
        }
    }
    names
}

pub async fn tags_missing_on_remote(project: &Project, cwd: &Path, remote: &str) -> Vec<Value> {
    let local = run_git(
        project,
        &["for-each-ref", "--format=%(refname:short)%00%(objectname)", "refs/tags"],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    if local.code != 0 {
        return Vec::new();
    }
    let remote_list =
        run_git(project, &["ls-remote", "--tags", remote], LONG_TIMEOUT, Some(cwd), &[]).await;
    if remote_list.code != 0 {
        return Vec::new();
    }
    let on_remote = remote_tag_names(&remote_list.stdout);
    let mut tags: Vec<(String, String)> = Vec::new();
    for line in local.stdout.split('\n') {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let sep = match line.find('\0') {
            Some(index) if index > 0 => index,
            _ => continue,
        };
        let name = line[..sep].trim().to_string();
        let hash = line[sep + 1..].trim().to_string();
        if hash.is_empty() || on_remote.contains(&name) || !is_safe_tag_name(&name) {
            continue;
        }
        tags.push((name, hash));
    }
    tags.sort();
    tags
        .into_iter()
        .map(|(name, hash)| json!({"name": name, "hash": hash}))
        .collect()
}

pub fn hash_regex(text: &str) -> bool {
    let len = text.len();
    len >= 4 && len <= 40 && text.chars().all(|ch| ch.is_ascii_hexdigit())
}

pub fn branch_arg(value: &str) -> Option<String> {
    let text = value.trim();
    if text.is_empty() || text.len() > 255 {
        return None;
    }
    if text.starts_with('-') || text.contains('\0') || text.chars().any(|ch| ch.is_whitespace()) {
        return None;
    }
    Some(text.to_string())
}

pub fn force_args(force: bool, scope_to_leaf: bool, leaf: &str) -> Vec<String> {
    if !force {
        return Vec::new();
    }
    if !scope_to_leaf {
        return vec!["--force-with-lease".to_string()];
    }
    vec![format!("--force-with-lease=refs/heads/{leaf}")]
}

pub fn remote_name(upstream: &str) -> String {
    upstream
        .split('/')
        .next()
        .unwrap_or("")
        .to_string()
}

pub async fn upstream_of(project: &Project, cwd: &Path, target: &str) -> String {
    let target_ref = format!("{target}@{{u}}");
    let result = run_git(
        project,
        &[
            "rev-parse",
            "--abbrev-ref",
            "--symbolic-full-name",
            target_ref.as_str(),
        ],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    if result.code == 0 {
        result.stdout.trim().to_string()
    } else {
        String::new()
    }
}

pub fn branch_rank(name: &str) -> i64 {
    match name {
        "main" => 0,
        "master" => 1,
        _ => 2,
    }
}

pub async fn closest_local_branch(project: &Project, cwd: &Path, target: &str) -> Option<String> {
    let listed = run_git(
        project,
        &["for-each-ref", "--format=%(refname:short)", "refs/heads"],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    if listed.code != 0 {
        return None;
    }
    let mut self_name = target.to_string();
    if target == "HEAD" {
        let current = run_git(
            project,
            &["rev-parse", "--abbrev-ref", "HEAD"],
            GIT_TIMEOUT,
            Some(cwd),
            &[],
        )
        .await;
        if current.code == 0 {
            let name = current.stdout.trim().to_string();
            if !name.is_empty() {
                self_name = name;
            }
        }
    }
    let mut best: Option<(String, i64)> = None;
    for name in listed
        .stdout
        .split('\n')
        .map(str::trim)
        .filter(|name| !name.is_empty() && *name != self_name.as_str())
    {
        let count = run_git(
            project,
            &["rev-list", "--count", target, "--not", name],
            GIT_TIMEOUT,
            Some(cwd),
            &[],
        )
        .await;
        if count.code != 0 {
            continue;
        }
        let count = count.stdout.trim().parse::<i64>().unwrap_or(i64::MAX);
        match &best {
            None => best = Some((name.to_string(), count)),
            Some((best_name, best_count)) => {
                if count < *best_count || (count == *best_count && branch_rank(name) < branch_rank(best_name)) {
                    best = Some((name.to_string(), count));
                }
            }
        }
    }
    best.map(|(name, _)| name)
}

pub async fn revs_without_upstream(project: &Project, cwd: &Path, target: &str) -> Vec<String> {
    let remote = run_git(
        project,
        &["for-each-ref", "--format=%(refname)", "refs/remotes/origin"],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    if remote.code == 0 && !remote.stdout.trim().is_empty() {
        return vec![target.to_string(), "--not".to_string(), "--remotes=origin".to_string()];
    }
    match closest_local_branch(project, cwd, target).await {
        None => vec![target.to_string()],
        Some(parent) => vec![target.to_string(), "--not".to_string(), parent],
    }
}