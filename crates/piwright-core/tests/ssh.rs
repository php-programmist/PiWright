#![allow(clippy::await_holding_lock)]

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use piwright_core::RpcServer;
use russh::server::{Auth, ChannelOpenHandle, Handler, Msg, Session};
use russh::{Channel, ChannelId};
use russh_sftp::protocol::{
    Attrs, File, FileAttributes, Handle, Name, SftpHandle, SftpString, Status, StatusCode, Version,
};
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex as AsyncMutex;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

mod common;

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

static ENV_MUTEX: Mutex<()> = Mutex::new(());

const RPC_TIMEOUT: Duration = Duration::from_secs(30);

fn fresh_dir(tag: &str) -> std::path::PathBuf {
    common::isolate_user_data();
    let dir = std::env::temp_dir().join(format!("pwr-ssh-rpc-{tag}-{}", std::process::id()));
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

async fn invoke(socket: &mut Socket, id: u64, channel: &str, args: Value) -> Value {
    send_invoke_args(socket, id, channel, args).await;
    tokio::time::timeout(RPC_TIMEOUT, wait_result(socket, id))
        .await
        .expect("rpc call timed out")
}

async fn collect_term_data(socket: &mut Socket, id: &str, marker: &str, timeout: Duration) -> String {
    let start = Instant::now();
    let mut buffer = String::new();
    while !buffer.contains(marker) {
        if start.elapsed() >= timeout {
            panic!("timeout waiting for {marker}; collected: {buffer}");
        }
        match tokio::time::timeout(Duration::from_millis(250), socket.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                let frame: Value = serde_json::from_str(text.as_str()).expect("frame is json");
                if frame["t"] == "event"
                    && frame["channel"] == "term:data"
                    && frame["value"]["id"].as_str() == Some(id)
                {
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

async fn drop_server(server: RpcServer) {
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

fn server_entry(port: u16, auth: &str, key_path: Option<&str>) -> Value {
    let mut entry = json!({
        "id": "s1",
        "name": "srv",
        "host": "127.0.0.1",
        "port": port,
        "user": "tester",
        "auth": auth,
    });
    if let Some(key_path) = key_path {
        entry["keyPath"] = json!(key_path);
    }
    entry
}

struct MiniSsh {
    password: String,
    authorized: Option<russh::keys::PublicKey>,
    channels: AsyncMutex<HashMap<ChannelId, Channel<Msg>>>,
}

impl Handler for MiniSsh {
    type Error = russh::Error;

    async fn auth_password(&mut self, _user: &str, password: &str) -> Result<Auth, Self::Error> {
        if !self.password.is_empty() && password == self.password {
            Ok(Auth::Accept)
        } else {
            Ok(Auth::reject())
        }
    }

    async fn auth_publickey(
        &mut self,
        _user: &str,
        key: russh::server::VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        match &self.authorized {
            Some(expected) if key.public_key == expected => Ok(Auth::Accept),
            _ => Ok(Auth::reject()),
        }
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.channels.lock().await.insert(channel.id(), channel);
        reply.accept().await;
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let command = String::from_utf8_lossy(data);
        let output = if command.contains("echo \"$HOME\"") {
            "/home/tester\n"
        } else if command.contains("command -v pi") {
            "/usr/local/bin/pi\n"
        } else {
            ""
        };
        session.data(channel, output.as_bytes().to_vec())?;
        session.eof(channel)?;
        session.exit_status_request(channel, 0)?;
        session.close(channel)?;
        Ok(())
    }

    async fn subsystem_request(
        &mut self,
        channel_id: ChannelId,
        name: &str,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let channel = if name == "sftp" {
            self.channels.lock().await.remove(&channel_id)
        } else {
            None
        };
        let Some(channel) = channel else {
            session.channel_failure(channel_id)?;
            return Ok(());
        };
        session.channel_success(channel_id)?;
        russh_sftp::server::run(channel.into_stream(), MiniSftp::default()).await;
        Ok(())
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if self.channels.lock().await.contains_key(&channel) {
            session.data(channel, data.to_vec())?;
        }
        Ok(())
    }
}

#[derive(Default)]
struct MiniSftp {
    read_done: HashSet<SftpHandle>,
}

impl russh_sftp::server::Handler for MiniSftp {
    type Error = StatusCode;

    fn unimplemented(&self) -> Self::Error {
        StatusCode::OpUnsupported
    }

    async fn init(
        &mut self,
        _version: u32,
        _extensions: HashMap<String, String>,
    ) -> Result<Version, Self::Error> {
        Ok(Version::new())
    }

    async fn opendir(&mut self, id: u32, path: String) -> Result<Handle, Self::Error> {
        if path != "/srv" {
            return Err(StatusCode::NoSuchFile);
        }
        Ok(Handle { id, handle: path.into() })
    }

    async fn readdir(&mut self, id: u32, handle: SftpHandle) -> Result<Name, Self::Error> {
        if !self.read_done.insert(handle) {
            return Err(StatusCode::Eof);
        }
        let dir = FileAttributes { permissions: Some(0o040755), ..FileAttributes::default() };
        let file = FileAttributes { permissions: Some(0o100644), ..FileAttributes::default() };
        Ok(Name {
            id,
            files: vec![
                File::new("beta", dir.clone()),
                File::new("Alpha", dir),
                File::new("z.txt", file.clone()),
                File::new("a.txt", file),
            ],
        })
    }

    async fn close(&mut self, id: u32, handle: SftpHandle) -> Result<Status, Self::Error> {
        self.read_done.remove(&handle);
        Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: "Ok".to_string(),
            language_tag: "en-US".to_string(),
        })
    }

    async fn lstat(&mut self, id: u32, path: SftpString) -> Result<Attrs, Self::Error> {
        if path != "/srv" {
            return Err(StatusCode::NoSuchFile);
        }
        Ok(Attrs {
            id,
            attrs: FileAttributes { permissions: Some(0o040755), ..FileAttributes::default() },
        })
    }
}

async fn spawn_mini_ssh(
    password: &str,
    authorized: Option<russh::keys::PublicKey>,
) -> (u16, Arc<AtomicUsize>) {
    let connections = Arc::new(AtomicUsize::new(0));
    let host_key = common::random_ed25519();
    let config = Arc::new(russh::server::Config {
        server_id: russh::SshId::Standard("SSH-2.0-piwright-test".into()),
        methods: russh::MethodSet::server_supported(),
        keys: vec![host_key],
        ..Default::default()
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("ssh bind");
    let port = listener.local_addr().expect("ssh addr").port();
    let password = password.to_string();
    let accept_counter = Arc::clone(&connections);
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else { return };
            accept_counter.fetch_add(1, Ordering::SeqCst);
            let config = config.clone();
            let handler = MiniSsh {
                password: password.clone(),
                authorized: authorized.clone(),
                channels: AsyncMutex::new(HashMap::new()),
            };
            tokio::spawn(async move {
                let _ = russh::server::run_stream(config, stream, handler).await;
            });
        }
    });
    (port, connections)
}

async fn open_socket(server: &RpcServer) -> Socket {
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    socket
}

#[tokio::test]
async fn ssh_test_reports_home_pi_and_fingerprint() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("ok");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let (port, _) = spawn_mini_ssh("right-pass", None).await;
    let server = RpcServer::start().expect("start");
    let mut socket = open_socket(&server).await;

    let result = invoke(
        &mut socket,
        1,
        "ssh:test",
        json!([server_entry(port, "password", None), { "password": "right-pass" }]),
    )
    .await;
    assert_eq!(result["ok"], true);
    assert_eq!(result["value"]["ok"], true, "value: {}", result["value"]);
    assert_eq!(result["value"]["home"], "/home/tester");
    assert_eq!(result["value"]["piPath"], "/usr/local/bin/pi");
    let fingerprint = result["value"]["fingerprint"].as_str().expect("fingerprint").to_string();
    assert!(fingerprint.starts_with("sha256:"), "fingerprint: {fingerprint}");

    let known: Value = serde_json::from_str(
        &std::fs::read_to_string(dir.join("ssh-known-hosts.json")).expect("known hosts"),
    )
    .expect("valid json");
    assert_eq!(known[format!("127.0.0.1:{port}")], json!(fingerprint));

    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_test_wrong_password_is_logical_error() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("wrong-pass");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let (port, _) = spawn_mini_ssh("right-pass", None).await;
    let server = RpcServer::start().expect("start");
    let mut socket = open_socket(&server).await;

    let result = invoke(
        &mut socket,
        1,
        "ssh:test",
        json!([server_entry(port, "password", None), { "password": "wrong-pass" }]),
    )
    .await;
    assert_eq!(result["ok"], true);
    assert_eq!(result["value"]["ok"], false, "value: {}", result["value"]);
    let error = result["value"]["error"].as_str().expect("error");
    assert!(
        error.contains("rejected") || error.contains("authentication"),
        "clear auth error expected: {error}"
    );
    assert!(result["value"]["home"].is_null());
    assert!(result["value"]["fingerprint"].is_null());

    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_test_invalid_server_is_logical_error() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("invalid-server");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let server = RpcServer::start().expect("start");
    let mut socket = open_socket(&server).await;

    let result = invoke(&mut socket, 1, "ssh:test", json!([{}])).await;
    assert_eq!(result["t"], "result");
    assert_eq!(result["ok"], true);
    assert_eq!(result["value"]["ok"], false);
    assert_eq!(result["value"]["error"], "Invalid server");

    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_test_key_auth() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("key-auth");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let client_key = common::random_ed25519();
    let key_path = dir.join("id_ed25519");
    std::fs::write(
        &key_path,
        client_key
            .to_openssh(russh::keys::ssh_key::LineEnding::LF)
            .expect("openssh")
            .as_bytes(),
    )
    .expect("write key");
    let (port, _) = spawn_mini_ssh("", Some(client_key.public_key().clone())).await;
    let server = RpcServer::start().expect("start");
    let mut socket = open_socket(&server).await;

    let result = invoke(
        &mut socket,
        1,
        "ssh:test",
        json!([
            server_entry(port, "key", Some(&key_path.to_string_lossy())),
            {}
        ]),
    )
    .await;
    assert_eq!(result["ok"], true);
    assert_eq!(result["value"]["ok"], true, "value: {}", result["value"]);
    assert_eq!(result["value"]["home"], "/home/tester");

    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_list_dir_returns_sorted_entries() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("list-dir");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let (port, _) = spawn_mini_ssh("right-pass", None).await;
    let server = RpcServer::start().expect("start");
    let mut socket = open_socket(&server).await;

    let result = invoke(
        &mut socket,
        1,
        "ssh:list-dir",
        json!([
            server_entry(port, "password", None),
            "/srv",
            { "password": "right-pass" }
        ]),
    )
    .await;
    assert_eq!(result["ok"], true);
    assert_eq!(result["value"]["ok"], true, "value: {}", result["value"]);
    assert_eq!(result["value"]["path"], "/srv");
    assert_eq!(
        result["value"]["entries"],
        json!([
            { "name": "Alpha", "isDir": true },
            { "name": "beta", "isDir": true },
            { "name": "a.txt", "isDir": false },
            { "name": "z.txt", "isDir": false }
        ])
    );

    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_list_dir_invalid_request() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("list-dir-invalid");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let server = RpcServer::start().expect("start");
    let mut socket = open_socket(&server).await;

    let result = invoke(
        &mut socket,
        1,
        "ssh:list-dir",
        json!([server_entry(0, "password", None), 42]),
    )
    .await;
    assert_eq!(result["ok"], true);
    assert_eq!(
        result["value"],
        json!({ "ok": false, "error": "Invalid request", "path": "", "entries": [] })
    );

    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_test_agent_auth() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("agent-auth");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let agent = common::spawn_fake_agent("ssh-test").await;
    let (port, _) = spawn_mini_ssh("", Some(agent.key.public_key().clone())).await;
    let server = RpcServer::start().expect("start");
    let mut socket = open_socket(&server).await;

    let result = invoke(
        &mut socket,
        1,
        "ssh:test",
        json!([server_entry(port, "agent", None), {}]),
    )
    .await;
    assert_eq!(result["ok"], true);
    assert_eq!(result["value"]["ok"], true, "value: {}", result["value"]);
    assert_eq!(result["value"]["home"], "/home/tester");

    common::clear_fake_agent_env();
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_test_agent_auth_rejects_unknown_key() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("agent-auth-bad");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let _agent = common::spawn_fake_agent("ssh-test-bad").await;
    let other = common::random_ed25519();
    let (port, _) = spawn_mini_ssh("", Some(other.public_key().clone())).await;
    let server = RpcServer::start().expect("start");
    let mut socket = open_socket(&server).await;

    let result = invoke(
        &mut socket,
        1,
        "ssh:test",
        json!([server_entry(port, "agent", None), {}]),
    )
    .await;
    assert_eq!(result["ok"], true);
    assert_eq!(result["value"]["ok"], false, "value: {}", result["value"]);
    let error = result["value"]["error"].as_str().expect("error");
    assert!(error.contains("rejected"), "clear auth error expected: {error}");

    common::clear_fake_agent_env();
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn terminal_ssh_agent_auth_echoes() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("term-agent");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let agent = common::spawn_fake_agent("term").await;
    let (port, _) = spawn_mini_ssh("", Some(agent.key.public_key().clone())).await;
    piwright_core::settings::set(&json!({
        "sshServers": [{
            "id": "s1",
            "name": "srv",
            "host": "127.0.0.1",
            "port": port,
            "user": "tester",
            "auth": "agent"
        }]
    }))
    .expect("settings");
    let server = RpcServer::start().expect("start");
    let mut socket = open_socket(&server).await;

    send_invoke_args(
        &mut socket,
        1,
        "term:create",
        json!([json!({ "kind": "ssh", "dir": "/srv/app", "serverId": "s1" }), "ssh", null]),
    )
    .await;
    let created = wait_result(&mut socket, 1).await;
    assert_eq!(created["value"]["ok"], true, "create failed: {}", created["value"]);
    let id = created["value"]["terminal"]["id"].as_str().expect("terminal id").to_string();

    send_invoke_args(&mut socket, 2, "term:input", json!([id, "AGENTMARKER\r"])).await;
    let data = collect_term_data(&mut socket, &id, "AGENTMARKER", Duration::from_secs(20)).await;
    assert!(data.contains("AGENTMARKER"));

    send_invoke_args(&mut socket, 3, "term:close", json!([id])).await;
    let closed = wait_result(&mut socket, 3).await;
    assert_eq!(closed["value"], json!({ "ok": true, "error": null }));

    common::clear_fake_agent_env();
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn deploy_test_agent_auth() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("deploy-agent");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let agent = common::spawn_fake_agent("deploy").await;
    let (port, _) = spawn_mini_ssh("", Some(agent.key.public_key().clone())).await;
    piwright_core::settings::set(&json!({
        "sshServers": [{
            "id": "s1",
            "name": "srv",
            "host": "127.0.0.1",
            "port": port,
            "user": "tester",
            "auth": "agent"
        }]
    }))
    .expect("settings");
    let server = RpcServer::start().expect("start");
    let mut socket = open_socket(&server).await;

    let target = json!({
        "id": "",
        "serverId": "s1",
        "name": "t",
        "deployMode": "off",
        "watchMode": "watcher",
        "deleteRemote": false,
        "mappings": [{ "local": "", "remote": "/srv" }]
    });
    let result = invoke(&mut socket, 1, "deploy:test", json!([target])).await;
    assert_eq!(result["ok"], true);
    assert_eq!(result["value"]["ok"], true, "value: {}", result["value"]);

    common::clear_fake_agent_env();
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

#[tokio::test]
async fn ssh_test_reuses_pooled_connection() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("pool-reuse");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let (port, connections) = spawn_mini_ssh("right-pass", None).await;
    let server = RpcServer::start().expect("start");
    let mut socket = open_socket(&server).await;

    let first = invoke(
        &mut socket,
        1,
        "ssh:test",
        json!([server_entry(port, "password", None), { "password": "right-pass" }]),
    )
    .await;
    assert_eq!(first["ok"], true);
    assert_eq!(first["value"]["ok"], true, "value: {}", first["value"]);
    assert_eq!(connections.load(Ordering::SeqCst), 1);

    let second = invoke(
        &mut socket,
        2,
        "ssh:test",
        json!([server_entry(port, "password", None), { "password": "right-pass" }]),
    )
    .await;
    assert_eq!(second["ok"], true);
    assert_eq!(second["value"]["ok"], true, "value: {}", second["value"]);
    assert_eq!(connections.load(Ordering::SeqCst), 1);

    let listing = invoke(
        &mut socket,
        3,
        "ssh:list-dir",
        json!([
            server_entry(port, "password", None),
            "/srv",
            { "password": "right-pass" }
        ]),
    )
    .await;
    assert_eq!(listing["ok"], true);
    assert_eq!(listing["value"]["ok"], true, "value: {}", listing["value"]);
    assert_eq!(connections.load(Ordering::SeqCst), 1);

    let wrong = invoke(
        &mut socket,
        4,
        "ssh:test",
        json!([server_entry(port, "password", None), { "password": "wrong-pass" }]),
    )
    .await;
    assert_eq!(wrong["ok"], true);
    assert_eq!(wrong["value"]["ok"], false, "value: {}", wrong["value"]);
    assert_eq!(connections.load(Ordering::SeqCst), 2);

    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}
