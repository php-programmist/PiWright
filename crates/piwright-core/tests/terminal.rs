use futures_util::{SinkExt, StreamExt};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

mod common;

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

const FIRST_OUTPUT_TIMEOUT: Duration = Duration::from_secs(20);
const EXIT_TIMEOUT: Duration = Duration::from_secs(10);

async fn next_frame(socket: &mut Socket) -> Value {
    match socket.next().await {
        Some(Ok(Message::Text(text))) => serde_json::from_str(text.as_str()).expect("frame is json"),
        Some(other) => panic!("unexpected frame: {other:?}"),
        None => panic!("socket closed before frame"),
    }
}

async fn send_invoke_args(socket: &mut Socket, id: u64, channel: &str, args: Value) {
    let frame = json!({ "t": "invoke", "id": id, "channel": channel, "args": args });
    socket.send(Message::text(frame.to_string())).await.expect("send");
    socket.flush().await.expect("flush");
}

async fn wait_result(socket: &mut Socket, id: u64) -> Value {
    loop {
        let frame = next_frame(socket).await;
        if frame["t"] == "result" && frame["id"] == id {
            return frame;
        }
    }
}

async fn collect_until(socket: &mut Socket, id: &str, marker: &str, timeout: Duration) -> String {
    let start = Instant::now();
    let mut buffer = String::new();
    while !buffer.contains(marker) {
        if start.elapsed() >= timeout {
            panic!("timeout waiting for {marker}; collected: {buffer}");
        }
        match tokio::time::timeout(Duration::from_millis(250), socket.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                let frame: Value = serde_json::from_str(text.as_str()).expect("frame is json");
                if frame["t"] == "event" && frame["channel"] == "term:data" && frame["value"]["id"].as_str() == Some(id) {
                    buffer.push_str(frame["value"]["data"].as_str().unwrap_or(""));
                }
            }
            Ok(Some(Ok(_))) => {}
            Ok(Some(Err(_))) | Ok(None) => panic!("socket closed before {marker}"),
            Err(_) => {}
        }
    }
    buffer
}

async fn collect_exit(socket: &mut Socket, id: &str, timeout: Duration) -> Value {
    let start = Instant::now();
    loop {
        if start.elapsed() >= timeout {
            panic!("timeout waiting for term:exit");
        }
        match tokio::time::timeout(Duration::from_millis(250), socket.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                let frame: Value = serde_json::from_str(text.as_str()).expect("frame is json");
                if frame["t"] == "event" && frame["channel"] == "term:exit" && frame["value"]["id"].as_str() == Some(id) {
                    return frame;
                }
            }
            Ok(Some(Ok(_))) => {}
            Ok(Some(Err(_))) | Ok(None) => panic!("socket closed before term:exit"),
            Err(_) => {}
        }
    }
}

async fn drop_server(server: RpcServer) {
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[cfg(windows)]
fn try_extract_pid(data: &str) -> Option<u32> {
    let bytes = data.as_bytes();
    let mut index = 0usize;
    while index + 4 <= bytes.len() {
        if &bytes[index..index + 4] == b"PID:" {
            let mut cursor = index + 4;
            let mut digits = String::new();
            while cursor < bytes.len() && bytes[cursor].is_ascii_digit() {
                digits.push(bytes[cursor] as char);
                cursor += 1;
            }
            if !digits.is_empty() {
                return digits.parse().ok();
            }
        }
        index += 1;
    }
    None
}

#[cfg(windows)]
async fn collect_pid(socket: &mut Socket, id: &str, timeout: Duration) -> u32 {
    let start = Instant::now();
    let mut buffer = String::new();
    loop {
        if start.elapsed() >= timeout {
            panic!("timeout waiting for PID; collected: {buffer}");
        }
        match tokio::time::timeout(Duration::from_millis(250), socket.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                let frame: Value = serde_json::from_str(text.as_str()).expect("frame is json");
                if frame["t"] == "event" && frame["channel"] == "term:data" && frame["value"]["id"].as_str() == Some(id) {
                    buffer.push_str(frame["value"]["data"].as_str().unwrap_or(""));
                    if let Some(pid) = try_extract_pid(&buffer) {
                        return pid;
                    }
                }
            }
            Ok(Some(Ok(_))) => {}
            Ok(Some(Err(_))) | Ok(None) => panic!("socket closed before PID"),
            Err(_) => {}
        }
    }
}

#[cfg(windows)]
fn assert_pid_not_running(pid: u32) {
    let output = std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/NH"])
        .output()
        .expect("tasklist");
    let text = String::from_utf8_lossy(&output.stdout).to_string();
    assert!(!text.contains(&pid.to_string()), "pid {pid} still running: {text}");
}

fn wsl_available() -> bool {
    match std::process::Command::new("wsl.exe").args(["-l", "-q"]).output() {
        Ok(output) => output.stdout.iter().any(|byte| *byte != 0 && byte.is_ascii_alphabetic()),
        Err(_) => false,
    }
}

#[cfg(windows)]
#[tokio::test]
async fn conpty_powershell_is_not_a_pipe_and_resizes_and_kills() {
    common::isolate_user_data();
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let dir = std::env::temp_dir().join(format!("pwr-term-conpty-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).expect("cwd");

    send_invoke_args(&mut socket, 1, "term:create", json!([json!({ "kind": "native", "dir": dir }), "powershell", null])).await;
    let created = wait_result(&mut socket, 1).await;
    assert_eq!(created["value"]["ok"], true, "create failed: {}", created["value"]);
    let id = created["value"]["terminal"]["id"].as_str().expect("terminal id").to_string();
    assert_eq!(created["value"]["terminal"]["profileId"], "powershell");
    assert_eq!(id.len(), 32);

    send_invoke_args(&mut socket, 2, "term:input", json!([id, "Write-Output \"REDIR:$([Console]::IsOutputRedirected)\"\r"])).await;
    collect_until(&mut socket, &id, "REDIR:False", FIRST_OUTPUT_TIMEOUT).await;

    send_invoke_args(&mut socket, 3, "term:resize", json!([id, 100, 40])).await;
    let resized = wait_result(&mut socket, 3).await;
    assert_eq!(resized["value"], json!({ "ok": true, "error": null }));
    send_invoke_args(&mut socket, 4, "term:input", json!([id, "Write-Output \"WW:$([Console]::WindowWidth)\"\r"])).await;
    collect_until(&mut socket, &id, "WW:100", FIRST_OUTPUT_TIMEOUT).await;

    send_invoke_args(&mut socket, 5, "term:input", json!([id, "Write-Output \"PID:$PID\"\r"])).await;
    let pid = collect_pid(&mut socket, &id, FIRST_OUTPUT_TIMEOUT).await;

    send_invoke_args(&mut socket, 6, "term:close", json!([id])).await;
    let closed = wait_result(&mut socket, 6).await;
    assert_eq!(closed["value"], json!({ "ok": true, "error": null }));
    let exit = collect_exit(&mut socket, &id, EXIT_TIMEOUT).await;
    assert!(exit["value"]["code"].is_number());
    assert_pid_not_running(pid);

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn wsl_profile_echoes_marker_or_skips() {
    common::isolate_user_data();
    if !wsl_available() {
        eprintln!("skipping wsl test: wsl.exe -l -q returned no distro");
        return;
    }
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let dir = std::env::temp_dir().join(format!("pwr-term-wsl-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).expect("cwd");

    send_invoke_args(&mut socket, 1, "term:create", json!([json!({ "kind": "native", "dir": dir }), "wsl", null])).await;
    let created = wait_result(&mut socket, 1).await;
    if created["value"]["ok"] != true {
        eprintln!("skipping wsl test: create failed: {}", created["value"]["error"]);
        drop_server(server).await;
        std::fs::remove_dir_all(&dir).ok();
        return;
    }
    let id = created["value"]["terminal"]["id"].as_str().expect("terminal id").to_string();
    send_invoke_args(&mut socket, 2, "term:input", json!([id, "echo WSLMARKER\r"])).await;
    collect_until(&mut socket, &id, "WSLMARKER", FIRST_OUTPUT_TIMEOUT).await;
    send_invoke_args(&mut socket, 3, "term:close", json!([id])).await;
    let _ = collect_exit(&mut socket, &id, EXIT_TIMEOUT).await;
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn ssh_missing_server_is_logical_error_not_not_ported() {
    common::isolate_user_data();
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    send_invoke_args(&mut socket, 1, "term:create", json!([json!({ "kind": "ssh", "dir": "/srv/app", "serverId": "ghost" }), "ssh", null])).await;
    let result = next_frame(&mut socket).await;
    assert_eq!(result["t"], "result");
    assert_eq!(result["ok"], true);
    assert_eq!(result["value"]["ok"], false);
    assert_eq!(result["value"]["error"], "Profile is not available");
    assert!(result["value"]["terminal"].is_null());
    drop_server(server).await;
}

#[cfg(not(windows))]
#[tokio::test]
async fn posix_shell_gives_shell_and_command_output() {
    common::isolate_user_data();
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let dir = std::env::temp_dir().join(format!("pwr-term-posix-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).expect("cwd");

    send_invoke_args(&mut socket, 1, "term:profiles", json!([json!({ "kind": "native", "dir": dir })])).await;
    let listed = wait_result(&mut socket, 1).await;
    let default_profile = listed["value"]["defaultProfileId"]
        .as_str()
        .expect("default profile id")
        .to_string();
    assert!(
        ["bash", "zsh", "fish"].contains(&default_profile.as_str()),
        "unexpected default profile: {default_profile}"
    );

    send_invoke_args(
        &mut socket,
        2,
        "term:create",
        json!([json!({ "kind": "native", "dir": dir }), default_profile, null]),
    )
    .await;
    let created = wait_result(&mut socket, 2).await;
    assert_eq!(created["value"]["ok"], true, "create failed: {}", created["value"]);
    let id = created["value"]["terminal"]["id"].as_str().expect("terminal id").to_string();
    assert_eq!(id.len(), 32);
    assert_eq!(created["value"]["terminal"]["profileId"], default_profile);

    send_invoke_args(&mut socket, 3, "term:input", json!([id, "echo POSIXMARKER\r"])).await;
    collect_until(&mut socket, &id, "POSIXMARKER", FIRST_OUTPUT_TIMEOUT).await;

    send_invoke_args(&mut socket, 4, "term:resize", json!([id, 100, 40])).await;
    let resized = wait_result(&mut socket, 4).await;
    assert_eq!(resized["value"], json!({ "ok": true, "error": null }));
    send_invoke_args(&mut socket, 5, "term:input", json!([id, "stty size\r"])).await;
    collect_until(&mut socket, &id, "40 100", FIRST_OUTPUT_TIMEOUT).await;

    send_invoke_args(
        &mut socket,
        6,
        "term:create",
        json!([json!({ "kind": "native", "dir": dir }), "powershell", null]),
    )
    .await;
    let rejected = wait_result(&mut socket, 6).await;
    assert_eq!(rejected["value"]["ok"], false);
    assert_eq!(rejected["value"]["error"], "Profile is not available");

    send_invoke_args(&mut socket, 7, "term:close", json!([id])).await;
    let closed = wait_result(&mut socket, 7).await;
    assert_eq!(closed["value"], json!({ "ok": true, "error": null }));
    let exit = collect_exit(&mut socket, &id, EXIT_TIMEOUT).await;
    assert!(exit["value"]["code"].is_number());

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}
