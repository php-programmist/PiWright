use std::cmp::Ordering;
use std::fs;
use std::path::{Component, Path, PathBuf};

use serde_json::{json, Value};

use crate::rpc::frames::ServerFrame;

pub fn list_dir(id: u64, args: &[Value]) -> ServerFrame {
    let raw = args.first().and_then(Value::as_str).unwrap_or("");
    let path = if raw.trim().is_empty() {
        homedir()
    } else {
        raw.to_string()
    };
    ServerFrame::Result {
        id,
        ok: true,
        value: Some(list_host_dir(&path)),
        error: None,
    }
}

pub fn homedir() -> String {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(|value| PathBuf::from(value).to_string_lossy().into_owned())
        .unwrap_or_else(|| {
            if cfg!(windows) {
                "C:\\".to_string()
            } else {
                "/".to_string()
            }
        })
}

fn list_host_dir(raw_path: &str) -> Value {
    let failed = |error: String, path: String| {
        json!({ "ok": false, "error": error, "path": path, "parent": Value::Null, "dirs": [] })
    };
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return failed("Empty path".to_string(), raw_path.to_string());
    }
    if !Path::new(trimmed).is_absolute() {
        return failed("Path must be absolute".to_string(), raw_path.to_string());
    }
    let target = lexical_resolve(trimmed);
    let path = target.to_string_lossy().into_owned();
    let parent = parent_of(&target);
    match fs::read_dir(&target) {
        Ok(entries) => {
            let mut dirs = Vec::new();
            for entry in entries.flatten() {
                let Ok(file_type) = entry.file_type() else {
                    continue;
                };
                if !file_type.is_dir() {
                    continue;
                }
                dirs.push(entry.file_name().to_string_lossy().into_owned());
            }
            dirs.sort_by(|a, b| natural_cmp(a, b));
            json!({ "ok": true, "error": Value::Null, "path": path, "parent": parent, "dirs": dirs })
        }
        Err(error) => failed(error.to_string(), path),
    }
}

fn lexical_resolve(raw: &str) -> PathBuf {
    let normalized = if cfg!(windows) {
        raw.replace('/', "\\")
    } else {
        raw.to_string()
    };
    let mut out = PathBuf::new();
    for component in Path::new(&normalized).components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn parent_of(path: &Path) -> Value {
    match path.parent() {
        None => Value::Null,
        Some(parent) if parent.as_os_str().is_empty() => Value::Null,
        Some(parent) => {
            let parent = parent.to_string_lossy().into_owned();
            let current = path.to_string_lossy();
            if parent == current {
                Value::Null
            } else {
                json!(parent)
            }
        }
    }
}

fn natural_cmp(a: &str, b: &str) -> Ordering {
    let mut a_chars = a.chars().peekable();
    let mut b_chars = b.chars().peekable();
    loop {
        match (a_chars.peek().copied(), b_chars.peek().copied()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(ac), Some(bc)) if ac.is_ascii_digit() && bc.is_ascii_digit() => {
                let mut a_num = String::new();
                while matches!(a_chars.peek(), Some(c) if c.is_ascii_digit()) {
                    a_num.push(a_chars.next().unwrap());
                }
                let mut b_num = String::new();
                while matches!(b_chars.peek(), Some(c) if c.is_ascii_digit()) {
                    b_num.push(b_chars.next().unwrap());
                }
                let a_val: u128 = a_num.parse().unwrap_or(0);
                let b_val: u128 = b_num.parse().unwrap_or(0);
                match a_val.cmp(&b_val) {
                    Ordering::Equal => match a_num.len().cmp(&b_num.len()) {
                        Ordering::Equal => {}
                        other => return other,
                    },
                    other => return other,
                }
            }
            (Some(ac), Some(bc)) => {
                let _ = a_chars.next();
                let _ = b_chars.next();
                let a_fold = ac.to_lowercase().next().unwrap_or(ac);
                let b_fold = bc.to_lowercase().next().unwrap_or(bc);
                match a_fold.cmp(&b_fold) {
                    Ordering::Equal => {}
                    other => return other,
                }
            }
        }
    }
}
