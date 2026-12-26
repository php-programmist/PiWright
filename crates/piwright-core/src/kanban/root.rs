use std::collections::HashMap;
use std::collections::HashSet;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

use crate::git::exec::{build_wsl_unc, run_git, wsl_cwd_for, wsl_distro, Project, GIT_TIMEOUT};
use crate::project_fs::ProjectFs;

static ROOT_CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
static MIGRATED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn root_cache() -> std::sync::MutexGuard<'static, HashMap<String, String>> {
    ROOT_CACHE.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap()
}

fn migrated() -> std::sync::MutexGuard<'static, HashSet<String>> {
    MIGRATED.get_or_init(|| Mutex::new(HashSet::new())).lock().unwrap()
}

pub fn boards_dir(fs: &ProjectFs, root: &str) -> String {
    fs.join(&fs.join(root, ".piwright"), "kanban")
}

pub async fn kanban_root(project: &Project, fs: &mut ProjectFs) -> Result<String, String> {
    let key = format!("{}:{}", project.kind, project.dir);
    if let Some(root) = root_cache().get(&key).cloned() {
        return Ok(root);
    }
    let cwd = match project.kind.as_str() {
        "wsl" => None,
        _ => Some(std::path::Path::new(&project.dir)),
    };
    let result = run_git(project, &["rev-parse", "--git-common-dir"], GIT_TIMEOUT, cwd, &[]).await;
    let out = result.stdout.trim().to_string();
    let root = if result.code == 0 && !out.is_empty() {
        match project.kind.as_str() {
            "wsl" => wsl_root(project, &out).unwrap_or_else(|| project.dir.clone()),
            "ssh" => ssh_root(project, &out),
            _ => native_root(&project.dir, &out),
        }
    } else {
        project.dir.clone()
    };
    root_cache().insert(key, root.clone());
    migrate_legacy(fs, &root).await;
    Ok(root)
}

fn native_root(dir: &str, common_dir: &str) -> String {
    let joined = Path::new(dir).join(common_dir);
    match joined.parent() {
        Some(parent) => parent.to_string_lossy().to_string(),
        None => dir.to_string(),
    }
}

fn ssh_root(project: &Project, common_dir: &str) -> String {
    let common = if common_dir.starts_with('/') {
        normalize_posix(common_dir)
    } else {
        normalize_posix(&format!(
            "{}/{}",
            project.dir.replace('\\', "/").trim_end_matches('/'),
            common_dir
        ))
    };
    match common.rfind('/') {
        Some(index) if index > 0 => common[..index].to_string(),
        Some(_) => "/".to_string(),
        None => project.dir.clone(),
    }
}

fn wsl_root(project: &Project, common_dir: &str) -> Option<String> {
    let distro = wsl_distro()?;
    let cwd = wsl_cwd_for(&distro, &project.dir)?;
    let common = if common_dir.starts_with('/') {
        normalize_posix(common_dir)
    } else {
        normalize_posix(&format!("{}/{common_dir}", cwd.trim_end_matches('/')))
    };
    let parent = match common.rfind('/') {
        Some(index) if index > 0 => common[..index].to_string(),
        Some(_) => "/".to_string(),
        None => ".".to_string(),
    };
    Some(build_wsl_unc(&distro, &parent))
}

fn normalize_posix(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    format!("/{}", parts.join("/"))
}

async fn migrate_legacy(fs: &mut ProjectFs, root: &str) {
    if migrated().contains(root) {
        return;
    }
    let from = fs.join(&fs.join(root, ".pi"), "kanban");
    if !fs.exists(&from).await {
        migrated().insert(root.to_string());
        return;
    }
    let to = boards_dir(fs, root);
    let moved = if fs.exists(&to).await {
        merge_dir(fs, &from, &to).await.is_ok()
    } else {
        fs.mkdir_p(&fs.join(root, ".piwright")).await.is_ok() && fs.rename(&from, &to).await.is_ok()
    };
    if moved {
        let pi = fs.join(root, ".pi");
        if fs.list(&pi).await.map(|entries| entries.is_empty()).unwrap_or(false) {
            let _ = fs.remove(&pi).await;
        }
        migrated().insert(root.to_string());
    }
}

async fn merge_dir(fs: &mut ProjectFs, from: &str, to: &str) -> Result<(), String> {
    for entry in fs.list(from).await? {
        let src = fs.join(from, &entry.name);
        let dst = fs.join(to, &entry.name);
        if !fs.exists(&dst).await {
            fs.rename(&src, &dst).await?;
        } else if entry.is_dir {
            Box::pin(merge_dir(fs, &src, &dst)).await?;
        }
    }
    if fs.list(from).await?.is_empty() {
        let _ = fs.remove(from).await;
    }
    Ok(())
}
