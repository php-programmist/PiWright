use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde_json::{json, Value};
use tokio::sync::broadcast;

use crate::pi::ssh::{Auth, SshServer};
use crate::rpc::frames::ServerFrame;
use crate::settings::project_key;

use super::echo;
use super::service::{epoch_millis, join_inside, join_remote, open_target, target_entry, target_plan, value_frame, write_remote, SftpOps};
use super::{is_deploy_excluded, map_deploy_path, TargetPlan};

pub async fn apply<F, Fut, S, Sec>(
    id: u64,
    args: &[Value],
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
    let (Some(project), Some(target), Some(root_rel)) = (args.first(), args.get(1), args.get(2).and_then(Value::as_str)) else {
        return failure_frame(id, "Invalid request");
    };
    let Some(items) = args.get(3).and_then(Value::as_array) else {
        return failure_frame(id, "Invalid request");
    };
    if !project.is_object() || target_entry(target).is_none() || !items.iter().all(valid_item) {
        return failure_frame(id, "Invalid request");
    }
    let Some(plan) = target_plan(target) else {
        return failure_frame(id, "Invalid request");
    };
    let dir = project.get("dir").and_then(Value::as_str).unwrap_or("");
    if map_deploy_path(&plan.mappings, root_rel).is_none() {
        return failure_frame(id, "Path is outside deploy mappings");
    }
    if !root_rel.is_empty() && join_inside(Path::new(dir), root_rel).is_err() {
        return failure_frame(id, "Path is outside project directory");
    }
    let mut sftp = match open_target(target, settings, secret, connect).await {
        Ok(sftp) => sftp,
        Err(error) => return failure_frame(id, &error),
    };
    let key = project_key(project.get("kind").and_then(Value::as_str).unwrap_or(""), dir);
    let mut labeled = target.clone();
    if let Some(object) = labeled.as_object_mut() {
        object.insert("projectLabel".to_string(), json!(super::sync::project_label(project)));
    }
    let mut uploaded = 0u64;
    let mut downloaded = 0u64;
    let mut deleted_remote = 0u64;
    let mut deleted_local = 0u64;
    let mut failures: Vec<String> = Vec::new();
    for item in items {
        let path = item.get("path").and_then(Value::as_str).unwrap_or("");
        let op = item.get("op").and_then(Value::as_str).unwrap_or("");
        if op == "none" {
            continue;
        }
        let within_root = root_rel.is_empty() || path == root_rel || path.starts_with(&format!("{root_rel}/"));
        let remote = map_deploy_path(&plan.mappings, path);
        if !within_root || remote.is_none() {
            failures.push(format!("{path}: path is outside the compared root or deploy mappings"));
            continue;
        }
        if is_deploy_excluded(plan.exclusions.as_deref(), path) {
            failures.push(format!("{path}: path is excluded from sync"));
            continue;
        }
        let remote = remote.unwrap();
        let abs = match join_inside(Path::new(dir), path) {
            Ok(path) => path,
            Err(error) => {
                failures.push(format!("{path}: {error}"));
                continue;
            }
        };
        let result = match op {
            "upload" => upload_item(&mut sftp, &plan, &labeled, events, &key, path, &remote, &abs).await,
            "download" => download_item(&mut sftp, &plan, &labeled, events, &key, path, &remote, &abs).await,
            "delete-remote" => delete_remote_item(&mut sftp, &labeled, events, &abs, &remote).await,
            "delete-local" => delete_local_item(&abs),
            _ => unreachable!(),
        };
        match result {
            Ok(()) => match op {
                "upload" => uploaded += 1,
                "download" => downloaded += 1,
                "delete-remote" => deleted_remote += 1,
                _ => deleted_local += 1,
            },
            Err(error) => failures.push(format!("{path}: {error}")),
        }
    }
    let ok = failures.is_empty();
    let error = if ok {
        Value::Null
    } else {
        json!(format!("{} operation(s) failed", failures.len()))
    };
    value_frame(
        id,
        json!({
            "ok": ok,
            "error": error,
            "uploaded": uploaded,
            "downloaded": downloaded,
            "deletedRemote": deleted_remote,
            "deletedLocal": deleted_local,
            "failures": failures,
        }),
    )
}

fn valid_item(item: &Value) -> bool {
    item.get("path").and_then(Value::as_str).is_some_and(|path| !path.is_empty())
        && matches!(
            item.get("op").and_then(Value::as_str),
            Some("upload") | Some("download") | Some("delete-remote") | Some("delete-local") | Some("none")
        )
}

fn failure_frame(id: u64, error: &str) -> ServerFrame {
    value_frame(
        id,
        json!({
            "ok": false,
            "error": error,
            "uploaded": 0,
            "downloaded": 0,
            "deletedRemote": 0,
            "deletedLocal": 0,
            "failures": [],
        }),
    )
}

async fn upload_item<S: SftpOps>(
    sftp: &mut S,
    plan: &TargetPlan,
    labeled: &Value,
    events: Option<&broadcast::Sender<ServerFrame>>,
    key: &str,
    rel: &str,
    remote: &str,
    abs: &Path,
) -> Result<(), String> {
    let meta = std::fs::metadata(abs).map_err(|error| error.to_string())?;
    if !meta.is_dir() {
        let bytes = std::fs::read(abs);
        let result: Result<(), String> = match bytes {
            Ok(bytes) => write_remote(sftp, remote, &bytes).await,
            Err(error) => Err(error.to_string()),
        };
        journal_op(events, labeled, "upload", abs, remote, &result);
        result?;
        note_echo(key, rel, abs);
        return Ok(());
    }
    sftp.mkdir_p(remote).await?;
    let mut stack: Vec<(PathBuf, String, String)> = vec![(abs.to_path_buf(), rel.to_string(), remote.to_string())];
    while let Some((dir, rel_prefix, remote_prefix)) = stack.pop() {
        let entries = std::fs::read_dir(&dir).map_err(|error| error.to_string())?;
        for entry in entries {
            let entry = entry.map_err(|error| error.to_string())?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let child_rel = format!("{rel_prefix}/{name}");
            if is_deploy_excluded(plan.exclusions.as_deref(), &child_rel) {
                continue;
            }
            let child_abs = dir.join(&name);
            let child_remote = join_remote(&remote_prefix, &name);
            let child_meta = std::fs::metadata(&child_abs).map_err(|error| error.to_string())?;
            if child_meta.is_dir() {
                sftp.mkdir_p(&child_remote).await?;
                stack.push((child_abs, child_rel, child_remote));
            } else {
                let bytes = std::fs::read(&child_abs);
                let result: Result<(), String> = match bytes {
                    Ok(bytes) => write_remote(sftp, &child_remote, &bytes).await,
                    Err(error) => Err(error.to_string()),
                };
                journal_op(events, labeled, "upload", &child_abs, &child_remote, &result);
                result?;
                note_echo(key, &child_rel, &child_abs);
            }
        }
    }
    Ok(())
}

async fn download_item<S: SftpOps>(
    sftp: &mut S,
    plan: &TargetPlan,
    labeled: &Value,
    events: Option<&broadcast::Sender<ServerFrame>>,
    key: &str,
    rel: &str,
    remote: &str,
    abs: &Path,
) -> Result<(), String> {
    if sftp.is_dir(remote).await? {
        std::fs::create_dir_all(abs).map_err(|error| error.to_string())?;
        let mut stack: Vec<(String, String, PathBuf)> = vec![(remote.to_string(), rel.to_string(), abs.to_path_buf())];
        while let Some((dir, rel_prefix, local_dir)) = stack.pop() {
            let entries = sftp.read_dir_meta(&dir).await?;
            for entry in entries {
                let child_rel = format!("{rel_prefix}/{}", entry.name);
                if is_deploy_excluded(plan.exclusions.as_deref(), &child_rel) {
                    continue;
                }
                let child_remote = join_remote(&dir, &entry.name);
                let child_local = local_dir.join(&entry.name);
                if entry.is_dir {
                    std::fs::create_dir_all(&child_local).map_err(|error| error.to_string())?;
                    stack.push((child_remote, child_rel, child_local));
                } else {
                    let result = sftp.read_file(&child_remote).await.and_then(|bytes| write_local(&child_local, &bytes));
                    journal_op(events, labeled, "download", &child_local, &child_remote, &result);
                    result?;
                    note_echo(key, &child_rel, &child_local);
                }
            }
        }
        return Ok(());
    }
    let result = sftp.read_file(remote).await.and_then(|bytes| write_local(abs, &bytes));
    journal_op(events, labeled, "download", abs, remote, &result);
    result?;
    note_echo(key, rel, abs);
    Ok(())
}

async fn delete_remote_item<S: SftpOps>(
    sftp: &mut S,
    labeled: &Value,
    events: Option<&broadcast::Sender<ServerFrame>>,
    abs: &Path,
    remote: &str,
) -> Result<(), String> {
    let result = sftp.remove_tree(remote).await;
    journal_op(events, labeled, "delete", abs, remote, &result);
    result
}

fn delete_local_item(abs: &Path) -> Result<(), String> {
    match std::fs::remove_file(abs) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => match std::fs::remove_dir_all(abs) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.to_string()),
        },
    }
}

pub(super) fn write_local(abs: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = abs.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    std::fs::write(abs, bytes).map_err(|error| error.to_string())
}

pub(super) fn note_echo(key: &str, rel: &str, abs: &Path) {
    if let Ok(meta) = std::fs::metadata(abs) {
        echo::note(key, rel, epoch_millis(meta.modified().unwrap_or(SystemTime::UNIX_EPOCH)), meta.len());
    }
}

fn journal_op(
    events: Option<&broadcast::Sender<ServerFrame>>,
    labeled: &Value,
    op: &str,
    local: &Path,
    remote: &str,
    result: &Result<(), String>,
) {
    super::sync::journal(
        events,
        labeled,
        op,
        &local.to_string_lossy(),
        remote,
        result.as_ref().err().map(String::as_str),
        "manual",
    );
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};

    use serde_json::{json, Value};

    use crate::rpc::frames::{ClientFrame, ServerFrame};

    use super::super::service::{invoke_with, RemoteDirEntry, RemoteStat};
    use super::{echo, epoch_millis, project_key, SftpOps};

    #[derive(Clone, Default)]
    struct ApplyState {
        puts: Vec<(String, Vec<u8>)>,
        mkdirs: Vec<String>,
    }

    #[derive(Clone)]
    struct ApplyFake {
        state: Arc<Mutex<ApplyState>>,
        files: Vec<(String, Vec<u8>)>,
        dirs: Vec<String>,
    }

    impl SftpOps for ApplyFake {
        async fn is_dir(&mut self, path: &str) -> Result<bool, String> {
            Ok(self.dirs.iter().any(|dir| dir == path))
        }
        async fn mkdir_p(&mut self, path: &str) -> Result<(), String> {
            self.state.lock().expect("state").mkdirs.push(path.to_string());
            Ok(())
        }
        async fn put(&mut self, path: &str, bytes: &[u8]) -> Result<(), String> {
            self.state.lock().expect("state").puts.push((path.to_string(), bytes.to_vec()));
            Ok(())
        }
        async fn remove(&mut self, _path: &str) -> Result<(), String> {
            Ok(())
        }
        async fn remove_tree(&mut self, _path: &str) -> Result<(), String> {
            Ok(())
        }
        async fn list_dir(&mut self, _path: &str) -> Result<Vec<(String, bool)>, String> {
            Ok(Vec::new())
        }
        async fn read_file(&mut self, path: &str) -> Result<Vec<u8>, String> {
            self.files
                .iter()
                .find(|(name, _)| name == path)
                .map(|(_, bytes)| bytes.clone())
                .ok_or_else(|| format!("missing file: {path}"))
        }
        async fn file_size(&mut self, path: &str) -> Result<u64, String> {
            self.files
                .iter()
                .find(|(name, _)| name == path)
                .map(|(_, bytes)| bytes.len() as u64)
                .ok_or_else(|| format!("missing file: {path}"))
        }
        async fn chmod(&mut self, _path: &str, _mode: u32) -> Result<(), String> {
            Ok(())
        }
        async fn rename(&mut self, _from: &str, _to: &str) -> Result<(), String> {
            Ok(())
        }
        async fn stat(&mut self, path: &str) -> Result<RemoteStat, String> {
            self.files
                .iter()
                .find(|(name, _)| name == path)
                .map(|(_, bytes)| RemoteStat { is_dir: false, size: bytes.len() as u64, mtime_ms: 0, mode: 0 })
                .ok_or_else(|| format!("missing stat: {path}"))
        }
        async fn read_dir_meta(&mut self, _path: &str) -> Result<Vec<RemoteDirEntry>, String> {
            Ok(Vec::new())
        }
        async fn canonicalize(&mut self, path: &str) -> Result<String, String> {
            Err(format!("missing realpath: {path}"))
        }
    }

    fn apply_temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pwr-apply-{tag}-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).expect("apply temp dir");
        dir
    }

    fn apply_project(dir: &Path) -> Value {
        json!({ "kind": "local", "name": "p", "dir": dir.to_string_lossy() })
    }

    fn apply_target() -> Value {
        json!({
            "id": "",
            "serverId": "s1",
            "name": "t",
            "deployMode": "off",
            "watchMode": "watcher",
            "deleteRemote": false,
            "mappings": [{ "local": "", "remote": "/var/www" }]
        })
    }

    fn secret_password(id: &str, field: &str) -> Option<String> {
        if id == "s1" && field == "password" { Some("pw".to_string()) } else { None }
    }

    fn password_settings() -> Value {
        json!({
            "sshServers": [{ "id": "s1", "host": "example", "port": 22, "user": "me", "auth": "password" }]
        })
    }

    fn apply_value(reply: &ServerFrame) -> Value {
        match reply {
            ServerFrame::Result { ok: true, value: Some(value), .. } => value.clone(),
            other => panic!("unexpected {other:?}"),
        }
    }

    async fn run_apply(items: Vec<Value>, root_rel: &str, dir: &Path, fake: ApplyFake) -> Value {
        let frame = ClientFrame {
            t: "invoke".to_string(),
            id: 7,
            channel: "deploy:sync-apply".to_string(),
            args: vec![apply_project(dir), apply_target(), json!(root_rel), json!(items)],
        };
        let reply = invoke_with(
            &frame,
            &password_settings(),
            secret_password,
            move |_server, _auth| {
                let fake = fake.clone();
                async move { Ok(fake) }
            },
            None,
        )
        .await;
        apply_value(&reply)
    }

    #[tokio::test]
    async fn upload_file_counts_once_and_puts_bytes() {
        let dir = apply_temp("upload");
        std::fs::write(dir.join("a.txt"), b"hello").expect("write a");
        let state = Arc::new(Mutex::new(ApplyState::default()));
        let value = run_apply(
            vec![json!({ "path": "a.txt", "op": "upload" })],
            "",
            &dir,
            ApplyFake { state: state.clone(), files: Vec::new(), dirs: Vec::new() },
        )
        .await;
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
        assert_eq!(value.get("uploaded").and_then(Value::as_u64), Some(1));
        assert_eq!(value.get("failures").and_then(Value::as_array).map(|items| items.len()), Some(0));
        let state = state.lock().expect("state");
        assert_eq!(state.puts, vec![("/var/www/a.txt".to_string(), b"hello".to_vec())]);
        assert!(state.mkdirs.iter().any(|mkdir| mkdir == "/var/www"));
    }

    #[tokio::test]
    async fn bad_item_does_not_stop_later_upload() {
        let dir = apply_temp("batch");
        std::fs::write(dir.join("a.txt"), b"hello").expect("write a");
        let items = vec![
            json!({ "path": "missing.txt", "op": "upload" }),
            json!({ "path": "a.txt", "op": "upload" }),
        ];
        let value = run_apply(items, "", &dir, ApplyFake { state: Arc::new(Mutex::new(ApplyState::default())), files: Vec::new(), dirs: Vec::new() }).await;
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(value.get("ok").and_then(Value::as_bool), Some(false));
        assert_eq!(value.get("error").and_then(Value::as_str), Some("1 operation(s) failed"));
        assert_eq!(value.get("uploaded").and_then(Value::as_u64), Some(1));
        let failures = value.get("failures").and_then(Value::as_array).expect("failures");
        assert_eq!(failures.len(), 1);
        assert!(failures[0].as_str().unwrap_or("").starts_with("missing.txt: "));
    }

    #[tokio::test]
    async fn none_is_skipped() {
        let dir = apply_temp("none");
        let state = Arc::new(Mutex::new(ApplyState::default()));
        let value = run_apply(
            vec![json!({ "path": "a.txt", "op": "none" })],
            "",
            &dir,
            ApplyFake { state: state.clone(), files: Vec::new(), dirs: Vec::new() },
        )
        .await;
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
        assert_eq!(value.get("uploaded").and_then(Value::as_u64), Some(0));
        assert!(state.lock().expect("state").puts.is_empty());
    }

    #[tokio::test]
    async fn bad_args_return_invalid_request() {
        let frame = ClientFrame {
            t: "invoke".to_string(),
            id: 7,
            channel: "deploy:sync-apply".to_string(),
            args: vec![json!(42), apply_target(), json!(""), json!([])],
        };
        let reply = invoke_with(
            &frame,
            &password_settings(),
            secret_password,
            move |_server, _auth| async { Ok(ApplyFake { state: Arc::new(Mutex::new(ApplyState::default())), files: Vec::new(), dirs: Vec::new() }) },
            None,
        )
        .await;
        let value = apply_value(&reply);
        assert_eq!(value.get("error").and_then(Value::as_str), Some("Invalid request"));
        assert_eq!(value.get("uploaded").and_then(Value::as_u64), Some(0));
        assert_eq!(value.get("failures").and_then(Value::as_array).map(|items| items.len()), Some(0));
    }

    #[tokio::test]
    async fn delete_local_removes_temp_file_without_sftp() {
        let dir = apply_temp("del-local");
        std::fs::write(dir.join("x.txt"), b"x").expect("write x");
        let value = run_apply(vec![json!({ "path": "x.txt", "op": "delete-local" })], "", &dir, ApplyFake { state: Arc::new(Mutex::new(ApplyState::default())), files: Vec::new(), dirs: Vec::new() }).await;
        assert!(!dir.join("x.txt").exists());
        assert_eq!(value.get("deletedLocal").and_then(Value::as_u64), Some(1));
        assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn download_writes_bytes_and_notes_echo() {
        let dir = apply_temp("download");
        let value = run_apply(
            vec![json!({ "path": "a.txt", "op": "download" })],
            "",
            &dir,
            ApplyFake {
                state: Arc::new(Mutex::new(ApplyState::default())),
                files: vec![("/var/www/a.txt".to_string(), b"hi".to_vec())],
                dirs: Vec::new(),
            },
        )
        .await;
        assert_eq!(value.get("downloaded").and_then(Value::as_u64), Some(1));
        assert_eq!(std::fs::read(dir.join("a.txt")).ok(), Some(b"hi".to_vec()));
        let meta = std::fs::metadata(dir.join("a.txt")).expect("meta");
        let key = project_key("local", dir.to_string_lossy().as_ref());
        let mtime = epoch_millis(meta.modified().expect("mtime"));
        assert!(echo::same(&key, "a.txt", mtime, meta.len()));
        std::fs::remove_dir_all(&dir).ok();
    }
}