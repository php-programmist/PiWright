use std::net::SocketAddr;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::{TcpListener as TokioListener, TcpStream};
use tokio::runtime::Builder;
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{accept_hdr_async_with_config, WebSocketStream};

use super::{frames::ServerFrame, platform, RPC_MAX_MESSAGE_BYTES};
use crate::models;
use crate::secrets;
use crate::settings;
use crate::shell::ShellHost;
use crate::window_state::user_data_dir;

const EVENT_BUFFER: usize = 256;
const PING_CHANNEL: &str = "ping";
const NOT_PORTED: &str = "not_ported";
const MALFORMED: &str = "Malformed request";

type ShellSlot = std::sync::Arc<std::sync::RwLock<Option<std::sync::Arc<dyn ShellHost>>>>;

pub struct RpcServer {
    #[allow(dead_code)]
    runtime: tokio::runtime::Runtime,
    local_addr: SocketAddr,
    secret: String,
    events: broadcast::Sender<ServerFrame>,
    shell: ShellSlot,
}

impl RpcServer {
    pub fn start() -> Result<Self, std::io::Error> {
        let runtime = Builder::new_multi_thread().enable_all().build()?;
        let std_listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        std_listener.set_nonblocking(true)?;
        let local_addr = std_listener.local_addr()?;
        let listener = {
            let _guard = runtime.enter();
            TokioListener::from_std(std_listener)?
        };
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).expect("system RNG unavailable");
        let secret = hex(&bytes);
        let (events, _) = broadcast::channel(EVENT_BUFFER);
        let hello = ServerFrame::Hello {
            platform: platform(),
            version: env!("CARGO_PKG_VERSION"),
        };
        let shell: ShellSlot = std::sync::Arc::new(std::sync::RwLock::new(None));
        runtime.spawn(accept_loop(
            listener,
            events.clone(),
            secret.clone(),
            hello,
            shell.clone(),
        ));
        Ok(Self {
            runtime,
            local_addr,
            secret,
            events,
            shell,
        })
    }

    pub fn set_shell(&self, shell: std::sync::Arc<dyn ShellHost>) {
        *self.shell.write().expect("shell lock") = Some(shell);
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn secret(&self) -> &str {
        &self.secret
    }

    pub fn client_url(&self) -> String {
        format!("ws://127.0.0.1:{}/rpc?s={}", self.local_addr.port(), self.secret)
    }

    pub fn bootstrap_script(&self) -> String {
        format!("window.__piwrightRpc={}", serde_json::to_string(&self.client_url()).expect("url serializes"))
    }

    pub fn emit(&self, channel: &str, value: Value) {
        let _ = self.events.send(ServerFrame::Event { channel: channel.to_string(), value });
    }
}

async fn accept_loop(
    listener: TokioListener,
    events: broadcast::Sender<ServerFrame>,
    secret: String,
    hello: ServerFrame,
    shell: ShellSlot,
) {
    let config = WebSocketConfig::default()
        .max_message_size(Some(RPC_MAX_MESSAGE_BYTES))
        .max_frame_size(Some(RPC_MAX_MESSAGE_BYTES));
    loop {
        let (stream, _) = match listener.accept().await {
            Ok(pair) => pair,
            Err(_) => return,
        };
        let events = events.clone();
        let secret = secret.clone();
        let hello = hello.clone();
        let shell = shell.clone();
        tokio::spawn(async move {
            let socket = accept_hdr_async_with_config(
                stream,
                move |req: &Request, resp: Response| {
                    if authenticated(req, &secret) {
                        Ok(resp)
                    } else {
                        let mut reject = ErrorResponse::new(None);
                        *reject.status_mut() = 401u16.try_into().expect("valid status");
                        Err(reject)
                    }
                },
                Some(config),
            )
            .await;
            if let Ok(socket) = socket {
                handle_socket(socket, events.subscribe(), hello, shell).await;
            }
        });
    }
}

async fn handle_socket(
    mut socket: WebSocketStream<TcpStream>,
    mut events: broadcast::Receiver<ServerFrame>,
    hello: ServerFrame,
    shell: ShellSlot,
) {
    if send_frame(&mut socket, &hello).await.is_err() {
        return;
    }
    loop {
        tokio::select! {
            incoming = socket.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        if send_frame(&mut socket, &reply(text.as_str(), &shell)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
            event = events.recv() => {
                match event {
                    Ok(frame) => {
                        if send_frame(&mut socket, &frame).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }
}

const CHOOSE_DIR_CHANNEL: &str = "sessions:choose-dir";
const SOUNDS_CHOOSE_CHANNEL: &str = "sounds:choose";
const OPEN_EXTERNAL_CHANNEL: &str = "shell:open-external";
const PROJECTS_REVEAL_CHANNEL: &str = "projects:reveal";
const FILES_REVEAL_CHANNEL: &str = "files:reveal";
const SETTINGS_REVEAL_CHANNEL: &str = "settings:reveal";
const SETTINGS_GET_CHANNEL: &str = "settings:get";
const SETTINGS_SET_CHANNEL: &str = "settings:set";
const SSH_SET_SECRET_CHANNEL: &str = "ssh:set-secret";
const SSH_SECRET_STATUS_CHANNEL: &str = "ssh:secret-status";
const TELEGRAM_SET_TOKEN_CHANNEL: &str = "telegram:set-token";
const TELEGRAM_TOKEN_STATUS_CHANNEL: &str = "telegram:token-status";
const MODELS_LIST_CHANNEL: &str = "models:list";
const MODELS_SAVE_CHANNEL: &str = "models:save";
const MODELS_REVEAL_CHANNEL: &str = "models:reveal";
const SHELL_UNAVAILABLE: &str = "shell unavailable";
const SSH_NO_LOCAL_DIR: &str = "SSH project has no local folder";
const INVALID_URL: &str = "Invalid url";

fn reply(text: &str, shell: &ShellSlot) -> ServerFrame {
    let frame = match serde_json::from_str::<super::frames::ClientFrame>(text) {
        Ok(frame) => frame,
        Err(_) => return ServerFrame::Error { error: MALFORMED.to_string() },
    };
    if frame.t != "invoke" {
        return ServerFrame::Error { error: MALFORMED.to_string() };
    }
    match frame.channel.as_str() {
        PING_CHANNEL => ServerFrame::Result {
            id: frame.id,
            ok: true,
            value: Some(Value::String("pong".to_string())),
            error: None,
        },
        CHOOSE_DIR_CHANNEL => choose_dir(frame.id, &frame.args, shell),
        SOUNDS_CHOOSE_CHANNEL => sounds_choose(frame.id, shell),
        OPEN_EXTERNAL_CHANNEL => open_external(frame.id, &frame.args, shell),
        PROJECTS_REVEAL_CHANNEL => projects_reveal(frame.id, &frame.args, shell),
        FILES_REVEAL_CHANNEL => files_reveal(frame.id, &frame.args, shell),
        SETTINGS_REVEAL_CHANNEL => settings_reveal(frame.id, shell),
        SETTINGS_GET_CHANNEL => value_result(frame.id, settings::get()),
        SETTINGS_SET_CHANNEL => settings_set(frame.id, &frame.args),
        SSH_SET_SECRET_CHANNEL => ssh_set_secret(frame.id, &frame.args),
        SSH_SECRET_STATUS_CHANNEL => ssh_secret_status(frame.id, &frame.args),
        TELEGRAM_SET_TOKEN_CHANNEL => telegram_set_token(frame.id, &frame.args),
        TELEGRAM_TOKEN_STATUS_CHANNEL => telegram_token_status(frame.id),
        MODELS_LIST_CHANNEL => models_list(frame.id, &frame.args),
        MODELS_SAVE_CHANNEL => models_save(frame.id, &frame.args),
        MODELS_REVEAL_CHANNEL => models_reveal(frame.id, &frame.args, shell),
        _ => ServerFrame::Result {
            id: frame.id,
            ok: false,
            value: None,
            error: Some(NOT_PORTED.to_string()),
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

fn shell_host(shell: &ShellSlot) -> Option<std::sync::Arc<dyn ShellHost>> {
    shell.read().expect("shell lock").clone()
}

fn choose_dir(id: u64, args: &[Value], shell: &ShellSlot) -> ServerFrame {
    let denied = value_result(id, json!({ "ok": false, "dir": null }));
    if !matches!(args.first().and_then(Value::as_str), Some("native") | Some("wsl")) {
        return denied;
    }
    let host = match shell_host(shell) {
        Some(host) => host,
        None => return denied,
    };
    match host.choose_directory() {
        Ok(Some(dir)) => value_result(id, json!({ "ok": true, "dir": dir })),
        Ok(None) | Err(_) => denied,
    }
}

fn sounds_choose(id: u64, shell: &ShellSlot) -> ServerFrame {
    let host = match shell_host(shell) {
        Some(host) => host,
        None => return value_result(id, json!({ "ok": false, "error": SHELL_UNAVAILABLE, "path": "" })),
    };
    match host.choose_open_file() {
        Ok(Some(path)) => value_result(id, json!({ "ok": true, "error": null, "path": path })),
        Ok(None) => value_result(id, json!({ "ok": false, "error": null, "path": "" })),
        Err(error) => value_result(id, json!({ "ok": false, "error": error, "path": "" })),
    }
}

fn open_external(id: u64, args: &[Value], shell: &ShellSlot) -> ServerFrame {
    let invalid = value_result(id, json!({ "ok": false, "error": INVALID_URL }));
    let url = match args.first().and_then(Value::as_str) {
        Some(url) => url.trim(),
        None => return invalid,
    };
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")) {
        return invalid;
    }
    let host = match shell_host(shell) {
        Some(host) => host,
        None => return value_result(id, json!({ "ok": false, "error": SHELL_UNAVAILABLE })),
    };
    match host.open_external(url) {
        Ok(()) => value_result(id, json!({ "ok": true, "error": null })),
        Err(error) => value_result(id, json!({ "ok": false, "error": error })),
    }
}

fn project_kind(args: &[Value]) -> Option<&str> {
    args.first()?.get("kind").and_then(Value::as_str)
}

fn project_dir(args: &[Value]) -> Option<&str> {
    args.first()?.get("dir").and_then(Value::as_str)
}

fn projects_reveal(id: u64, args: &[Value], shell: &ShellSlot) -> ServerFrame {
    if project_kind(args) == Some("ssh") {
        return value_result(id, json!({ "ok": false, "error": SSH_NO_LOCAL_DIR }));
    }
    let dir = match project_dir(args) {
        Some(dir) => dir,
        None => return value_result(id, json!({ "ok": false, "error": "missing dir" })),
    };
    let host = match shell_host(shell) {
        Some(host) => host,
        None => return value_result(id, json!({ "ok": false, "error": SHELL_UNAVAILABLE })),
    };
    match host.reveal(dir) {
        Ok(()) => value_result(id, json!({ "ok": true, "error": null })),
        Err(error) => value_result(id, json!({ "ok": false, "error": error })),
    }
}

fn files_reveal(id: u64, args: &[Value], shell: &ShellSlot) -> ServerFrame {
    if project_kind(args) == Some("ssh") {
        return value_result(id, json!({ "ok": false, "error": SSH_NO_LOCAL_DIR }));
    }
    let dir = match project_dir(args) {
        Some(dir) => dir,
        None => return value_result(id, json!({ "ok": false, "error": "missing dir" })),
    };
    let path = match args.get(1).and_then(Value::as_str) {
        Some(path) => path,
        None => return value_result(id, json!({ "ok": false, "error": "missing path" })),
    };
    let host = match shell_host(shell) {
        Some(host) => host,
        None => return value_result(id, json!({ "ok": false, "error": SHELL_UNAVAILABLE })),
    };
    match resolve_in_project(dir, path) {
        Ok(resolved) => match host.reveal(&resolved.to_string_lossy()) {
            Ok(()) => value_result(id, json!({ "ok": true, "error": null })),
            Err(error) => value_result(id, json!({ "ok": false, "error": error })),
        },
        Err(error) => value_result(id, json!({ "ok": false, "error": error })),
    }
}

fn resolve_in_project(dir: &str, path: &str) -> Result<std::path::PathBuf, String> {
    let base = std::fs::canonicalize(std::path::Path::new(dir)).map_err(|error| error.to_string())?;
    let candidate = std::path::Path::new(path);
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        base.join(candidate)
    };
    let resolved = std::fs::canonicalize(&joined).map_err(|error| error.to_string())?;
    if !resolved.starts_with(&base) {
        return Err("path is outside the project directory".to_string());
    }
    Ok(resolved)
}

fn settings_reveal(id: u64, shell: &ShellSlot) -> ServerFrame {
    let dir = user_data_dir();
    if let Err(error) = std::fs::create_dir_all(&dir) {
        return value_result(id, json!({ "ok": false, "error": error.to_string() }));
    }
    let host = match shell_host(shell) {
        Some(host) => host,
        None => return value_result(id, json!({ "ok": false, "error": SHELL_UNAVAILABLE })),
    };
    match host.reveal(&dir.to_string_lossy()) {
        Ok(()) => value_result(id, json!({ "ok": true, "error": null })),
        Err(error) => value_result(id, json!({ "ok": false, "error": error })),
    }
}

fn settings_set(id: u64, args: &[Value]) -> ServerFrame {
    match args.first() {
        Some(patch) => match settings::set(patch) {
            Ok(merged) => value_result(id, merged),
            Err(error) => ServerFrame::Result {
                id,
                ok: false,
                value: None,
                error: Some(error),
            },
        },
        None => ServerFrame::Result {
            id,
            ok: false,
            value: None,
            error: Some("Invalid patch".to_string()),
        },
    }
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

fn telegram_set_token(id: u64, args: &[Value]) -> ServerFrame {
    match args.first().and_then(Value::as_str) {
        Some(token) => match secrets::telegram_set_token(token) {
            Ok(()) => value_result(id, json!({ "ok": true, "error": null })),
            Err(error) => value_result(id, json!({ "ok": false, "error": error })),
        },
        None => value_result(id, json!({ "ok": false, "error": "Invalid token" })),
    }
}

fn telegram_token_status(id: u64) -> ServerFrame {
    value_result(id, json!({ "configured": secrets::telegram_token_status() }))
}

fn models_list(id: u64, args: &[Value]) -> ServerFrame {
    value_result(id, models::list(args.first().and_then(Value::as_str).unwrap_or("")))
}

fn models_save(id: u64, args: &[Value]) -> ServerFrame {
    value_result(id, models::save(args.first().and_then(Value::as_str).unwrap_or(""), args.get(1)))
}

fn models_reveal(id: u64, args: &[Value], shell: &ShellSlot) -> ServerFrame {
    value_result(id, models::reveal(args.first().and_then(Value::as_str).unwrap_or(""), shell_host(shell)))
}

async fn send_frame(
    socket: &mut WebSocketStream<TcpStream>,
    frame: &ServerFrame,
) -> Result<(), tokio_tungstenite::tungstenite::Error> {
    let text = serde_json::to_string(frame).expect("frame serializes");
    socket.send(Message::text(text)).await?;
    socket.flush().await
}

fn authenticated(req: &Request, secret: &str) -> bool {
    if req.uri().path() != "/rpc" {
        return false;
    }
    match req.uri().query() {
        Some(query) => query_secret(query).is_some_and(|candidate| secrets_equal(candidate, secret)),
        None => false,
    }
}

fn query_secret(query: &str) -> Option<&str> {
    for pair in query.split('&') {
        if let Some((key, value)) = pair.split_once('=') {
            if key == "s" {
                return Some(value);
            }
        }
    }
    None
}

fn secrets_equal(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}