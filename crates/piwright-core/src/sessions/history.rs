use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::{json, Value};

const SESSION_FILE_MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_SUMMARY_TITLE_CHARS: usize = 120;

struct SessionSummary {
    id: String,
    title: String,
    last_activity_ms: i64,
    cwd: String,
    path: String,
    parent_session: Option<String>,
}

pub(crate) async fn list_project_history(project: &Value, limit: Option<usize>) -> Vec<Value> {
    let Some((root, cwd)) = sessions_target(project).await else {
        return Vec::new();
    };
    list_project_sessions(&root, &cwd, limit)
}

pub(crate) async fn sessions_target(project: &Value) -> Option<(PathBuf, String)> {
    if !is_project_entry(project) {
        return None;
    }
    let dir = project.get("dir").and_then(Value::as_str)?;
    match project.get("kind").and_then(Value::as_str) {
        Some("native") => Some((crate::stats::session_roots().into_iter().next()?, dir.to_string())),
        Some("wsl") => {
            let entry = crate::git::exec::project_of(std::slice::from_ref(project))?;
            let distro = crate::mcp::wsl_distro(&entry).or_else(crate::git::exec::wsl_distro)?;
            let cwd = crate::git::exec::wsl_cwd_for(&distro, dir)?;
            let root = match std::env::var_os("PIWRIGHT_WSL_SESSIONS_ROOT") {
                Some(root) => PathBuf::from(root),
                None => crate::mcp::wsl_agent_dir(&distro).await?.join("sessions"),
            };
            Some((root, cwd))
        }
        _ => None,
    }
}

pub(crate) async fn list_project_history_ssh(project: &Value, limit: Option<usize>, hub: &crate::files::FileHub) -> Vec<Value> {
    if !is_project_entry(project) || project.get("kind").and_then(Value::as_str) != Some("ssh") {
        return Vec::new();
    }
    let Some(server_id) = project
        .get("serverId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
    else {
        return Vec::new();
    };
    let Ok(Some(agent)) = crate::mcp::ssh_agent_dir_of(project).await else {
        return Vec::new();
    };
    let root = format!("{agent}/sessions");
    let Ok(mut fs) = hub.remote_factory()(server_id.to_string()).await else {
        return Vec::new();
    };
    let cwd = project.get("dir").and_then(Value::as_str).unwrap_or("");
    let Ok(dirs) = fs.list(&root).await else {
        return Vec::new();
    };
    let mut files: Vec<(String, i64)> = Vec::new();
    for dir in dirs {
        if !dir.is_dir || !is_project_session_dir(&dir.name, cwd) {
            continue;
        }
        let dir_path = format!("{root}/{}", dir.name);
        let Ok(entries) = fs.list(&dir_path).await else {
            continue;
        };
        for entry in entries {
            if entry.is_dir || !entry.name.ends_with(".jsonl") {
                continue;
            }
            let path = format!("{dir_path}/{}", entry.name);
            let mtime = match fs.metadata(&path).await {
                Ok(meta) => meta
                    .mtime
                    .duration_since(UNIX_EPOCH)
                    .map(|time| time.as_millis() as i64)
                    .unwrap_or(0),
                Err(_) => 0,
            };
            files.push((path, mtime));
        }
    }
    files.sort_by_key(|file| std::cmp::Reverse(file.1));
    let mut bodies: HashMap<String, String> = HashMap::new();
    for (path, _) in &files {
        if let Ok(bytes) = fs.read(path).await {
            let bytes = &bytes[..bytes.len().min(SESSION_FILE_MAX_BYTES)];
            bodies.insert(path.clone(), String::from_utf8_lossy(bytes).into_owned());
        }
    }
    select_summaries(
        &files,
        limit,
        |path, mtime| bodies.get(path).and_then(|body| summarize_body(body, path, mtime)),
        |path| bodies.get(path).and_then(|body| header_from_text(body)),
    )
}

pub(crate) fn parse_limit(value: Option<&Value>) -> Option<usize> {
    let number = value?.as_f64()?;
    if !number.is_finite() || number.fract() != 0.0 || number <= 0.0 {
        return None;
    }
    usize::try_from(number as i64).ok()
}

pub(crate) fn is_project_entry(value: &Value) -> bool {
    let Some(entry) = value.as_object() else {
        return false;
    };
    if entry.get("dir").and_then(Value::as_str).is_none() {
        return false;
    }
    let kind = entry.get("kind").and_then(Value::as_str);
    if !matches!(kind, Some("native") | Some("wsl") | Some("ssh")) {
        return false;
    }
    if kind == Some("ssh") && entry.get("serverId").and_then(Value::as_str).is_none() {
        return false;
    }
    entry.get("name").is_none_or(|name| name.as_str().is_some())
}

fn list_project_sessions(root: &Path, project_cwd: &str, limit: Option<usize>) -> Vec<Value> {
    let dirs = match fs::read_dir(root) {
        Ok(dirs) => dirs,
        Err(_) => return Vec::new(),
    };
    let mut files: Vec<(String, i64)> = Vec::new();
    for dir in dirs.flatten() {
        let dir_path = dir.path();
        if !dir.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let dir_name = dir.file_name().to_string_lossy().to_string();
        if !is_project_session_dir(&dir_name, project_cwd) {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir_path) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                continue;
            }
            if !entry.file_name().to_string_lossy().ends_with(".jsonl") {
                continue;
            }
            let mtime = mtime_ms(&path);
            files.push((path.to_string_lossy().to_string(), mtime));
        }
    }
    files.sort_by_key(|file| std::cmp::Reverse(file.1));
    select_summaries(
        &files,
        limit,
        |path, mtime| summarize(Path::new(path), mtime),
        |path| read_header(Path::new(path)),
    )
}

fn select_summaries(
    files: &[(String, i64)],
    limit: Option<usize>,
    mut summarize: impl FnMut(&str, i64) -> Option<SessionSummary>,
    mut header: impl FnMut(&str) -> Option<Value>,
) -> Vec<Value> {
    match limit {
        None => {
            let mut summaries: Vec<SessionSummary> = Vec::new();
            for (path, mtime) in files {
                if let Some(summary) = summarize(path, *mtime) {
                    summaries.push(summary);
                }
            }
            sort_summaries(&mut summaries);
            summaries.iter().map(summary_value).collect()
        }
        Some(limit) => {
            let mut kept: HashSet<String> = HashSet::new();
            let mut summaries: Vec<SessionSummary> = Vec::new();
            let mut children: Vec<SessionSummary> = Vec::new();
            let mut unparsed: Vec<(&str, i64)> = Vec::new();
            for (path, mtime) in files {
                if kept.len() >= limit {
                    unparsed.push((path.as_str(), *mtime));
                    continue;
                }
                let Some(summary) = summarize(path, *mtime) else {
                    continue;
                };
                if summary.parent_session.is_none() {
                    kept.insert(summary.path.clone());
                    summaries.push(summary);
                } else {
                    children.push(summary);
                }
            }
            for (path, mtime) in &unparsed {
                let Some(header) = header(path) else {
                    continue;
                };
                let Some(parent) = header.get("parentSession").and_then(Value::as_str) else {
                    continue;
                };
                if !kept.contains(parent) {
                    continue;
                }
                if let Some(summary) = summarize(path, *mtime) {
                    summaries.push(summary);
                }
            }
            for child in children {
                if child.parent_session.as_ref().is_some_and(|parent| kept.contains(parent)) {
                    summaries.push(child);
                }
            }
            sort_summaries(&mut summaries);
            summaries.iter().map(summary_value).collect()
        }
    }
}

fn sort_summaries(summaries: &mut [SessionSummary]) {
    summaries.sort_by_key(|summary| std::cmp::Reverse(summary.last_activity_ms));
}

fn summary_value(summary: &SessionSummary) -> Value {
    json!({
        "id": summary.id,
        "title": summary.title,
        "lastActivityEpochMs": summary.last_activity_ms,
        "cwd": summary.cwd,
        "path": summary.path,
        "parentSession": summary.parent_session
    })
}

fn session_dir_name(cwd: &str) -> String {
    let body = cwd.strip_prefix(['/', '\\']).unwrap_or(cwd);
    format!("--{}--", body.replace(['/', '\\', ':'], "-"))
}

pub(crate) fn is_project_session_dir(dir_name: &str, project_cwd: &str) -> bool {
    let own = session_dir_name(project_cwd);
    let worktree_prefix = format!("{}-.pi-worktrees-", &own[..own.len() - 2]);
    dir_name == own || dir_name.starts_with(&worktree_prefix)
}

fn read_capped_text(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut bytes = Vec::new();
    file.take(SESSION_FILE_MAX_BYTES as u64).read_to_end(&mut bytes).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

fn header_from_text(text: &str) -> Option<Value> {
    let header = parse_object(text.lines().next()?)?;
    (header.get("type").and_then(Value::as_str) == Some("session")).then_some(header)
}

fn summarize(path: &Path, mtime_ms: i64) -> Option<SessionSummary> {
    summarize_body(&read_capped_text(path)?, &path.to_string_lossy(), mtime_ms)
}

fn summarize_body(body: &str, path: &str, mtime_ms: i64) -> Option<SessionSummary> {
    let mut lines = body.lines();
    let header = parse_object(lines.next()?)?;
    if header.get("type").and_then(Value::as_str) != Some("session") {
        return None;
    }
    let id = header.get("id").and_then(Value::as_str)?;
    let mut name: Option<String> = None;
    let mut first_user_text: Option<String> = None;
    for line in lines {
        if line.contains("\"type\":\"session_info\"") {
            if let Some(candidate) = parse_object(line).and_then(|record| record.get("name").and_then(Value::as_str).map(String::from)) {
                if !candidate.trim().is_empty() {
                    name = Some(candidate);
                }
            }
        } else if first_user_text.is_none() && line.contains("\"role\":\"user\"") {
            if let Some(message) = parse_object(line).and_then(|record| record.get("message").cloned()) {
                if message.is_object() && message.get("role").and_then(Value::as_str) == Some("user") {
                    let text = content_text(&message);
                    if !text.trim().is_empty() {
                        first_user_text = Some(text.trim().to_string());
                    }
                }
            }
        }
    }
    let raw_title = name.or(first_user_text)?;
    Some(SessionSummary {
        id: id.to_string(),
        title: clamp_title(&raw_title),
        last_activity_ms: mtime_ms,
        cwd: header.get("cwd").and_then(Value::as_str).unwrap_or("").to_string(),
        path: path.to_string(),
        parent_session: header.get("parentSession").and_then(Value::as_str).map(String::from),
    })
}

fn read_header(path: &Path) -> Option<Value> {
    let file = File::open(path).ok()?;
    let mut lines = BufReader::new(file).lines();
    header_from_text(&lines.next()?.ok()?)
}

fn parse_object(line: &str) -> Option<Value> {
    let parsed: Value = serde_json::from_str(line).ok()?;
    parsed.is_object().then_some(parsed)
}

fn content_text(holder: &Value) -> String {
    let content = holder.get("content");
    if let Some(text) = content.and_then(Value::as_str) {
        return text.to_string();
    }
    let Some(blocks) = content.and_then(Value::as_array) else {
        return String::new();
    };
    blocks
        .iter()
        .filter(|block| block.is_object() && block.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|block| block.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n")
}

fn clamp_title(title: &str) -> String {
    if title.chars().count() <= MAX_SUMMARY_TITLE_CHARS {
        return title.to_string();
    }
    let mut clamped: String = title.chars().take(MAX_SUMMARY_TITLE_CHARS - 1).collect();
    clamped.push('…');
    clamped
}

fn mtime_ms(path: &Path) -> i64 {
    fs::metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|time| time.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_file(tag: &str, body: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pwr-history-{}-{}", tag, std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).expect("dir");
        let path = dir.join("session.jsonl");
        std::fs::write(&path, body).expect("file");
        path
    }

    #[test]
    fn session_dir_name_encodes_cwd() {
        assert_eq!(session_dir_name("D:\\Projects\\Foo"), "--D--Projects-Foo--");
        assert_eq!(session_dir_name("/home/foo"), "--home-foo--");
        assert_eq!(session_dir_name("\\\\server\\share"), "---server-share--");
    }

    #[test]
    fn project_session_dir_covers_worktrees() {
        let project = "D:\\Proj";
        assert!(is_project_session_dir("--D--Proj--", project));
        assert!(is_project_session_dir("--D--Proj-.pi-worktrees-wt--", project));
        assert!(!is_project_session_dir("--D--Proj--.pi-worktrees-", project));
        assert!(!is_project_session_dir("--D--Other--", project));
    }

    #[test]
    fn summarize_uses_last_session_info_name() {
        let path = temp_file(
            "last-name",
            "{\"type\":\"session\",\"id\":\"s1\",\"cwd\":\"D:\\\\Proj\",\"parentSession\":\"D:\\\\Proj\\\\parent.jsonl\"}\n\
             {\"type\":\"session_info\",\"name\":\"First\"}\n\
             {\"type\":\"session_info\",\"name\":\"Renamed\"}\n",
        );
        let summary = summarize(&path, 123).expect("summary");
        assert_eq!(summary.id, "s1");
        assert_eq!(summary.title, "Renamed");
        assert_eq!(summary.cwd, "D:\\Proj");
        assert_eq!(summary.parent_session.as_deref(), Some("D:\\Proj\\parent.jsonl"));
        assert_eq!(summary.last_activity_ms, 123);
        assert_eq!(summary.path, path.to_string_lossy());
    }

    #[test]
    fn summarize_falls_back_to_first_user_text() {
        let path = temp_file(
            "user-text",
            "{\"type\":\"session\",\"id\":\"s2\",\"cwd\":\"D:\\\\Proj\"}\n\
             {\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"Hi\"},{\"type\":\"text\",\"text\":\"There\"}]}}\n\
             {\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"ignored\"}}\n",
        );
        let summary = summarize(&path, 1).expect("summary");
        assert_eq!(summary.title, "Hi\nThere");
        assert!(summary.parent_session.is_none());
    }

    #[test]
    fn summarize_truncates_long_titles() {
        let name = "x".repeat(130);
        let path = temp_file(
            "long-title",
            &format!("{{\"type\":\"session\",\"id\":\"s3\",\"cwd\":\"D:\\\\Proj\"}}\n{{\"type\":\"session_info\",\"name\":\"{name}\"}}\n"),
        );
        let summary = summarize(&path, 1).expect("summary");
        assert_eq!(summary.title.chars().count(), 120);
        assert!(summary.title.ends_with('…'));
    }

    #[test]
    fn summarize_rejects_bad_files() {
        let no_header = temp_file("no-header", "not json\n");
        assert!(summarize(&no_header, 1).is_none());
        let wrong_type = temp_file("wrong-type", "{\"type\":\"other\",\"id\":\"x\"}\n");
        assert!(summarize(&wrong_type, 1).is_none());
        let no_id = temp_file("no-id", "{\"type\":\"session\",\"cwd\":\"D:\\\\Proj\"}\n{\"type\":\"session_info\",\"name\":\"T\"}\n");
        assert!(summarize(&no_id, 1).is_none());
        let no_title = temp_file("no-title", "{\"type\":\"session\",\"id\":\"s4\",\"cwd\":\"D:\\\\Proj\"}\n");
        assert!(summarize(&no_title, 1).is_none());
    }
}