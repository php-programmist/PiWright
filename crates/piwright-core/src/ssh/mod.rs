use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::pi::ssh::{
    connect_and_auth, login_shell_command, ssh_exec_buffered, Auth, KnownHosts, SshServer,
};
use crate::rpc::frames::{ClientFrame, ServerFrame};
use crate::secrets;
use crate::window_state::user_data_dir;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const EXEC_TIMEOUT: Duration = Duration::from_secs(15);
const PI_LOOKUP_COMMAND: &str = r#"command -v pi 2>/dev/null || { [ -x "$HOME/.local/bin/pi" ] && echo "$HOME/.local/bin/pi"; } || { [ -x /usr/local/bin/pi ] && echo /usr/local/bin/pi; }"#;

pub async fn invoke(frame: &ClientFrame) -> ServerFrame {
    match frame.channel.as_str() {
        "ssh:test" => ssh_test(frame.id, &frame.args).await,
        "ssh:list-dir" => ssh_list_dir(frame.id, &frame.args).await,
        "ssh:set-secret" => ssh_set_secret(frame.id, &frame.args),
        "ssh:secret-status" => ssh_secret_status(frame.id, &frame.args),
        "ssh:forget-host-key" => ssh_forget_host_key(frame.id, &frame.args),
        _ => ServerFrame::Result {
            id: frame.id,
            ok: false,
            value: None,
            error: Some("not_ported".to_string()),
        },
    }
}

fn value_result(id: u64, value: Value) -> ServerFrame {
    ServerFrame::Result {
        id,
        ok: true,
        value: Some(value),
        error: None,
    }
}

struct ServerEntry {
    id: String,
    host: String,
    port: u16,
    user: String,
    auth: String,
    key_path: Option<String>,
}

fn parse_server(value: Option<&Value>) -> Option<ServerEntry> {
    let raw = value?.as_object()?;
    for field in ["name", "keyPath", "workingDir"] {
        if raw.get(field).is_some_and(|value| !value.is_string()) {
            return None;
        }
    }
    let id = raw.get("id").and_then(Value::as_str).filter(|id| !id.is_empty())?;
    let host = raw.get("host").and_then(Value::as_str).filter(|host| !host.is_empty())?;
    let user = raw.get("user").and_then(Value::as_str).filter(|user| !user.is_empty())?;
    let auth = raw
        .get("auth")
        .and_then(Value::as_str)
        .filter(|auth| matches!(*auth, "password" | "key" | "agent"))?;
    let port = raw
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|port| u16::try_from(port).ok())?;
    Some(ServerEntry {
        id: id.to_string(),
        host: host.to_string(),
        port,
        user: user.to_string(),
        auth: auth.to_string(),
        key_path: raw.get("keyPath").and_then(Value::as_str).map(str::to_string),
    })
}

fn secret_input(value: Option<&Value>) -> Option<&Map<String, Value>> {
    let raw = value?.as_object()?;
    for field in ["password", "keyPassphrase"] {
        if raw.get(field).is_some_and(|value| !value.is_string()) {
            return None;
        }
    }
    Some(raw)
}

fn resolve_auth(server: &ServerEntry, explicit: Option<&Map<String, Value>>) -> Result<Auth, String> {
    let secret = |field: &str| match explicit {
        Some(secret) => secret.get(field).and_then(Value::as_str).map(str::to_string),
        None => secrets::ssh_secret(&server.id, field),
    };
    match server.auth.as_str() {
        "agent" => Ok(Auth::Agent),
        "key" => {
            let path = server
                .key_path
                .clone()
                .filter(|path| !path.is_empty())
                .ok_or_else(|| "ssh key path is missing".to_string())?;
            Ok(Auth::Key {
                path: PathBuf::from(path),
                passphrase: secret("keyPassphrase"),
            })
        }
        _ => Ok(Auth::Password(secret("password").unwrap_or_default())),
    }
}

fn target_server(server: &ServerEntry) -> SshServer {
    SshServer {
        host: server.host.clone(),
        port: server.port,
        user: server.user.clone(),
    }
}

fn test_failure(id: u64, error: &str) -> ServerFrame {
    value_result(
        id,
        json!({ "ok": false, "error": error, "fingerprint": null, "home": null, "piPath": null }),
    )
}

fn list_failure(id: u64, path: &str, error: &str) -> ServerFrame {
    value_result(id, json!({ "ok": false, "error": error, "path": path, "entries": [] }))
}

async fn exec_text(
    server: &SshServer,
    auth: &Auth,
    known_hosts: &Path,
    command: &str,
) -> Option<String> {
    let command = login_shell_command(command);
    let result = tokio::time::timeout(
        EXEC_TIMEOUT,
        ssh_exec_buffered(server, auth.clone(), known_hosts, &command, &[]),
    )
    .await
    .ok()?
    .ok()?;
    result
        .stdout
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(str::to_string)
}

async fn ssh_test(id: u64, args: &[Value]) -> ServerFrame {
    let Some(server) = parse_server(args.first()) else {
        return test_failure(id, "Invalid server");
    };
    let auth = match resolve_auth(&server, secret_input(args.get(1))) {
        Ok(auth) => auth,
        Err(error) => return test_failure(id, &error),
    };
    let target = target_server(&server);
    let known_hosts = user_data_dir().join("ssh-known-hosts.json");
    match tokio::time::timeout(
        CONNECT_TIMEOUT,
        connect_and_auth(&target, auth.clone(), &known_hosts),
    )
    .await
    {
        Err(_) => return test_failure(id, "ssh connect timed out"),
        Ok(Err(error)) => return test_failure(id, &error),
        Ok(Ok(_)) => {}
    }
    let fingerprint = KnownHosts::new(known_hosts.clone()).fingerprint(&target.host, target.port);
    let home = exec_text(&target, &auth, &known_hosts, "echo \"$HOME\"").await;
    let pi_path = exec_text(&target, &auth, &known_hosts, PI_LOOKUP_COMMAND).await;
    value_result(
        id,
        json!({
            "ok": true,
            "error": null,
            "fingerprint": fingerprint,
            "home": home,
            "piPath": pi_path,
        }),
    )
}

async fn ssh_list_dir(id: u64, args: &[Value]) -> ServerFrame {
    let (Some(server), Some(path)) = (
        parse_server(args.first()),
        args.get(1).and_then(Value::as_str),
    ) else {
        return list_failure(id, "", "Invalid request");
    };
    let auth = match resolve_auth(&server, secret_input(args.get(2))) {
        Ok(auth) => auth,
        Err(error) => return list_failure(id, path, &error),
    };
    let target = target_server(&server);
    let mut entries = match tokio::time::timeout(
        CONNECT_TIMEOUT,
        crate::deploy::russh_sftp::list_dir(target, auth, path),
    )
    .await
    {
        Err(_) => return list_failure(id, path, "ssh connect timed out"),
        Ok(Err(error)) => return list_failure(id, path, &error),
        Ok(Ok(entries)) => entries,
    };
    entries.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| a.0.to_lowercase().cmp(&b.0.to_lowercase()))
            .then_with(|| a.0.cmp(&b.0))
    });
    let entries: Vec<Value> = entries
        .into_iter()
        .map(|(name, is_dir)| json!({ "name": name, "isDir": is_dir }))
        .collect();
    value_result(
        id,
        json!({ "ok": true, "error": null, "path": path, "entries": entries }),
    )
}

fn ssh_set_secret(id: u64, args: &[Value]) -> ServerFrame {
    let server_id = match args.first().and_then(Value::as_str) {
        Some(server_id) if !server_id.is_empty() => server_id,
        _ => return value_result(id, json!({ "ok": false, "error": "Invalid request" })),
    };
    let patch = match args.get(1).and_then(Value::as_object) {
        Some(patch) => patch,
        None => return value_result(id, json!({ "ok": false, "error": "Invalid request" })),
    };
    match secrets::ssh_set_secret(server_id, patch) {
        Ok(()) => value_result(id, json!({ "ok": true, "error": null })),
        Err(error) => value_result(id, json!({ "ok": false, "error": error })),
    }
}

fn ssh_secret_status(id: u64, args: &[Value]) -> ServerFrame {
    let server_id = args.first().and_then(Value::as_str).unwrap_or("");
    let (has_password, has_key_passphrase) = secrets::ssh_secret_status(server_id);
    value_result(
        id,
        json!({ "hasPassword": has_password, "hasKeyPassphrase": has_key_passphrase }),
    )
}

fn ssh_forget_host_key(id: u64, args: &[Value]) -> ServerFrame {
    let server = match args.first().and_then(Value::as_object) {
        Some(server) => server,
        None => return value_result(id, json!({ "ok": false, "error": "Invalid server" })),
    };
    let host = server.get("host").and_then(Value::as_str).unwrap_or("");
    let user = server.get("user").and_then(Value::as_str).unwrap_or("");
    let auth = server.get("auth").and_then(Value::as_str).unwrap_or("");
    let port = server
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|port| u16::try_from(port).ok());
    let valid = server.get("id").and_then(Value::as_str).is_some()
        && !host.is_empty()
        && !user.is_empty()
        && matches!(auth, "password" | "key" | "agent")
        && port.is_some();
    let port = match port {
        Some(port) if valid => port,
        _ => return value_result(id, json!({ "ok": false, "error": "Invalid server" })),
    };
    let path = user_data_dir().join("ssh-known-hosts.json");
    match KnownHosts::new(path).forget(host, port) {
        Ok(()) => value_result(id, json!({ "ok": true, "error": null })),
        Err(error) => value_result(id, json!({ "ok": false, "error": error })),
    }
}
