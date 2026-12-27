use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde_json::{json, Value};

use crate::pi::ssh::{Auth, SshServer};
use crate::rpc::frames::{ClientFrame, ServerFrame};

use super::apply::{note_echo, write_local};
use super::{is_deploy_excluded, map_deploy_path, reverse_map_deploy_path, upload_remote, Mapping, TargetPlan};
use crate::settings::project_key;

#[derive(Clone, Copy)]
pub struct RemoteStat {
    pub is_dir: bool,
    pub size: u64,
    pub mtime_ms: u64,
    pub mode: u32,
}

#[derive(Clone)]
pub struct RemoteDirEntry {
    pub name: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size: u64,
    pub mtime_ms: u64,
}

#[derive(Clone, Copy)]
struct WalkEntry {
    is_dir: bool,
    size: u64,
    mtime_ms: u64,
}

pub trait SftpOps {
    async fn is_dir(&mut self, path: &str) -> Result<bool, String>;
    async fn mkdir_p(&mut self, path: &str) -> Result<(), String>;
    async fn put(&mut self, path: &str, bytes: &[u8]) -> Result<(), String>;
    async fn remove(&mut self, path: &str) -> Result<(), String>;
    async fn remove_tree(&mut self, path: &str) -> Result<(), String>;
    async fn list_dir(&mut self, path: &str) -> Result<Vec<(String, bool)>, String>;
    async fn read_file(&mut self, path: &str) -> Result<Vec<u8>, String>;
    async fn file_size(&mut self, path: &str) -> Result<u64, String>;
    async fn chmod(&mut self, path: &str, mode: u32) -> Result<(), String>;
    async fn rename(&mut self, from: &str, to: &str) -> Result<(), String>;
    async fn stat(&mut self, path: &str) -> Result<RemoteStat, String>;
    async fn read_dir_meta(&mut self, path: &str) -> Result<Vec<RemoteDirEntry>, String>;
    async fn canonicalize(&mut self, path: &str) -> Result<String, String>;
}

pub struct ServerCfg {
    pub id: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth: String,
    pub key_path: Option<String>,
}

pub fn lookup_server(settings: &Value, id: &str) -> Option<ServerCfg> {
    let servers = settings.get("sshServers")?.as_array()?;
    for server in servers {
        if server.get("id").and_then(Value::as_str) != Some(id) {
            continue;
        }
        let host = server.get("host").and_then(Value::as_str)?.to_string();
        let user = server.get("user").and_then(Value::as_str)?.to_string();
        let port = server.get("port").and_then(Value::as_u64).unwrap_or(22) as u16;
        let auth = server.get("auth").and_then(Value::as_str).unwrap_or("password").to_string();
        let key_path = server.get("keyPath").and_then(Value::as_str).map(str::to_string);
        return Some(ServerCfg { id: id.to_string(), host, port, user, auth, key_path });
    }
    None
}

pub fn resolve_auth(cfg: &ServerCfg, secret: impl Fn(&str, &str) -> Option<String>) -> Result<Auth, String> {
    match cfg.auth.as_str() {
        "agent" => Ok(Auth::Agent),
        "key" => {
            let path = cfg.key_path.clone().filter(|path| !path.is_empty()).ok_or_else(|| "SSH key path is not set".to_string())?;
            Ok(Auth::Key {
                path: PathBuf::from(path),
                passphrase: secret(&cfg.id, "keyPassphrase"),
            })
        }
        _ => {
            let password = secret(&cfg.id, "password").ok_or_else(|| "SSH password is not set".to_string())?;
            Ok(Auth::Password(password))
        }
    }
}

pub async fn test_mappings<S: SftpOps>(sftp: &mut S, mappings: &[Mapping]) -> Result<(), String> {
    for mapping in mappings {
        if !sftp.is_dir(&mapping.remote).await? {
            return Err(format!("Remote folder not found: {}", mapping.remote));
        }
    }
    Ok(())
}

pub fn parent_posix(path: &str) -> Option<&str> {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    match trimmed.rfind('/') {
        Some(0) => Some("/"),
        Some(index) => Some(&trimmed[..index]),
        None => None,
    }
}

pub async fn write_remote<S: SftpOps>(sftp: &mut S, remote_path: &str, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = parent_posix(remote_path) {
        if parent != "/" {
            sftp.mkdir_p(parent).await?;
        }
    }
    sftp.put(remote_path, bytes).await
}

async fn copy_remote<S: SftpOps>(sftp: &mut S, from: &str, to: &str) -> Result<(), String> {
    let stat = sftp.stat(from).await.map_err(|_| format!("Remote file not found: {from}"))?;
    if !stat.is_dir {
        let bytes = sftp.read_file(from).await?;
        return write_remote(sftp, to, &bytes).await;
    }
    sftp.mkdir_p(to).await?;
    for entry in sftp.read_dir_meta(from).await? {
        let child_from = join_remote(from, &entry.name);
        let child_to = join_remote(to, &entry.name);
        Box::pin(copy_remote(sftp, &child_from, &child_to)).await?;
    }
    Ok(())
}

pub async fn upload_mapped<S: SftpOps>(sftp: &mut S, target: &TargetPlan, rel: &str, bytes: &[u8]) -> Result<(), String> {
    let remote = upload_remote(target, rel).ok_or_else(|| "Path is outside deploy mappings".to_string())?;
    write_remote(sftp, &remote, bytes).await
}

pub fn target_plan(value: &Value) -> Option<TargetPlan> {
    let mappings = value.get("mappings")?.as_array()?;
    let mut parsed = Vec::new();
    for mapping in mappings {
        let local = mapping.get("local").and_then(Value::as_str)?.to_string();
        let remote = mapping.get("remote").and_then(Value::as_str)?.to_string();
        parsed.push(Mapping { local, remote });
    }
    let exclusions = value.get("exclusions").and_then(Value::as_array).map(|items| {
        items.iter().filter_map(|item| item.as_str().map(str::to_string)).collect()
    });
    Some(TargetPlan {
        deploy_mode: value.get("deployMode").and_then(Value::as_str).unwrap_or("off").to_string(),
        watch_mode: value.get("watchMode").and_then(Value::as_str).unwrap_or("watcher").to_string(),
        delete_remote: value.get("deleteRemote").and_then(Value::as_bool).unwrap_or(false),
        mappings: parsed,
        exclusions,
    })
}

fn remote_allowed(mappings: &[Mapping], remote: &str) -> bool {
    mappings.iter().any(|mapping| remote == mapping.remote || remote.starts_with(&format!("{}/", mapping.remote)))
}

pub fn join_inside(root: &Path, rel: &str) -> Result<PathBuf, String> {
    if rel.is_empty() || Path::new(rel).is_absolute() {
        return Err("Path is outside the project".to_string());
    }
    let mut out = root.to_path_buf();
    for part in rel.split(['/', '\\']) {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err("Path is outside the project".to_string());
        }
        out.push(part);
    }
    Ok(out)
}

pub async fn invoke(frame: &ClientFrame, events: &tokio::sync::broadcast::Sender<ServerFrame>) -> ServerFrame {
    let settings = crate::settings::get();
    invoke_with(frame, &settings, crate::secrets::ssh_secret, super::russh_sftp::connect, Some(events)).await
}

pub async fn invoke_with<F, Fut, S, Sec>(
    frame: &ClientFrame,
    settings: &Value,
    secret: Sec,
    connect: F,
    events: Option<&tokio::sync::broadcast::Sender<ServerFrame>>,
) -> ServerFrame
where
    F: Fn(SshServer, Auth) -> Fut,
    Fut: Future<Output = Result<S, String>>,
    S: SftpOps,
    Sec: Fn(&str, &str) -> Option<String>,
{
    match frame.channel.as_str() {
        "deploy:test" => deploy_test(frame.id, frame.args.first(), settings, secret, connect).await,
        "deploy:write-file" => {
            deploy_write_file(frame.id, &frame.args, settings, secret, connect, events).await
        }
        "deploy:upload-here" => {
            deploy_upload_here(frame.id, &frame.args, settings, secret, connect, events).await
        }
        "deploy:sync-status" | "deploy:sync-checkout" => {
            super::sync::sync_project(frame, settings, secret, connect, events).await
        }
        "deploy:list-dir" => deploy_list_dir(frame.id, &frame.args, settings, secret, connect).await,
        "deploy:read-file" => deploy_read_file(frame.id, &frame.args, settings, secret, connect).await,
        "deploy:chmod" => deploy_chmod(frame.id, &frame.args, settings, secret, connect).await,
        "deploy:compare" => deploy_compare(frame.id, &frame.args, settings, secret, connect).await,
        "deploy:rename" => deploy_rename(frame.id, &frame.args, settings, secret, connect).await,
        "deploy:delete" => deploy_delete(frame.id, &frame.args, settings, secret, connect).await,
        "deploy:copy" => deploy_copy(frame.id, &frame.args, settings, secret, connect).await,
        "deploy:stat" => deploy_stat(frame.id, &frame.args, settings, secret, connect).await,
        "deploy:download-here" => {
            deploy_download_here(frame.id, &frame.args, settings, secret, connect, events).await
        }
        "deploy:sync-apply" => super::apply::apply(frame.id, &frame.args, settings, secret, connect, events).await,
        _ => not_ported(frame.id),
    }
}

async fn deploy_test<F, Fut, S, Sec>(
    id: u64,
    target: Option<&Value>,
    settings: &Value,
    secret: Sec,
    connect: F,
) -> ServerFrame
where
    F: FnOnce(SshServer, Auth) -> Fut,
    Fut: Future<Output = Result<S, String>>,
    S: SftpOps,
    Sec: Fn(&str, &str) -> Option<String>,
{
    let Some(target) = target else {
        return op_result(id, false, "Invalid deploy target", 0, 0);
    };
    let Some(plan) = target_plan(target) else {
        return op_result(id, false, "Invalid deploy target", 0, 0);
    };
    let Some(server_id) = target.get("serverId").and_then(Value::as_str) else {
        return op_result(id, false, "Invalid deploy target", 0, 0);
    };
    let Some(cfg) = lookup_server(settings, server_id) else {
        return op_result(id, false, "SSH server not found in settings", 0, 0);
    };
    let auth = match resolve_auth(&cfg, secret) {
        Ok(auth) => auth,
        Err(error) => return op_result(id, false, &error, 0, 0),
    };
    let mut sftp = match connect(ssh_server(&cfg), auth).await {
        Ok(sftp) => sftp,
        Err(error) => return op_result(id, false, &error, 0, 0),
    };
    match test_mappings(&mut sftp, &plan.mappings).await {
        Ok(()) => op_result(id, true, "", 0, 0),
        Err(error) => op_result(id, false, &error, 0, 0),
    }
}

async fn deploy_write_file<F, Fut, S, Sec>(
    id: u64,
    args: &[Value],
    settings: &Value,
    secret: Sec,
    connect: F,
    events: Option<&tokio::sync::broadcast::Sender<ServerFrame>>,
) -> ServerFrame
where
    F: FnOnce(SshServer, Auth) -> Fut,
    Fut: Future<Output = Result<S, String>>,
    S: SftpOps,
    Sec: Fn(&str, &str) -> Option<String>,
{
    let (Some(target), Some(remote), Some(content)) = (args.first(), args.get(1).and_then(Value::as_str), args.get(2).and_then(Value::as_str)) else {
        return op_result(id, false, "Invalid deploy target", 0, 0);
    };
    let Some(plan) = target_plan(target) else {
        return op_result(id, false, "Invalid deploy target", 0, 0);
    };
    if !remote_allowed(&plan.mappings, remote) {
        return op_result(id, false, "Path is outside deploy mappings", 0, 0);
    }
    let mut sftp = match open_target(target, settings, secret, connect).await {
        Ok(sftp) => sftp,
        Err(error) => return bare_result(id, false, &error),
    };
    let wrote = write_remote(&mut sftp, remote, content.as_bytes()).await;
    super::sync::journal(
        events,
        target,
        "upload",
        remote,
        remote,
        wrote.as_ref().err().map(String::as_str),
        "manual",
    );
    match wrote {
        Ok(()) => bare_result(id, true, ""),
        Err(error) => bare_result(id, false, &error),
    }
}

async fn deploy_upload_here<F, Fut, S, Sec>(
    id: u64,
    args: &[Value],
    settings: &Value,
    secret: Sec,
    connect: F,
    events: Option<&tokio::sync::broadcast::Sender<ServerFrame>>,
) -> ServerFrame
where
    F: FnOnce(SshServer, Auth) -> Fut,
    Fut: Future<Output = Result<S, String>>,
    S: SftpOps,
    Sec: Fn(&str, &str) -> Option<String>,
{
    let (Some(project), Some(target), Some(rel)) = (
        args.first(),
        args.get(1),
        args.get(2).and_then(Value::as_str),
    ) else {
        return op_result(id, false, "Invalid deploy target", 0, 0);
    };
    if project.get("kind").and_then(Value::as_str) == Some("ssh") {
        return op_result(id, false, "SSH project has no local folder", 0, 0);
    }
    let Some(dir) = project.get("dir").and_then(Value::as_str) else {
        return op_result(id, false, "Invalid deploy target", 0, 0);
    };
    let Some(plan) = target_plan(target) else {
        return op_result(id, false, "Invalid deploy target", 0, 0);
    };
    let path = match join_inside(Path::new(dir), rel) {
        Ok(path) => path,
        Err(error) => return op_result(id, false, &error, 0, 0),
    };
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) => return op_result(id, false, &error.to_string(), 0, 0),
    };
    let mut sftp = match open_target(target, settings, secret, connect).await {
        Ok(sftp) => sftp,
        Err(error) => return op_result(id, false, &error, 0, 0),
    };
    let local = path.to_string_lossy().into_owned();
    let remote = upload_remote(&plan, rel);
    let wrote = upload_mapped(&mut sftp, &plan, rel, &bytes).await;
    if let Some(remote) = remote {
        super::sync::journal(
            events,
            target,
            "upload",
            &local,
            &remote,
            wrote.as_ref().err().map(String::as_str),
            "manual",
        );
    }
    match wrote {
        Ok(()) => op_result(id, true, "", 1, 0),
        Err(error) => op_result(id, false, &error, 0, 0),
    }
}

pub(super) fn target_entry(value: &Value) -> Option<()> {
    if !value.is_object() {
        return None;
    }
    if value.get("id").and_then(Value::as_str).is_none() {
        return None;
    }
    if value.get("serverId").and_then(Value::as_str).is_none_or(|id| id.is_empty()) {
        return None;
    }
    if value.get("name").and_then(Value::as_str).is_none() {
        return None;
    }
    if !matches!(value.get("deployMode").and_then(Value::as_str), Some("off") | Some("save") | Some("auto")) {
        return None;
    }
    if !matches!(value.get("watchMode").and_then(Value::as_str), Some("watcher") | Some("events")) {
        return None;
    }
    if value.get("deleteRemote").and_then(Value::as_bool).is_none() {
        return None;
    }
    let mappings = value.get("mappings").and_then(Value::as_array)?;
    if mappings.is_empty() {
        return None;
    }
    for mapping in mappings {
        mapping.get("local").and_then(Value::as_str)?;
        let remote = mapping.get("remote").and_then(Value::as_str)?;
        if !remote.starts_with('/') {
            return None;
        }
    }
    if let Some(exclusions) = value.get("exclusions") {
        let items = exclusions.as_array()?;
        if !items.iter().all(|item| item.as_str().is_some()) {
            return None;
        }
    }
    Some(())
}

const MAX_EDIT_BYTES: u64 = 2 * 1024 * 1024;
const COMPARE_IGNORED: [&str; 3] = [".git", "node_modules", ".piwright"];
const MAX_COMPARE_ENTRIES: usize = 20000;
const MAX_COMPARE_CONTENT_BYTES: u64 = 5 * 1024 * 1024;

pub(super) fn epoch_millis(time: SystemTime) -> u64 {
    time.duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn local_mtime(meta: &std::fs::Metadata) -> u64 {
    meta.modified().ok().map(epoch_millis).unwrap_or(0)
}

pub(super) fn join_remote(dir: &str, name: &str) -> String {
    if name.is_empty() {
        return dir.to_string();
    }
    if dir.ends_with('/') { format!("{dir}{name}") } else { format!("{dir}/{name}") }
}

async fn deploy_list_dir<F, Fut, S, Sec>(
    id: u64,
    args: &[Value],
    settings: &Value,
    secret: Sec,
    connect: F,
) -> ServerFrame
where
    F: FnOnce(SshServer, Auth) -> Fut,
    Fut: Future<Output = Result<S, String>>,
    S: SftpOps,
    Sec: Fn(&str, &str) -> Option<String>,
{
    let (Some(target), Some(path)) = (args.first(), args.get(1).and_then(Value::as_str)) else {
        return list_dir_result(id, false, "Invalid deploy target", "", Vec::new());
    };
    if target_entry(target).is_none() {
        return list_dir_result(id, false, "Invalid deploy target", "", Vec::new());
    }
    let Some(plan) = target_plan(target) else {
        return list_dir_result(id, false, "Invalid deploy target", "", Vec::new());
    };
    if path.is_empty() || !remote_allowed(&plan.mappings, path) {
        return list_dir_result(id, false, "Path is outside deploy mappings", path, Vec::new());
    }
    let mut sftp = match open_target(target, settings, secret, connect).await {
        Ok(sftp) => sftp,
        Err(error) => return list_dir_result(id, false, &error, path, Vec::new()),
    };
    match sftp.list_dir(path).await {
        Ok(entries) => {
            let mut sorted = entries;
            sorted.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
            let items: Vec<Value> = sorted
                .into_iter()
                .map(|(name, is_dir)| json!({ "name": name, "isDir": is_dir }))
                .collect();
            value_frame(id, json!({ "ok": true, "error": null, "path": path, "entries": items }))
        }
        Err(error) => list_dir_result(id, false, &error, path, Vec::new()),
    }
}

async fn deploy_read_file<F, Fut, S, Sec>(
    id: u64,
    args: &[Value],
    settings: &Value,
    secret: Sec,
    connect: F,
) -> ServerFrame
where
    F: FnOnce(SshServer, Auth) -> Fut,
    Fut: Future<Output = Result<S, String>>,
    S: SftpOps,
    Sec: Fn(&str, &str) -> Option<String>,
{
    let (Some(target), Some(path)) = (args.first(), args.get(1).and_then(Value::as_str)) else {
        return read_file_result(id, false, "Invalid deploy target", "");
    };
    if target_entry(target).is_none() {
        return read_file_result(id, false, "Invalid deploy target", "");
    }
    let Some(plan) = target_plan(target) else {
        return read_file_result(id, false, "Invalid deploy target", "");
    };
    if path.is_empty() || !remote_allowed(&plan.mappings, path) {
        return read_file_result(id, false, "Path is outside deploy mappings", "");
    }
    let mut sftp = match open_target(target, settings, secret, connect).await {
        Ok(sftp) => sftp,
        Err(error) => return read_file_result(id, false, &error, ""),
    };
    if sftp.is_dir(path).await.unwrap_or(false) {
        return read_file_result(id, false, "Not a regular file", "");
    }
    if sftp.file_size(path).await.unwrap_or(0) > MAX_EDIT_BYTES {
        return read_file_result(id, false, "File is too large to edit", "");
    }
    let bytes = match sftp.read_file(path).await {
        Ok(bytes) => bytes,
        Err(error) => return read_file_result(id, false, &error, ""),
    };
    if bytes.contains(&0) {
        return read_file_result(id, false, "Binary file cannot be edited", "");
    }
    value_frame(id, json!({ "ok": true, "error": null, "content": String::from_utf8_lossy(&bytes) }))
}

async fn deploy_chmod<F, Fut, S, Sec>(
    id: u64,
    args: &[Value],
    settings: &Value,
    secret: Sec,
    connect: F,
) -> ServerFrame
where
    F: FnOnce(SshServer, Auth) -> Fut,
    Fut: Future<Output = Result<S, String>>,
    S: SftpOps,
    Sec: Fn(&str, &str) -> Option<String>,
{
    let (Some(target), Some(path)) = (args.first(), args.get(1).and_then(Value::as_str)) else {
        return bare_result(id, false, "Invalid deploy target");
    };
    let Some(mode) = args.get(2).and_then(Value::as_f64) else {
        return bare_result(id, false, "Invalid deploy target");
    };
    if target_entry(target).is_none() {
        return bare_result(id, false, "Invalid deploy target");
    }
    let Some(plan) = target_plan(target) else {
        return bare_result(id, false, "Invalid deploy target");
    };
    if path.is_empty() || !remote_allowed(&plan.mappings, path) {
        return bare_result(id, false, "Path is outside deploy mappings");
    }
    let mut sftp = match open_target(target, settings, secret, connect).await {
        Ok(sftp) => sftp,
        Err(error) => return bare_result(id, false, &error),
    };
    match sftp.chmod(path, mode as u32).await {
        Ok(()) => bare_result(id, true, ""),
        Err(error) => bare_result(id, false, &error),
    }
}

async fn deploy_rename<F, Fut, S, Sec>(
    id: u64,
    args: &[Value],
    settings: &Value,
    secret: Sec,
    connect: F,
) -> ServerFrame
where
    F: FnOnce(SshServer, Auth) -> Fut,
    Fut: Future<Output = Result<S, String>>,
    S: SftpOps,
    Sec: Fn(&str, &str) -> Option<String>,
{
    let (Some(target), Some(from), Some(to)) = (
        args.first(),
        args.get(1).and_then(Value::as_str),
        args.get(2).and_then(Value::as_str),
    ) else {
        return bare_result(id, false, "Invalid deploy target");
    };
    if target_entry(target).is_none() {
        return bare_result(id, false, "Invalid deploy target");
    }
    let Some(plan) = target_plan(target) else {
        return bare_result(id, false, "Invalid deploy target");
    };
    if !remote_allowed(&plan.mappings, from) || !remote_allowed(&plan.mappings, to) {
        return bare_result(id, false, "Path is outside deploy mappings");
    }
    let mut sftp = match open_target(target, settings, secret, connect).await {
        Ok(sftp) => sftp,
        Err(error) => return bare_result(id, false, &error),
    };
    match sftp.rename(from, to).await {
        Ok(()) => bare_result(id, true, ""),
        Err(error) => bare_result(id, false, &error),
    }
}

async fn deploy_delete<F, Fut, S, Sec>(
    id: u64,
    args: &[Value],
    settings: &Value,
    secret: Sec,
    connect: F,
) -> ServerFrame
where
    F: FnOnce(SshServer, Auth) -> Fut,
    Fut: Future<Output = Result<S, String>>,
    S: SftpOps,
    Sec: Fn(&str, &str) -> Option<String>,
{
    let (Some(target), Some(path)) = (args.first(), args.get(1).and_then(Value::as_str)) else {
        return bare_result(id, false, "Invalid deploy target");
    };
    if target_entry(target).is_none() {
        return bare_result(id, false, "Invalid deploy target");
    }
    let Some(plan) = target_plan(target) else {
        return bare_result(id, false, "Invalid deploy target");
    };
    if !remote_allowed(&plan.mappings, path) {
        return bare_result(id, false, "Path is outside deploy mappings");
    }
    let mut sftp = match open_target(target, settings, secret, connect).await {
        Ok(sftp) => sftp,
        Err(error) => return bare_result(id, false, &error),
    };
    match sftp.remove_tree(path).await {
        Ok(()) => bare_result(id, true, ""),
        Err(error) => bare_result(id, false, &error),
    }
}

async fn deploy_copy<F, Fut, S, Sec>(
    id: u64,
    args: &[Value],
    settings: &Value,
    secret: Sec,
    connect: F,
) -> ServerFrame
where
    F: FnOnce(SshServer, Auth) -> Fut,
    Fut: Future<Output = Result<S, String>>,
    S: SftpOps,
    Sec: Fn(&str, &str) -> Option<String>,
{
    let (Some(target), Some(from), Some(to)) = (
        args.first(),
        args.get(1).and_then(Value::as_str),
        args.get(2).and_then(Value::as_str),
    ) else {
        return bare_result(id, false, "Invalid deploy target");
    };
    if target_entry(target).is_none() {
        return bare_result(id, false, "Invalid deploy target");
    }
    let Some(plan) = target_plan(target) else {
        return bare_result(id, false, "Invalid deploy target");
    };
    if !remote_allowed(&plan.mappings, from) || !remote_allowed(&plan.mappings, to) {
        return bare_result(id, false, "Path is outside deploy mappings");
    }
    let mut sftp = match open_target(target, settings, secret, connect).await {
        Ok(sftp) => sftp,
        Err(error) => return bare_result(id, false, &error),
    };
    match copy_remote(&mut sftp, from, to).await {
        Ok(()) => bare_result(id, true, ""),
        Err(error) => bare_result(id, false, &error),
    }
}

async fn deploy_stat<F, Fut, S, Sec>(
    id: u64,
    args: &[Value],
    settings: &Value,
    secret: Sec,
    connect: F,
) -> ServerFrame
where
    F: FnOnce(SshServer, Auth) -> Fut,
    Fut: Future<Output = Result<S, String>>,
    S: SftpOps,
    Sec: Fn(&str, &str) -> Option<String>,
{
    let (Some(target), Some(path)) = (args.first(), args.get(1).and_then(Value::as_str)) else {
        return stat_result(id, false, "Invalid deploy target", false, 0, 0);
    };
    if target_entry(target).is_none() {
        return stat_result(id, false, "Invalid deploy target", false, 0, 0);
    }
    let Some(plan) = target_plan(target) else {
        return stat_result(id, false, "Invalid deploy target", false, 0, 0);
    };
    if !remote_allowed(&plan.mappings, path) {
        return stat_result(id, false, "Path is outside deploy mappings", false, 0, 0);
    }
    let mut sftp = match open_target(target, settings, secret, connect).await {
        Ok(sftp) => sftp,
        Err(error) => return stat_result(id, false, &error, false, 0, 0),
    };
    match sftp.stat(path).await {
        Ok(stat) => stat_result(id, true, "", stat.is_dir, stat.size, stat.mode),
        Err(error) => stat_result(id, false, &error, false, 0, 0),
    }
}

async fn deploy_download_here<F, Fut, S, Sec>(
    id: u64,
    args: &[Value],
    settings: &Value,
    secret: Sec,
    connect: F,
    events: Option<&tokio::sync::broadcast::Sender<ServerFrame>>,
) -> ServerFrame
where
    F: FnOnce(SshServer, Auth) -> Fut,
    Fut: Future<Output = Result<S, String>>,
    S: SftpOps,
    Sec: Fn(&str, &str) -> Option<String>,
{
    let (Some(project), Some(target), Some(remote_path)) = (
        args.first(),
        args.get(1),
        args.get(2).and_then(Value::as_str),
    ) else {
        return op_result(id, false, "Invalid deploy target", 0, 0);
    };
    if project.get("kind").and_then(Value::as_str) == Some("ssh") {
        return op_result(id, false, "SSH project has no local folder", 0, 0);
    }
    let Some(dir) = project.get("dir").and_then(Value::as_str) else {
        return op_result(id, false, "Invalid deploy target", 0, 0);
    };
    if target_entry(target).is_none() {
        return op_result(id, false, "Invalid deploy target", 0, 0);
    }
    let Some(plan) = target_plan(target) else {
        return op_result(id, false, "Invalid deploy target", 0, 0);
    };
    if !remote_allowed(&plan.mappings, remote_path) {
        return op_result(id, false, "Path is outside deploy mappings", 0, 0);
    }
    let Some(rel) = reverse_map_deploy_path(&plan.mappings, remote_path) else {
        return op_result(id, false, "No local mapping for this path", 0, 0);
    };
    let abs = match join_inside(Path::new(dir), &rel) {
        Ok(path) => path,
        Err(_) => return op_result(id, false, "No local mapping for this path", 0, 0),
    };
    if is_deploy_excluded(plan.exclusions.as_deref(), &rel) {
        return op_result(id, false, "Path is excluded from sync", 0, 0);
    }
    let mut sftp = match open_target(target, settings, secret, connect).await {
        Ok(sftp) => sftp,
        Err(error) => return op_result(id, false, &error, 0, 0),
    };
    let st = match sftp.stat(remote_path).await {
        Ok(st) => st,
        Err(error) => return op_result(id, false, &error, 0, 0),
    };
    let mut labeled = target.clone();
    if let Some(object) = labeled.as_object_mut() {
        object.insert("projectLabel".to_string(), json!(super::sync::project_label(project)));
    }
    let key = project_key(project.get("kind").and_then(Value::as_str).unwrap_or(""), dir);
    let mut downloaded = 0u64;
    if !st.is_dir {
        let result = sftp.read_file(remote_path).await.and_then(|bytes| write_local(&abs, &bytes));
        super::sync::journal(
            events,
            &labeled,
            "download",
            &abs.to_string_lossy(),
            remote_path,
            result.as_ref().err().map(String::as_str),
            "manual",
        );
        if let Err(error) = result {
            return op_result(id, false, &error, 0, 0);
        }
        note_echo(&key, &rel, &abs);
        return op_result(id, true, "", 1, 0);
    }
    if let Err(error) = std::fs::create_dir_all(&abs) {
        return op_result(id, false, &error.to_string(), 0, 0);
    }
    let mut stack: Vec<(String, String, PathBuf)> =
        vec![(remote_path.to_string(), rel.to_string(), abs.clone())];
    while let Some((remote_dir, rel_prefix, local_dir)) = stack.pop() {
        let entries = match sftp.read_dir_meta(&remote_dir).await {
            Ok(entries) => entries,
            Err(error) => return op_result(id, false, &error, downloaded, 0),
        };
        for entry in entries {
            let child_rel = format!("{rel_prefix}/{}", entry.name);
            if is_deploy_excluded(plan.exclusions.as_deref(), &child_rel) {
                continue;
            }
            let child_remote = join_remote(&remote_dir, &entry.name);
            let child_local = local_dir.join(&entry.name);
            if entry.is_dir {
                if let Err(error) = std::fs::create_dir_all(&child_local) {
                    return op_result(id, false, &error.to_string(), downloaded, 0);
                }
                stack.push((child_remote, child_rel, child_local));
            } else {
                let result = sftp
                    .read_file(&child_remote)
                    .await
                    .and_then(|bytes| write_local(&child_local, &bytes));
                super::sync::journal(
                    events,
                    &labeled,
                    "download",
                    &child_local.to_string_lossy(),
                    &child_remote,
                    result.as_ref().err().map(String::as_str),
                    "manual",
                );
                if let Err(error) = result {
                    return op_result(id, false, &error, downloaded, 0);
                }
                note_echo(&key, &child_rel, &child_local);
                downloaded += 1;
            }
        }
    }
    op_result(id, true, "", downloaded, 0)
}

async fn deploy_compare<F, Fut, S, Sec>(
    id: u64,
    args: &[Value],
    settings: &Value,
    secret: Sec,
    connect: F,
) -> ServerFrame
where
    F: FnOnce(SshServer, Auth) -> Fut,
    Fut: Future<Output = Result<S, String>>,
    S: SftpOps,
    Sec: Fn(&str, &str) -> Option<String>,
{
    let (Some(project), Some(target), Some(rel_path)) = (
        args.first(),
        args.get(1),
        args.get(2).and_then(Value::as_str),
    ) else {
        return compare_result(id, false, "Invalid deploy target", "", "", Vec::new());
    };
    if !project.is_object() || target_entry(target).is_none() {
        return compare_result(id, false, "Invalid deploy target", "", "", Vec::new());
    }
    let mappings: Vec<Mapping> = target
        .get("mappings")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let local = item.get("local").and_then(Value::as_str)?;
                    let remote = item.get("remote").and_then(Value::as_str)?;
                    Some(Mapping { local: local.to_string(), remote: remote.to_string() })
                })
                .collect()
        })
        .unwrap_or_default();
    let exclusions: Option<Vec<String>> = target
        .get("exclusions")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_string).collect());
    let Some(remote_root) = map_deploy_path(&mappings, rel_path) else {
        return compare_result(id, false, "Path is outside deploy mappings", rel_path, "", Vec::new());
    };
    if is_deploy_excluded(exclusions.as_deref(), rel_path) {
        return compare_result(id, false, "Path is excluded from sync", rel_path, "", Vec::new());
    }
    let dir = project.get("dir").and_then(Value::as_str).unwrap_or("");
    let abs_root = if rel_path.is_empty() {
        Path::new(dir).to_path_buf()
    } else {
        match join_inside(Path::new(dir), rel_path) {
            Ok(path) => path,
            Err(_) => return compare_result(id, false, "Path is outside project directory", rel_path, "", Vec::new()),
        }
    };
    let mut sftp = match open_target(target, settings, secret, connect).await {
        Ok(sftp) => sftp,
        Err(error) => return compare_result(id, false, &error, rel_path, "", Vec::new()),
    };
    let local_st = match std::fs::metadata(&abs_root) {
        Ok(meta) => meta,
        Err(error) => return compare_result(id, false, &error.to_string(), rel_path, "", Vec::new()),
    };
    let remote_st = match sftp.stat(&remote_root).await {
        Ok(stat) => stat,
        Err(_) => return compare_result(id, false, &format!("Remote folder not found: {remote_root}"), rel_path, "", Vec::new()),
    };
    if local_st.is_file() == remote_st.is_dir {
        return compare_result(id, false, "Local and remote entries have different types (file vs folder)", rel_path, "", Vec::new());
    }
    let mut counter = 0usize;
    let mut local_map: HashMap<String, WalkEntry> = HashMap::new();
    let mut remote_map: HashMap<String, WalkEntry> = HashMap::new();
    let mut visited: HashSet<String> = HashSet::new();
    if local_st.is_file() {
        local_map.insert(String::new(), WalkEntry { is_dir: false, size: local_st.len(), mtime_ms: local_mtime(&local_st) });
        remote_map.insert(String::new(), WalkEntry { is_dir: false, size: remote_st.size, mtime_ms: remote_st.mtime_ms });
    } else {
        if let Ok(real) = std::fs::canonicalize(&abs_root) {
            visited.insert(real.to_string_lossy().into_owned());
        }
        if let Ok(real) = sftp.canonicalize(&remote_root).await {
            visited.insert(real);
        }
        if let Err(error) = walk_local(&abs_root, "", &mut local_map, &mut counter, &mut visited, exclusions.as_deref(), rel_path) {
            return compare_result(id, false, &error, rel_path, "", Vec::new());
        }
        if counter > MAX_COMPARE_ENTRIES {
            return compare_result(id, false, "Too many files to compare", rel_path, "", Vec::new());
        }
        if let Err(error) = walk_remote(&mut sftp, &remote_root, "", &mut remote_map, &mut counter, &mut visited, exclusions.as_deref(), rel_path).await {
            return compare_result(id, false, &error, rel_path, "", Vec::new());
        }
        if counter > MAX_COMPARE_ENTRIES {
            return compare_result(id, false, "Too many files to compare", rel_path, "", Vec::new());
        }
    }
    let mut paths: Vec<String> = local_map.keys().cloned().collect();
    paths.extend(remote_map.keys().cloned());
    paths.sort();
    paths.dedup();
    let mut rows: Vec<Value> = Vec::new();
    for path in &paths {
        let local = local_map.get(path);
        let remote = remote_map.get(path);
        if local.is_some_and(|entry| entry.is_dir) || remote.is_some_and(|entry| entry.is_dir) {
            continue;
        }
        let status = match (local, remote) {
            (Some(_), Some(_)) => {
                if files_equal(&abs_root, &remote_root, path, &mut sftp, local.unwrap(), remote.unwrap()).await {
                    continue;
                }
                "differ"
            }
            (Some(_), None) => "local-only",
            (None, Some(_)) => "remote-only",
            (None, None) => continue,
        };
        let row_path = if rel_path.is_empty() {
            path.clone()
        } else if path.is_empty() {
            rel_path.to_string()
        } else {
            format!("{rel_path}/{path}")
        };
        rows.push(json!({
            "path": row_path,
            "localSize": local.map(|entry| entry.size),
            "localMtime": local.map(|entry| entry.mtime_ms),
            "remoteSize": remote.map(|entry| entry.size),
            "remoteMtime": remote.map(|entry| entry.mtime_ms),
            "status": status,
        }));
    }
    compare_result(id, true, "", rel_path, &remote_root, rows)
}

fn walk_local(
    abs_root: &Path,
    rel_prefix: &str,
    out: &mut HashMap<String, WalkEntry>,
    counter: &mut usize,
    visited: &mut HashSet<String>,
    exclusions: Option<&[String]>,
    root_rel: &str,
) -> Result<(), String> {
    let mut stack: Vec<(PathBuf, String)> = vec![(abs_root.to_path_buf(), rel_prefix.to_string())];
    while let Some((dir, prefix)) = stack.pop() {
        let entries = std::fs::read_dir(&dir).map_err(|error| error.to_string())?;
        for entry in entries {
            let entry = entry.map_err(|error| error.to_string())?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if COMPARE_IGNORED.contains(&name.as_str()) {
                continue;
            }
            let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
            let excluded_rel = if root_rel.is_empty() { rel.clone() } else { format!("{root_rel}/{rel}") };
            if is_deploy_excluded(exclusions, &excluded_rel) {
                continue;
            }
            *counter += 1;
            if *counter > MAX_COMPARE_ENTRIES {
                return Ok(());
            }
            let abs = dir.join(&name);
            let link_meta = std::fs::symlink_metadata(&abs).map_err(|error| error.to_string())?;
            if link_meta.is_symlink() {
                let target_meta = match std::fs::metadata(&abs) {
                    Ok(meta) => meta,
                    Err(_) => continue,
                };
                if target_meta.is_dir() {
                    let real = std::fs::canonicalize(&abs).map_err(|error| error.to_string())?;
                    let real_str = real.to_string_lossy().into_owned();
                    if visited.contains(&real_str) {
                        continue;
                    }
                    visited.insert(real_str);
                    out.insert(rel.clone(), WalkEntry { is_dir: true, size: 0, mtime_ms: 0 });
                    stack.push((abs, rel.clone()));
                } else {
                    out.insert(rel, WalkEntry { is_dir: false, size: target_meta.len(), mtime_ms: local_mtime(&target_meta) });
                }
            } else if link_meta.is_dir() {
                out.insert(rel.clone(), WalkEntry { is_dir: true, size: 0, mtime_ms: 0 });
                stack.push((abs, rel.clone()));
            } else {
                out.insert(rel, WalkEntry { is_dir: false, size: link_meta.len(), mtime_ms: local_mtime(&link_meta) });
            }
        }
    }
    Ok(())
}

async fn walk_remote<S: SftpOps>(
    sftp: &mut S,
    remote_root: &str,
    rel_prefix: &str,
    out: &mut HashMap<String, WalkEntry>,
    counter: &mut usize,
    visited: &mut HashSet<String>,
    exclusions: Option<&[String]>,
    root_rel: &str,
) -> Result<(), String> {
    let mut stack: Vec<(String, String)> = vec![(remote_root.to_string(), rel_prefix.to_string())];
    while let Some((dir, prefix)) = stack.pop() {
        let entries = sftp.read_dir_meta(&dir).await?;
        for entry in entries {
            if COMPARE_IGNORED.contains(&entry.name.as_str()) {
                continue;
            }
            let rel = if prefix.is_empty() { entry.name.clone() } else { format!("{prefix}/{}", entry.name) };
            let excluded_rel = if root_rel.is_empty() { rel.clone() } else { format!("{root_rel}/{rel}") };
            if is_deploy_excluded(exclusions, &excluded_rel) {
                continue;
            }
            *counter += 1;
            if *counter > MAX_COMPARE_ENTRIES {
                return Ok(());
            }
            let child = join_remote(&dir, &entry.name);
            if entry.is_dir {
                out.insert(rel.clone(), WalkEntry { is_dir: true, size: 0, mtime_ms: 0 });
                stack.push((child, rel.clone()));
            } else if entry.is_symlink {
                let target = match sftp.stat(&child).await {
                    Ok(stat) => stat,
                    Err(_) => continue,
                };
                if target.is_dir {
                    let real = match sftp.canonicalize(&child).await {
                        Ok(real) => real,
                        Err(_) => continue,
                    };
                    if visited.contains(&real) {
                        continue;
                    }
                    visited.insert(real);
                    out.insert(rel.clone(), WalkEntry { is_dir: true, size: 0, mtime_ms: 0 });
                    stack.push((child, rel.clone()));
                } else {
                    out.insert(rel, WalkEntry { is_dir: false, size: target.size, mtime_ms: target.mtime_ms });
                }
            } else {
                out.insert(rel, WalkEntry { is_dir: false, size: entry.size, mtime_ms: entry.mtime_ms });
            }
        }
    }
    Ok(())
}

async fn files_equal<S: SftpOps>(
    abs_root: &Path,
    remote_root: &str,
    rel: &str,
    sftp: &mut S,
    local: &WalkEntry,
    remote: &WalkEntry,
) -> bool {
    if local.size != remote.size {
        return false;
    }
    if local.size > MAX_COMPARE_CONTENT_BYTES {
        return true;
    }
    let local_bytes = match std::fs::read(abs_root.join(rel)) {
        Ok(bytes) => bytes,
        Err(_) => return false,
    };
    let remote_bytes = match sftp.read_file(&join_remote(remote_root, rel)).await {
        Ok(bytes) => bytes,
        Err(_) => return false,
    };
    local_bytes == remote_bytes
}

fn compare_result(id: u64, ok: bool, error: &str, root_rel: &str, remote_root: &str, rows: Vec<Value>) -> ServerFrame {
    let error = if ok { Value::Null } else { json!(error) };
    value_frame(id, json!({
        "ok": ok,
        "error": error,
        "rootRel": root_rel,
        "remoteRoot": remote_root,
        "rows": rows,
    }))
}

fn stat_result(id: u64, ok: bool, error: &str, is_dir: bool, size: u64, mode: u32) -> ServerFrame {
    let error = if ok { Value::Null } else { json!(error) };
    value_frame(id, json!({ "ok": ok, "error": error, "isDir": is_dir, "size": size, "mode": mode }))
}

fn list_dir_result(id: u64, ok: bool, error: &str, path: &str, entries: Vec<Value>) -> ServerFrame {
    let error = if ok { Value::Null } else { json!(error) };
    value_frame(id, json!({ "ok": ok, "error": error, "path": path, "entries": entries }))
}

fn read_file_result(id: u64, ok: bool, error: &str, content: &str) -> ServerFrame {
    let error = if ok { Value::Null } else { json!(error) };
    value_frame(id, json!({ "ok": ok, "error": error, "content": content }))
}

pub(super) async fn open_target<F, Fut, S, Sec>(
    target: &Value,
    settings: &Value,
    secret: Sec,
    connect: F,
) -> Result<S, String>
where
    F: FnOnce(SshServer, Auth) -> Fut,
    Fut: Future<Output = Result<S, String>>,
    S: SftpOps,
    Sec: Fn(&str, &str) -> Option<String>,
{
    let server_id = target.get("serverId").and_then(Value::as_str).ok_or_else(|| "Invalid deploy target".to_string())?;
    let cfg = lookup_server(settings, server_id).ok_or_else(|| "SSH server not found in settings".to_string())?;
    let auth = resolve_auth(&cfg, secret)?;
    connect(ssh_server(&cfg), auth).await
}

fn ssh_server(cfg: &ServerCfg) -> SshServer {
    SshServer {
        host: cfg.host.clone(),
        port: cfg.port,
        user: cfg.user.clone(),
    }
}

pub(super) fn op_result(id: u64, ok: bool, error: &str, uploaded: u64, deleted: u64) -> ServerFrame {
    let error = if ok { Value::Null } else { json!(error) };
    value_frame(id, json!({ "ok": ok, "error": error, "uploaded": uploaded, "deleted": deleted }))
}

fn bare_result(id: u64, ok: bool, error: &str) -> ServerFrame {
    let error = if ok { Value::Null } else { json!(error) };
    value_frame(id, json!({ "ok": ok, "error": error }))
}

pub(super) fn value_frame(id: u64, value: Value) -> ServerFrame {
    ServerFrame::Result {
        id,
        ok: true,
        value: Some(value),
        error: None,
    }
}

fn not_ported(id: u64) -> ServerFrame {
    ServerFrame::Result {
        id,
        ok: false,
        value: None,
        error: Some("not_ported".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    struct Fake {
        dirs: Vec<String>,
        puts: Arc<std::sync::Mutex<Vec<(String, Vec<u8>)>>>,
        mkdirs: Arc<std::sync::Mutex<Vec<String>>>,
        files: Vec<(String, Vec<u8>)>,
        listing: Vec<(String, bool)>,
        chmods: Arc<std::sync::Mutex<Vec<(String, u32)>>>,
        renames: Arc<std::sync::Mutex<Vec<(String, String)>>>,
        stats: Vec<(String, RemoteStat)>,
        dir_meta: Vec<(String, Vec<RemoteDirEntry>)>,
        realpaths: Vec<(String, String)>,
    }

    impl SftpOps for Fake {
        async fn is_dir(&mut self, path: &str) -> Result<bool, String> {
            Ok(self.dirs.iter().any(|dir| dir == path))
        }
        async fn mkdir_p(&mut self, path: &str) -> Result<(), String> {
            self.mkdirs.lock().expect("mkdir log").push(path.to_string());
            Ok(())
        }
        async fn put(&mut self, path: &str, bytes: &[u8]) -> Result<(), String> {
            self.puts.lock().expect("put log").push((path.to_string(), bytes.to_vec()));
            Ok(())
        }
        async fn remove(&mut self, path: &str) -> Result<(), String> {
            self.mkdirs.lock().expect("mkdir log").push(format!("rm:{path}"));
            Ok(())
        }
        async fn remove_tree(&mut self, path: &str) -> Result<(), String> {
            self.mkdirs.lock().expect("mkdir log").push(format!("rm:{path}"));
            Ok(())
        }
        async fn rename(&mut self, from: &str, to: &str) -> Result<(), String> {
            self.renames
                .lock()
                .expect("rename log")
                .push((from.to_string(), to.to_string()));
            Ok(())
        }
        async fn list_dir(&mut self, _path: &str) -> Result<Vec<(String, bool)>, String> {
            Ok(self.listing.clone())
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
        async fn chmod(&mut self, path: &str, mode: u32) -> Result<(), String> {
            self.chmods.lock().expect("chmod log").push((path.to_string(), mode));
            Ok(())
        }
        async fn stat(&mut self, path: &str) -> Result<RemoteStat, String> {
            self.stats
                .iter()
                .find(|(name, _)| name == path)
                .map(|(_, stat)| *stat)
                .ok_or_else(|| format!("missing stat: {path}"))
        }
        async fn read_dir_meta(&mut self, path: &str) -> Result<Vec<RemoteDirEntry>, String> {
            self.dir_meta
                .iter()
                .find(|(name, _)| name == path)
                .map(|(_, entries)| entries.clone())
                .ok_or_else(|| format!("missing dir: {path}"))
        }
        async fn canonicalize(&mut self, path: &str) -> Result<String, String> {
            self.realpaths
                .iter()
                .find(|(name, _)| name == path)
                .map(|(_, real)| real.clone())
                .ok_or_else(|| format!("missing realpath: {path}"))
        }
    }

    fn empty_fake() -> Fake {
        Fake {
            dirs: vec![],
            puts: Arc::new(std::sync::Mutex::new(vec![])),
            mkdirs: Arc::new(std::sync::Mutex::new(vec![])),
            files: vec![],
            listing: vec![],
            chmods: Arc::new(std::sync::Mutex::new(vec![])),
            renames: Arc::new(std::sync::Mutex::new(vec![])),
            stats: vec![],
            dir_meta: vec![],
            realpaths: vec![],
        }
    }

    fn password_settings() -> Value {
        json!({
            "sshServers": [{
                "id": "s1",
                "host": "example",
                "port": 22,
                "user": "me",
                "auth": "password"
            }]
        })
    }

    fn target() -> Value {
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

    fn frame(channel: &str, args: Vec<Value>) -> ClientFrame {
        ClientFrame {
            t: "invoke".to_string(),
            id: 7,
            channel: channel.to_string(),
            args,
        }
    }

    fn secret_password(id: &str, field: &str) -> Option<String> {
        if id == "s1" && field == "password" {
            Some("pw".to_string())
        } else {
            None
        }
    }

    #[test]
    fn missing_remote_dir_is_a_folder_error() {
        let mut fake = empty_fake();
        let error = futures_executor_block(test_mappings(
            &mut fake,
            &[Mapping { local: String::new(), remote: "/var/www".to_string() }],
        ));
        assert_eq!(error, Err("Remote folder not found: /var/www".to_string()));
    }

    #[test]
    fn write_remote_makes_parent_then_puts_bytes() {
        let mut fake = empty_fake();
        futures_executor_block(write_remote(&mut fake, "/var/www/a.txt", b"hi")).unwrap();
        assert_eq!(*fake.mkdirs.lock().expect("mkdir log"), vec!["/var/www".to_string()]);
        assert_eq!(
            *fake.puts.lock().expect("put log"),
            vec![("/var/www/a.txt".to_string(), b"hi".to_vec())]
        );
    }

    #[test]
    fn upload_mapped_skips_excluded_and_unmapped() {
        let plan = TargetPlan {
            deploy_mode: "save".to_string(),
            watch_mode: "watcher".to_string(),
            delete_remote: false,
            mappings: vec![Mapping { local: "src".to_string(), remote: "/s".to_string() }],
            exclusions: Some(vec!["src/skip".to_string()]),
        };
        let mut fake = empty_fake();
        let excluded = futures_executor_block(upload_mapped(&mut fake, &plan, "src/skip/a.txt", b"x"));
        assert_eq!(excluded, Err("Path is outside deploy mappings".to_string()));
        let unmapped = futures_executor_block(upload_mapped(&mut fake, &plan, "other/a.txt", b"x"));
        assert_eq!(unmapped, Err("Path is outside deploy mappings".to_string()));
        assert!(fake.puts.lock().expect("put log").is_empty());
    }

    #[tokio::test]
    async fn agent_auth_connects_once() {
        let settings = json!({
            "sshServers": [{ "id": "s1", "host": "h", "port": 22, "user": "u", "auth": "agent" }]
        });
        let calls = Arc::new(AtomicUsize::new(0));
        let calls2 = calls.clone();
        let reply = invoke_with(
            &frame("deploy:test", vec![target()]),
            &settings,
            |_id, _field| None,
            move |_server, auth| {
                calls2.fetch_add(1, Ordering::SeqCst);
                assert!(matches!(auth, Auth::Agent));
                async { Ok(Fake { dirs: vec!["/var/www".into()], ..empty_fake() }) }
            },
            None,
        )
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        match reply {
            ServerFrame::Result { ok: true, value: Some(value), .. } => {
                assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn unknown_server_does_not_connect() {
        let calls = Arc::new(AtomicUsize::new(0));
        let calls2 = calls.clone();
        let reply = invoke_with(
            &frame("deploy:test", vec![target()]),
            &json!({ "sshServers": [] }),
            secret_password,
            move |_server, _auth| {
                calls2.fetch_add(1, Ordering::SeqCst);
                async { Ok(empty_fake()) }
            },
            None,
        )
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert_eq!(reply_error(&reply), "SSH server not found in settings");
    }

    #[tokio::test]
    async fn password_test_connects_once_when_remote_dir_exists() {
        let calls = Arc::new(AtomicUsize::new(0));
        let calls2 = calls.clone();
        let reply = invoke_with(
            &frame("deploy:test", vec![target()]),
            &password_settings(),
            secret_password,
            move |_server, auth| {
                calls2.fetch_add(1, Ordering::SeqCst);
                assert!(matches!(auth, Auth::Password(ref pw) if pw == "pw"));
                async { Ok(Fake { dirs: vec!["/var/www".into()], ..empty_fake() }) }
            },
            None,
        )
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        match reply {
            ServerFrame::Result { ok: true, value: Some(value), .. } => {
                assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn list_dir_returns_entries_dirs_first() {
        let reply = invoke_with(
            &frame("deploy:list-dir", vec![target(), json!("/var/www")]),
            &password_settings(),
            secret_password,
            move |_server, _auth| {
                async {
                    Ok(Fake {
                        listing: vec![
                            ("b.txt".to_string(), false),
                            ("sub".to_string(), true),
                            ("a.txt".to_string(), false),
                        ],
                        ..empty_fake()
                    })
                }
            },
            None,
        )
        .await;
        match reply {
            ServerFrame::Result { ok: true, value: Some(value), .. } => {
                let entries = value.get("entries").and_then(Value::as_array).expect("entries");
                assert_eq!(entries.len(), 3);
                assert_eq!(entries[0].get("name").and_then(Value::as_str), Some("sub"));
                assert_eq!(entries[0].get("isDir").and_then(Value::as_bool), Some(true));
                assert_eq!(entries[1].get("name").and_then(Value::as_str), Some("a.txt"));
                assert_eq!(entries[2].get("name").and_then(Value::as_str), Some("b.txt"));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn list_dir_rejects_path_outside_mappings() {
        let reply = invoke_with(
            &frame("deploy:list-dir", vec![target(), json!("/other")]),
            &password_settings(),
            secret_password,
            move |_server, _auth| async { Ok(empty_fake()) },
            None,
        )
        .await;
        assert_eq!(reply_error(&reply), "Path is outside deploy mappings");
    }

    #[tokio::test]
    async fn read_file_returns_utf8_content() {
        let reply = invoke_with(
            &frame("deploy:read-file", vec![target(), json!("/var/www/a.txt")]),
            &password_settings(),
            secret_password,
            move |_server, _auth| {
                async {
                    Ok(Fake {
                        files: vec![("/var/www/a.txt".to_string(), b"hi".to_vec())],
                        ..empty_fake()
                    })
                }
            },
            None,
        )
        .await;
        match reply {
            ServerFrame::Result { ok: true, value: Some(value), .. } => {
                assert_eq!(value.get("content").and_then(Value::as_str), Some("hi"));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn read_file_rejects_binary() {
        let reply = invoke_with(
            &frame("deploy:read-file", vec![target(), json!("/var/www/a.bin")]),
            &password_settings(),
            secret_password,
            move |_server, _auth| {
                async {
                    Ok(Fake {
                        files: vec![("/var/www/a.bin".to_string(), vec![0u8, 65])],
                        ..empty_fake()
                    })
                }
            },
            None,
        )
        .await;
        assert_eq!(reply_error(&reply), "Binary file cannot be edited");
    }

    #[tokio::test]
    async fn chmod_passes_mode_through() {
        let chmods = Arc::new(std::sync::Mutex::new(Vec::<(String, u32)>::new()));
        let chmods2 = chmods.clone();
        let reply = invoke_with(
            &frame("deploy:chmod", vec![target(), json!("/var/www/a.txt"), json!(420)]),
            &password_settings(),
            secret_password,
            move |_server, _auth| {
                let chmods = chmods2.clone();
                async move { Ok(Fake { chmods, ..empty_fake() }) }
            },
            None,
        )
        .await;
        assert_eq!(chmods.lock().expect("chmod log").as_slice(), [("/var/www/a.txt".to_string(), 420)].as_slice());
        match reply {
            ServerFrame::Result { ok: true, value: Some(value), .. } => {
                assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
                assert_eq!(value.get("error"), Some(&Value::Null));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn chmod_rejects_non_numeric_mode() {
        let reply = invoke_with(
            &frame("deploy:chmod", vec![target(), json!("/var/www/a.txt"), json!("644")]),
            &password_settings(),
            secret_password,
            move |_server, _auth| async { Ok(empty_fake()) },
            None,
        )
        .await;
        assert_eq!(reply_error(&reply), "Invalid deploy target");
    }

    fn compare_project(dir: &Path) -> Value {
        json!({ "kind": "local", "dir": dir.to_string_lossy() })
    }

    fn compare_temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pwr-compare-{tag}-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).expect("compare temp dir");
        dir
    }

    fn stat(is_dir: bool, size: u64, mode: u32) -> RemoteStat {
        RemoteStat { is_dir, size, mtime_ms: 1000, mode }
    }

    fn dir_entry(name: &str, is_dir: bool, size: u64) -> RemoteDirEntry {
        RemoteDirEntry { name: name.to_string(), is_dir, is_symlink: false, size, mtime_ms: 1000 }
    }

    fn compare_rows(reply: &ServerFrame) -> Vec<Value> {
        match reply {
            ServerFrame::Result { ok: true, value: Some(value), .. } => {
                value.get("rows").and_then(Value::as_array).cloned().unwrap_or_default()
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn compare_omits_identical_files() {
        let dir = compare_temp("identical");
        std::fs::write(dir.join("a.txt"), b"hello").expect("write a");
        let reply = invoke_with(
            &frame("deploy:compare", vec![compare_project(&dir), target(), json!("")]),
            &password_settings(),
            secret_password,
            move |_server, _auth| async {
                Ok(Fake {
                    stats: vec![("/var/www".into(), stat(true, 0, 0o755)), ("/var/www/a.txt".into(), stat(false, 5, 0o644))],
                    dir_meta: vec![("/var/www".into(), vec![dir_entry("a.txt", false, 5)])],
                    realpaths: vec![("/var/www".into(), "/var/www".into())],
                    files: vec![("/var/www/a.txt".into(), b"hello".to_vec())],
                    ..empty_fake()
                })
            },
            None,
        )
        .await;
        std::fs::remove_dir_all(&dir).ok();
        match reply {
            ServerFrame::Result { ok: true, value: Some(value), .. } => {
                assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
                assert_eq!(value.get("rootRel").and_then(Value::as_str), Some(""));
                assert_eq!(value.get("remoteRoot").and_then(Value::as_str), Some("/var/www"));
                assert_eq!(value.get("rows").and_then(Value::as_array).map(|rows| rows.len()), Some(0));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn compare_reports_local_only() {
        let dir = compare_temp("local-only");
        std::fs::write(dir.join("a.txt"), b"hello").expect("write a");
        std::fs::write(dir.join("b.txt"), b"world").expect("write b");
        let reply = invoke_with(
            &frame("deploy:compare", vec![compare_project(&dir), target(), json!("")]),
            &password_settings(),
            secret_password,
            move |_server, _auth| async {
                Ok(Fake {
                    stats: vec![("/var/www".into(), stat(true, 0, 0o755)), ("/var/www/a.txt".into(), stat(false, 5, 0o644))],
                    dir_meta: vec![("/var/www".into(), vec![dir_entry("a.txt", false, 5)])],
                    realpaths: vec![("/var/www".into(), "/var/www".into())],
                    files: vec![("/var/www/a.txt".into(), b"hello".to_vec())],
                    ..empty_fake()
                })
            },
            None,
        )
        .await;
        std::fs::remove_dir_all(&dir).ok();
        let rows = compare_rows(&reply);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].get("path").and_then(Value::as_str), Some("b.txt"));
        assert_eq!(rows[0].get("status").and_then(Value::as_str), Some("local-only"));
        assert_eq!(rows[0].get("localSize").and_then(Value::as_u64), Some(5));
        assert_eq!(rows[0].get("remoteSize"), Some(&Value::Null));
        assert_eq!(rows[0].get("remoteMtime"), Some(&Value::Null));
    }

    #[tokio::test]
    async fn compare_reports_remote_only() {
        let dir = compare_temp("remote-only");
        std::fs::write(dir.join("a.txt"), b"hello").expect("write a");
        let reply = invoke_with(
            &frame("deploy:compare", vec![compare_project(&dir), target(), json!("")]),
            &password_settings(),
            secret_password,
            move |_server, _auth| async {
                Ok(Fake {
                    stats: vec![("/var/www".into(), stat(true, 0, 0o755)), ("/var/www/a.txt".into(), stat(false, 5, 0o644)), ("/var/www/b.txt".into(), stat(false, 5, 0o644))],
                    dir_meta: vec![("/var/www".into(), vec![dir_entry("a.txt", false, 5), dir_entry("b.txt", false, 5)])],
                    realpaths: vec![("/var/www".into(), "/var/www".into())],
                    files: vec![("/var/www/a.txt".into(), b"hello".to_vec())],
                    ..empty_fake()
                })
            },
            None,
        )
        .await;
        std::fs::remove_dir_all(&dir).ok();
        let rows = compare_rows(&reply);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].get("path").and_then(Value::as_str), Some("b.txt"));
        assert_eq!(rows[0].get("status").and_then(Value::as_str), Some("remote-only"));
        assert_eq!(rows[0].get("localSize"), Some(&Value::Null));
        assert_eq!(rows[0].get("remoteSize").and_then(Value::as_u64), Some(5));
    }

    #[tokio::test]
    async fn compare_reports_differ_for_same_size_different_bytes() {
        let dir = compare_temp("differ");
        std::fs::write(dir.join("a.txt"), b"hello").expect("write a");
        let reply = invoke_with(
            &frame("deploy:compare", vec![compare_project(&dir), target(), json!("")]),
            &password_settings(),
            secret_password,
            move |_server, _auth| async {
                Ok(Fake {
                    stats: vec![("/var/www".into(), stat(true, 0, 0o755)), ("/var/www/a.txt".into(), stat(false, 5, 0o644))],
                    dir_meta: vec![("/var/www".into(), vec![dir_entry("a.txt", false, 5)])],
                    realpaths: vec![("/var/www".into(), "/var/www".into())],
                    files: vec![("/var/www/a.txt".into(), b"world".to_vec())],
                    ..empty_fake()
                })
            },
            None,
        )
        .await;
        std::fs::remove_dir_all(&dir).ok();
        let rows = compare_rows(&reply);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].get("path").and_then(Value::as_str), Some("a.txt"));
        assert_eq!(rows[0].get("status").and_then(Value::as_str), Some("differ"));
        assert_eq!(rows[0].get("localSize").and_then(Value::as_u64), Some(5));
        assert_eq!(rows[0].get("remoteSize").and_then(Value::as_u64), Some(5));
    }

    #[tokio::test]
    async fn compare_omits_equal_large_files_without_reading() {
        let dir = compare_temp("large-equal");
        let size = MAX_COMPARE_CONTENT_BYTES + 1;
        std::fs::write(dir.join("big.bin"), vec![0u8; size as usize]).expect("write big");
        let reply = invoke_with(
            &frame("deploy:compare", vec![compare_project(&dir), target(), json!("")]),
            &password_settings(),
            secret_password,
            move |_server, _auth| async move {
                Ok(Fake {
                    stats: vec![("/var/www".into(), stat(true, 0, 0o755)), ("/var/www/big.bin".into(), stat(false, size, 0o644))],
                    dir_meta: vec![("/var/www".into(), vec![dir_entry("big.bin", false, size)])],
                    realpaths: vec![("/var/www".into(), "/var/www".into())],
                    ..empty_fake()
                })
            },
            None,
        )
        .await;
        std::fs::remove_dir_all(&dir).ok();
        let rows = compare_rows(&reply);
        assert_eq!(rows.len(), 0);
    }

    #[tokio::test]
    async fn compare_rejects_bad_args() {
        let reply = invoke_with(
            &frame("deploy:compare", vec![json!(42), target(), json!("")]),
            &password_settings(),
            secret_password,
            move |_server, _auth| async { Ok(empty_fake()) },
            None,
        )
        .await;
        match reply {
            ServerFrame::Result { ok: true, value: Some(value), .. } => {
                assert_eq!(value.get("error").and_then(Value::as_str), Some("Invalid deploy target"));
                assert_eq!(value.get("rootRel").and_then(Value::as_str), Some(""));
                assert_eq!(value.get("remoteRoot").and_then(Value::as_str), Some(""));
                assert_eq!(value.get("rows").and_then(Value::as_array).map(|rows| rows.len()), Some(0));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn compare_rejects_path_outside_mappings() {
        let bad_target = json!({
            "id": "",
            "serverId": "s1",
            "name": "t",
            "deployMode": "off",
            "watchMode": "watcher",
            "deleteRemote": false,
            "mappings": [{ "local": "src", "remote": "/s" }]
        });
        let reply = invoke_with(
            &frame("deploy:compare", vec![compare_project(Path::new(".")), bad_target, json!("other")]),
            &password_settings(),
            secret_password,
            move |_server, _auth| async { Ok(empty_fake()) },
            None,
        )
        .await;
        match reply {
            ServerFrame::Result { ok: true, value: Some(value), .. } => {
                assert_eq!(value.get("error").and_then(Value::as_str), Some("Path is outside deploy mappings"));
                assert_eq!(value.get("rootRel").and_then(Value::as_str), Some("other"));
                assert_eq!(value.get("remoteRoot").and_then(Value::as_str), Some(""));
                assert_eq!(value.get("rows").and_then(Value::as_array).map(|rows| rows.len()), Some(0));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    fn download_temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pwr-dl-{tag}-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).expect("download temp dir");
        dir
    }

    fn download_project(dir: &Path) -> Value {
        json!({ "kind": "native", "dir": dir.to_string_lossy() })
    }

    fn excluded_target(items: &[&str]) -> Value {
        let mut value = target();
        value["exclusions"] = json!(items);
        value
    }

    fn value_of(reply: &ServerFrame) -> Value {
        match reply {
            ServerFrame::Result { ok: true, value: Some(value), .. } => value.clone(),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn rename_passes_paths_through() {
        let renames = Arc::new(std::sync::Mutex::new(Vec::<(String, String)>::new()));
        let renames2 = renames.clone();
        let reply = invoke_with(
            &frame(
                "deploy:rename",
                vec![target(), json!("/var/www/a.txt"), json!("/var/www/b.txt")],
            ),
            &password_settings(),
            secret_password,
            move |_server, _auth| {
                let renames = renames2.clone();
                async move { Ok(Fake { renames, ..empty_fake() }) }
            },
            None,
        )
        .await;
        assert_eq!(
            renames.lock().expect("rename log").as_slice(),
            [("/var/www/a.txt".to_string(), "/var/www/b.txt".to_string())].as_slice()
        );
        let value = value_of(&reply);
        assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
        assert_eq!(value.get("error"), Some(&Value::Null));
    }

    #[tokio::test]
    async fn rename_rejects_path_outside_mappings() {
        let reply = invoke_with(
            &frame(
                "deploy:rename",
                vec![target(), json!("/var/www/a.txt"), json!("/other/b.txt")],
            ),
            &password_settings(),
            secret_password,
            move |_server, _auth| async { Ok(empty_fake()) },
            None,
        )
        .await;
        assert_eq!(reply_error(&reply), "Path is outside deploy mappings");
    }

    #[tokio::test]
    async fn delete_removes_tree() {
        let mkdirs = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let mkdirs2 = mkdirs.clone();
        let reply = invoke_with(
            &frame("deploy:delete", vec![target(), json!("/var/www/a.txt")]),
            &password_settings(),
            secret_password,
            move |_server, _auth| {
                let mkdirs = mkdirs2.clone();
                async move { Ok(Fake { mkdirs, ..empty_fake() }) }
            },
            None,
        )
        .await;
        assert_eq!(
            mkdirs.lock().expect("mkdir log").as_slice(),
            ["rm:/var/www/a.txt".to_string()].as_slice()
        );
        let value = value_of(&reply);
        assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
    }

    #[tokio::test]
    async fn stat_returns_dir_size_mode() {
        let reply = invoke_with(
            &frame("deploy:stat", vec![target(), json!("/var/www/a.txt")]),
            &password_settings(),
            secret_password,
            move |_server, _auth| async {
                Ok(Fake {
                    stats: vec![("/var/www/a.txt".into(), stat(false, 12, 0o755))],
                    ..empty_fake()
                })
            },
            None,
        )
        .await;
        let value = value_of(&reply);
        assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
        assert_eq!(value.get("isDir").and_then(Value::as_bool), Some(false));
        assert_eq!(value.get("size").and_then(Value::as_u64), Some(12));
        assert_eq!(value.get("mode").and_then(Value::as_u64), Some(493));
    }

    #[tokio::test]
    async fn stat_rejects_path_outside_mappings() {
        let reply = invoke_with(
            &frame("deploy:stat", vec![target(), json!("/other/a.txt")]),
            &password_settings(),
            secret_password,
            move |_server, _auth| async { Ok(empty_fake()) },
            None,
        )
        .await;
        let value = value_of(&reply);
        assert_eq!(value.get("ok").and_then(Value::as_bool), Some(false));
        assert_eq!(
            value.get("error").and_then(Value::as_str),
            Some("Path is outside deploy mappings")
        );
        assert_eq!(value.get("isDir").and_then(Value::as_bool), Some(false));
        assert_eq!(value.get("size").and_then(Value::as_u64), Some(0));
        assert_eq!(value.get("mode").and_then(Value::as_u64), Some(0));
    }

    #[tokio::test]
    async fn copy_file_reads_and_writes() {
        let puts = Arc::new(std::sync::Mutex::new(Vec::<(String, Vec<u8>)>::new()));
        let puts2 = puts.clone();
        let reply = invoke_with(
            &frame(
                "deploy:copy",
                vec![target(), json!("/var/www/a.txt"), json!("/var/www/b.txt")],
            ),
            &password_settings(),
            secret_password,
            move |_server, _auth| {
                let puts = puts2.clone();
                async move {
                    Ok(Fake {
                        puts,
                        stats: vec![("/var/www/a.txt".into(), stat(false, 2, 0o644))],
                        files: vec![("/var/www/a.txt".into(), b"hi".to_vec())],
                        ..empty_fake()
                    })
                }
            },
            None,
        )
        .await;
        assert_eq!(
            puts.lock().expect("put log").as_slice(),
            [("/var/www/b.txt".to_string(), b"hi".to_vec())].as_slice()
        );
        let value = value_of(&reply);
        assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
    }

    #[tokio::test]
    async fn copy_dir_recurses() {
        let puts = Arc::new(std::sync::Mutex::new(Vec::<(String, Vec<u8>)>::new()));
        let puts2 = puts.clone();
        let reply = invoke_with(
            &frame(
                "deploy:copy",
                vec![target(), json!("/var/www/dir"), json!("/var/www/dir2")],
            ),
            &password_settings(),
            secret_password,
            move |_server, _auth| {
                let puts = puts2.clone();
                async move {
                    Ok(Fake {
                        puts,
                        stats: vec![
                            ("/var/www/dir".into(), stat(true, 0, 0o755)),
                            ("/var/www/dir/a.txt".into(), stat(false, 2, 0o644)),
                        ],
                        dir_meta: vec![("/var/www/dir".into(), vec![dir_entry("a.txt", false, 2)])],
                        files: vec![("/var/www/dir/a.txt".into(), b"hi".to_vec())],
                        ..empty_fake()
                    })
                }
            },
            None,
        )
        .await;
        assert_eq!(
            puts.lock().expect("put log").as_slice(),
            [("/var/www/dir2/a.txt".to_string(), b"hi".to_vec())].as_slice()
        );
        let value = value_of(&reply);
        assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
    }

    #[tokio::test]
    async fn copy_reports_missing_source() {
        let reply = invoke_with(
            &frame(
                "deploy:copy",
                vec![target(), json!("/var/www/a.txt"), json!("/var/www/b.txt")],
            ),
            &password_settings(),
            secret_password,
            move |_server, _auth| async { Ok(empty_fake()) },
            None,
        )
        .await;
        assert_eq!(reply_error(&reply), "Remote file not found: /var/www/a.txt");
    }

    #[tokio::test]
    async fn download_here_writes_local_file() {
        let dir = download_temp("file");
        let reply = invoke_with(
            &frame(
                "deploy:download-here",
                vec![download_project(&dir), target(), json!("/var/www/a.txt")],
            ),
            &password_settings(),
            secret_password,
            move |_server, _auth| async {
                Ok(Fake {
                    stats: vec![("/var/www/a.txt".into(), stat(false, 2, 0o644))],
                    files: vec![("/var/www/a.txt".into(), b"hi".to_vec())],
                    ..empty_fake()
                })
            },
            None,
        )
        .await;
        let value = value_of(&reply);
        assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
        assert_eq!(value.get("uploaded").and_then(Value::as_u64), Some(1));
        assert_eq!(value.get("deleted").and_then(Value::as_u64), Some(0));
        assert_eq!(std::fs::read(dir.join("a.txt")).ok(), Some(b"hi".to_vec()));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn download_here_skips_excluded_entries() {
        let dir = download_temp("excluded-dir");
        let reply = invoke_with(
            &frame(
                "deploy:download-here",
                vec![
                    download_project(&dir),
                    excluded_target(&["sub/.git"]),
                    json!("/var/www/sub"),
                ],
            ),
            &password_settings(),
            secret_password,
            move |_server, _auth| async {
                Ok(Fake {
                    stats: vec![("/var/www/sub".into(), stat(true, 0, 0o755))],
                    dir_meta: vec![(
                        "/var/www/sub".into(),
                        vec![dir_entry(".git", true, 0)],
                    )],
                    ..empty_fake()
                })
            },
            None,
        )
        .await;
        let value = value_of(&reply);
        assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
        assert_eq!(value.get("uploaded").and_then(Value::as_u64), Some(0));
        assert!(!dir.join("sub").join(".git").join("config").exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn download_here_rejects_excluded_path() {
        let dir = download_temp("excluded-path");
        let reply = invoke_with(
            &frame(
                "deploy:download-here",
                vec![
                    download_project(&dir),
                    excluded_target(&[".git"]),
                    json!("/var/www/.git/config"),
                ],
            ),
            &password_settings(),
            secret_password,
            move |_server, _auth| async { Ok(empty_fake()) },
            None,
        )
        .await;
        assert_eq!(reply_error(&reply), "Path is excluded from sync");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn download_here_rejects_escaping_path() {
        let dir = download_temp("escape");
        let reply = invoke_with(
            &frame(
                "deploy:download-here",
                vec![
                    download_project(&dir),
                    target(),
                    json!("/var/www/../etc/passwd"),
                ],
            ),
            &password_settings(),
            secret_password,
            move |_server, _auth| async { Ok(empty_fake()) },
            None,
        )
        .await;
        assert_eq!(reply_error(&reply), "No local mapping for this path");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn download_here_rejects_ssh_project() {
        let reply = invoke_with(
            &frame(
                "deploy:download-here",
                vec![
                    json!({ "kind": "ssh", "dir": "/srv/app" }),
                    target(),
                    json!("/var/www/a.txt"),
                ],
            ),
            &password_settings(),
            secret_password,
            move |_server, _auth| async { Ok(empty_fake()) },
            None,
        )
        .await;
        assert_eq!(reply_error(&reply), "SSH project has no local folder");
    }

    fn reply_error(frame: &ServerFrame) -> String {
        match frame {
            ServerFrame::Result { ok: true, value: Some(value), .. } => {
                value.get("error").and_then(Value::as_str).unwrap_or("").to_string()
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    fn futures_executor_block<T>(future: impl Future<Output = T>) -> T {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("runtime");
        runtime.block_on(future)
    }
}
