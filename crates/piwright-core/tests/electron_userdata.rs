use std::fs;
use std::path::{Path, PathBuf};

use piwright_core::{changelog, secrets, settings, updates, window_state};
use serde_json::{json, Value};

fn fixture_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join("electron-userdata")
}

fn copy_dir(from: &Path, to: &Path) {
    fs::create_dir_all(to).expect("create dir");
    for entry in fs::read_dir(from).expect("read fixture dir") {
        let entry = entry.expect("fixture entry");
        let target = to.join(entry.file_name());
        if entry.path().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), &target).expect("copy fixture file");
        }
    }
}

#[tokio::test]
async fn reads_electron_user_data_files() {
    let dir = std::env::temp_dir().join(format!("pwr-electron-userdata-{}", std::process::id()));
    fs::remove_dir_all(&dir).ok();
    copy_dir(&fixture_dir(), &dir);
    let previous = std::env::var_os("PIWRIGHT_RUST_USER_DATA");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);

    let loaded = settings::get();
    assert_eq!(loaded["theme"], json!("light"));
    assert_eq!(loaded["language"], json!("ru"));
    assert_eq!(loaded["chatFontSize"], json!(18));
    assert_eq!(
        loaded["updateUrl"],
        json!("https://github.com/o/r/releases/latest/download/")
    );
    assert_eq!(loaded["backgroundSessions"], json!(true));
    assert_eq!(loaded["browserAgentPanel"], json!({ "open": true }));
    assert_eq!(loaded["browserEnabled"], json!(true));
    assert_eq!(loaded["singleLineTools"], json!(false));

    let updated = settings::set(&json!({ "theme": "dark" })).expect("set settings");
    assert_eq!(updated["theme"], json!("dark"));
    let on_disk: Value =
        serde_json::from_str(&fs::read_to_string(dir.join("settings.json")).expect("settings.json"))
            .expect("settings json");
    assert_eq!(on_disk["theme"], json!("dark"));
    assert_eq!(on_disk["backgroundSessions"], json!(true));
    assert_eq!(on_disk["browserAgentPanel"], json!({ "open": true }));
    assert_eq!(on_disk["browserEnabled"], json!(true));
    assert_eq!(on_disk["singleLineTools"], json!(false));

    let state = window_state::load(&dir.join(window_state::STATE_FILE));
    assert_eq!(state.width, 1706);
    assert_eq!(state.height, 986);
    assert!(state.maximized);
    assert_eq!(state.x, None);
    assert_eq!(state.y, None);

    // Electron writes a raw DPAPI blob; Rust decrypts only `dpapi:` / `enc1:` prefixes.
    assert_eq!(secrets::telegram_token(), None);
    // Electron stores base64 of the raw DPAPI blob; Rust cannot decrypt that format.
    assert_eq!(secrets::ssh_secret("srv-1", "password"), None);
    assert_eq!(secrets::ssh_secret_status("srv-1"), (true, false));

    let changelog = changelog::fetch_changelog_with_bases(
        "https://github.com/o/r",
        &dir,
        "http://127.0.0.1:1",
        "http://127.0.0.1:1",
    )
    .await;
    assert_eq!(changelog["ok"], json!(true));
    assert_eq!(changelog["stale"], json!(true));
    assert_eq!(changelog["releases"][0]["version"], json!("0.13.0"));

    let update = updates::consume_update_info(&dir, "0.14.0");
    assert_eq!(update["updatedFrom"], json!("0.13.0"));
    let update_state: Value =
        serde_json::from_str(&fs::read_to_string(dir.join("update-state.json")).expect("update-state.json"))
            .expect("update state json");
    assert_eq!(update_state["lastVersion"], json!("0.14.0"));

    match previous {
        Some(value) => std::env::set_var("PIWRIGHT_RUST_USER_DATA", value),
        None => std::env::remove_var("PIWRIGHT_RUST_USER_DATA"),
    }
    fs::remove_dir_all(&dir).ok();
}
