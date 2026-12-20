use std::future::Future;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::pi::ssh::{Auth, SshServer};
use crate::rpc::frames::{ClientFrame, ServerFrame};

use super::{upload_remote, Mapping, TargetPlan};

pub trait SftpOps {
    async fn is_dir(&mut self, path: &str) -> Result<bool, String>;
    async fn mkdir_p(&mut self, path: &str) -> Result<(), String>;
    async fn put(&mut self, path: &str, bytes: &[u8]) -> Result<(), String>;
    async fn remove(&mut self, path: &str) -> Result<(), String>;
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
        "agent" => Err("ssh agent auth is not supported".to_string()),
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

async fn open_target<F, Fut, S, Sec>(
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

fn value_frame(id: u64, value: Value) -> ServerFrame {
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
        puts: Vec<(String, Vec<u8>)>,
        mkdirs: Vec<String>,
    }

    impl SftpOps for Fake {
        async fn is_dir(&mut self, path: &str) -> Result<bool, String> {
            Ok(self.dirs.iter().any(|dir| dir == path))
        }
        async fn mkdir_p(&mut self, path: &str) -> Result<(), String> {
            self.mkdirs.push(path.to_string());
            Ok(())
        }
        async fn put(&mut self, path: &str, bytes: &[u8]) -> Result<(), String> {
            self.puts.push((path.to_string(), bytes.to_vec()));
            Ok(())
        }
        async fn remove(&mut self, path: &str) -> Result<(), String> {
            self.mkdirs.push(format!("rm:{path}"));
            Ok(())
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
            "serverId": "s1",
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
        let mut fake = Fake { dirs: vec![], puts: vec![], mkdirs: vec![] };
        let error = futures_executor_block(test_mappings(
            &mut fake,
            &[Mapping { local: String::new(), remote: "/var/www".to_string() }],
        ));
        assert_eq!(error, Err("Remote folder not found: /var/www".to_string()));
    }

    #[test]
    fn write_remote_makes_parent_then_puts_bytes() {
        let mut fake = Fake { dirs: vec![], puts: vec![], mkdirs: vec![] };
        futures_executor_block(write_remote(&mut fake, "/var/www/a.txt", b"hi")).unwrap();
        assert_eq!(fake.mkdirs, vec!["/var/www".to_string()]);
        assert_eq!(fake.puts, vec![("/var/www/a.txt".to_string(), b"hi".to_vec())]);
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
        let mut fake = Fake { dirs: vec![], puts: vec![], mkdirs: vec![] };
        let excluded = futures_executor_block(upload_mapped(&mut fake, &plan, "src/skip/a.txt", b"x"));
        assert_eq!(excluded, Err("Path is outside deploy mappings".to_string()));
        let unmapped = futures_executor_block(upload_mapped(&mut fake, &plan, "other/a.txt", b"x"));
        assert_eq!(unmapped, Err("Path is outside deploy mappings".to_string()));
        assert!(fake.puts.is_empty());
    }

    #[tokio::test]
    async fn agent_auth_does_not_connect() {
        let settings = json!({
            "sshServers": [{ "id": "s1", "host": "h", "port": 22, "user": "u", "auth": "agent" }]
        });
        let calls = Arc::new(AtomicUsize::new(0));
        let calls2 = calls.clone();
        let reply = invoke_with(
            &frame("deploy:test", vec![target()]),
            &settings,
            |_id, _field| None,
            move |_server, _auth| {
                calls2.fetch_add(1, Ordering::SeqCst);
                async { Ok(Fake { dirs: vec!["/var/www".into()], puts: vec![], mkdirs: vec![] }) }
            },
            None,
        )
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert_eq!(reply_error(&reply), "ssh agent auth is not supported");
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
                async { Ok(Fake { dirs: vec![], puts: vec![], mkdirs: vec![] }) }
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
                async { Ok(Fake { dirs: vec!["/var/www".into()], puts: vec![], mkdirs: vec![] }) }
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
    async fn list_dir_stays_not_ported() {
        let reply = invoke_with(
            &frame("deploy:list-dir", vec![]),
            &json!({}),
            |_id, _field| None,
            |_server, _auth| async { Ok(Fake { dirs: vec![], puts: vec![], mkdirs: vec![] }) },
            None,
        )
        .await;
        match reply {
            ServerFrame::Result { ok: false, error: Some(error), .. } => assert_eq!(error, "not_ported"),
            other => panic!("unexpected {other:?}"),
        }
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
