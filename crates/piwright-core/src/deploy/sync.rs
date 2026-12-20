use std::future::Future;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tokio::sync::broadcast;

use crate::git::exec::{project_of, run_git, Project, GIT_TIMEOUT};
use crate::git::repo::status_parsed;
use crate::pi::ssh::{Auth, SshServer};
use crate::rpc::frames::{ClientFrame, ServerFrame};
use crate::settings::project_key;

use super::service::{join_inside, lookup_server, op_result, resolve_auth, target_plan, write_remote, SftpOps};
use super::{delete_targets, turn_targets, upload_remote, write_targets, TargetPlan};

pub fn journal(
    events: Option<&broadcast::Sender<ServerFrame>>,
    target: &Value,
    op: &str,
    local_path: &str,
    remote_path: &str,
    error: Option<&str>,
    source: &str,
) {
    let Some(events) = events else {
        return;
    };
    let ts = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    let _ = events.send(ServerFrame::Event {
        channel: "deploy:journal".to_string(),
        value: json!({
            "ts": ts,
            "project": target.get("projectLabel").and_then(Value::as_str).unwrap_or(""),
            "target": target.get("name").and_then(Value::as_str).unwrap_or(""),
            "op": op,
            "localPath": local_path,
            "remotePath": remote_path,
            "ok": error.is_none(),
            "error": error,
            "source": source
        }),
    });
}

pub enum Change {
    Upload(String),
    Delete(String),
}

pub fn changes_from_codes(path: &str, index: &str, worktree: &str, untracked: bool, orig: Option<&str>) -> Vec<Change> {
    let mut out = Vec::new();
    if untracked || is_upload(index) || is_upload(worktree) {
        out.push(Change::Upload(path.to_string()));
    }
    if is_delete(index) || is_delete(worktree) {
        out.push(Change::Delete(path.to_string()));
    }
    if let Some(orig) = orig {
        if is_rename(index) || is_rename(worktree) || is_delete(index) || is_delete(worktree) {
            out.push(Change::Delete(orig.to_string()));
        }
    }
    out
}

pub fn changes_from_name_status(text: &str) -> Vec<Change> {
    let mut out = Vec::new();
    for line in text.lines() {
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split('\t');
        let status = parts.next().unwrap_or("");
        let first = parts.next().unwrap_or("");
        let second = parts.next();
        match status.chars().next() {
            Some('D') => out.push(Change::Delete(first.to_string())),
            Some('R') | Some('C') => {
                out.push(Change::Delete(first.to_string()));
                if let Some(next) = second {
                    out.push(Change::Upload(next.to_string()));
                }
            }
            Some('A') | Some('M') | Some('T') => out.push(Change::Upload(first.to_string())),
            _ => {}
        }
    }
    out
}

fn is_upload(code: &str) -> bool {
    matches!(code.chars().next(), Some('M' | 'A' | 'T' | 'R' | 'C' | 'U'))
}

fn is_delete(code: &str) -> bool {
    code.starts_with('D')
}

fn is_rename(code: &str) -> bool {
    matches!(code.chars().next(), Some('R' | 'C'))
}

pub fn plans_for(settings: &Value, project: &Value) -> Vec<(Value, TargetPlan)> {
    let kind = project.get("kind").and_then(Value::as_str).unwrap_or("");
    let dir = project.get("dir").and_then(Value::as_str).unwrap_or("");
    let key = project_key(kind, dir);
    let Some(list) = settings.get("projectDeployTargets").and_then(|v| v.get(&key)).and_then(Value::as_array) else {
        return Vec::new();
    };
    list.iter().filter_map(|value| target_plan(value).map(|plan| (value.clone(), plan))).collect()
}

pub async fn after_files(frame: &ClientFrame, events: &broadcast::Sender<ServerFrame>) {
    let deleted = frame.channel == "files:delete";
    let Some(project) = frame.args.first() else {
        return;
    };
    if project.get("kind").and_then(Value::as_str) == Some("ssh") {
        return;
    }
    let Some(rel) = frame.args.get(1).and_then(Value::as_str) else {
        return;
    };
    let Some(dir) = project.get("dir").and_then(Value::as_str) else {
        return;
    };
    let settings = crate::settings::get();
    let pairs = plans_for(&settings, project);
    let plans: Vec<TargetPlan> = pairs.iter().map(|(_, plan)| plan.clone()).collect();
    let indexes = if deleted { delete_targets(&plans) } else { write_targets(&plans) };
    for index in indexes {
        let (raw, plan) = &pairs[index];
        let mut labeled = raw.clone();
        if let Some(object) = labeled.as_object_mut() {
            object.insert("projectLabel".to_string(), json!(project_label(project)));
        }
        let _ = apply_one(&labeled, plan, dir, rel, deleted, events).await;
    }
}

async fn apply_one(
    target: &Value,
    plan: &TargetPlan,
    dir: &str,
    rel: &str,
    deleted: bool,
    events: &broadcast::Sender<ServerFrame>,
) -> Result<(), String> {
    let Some(remote) = upload_remote(plan, rel) else {
        return Ok(());
    };
    let local = join_inside(Path::new(dir), rel).unwrap_or_else(|_| Path::new(dir).join(rel));
    let local_text = local.to_string_lossy().into_owned();
    let settings = crate::settings::get();
    let server_id = target.get("serverId").and_then(Value::as_str).unwrap_or("");
    let Some(cfg) = lookup_server(&settings, server_id) else {
        journal(Some(events), target, if deleted { "delete" } else { "upload" }, &local_text, &remote, Some("SSH server not found in settings"), "auto");
        return Err("SSH server not found in settings".to_string());
    };
    let auth = match resolve_auth(&cfg, crate::secrets::ssh_secret) {
        Ok(auth) => auth,
        Err(error) => {
            journal(Some(events), target, if deleted { "delete" } else { "upload" }, &local_text, &remote, Some(&error), "auto");
            return Err(error);
        }
    };
    let server = SshServer { host: cfg.host.clone(), port: cfg.port, user: cfg.user.clone() };
    let mut sftp = super::russh_sftp::connect(server, auth).await?;
    let result = if deleted {
        sftp.remove(&remote).await
    } else {
        let bytes = std::fs::read(&local).map_err(|error| error.to_string())?;
        write_remote(&mut sftp, &remote, &bytes).await
    };
    journal(
        Some(events),
        target,
        if deleted { "delete" } else { "upload" },
        &local_text,
        &remote,
        result.as_ref().err().map(String::as_str),
        "auto",
    );
    result
}

pub async fn sync_project<F, Fut, S, Sec>(
    frame: &ClientFrame,
    settings: &Value,
    secret: Sec,
    connect: F,
    events: Option<&broadcast::Sender<ServerFrame>>,
) -> ServerFrame
where
    F: Fn(SshServer, Auth) -> Fut,
    Fut: Future<Output = Result<S, String>>,
    S: SftpOps,
    Sec: Fn(&str, &str) -> Option<String>,
{
    let Some(project) = frame.args.first() else {
        return op_result(frame.id, false, "Invalid request", 0, 0);
    };
    if project.get("kind").and_then(Value::as_str) == Some("ssh") {
        return op_result(frame.id, false, "SSH project has no local folder", 0, 0);
    }
    let Some(git_project) = project_of(std::slice::from_ref(project)) else {
        return op_result(frame.id, false, "Invalid request", 0, 0);
    };
    let pairs = plans_for(settings, project);
    let plans: Vec<TargetPlan> = pairs.iter().map(|(_, plan)| plan.clone()).collect();
    let indexes = turn_targets(&plans);
    if indexes.is_empty() {
        return op_result(frame.id, true, "", 0, 0);
    }
    let changes = match collect_changes(&git_project, frame.channel == "deploy:sync-checkout").await {
        Ok(changes) => changes,
        Err(error) => return op_result(frame.id, false, &error, 0, 0),
    };
    let mut uploaded = 0u64;
    let mut deleted = 0u64;
    let mut first_error: Option<String> = None;
    for index in indexes {
        let (raw, plan) = &pairs[index];
        let mut labeled = raw.clone();
        if let Some(object) = labeled.as_object_mut() {
            object.insert("projectLabel".to_string(), json!(project_label(project)));
        }
        let server_id = raw.get("serverId").and_then(Value::as_str).unwrap_or("");
        let Some(cfg) = lookup_server(settings, server_id) else {
            first_error.get_or_insert_with(|| "SSH server not found in settings".to_string());
            continue;
        };
        let auth = match resolve_auth(&cfg, &secret) {
            Ok(auth) => auth,
            Err(error) => {
                first_error.get_or_insert(error);
                continue;
            }
        };
        let server = SshServer { host: cfg.host.clone(), port: cfg.port, user: cfg.user.clone() };
        let mut sftp = match connect(server, auth).await {
            Ok(sftp) => sftp,
            Err(error) => {
                first_error.get_or_insert(error);
                continue;
            }
        };
        for change in &changes {
            let (op, rel, delete) = match change {
                Change::Upload(rel) => ("upload", rel.as_str(), false),
                Change::Delete(rel) => ("delete", rel.as_str(), true),
            };
            if delete && !plan.delete_remote {
                continue;
            }
            let Some(remote) = upload_remote(plan, rel) else {
                continue;
            };
            let local = join_inside(Path::new(&git_project.dir), rel).unwrap_or_else(|_| Path::new(&git_project.dir).join(rel));
            let result = if delete {
                sftp.remove(&remote).await
            } else {
                match std::fs::read(&local) {
                    Ok(bytes) => write_remote(&mut sftp, &remote, &bytes).await,
                    Err(error) => Err(error.to_string()),
                }
            };
            journal(events, &labeled, op, &local.to_string_lossy(), &remote, result.as_ref().err().map(String::as_str), "auto");
            match result {
                Ok(()) => {
                    if delete {
                        deleted += 1;
                    } else {
                        uploaded += 1;
                    }
                }
                Err(error) => {
                    first_error.get_or_insert(error);
                }
            }
        }
    }
    match first_error {
        Some(error) => op_result(frame.id, false, &error, uploaded, deleted),
        None => op_result(frame.id, true, "", uploaded, deleted),
    }
}

async fn collect_changes(project: &Project, checkout: bool) -> Result<Vec<Change>, String> {
    let mut changes = Vec::new();
    if checkout {
        let diff = run_git(project, &["diff", "--name-status", "HEAD@{1}", "HEAD"], GIT_TIMEOUT, Some(Path::new(&project.dir)), &[]).await;
        if diff.code != 0 && !diff.stderr.contains("unknown revision") {
            return Err(crate::git::exec::error_of(&diff, "diff"));
        }
        if diff.code == 0 {
            changes.extend(changes_from_name_status(&diff.stdout));
        }
    }
    let mut repos = vec![None];
    for name in crate::git::exec::nested_repos(project).await {
        repos.push(Some(name));
    }
    let mut saw = false;
    let mut last_error = None;
    for repo in &repos {
        match status_parsed(project, repo.as_deref()).await {
            Ok(status) => {
                saw = true;
                for entry in &status.entries {
                    changes.extend(changes_from_codes(
                        &entry.path,
                        &entry.index,
                        &entry.worktree,
                        entry.untracked,
                        entry.orig_path.as_deref(),
                    ));
                }
            }
            Err(error) => last_error = Some(error),
        }
    }
    if !saw {
        if let Some(error) = last_error {
            return Err(error);
        }
    }
    Ok(changes)
}

pub(super) fn project_label(project: &Value) -> String {
    if let Some(name) = project.get("name").and_then(Value::as_str).filter(|name| !name.is_empty()) {
        return name.to_string();
    }
    project
        .get("dir")
        .and_then(Value::as_str)
        .and_then(|dir| Path::new(dir).file_name().and_then(|name| name.to_str()))
        .unwrap_or("")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_uploads_modified_and_deletes_removed_plus_rename_orig() {
        let mut changes = Vec::new();
        changes.extend(changes_from_codes("a.txt", "M", ".", false, None));
        changes.extend(changes_from_codes("gone.txt", "D", ".", false, None));
        changes.extend(changes_from_codes("new.txt", "R", ".", false, Some("old.txt")));
        changes.extend(changes_from_codes("fresh.txt", ".", ".", true, None));
        assert!(matches!(&changes[0], Change::Upload(path) if path == "a.txt"));
        assert!(matches!(&changes[1], Change::Delete(path) if path == "gone.txt"));
        assert!(matches!(&changes[2], Change::Upload(path) if path == "new.txt"));
        assert!(matches!(&changes[3], Change::Delete(path) if path == "old.txt"));
        assert!(matches!(&changes[4], Change::Upload(path) if path == "fresh.txt"));
    }

    #[test]
    fn name_status_rename_uploads_new_and_deletes_old() {
        let changes = changes_from_name_status("M\ta.txt\nD\tgone.txt\nR100\told.txt\tnew.txt\n");
        assert!(matches!(&changes[0], Change::Upload(path) if path == "a.txt"));
        assert!(matches!(&changes[1], Change::Delete(path) if path == "gone.txt"));
        assert!(matches!(&changes[2], Change::Delete(path) if path == "old.txt"));
        assert!(matches!(&changes[3], Change::Upload(path) if path == "new.txt"));
    }
}
