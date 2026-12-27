use serde_json::{json, Value};

pub trait ShellHost: Send + Sync {
    fn choose_directory(&self) -> Result<Option<String>, String>;
    fn choose_open_file(&self) -> Result<Option<String>, String>;
    fn save_file(&self, default_name: &str) -> Result<Option<String>, String>;
    fn open_external(&self, url: &str) -> Result<(), String>;
    fn reveal(&self, path: &str) -> Result<(), String>;
    fn exit_app(&self);
}

pub fn run_save_dialog(shell: &dyn ShellHost, default_name: &str) -> Value {
    match shell.save_file(default_name) {
        Ok(Some(path)) => json!({ "ok": true, "error": null, "path": path }),
        Ok(None) => json!({ "ok": false, "error": "cancelled", "path": "" }),
        Err(error) => json!({ "ok": false, "error": error, "path": "" }),
    }
}