#![allow(dead_code)]

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use russh::keys::agent::client::AgentClient;
use russh::keys::agent::server::serve;
use russh::keys::PrivateKey;

fn shared_dir() -> PathBuf {
    std::env::temp_dir().join(format!("pwr-test-user-{}", std::process::id()))
}

pub fn isolate_user_data() {
    if std::env::var_os("PIWRIGHT_RUST_USER_DATA").is_none() {
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", shared_dir());
    }
}

pub fn restore_user_data() {
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", shared_dir());
}

pub struct FakeAgent {
    pub key: PrivateKey,
    pub endpoint: String,
}

struct CounterRng(AtomicU64);

impl russh::keys::ssh_key::rand_core::TryRng for CounterRng {
    type Error = std::convert::Infallible;
    fn try_next_u32(&mut self) -> Result<u32, Self::Error> {
        Ok(self.try_next_u64()? as u32)
    }
    fn try_next_u64(&mut self) -> Result<u64, Self::Error> {
        Ok(self.0.fetch_add(0x9E3779B97F4A7C15, Ordering::Relaxed))
    }
    fn try_fill_bytes(&mut self, dst: &mut [u8]) -> Result<(), Self::Error> {
        for chunk in dst.chunks_mut(8) {
            chunk.copy_from_slice(&self.try_next_u64()?.to_le_bytes()[..chunk.len()]);
        }
        Ok(())
    }
}

impl russh::keys::ssh_key::rand_core::TryCryptoRng for CounterRng {}

pub fn random_ed25519() -> PrivateKey {
    let mut rng = CounterRng(AtomicU64::new(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos() as u64,
    ));
    PrivateKey::random(&mut rng, russh::keys::Algorithm::Ed25519).expect("random key")
}

#[cfg(unix)]
pub async fn spawn_fake_agent(tag: &str) -> FakeAgent {
    let key = random_ed25519();
    let path = std::env::temp_dir().join(format!("pwr-agent-{tag}-{}.sock", std::process::id()));
    std::fs::remove_file(&path).ok();
    let listener = tokio::net::UnixListener::bind(&path).expect("agent bind");
    let stream = Box::pin(futures_util::stream::unfold(listener, |listener| async move {
        Some((listener.accept().await.map(|(stream, _)| stream), listener))
    }));
    tokio::spawn(async move {
        serve(stream, ()).await.ok();
    });
    let mut client = AgentClient::connect_uds(&path).await.expect("agent connect");
    client.add_identity(&key, &[]).await.expect("agent add identity");
    let endpoint = path.to_string_lossy().to_string();
    std::env::set_var("SSH_AUTH_SOCK", &endpoint);
    FakeAgent { key, endpoint }
}

#[cfg(windows)]
pub async fn spawn_fake_agent(tag: &str) -> FakeAgent {
    use tokio::net::windows::named_pipe::ServerOptions;
    let key = random_ed25519();
    let pipe = format!(r"\\.\pipe\piwright-test-agent-{}-{tag}", std::process::id());
    let first = ServerOptions::new().first_pipe_instance(true).create(&pipe).expect("agent pipe");
    let stream = Box::pin(futures_util::stream::unfold((first, pipe.clone()), |(server, pipe)| async move {
        server.connect().await.ok()?;
        let next = ServerOptions::new().create(&pipe).expect("agent pipe next");
        Some((Ok(server), (next, pipe)))
    }));
    tokio::spawn(async move {
        serve(stream, ()).await.ok();
    });
    let mut client = AgentClient::connect_named_pipe(&pipe).await.expect("agent connect");
    client.add_identity(&key, &[]).await.expect("agent add identity");
    std::env::set_var("PIWRIGHT_SSH_AGENT_PIPE", &pipe);
    FakeAgent { key, endpoint: pipe }
}

pub fn clear_fake_agent_env() {
    #[cfg(unix)]
    std::env::remove_var("SSH_AUTH_SOCK");
    #[cfg(windows)]
    std::env::remove_var("PIWRIGHT_SSH_AGENT_PIPE");
}
