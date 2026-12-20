use std::net::SocketAddr;
use std::path::Path;

use serde_json::{json, Map, Value};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;

use crate::pi::ssh::{connect_and_auth, Auth, SshServer};
use crate::rpc::frames::{ClientFrame, ServerFrame};
use crate::secrets::{self, ssh_secret};
use crate::settings;
use crate::window_state::user_data_dir;

pub struct ConnectPlan {
    pub forward_host: Option<String>,
    pub forward_port: Option<u16>,
    pub driver_host: String,
    pub driver_port: u16,
}

pub fn connect_plan(has_ssh: bool, db_host: &str, db_port: u16, local_port: u16) -> ConnectPlan {
    if has_ssh {
        ConnectPlan {
            forward_host: Some(db_host.to_string()),
            forward_port: Some(db_port),
            driver_host: "127.0.0.1".to_string(),
            driver_port: local_port,
        }
    } else {
        ConnectPlan {
            forward_host: None,
            forward_port: None,
            driver_host: db_host.to_string(),
            driver_port: db_port,
        }
    }
}

pub fn quote_pg(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

pub fn quote_mysql(ident: &str) -> String {
    format!("`{}`", ident.replace('`', "``"))
}

pub fn query_error(message: &str) -> Value {
    json!({
        "ok": false,
        "error": message,
        "columns": [],
        "rows": [],
        "rowsAffected": null,
        "isSelect": false
    })
}

pub async fn invoke(frame: &ClientFrame) -> ServerFrame {
    match frame.channel.as_str() {
        "db:connections-list" => connections_list(frame.id, frame.args.first()),
        "db:connection-save" => connection_save(frame.id, &frame.args).await,
        "db:connection-delete" => connection_delete(frame.id, &frame.args),
        "db:connection-test" => connection_test(frame.id, &frame.args).await,
        "db:query" => query(frame.id, &frame.args).await,
        "db:disconnect" => value(frame.id, json!({ "ok": true, "error": null })),
        "db:schemas" => schemas(frame.id, frame.args.first()).await,
        "db:tables" => tables(frame.id, &frame.args).await,
        _ => not_ported(frame.id),
    }
}

fn connections_list(id: u64, project_key: Option<&Value>) -> ServerFrame {
    let Some(key) = project_key.and_then(Value::as_str).filter(|key| !key.is_empty()) else {
        return value(id, json!({ "ok": false, "error": "Invalid request", "connections": [] }));
    };
    let settings = settings::get();
    let connections = settings
        .get("projectDbConnections")
        .and_then(|map| map.get(key))
        .cloned()
        .unwrap_or_else(|| json!([]));
    value(id, json!({ "ok": true, "error": null, "connections": connections }))
}

async fn connection_save(id: u64, args: &[Value]) -> ServerFrame {
    let (Some(key), Some(entry)) = (args.first().and_then(Value::as_str), args.get(1)) else {
        return value(id, json!({ "ok": false, "error": "Invalid request", "connections": [] }));
    };
    if key.is_empty() || entry.get("id").and_then(Value::as_str).is_none() {
        return value(id, json!({ "ok": false, "error": "Invalid connection", "connections": [] }));
    }
    let settings = settings::get();
    let mut map = settings.get("projectDbConnections").and_then(Value::as_object).cloned().unwrap_or_default();
    let mut list = map.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
    let entry_id = entry.get("id").and_then(Value::as_str).unwrap_or("");
    list.retain(|item| item.get("id").and_then(Value::as_str) != Some(entry_id));
    list.push(entry.clone());
    map.insert(key.to_string(), Value::Array(list));
    let saved = match settings::set(&json!({ "projectDbConnections": map })) {
        Ok(saved) => saved,
        Err(error) => return value(id, json!({ "ok": false, "error": error, "connections": [] })),
    };
    if let Some(secrets) = args.get(2).and_then(Value::as_object) {
        if let Err(error) = set_db_secrets(entry_id, secrets) {
            return value(id, json!({ "ok": false, "error": error, "connections": [] }));
        }
    }
    let connections = saved.get("projectDbConnections").and_then(|map| map.get(key)).cloned().unwrap_or_else(|| json!([]));
    value(id, json!({ "ok": true, "error": null, "connections": connections }))
}

fn connection_delete(id: u64, args: &[Value]) -> ServerFrame {
    let (Some(key), Some(connection_id)) = (args.first().and_then(Value::as_str), args.get(1).and_then(Value::as_str)) else {
        return value(id, json!({ "ok": false, "error": "Invalid request", "connections": [] }));
    };
    let settings = settings::get();
    let mut map = settings.get("projectDbConnections").and_then(Value::as_object).cloned().unwrap_or_default();
    let list = map.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
    let next: Vec<Value> = list.into_iter().filter(|item| item.get("id").and_then(Value::as_str) != Some(connection_id)).collect();
    map.insert(key.to_string(), Value::Array(next));
    let saved = match settings::set(&json!({ "projectDbConnections": map })) {
        Ok(saved) => saved,
        Err(error) => return value(id, json!({ "ok": false, "error": error, "connections": [] })),
    };
    let _ = delete_db_secrets(connection_id);
    let connections = saved.get("projectDbConnections").and_then(|map| map.get(key)).cloned().unwrap_or_else(|| json!([]));
    value(id, json!({ "ok": true, "error": null, "connections": connections }))
}

async fn connection_test(id: u64, args: &[Value]) -> ServerFrame {
    let Some(entry) = args.first() else {
        return value(id, json!({ "ok": false, "error": "Invalid connection", "serverVersion": null }));
    };
    let draft = args.get(1).and_then(Value::as_object);
    match run_sql(entry, draft, version_sql(entry), true).await {
        Ok(body) => {
            let version = body.get("rows").and_then(Value::as_array).and_then(|rows| rows.first()).and_then(Value::as_array).and_then(|row| row.first()).and_then(Value::as_str);
            value(id, json!({ "ok": true, "error": null, "serverVersion": version }))
        }
        Err(error) => value(id, json!({ "ok": false, "error": error, "serverVersion": null })),
    }
}

async fn query(id: u64, args: &[Value]) -> ServerFrame {
    let (Some(connection_id), Some(sql)) = (args.first().and_then(Value::as_str), args.get(1).and_then(Value::as_str)) else {
        return value(id, query_error("Invalid request"));
    };
    if connection_id.is_empty() || sql.trim().is_empty() {
        return value(id, query_error("Invalid request"));
    }
    let Some(entry) = find_connection(connection_id) else {
        return value(id, query_error("Connection not found"));
    };
    match run_sql(&entry, None, sql, false).await {
        Ok(body) => value(id, body),
        Err(error) => value(id, query_error(&error)),
    }
}

async fn schemas(id: u64, connection_id: Option<&Value>) -> ServerFrame {
    let Some(connection_id) = connection_id.and_then(Value::as_str).filter(|id| !id.is_empty()) else {
        return value(id, json!({ "ok": false, "error": "Invalid request", "schemas": [] }));
    };
    let Some(entry) = find_connection(connection_id) else {
        return value(id, json!({ "ok": false, "error": "Connection not found", "schemas": [] }));
    };
    let sql = if entry.get("kind").and_then(Value::as_str) == Some("mysql") {
        "SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT IN ('information_schema','mysql','performance_schema','sys') ORDER BY schema_name"
    } else {
        "SELECT nspname FROM pg_namespace WHERE nspname NOT IN ('pg_catalog','information_schema') AND nspname NOT LIKE 'pg_toast%' AND nspname NOT LIKE 'pg_temp%' ORDER BY nspname"
    };
    match run_sql(&entry, None, sql, true).await {
        Ok(body) => {
            let schemas = column0(&body);
            value(id, json!({ "ok": true, "error": null, "schemas": schemas }))
        }
        Err(error) => value(id, json!({ "ok": false, "error": error, "schemas": [] })),
    }
}

async fn tables(id: u64, args: &[Value]) -> ServerFrame {
    let (Some(connection_id), Some(schema)) = (args.first().and_then(Value::as_str), args.get(1).and_then(Value::as_str)) else {
        return value(id, json!({ "ok": false, "error": "Invalid request", "tables": [] }));
    };
    let Some(entry) = find_connection(connection_id) else {
        return value(id, json!({ "ok": false, "error": "Connection not found", "tables": [] }));
    };
    let sql = if entry.get("kind").and_then(Value::as_str) == Some("mysql") {
        format!("SELECT table_name FROM information_schema.tables WHERE table_schema = '{}' AND table_type = 'BASE TABLE' ORDER BY table_name", schema.replace('\'', "''"))
    } else {
        format!("SELECT tablename FROM pg_tables WHERE schemaname = '{}' ORDER BY tablename", schema.replace('\'', "''"))
    };
    match run_sql(&entry, None, &sql, true).await {
        Ok(body) => value(id, json!({ "ok": true, "error": null, "tables": column0(&body) })),
        Err(error) => value(id, json!({ "ok": false, "error": error, "tables": [] })),
    }
}

fn column0(body: &Value) -> Vec<Value> {
    body.get("rows")
        .and_then(Value::as_array)
        .map(|rows| rows.iter().filter_map(|row| row.as_array().and_then(|cells| cells.first()).cloned()).collect())
        .unwrap_or_default()
}

fn version_sql(entry: &Value) -> &'static str {
    if entry.get("kind").and_then(Value::as_str) == Some("mysql") {
        "SELECT VERSION()"
    } else {
        "SELECT version()"
    }
}

fn find_connection(id: &str) -> Option<Value> {
    let settings = settings::get();
    let map = settings.get("projectDbConnections")?.as_object()?;
    for list in map.values() {
        let Some(list) = list.as_array() else { continue };
        for entry in list {
            if entry.get("id").and_then(Value::as_str) == Some(id) {
                return Some(entry.clone());
            }
        }
    }
    None
}

async fn run_sql(entry: &Value, draft: Option<&Map<String, Value>>, sql: &str, select: bool) -> Result<Value, String> {
    let kind = entry.get("kind").and_then(Value::as_str).unwrap_or("postgres");
    let host = entry.get("host").and_then(Value::as_str).unwrap_or("127.0.0.1");
    let port = entry.get("port").and_then(Value::as_u64).unwrap_or(if kind == "mysql" { 3306 } else { 5432 }) as u16;
    let database = entry.get("database").and_then(Value::as_str).unwrap_or("");
    let user = entry.get("user").and_then(Value::as_str).unwrap_or("");
    let connection_id = entry.get("id").and_then(Value::as_str).unwrap_or("");
    let password = draft.and_then(|map| map.get("password")).and_then(Value::as_str).map(str::to_string).or_else(|| db_secret(connection_id, "password"));
    let (driver_host, driver_port, _forward) = open_endpoint(entry, draft, host, port).await?;
    if kind == "mysql" {
        mysql_query(&driver_host, driver_port, user, password.as_deref(), database, sql, select).await
    } else {
        pg_query(&driver_host, driver_port, user, password.as_deref(), database, sql, select).await
    }
}

async fn open_endpoint(entry: &Value, draft: Option<&Map<String, Value>>, db_host: &str, db_port: u16) -> Result<(String, u16, Option<SocketAddr>), String> {
    let ssh = entry.get("ssh").filter(|value| !value.is_null());
    let Some(ssh) = ssh else {
        let plan = connect_plan(false, db_host, db_port, 0);
        return Ok((plan.driver_host, plan.driver_port, None));
    };
    let (server, auth) = ssh_auth(ssh, draft, entry.get("id").and_then(Value::as_str).unwrap_or(""))?;
    let known = user_data_dir().join("ssh-known-hosts.json");
    let handle = connect_and_auth(&server, auth, &known).await?;
    let listener = TcpListener::bind("127.0.0.1:0").await.map_err(|error| error.to_string())?;
    let addr = listener.local_addr().map_err(|error| error.to_string())?;
    let plan = connect_plan(true, db_host, db_port, addr.port());
    let dst_host = plan.forward_host.clone().unwrap_or_default();
    let dst_port = plan.forward_port.unwrap_or(db_port);
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, peer)) = listener.accept().await else { break };
            let Ok(channel) = handle.channel_open_direct_tcpip(dst_host.clone(), u32::from(dst_port), "127.0.0.1", u32::from(peer.port())).await else {
                break;
            };
            let mut remote = channel.into_stream();
            tokio::spawn(async move {
                let _ = tokio::io::copy_bidirectional(&mut sock, &mut remote).await;
                let _ = sock.shutdown().await;
            });
        }
    });
    Ok((plan.driver_host, plan.driver_port, Some(addr)))
}

fn ssh_auth(ssh: &Value, draft: Option<&Map<String, Value>>, connection_id: &str) -> Result<(SshServer, Auth), String> {
    if let Some(server_id) = ssh.get("serverId").and_then(Value::as_str).filter(|id| !id.is_empty()) {
        let settings = settings::get();
        let servers = settings.get("sshServers").and_then(Value::as_array).ok_or_else(|| "SSH server not found in settings".to_string())?;
        let server = servers.iter().find(|server| server.get("id").and_then(Value::as_str) == Some(server_id)).ok_or_else(|| "SSH server not found in settings".to_string())?;
        let cfg = SshServer {
            host: server.get("host").and_then(Value::as_str).unwrap_or("").to_string(),
            port: server.get("port").and_then(Value::as_u64).unwrap_or(22) as u16,
            user: server.get("user").and_then(Value::as_str).unwrap_or("").to_string(),
        };
        let auth = match server.get("auth").and_then(Value::as_str).unwrap_or("password") {
            "agent" => return Err("ssh agent auth is not supported".to_string()),
            "key" => Auth::Key {
                path: Path::new(server.get("keyPath").and_then(Value::as_str).ok_or_else(|| "SSH key path is not set".to_string())?).to_path_buf(),
                passphrase: ssh_secret(server_id, "keyPassphrase"),
            },
            _ => Auth::Password(ssh_secret(server_id, "password").ok_or_else(|| "SSH password is not set".to_string())?),
        };
        return Ok((cfg, auth));
    }
    let cfg = SshServer {
        host: ssh.get("host").and_then(Value::as_str).unwrap_or("").to_string(),
        port: ssh.get("port").and_then(Value::as_u64).unwrap_or(22) as u16,
        user: ssh.get("user").and_then(Value::as_str).unwrap_or("").to_string(),
    };
    let auth = match ssh.get("auth").and_then(Value::as_str).unwrap_or("password") {
        "agent" => return Err("ssh agent auth is not supported".to_string()),
        "key" => Auth::Key {
            path: Path::new(ssh.get("keyPath").and_then(Value::as_str).ok_or_else(|| "SSH key path is not set".to_string())?).to_path_buf(),
            passphrase: draft.and_then(|map| map.get("sshKeyPassphrase")).and_then(Value::as_str).map(str::to_string).or_else(|| db_secret(connection_id, "sshKeyPassphrase")),
        },
        _ => Auth::Password(
            draft.and_then(|map| map.get("sshPassword")).and_then(Value::as_str).map(str::to_string).or_else(|| db_secret(connection_id, "sshPassword")).ok_or_else(|| "SSH password is not set".to_string())?,
        ),
    };
    Ok((cfg, auth))
}

async fn pg_query(host: &str, port: u16, user: &str, password: Option<&str>, database: &str, sql: &str, force_select: bool) -> Result<Value, String> {
    let mut config = tokio_postgres::Config::new();
    config.host(host).port(port).user(user).dbname(database);
    if let Some(password) = password {
        config.password(password);
    }
    let (client, connection) = config.connect(tokio_postgres::NoTls).await.map_err(|error| error.to_string())?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    let messages = client.simple_query(sql).await.map_err(|error| error.to_string())?;
    let mut columns = Vec::new();
    let mut rows = Vec::new();
    let mut affected = None;
    for message in messages {
        match message {
            tokio_postgres::SimpleQueryMessage::RowDescription(desc) => {
                columns = desc.iter().map(|column| json!({ "name": column.name(), "type": null })).collect();
            }
            tokio_postgres::SimpleQueryMessage::Row(row) => {
                let mut cells = Vec::new();
                for index in 0..row.len() {
                    cells.push(Value::String(row.get(index).unwrap_or("").to_string()));
                }
                rows.push(Value::Array(cells));
            }
            tokio_postgres::SimpleQueryMessage::CommandComplete(count) => affected = Some(count),
            _ => {}
        }
    }
    let is_select = force_select || !rows.is_empty() || is_select_sql(sql);
    Ok(json!({
        "ok": true,
        "error": null,
        "columns": columns,
        "rows": rows,
        "rowsAffected": if is_select { Value::Null } else { json!(affected) },
        "isSelect": is_select
    }))
}

async fn mysql_query(host: &str, port: u16, user: &str, password: Option<&str>, database: &str, sql: &str, force_select: bool) -> Result<Value, String> {
    let opts = mysql_async::OptsBuilder::default()
        .ip_or_hostname(host)
        .tcp_port(port)
        .user(Some(user))
        .db_name(Some(database))
        .pass(password);
    let pool = mysql_async::Pool::new(opts);
    let mut conn = pool.get_conn().await.map_err(|error| error.to_string())?;
    let result: Vec<mysql_async::Row> = mysql_async::prelude::Queryable::query(&mut conn, sql).await.map_err(|error| error.to_string())?;
    let mut columns = Vec::new();
    let mut rows = Vec::new();
    if let Some(first) = result.first() {
        columns = first.columns_ref().iter().map(|column| json!({ "name": column.name_str(), "type": null })).collect();
    }
    for row in &result {
        let mut cells = Vec::new();
        for index in 0..row.len() {
            let text: Option<String> = row.get(index).and_then(|value: mysql_async::Value| match value {
                mysql_async::Value::NULL => None,
                mysql_async::Value::Bytes(bytes) => Some(String::from_utf8_lossy(&bytes).into_owned()),
                other => Some(other.as_sql(false)),
            });
            cells.push(match text {
                Some(text) => Value::String(text),
                None => Value::Null,
            });
        }
        rows.push(Value::Array(cells));
    }
    let _ = pool.disconnect().await;
    let is_select = force_select || !rows.is_empty() || is_select_sql(sql);
    Ok(json!({
        "ok": true,
        "error": null,
        "columns": columns,
        "rows": rows,
        "rowsAffected": if is_select { Value::Null } else { json!(0) },
        "isSelect": is_select
    }))
}

fn is_select_sql(sql: &str) -> bool {
    let word = sql.trim().split_whitespace().next().unwrap_or("").to_ascii_lowercase();
    matches!(word.as_str(), "select" | "show" | "explain" | "with")
}

fn secrets_path() -> std::path::PathBuf {
    user_data_dir().join("db-secrets.json")
}

fn read_secrets() -> Map<String, Value> {
    std::fs::read_to_string(secrets_path())
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value.get("connections").and_then(Value::as_object).cloned())
        .unwrap_or_default()
}

fn set_db_secrets(id: &str, patch: &Map<String, Value>) -> Result<(), String> {
    if settings::user_data_protected() {
        return Err("settings path is protected".to_string());
    }
    let mut all = read_secrets();
    let mut entry = all.get(id).and_then(Value::as_object).cloned().unwrap_or_default();
    for field in ["password", "sshPassword", "sshKeyPassphrase"] {
        match patch.get(field) {
            Some(Value::Null) => {
                entry.remove(field);
            }
            Some(Value::String(text)) => {
                let stored = secrets::encrypt(text)?;
                entry.insert(field.to_string(), json!(stored));
            }
            _ => {}
        }
    }
    if entry.is_empty() {
        all.remove(id);
    } else {
        all.insert(id.to_string(), Value::Object(entry));
    }
    settings::write_json_atomic(&secrets_path(), &json!({ "connections": all }), false).map_err(|error| error.to_string())
}

fn delete_db_secrets(id: &str) -> Result<(), String> {
    if settings::user_data_protected() {
        return Err("settings path is protected".to_string());
    }
    let mut all = read_secrets();
    all.remove(id);
    settings::write_json_atomic(&secrets_path(), &json!({ "connections": all }), false).map_err(|error| error.to_string())
}

fn db_secret(id: &str, field: &str) -> Option<String> {
    let stored = read_secrets().get(id)?.get(field)?.as_str()?.to_string();
    secrets::decrypt(&stored).ok()
}

fn value(id: u64, body: Value) -> ServerFrame {
    ServerFrame::Result { id, ok: true, value: Some(body), error: None }
}

fn not_ported(id: u64) -> ServerFrame {
    ServerFrame::Result { id, ok: false, value: None, error: Some("not_ported".to_string()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ssh_tunnel_target_is_the_db_host_and_driver_uses_loopback() {
        let plan = connect_plan(true, "db.internal", 5432, 43111);
        assert_eq!(plan.forward_host.as_deref(), Some("db.internal"));
        assert_eq!(plan.forward_port, Some(5432));
        assert_eq!(plan.driver_host, "127.0.0.1");
        assert_eq!(plan.driver_port, 43111);
        assert_ne!(plan.driver_host, "db.internal");
    }

    #[test]
    fn direct_connect_uses_the_db_host() {
        let plan = connect_plan(false, "db.internal", 3306, 1);
        assert!(plan.forward_host.is_none());
        assert_eq!(plan.driver_host, "db.internal");
        assert_eq!(plan.driver_port, 3306);
    }

    #[test]
    fn auth_error_text_is_preserved() {
        let message = "password authentication failed for user \"u\"";
        let body = query_error(message);
        assert_eq!(body.get("error").and_then(Value::as_str), Some(message));
        assert_eq!(body.get("ok").and_then(Value::as_bool), Some(false));
    }

    #[test]
    fn identifiers_are_quoted() {
        assert_eq!(quote_pg("a\"b"), "\"a\"\"b\"");
        assert_eq!(quote_mysql("a`b"), "`a``b`");
    }

    #[test]
    fn secrets_file_is_under_user_data_not_production_settings() {
        let path = secrets_path();
        assert!(!settings::is_production_path(&path));
        assert_eq!(path.file_name().and_then(|name| name.to_str()), Some("db-secrets.json"));
    }
}
