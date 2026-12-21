use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};

use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncRead, AsyncWrite};
use serde_json::{json, Value};
use tokio::net::TcpListener as TokioListener;
use tokio::runtime::Builder;
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{accept_hdr_async_with_config, connect_async, WebSocketStream};

use super::{frames::ClientFrame, frames::ServerFrame, platform, RPC_MAX_MESSAGE_BYTES};
use crate::files;
use crate::files::FileHub;
use crate::models;
use crate::notify;
use crate::remote::{self, RemoteHub};
use crate::secrets;
use crate::sessions::SessionHub;
use crate::settings;
use crate::shell::ShellHost;
use crate::terminal::TerminalHub;
use crate::window_state::user_data_dir;

const EVENT_BUFFER: usize = 256;
const PING_CHANNEL: &str = "ping";
const NOT_PORTED: &str = "not_ported";
const MALFORMED: &str = "Malformed request";

type ShellSlot = std::sync::Arc<std::sync::RwLock<Option<std::sync::Arc<dyn ShellHost>>>>;
type Waiters = Arc<std::sync::Mutex<HashMap<u64, oneshot::Sender<ServerFrame>>>>;
type UpstreamSlot = Arc<std::sync::Mutex<Option<Arc<UpstreamHandle>>>>;

pub(crate) struct UpstreamHandle {
    tx: mpsc::Sender<Value>,
    waiters: Waiters,
}

pub(crate) struct Conn {
    pub events: broadcast::Sender<ServerFrame>,
    pub hello: ServerFrame,
    pub shell: ShellSlot,
    pub hub: Arc<SessionHub>,
    pub files: Arc<FileHub>,
    pub terminal: Arc<TerminalHub>,
    pub clients: Arc<AtomicU64>,
    pub upstream: UpstreamSlot,
    pub next_upstream_id: Arc<AtomicU64>,
    pub remote: OnceLock<Arc<RemoteHub>>,
}

pub struct RpcServer {
    runtime: tokio::runtime::Runtime,
    local_addr: SocketAddr,
    secret: String,
    events: broadcast::Sender<ServerFrame>,
    shell: ShellSlot,
    files: Arc<FileHub>,
    upstream: UpstreamSlot,
    remote: Arc<RemoteHub>,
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
        let clients = Arc::new(AtomicU64::new(0));
        let hub = Arc::new(SessionHub::new(events.clone(), clients.clone()));
        let files = Arc::new(FileHub::new(events.clone()));
        let terminal = Arc::new(TerminalHub::new(events.clone()));
        let upstream = Arc::new(std::sync::Mutex::new(None));
        let next_upstream_id = Arc::new(AtomicU64::new(0));
        let conn = Arc::new(Conn {
            events: events.clone(),
            hello,
            shell: shell.clone(),
            hub: hub.clone(),
            files: files.clone(),
            terminal,
            clients,
            upstream: upstream.clone(),
            next_upstream_id,
            remote: OnceLock::new(),
        });
        let remote = {
            let _guard = runtime.enter();
            hub.bind();
            remote::spawn(conn.clone())
        };
        runtime.spawn(accept_loop(listener, conn, secret.clone(), remote.clone()));
        {
            let _guard = runtime.enter();
            crate::deploy::watch::init(events.clone());
            crate::deploy::watch::reconcile();
        }
        Ok(Self {
            runtime,
            local_addr,
            secret,
            events,
            shell,
            files,
            upstream,
            remote,
        })
    }

    pub fn set_static_root(&self, path: std::path::PathBuf) {
        self.remote.set_static_root(path);
    }

    pub fn set_shell(&self, shell: std::sync::Arc<dyn ShellHost>) {
        *self.shell.write().expect("shell lock") = Some(shell);
    }

    pub fn set_files_remote_opener(&self, opener: files::RemoteFactory) {
        self.files.set_remote_opener(opener);
    }

    pub fn set_daemon_upstream(&self, url: Option<String>) {
        match url {
            Some(url) => {
                let (tx, rx) = mpsc::channel(EVENT_BUFFER);
                let waiters: Waiters = Arc::new(std::sync::Mutex::new(HashMap::new()));
                self.runtime.spawn(upstream_task(
                    url,
                    rx,
                    waiters.clone(),
                    self.events.clone(),
                    self.upstream.clone(),
                ));
                *self.upstream.lock().expect("upstream slot") =
                    Some(Arc::new(UpstreamHandle { tx, waiters }));
            }
            None => *self.upstream.lock().expect("upstream slot") = None,
        }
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

impl Drop for RpcServer {
    fn drop(&mut self) {
        crate::deploy::watch::shutdown();
    }
}

async fn accept_loop(listener: TokioListener, conn: Arc<Conn>, secret: String, remote: Arc<RemoteHub>) {
    let config = WebSocketConfig::default()
        .max_message_size(Some(RPC_MAX_MESSAGE_BYTES))
        .max_frame_size(Some(RPC_MAX_MESSAGE_BYTES));
    loop {
        let (stream, _) = match listener.accept().await {
            Ok(pair) => pair,
            Err(_) => return,
        };
        let secret = secret.clone();
        let conn = conn.clone();
        let remote = remote.clone();
        conn.clients.fetch_add(1, Ordering::SeqCst);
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
                handle_socket(
                    socket,
                    conn.events.subscribe(),
                    conn.events.clone(),
                    conn.hello.clone(),
                    conn.shell.clone(),
                    conn.hub.clone(),
                    conn.files.clone(),
                    conn.terminal.clone(),
                    conn.upstream.clone(),
                    conn.next_upstream_id.clone(),
                    remote,
                )
                .await;
            }
            conn.clients.fetch_sub(1, Ordering::SeqCst);
        });
    }
}

pub(crate) fn adopt<S>(conn: Arc<Conn>, socket: WebSocketStream<S>, phone: bool)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let remote = conn.remote.get().expect("remote hub").clone();
    conn.clients.fetch_add(1, Ordering::SeqCst);
    if phone {
        notify::phone_inc();
    }
    tokio::spawn(async move {
        handle_socket(
            socket,
            conn.events.subscribe(),
            conn.events.clone(),
            conn.hello.clone(),
            conn.shell.clone(),
            conn.hub.clone(),
            conn.files.clone(),
            conn.terminal.clone(),
            conn.upstream.clone(),
            conn.next_upstream_id.clone(),
            remote,
        )
        .await;
        if phone {
            notify::phone_dec();
        }
        conn.clients.fetch_sub(1, Ordering::SeqCst);
    });
}

async fn handle_socket<S>(
    mut socket: WebSocketStream<S>,
    mut events: broadcast::Receiver<ServerFrame>,
    events_tx: broadcast::Sender<ServerFrame>,
    hello: ServerFrame,
    shell: ShellSlot,
    hub: Arc<SessionHub>,
    files: Arc<FileHub>,
    terminal: Arc<TerminalHub>,
    upstream: UpstreamSlot,
    next_upstream_id: Arc<AtomicU64>,
    remote: Arc<RemoteHub>,
) where
    S: AsyncRead + AsyncWrite + Unpin,
{
    if send_frame(&mut socket, &hello).await.is_err() {
        return;
    }
    loop {
        tokio::select! {
            incoming = socket.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        let frame = serde_json::from_str::<ClientFrame>(text.as_str());
                        let reply = match frame {
                            Ok(frame) if is_session_channel(&frame.channel) => {
                                session_frame(&frame, &hub, &upstream, &next_upstream_id).await
                            }
                            Ok(frame) if frame.channel.starts_with("term:") => {
                                crate::terminal::invoke(&frame, terminal.clone()).await
                            }
                            Ok(frame) if frame.channel.starts_with("git:") || frame.channel.starts_with("worktree:") => {
                                crate::git::invoke(&frame).await
                            }
                            Ok(frame) if frame.channel.starts_with("db:") => crate::db::invoke(&frame).await,
                            Ok(frame) if frame.channel.starts_with("http:") => crate::http_client::invoke(&frame).await,
                            Ok(frame) if frame.channel.starts_with("deploy:") => {
                                crate::deploy::invoke(&frame, &events_tx).await
                            }
                            Ok(frame) if frame.channel.starts_with("files:") => {
                                if let Some(response) = files::invoke_ssh(&frame.channel, frame.id, &frame.args, &files).await {
                                    response
                                } else if frame.channel == "files:write" || frame.channel == "files:delete" {
                                    let response = reply(text.as_str(), &shell, &files, &remote);
                                    if files_change_ok(&response) {
                                        crate::deploy::after_files(&frame, &events_tx).await;
                                    }
                                    response
                                } else {
                                    reply(text.as_str(), &shell, &files, &remote)
                                }
                            }
                            Ok(frame) if frame.channel.starts_with("gitlab:") => {
                                crate::gitlab::invoke(&frame, shell.clone()).await
                            }
                            Ok(frame) if frame.channel.starts_with("kanban:") => {
                                crate::kanban::invoke(&frame, shell.clone()).await
                            }
                            Ok(frame) if frame.channel.starts_with("mcp:") || frame.channel.starts_with("skills:") => {
                                crate::mcp::invoke(&frame, shell.clone(), &files).await
                            }
                            Ok(frame) if frame.channel == "telegram:test" => {
                                let chat_id = frame.args.first().and_then(Value::as_str).unwrap_or("");
                                let token = frame.args.get(1).and_then(Value::as_str).unwrap_or("");
                                value_result(frame.id, notify::test_message(chat_id, token).await)
                            }
                            Ok(_) => reply(text.as_str(), &shell, &files, &remote),
                            Err(_) => ServerFrame::Error { error: MALFORMED.to_string() },
                        };
                        if send_frame(&mut socket, &reply).await.is_err() {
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

fn is_session_channel(channel: &str) -> bool {
    matches!(
        channel,
        "sessions:new"
            | "sessions:open"
            | "sessions:list"
            | "sessions:close"
            | "sessions:rename"
            | "session:prompt"
            | "session:schedule"
            | "session:scheduled-list"
            | "session:scheduled-cancel"
            | "loop:start"
            | "loop:stop"
            | "loop:resume"
            | "loop:set-remaining"
            | "loop:get"
            | "loops:snapshot"
            | "stats:query"
            | "session:abort"
            | "session:set-model"
            | "telegram:toggle-session"
            | "daemon:status"
            | "daemon:stop-background"
    )
}

async fn session_frame(
    frame: &ClientFrame,
    hub: &SessionHub,
    upstream: &UpstreamSlot,
    next_id: &AtomicU64,
) -> ServerFrame {
    let handle = upstream.lock().expect("upstream slot").clone();
    if let Some(handle) = handle {
        let id = next_id.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = oneshot::channel();
        handle.waiters.lock().expect("waiters").insert(id, tx);
        let outbound =
            json!({ "t": "invoke", "id": id, "channel": frame.channel, "args": frame.args });
        if handle.tx.send(outbound).await.is_err() {
            handle.waiters.lock().expect("waiters").remove(&id);
            return ServerFrame::Result {
                id: frame.id,
                ok: false,
                value: None,
                error: Some("daemon unavailable".to_string()),
            };
        }
        return match rx.await {
            Ok(mut result) => {
                if let ServerFrame::Result { id, .. } = &mut result {
                    *id = frame.id;
                }
                result
            }
            Err(_) => ServerFrame::Result {
                id: frame.id,
                ok: false,
                value: None,
                error: Some("daemon unavailable".to_string()),
            },
        };
    }
    local_session_frame(frame, hub).await
}

async fn local_session_frame(frame: &ClientFrame, hub: &SessionHub) -> ServerFrame {
    match frame.channel.as_str() {
        "sessions:new" => {
            let project = frame.args.first().cloned().unwrap_or(Value::Null);
            match hub.new_session(project).await {
                Ok(host_id) => value_result(frame.id, json!({ "hostId": host_id })),
                Err(error) => ServerFrame::Result {
                    id: frame.id,
                    ok: false,
                    value: None,
                    error: Some(error),
                },
            }
        }
        "sessions:open" => {
            let project = frame.args.first().cloned().unwrap_or(Value::Null);
            let session_file = frame.args.get(1).and_then(Value::as_str);
            let title = frame.args.get(2).and_then(Value::as_str);
            match session_file {
                Some(session_file) => match hub.open_session(project, session_file, title).await {
                    Ok(host_id) => {
                        value_result(frame.id, json!({ "ok": true, "error": null, "hostId": host_id }))
                    }
                    Err(error) => {
                        value_result(frame.id, json!({ "ok": false, "error": error, "hostId": null }))
                    }
                },
                None => {
                    value_result(frame.id, json!({ "ok": false, "error": "Invalid request", "hostId": null }))
                }
            }
        }
        "sessions:list" => value_result(frame.id, hub.list_sessions().await),
        "sessions:close" => {
            let host_id = frame.args.first().and_then(Value::as_str).unwrap_or("");
            match hub.close(host_id).await {
                Ok(value) => value_result(frame.id, value),
                Err(error) => value_result(frame.id, json!({ "ok": false, "error": error })),
            }
        }
        "sessions:rename" => {
            let host_id = frame.args.first().and_then(Value::as_str).unwrap_or("");
            let name = frame.args.get(1).and_then(Value::as_str).unwrap_or("");
            match hub.rename(host_id, name).await {
                Ok(value) => value_result(frame.id, value),
                Err(error) => value_result(frame.id, json!({ "ok": false, "error": error })),
            }
        }
        "stats:query" => value_result(frame.id, crate::stats::query(&frame.args)),
        "session:schedule" => value_result(frame.id, hub.schedule_prompt(frame.args.first().unwrap_or(&Value::Null))),
        "session:scheduled-list" => value_result(frame.id, hub.scheduled_list()),
        "session:scheduled-cancel" => {
            let id = frame.args.first().and_then(Value::as_str).unwrap_or("");
            value_result(frame.id, hub.cancel_scheduled(id))
        }
        "loop:start" => {
            let host_id = frame.args.first().and_then(Value::as_str).unwrap_or("");
            let prompt = frame.args.get(1).and_then(Value::as_str).unwrap_or("");
            let max = frame.args.get(2).and_then(Value::as_i64).or_else(|| frame.args.get(2).and_then(Value::as_f64).map(|n| n as i64)).unwrap_or(1);
            let exit = frame.args.get(3).and_then(Value::as_str).unwrap_or("");
            value_result(frame.id, hub.start_loop(host_id, prompt, max, exit))
        }
        "loop:stop" => value_result(frame.id, hub.stop_loop(frame.args.first().and_then(Value::as_str).unwrap_or(""))),
        "loop:resume" => value_result(frame.id, hub.resume_loop(frame.args.first().and_then(Value::as_str).unwrap_or(""))),
        "loop:set-remaining" => {
            let host_id = frame.args.first().and_then(Value::as_str).unwrap_or("");
            let remaining = frame.args.get(1).and_then(Value::as_i64).or_else(|| frame.args.get(1).and_then(Value::as_f64).map(|n| n as i64)).unwrap_or(1);
            value_result(frame.id, hub.set_loop_remaining(host_id, remaining))
        }
        "loop:get" => value_result(frame.id, hub.get_loop(frame.args.first().and_then(Value::as_str).unwrap_or(""))),
        "loops:snapshot" => value_result(frame.id, hub.loops_snapshot()),
        "session:prompt" => {
            let host_id = frame.args.first().and_then(Value::as_str);
            let text = frame.args.get(1).and_then(Value::as_str);
            let images = string_args(frame.args.get(2));
            let behavior = frame.args.get(3).and_then(Value::as_str);
            match (host_id, text) {
                (Some(host_id), Some(text)) => match hub.prompt(host_id, text, &images, behavior).await {
                    Ok(_) => value_result(frame.id, json!({ "ok": true, "error": null })),
                    Err(error) => value_result(frame.id, json!({ "ok": false, "error": error })),
                },
                _ => value_result(frame.id, json!({ "ok": false, "error": "Invalid request" })),
            }
        }
        "session:abort" => {
            let host_id = frame.args.first().and_then(Value::as_str);
            match host_id {
                Some(host_id) => match hub.abort(host_id).await {
                    Ok(_) => value_result(frame.id, json!({ "ok": true, "error": null })),
                    Err(error) => value_result(frame.id, json!({ "ok": false, "error": error })),
                },
                None => value_result(frame.id, json!({ "ok": false, "error": "Invalid request" })),
            }
        }
        "session:set-model" => {
            let host_id = frame.args.first().and_then(Value::as_str).unwrap_or("");
            let key = frame.args.get(1).and_then(Value::as_str).unwrap_or("");
            match hub.set_model(host_id, key).await {
                Ok(value) => {
                    // Как в Electron: удачная смена модели пишет settings.lastModel.
                    if value.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                        let _ = settings::set(&json!({ "lastModel": key.trim() }));
                    }
                    value_result(frame.id, value)
                }
                Err(error) => value_result(frame.id, json!({ "ok": false, "error": error })),
            }
        }
        "telegram:toggle-session" => {
            let host_id = frame.args.first().and_then(Value::as_str);
            let enabled = frame.args.get(1).and_then(Value::as_bool).unwrap_or(false);
            match host_id {
                Some(host_id) => match hub.set_telegram(host_id, enabled).await {
                    Ok(()) => value_result(frame.id, json!({ "ok": true, "error": null })),
                    Err(error) => value_result(frame.id, json!({ "ok": false, "error": error })),
                },
                None => value_result(frame.id, json!({ "ok": false, "error": "Invalid request" })),
            }
        }
        "daemon:status" => value_result(frame.id, hub.daemon_status().await),
        "daemon:stop-background" => value_result(
            frame.id,
            json!({ "ok": true, "stopped": hub.stop_background().await, "error": null }),
        ),
        _ => ServerFrame::Result {
            id: frame.id,
            ok: false,
            value: None,
            error: Some(NOT_PORTED.to_string()),
        },
    }
}

async fn upstream_task(
    url: String,
    mut rx: mpsc::Receiver<Value>,
    waiters: Waiters,
    events: broadcast::Sender<ServerFrame>,
    slot: UpstreamSlot,
) {
    let connected = connect_async(&url).await;
    let Ok((mut socket, _)) = connected else {
        *slot.lock().expect("upstream slot") = None;
        return;
    };
    loop {
        tokio::select! {
            incoming = socket.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        let parsed: Result<Value, serde_json::Error> =
                            serde_json::from_str(text.as_str());
                        if let Ok(value) = parsed {
                            match value.get("t").and_then(Value::as_str) {
                                Some("result") => {
                                    let id = value.get("id").and_then(Value::as_u64).unwrap_or(0);
                                    if let Some(tx) = waiters.lock().expect("waiters").remove(&id) {
                                        let _ = tx.send(ServerFrame::Result {
                                            id,
                                            ok: value.get("ok").and_then(Value::as_bool).unwrap_or(false),
                                            value: value.get("value").cloned(),
                                            error: value.get("error").and_then(Value::as_str).map(str::to_string),
                                        });
                                    }
                                }
                                Some("event") => {
                                    if let (Some(channel), Some(event)) = (
                                        value.get("channel").and_then(Value::as_str),
                                        value.get("value"),
                                    ) {
                                        if channel == "pi:status" {
                                            notify::note_status(event);
                                        }
                                        if channel == "pi:event" {
                                            notify::from_proxy(event);
                                        }
                                        let _ = events.send(ServerFrame::Event {
                                            channel: channel.to_string(),
                                            value: event.clone(),
                                        });
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
            outbound = rx.recv() => {
                match outbound {
                    Some(value) => {
                        let text = serde_json::to_string(&value).expect("frame serializes");
                        if socket.send(Message::text(text)).await.is_err() {
                            break;
                        }
                        if socket.flush().await.is_err() {
                            break;
                        }
                    }
                    None => break,
                }
            }
        }
    }
    *slot.lock().expect("upstream slot") = None;
}

const CHOOSE_DIR_CHANNEL: &str = "sessions:choose-dir";
const SOUNDS_CHOOSE_CHANNEL: &str = "sounds:choose";
const SOUNDS_READ_CHANNEL: &str = "sounds:read";
const OPEN_EXTERNAL_CHANNEL: &str = "shell:open-external";
const PROJECTS_REVEAL_CHANNEL: &str = "projects:reveal";
const PROJECTS_TRUST_STATUS_CHANNEL: &str = "projects:trust-status";
const PROJECTS_TRUST_GRANT_CHANNEL: &str = "projects:trust-grant";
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

fn files_change_ok(frame: &ServerFrame) -> bool {
    match frame {
        ServerFrame::Result { ok: true, value: Some(value), .. } => value.get("ok").and_then(Value::as_bool) != Some(false),
        _ => false,
    }
}

fn reply(text: &str, shell: &ShellSlot, files: &FileHub, remote: &RemoteHub) -> ServerFrame {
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
        PROJECTS_TRUST_STATUS_CHANNEL => project_trust_status(frame.id, &frame.args),
        PROJECTS_TRUST_GRANT_CHANNEL => project_trust_grant(frame.id, &frame.args),
        FILES_REVEAL_CHANNEL => files_reveal(frame.id, &frame.args, shell),
        SETTINGS_REVEAL_CHANNEL => settings_reveal(frame.id, shell),
        SETTINGS_GET_CHANNEL => value_result(frame.id, settings::get()),
        SETTINGS_SET_CHANNEL => settings_set(frame.id, &frame.args, remote),
        SOUNDS_READ_CHANNEL => sounds_read(frame.id, &frame.args),
        "remote:status" => value_result(frame.id, remote.status_value()),
        "remote:check-port" => value_result(
            frame.id,
            json!({ "busy": remote::port_busy(frame.args.first().and_then(Value::as_u64).unwrap_or(0)) }),
        ),
        "remote:retry" => {
            remote.retry();
            value_result(frame.id, json!({ "ok": true }))
        }
        "remote:share-session" => value_result(frame.id, json!({ "ok": true })),
        SSH_SET_SECRET_CHANNEL => ssh_set_secret(frame.id, &frame.args),
        SSH_SECRET_STATUS_CHANNEL => ssh_secret_status(frame.id, &frame.args),
        TELEGRAM_SET_TOKEN_CHANNEL => telegram_set_token(frame.id, &frame.args),
        TELEGRAM_TOKEN_STATUS_CHANNEL => telegram_token_status(frame.id),
        MODELS_LIST_CHANNEL => models_list(frame.id, &frame.args),
        MODELS_SAVE_CHANNEL => models_save(frame.id, &frame.args),
        MODELS_REVEAL_CHANNEL => models_reveal(frame.id, &frame.args, shell),
        _ => match files::invoke(&frame.channel, frame.id, &frame.args, files) {
            Some(frame) => frame,
            None => ServerFrame::Result {
                id: frame.id,
                ok: false,
                value: None,
                error: Some(NOT_PORTED.to_string()),
            },
        },
    }
}

fn string_args(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default()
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

fn trust_args(args: &[Value]) -> (&str, &str) {
    (
        args.first().and_then(Value::as_str).unwrap_or(""),
        args.get(1).and_then(Value::as_str).unwrap_or(""),
    )
}

fn project_trust_status(id: u64, args: &[Value]) -> ServerFrame {
    let (kind, dir) = trust_args(args);
    match crate::trust::status(kind, dir) {
        Ok(trusted) => value_result(id, json!({ "ok": true, "trusted": trusted, "error": null })),
        Err(error) => value_result(id, json!({ "ok": false, "trusted": false, "error": error })),
    }
}

fn project_trust_grant(id: u64, args: &[Value]) -> ServerFrame {
    let (kind, dir) = trust_args(args);
    match crate::trust::grant(kind, dir) {
        Ok(()) => value_result(id, json!({ "ok": true, "error": null })),
        Err(error) => value_result(id, json!({ "ok": false, "error": error })),
    }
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

fn sounds_read(id: u64, args: &[Value]) -> ServerFrame {
    let empty = json!({ "ok": false, "error": "unsupported sound", "mime": "", "base64": "" });
    let Some(path) = args.first().and_then(Value::as_str) else {
        return value_result(id, empty);
    };
    let path = std::path::Path::new(path);
    let mime = match path.extension().and_then(|ext| ext.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("wav") => "audio/wav",
        Some("aif") | Some("aiff") => "audio/aiff",
        Some("au") => "audio/basic",
        _ => return value_result(id, empty),
    };
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) => {
            return value_result(id, json!({ "ok": false, "error": error.to_string(), "mime": "", "base64": "" }));
        }
    };
    if bytes.len() > 2 * 1024 * 1024 {
        return value_result(id, json!({ "ok": false, "error": "sound file is too large", "mime": "", "base64": "" }));
    }
    let base64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes);
    value_result(id, json!({ "ok": true, "error": null, "mime": mime, "base64": base64 }))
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

fn settings_set(id: u64, args: &[Value], remote: &RemoteHub) -> ServerFrame {
    match args.first() {
        Some(patch) => match settings::set(patch) {
            Ok(merged) => {
                remote.sync();
                crate::deploy::watch::reconcile();
                value_result(id, merged)
            }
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

async fn send_frame<S>(
    socket: &mut WebSocketStream<S>,
    frame: &ServerFrame,
) -> Result<(), tokio_tungstenite::tungstenite::Error>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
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