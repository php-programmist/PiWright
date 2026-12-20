use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use russh::client::{self, Handler};
use russh::keys::{load_secret_key, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{ChannelMsg, Error as RusshError};
use serde_json::Value;
use sha2::{Digest, Sha256};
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

pub struct SshServer {
    pub host: String,
    pub port: u16,
    pub user: String,
}

pub enum Auth {
    Password(String),
    Key {
        path: PathBuf,
        passphrase: Option<String>,
    },
}

pub struct SshIo {
    pub handle: client::Handle<HostKeyHandler>,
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

pub async fn connect_and_auth(
    server: &SshServer,
    auth: Auth,
    known_hosts_path: &Path,
) -> Result<client::Handle<HostKeyHandler>, String> {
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
    }
    Ok(handle)
}

pub async fn ssh_exec(
    server: &SshServer,
    auth: Auth,
    known_hosts_path: &Path,
    command: &str,
) -> Result<SshIo, String> {
    let handle = connect_and_auth(server, auth, known_hosts_path).await?;
    let mut channel = handle
        .channel_open_session()
        .await
        .map_err(|error| format!("ssh channel open failed: {error}"))?;
    channel
        .exec(false, command)
        .await
        .map_err(|error| format!("ssh exec failed: {error}"))?;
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

pub async fn ssh_exec_buffered(
    server: &SshServer,
    auth: Auth,
    known_hosts_path: &Path,
    command: &str,
    stdin: &[u8],
) -> Result<ExecResult, String> {
    let handle = connect_and_auth(server, auth, known_hosts_path).await?;
    let mut channel = handle
        .channel_open_session()
        .await
        .map_err(|error| format!("ssh channel open failed: {error}"))?;
    channel
        .exec(false, command)
        .await
        .map_err(|error| format!("ssh exec failed: {error}"))?;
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
    Ok(ExecResult {
        code: code.map(|value| value as i32).unwrap_or(-1),
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::{login_shell_command, remote_command, HostKeyState, KnownHosts};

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
