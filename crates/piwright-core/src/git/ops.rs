use std::path::Path;
use std::path::PathBuf;

use crate::git::exec::{build_wsl_unc, error_of, nested_repos, run_git, wsl_distro, wsl_unc_to_posix, GIT_TIMEOUT, Project};

pub async fn smart_checkout(project: &Project, name: &str, cwd: &Path) -> Result<(), String> {
    let head = run_git(
        project,
        &["rev-parse", "--abbrev-ref", "HEAD"],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    let original = if head.code == 0 {
        head.stdout.trim().to_string()
    } else {
        String::new()
    };
    let stash_msg = format!("PiWright: before checkout {name}");
    let stash = run_git(
        project,
        &["stash", "push", "--include-untracked", "-m", stash_msg.as_str()],
        GIT_TIMEOUT,
        Some(cwd),
        &[],
    )
    .await;
    if stash.code != 0 {
        return Err(error_of(&stash, "stash"));
    }
    let stashed = !stash.stdout.contains("No local changes to save");
    let checkout = run_git(project, &["checkout", name], GIT_TIMEOUT, Some(cwd), &[]).await;
    if checkout.code != 0 {
        if stashed {
            run_git(project, &["stash", "pop"], GIT_TIMEOUT, Some(cwd), &[]).await;
        }
        return Err(error_of(&checkout, "checkout"));
    }
    if !stashed {
        return Ok(());
    }
    let pop = run_git(project, &["stash", "pop"], GIT_TIMEOUT, Some(cwd), &[]).await;
    if pop.code == 0 {
        return Ok(());
    }
    if original.is_empty() {
        return Err(format!(
            "Checkout of '{name}' succeeded, but restoring the stashed changes failed, they are kept in stash."
        ));
    }
    run_git(project, &["checkout", "-f", original.as_str()], GIT_TIMEOUT, Some(cwd), &[]).await;
    let back = run_git(project, &["stash", "pop"], GIT_TIMEOUT, Some(cwd), &[]).await;
    if back.code == 0 {
        return Err(format!(
            "Checkout of '{name}' aborted: the stashed changes conflict with it, the original branch was restored."
        ));
    }
    let rescue = run_git(project, &["checkout", "stash@{0}", "--", "."], GIT_TIMEOUT, Some(cwd), &[]).await;
    if rescue.code == 0 {
        run_git(project, &["stash", "drop"], GIT_TIMEOUT, Some(cwd), &[]).await;
    }
    Err(format!(
        "Checkout of '{name}' aborted: the stashed changes conflict with it, the original branch was restored."
    ))
}

pub fn validate_worktree_name(name: &str) -> bool {
    let mut chars = name.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
}

pub fn worktree_path_for(root: &str, name: &str) -> String {
    format!("{}/.pi/worktrees/{name}", root.trim_end_matches('/'))
}

pub fn has_worktree_named(porcelain: &str, name: &str) -> bool {
    porcelain
        .split('\n')
        .filter(|line| line.starts_with("worktree "))
        .map(|line| line["worktree ".len()..].trim().trim_end_matches('/'))
        .any(|path| path.ends_with(&format!("/.pi/worktrees/{name}")))
}

pub async fn worktree_merge_base(project: &Project) -> Result<(), String> {
    let Some((root, _name)) = split_worktree_host_dir(&project.dir) else {
        return Ok(());
    };
    let branch = run_git(project, &["branch", "--show-current"], GIT_TIMEOUT, Some(Path::new(&root)), &[]).await;
    if branch.code != 0 {
        return Err(error_of(&branch, "branch"));
    }
    let base = branch.stdout.trim();
    if base.is_empty() {
        return Err("Base branch not found (detached HEAD in the root checkout?)".to_string());
    }
    let worktree = Path::new(&project.dir);
    let merge = run_git(project, &["merge", "--no-edit", base], GIT_TIMEOUT, Some(worktree), &[]).await;
    if merge.code != 0 {
        run_git(project, &["merge", "--abort"], GIT_TIMEOUT, Some(worktree), &[]).await;
        return Err(error_of(&merge, "merge"));
    }
    Ok(())
}

pub fn split_worktree_host_dir(dir: &str) -> Option<(String, String)> {
    let normalized = dir.replace('\\', "/");
    let normalized = normalized.trim_end_matches('/');
    let marker = "/.pi/worktrees/";
    let index = normalized.rfind(marker)?;
    let name = &normalized[index + marker.len()..];
    if name.is_empty() || name.contains('/') {
        return None;
    }
    let root = &normalized[..normalized.len() - (marker.len() + name.len())];
    Some((root.to_string(), name.to_string()))
}

pub fn is_uncommitted_changes_error(message: &str) -> bool {
    let lower = message.to_lowercase();
    lower.contains("contains modified or untracked files") || lower.contains("use --force")
}

pub async fn worktree_host_dir(project: &Project, backend_path: &str) -> String {
    if project.kind != "wsl" {
        return backend_path.to_string();
    }
    match wsl_distro() {
        Some(distro) => build_wsl_unc(&distro, backend_path),
        None => backend_path.to_string(),
    }
}

pub async fn conflict_state(project: &Project) -> (String, Option<String>) {
    let mut dirs: Vec<(String, Option<String>)> = vec![(project.dir.clone(), None)];
    for name in nested_repos(project).await {
        let root = Path::new(&project.dir).join(&name);
        dirs.push((root.to_string_lossy().into_owned(), Some(root.to_string_lossy().into_owned())));
    }
    for (dir, repo_root) in dirs {
        let git_dir = run_git(project, &["rev-parse", "--git-dir"], GIT_TIMEOUT, Some(Path::new(&dir)), &[]).await;
        if git_dir.code != 0 {
            continue;
        }
        let git_dir_path = git_dir.stdout.trim().trim_end_matches('/');
        if !git_dir_path.is_empty() {
            let rebase_merge = format!("{git_dir_path}/rebase-merge");
            if repo_path_exists(project, &dir, &rebase_merge, true).await {
                return ("rebase".to_string(), repo_root);
            }
            let rebase_apply = format!("{git_dir_path}/rebase-apply");
            if repo_path_exists(project, &dir, &rebase_apply, true).await {
                return ("rebase".to_string(), repo_root);
            }
            let merge_head = format!("{git_dir_path}/MERGE_HEAD");
            if repo_path_exists(project, &dir, &merge_head, false).await {
                return ("merge".to_string(), repo_root);
            }
        }
    }
    ("none".to_string(), None)
}

pub async fn repo_path_exists(project: &Project, dir: &str, git_path: &str, want_dir: bool) -> bool {
    match project.kind.as_str() {
        "wsl" => {
            let distro = match wsl_distro() {
                Some(distro) => distro,
                None => return false,
            };
            let posix_dir = match wsl_unc_to_posix(dir) {
                Some(posix) => posix,
                None => return false,
            };
            let base = if posix_dir.ends_with('/') {
                posix_dir
            } else {
                format!("{posix_dir}/")
            };
            let absolute = if git_path.starts_with('/') {
                git_path.to_string()
            } else {
                format!("{base}{git_path}")
            };
            let host = build_wsl_unc(&distro, &absolute);
            let host = Path::new(&host);
            if want_dir {
                host.is_dir()
            } else {
                host.is_file()
            }
        }
        _ => {
            let path = if Path::new(git_path).is_absolute() {
                PathBuf::from(git_path)
            } else {
                Path::new(dir).join(git_path)
            };
            if want_dir {
                path.is_dir()
            } else {
                path.is_file()
            }
        }
    }
}