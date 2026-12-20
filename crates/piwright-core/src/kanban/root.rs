use std::collections::HashMap;
use std::collections::HashSet;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

use crate::git::exec::{build_wsl_unc, run_git, wsl_cwd_for, wsl_distro, Project, GIT_TIMEOUT, SSH_ERROR};

static ROOT_CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
static MIGRATED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn root_cache() -> std::sync::MutexGuard<'static, HashMap<String, String>> {
    ROOT_CACHE.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap()
}

fn migrated() -> std::sync::MutexGuard<'static, HashSet<String>> {
    MIGRATED.get_or_init(|| Mutex::new(HashSet::new())).lock().unwrap()
}

pub fn boards_dir(root: &str) -> std::path::PathBuf {
    Path::new(root).join(".piwright").join("kanban")
}

pub async fn kanban_root(project: &Project) -> Result<String, String> {
    if project.kind == "ssh" {
        return Err(SSH_ERROR.to_string());
    }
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
            _ => native_root(&project.dir, &out),
        }
    } else {
        project.dir.clone()
    };
    root_cache().insert(key, root.clone());
    migrate_legacy(&root);
    Ok(root)
}

fn native_root(dir: &str, common_dir: &str) -> String {
    let joined = Path::new(dir).join(common_dir);
    match joined.parent() {
        Some(parent) => parent.to_string_lossy().to_string(),
        None => dir.to_string(),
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

fn migrate_legacy(root: &str) {
    let root_path = Path::new(root);
    if migrated().contains(root) {
        return;
    }
    let from = root_path.join(".pi").join("kanban");
    if !from.exists() {
        migrated().insert(root.to_string());
        return;
    }
    let to = root_path.join(".piwright").join("kanban");
    let result: std::io::Result<()> = (|| {
        if to.exists() {
            merge_dir(&from, &to)?;
        } else {
            std::fs::create_dir_all(root_path.join(".piwright"))?;
            std::fs::rename(&from, &to)?;
        }
        let pi = root_path.join(".pi");
        if pi.read_dir().map(|entries| entries.count()).unwrap_or(0) == 0 {
            let _ = std::fs::remove_dir(&pi);
        }
        Ok(())
    })();
    if result.is_ok() {
        migrated().insert(root.to_string());
    }
}

fn merge_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let src = entry.path();
        let dst = to.join(entry.file_name());
        if !dst.exists() {
            std::fs::rename(&src, &dst)?;
        } else if src.is_dir() {
            merge_dir(&src, &dst)?;
        }
    }
    if std::fs::read_dir(from)?.count() == 0 {
        let _ = std::fs::remove_dir(from);
    }
    Ok(())
}