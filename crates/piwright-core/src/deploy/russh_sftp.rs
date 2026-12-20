use russh::client;
use russh_sftp::client::SftpSession;

use crate::pi::ssh::{connect_and_auth, Auth, HostKeyHandler, SshServer};
use crate::window_state::user_data_dir;

use super::service::SftpOps;

pub struct RusshSftp {
    _handle: client::Handle<HostKeyHandler>,
    session: SftpSession,
}

pub async fn connect(server: SshServer, auth: Auth) -> Result<RusshSftp, String> {
    let known_hosts = user_data_dir().join("ssh-known-hosts.json");
    let handle = connect_and_auth(&server, auth, &known_hosts).await?;
    let channel = handle
        .channel_open_session()
        .await
        .map_err(|error| format!("ssh channel open failed: {error}"))?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|error| format!("sftp subsystem failed: {error}"))?;
    let session = SftpSession::new(channel.into_stream())
        .await
        .map_err(|error| format!("sftp init failed: {error}"))?;
    Ok(RusshSftp { _handle: handle, session })
}

impl SftpOps for RusshSftp {
    async fn is_dir(&mut self, path: &str) -> Result<bool, String> {
        let meta = self.session.symlink_metadata(path).await.map_err(|error| error.to_string())?;
        Ok(meta.is_dir())
    }

    async fn mkdir_p(&mut self, path: &str) -> Result<(), String> {
        let mut current = String::new();
        for part in path.split('/').filter(|part| !part.is_empty()) {
            if current.is_empty() && path.starts_with('/') {
                current.push('/');
            } else if !current.is_empty() && !current.ends_with('/') {
                current.push('/');
            }
            current.push_str(part);
            match self.session.symlink_metadata(&current).await {
                Ok(meta) if meta.is_dir() => continue,
                Ok(_) => return Err(format!("not a directory: {current}")),
                Err(_) => {
                    self.session.create_dir(&current).await.map_err(|error| error.to_string())?;
                }
            }
        }
        Ok(())
    }

    async fn put(&mut self, path: &str, bytes: &[u8]) -> Result<(), String> {
        self.session.write(path, bytes).await.map_err(|error| error.to_string())
    }

    async fn remove(&mut self, path: &str) -> Result<(), String> {
        self.session.remove_file(path).await.map_err(|error| error.to_string())
    }
}
