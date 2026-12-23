use serde::Serialize;
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

pub const NAME_MAX: usize = 200;
pub const TITLE_MAX: usize = 300;
pub const DESCRIPTION_MAX: usize = 10000;
pub const COMMENT_MAX: usize = 10000;
pub const QA_MAX: usize = 2000;
pub const QA_ENTRIES_MAX: usize = 100;
pub const CHECKLIST_ITEM_MAX: usize = 500;
pub const CHECKLIST_MAX: usize = 50;
pub const BLOCKS_MAX: usize = 50;
const PROJECT_PATH_MAX: usize = 500;
pub const ROLE_MAX: usize = 32;
pub const WORKFLOW_MAX: usize = 20000;
pub const IMAGE_PATH_MAX: usize = 500;

pub const DEFAULT_COLUMNS: [&str; 5] = ["Backlog", "Todo", "In Progress", "Review", "Done"];

pub const DEFAULT_WORKFLOW: &str = concat!(
    "1. kanban_pick_task already renamed the session to the card title and added a session-link comment. Do not repeat those steps.\n",
    "2. If the card has Images, study them before coding — they arrive as image blocks in the kanban_pick_task/kanban_get_card result.\n",
    "3. Move the card to In Progress with kanban_move (kanban_pick_task does not move it).\n",
    "4. Implement the task.\n",
    "5. When done, call kanban_move to Review and add comment to the card:\n",
    "   a) pass commit hashes via the commits parameter of kanban_move/kanban_comment (hash + optional message); hashes written as plain text in the comment body do not become clickable badges;\n",
    "   b) a short completion report.\n",
    "   c) pass your role via the role parameter of kanban_move/kanban_comment (default \"developer\"; other agents pass their own role, e.g. \"QA\").\n",
    "6. Never move a card to Done yourself — the user does that after review.",
);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Board {
    pub version: u8,
    pub id: String,
    pub name: String,
    pub rev: u64,
    pub workflows: Vec<Workflow>,
    pub columns: Vec<Column>,
    pub cards: Vec<Card>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Column {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Workflow {
    pub column_id: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    pub id: String,
    pub title: String,
    pub description: String,
    pub column_id: String,
    pub order: i64,
    pub created_at: String,
    pub updated_at: String,
    pub images: Vec<String>,
    pub comments: Vec<Comment>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sessions: Option<Vec<CardSession>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commits: Option<Vec<CardCommit>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub qa: Option<Vec<QaEntry>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checklist: Option<Vec<ChecklistItem>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocks: Option<Vec<BlockRef>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_by: Option<Vec<BlockRef>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockRef {
    pub id: String,
    pub card_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub board_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    pub title: String,
    pub at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    pub id: String,
    pub author: String,
    pub text: String,
    pub images: Vec<String>,
    pub at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<SessionRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commits: Option<Vec<CommitRef>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardSession {
    pub id: String,
    pub title: String,
    pub at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardCommit {
    pub hash: String,
    pub message: String,
    pub at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QaEntry {
    pub id: String,
    pub question: String,
    pub answer: String,
    pub at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChecklistItem {
    pub id: String,
    pub text: String,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionRef {
    pub id: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct CommitRef {
    pub hash: String,
    pub message: String,
}

pub fn new_id(prefix: &str) -> String {
    let mut bytes = [0u8; 4];
    getrandom::fill(&mut bytes).expect("system RNG unavailable");
    format!("{}-{}", prefix, hex(&bytes))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn is_valid_id(id: &str, prefix: &str) -> bool {
    let Some(suffix) = id.strip_prefix(&format!("{prefix}-")) else {
        return false;
    };
    suffix.len() == 8 && suffix.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

pub fn sanitize_text(value: &Value, max: usize) -> Option<String> {
    let text = value.as_str()?.trim();
    if text.is_empty() || text.chars().count() > max {
        return None;
    }
    Some(text.to_string())
}

pub fn sanitize_name(value: &Value) -> Option<String> {
    sanitize_text(value, NAME_MAX)
}

pub fn sanitize_title(value: &Value) -> Option<String> {
    sanitize_text(value, TITLE_MAX)
}

pub fn is_valid_image_path(path: &str) -> bool {
    if path.is_empty() || path.chars().count() > IMAGE_PATH_MAX || path.contains('\\') || path.starts_with('/') {
        return false;
    }
    path.split('/').all(|segment| !segment.is_empty() && segment != "." && segment != "..")
}

fn valid_image_list(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(Value::as_str)
                .filter(|path| is_valid_image_path(path))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn is_iso(value: &Value) -> bool {
    let Some(text) = value.as_str() else {
        return false;
    };
    let bytes = text.as_bytes();
    if bytes.len() < 20 {
        return false;
    }
    let digit = |index: usize| bytes[index].is_ascii_digit();
    digit(0) && digit(1) && digit(2) && digit(3)
        && bytes[4] == b'-' && digit(5) && digit(6) && bytes[7] == b'-' && digit(8) && digit(9)
        && bytes[10] == b'T' && digit(11) && digit(12) && bytes[13] == b':' && digit(14) && digit(15)
        && bytes[16] == b':' && digit(17) && digit(18)
}

fn string_field(record: &serde_json::Map<String, Value>, key: &str) -> Option<String> {
    record.get(key)?.as_str().map(str::to_string)
}

fn parse_comment(raw: &Value) -> Option<Comment> {
    let record = raw.as_object()?;
    let id = string_field(record, "id")?;
    if !is_valid_id(&id, "m") {
        return None;
    }
    let author = record.get("author")?.as_str()?;
    if author != "user" && author != "agent" {
        return None;
    }
    let text = record.get("text")?.as_str()?;
    if text.chars().count() > COMMENT_MAX {
        return None;
    }
    let at = record.get("at")?.as_str()?.to_string();
    if !is_iso(record.get("at")?) {
        return None;
    }
    let mut comment = Comment {
        id,
        author: author.to_string(),
        text: text.to_string(),
        images: valid_image_list(record.get("images")),
        at,
        role: None,
        session: None,
        commits: None,
    };
    if let Some(role) = record.get("role").and_then(|value| sanitize_text(value, ROLE_MAX)) {
        comment.role = Some(role);
    }
    if let Some(session) = record.get("session").and_then(Value::as_object) {
        let id = string_field(session, "id")?;
        let title = string_field(session, "title")?;
        comment.session = Some(SessionRef { id, title });
    }
    if let Some(commits) = record.get("commits").and_then(Value::as_array) {
        let parsed: Vec<CommitRef> = commits
            .iter()
            .filter_map(|item| {
                let record = item.as_object()?;
                Some(CommitRef {
                    hash: string_field(record, "hash")?,
                    message: string_field(record, "message")?,
                })
            })
            .collect();
        if !parsed.is_empty() {
            comment.commits = Some(parsed);
        }
    }
    Some(comment)
}

fn parse_card_sessions(raw: &Value) -> Option<Vec<CardSession>> {
    let list = raw.as_array()?;
    let parsed: Vec<CardSession> = list
        .iter()
        .filter(|item| item.as_object().map(|record| record.get("at").is_some_and(|value| is_iso(value))).unwrap_or(false))
        .filter_map(|item| {
            let record = item.as_object()?;
            Some(CardSession {
                id: string_field(record, "id")?,
                title: string_field(record, "title")?,
                at: record.get("at")?.as_str()?.to_string(),
            })
        })
        .collect();
    if parsed.is_empty() {
        None
    } else {
        Some(parsed)
    }
}

fn parse_card_commits(raw: &Value) -> Option<Vec<CardCommit>> {
    let list = raw.as_array()?;
    let parsed: Vec<CardCommit> = list
        .iter()
        .filter(|item| item.as_object().map(|record| record.get("at").is_some_and(|value| is_iso(value))).unwrap_or(false))
        .filter_map(|item| {
            let record = item.as_object()?;
            Some(CardCommit {
                hash: string_field(record, "hash")?,
                message: string_field(record, "message")?,
                at: record.get("at")?.as_str()?.to_string(),
            })
        })
        .collect();
    if parsed.is_empty() {
        None
    } else {
        Some(parsed)
    }
}

fn parse_card_qa(raw: &Value) -> Option<Vec<QaEntry>> {
    let list = raw.as_array()?;
    let parsed: Vec<QaEntry> = list
        .iter()
        .filter_map(|item| {
            let record = item.as_object()?;
            let id = string_field(record, "id")?;
            if !is_valid_id(&id, "q") {
                return None;
            }
            let question = sanitize_text(record.get("question")?, QA_MAX)?;
            let answer = sanitize_text(record.get("answer")?, QA_MAX)?;
            let at = record.get("at")?.as_str()?.to_string();
            if !is_iso(record.get("at")?) {
                return None;
            }
            Some(QaEntry { id, question, answer, at })
        })
        .collect();
    if parsed.is_empty() {
        None
    } else {
        Some(parsed)
    }
}

fn parse_card_checklist(raw: &Value) -> Option<Vec<ChecklistItem>> {
    let list = raw.as_array()?;
    let parsed: Vec<ChecklistItem> = list
        .iter()
        .filter_map(|item| {
            let record = item.as_object()?;
            let id = string_field(record, "id")?;
            if !is_valid_id(&id, "k") {
                return None;
            }
            let text = sanitize_text(record.get("text")?, CHECKLIST_ITEM_MAX)?;
            let done = record.get("done")?.as_bool()?;
            Some(ChecklistItem { id, text, done })
        })
        .collect();
    if parsed.is_empty() {
        None
    } else {
        Some(parsed)
    }
}

fn parse_card_blocks(raw: &Value) -> Option<Vec<BlockRef>> {
    let list = raw.as_array()?;
    let parsed: Vec<BlockRef> = list
        .iter()
        .filter_map(|item| {
            let record = item.as_object()?;
            let id = string_field(record, "id")?;
            if !is_valid_id(&id, "x") {
                return None;
            }
            let card_id = string_field(record, "cardId")?;
            if !is_valid_id(&card_id, "c") {
                return None;
            }
            if let Some(board_id) = record.get("boardId") {
                if !board_id.as_str().is_some_and(|board_id| is_valid_id(board_id, "b")) {
                    return None;
                }
            }
            let project = match record.get("project") {
                Some(value) => Some(sanitize_text(value, PROJECT_PATH_MAX)?),
                None => None,
            };
            let title = sanitize_text(record.get("title")?, TITLE_MAX)?;
            if !is_iso(record.get("at")?) {
                return None;
            }
            Some(BlockRef {
                id,
                card_id,
                board_id: record.get("boardId").and_then(Value::as_str).map(str::to_string),
                project,
                title,
                at: record.get("at")?.as_str()?.to_string(),
            })
        })
        .collect();
    if parsed.is_empty() {
        None
    } else {
        Some(parsed)
    }
}

fn parse_card(raw: &Value, column_ids: &std::collections::HashSet<String>) -> Option<Card> {
    let record = raw.as_object()?;
    let id = string_field(record, "id")?;
    if !is_valid_id(&id, "c") {
        return None;
    }
    let title = record.get("title")?.as_str()?;
    let title_chars = title.chars().count();
    if title_chars == 0 || title_chars > TITLE_MAX {
        return None;
    }
    let column_id = string_field(record, "columnId")?;
    if !column_ids.contains(&column_id) {
        return None;
    }
    let order = record.get("order")?.as_i64()?;
    if !is_iso(record.get("createdAt")?) || !is_iso(record.get("updatedAt")?) {
        return None;
    }
    let description = record
        .get("description")
        .and_then(Value::as_str)
        .map(|text| text.chars().take(DESCRIPTION_MAX).collect())
        .unwrap_or_default();
    let comments = record
        .get("comments")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(parse_comment).collect())
        .unwrap_or_default();
    Some(Card {
        id,
        title: title.to_string(),
        description,
        column_id,
        order,
        created_at: record.get("createdAt")?.as_str()?.to_string(),
        updated_at: record.get("updatedAt")?.as_str()?.to_string(),
        images: valid_image_list(record.get("images")),
        comments,
        sessions: record.get("sessions").and_then(parse_card_sessions),
        commits: record.get("commits").and_then(parse_card_commits),
        qa: record.get("qa").and_then(parse_card_qa),
        checklist: record.get("checklist").and_then(parse_card_checklist),
        blocks: record.get("blocks").and_then(parse_card_blocks),
        blocked_by: record.get("blockedBy").and_then(parse_card_blocks),
    })
}

fn parse_workflows(raw: Option<&Value>, columns: &[Column]) -> Vec<Workflow> {
    if let Some(list) = raw.and_then(Value::as_array) {
        let mut out: Vec<Workflow> = Vec::new();
        let mut seen: Vec<String> = Vec::new();
        for item in list {
            let Some(record) = item.as_object() else {
                continue;
            };
            let Some(column_id) = string_field(record, "columnId") else {
                continue;
            };
            if seen.contains(&column_id) || !columns.iter().any(|column| column.id == column_id) {
                continue;
            }
            let Some(text) = record.get("text").and_then(Value::as_str) else {
                continue;
            };
            if text.trim().is_empty() {
                continue;
            }
            seen.push(column_id.clone());
            out.push(Workflow {
                column_id,
                text: text.chars().take(WORKFLOW_MAX).collect(),
            });
        }
        return out;
    }
    let legacy = raw.and_then(Value::as_str).unwrap_or("");
    let text: String = legacy.chars().take(WORKFLOW_MAX).collect();
    let text = text.trim();
    if text.is_empty() {
        return Vec::new();
    }
    let todo = columns.iter().find(|column| column.name == "Todo").or(columns.first());
    todo.map(|column| vec![Workflow { column_id: column.id.clone(), text: text.to_string() }])
        .unwrap_or_default()
}

pub fn parse_board(raw: &Value) -> Option<Board> {
    let record = raw.as_object()?;
    if record.get("version")?.as_u64()? != 1 {
        return None;
    }
    let id = string_field(record, "id")?;
    if !is_valid_id(&id, "b") {
        return None;
    }
    let rev = record.get("rev")?.as_u64()?;
    let columns_raw = record.get("columns")?.as_array()?;
    let mut columns: Vec<Column> = Vec::new();
    let mut column_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    for item in columns_raw {
        let Some(column_record) = item.as_object() else {
            continue;
        };
        let Some(column_id) = string_field(column_record, "id") else {
            continue;
        };
        if !is_valid_id(&column_id, "col") || column_ids.contains(&column_id) {
            continue;
        }
        let Some(name) = sanitize_name(column_record.get("name")?) else {
            continue;
        };
        column_ids.insert(column_id.clone());
        columns.push(Column { id: column_id, name });
    }
    if columns.is_empty() {
        return None;
    }
    let cards = record
        .get("cards")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(|item| parse_card(item, &column_ids)).collect())
        .unwrap_or_default();
    let name = record.get("name").and_then(|value| sanitize_name(value)).unwrap_or_else(|| "Default".to_string());
    Some(Board {
        version: 1,
        id,
        name,
        rev,
        workflows: parse_workflows(record.get("workflows"), &columns),
        columns,
        cards,
    })
}

pub fn create_default_board(name: &str, id: &str) -> Board {
    let columns: Vec<Column> = DEFAULT_COLUMNS
        .iter()
        .map(|column_name| Column { id: new_id("col"), name: column_name.to_string() })
        .collect();
    let todo = columns.iter().find(|column| column.name == "Todo").expect("Todo column exists");
    Board {
        version: 1,
        id: id.to_string(),
        name: name.to_string(),
        rev: 0,
        workflows: vec![Workflow { column_id: todo.id.clone(), text: DEFAULT_WORKFLOW.to_string() }],
        columns,
        cards: Vec::new(),
    }
}

pub fn now_iso() -> String {
    let duration = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = duration.as_secs() as i64;
    let millis = duration.subsec_millis();
    let days = secs.div_euclid(86400);
    let seconds_of_day = secs.rem_euclid(86400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year,
        month,
        day,
        seconds_of_day / 3600,
        (seconds_of_day / 60) % 60,
        seconds_of_day % 60,
        millis
    )
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let shifted = days + 719468;
    let era = if shifted >= 0 { shifted } else { shifted - 146096 } / 146097;
    let day_of_era = shifted - era * 146097;
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36524 - day_of_era / 146096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_pos = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * month_pos + 2) / 5 + 1) as u32;
    let month = if month_pos < 10 { month_pos + 3 } else { month_pos - 9 } as u32;
    let year = if month <= 2 { year + 1 } else { year };
    (year, month, day)
}

fn column_index(board: &Board, column_id: &str) -> Result<usize, String> {
    board
        .columns
        .iter()
        .position(|column| column.id == column_id)
        .ok_or_else(|| format!("Column not found: {column_id}"))
}

fn card_index(board: &Board, card_id: &str) -> Result<usize, String> {
    board
        .cards
        .iter()
        .position(|card| card.id == card_id)
        .ok_or_else(|| format!("Card not found: {card_id}"))
}

fn backlog_column_id(board: &Board) -> String {
    board
        .columns
        .iter()
        .find(|column| column.name == "Backlog")
        .or(board.columns.first())
        .expect("board has columns")
        .id
        .clone()
}

fn reindex_column(board: &mut Board, column_id: &str) {
    let mut indices: Vec<usize> = board
        .cards
        .iter()
        .enumerate()
        .filter(|(_, card)| card.column_id == column_id)
        .map(|(index, _)| index)
        .collect();
    indices.sort_by_key(|index| board.cards[*index].order);
    for (position, index) in indices.iter().enumerate() {
        board.cards[*index].order = position as i64;
    }
}

pub fn apply_board_rename(board: &mut Board, name: &Value) -> Result<(), String> {
    let board_name = sanitize_name(name).ok_or("Invalid board name")?;
    board.name = board_name;
    Ok(())
}

pub fn apply_card_create(board: &mut Board, title: &Value, description: Option<&Value>, column_id: Option<&str>) -> Result<(), String> {
    let title = sanitize_title(title).ok_or("Invalid card title")?;
    let backlog = backlog_column_id(board);
    let column_id = column_id.unwrap_or(&backlog).to_string();
    column_index(board, &column_id)?;
    let now = now_iso();
    let order = board.cards.iter().filter(|card| card.column_id == column_id).count() as i64;
    let description = description
        .and_then(Value::as_str)
        .map(|text| text.chars().take(DESCRIPTION_MAX).collect())
        .unwrap_or_default();
    board.cards.push(Card {
        id: new_id("c"),
        title,
        description,
        column_id,
        order,
        created_at: now.clone(),
        updated_at: now,
        images: Vec::new(),
        comments: Vec::new(),
        sessions: None,
        commits: None,
        qa: None,
        checklist: None,
        blocks: None,
        blocked_by: None,
    });
    Ok(())
}

pub fn apply_card_update(board: &mut Board, card_id: &str, title: Option<&Value>, description: Option<&Value>, images: Option<&Value>) -> Result<(), String> {
    let index = card_index(board, card_id)?;
    if let Some(title) = title {
        board.cards[index].title = sanitize_title(title).ok_or("Invalid card title")?;
    }
    if let Some(description) = description {
        if let Some(text) = description.as_str() {
            board.cards[index].description = text.chars().take(DESCRIPTION_MAX).collect();
        }
    }
    if let Some(images) = images {
        board.cards[index].images = valid_image_list(Some(images));
    }
    board.cards[index].updated_at = now_iso();
    Ok(())
}

pub fn apply_card_delete(board: &mut Board, card_id: &str) -> Result<(), String> {
    card_index(board, card_id)?;
    board.cards.retain(|card| card.id != card_id);
    Ok(())
}

pub fn apply_card_move(board: &mut Board, card_id: &str, target_column: &str, index: Option<i64>) -> Result<(), String> {
    let source_index = card_index(board, card_id)?;
    column_index(board, target_column)?;
    let card = board.cards[source_index].clone();
    let rest: Vec<Card> = board.cards.iter().filter(|item| item.id != card_id).cloned().collect();
    let target_count = rest.iter().filter(|item| item.column_id == target_column).count();
    let index = index.unwrap_or(target_count as i64).clamp(0, target_count as i64);
    let now = now_iso();
    let moved = || Card {
        column_id: target_column.to_string(),
        order: index,
        updated_at: now.clone(),
        ..card.clone()
    };
    let mut inserted = 0i64;
    let mut cards: Vec<Card> = Vec::new();
    for existing in rest {
        let is_target = existing.column_id == target_column;
        if is_target && inserted == index {
            cards.push(moved());
            inserted += 1;
        }
        cards.push(existing);
        if is_target {
            inserted += 1;
        }
    }
    if inserted == index {
        cards.push(moved());
    }
    let source_column = card.column_id.clone();
    board.cards = cards;
    reindex_column(board, target_column);
    if source_column != target_column {
        reindex_column(board, &source_column);
    }
    Ok(())
}

pub fn apply_card_qa(board: &mut Board, card_id: &str, entries: &[QaEntry]) -> Result<(), String> {
    let index = card_index(board, card_id)?;
    if entries.is_empty() {
        return Ok(());
    }
    let list = board.cards[index].qa.get_or_insert_with(Vec::new);
    list.extend(entries.iter().cloned());
    let len = list.len();
    if len > QA_ENTRIES_MAX {
        list.drain(..len - QA_ENTRIES_MAX);
    }
    board.cards[index].updated_at = now_iso();
    Ok(())
}

pub fn apply_card_comment(board: &mut Board, card_id: &str, comment: Comment) -> Result<(), String> {
    let index = card_index(board, card_id)?;
    if let Some(session) = comment.session.as_ref() {
        let sessions = board.cards[index].sessions.get_or_insert_with(Vec::new);
        if !sessions.iter().any(|item| item.id == session.id) {
            sessions.push(CardSession {
                id: session.id.clone(),
                title: session.title.clone(),
                at: comment.at.clone(),
            });
        }
    }
    if let Some(commits) = comment.commits.as_ref() {
        if !commits.is_empty() {
            let list = board.cards[index].commits.get_or_insert_with(Vec::new);
            let known: Vec<String> = list.iter().map(|item| item.hash.clone()).collect();
            let added: Vec<CardCommit> = commits
                .iter()
                .filter(|commit| !known.contains(&commit.hash))
                .map(|commit| CardCommit {
                    hash: commit.hash.clone(),
                    message: commit.message.clone(),
                    at: comment.at.clone(),
                })
                .collect();
            list.extend(added);
        }
    }
    board.cards[index].comments.push(comment);
    board.cards[index].updated_at = now_iso();
    Ok(())
}

pub fn apply_comment_update(board: &mut Board, card_id: &str, comment_id: &str, text: &Value, images: Option<&Value>) -> Result<(), String> {
    let card_index = card_index(board, card_id)?;
    let comment = board.cards[card_index]
        .comments
        .iter()
        .position(|item| item.id == comment_id)
        .ok_or_else(|| format!("Comment not found: {comment_id}"))?;
    if board.cards[card_index].comments[comment].author != "user" {
        return Err("Only user comments can be edited".to_string());
    }
    let text = sanitize_text(text, COMMENT_MAX).ok_or("Invalid comment text")?;
    board.cards[card_index].comments[comment].text = text;
    if let Some(images) = images {
        board.cards[card_index].comments[comment].images = valid_image_list(Some(images));
    }
    board.cards[card_index].updated_at = now_iso();
    Ok(())
}

pub fn apply_comment_delete(board: &mut Board, card_id: &str, comment_id: &str) -> Result<(), String> {
    let card_index = card_index(board, card_id)?;
    let position = board.cards[card_index]
        .comments
        .iter()
        .position(|item| item.id == comment_id)
        .ok_or_else(|| format!("Comment not found: {comment_id}"))?;
    if board.cards[card_index].comments[position].author != "user" {
        return Err("Only user comments can be deleted".to_string());
    }
    board.cards[card_index].comments.remove(position);
    board.cards[card_index].updated_at = now_iso();
    Ok(())
}

pub fn apply_checklist_add(board: &mut Board, card_id: &str, texts: &[String]) -> Result<(), String> {
    let texts: Vec<String> = texts
        .iter()
        .filter_map(|text| sanitize_text(&Value::String(text.clone()), CHECKLIST_ITEM_MAX))
        .collect();
    if texts.is_empty() {
        return Err("Invalid checklist item text".to_string());
    }
    let card_index = card_index(board, card_id)?;
    let checklist = board.cards[card_index].checklist.get_or_insert_with(Vec::new);
    if checklist.len() + texts.len() > CHECKLIST_MAX {
        return Err(format!("Checklist is full (max {CHECKLIST_MAX} items)"));
    }
    for text in texts {
        checklist.push(ChecklistItem { id: new_id("k"), text, done: false });
    }
    board.cards[card_index].updated_at = now_iso();
    Ok(())
}

pub fn apply_checklist_update(board: &mut Board, card_id: &str, item_id: &str, text: &Value) -> Result<(), String> {
    let text = sanitize_text(text, CHECKLIST_ITEM_MAX).ok_or("Invalid checklist item text")?;
    if !is_valid_id(item_id, "k") {
        return Err(format!("Invalid checklist item id: {item_id}"));
    }
    let card_index = card_index(board, card_id)?;
    let checklist = board.cards[card_index].checklist.get_or_insert_with(Vec::new);
    let position = checklist.iter().position(|item| item.id == item_id).ok_or_else(|| format!("Checklist item not found: {item_id}"))?;
    checklist[position].text = text;
    board.cards[card_index].updated_at = now_iso();
    Ok(())
}

pub fn apply_checklist_remove(board: &mut Board, card_id: &str, item_id: &str) -> Result<(), String> {
    if !is_valid_id(item_id, "k") {
        return Err(format!("Invalid checklist item id: {item_id}"));
    }
    let card_index = card_index(board, card_id)?;
    let empty = {
        let checklist = board.cards[card_index].checklist.get_or_insert_with(Vec::new);
        let position = checklist.iter().position(|item| item.id == item_id).ok_or_else(|| format!("Checklist item not found: {item_id}"))?;
        checklist.remove(position);
        checklist.is_empty()
    };
    if empty {
        board.cards[card_index].checklist = None;
    }
    board.cards[card_index].updated_at = now_iso();
    Ok(())
}

pub fn apply_checklist_toggle(board: &mut Board, card_id: &str, item_id: &str, done: bool) -> Result<(), String> {
    if !is_valid_id(item_id, "k") {
        return Err(format!("Invalid checklist item id: {item_id}"));
    }
    let card_index = card_index(board, card_id)?;
    let checklist = board.cards[card_index].checklist.get_or_insert_with(Vec::new);
    let position = checklist.iter().position(|item| item.id == item_id).ok_or_else(|| format!("Checklist item not found: {item_id}"))?;
    checklist[position].done = done;
    board.cards[card_index].updated_at = now_iso();
    Ok(())
}

pub fn block_key_matches(item: &BlockRef, entry: &BlockRef) -> bool {
    item.project.as_deref().unwrap_or_default() == entry.project.as_deref().unwrap_or_default()
        && item.board_id.as_deref().unwrap_or_default() == entry.board_id.as_deref().unwrap_or_default()
        && item.card_id == entry.card_id
}

pub fn apply_blocks_add(board: &mut Board, card_id: &str, entries: &[BlockRef]) -> Result<(), String> {
    let card_index = card_index(board, card_id)?;
    let source_title = board.cards[card_index].title.clone();
    let mut added: Vec<BlockRef> = Vec::new();
    for entry in entries {
        if entry.project.is_none() && entry.board_id.is_none() && entry.card_id == card_id {
            return Err("A card cannot block itself".to_string());
        }
        let duplicate = board.cards[card_index].blocks.iter().flatten().any(|item| block_key_matches(item, entry));
        if duplicate {
            continue;
        }
        board.cards[card_index].blocks.get_or_insert_with(Vec::new).push(entry.clone());
        added.push(entry.clone());
    }
    let total = board.cards[card_index].blocks.as_ref().map_or(0, Vec::len);
    if total > BLOCKS_MAX {
        return Err(format!("Blocks list is full (max {BLOCKS_MAX})"));
    }
    board.cards[card_index].updated_at = now_iso();
    for entry in added {
        if entry.project.is_some() || entry.board_id.is_some() {
            continue;
        }
        let reverse = BlockRef {
            id: entry.id.clone(),
            card_id: card_id.to_string(),
            board_id: None,
            project: None,
            title: source_title.clone(),
            at: entry.at.clone(),
        };
        apply_blocked_by_add(board, &entry.card_id, &[reverse])?;
    }
    Ok(())
}

pub fn apply_blocks_remove(board: &mut Board, card_id: &str, item_id: &str) -> Result<(), String> {
    if !is_valid_id(item_id, "x") {
        return Err(format!("Invalid block item id: {item_id}"));
    }
    let card_index = card_index(board, card_id)?;
    let (removed, empty) = {
        let blocks = board.cards[card_index].blocks.get_or_insert_with(Vec::new);
        let position = blocks.iter().position(|item| item.id == item_id).ok_or_else(|| format!("Block not found: {item_id}"))?;
        let removed = blocks.remove(position);
        (removed, blocks.is_empty())
    };
    if empty {
        board.cards[card_index].blocks = None;
    }
    board.cards[card_index].updated_at = now_iso();
    if removed.project.is_none() && removed.board_id.is_none() {
        apply_blocked_by_remove(board, &removed.card_id, &removed.id)?;
    }
    Ok(())
}

pub fn apply_blocked_by_add(board: &mut Board, card_id: &str, entries: &[BlockRef]) -> Result<(), String> {
    let card_index = card_index(board, card_id)?;
    for entry in entries {
        let duplicate = board.cards[card_index].blocked_by.iter().flatten().any(|item| block_key_matches(item, entry));
        if duplicate {
            continue;
        }
        board.cards[card_index].blocked_by.get_or_insert_with(Vec::new).push(entry.clone());
    }
    board.cards[card_index].updated_at = now_iso();
    Ok(())
}

pub fn apply_blocked_by_remove(board: &mut Board, card_id: &str, item_id: &str) -> Result<(), String> {
    if !is_valid_id(item_id, "x") {
        return Err(format!("Invalid block item id: {item_id}"));
    }
    let card_index = card_index(board, card_id)?;
    let empty = {
        let blocked_by = board.cards[card_index].blocked_by.get_or_insert_with(Vec::new);
        let position = blocked_by.iter().position(|item| item.id == item_id).ok_or_else(|| format!("Block not found: {item_id}"))?;
        blocked_by.remove(position);
        blocked_by.is_empty()
    };
    if empty {
        board.cards[card_index].blocked_by = None;
    }
    board.cards[card_index].updated_at = now_iso();
    Ok(())
}

pub fn apply_column_create(board: &mut Board, name: &Value) -> Result<(), String> {
    let column_name = sanitize_name(name).ok_or("Invalid column name")?;
    board.columns.push(Column { id: new_id("col"), name: column_name });
    Ok(())
}

pub fn apply_column_rename(board: &mut Board, column_id: &str, name: &Value) -> Result<(), String> {
    column_index(board, column_id)?;
    let column_name = sanitize_name(name).ok_or("Invalid column name")?;
    if let Some(column) = board.columns.iter_mut().find(|column| column.id == column_id) {
        column.name = column_name;
    }
    Ok(())
}

pub fn apply_column_delete(board: &mut Board, column_id: &str) -> Result<(), String> {
    column_index(board, column_id)?;
    if board.columns.len() == 1 {
        return Err("Cannot delete the last column".to_string());
    }
    let backlog = backlog_column_id(board);
    let target_id = if backlog == column_id {
        board.columns.iter().find(|column| column.id != column_id).expect("more than one column").id.clone()
    } else {
        backlog
    };
    let now = now_iso();
    let mut moved: Vec<Card> = board
        .cards
        .iter()
        .filter(|card| card.column_id == column_id)
        .cloned()
        .collect();
    moved.sort_by_key(|card| card.order);
    let target_count = board.cards.iter().filter(|card| card.column_id == target_id).count();
    for (index, card) in moved.iter_mut().enumerate() {
        card.column_id = target_id.clone();
        card.order = target_count as i64 + index as i64;
        card.updated_at = now.clone();
    }
    board.columns.retain(|column| column.id != column_id);
    board.cards.retain(|card| card.column_id != column_id);
    board.cards.extend(moved);
    Ok(())
}

pub fn apply_column_clear(board: &mut Board, column_id: &str) -> Result<(), String> {
    column_index(board, column_id)?;
    board.cards.retain(|card| card.column_id != column_id);
    Ok(())
}

pub fn apply_column_cards_move(board: &mut Board, column_id: &str, target_column: &str) -> Result<Option<()>, String> {
    column_index(board, column_id)?;
    column_index(board, target_column)?;
    if column_id == target_column {
        return Ok(None);
    }
    let now = now_iso();
    let mut moved: Vec<Card> = board
        .cards
        .iter()
        .filter(|card| card.column_id == column_id)
        .cloned()
        .collect();
    moved.sort_by_key(|card| card.order);
    let target_count = board.cards.iter().filter(|card| card.column_id == target_column).count();
    for (index, card) in moved.iter_mut().enumerate() {
        card.column_id = target_column.to_string();
        card.order = target_count as i64 + index as i64;
        card.updated_at = now.clone();
    }
    board.cards.retain(|card| card.column_id != column_id);
    board.cards.extend(moved);
    Ok(Some(()))
}

pub fn apply_column_move(board: &mut Board, column_id: &str, index: i64) -> Result<(), String> {
    let position = column_index(board, column_id)?;
    let index = index.clamp(0, board.columns.len() as i64 - 1) as usize;
    let column = board.columns.remove(position);
    board.columns.insert(index, column);
    Ok(())
}

pub fn apply_workflow_set(board: &mut Board, column_id: &str, text: &str) -> Result<(), String> {
    column_index(board, column_id)?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("Invalid workflow text".to_string());
    }
    let next = Workflow {
        column_id: column_id.to_string(),
        text: trimmed.chars().take(WORKFLOW_MAX).collect(),
    };
    match board.workflows.iter().position(|item| item.column_id == column_id) {
        Some(position) => board.workflows[position] = next,
        None => board.workflows.push(next),
    }
    Ok(())
}

pub fn apply_workflow_delete(board: &mut Board, column_id: &str) -> Result<(), String> {
    board.workflows.retain(|item| item.column_id != column_id);
    Ok(())
}

pub struct WorkflowSection {
    pub name: String,
    pub text: String,
}

fn leading_backslashes(line: &str) -> usize {
    line.chars().take_while(|ch| *ch == '\\').count()
}

fn heading_like(line: &str) -> bool {
    let rest = &line[leading_backslashes(line)..];
    rest.starts_with("# ")
}

pub fn serialize_workflow_markdown(board: &Board) -> Result<String, String> {
    let mut lines: Vec<String> = Vec::new();
    for column in &board.columns {
        if column.name.contains('\n') || column.name.contains('\r') {
            return Err("Column name cannot contain line breaks".to_string());
        }
        lines.push(format!("# {}", column.name));
        let Some(workflow) = board.workflows.iter().find(|item| item.column_id == column.id) else {
            continue;
        };
        for line in workflow.text.split('\n') {
            lines.push(if heading_like(line) { format!("\\{line}") } else { line.to_string() });
        }
    }
    Ok(format!("{}\n", lines.join("\n")))
}

pub fn parse_workflow_markdown(markdown: &str) -> Result<Vec<WorkflowSection>, String> {
    let text = markdown.strip_prefix('\u{FEFF}').unwrap_or(markdown);
    let mut sections: Vec<WorkflowSection> = Vec::new();
    let mut name: Option<String> = None;
    let mut body: Vec<String> = Vec::new();
    for raw_line in text.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if let Some(heading) = line.strip_prefix("# ") {
            if let Some(current) = name.take() {
                sections.push(WorkflowSection { name: current, text: body.join("\n").trim().to_string() });
                body.clear();
            }
            let column_name = sanitize_name(&Value::String(heading.to_string())).ok_or("Invalid workflow column name")?;
            if sections.iter().any(|section| section.name == column_name) {
                return Err(format!("Duplicate workflow column: {column_name}"));
            }
            name = Some(column_name);
            continue;
        }
        if name.is_none() {
            if !line.trim().is_empty() {
                return Err("Unexpected text before the first column heading".to_string());
            }
            continue;
        }
        let escapes = leading_backslashes(line);
        body.push(if escapes >= 1 && line[escapes..].starts_with("# ") { line[1..].to_string() } else { line.to_string() });
    }
    if let Some(current) = name {
        sections.push(WorkflowSection { name: current, text: body.join("\n").trim().to_string() });
    }
    if sections.is_empty() {
        return Err("No column headings in file".to_string());
    }
    for section in &sections {
        if section.text.chars().count() > WORKFLOW_MAX {
            return Err("Workflow text is too long".to_string());
        }
    }
    Ok(sections)
}

pub fn apply_workflow_import(board: &mut Board, sections: &[WorkflowSection]) -> Result<(), String> {
    let mut names: Vec<String> = Vec::new();
    for section in sections {
        let name = sanitize_name(&Value::String(section.name.clone())).ok_or("Invalid workflow column name")?;
        if section.text.trim().chars().count() > WORKFLOW_MAX {
            return Err("Workflow text is too long".to_string());
        }
        if names.contains(&name) {
            return Err(format!("Duplicate workflow column: {name}"));
        }
        names.push(name);
    }
    let mut left_id: Option<String> = None;
    for section in sections {
        let name = sanitize_name(&Value::String(section.name.clone())).expect("names validated");
        let found = board.columns.iter().find(|column| column.name == name).map(|column| column.id.clone());
        if let Some(column_id) = found {
            left_id = Some(column_id.clone());
            if section.text.trim().is_empty() {
                apply_workflow_delete(board, &column_id)?;
            } else {
                apply_workflow_set(board, &column_id, &section.text)?;
            }
            continue;
        }
        apply_column_create(board, &Value::String(name.clone()))?;
        let new_column = board.columns.last().expect("column created").clone();
        let new_id = new_column.id.clone();
        let insert_at = match left_id.as_ref() {
            Some(left) => board.columns.iter().position(|column| column.id == *left).map(|index| index + 1).unwrap_or(0),
            None => 0,
        };
        board.columns.remove(board.columns.len() - 1);
        board.columns.insert(insert_at, new_column);
        if !section.text.trim().is_empty() {
            apply_workflow_set(board, &new_id, &section.text)?;
        }
        left_id = Some(new_id);
    }
    Ok(())
}

pub fn board_json(board: &Board) -> Value {
    serde_json::to_value(board).expect("board serializes")
}