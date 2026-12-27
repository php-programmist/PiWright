use std::sync::Arc;
use std::time::SystemTime;

use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags};
use tokio::io::AsyncWriteExt;

use crate::files::{RemoteEntry, RemoteFs, RemoteMeta, RemoteBoxFuture};
use crate::pi::ssh::{with_channel, Auth, SshHandle, SshServer};
use crate::window_state::user_data_dir;

use super::service::{epoch_millis, RemoteDirEntry, RemoteStat, SftpOps};

pub struct RusshSftp {
    _handle: SshHandle,
    session: SftpSession,
}

pub async fn connect(server: SshServer, auth: Auth) -> Result<RusshSftp, String> {
    let known_hosts = user_data_dir().join("ssh-known-hosts.json");
    let (handle, channel) = with_channel(&server, auth, &known_hosts, |handle| {
        let handle = Arc::clone(handle);
        Box::pin(async move {
            let channel = handle
                .channel_open_session()
                .await
                .map_err(|error| format!("ssh channel open failed: {error}"))?;
            channel
                .request_subsystem(true, "sftp")
                .await
                .map_err(|error| format!("sftp subsystem failed: {error}"))?;
            Ok(channel)
        })
    })
    .await?;
    let session = SftpSession::new(channel.into_stream())
        .await
        .map_err(|error| format!("sftp init failed: {error}"))?;
    Ok(RusshSftp { _handle: handle, session })
}

pub(crate) async fn list_dir(
    server: SshServer,
    auth: Auth,
    path: &str,
) -> Result<Vec<(String, bool)>, String> {
    let mut sftp = connect(server, auth).await?;
    SftpOps::list_dir(&mut sftp, path).await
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

    async fn remove_tree(&mut self, path: &str) -> Result<(), String> {
        remove_tree(&self.session, path).await
    }

    async fn list_dir(&mut self, path: &str) -> Result<Vec<(String, bool)>, String> {
        let entries = self.session.read_dir(path).await.map_err(|error| error.to_string())?;
        Ok(entries
            .map(|entry| (entry.file_name().to_string(), entry.file_type().is_dir()))
            .collect())
    }

    async fn read_file(&mut self, path: &str) -> Result<Vec<u8>, String> {
        self.session.read(path).await.map_err(|error| error.to_string())
    }

    async fn file_size(&mut self, path: &str) -> Result<u64, String> {
        let meta = self.session.metadata(path).await.map_err(|error| error.to_string())?;
        Ok(meta.len())
    }

    async fn chmod(&mut self, path: &str, mode: u32) -> Result<(), String> {
        let attrs = FileAttributes { permissions: Some(mode), ..FileAttributes::default() };
        self.session.set_metadata(path, attrs).await.map_err(|error| error.to_string())
    }

    async fn rename(&mut self, from: &str, to: &str) -> Result<(), String> {
        self.session.rename(from, to).await.map_err(|error| error.to_string())
    }

    async fn stat(&mut self, path: &str) -> Result<RemoteStat, String> {
        let meta = self.session.metadata(path).await.map_err(|error| error.to_string())?;
        Ok(RemoteStat {
            is_dir: meta.is_dir(),
            size: meta.len(),
            mtime_ms: epoch_millis(meta.modified().unwrap_or(SystemTime::UNIX_EPOCH)),
            mode: meta.permissions.unwrap_or(0) & 0o7777,
        })
    }

    async fn read_dir_meta(&mut self, path: &str) -> Result<Vec<RemoteDirEntry>, String> {
        let entries = self.session.read_dir(path).await.map_err(|error| error.to_string())?;
        let mut out = Vec::new();
        for entry in entries {
            let meta = entry.metadata();
            out.push(RemoteDirEntry {
                name: entry.file_name().to_string(),
                is_dir: entry.file_type().is_dir(),
                is_symlink: entry.file_type().is_symlink(),
                size: meta.len(),
                mtime_ms: epoch_millis(meta.modified().unwrap_or(SystemTime::UNIX_EPOCH)),
            });
        }
        Ok(out)
    }

    async fn canonicalize(&mut self, path: &str) -> Result<String, String> {
        self.session.canonicalize(path).await.map(|path| path.to_string()).map_err(|error| error.to_string())
    }
}

impl RemoteFs for RusshSftp {
    fn metadata<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, RemoteMeta> {
        Box::pin(async move {
            let meta = self.session.metadata(path).await.map_err(|error| error.to_string())?;
            Ok(RemoteMeta {
                is_dir: meta.is_dir(),
                len: meta.len(),
                mtime: meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
            })
        })
    }

    fn list<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, Vec<RemoteEntry>> {
        Box::pin(async move {
            let entries = self.session.read_dir(path).await.map_err(|error| error.to_string())?;
            let mut items = Vec::new();
            for entry in entries {
                items.push(RemoteEntry {
                    name: entry.file_name().to_string(),
                    is_dir: entry.file_type().is_dir(),
                    len: entry.metadata().len(),
                });
            }
            Ok(items)
        })
    }

    fn read<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, Vec<u8>> {
        Box::pin(async move { self.session.read(path).await.map_err(|error| error.to_string()) })
    }

    fn write<'a>(&'a mut self, path: &'a str, bytes: &'a [u8]) -> RemoteBoxFuture<'a, ()> {
        Box::pin(async move { self.session.write(path, bytes).await.map_err(|error| error.to_string()) })
    }

    fn mkdir_p<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, ()> {
        Box::pin(async move { SftpOps::mkdir_p(self, path).await })
    }

    fn rename<'a>(&'a mut self, from: &'a str, to: &'a str) -> RemoteBoxFuture<'a, ()> {
        Box::pin(async move { self.session.rename(from, to).await.map_err(|error| error.to_string()) })
    }

    fn remove<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, ()> {
        Box::pin(async move { remove_tree(&self.session, path).await })
    }

    fn create_exclusive<'a>(&'a mut self, path: &'a str, bytes: &'a [u8]) -> RemoteBoxFuture<'a, bool> {
        Box::pin(async move {
            let mut file = match self
                .session
                .open_with_flags(path, OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE)
                .await
            {
                Ok(file) => file,
                Err(_) => return Ok(false),
            };
            if file.write_all(bytes).await.is_err() {
                return Ok(false);
            }
            Ok(file.close().await.is_ok())
        })
    }
}

fn remove_tree<'a>(session: &'a SftpSession, path: &'a str) -> RemoteBoxFuture<'a, ()> {
    Box::pin(async move {
        let meta = session.metadata(path).await.map_err(|error| error.to_string())?;
        if !meta.is_dir() {
            return session.remove_file(path).await.map_err(|error| error.to_string());
        }
        let entries = session.read_dir(path).await.map_err(|error| error.to_string())?;
        for entry in entries {
            let name = entry.file_name().to_string();
            let child = if path.ends_with('/') {
                format!("{path}{name}")
            } else {
                format!("{path}/{name}")
            };
            if entry.file_type().is_dir() {
                remove_tree(session, &child).await?;
            } else {
                session.remove_file(&child).await.map_err(|error| error.to_string())?;
            }
        }
        session.remove_dir(path).await.map_err(|error| error.to_string())
    })
}
