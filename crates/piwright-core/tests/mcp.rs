use futures_util::{SinkExt, StreamExt};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

static ENV_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

const ECHO_SCRIPT: &str = r#"$reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput())
$writer = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput())
$writer.AutoFlush = $true
while ($true) {
    $line = $reader.ReadLine()
    if ($null -eq $line) { break }
    $msg = $null
    try { $msg = $line | ConvertFrom-Json } catch { continue }
    if ($null -eq $msg) { continue }
    if ($msg.id -eq 1) {
        $writer.WriteLine('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{},"serverInfo":{"name":"t","version":"1"}}}')
    } elseif ($msg.id -eq 2) {
        $writer.WriteLine('{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"a"},{"name":"b"}]}}')
    }
}
"#;

const TIMEOUT_SCRIPT: &str = "[Console]::Error.WriteLine('probe-timeout-marker')\nStart-Sleep -Seconds 30\n";

fn fresh_dir(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("pwr-mcp-{tag}-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).expect("dir");
    dir
}

async fn next_frame(socket: &mut Socket) -> Value {
    match socket.next().await {
        Some(Ok(Message::Text(text))) => serde_json::from_str(text.as_str()).expect("frame is json"),
        Some(other) => panic!("unexpected frame: {other:?}"),
        None => panic!("socket closed before frame"),
    }
}

async fn invoke(socket: &mut Socket, id: u64, channel: &str, args: Value) -> Value {
    let frame = json!({ "t": "invoke", "id": id, "channel": channel, "args": args });
    socket.send(Message::text(frame.to_string())).await.expect("send");
    socket.flush().await.expect("flush");
    let result = next_frame(socket).await;
    assert_eq!(result["t"], "result");
    assert_eq!(result["id"], id);
    result["value"].clone()
}

fn project(dir: &std::path::Path) -> Value {
    json!({ "kind": "native", "dir": dir })
}

async fn drop_server(server: RpcServer) {
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

fn powershell_count() -> usize {
    match std::process::Command::new("tasklist").args(["/FI", "IMAGENAME eq powershell.exe", "/NH"]).output() {
        Ok(out) => String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter(|line| line.to_ascii_lowercase().contains("powershell.exe"))
            .count(),
        Err(_) => 0,
    }
}

#[tokio::test]
async fn mcp_list_and_save_roundtrip() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("roundtrip-user");
    let agent = fresh_dir("roundtrip-agent");
    let proj = fresh_dir("roundtrip-proj");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    std::fs::create_dir_all(proj.join(".pi")).expect("pi dir");
    std::fs::write(proj.join(".pi").join("mcp.json"), br#"{"other":"keep","mcpServers":{"old":{"command":"x"}}}"#).expect("seed");

    let saved = invoke(&mut socket, 1, "mcp:save", json!([project(&proj), "project", [
        {"name": "one", "config": {"command": "cmd-a", "extra": 1}},
        {"name": "two", "config": {"command": "cmd-b"}}
    ]])).await;
    assert_eq!(saved, json!({"ok": true, "error": null}));

    let listed = invoke(&mut socket, 2, "mcp:list", json!([project(&proj), "project"])).await;
    assert_eq!(listed["ok"], json!(true));
    assert_eq!(listed["error"], json!(Value::Null));
    assert_eq!(listed["exists"], json!(true));
    assert_eq!(listed["file"], json!(proj.join(".pi").join("mcp.json").to_string_lossy()));
    assert_eq!(listed["servers"], json!([
        {"name": "one", "config": {"command": "cmd-a", "extra": 1}},
        {"name": "two", "config": {"command": "cmd-b"}}
    ]));

    let raw = std::fs::read_to_string(proj.join(".pi").join("mcp.json")).expect("read");
    let doc: Value = serde_json::from_str(&raw).expect("json");
    assert_eq!(doc["other"], json!("keep"));
    assert_eq!(doc["mcpServers"]["one"]["extra"], json!(1));

    let saved_user = invoke(&mut socket, 3, "mcp:save", json!([project(&proj), "user", [
        {"name": "u1", "config": {"url": "http://example.com/mcp"}}
    ]])).await;
    assert_eq!(saved_user, json!({"ok": true, "error": null}));
    assert!(agent.join("mcp.json").exists());
    let listed_user = invoke(&mut socket, 4, "mcp:list", json!([project(&proj), "user"])).await;
    assert_eq!(listed_user["file"], json!(agent.join("mcp.json").to_string_lossy()));
    assert_eq!(listed_user["servers"], json!([
        {"name": "u1", "config": {"url": "http://example.com/mcp"}}
    ]));

    let bad = invoke(&mut socket, 5, "mcp:save", json!([project(&proj), "project", [
        {"name": "foo bar", "config": {"command": "x"}}
    ]])).await;
    assert_eq!(bad["ok"], json!(false));
    assert_eq!(bad["error"], json!("Invalid server name: foo bar"));
    let raw_after = std::fs::read_to_string(proj.join(".pi").join("mcp.json")).expect("read");
    assert_eq!(raw, raw_after);

    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::fs::remove_dir_all(&user_data).ok();
    std::fs::remove_dir_all(&agent).ok();
    std::fs::remove_dir_all(&proj).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn mcp_list_missing_file() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("missing-user");
    let agent = fresh_dir("missing-agent");
    let proj = fresh_dir("missing-proj");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let listed = invoke(&mut socket, 1, "mcp:list", json!([project(&proj), "project"])).await;
    assert_eq!(listed, json!({
        "ok": true,
        "error": null,
        "file": proj.join(".pi").join("mcp.json").to_string_lossy(),
        "exists": false,
        "servers": []
    }));

    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::fs::remove_dir_all(&user_data).ok();
    std::fs::remove_dir_all(&agent).ok();
    std::fs::remove_dir_all(&proj).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn mcp_probe_stdio_success() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("probe-user");
    let agent = fresh_dir("probe-agent");
    let proj = fresh_dir("probe-proj");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    let script = proj.join("echo-server.ps1");
    std::fs::write(&script, ECHO_SCRIPT).expect("script");
    std::fs::create_dir_all(proj.join(".pi")).expect("pi dir");
    std::fs::write(
        proj.join(".pi").join("mcp.json"),
        json!({"mcpServers": {"echo": {"command": "powershell.exe", "args": ["-NoProfile", "-File", script.to_string_lossy()]}}}).to_string(),
    ).expect("mcp file");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let probed = invoke(&mut socket, 1, "mcp:probe", json!([project(&proj), "project", "echo"])).await;
    assert_eq!(probed["ok"], json!(true));
    assert_eq!(probed["error"], json!(Value::Null));
    assert_eq!(probed["toolCount"], json!(2));
    assert_eq!(probed["serverError"], json!(Value::Null));

    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::fs::remove_dir_all(&user_data).ok();
    std::fs::remove_dir_all(&agent).ok();
    std::fs::remove_dir_all(&proj).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn mcp_probe_stdio_timeout_kills_child() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("timeout-user");
    let agent = fresh_dir("timeout-agent");
    let proj = fresh_dir("timeout-proj");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    std::env::set_var("PIWRIGHT_MCP_PROBE_TIMEOUT_MS", "400");
    let _ = std::process::Command::new("powershell.exe").args(["-NoProfile", "-Command", "exit"]).output();
    let before = powershell_count();
    let script = proj.join("hang-server.ps1");
    std::fs::write(&script, TIMEOUT_SCRIPT).expect("script");
    std::fs::create_dir_all(proj.join(".pi")).expect("pi dir");
    std::fs::write(
        proj.join(".pi").join("mcp.json"),
        json!({"mcpServers": {"hang": {"command": "powershell.exe", "args": ["-NoProfile", "-File", script.to_string_lossy()]}}}).to_string(),
    ).expect("mcp file");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let probed = invoke(&mut socket, 1, "mcp:probe", json!([project(&proj), "project", "hang"])).await;
    assert_eq!(probed["ok"], json!(false));
    assert_eq!(probed["error"], json!("timed out after 0s"));
    assert_eq!(probed["toolCount"], json!(0));
    let server_error = probed["serverError"].as_str().expect("serverError present").to_string();
    assert!(server_error.contains("probe-timeout-marker"), "serverError: {server_error}");

    let mut count = before;
    for _ in 0..15 {
        tokio::time::sleep(Duration::from_millis(200)).await;
        count = powershell_count();
        if count <= before {
            break;
        }
    }
    assert!(count <= before, "leftover powershell processes: {count} > {before}");

    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::env::remove_var("PIWRIGHT_MCP_PROBE_TIMEOUT_MS");
    std::fs::remove_dir_all(&user_data).ok();
    std::fs::remove_dir_all(&agent).ok();
    std::fs::remove_dir_all(&proj).ok();
    drop_server(server).await;
}

async fn write_response(stream: &mut TcpStream, status: u16, extra: Option<(&str, &str)>, body: &[u8]) {
    let mut head = format!(
        "HTTP/1.1 {} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
        status,
        body.len()
    );
    if let Some((name, value)) = extra {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(body).await;
    let _ = stream.flush().await;
}

#[tokio::test]
async fn mcp_probe_http_carries_session_id() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("http-user");
    let agent = fresh_dir("http-agent");
    let proj = fresh_dir("http-proj");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let session_seen: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let seen = Arc::clone(&session_seen);
    tokio::spawn(async move {
        let mut chunk = [0_u8; 4096];
        for _ in 0..3 {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let mut buf: Vec<u8> = Vec::new();
            let header_end = loop {
                match stream.read(&mut chunk).await {
                    Ok(0) | Err(_) => break None,
                    Ok(count) => {
                        buf.extend_from_slice(&chunk[..count]);
                        if let Some(pos) = buf.windows(4).position(|window| window == b"\r\n\r\n") {
                            break Some(pos);
                        }
                    }
                }
            };
            let Some(pos) = header_end else {
                continue;
            };
            let head = String::from_utf8_lossy(&buf[..pos]).into_owned();
            let mut body = buf[pos + 4..].to_vec();
            let content_length = head
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    if name.trim().eq_ignore_ascii_case("content-length") {
                        value.trim().parse::<usize>().ok()
                    } else {
                        None
                    }
                })
                .unwrap_or(0);
            while body.len() < content_length {
                match stream.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(count) => body.extend_from_slice(&chunk[..count]),
                }
            }
            let session = head.lines().find_map(|line| {
                let (name, value) = line.split_once(':')?;
                if name.trim().eq_ignore_ascii_case("mcp-session-id") {
                    Some(value.trim().to_string())
                } else {
                    None
                }
            });
            let parsed: Value = serde_json::from_slice(&body[..content_length.min(body.len())]).unwrap_or(Value::Null);
            match parsed.get("method").and_then(Value::as_str).unwrap_or("") {
                "initialize" => {
                    write_response(&mut stream, 200, Some(("mcp-session-id", "abc")), br#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18"}}"#).await;
                }
                "notifications/initialized" => {
                    write_response(&mut stream, 202, None, b"").await;
                }
                "tools/list" => {
                    *seen.lock().unwrap() = session;
                    write_response(&mut stream, 200, None, br#"{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"one"}]}}"#).await;
                }
                _ => {
                    write_response(&mut stream, 404, None, b"").await;
                }
            }
        }
    });
    std::fs::create_dir_all(proj.join(".pi")).expect("pi dir");
    std::fs::write(
        proj.join(".pi").join("mcp.json"),
        json!({"mcpServers": {"http": {"url": format!("http://{}/mcp", addr)}}}).to_string(),
    ).expect("mcp file");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let probed = invoke(&mut socket, 1, "mcp:probe", json!([project(&proj), "project", "http"])).await;
    assert_eq!(probed["ok"], json!(true));
    assert_eq!(probed["error"], json!(Value::Null));
    assert_eq!(probed["toolCount"], json!(1));
    assert_eq!(probed["serverError"], json!(Value::Null));
    assert_eq!(*session_seen.lock().unwrap(), Some("abc".to_string()));

    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::fs::remove_dir_all(&user_data).ok();
    std::fs::remove_dir_all(&agent).ok();
    std::fs::remove_dir_all(&proj).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn skills_list_and_toggle() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("skills-user");
    let agent = fresh_dir("skills-agent");
    let proj = fresh_dir("skills-proj");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    std::fs::create_dir_all(agent.join("skills").join("alpha")).expect("alpha dir");
    std::fs::write(agent.join("skills").join("alpha").join("SKILL.md"), "---\nname: alpha\ndescription: first skill\n---\nbody").expect("alpha skill");
    std::fs::create_dir_all(proj.join(".pi").join("skills").join("beta")).expect("beta dir");
    std::fs::write(proj.join(".pi").join("skills").join("beta").join("SKILL.md"), "---\nname: beta\n---\nbody").expect("beta skill");
    std::fs::create_dir_all(proj.join(".agents").join("skills").join("gamma")).expect("gamma dir");
    std::fs::write(proj.join(".agents").join("skills").join("gamma").join("SKILL.md"), "---\nname: gamma\ndescription: gamma desc\n---\nbody").expect("gamma skill");
    std::fs::write(agent.join("settings.json"), br#"{"keep":"yes"}"#).expect("settings");
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let listed = invoke(&mut socket, 1, "skills:list", json!([project(&proj)])).await;
    assert_eq!(listed["ok"], json!(true));
    assert_eq!(listed["error"], json!(Value::Null));
    let skills = listed["skills"].as_array().expect("skills array").clone();
    assert_eq!(skills.len(), 3);
    let alpha = skills.iter().find(|skill| skill["name"] == json!("alpha")).expect("alpha");
    assert_eq!(alpha["description"], json!("first skill"));
    assert_eq!(alpha["source"], json!("user"));
    assert_eq!(alpha["enabled"], json!(true));
    let beta = skills.iter().find(|skill| skill["name"] == json!("beta")).expect("beta");
    assert_eq!(beta["description"], json!(""));
    assert_eq!(beta["source"], json!("project"));
    assert_eq!(beta["enabled"], json!(true));
    let gamma = skills.iter().find(|skill| skill["name"] == json!("gamma")).expect("gamma");
    assert_eq!(gamma["description"], json!("gamma desc"));
    assert_eq!(gamma["source"], json!("project"));
    assert_eq!(gamma["enabled"], json!(true));

    let toggled = invoke(&mut socket, 2, "skills:toggle", json!([project(&proj), alpha["path"].as_str().expect("path"), false])).await;
    assert_eq!(toggled, json!({"ok": true, "error": null}));
    let settings: Value = serde_json::from_str(&std::fs::read_to_string(agent.join("settings.json")).expect("settings file")).expect("settings json");
    assert_eq!(settings["keep"], json!("yes"));
    assert_eq!(settings["skills"], json!(["-skills/alpha/SKILL.md"]));

    let listed_again = invoke(&mut socket, 3, "skills:list", json!([project(&proj)])).await;
    let alpha_again = listed_again["skills"].as_array().expect("skills array").iter().find(|skill| skill["name"] == json!("alpha")).expect("alpha");
    assert_eq!(alpha_again["enabled"], json!(false));

    let toggled_on = invoke(&mut socket, 4, "skills:toggle", json!([project(&proj), alpha["path"].as_str().expect("path"), true])).await;
    assert_eq!(toggled_on, json!({"ok": true, "error": null}));
    let settings_again: Value = serde_json::from_str(&std::fs::read_to_string(agent.join("settings.json")).expect("settings file")).expect("settings json");
    assert_eq!(settings_again["keep"], json!("yes"));
    assert_eq!(settings_again["skills"], json!([]));

    assert!(!user_data.join("settings.json").exists());

    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::fs::remove_dir_all(&user_data).ok();
    std::fs::remove_dir_all(&agent).ok();
    std::fs::remove_dir_all(&proj).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_projects_are_rejected() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let user_data = fresh_dir("ssh-user");
    let agent = fresh_dir("ssh-agent");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let listed = invoke(&mut socket, 1, "mcp:list", json!([json!({"kind": "ssh", "dir": "/srv"}), "user"])).await;
    assert_eq!(listed, json!({"ok": false, "error": "SSH MCP is not ported", "file": "", "exists": false, "servers": []}));
    let skills = invoke(&mut socket, 2, "skills:list", json!([json!({"kind": "ssh", "dir": "/srv"})])).await;
    assert_eq!(skills, json!({"ok": false, "error": "SSH MCP is not ported", "skills": []}));

    std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
    std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
    std::fs::remove_dir_all(&user_data).ok();
    std::fs::remove_dir_all(&agent).ok();
    drop_server(server).await;
}