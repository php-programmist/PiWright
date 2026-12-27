use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use russh::client::{self, Handler};
use russh::keys::agent::client::AgentClient;
use russh::keys::agent::AgentIdentity;
use russh::keys::{load_secret_key, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{ChannelMsg, Error as RusshError};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;

use crate::git::exec::ExecResult;
use crate::pi::ndjson::{take_line, PiIo};
use crate::pi::shell::shell_quote;

pub fn remote_command(command: &str, cwd: Option<&str>) -> String {
    match cwd.filter(|cwd| !cwd.is_empty()) {
        Some(cwd) => format!("cd {} && {command}", shell_quote(cwd)),
        None => command.to_string(),
    }
}

pub fn login_shell_command(inner: &str) -> String {
    format!("bash -lic {}", shell_quote(inner))
}

pub fn session_command(pi_path: &str, args: &[String], cwd: Option<&str>) -> String {
    login_shell_command(&remote_command(
        &crate::pi::shell::bash_command(pi_path, args),
        cwd,
    ))
}

pub enum HostKeyState {
    Ok,
    New,
    Changed,
}

pub struct KnownHosts {
    path: PathBuf,
    cache: Option<BTreeMap<String, String>>,
}

impl KnownHosts {
    pub fn new(path: PathBuf) -> Self {
        Self { path, cache: None }
    }

    pub fn state(&mut self, host: &str, port: u16, fingerprint: &str) -> HostKeyState {
        let stored = self.read().get(&host_key(host, port)).cloned();
        match stored {
            None => HostKeyState::New,
            Some(stored) if stored == fingerprint => HostKeyState::Ok,
            Some(_) => HostKeyState::Changed,
        }
    }

    pub fn remember(&mut self, host: &str, port: u16, fingerprint: &str) -> Result<(), String> {
        let mut map = self.read().clone();
        let key = host_key(host, port);
        if map.get(&key).is_some_and(|stored| stored == fingerprint) {
            return Ok(());
        }
        map.insert(key, fingerprint.to_string());
        self.write(&map)
    }

    pub fn fingerprint(&mut self, host: &str, port: u16) -> Option<String> {
        self.read().get(&host_key(host, port)).cloned()
    }

    pub fn forget(&mut self, host: &str, port: u16) -> Result<(), String> {
        let mut map = self.read().clone();
        if map.remove(&host_key(host, port)).is_none() {
            return Ok(());
        }
        self.write(&map)
    }

    fn read(&mut self) -> &BTreeMap<String, String> {
        if self.cache.is_none() {
            let mut cache = BTreeMap::new();
            if let Ok(raw) = std::fs::read_to_string(&self.path) {
                if let Ok(Value::Object(object)) = serde_json::from_str::<Value>(&raw) {
                    for (key, value) in object {
                        if let Some(value) = value.as_str().filter(|value| !value.is_empty()) {
                            cache.insert(key, value.to_string());
                        }
                    }
                }
            }
            self.cache = Some(cache);
        }
        self.cache.as_ref().expect("cache initialized")
    }

    fn write(&mut self, map: &BTreeMap<String, String>) -> Result<(), String> {
        let parent = self
            .path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        let mut tmp_name = self.path.as_os_str().to_os_string();
        tmp_name.push(".tmp");
        let tmp = PathBuf::from(tmp_name);
        let payload = serde_json::to_string_pretty(map).map_err(|error| error.to_string())?;
        std::fs::write(&tmp, payload).map_err(|error| error.to_string())?;
        std::fs::rename(&tmp, &self.path).map_err(|error| error.to_string())?;
        self.cache = Some(map.clone());
        Ok(())
    }
}

fn host_key(host: &str, port: u16) -> String {
    format!("{}:{}", host.to_lowercase(), port)
}

fn key_fingerprint(key: &PublicKeyOrCertificate) -> String {
    let blob = match key {
        PublicKeyOrCertificate::PublicKey { key, .. } => key.to_bytes().unwrap_or_default(),
        PublicKeyOrCertificate::Certificate(certificate) => {
            certificate.to_bytes().unwrap_or_default()
        }
    };
    format!("sha256:{}", STANDARD.encode(Sha256::digest(&blob)))
}

pub struct HostKeyHandler {
    known: KnownHosts,
    host: String,
    port: u16,
}

impl Handler for HostKeyHandler {
    type Error = RusshError;

    async fn check_server_key(
        &mut self,
        key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let fingerprint = key_fingerprint(key);
        match self.known.state(&self.host, self.port, &fingerprint) {
            HostKeyState::Ok => Ok(true),
            HostKeyState::New => match self.known.remember(&self.host, self.port, &fingerprint) {
                Ok(()) => Ok(true),
                Err(_) => Ok(false),
            },
            HostKeyState::Changed => Ok(false),
        }
    }
}

#[derive(Clone)]
pub struct SshServer {
    pub host: String,
    pub port: u16,
    pub user: String,
}

#[derive(Clone)]
pub enum Auth {
    Password(String),
    Key {
        path: PathBuf,
        passphrase: Option<String>,
    },
    Agent,
}

pub type SshHandle = Arc<client::Handle<HostKeyHandler>>;

pub struct SshIo {
    pub handle: SshHandle,
    out_tx: mpsc::Sender<Vec<u8>>,
    lines_rx: mpsc::Receiver<String>,
}

impl PiIo for SshIo {
    async fn send_line(&mut self, line: &str) -> Result<(), String> {
        let mut bytes = line.as_bytes().to_vec();
        bytes.push(b'\n');
        self.out_tx
            .send(bytes)
            .await
            .map_err(|_| "ssh channel is closed".to_string())
    }

    async fn next_line(&mut self) -> Result<Option<String>, String> {
        Ok(self.lines_rx.recv().await)
    }
}

struct PoolEntry {
    handle: SshHandle,
    used: Instant,
}

static SSH_POOL: OnceLock<Mutex<HashMap<String, PoolEntry>>> = OnceLock::new();

fn pool() -> &'static Mutex<HashMap<String, PoolEntry>> {
    SSH_POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

fn pool_key(server: &SshServer, auth: &Auth, known_hosts_path: &Path) -> String {
    format!(
        "{}|{}|{}|{}|{}",
        server.host.to_lowercase(),
        server.port,
        server.user,
        auth_fingerprint(auth),
        known_hosts_path.display()
    )
}

fn auth_fingerprint(auth: &Auth) -> String {
    let mut hasher = Sha256::new();
    match auth {
        Auth::Password(password) => {
            hasher.update(b"password\0");
            hasher.update(password.as_bytes());
        }
        Auth::Key { path, passphrase } => {
            hasher.update(b"key\0");
            hasher.update(path.to_string_lossy().as_bytes());
            hasher.update(b"\0");
            hasher.update(passphrase.as_deref().unwrap_or("").as_bytes());
            hasher.update(b"\0");
            if let Ok(meta) = std::fs::metadata(path) {
                hasher.update(meta.len().to_le_bytes());
                if let Ok(modified) = meta.modified() {
                    if let Ok(age) = modified.duration_since(std::time::UNIX_EPOCH) {
                        hasher.update(age.as_nanos().to_le_bytes());
                    }
                }
            }
        }
        Auth::Agent => {
            hasher.update(b"agent\0");
            hasher.update(agent_endpoint().as_bytes());
        }
    }
    STANDARD.encode(hasher.finalize())
}

fn agent_endpoint() -> String {
    #[cfg(unix)]
    {
        std::env::var("SSH_AUTH_SOCK").unwrap_or_default()
    }
    #[cfg(windows)]
    {
        std::env::var("PIWRIGHT_SSH_AGENT_PIPE")
            .unwrap_or_else(|_| r"\\.\pipe\openssh-ssh-agent".to_string())
    }
}

fn pool_take(key: &str) -> Option<SshHandle> {
    let mut map = pool().lock().expect("ssh pool lock");
    if map.get(key).is_some_and(|entry| entry.handle.is_closed()) {
        map.remove(key);
        return None;
    }
    let entry = map.get_mut(key)?;
    entry.used = Instant::now();
    Some(Arc::clone(&entry.handle))
}

fn pool_put(key: String, handle: SshHandle) {
    let mut map = pool().lock().expect("ssh pool lock");
    map.retain(|_, entry| !entry.handle.is_closed());
    if map.len() >= 16 {
        if let Some(oldest) = map
            .iter()
            .min_by_key(|(_, entry)| entry.used)
            .map(|(key, _)| key.clone())
        {
            map.remove(&oldest);
        }
    }
    map.insert(
        key,
        PoolEntry {
            handle,
            used: Instant::now(),
        },
    );
}

fn pool_evict(key: &str) {
    pool().lock().expect("ssh pool lock").remove(key);
}

pub async fn connect_and_auth(
    server: &SshServer,
    auth: Auth,
    known_hosts_path: &Path,
) -> Result<SshHandle, String> {
    let key = pool_key(server, &auth, known_hosts_path);
    if let Some(handle) = pool_take(&key) {
        return Ok(handle);
    }
    let handle = connect_fresh(server, auth, known_hosts_path).await?;
    pool_put(key, Arc::clone(&handle));
    Ok(handle)
}

pub async fn reconnect(
    server: &SshServer,
    auth: Auth,
    known_hosts_path: &Path,
) -> Result<SshHandle, String> {
    pool_evict(&pool_key(server, &auth, known_hosts_path));
    connect_and_auth(server, auth, known_hosts_path).await
}

pub type SshOpenFuture<T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send>>;

pub async fn with_channel<T, F>(
    server: &SshServer,
    auth: Auth,
    known_hosts_path: &Path,
    open: F,
) -> Result<(SshHandle, T), String>
where
    F: Fn(&SshHandle) -> SshOpenFuture<T>,
{
    let handle = connect_and_auth(server, auth.clone(), known_hosts_path).await?;
    if let Ok(value) = open(&handle).await {
        return Ok((handle, value));
    }
    let fresh = reconnect(server, auth, known_hosts_path).await?;
    let value = open(&fresh).await?;
    Ok((fresh, value))
}

async fn connect_fresh(
    server: &SshServer,
    auth: Auth,
    known_hosts_path: &Path,
) -> Result<SshHandle, String> {
    let handler = HostKeyHandler {
        known: KnownHosts::new(known_hosts_path.to_path_buf()),
        host: server.host.clone(),
        port: server.port,
    };
    let mut handle = client::connect(
        Arc::new(client::Config::default()),
        (server.host.as_str(), server.port),
        handler,
    )
    .await
    .map_err(|error| format!("ssh connect failed: {error}"))?;
    match auth {
        Auth::Password(password) => {
            let result = handle
                .authenticate_password(server.user.as_str(), password)
                .await
                .map_err(|error| format!("ssh authentication failed: {error}"))?;
            if !result.success() {
                return Err("ssh password authentication rejected".to_string());
            }
        }
        Auth::Key { path, passphrase } => {
            let key = load_secret_key(&path, passphrase.as_deref())
                .map_err(|error| format!("failed to read private key: {error}"))?;
            let rsa_hash = handle
                .best_supported_rsa_hash()
                .await
                .map_err(|error| format!("ssh rsa hash probe failed: {error}"))?;
            let result = handle
                .authenticate_publickey(
                    server.user.as_str(),
                    PrivateKeyWithHashAlg::new(Arc::new(key), rsa_hash.flatten()),
                )
                .await
                .map_err(|error| format!("ssh authentication failed: {error}"))?;
            if !result.success() {
                return Err("ssh key authentication rejected".to_string());
            }
        }
        Auth::Agent => {
            #[cfg(unix)]
            let mut agent = AgentClient::connect_env()
                .await
                .map_err(|error| format!("ssh agent connect failed: {error}"))?;
            #[cfg(windows)]
            let mut agent = {
                let pipe = std::env::var("PIWRIGHT_SSH_AGENT_PIPE")
                    .unwrap_or_else(|_| r"\\.\pipe\openssh-ssh-agent".to_string());
                match AgentClient::connect_named_pipe(&pipe).await {
                    Ok(agent) => agent.dynamic(),
                    Err(_) => AgentClient::connect_pageant()
                        .await
                        .map_err(|error| format!("ssh agent connect failed: {error}"))?
                        .dynamic(),
                }
            };
            authenticate_agent(&mut handle, server.user.as_str(), &mut agent).await?;
        }
    }
    Ok(Arc::new(handle))
}

async fn authenticate_agent<R>(
    handle: &mut client::Handle<HostKeyHandler>,
    user: &str,
    agent: &mut AgentClient<R>,
) -> Result<(), String>
where
    R: AsyncRead + AsyncWrite + Unpin + Send,
{
    let identities = agent
        .request_identities()
        .await
        .map_err(|error| format!("ssh agent identities failed: {error}"))?;
    for identity in identities {
        let result = match identity {
            AgentIdentity::PublicKey { key, .. } => {
                handle.authenticate_publickey_with(user, key, None, agent).await
            }
            AgentIdentity::Certificate { certificate, .. } => {
                handle.authenticate_certificate_with(user, certificate, None, agent).await
            }
        };
        match result {
            Ok(result) if result.success() => return Ok(()),
            Ok(_) => {}
            Err(error) => return Err(format!("ssh agent authentication failed: {error}")),
        }
    }
    Err("ssh agent authentication rejected".to_string())
}

pub async fn ssh_exec(
    server: &SshServer,
    auth: Auth,
    known_hosts_path: &Path,
    command: &str,
) -> Result<SshIo, String> {
    let command = command.to_string();
    let (handle, mut channel) = with_channel(server, auth, known_hosts_path, move |handle| {
        let handle = Arc::clone(handle);
        let command = command.clone();
        Box::pin(async move {
            let channel = handle
                .channel_open_session()
                .await
                .map_err(|error| format!("ssh channel open failed: {error}"))?;
            channel
                .exec(false, command.as_str())
                .await
                .map_err(|error| format!("ssh exec failed: {error}"))?;
            Ok(channel)
        })
    })
    .await?;
    let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(32);
    let (lines_tx, lines_rx) = mpsc::channel::<String>(256);
    tokio::spawn(async move {
        let mut buffer: Vec<u8> = Vec::new();
        loop {
            tokio::select! {
                chunk = out_rx.recv() => {
                    let Some(bytes) = chunk else { break };
                    if channel.data_bytes(bytes).await.is_err() {
                        break;
                    }
                }
                message = channel.wait() => {
                    match message {
                        Some(ChannelMsg::Data { data }) => {
                            buffer.extend_from_slice(&data);
                            while let Some(line) = take_line(&mut buffer) {
                                if lines_tx.send(line).await.is_err() {
                                    return;
                                }
                            }
                        }
                        Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => break,
                        _ => {}
                    }
                }
            }
        }
    });
    Ok(SshIo {
        handle,
        out_tx,
        lines_rx,
    })
}

pub struct SshSession {
    handle: Option<SshHandle>,
    stream: tokio::io::DuplexStream,
    kill_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

pub struct SshSessionKill {
    handle: Option<SshHandle>,
    kill_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

impl SshSessionKill {
    pub fn kill(&mut self) {
        if let Some(tx) = self.kill_tx.take() {
            let _ = tx.send(());
        }
        self.handle = None;
    }
}

impl SshSession {
    pub fn local(
        stream: tokio::io::DuplexStream,
        kill_tx: tokio::sync::oneshot::Sender<()>,
    ) -> Self {
        Self {
            handle: None,
            stream,
            kill_tx: Some(kill_tx),
        }
    }

    pub fn split(
        self,
    ) -> (
        tokio::io::ReadHalf<tokio::io::DuplexStream>,
        tokio::io::WriteHalf<tokio::io::DuplexStream>,
        SshSessionKill,
    ) {
        let (read, write) = tokio::io::split(self.stream);
        (
            read,
            write,
            SshSessionKill {
                handle: self.handle,
                kill_tx: self.kill_tx,
            },
        )
    }
}

pub async fn ssh_session(
    server: &SshServer,
    auth: Auth,
    known_hosts_path: &Path,
    command: &str,
) -> Result<SshSession, String> {
    let command = command.to_string();
    let (handle, mut channel) = with_channel(server, auth, known_hosts_path, move |handle| {
        let handle = Arc::clone(handle);
        let command = command.clone();
        Box::pin(async move {
            let channel = handle
                .channel_open_session()
                .await
                .map_err(|error| format!("ssh channel open failed: {error}"))?;
            channel
                .exec(false, command.as_str())
                .await
                .map_err(|error| format!("ssh exec failed: {error}"))?;
            Ok(channel)
        })
    })
    .await?;
    let (stream, bridge) = tokio::io::duplex(64 * 1024);
    let (kill_tx, mut kill_rx) = tokio::sync::oneshot::channel::<()>();
    tokio::spawn(async move {
        let (mut from_session, mut to_session) = tokio::io::split(bridge);
        let mut chunk = vec![0u8; 32 * 1024];
        loop {
            tokio::select! {
                _ = &mut kill_rx => {
                    let _ = channel.signal(russh::Sig::KILL).await;
                    let _ = channel.close().await;
                    break;
                }
                read = from_session.read(&mut chunk) => {
                    let Ok(read) = read else { break };
                    if read == 0 {
                        break;
                    }
                    if channel.data_bytes(chunk[..read].to_vec()).await.is_err() {
                        break;
                    }
                }
                message = channel.wait() => {
                    match message {
                        Some(ChannelMsg::Data { data }) => {
                            if to_session.write_all(&data).await.is_err() {
                                break;
                            }
                        }
                        Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => break,
                        _ => {}
                    }
                }
            }
        }
    });
    Ok(SshSession {
        handle: Some(handle),
        stream,
        kill_tx: Some(kill_tx),
    })
}

pub type SshSessionHook = Arc<
    dyn Fn(String) -> Pin<Box<dyn Future<Output = Result<SshSession, String>> + Send>> + Send + Sync,
>;

static SSH_SESSION_OVERRIDE: OnceLock<Mutex<Option<SshSessionHook>>> = OnceLock::new();

fn ssh_session_override_slot() -> &'static Mutex<Option<SshSessionHook>> {
    SSH_SESSION_OVERRIDE.get_or_init(|| Mutex::new(None))
}

pub fn set_ssh_session_override(hook: Option<SshSessionHook>) {
    *ssh_session_override_slot()
        .lock()
        .expect("ssh session override lock") = hook;
}

pub(crate) fn ssh_session_override() -> Option<SshSessionHook> {
    ssh_session_override_slot()
        .lock()
        .expect("ssh session override lock")
        .clone()
}

pub trait ProbeStdio: Send {
    fn send_line(&mut self, line: &str) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + '_>>;
    fn next_line(&mut self) -> Pin<Box<dyn Future<Output = Result<Option<String>, String>> + Send + '_>>;
    fn stderr_tail(&self) -> String;
    fn exit_code(&self) -> Option<u32>;
}

pub struct SshStdio {
    _handle: SshHandle,
    out_tx: mpsc::Sender<Vec<u8>>,
    lines_rx: mpsc::Receiver<String>,
    stderr: Arc<Mutex<String>>,
    exit: Arc<Mutex<Option<u32>>>,
}

impl ProbeStdio for SshStdio {
    fn send_line(&mut self, line: &str) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + '_>> {
        let mut bytes = line.as_bytes().to_vec();
        bytes.push(b'\n');
        Box::pin(async move {
            self.out_tx.send(bytes).await.map_err(|_| "ssh channel is closed".to_string())
        })
    }

    fn next_line(&mut self) -> Pin<Box<dyn Future<Output = Result<Option<String>, String>> + Send + '_>> {
        Box::pin(async move { Ok(self.lines_rx.recv().await) })
    }

    fn stderr_tail(&self) -> String {
        self.stderr.lock().expect("ssh stderr").clone()
    }

    fn exit_code(&self) -> Option<u32> {
        *self.exit.lock().expect("ssh exit")
    }
}

pub type SshStdioHook =
    Arc<dyn Fn(String) -> Pin<Box<dyn Future<Output = Result<Box<dyn ProbeStdio>, String>> + Send>> + Send + Sync>;

static SSH_STDIO_OVERRIDE: OnceLock<Mutex<Option<SshStdioHook>>> = OnceLock::new();

fn ssh_stdio_override_slot() -> &'static Mutex<Option<SshStdioHook>> {
    SSH_STDIO_OVERRIDE.get_or_init(|| Mutex::new(None))
}

pub fn set_ssh_stdio_override(hook: Option<SshStdioHook>) {
    *ssh_stdio_override_slot().lock().expect("ssh stdio override lock") = hook;
}

pub(crate) fn ssh_stdio_override() -> Option<SshStdioHook> {
    ssh_stdio_override_slot().lock().expect("ssh stdio override lock").clone()
}

pub async fn ssh_exec_stdio(
    server: &SshServer,
    auth: Auth,
    known_hosts_path: &Path,
    command: &str,
) -> Result<SshStdio, String> {
    let command = command.to_string();
    let (handle, mut channel) = with_channel(server, auth, known_hosts_path, move |handle| {
        let handle = Arc::clone(handle);
        let command = command.clone();
        Box::pin(async move {
            let channel = handle
                .channel_open_session()
                .await
                .map_err(|error| format!("ssh channel open failed: {error}"))?;
            channel
                .exec(false, command.as_str())
                .await
                .map_err(|error| format!("ssh exec failed: {error}"))?;
            Ok(channel)
        })
    })
    .await?;
    let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(32);
    let (lines_tx, lines_rx) = mpsc::channel::<String>(256);
    let stderr = Arc::new(Mutex::new(String::new()));
    let exit = Arc::new(Mutex::new(None));
    let task_stderr = Arc::clone(&stderr);
    let task_exit = Arc::clone(&exit);
    tokio::spawn(async move {
        let mut buffer: Vec<u8> = Vec::new();
        loop {
            tokio::select! {
                chunk = out_rx.recv() => {
                    let Some(bytes) = chunk else { break };
                    if channel.data_bytes(bytes).await.is_err() {
                        break;
                    }
                }
                message = channel.wait() => {
                    match message {
                        Some(ChannelMsg::Data { data }) => {
                            buffer.extend_from_slice(&data);
                            while let Some(line) = take_line(&mut buffer) {
                                if lines_tx.send(line).await.is_err() {
                                    return;
                                }
                            }
                        }
                        Some(ChannelMsg::ExtendedData { data, ext: 1 }) => {
                            let mut tail = task_stderr.lock().expect("ssh stderr");
                            tail.push_str(&String::from_utf8_lossy(&data));
                            let chars = tail.chars().count();
                            if chars > 400 {
                                *tail = tail.chars().skip(chars - 400).collect();
                            }
                        }
                        Some(ChannelMsg::ExitStatus { exit_status }) => {
                            *task_exit.lock().expect("ssh exit") = Some(exit_status);
                        }
                        Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => break,
                        _ => {}
                    }
                }
            }
        }
    });
    Ok(SshStdio {
        _handle: handle,
        out_tx,
        lines_rx,
        stderr,
        exit,
    })
}

pub async fn ssh_exec_raw(
    server: &SshServer,
    auth: Auth,
    known_hosts_path: &Path,
    command: &str,
    stdin: &[u8],
) -> Result<(i32, Vec<u8>, Vec<u8>), String> {
    let command = command.to_string();
    let (_handle, mut channel) = with_channel(server, auth, known_hosts_path, move |handle| {
        let handle = Arc::clone(handle);
        let command = command.clone();
        Box::pin(async move {
            let channel = handle
                .channel_open_session()
                .await
                .map_err(|error| format!("ssh channel open failed: {error}"))?;
            channel
                .exec(false, command.as_str())
                .await
                .map_err(|error| format!("ssh exec failed: {error}"))?;
            Ok(channel)
        })
    })
    .await?;
    if !stdin.is_empty() {
        channel
            .data_bytes(stdin.to_vec())
            .await
            .map_err(|error| format!("ssh stdin failed: {error}"))?;
    }
    channel
        .eof()
        .await
        .map_err(|error| format!("ssh stdin eof failed: {error}"))?;
    let mut stdout: Vec<u8> = Vec::new();
    let mut stderr: Vec<u8> = Vec::new();
    let mut code: Option<u32> = None;
    loop {
        match channel.wait().await {
            Some(ChannelMsg::Data { data }) => stdout.extend_from_slice(&data),
            Some(ChannelMsg::ExtendedData { data, ext: 1 }) => stderr.extend_from_slice(&data),
            Some(ChannelMsg::ExitStatus { exit_status }) => code = Some(exit_status),
            Some(ChannelMsg::Eof) => {}
            Some(ChannelMsg::Close) | None => break,
            _ => {}
        }
    }
    Ok((code.map(|value| value as i32).unwrap_or(-1), stdout, stderr))
}

pub async fn ssh_exec_buffered(
    server: &SshServer,
    auth: Auth,
    known_hosts_path: &Path,
    command: &str,
    stdin: &[u8],
) -> Result<ExecResult, String> {
    let (code, stdout, stderr) = ssh_exec_raw(server, auth, known_hosts_path, command, stdin).await?;
    Ok(ExecResult {
        code,
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::{
        login_shell_command, pool_key, remote_command, Auth, HostKeyState, KnownHosts, SshServer,
    };
    use std::path::Path;

    fn server() -> SshServer {
        SshServer {
            host: "Example.COM".to_string(),
            port: 22,
            user: "dev".to_string(),
        }
    }

    #[test]
    fn pool_key_separates_identity() {
        let known = Path::new("known.json");
        let base = pool_key(&server(), &Auth::Password("a".into()), known);
        assert_eq!(base, pool_key(&server(), &Auth::Password("a".into()), known));
        let lowercase = SshServer {
            host: "example.com".to_string(),
            ..server()
        };
        assert_eq!(base, pool_key(&lowercase, &Auth::Password("a".into()), known));
        assert_ne!(base, pool_key(&server(), &Auth::Password("b".into()), known));
        let other_port = SshServer {
            port: 2222,
            ..server()
        };
        assert_ne!(base, pool_key(&other_port, &Auth::Password("a".into()), known));
        assert_ne!(
            base,
            pool_key(&server(), &Auth::Password("a".into()), Path::new("other.json"))
        );
    }

    #[test]
    fn pool_key_changes_when_key_file_changes() {
        let dir = std::env::temp_dir().join(format!("pwr-pool-key-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("create dir");
        let key_path = dir.join("id_ed25519");
        std::fs::write(&key_path, b"first").expect("write key");
        let auth = Auth::Key {
            path: key_path.clone(),
            passphrase: None,
        };
        let known = Path::new("known.json");
        let first = pool_key(&server(), &auth, known);
        std::fs::write(&key_path, b"second-longer").expect("rewrite key");
        let second = pool_key(&server(), &auth, known);
        assert_ne!(first, second);
        let missing = Auth::Key {
            path: dir.join("missing"),
            passphrase: None,
        };
        assert_eq!(
            pool_key(&server(), &missing, known),
            pool_key(&server(), &missing, known)
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn pool_key_agent_is_stable() {
        let known = Path::new("known.json");
        assert_eq!(
            pool_key(&server(), &Auth::Agent, known),
            pool_key(&server(), &Auth::Agent, known)
        );
    }

    #[test]
    fn known_hosts_accepts_new_and_rejects_changed() {
        let dir = std::env::temp_dir().join(format!("pwr-known-hosts-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("create dir");
        let path = dir.join("known.json");
        let mut known = KnownHosts::new(path.clone());
        assert!(matches!(
            known.state("host", 22, "sha256:aaa"),
            HostKeyState::New
        ));
        known.remember("host", 22, "sha256:aaa").expect("remember");
        assert!(matches!(
            known.state("HOST", 22, "sha256:aaa"),
            HostKeyState::Ok
        ));
        let stored = std::fs::read(&path).expect("read file");
        assert!(String::from_utf8_lossy(&stored).contains("\"host:22\": \"sha256:aaa\""));
        known
            .remember("host", 22, "sha256:aaa")
            .expect("same fingerprint is not rewritten");
        assert_eq!(std::fs::read(&path).expect("read file"), stored);
        assert!(matches!(
            known.state("host", 22, "sha256:bbb"),
            HostKeyState::Changed
        ));
        assert_eq!(std::fs::read(&path).expect("read file"), stored);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn known_hosts_forget_removes_only_target_entry() {
        let dir = std::env::temp_dir().join(format!(
            "pwr-known-hosts-forget-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create dir");
        let path = dir.join("known.json");
        let mut known = KnownHosts::new(path.clone());
        known.remember("host", 22, "sha256:aaa").expect("remember");
        known
            .remember("other", 2222, "sha256:bbb")
            .expect("remember");
        known.forget("HOST", 22).expect("forget");
        assert!(matches!(
            known.state("host", 22, "sha256:aaa"),
            HostKeyState::New
        ));
        assert!(matches!(
            known.state("other", 2222, "sha256:bbb"),
            HostKeyState::Ok
        ));
        let stored = std::fs::read_to_string(&path).expect("read file");
        assert!(!stored.contains("host:22"));
        assert!(stored.contains("\"other:2222\": \"sha256:bbb\""));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn remote_command_wraps_login_shell_with_cd() {
        assert_eq!(
            remote_command("'/usr/bin/pi' 'rpc'", Some("/home/dev")),
            "cd '/home/dev' && '/usr/bin/pi' 'rpc'"
        );
        assert_eq!(remote_command("'/usr/bin/pi'", None), "'/usr/bin/pi'");
        let command = login_shell_command(&remote_command("pi", Some("/home/dev")));
        assert!(command.starts_with("bash -lic 'cd"));
        assert!(command.contains("/home/dev"));
        assert_eq!(
            login_shell_command(&remote_command("pi", None)),
            "bash -lic 'pi'"
        );
    }
}
