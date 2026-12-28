use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

mod content_search;
mod ssh;

pub use ssh::{invoke_ssh, RemoteBoxFuture, RemoteEntry, RemoteFactory, RemoteFs, RemoteMeta};

use base64::Engine;
use notify::{RecursiveMode, Watcher};
use serde_json::{json, Value};
use tokio::sync::broadcast;

use crate::rpc::frames::ServerFrame;

const MAX_READ_BYTES: u64 = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
const BINARY_PLACEHOLDER: &str = "(binary file)";
const LARGE_PLACEHOLDER: &str = "(file too large to display)";
const MAX_SEARCH_FILES: usize = 3000;
const SEARCH_SKIP_DIRS: [&str; 8] = [
    "node_modules",
    "dist",
    "out",
    "build",
    "coverage",
    "venv",
    ".venv",
    "__pycache__",
];
const POLL_INTERVAL_MS: u64 = 1500;
const POLL_SLICE_MS: u64 = 100;
const OUTSIDE_PROJECT: &str = "Path is outside the project";

pub fn invoke(channel: &str, id: u64, args: &[Value], hub: &FileHub) -> Option<ServerFrame> {
    match channel {
        "files:search" => Some(search(id, args)),
        "files:content-search" => Some(content_search::invoke(id, args)),
        "files:read" => Some(read(id, args)),
        "files:read-image" => Some(read_image(id, args)),
        "files:write" => Some(write(id, args)),
        "files:rename" => Some(rename(id, args)),
        "files:move" => Some(move_(id, args)),
        "files:delete" => Some(delete(id, args)),
        "files:delete-many" => Some(delete_many(id, args)),
        "files:mkdir" => Some(mkdir(id, args)),
        "files:watch" => Some(hub.watch(id, args)),
        _ => None,
    }
}

fn body_result(id: u64, value: Value) -> ServerFrame {
    ServerFrame::Result {
        id,
        ok: true,
        value: Some(value),
        error: None,
    }
}

fn kind_of(args: &[Value]) -> Option<&str> {
    args.first()?.get("kind")?.as_str()
}

fn dir_of(args: &[Value]) -> Option<&str> {
    args.first()?.get("dir")?.as_str()
}

fn is_windows_absolute(rel: &str) -> bool {
    let bytes = rel.as_bytes();
    rel.starts_with('\\') || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
}

pub(crate) fn resolve_inside(root: &str, rel: &str) -> Result<PathBuf, String> {
    let candidate = Path::new(rel);
    if candidate.is_absolute() || is_windows_absolute(rel) {
        return Err(OUTSIDE_PROJECT.to_string());
    }
    let mut stack: Vec<std::ffi::OsString> = Vec::new();
    for component in candidate.components() {
        match component {
            Component::Normal(part) => stack.push(part.to_os_string()),
            Component::CurDir => {}
            Component::ParentDir => {
                if stack.pop().is_none() {
                    return Err(OUTSIDE_PROJECT.to_string());
                }
            }
            Component::Prefix(_) | Component::RootDir => return Err(OUTSIDE_PROJECT.to_string()),
        }
    }
    let root_canonical = std::fs::canonicalize(root).map_err(|error| error.to_string())?;
    let mut prefix = PathBuf::from(root);
    for part in &stack {
        prefix.push(part);
        if prefix.symlink_metadata().is_ok() {
            let canonical = std::fs::canonicalize(&prefix).map_err(|error| error.to_string())?;
            if !canonical.starts_with(&root_canonical) {
                return Err(OUTSIDE_PROJECT.to_string());
            }
        }
    }
    let mut path = PathBuf::from(root);
    for part in stack {
        path.push(part);
    }
    Ok(path)
}

pub(crate) async fn ignored_names(args: &[Value], rel: &str, items: &[(String, bool)]) -> HashSet<String> {
    let project = match crate::git::exec::project_of(args) {
        Some(project) => project,
        None => return HashSet::new(),
    };
    if items.is_empty() {
        return HashSet::new();
    }
    let mut payload = String::new();
    for (name, _) in items {
        if rel.is_empty() {
            payload.push_str(name);
        } else {
            payload.push_str(&format!("{rel}/{name}"));
        }
        payload.push('\0');
    }
    let result = crate::git::exec::run_git_stdin(
        &project,
        &["check-ignore", "--stdin", "-z"],
        crate::git::exec::GIT_TIMEOUT,
        Some(Path::new(&project.dir)),
        payload.as_bytes(),
    )
    .await;
    if result.code != 0 {
        return HashSet::new();
    }
    let prefix = format!("{rel}/");
    result
        .stdout
        .split('\0')
        .filter(|path| !path.is_empty())
        .map(|path| {
            let path = if rel.is_empty() { path } else { path.strip_prefix(&prefix).unwrap_or(path) };
            path.to_string()
        })
        .collect()
}

pub async fn content_search_async(id: u64, args: &[Value]) -> ServerFrame {
    if let Some(frame) = content_search::remote_search(id, args).await {
        return frame;
    }
    let owned = args.to_vec();
    match tokio::task::spawn_blocking(move || content_search::invoke(id, &owned)).await {
        Ok(frame) => frame,
        Err(_) => body_result(id, json!({ "ok": false, "error": "search failed", "hits": [], "truncated": false })),
    }
}

pub async fn list_async(id: u64, args: &[Value]) -> ServerFrame {
    if kind_of(args).is_none() {
        return body_result(id, json!({ "ok": false, "error": "Invalid request", "entries": [] }));
    }
    let dir = match dir_of(args) {
        Some(dir) => dir,
        None => return body_result(id, json!({ "ok": false, "error": "missing dir", "entries": [] })),
    };
    let rel = match args.get(1).and_then(Value::as_str) {
        Some(rel) => rel,
        None => return body_result(id, json!({ "ok": false, "error": "missing dir", "entries": [] })),
    };
    let root = match resolve_inside(dir, rel) {
        Ok(root) => root,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error, "entries": [] })),
    };
    let read = std::fs::read_dir(&root);
    let entries = match read {
        Ok(read) => read,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error.to_string(), "entries": [] })),
    };
    let mut items: Vec<(String, bool)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy().into_owned();
        if name == ".git" {
            continue;
        }
        let is_dir = entry.metadata().map(|meta| meta.is_dir()).unwrap_or(false);
        items.push((name, is_dir));
    }
    items.sort_by(|a, b| match (a.1, b.1) {
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        _ => a.0.cmp(&b.0),
    });
    let ignored = ignored_names(args, rel, &items).await;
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

fn read(id: u64, args: &[Value]) -> ServerFrame {
    if kind_of(args).is_none() {
        return body_result(id, json!({ "ok": false, "error": "Invalid request", "content": "" }));
    }
    let dir = match dir_of(args) {
        Some(dir) => dir,
        None => return body_result(id, json!({ "ok": false, "error": "missing dir", "content": "" })),
    };
    let rel = match args.get(1).and_then(Value::as_str) {
        Some(rel) => rel,
        None => return body_result(id, json!({ "ok": false, "error": "missing path", "content": "" })),
    };
    let path = match resolve_inside(dir, rel) {
        Ok(path) => path,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error, "content": "" })),
    };
    let meta = match std::fs::metadata(&path) {
        Ok(meta) => meta,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error.to_string(), "content": "" })),
    };
    if meta.is_dir() {
        return body_result(id, json!({ "ok": false, "error": "Not a regular file", "content": "" }));
    }
    if meta.len() > MAX_READ_BYTES {
        return body_result(id, json!({ "ok": true, "error": null, "content": LARGE_PLACEHOLDER }));
    }
    match std::fs::read(&path) {
        Ok(bytes) => {
            let content = if bytes.contains(&0) {
                BINARY_PLACEHOLDER.to_string()
            } else {
                String::from_utf8_lossy(&bytes).into_owned()
            };
            body_result(id, json!({ "ok": true, "error": null, "content": content }))
        }
        Err(error) => body_result(id, json!({ "ok": false, "error": error.to_string(), "content": "" })),
    }
}

fn read_image(id: u64, args: &[Value]) -> ServerFrame {
    if kind_of(args).is_none() {
        return body_result(id, json!({ "ok": false, "error": "Invalid request", "dataUrl": "" }));
    }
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
    let path = match resolve_inside(dir, rel) {
        Ok(path) => path,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error, "dataUrl": "" })),
    };
    let meta = match std::fs::metadata(&path) {
        Ok(meta) => meta,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error.to_string(), "dataUrl": "" })),
    };
    if meta.is_dir() {
        return body_result(id, json!({ "ok": false, "error": "Not a regular file", "dataUrl": "" }));
    }
    if meta.len() > MAX_IMAGE_BYTES {
        return body_result(id, json!({ "ok": false, "error": "Image too large to display", "dataUrl": "" }));
    }
    match std::fs::read(&path) {
        Ok(bytes) => {
            let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
            body_result(
                id,
                json!({ "ok": true, "error": null, "dataUrl": format!("data:{mime};base64,{data}") }),
            )
        }
        Err(error) => body_result(id, json!({ "ok": false, "error": error.to_string(), "dataUrl": "" })),
    }
}

fn write(id: u64, args: &[Value]) -> ServerFrame {
    if kind_of(args).is_none() {
        return body_result(id, json!({ "ok": false, "error": "Invalid request" }));
    }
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
    let path = match resolve_inside(dir, rel) {
        Ok(path) => path,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error })),
    };
    if let Some(parent) = path.parent() {
        if let Err(error) = std::fs::create_dir_all(parent) {
            return body_result(id, json!({ "ok": false, "error": error.to_string() }));
        }
    }
    match std::fs::write(&path, content.as_bytes()) {
        Ok(()) => body_result(id, json!({ "ok": true, "error": null })),
        Err(error) => body_result(id, json!({ "ok": false, "error": error.to_string() })),
    }
}

fn rename(id: u64, args: &[Value]) -> ServerFrame {
    if kind_of(args).is_none() {
        return body_result(id, json!({ "ok": false, "error": "Invalid request" }));
    }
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
    let path = match resolve_inside(dir, rel) {
        Ok(path) => path,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error })),
    };
    let target = match path.parent() {
        Some(parent) => parent.join(new_name),
        None => return body_result(id, json!({ "ok": false, "error": OUTSIDE_PROJECT })),
    };
    if target != path {
        if target.exists() {
            return body_result(id, json!({ "ok": false, "error": "Target already exists" }));
        }
        if let Err(error) = std::fs::rename(&path, &target) {
            return body_result(id, json!({ "ok": false, "error": error.to_string() }));
        }
    }
    body_result(id, json!({ "ok": true, "error": null }))
}

fn move_(id: u64, args: &[Value]) -> ServerFrame {
    if kind_of(args).is_none() {
        return body_result(id, json!({ "ok": false, "error": "Invalid request" }));
    }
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
    let path = match resolve_inside(dir, rel) {
        Ok(path) => path,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error })),
    };
    let target = match resolve_inside(dir, &target_rel) {
        Ok(target) => target,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error })),
    };
    if target.exists() {
        return body_result(id, json!({ "ok": false, "error": "Target already exists" }));
    }
    if let Err(error) = std::fs::rename(&path, &target) {
        return body_result(id, json!({ "ok": false, "error": error.to_string() }));
    }
    body_result(id, json!({ "ok": true, "error": null }))
}

fn delete(id: u64, args: &[Value]) -> ServerFrame {
    body_result(id, delete_body(args))
}

fn delete_body(args: &[Value]) -> Value {
    if kind_of(args).is_none() {
        return json!({ "ok": false, "error": "Invalid request" });
    }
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
    let path = match resolve_inside(dir, rel) {
        Ok(path) => path,
        Err(error) => return json!({ "ok": false, "error": error }),
    };
    let is_dir = std::fs::metadata(&path).map(|meta| meta.is_dir()).unwrap_or(false);
    let removed = if is_dir {
        std::fs::remove_dir_all(&path)
    } else {
        std::fs::remove_file(&path)
    };
    match removed {
        Ok(()) => json!({ "ok": true, "error": null }),
        Err(error) => json!({ "ok": false, "error": error.to_string() }),
    }
}

fn delete_many(id: u64, args: &[Value]) -> ServerFrame {
    if kind_of(args).is_none() {
        return body_result(id, json!({ "ok": false, "error": "Invalid request" }));
    }
    let paths = match args.get(1).and_then(Value::as_array) {
        Some(paths) => paths,
        None => return body_result(id, json!({ "ok": false, "error": "Invalid request" })),
    };
    for item in paths {
        let rel = match item.as_str() {
            Some(rel) => rel,
            None => return body_result(id, json!({ "ok": false, "error": "Invalid path" })),
        };
        let body = delete_body(&args_with_rel(args, rel));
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

fn mkdir(id: u64, args: &[Value]) -> ServerFrame {
    if kind_of(args).is_none() {
        return body_result(id, json!({ "ok": false, "error": "Invalid request" }));
    }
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
    let path = match resolve_inside(dir, rel) {
        Ok(path) => path,
        Err(error) => return body_result(id, json!({ "ok": false, "error": error })),
    };
    match std::fs::create_dir_all(&path) {
        Ok(()) => body_result(id, json!({ "ok": true, "error": null })),
        Err(error) => body_result(id, json!({ "ok": false, "error": error.to_string() })),
    }
}

fn search(id: u64, args: &[Value]) -> ServerFrame {
    if kind_of(args).is_none() {
        return body_result(id, json!({ "ok": false, "error": "Invalid request", "files": [] }));
    }
    let dir = match dir_of(args) {
        Some(dir) => dir,
        None => return body_result(id, json!({ "ok": false, "error": "missing dir", "files": [] })),
    };
    let mut files = Vec::new();
    walk_files(Path::new(dir), "", &mut files);
    files.sort();
    body_result(id, json!({ "ok": true, "error": null, "files": files }))
}

fn walk_files(root: &Path, rel: &str, files: &mut Vec<String>) {
    if files.len() >= MAX_SEARCH_FILES {
        return;
    }
    let directory = if rel.is_empty() {
        root.to_path_buf()
    } else {
        root.join(rel)
    };
    let entries = match std::fs::read_dir(&directory) {
        Ok(entries) => entries,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        if files.len() >= MAX_SEARCH_FILES {
            return;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let child_rel = if rel.is_empty() {
            name.clone()
        } else {
            format!("{rel}/{name}")
        };
        if entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
            if name.starts_with('.') || SEARCH_SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            walk_files(root, &child_rel, files);
        } else {
            files.push(child_rel);
        }
    }
}

enum WatcherHandle {
    Notify(notify::RecommendedWatcher),
    Poll {
        stop: Arc<AtomicBool>,
        thread: std::thread::JoinHandle<()>,
    },
    Task(tokio::task::JoinHandle<()>),
}

struct WatchEntry {
    paths: HashSet<String>,
    watcher: Option<WatcherHandle>,
}

pub struct FileHub {
    events: broadcast::Sender<ServerFrame>,
    entries: Mutex<HashMap<String, WatchEntry>>,
    opener: Mutex<Option<RemoteFactory>>,
}

impl FileHub {
    pub fn new(events: broadcast::Sender<ServerFrame>) -> Self {
        Self {
            events,
            entries: Mutex::new(HashMap::new()),
            opener: Mutex::new(None),
        }
    }

    pub fn set_remote_opener(&self, opener: RemoteFactory) {
        *self.opener.lock().expect("files opener") = Some(opener);
    }

    pub(crate) fn remote_factory(&self) -> RemoteFactory {
        self.opener
            .lock()
            .expect("files opener")
            .clone()
            .unwrap_or_else(ssh::production_factory)
    }

    pub fn watch(&self, id: u64, args: &[Value]) -> ServerFrame {
        let project = match args.first() {
            Some(project) if project.is_object() => project.clone(),
            _ => return body_result(id, json!({ "ok": false, "error": "Invalid request" })),
        };
        let paths: Vec<String> = args
            .get(1)
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(Value::as_str).map(str::to_string).collect())
            .unwrap_or_default();
        self.apply(&project, paths);
        body_result(id, json!({ "ok": true, "error": null }))
    }

    fn apply(&self, project: &Value, paths: Vec<String>) {
        let kind = project.get("kind").and_then(Value::as_str).unwrap_or("");
        let dir = project.get("dir").and_then(Value::as_str).unwrap_or("");
        let key = format!("{kind}\u{0}{dir}");
        let set: HashSet<String> = paths.into_iter().collect();
        let mut entries = self.entries.lock().expect("files entries");
        if entries.get(&key).is_some_and(|entry| entry.paths == set) {
            return;
        }
        if let Some(previous) = entries.remove(&key) {
            stop_watcher(previous.watcher);
        }
        if kind == "ssh" {
            let watcher = if set.is_empty() {
                None
            } else {
                let server_id = project
                    .get("serverId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                Some(WatcherHandle::Task(tokio::spawn(ssh::poll_loop(
                    server_id,
                    dir.to_string(),
                    set.clone(),
                    project.clone(),
                    self.events.clone(),
                    self.remote_factory(),
                ))))
            };
            entries.insert(key, WatchEntry { paths: set, watcher });
            return;
        }
        let root = PathBuf::from(dir);
        let mut watched: Vec<PathBuf> = Vec::new();
        let mut safe: HashSet<String> = HashSet::new();
        for rel in &set {
            if let Ok(path) = resolve_inside(dir, rel) {
                watched.push(path);
                safe.insert(rel.clone());
            }
        }
        let watcher = if watched.is_empty() {
            None
        } else if prefers_poll(kind, dir) {
            Some(spawn_poll(root, safe, project.clone(), self.events.clone()))
        } else {
            match spawn_notify(&root, &set, project, &self.events, &watched) {
                Ok(watcher) => Some(WatcherHandle::Notify(watcher)),
                Err(_) => {
                    log::warn!("files watcher: notify unavailable, falling back to polling");
                    Some(spawn_poll(root.clone(), safe, project.clone(), self.events.clone()))
                }
            }
        };
        entries.insert(
            key,
            WatchEntry {
                paths: set,
                watcher,
            },
        );
    }
}

impl Drop for FileHub {
    fn drop(&mut self) {
        if let Ok(mut entries) = self.entries.lock() {
            for (_, entry) in entries.drain() {
                stop_watcher(entry.watcher);
            }
        }
    }
}

fn prefers_poll(kind: &str, dir: &str) -> bool {
    kind == "wsl" || dir.starts_with('\\') || dir.starts_with("//")
}

fn stop_watcher(watcher: Option<WatcherHandle>) {
    match watcher {
        Some(WatcherHandle::Notify(watcher)) => drop(watcher),
        Some(WatcherHandle::Poll { stop, thread }) => {
            stop.store(true, AtomicOrdering::SeqCst);
            let _ = thread.join();
        }
        Some(WatcherHandle::Task(task)) => task.abort(),
        None => {}
    }
}

fn emit_changed(events: &broadcast::Sender<ServerFrame>, project: &Value, rel: &str) {
    let _ = events.send(ServerFrame::Event {
        channel: "files:changed".to_string(),
        value: json!({ "project": project, "path": rel }),
    });
}

fn spawn_notify(
    root: &Path,
    set: &HashSet<String>,
    project: &Value,
    events: &broadcast::Sender<ServerFrame>,
    watched: &[PathBuf],
) -> Result<notify::RecommendedWatcher, notify::Error> {
    let mut watcher = notify::recommended_watcher({
        let events = events.clone();
        let set = set.clone();
        let project = project.clone();
        let root = root.to_path_buf();
        move |event: notify::Result<notify::Event>| {
            if let Ok(event) = event {
                if matches!(event.kind, notify::EventKind::Access(_)) {
                    return;
                }
                for path in &event.paths {
                    if let Ok(rel) = path.strip_prefix(&root) {
                        let rel = rel.to_string_lossy().replace('\\', "/");
                        if set.contains(&rel) {
                            emit_changed(&events, &project, &rel);
                        }
                    }
                }
            }
        }
    })?;
    for path in watched {
        watcher.watch(path, RecursiveMode::NonRecursive)?;
    }
    Ok(watcher)
}

fn spawn_poll(
    root: PathBuf,
    set: HashSet<String>,
    project: Value,
    events: broadcast::Sender<ServerFrame>,
) -> WatcherHandle {
    let stop = Arc::new(AtomicBool::new(false));
    let thread_stop = stop.clone();
    let thread = std::thread::spawn(move || {
        poll_loop(root, set, project, events, thread_stop);
    });
    WatcherHandle::Poll { stop, thread }
}

fn poll_loop(
    root: PathBuf,
    set: HashSet<String>,
    project: Value,
    events: broadcast::Sender<ServerFrame>,
    stop: Arc<AtomicBool>,
) {
    let mut previous = sample(&root, &set);
    while !stop.load(AtomicOrdering::SeqCst) {
        for _ in 0..(POLL_INTERVAL_MS / POLL_SLICE_MS) {
            if stop.load(AtomicOrdering::SeqCst) {
                return;
            }
            std::thread::sleep(Duration::from_millis(POLL_SLICE_MS));
        }
        if stop.load(AtomicOrdering::SeqCst) {
            return;
        }
        let current = sample(&root, &set);
        for rel in &set {
            let before = previous.get(rel);
            let after = current.get(rel);
            if changed(before, after) {
                emit_changed(&events, &project, rel);
            }
        }
        previous = current;
    }
}

fn sample(root: &Path, set: &HashSet<String>) -> HashMap<String, Option<(SystemTime, u64)>> {
    let mut state = HashMap::new();
    for rel in set {
        let mut path = root.to_path_buf();
        for segment in rel.split('/') {
            path.push(segment);
        }
        let snapshot = std::fs::metadata(&path)
            .ok()
            .map(|meta| (meta.modified().unwrap_or(SystemTime::UNIX_EPOCH), meta.len()));
        state.insert(rel.clone(), snapshot);
    }
    state
}

fn changed(
    before: Option<&Option<(SystemTime, u64)>>,
    after: Option<&Option<(SystemTime, u64)>>,
) -> bool {
    match (before, after) {
        (None, Some(_)) | (Some(_), None) => true,
        (Some(before), Some(after)) => before != after,
        (None, None) => false,
    }
}