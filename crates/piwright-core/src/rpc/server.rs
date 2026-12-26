use std::collections::HashSet;
use std::net::SocketAddr;
use std::sync::{Arc, OnceLock};

use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncRead, AsyncWrite};
use serde_json::{json, Value};
use tokio::net::TcpListener as TokioListener;
use tokio::runtime::Builder;
use tokio::sync::{broadcast, mpsc};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{accept_hdr_async_with_config, WebSocketStream};

use super::{frames::ClientFrame, frames::ServerFrame, platform, RPC_MAX_MESSAGE_BYTES};
use crate::files;
use crate::files::FileHub;
use crate::models;
use crate::notify;
use crate::remote::{self, RemoteHub};
use crate::secrets;
use crate::sessions::history;
use crate::sessions::transcript;
use crate::sessions::SessionHub;
use crate::settings;
use crate::shell::ShellHost;
use crate::terminal::TerminalHub;
use crate::window_state::user_data_dir;

const EVENT_BUFFER: usize = 256;
const REPLY_BUFFER: usize = 64;
const PING_CHANNEL: &str = "ping";
const NOT_PORTED: &str = "not_ported";
const MALFORMED: &str = "Malformed request";

type ShellSlot = std::sync::Arc<std::sync::RwLock<Option<std::sync::Arc<dyn ShellHost>>>>;

pub(crate) struct Conn {
    pub events: broadcast::Sender<ServerFrame>,
    pub hello: ServerFrame,
    pub shell: ShellSlot,
    pub hub: Arc<SessionHub>,
    pub files: Arc<FileHub>,
    pub terminal: Arc<TerminalHub>,
    pub remote: OnceLock<Arc<RemoteHub>>,
    pub updates: Arc<crate::updates::Updates>,
}

pub struct RpcServer {
    // Держит tokio-рантайм живым: без этого поля он уходит в drop в конце start(),
    // и accept_loop вместе с сессиями pi останавливается.
    #[allow(dead_code)]
    runtime: tokio::runtime::Runtime,
    local_addr: SocketAddr,
    secret: String,
    events: broadcast::Sender<ServerFrame>,
    shell: ShellSlot,
    files: Arc<FileHub>,
    remote: Arc<RemoteHub>,
    updates: Arc<crate::updates::Updates>,
}

fn update_check_from_env() -> bool {
    !cfg!(debug_assertions) || std::env::var("PIWRIGHT_UPDATE_CHECK").as_deref() == Ok("1")
}

impl RpcServer {
    pub fn start() -> Result<Self, std::io::Error> {
        Self::start_at(SocketAddr::from(([127, 0, 0, 1], 0)), false, update_check_from_env())
    }

    pub fn start_headless(host: std::net::IpAddr, port: u16) -> Result<Self, std::io::Error> {
        Self::start_at(SocketAddr::new(host, port), true, update_check_from_env())
    }

    pub fn start_with_update_check(check: bool) -> Result<Self, std::io::Error> {
        Self::start_at(SocketAddr::from(([127, 0, 0, 1], 0)), false, check)
    }

    fn start_at(addr: SocketAddr, headless: bool, update_check: bool) -> Result<Self, std::io::Error> {
        let std_listener = std::net::TcpListener::bind(addr)?;
        std_listener.set_nonblocking(true)?;
        let local_addr = std_listener.local_addr()?;
        let runtime = Builder::new_multi_thread().enable_all().build()?;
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
        let files = Arc::new(FileHub::new(events.clone()));
        let hub = Arc::new(SessionHub::new(events.clone(), files.clone()));
        let terminal = Arc::new(TerminalHub::new(events.clone()));
        let update_info = crate::updates::consume_update_info(&user_data_dir(), env!("CARGO_PKG_VERSION"));
        let updates = Arc::new(crate::updates::Updates::new(update_info, events.clone(), &runtime, update_check));
        let conn = Arc::new(Conn {
            events: events.clone(),
            hello,
            shell: shell.clone(),
            hub: hub.clone(),
            files: files.clone(),
            terminal,
            remote: OnceLock::new(),
            updates: updates.clone(),
        });
        let remote = {
            let _guard = runtime.enter();
            hub.bind();
            remote::spawn(conn.clone(), !headless)
        };
        if headless {
            let _guard = runtime.enter();
            remote::headless_accept(listener, conn.clone(), secret.clone());
        } else {
            runtime.spawn(accept_loop(listener, conn, secret.clone(), remote.clone()));
        }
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
            remote,
            updates,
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

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn secret(&self) -> &str {
        &self.secret
    }

    pub fn client_url(&self) -> String {
        format!("ws://127.0.0.1:{}/rpc?s={}", self.local_addr.port(), self.secret)
    }

    pub fn headless_url(&self) -> String {
        format!("http://{}/?s={}", self.local_addr, self.secret)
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
        self.updates.shutdown();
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
                    remote,
                    conn.updates.clone(),
                    false,
                )
                .await;
            }
        });
    }
}

pub(crate) fn adopt<S>(conn: Arc<Conn>, socket: WebSocketStream<S>, phone: bool)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let remote = conn.remote.get().expect("remote hub").clone();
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
            remote,
            conn.updates.clone(),
            phone,
        )
        .await;
        if phone {
            notify::phone_dec();
        }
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
    remote: Arc<RemoteHub>,
    updates: Arc<crate::updates::Updates>,
    phone: bool,
) where
    S: AsyncRead + AsyncWrite + Unpin,
{
    if send_frame(&mut socket, &hello).await.is_err() {
        return;
    }
    // term:* остаётся в цикле чтения: их обработчики синхронные, порядок клавиш сохраняется.
    // Остальные invoke уходят в задачу, ответ возвращается через канал: долгий handler
    // (git fetch, старт pi) не должен блокировать сокет — иначе события и другие запросы
    // встают в очередь за ним.
    let (replies_tx, mut replies_rx) = mpsc::channel::<ServerFrame>(REPLY_BUFFER);
    let (catchup_tx, mut catchup_rx) = mpsc::unbounded_channel();
    let mut phone_feed = phone.then(|| PhoneFeed {
        hold_all: true,
        pending: HashSet::new(),
        held: Vec::new(),
    });
    if phone {
        let hub = hub.clone();
        let catchup_tx = catchup_tx.clone();
        tokio::spawn(async move {
            let _ = catchup_tx.send(PhoneCatchup::All(hub.shared_replay_frames().await));
        });
    }
    loop {
        tokio::select! {
            incoming = socket.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        let frame = serde_json::from_str::<ClientFrame>(text.as_str());
                        match frame {
                            Ok(frame) if frame.channel.starts_with("term:") => {
                                let reply = crate::terminal::invoke(&frame, terminal.clone()).await;
                                if send_frame(&mut socket, &reply).await.is_err() {
                                    break;
                                }
                            }
                            Ok(frame) => {
                                let replies = replies_tx.clone();
                                let shell = shell.clone();
                                let hub = hub.clone();
                                let files = files.clone();
                                let remote = remote.clone();
                                let updates = updates.clone();
                                let events_tx = events_tx.clone();
                                tokio::spawn(async move {
                                    let reply = invoke_frame(frame, shell, hub, files, &events_tx, remote, updates, phone).await;
                                    let _ = replies.send(reply).await;
                                });
                            }
                            Err(_) => {
                                if send_frame(&mut socket, &ServerFrame::Error { error: MALFORMED.to_string() }).await.is_err() {
                                    break;
                                }
                            }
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
                        if !event_allowed(&frame, phone, &hub) {
                            continue;
                        }
                        if let Some(feed) = phone_feed.as_mut() {
                            if queue_phone_frame(&mut socket, frame, feed, &catchup_tx, &hub).await.is_err() {
                                break;
                            }
                            continue;
                        }
                        if send_frame(&mut socket, &frame).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            catchup = catchup_rx.recv() => {
                let (Some(msg), Some(feed)) = (catchup, phone_feed.as_mut()) else {
                    continue;
                };
                if apply_phone_catchup(&mut socket, msg, feed, &catchup_tx, &hub).await.is_err() {
                    break;
                }
            }
            reply = replies_rx.recv() => {
                match reply {
                    Some(frame) => {
                        if send_frame(&mut socket, &frame).await.is_err() {
                            break;
                        }
                    }
                    None => break,
                }
            }
        }
    }
}

async fn invoke_frame(
    frame: ClientFrame,
    shell: ShellSlot,
    hub: Arc<SessionHub>,
    files: Arc<FileHub>,
    events_tx: &broadcast::Sender<ServerFrame>,
    remote: Arc<RemoteHub>,
    updates: Arc<crate::updates::Updates>,
    phone: bool,
) -> ServerFrame {
    if is_session_channel(&frame.channel) {
        return local_session_frame(&frame, &hub, phone).await;
    }
    if frame.channel.starts_with("git:") || frame.channel.starts_with("worktree:") {
        return crate::git::invoke(&frame).await;
    }
    if frame.channel.starts_with("db:") {
        return crate::db::invoke(&frame).await;
    }
    if frame.channel.starts_with("http:") {
        return crate::http_client::invoke(&frame).await;
    }
    if frame.channel.starts_with("deploy:") {
        return crate::deploy::invoke(&frame, events_tx).await;
    }
    if frame.channel.starts_with("attachments:") {
        if frame.t != "invoke" {
            return ServerFrame::Error { error: MALFORMED.to_string() };
        }
        return match frame.channel.as_str() {
            "attachments:put" => crate::attachments::put(frame.id, &frame.args, &files).await,
            "attachments:choose" => {
                crate::attachments::choose(frame.id, &frame.args, shell_host(&shell), &files).await
            }
            _ => ServerFrame::Result {
                id: frame.id,
                ok: false,
                value: None,
                error: Some(NOT_PORTED.to_string()),
            },
        };
    }
    if frame.channel.starts_with("files:") {
        if let Some(response) = files::invoke_ssh(&frame.channel, frame.id, &frame.args, &files).await {
            return response;
        }
        if frame.channel == "files:list" {
            if frame.t != "invoke" {
                return ServerFrame::Error { error: MALFORMED.to_string() };
            }
            return files::list_async(frame.id, &frame.args).await;
        }
        if frame.channel == "files:write" || frame.channel == "files:delete" {
            let response = reply(&frame, &shell, &files, &remote);
            if files_change_ok(&response) {
                crate::deploy::after_files(&frame, events_tx).await;
            }
            return response;
        }
        return reply(&frame, &shell, &files, &remote);
    }
    if frame.channel.starts_with("gitlab:") {
        return crate::gitlab::invoke(&frame, shell.clone()).await;
    }
    if frame.channel.starts_with("kanban:") {
        return crate::kanban::invoke(&frame, shell.clone(), &files).await;
    }
    if frame.channel.starts_with("mcp:") || frame.channel.starts_with("skills:") {
        return crate::mcp::invoke(&frame, shell.clone(), &files).await;
    }
    if frame.channel == "models:refresh" {
        hub.refresh_catalogs().await;
        return ServerFrame::Result { id: frame.id, ok: true, value: None, error: None };
    }
    if frame.channel == "sessions:history" {
        let project = frame.args.first().cloned().unwrap_or(Value::Null);
        let limit = history::parse_limit(frame.args.get(1));
        let entries = if project.get("kind").and_then(Value::as_str) == Some("ssh") {
            history::list_project_history_ssh(&project, limit, &files).await
        } else {
            history::list_project_history(&project, limit).await
        };
        if !phone {
            return value_result(frame.id, Value::Array(entries));
        }
        let mut shared = Vec::new();
        for entry in entries {
            let path = entry.get("path").and_then(Value::as_str).unwrap_or("");
            if hub.session_file_shared(path).await {
                shared.push(entry);
            }
        }
        return value_result(frame.id, Value::Array(shared));
    }
    if frame.channel == "sessions:transcript" {
        // Офлайн-реплей закрытой сессии: валидация пути + чтение .jsonl; ssh читает через SFTP.
        let invalid = value_result(frame.id, json!({ "ok": false, "error": "Invalid request", "events": [] }));
        let project = frame.args.first().cloned().unwrap_or(Value::Null);
        if !history::is_project_entry(&project) {
            return invalid;
        }
        let Some(session_path) = frame.args.get(1).and_then(Value::as_str).filter(|path| !path.is_empty()) else {
            return invalid;
        };
        if phone && !hub.session_file_shared(session_path).await {
            return value_result(frame.id, json!({ "ok": false, "error": "session is no longer shared", "events": [] }));
        }
        match project.get("kind").and_then(Value::as_str) {
            Some("ssh") => return value_result(frame.id, transcript::ssh_transcript(&project, session_path, &files).await),
            Some("native") | Some("wsl") => {}
            _ => return invalid,
        }
        let Some((root, cwd)) = history::sessions_target(&project).await else {
            return value_result(frame.id, json!({ "ok": false, "error": "Sessions directory not found", "events": [] }));
        };
        if !root.is_dir() {
            return value_result(frame.id, json!({ "ok": false, "error": "Sessions directory not found", "events": [] }));
        }
        return match transcript::check_session_path(&root, &cwd, session_path) {
            Err(error) => value_result(frame.id, json!({ "ok": false, "error": error, "events": [] })),
            Ok(path) => value_result(frame.id, json!({ "ok": true, "error": null, "events": transcript::read_session_transcript(&path) })),
        };
    }
    if frame.channel == "sessions:delete-history" {
        let invalid = value_result(frame.id, json!({ "ok": false, "error": "Invalid request" }));
        let project = frame.args.first().cloned().unwrap_or(Value::Null);
        if !history::is_project_entry(&project) {
            return invalid;
        }
        let Some(session_path) = frame.args.get(1).and_then(Value::as_str).filter(|path| !path.is_empty()) else {
            return invalid;
        };
        if phone && !hub.session_file_shared(session_path).await {
            return value_result(frame.id, json!({ "ok": false, "error": "session is no longer shared" }));
        }
        match project.get("kind").and_then(Value::as_str) {
            Some("ssh") => {
                if hub.is_session_file_active(session_path) {
                    return value_result(frame.id, json!({ "ok": false, "error": "Session is active — close it first" }));
                }
                return value_result(frame.id, transcript::ssh_delete_session(&project, session_path, &files).await);
            }
            Some("native") | Some("wsl") => {}
            _ => return invalid,
        }
        let Some((root, cwd)) = history::sessions_target(&project).await else {
            return value_result(frame.id, json!({ "ok": false, "error": "Sessions directory not found" }));
        };
        if !root.is_dir() {
            return value_result(frame.id, json!({ "ok": false, "error": "Sessions directory not found" }));
        }
        if hub.is_session_file_active(session_path) {
            return value_result(frame.id, json!({ "ok": false, "error": "Session is active — close it first" }));
        }
        return match transcript::check_session_path(&root, &cwd, session_path) {
            Err(error) => value_result(frame.id, json!({ "ok": false, "error": error })),
            Ok(path) => match std::fs::remove_file(&path) {
                Ok(()) => value_result(frame.id, json!({ "ok": true, "error": null })),
                Err(error) => value_result(frame.id, json!({ "ok": false, "error": error.to_string() })),
            },
        };
    }
    if frame.channel == "sessions:activate-project" {
        if let Some(key) = frame.args.first().and_then(Value::as_str) {
            let session_files = hub.activate_project(key).await;
            return value_result(frame.id, json!({ "sessionFiles": session_files }));
        }
        return ServerFrame::Result { id: frame.id, ok: true, value: None, error: None };
    }
    if frame.channel == "telegram:test" {
        let chat_id = frame.args.first().and_then(Value::as_str).unwrap_or("");
        let token = frame.args.get(1).and_then(Value::as_str).unwrap_or("");
        return value_result(frame.id, notify::test_message(chat_id, token).await);
    }
    if frame.channel == "app:version" {
        return value_result(frame.id, json!(env!("CARGO_PKG_VERSION")));
    }
    if frame.channel == "app:update-info" {
        return value_result(frame.id, updates.update_info_value());
    }
    if frame.channel == "app:update-status" {
        return value_result(frame.id, updates.status_value());
    }
    if frame.channel == "app:changelog" {
        let update_url = crate::settings::get()
            .get("updateUrl")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        return value_result(frame.id, crate::changelog::fetch_changelog(&update_url, &crate::window_state::user_data_dir()).await);
    }
    reply(&frame, &shell, &files, &remote)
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
            | "session:commands"
            | "session:context-breakdown"
            | "loop:start"
            | "loop:stop"
            | "loop:resume"
            | "loop:set-remaining"
            | "loop:get"
            | "loops:snapshot"
            | "stats:query"
            | "session:abort"
            | "session:abort-retry"
            | "session:queue-clear"
            | "session:queue-remove"
            | "session:queue-take"
            | "session:queue-convert"
            | "session:rewind"
            | "session:edit-prompt"
            | "session:fork"
            | "session:set-model"
            | "session:set-thinking"
            | "session:respond-dialog"
            | "session:pending-dialogs"
            | "telegram:toggle-session"
            | "remote:share-session"
    )
}

enum PhoneCatchup {
    All(Vec<ServerFrame>),
    Host { host_id: String, frame: Option<ServerFrame> },
}

struct PhoneFeed {
    hold_all: bool,
    pending: HashSet<String>,
    held: Vec<ServerFrame>,
}

async fn queue_phone_frame<S>(
    socket: &mut WebSocketStream<S>,
    frame: ServerFrame,
    feed: &mut PhoneFeed,
    catchup_tx: &mpsc::UnboundedSender<PhoneCatchup>,
    hub: &Arc<SessionHub>,
) -> Result<(), ()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    if feed.hold_all || phone_hold_host(&frame, feed) {
        feed.held.push(frame);
        return Ok(());
    }
    if let Some(host) = phone_catchup_host(&frame) {
        arm_phone_replay(feed, host, catchup_tx, hub);
        return Ok(());
    }
    send_frame(socket, &frame).await.map_err(|_| ())
}

async fn apply_phone_catchup<S>(
    socket: &mut WebSocketStream<S>,
    msg: PhoneCatchup,
    feed: &mut PhoneFeed,
    catchup_tx: &mpsc::UnboundedSender<PhoneCatchup>,
    hub: &Arc<SessionHub>,
) -> Result<(), ()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    match msg {
        PhoneCatchup::All(frames) => {
            feed.hold_all = false;
            let skip: HashSet<String> = frames.iter().filter_map(frame_host).map(str::to_string).collect();
            for frame in &frames {
                send_frame(socket, frame).await.map_err(|_| ())?;
            }
            flush_phone_held(socket, feed, &skip, catchup_tx, hub).await
        }
        PhoneCatchup::Host { host_id, frame } => {
            feed.pending.remove(&host_id);
            if let Some(frame) = frame.as_ref() {
                send_frame(socket, frame).await.map_err(|_| ())?;
            }
            flush_phone_held(socket, feed, &HashSet::new(), catchup_tx, hub).await
        }
    }
}

async fn flush_phone_held<S>(
    socket: &mut WebSocketStream<S>,
    feed: &mut PhoneFeed,
    skip: &HashSet<String>,
    catchup_tx: &mpsc::UnboundedSender<PhoneCatchup>,
    hub: &Arc<SessionHub>,
) -> Result<(), ()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let batch = std::mem::take(&mut feed.held);
    for frame in &batch {
        if let Some(host) = phone_catchup_host(frame) {
            if !skip.contains(host) {
                arm_phone_replay(feed, host, catchup_tx, hub);
            }
        }
    }
    let mut keep = Vec::new();
    for frame in batch {
        if phone_catchup_host(&frame).is_some() {
            continue;
        }
        if feed.hold_all || phone_hold_host(&frame, feed) {
            keep.push(frame);
            continue;
        }
        send_frame(socket, &frame).await.map_err(|_| ())?;
    }
    feed.held = keep;
    Ok(())
}

fn arm_phone_replay(
    feed: &mut PhoneFeed,
    host_id: &str,
    catchup_tx: &mpsc::UnboundedSender<PhoneCatchup>,
    hub: &Arc<SessionHub>,
) {
    if !feed.pending.insert(host_id.to_string()) {
        return;
    }
    let hub = Arc::clone(hub);
    let catchup_tx = catchup_tx.clone();
    let host_id = host_id.to_string();
    tokio::spawn(async move {
        let frame = hub.replay_frame_for(&host_id).await;
        let _ = catchup_tx.send(PhoneCatchup::Host { host_id, frame });
    });
}

fn phone_hold_host(frame: &ServerFrame, feed: &PhoneFeed) -> bool {
    let ServerFrame::Event { channel, value } = frame else {
        return false;
    };
    if channel != "pi:event" && channel != "pi:status" {
        return false;
    }
    value
        .get("hostId")
        .and_then(Value::as_str)
        .is_some_and(|host| feed.pending.contains(host))
}

fn phone_catchup_host(frame: &ServerFrame) -> Option<&str> {
    let ServerFrame::Event { channel, value } = frame else {
        return None;
    };
    if channel != "phone:catchup" {
        return None;
    }
    value.get("hostId").and_then(Value::as_str)
}

fn frame_host(frame: &ServerFrame) -> Option<&str> {
    let ServerFrame::Event { value, .. } = frame else {
        return None;
    };
    value.get("hostId").and_then(Value::as_str)
}

fn event_allowed(frame: &ServerFrame, phone: bool, hub: &SessionHub) -> bool {
    let ServerFrame::Event { channel, value } = frame else {
        return true;
    };
    if channel == "phone:catchup" {
        return phone;
    }
    if channel == "pi:event"
        && value
            .get("event")
            .and_then(|event| event.get("type"))
            .and_then(Value::as_str)
            == Some("session_unshared")
    {
        return phone;
    }
    if channel == "pi:event" || channel == "pi:status" {
        if !phone {
            return true;
        }
        let host_id = value.get("hostId").and_then(Value::as_str);
        return host_id.is_some_and(|id| hub.is_shared(id));
    }
    true
}

fn host_scoped_channel(channel: &str) -> bool {
    matches!(
        channel,
        "sessions:close"
            | "sessions:rename"
            | "session:prompt"
            | "session:commands"
            | "session:context-breakdown"
            | "loop:start"
            | "loop:stop"
            | "loop:resume"
            | "loop:set-remaining"
            | "loop:get"
            | "session:abort"
            | "session:abort-retry"
            | "session:queue-clear"
            | "session:queue-remove"
            | "session:queue-take"
            | "session:queue-convert"
            | "session:rewind"
            | "session:edit-prompt"
            | "session:fork"
            | "session:set-model"
            | "session:set-thinking"
            | "session:respond-dialog"
            | "telegram:toggle-session"
            | "remote:share-session"
    )
}

async fn local_session_frame(frame: &ClientFrame, hub: &Arc<SessionHub>, phone: bool) -> ServerFrame {
    if phone && host_scoped_channel(&frame.channel) {
        let host_id = frame.args.first().and_then(Value::as_str).unwrap_or("");
        if !hub.is_shared(host_id) {
            return value_result(frame.id, json!({ "ok": false, "error": "session is no longer shared" }));
        }
    }
    match frame.channel.as_str() {
        "sessions:new" => {
            let project = frame.args.first().cloned().unwrap_or(Value::Null);
            match hub.new_session(project).await {
                Ok(host_id) => {
                    if phone {
                        let _ = hub.set_shared(&host_id, true).await;
                    }
                    value_result(frame.id, json!({ "hostId": host_id }))
                }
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
                Some(session_file) => {
                    if phone && !hub.session_file_shared(session_file).await {
                        return value_result(
                            frame.id,
                            json!({ "ok": false, "error": "session is no longer shared", "hostId": null }),
                        );
                    }
                    match hub.open_session(project, session_file, title).await {
                        Ok(host_id) => {
                            value_result(frame.id, json!({ "ok": true, "error": null, "hostId": host_id }))
                        }
                        Err(error) => {
                            value_result(frame.id, json!({ "ok": false, "error": error, "hostId": null }))
                        }
                    }
                }
                None => {
                    value_result(frame.id, json!({ "ok": false, "error": "Invalid request", "hostId": null }))
                }
            }
        }
        "sessions:list" => value_result(frame.id, hub.list_sessions(phone).await),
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
            hub.await_ready(host_id).await;
            match hub.rename(host_id, name).await {
                Ok(value) => value_result(frame.id, value),
                Err(error) => value_result(frame.id, json!({ "ok": false, "error": error })),
            }
        }
        "stats:query" => value_result(frame.id, crate::stats::query(&frame.args).await),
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
        "session:abort-retry" => {
            let host_id = frame.args.first().and_then(Value::as_str);
            match host_id {
                Some(host_id) => match hub.abort_retry(host_id).await {
                    Ok(_) => value_result(frame.id, json!({ "ok": true, "error": null })),
                    Err(error) => value_result(frame.id, json!({ "ok": false, "error": error })),
                },
                None => value_result(frame.id, json!({ "ok": false, "error": "Invalid request" })),
            }
        }
        "session:queue-clear" => {
            let host_id = frame.args.first().and_then(Value::as_str);
            match host_id {
                Some(host_id) => match hub.queue_clear(host_id).await {
                    Ok(value) => value_result(frame.id, value),
                    Err(error) => value_result(frame.id, json!({ "ok": false, "error": error })),
                },
                None => value_result(frame.id, json!({ "ok": false, "error": "Session not found" })),
            }
        }
        "session:queue-remove" | "session:queue-take" => {
            let host_id = frame.args.first().and_then(Value::as_str);
            let kind = queue_kind(frame.args.get(1));
            let index = queue_index(frame.args.get(2));
            let Some(host_id) = host_id else {
                return value_result(frame.id, json!({ "ok": false, "error": "Session not found" }));
            };
            let Some(kind) = kind else {
                return value_result(frame.id, json!({ "ok": false, "error": "Unknown queue kind" }));
            };
            let Some(index) = index else {
                return value_result(frame.id, json!({ "ok": false, "error": "Invalid queue index" }));
            };
            let result = if frame.channel == "session:queue-take" {
                hub.queue_take(host_id, kind, index).await
            } else {
                hub.queue_remove(host_id, kind, index).await
            };
            match result {
                Ok(value) => value_result(frame.id, value),
                Err(error) => value_result(frame.id, json!({ "ok": false, "error": error })),
            }
        }
        "session:queue-convert" => {
            let host_id = frame.args.first().and_then(Value::as_str);
            let kind = queue_kind(frame.args.get(1));
            let index = queue_index(frame.args.get(2));
            let to_kind = queue_kind(frame.args.get(3));
            let Some(host_id) = host_id else {
                return value_result(frame.id, json!({ "ok": false, "error": "Session not found" }));
            };
            let (Some(kind), Some(to_kind)) = (kind, to_kind) else {
                return value_result(frame.id, json!({ "ok": false, "error": "Unknown queue kind" }));
            };
            let Some(index) = index else {
                return value_result(frame.id, json!({ "ok": false, "error": "Invalid queue index" }));
            };
            match hub.queue_convert(host_id, kind, index, to_kind).await {
                Ok(value) => value_result(frame.id, value),
                Err(error) => value_result(frame.id, json!({ "ok": false, "error": error })),
            }
        }
        "session:rewind" => {
            let host_id = frame.args.first().and_then(Value::as_str).unwrap_or("");
            let text = frame.args.get(1).and_then(Value::as_str).unwrap_or("");
            let occurrence = frame.args.get(2).and_then(Value::as_u64).unwrap_or(0);
            hub.await_ready(host_id).await;
            match hub.rewind(host_id, text, occurrence).await {
                Ok(value) => value_result(frame.id, value),
                Err(error) => {
                    value_result(frame.id, json!({ "ok": false, "error": error, "codeRestored": Value::Null }))
                }
            }
        }
        "session:edit-prompt" => {
            let host_id = frame.args.first().and_then(Value::as_str).unwrap_or("");
            let text = frame.args.get(1).and_then(Value::as_str).unwrap_or("");
            let new_text = frame.args.get(3).and_then(Value::as_str).unwrap_or("");
            if text.trim().is_empty() || new_text.trim().is_empty() {
                return value_result(frame.id, json!({ "ok": false, "error": "Message is empty" }));
            }
            let Some(occurrence) = frame.args.get(2).and_then(Value::as_u64) else {
                return value_result(frame.id, json!({ "ok": false, "error": "Invalid prompt occurrence" }));
            };
            hub.await_ready(host_id).await;
            match hub.edit_prompt(host_id, text, occurrence, new_text).await {
                Ok(value) => value_result(frame.id, value),
                Err(error) => value_result(frame.id, json!({ "ok": false, "error": error })),
            }
        }
        "session:fork" => {
            let host_id = frame.args.first().and_then(Value::as_str).unwrap_or("");
            let user_text = match frame.args.get(1) {
                None | Some(Value::Null) => None,
                Some(Value::String(text)) if !text.trim().is_empty() => Some(text.as_str()),
                _ => return value_result(frame.id, json!({ "ok": false, "error": "Invalid fork point" })),
            };
            let Some(occurrence) = frame.args.get(2).and_then(Value::as_u64) else {
                return value_result(frame.id, json!({ "ok": false, "error": "Invalid prompt occurrence" }));
            };
            match hub.fork_session(host_id, user_text, occurrence).await {
                Ok(value) => value_result(frame.id, value),
                Err(error) => value_result(frame.id, json!({ "ok": false, "error": error })),
            }
        }
        "session:set-model" => {
            let host_id = frame.args.first().and_then(Value::as_str).unwrap_or("");
            let key = frame.args.get(1).and_then(Value::as_str).unwrap_or("");
            hub.await_ready(host_id).await;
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
        "session:set-thinking" => {
            let host_id = frame.args.first().and_then(Value::as_str).unwrap_or("");
            let level = frame.args.get(1).and_then(Value::as_str).unwrap_or("");
            if level.trim().is_empty() {
                return value_result(frame.id, json!({ "ok": false, "error": "Thinking level is empty" }));
            }
            hub.await_ready(host_id).await;
            match hub.set_thinking(host_id, level).await {
                Ok(()) => {
                    let _ = settings::set(&json!({ "lastThinkingLevel": level }));
                    value_result(frame.id, json!({ "ok": true, "error": null }))
                }
                Err(error) => value_result(frame.id, json!({ "ok": false, "error": error })),
            }
        }
        "session:respond-dialog" => {
            let host_id = frame.args.first().and_then(Value::as_str);
            let id = frame.args.get(1).and_then(Value::as_str);
            let answer = frame.args.get(2);
            match (host_id, id, answer) {
                (Some(host_id), Some(id), Some(answer)) => match hub.respond_dialog(host_id, id, answer).await {
                    Ok(value) => value_result(frame.id, value),
                    Err(error) => value_result(frame.id, json!({ "ok": false, "error": error })),
                },
                _ => value_result(frame.id, json!({ "ok": false, "error": "Invalid request" })),
            }
        }
        "session:pending-dialogs" => value_result(frame.id, hub.pending_dialogs().await),
        "session:commands" => {
            let host_id = frame.args.first().and_then(Value::as_str).unwrap_or("");
            value_result(frame.id, hub.commands(host_id).await)
        }
        "session:context-breakdown" => {
            let host_id = frame.args.first().and_then(Value::as_str).unwrap_or("");
            value_result(frame.id, hub.context_breakdown(host_id).await)
        }
        "telegram:toggle-session" => toggle_session_frame(frame, hub, true).await,
        "remote:share-session" => toggle_session_frame(frame, hub, false).await,
        _ => ServerFrame::Result {
            id: frame.id,
            ok: false,
            value: None,
            error: Some(NOT_PORTED.to_string()),
        },
    }
}

async fn toggle_session_frame(frame: &ClientFrame, hub: &Arc<SessionHub>, telegram: bool) -> ServerFrame {
    let (Some(host_id), Some(enabled)) = (
        frame.args.first().and_then(Value::as_str),
        frame.args.get(1).and_then(Value::as_bool),
    ) else {
        return value_result(frame.id, json!({ "ok": false, "error": "Invalid arguments" }));
    };
    let result = if telegram {
        hub.set_telegram(host_id, enabled).await
    } else {
        hub.set_shared(host_id, enabled).await
    };
    match result {
        Ok(()) => {
            if let Some(session_file) = hub.session_file_of(host_id) {
                let current = settings::get()
                    .get("sessionToggles")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                let (toggle_telegram, toggle_shared) = if telegram {
                    (Some(enabled), None)
                } else {
                    (None, Some(enabled))
                };
                let _ = settings::set(&json!({
                    "sessionToggles": settings::patch_session_toggles(
                        &current,
                        &session_file,
                        toggle_telegram,
                        toggle_shared,
                    )
                }));
            }
            value_result(frame.id, json!({ "ok": true, "error": null }))
        }
        Err(_) => value_result(frame.id, json!({ "ok": false, "error": "Session not found" })),
    }
}

const CHOOSE_DIR_CHANNEL: &str = "sessions:choose-dir";
const SOUNDS_CHOOSE_CHANNEL: &str = "sounds:choose";
const SOUNDS_READ_CHANNEL: &str = "sounds:read";
const SOUNDS_UPLOAD_CHANNEL: &str = "sounds:upload";
const MAX_SOUND_BYTES: usize = 2 * 1024 * 1024;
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
const SSH_FORGET_HOST_KEY_CHANNEL: &str = "ssh:forget-host-key";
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

fn reply(frame: &ClientFrame, shell: &ShellSlot, files: &FileHub, remote: &RemoteHub) -> ServerFrame {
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
        SOUNDS_UPLOAD_CHANNEL => sounds_upload(frame.id, &frame.args),
        "remote:status" => value_result(frame.id, remote.status_value()),
        "remote:check-port" => value_result(
            frame.id,
            json!({ "busy": remote.port_busy(frame.args.first().and_then(Value::as_u64).unwrap_or(0)) }),
        ),
        "remote:retry" => {
            remote.retry();
            value_result(frame.id, json!({ "ok": true }))
        }
        "fs:list-dir" => crate::host_dirs::list_dir(frame.id, &frame.args),
        SSH_SET_SECRET_CHANNEL => ssh_set_secret(frame.id, &frame.args),
        SSH_SECRET_STATUS_CHANNEL => ssh_secret_status(frame.id, &frame.args),
        SSH_FORGET_HOST_KEY_CHANNEL => ssh_forget_host_key(frame.id, &frame.args),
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

fn queue_kind(value: Option<&Value>) -> Option<&str> {
    match value.and_then(Value::as_str) {
        Some("steering") => Some("steering"),
        Some("followUp") => Some("followUp"),
        _ => None,
    }
}

fn queue_index(value: Option<&Value>) -> Option<usize> {
    let number = value?.as_f64()?;
    if number.is_finite() && number >= 0.0 && number.fract() == 0.0 {
        Some(number as usize)
    } else {
        None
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

fn sound_mime(path: &std::path::Path) -> Option<&'static str> {
    match path.extension().and_then(|ext| ext.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("wav") => Some("audio/wav"),
        Some("aif") | Some("aiff") => Some("audio/aiff"),
        Some("au") => Some("audio/basic"),
        _ => None,
    }
}

fn sounds_read(id: u64, args: &[Value]) -> ServerFrame {
    let empty = json!({ "ok": false, "error": "unsupported sound", "mime": "", "base64": "" });
    let Some(path) = args.first().and_then(Value::as_str) else {
        return value_result(id, empty);
    };
    let path = std::path::Path::new(path);
    let Some(mime) = sound_mime(path) else {
        return value_result(id, empty);
    };
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) => {
            return value_result(id, json!({ "ok": false, "error": error.to_string(), "mime": "", "base64": "" }));
        }
    };
    if bytes.len() > MAX_SOUND_BYTES {
        return value_result(id, json!({ "ok": false, "error": "sound file is too large", "mime": "", "base64": "" }));
    }
    let base64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes);
    value_result(id, json!({ "ok": true, "error": null, "mime": mime, "base64": base64 }))
}

fn sounds_upload(id: u64, args: &[Value]) -> ServerFrame {
    let failed = |error: &str| json!({ "ok": false, "error": error, "path": "" });
    let (Some(name), Some(base64)) = (
        args.first().and_then(Value::as_str),
        args.get(1).and_then(Value::as_str),
    ) else {
        return value_result(id, failed("Invalid request"));
    };
    let base_name = name.rsplit(['/', '\\']).next().unwrap_or("");
    let safe_name: String = base_name
        .chars()
        .map(|c| if c.is_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '_' })
        .collect();
    if safe_name.is_empty() || safe_name == "." || safe_name == ".." {
        return value_result(id, failed("Invalid file name"));
    }
    if sound_mime(std::path::Path::new(&safe_name)).is_none() {
        return value_result(id, failed("Only wav / aif / aiff / au are supported"));
    }
    let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, base64).unwrap_or_default();
    if bytes.is_empty() {
        return value_result(id, failed("Empty file"));
    }
    if bytes.len() > MAX_SOUND_BYTES {
        return value_result(id, failed("Sound file is too large"));
    }
    let dir = user_data_dir().join("sounds");
    if let Err(error) = std::fs::create_dir_all(&dir) {
        return value_result(id, json!({ "ok": false, "error": error.to_string(), "path": "" }));
    }
    let target = dir.join(&safe_name);
    match std::fs::write(&target, bytes) {
        Ok(()) => value_result(id, json!({ "ok": true, "error": null, "path": target.to_string_lossy() })),
        Err(error) => value_result(id, json!({ "ok": false, "error": error.to_string(), "path": "" })),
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
    let path = crate::window_state::user_data_dir().join("ssh-known-hosts.json");
    match crate::pi::ssh::KnownHosts::new(path).forget(host, port) {
        Ok(()) => value_result(id, json!({ "ok": true, "error": null })),
        Err(error) => value_result(id, json!({ "ok": false, "error": error })),
    }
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