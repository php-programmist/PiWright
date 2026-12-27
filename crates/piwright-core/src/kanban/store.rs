use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::Value;

use crate::kanban::model::{board_json, is_valid_id, parse_board, Board};
use crate::project_fs::ProjectFs;

const LOCK_TIMEOUT_MS: u64 = 10_000;
const LOCK_STALE_MS: u64 = 30_000;
const CAS_MAX_ATTEMPTS: usize = 10;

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

pub fn board_file(fs: &ProjectFs, dir: &str, board_id: &str) -> String {
    fs.join(dir, &format!("{board_id}.json"))
}

fn random_hex(len_bytes: usize) -> String {
    let mut bytes = vec![0u8; len_bytes];
    getrandom::fill(&mut bytes).expect("system RNG unavailable");
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

async fn sleep_ms(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

async fn acquire_lock(fs: &mut ProjectFs, lock_file: &str) -> Result<(), StoreError> {
    let deadline = Instant::now() + Duration::from_millis(LOCK_TIMEOUT_MS);
    loop {
        if fs.create_exclusive(lock_file, std::process::id().to_string().as_bytes()).await {
            return Ok(());
        }
        if let Some(modified) = fs.modified(lock_file).await {
            let age = SystemTime::now().duration_since(modified).unwrap_or_default();
            if age > Duration::from_millis(LOCK_STALE_MS) {
                let _ = fs.remove(lock_file).await;
                continue;
            }
        }
        if Instant::now() >= deadline {
            return Err(StoreError::Text(format!("Kanban board file is locked: {lock_file}")));
        }
        sleep_ms(25).await;
    }
}

fn store_error_text(error: StoreError) -> String {
    match error {
        StoreError::Text(text) => text,
        StoreError::Conflict => "Kanban board file is locked".to_string(),
    }
}

async fn atomic_write(fs: &mut ProjectFs, file: &str, data: &str) -> Result<(), StoreError> {
    let tmp = format!("{file}.{}.{}.tmp", std::process::id(), random_hex(4));
    if let Err(error) = fs.write(&tmp, data.as_bytes()).await {
        let _ = fs.remove(&tmp).await;
        return Err(StoreError::Text(error));
    }
    if let Err(error) = fs.rename_overwrite(&tmp, file).await {
        let _ = fs.remove(&tmp).await;
        return Err(StoreError::Text(error));
    }
    Ok(())
}

async fn quarantine(fs: &mut ProjectFs, file: &str, text: &str) {
    let rev = extract_rev(text).unwrap_or_else(|| "x".to_string());
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let name = fs.basename(file);
    let target = fs.join(&fs.dirname(file), &format!("{name}.corrupt-{rev}-{stamp}.json"));
    let _ = fs.rename(file, &target).await;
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

pub async fn read_board(fs: &mut ProjectFs, dir: &str, board_id: &str) -> Option<Board> {
    let file = board_file(fs, dir, board_id);
    let bytes = fs.read(&file).await.ok()?;
    let text = String::from_utf8(bytes).ok()?;
    let board = serde_json::from_str::<Value>(&text).ok().and_then(|raw| parse_board(&raw));
    if board.is_none() {
        quarantine(fs, &file, &text).await;
    }
    board
}

async fn write_board_cas(fs: &mut ProjectFs, dir: &str, board: &Board) -> Result<(), StoreError> {
    let file = board_file(fs, dir, &board.id);
    let lock_file = format!("{file}.lock");
    acquire_lock(fs, &lock_file).await?;
    let result = async {
        let current_rev = fs
            .read_text(&file)
            .await
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|raw| raw.get("rev").and_then(Value::as_u64));
        let previous = board.rev.checked_sub(1);
        if current_rev.is_some() && current_rev != previous {
            return Err(StoreError::Conflict);
        }
        fs.mkdir_p(dir).await.map_err(StoreError::Text)?;
        let text = serde_json::to_string_pretty(board).map_err(|error| StoreError::Text(error.to_string()))?;
        atomic_write(fs, &file, &text).await
    }
    .await;
    let _ = fs.remove(&lock_file).await;
    result
}

pub async fn cas_mutate(
    fs: &mut ProjectFs,
    dir: &str,
    board_id: &str,
    expected_rev: Option<u64>,
    mutate: &impl Fn(&mut Board) -> MutationOutcome,
) -> Result<Value, String> {
    for attempt in 0..CAS_MAX_ATTEMPTS {
        let mut board = read_board(fs, dir, board_id)
            .await
            .ok_or_else(|| format!("Board not found: {board_id}"))?;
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
                match write_board_cas(fs, dir, &next).await {
                    Ok(()) => return Ok(board_json(&next)),
                    Err(StoreError::Conflict) => {
                        sleep_ms(30 + attempt as u64 * 40).await;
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

pub async fn list_boards(fs: &mut ProjectFs, dir: &str) -> Vec<BoardSummary> {
    let entries = match fs.list(dir).await {
        Ok(entries) => entries,
        Err(_) => return Vec::new(),
    };
    let mut boards: Vec<BoardSummary> = Vec::new();
    for entry in entries {
        if entry.is_dir {
            continue;
        }
        let name = entry.name;
        if !name.ends_with(".json") || name.contains(".corrupt-") {
            continue;
        }
        let board_id = name.strip_suffix(".json").unwrap_or(name.as_str());
        if !is_valid_id(board_id, "b") {
            continue;
        }
        if let Some(board) = read_board(fs, dir, board_id).await {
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

pub async fn quarantined_names(fs: &mut ProjectFs, dir: &str, board_id: &str) -> Vec<String> {
    let prefix = format!("{board_id}.json.corrupt-");
    let entries = match fs.list(dir).await {
        Ok(entries) => entries,
        Err(_) => return Vec::new(),
    };
    entries
        .into_iter()
        .map(|entry| entry.name)
        .filter(|name| name.starts_with(&prefix))
        .collect()
}

pub async fn delete_board_file(fs: &mut ProjectFs, dir: &str, board_id: &str) -> Result<(), String> {
    let file = board_file(fs, dir, board_id);
    let lock_file = format!("{file}.lock");
    acquire_lock(fs, &lock_file).await.map_err(store_error_text)?;
    let result = if fs.exists(&file).await { fs.remove(&file).await } else { Ok(()) };
    let _ = fs.remove(&lock_file).await;
    result
}

pub async fn create_board_file(fs: &mut ProjectFs, dir: &str, board: &Board) -> Result<(), String> {
    fs.mkdir_p(dir).await?;
    let file = board_file(fs, dir, &board.id);
    let lock_file = format!("{file}.lock");
    acquire_lock(fs, &lock_file).await.map_err(store_error_text)?;
    let result = async {
        let text = serde_json::to_string_pretty(board).map_err(|error| StoreError::Text(error.to_string()))?;
        atomic_write(fs, &file, &text).await
    }
    .await;
    let _ = fs.remove(&lock_file).await;
    result.map_err(store_error_text)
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

pub async fn put_attachment(
    fs: &mut ProjectFs,
    root: &str,
    name: &str,
    base64: &str,
) -> Result<(String, String), String> {
    use base64::Engine;
    let data = base64::engine::general_purpose::STANDARD
        .decode(base64)
        .map_err(|error| format!("Invalid base64: {error}"))?;
    if data.len() > 32 * 1024 * 1024 {
        return Err("Attachment is too large (limit is 32 MiB)".to_string());
    }
    let dir = fs.join(&fs.join(&fs.join(root, ".piwright"), "kanban"), "attachments");
    fs.mkdir_p(&dir).await?;
    let base = sanitize_attachment_name(name);
    let (stem, ext) = split_name(&base);
    let mut candidate = base.clone();
    for attempt in 1..1000 {
        let path = fs.join(&dir, &candidate);
        if fs.create_exclusive(&path, &data).await {
            let relative = format!("attachments/{candidate}");
            return Ok((candidate, relative));
        }
        candidate = format!("{stem}-{attempt}{ext}");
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

pub async fn get_attachment(fs: &mut ProjectFs, root: &str, path: &str) -> Result<String, String> {
    if path.is_empty() || path.chars().count() > 500 || path.contains('\\') || path.starts_with('/') {
        return Err("Invalid attachment path".to_string());
    }
    let segments: Vec<&str> = path.split('/').collect();
    if segments.iter().any(|segment| segment.is_empty() || *segment == "." || *segment == "..") {
        return Err("Invalid attachment path".to_string());
    }
    let mut file = fs.join(&fs.join(root, ".piwright"), "kanban");
    for segment in &segments {
        file = fs.join(&file, segment);
    }
    let ext = match path.rfind('.') {
        Some(index) => &path[index + 1..],
        None => "",
    };
    let mime = image_mime(ext).ok_or("Not an image")?;
    let data = fs.read(&file).await?;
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

    #[tokio::test]
    async fn foreign_rev_is_not_overwritten() {
        let dir = std::env::temp_dir().join(format!("pwr-kanban-cas-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let dir = dir.to_string_lossy().into_owned();
        let mut fs = ProjectFs::Host;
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
        let file = board_file(&fs, &dir, "b-abcdef01");
        atomic_write(&mut fs, &file, &serde_json::to_string_pretty(&raw).unwrap()).await.unwrap();

        let mut stale = parse_board(&raw).expect("parse");
        stale.cards[0].title = "ours".to_string();
        assert!(matches!(write_board_cas(&mut fs, &dir, &stale).await, Err(StoreError::Conflict)));

        let disk = fs.read_text(&file).await.unwrap();
        assert!(disk.contains("foreign-title"), "{disk}");
        assert!(disk.contains("\"rev\": 4"), "{disk}");
        assert!(!disk.contains("ours"));

        stale.rev = 5;
        stale.cards[0].title = "ours".to_string();
        write_board_cas(&mut fs, &dir, &stale).await.unwrap();
        let disk = fs.read_text(&file).await.unwrap();
        assert!(disk.contains("\"rev\": 5"), "{disk}");
        assert!(disk.contains("ours"));
        let mut names: Vec<String> = fs.list(&dir).await.unwrap().into_iter().map(|entry| entry.name).collect();
        names.sort();
        assert_eq!(names, vec!["b-abcdef01.json".to_string()]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn list_boards_ignores_non_board_json() {
        let dir = std::env::temp_dir().join(format!("pwr-kanban-list-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let dir = dir.to_string_lossy().into_owned();
        let mut fs = ProjectFs::Host;
        let board = json!({
            "version": 1,
            "id": "b-abcdef01",
            "name": "Default",
            "rev": 1,
            "columns": [{ "id": "col-abcdef01", "name": "Todo" }],
            "cards": []
        });
        let board_path = board_file(&fs, &dir, "b-abcdef01");
        atomic_write(&mut fs, &board_path, &serde_json::to_string_pretty(&board).unwrap())
            .await
            .unwrap();
        let state = json!({ "version": 1, "kanbanCardAttention": { "sessions": [], "dismissed": [] } });
        let state_file = fs.join(&dir, "settings.json");
        atomic_write(&mut fs, &state_file, &serde_json::to_string_pretty(&state).unwrap())
            .await
            .unwrap();

        let boards = list_boards(&mut fs, &dir).await;
        assert_eq!(boards.len(), 1);
        assert_eq!(boards[0].id, "b-abcdef01");
        assert!(fs.exists(&state_file).await, "kanban state file must stay untouched");
        let mut names: Vec<String> = fs.list(&dir).await.unwrap().into_iter().map(|entry| entry.name).collect();
        names.sort();
        assert_eq!(names, vec!["b-abcdef01.json".to_string(), "settings.json".to_string()]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
