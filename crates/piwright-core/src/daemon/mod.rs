use std::path::Path;
use std::time::Duration;

use futures_util::StreamExt;
use serde_json::{json, Value};

use crate::rpc::RpcServer;
use crate::settings;
use crate::window_state::user_data_dir;

pub const DAEMON_PROTO_VERSION: u64 = 1;

pub enum Probe {
    Absent,
    Alive { url: String },
    Skew {
        daemon_proto: u64,
        app_proto: u64,
        daemon_app_version: String,
    },
}

pub fn classify_proto(daemon_proto: u64, app_proto: u64, version: &str) -> Option<Probe> {
    if daemon_proto == app_proto {
        None
    } else {
        Some(Probe::Skew {
            daemon_proto,
            app_proto,
            daemon_app_version: version.to_string(),
        })
    }
}

pub fn probe(user_data: &Path) -> Probe {
    let raw = match std::fs::read_to_string(user_data.join("daemon.json")) {
        Ok(raw) => raw,
        Err(_) => return Probe::Absent,
    };
    let info: Value = match serde_json::from_str(&raw) {
        Ok(info) => info,
        Err(_) => return Probe::Absent,
    };
    let proto = info.get("proto").and_then(Value::as_u64).unwrap_or(0);
    let version = info.get("appVersion").and_then(Value::as_str).unwrap_or("").to_string();
    if let Some(skew) = classify_proto(proto, DAEMON_PROTO_VERSION, &version) {
        return skew;
    }
    let port = match info.get("port").and_then(Value::as_u64) {
        Some(port) => port,
        None => return Probe::Absent,
    };
    let secret = match info.get("secret").and_then(Value::as_str) {
        Some(secret) => secret,
        None => return Probe::Absent,
    };
    let url = format!("ws://127.0.0.1:{port}/rpc?s={secret}");
    match hello_ok(&url) {
        Ok(()) => Probe::Alive { url },
        Err(_) => Probe::Absent,
    }
}

pub fn run() {
    crate::notify::set_daemon(true);
    let server = RpcServer::start().expect("daemon rpc server");
    let info = json!({
        "port": server.local_addr().port(),
        "secret": server.secret(),
        "proto": DAEMON_PROTO_VERSION,
        "appVersion": env!("CARGO_PKG_VERSION"),
        "pid": std::process::id()
    });
    settings::write_json_atomic(&user_data_dir().join("daemon.json"), &info, false)
        .expect("daemon.json write");
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("daemon runtime");
    runtime.block_on(std::future::pending::<()>());
}

pub fn ensure(server: &RpcServer) {
    let dir = user_data_dir();
    match probe(&dir) {
        Probe::Alive { url } => server.set_daemon_upstream(Some(url)),
        Probe::Skew {
            daemon_proto,
            app_proto,
            daemon_app_version,
        } => {
            server.emit(
                "daemon:skew",
                json!({
                    "daemonProto": daemon_proto,
                    "appProto": app_proto,
                    "daemonAppVersion": daemon_app_version
                }),
            );
        }
        Probe::Absent => {
            if !spawn_detached() {
                return;
            }
            for _ in 0..50 {
                std::thread::sleep(Duration::from_millis(100));
                if let Probe::Alive { url } = probe(&dir) {
                    server.set_daemon_upstream(Some(url));
                    return;
                }
            }
        }
    }
}

fn spawn_detached() -> bool {
    let exe = match std::env::current_exe() {
        Ok(exe) => exe,
        Err(_) => return false,
    };
    let mut command = std::process::Command::new(exe);
    command
        .arg("--daemon")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    spawn_started(command)
}

#[cfg(windows)]
fn spawn_started(mut command: std::process::Command) -> bool {
    use std::os::windows::process::CommandExt;
    command.creation_flags(0x0000_0208);
    command.spawn().is_ok()
}

#[cfg(not(windows))]
fn spawn_started(command: std::process::Command) -> bool {
    command.spawn().is_ok()
}

fn hello_ok(url: &str) -> Result<(), String> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| error.to_string())?;
    runtime.block_on(async {
        let (mut socket, _) = tokio_tungstenite::connect_async(url)
            .await
            .map_err(|error| error.to_string())?;
        let frame = socket.next().await.ok_or_else(|| "socket closed".to_string())?;
        let frame = frame.map_err(|error| error.to_string())?;
        let text = frame.into_text().map_err(|_| "frame is not text".to_string())?;
        let parsed: Value =
            serde_json::from_str(&text).map_err(|_| "hello is not json".to_string())?;
        if parsed.get("t").and_then(Value::as_str) == Some("hello") {
            Ok(())
        } else {
            Err("first frame is not hello".to_string())
        }
    })
}