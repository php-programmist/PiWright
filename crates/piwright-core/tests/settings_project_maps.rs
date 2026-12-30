use std::fs;
use std::path::Path;

use serde_json::{json, Map, Value};

fn project_file(dir: &Path) -> Value {
    let path = dir.join(".piwright").join("settings.json");
    let text = fs::read_to_string(&path).unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|error| panic!("json {}: {error}", path.display()))
}

#[test]
fn partial_project_map_does_not_wipe_other_projects() {
    let user_data = std::env::temp_dir().join(format!(
        "pwr-settings-maps-user-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&user_data);
    fs::create_dir_all(&user_data).expect("user data");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);

    let root = std::env::temp_dir().join(format!("pwr-settings-maps-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    let dir_a = root.join("a");
    let dir_b = root.join("b");
    let seed = "{\n  \"version\": 1,\n  \"advanced\": {\"kanbanEnabled\": true, \"gitlabEnabled\": true},\n  \"expanded\": true\n}\n";
    for dir in [&dir_a, &dir_b] {
        let settings_dir = dir.join(".piwright");
        fs::create_dir_all(&settings_dir).expect("project dir");
        fs::write(settings_dir.join("settings.json"), seed).expect("seed");
    }

    let dir_a_s = dir_a.to_string_lossy().to_string();
    let dir_b_s = dir_b.to_string_lossy().to_string();
    let key_a = piwright_core::settings::project_key("native", &dir_a_s);
    let key_b = piwright_core::settings::project_key("native", &dir_b_s);

    piwright_core::settings::set(&json!({
        "projects": [
            { "kind": "native", "dir": dir_a_s },
            { "kind": "native", "dir": dir_b_s }
        ]
    }))
    .expect("projects");

    let mut only_a = Map::new();
    only_a.insert(key_a.clone(), json!({ "kanbanEnabled": false }));
    piwright_core::settings::set(&json!({ "projectAdvanced": only_a })).expect("advanced A");

    let file_a = project_file(&dir_a);
    let file_b = project_file(&dir_b);
    assert_eq!(file_a["advanced"], json!({ "kanbanEnabled": false }));
    assert_eq!(
        file_b["advanced"],
        json!({ "kanbanEnabled": true, "gitlabEnabled": true })
    );
    assert_eq!(file_b["expanded"], json!(true));

    let mut clear_b = Map::new();
    clear_b.insert(key_b.clone(), Value::Null);
    piwright_core::settings::set(&json!({ "projectAdvanced": clear_b })).expect("clear B");

    let file_a = project_file(&dir_a);
    let file_b = project_file(&dir_b);
    assert!(file_b.get("advanced").is_none());
    assert_eq!(file_a["advanced"], json!({ "kanbanEnabled": false }));

    let mut expand_a = Map::new();
    expand_a.insert(key_a.clone(), json!(true));
    piwright_core::settings::set(&json!({ "expandedProjects": expand_a })).expect("expand A");

    let file_a = project_file(&dir_a);
    let file_b = project_file(&dir_b);
    assert!(file_b.get("expanded").is_none());
    assert_eq!(file_a["expanded"], json!(true));
    assert_eq!(file_a["advanced"], json!({ "kanbanEnabled": false }));
}
