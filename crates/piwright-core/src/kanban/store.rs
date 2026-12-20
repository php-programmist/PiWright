use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::Value;

use crate::kanban::model::{board_json, parse_board, Board};

const LOCK_TIMEOUT_MS: u64 = 10_000;
const LOCK_STALE_MS: u64 = 30_000;
const RENAME_RETRY_MAX: usize = 20;
const CAS_MAX_ATTEMPTS: usize = 10;
const GITIGNORE_ENTRY: &str = ".piwright/kanban/attachments/";

pub enum MutationOutcome {
    Changed(Board),
    Unchanged,
    Fail(String),
}

#[derive(Debug)]
enum StoreError {
    Conflict,
    Text(String),
}

pub fn board_file(dir: &Path, board_id: &str) -> PathBuf {
    dir.join(format!("{board_id}.json"))
}

fn random_hex(len_bytes: usize) -> String {
    let mut bytes = vec![0u8; len_bytes];
    getrandom::fill(&mut bytes).expect("system RNG unavailable");
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn sleep_ms(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms));
}

fn with_board_lock<T>(file: &Path, action: impl FnOnce() -> Result<T, StoreError>) -> Result<T, StoreError> {
    let lock_file = file.with_file_name(format!("{}.lock", file_name(file)));
    let deadline = Instant::now() + Duration::from_millis(LOCK_TIMEOUT_MS);
    loop {
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&lock_file) {
            Ok(mut handle) => {
                let _ = std::io::Write::write_all(&mut handle, std::process::id().to_string().as_bytes());
                drop(handle);
                let result = action();
                let _ = std::fs::remove_file(&lock_file);
                return result;
            }
            Err(error) => {
                if error.kind() != ErrorKind::AlreadyExists {
                    return Err(StoreError::Text(error.to_string()));
                }
                if let Ok(metadata) = std::fs::metadata(&lock_file) {
                    let age = SystemTime::now().duration_since(metadata.modified().unwrap_or(UNIX_EPOCH)).unwrap_or_default();
                    if age > Duration::from_millis(LOCK_STALE_MS) {
                        let _ = std::fs::remove_file(&lock_file);
                        continue;
                    }
                }
                if Instant::now() >= deadline {
                    return Err(StoreError::Text(format!("Kanban board file is locked: {}", lock_file.display())));
                }
                sleep_ms(25);
            }
        }
    }
}

fn file_name(path: &Path) -> String {
    path.file_name().map(|name| name.to_string_lossy().to_string()).unwrap_or_default()
}

fn atomic_write(file: &Path, data: &str) -> Result<(), StoreError> {
    let tmp = file.with_file_name(format!("{}.{}.{}.tmp", file_name(file), std::process::id(), random_hex(4)));
    let result = (|| -> std::io::Result<()> {
        let mut handle = std::fs::File::create(&tmp)?;
        std::io::Write::write_all(&mut handle, data.as_bytes())?;
        handle.sync_data()?;
        drop(handle);
        for attempt in 0.. {
            match std::fs::rename(&tmp, file) {
                Ok(()) => return Ok(()),
                Err(error) => {
                    if error.kind() != ErrorKind::PermissionDenied || attempt >= RENAME_RETRY_MAX - 1 {
                        return Err(error);
                    }
                    sleep_ms(25 + attempt as u64 * 5);
                }
            }
        }
        unreachable!("rename loop returns")
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err(StoreError::Text(result.unwrap_err().to_string()));
    }
    Ok(())
}

fn quarantine(file: &Path, text: &str) {
    let rev = extract_rev(text).unwrap_or_else(|| "x".to_string());
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let _ = std::fs::rename(file, file.with_file_name(format!("{}.corrupt-{}-{}.json", file_name(file), rev, stamp)));
}

fn extract_rev(text: &str) -> Option<String> {
    let start = text.find("\"rev\"")? + 5;
    let colon = text[start..].find(':')? + start + 1;
    let digits_start = text[colon..].find(|ch: char| ch.is_ascii_digit())? + colon;
    let mut end = digits_start;
    while end < text.len() && text.as_bytes()[end].is_ascii_digit() {
        end += 1;
    }
    Some(text[digits_start..end].to_string())
}

pub fn read_board(dir: &Path, board_id: &str) -> Option<Board> {
    let file = board_file(dir, board_id);
    let text = std::fs::read_to_string(&file).ok()?;
    let board = serde_json::from_str::<Value>(&text).ok().and_then(|raw| parse_board(&raw));
    if board.is_none() {
        quarantine(&file, &text);
    }
    board
}

fn write_board_cas(dir: &Path, board: &Board) -> Result<(), StoreError> {
    let file = board_file(dir, &board.id);
    with_board_lock(&file, || {
        let current_rev = std::fs::read_to_string(&file)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|raw| raw.get("rev").and_then(Value::as_u64));
        let previous = board.rev.checked_sub(1);
        if current_rev.is_some() && current_rev != previous {
            return Err(StoreError::Conflict);
        }
        std::fs::create_dir_all(dir).map_err(|error| StoreError::Text(error.to_string()))?;
        let text = serde_json::to_string_pretty(board).map_err(|error| StoreError::Text(error.to_string()))?;
        atomic_write(&file, &text)
    })
}

pub fn cas_mutate(
    dir: &Path,
    board_id: &str,
    expected_rev: Option<u64>,
    mutate: &impl Fn(&mut Board) -> MutationOutcome,
) -> Result<Value, String> {
    for attempt in 0..CAS_MAX_ATTEMPTS {
        let mut board = read_board(dir, board_id).ok_or_else(|| format!("Board not found: {board_id}"))?;
        if let Some(expected) = expected_rev {
            if board.rev != expected {
                return Err(format!(
                    "Board has changed (snapshot rev {expected}, actual {}) — refresh the board and retry",
                    board.rev
                ));
            }
        }
        match mutate(&mut board) {
            MutationOutcome::Fail(text) => return Err(text),
            MutationOutcome::Unchanged => return Ok(board_json(&board)),
            MutationOutcome::Changed(next) => {
                let next = Board { rev: board.rev + 1, ..next };
                match write_board_cas(dir, &next) {
                    Ok(()) => return Ok(board_json(&next)),
                    Err(StoreError::Conflict) => {
                        sleep_ms(30 + attempt as u64 * 40);
                    }
                    Err(StoreError::Text(text)) => return Err(text),
                }
            }
        }
    }
    Err(format!("Kanban CAS failed after {CAS_MAX_ATTEMPTS} attempts: {board_id}"))
}

pub struct BoardSummary {
    pub id: String,
    pub name: String,
    pub rev: u64,
    pub columns: usize,
    pub cards: usize,
}

pub fn list_boards(dir: &Path) -> Vec<BoardSummary> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return Vec::new(),
    };
    let mut boards: Vec<BoardSummary> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.ends_with(".json") || name.contains(".corrupt-") {
            continue;
        }
        if !entry.path().is_file() {
            continue;
        }
        if let Some(board) = read_board(dir, name.strip_suffix(".json").unwrap_or(name.as_str())) {
            boards.push(BoardSummary {
                id: board.id.clone(),
                name: board.name.clone(),
                rev: board.rev,
                columns: board.columns.len(),
                cards: board.cards.len(),
            });
        }
    }
    boards.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    boards
}

pub fn quarantined_names(dir: &Path, board_id: &str) -> Vec<String> {
    let prefix = format!("{board_id}.json.corrupt-");
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return Vec::new(),
    };
    entries
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .filter(|name| name.starts_with(&prefix))
        .collect()
}

pub fn delete_board_file(dir: &Path, board_id: &str) -> Result<(), String> {
    let file = board_file(dir, board_id);
    with_board_lock(&file, || {
        match std::fs::remove_file(&file) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(StoreError::Text(error.to_string())),
        }
    })
    .map_err(|error| match error {
        StoreError::Text(text) => text,
        StoreError::Conflict => "Kanban board file is locked".to_string(),
    })
}

pub fn create_board_file(dir: &Path, board: &Board) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|error| error.to_string())?;
    let file = board_file(dir, &board.id);
    with_board_lock(&file, || {
        let text = serde_json::to_string_pretty(board).map_err(|error| StoreError::Text(error.to_string()))?;
        atomic_write(&file, &text)
    })
    .map_err(|error| match error {
        StoreError::Text(text) => text,
        StoreError::Conflict => "Kanban board file is locked".to_string(),
    })
}

pub fn ensure_gitignore(root: &Path) -> Result<(), String> {
    let path = root.join(".gitignore");
    let current = std::fs::read_to_string(&path).unwrap_or_default();
    if current.lines().any(|line| line.trim() == GITIGNORE_ENTRY) {
        return Ok(());
    }
    let prefix = if !current.is_empty() && !current.ends_with('\n') { "\n" } else { "" };
    std::fs::write(&path, format!("{current}{prefix}{GITIGNORE_ENTRY}\n")).map_err(|error| error.to_string())
}

fn sanitize_attachment_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|ch| if ch.is_alphanumeric() || matches!(ch, '.' | '_' | '-') { ch } else { '_' })
        .collect();
    let cleaned = cleaned.trim_start_matches('.');
    let cleaned = if cleaned.is_empty() { "_".to_string() } else { cleaned.to_string() };
    let cleaned: String = cleaned.chars().take(100).collect();
    if cleaned.is_empty() {
        "attachment".to_string()
    } else {
        cleaned
    }
}

fn split_name(base: &str) -> (String, String) {
    match base.rfind('.') {
        Some(index) => (base[..index].to_string(), base[index..].to_string()),
        None => (base.to_string(), String::new()),
    }
}

pub fn put_attachment(root: &Path, name: &str, base64: &str) -> Result<(String, String), String> {
    use base64::Engine;
    let data = base64::engine::general_purpose::STANDARD
        .decode(base64)
        .map_err(|error| format!("Invalid base64: {error}"))?;
    if data.len() > 32 * 1024 * 1024 {
        return Err("Attachment is too large (limit is 32 MiB)".to_string());
    }
    let dir = root.join(".piwright").join("kanban").join("attachments");
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let base = sanitize_attachment_name(name);
    let (stem, ext) = split_name(&base);
    let mut candidate = base.clone();
    for attempt in 1..1000 {
        match std::fs::OpenOptions::new().write(true).create_new(true).open(dir.join(&candidate)) {
            Ok(mut handle) => {
                std::io::Write::write_all(&mut handle, &data).map_err(|error| error.to_string())?;
                ensure_gitignore(root)?;
                let relative = format!("attachments/{candidate}");
                return Ok((candidate, relative));
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                candidate = format!("{stem}-{attempt}{ext}");
                continue;
            }
            Err(error) => return Err(error.to_string()),
        }
    }
    Err("No free attachment name".to_string())
}

fn image_mime(ext: &str) -> Option<&'static str> {
    match ext.to_lowercase().as_str() {
        "jpg" | "jpeg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        _ => None,
    }
}

pub fn get_attachment(root: &Path, path: &str) -> Result<String, String> {
    if path.is_empty() || path.chars().count() > 500 || path.contains('\\') || path.starts_with('/') {
        return Err("Invalid attachment path".to_string());
    }
    let segments: Vec<&str> = path.split('/').collect();
    if segments.iter().any(|segment| segment.is_empty() || *segment == "." || *segment == "..") {
        return Err("Invalid attachment path".to_string());
    }
    let mut file = root.join(".piwright").join("kanban");
    for segment in &segments {
        file = file.join(segment);
    }
    let ext = match path.rfind('.') {
        Some(index) => &path[index + 1..],
        None => "",
    };
    let mime = image_mime(ext).ok_or("Not an image")?;
    let data = std::fs::read(&file).map_err(|error| error.to_string())?;
    if data.len() > 20 * 1024 * 1024 {
        return Err("Image too large".to_string());
    }
    use base64::Engine;
    Ok(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(data)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kanban::model::parse_board;
    use serde_json::json;

    #[test]
    fn foreign_rev_is_not_overwritten() {
        let dir = std::env::temp_dir().join(format!("pwr-kanban-cas-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let raw = json!({
            "version": 1,
            "id": "b-abcdef01",
            "name": "Foreign",
            "rev": 4,
            "columns": [{ "id": "col-abcdef01", "name": "Todo" }],
            "cards": [{
                "id": "c-abcdef01",
                "title": "foreign-title",
                "description": "",
                "columnId": "col-abcdef01",
                "order": 0,
                "createdAt": "2020-01-01T00:00:00.000Z",
                "updatedAt": "2020-01-01T00:00:00.000Z",
                "images": [],
                "comments": []
            }]
        });
        let file = board_file(&dir, "b-abcdef01");
        atomic_write(&file, &serde_json::to_string_pretty(&raw).unwrap()).unwrap();

        let mut stale = parse_board(&raw).expect("parse");
        stale.cards[0].title = "ours".to_string();
        assert!(matches!(write_board_cas(&dir, &stale), Err(StoreError::Conflict)));

        let disk = std::fs::read_to_string(&file).unwrap();
        assert!(disk.contains("foreign-title"), "{disk}");
        assert!(disk.contains("\"rev\": 4"), "{disk}");
        assert!(!disk.contains("ours"));

        stale.rev = 5;
        stale.cards[0].title = "ours".to_string();
        write_board_cas(&dir, &stale).unwrap();
        let disk = std::fs::read_to_string(&file).unwrap();
        assert!(disk.contains("\"rev\": 5"), "{disk}");
        assert!(disk.contains("ours"));
        let names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(names, vec!["b-abcdef01.json".to_string()]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}