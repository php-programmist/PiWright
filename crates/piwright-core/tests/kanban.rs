use futures_util::{SinkExt, StreamExt};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use std::path::Path;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn fresh_dir(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("pwr-kanban-{tag}-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).expect("dir");
    dir
}

fn run_git(dir: &Path, args: &[&str]) {
    let out = std::process::Command::new("git").args(args).current_dir(dir).output().expect("git spawn");
    assert!(out.status.success(), "git {args:?} failed: {}", String::from_utf8_lossy(&out.stderr));
}

fn init_repo(dir: &Path) {
    run_git(dir, &["init", "-b", "main"]);
    run_git(dir, &["config", "user.email", "test@example.com"]);
    run_git(dir, &["config", "user.name", "test"]);
}

async fn next_frame(socket: &mut Socket) -> Value {
    match socket.next().await {
        Some(Ok(Message::Text(text))) => serde_json::from_str(text.as_str()).expect("frame is json"),
        Some(other) => panic!("unexpected frame: {other:?}"),
        None => panic!("socket closed before frame"),
    }
}

async fn invoke(socket: &mut Socket, id: u64, channel: &str, args: Value) -> Value {
    let frame = json!({ "t": "invoke", "id": id, "channel": channel, "args": args });
    socket.send(Message::text(frame.to_string())).await.expect("send");
    socket.flush().await.expect("flush");
    let result = next_frame(socket).await;
    assert_eq!(result["t"], "result");
    assert_eq!(result["id"], id);
    result["value"].clone()
}

fn project(dir: &Path) -> Value {
    json!({ "kind": "native", "dir": dir })
}

fn boards_dir(dir: &Path) -> std::path::PathBuf {
    dir.join(".piwright").join("kanban")
}

fn valid_board_json(id: &str, rev: u64) -> Value {
    json!({
        "version": 1,
        "id": format!("b-{id}"),
        "name": "Board",
        "rev": rev,
        "workflows": [],
        "columns": [{ "id": "col-11111111", "name": "Todo" }],
        "cards": [],
    })
}

#[tokio::test]
async fn board_flow_roundtrip() {
    let dir = fresh_dir("flow");
    init_repo(&dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let boards = invoke(&mut socket, 1, "kanban:boards", json!([project(&dir)])).await;
    assert_eq!(boards, json!({ "ok": true, "error": null, "boards": [] }));

    let created = invoke(&mut socket, 2, "kanban:board-create", json!([project(&dir), "My Board"])).await;
    assert_eq!(created["ok"], json!(true));
    let board = created["board"].clone();
    assert_eq!(board["name"], json!("My Board"));
    assert_eq!(board["rev"], json!(0));
    assert_eq!(board["version"], json!(1));
    let columns = board["columns"].as_array().expect("columns").clone();
    assert_eq!(columns.len(), 5);
    assert_eq!(columns[0]["name"], json!("Backlog"));
    assert_eq!(columns[1]["name"], json!("Todo"));
    let board_id = board["id"].as_str().expect("board id").to_string();
    assert!(board_id.starts_with("b-") && board_id.len() == 10);
    let workflows = board["workflows"].as_array().expect("workflows").clone();
    assert_eq!(workflows.len(), 1);
    assert_eq!(workflows[0]["columnId"], json!(columns[1]["id"]));
    assert!(board["cards"].is_array());

    let file = boards_dir(&dir).join(format!("{board_id}.json"));
    let text = std::fs::read_to_string(&file).expect("board file");
    assert!(text.contains("\n  \"version\": 1,"));
    assert!(!text.ends_with('\n'));

    let fetched = invoke(&mut socket, 3, "kanban:board-get", json!([project(&dir), board_id])).await;
    assert_eq!(fetched["ok"], json!(true));
    assert_eq!(fetched["board"]["rev"], json!(0));

    let todo_id = columns[1]["id"].as_str().expect("todo id").to_string();
    let card = invoke(
        &mut socket,
        4,
        "kanban:card-create",
        json!([project(&dir), board_id, { "title": "First card", "description": "desc", "columnId": todo_id }]),
    )
    .await;
    assert_eq!(card["ok"], json!(true));
    assert_eq!(card["board"]["rev"], json!(1));
    let cards = card["board"]["cards"].as_array().expect("cards").clone();
    assert_eq!(cards.len(), 1);
    let card_id = cards[0]["id"].as_str().expect("card id").to_string();
    assert_eq!(cards[0]["title"], json!("First card"));
    assert!(cards[0]["images"].is_array());
    assert!(cards[0]["comments"].is_array());
    assert!(cards[0].get("sessions").is_none());

    let commented = invoke(
        &mut socket,
        5,
        "kanban:card-comment",
        json!([project(&dir), board_id, { "cardId": card_id, "text": "hello", "commits": [{ "hash": "abc1234", "message": "fix" }] }]),
    )
    .await;
    assert_eq!(commented["ok"], json!(true));
    assert_eq!(commented["board"]["rev"], json!(2));
    let card2 = commented["board"]["cards"][0].clone();
    assert_eq!(card2["comments"][0]["author"], json!("user"));
    assert_eq!(card2["commits"][0]["hash"], json!("abc1234"));
    assert_eq!(card2["commits"][0]["message"], json!("fix"));

    let moved = invoke(
        &mut socket,
        6,
        "kanban:card-move",
        json!([project(&dir), board_id, { "id": card_id, "columnId": columns[2]["id"] }]),
    )
    .await;
    assert_eq!(moved["ok"], json!(true));
    assert_eq!(moved["board"]["cards"][0]["columnId"], json!(columns[2]["id"]));

    let column = invoke(&mut socket, 7, "kanban:column-create", json!([project(&dir), board_id, "Extra"])).await;
    assert_eq!(column["ok"], json!(true));
    assert_eq!(column["board"]["columns"].as_array().expect("cols").len(), 6);

    let renamed = invoke(
        &mut socket,
        8,
        "kanban:column-rename",
        json!([project(&dir), board_id, columns[0]["id"], "Back"] ),
    )
    .await;
    assert_eq!(renamed["ok"], json!(true));
    assert_eq!(renamed["board"]["columns"][0]["name"], json!("Back"));

    let listed = invoke(&mut socket, 9, "kanban:boards", json!([project(&dir)])).await;
    let summaries = listed["boards"].as_array().expect("boards").clone();
    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0]["name"], json!("My Board"));
    assert_eq!(summaries[0]["rev"], json!(5));
    assert_eq!(summaries[0]["cards"], json!(1));

    let deleted = invoke(&mut socket, 10, "kanban:board-delete", json!([project(&dir), board_id])).await;
    assert_eq!(deleted, json!({ "ok": true, "error": null }));
    assert!(!file.exists());

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

async fn drop_server(server: RpcServer) {
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn stale_expected_rev_is_rejected_and_files_stay_clean() {
    let dir = fresh_dir("cas");
    init_repo(&dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let created = invoke(&mut socket, 1, "kanban:board-create", json!([project(&dir), "CAS"])).await;
    let board_id = created["board"]["id"].as_str().expect("id").to_string();
    let todo_id = created["board"]["columns"][1]["id"].as_str().expect("todo").to_string();

    let first = invoke(
        &mut socket,
        2,
        "kanban:card-create",
        json!([project(&dir), board_id, { "title": "one", "columnId": todo_id }]),
    )
    .await;
    assert_eq!(first["ok"], json!(true));
    assert_eq!(first["board"]["rev"], json!(1));
    let card_id = first["board"]["cards"][0]["id"].as_str().expect("card id").to_string();

    let stale = invoke(
        &mut socket,
        3,
        "kanban:card-update",
        json!([project(&dir), board_id, { "id": card_id, "title": "two", "rev": 0 }]),
    )
    .await;
    assert_eq!(stale["ok"], json!(false));
    let error = stale["error"].as_str().expect("error").to_string();
    assert!(error.starts_with("Board has changed (snapshot rev 0, actual 1)"), "unexpected error: {error}");

    let disk = serde_json::from_str::<Value>(&std::fs::read_to_string(boards_dir(&dir).join(format!("{board_id}.json"))).expect("file")).expect("json");
    assert_eq!(disk["rev"], json!(1));
    assert_eq!(disk["cards"].as_array().expect("cards").len(), 1);

    let entries: Vec<String> = std::fs::read_dir(boards_dir(&dir))
        .expect("dir")
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect();
    assert_eq!(entries, vec![format!("{board_id}.json")]);

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn corrupt_board_is_quarantined_not_served() {
    let dir = fresh_dir("corrupt");
    init_repo(&dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let board_id = "b-12345678".to_string();
    let file = boards_dir(&dir).join(format!("{board_id}.json"));
    std::fs::create_dir_all(boards_dir(&dir)).expect("dir");
    std::fs::write(&file, b"not json at all").expect("board");

    let got = invoke(&mut socket, 1, "kanban:board-get", json!([project(&dir), board_id])).await;
    assert_eq!(got["ok"], json!(false));
    let error = got["error"].as_str().expect("error").to_string();
    assert!(error.contains("corrupted, quarantined"), "unexpected error: {error}");

    let entries: Vec<String> = std::fs::read_dir(boards_dir(&dir))
        .expect("dir")
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect();
    assert_eq!(entries.len(), 1);
    assert!(entries[0].contains(&format!("{board_id}.json.corrupt-")), "unexpected entry: {entries:?}");
    assert!(!file.exists());

    let boards = invoke(&mut socket, 2, "kanban:boards", json!([project(&dir)])).await;
    assert_eq!(boards["boards"].as_array().expect("boards").len(), 0);

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn worktree_shares_main_repo_board() {
    let dir = fresh_dir("wt-main");
    init_repo(&dir);
    std::fs::write(dir.join("a.txt"), b"hello").expect("write");
    run_git(&dir, &["add", "a.txt"]);
    run_git(&dir, &["commit", "-m", "init"]);
    let wt_dir = std::env::temp_dir().join(format!("pwr-kanban-wt-{}", std::process::id()));
    std::fs::remove_dir_all(&wt_dir).ok();
    run_git(&dir, &["worktree", "add", "-b", "wt-branch", wt_dir.to_str().expect("path")]);

    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let created = invoke(&mut socket, 1, "kanban:board-create", json!([project(&wt_dir), "Shared"])).await;
    assert_eq!(created["ok"], json!(true));
    let board_id = created["board"]["id"].as_str().expect("id").to_string();

    assert!(boards_dir(&dir).join(format!("{board_id}.json")).exists(), "board must live in the main repo");
    assert!(!boards_dir(&wt_dir).exists(), "worktree must not get its own boards dir");

    let from_main = invoke(&mut socket, 2, "kanban:board-get", json!([project(&dir), board_id])).await;
    assert_eq!(from_main["ok"], json!(true));
    assert_eq!(from_main["board"]["name"], json!("Shared"));

    run_git(&dir, &["worktree", "remove", "--force", wt_dir.to_str().expect("path")]);
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
    std::fs::remove_dir_all(&wt_dir).ok();
}

#[tokio::test]
async fn legacy_kanban_dir_migrates() {
    let dir = fresh_dir("legacy");
    let board_id = "b-abcdef01".to_string();
    std::fs::create_dir_all(dir.join(".pi").join("kanban")).expect("legacy dir");
    std::fs::write(
        dir.join(".pi").join("kanban").join(format!("{board_id}.json")),
        format!("{}\n", valid_board_json("abcdef01", 0)),
    )
    .expect("legacy board");
    std::fs::write(dir.join(".pi").join("settings.json"), b"{}").expect("other file");

    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let boards = invoke(&mut socket, 1, "kanban:boards", json!([project(&dir)])).await;
    let summaries = boards["boards"].as_array().expect("boards").clone();
    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0]["id"], json!(board_id));

    assert!(boards_dir(&dir).join(format!("{board_id}.json")).exists());
    assert!(!dir.join(".pi").join("kanban").exists());
    assert!(dir.join(".pi").join("settings.json").exists());
    assert!(dir.join(".pi").exists());

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn themes_live_under_rust_user_data() {
    let user_data = fresh_dir("themes");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
    let theme_doc = json!({
        "version": 1,
        "themes": [{
            "id": "testtheme",
            "name": "Test",
            "accents": ["#38bdf8", "#f59e0b"],
            "columnTint": "#38bdf818",
            "columnBorder": "#38bdf855",
            "cardTint": "#38bdf812",
            "cardBorder": "#38bdf840",
            "badge": "#38bdf8",
        }],
    });
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let listed = invoke(&mut socket, 1, "kanban:theme-list", json!([])).await;
    assert_eq!(listed["themes"].as_array().expect("themes").len(), 0);

    let imported = invoke(&mut socket, 2, "kanban:theme-import-data", json!([theme_doc.to_string()])).await;
    assert_eq!(imported["ok"], json!(true));
    assert_eq!(imported["imported"], json!(1));
    assert_eq!(imported["skipped"], json!(0));
    assert_eq!(imported["themes"].as_array().expect("themes").len(), 1);

    let file = user_data.join("kanban-themes.json");
    assert!(file.exists(), "theme file must live under PIWRIGHT_RUST_USER_DATA");
    let disk = serde_json::from_str::<Value>(&std::fs::read_to_string(&file).expect("theme file")).expect("json");
    assert_eq!(disk["version"], json!(1));
    assert_eq!(disk["themes"][0]["id"], json!("testtheme"));

    let deleted = invoke(&mut socket, 3, "kanban:theme-delete", json!(["testtheme"])).await;
    assert_eq!(deleted["ok"], json!(true));
    assert_eq!(deleted["themes"].as_array().expect("themes").len(), 0);

    drop_server(server).await;
    std::fs::remove_dir_all(&user_data).ok();
}

#[tokio::test]
async fn attachment_put_and_get() {
    let dir = fresh_dir("attach");
    init_repo(&dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    use base64::Engine;
    let png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    let encoded = base64::engine::general_purpose::STANDARD.encode(png);

    let put = invoke(
        &mut socket,
        1,
        "kanban:attachment-put",
        json!([project(&dir), "screenshot.png", encoded]),
    )
    .await;
    assert_eq!(put["ok"], json!(true));
    let path = put["path"].as_str().expect("path").to_string();
    assert_eq!(path, format!("attachments/{}", put["name"].as_str().expect("name")));
    assert!(boards_dir(&dir).join("attachments").join(put["name"].as_str().expect("name")).exists());
    let gitignore = std::fs::read_to_string(dir.join(".gitignore")).expect("gitignore");
    assert!(gitignore.contains(".piwright/kanban/attachments/"));

    let get = invoke(&mut socket, 2, "kanban:attachment-get", json!([project(&dir), path])).await;
    assert_eq!(get["ok"], json!(true));
    let data_url = get["dataUrl"].as_str().expect("dataUrl").to_string();
    assert!(data_url.starts_with("data:image/png;base64,"));
    assert!(data_url.ends_with(&encoded));

    let bad = invoke(&mut socket, 3, "kanban:attachment-get", json!([project(&dir), "../secret.txt"])).await;
    assert_eq!(bad["ok"], json!(false));
    assert_eq!(bad["error"], json!("Invalid attachment path"));

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn ssh_project_rejected() {
    let dir = fresh_dir("ssh-kanban");
    init_repo(&dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let boards = invoke(&mut socket, 1, "kanban:boards", json!([{ "kind": "ssh", "dir": "/srv" }])).await;
    assert_eq!(boards["ok"], json!(false));
    assert_eq!(boards["error"], json!("SSH git is not ported"));
    assert!(boards["boards"].is_array());
    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn workflow_markdown_roundtrip() {
    let dir = fresh_dir("workflow");
    init_repo(&dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let created = invoke(&mut socket, 1, "kanban:board-create", json!([project(&dir), "WF"])).await;
    let board_id = created["board"]["id"].as_str().expect("id").to_string();
    let todo_id = created["board"]["columns"][1]["id"].as_str().expect("todo").to_string();

    let set = invoke(
        &mut socket,
        2,
        "kanban:workflow-set",
        json!([project(&dir), board_id, todo_id, "step one\n# looks like heading"]),
    )
    .await;
    assert_eq!(set["ok"], json!(true));

    let board = set["board"].clone();
    let lines: Vec<&str> = board["workflows"][0]["text"].as_str().expect("text").split('\n').collect();
    assert_eq!(lines[0], "step one");
    assert_eq!(lines[1], "# looks like heading");

    let deleted = invoke(&mut socket, 3, "kanban:workflow-delete", json!([project(&dir), board_id, todo_id])).await;
    assert_eq!(deleted["ok"], json!(true));
    assert_eq!(deleted["board"]["workflows"].as_array().expect("wf").len(), 0);

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn checklist_item_is_created() {
    let dir = fresh_dir("checklist");
    init_repo(&dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let created = invoke(&mut socket, 1, "kanban:board-create", json!([project(&dir), "Check"])).await;
    let board_id = created["board"]["id"].as_str().expect("id").to_string();
    let todo_id = created["board"]["columns"][1]["id"].as_str().expect("todo").to_string();
    let card = invoke(
        &mut socket,
        2,
        "kanban:card-create",
        json!([project(&dir), board_id, { "title": "with list", "columnId": todo_id }]),
    )
    .await;
    let card_id = card["board"]["cards"][0]["id"].as_str().expect("card").to_string();
    let added = invoke(
        &mut socket,
        3,
        "kanban:checklist-update",
        json!([project(&dir), board_id, { "op": "add", "cardId": card_id, "items": ["step"] }]),
    )
    .await;
    assert_eq!(added["ok"], json!(true));
    let item = added["board"]["cards"][0]["checklist"][0].clone();
    let item_id = item["id"].as_str().expect("item id");
    assert!(item_id.starts_with("k-") && item_id.len() == 10);
    assert_eq!(item["text"], json!("step"));
    assert_eq!(item["done"], json!(false));

    let column = invoke(&mut socket, 4, "kanban:column-create", json!([project(&dir), board_id, "Later"])).await;
    assert_eq!(column["ok"], json!(true));

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

async fn blocks_setup(tag: &str) -> (std::path::PathBuf, RpcServer, Socket, String, String, String) {
    let dir = fresh_dir(tag);
    init_repo(&dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;
    let created = invoke(&mut socket, 1, "kanban:board-create", json!([project(&dir), "Blocks"])).await;
    let board_id = created["board"]["id"].as_str().expect("id").to_string();
    let todo_id = created["board"]["columns"][1]["id"].as_str().expect("todo").to_string();
    let first = invoke(
        &mut socket,
        2,
        "kanban:card-create",
        json!([project(&dir), board_id, { "title": "blocker", "columnId": todo_id }]),
    )
    .await;
    let source_id = first["board"]["cards"][0]["id"].as_str().expect("card").to_string();
    let second = invoke(
        &mut socket,
        3,
        "kanban:card-create",
        json!([project(&dir), board_id, { "title": "blocked task", "columnId": todo_id }]),
    )
    .await;
    let target_id = second["board"]["cards"][1]["id"].as_str().expect("card").to_string();
    (dir, server, socket, board_id, source_id, target_id)
}

#[tokio::test]
async fn blocks_add_and_remove_roundtrip() {
    let (dir, server, mut socket, board_id, source_id, target_id) = blocks_setup("blocks").await;

    let added = invoke(
        &mut socket,
        4,
        "kanban:blocks-update",
        json!([project(&dir), board_id, { "op": "add", "cardId": source_id, "targets": [{ "cardId": target_id }] }]),
    )
    .await;
    assert_eq!(added["ok"], json!(true));
    let entry = added["board"]["cards"][0]["blocks"][0].clone();
    let entry_id = entry["id"].as_str().expect("entry id").to_string();
    assert!(entry_id.starts_with("x-") && entry_id.len() == 10, "unexpected id: {entry_id}");
    assert_eq!(entry["cardId"], json!(target_id));
    assert_eq!(entry["title"], json!("blocked task"));
    assert!(entry["at"].is_string());
    assert!(entry.get("boardId").is_none(), "same-board entry must omit boardId: {entry}");
    assert!(entry.get("project").is_none(), "same-board entry must omit project: {entry}");

    let removed = invoke(
        &mut socket,
        5,
        "kanban:blocks-update",
        json!([project(&dir), board_id, { "op": "remove", "cardId": source_id, "itemId": entry_id }]),
    )
    .await;
    assert_eq!(removed["ok"], json!(true));
    assert!(removed["board"]["cards"][0].get("blocks").is_none(), "empty blocks list must serialize as absent");

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn blocks_target_not_found_rejected() {
    let (dir, server, mut socket, board_id, source_id, _target_id) = blocks_setup("blocks-missing").await;

    let bad = invoke(
        &mut socket,
        4,
        "kanban:blocks-update",
        json!([project(&dir), board_id, { "op": "add", "cardId": source_id, "targets": [{ "cardId": "c-deadbeef" }] }]),
    )
    .await;
    assert_eq!(bad["ok"], json!(false));
    let error = bad["error"].as_str().expect("error").to_string();
    assert!(error.contains("Card not found"), "unexpected error: {error}");
    assert!(error.contains("c-deadbeef"), "unexpected error: {error}");

    let board = invoke(&mut socket, 5, "kanban:board-get", json!([project(&dir), board_id])).await;
    assert!(board["board"]["cards"][0].get("blocks").is_none(), "rejected add must not write blocks");

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn blocks_self_block_rejected() {
    let (dir, server, mut socket, board_id, source_id, _target_id) = blocks_setup("blocks-self").await;

    let bad = invoke(
        &mut socket,
        4,
        "kanban:blocks-update",
        json!([project(&dir), board_id, { "op": "add", "cardId": source_id, "targets": [{ "cardId": source_id }] }]),
    )
    .await;
    assert_eq!(bad["ok"], json!(false));
    assert_eq!(bad["error"], json!("A card cannot block itself"));

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn blocks_duplicate_skipped() {
    let (dir, server, mut socket, board_id, source_id, target_id) = blocks_setup("blocks-dup").await;

    let input = json!([project(&dir), board_id, { "op": "add", "cardId": source_id, "targets": [{ "cardId": target_id }] }]);
    let first = invoke(&mut socket, 4, "kanban:blocks-update", input.clone()).await;
    assert_eq!(first["ok"], json!(true));
    let second = invoke(&mut socket, 5, "kanban:blocks-update", input).await;
    assert_eq!(second["ok"], json!(true));
    let blocks = second["board"]["cards"][0]["blocks"].as_array().expect("blocks");
    assert_eq!(blocks.len(), 1, "duplicate target must be skipped: {blocks:?}");

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn blocks_cross_board_entry() {
    let (dir, server, mut socket, board_id, source_id, _target_id) = blocks_setup("blocks-cross").await;

    let other = invoke(&mut socket, 4, "kanban:board-create", json!([project(&dir), "Other"])).await;
    let other_id = other["board"]["id"].as_str().expect("id").to_string();
    let other_todo = other["board"]["columns"][1]["id"].as_str().expect("todo").to_string();
    let other_card = invoke(
        &mut socket,
        5,
        "kanban:card-create",
        json!([project(&dir), other_id, { "title": "far task", "columnId": other_todo }]),
    )
    .await;
    let other_card_id = other_card["board"]["cards"][0]["id"].as_str().expect("card").to_string();

    let added = invoke(
        &mut socket,
        6,
        "kanban:blocks-update",
        json!([project(&dir), board_id, { "op": "add", "cardId": source_id, "targets": [{ "cardId": other_card_id, "board": "Other" }] }]),
    )
    .await;
    assert_eq!(added["ok"], json!(true));
    let entry = added["board"]["cards"][0]["blocks"][0].clone();
    assert_eq!(entry["boardId"], json!(other_id));
    assert_eq!(entry["title"], json!("far task"));
    assert!(entry.get("project").is_none(), "same-repo cross-board entry must omit project: {entry}");

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn blocks_foreign_entry_parses() {
    let dir = fresh_dir("blocks-foreign");
    init_repo(&dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let board_id = "b-22222222";
    std::fs::create_dir_all(boards_dir(&dir)).expect("dir");
    let raw = json!({
        "version": 1,
        "id": board_id,
        "name": "Foreign",
        "rev": 3,
        "workflows": [],
        "columns": [{ "id": "col-11111111", "name": "Todo" }],
        "cards": [{
            "id": "c-33333333",
            "title": "source",
            "description": "",
            "columnId": "col-11111111",
            "order": 0,
            "createdAt": "2020-01-01T00:00:00.000Z",
            "updatedAt": "2020-01-01T00:00:00.000Z",
            "images": [],
            "comments": [],
            "blocks": [{
                "id": "x-44444444",
                "cardId": "c-55555555",
                "boardId": "b-66666666",
                "project": "D:\\other\\repo",
                "title": "foreign task",
                "at": "2020-01-01T00:00:00.000Z"
            }]
        }]
    });
    std::fs::write(boards_dir(&dir).join(format!("{board_id}.json")), raw.to_string()).expect("seed");

    let got = invoke(&mut socket, 1, "kanban:board-get", json!([project(&dir), board_id])).await;
    assert_eq!(got["ok"], json!(true));
    let entry = got["board"]["cards"][0]["blocks"][0].clone();
    assert_eq!(entry["id"], json!("x-44444444"));
    assert_eq!(entry["cardId"], json!("c-55555555"));
    assert_eq!(entry["boardId"], json!("b-66666666"));
    assert_eq!(entry["project"], json!("D:\\other\\repo"));
    assert_eq!(entry["title"], json!("foreign task"));
    assert_eq!(entry["at"], json!("2020-01-01T00:00:00.000Z"));

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

fn card_by_id<'a>(board: &'a Value, card_id: &str) -> &'a Value {
    board["board"]["cards"]
        .as_array()
        .expect("cards")
        .iter()
        .find(|card| card["id"].as_str() == Some(card_id))
        .expect("card")
}

#[tokio::test]
async fn blocks_add_writes_reverse_blocked_by() {
    let (dir, server, mut socket, board_id, source_id, target_id) = blocks_setup("blocks-reverse").await;

    let added = invoke(
        &mut socket,
        4,
        "kanban:blocks-update",
        json!([project(&dir), board_id, { "op": "add", "cardId": source_id, "targets": [{ "cardId": target_id }] }]),
    )
    .await;
    assert_eq!(added["ok"], json!(true));
    let entry_id = added["board"]["cards"][0]["blocks"][0]["id"].as_str().expect("entry id").to_string();

    let board = invoke(&mut socket, 5, "kanban:board-get", json!([project(&dir), board_id])).await;
    let target = card_by_id(&board, &target_id).clone();
    let blocked_by = target["blockedBy"].as_array().expect("blockedBy");
    assert_eq!(blocked_by.len(), 1, "reverse entry must be added once: {blocked_by:?}");
    assert_eq!(blocked_by[0]["id"], json!(entry_id));
    assert_eq!(blocked_by[0]["cardId"], json!(source_id));
    assert_eq!(blocked_by[0]["title"], json!("blocker"));
    assert!(blocked_by[0].get("boardId").is_none(), "same-board reverse entry must omit boardId: {blocked_by:?}");
    assert!(blocked_by[0].get("project").is_none(), "same-board reverse entry must omit project: {blocked_by:?}");

    let removed = invoke(
        &mut socket,
        6,
        "kanban:blocks-update",
        json!([project(&dir), board_id, { "op": "remove", "cardId": source_id, "itemId": entry_id }]),
    )
    .await;
    assert_eq!(removed["ok"], json!(true));
    let board = invoke(&mut socket, 7, "kanban:board-get", json!([project(&dir), board_id])).await;
    let target = card_by_id(&board, &target_id);
    assert!(target.get("blockedBy").is_none(), "empty blockedBy list must serialize as absent: {target}");

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn blocks_cross_board_writes_reverse_blocked_by() {
    let (dir, server, mut socket, board_id, source_id, _target_id) = blocks_setup("blocks-cross-reverse").await;

    let other = invoke(&mut socket, 4, "kanban:board-create", json!([project(&dir), "Other"])).await;
    let other_id = other["board"]["id"].as_str().expect("id").to_string();
    let other_todo = other["board"]["columns"][1]["id"].as_str().expect("todo").to_string();
    let other_card = invoke(
        &mut socket,
        5,
        "kanban:card-create",
        json!([project(&dir), other_id, { "title": "far task", "columnId": other_todo }]),
    )
    .await;
    let other_card_id = other_card["board"]["cards"][0]["id"].as_str().expect("card").to_string();

    let added = invoke(
        &mut socket,
        6,
        "kanban:blocks-update",
        json!([project(&dir), board_id, { "op": "add", "cardId": source_id, "targets": [{ "cardId": other_card_id, "board": "Other" }] }]),
    )
    .await;
    assert_eq!(added["ok"], json!(true));
    let entry_id = added["board"]["cards"][0]["blocks"][0]["id"].as_str().expect("entry id").to_string();

    let other_board = invoke(&mut socket, 7, "kanban:board-get", json!([project(&dir), other_id])).await;
    let blocked_by = other_board["board"]["cards"][0]["blockedBy"].as_array().expect("blockedBy");
    assert_eq!(blocked_by.len(), 1, "reverse entry must be added once: {blocked_by:?}");
    assert_eq!(blocked_by[0]["id"], json!(entry_id));
    assert_eq!(blocked_by[0]["cardId"], json!(source_id));
    assert_eq!(blocked_by[0]["boardId"], json!(board_id));
    assert!(blocked_by[0].get("project").is_none(), "same-repo reverse entry must omit project: {blocked_by:?}");

    let removed = invoke(
        &mut socket,
        8,
        "kanban:blocks-update",
        json!([project(&dir), board_id, { "op": "remove", "cardId": source_id, "itemId": entry_id }]),
    )
    .await;
    assert_eq!(removed["ok"], json!(true));
    let other_board = invoke(&mut socket, 9, "kanban:board-get", json!([project(&dir), other_id])).await;
    assert!(
        other_board["board"]["cards"][0].get("blockedBy").is_none(),
        "empty blockedBy list must serialize as absent: {}",
        other_board["board"]["cards"][0]
    );

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn blocks_foreign_blocked_by_parses() {
    let dir = fresh_dir("blocked-by-foreign");
    init_repo(&dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    next_frame(&mut socket).await;

    let board_id = "b-22222222";
    std::fs::create_dir_all(boards_dir(&dir)).expect("dir");
    let raw = json!({
        "version": 1,
        "id": board_id,
        "name": "Foreign",
        "rev": 3,
        "workflows": [],
        "columns": [{ "id": "col-11111111", "name": "Todo" }],
        "cards": [{
            "id": "c-33333333",
            "title": "blocked",
            "description": "",
            "columnId": "col-11111111",
            "order": 0,
            "createdAt": "2020-01-01T00:00:00.000Z",
            "updatedAt": "2020-01-01T00:00:00.000Z",
            "images": [],
            "comments": [],
            "blockedBy": [{
                "id": "x-44444444",
                "cardId": "c-55555555",
                "boardId": "b-66666666",
                "project": "D:\\other\\repo",
                "title": "foreign blocker",
                "at": "2020-01-01T00:00:00.000Z"
            }]
        }]
    });
    std::fs::write(boards_dir(&dir).join(format!("{board_id}.json")), raw.to_string()).expect("seed");

    let got = invoke(&mut socket, 1, "kanban:board-get", json!([project(&dir), board_id])).await;
    assert_eq!(got["ok"], json!(true));
    let entry = got["board"]["cards"][0]["blockedBy"][0].clone();
    assert_eq!(entry["id"], json!("x-44444444"));
    assert_eq!(entry["cardId"], json!("c-55555555"));
    assert_eq!(entry["boardId"], json!("b-66666666"));
    assert_eq!(entry["project"], json!("D:\\other\\repo"));
    assert_eq!(entry["title"], json!("foreign blocker"));
    assert_eq!(entry["at"], json!("2020-01-01T00:00:00.000Z"));

    drop_server(server).await;
    std::fs::remove_dir_all(&dir).ok();
}