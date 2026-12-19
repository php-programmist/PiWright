use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Value};

use crate::shell::ShellHost;

const RESOLVE_ERROR: &str = "Cannot resolve models.json path";

pub fn models_home() -> Option<PathBuf> {
    std::env::var_os("PIWRIGHT_RUST_MODELS_HOME")
        .filter(|home| !home.is_empty())
        .or_else(|| std::env::var_os("USERPROFILE").filter(|home| !home.is_empty()))
        .or_else(|| std::env::var_os("HOME").filter(|home| !home.is_empty()))
        .map(PathBuf::from)
}

pub fn models_file() -> Option<PathBuf> {
    models_home().map(|home| home.join(".pi").join("agent").join("models.json"))
}

pub fn list(backend: &str) -> Value {
    if backend != "native" {
        return json!({ "ok": false, "error": RESOLVE_ERROR, "file": "", "exists": false, "doc": null });
    }
    let file = match models_file() {
        Some(file) => file,
        None => {
            return json!({ "ok": false, "error": RESOLVE_ERROR, "file": "", "exists": false, "doc": null })
        }
    };
    let text = fs::read(&file)
        .ok()
        .and_then(|bytes| String::from_utf8(bytes).ok());
    match text.and_then(|text| serde_json::from_str::<Value>(&text).ok()) {
        Some(doc) => json!({
            "ok": true,
            "error": null,
            "file": file.to_string_lossy(),
            "exists": true,
            "doc": doc
        }),
        None => json!({
            "ok": true,
            "error": null,
            "file": file.to_string_lossy(),
            "exists": false,
            "doc": null
        }),
    }
}

pub fn save(backend: &str, doc: Option<&Value>) -> Value {
    if backend != "native" {
        return json!({ "ok": false, "error": RESOLVE_ERROR });
    }
    let file = match models_file() {
        Some(file) => file,
        None => return json!({ "ok": false, "error": RESOLVE_ERROR }),
    };
    if !doc_shape_ok(doc) {
        return json!({ "ok": false, "error": "Invalid models.json document" });
    }
    let payload = format!(
        "{}\n",
        serde_json::to_string_pretty(doc.expect("validated doc")).expect("doc serializes")
    );
    if let Some(parent) = file.parent() {
        if let Err(error) = fs::create_dir_all(parent) {
            return json!({ "ok": false, "error": error.to_string() });
        }
    }
    let tmp = file.with_file_name("models.json.tmp");
    if let Err(error) = fs::write(&tmp, payload) {
        return json!({ "ok": false, "error": error.to_string() });
    }
    if file.exists() && fs::remove_file(&file).is_err() {
        return json!({ "ok": false, "error": "cannot replace models.json" });
    }
    if let Err(error) = fs::rename(&tmp, &file) {
        return json!({ "ok": false, "error": error.to_string() });
    }
    json!({ "ok": true, "error": null })
}

pub fn reveal(backend: &str, shell: Option<Arc<dyn ShellHost>>) -> Value {
    if backend == "ssh" {
        return json!({ "ok": false, "error": "Cannot open a remote file in the editor" });
    }
    if backend != "native" {
        return json!({ "ok": false, "error": RESOLVE_ERROR });
    }
    let file = match models_file() {
        Some(file) => file,
        None => return json!({ "ok": false, "error": RESOLVE_ERROR }),
    };
    if !file.exists() {
        if let Some(parent) = file.parent() {
            if let Err(error) = fs::create_dir_all(parent) {
                return json!({ "ok": false, "error": error.to_string() });
            }
        }
        let payload = format!(
            "{}\n",
            serde_json::to_string_pretty(&json!({ "providers": {} })).expect("object serializes")
        );
        if let Err(error) = fs::write(&file, payload) {
            return json!({ "ok": false, "error": error.to_string() });
        }
    }
    match shell {
        Some(host) => match host.reveal(&file.to_string_lossy()) {
            Ok(()) => json!({ "ok": true, "error": null }),
            Err(error) => json!({ "ok": false, "error": error }),
        },
        None => json!({ "ok": false, "error": "shell unavailable" }),
    }
}

fn doc_shape_ok(doc: Option<&Value>) -> bool {
    let Some(doc) = doc.and_then(Value::as_object) else {
        return false;
    };
    let Some(providers) = doc.get("providers").and_then(Value::as_object) else {
        return false;
    };
    providers
        .values()
        .all(|provider| provider.is_object() && provider.get("models").is_none_or(Value::is_array))
}
