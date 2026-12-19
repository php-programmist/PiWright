use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use serde_json::Value;

use crate::git::exec::run_git;
use crate::git::exec::Project;
use crate::git::parse::LogEntry;
use crate::git::repo::log_entry_json;
use crate::git::exec::GIT_TIMEOUT;

pub async fn resolve_graph_base(project: &Project, cwd: &Path) -> Option<String> {
    let symbolic = run_git(
        project,
        &["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    if symbolic.code == 0 {
        let reference = symbolic.stdout.trim();
        if !reference.is_empty() {
            let verify_arg = format!("{reference}^{{commit}}");
            let ok = run_git(
                project,
                &["rev-parse", "--verify", "--quiet", verify_arg.as_str()],
                GIT_TIMEOUT,
                Some(cwd),
                &[],
            )
            .await;
            if ok.code == 0 {
                return Some(reference.to_string());
            }
        }
    }
    for candidate in ["origin/main", "origin/master", "main", "master"] {
        let verify_arg = format!("{candidate}^{{commit}}");
        let ok = run_git(
            project,
            &["rev-parse", "--verify", "--quiet", verify_arg.as_str()],
            GIT_TIMEOUT,
            Some(cwd),
            &[],
        )
        .await;
        if ok.code == 0 {
            return Some(candidate.to_string());
        }
    }
    None
}

pub async fn intersect_hashes(
    project: &Project,
    cwd: &Path,
    page_hashes: &BTreeSet<String>,
    args: &[&str],
) -> BTreeSet<String> {
    let result = run_git(project, args, GIT_TIMEOUT, Some(cwd), &[]).await;
    let mut set = BTreeSet::new();
    if result.code != 0 {
        return set;
    }
    for line in result.stdout.split('\n') {
        let hash = line.trim();
        if page_hashes.contains(hash) {
            set.insert(hash.to_string());
        }
    }
    set
}

pub fn pick_branch(
    hash: &str,
    map: &BTreeMap<String, BTreeSet<String>>,
    head_branch: Option<&str>,
) -> Option<String> {
    let mut candidates: Vec<&String> = map
        .iter()
        .filter(|(_, hashes)| hashes.contains(hash))
        .map(|(name, _)| name)
        .collect();
    if candidates.is_empty() {
        return None;
    }
    if let Some(head) = head_branch {
        if candidates.iter().any(|name| name.as_str() == head) {
            return Some(head.to_string());
        }
    }
    candidates.sort();
    candidates.first().map(|name| name.to_string())
}

pub async fn attach_graph_marks(project: &Project, entries: &[LogEntry], cwd: &Path) -> Vec<Value> {
    let no_marks = || entries
        .iter()
        .map(|entry| log_entry_json(entry, None))
        .collect::<Vec<Value>>();
    if entries.is_empty() {
        return no_marks();
    }
    let base = match resolve_graph_base(project, cwd).await {
        Some(base) => base,
        None => return no_marks(),
    };
    let page_hashes: BTreeSet<String> = entries
        .iter()
        .map(|entry| entry.hash.clone())
        .collect();
    let refs = run_git(
        project,
        &[
            "for-each-ref",
            "refs/heads",
            "--format=%(refname:short)%09%(upstream:short)%09%(upstream:track,nobracket)",
        ],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    if refs.code != 0 {
        return no_marks();
    }
    let locals: Vec<(String, Option<String>)> = refs
        .stdout
        .split('\n')
        .filter(|line| !line.trim().is_empty())
        .map(|line| {
            let mut parts = line.split('\t');
            let name = parts.next().unwrap_or("").to_string();
            let upstream = parts.next().unwrap_or("").trim().to_string();
            let track = parts.next().unwrap_or("").trim().to_string();
            let upstream = if upstream.is_empty() || track == "gone" {
                None
            } else {
                Some(upstream)
            };
            (name, upstream)
        })
        .collect();
    let head = run_git(
        project,
        &["rev-parse", "--abbrev-ref", "HEAD"],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    let head_branch = if head.code == 0 {
        let name = head.stdout.trim().to_string();
        if name == "HEAD" {
            None
        } else {
            Some(name)
        }
    } else {
        None
    };
    let mut unpushed: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut pushed: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for (name, upstream) in &locals {
        match upstream {
            None => {
                unpushed.insert(
                    name.clone(),
                    intersect_hashes(
                        project,
                        cwd,
                        &page_hashes,
                        &["rev-list", name.as_str(), "--not", base.as_str()],
                    )
                    .await,
                );
            }
            Some(upstream) => {
                let ahead =
                    intersect_hashes(
                        project,
                        cwd,
                        &page_hashes,
                        &["rev-list", name.as_str(), "--not", upstream.as_str()],
                    )
                    .await;
                let on_remote =
                    intersect_hashes(
                        project,
                        cwd,
                        &page_hashes,
                        &["rev-list", upstream.as_str(), "--not", base.as_str()],
                    )
                    .await;
                unpushed.insert(name.clone(), ahead);
                pushed.insert(name.clone(), on_remote);
            }
        }
    }
    let upstream_names: BTreeSet<String> = locals
        .iter()
        .filter_map(|(_, upstream)| upstream.clone())
        .collect();
    let remotes = run_git(
        project,
        &["for-each-ref", "refs/remotes", "--format=%(refname:short)"],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    if remotes.code == 0 {
        let remote_names: Vec<&str> = remotes
            .stdout
            .split('\n')
            .map(str::trim)
            .filter(|name| !name.is_empty() && !name.ends_with("/HEAD"))
            .collect();
        for name in remote_names {
            if name == base.as_str() || upstream_names.contains(name) {
                continue;
            }
            let hashes =
                intersect_hashes(
                    project,
                    cwd,
                    &page_hashes,
                    &["rev-list", name, "--not", base.as_str()],
                )
                .await;
            if !hashes.is_empty() {
                pushed.insert(name.to_string(), hashes);
            }
        }
    }
    let mut marks: BTreeMap<String, (String, bool)> = BTreeMap::new();
    for entry in entries {
        if let Some(branch) = pick_branch(&entry.hash, &unpushed, head_branch.as_deref()) {
            marks.insert(entry.hash.clone(), (branch, false));
            continue;
        }
        if let Some(branch) = pick_branch(&entry.hash, &pushed, head_branch.as_deref()) {
            marks.insert(entry.hash.clone(), (branch, true));
        }
    }
    entries
        .iter()
        .map(|entry| log_entry_json(entry, marks.get(&entry.hash).cloned()))
        .collect()
}