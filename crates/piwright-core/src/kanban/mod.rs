pub(crate) mod model;
mod root;
mod store;

use std::sync::{Arc, OnceLock, RwLock};

use serde_json::{json, Value};

use crate::files::FileHub;
use crate::git::exec::{body, fail, project_of, Project, INVALID_REQUEST};
use crate::kanban::model::{
    apply_blocked_by_add, apply_blocked_by_remove, apply_blocks_add, apply_blocks_remove, apply_board_rename,
    apply_card_comment, apply_card_create, apply_card_delete, apply_card_move, block_key_matches,
    apply_card_qa, apply_card_update, apply_checklist_add, apply_checklist_remove, apply_checklist_toggle,
    apply_checklist_update, apply_column_cards_move, apply_column_clear, apply_column_create,
    apply_column_delete, apply_column_move, apply_column_rename, apply_comment_delete,
    apply_comment_update, apply_workflow_delete, apply_workflow_import, apply_workflow_set,
    board_json, create_default_board, is_valid_id, is_valid_image_path, new_id, now_iso, parse_workflow_markdown,
    sanitize_name, sanitize_text, serialize_workflow_markdown, BlockRef, Comment, CommitRef, QaEntry, SessionRef, Board,
    COMMENT_MAX, QA_MAX, ROLE_MAX,
};
use crate::kanban::root::{boards_dir, kanban_root};
use crate::project_fs::ProjectFs;
use crate::kanban::store::{
    cas_mutate, create_board_file, delete_board_file, get_attachment, list_boards, MutationOutcome,
    put_attachment, quarantined_names, read_board,
};
use crate::rpc::frames::{ClientFrame, ServerFrame};
use crate::shell::ShellHost;
use crate::window_state::user_data_dir;

pub type ShellSlot = Arc<RwLock<Option<Arc<dyn ShellHost>>>>;

const SHELL_UNAVAILABLE: &str = "shell unavailable";
const MAX_THEME_FILE_BYTES: usize = 512 * 1024;
const MAX_WORKFLOW_FILE_BYTES: usize = 2 * 1024 * 1024;
const THEME_DOC_MAX: usize = 200;
const THEME_NAME_MAX: usize = 40;
const THEME_ACCENTS_MAX: usize = 12;

const THEME_ID_RE: &str = r"^[a-z0-9][a-z0-9._-]{1,31}$";
const THEME_COLOR_RE: &str = r"^(#[0-9a-f]{3,8}|rgba?\(\s*[\d.]+%?\s*,\s*[\d.]+%?\s*,\s*[\d.]+%?\s*(,\s*[\d.]+%?\s*)?\)|hsla?\(\s*[\d.]+(deg)?\s*,\s*[\d.]+%?\s*,\s*[\d.]+%?\s*(,\s*[\d.]+%?\s*)?\)|[a-z]{3,20})$";

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Theme {
    pub id: String,
    pub name: String,
    pub accents: Vec<String>,
    pub column_tint: String,
    pub column_border: String,
    pub card_tint: String,
    pub card_border: String,
    pub badge: String,
}

fn theme_id_re() -> &'static fancy_regex::Regex {
    static RE: OnceLock<fancy_regex::Regex> = OnceLock::new();
    RE.get_or_init(|| fancy_regex::Regex::new(THEME_ID_RE).expect("valid theme id regex"))
}

fn theme_color_re() -> &'static fancy_regex::Regex {
    static RE: OnceLock<fancy_regex::Regex> = OnceLock::new();
    RE.get_or_init(|| fancy_regex::Regex::new(THEME_COLOR_RE).expect("valid theme color regex"))
}

fn is_theme_id(id: &str) -> bool {
    theme_id_re().is_match(id).unwrap_or(false)
}

fn is_builtin_theme(id: &str) -> bool {
    matches!(id, "slate" | "ocean" | "forest" | "sunset")
}

fn builtin_themes() -> Vec<Theme> {
    vec![
        Theme {
            id: "slate".to_string(),
            name: "Slate".to_string(),
            accents: vec!["#38bdf8", "#f59e0b", "#8b5cf6", "#10b981", "#f43f5e"]
                .into_iter().map(String::from).collect(),
            column_tint: "#38bdf818".to_string(),
            column_border: "#38bdf855".to_string(),
            card_tint: "#38bdf812".to_string(),
            card_border: "#38bdf840".to_string(),
            badge: "#38bdf8".to_string(),
        },
        Theme {
            id: "ocean".to_string(),
            name: "Ocean".to_string(),
            accents: vec!["#2dd4bf", "#38bdf8", "#818cf8", "#a78bfa", "#34d399"]
                .into_iter().map(String::from).collect(),
            column_tint: "#2dd4bf18".to_string(),
            column_border: "#2dd4bf55".to_string(),
            card_tint: "#2dd4bf12".to_string(),
            card_border: "#2dd4bf40".to_string(),
            badge: "#2dd4bf".to_string(),
        },
        Theme {
            id: "forest".to_string(),
            name: "Forest".to_string(),
            accents: vec!["#4ade80", "#a3e635", "#2dd4bf", "#facc15", "#fb923c"]
                .into_iter().map(String::from).collect(),
            column_tint: "#4ade8018".to_string(),
            column_border: "#4ade8055".to_string(),
            card_tint: "#4ade8012".to_string(),
            card_border: "#4ade8040".to_string(),
            badge: "#4ade80".to_string(),
        },
        Theme {
            id: "sunset".to_string(),
            name: "Sunset".to_string(),
            accents: vec!["#fb7185", "#f97316", "#f43f5e", "#e879f9", "#facc15"]
                .into_iter().map(String::from).collect(),
            column_tint: "#fb718518".to_string(),
            column_border: "#fb718555".to_string(),
            card_tint: "#fb718512".to_string(),
            card_border: "#fb718540".to_string(),
            badge: "#fb7185".to_string(),
        },
    ]
}

fn theme_color(value: &Value) -> Option<String> {
    let text = value.as_str()?.trim().to_lowercase();
    if text.is_empty() || text.len() > 48 {
        return None;
    }
    if !theme_color_re().is_match(&text).unwrap_or(false) {
        return None;
    }
    Some(text)
}

fn parse_theme(raw: &Value) -> Option<Theme> {
    let record = raw.as_object()?;
    let id = record.get("id")?.as_str()?.trim().to_lowercase();
    if id.is_empty() || !is_theme_id(&id) || is_builtin_theme(&id) {
        return None;
    }
    let accents_raw = record.get("accents")?.as_array()?;
    if accents_raw.is_empty() || accents_raw.len() > THEME_ACCENTS_MAX {
        return None;
    }
    let accents: Vec<String> = accents_raw.iter().flat_map(theme_color).collect();
    if accents.len() != accents_raw.len() {
        return None;
    }
    let name = record
        .get("name")
        .and_then(Value::as_str)
        .map(|name| name.trim().chars().take(THEME_NAME_MAX).collect::<String>())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| id.clone());
    Some(Theme {
        id,
        name,
        accents,
        column_tint: theme_color(record.get("columnTint")?)?,
        column_border: theme_color(record.get("columnBorder")?)?,
        card_tint: theme_color(record.get("cardTint")?)?,
        card_border: theme_color(record.get("cardBorder")?)?,
        badge: theme_color(record.get("badge")?)?,
    })
}

fn parse_theme_doc(raw: &Value) -> Vec<Theme> {
    let list: &[Value] = match raw {
        Value::Array(list) => list,
        Value::Object(record) => record.get("themes").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]),
        _ => &[],
    };
    let mut seen: Vec<String> = Vec::new();
    let mut themes: Vec<Theme> = Vec::new();
    for item in list.iter().take(THEME_DOC_MAX) {
        if let Some(theme) = parse_theme(item) {
            if !seen.contains(&theme.id) {
                seen.push(theme.id.clone());
                themes.push(theme);
            }
        }
    }
    themes
}

fn themes_file() -> std::path::PathBuf {
    user_data_dir().join("kanban-themes.json")
}

async fn scope_themes_file(project: Option<&Project>) -> std::path::PathBuf {
    match project {
        Some(project) => match kanban_root(project, &mut ProjectFs::Host).await {
            Ok(root) => std::path::Path::new(&root).join(".piwright").join("kanban-themes.json"),
            Err(_) => themes_file(),
        },
        None => themes_file(),
    }
}

fn theme_project(args: &[Value], index: usize) -> Option<Project> {
    let row = args.get(index)?.as_object()?;
    let kind = row.get("kind")?.as_str()?;
    if kind != "native" && kind != "wsl" {
        return None;
    }
    let dir = row.get("dir")?.as_str()?;
    let server_id = row.get("serverId").and_then(Value::as_str).map(str::to_string);
    Some(Project { kind: kind.to_string(), dir: dir.to_string(), server_id })
}

fn read_themes(file: &std::path::Path) -> Vec<Theme> {
    let text = match std::fs::read_to_string(file) {
        Ok(text) => text,
        Err(_) => return Vec::new(),
    };
    serde_json::from_str::<Value>(&text)
        .ok()
        .as_ref()
        .map(parse_theme_doc)
        .unwrap_or_default()
}

fn serialize_themes(themes: &[Theme]) -> String {
    let doc = json!({ "version": 1, "themes": themes });
    format!("{}\n", serde_json::to_string_pretty(&doc).expect("themes serialize"))
}

fn write_themes(file: &std::path::Path, themes: &[Theme]) -> Result<(), String> {
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    if file.exists() {
        let _ = std::fs::copy(file, file.with_extension("json.bak"));
    }
    let tmp = file.with_extension("json.tmp");
    std::fs::write(&tmp, serialize_themes(themes)).map_err(|error| error.to_string())?;
    std::fs::rename(&tmp, file).map_err(|error| error.to_string())
}

fn import_themes_from_json(file: &std::path::Path, text: &str) -> Result<(usize, usize), String> {
    if text.len() > MAX_THEME_FILE_BYTES {
        return Err("Theme file is too large".to_string());
    }
    let incoming = serde_json::from_str::<Value>(text).ok().as_ref().map(parse_theme_doc).unwrap_or_default();
    if incoming.is_empty() {
        return Err("No valid themes in file".to_string());
    }
    let current = read_themes(file);
    let known: Vec<String> = current.iter().map(|theme| theme.id.clone()).collect();
    let mut next = current.clone();
    for theme in &incoming {
        match next.iter().position(|item| item.id == theme.id) {
            Some(position) => next[position] = theme.clone(),
            None => next.push(theme.clone()),
        }
    }
    let imported = incoming.iter().filter(|theme| !known.contains(&theme.id)).count();
    write_themes(file, &next)?;
    Ok((imported, incoming.len() - imported))
}

fn themes_json(themes: &[Theme]) -> Value {
    Value::Array(themes.iter().map(|theme| serde_json::to_value(theme).expect("theme serializes")).collect())
}

fn shell_host(shell: &ShellSlot) -> Option<Arc<dyn ShellHost>> {
    shell.read().unwrap().clone()
}

pub async fn record_qa(project: &Project, session_id: &str, qa: Vec<(String, String)>, hub: &FileHub) {
    if session_id.is_empty() || qa.is_empty() {
        return;
    }
    let mut fs = match ProjectFs::open(project, hub).await {
        Ok(fs) => fs,
        Err(_) => return,
    };
    let root = match kanban_root(project, &mut fs).await {
        Ok(root) => root,
        Err(_) => return,
    };
    let dir = boards_dir(&fs, &root);
    let at = model::now_iso();
    let entries: Vec<QaEntry> = qa
        .iter()
        .filter_map(|(question, answer)| {
            let q = sanitize_text(&Value::String(question.clone()), QA_MAX)?;
            let a = sanitize_text(&Value::String(answer.clone()), QA_MAX)?;
            Some(QaEntry {
                id: model::new_id("q"),
                question: q,
                answer: a,
                at: at.clone(),
            })
        })
        .collect();
    if entries.is_empty() {
        return;
    }
    let listing = match fs.list(&dir).await {
        Ok(entries) => entries,
        Err(_) => return,
    };
    for entry in listing {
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
        let board = match read_board(&mut fs, &dir, board_id).await {
            Some(board) => board,
            None => continue,
        };
        let card_ids: Vec<String> = board
            .cards
            .iter()
            .filter(|card| {
                card.sessions
                    .as_ref()
                    .map(|sessions| sessions.iter().any(|s| s.id == session_id))
                    .unwrap_or(false)
            })
            .map(|card| card.id.clone())
            .collect();
        if card_ids.is_empty() {
            continue;
        }
        let _ = cas_mutate(&mut fs, &dir, board_id, None, &|board| {
            for card_id in &card_ids {
                if let Err(error) = apply_card_qa(board, card_id, &entries) {
                    return MutationOutcome::Fail(error);
                }
            }
            MutationOutcome::Changed(board.clone())
        })
        .await;
    }
}

pub async fn invoke(frame: &ClientFrame, shell: ShellSlot, hub: &FileHub) -> ServerFrame {
    let id = frame.id;
    let args = &frame.args;
    match frame.channel.as_str() {
        "kanban:boards" => boards(id, args, hub).await,
        "kanban:board-get" => board_get(id, args, hub).await,
        "kanban:board-create" => board_create(id, args, hub).await,
        "kanban:board-rename" => board_rename(id, args, hub).await,
        "kanban:board-delete" => board_delete(id, args, hub).await,
        "kanban:card-create" => card_create(id, args, hub).await,
        "kanban:card-update" => card_update(id, args, hub).await,
        "kanban:card-delete" => card_delete(id, args, hub).await,
        "kanban:card-move" => card_move(id, args, hub).await,
        "kanban:card-comment" => card_comment(id, args, hub).await,
        "kanban:comment-update" => comment_update(id, args, hub).await,
        "kanban:comment-delete" => comment_delete(id, args, hub).await,
        "kanban:checklist-update" => checklist_update(id, args, hub).await,
        "kanban:blocks-update" => blocks_update(id, args, hub).await,
        "kanban:column-create" => column_create(id, args, hub).await,
        "kanban:column-rename" => column_rename(id, args, hub).await,
        "kanban:column-delete" => column_delete(id, args, hub).await,
        "kanban:column-move" => column_move(id, args, hub).await,
        "kanban:column-clear" => column_clear(id, args, hub).await,
        "kanban:column-cards-move" => column_cards_move(id, args, hub).await,
        "kanban:workflow-set" => workflow_set(id, args, hub).await,
        "kanban:workflow-delete" => workflow_delete(id, args, hub).await,
        "kanban:workflow-export" => workflow_export(id, args, &shell, hub).await,
        "kanban:workflow-import" => workflow_import(id, args, &shell, hub).await,
        "kanban:attachment-put" => attachment_put(id, args, hub).await,
        "kanban:attachment-get" => attachment_get(id, args, hub).await,
        "kanban:theme-list" => theme_list(id, args).await,
        "kanban:theme-import" => theme_import(id, args, &shell).await,
        "kanban:theme-import-data" => theme_import_data(id, args).await,
        "kanban:theme-export" => theme_export(id, args, &shell).await,
        "kanban:theme-export-data" => theme_export_data(id, args).await,
        "kanban:theme-delete" => theme_delete(id, args).await,
        _ => ServerFrame::Result {
            id,
            ok: false,
            value: None,
            error: Some("not_ported".to_string()),
        },
    }
}

async fn board_root(
    id: u64,
    project: &Project,
    hub: &FileHub,
    payload: Value,
) -> Result<(ProjectFs, String), ServerFrame> {
    let mut fs = match ProjectFs::open(project, hub).await {
        Ok(fs) => fs,
        Err(error) => return Err(fail(id, &error, payload.clone())),
    };
    let root = match kanban_root(project, &mut fs).await {
        Ok(root) => root,
        Err(error) => return Err(fail(id, &error, payload)),
    };
    Ok((fs, root))
}

async fn boards(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, "Invalid project", json!({"boards": []})),
    };
    let (mut fs, root) = match board_root(id, &project, hub, json!({"boards": []})).await {
        Ok(pair) => pair,
        Err(frame) => return frame,
    };
    let dir = boards_dir(&fs, &root);
    let boards: Vec<Value> = list_boards(&mut fs, &dir)
        .await
        .into_iter()
        .map(|board| json!({"id": board.id, "name": board.name, "rev": board.rev, "columns": board.columns, "cards": board.cards}))
        .collect();
    body(id, json!({"ok": true, "error": null, "boards": boards}))
}

async fn board_get(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let (mut fs, root) = match board_root(id, &project, hub, json!({"board": null})).await {
        Ok(pair) => pair,
        Err(frame) => return frame,
    };
    let dir = boards_dir(&fs, &root);
    match read_board(&mut fs, &dir, board_id).await {
        Some(board) => body(id, json!({"ok": true, "error": null, "board": board_json(&board)})),
        None => {
            let quarantined = quarantined_names(&mut fs, &dir, board_id).await;
            if !quarantined.is_empty() {
                return fail(
                    id,
                    &format!("Board file is corrupted, quarantined: {}", quarantined.join(", ")),
                    json!({"board": null}),
                );
            }
            fail(id, &format!("Board not found: {board_id}"), json!({"board": null}))
        }
    }
}

async fn board_create(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let name = match args.get(1).and_then(Value::as_str) {
        Some(name) => name,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let (mut fs, root) = match board_root(id, &project, hub, json!({"board": null})).await {
        Ok(pair) => pair,
        Err(frame) => return frame,
    };
    let dir = boards_dir(&fs, &root);
    let board = create_default_board(
        sanitize_name(&Value::String(name.to_string())).as_deref().unwrap_or("Default"),
        &model::new_id("b"),
    );
    match create_board_file(&mut fs, &dir, &board).await {
        Ok(()) => body(id, json!({"ok": true, "error": null, "board": board_json(&board)})),
        Err(error) => fail(id, &error, json!({"board": null})),
    }
}

async fn board_rename(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let name = match args.get(2).and_then(Value::as_str) {
        Some(name) => name,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    mutate(id, &project, hub, board_id, None, |board| match apply_board_rename(board, &Value::String(name.to_string())) {
        Ok(()) => MutationOutcome::Changed(board.clone()),
        Err(error) => MutationOutcome::Fail(error),
    })
    .await
}

async fn board_delete(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, INVALID_REQUEST, json!({})),
    };
    let (mut fs, root) = match board_root(id, &project, hub, json!({})).await {
        Ok(pair) => pair,
        Err(frame) => return frame,
    };
    let dir = boards_dir(&fs, &root);
    match delete_board_file(&mut fs, &dir, board_id).await {
        Ok(()) => body(id, json!({"ok": true, "error": null})),
        Err(error) => fail(id, &error, json!({})),
    }
}

fn input_arg(args: &[Value]) -> Option<&serde_json::Map<String, Value>> {
    args.get(2)?.as_object()
}

fn expected_rev(input: &serde_json::Map<String, Value>) -> Option<u64> {
    input.get("rev").and_then(Value::as_u64)
}

async fn mutate(
    id: u64,
    project: &Project,
    hub: &FileHub,
    board_id: &str,
    expected_rev: Option<u64>,
    action: impl Fn(&mut Board) -> MutationOutcome,
) -> ServerFrame {
    let (mut fs, root) = match board_root(id, project, hub, json!({"board": null})).await {
        Ok(pair) => pair,
        Err(frame) => return frame,
    };
    let dir = boards_dir(&fs, &root);
    match cas_mutate(&mut fs, &dir, board_id, expected_rev, &action).await {
        Ok(board) => body(id, json!({"ok": true, "error": null, "board": board})),
        Err(error) => fail(id, &error, json!({"board": null})),
    }
}

async fn card_create(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let input = match input_arg(args) {
        Some(input) => input,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let title = input.get("title").unwrap_or(&Value::Null);
    let description = input.get("description");
    let column_id = input.get("columnId").and_then(Value::as_str);
    mutate(id, &project, hub, board_id, None, move |board| match apply_card_create(board, title, description, column_id) {
        Ok(()) => MutationOutcome::Changed(board.clone()),
        Err(error) => MutationOutcome::Fail(error),
    })
    .await
}

async fn card_update(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let input = match input_arg(args) {
        Some(input) => input,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    if !is_valid_id(input.get("id").and_then(Value::as_str).unwrap_or(""), "c") {
        return fail(id, "Invalid card id", json!({"board": null}));
    }
    let rev = expected_rev(input);
    let card_id = input.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let title = input.get("title");
    let description = input.get("description");
    let images = input.get("images");
    mutate(id, &project, hub, board_id, rev, move |board| match apply_card_update(board, &card_id, title, description, images) {
        Ok(()) => MutationOutcome::Changed(board.clone()),
        Err(error) => MutationOutcome::Fail(error),
    })
    .await
}

async fn card_delete(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let card_id = match args.get(2).and_then(Value::as_str) {
        Some(card_id) => card_id,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    mutate(id, &project, hub, board_id, None, move |board| match apply_card_delete(board, card_id) {
        Ok(()) => MutationOutcome::Changed(board.clone()),
        Err(error) => MutationOutcome::Fail(error),
    })
    .await
}

async fn card_move(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let input = match input_arg(args) {
        Some(input) => input,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let card_id = input.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let column_id = input.get("columnId").and_then(Value::as_str).unwrap_or("").to_string();
    let index = input.get("index").and_then(Value::as_i64);
    mutate(id, &project, hub, board_id, None, move |board| match apply_card_move(board, &card_id, &column_id, index) {
        Ok(()) => MutationOutcome::Changed(board.clone()),
        Err(error) => MutationOutcome::Fail(error),
    })
    .await
}

async fn card_comment(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let input = match input_arg(args) {
        Some(input) => input,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let card_id = input.get("cardId").and_then(Value::as_str).unwrap_or("").to_string();
    let text = input.get("text").unwrap_or(&Value::Null);
    let comment_text = match sanitize_text(text, COMMENT_MAX) {
        Some(comment_text) => comment_text,
        None => return fail(id, "Invalid comment text", json!({"board": null})),
    };
    let images: Vec<String> = input
        .get("images")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(Value::as_str)
                .filter(|path| is_valid_image_path(path))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let session = input.get("session").and_then(Value::as_object).and_then(|record| {
        let session_id = record.get("id")?.as_str()?;
        let title = record.get("title")?.as_str()?;
        if session_id.is_empty() || title.is_empty() {
            return None;
        }
        Some(SessionRef { id: session_id.to_string(), title: title.to_string() })
    });
    let commits: Vec<CommitRef> = input
        .get("commits")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|item| {
                    let record = item.as_object()?;
                    let hash = record.get("hash")?.as_str()?;
                    let message = record.get("message")?.as_str()?;
                    if hash.is_empty() {
                        return None;
                    }
                    Some(CommitRef { hash: hash.to_string(), message: message.to_string() })
                })
                .collect()
        })
        .unwrap_or_default();
    let comment = Comment {
        id: model::new_id("m"),
        author: "user".to_string(),
        text: comment_text,
        images,
        at: model::now_iso(),
        role: input.get("role").and_then(|value| sanitize_text(value, ROLE_MAX)),
        session,
        commits: if commits.is_empty() { None } else { Some(commits) },
    };
    mutate(id, &project, hub, board_id, None, move |board| match apply_card_comment(board, &card_id, comment.clone()) {
        Ok(()) => MutationOutcome::Changed(board.clone()),
        Err(error) => MutationOutcome::Fail(error),
    })
    .await
}

async fn comment_update(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let input = match input_arg(args) {
        Some(input) => input,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let card_id = input.get("cardId").and_then(Value::as_str).unwrap_or("").to_string();
    let comment_id = input.get("commentId").and_then(Value::as_str).unwrap_or("").to_string();
    if card_id.is_empty() || comment_id.is_empty() {
        return unchanged(id, &project, hub, board_id).await;
    }
    let rev = expected_rev(input);
    let text = input.get("text").unwrap_or(&Value::Null);
    let images = input.get("images");
    mutate(id, &project, hub, board_id, rev, move |board| match apply_comment_update(board, &card_id, &comment_id, text, images) {
        Ok(()) => MutationOutcome::Changed(board.clone()),
        Err(error) => MutationOutcome::Fail(error),
    })
    .await
}

async fn comment_delete(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let card_id = match args.get(2).and_then(Value::as_str) {
        Some(card_id) => card_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let comment_id = match args.get(3).and_then(Value::as_str) {
        Some(comment_id) => comment_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    mutate(id, &project, hub, board_id, None, move |board| match apply_comment_delete(board, &card_id, &comment_id) {
        Ok(()) => MutationOutcome::Changed(board.clone()),
        Err(error) => MutationOutcome::Fail(error),
    })
    .await
}

async fn checklist_update(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let input = match input_arg(args) {
        Some(input) => input,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let op = input.get("op").and_then(Value::as_str).unwrap_or("");
    let card_id = input.get("cardId").and_then(Value::as_str).unwrap_or("").to_string();
    let item_id = input.get("itemId").and_then(Value::as_str).unwrap_or("").to_string();
    match op {
        "add" => {
            let items = input.get("items").and_then(Value::as_array);
            if items.map_or(true, Vec::is_empty) {
                return unchanged(id, &project, hub, board_id).await;
            }
            let texts: Vec<String> = items.unwrap().iter().filter_map(Value::as_str).map(String::from).collect();
            let rev = expected_rev(input);
            mutate(id, &project, hub, board_id, rev, move |board| match apply_checklist_add(board, &card_id, &texts) {
                Ok(()) => MutationOutcome::Changed(board.clone()),
                Err(error) => MutationOutcome::Fail(error),
            })
            .await
        }
        "update" => {
            if item_id.is_empty() {
                return unchanged(id, &project, hub, board_id).await;
            }
            let text = input.get("text").unwrap_or(&Value::Null);
            let rev = expected_rev(input);
            mutate(id, &project, hub, board_id, rev, move |board| match apply_checklist_update(board, &card_id, &item_id, text) {
                Ok(()) => MutationOutcome::Changed(board.clone()),
                Err(error) => MutationOutcome::Fail(error),
            })
            .await
        }
        "remove" => {
            if item_id.is_empty() {
                return unchanged(id, &project, hub, board_id).await;
            }
            mutate(id, &project, hub, board_id, None, move |board| match apply_checklist_remove(board, &card_id, &item_id) {
                Ok(()) => MutationOutcome::Changed(board.clone()),
                Err(error) => MutationOutcome::Fail(error),
            })
            .await
        }
        "toggle" => {
            let done = input.get("done").and_then(Value::as_bool);
            if item_id.is_empty() || done.is_none() {
                return unchanged(id, &project, hub, board_id).await;
            }
            let rev = expected_rev(input);
            mutate(id, &project, hub, board_id, rev, move |board| match apply_checklist_toggle(board, &card_id, &item_id, done.unwrap()) {
                Ok(()) => MutationOutcome::Changed(board.clone()),
                Err(error) => MutationOutcome::Fail(error),
            })
            .await
        }
        _ => unchanged(id, &project, hub, board_id).await,
    }
}

async fn unchanged(id: u64, project: &Project, hub: &FileHub, board_id: &str) -> ServerFrame {
    mutate(id, project, hub, board_id, None, |_| MutationOutcome::Unchanged).await
}

async fn blocks_update(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let input = match input_arg(args) {
        Some(input) => input,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let op = input.get("op").and_then(Value::as_str).unwrap_or("");
    let card_id = input.get("cardId").and_then(Value::as_str).unwrap_or("").to_string();
    match op {
        "add" => {
            let targets = input.get("targets").and_then(Value::as_array);
            if targets.is_none_or(Vec::is_empty) {
                return unchanged(id, &project, hub, board_id).await;
            }
            let rev = expected_rev(input);
            let (mut fs, root) = match board_root(id, &project, hub, json!({"board": null})).await {
                Ok(pair) => pair,
                Err(frame) => return frame,
            };
            let dir = boards_dir(&fs, &root);
            let source_board = match read_board(&mut fs, &dir, board_id).await {
                Some(board) => board,
                None => return fail(id, &format!("Board not found: {board_id}"), json!({"board": null})),
            };
            let mut entries: Vec<BlockRef> = Vec::new();
            for target in targets.unwrap() {
                let Some(record) = target.as_object() else {
                    continue;
                };
                let target_card_id = record.get("cardId").and_then(Value::as_str).unwrap_or("").to_string();
                let mut target_board = source_board.clone();
                if let Some(board_ref) = record.get("board").and_then(Value::as_str) {
                    let summary = list_boards(&mut fs, &dir)
                        .await
                        .into_iter()
                        .find(|board| board.id == board_ref || board.name.eq_ignore_ascii_case(board_ref));
                    match summary {
                        Some(summary) if summary.id == board_id => {}
                        Some(summary) => match read_board(&mut fs, &dir, &summary.id).await {
                            Some(board) => target_board = board,
                            None => return fail(id, &format!("Board not found: {}", summary.id), json!({"board": null})),
                        },
                        None => return fail(id, &format!("Invalid board: {board_ref}"), json!({"board": null})),
                    }
                }
                let Some(target_card) = target_board.cards.iter().find(|card| card.id == target_card_id) else {
                    return fail(
                        id,
                        &format!("Card not found: {target_card_id} on board \"{}\"", target_board.name),
                        json!({"board": null}),
                    );
                };
                let cross_board = target_board.id != source_board.id;
                entries.push(BlockRef {
                    id: new_id("x"),
                    card_id: target_card_id,
                    board_id: if cross_board { Some(target_board.id.clone()) } else { None },
                    project: None,
                    title: target_card.title.clone(),
                    at: now_iso(),
                });
            }
            let source_card = source_board.cards.iter().find(|card| card.id == card_id);
            let source_title = source_card.map(|card| card.title.clone()).unwrap_or_default();
            let existing = source_card.and_then(|card| card.blocks.as_deref()).unwrap_or_default();
            let to_add: Vec<BlockRef> = entries
                .into_iter()
                .filter(|entry| !existing.iter().any(|item| block_key_matches(item, entry)))
                .collect();
            let board_json = match cas_mutate(&mut fs, &dir, board_id, rev, &|board| match apply_blocks_add(board, &card_id, &to_add) {
                Ok(()) => MutationOutcome::Changed(board.clone()),
                Err(error) => MutationOutcome::Fail(error),
            })
            .await
            {
                Ok(board_json) => board_json,
                Err(error) => return fail(id, &error, json!({"board": null})),
            };
            for entry in &to_add {
                let Some(target_board_id) = entry.board_id.as_deref() else {
                    continue;
                };
                let reverse = BlockRef {
                    id: entry.id.clone(),
                    card_id: card_id.clone(),
                    board_id: Some(board_id.to_string()),
                    project: None,
                    title: source_title.clone(),
                    at: entry.at.clone(),
                };
                if let Err(error) = cas_mutate(&mut fs, &dir, target_board_id, None, &|board| {
                    match apply_blocked_by_add(board, &entry.card_id, std::slice::from_ref(&reverse)) {
                        Ok(()) => MutationOutcome::Changed(board.clone()),
                        Err(error) => MutationOutcome::Fail(error),
                    }
                })
                .await
                {
                    return fail(id, &error, json!({"board": null}));
                }
            }
            body(id, json!({"ok": true, "error": null, "board": board_json}))
        }
        "remove" => {
            let item_id = match input.get("itemId").and_then(Value::as_str) {
                Some(item_id) if !item_id.is_empty() => item_id.to_string(),
                _ => return unchanged(id, &project, hub, board_id).await,
            };
            let (mut fs, root) = match board_root(id, &project, hub, json!({"board": null})).await {
                Ok(pair) => pair,
                Err(frame) => return frame,
            };
            let dir = boards_dir(&fs, &root);
            let removed = read_board(&mut fs, &dir, board_id)
                .await
                .and_then(|board| board.cards.into_iter().find(|card| card.id == card_id))
                .and_then(|card| card.blocks.and_then(|blocks| blocks.into_iter().find(|item| item.id == item_id)));
            let board_json = match cas_mutate(&mut fs, &dir, board_id, None, &|board| match apply_blocks_remove(board, &card_id, &item_id) {
                Ok(()) => MutationOutcome::Changed(board.clone()),
                Err(error) => MutationOutcome::Fail(error),
            })
            .await
            {
                Ok(board_json) => board_json,
                Err(error) => return fail(id, &error, json!({"board": null})),
            };
            if let Some(removed) = removed {
                if let Some(target_board_id) = removed.board_id.clone() {
                    let target_has_card = read_board(&mut fs, &dir, &target_board_id)
                        .await
                        .is_some_and(|board| board.cards.iter().any(|card| card.id == removed.card_id));
                    if target_has_card {
                        if let Err(error) = cas_mutate(&mut fs, &dir, &target_board_id, None, &|board| {
                            match apply_blocked_by_remove(board, &removed.card_id, &removed.id) {
                                Ok(()) => MutationOutcome::Changed(board.clone()),
                                Err(error) => MutationOutcome::Fail(error),
                            }
                        })
                        .await
                        {
                            return fail(id, &error, json!({"board": null}));
                        }
                    }
                }
            }
            body(id, json!({"ok": true, "error": null, "board": board_json}))
        }
        _ => unchanged(id, &project, hub, board_id).await,
    }
}

async fn column_create(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let name = match args.get(2).and_then(Value::as_str) {
        Some(name) => name,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    mutate(id, &project, hub, board_id, None, move |board| match apply_column_create(board, &Value::String(name.to_string())) {
        Ok(()) => MutationOutcome::Changed(board.clone()),
        Err(error) => MutationOutcome::Fail(error),
    })
    .await
}

async fn column_rename(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let column_id = match args.get(2).and_then(Value::as_str) {
        Some(column_id) => column_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let name = match args.get(3).and_then(Value::as_str) {
        Some(name) => name,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    mutate(id, &project, hub, board_id, None, move |board| match apply_column_rename(board, column_id, &Value::String(name.to_string())) {
        Ok(()) => MutationOutcome::Changed(board.clone()),
        Err(error) => MutationOutcome::Fail(error),
    })
    .await
}

async fn column_delete(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let column_id = match args.get(2).and_then(Value::as_str) {
        Some(column_id) => column_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    mutate(id, &project, hub, board_id, None, move |board| match apply_column_delete(board, column_id) {
        Ok(()) => MutationOutcome::Changed(board.clone()),
        Err(error) => MutationOutcome::Fail(error),
    })
    .await
}

async fn column_move(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let column_id = match args.get(2).and_then(Value::as_str) {
        Some(column_id) => column_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let index = match args.get(3).and_then(Value::as_i64) {
        Some(index) => index,
        None => return fail(id, "Invalid column index", json!({"board": null})),
    };
    mutate(id, &project, hub, board_id, None, move |board| match apply_column_move(board, column_id, index) {
        Ok(()) => MutationOutcome::Changed(board.clone()),
        Err(error) => MutationOutcome::Fail(error),
    })
    .await
}

async fn column_clear(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let column_id = match args.get(2).and_then(Value::as_str) {
        Some(column_id) => column_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    mutate(id, &project, hub, board_id, None, move |board| match apply_column_clear(board, column_id) {
        Ok(()) => MutationOutcome::Changed(board.clone()),
        Err(error) => MutationOutcome::Fail(error),
    })
    .await
}

async fn column_cards_move(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let input = match args.get(2).and_then(Value::as_object) {
        Some(input) => input,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let column_id = input.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let target_column = input.get("targetColumnId").and_then(Value::as_str).unwrap_or("").to_string();
    mutate(id, &project, hub, board_id, None, move |board| match apply_column_cards_move(board, &column_id, &target_column) {
        Ok(None) => MutationOutcome::Unchanged,
        Ok(Some(())) => MutationOutcome::Changed(board.clone()),
        Err(error) => MutationOutcome::Fail(error),
    })
    .await
}

async fn workflow_set(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let column_id = match args.get(2).and_then(Value::as_str) {
        Some(column_id) if !column_id.is_empty() => column_id,
        _ => return fail(id, "Invalid column id", json!({"board": null})),
    };
    let text = match args.get(3).and_then(Value::as_str) {
        Some(text) => text,
        None => return fail(id, "Invalid workflow text", json!({"board": null})),
    };
    if text.trim().is_empty() {
        return fail(id, "Invalid workflow text", json!({"board": null}));
    }
    mutate(id, &project, hub, board_id, None, move |board| match apply_workflow_set(board, column_id, text) {
        Ok(()) => MutationOutcome::Changed(board.clone()),
        Err(error) => MutationOutcome::Fail(error),
    })
    .await
}

async fn workflow_delete(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let column_id = match args.get(2).and_then(Value::as_str) {
        Some(column_id) if !column_id.is_empty() => column_id,
        _ => return fail(id, "Invalid column id", json!({"board": null})),
    };
    mutate(id, &project, hub, board_id, None, move |board| match apply_workflow_delete(board, column_id) {
        Ok(()) => MutationOutcome::Changed(board.clone()),
        Err(error) => MutationOutcome::Fail(error),
    })
    .await
}

async fn workflow_export(id: u64, args: &[Value], shell: &ShellSlot, hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, "Invalid request", json!({"path": ""})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, "Invalid request", json!({"path": ""})),
    };
    let (mut fs, root) = match board_root(id, &project, hub, json!({"path": ""})).await {
        Ok(pair) => pair,
        Err(frame) => return frame,
    };
    let dir = boards_dir(&fs, &root);
    let board = match read_board(&mut fs, &dir, board_id).await {
        Some(board) => board,
        None => return fail(id, &format!("Board not found: {board_id}"), json!({"path": ""})),
    };
    let markdown = match serialize_workflow_markdown(&board) {
        Ok(markdown) => markdown,
        Err(error) => return fail(id, &error, json!({"path": ""})),
    };
    let host = match shell_host(shell) {
        Some(host) => host,
        None => return fail(id, SHELL_UNAVAILABLE, json!({"path": ""})),
    };
    let picked = match host.save_file("workflows.md") {
        Ok(Some(path)) => path,
        Ok(None) => return fail(id, "cancelled", json!({"path": ""})),
        Err(error) => return fail(id, &error, json!({"path": ""})),
    };
    let path = if picked.contains('.') { picked } else { format!("{picked}.md") };
    match std::fs::write(&path, &markdown) {
        Ok(()) => body(id, json!({"ok": true, "error": null, "path": path})),
        Err(error) => fail(id, &error.to_string(), json!({"path": ""})),
    }
}

async fn workflow_import(id: u64, args: &[Value], shell: &ShellSlot, hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let board_id = match args.get(1).and_then(Value::as_str) {
        Some(board_id) => board_id,
        None => return fail(id, "Invalid request", json!({"board": null})),
    };
    let host = match shell_host(shell) {
        Some(host) => host,
        None => return fail(id, SHELL_UNAVAILABLE, json!({"board": null})),
    };
    let picked = match host.choose_open_file() {
        Ok(Some(path)) => path,
        Ok(None) => return fail(id, "cancelled", json!({"board": null})),
        Err(error) => return fail(id, &error, json!({"board": null})),
    };
    let size = std::fs::metadata(&picked).map(|metadata| metadata.len()).unwrap_or(0);
    if size > MAX_WORKFLOW_FILE_BYTES as u64 {
        return fail(id, "Workflow file is too large", json!({"board": null}));
    }
    let markdown = match std::fs::read_to_string(&picked) {
        Ok(markdown) => markdown,
        Err(error) => return fail(id, &error.to_string(), json!({"board": null})),
    };
    let sections = match parse_workflow_markdown(&markdown) {
        Ok(sections) => sections,
        Err(error) => return fail(id, &error, json!({"board": null})),
    };
    mutate(id, &project, hub, board_id, None, move |board| match apply_workflow_import(board, &sections) {
        Ok(()) => MutationOutcome::Changed(board.clone()),
        Err(error) => MutationOutcome::Fail(error),
    })
    .await
}

async fn attachment_put(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"name": "", "path": ""})),
    };
    let name = match args.get(1).and_then(Value::as_str) {
        Some(name) => name,
        None => return fail(id, INVALID_REQUEST, json!({"name": "", "path": ""})),
    };
    let base64 = match args.get(2).and_then(Value::as_str) {
        Some(base64) => base64,
        None => return fail(id, INVALID_REQUEST, json!({"name": "", "path": ""})),
    };
    let (mut fs, root) = match board_root(id, &project, hub, json!({"name": "", "path": ""})).await {
        Ok(pair) => pair,
        Err(frame) => return frame,
    };
    match put_attachment(&mut fs, &root, name, base64).await {
        Ok((name, path)) => body(id, json!({"ok": true, "error": null, "name": name, "path": path})),
        Err(error) => fail(id, &error, json!({"name": "", "path": ""})),
    }
}

async fn attachment_get(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_of(args) {
        Some(project) => project,
        None => return fail(id, INVALID_REQUEST, json!({"dataUrl": ""})),
    };
    let path = match args.get(1).and_then(Value::as_str) {
        Some(path) => path,
        None => return fail(id, INVALID_REQUEST, json!({"dataUrl": ""})),
    };
    if !is_valid_image_path(path) {
        return fail(id, "Invalid attachment path", json!({"dataUrl": ""}));
    }
    let (mut fs, root) = match board_root(id, &project, hub, json!({"dataUrl": ""})).await {
        Ok(pair) => pair,
        Err(frame) => return frame,
    };
    match get_attachment(&mut fs, &root, path).await {
        Ok(data_url) => body(id, json!({"ok": true, "error": null, "dataUrl": data_url})),
        Err(error) => fail(id, &error, json!({"dataUrl": ""})),
    }
}

async fn theme_list(id: u64, args: &[Value]) -> ServerFrame {
    let file = scope_themes_file(theme_project(args, 0).as_ref()).await;
    body(id, json!({"ok": true, "error": null, "themes": themes_json(&read_themes(&file))}))
}

async fn theme_import(id: u64, args: &[Value], shell: &ShellSlot) -> ServerFrame {
    let file = scope_themes_file(theme_project(args, 0).as_ref()).await;
    let host = match shell_host(shell) {
        Some(host) => host,
        None => return fail(id, SHELL_UNAVAILABLE, json!({"themes": [], "imported": 0, "skipped": 0})),
    };
    let picked = match host.choose_open_file() {
        Ok(Some(path)) => path,
        Ok(None) => return fail(id, "cancelled", json!({"themes": [], "imported": 0, "skipped": 0})),
        Err(error) => return fail(id, &error, json!({"themes": [], "imported": 0, "skipped": 0})),
    };
    let text = match std::fs::read_to_string(&picked) {
        Ok(text) => text,
        Err(error) => return fail(id, &error.to_string(), json!({"themes": [], "imported": 0, "skipped": 0})),
    };
    theme_import_result(id, &file, &text).await
}

async fn theme_import_data(id: u64, args: &[Value]) -> ServerFrame {
    let text = match args.get(0).and_then(Value::as_str) {
        Some(text) if !text.trim().is_empty() => text,
        _ => return fail(id, INVALID_REQUEST, json!({"themes": [], "imported": 0, "skipped": 0})),
    };
    let file = scope_themes_file(theme_project(args, 1).as_ref()).await;
    theme_import_result(id, &file, text).await
}

async fn theme_import_result(id: u64, file: &std::path::Path, text: &str) -> ServerFrame {
    match import_themes_from_json(file, text) {
        Ok((imported, skipped)) => body(
            id,
            json!({"ok": true, "error": null, "themes": themes_json(&read_themes(file)), "imported": imported, "skipped": skipped}),
        ),
        Err(error) => fail(id, &error, json!({"themes": [], "imported": 0, "skipped": 0})),
    }
}

async fn theme_export(id: u64, args: &[Value], shell: &ShellSlot) -> ServerFrame {
    let theme_id = match args.get(0).and_then(Value::as_str) {
        Some(theme_id) if !theme_id.trim().is_empty() => theme_id.trim().to_string(),
        _ => return fail(id, INVALID_REQUEST, json!({"path": ""})),
    };
    let file = scope_themes_file(theme_project(args, 1).as_ref()).await;
    let all = read_themes(&file);
    let payload: Vec<Theme> = if theme_id == "*" {
        all.clone()
    } else {
        all.iter().filter(|theme| theme.id == theme_id).cloned().collect()
    };
    let payload = if payload.is_empty() {
        builtin_themes().into_iter().filter(|theme| theme.id == theme_id).collect()
    } else {
        payload
    };
    if payload.is_empty() {
        return fail(id, "Theme not found", json!({"path": ""}));
    }
    let host = match shell_host(shell) {
        Some(host) => host,
        None => return fail(id, SHELL_UNAVAILABLE, json!({"path": ""})),
    };
    let default_name = if theme_id == "*" { "kanban-themes.json".to_string() } else { format!("{theme_id}.json") };
    let picked = match host.save_file(&default_name) {
        Ok(Some(path)) => path,
        Ok(None) => return fail(id, "cancelled", json!({"path": ""})),
        Err(error) => return fail(id, &error, json!({"path": ""})),
    };
    let path = if picked.contains('.') { picked } else { format!("{picked}.json") };
    match std::fs::write(&path, serialize_themes(&payload)) {
        Ok(()) => body(id, json!({"ok": true, "error": null, "path": path})),
        Err(error) => fail(id, &error.to_string(), json!({"path": ""})),
    }
}

async fn theme_export_data(id: u64, args: &[Value]) -> ServerFrame {
    let theme_id = match args.get(0).and_then(Value::as_str) {
        Some(theme_id) if !theme_id.trim().is_empty() => theme_id.trim().to_string(),
        _ => return fail(id, INVALID_REQUEST, json!({"name": "", "json": ""})),
    };
    let file = scope_themes_file(theme_project(args, 1).as_ref()).await;
    let all = read_themes(&file);
    let payload: Vec<Theme> = if theme_id == "*" {
        all.clone()
    } else {
        all.iter().filter(|theme| theme.id == theme_id).cloned().collect()
    };
    let payload = if payload.is_empty() {
        builtin_themes().into_iter().filter(|theme| theme.id == theme_id).collect()
    } else {
        payload
    };
    if payload.is_empty() {
        return fail(id, "Theme not found", json!({"name": "", "json": ""}));
    }
    let name = if theme_id == "*" { "kanban-themes.json".to_string() } else { format!("{theme_id}.json") };
    body(id, json!({"ok": true, "error": null, "name": name, "json": serialize_themes(&payload)}))
}

async fn theme_delete(id: u64, args: &[Value]) -> ServerFrame {
    let theme_id = match args.get(0).and_then(Value::as_str) {
        Some(theme_id) if !theme_id.trim().is_empty() => theme_id.trim().to_string(),
        _ => return fail(id, INVALID_REQUEST, json!({"themes": []})),
    };
    let file = scope_themes_file(theme_project(args, 1).as_ref()).await;
    let current = read_themes(&file);
    let next: Vec<Theme> = current.iter().filter(|theme| theme.id != theme_id).cloned().collect();
    if next.len() == current.len() {
        return fail(id, "Theme not found", json!({"themes": themes_json(&current)}));
    }
    if let Err(error) = write_themes(&file, &next) {
        return fail(id, &error, json!({"themes": themes_json(&next)}));
    }
    body(id, json!({"ok": true, "error": null, "themes": themes_json(&next)}))
}