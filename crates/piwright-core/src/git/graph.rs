use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::Value;

use crate::git::exec::{run_git, Project, GIT_TIMEOUT};
use crate::git::parse::LogEntry;
use crate::git::repo::log_entry_json;

const MARKS_CACHE_LIMIT: usize = 8;
const REFS_FORMAT: &str = "%(refname)%09%(refname:short)%09%(upstream:short)%09%(upstream:track,nobracket)%09%(symref)%09%(objectname)";
const SOURCE_FORMAT: &str = "--pretty=format:%H%x1f%S";
const BASE_CANDIDATES: [&str; 4] = ["origin/main", "origin/master", "main", "master"];

#[derive(Default)]
struct Marks {
    unpushed: HashMap<String, String>,
    pushed: HashMap<String, String>,
}

struct Refs {
    fingerprint: String,
    base: Option<String>,
    local: Vec<String>,
    upstreams: Vec<String>,
    remotes: Vec<String>,
    upstream_branch: HashMap<String, String>,
}

fn parse_refs(stdout: &str) -> Refs {
    let mut local = Vec::new();
    let mut upstreams = Vec::new();
    let mut remotes = Vec::new();
    let mut upstream_branch = HashMap::new();
    let mut symrefs: HashMap<String, String> = HashMap::new();
    let mut names: Vec<String> = Vec::new();
    for line in stdout.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.trim().is_empty() {
            continue;
        }
        let mut parts = line.split('\t');
        let full = parts.next().unwrap_or("");
        let short = parts.next().unwrap_or("");
        let upstream = parts.next().unwrap_or("").trim();
        let track = parts.next().unwrap_or("").trim();
        let symref = parts.next().unwrap_or("").trim();
        if short.is_empty() {
            continue;
        }
        names.push(short.to_string());
        if !symref.is_empty() {
            symrefs.insert(short.to_string(), symref.to_string());
        }
        if full.starts_with("refs/heads/") {
            local.push(short.to_string());
            if !upstream.is_empty() && track != "gone" {
                upstreams.push(upstream.to_string());
                upstream_branch.insert(upstream.to_string(), short.to_string());
            }
        } else if full.starts_with("refs/remotes/") {
            remotes.push(short.to_string());
        }
    }
    let base = symrefs
        .get("origin/HEAD")
        .and_then(|target| target.strip_prefix("refs/remotes/"))
        .map(str::to_string)
        .or_else(|| {
            BASE_CANDIDATES
                .iter()
                .find(|candidate| names.iter().any(|name| name == *candidate))
                .map(|candidate| (*candidate).to_string())
        });
    Refs {
        fingerprint: stdout.to_string(),
        base,
        local,
        upstreams,
        remotes,
        upstream_branch,
    }
}

async fn source_walk(project: &Project, cwd: &Path, tips: &[String], base: &str) -> Vec<(String, String)> {
    if tips.is_empty() {
        return Vec::new();
    }
    let mut args: Vec<&str> = vec!["log", "--source", "--date-order", SOURCE_FORMAT];
    args.extend(tips.iter().map(String::as_str));
    args.push("--not");
    args.push(base);
    let result = run_git(project, &args, GIT_TIMEOUT, Some(cwd), &[]).await;
    if result.code != 0 {
        return Vec::new();
    }
    result
        .stdout
        .split('\n')
        .filter_map(|line| {
            let line = line.strip_suffix('\r').unwrap_or(line);
            let (hash, source) = line.split_once('\u{1f}')?;
            Some((hash.to_string(), source.to_string()))
        })
        .collect()
}

fn marks_cache() -> &'static Mutex<HashMap<String, Arc<Marks>>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Arc<Marks>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_get(key: &str) -> Option<Arc<Marks>> {
    marks_cache().lock().ok()?.get(key).cloned()
}

fn cache_put(key: String, marks: Arc<Marks>) {
    let mut guard = match marks_cache().lock() {
        Ok(guard) => guard,
        Err(_) => return,
    };
    if guard.len() >= MARKS_CACHE_LIMIT {
        guard.clear();
    }
    guard.insert(key, marks);
}

fn cache_key(project: &Project, cwd: &Path, refs: &Refs) -> String {
    format!(
        "{}\u{0}{}\u{0}{}\u{0}{}\u{0}{}",
        project.kind,
        project.dir,
        project.server_id.clone().unwrap_or_default(),
        cwd.to_string_lossy(),
        refs.fingerprint
    )
}

async fn marks_for(project: &Project, cwd: &Path, refs: &Refs) -> Arc<Marks> {
    let key = cache_key(project, cwd, refs);
    if let Some(hit) = cache_get(&key) {
        return hit;
    }
    let base = match &refs.base {
        Some(base) => base.clone(),
        None => return Arc::new(Marks::default()),
    };
    let mut marks = Marks::default();
    for (hash, source) in source_walk(project, cwd, &refs.local, &base).await {
        marks.unpushed.insert(hash, source);
    }
    let mut pushed_tips: Vec<String> = refs
        .remotes
        .iter()
        .filter(|name| *name != &base && !name.ends_with("/HEAD"))
        .cloned()
        .collect();
    for upstream in &refs.upstreams {
        if upstream != &base && !pushed_tips.contains(upstream) {
            pushed_tips.push(upstream.clone());
        }
    }
    for (hash, source) in source_walk(project, cwd, &pushed_tips, &base).await {
        let label = refs.upstream_branch.get(&source).cloned().unwrap_or(source);
        marks.pushed.insert(hash, label);
    }
    let marks = Arc::new(marks);
    cache_put(key, marks.clone());
    marks
}

pub async fn attach_graph_marks(project: &Project, entries: &[LogEntry], cwd: &Path) -> Vec<Value> {
    let no_marks = || {
        entries
            .iter()
            .map(|entry| log_entry_json(entry, None))
            .collect::<Vec<Value>>()
    };
    if entries.is_empty() {
        return no_marks();
    }
    let format_arg = format!("--format={REFS_FORMAT}");
    let refs_result = run_git(
        project,
        &["for-each-ref", "refs/heads", "refs/remotes", format_arg.as_str()],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    if refs_result.code != 0 {
        return no_marks();
    }
    let refs = parse_refs(&refs_result.stdout);
    if refs.base.is_none() {
        return no_marks();
    }
    let marks = marks_for(project, cwd, &refs).await;
    entries
        .iter()
        .map(|entry| {
            let mark = marks
                .pushed
                .get(&entry.hash)
                .map(|branch| (branch.clone(), true))
                .or_else(|| {
                    marks
                        .unpushed
                        .get(&entry.hash)
                        .map(|branch| (branch.clone(), false))
                });
            log_entry_json(entry, mark)
        })
        .collect()
}
