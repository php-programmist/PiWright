use std::net::SocketAddr;
use std::path::Path;
use std::time::Duration;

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

fn quote_for(mysql: bool) -> fn(&str) -> String {
    if mysql {
        quote_mysql
    } else {
        quote_pg
    }
}

fn sql_literal(value: Option<&str>, mysql: bool) -> String {
    let Some(text) = value else {
        return "NULL".to_string();
    };
    let escaped = text.replace('\'', "''");
    let escaped = if mysql {
        escaped.replace('\\', "\\\\")
    } else {
        escaped
    };
    format!("'{}'", escaped)
}

fn build_select_sql(schema: &str, table: &str, limit: i64, offset: i64, order: Option<(&str, bool)>, filters: &[(&str, &str)], mysql: bool) -> (String, String) {
    let quote = quote_for(mysql);
    let target = format!("{}.{}", quote(schema), quote(table));
    let clauses: Vec<String> = filters
        .iter()
        .map(|(column, value)| format!("{} = {}", quote(column), sql_literal(Some(value), mysql)))
        .collect();
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", clauses.join(" AND "))
    };
    let order_sql = match order {
        Some((column, desc)) => format!(" ORDER BY {} {}", quote(column), if desc { "DESC" } else { "ASC" }),
        None => String::new(),
    };
    (
        format!("SELECT * FROM {}{}{} LIMIT {} OFFSET {}", target, where_sql, order_sql, limit, offset),
        format!("SELECT count(*) AS total FROM {}{}", target, where_sql),
    )
}

enum ChangeKind {
    Insert,
    Update,
    Delete,
}

struct PendingChange {
    kind: ChangeKind,
    keys: Map<String, Value>,
    values: Map<String, Value>,
}

fn build_change_statements(schema: &str, table: &str, primary_keys: &[String], changes: &[PendingChange], mysql: bool) -> Vec<String> {
    let quote = quote_for(mysql);
    let target = format!("{}.{}", quote(schema), quote(table));
    changes
        .iter()
        .map(|change| {
            let where_sql = primary_keys
                .iter()
                .map(|pk| format!("{} = {}", quote(pk), sql_literal(change.keys.get(pk).and_then(Value::as_str), mysql)))
                .collect::<Vec<String>>()
                .join(" AND ");
            match change.kind {
                ChangeKind::Delete => format!("DELETE FROM {} WHERE {}", target, where_sql),
                ChangeKind::Insert => {
                    let columns: Vec<String> = change.values.keys().map(|column| quote(column)).collect();
                    let values: Vec<String> = change.values.values().map(|value| sql_literal(value.as_str(), mysql)).collect();
                    format!("INSERT INTO {} ({}) VALUES ({})", target, columns.join(", "), values.join(", "))
                }
                ChangeKind::Update => {
                    let sets: Vec<String> = change
                        .values
                        .iter()
                        .map(|(column, value)| format!("{} = {}", quote(column), sql_literal(value.as_str(), mysql)))
                        .collect();
                    format!("UPDATE {} SET {} WHERE {}", target, sets.join(", "), where_sql)
                }
            }
        })
        .collect()
}

fn primary_key_sql(schema: &str, table: &str, mysql: bool) -> String {
    format!(
        "SELECT kcu.column_name AS name FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema WHERE tc.table_schema = {} AND tc.table_name = {} AND tc.constraint_type = 'PRIMARY KEY' ORDER BY kcu.ordinal_position",
        sql_literal(Some(schema), mysql),
        sql_literal(Some(table), mysql)
    )
}

struct TableDataInput {
    connection_id: String,
    schema: String,
    table: String,
    limit: i64,
    offset: i64,
    order: Option<(String, bool)>,
    filters: Vec<(String, String)>,
}

fn parse_table_data(value: &Value) -> Option<TableDataInput> {
    let raw = value.as_object()?;
    let connection_id = raw.get("connectionId")?.as_str().filter(|text| !text.is_empty())?.to_string();
    let schema = raw.get("schema")?.as_str().filter(|text| !text.is_empty())?.to_string();
    let table = raw.get("table")?.as_str().filter(|text| !text.is_empty())?.to_string();
    let limit = raw.get("limit")?.as_i64()?;
    if !(1..=1000).contains(&limit) {
        return None;
    }
    let offset = raw.get("offset")?.as_i64()?;
    if offset < 0 {
        return None;
    }
    let order = match raw.get("orderBy") {
        None | Some(Value::Null) => None,
        Some(order) => {
            let order = order.as_object()?;
            Some((order.get("column")?.as_str().filter(|text| !text.is_empty())?.to_string(), order.get("desc")?.as_bool()?))
        }
    };
    let filters = match raw.get("filters") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(list)) => list
            .iter()
            .map(|filter| {
                let filter = filter.as_object()?;
                Some((filter.get("column")?.as_str().filter(|text| !text.is_empty())?.to_string(), filter.get("value")?.as_str()?.to_string()))
            })
            .collect::<Option<Vec<(String, String)>>>()?,
        Some(_) => return None,
    };
    Some(TableDataInput {
        connection_id,
        schema,
        table,
        limit,
        offset,
        order,
        filters,
    })
}

struct SubmitInput {
    connection_id: String,
    schema: String,
    table: String,
    primary_keys: Vec<String>,
    changes: Vec<PendingChange>,
}

fn parse_submit(value: &Value) -> Option<SubmitInput> {
    let raw = value.as_object()?;
    let connection_id = raw.get("connectionId")?.as_str().filter(|text| !text.is_empty())?.to_string();
    let schema = raw.get("schema")?.as_str().filter(|text| !text.is_empty())?.to_string();
    let table = raw.get("table")?.as_str().filter(|text| !text.is_empty())?.to_string();
    let primary_keys = raw
        .get("primaryKeys")?
        .as_array()?
        .iter()
        .map(|key| key.as_str().filter(|text| !text.is_empty()).map(str::to_string))
        .collect::<Option<Vec<String>>>()?;
    let changes = raw
        .get("changes")?
        .as_array()?
        .iter()
        .map(parse_change)
        .collect::<Option<Vec<PendingChange>>>()?;
    Some(SubmitInput {
        connection_id,
        schema,
        table,
        primary_keys,
        changes,
    })
}

fn parse_change(value: &Value) -> Option<PendingChange> {
    let raw = value.as_object()?;
    let kind = match raw.get("kind")?.as_str()? {
        "insert" => ChangeKind::Insert,
        "update" => ChangeKind::Update,
        "delete" => ChangeKind::Delete,
        _ => return None,
    };
    let keys = raw.get("keys")?.as_object()?.clone();
    let values = raw.get("values")?.as_object()?.clone();
    for map in [&keys, &values] {
        for value in map.values() {
            if !value.is_string() && !value.is_null() {
                return None;
            }
        }
    }
    Some(PendingChange { kind, keys, values })
}

fn submit_reject(input: &SubmitInput) -> Option<Value> {
    if input.changes.is_empty() {
        return Some(json!({ "ok": false, "error": "Invalid request", "rowsAffected": null }));
    }
    if input.primary_keys.is_empty() {
        return Some(json!({ "ok": false, "error": "Table has no primary key", "rowsAffected": null }));
    }
    None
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
        "db:table-data" => table_data(frame.id, &frame.args).await,
        "db:submit-preview" => submit_preview(frame.id, &frame.args),
        "db:submit" => submit(frame.id, &frame.args).await,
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

const DB_CONNECTIONS_MAX: usize = 20;

fn ssh_string(value: Option<&Value>, max: usize) -> String {
    match value {
        Some(Value::String(text)) => text.trim().chars().take(max).collect(),
        _ => String::new(),
    }
}

fn valid_ssh_id(id: &str) -> bool {
    !id.is_empty()
        && id.chars().count() <= 64
        && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn clamp_port(raw: Option<&Value>, default: u16) -> u16 {
    let port = match raw.and_then(Value::as_f64) {
        Some(value) if value.is_finite() => value.round(),
        _ => return default,
    };
    port.clamp(1.0, 65535.0) as u16
}

fn sanitize_tunnel(value: &Value) -> Option<Value> {
    let raw = value.as_object()?;
    let host = ssh_string(raw.get("host"), 253);
    let user = ssh_string(raw.get("user"), 64);
    let server_id = ssh_string(raw.get("serverId"), 64);
    if (host.is_empty() || user.is_empty()) && !valid_ssh_id(&server_id) {
        return None;
    }
    let auth = match raw.get("auth").and_then(Value::as_str) {
        Some("key") | Some("agent") => raw.get("auth").and_then(Value::as_str).unwrap_or("password"),
        _ => "password",
    };
    let mut tunnel = Map::new();
    tunnel.insert("host".to_string(), json!(host));
    tunnel.insert("port".to_string(), json!(clamp_port(raw.get("port"), 22)));
    tunnel.insert("user".to_string(), json!(user));
    tunnel.insert("auth".to_string(), json!(auth));
    let key_path = ssh_string(raw.get("keyPath"), 500);
    if !key_path.is_empty() {
        tunnel.insert("keyPath".to_string(), json!(key_path));
    }
    if valid_ssh_id(&server_id) {
        tunnel.insert("serverId".to_string(), json!(server_id));
    }
    Some(Value::Object(tunnel))
}

fn sanitize_connection(entry: &Value) -> Option<Value> {
    let raw = entry.as_object()?;
    let id = ssh_string(raw.get("id"), 64);
    if !valid_ssh_id(&id) {
        return None;
    }
    let host = ssh_string(raw.get("host"), 253);
    let user = ssh_string(raw.get("user"), 64);
    let database = ssh_string(raw.get("database"), 64);
    if host.is_empty() || user.is_empty() || database.is_empty() {
        return None;
    }
    let kind = match raw.get("kind").and_then(Value::as_str) {
        Some("mysql") => "mysql",
        _ => "postgres",
    };
    let auth_type = match raw.get("authType").and_then(Value::as_str) {
        Some("none") => "none",
        _ => "password",
    };
    let name = ssh_string(raw.get("name"), 60);
    let mut out = Map::new();
    out.insert("id".to_string(), json!(id));
    out.insert("name".to_string(), json!(if name.is_empty() { database.clone() } else { name }));
    out.insert("kind".to_string(), json!(kind));
    out.insert("host".to_string(), json!(host));
    out.insert("port".to_string(), json!(clamp_port(raw.get("port"), 5432)));
    out.insert("database".to_string(), json!(database));
    out.insert("user".to_string(), json!(user));
    out.insert("authType".to_string(), json!(auth_type));
    if let Some(ssh) = raw.get("ssh").filter(|value| !value.is_null()).and_then(sanitize_tunnel) {
        out.insert("ssh".to_string(), ssh);
    }
    if let Some(selected) = raw.get("selectedSchemas").and_then(Value::as_array) {
        let schemas: Vec<Value> = selected
            .iter()
            .filter_map(Value::as_str)
            .filter(|schema| !schema.is_empty() && schema.chars().count() <= 64)
            .take(50)
            .map(|schema| json!(schema))
            .collect();
        out.insert("selectedSchemas".to_string(), Value::Array(schemas));
    }
    Some(Value::Object(out))
}

async fn connection_save(id: u64, args: &[Value]) -> ServerFrame {
    let (Some(key), Some(entry)) = (args.first().and_then(Value::as_str), args.get(1)) else {
        return value(id, json!({ "ok": false, "error": "Invalid request", "connections": [] }));
    };
    if key.is_empty() || entry.get("id").and_then(Value::as_str).is_none() {
        return value(id, json!({ "ok": false, "error": "Invalid connection", "connections": [] }));
    }
    let Some(sanitized) = sanitize_connection(entry) else {
        return value(id, json!({ "ok": false, "error": "Invalid connection", "connections": [] }));
    };
    let settings = settings::get();
    let mut map = settings.get("projectDbConnections").and_then(Value::as_object).cloned().unwrap_or_default();
    let mut list = map.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
    let entry_id = sanitized.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    list.retain(|item| item.get("id").and_then(Value::as_str) != Some(entry_id.as_str()));
    list.push(sanitized);
    list.truncate(DB_CONNECTIONS_MAX);
    map.insert(key.to_string(), Value::Array(list));
    let saved = match settings::set(&json!({ "projectDbConnections": map })) {
        Ok(saved) => saved,
        Err(error) => return value(id, json!({ "ok": false, "error": error, "connections": [] })),
    };
    if let Some(secrets) = args.get(2).and_then(Value::as_object) {
        if let Err(error) = set_db_secrets(&entry_id, secrets) {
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

async fn table_data(id: u64, args: &[Value]) -> ServerFrame {
    let Some(input) = args.first().and_then(parse_table_data) else {
        return value(id, json!({ "ok": false, "error": "Invalid request", "columns": [], "rows": [], "total": null, "primaryKeys": [] }));
    };
    let Some(entry) = find_connection(&input.connection_id) else {
        return value(id, json!({ "ok": false, "error": format!("Unknown DB connection: {}", input.connection_id), "columns": [], "rows": [], "total": null, "primaryKeys": [] }));
    };
    let mysql = entry.get("kind").and_then(Value::as_str) == Some("mysql");
    let filters: Vec<(&str, &str)> = input.filters.iter().map(|(column, value)| (column.as_str(), value.as_str())).collect();
    let (select_sql, count_sql) = build_select_sql(&input.schema, &input.table, input.limit, input.offset, input.order.as_ref().map(|(column, desc)| (column.as_str(), *desc)), &filters, mysql);
    let pk_sql = primary_key_sql(&input.schema, &input.table, mysql);
    let host = entry.get("host").and_then(Value::as_str).unwrap_or("127.0.0.1");
    let port = entry.get("port").and_then(Value::as_u64).unwrap_or(if mysql { 3306 } else { 5432 }) as u16;
    let database = entry.get("database").and_then(Value::as_str).unwrap_or("");
    let user = entry.get("user").and_then(Value::as_str).unwrap_or("");
    let password = db_secret(&input.connection_id, "password");
    match open_endpoint(&entry, None, host, port).await {
        Ok((driver_host, driver_port, _)) => {
            let result = if mysql {
                mysql_table_data(&driver_host, driver_port, user, password.as_deref(), database, &select_sql, &count_sql, &pk_sql).await
            } else {
                pg_table_data(&driver_host, driver_port, user, password.as_deref(), database, &select_sql, &count_sql, &pk_sql).await
            };
            match result {
                Ok((columns, rows, total, primary_keys)) => value(id, json!({ "ok": true, "error": null, "columns": columns, "rows": rows, "total": total, "primaryKeys": primary_keys })),
                Err(error) => value(id, json!({ "ok": false, "error": error, "columns": [], "rows": [], "total": null, "primaryKeys": [] })),
            }
        }
        Err(error) => value(id, json!({ "ok": false, "error": error, "columns": [], "rows": [], "total": null, "primaryKeys": [] })),
    }
}

fn submit_preview(id: u64, args: &[Value]) -> ServerFrame {
    let Some(input) = args.first().and_then(parse_submit) else {
        return value(id, json!({ "ok": false, "error": "Invalid request", "statements": [] }));
    };
    let Some(entry) = find_connection(&input.connection_id) else {
        return value(id, json!({ "ok": false, "error": format!("Unknown DB connection: {}", input.connection_id), "statements": [] }));
    };
    if input.primary_keys.is_empty() {
        return value(id, json!({ "ok": false, "error": "Table has no primary key", "statements": [] }));
    }
    let mysql = entry.get("kind").and_then(Value::as_str) == Some("mysql");
    let statements = build_change_statements(&input.schema, &input.table, &input.primary_keys, &input.changes, mysql);
    value(id, json!({ "ok": true, "error": null, "statements": statements }))
}

async fn submit(id: u64, args: &[Value]) -> ServerFrame {
    let Some(input) = args.first().and_then(parse_submit) else {
        return value(id, json!({ "ok": false, "error": "Invalid request", "rowsAffected": null }));
    };
    if let Some(body) = submit_reject(&input) {
        return value(id, body);
    }
    let Some(entry) = find_connection(&input.connection_id) else {
        return value(id, json!({ "ok": false, "error": format!("Unknown DB connection: {}", input.connection_id), "rowsAffected": null }));
    };
    let mysql = entry.get("kind").and_then(Value::as_str) == Some("mysql");
    let statements = build_change_statements(&input.schema, &input.table, &input.primary_keys, &input.changes, mysql);
    let host = entry.get("host").and_then(Value::as_str).unwrap_or("127.0.0.1");
    let port = entry.get("port").and_then(Value::as_u64).unwrap_or(if mysql { 3306 } else { 5432 }) as u16;
    let database = entry.get("database").and_then(Value::as_str).unwrap_or("");
    let user = entry.get("user").and_then(Value::as_str).unwrap_or("");
    let password = db_secret(&input.connection_id, "password");
    match open_endpoint(&entry, None, host, port).await {
        Ok((driver_host, driver_port, _)) => {
            let result = if mysql {
                mysql_submit(&driver_host, driver_port, user, password.as_deref(), database, &statements).await
            } else {
                pg_submit(&driver_host, driver_port, user, password.as_deref(), database, &statements).await
            };
            match result {
                Ok(affected) => value(id, json!({ "ok": true, "error": null, "rowsAffected": affected })),
                Err(error) => value(id, json!({ "ok": false, "error": error, "rowsAffected": null })),
            }
        }
        Err(error) => value(id, json!({ "ok": false, "error": error, "rowsAffected": null })),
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
    let handle = std::sync::Arc::new(handle);
    spawn_tunnel_forwarder(listener, move |src_port| {
        let handle = handle.clone();
        let dst_host = dst_host.clone();
        async move {
            let channel = handle
                .channel_open_direct_tcpip(dst_host, u32::from(dst_port), "127.0.0.1", u32::from(src_port))
                .await
                .map_err(|error| error.to_string())?;
            Ok(channel.into_stream())
        }
    })
    .await;
    Ok((plan.driver_host, plan.driver_port, Some(addr)))
}

async fn spawn_tunnel_forwarder<S, F, Fut>(listener: TcpListener, mut connect: F)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    F: FnMut(u16) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = Result<S, String>> + Send,
{
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, peer)) = listener.accept().await else { break };
            let Ok(mut remote) = connect(peer.port()).await else { break };
            tokio::spawn(async move {
                let _ = tokio::io::copy_bidirectional(&mut sock, &mut remote).await;
                let _ = sock.shutdown().await;
            });
        }
    });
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
            "agent" => Auth::Agent,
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
        "agent" => Auth::Agent,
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

fn pg_cell(value: Option<&str>) -> Value {
    match value {
        Some(text) => Value::String(text.to_string()),
        None => Value::Null,
    }
}

fn mysql_text(value: Option<mysql_async::Value>) -> Option<String> {
    value.and_then(|value| match value {
        mysql_async::Value::NULL => None,
        mysql_async::Value::Bytes(bytes) => Some(String::from_utf8_lossy(&bytes).into_owned()),
        other => Some(other.as_sql(false)),
    })
}

fn pg_columns(result: Result<Vec<tokio_postgres::SimpleQueryMessage>, tokio_postgres::Error>) -> Vec<String> {
    result
        .unwrap_or_default()
        .into_iter()
        .filter_map(|message| match message {
            tokio_postgres::SimpleQueryMessage::Row(row) => row.get(0).map(str::to_string),
            _ => None,
        })
        .collect()
}

async fn pg_table_data(host: &str, port: u16, user: &str, password: Option<&str>, database: &str, select_sql: &str, count_sql: &str, pk_sql: &str) -> Result<(Vec<Value>, Vec<Value>, Option<i64>, Vec<String>), String> {
    let mut config = tokio_postgres::Config::new();
    config.host(host).port(port).user(user).dbname(database);
    if let Some(password) = password {
        config.password(password);
    }
    let (client, connection) = config.connect(tokio_postgres::NoTls).await.map_err(|error| error.to_string())?;
    let driver = tokio::spawn(async move {
        let _ = connection.await;
    });
    let messages = client.simple_query(select_sql).await.map_err(|error| error.to_string())?;
    let mut columns = Vec::new();
    let mut rows = Vec::new();
    for message in messages {
        match message {
            tokio_postgres::SimpleQueryMessage::RowDescription(desc) => {
                columns = desc.iter().map(|column| json!({ "name": column.name(), "type": null })).collect();
            }
            tokio_postgres::SimpleQueryMessage::Row(row) => {
                let mut cells = Vec::new();
                for index in 0..row.len() {
                    cells.push(pg_cell(row.get(index)));
                }
                rows.push(Value::Array(cells));
            }
            _ => {}
        }
    }
    let count_result = tokio::time::timeout(Duration::from_secs(3), client.simple_query(count_sql)).await;
    let tainted = count_result.is_err();
    let total = match count_result {
        Ok(Ok(messages)) => messages
            .into_iter()
            .find_map(|message| match message {
                tokio_postgres::SimpleQueryMessage::Row(row) => row.get(0).and_then(|text| text.parse::<i64>().ok()),
                _ => None,
            }),
        _ => None,
    };
    let primary_keys = if tainted {
        driver.abort();
        let (client, connection) = config.connect(tokio_postgres::NoTls).await.map_err(|error| error.to_string())?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        pg_columns(client.simple_query(pk_sql).await)
    } else {
        pg_columns(client.simple_query(pk_sql).await)
    };
    Ok((columns, rows, total, primary_keys))
}

async fn mysql_table_data(host: &str, port: u16, user: &str, password: Option<&str>, database: &str, select_sql: &str, count_sql: &str, pk_sql: &str) -> Result<(Vec<Value>, Vec<Value>, Option<i64>, Vec<String>), String> {
    let opts = mysql_async::OptsBuilder::default()
        .ip_or_hostname(host)
        .tcp_port(port)
        .user(Some(user))
        .db_name(Some(database))
        .pass(password);
    let pool = mysql_async::Pool::new(opts.clone());
    let mut conn = pool.get_conn().await.map_err(|error| error.to_string())?;
    let result: Vec<mysql_async::Row> = mysql_async::prelude::Queryable::query(&mut conn, select_sql).await.map_err(|error| error.to_string())?;
    let mut columns = Vec::new();
    let mut rows = Vec::new();
    if let Some(first) = result.first() {
        columns = first.columns_ref().iter().map(|column| json!({ "name": column.name_str(), "type": null })).collect();
    }
    for row in &result {
        let mut cells = Vec::new();
        for index in 0..row.len() {
            cells.push(match mysql_text(row.get(index)) {
                Some(text) => Value::String(text),
                None => Value::Null,
            });
        }
        rows.push(Value::Array(cells));
    }
    let count_result = tokio::time::timeout(Duration::from_secs(3), mysql_async::prelude::Queryable::query::<mysql_async::Row, &str>(&mut conn, count_sql)).await;
    let tainted = count_result.is_err();
    let total = match count_result {
        Ok(Ok(rows)) => rows.first().and_then(|row| mysql_text(row.get(0))).and_then(|text| text.parse::<i64>().ok()),
        _ => None,
    };
    let primary_keys = if tainted {
        drop(conn);
        let _ = pool.disconnect().await;
        mysql_pk_columns(&opts, pk_sql).await.unwrap_or_default()
    } else {
        let pk_rows: Vec<mysql_async::Row> = mysql_async::prelude::Queryable::query(&mut conn, pk_sql).await.unwrap_or_default();
        let _ = pool.disconnect().await;
        pk_rows.iter().filter_map(|row| mysql_text(row.get(0))).collect()
    };
    Ok((columns, rows, total, primary_keys))
}

async fn mysql_pk_columns(opts: &mysql_async::OptsBuilder, pk_sql: &str) -> Result<Vec<String>, String> {
    let pool = mysql_async::Pool::new(opts.clone());
    let mut conn = pool.get_conn().await.map_err(|error| error.to_string())?;
    let rows: Vec<mysql_async::Row> = mysql_async::prelude::Queryable::query(&mut conn, pk_sql).await.map_err(|error| error.to_string())?;
    let _ = pool.disconnect().await;
    Ok(rows.iter().filter_map(|row| mysql_text(row.get(0))).collect())
}

async fn pg_submit(host: &str, port: u16, user: &str, password: Option<&str>, database: &str, statements: &[String]) -> Result<u64, String> {
    let mut config = tokio_postgres::Config::new();
    config.host(host).port(port).user(user).dbname(database);
    if let Some(password) = password {
        config.password(password);
    }
    let (client, connection) = config.connect(tokio_postgres::NoTls).await.map_err(|error| error.to_string())?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    client.simple_query("BEGIN").await.map_err(|error| error.to_string())?;
    let mut affected: u64 = 0;
    for statement in statements {
        match client.simple_query(statement.as_str()).await {
            Ok(messages) => {
                for message in messages {
                    if let tokio_postgres::SimpleQueryMessage::CommandComplete(count) = message {
                        affected += count;
                    }
                }
            }
            Err(error) => {
                let _ = client.simple_query("ROLLBACK").await;
                return Err(error.to_string());
            }
        }
    }
    match client.simple_query("COMMIT").await {
        Ok(_) => Ok(affected),
        Err(error) => {
            let _ = client.simple_query("ROLLBACK").await;
            Err(error.to_string())
        }
    }
}

async fn mysql_submit(host: &str, port: u16, user: &str, password: Option<&str>, database: &str, statements: &[String]) -> Result<u64, String> {
    let opts = mysql_async::OptsBuilder::default()
        .ip_or_hostname(host)
        .tcp_port(port)
        .user(Some(user))
        .db_name(Some(database))
        .pass(password);
    let pool = mysql_async::Pool::new(opts);
    let mut conn = pool.get_conn().await.map_err(|error| error.to_string())?;
    mysql_async::prelude::Queryable::query_drop(&mut conn, "START TRANSACTION").await.map_err(|error| error.to_string())?;
    let mut affected: u64 = 0;
    for statement in statements {
        match mysql_async::prelude::Queryable::query_iter(&mut conn, statement.as_str()).await {
            Ok(result) => affected += result.affected_rows(),
            Err(error) => {
                let _ = mysql_async::prelude::Queryable::query_drop(&mut conn, "ROLLBACK").await;
                let _ = pool.disconnect().await;
                return Err(error.to_string());
            }
        }
    }
    match mysql_async::prelude::Queryable::query_drop(&mut conn, "COMMIT").await {
        Ok(()) => {
            let _ = pool.disconnect().await;
            Ok(affected)
        }
        Err(error) => {
            let _ = mysql_async::prelude::Queryable::query_drop(&mut conn, "ROLLBACK").await;
            let _ = pool.disconnect().await;
            Err(error.to_string())
        }
    }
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
    use tokio::io::AsyncReadExt;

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
    fn select_sql_pg_quotes_filters_and_order() {
        let (sql, count_sql) = build_select_sql("public", "t", 10, 20, Some(("b", true)), &[("a", "x")], false);
        assert_eq!(sql, "SELECT * FROM \"public\".\"t\" WHERE \"a\" = 'x' ORDER BY \"b\" DESC LIMIT 10 OFFSET 20");
        assert_eq!(count_sql, "SELECT count(*) AS total FROM \"public\".\"t\" WHERE \"a\" = 'x'");
    }

    #[test]
    fn select_sql_mysql_backticks_and_plain_limit_offset() {
        let (sql, count_sql) = build_select_sql("public", "t", 1, 0, None, &[], true);
        assert_eq!(sql, "SELECT * FROM `public`.`t` LIMIT 1 OFFSET 0");
        assert_eq!(count_sql, "SELECT count(*) AS total FROM `public`.`t`");
    }

    #[test]
    fn sql_literal_mysql_doubles_backslash_and_quote_postgres_only_quote() {
        assert_eq!(sql_literal(None, false), "NULL");
        assert_eq!(sql_literal(Some("a'b"), false), "'a''b'");
        assert_eq!(sql_literal(Some("a\\b"), false), "'a\\b'");
        assert_eq!(sql_literal(Some("a'b\\c"), true), "'a''b\\\\c'");
        assert_eq!(sql_literal(Some("42"), false), "'42'");
    }

    #[test]
    fn change_statements_text_and_missing_pk_is_null() {
        let keys = json!({ "id": "7" }).as_object().cloned().unwrap();
        let empty_keys = Map::new();
        let mut values = Map::new();
        values.insert("a".to_string(), json!("x"));
        values.insert("b".to_string(), Value::Null);
        let changes = vec![
            PendingChange { kind: ChangeKind::Delete, keys: keys.clone(), values: Map::new() },
            PendingChange { kind: ChangeKind::Delete, keys: empty_keys, values: Map::new() },
            PendingChange { kind: ChangeKind::Insert, keys: Map::new(), values: values.clone() },
            PendingChange { kind: ChangeKind::Update, keys: keys, values: values },
        ];
        let statements = build_change_statements("public", "t", &["id".to_string()], &changes, false);
        assert_eq!(statements[0], "DELETE FROM \"public\".\"t\" WHERE \"id\" = '7'");
        assert_eq!(statements[1], "DELETE FROM \"public\".\"t\" WHERE \"id\" = NULL");
        assert_eq!(statements[2], "INSERT INTO \"public\".\"t\" (\"a\", \"b\") VALUES ('x', NULL)");
        assert_eq!(statements[3], "UPDATE \"public\".\"t\" SET \"a\" = 'x', \"b\" = NULL WHERE \"id\" = '7'");
    }

    #[test]
    fn table_data_guard_rejects_bad_limit_and_offset() {
        let base = json!({ "connectionId": "c1", "schema": "public", "table": "t", "limit": 10, "offset": 0 });
        assert!(parse_table_data(&base).is_some());
        let mut zero = base.clone();
        zero["limit"] = json!(0);
        assert!(parse_table_data(&zero).is_none());
        let mut big = base.clone();
        big["limit"] = json!(1001);
        assert!(parse_table_data(&big).is_none());
        let mut negative = base.clone();
        negative["offset"] = json!(-1);
        assert!(parse_table_data(&negative).is_none());
        let mut empty_id = base.clone();
        empty_id["connectionId"] = json!("");
        assert!(parse_table_data(&empty_id).is_none());
    }

    #[test]
    fn submit_guard_empty_changes_and_empty_primary_keys() {
        let change = json!({ "kind": "update", "keys": { "id": "1" }, "values": { "a": "x" } });
        let empty_changes = json!({ "connectionId": "c1", "schema": "public", "table": "t", "primaryKeys": ["id"], "changes": [] });
        let input = parse_submit(&empty_changes).expect("valid shape");
        assert_eq!(submit_reject(&input).and_then(|body| body["error"].as_str().map(str::to_string)).as_deref(), Some("Invalid request"));
        let empty_pks = json!({ "connectionId": "c1", "schema": "public", "table": "t", "primaryKeys": [], "changes": [change] });
        let input = parse_submit(&empty_pks).expect("valid shape");
        assert_eq!(submit_reject(&input).and_then(|body| body["error"].as_str().map(str::to_string)).as_deref(), Some("Table has no primary key"));
        let bad_value = json!({ "connectionId": "c1", "schema": "public", "table": "t", "primaryKeys": ["id"], "changes": [{ "kind": "update", "keys": { "id": "1" }, "values": { "a": 5 } }] });
        assert!(parse_submit(&bad_value).is_none());
    }

    #[test]
    fn cell_mapper_keeps_null_and_empty_string_apart() {
        assert_eq!(pg_cell(None), Value::Null);
        assert_eq!(pg_cell(Some("")), Value::String(String::new()));
        assert_eq!(mysql_text(Some(mysql_async::Value::NULL)), None);
        assert_eq!(mysql_text(Some(mysql_async::Value::Bytes(b"".to_vec()))), Some(String::new()));
    }

    use crate::secrets::ENV_MUTEX;

    fn temp_user_data(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("pwr-db-{tag}-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).expect("dir");
        dir
    }

    fn patch(pairs: &[(&str, Value)]) -> Map<String, Value> {
        pairs.iter().map(|(field, value)| (field.to_string(), value.clone())).collect()
    }

    #[test]
    fn secrets_missing_file_yields_empty() {
        let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
        let dir = temp_user_data("secrets-missing");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
        assert!(read_secrets().is_empty());
        assert_eq!(db_secret("c1", "password"), None);
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn secrets_set_get_roundtrip_stores_ciphertext_at_rest() {
        let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
        let dir = temp_user_data("secrets-roundtrip");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
        set_db_secrets("c1", &patch(&[("password", json!("db-pass-uniq")), ("sshPassword", json!("ssh-pass-uniq"))])).expect("set");
        assert_eq!(db_secret("c1", "password").as_deref(), Some("db-pass-uniq"));
        assert_eq!(db_secret("c1", "sshPassword").as_deref(), Some("ssh-pass-uniq"));
        assert_eq!(db_secret("c1", "sshKeyPassphrase"), None);
        let raw = std::fs::read_to_string(secrets_path()).expect("secrets file");
        assert!(!raw.contains("db-pass-uniq"), "plaintext must not hit the disk");
        assert!(!raw.contains("ssh-pass-uniq"));
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn secrets_null_removes_field_keeps_others_and_drops_empty_record() {
        let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
        let dir = temp_user_data("secrets-patch");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
        set_db_secrets("c1", &patch(&[("password", json!("p1")), ("sshPassword", json!("s1"))])).expect("set");
        set_db_secrets("c1", &patch(&[("password", Value::Null), ("sshKeyPassphrase", json!("k1"))])).expect("patch");
        assert_eq!(db_secret("c1", "password"), None);
        assert_eq!(db_secret("c1", "sshPassword").as_deref(), Some("s1"));
        assert_eq!(db_secret("c1", "sshKeyPassphrase").as_deref(), Some("k1"));
        set_db_secrets("c1", &patch(&[("sshPassword", Value::Null), ("sshKeyPassphrase", Value::Null)])).expect("clear");
        assert!(read_secrets().is_empty(), "empty record must be removed");
        let raw = std::fs::read_to_string(secrets_path()).expect("secrets file");
        assert!(!raw.contains("c1"), "{raw}");
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn secrets_delete_persists_removal() {
        let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
        let dir = temp_user_data("secrets-delete");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
        set_db_secrets("c1", &patch(&[("password", json!("p1"))])).expect("set");
        set_db_secrets("c2", &patch(&[("password", json!("p2"))])).expect("set");
        delete_db_secrets("c1").expect("delete");
        assert_eq!(db_secret("c1", "password"), None);
        assert_eq!(db_secret("c2", "password").as_deref(), Some("p2"));
        let raw = std::fs::read_to_string(secrets_path()).expect("secrets file");
        assert!(!raw.contains("\"c1\""), "removal must be persisted: {raw}");
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn secrets_corrupt_file_falls_back_to_empty_and_is_kept() {
        let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
        let dir = temp_user_data("secrets-corrupt");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
        std::fs::write(secrets_path(), "{ not json").expect("write corrupt");
        assert!(read_secrets().is_empty());
        assert_eq!(db_secret("c1", "password"), None);
        assert!(secrets_path().exists(), "corrupt file must not be deleted");
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn secrets_undecryptable_or_non_string_yields_none() {
        let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
        let dir = temp_user_data("secrets-undecryptable");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
        std::fs::write(
            secrets_path(),
            json!({ "connections": { "c1": { "password": "!!!not-a-blob", "sshPassword": 42 } } }).to_string(),
        )
        .expect("write");
        assert_eq!(db_secret("c1", "password"), None);
        assert_eq!(db_secret("c1", "sshPassword"), None);
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn sanitize_rejects_garbage_and_invalid_fields() {
        assert!(sanitize_connection(&json!("text")).is_none());
        assert!(sanitize_connection(&json!([1])).is_none());
        assert!(sanitize_connection(&json!({ "id": "bad id!", "host": "h", "user": "u", "database": "d" })).is_none());
        assert!(sanitize_connection(&json!({ "id": "c1", "host": "  ", "user": "u", "database": "d" })).is_none());
        assert!(sanitize_connection(&json!({ "id": "c1", "host": "h", "user": "", "database": "d" })).is_none());
        assert!(sanitize_connection(&json!({ "id": "c1", "host": "h", "user": "u" })).is_none());
    }

    #[test]
    fn sanitize_applies_defaults_and_whitelists() {
        let entry = sanitize_connection(&json!({ "id": "c1", "host": "h", "user": "u", "database": "dbase" })).expect("valid");
        assert_eq!(entry["port"], json!(5432));
        assert_eq!(entry["kind"], json!("postgres"));
        assert_eq!(entry["authType"], json!("password"));
        assert_eq!(entry["name"], json!("dbase"), "name falls back to database");
        let entry = sanitize_connection(&json!({ "id": "c1", "host": "h", "user": "u", "database": "d", "kind": "oracle", "authType": "bogus" })).expect("valid");
        assert_eq!(entry["kind"], json!("postgres"));
        assert_eq!(entry["authType"], json!("password"));
        let entry = sanitize_connection(&json!({ "id": "c1", "host": "h", "user": "u", "database": "d", "kind": "mysql", "authType": "none" })).expect("valid");
        assert_eq!(entry["kind"], json!("mysql"));
        assert_eq!(entry["authType"], json!("none"));
    }

    #[test]
    fn sanitize_clamps_port_and_trims_truncates_strings() {
        let entry = sanitize_connection(&json!({ "id": "c1", "host": "h", "user": "u", "database": "d", "port": 0 })).expect("valid");
        assert_eq!(entry["port"], json!(1));
        let entry = sanitize_connection(&json!({ "id": "c1", "host": "h", "user": "u", "database": "d", "port": 70000 })).expect("valid");
        assert_eq!(entry["port"], json!(65535));
        let entry = sanitize_connection(&json!({ "id": "c1", "host": "h", "user": "u", "database": "d", "port": 5432.6 })).expect("valid");
        assert_eq!(entry["port"], json!(5433));
        let entry = sanitize_connection(&json!({ "id": "c1", "host": " h.example ", "user": "u", "database": "d" })).expect("valid");
        assert_eq!(entry["host"], json!("h.example"), "host is trimmed");
        let long_host = "h".repeat(300);
        let entry = sanitize_connection(&json!({ "id": "c1", "host": long_host, "user": "u", "database": "d" })).expect("valid");
        assert_eq!(entry["host"].as_str().expect("host").chars().count(), 253);
    }

    #[test]
    fn sanitize_strips_secrets_and_junk_fields() {
        let dirty = json!({
            "id": "c1", "host": "h", "user": "u", "database": "d",
            "password": "leak-pass", "sshPassword": "leak-ssh", "sshKeyPassphrase": "leak-kp", "extra": { "a": 1 }
        });
        let entry = sanitize_connection(&dirty).expect("valid");
        let object = entry.as_object().expect("object");
        for field in ["password", "sshPassword", "sshKeyPassphrase", "extra"] {
            assert!(!object.contains_key(field), "settings must never store {field}");
        }
        let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
        keys.sort();
        assert_eq!(keys, ["authType", "database", "host", "id", "kind", "name", "port", "user"]);
    }

    #[test]
    fn sanitize_tunnel_rules() {
        let entry = sanitize_connection(&json!({ "id": "c1", "host": "h", "user": "u", "database": "d", "ssh": { "host": "bastion", "user": "t", "port": 2222, "auth": "key", "keyPath": "  " } })).expect("valid");
        let ssh = &entry["ssh"];
        assert_eq!(ssh["host"], json!("bastion"));
        assert_eq!(ssh["port"], json!(2222));
        assert_eq!(ssh["auth"], json!("key"));
        assert!(ssh.get("keyPath").is_none(), "empty keyPath is dropped");
        assert!(ssh.get("serverId").is_none());
        let entry = sanitize_connection(&json!({ "id": "c1", "host": "h", "user": "u", "database": "d", "ssh": { "host": "", "user": "", "serverId": "srv-1" } })).expect("valid");
        assert_eq!(entry["ssh"]["serverId"], json!("srv-1"), "serverId alone keeps the tunnel");
        assert_eq!(entry["ssh"]["port"], json!(22), "default tunnel port");
        assert_eq!(entry["ssh"]["auth"], json!("password"), "bad auth falls back");
        let entry = sanitize_connection(&json!({ "id": "c1", "host": "h", "user": "u", "database": "d", "ssh": { "host": "", "user": "t" } })).expect("valid");
        assert!(entry.get("ssh").is_none(), "hostless tunnel without serverId is dropped");
        let entry = sanitize_connection(&json!({ "id": "c1", "host": "h", "user": "u", "database": "d", "ssh": { "host": "b", "user": "t", "serverId": "bad id!" } })).expect("valid");
        assert!(entry["ssh"].get("serverId").is_none(), "invalid serverId is dropped");
    }

    #[test]
    fn sanitize_selected_schemas() {
        let entry = sanitize_connection(&json!({ "id": "c1", "host": "h", "user": "u", "database": "d", "selectedSchemas": ["a", "", 42, "b"] })).expect("valid");
        assert_eq!(entry["selectedSchemas"], json!(["a", "b"]));
        let entry = sanitize_connection(&json!({ "id": "c1", "host": "h", "user": "u", "database": "d", "selectedSchemas": [] })).expect("valid");
        assert_eq!(entry["selectedSchemas"], json!([]), "empty list means none, kept as []");
        let entry = sanitize_connection(&json!({ "id": "c1", "host": "h", "user": "u", "database": "d" })).expect("valid");
        assert!(entry.get("selectedSchemas").is_none(), "missing means all");
        let many: Vec<String> = (0..60).map(|index| format!("s{index}")).collect();
        let entry = sanitize_connection(&json!({ "id": "c1", "host": "h", "user": "u", "database": "d", "selectedSchemas": many })).expect("valid");
        assert_eq!(entry["selectedSchemas"].as_array().expect("schemas").len(), 50);
        let too_long = "x".repeat(65);
        let entry = sanitize_connection(&json!({ "id": "c1", "host": "h", "user": "u", "database": "d", "selectedSchemas": [too_long, "ok"] })).expect("valid");
        assert_eq!(entry["selectedSchemas"], json!(["ok"]));
    }

    fn echo_pair() -> (tokio::io::DuplexStream, tokio::io::DuplexStream) {
        tokio::io::duplex(4096)
    }

    fn spawn_echo(mut remote: tokio::io::DuplexStream) {
        tokio::spawn(async move {
            let mut buffer = [0u8; 1024];
            loop {
                match remote.read(&mut buffer).await {
                    Ok(0) | Err(_) => break,
                    Ok(size) => {
                        if remote.write_all(&buffer[..size]).await.is_err() {
                            break;
                        }
                    }
                }
            }
        });
    }

    #[tokio::test]
    async fn tunnel_forwarder_bridges_client_to_channel() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let (client_side, remote_side) = echo_pair();
        spawn_echo(remote_side);
        let mut slot = Some(client_side);
        let connect = move |_src_port: u16| {
            let taken = slot.take();
            async move { taken.ok_or_else(|| "slot used".to_string()) }
        };
        spawn_tunnel_forwarder(listener, connect).await;
        let mut client = tokio::net::TcpStream::connect(addr).await.expect("client");
        client.write_all(b"ping-payload").await.expect("write");
        let mut received = [0u8; 12];
        client.read_exact(&mut received).await.expect("read");
        assert_eq!(&received, b"ping-payload");
    }

    #[tokio::test]
    async fn tunnel_forwarder_closes_client_when_channel_open_fails() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let connect = |_src_port: u16| async move { Err::<tokio::io::DuplexStream, String>("channel refused".to_string()) };
        spawn_tunnel_forwarder(listener, connect).await;
        let mut client = tokio::net::TcpStream::connect(addr).await.expect("client");
        let mut buffer = [0u8; 1];
        let read = tokio::time::timeout(Duration::from_secs(3), client.read(&mut buffer)).await.expect("no hang");
        assert_eq!(read.expect("read"), 0, "failed channel open must close the client socket");
    }

    #[tokio::test]
    async fn tunnel_forwarder_handles_many_connections_with_source_port() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let ports: std::sync::Arc<std::sync::Mutex<Vec<u16>>> = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let ports_hook = ports.clone();
        let connect = move |src_port: u16| {
            ports_hook.lock().expect("ports").push(src_port);
            let (client_side, remote_side) = echo_pair();
            spawn_echo(remote_side);
            async move { Ok(client_side) }
        };
        spawn_tunnel_forwarder(listener, connect).await;
        for index in 0..2u8 {
            let mut client = tokio::net::TcpStream::connect(addr).await.expect("client");
            let payload = format!("hello-{index}-pad!");
            client.write_all(payload.as_bytes()).await.expect("write");
            let mut received = vec![0u8; payload.len()];
            client.read_exact(&mut received).await.expect("read");
            assert_eq!(received.as_slice(), payload.as_bytes());
        }
        let observed = ports.lock().expect("ports").clone();
        assert_eq!(observed.len(), 2, "connector must run per accepted client");
        assert!(observed.iter().all(|port| *port > 0), "source port must be passed: {observed:?}");
    }

    // Мини russh-сервер: password/publickey auth + direct-tcpip к локальному echo-таргету.
    struct MiniSsh {
        password: String,
        authorized: Option<russh::keys::PublicKey>,
    }

    impl russh::server::Handler for MiniSsh {
        type Error = russh::Error;

        async fn auth_password(&mut self, _user: &str, password: &str) -> Result<russh::server::Auth, Self::Error> {
            if !self.password.is_empty() && password == self.password {
                Ok(russh::server::Auth::Accept)
            } else {
                Ok(russh::server::Auth::reject())
            }
        }

        async fn auth_publickey(
            &mut self,
            _user: &str,
            key: russh::server::VerifiedPublicKey<'_>,
        ) -> Result<russh::server::Auth, Self::Error> {
            match &self.authorized {
                Some(expected) if key.public_key == expected => Ok(russh::server::Auth::Accept),
                _ => Ok(russh::server::Auth::reject()),
            }
        }

        async fn channel_open_direct_tcpip(
            &mut self,
            channel: russh::Channel<russh::server::Msg>,
            host_to_connect: &str,
            port_to_connect: u32,
            _originator_address: &str,
            _originator_port: u32,
            reply: russh::server::ChannelOpenHandle,
            _session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            match tokio::net::TcpStream::connect((host_to_connect, port_to_connect as u16)).await {
                Ok(mut target) => {
                    reply.accept().await;
                    tokio::spawn(async move {
                        let mut remote = channel.into_stream();
                        let _ = tokio::io::copy_bidirectional(&mut target, &mut remote).await;
                    });
                }
                Err(_) => reply.reject(russh::ChannelOpenFailure::ConnectFailed).await,
            }
            Ok(())
        }
    }

    async fn spawn_echo_target() -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("echo bind");
        let port = listener.local_addr().expect("echo addr").port();
        tokio::spawn(async move {
            loop {
                let Ok((sock, _)) = listener.accept().await else { return };
                tokio::spawn(async move {
                    let mut a = sock;
                    let (mut r, mut w) = tokio::io::split(&mut a);
                    let _ = tokio::io::copy(&mut r, &mut w).await;
                });
            }
        });
        port
    }

    struct CounterRng(std::sync::atomic::AtomicU64);

    impl russh::keys::ssh_key::rand_core::TryRng for CounterRng {
        type Error = std::convert::Infallible;
        fn try_next_u32(&mut self) -> Result<u32, Self::Error> {
            Ok(self.try_next_u64()? as u32)
        }
        fn try_next_u64(&mut self) -> Result<u64, Self::Error> {
            Ok(self.0.fetch_add(0x9E3779B97F4A7C15, std::sync::atomic::Ordering::Relaxed))
        }
        fn try_fill_bytes(&mut self, dst: &mut [u8]) -> Result<(), Self::Error> {
            for chunk in dst.chunks_mut(8) {
                chunk.copy_from_slice(&self.try_next_u64()?.to_le_bytes()[..chunk.len()]);
            }
            Ok(())
        }
    }

    impl russh::keys::ssh_key::rand_core::TryCryptoRng for CounterRng {}

    fn random_ed25519() -> russh::keys::PrivateKey {
        let mut rng = CounterRng(std::sync::atomic::AtomicU64::new(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos() as u64,
        ));
        russh::keys::PrivateKey::random(&mut rng, russh::keys::Algorithm::Ed25519).expect("random key")
    }

    async fn spawn_mini_ssh(password: String, authorized: Option<russh::keys::PublicKey>) -> u16 {
        let host_key = random_ed25519();
        let config = std::sync::Arc::new(russh::server::Config {
            server_id: russh::SshId::Standard("SSH-2.0-piwright-test".into()),
            methods: russh::MethodSet::server_supported(),
            keys: vec![host_key],
            ..Default::default()
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("ssh bind");
        let port = listener.local_addr().expect("ssh addr").port();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else { return };
                let config = config.clone();
                let handler = MiniSsh { password: password.clone(), authorized: authorized.clone() };
                tokio::spawn(async move {
                    let _ = russh::server::run_stream(config, stream, handler).await;
                });
            }
        });
        port
    }

    async fn spawn_fake_agent(tag: &str, key: russh::keys::PrivateKey) {
        #[cfg(unix)]
        {
            let path = std::env::temp_dir().join(format!("pwr-db-agent-{tag}-{}.sock", std::process::id()));
            std::fs::remove_file(&path).ok();
            let listener = tokio::net::UnixListener::bind(&path).expect("agent bind");
            let stream = Box::pin(futures_util::stream::unfold(listener, |listener| async move {
                Some((listener.accept().await.map(|(stream, _)| stream), listener))
            }));
            tokio::spawn(async move {
                russh::keys::agent::server::serve(stream, ()).await.ok();
            });
            let mut client = russh::keys::agent::client::AgentClient::connect_uds(&path).await.expect("agent connect");
            client.add_identity(&key, &[]).await.expect("agent add identity");
            std::env::set_var("SSH_AUTH_SOCK", path.to_string_lossy().to_string());
        }
        #[cfg(windows)]
        {
            use tokio::net::windows::named_pipe::ServerOptions;
            let pipe = format!(r"\\.\pipe\piwright-db-agent-{}-{tag}", std::process::id());
            let first = ServerOptions::new().first_pipe_instance(true).create(&pipe).expect("agent pipe");
            let stream = Box::pin(futures_util::stream::unfold((first, pipe.clone()), |(server, pipe)| async move {
                server.connect().await.ok()?;
                let next = ServerOptions::new().create(&pipe).expect("agent pipe next");
                Some((Ok(server), (next, pipe)))
            }));
            tokio::spawn(async move {
                russh::keys::agent::server::serve(stream, ()).await.ok();
            });
            let mut client = russh::keys::agent::client::AgentClient::connect_named_pipe(&pipe).await.expect("agent connect");
            client.add_identity(&key, &[]).await.expect("agent add identity");
            std::env::set_var("PIWRIGHT_SSH_AGENT_PIPE", &pipe);
        }
    }

    fn clear_fake_agent_env() {
        #[cfg(unix)]
        std::env::remove_var("SSH_AUTH_SOCK");
        #[cfg(windows)]
        std::env::remove_var("PIWRIGHT_SSH_AGENT_PIPE");
    }

    async fn tunnel_roundtrip(host: &str, port: u16) {
        let mut client = tokio::net::TcpStream::connect((host, port)).await.expect("tunnel connect");
        client.write_all(b"tunnel-ping!").await.expect("write");
        let mut received = [0u8; 12];
        client.read_exact(&mut received).await.expect("read");
        assert_eq!(&received, b"tunnel-ping!");
    }

    #[tokio::test]
    async fn tunnel_e2e_draft_password_overrides_stale_secret() {
        let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
        let dir = temp_user_data("tunnel-draft");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
        let target = spawn_echo_target().await;
        let ssh_port = spawn_mini_ssh("right-pass".to_string(), None).await;
        let entry = json!({
            "id": "c-tun",
            "ssh": { "host": "127.0.0.1", "port": ssh_port, "user": "dbuser", "auth": "password" }
        });
        set_db_secrets("c-tun", &patch(&[("sshPassword", json!("stale-pass"))])).expect("set");
        let draft = patch(&[("sshPassword", json!("right-pass"))]);
        let opened = tokio::time::timeout(Duration::from_secs(20), open_endpoint(&entry, Some(&draft), "127.0.0.1", target))
            .await
            .expect("no hang")
            .expect("draft password must authenticate");
        tunnel_roundtrip(&opened.0, opened.1).await;

        let error = tokio::time::timeout(Duration::from_secs(20), open_endpoint(&entry, None, "127.0.0.1", target))
            .await
            .expect("no hang")
            .expect_err("stale stored password must fail");
        assert!(error.contains("authentication") || error.contains("rejected"), "clear auth error expected: {error}");
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn tunnel_e2e_key_auth_accepts_authorized_key() {
        let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
        let dir = temp_user_data("tunnel-key");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
        let client_key = random_ed25519();
        let intruder_key = random_ed25519();
        let key_path = dir.join("id_ed25519");
        let intruder_path = dir.join("id_intruder");
        std::fs::write(&key_path, client_key.to_openssh(russh::keys::ssh_key::LineEnding::LF).expect("openssh").as_bytes()).expect("write key");
        std::fs::write(&intruder_path, intruder_key.to_openssh(russh::keys::ssh_key::LineEnding::LF).expect("openssh").as_bytes()).expect("write intruder key");
        let target = spawn_echo_target().await;
        let ssh_port = spawn_mini_ssh(String::new(), Some(client_key.public_key().clone())).await;
        let entry = json!({
            "id": "c-key",
            "ssh": { "host": "127.0.0.1", "port": ssh_port, "user": "dbuser", "auth": "key", "keyPath": key_path.to_string_lossy() }
        });
        let opened = tokio::time::timeout(Duration::from_secs(20), open_endpoint(&entry, None, "127.0.0.1", target))
            .await
            .expect("no hang")
            .expect("authorized key must authenticate");
        tunnel_roundtrip(&opened.0, opened.1).await;

        let bad_entry = json!({
            "id": "c-bad",
            "ssh": { "host": "127.0.0.1", "port": ssh_port, "user": "dbuser", "auth": "key", "keyPath": intruder_path.to_string_lossy() }
        });
        let error = tokio::time::timeout(Duration::from_secs(20), open_endpoint(&bad_entry, None, "127.0.0.1", target))
            .await
            .expect("no hang")
            .expect_err("unauthorized key must fail");
        assert!(error.contains("authentication") || error.contains("rejected"), "clear auth error expected: {error}");
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn tunnel_e2e_agent_auth_accepts_authorized_key() {
        let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
        let dir = temp_user_data("tunnel-agent");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
        let agent_key = random_ed25519();
        let intruder_key = random_ed25519();
        spawn_fake_agent("ok", agent_key.clone()).await;
        let target = spawn_echo_target().await;
        let ssh_port = spawn_mini_ssh(String::new(), Some(agent_key.public_key().clone())).await;
        let entry = json!({
            "id": "c-agent",
            "ssh": { "host": "127.0.0.1", "port": ssh_port, "user": "dbuser", "auth": "agent" }
        });
        let opened = tokio::time::timeout(Duration::from_secs(20), open_endpoint(&entry, None, "127.0.0.1", target))
            .await
            .expect("no hang")
            .expect("agent key must authenticate");
        tunnel_roundtrip(&opened.0, opened.1).await;

        clear_fake_agent_env();
        spawn_fake_agent("bad", intruder_key).await;
        let error = tokio::time::timeout(Duration::from_secs(20), open_endpoint(&entry, None, "127.0.0.1", target))
            .await
            .expect("no hang")
            .expect_err("unauthorized agent key must fail");
        assert!(error.contains("rejected"), "clear auth error expected: {error}");
        clear_fake_agent_env();
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn tunnel_e2e_agent_auth_uses_settings_server() {
        let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
        let dir = temp_user_data("tunnel-agent-settings");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
        let agent_key = random_ed25519();
        spawn_fake_agent("settings", agent_key.clone()).await;
        let target = spawn_echo_target().await;
        let ssh_port = spawn_mini_ssh(String::new(), Some(agent_key.public_key().clone())).await;
        settings::set(&json!({
            "sshServers": [{
                "id": "s1",
                "name": "srv",
                "host": "127.0.0.1",
                "port": ssh_port,
                "user": "dbuser",
                "auth": "agent"
            }]
        }))
        .expect("settings");
        let entry = json!({ "id": "c-agent-settings", "ssh": { "serverId": "s1" } });
        let opened = tokio::time::timeout(Duration::from_secs(20), open_endpoint(&entry, None, "127.0.0.1", target))
            .await
            .expect("no hang")
            .expect("agent key must authenticate");
        tunnel_roundtrip(&opened.0, opened.1).await;
        clear_fake_agent_env();
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::fs::remove_dir_all(&dir).ok();
    }
}
