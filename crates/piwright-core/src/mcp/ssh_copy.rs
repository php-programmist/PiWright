use std::path::{Path, PathBuf};

use crate::files::RemoteFs;
use crate::window_state::user_data_dir;

const COPY_ROOT: &str = "ssh-reveal";
const MAX_COPY_BYTES: u64 = 16 * 1024 * 1024;

pub(crate) fn local_path(server_id: &str, remote: &str) -> Result<PathBuf, String> {
    let sanitized: String = server_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect();
    let mut local = user_data_dir().join(COPY_ROOT).join(sanitized);
    for segment in remote.split('/') {
        match segment {
            "" | "." => continue,
            ".." => return Err("Remote path is outside the allowed scope".to_string()),
            other => local.push(other),
        }
    }
    Ok(local)
}

pub(crate) async fn copy_file(fs: &mut dyn RemoteFs, server_id: &str, remote: &str) -> Result<PathBuf, String> {
    let local = local_path(server_id, remote)?;
    reset_local(&local)?;
    if let Some(parent) = local.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let bytes = fs.read(remote).await?;
    std::fs::write(&local, bytes).map_err(|error| error.to_string())?;
    mark_readonly(&local);
    Ok(local)
}

pub(crate) async fn copy_dir(fs: &mut dyn RemoteFs, server_id: &str, remote: &str) -> Result<PathBuf, String> {
    let local = local_path(server_id, remote)?;
    reset_local(&local)?;
    let mut budget = MAX_COPY_BYTES;
    let mut stack = vec![(remote.to_string(), local.clone())];
    while let Some((remote_dir, local_dir)) = stack.pop() {
        std::fs::create_dir_all(&local_dir).map_err(|error| error.to_string())?;
        let entries = fs.list(&remote_dir).await?;
        for entry in entries {
            if entry.name.is_empty()
                || entry.name == "."
                || entry.name == ".."
                || entry.name.contains('/')
                || entry.name.contains('\\')
            {
                continue;
            }
            let child_remote = format!("{}/{}", remote_dir.trim_end_matches('/'), entry.name);
            let child_local = local_dir.join(&entry.name);
            if entry.is_dir {
                stack.push((child_remote, child_local));
                continue;
            }
            budget = budget
                .checked_sub(entry.len)
                .ok_or_else(|| "Remote folder is too large to copy".to_string())?;
            let bytes = fs.read(&child_remote).await?;
            std::fs::write(&child_local, bytes).map_err(|error| error.to_string())?;
            mark_readonly(&child_local);
        }
    }
    Ok(local)
}

fn reset_local(path: &Path) -> Result<(), String> {
    clear_readonly_tree(path);
    if path.is_dir() {
        std::fs::remove_dir_all(path).map_err(|error| error.to_string())?;
    } else if path.exists() {
        std::fs::remove_file(path).map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn clear_readonly_tree(path: &Path) {
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
        return;
    };
    if metadata.permissions().readonly() {
        let mut permissions = metadata.permissions();
        permissions.set_readonly(false);
        let _ = std::fs::set_permissions(path, permissions);
    }
    if metadata.is_dir() {
        if let Ok(entries) = std::fs::read_dir(path) {
            for entry in entries.flatten() {
                clear_readonly_tree(&entry.path());
            }
        }
    }
}

fn mark_readonly(path: &Path) {
    let Ok(metadata) = std::fs::metadata(path) else {
        return;
    };
    let mut permissions = metadata.permissions();
    permissions.set_readonly(true);
    let _ = std::fs::set_permissions(path, permissions);
}
