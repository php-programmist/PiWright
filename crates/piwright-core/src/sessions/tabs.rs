use std::sync::{Mutex, MutexGuard};

use serde_json::{json, Value};

use crate::settings;

static TABS_WRITE_LOCK: Mutex<()> = Mutex::new(());

pub(crate) fn tabs_lock() -> MutexGuard<'static, ()> {
    TABS_WRITE_LOCK.lock().unwrap_or_else(|error| error.into_inner())
}

pub(crate) fn sync_tab(project: &Value, session_file: &str, title: &str) {
    let _guard = tabs_lock();
    let entry = tab_entry(project, session_file, title);
    let tabs = list_tabs();
    if tabs.contains(&entry) {
        return;
    }
    let mut kept: Vec<Value> = tabs
        .into_iter()
        .filter(|tab| tab.get("sessionFile").and_then(Value::as_str) != Some(session_file))
        .collect();
    kept.push(entry);
    let _ = settings::set(&json!({ "openSessionTabs": Value::Array(kept) }));
}

pub(crate) fn drop_tab(session_file: &str) {
    let _guard = tabs_lock();
    let tabs = list_tabs();
    let kept: Vec<Value> = tabs
        .iter()
        .filter(|tab| tab.get("sessionFile").and_then(Value::as_str) != Some(session_file))
        .cloned()
        .collect();
    if kept.len() == tabs.len() {
        return;
    }
    let _ = settings::set(&json!({ "openSessionTabs": Value::Array(kept) }));
}

pub(crate) fn list_tabs() -> Vec<Value> {
    settings::get()
        .get("openSessionTabs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

pub(crate) fn tab_key_of(project: &Value) -> Option<String> {
    let kind = project.get("kind").and_then(Value::as_str)?;
    let dir = project.get("dir").and_then(Value::as_str)?;
    Some(settings::override_key(kind, dir))
}

fn tab_entry(project: &Value, session_file: &str, title: &str) -> Value {
    let kind = project.get("kind").and_then(Value::as_str).unwrap_or("native");
    let dir = project.get("dir").and_then(Value::as_str).unwrap_or("");
    let mut entry_project = json!({ "kind": kind, "dir": dir });
    if let Some(name) = project.get("name").and_then(Value::as_str).filter(|name| !name.is_empty()) {
        entry_project["name"] = json!(name);
    }
    let mut entry = json!({ "project": entry_project, "sessionFile": session_file });
    let trimmed = title.trim();
    if !trimmed.is_empty() && trimmed != "New Chat" && trimmed.chars().count() <= 300 {
        entry["title"] = json!(trimmed);
    }
    entry
}

#[cfg(test)]
mod tests {
    use super::tab_key_of;
    use serde_json::json;

    #[test]
    fn tab_key_collapses_worktree_and_wsl_prefix() {
        let plain = tab_key_of(&json!({ "kind": "native", "dir": "D:\\Projects\\app" }));
        let worktree = tab_key_of(&json!({ "kind": "native", "dir": "D:\\Projects\\app\\.pi\\worktrees\\feat" }));
        assert_eq!(plain, worktree);
        assert_eq!(plain.as_deref(), Some("native\u{0}D:/Projects/app"));
        let wsl = tab_key_of(&json!({ "kind": "wsl", "dir": "\\\\wsl.localhost\\Ubuntu\\home\\dev\\app\\" }));
        assert_eq!(wsl.as_deref(), Some("wsl\u{0}/home/dev/app"));
    }
}