use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

static FINGERPRINTS: LazyLock<Mutex<HashMap<(String, String), (u64, u64)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub fn note(project_key: &str, rel: &str, mtime_ms: u64, size: u64) {
    let mut fingerprints = FINGERPRINTS.lock().expect("fingerprints");
    fingerprints.insert((project_key.to_string(), rel.to_string()), (mtime_ms, size));
}

pub fn same(project_key: &str, rel: &str, mtime_ms: u64, size: u64) -> bool {
    FINGERPRINTS
        .lock()
        .expect("fingerprints")
        .get(&(project_key.to_string(), rel.to_string()))
        == Some(&(mtime_ms, size))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_fingerprint_matches() {
        note("echo-key-1", "a.txt", 100, 5);
        assert!(same("echo-key-1", "a.txt", 100, 5));
    }

    #[test]
    fn different_mtime_does_not_match() {
        note("echo-key-2", "a.txt", 100, 5);
        assert!(!same("echo-key-2", "a.txt", 101, 5));
    }
}