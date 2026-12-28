use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use base64::Engine;
use serde_json::{json, Value};
use tokio::sync::broadcast;

use super::content_search;
use super::{
    body_result, changed, dir_of, emit_changed, kind_of, FileHub, BINARY_PLACEHOLDER, LARGE_PLACEHOLDER,
    MAX_IMAGE_BYTES, MAX_READ_BYTES, MAX_SEARCH_FILES, OUTSIDE_PROJECT, POLL_INTERVAL_MS, POLL_SLICE_MS,
    SEARCH_SKIP_DIRS,
};
use crate::deploy::{connect_sftp, lookup_server, parent_posix, resolve_auth};
use crate::rpc::frames::ServerFrame;
use crate::secrets;
use crate::settings;

pub type RemoteBoxFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>;

pub struct RemoteMeta {
    pub is_dir: bool,
    pub len: u64,
    pub mtime: SystemTime,
}

pub struct RemoteEntry {
    pub name: String,
    pub is_dir: bool,
    pub len: u64,
}

pub trait RemoteFs: Send {
    fn metadata<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, RemoteMeta>;
    fn list<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, Vec<RemoteEntry>>;
    fn read<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, Vec<u8>>;
    fn write<'a>(&'a mut self, path: &'a str, bytes: &'a [u8]) -> RemoteBoxFuture<'a, ()>;
    fn mkdir_p<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, ()>;
    fn rename<'a>(&'a mut self, from: &'a str, to: &'a str) -> RemoteBoxFuture<'a, ()>;
    fn remove<'a>(&'a mut self, path: &'a str) -> RemoteBoxFuture<'a, ()>;
    fn create_exclusive<'a>(&'a mut self, path: &'a str, bytes: &'a [u8]) -> RemoteBoxFuture<'a, bool>;
}

pub type RemoteFactory =
    Arc<dyn Fn(String) -> RemoteBoxFuture<'static, Box<dyn RemoteFs>> + Send + Sync>;

pub fn production_factory() -> RemoteFactory {
    Arc::new(|server_id: String| -> RemoteBoxFuture<'static, Box<dyn RemoteFs>> {
        Box::pin(async move {
            let settings = settings::get();
            let cfg = lookup_server(&settings, &server_id)
                .ok_or_else(|| "SSH server not found in settings".to_string())?;
            let auth = resolve_auth(&cfg, secrets::ssh_secret)?;
            let sftp = connect_sftp(
                crate::pi::ssh::SshServer {
                    host: cfg.host.clone(),
                    port: cfg.port,
                    user: cfg.user.clone(),
                },
                auth,
            )
            .await?;
            Ok(Box::new(sftp) as Box<dyn RemoteFs>)
        })
    })
}

fn ssh_inside(root: &str, rel: &str) -> Result<String, String> {
    if rel.contains('\\') || rel.starts_with('/') {
        return Err(OUTSIDE_PROJECT.to_string());
    }
    let mut stack: Vec<&str> = Vec::new();
    for segment in rel.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                if stack.pop().is_none() {
                    return Err(OUTSIDE_PROJECT.to_string());
                }
            }
            part => stack.push(part),
        }
    }
    let mut path = root.trim_end_matches('/').to_string();
    if path.is_empty() {
        path = "/".to_string();
    }
    for part in stack {
        if path == "/" {
            path.push_str(part);
        } else {
            path.push('/');
            path.push_str(part);
        }
    }
    Ok(path)
}

pub async fn invoke_ssh(channel: &str, id: u64, args: &[Value], hub: &FileHub) -> Option<ServerFrame> {
    if kind_of(args) != Some("ssh") {
        return None;
    }
    let server_id = args
        .first()
        .and_then(|project| project.get("serverId"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    match channel {
        "files:list" => Some(list(id, args, hub, server_id).await),
        "files:search" => Some(search(id, args, hub, server_id).await),
        "files:content-search" => Some(content_search(id, args, hub, server_id).await),
        "files:read" => Some(read(id, args, hub, server_id).await),
        "files:read-image" => Some(read_image(id, args, hub, server_id).await),
        "files:write" => Some(write(id, args, hub, server_id).await),
        "files:rename" => Some(rename(id, args, hub, server_id).await),
        "files:move" => Some(move_(id, args, hub, server_id).await),
        "files:delete" => Some(delete(id, args, hub, server_id).await),
        "files:delete-many" => Some(delete_many(id, args, hub, server_id).await),
        "files:mkdir" => Some(mkdir(id, args, hub, server_id).await),
        "files:watch" => Some(hub.watch(id, args)),
        _ => None,
    }
}

async fn open(hub: &FileHub, server_id: &str) -> Result<Box<dyn RemoteFs>, String> {
    hub.remote_factory()(server_id.to_string()).await
}

async fn list(id: u64, args: &[Value], hub: &FileHub, server_id: String) -> ServerFrame {
    let dir = match dir_of(args) {
        Some(dir) => dir,
        None => return body_result(id, json!({ "ok": false, "error": "missing dir", "entries": [] })),
    };
    let rel = match args.get(1).and_then(Value::as_str) {
        Some(rel) => rel,
        None => return body_result(id, json!({ "ok": false, "error": "missing dir", "entries": [] })),
    };
    let root = match ssh_inside(dir, rel) {
        Ok(root) => root,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error, "entries": [] })),
    };
    let mut fs = match open(hub, &server_id).await {
        Ok(fs) => fs,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error, "entries": [] })),
    };
    let listed = match fs.list(&root).await {
        Ok(listed) => listed,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error, "entries": [] })),
    };
    let mut items: Vec<(String, bool)> = listed
        .into_iter()
        .filter(|entry| entry.name != ".git")
        .map(|entry| (entry.name, entry.is_dir))
        .collect();
    items.sort_by(|a, b| match (a.1, b.1) {
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        _ => a.0.cmp(&b.0),
    });
    let ignored = super::ignored_names(args, rel, &items).await;
    let entries: Vec<Value> = items
        .into_iter()
        .map(|(name, is_dir)| {
            json!({
                "name": name,
                "kind": if is_dir { "dir" } else { "file" },
                "ignored": ignored.contains(&name),
            })
        })
        .collect();
    body_result(id, json!({ "ok": true, "error": null, "entries": entries }))
}

async fn read(id: u64, args: &[Value], hub: &FileHub, server_id: String) -> ServerFrame {
    let dir = match dir_of(args) {
        Some(dir) => dir,
        None => return body_result(id, json!({ "ok": false, "error": "missing dir", "content": "" })),
    };
    let rel = match args.get(1).and_then(Value::as_str) {
        Some(rel) => rel,
        None => return body_result(id, json!({ "ok": false, "error": "missing path", "content": "" })),
    };
    let path = match ssh_inside(dir, rel) {
        Ok(path) => path,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error, "content": "" })),
    };
    let mut fs = match open(hub, &server_id).await {
        Ok(fs) => fs,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error, "content": "" })),
    };
    let meta = match fs.metadata(&path).await {
        Ok(meta) => meta,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error, "content": "" })),
    };
    if meta.is_dir {
        return body_result(id, json!({ "ok": false, "error": "Not a regular file", "content": "" }));
    }
    if meta.len > MAX_READ_BYTES {
        return body_result(id, json!({ "ok": true, "error": null, "content": LARGE_PLACEHOLDER }));
    }
    match fs.read(&path).await {
        Ok(bytes) => {
            let content = if bytes.contains(&0) {
                BINARY_PLACEHOLDER.to_string()
            } else {
                String::from_utf8_lossy(&bytes).into_owned()
            };
            body_result(id, json!({ "ok": true, "error": null, "content": content }))
        }
        Err(error) => body_result(id, json!({ "ok": false, "error": error, "content": "" })),
    }
}

async fn read_image(id: u64, args: &[Value], hub: &FileHub, server_id: String) -> ServerFrame {
    let dir = match dir_of(args) {
        Some(dir) => dir,
        None => return body_result(id, json!({ "ok": false, "error": "missing dir", "dataUrl": "" })),
    };
    let rel = match args.get(1).and_then(Value::as_str) {
        Some(rel) => rel,
        None => return body_result(id, json!({ "ok": false, "error": "missing path", "dataUrl": "" })),
    };
    let extension = match rel.rfind('.') {
        Some(index) => &rel[index + 1..],
        None => rel,
    };
    let mime = match extension.to_ascii_lowercase().as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        _ => return body_result(id, json!({ "ok": false, "error": "Not an image file", "dataUrl": "" })),
    };
    let path = match ssh_inside(dir, rel) {
        Ok(path) => path,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error, "dataUrl": "" })),
    };
    let mut fs = match open(hub, &server_id).await {
        Ok(fs) => fs,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error, "dataUrl": "" })),
    };
    let meta = match fs.metadata(&path).await {
        Ok(meta) => meta,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error, "dataUrl": "" })),
    };
    if meta.is_dir {
        return body_result(id, json!({ "ok": false, "error": "Not a regular file", "dataUrl": "" }));
    }
    if meta.len > MAX_IMAGE_BYTES {
        return body_result(id, json!({ "ok": false, "error": "Image too large to display", "dataUrl": "" }));
    }
    match fs.read(&path).await {
        Ok(bytes) => {
            let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
            body_result(
                id,
                json!({ "ok": true, "error": null, "dataUrl": format!("data:{mime};base64,{data}") }),
            )
        }
        Err(error) => body_result(id, json!({ "ok": false, "error": error, "dataUrl": "" })),
    }
}

async fn write(id: u64, args: &[Value], hub: &FileHub, server_id: String) -> ServerFrame {
    let dir = match dir_of(args) {
        Some(dir) => dir,
        None => return body_result(id, json!({ "ok": false, "error": "missing dir" })),
    };
    let rel = match args.get(1).and_then(Value::as_str) {
        Some(rel) => rel,
        None => return body_result(id, json!({ "ok": false, "error": "missing path" })),
    };
    let content = match args.get(2).and_then(Value::as_str) {
        Some(content) => content,
        None => return body_result(id, json!({ "ok": false, "error": "Invalid request" })),
    };
    let path = match ssh_inside(dir, rel) {
        Ok(path) => path,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error })),
    };
    let mut fs = match open(hub, &server_id).await {
        Ok(fs) => fs,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error })),
    };
    if let Some(parent) = parent_posix(&path) {
        if let Err(error) = fs.mkdir_p(parent).await {
            return body_result(id, json!({ "ok": false, "error": error }));
        }
    }
    match fs.write(&path, content.as_bytes()).await {
        Ok(()) => body_result(id, json!({ "ok": true, "error": null })),
        Err(error) => body_result(id, json!({ "ok": false, "error": error })),
    }
}

async fn rename(id: u64, args: &[Value], hub: &FileHub, server_id: String) -> ServerFrame {
    let dir = match dir_of(args) {
        Some(dir) => dir,
        None => return body_result(id, json!({ "ok": false, "error": "missing dir" })),
    };
    let rel = match args.get(1).and_then(Value::as_str) {
        Some(rel) => rel,
        None => return body_result(id, json!({ "ok": false, "error": "missing path" })),
    };
    let new_name = match args.get(2).and_then(Value::as_str) {
        Some(new_name) => new_name,
        None => return body_result(id, json!({ "ok": false, "error": "missing name" })),
    };
    if new_name.is_empty() || new_name == "." || new_name == ".." || new_name.contains('/') || new_name.contains('\\') {
        return body_result(id, json!({ "ok": false, "error": "Invalid name" }));
    }
    let path = match ssh_inside(dir, rel) {
        Ok(path) => path,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error })),
    };
    let target = match parent_posix(&path) {
        Some(parent) => {
            if parent == "/" {
                format!("/{new_name}")
            } else {
                format!("{parent}/{new_name}")
            }
        }
        None => return body_result(id, json!({ "ok": false, "error": OUTSIDE_PROJECT })),
    };
    if target != path {
        let mut fs = match open(hub, &server_id).await {
            Ok(fs) => fs,
            Err(error) => return body_result(id, json!({ "ok": false, "error": error })),
        };
        if fs.metadata(&target).await.is_ok() {
            return body_result(id, json!({ "ok": false, "error": "Target already exists" }));
        }
        if let Err(error) = fs.rename(&path, &target).await {
            return body_result(id, json!({ "ok": false, "error": error }));
        }
    }
    body_result(id, json!({ "ok": true, "error": null }))
}

async fn move_(id: u64, args: &[Value], hub: &FileHub, server_id: String) -> ServerFrame {
    let dir = match dir_of(args) {
        Some(dir) => dir,
        None => return body_result(id, json!({ "ok": false, "error": "missing dir" })),
    };
    let rel = match args.get(1).and_then(Value::as_str) {
        Some(rel) => rel,
        None => return body_result(id, json!({ "ok": false, "error": "missing path" })),
    };
    let new_parent = match args.get(2).and_then(Value::as_str) {
        Some(new_parent) => new_parent,
        None => return body_result(id, json!({ "ok": false, "error": "Invalid request" })),
    };
    if rel.is_empty() || rel == "." || rel == ".." {
        return body_result(id, json!({ "ok": false, "error": "Invalid path" }));
    }
    if !new_parent.is_empty()
        && new_parent
            .split('/')
            .any(|segment| segment.is_empty() || segment == "." || segment == ".." || segment.contains('\\'))
    {
        return body_result(id, json!({ "ok": false, "error": "Invalid path" }));
    }
    let name = &rel[rel.rfind('/').map(|index| index + 1).unwrap_or(0)..];
    let target_rel = if new_parent.is_empty() {
        name.to_string()
    } else {
        format!("{new_parent}/{name}")
    };
    if target_rel == rel {
        return body_result(id, json!({ "ok": true, "error": null }));
    }
    if target_rel.starts_with(&format!("{rel}/")) {
        return body_result(id, json!({ "ok": false, "error": "Cannot move a folder into itself" }));
    }
    let path = match ssh_inside(dir, rel) {
        Ok(path) => path,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error })),
    };
    let target = match ssh_inside(dir, &target_rel) {
        Ok(target) => target,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error })),
    };
    let mut fs = match open(hub, &server_id).await {
        Ok(fs) => fs,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error })),
    };
    if fs.metadata(&target).await.is_ok() {
        return body_result(id, json!({ "ok": false, "error": "Target already exists" }));
    }
    if let Err(error) = fs.rename(&path, &target).await {
        return body_result(id, json!({ "ok": false, "error": error }));
    }
    body_result(id, json!({ "ok": true, "error": null }))
}

async fn delete(id: u64, args: &[Value], hub: &FileHub, server_id: String) -> ServerFrame {
    body_result(id, delete_body(args, hub, &server_id).await)
}

async fn delete_body(args: &[Value], hub: &FileHub, server_id: &str) -> Value {
    let dir = match dir_of(args) {
        Some(dir) => dir,
        None => return json!({ "ok": false, "error": "missing dir" }),
    };
    let rel = match args.get(1).and_then(Value::as_str) {
        Some(rel) => rel,
        None => return json!({ "ok": false, "error": "missing path" }),
    };
    if rel.is_empty() || rel == "." || rel == ".." {
        return json!({ "ok": false, "error": "Invalid path" });
    }
    let path = match ssh_inside(dir, rel) {
        Ok(path) => path,
        Err(error) => return json!({ "ok": false, "error": error }),
    };
    let mut fs = match open(hub, server_id).await {
        Ok(fs) => fs,
        Err(error) => return json!({ "ok": false, "error": error }),
    };
    match fs.remove(&path).await {
        Ok(()) => json!({ "ok": true, "error": null }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

async fn delete_many(id: u64, args: &[Value], hub: &FileHub, server_id: String) -> ServerFrame {
    let paths = match args.get(1).and_then(Value::as_array) {
        Some(paths) => paths,
        None => return body_result(id, json!({ "ok": false, "error": "Invalid request" })),
    };
    for item in paths {
        let rel = match item.as_str() {
            Some(rel) => rel,
            None => return body_result(id, json!({ "ok": false, "error": "Invalid path" })),
        };
        let body = delete_body(&args_with_rel(args, rel), hub, &server_id).await;
        if body.get("ok").and_then(Value::as_bool) != Some(true) {
            return body_result(id, body);
        }
    }
    body_result(id, json!({ "ok": true, "error": null }))
}

fn args_with_rel(args: &[Value], rel: &str) -> Vec<Value> {
    let mut copied = args.to_vec();
    if copied.len() < 2 {
        copied.push(Value::Null);
    }
    copied[1] = json!(rel);
    copied
}

async fn mkdir(id: u64, args: &[Value], hub: &FileHub, server_id: String) -> ServerFrame {
    let dir = match dir_of(args) {
        Some(dir) => dir,
        None => return body_result(id, json!({ "ok": false, "error": "missing dir" })),
    };
    let rel = match args.get(1).and_then(Value::as_str) {
        Some(rel) => rel,
        None => return body_result(id, json!({ "ok": false, "error": "missing path" })),
    };
    if rel.is_empty()
        || rel
            .split('/')
            .any(|segment| segment.is_empty() || segment == "." || segment == ".." || segment.contains('\\'))
    {
        return body_result(id, json!({ "ok": false, "error": "Invalid name" }));
    }
    let path = match ssh_inside(dir, rel) {
        Ok(path) => path,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error })),
    };
    let mut fs = match open(hub, &server_id).await {
        Ok(fs) => fs,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error })),
    };
    match fs.mkdir_p(&path).await {
        Ok(()) => body_result(id, json!({ "ok": true, "error": null })),
        Err(error) => body_result(id, json!({ "ok": false, "error": error })),
    }
}

async fn search(id: u64, args: &[Value], hub: &FileHub, server_id: String) -> ServerFrame {
    let dir = match dir_of(args) {
        Some(dir) => dir,
        None => return body_result(id, json!({ "ok": false, "error": "missing dir", "files": [] })),
    };
    let mut fs = match open(hub, &server_id).await {
        Ok(fs) => fs,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error, "files": [] })),
    };
    let mut files = Vec::new();
    walk_ssh(&mut fs, dir, "", &mut files).await;
    files.sort();
    body_result(id, json!({ "ok": true, "error": null, "files": files }))
}

fn walk_ssh<'a>(
    fs: &'a mut Box<dyn RemoteFs>,
    root: &'a str,
    rel: &'a str,
    files: &'a mut Vec<String>,
) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
    Box::pin(async move {
        if files.len() >= MAX_SEARCH_FILES {
            return;
        }
        let directory = if rel.is_empty() {
            root.to_string()
        } else {
            format!("{root}/{rel}")
        };
        let entries = match fs.list(&directory).await {
            Ok(entries) => entries,
            Err(_) => return,
        };
        for entry in entries {
            if files.len() >= MAX_SEARCH_FILES {
                return;
            }
            let child_rel = if rel.is_empty() {
                entry.name.clone()
            } else {
                format!("{rel}/{}", entry.name)
            };
            if entry.is_dir {
                if entry.name.starts_with('.') || SEARCH_SKIP_DIRS.contains(&entry.name.as_str()) {
                    continue;
                }
                walk_ssh(fs, root, &child_rel, files).await;
            } else {
                files.push(child_rel);
            }
        }
    })
}

async fn content_search(id: u64, args: &[Value], hub: &FileHub, server_id: String) -> ServerFrame {
    if let Some(frame) = content_search::remote_search(id, args).await {
        return frame;
    }
    let dir = match dir_of(args) {
        Some(dir) => dir,
        None => return body_result(id, json!({ "ok": false, "error": "missing dir", "hits": [], "truncated": false })),
    };
    let query = match args.get(1).and_then(Value::as_object) {
        Some(query) => query,
        None => return body_result(id, json!({ "ok": false, "error": "Invalid request", "hits": [], "truncated": false })),
    };
    let prepared = content_search::prepare(
        query.get("text").and_then(Value::as_str).unwrap_or(""),
        query.get("matchCase").and_then(Value::as_bool).unwrap_or(false),
        query.get("wholeWord").and_then(Value::as_bool).unwrap_or(false),
        query.get("regex").and_then(Value::as_bool).unwrap_or(false),
        query.get("fileMask").and_then(Value::as_str).unwrap_or(""),
    );
    let (re, file_mask) = match prepared {
        content_search::PreparedQuery::Empty => {
            return body_result(id, json!({ "ok": true, "error": null, "hits": [], "truncated": false }));
        }
        content_search::PreparedQuery::TooLong => {
            return body_result(id, json!({ "ok": false, "error": "Query is too long", "hits": [], "truncated": false }));
        }
        content_search::PreparedQuery::BadRegex(error) => {
            return body_result(id, json!({ "ok": false, "error": error, "hits": [], "truncated": false }));
        }
        content_search::PreparedQuery::Ready { re, file_mask } => (re, file_mask),
    };
    let mut fs = match open(hub, &server_id).await {
        Ok(fs) => fs,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error, "hits": [], "truncated": false })),
    };
    let mut state = ContentWalk {
        hits: Vec::new(),
        files_scanned: 0,
        truncated: false,
        started: Instant::now(),
    };
    state.walk(&mut fs, dir, "", &re, &file_mask).await;
    body_result(
        id,
        json!({ "ok": true, "error": null, "hits": state.hits, "truncated": state.truncated }),
    )
}

struct ContentWalk {
    hits: Vec<Value>,
    files_scanned: usize,
    truncated: bool,
    started: Instant,
}

impl ContentWalk {
    fn over_budget(&self) -> bool {
        self.started.elapsed().as_millis() > content_search::CONTENT_BUDGET_MS as u128
    }

    fn limited(&self) -> bool {
        self.truncated
            || self.hits.len() >= content_search::MAX_CONTENT_HITS
            || self.files_scanned >= content_search::MAX_CONTENT_FILES
            || self.over_budget()
    }

    fn walk<'a>(
        &'a mut self,
        fs: &'a mut Box<dyn RemoteFs>,
        root: &'a str,
        rel: &'a str,
        re: &'a fancy_regex::Regex,
        file_mask: &'a str,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            if self.limited() {
                self.truncated = true;
                return;
            }
            let directory = if rel.is_empty() {
                root.to_string()
            } else {
                format!("{root}/{rel}")
            };
            let entries = match fs.list(&directory).await {
                Ok(entries) => entries,
                Err(_) => return,
            };
            for entry in entries {
                if self.limited() {
                    self.truncated = true;
                    return;
                }
                let child_rel = if rel.is_empty() {
                    entry.name.clone()
                } else {
                    format!("{rel}/{}", entry.name)
                };
                if entry.is_dir {
                    if entry.name.starts_with('.') || SEARCH_SKIP_DIRS.contains(&entry.name.as_str()) {
                        continue;
                    }
                    self.walk(fs, root, &child_rel, re, file_mask).await;
                    continue;
                }
                if content_search::is_skipped_binary_name(&entry.name) {
                    continue;
                }
                if entry.len > MAX_READ_BYTES {
                    continue;
                }
                if !content_search::mask_matches(&child_rel, file_mask) {
                    continue;
                }
                self.files_scanned += 1;
                let path = format!("{directory}/{}", entry.name);
                let bytes = match fs.read(&path).await {
                    Ok(bytes) => bytes,
                    Err(_) => continue,
                };
                if bytes.contains(&0) {
                    continue;
                }
                let text = String::from_utf8_lossy(&bytes);
                let limit = content_search::MAX_CONTENT_HITS - self.hits.len();
                let (found, stopped) =
                    content_search::hits_in_text(&child_rel, &text, re, limit, &mut self.started);
                self.hits.extend(found);
                if stopped {
                    self.truncated = true;
                    return;
                }
            }
        })
    }
}

pub(crate) async fn poll_loop(
    server_id: String,
    root: String,
    set: HashSet<String>,
    project: Value,
    events: broadcast::Sender<ServerFrame>,
    factory: RemoteFactory,
) {
    let mut fs = loop {
        if let Some(opened) = open_polled(&factory, &server_id).await {
            break opened;
        }
    };
    let mut previous = loop {
        match sample(&mut fs, &root, &set).await {
            Ok(state) => break state,
            Err(_) => {
                if let Some(next) = open_polled(&factory, &server_id).await {
                    fs = next;
                }
            }
        }
    };
    loop {
        for _ in 0..(POLL_INTERVAL_MS / POLL_SLICE_MS) {
            tokio::time::sleep(Duration::from_millis(POLL_SLICE_MS)).await;
        }
        let current = match sample(&mut fs, &root, &set).await {
            Ok(current) => current,
            Err(_) => {
                if let Some(next) = open_polled(&factory, &server_id).await {
                    fs = next;
                }
                match sample(&mut fs, &root, &set).await {
                    Ok(current) => current,
                    Err(_) => continue,
                }
            }
        };
        for rel in &set {
            if changed(previous.get(rel), current.get(rel)) {
                emit_changed(&events, &project, rel);
            }
        }
        previous = current;
    }
}

async fn open_polled(factory: &RemoteFactory, server_id: &str) -> Option<Box<dyn RemoteFs>> {
    match factory(server_id.to_string()).await {
        Ok(fs) => Some(fs),
        Err(_) => {
            tokio::time::sleep(Duration::from_millis(POLL_INTERVAL_MS)).await;
            factory(server_id.to_string()).await.ok()
        }
    }
}

fn remote_missing(error: &str) -> bool {
    error.to_ascii_lowercase().starts_with("no such file")
}

async fn sample(
    fs: &mut Box<dyn RemoteFs>,
    root: &str,
    set: &HashSet<String>,
) -> Result<HashMap<String, Option<(SystemTime, u64)>>, String> {
    let mut state = HashMap::new();
    for rel in set {
        let snapshot = match ssh_inside(root, rel) {
            Ok(path) => match fs.metadata(&path).await {
                Ok(meta) => Some((meta.mtime, meta.len)),
                Err(error) if remote_missing(&error) => None,
                Err(error) => return Err(error),
            },
            Err(_) => None,
        };
        state.insert(rel.clone(), snapshot);
    }
    Ok(state)
}