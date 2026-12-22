use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::window_state::user_data_dir;

pub struct CheckpointStore {
    dir: PathBuf,
}

impl CheckpointStore {
    pub fn new() -> Self {
        let dir = std::env::var_os("PIWRIGHT_CHECKPOINTS_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| user_data_dir().join("checkpoints"));
        Self { dir }
    }

    fn file_for(&self, session_file: &str) -> PathBuf {
        let digest = Sha256::digest(session_file.as_bytes());
        let hex = digest.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
        self.dir.join(format!("{hex}.json"))
    }

    pub fn load(&self, session_file: &str) -> HashMap<usize, (String, i64)> {
        let mut map = HashMap::new();
        let Ok(raw) = fs::read_to_string(self.file_for(session_file)) else { return map };
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else { return map };
        let Some(slots) = parsed.get("slots").and_then(Value::as_object) else { return map };
        for (slot, entry) in slots {
            let Ok(index) = slot.parse::<usize>() else { continue };
            let (Some(sha), Some(ts)) = (
                entry.get("sha").and_then(Value::as_str),
                entry.get("ts").and_then(Value::as_i64),
            ) else {
                continue;
            };
            map.insert(index, (sha.to_string(), ts));
        }
        map
    }

    pub fn save(&self, session_file: &str, map: &HashMap<usize, (String, i64)>) {
        let mut slots = serde_json::Map::new();
        for (slot, (sha, ts)) in map {
            slots.insert(slot.to_string(), json!({ "sha": sha, "ts": ts }));
        }
        let file = self.file_for(session_file);
        if let Some(parent) = file.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let tmp = file.with_extension("json.tmp");
        if fs::write(&tmp, json!({ "slots": Value::Object(slots) }).to_string()).is_ok() {
            let _ = fs::rename(&tmp, &file);
        }
    }
}
