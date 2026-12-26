use std::io::ErrorKind;
use std::path::Path;
use std::time::Duration;

use crate::files::{FileHub, RemoteEntry, RemoteFs};
use crate::git::exec::Project;

const RENAME_RETRY_MAX: usize = 20;

pub enum ProjectFs {
    Host,
    Ssh(Box<dyn RemoteFs>),
}

impl ProjectFs {
    pub async fn open(project: &Project, hub: &FileHub) -> Result<ProjectFs, String> {
        if project.kind == "ssh" {
            let server_id = project.server_id.clone().unwrap_or_default();
            if server_id.trim().is_empty() {
                return Err("SSH server is not set".to_string());
            }
            let fs = hub.remote_factory()(server_id).await?;
            return Ok(ProjectFs::Ssh(fs));
        }
        Ok(ProjectFs::Host)
    }

    pub fn is_remote(&self) -> bool {
        matches!(self, ProjectFs::Ssh(_))
    }

    pub fn join(&self, base: &str, name: &str) -> String {
        match self {
            ProjectFs::Host => Path::new(base).join(name).to_string_lossy().into_owned(),
            ProjectFs::Ssh(_) => {
                let base = base.trim_end_matches('/');
                if base.is_empty() {
                    format!("/{name}")
                } else {
                    format!("{base}/{name}")
                }
            }
        }
    }

    pub fn dirname(&self, path: &str) -> String {
        match self {
            ProjectFs::Host => Path::new(path)
                .parent()
                .map(|parent| parent.to_string_lossy().into_owned())
                .filter(|parent| !parent.is_empty())
                .unwrap_or_else(|| ".".to_string()),
            ProjectFs::Ssh(_) => posix_dirname(path),
        }
    }

    pub fn basename(&self, path: &str) -> String {
        match self {
            ProjectFs::Host => Path::new(path)
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_else(|| path.to_string()),
            ProjectFs::Ssh(_) => posix_basename(path),
        }
    }

    pub async fn read(&mut self, path: &str) -> Result<Vec<u8>, String> {
        match self {
            ProjectFs::Host => std::fs::read(path).map_err(|error| error.to_string()),
            ProjectFs::Ssh(fs) => fs.read(path).await,
        }
    }

    pub async fn read_text(&mut self, path: &str) -> Result<String, String> {
        let bytes = self.read(path).await?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    pub async fn write(&mut self, path: &str, data: &[u8]) -> Result<(), String> {
        match self {
            ProjectFs::Host => std::fs::write(path, data).map_err(|error| error.to_string()),
            ProjectFs::Ssh(fs) => fs.write(path, data).await,
        }
    }

    pub async fn mkdir_p(&mut self, path: &str) -> Result<(), String> {
        match self {
            ProjectFs::Host => std::fs::create_dir_all(path).map_err(|error| error.to_string()),
            ProjectFs::Ssh(fs) => fs.mkdir_p(path).await,
        }
    }

    pub async fn rename(&mut self, from: &str, to: &str) -> Result<(), String> {
        match self {
            ProjectFs::Host => std::fs::rename(from, to).map_err(|error| error.to_string()),
            ProjectFs::Ssh(fs) => fs.rename(from, to).await,
        }
    }

    pub async fn rename_overwrite(&mut self, from: &str, to: &str) -> Result<(), String> {
        match self {
            ProjectFs::Host => {
                for attempt in 0.. {
                    match std::fs::rename(from, to) {
                        Ok(()) => return Ok(()),
                        Err(error) => {
                            if error.kind() != ErrorKind::PermissionDenied
                                || attempt >= RENAME_RETRY_MAX - 1
                            {
                                return Err(error.to_string());
                            }
                            std::thread::sleep(Duration::from_millis(25 + attempt as u64 * 5));
                        }
                    }
                }
                unreachable!("rename loop returns")
            }
            ProjectFs::Ssh(fs) => {
                if fs.rename(from, to).await.is_ok() {
                    return Ok(());
                }
                let _ = fs.remove(to).await;
                fs.rename(from, to).await
            }
        }
    }

    pub async fn remove(&mut self, path: &str) -> Result<(), String> {
        match self {
            ProjectFs::Host => {
                let meta = std::fs::metadata(path).map_err(|error| error.to_string())?;
                if meta.is_dir() {
                    std::fs::remove_dir_all(path).map_err(|error| error.to_string())
                } else {
                    std::fs::remove_file(path).map_err(|error| error.to_string())
                }
            }
            ProjectFs::Ssh(fs) => fs.remove(path).await,
        }
    }

    pub async fn list(&mut self, path: &str) -> Result<Vec<RemoteEntry>, String> {
        match self {
            ProjectFs::Host => {
                let entries = std::fs::read_dir(path).map_err(|error| error.to_string())?;
                let mut items = Vec::new();
                for entry in entries {
                    let entry = entry.map_err(|error| error.to_string())?;
                    let meta = entry.metadata().ok();
                    items.push(RemoteEntry {
                        name: entry.file_name().to_string_lossy().into_owned(),
                        is_dir: meta.as_ref().map(|meta| meta.is_dir()).unwrap_or(false),
                        len: meta.as_ref().map(|meta| meta.len()).unwrap_or(0),
                    });
                }
                Ok(items)
            }
            ProjectFs::Ssh(fs) => fs.list(path).await,
        }
    }

    pub async fn exists(&mut self, path: &str) -> bool {
        match self {
            ProjectFs::Host => Path::new(path).exists(),
            ProjectFs::Ssh(fs) => fs.metadata(path).await.is_ok(),
        }
    }

    pub async fn modified(&mut self, path: &str) -> Option<std::time::SystemTime> {
        match self {
            ProjectFs::Host => std::fs::metadata(path).ok()?.modified().ok(),
            ProjectFs::Ssh(fs) => fs.metadata(path).await.ok().map(|meta| meta.mtime),
        }
    }

    pub async fn create_exclusive(&mut self, path: &str, data: &[u8]) -> bool {
        match self {
            ProjectFs::Host => {
                let mut file =
                    match std::fs::OpenOptions::new().write(true).create_new(true).open(path) {
                        Ok(file) => file,
                        Err(_) => return false,
                    };
                std::io::Write::write_all(&mut file, data).is_ok()
            }
            ProjectFs::Ssh(fs) => fs.create_exclusive(path, data).await.unwrap_or(false),
        }
    }
}

fn posix_dirname(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        return "/".to_string();
    }
    match trimmed.rfind('/') {
        Some(0) => "/".to_string(),
        Some(index) => trimmed[..index].to_string(),
        None => ".".to_string(),
    }
}

fn posix_basename(path: &str) -> String {
    path.split('/').filter(|segment| !segment.is_empty()).last().unwrap_or(path).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::{RemoteBoxFuture, RemoteMeta};
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};
    use std::time::SystemTime;

    struct MemNode {
        bytes: Option<Vec<u8>>,
        is_dir: bool,
        mtime: SystemTime,
    }

    struct MemFs {
        tree: Arc<Mutex<HashMap<String, MemNode>>>,
    }

    impl MemFs {
        fn new() -> MemFs {
            let mut nodes = HashMap::new();
            nodes.insert(
                "/srv".to_string(),
                MemNode { bytes: None, is_dir: true, mtime: SystemTime::now() },
            );
            MemFs { tree: Arc::new(Mutex::new(nodes)) }
        }
    }

    fn parent_of(path: &str) -> Option<String> {
        let trimmed = path.trim_end_matches('/');
        let index = trimmed.rfind('/')?;
        if index == 0 {
            Some("/".to_string())
        } else {
            Some(trimmed[..index].to_string())
        }
    }

    fn ensure_dir(nodes: &mut HashMap<String, MemNode>, path: &str) {
        let mut current = String::new();
        for segment in path.split('/') {
            if segment.is_empty() {
                continue;
            }
            current.push('/');
            current.push_str(segment);
            nodes.entry(current.clone()).or_insert_with(|| MemNode {
                bytes: None,
                is_dir: true,
                mtime: SystemTime::now(),
            });
        }
    }

    impl RemoteFs for MemFs {
        fn metadata<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, RemoteMeta> {
            let tree = Arc::clone(&self.tree);
            let path = path.to_string();
            Box::pin(async move {
                let nodes = tree.lock().expect("tree");
                let node = nodes.get(&path).ok_or_else(|| format!("no such file: {path}"))?;
                Ok(RemoteMeta {
                    is_dir: node.is_dir,
                    len: node.bytes.as_ref().map(|bytes| bytes.len() as u64).unwrap_or(0),
                    mtime: node.mtime,
                })
            })
        }

        fn list<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, Vec<RemoteEntry>> {
            let tree = Arc::clone(&self.tree);
            let path = path.to_string();
            Box::pin(async move {
                let nodes = tree.lock().expect("tree");
                let node = nodes.get(&path).ok_or_else(|| format!("no such file: {path}"))?;
                if !node.is_dir {
                    return Err(format!("not a directory: {path}"));
                }
                let prefix = if path.ends_with('/') { path.clone() } else { format!("{path}/") };
                let mut items = Vec::new();
                for (key, node) in nodes.iter() {
                    if let Some(name) = key.strip_prefix(&prefix) {
                        if name.is_empty() || name.contains('/') {
                            continue;
                        }
                        items.push(RemoteEntry {
                            name: name.to_string(),
                            is_dir: node.is_dir,
                            len: node.bytes.as_ref().map(|bytes| bytes.len() as u64).unwrap_or(0),
                        });
                    }
                }
                Ok(items)
            })
        }

        fn read<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, Vec<u8>> {
            let tree = Arc::clone(&self.tree);
            let path = path.to_string();
            Box::pin(async move {
                let nodes = tree.lock().expect("tree");
                let node = nodes.get(&path).ok_or_else(|| format!("no such file: {path}"))?;
                match &node.bytes {
                    Some(bytes) => Ok(bytes.clone()),
                    None => Err(format!("is a directory: {path}")),
                }
            })
        }

        fn write<'a>(&'a mut self, path: &'a str, bytes: &'a [u8]) -> RemoteBoxFuture<'a, ()> {
            let tree = Arc::clone(&self.tree);
            let path = path.to_string();
            let bytes = bytes.to_vec();
            Box::pin(async move {
                let mut nodes = tree.lock().expect("tree");
                if let Some(parent) = parent_of(&path) {
                    ensure_dir(&mut nodes, &parent);
                }
                nodes.insert(
                    path,
                    MemNode { bytes: Some(bytes), is_dir: false, mtime: SystemTime::now() },
                );
                Ok(())
            })
        }

        fn mkdir_p<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, ()> {
            let tree = Arc::clone(&self.tree);
            let path = path.to_string();
            Box::pin(async move {
                let mut nodes = tree.lock().expect("tree");
                ensure_dir(&mut nodes, &path);
                Ok(())
            })
        }

        fn rename<'a>(&'a mut self, from: &'a str, to: &'a str) -> RemoteBoxFuture<'a, ()> {
            let tree = Arc::clone(&self.tree);
            let from = from.to_string();
            let to = to.to_string();
            Box::pin(async move {
                let mut nodes = tree.lock().expect("tree");
                let node = nodes.remove(&from).ok_or_else(|| format!("no such file: {from}"))?;
                if let Some(parent) = parent_of(&to) {
                    ensure_dir(&mut nodes, &parent);
                }
                nodes.insert(to, MemNode { mtime: SystemTime::now(), ..node });
                Ok(())
            })
        }

        fn remove<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, ()> {
            let tree = Arc::clone(&self.tree);
            let path = path.to_string();
            Box::pin(async move {
                let mut nodes = tree.lock().expect("tree");
                let node = nodes.get(&path).ok_or_else(|| format!("no such file: {path}"))?;
                if node.is_dir {
                    let prefix = if path.ends_with('/') { path.clone() } else { format!("{path}/") };
                    nodes.retain(|key, _| !key.starts_with(&prefix));
                }
                nodes.remove(&path);
                Ok(())
            })
        }

        fn create_exclusive<'a>(
            &'a mut self,
            path: &'a str,
            bytes: &'a [u8],
        ) -> RemoteBoxFuture<'a, bool> {
            let tree = Arc::clone(&self.tree);
            let path = path.to_string();
            let bytes = bytes.to_vec();
            Box::pin(async move {
                let mut nodes = tree.lock().expect("tree");
                if nodes.contains_key(&path) {
                    return Ok(false);
                }
                if let Some(parent) = parent_of(&path) {
                    ensure_dir(&mut nodes, &parent);
                }
                nodes.insert(
                    path,
                    MemNode { bytes: Some(bytes), is_dir: false, mtime: SystemTime::now() },
                );
                Ok(true)
            })
        }
    }

    fn ssh_fs() -> ProjectFs {
        ProjectFs::Ssh(Box::new(MemFs::new()))
    }

    #[test]
    fn host_path_ops() {
        let fs = ProjectFs::Host;
        assert!(!fs.is_remote());
        assert_eq!(fs.join("/a/b", "c.txt"), Path::new("/a/b").join("c.txt").to_string_lossy());
        assert_eq!(fs.dirname("/a/b/c.txt"), Path::new("/a/b/c.txt").parent().unwrap().to_string_lossy());
        assert_eq!(fs.dirname("c.txt"), ".");
        assert_eq!(fs.basename("/a/b/c.txt"), "c.txt");
        assert_eq!(fs.basename("c.txt"), "c.txt");
    }

    #[test]
    fn ssh_path_ops() {
        let fs = ssh_fs();
        assert!(fs.is_remote());
        assert_eq!(fs.join("/a/b", "c.txt"), "/a/b/c.txt");
        assert_eq!(fs.join("/", "c.txt"), "/c.txt");
        assert_eq!(fs.dirname("/a/b"), "/a");
        assert_eq!(fs.dirname("/a"), "/");
        assert_eq!(fs.dirname("a"), ".");
        assert_eq!(fs.basename("/a/b"), "b");
        assert_eq!(fs.basename("/a/b/"), "b");
        assert_eq!(fs.basename("/"), "/");
    }

    #[tokio::test]
    async fn ssh_roundtrip() {
        let mut fs = ssh_fs();
        fs.write("/srv/a.txt", b"hello").await.unwrap();
        assert_eq!(fs.read_text("/srv/a.txt").await.unwrap(), "hello");
        assert!(fs.modified("/srv/a.txt").await.is_some());

        fs.mkdir_p("/srv/sub/deep").await.unwrap();
        assert!(fs.exists("/srv/sub/deep").await);
        assert!(!fs.exists("/srv/missing").await);

        assert!(fs.create_exclusive("/srv/new.txt", b"one").await);
        assert!(!fs.create_exclusive("/srv/new.txt", b"two").await);
        assert_eq!(fs.read_text("/srv/new.txt").await.unwrap(), "one");

        fs.write("/srv/target.txt", b"old").await.unwrap();
        fs.write("/srv/source.txt", b"new").await.unwrap();
        fs.rename_overwrite("/srv/source.txt", "/srv/target.txt").await.unwrap();
        assert_eq!(fs.read_text("/srv/target.txt").await.unwrap(), "new");

        let mut entries = fs.list("/srv").await.unwrap();
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        let dir = entries.iter().find(|entry| entry.name == "sub").expect("sub entry");
        assert!(dir.is_dir);
        let file = entries.iter().find(|entry| entry.name == "a.txt").expect("a.txt entry");
        assert!(!file.is_dir);
        assert_eq!(file.len, 5);

        fs.remove("/srv/a.txt").await.unwrap();
        assert!(!fs.exists("/srv/a.txt").await);
    }

    #[tokio::test]
    async fn host_roundtrip() {
        let root = std::env::temp_dir().join(format!("pwr-project-fs-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let mut fs = ProjectFs::Host;
        let base = root.to_string_lossy().into_owned();

        let file = fs.join(&base, "a.txt");
        fs.write(&file, b"hello").await.unwrap();
        assert_eq!(fs.read_text(&file).await.unwrap(), "hello");
        assert!(fs.modified(&file).await.is_some());

        let dir = fs.join(&base, "sub/deep");
        fs.mkdir_p(&dir).await.unwrap();
        assert!(fs.exists(&dir).await);
        assert!(!fs.exists(&fs.join(&base, "missing")).await);

        let exclusive = fs.join(&base, "new.txt");
        assert!(fs.create_exclusive(&exclusive, b"one").await);
        assert!(!fs.create_exclusive(&exclusive, b"two").await);
        assert_eq!(fs.read_text(&exclusive).await.unwrap(), "one");

        let target = fs.join(&base, "target.txt");
        let source = fs.join(&base, "source.txt");
        fs.write(&target, b"old").await.unwrap();
        fs.write(&source, b"new").await.unwrap();
        fs.rename_overwrite(&source, &target).await.unwrap();
        assert_eq!(fs.read_text(&target).await.unwrap(), "new");

        let mut entries = fs.list(&base).await.unwrap();
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        let sub = entries.iter().find(|entry| entry.name == "sub").expect("sub entry");
        assert!(sub.is_dir);
        let a = entries.iter().find(|entry| entry.name == "a.txt").expect("a.txt entry");
        assert!(!a.is_dir);
        assert_eq!(a.len, 5);

        fs.remove(&file).await.unwrap();
        assert!(!fs.exists(&file).await);
        fs.remove(&dir).await.unwrap();
        assert!(!fs.exists(&dir).await);

        let _ = std::fs::remove_dir_all(&root);
    }
}
