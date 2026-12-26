use std::collections::{HashMap, HashSet};
use std::io::Cursor;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use base64::Engine;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::protocol::{Role, WebSocketConfig};
use tokio_tungstenite::WebSocketStream;

use crate::rpc::server::{adopt, Conn};
use crate::rpc::RPC_MAX_MESSAGE_BYTES;

const COOKIE: &str = "pi_remote";
const LOCKOUT_FAILS: u32 = 5;
const LOCKOUT: Duration = Duration::from_secs(30);
const MAX_HEADER: usize = 16 * 1024;
const MAX_BODY: usize = 64 * 1024;
const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

enum Cmd {
    Sync,
    Retry,
}

struct Snap {
    running: bool,
    port: u16,
    pin: String,
    lan: Vec<String>,
    error: Option<String>,
}

struct Auth {
    pin: Mutex<String>,
    cookies: Mutex<HashSet<String>>,
    fails: Mutex<HashMap<String, (u32, Instant)>>,
    static_root: Arc<Mutex<Option<PathBuf>>>,
    headless: Option<String>,
}

pub struct RemoteHub {
    tx: mpsc::UnboundedSender<Cmd>,
    snap: Arc<Mutex<Snap>>,
    root: Arc<Mutex<Option<PathBuf>>>,
    allow_bind: bool,
}

pub(crate) fn spawn(conn: Arc<Conn>, allow_bind: bool) -> Arc<RemoteHub> {
    let (tx, rx) = mpsc::unbounded_channel();
    let snap = Arc::new(Mutex::new(Snap {
        running: false,
        port: 0,
        pin: String::new(),
        lan: Vec::new(),
        error: None,
    }));
    let root = Arc::new(Mutex::new(discover_root()));
    let auth = Arc::new(Auth {
        pin: Mutex::new(String::new()),
        cookies: Mutex::new(HashSet::new()),
        fails: Mutex::new(HashMap::new()),
        static_root: root.clone(),
        headless: None,
    });
    let hub = Arc::new(RemoteHub {
        tx,
        snap: snap.clone(),
        root,
        allow_bind,
    });
    let task_auth = auth.clone();
    if conn.remote.set(hub.clone()).is_err() {
        panic!("remote hub once");
    }
    tokio::spawn(async move {
        run(rx, conn, task_auth, snap).await;
    });
    hub.sync();
    hub
}

impl RemoteHub {
    pub fn sync(&self) {
        if !self.allow_bind {
            return;
        }
        let _ = self.tx.send(Cmd::Sync);
    }

    pub fn retry(&self) {
        if !self.allow_bind {
            return;
        }
        let _ = self.tx.send(Cmd::Retry);
    }

    pub fn set_static_root(&self, path: PathBuf) {
        let root = if path.join("index.html").is_file() {
            Some(path)
        } else {
            None
        };
        *self.root.lock().expect("static root") = root;
    }

    pub fn port_busy(&self, port: u64) -> bool {
        let ours = {
            let snap = self.snap.lock().expect("remote snap");
            snap.running && u64::from(snap.port) == port
        };
        if ours {
            return false;
        }
        port_busy(port)
    }

    pub fn status_value(&self) -> Value {
        let snap = self.snap.lock().expect("remote snap");
        let error = match &snap.error {
            Some(error) => Value::String(error.clone()),
            None => Value::Null,
        };
        json!({
            "running": snap.running,
            "port": snap.port,
            "pin": snap.pin,
            "lanAddresses": snap.lan,
            "error": error
        })
    }
}

pub fn port_busy(port: u64) -> bool {
    let Ok(port) = u16::try_from(port) else {
        return true;
    };
    if port == 0 {
        return true;
    }
    std::net::TcpListener::bind(("0.0.0.0", port)).is_err()
}

async fn run(
    mut rx: mpsc::UnboundedReceiver<Cmd>,
    conn: Arc<Conn>,
    auth: Arc<Auth>,
    snap: Arc<Mutex<Snap>>,
) {
    let mut listener: Option<TcpListener> = None;
    let mut backoff = Duration::from_secs(1);
    let mut retry = false;
    loop {
        tokio::select! {
            cmd = rx.recv() => {
                match cmd {
                    None => return,
                    Some(Cmd::Sync | Cmd::Retry) => {
                        listener = apply(&auth, &snap, listener).await;
                        let failed = listener.is_none() && snap.lock().expect("remote snap").error.is_some();
                        let enabled = remote_prefs().0;
                        retry = failed && enabled;
                        backoff = Duration::from_secs(1);
                    }
                }
            }
            accepted = accept_next(&mut listener) => {
                if let Ok((stream, peer)) = accepted {
                    let auth = auth.clone();
                    let conn = conn.clone();
                    tokio::spawn(async move {
                        let _ = handle_conn(stream, peer, auth, conn, true).await;
                    });
                }
            }
            _ = wait_retry(retry, backoff) => {
                listener = apply(&auth, &snap, listener).await;
                if listener.is_some() {
                    retry = false;
                    backoff = Duration::from_secs(1);
                } else if snap.lock().expect("remote snap").error.is_some() && remote_prefs().0 {
                    retry = true;
                    backoff = next_backoff(backoff);
                } else {
                    retry = false;
                }
            }
        }
    }
}

async fn accept_next(listener: &mut Option<TcpListener>) -> std::io::Result<(TcpStream, SocketAddr)> {
    match listener.as_mut() {
        Some(listener) => listener.accept().await,
        None => std::future::pending().await,
    }
}

fn next_backoff(prev: Duration) -> Duration {
    (prev * 2).min(Duration::from_secs(30))
}

async fn wait_retry(retry: bool, backoff: Duration) {
    if retry {
        tokio::time::sleep(backoff).await;
    } else {
        std::future::pending::<()>().await;
    }
}

async fn apply(auth: &Auth, snap: &Mutex<Snap>, listener: Option<TcpListener>) -> Option<TcpListener> {
    let (enabled, port, static_pin) = remote_prefs();
    if !enabled {
        auth.cookies.lock().expect("cookies").clear();
        let mut snap = snap.lock().expect("remote snap");
        snap.running = false;
        snap.port = port;
        snap.lan.clear();
        snap.error = None;
        return None;
    }
    let pin = resolve_pin(auth, &static_pin);
    if let Some(existing) = listener {
        if existing.local_addr().map(|addr| addr.port()).ok() == Some(port) {
            let mut snap = snap.lock().expect("remote snap");
            snap.running = true;
            snap.port = port;
            snap.pin = pin;
            snap.lan = lan_addresses();
            snap.error = None;
            return Some(existing);
        }
    }
    match TcpListener::bind(("0.0.0.0", port)).await {
        Ok(listener) => {
            let bound = listener.local_addr().map(|addr| addr.port()).unwrap_or(port);
            let mut snap = snap.lock().expect("remote snap");
            snap.running = true;
            snap.port = bound;
            snap.pin = pin;
            snap.lan = lan_addresses();
            snap.error = None;
            Some(listener)
        }
        Err(error) => {
            let mut snap = snap.lock().expect("remote snap");
            snap.running = false;
            snap.port = port;
            snap.pin = pin;
            snap.lan.clear();
            snap.error = Some(bind_error(&error));
            None
        }
    }
}

fn resolve_pin(auth: &Auth, static_pin: &str) -> String {
    let mut pin = auth.pin.lock().expect("pin");
    let next = if is_static_pin(static_pin) {
        static_pin.to_string()
    } else if static_pin.is_empty() {
        if pin.is_empty() {
            random_pin()
        } else if is_static_pin(&pin) {
            random_pin()
        } else {
            pin.clone()
        }
    } else if pin.is_empty() {
        random_pin()
    } else {
        pin.clone()
    };
    if *pin != next {
        auth.cookies.lock().expect("cookies").clear();
        *pin = next;
    }
    pin.clone()
}

fn remote_prefs() -> (bool, u16, String) {
    let settings = crate::settings::get();
    let remote = settings.get("notifications").and_then(|value| value.get("remote"));
    let enabled = remote
        .and_then(|value| value.get("enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let port = remote
        .and_then(|value| value.get("port"))
        .and_then(Value::as_u64)
        .unwrap_or(7690);
    let port = u16::try_from(port).unwrap_or(7690);
    let pin = remote
        .and_then(|value| value.get("staticPin"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    (enabled, port, pin)
}

fn is_static_pin(pin: &str) -> bool {
    pin.len() == 6 && pin.bytes().all(|byte| byte.is_ascii_digit())
}

fn random_pin() -> String {
    let mut bytes = [0u8; 4];
    getrandom::fill(&mut bytes).expect("system RNG unavailable");
    format!("{:06}", u32::from_le_bytes(bytes) % 1_000_000)
}

fn random_token() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("system RNG unavailable");
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(crate) fn headless_accept(listener: TcpListener, conn: Arc<Conn>, secret: String) {
    let auth = Arc::new(Auth {
        pin: Mutex::new(String::new()),
        cookies: Mutex::new(HashSet::new()),
        fails: Mutex::new(HashMap::new()),
        static_root: conn.remote.get().expect("remote hub").root.clone(),
        headless: Some(secret),
    });
    tokio::spawn(async move {
        loop {
            let Ok((stream, peer)) = listener.accept().await else {
                return;
            };
            let auth = auth.clone();
            let conn = conn.clone();
            tokio::spawn(async move {
                let _ = handle_conn(stream, peer, auth, conn, false).await;
            });
        }
    });
}

fn bind_error(error: &std::io::Error) -> String {
    match error.kind() {
        std::io::ErrorKind::AddrInUse => "EADDRINUSE".to_string(),
        std::io::ErrorKind::PermissionDenied => "EACCES".to_string(),
        _ => "bind failed".to_string(),
    }
}

fn is_virtual_adapter_name(name: &str) -> bool {
    let lower = name.to_lowercase();
    [
        "vethernet",
        "wsl",
        "hyper-v",
        "vmware",
        "virtualbox",
        "vbox",
        "docker",
        "veth",
        "br-",
        "tap",
        "tun",
        "utun",
        "bridge",
        "awdl",
        "llw",
        "anpi",
        "tailscale",
        "zerotier",
        "bluetooth",
        "loopback",
        "npcap",
        "virtual",
    ]
    .iter()
    .any(|token| lower.contains(token))
}

fn address_rank(address: &str) -> u8 {
    if address.starts_with("192.168.") {
        0
    } else if address.starts_with("10.") {
        1
    } else if address.starts_with("172.") {
        2
    } else {
        3
    }
}

fn pick_lan_address(candidates: &[(String, String)]) -> Option<String> {
    let real: Vec<&(String, String)> = candidates
        .iter()
        .filter(|(name, _)| !is_virtual_adapter_name(name))
        .collect();
    let pool = if real.is_empty() {
        candidates.iter().collect()
    } else {
        real
    };
    pool.into_iter()
        .min_by_key(|(_, address)| address_rank(address))
        .map(|(_, address)| address.clone())
}

fn order_lan_addresses(candidates: &[(String, String)]) -> Vec<String> {
    let all: Vec<String> = candidates
        .iter()
        .map(|(_, address)| address.clone())
        .collect();
    match pick_lan_address(candidates) {
        Some(best) => {
            let mut ordered = vec![best.clone()];
            ordered.extend(all.into_iter().filter(|address| *address != best));
            ordered
        }
        None => all,
    }
}

#[cfg(unix)]
fn lan_candidates() -> Vec<(String, String)> {
    let mut result = Vec::new();
    let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut head) } != 0 {
        return result;
    }
    let mut entry = head;
    while !entry.is_null() {
        let ifa = unsafe { &*entry };
        if !ifa.ifa_addr.is_null()
            && unsafe { (*ifa.ifa_addr).sa_family } as i32 == libc::AF_INET
        {
            let sin = ifa.ifa_addr as *const libc::sockaddr_in;
            let ip = Ipv4Addr::from(unsafe { (*sin).sin_addr.s_addr }.to_ne_bytes());
            if !ip.is_loopback() {
                let name = unsafe { std::ffi::CStr::from_ptr(ifa.ifa_name) }
                    .to_string_lossy()
                    .into_owned();
                result.push((name, ip.to_string()));
            }
        }
        entry = ifa.ifa_next;
    }
    unsafe { libc::freeifaddrs(head) };
    result
}

#[cfg(windows)]
fn wide_to_string(value: *const u16) -> String {
    if value.is_null() {
        return String::new();
    }
    let mut len = 0;
    while unsafe { *value.add(len) } != 0 {
        len += 1;
    }
    String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(value, len) })
}

#[cfg(windows)]
fn lan_candidates() -> Vec<(String, String)> {
    use windows_sys::Win32::Foundation::ERROR_BUFFER_OVERFLOW;
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetAdaptersAddresses, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_MULTICAST,
        IP_ADAPTER_ADDRESSES_LH,
    };
    use windows_sys::Win32::Networking::WinSock::{SOCKADDR_IN, AF_INET};

    let mut result = Vec::new();
    let mut size: u32 = 16 * 1024;
    let mut buffer: Vec<u64> = Vec::new();
    let mut attempts = 0;
    loop {
        buffer.clear();
        buffer.resize(size as usize / 8 + 1, 0);
        let status = unsafe {
            GetAdaptersAddresses(
                AF_INET as u32,
                GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER,
                std::ptr::null(),
                buffer.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH,
                &mut size,
            )
        };
        if status == 0 {
            break;
        }
        attempts += 1;
        if status != ERROR_BUFFER_OVERFLOW || attempts >= 3 {
            return result;
        }
    }
    let mut adapter = buffer.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
    while !adapter.is_null() {
        let entry = unsafe { &*adapter };
        let name = wide_to_string(entry.FriendlyName);
        let mut unicast = entry.FirstUnicastAddress;
        while !unicast.is_null() {
            let address = unsafe { &*unicast };
            let sockaddr = address.Address.lpSockaddr;
            if !sockaddr.is_null() && unsafe { (*sockaddr).sa_family } == AF_INET {
                let sin = sockaddr as *const SOCKADDR_IN;
                let ip = Ipv4Addr::from(unsafe { (*sin).sin_addr.S_un.S_addr }.to_ne_bytes());
                if !ip.is_loopback() {
                    result.push((name.clone(), ip.to_string()));
                }
            }
            unicast = unsafe { (*unicast).Next };
        }
        adapter = unsafe { (*adapter).Next };
    }
    result
}

fn lan_addresses() -> Vec<String> {
    order_lan_addresses(&lan_candidates())
}

async fn handle_conn(
    mut stream: TcpStream,
    peer: SocketAddr,
    auth: Arc<Auth>,
    conn: Arc<Conn>,
    phone: bool,
) -> std::io::Result<()> {
    let (head, extra) = read_head(&mut stream).await?;
    let request = match parse_request(&head) {
        Some(request) => request,
        None => {
            write_text(&mut stream, 400, "Bad Request", &[], "bad request").await?;
            return Ok(());
        }
    };
    let body = if request.content_length > extra.len() {
        let mut body = extra;
        let need = request.content_length - body.len();
        if need > MAX_BODY {
            write_text(&mut stream, 413, "Payload Too Large", &[], "too large").await?;
            return Ok(());
        }
        body.resize(request.content_length, 0);
        stream.read_exact(&mut body[request.content_length - need..]).await?;
        body
    } else {
        extra
    };
    if request.upgrade {
        if request.path != "/rpc" || !same_origin(&request) || !cookie_ok(&auth, &request) {
            write_text(&mut stream, 401, "Unauthorized", &[], "unauthorized").await?;
            return Ok(());
        }
        let leftover = if body.len() > request.content_length {
            body[request.content_length..].to_vec()
        } else {
            Vec::new()
        };
        upgrade(&mut stream, &request).await?;
        let wrapped = Prefixed {
            prefix: Cursor::new(leftover),
            inner: stream,
        };
        let config = WebSocketConfig::default()
            .max_message_size(Some(RPC_MAX_MESSAGE_BYTES))
            .max_frame_size(Some(RPC_MAX_MESSAGE_BYTES));
        let socket = WebSocketStream::from_raw_socket(wrapped, Role::Server, Some(config)).await;
        adopt(conn, socket, phone);
        return Ok(());
    }
    if !same_origin(&request) && request.method == "POST" {
        write_text(&mut stream, 403, "Forbidden", &[], "forbidden").await?;
        return Ok(());
    }
    route(&mut stream, &request, &body[..request.content_length.min(body.len())], peer, &auth).await?;
    Ok(())
}

struct Request {
    method: String,
    path: String,
    query: String,
    headers: Vec<(String, String)>,
    content_length: usize,
    upgrade: bool,
}

fn parse_request(head: &str) -> Option<Request> {
    let mut lines = head.split("\r\n");
    let request = lines.next()?;
    let mut parts = request.split(' ');
    let method = parts.next()?.to_string();
    let target = parts.next()?;
    let (path, query) = match target.split_once('?') {
        Some((path, query)) => (path.to_string(), query.to_string()),
        None => (target.to_string(), String::new()),
    };
    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if let Some((name, value)) = line.split_once(':') {
            headers.push((name.trim().to_ascii_lowercase(), value.trim().to_string()));
        }
    }
    let content_length = header(&headers, "content-length")
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    let upgrade = header(&headers, "upgrade").is_some_and(|value| value.eq_ignore_ascii_case("websocket"));
    Some(Request {
        method,
        path,
        query,
        headers,
        content_length,
        upgrade,
    })
}

fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.as_str())
}

fn same_origin(request: &Request) -> bool {
    let Some(host) = header(&request.headers, "host") else {
        return false;
    };
    let Some(origin) = header(&request.headers, "origin") else {
        return false;
    };
    let Some((_, rest)) = origin.split_once("://") else {
        return false;
    };
    let origin_host = rest.split(['/', '?', '#']).next().unwrap_or("");
    host.eq_ignore_ascii_case(origin_host)
}

fn cookie_ok(auth: &Auth, request: &Request) -> bool {
    let Some(cookie) = header(&request.headers, "cookie") else {
        return false;
    };
    let Some(token) = cookie_value(cookie, COOKIE) else {
        return false;
    };
    if let Some(secret) = auth.headless.as_deref() {
        return ct_eq(secret, token);
    }
    auth.cookies.lock().expect("cookies").iter().any(|stored| ct_eq(stored, token))
}

fn query_value(query: &str, name: &str) -> Option<String> {
    for part in query.split('&') {
        if let Some((key, value)) = part.split_once('=') {
            if key == name {
                return Some(value.to_string());
            }
        }
    }
    None
}

fn cookie_value<'a>(cookie: &'a str, name: &str) -> Option<&'a str> {
    for part in cookie.split(';') {
        let part = part.trim();
        if let Some((key, value)) = part.split_once('=') {
            if key.trim() == name {
                return Some(value.trim());
            }
        }
    }
    None
}

fn ct_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (left, right) in a.iter().zip(b.iter()) {
        diff |= left ^ right;
    }
    diff == 0
}

async fn route(
    stream: &mut TcpStream,
    request: &Request,
    body: &[u8],
    peer: SocketAddr,
    auth: &Auth,
) -> std::io::Result<()> {
    if let Some(secret) = auth.headless.as_deref() {
        match (request.method.as_str(), request.path.as_str()) {
            ("GET", "/login") => return write_text(stream, 404, "Not Found", &[], "not found").await,
            ("GET", path) => {
                if let Some(given) = query_value(&request.query, "s") {
                    if !ct_eq(&given, secret) {
                        return write_text(stream, 401, "Unauthorized", &[], "unauthorized").await;
                    }
                    let cookie = format!("{COOKIE}={secret}; HttpOnly; SameSite=Strict; Path=/");
                    return redirect(stream, path, Some(&cookie)).await;
                }
                if !cookie_ok(auth, request) {
                    return write_text(stream, 401, "Unauthorized", &[], "unauthorized").await;
                }
                return serve(stream, path, auth).await;
            }
            _ => {}
        }
    }
    match (request.method.as_str(), request.path.as_str()) {
        ("GET", "/login") => {
            let error = request
                .query
                .split('&')
                .any(|part| part.split('#').next().unwrap_or(part) == "e=1");
            write_text(stream, 200, "OK", &["Cache-Control: no-store"], &login_page(error)).await
        }
        ("POST", "/login") => login(stream, request, body, peer, auth).await,
        ("GET", "/icon.ico") => serve_icon(stream, auth).await,
        ("GET", path) => {
            if !cookie_ok(auth, request) {
                return redirect(stream, "/login", None).await;
            }
            serve(stream, path, auth).await
        }
        _ => write_text(stream, 404, "Not Found", &[], "not found").await,
    }
}

async fn login(
    stream: &mut TcpStream,
    request: &Request,
    body: &[u8],
    peer: SocketAddr,
    auth: &Auth,
) -> std::io::Result<()> {
    if !same_origin(request) {
        return write_text(stream, 403, "Forbidden", &[], "forbidden").await;
    }
    let ip = peer.ip().to_string();
    if locked(auth, &ip) {
        return write_text(stream, 429, "Too Many Requests", &["Cache-Control: no-store"], &login_page(true)).await;
    }
    let pin = form_pin(body);
    let expected = auth.pin.lock().expect("pin").clone();
    if !is_static_pin(&pin) || !ct_eq(&pin, &expected) {
        note_failure(auth, &ip);
        return redirect(stream, "/login?e=1", None).await;
    }
    auth.fails.lock().expect("fails").remove(&ip);
    let token = random_token();
    auth.cookies.lock().expect("cookies").insert(token.clone());
    let cookie = format!("Set-Cookie: {COOKIE}={token}; HttpOnly; SameSite=Strict; Path=/");
    let body = "<!doctype html><meta http-equiv=\"refresh\" content=\"0;url=/\"><script>location.replace('/')</script>";
    write_text(stream, 200, "OK", &[&cookie, "Cache-Control: no-store"], body).await
}

fn form_pin(body: &[u8]) -> String {
    let text = String::from_utf8_lossy(body);
    for pair in text.split('&') {
        if let Some((key, value)) = pair.split_once('=') {
            if key == "pin" {
                return value.trim().chars().filter(|ch| !ch.is_whitespace()).collect();
            }
        }
    }
    String::new()
}

fn locked(auth: &Auth, ip: &str) -> bool {
    let mut fails = auth.fails.lock().expect("fails");
    let Some((count, until)) = fails.get(ip).copied() else {
        return false;
    };
    if Instant::now() >= until {
        fails.remove(ip);
        return false;
    }
    count >= LOCKOUT_FAILS
}

fn note_failure(auth: &Auth, ip: &str) {
    let mut fails = auth.fails.lock().expect("fails");
    let (count, _) = fails.get(ip).copied().unwrap_or((0, Instant::now()));
    let count = count.saturating_add(1);
    fails.insert(ip.to_string(), (count, Instant::now() + LOCKOUT));
}

fn login_page(error: bool) -> String {
    let (lang, title, hint, submit, message) = if crate::settings::get().get("language").and_then(Value::as_str) == Some("ru")
    {
        (
            "ru",
            "PiWright remote — вход",
            "Введи PIN из настроек PiWright (Notifications → Remote).",
            "Войти",
            "Неверный PIN или слишком много попыток.",
        )
    } else {
        (
            "en",
            "PiWright remote — sign in",
            "Enter the PIN from PiWright settings (Notifications → Remote).",
            "Sign in",
            "Wrong PIN or too many attempts.",
        )
    };
    let err = if error {
        format!(r#"<div class="err">{message}</div>"#)
    } else {
        String::new()
    };
    format!(
        r#"<!doctype html>
<html lang="{lang}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>{title}</title>
<link rel="icon" href="/icon.ico">
<style>
  :root{{color-scheme:dark}}
  body{{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
       background:#101014;color:#e6e8ea;font:15px/1.5 -apple-system,"Segoe UI",Roboto,sans-serif}}
  form{{width:min(340px,88vw);background:#17171c;border:1px solid #2a2a33;border-radius:14px;
       padding:22px 20px;box-shadow:0 12px 40px rgba(0,0,0,.45)}}
  h1{{font-size:16px;margin:0 0 4px;font-weight:650}}
  p{{color:#9aa0a4;margin:0 0 16px;font-size:13px}}
  input{{width:100%;box-sizing:border-box;background:#101014;border:1px solid #2a2a33;border-radius:9px;
        padding:12px 14px;color:#e6e8ea;font:600 20px/1 ui-monospace,monospace;letter-spacing:.18em;text-align:center}}
  button{{margin-top:12px;width:100%;padding:12px;border:0;border-radius:9px;background:#3f7fbf;color:#fff;
         font:600 14px/1 inherit}}
  .err{{color:#e07a72;font-size:13px;margin:10px 0 0}}
</style></head><body>
<form method="post" action="/login">
  <h1>PiWright remote</h1>
  <p>{hint}</p>
  <input name="pin" inputmode="numeric" autocomplete="one-time-code" autofocus maxlength="7" placeholder="000 000">
  <button type="submit">{submit}</button>
  {err}
</form></body></html>"#
    )
}

async fn serve_icon(stream: &mut TcpStream, auth: &Auth) -> std::io::Result<()> {
    let root = auth.static_root.lock().expect("static root").clone();
    let Some(root) = root else {
        return write_text(stream, 404, "Not Found", &[], "not found").await;
    };
    if let Some(file) = safe_file(&root, "icon.ico") {
        if let Ok(bytes) = std::fs::read(&file) {
            return write_bytes(stream, mime_of(&file), &bytes, &[]).await;
        }
    }
    write_text(stream, 404, "Not Found", &[], "not found").await
}

async fn serve(stream: &mut TcpStream, path: &str, auth: &Auth) -> std::io::Result<()> {
    let root = auth.static_root.lock().expect("static root").clone();
    let Some(root) = root else {
        return write_text(
            stream,
            200,
            "OK",
            &["Cache-Control: no-store"],
            "<!doctype html><title>PiWright</title><p>UI bundle not found</p>",
        )
        .await;
    };
    let rel = if path == "/" { "index.html" } else { path.trim_start_matches('/') };
    if let Some(file) = safe_file(&root, rel) {
        if let Ok(bytes) = std::fs::read(&file) {
            let extra: &[&str] = if mime_of(&file).starts_with("text/html") {
                &["Cache-Control: no-store"]
            } else {
                &[]
            };
            return write_bytes(stream, mime_of(&file), &bytes, extra).await;
        }
    }
    if !rel.contains('.') {
        if let Some(file) = safe_file(&root, "index.html") {
            if let Ok(bytes) = std::fs::read(&file) {
                return write_bytes(stream, "text/html; charset=utf-8", &bytes, &["Cache-Control: no-store"]).await;
            }
        }
    }
    write_text(stream, 404, "Not Found", &[], "not found").await
}

fn safe_file(root: &Path, rel: &str) -> Option<PathBuf> {
    if rel.is_empty() || rel.contains("..") || rel.contains(':') {
        return None;
    }
    let path = root.join(rel);
    let root = root.canonicalize().ok()?;
    let file = path.canonicalize().ok()?;
    if file.starts_with(&root) && file.is_file() {
        Some(file)
    } else {
        None
    }
}

fn mime_of(path: &Path) -> &'static str {
    match path.extension().and_then(|ext| ext.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "json" => "application/json",
        "woff2" => "font/woff2",
        "map" => "application/json",
        _ => "application/octet-stream",
    }
}

fn discover_root() -> Option<PathBuf> {
    let env = std::env::var("PIWRIGHT_UI_DIST").ok();
    let cwd = std::env::current_dir().ok();
    let exe = std::env::current_exe().ok();
    #[cfg(debug_assertions)]
    let dev_dist = Some(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../ui/dist"));
    #[cfg(not(debug_assertions))]
    let dev_dist: Option<PathBuf> = None;
    ui_root_from(env.as_deref(), cwd.as_deref(), exe.as_deref(), dev_dist.as_deref())
}

fn ui_root_from(env: Option<&str>, cwd: Option<&Path>, exe: Option<&Path>, dev_dist: Option<&Path>) -> Option<PathBuf> {
    if let Some(path) = env {
        let path = PathBuf::from(path);
        if path.join("index.html").is_file() {
            return Some(path);
        }
    }
    if let Some(path) = dev_dist {
        if path.join("index.html").is_file() {
            return Some(path.to_path_buf());
        }
    }
    if let Some(cwd) = cwd {
        let path = cwd.join("ui").join("dist");
        if path.join("index.html").is_file() {
            return Some(path);
        }
    }
    let mut dir = exe.and_then(Path::parent).map(Path::to_path_buf);
    for _ in 0..6 {
        let Some(current) = dir else { break };
        let path = current.join("ui").join("dist");
        if path.join("index.html").is_file() {
            return Some(path);
        }
        dir = current.parent().map(Path::to_path_buf);
    }
    None
}

async fn read_head(stream: &mut TcpStream) -> std::io::Result<(String, Vec<u8>)> {
    let mut buf = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        let n = stream.read(&mut byte).await?;
        if n == 0 {
            break;
        }
        buf.push(byte[0]);
        if buf.len() > MAX_HEADER {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "header too large"));
        }
        if buf.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    let head = String::from_utf8(buf).map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
    Ok((head, Vec::new()))
}

async fn upgrade(stream: &mut TcpStream, request: &Request) -> std::io::Result<()> {
    let key = header(&request.headers, "sec-websocket-key").unwrap_or("");
    let mut hasher = Sha1::new();
    hasher.update(key.as_bytes());
    hasher.update(WS_GUID.as_bytes());
    let accept = base64::engine::general_purpose::STANDARD.encode(hasher.finalize());
    let response = format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
    );
    stream.write_all(response.as_bytes()).await
}

async fn redirect(stream: &mut TcpStream, location: &str, cookie: Option<&str>) -> std::io::Result<()> {
    let mut extra = vec![format!("Location: {location}"), "Cache-Control: no-store".to_string()];
    if let Some(cookie) = cookie {
        extra.push(format!("Set-Cookie: {cookie}"));
    }
    let joined: Vec<&str> = extra.iter().map(String::as_str).collect();
    write_text(stream, 303, "See Other", &joined, "").await
}

async fn write_text(
    stream: &mut TcpStream,
    code: u16,
    reason: &str,
    extra: &[&str],
    body: &str,
) -> std::io::Result<()> {
    write_bytes_typed(stream, code, reason, "text/html; charset=utf-8", extra, body.as_bytes()).await
}

async fn write_bytes(stream: &mut TcpStream, mime: &str, body: &[u8], extra: &[&str]) -> std::io::Result<()> {
    write_bytes_typed(stream, 200, "OK", mime, extra, body).await
}

async fn write_bytes_typed(
    stream: &mut TcpStream,
    code: u16,
    reason: &str,
    mime: &str,
    extra: &[&str],
    body: &[u8],
) -> std::io::Result<()> {
    let mut head = format!(
        "HTTP/1.1 {code} {reason}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    for line in extra {
        head.push_str(line);
        head.push_str("\r\n");
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body).await
}

struct Prefixed<S> {
    prefix: Cursor<Vec<u8>>,
    inner: S,
}

impl<S: AsyncRead + Unpin> AsyncRead for Prefixed<S> {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        if (this.prefix.position() as usize) < this.prefix.get_ref().len() {
            return Pin::new(&mut this.prefix).poll_read(cx, buf);
        }
        Pin::new(&mut this.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Prefixed<S> {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::{
        header, is_virtual_adapter_name, lan_addresses, next_backoff, order_lan_addresses, parse_request,
        pick_lan_address, ui_root_from,
    };
    use std::path::{Path, PathBuf};
    use std::time::Duration;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pwr-ui-root-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch");
        dir
    }

    fn write_index(dir: &Path) {
        std::fs::create_dir_all(dir).expect("dir");
        std::fs::write(dir.join("index.html"), b"ok").expect("index");
    }

    #[test]
    fn ui_root_env_wins_over_dev_and_exe() {
        let base = scratch("env-wins");
        let env = base.join("env");
        let dev = base.join("dev");
        let exe_dir = base.join("app");
        write_index(&env);
        write_index(&dev);
        write_index(&exe_dir.join("ui").join("dist"));
        let found = ui_root_from(env.to_str(), None, Some(&exe_dir.join("piwright.exe")), Some(&dev));
        assert_eq!(found.as_deref(), Some(env.as_path()));
    }

    #[test]
    fn ui_root_bad_env_falls_through_to_dev_dist() {
        let base = scratch("env-miss");
        let env = base.join("env");
        let dev = base.join("dev");
        let cwd = base.join("cwd");
        let exe_dir = base.join("app");
        std::fs::create_dir_all(&env).expect("env");
        write_index(&dev);
        write_index(&cwd.join("ui").join("dist"));
        write_index(&exe_dir.join("ui").join("dist"));
        let found = ui_root_from(env.to_str(), Some(&cwd), Some(&exe_dir.join("piwright.exe")), Some(&dev));
        assert_eq!(found.as_deref(), Some(dev.as_path()));
    }

    #[test]
    fn ui_root_cwd_before_exe_without_dev() {
        let base = scratch("cwd");
        let cwd = base.join("cwd");
        let exe_dir = base.join("app");
        let cwd_dist = cwd.join("ui").join("dist");
        write_index(&cwd_dist);
        write_index(&exe_dir.join("ui").join("dist"));
        let found = ui_root_from(None, Some(&cwd), Some(&exe_dir.join("piwright.exe")), None);
        assert_eq!(found.as_deref(), Some(cwd_dist.as_path()));
    }

    #[test]
    fn ui_root_finds_exe_directory_dist() {
        let base = scratch("exe-dir");
        let exe_dir = base.join("app");
        let dist = exe_dir.join("ui").join("dist");
        write_index(&dist);
        let found = ui_root_from(None, None, Some(&exe_dir.join("piwright.exe")), None);
        assert_eq!(found.as_deref(), Some(dist.as_path()));
    }

    #[test]
    fn ui_root_finds_dist_three_parents_up() {
        let base = scratch("three");
        let dist = base.join("a").join("ui").join("dist");
        write_index(&dist);
        let exe = base.join("a").join("b").join("c").join("d").join("app.exe");
        let found = ui_root_from(None, None, Some(&exe), None);
        assert_eq!(found.as_deref(), Some(dist.as_path()));
    }

    #[test]
    fn ui_root_ignores_dist_seven_parents_up() {
        let base = scratch("seven");
        let dist = base.join("p6").join("ui").join("dist");
        write_index(&dist);
        let exe = base.join("p6").join("p5").join("p4").join("p3").join("p2").join("p1").join("p0").join("app.exe");
        let found = ui_root_from(None, Some(&base.join("cwd")), Some(&exe), None);
        assert_eq!(found, None);
    }

    #[test]
    fn ui_root_none_when_nothing_matches() {
        let base = scratch("none");
        let env = base.join("env");
        let cwd = base.join("cwd");
        let dev = base.join("dev");
        std::fs::create_dir_all(&env).expect("env");
        std::fs::create_dir_all(&cwd).expect("cwd");
        std::fs::create_dir_all(&dev).expect("dev");
        let exe = base.join("app").join("app.exe");
        assert!(ui_root_from(env.to_str(), Some(&cwd), Some(&exe), Some(&dev)).is_none());
        assert!(ui_root_from(None, None, None, None).is_none());
    }

    #[test]
    fn parse_request_extracts_method_path_headers_and_upgrade() {
        let request = parse_request("GET /rpc?x=1 HTTP/1.1\r\nUpgrade: websocket\r\nContent-Length: 5\r\n\r\n").expect("request");
        assert_eq!(request.method, "GET");
        assert_eq!(request.path, "/rpc");
        assert_eq!(request.query, "x=1");
        assert_eq!(request.content_length, 5);
        assert!(request.upgrade);
        assert_eq!(header(&request.headers, "upgrade"), Some("websocket"));
    }

    #[test]
    fn parse_request_lowercases_and_trims_header_names() {
        let request = parse_request("POST /pin HTTP/1.1\r\n  Content-Type : application/json \r\n\r\n").expect("request");
        assert_eq!(request.method, "POST");
        assert_eq!(request.path, "/pin");
        assert!(!request.upgrade);
        assert_eq!(header(&request.headers, "content-type"), Some("application/json"));
    }

    #[test]
    fn parse_request_skips_lines_without_colon_and_defaults() {
        let request = parse_request("GET / HTTP/1.1\r\ngarbage line\r\n\r\n").expect("request");
        assert_eq!(request.path, "/");
        assert_eq!(request.content_length, 0);
        assert!(request.headers.is_empty());
    }

    #[test]
    fn parse_request_rejects_garbage() {
        assert!(parse_request("").is_none());
        assert!(parse_request("nonsense").is_none());
    }

    fn candidates(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(name, address)| (name.to_string(), address.to_string()))
            .collect()
    }

    #[test]
    fn virtual_adapter_names_are_skipped_for_the_phone() {
        for name in [
            "docker0",
            "veth1a2b",
            "br-9f",
            "tun0",
            "tailscale0",
            "vEthernet (WSL)",
            "bridge0",
            "awdl0",
            "llw0",
            "anpi0",
        ] {
            assert!(is_virtual_adapter_name(name), "{name}");
        }
        for name in ["eth0", "wlan0", "en0", "enp3s0"] {
            assert!(!is_virtual_adapter_name(name), "{name}");
        }
    }

    #[test]
    fn pick_lan_address_prefers_a_real_adapter_over_a_virtual_one() {
        let list = candidates(&[("docker0", "192.168.1.5"), ("eth0", "10.0.0.7")]);
        assert_eq!(pick_lan_address(&list), Some("10.0.0.7".to_string()));
    }

    #[test]
    fn pick_lan_address_ranks_private_prefixes() {
        let list = candidates(&[("eth0", "172.16.0.2"), ("wlan0", "192.168.1.9")]);
        assert_eq!(pick_lan_address(&list), Some("192.168.1.9".to_string()));
        let list = candidates(&[("eth0", "10.1.2.3"), ("wlan0", "172.20.0.4")]);
        assert_eq!(pick_lan_address(&list), Some("10.1.2.3".to_string()));
        assert_eq!(pick_lan_address(&[]), None);
        let list = candidates(&[("docker0", "172.17.0.1"), ("tun0", "10.8.0.2")]);
        assert_eq!(pick_lan_address(&list), Some("10.8.0.2".to_string()));
    }

    #[test]
    fn order_lan_addresses_puts_the_best_first_and_keeps_the_rest() {
        let list = candidates(&[
            ("docker0", "172.17.0.1"),
            ("eth0", "192.168.1.9"),
            ("tun0", "10.8.0.2"),
        ]);
        assert_eq!(
            order_lan_addresses(&list),
            ["192.168.1.9", "172.17.0.1", "10.8.0.2"]
        );
    }

    #[test]
    fn lan_addresses_never_reports_loopback() {
        assert!(lan_addresses()
            .iter()
            .all(|address| !address.starts_with("127.")));
    }

    #[test]
    fn next_backoff_doubles_and_caps_at_30s() {
        let mut backoff = Duration::from_secs(1);
        let mut steps = Vec::new();
        for _ in 0..7 {
            backoff = next_backoff(backoff);
            steps.push(backoff);
        }
        assert_eq!(
            steps,
            [2, 4, 8, 16, 30, 30, 30].map(Duration::from_secs)
        );
    }
}
