use std::fs;
use std::path::{Path, PathBuf};

use base64::Engine;
use serde_json::{json, Map, Value};

use crate::settings::write_json_atomic;
use crate::window_state::user_data_dir;

#[cfg(windows)]
const DPAPI_PREFIX: &str = "dpapi:";
const ENC1_PREFIX: &str = "enc1:";
const ENC1_KEY_LEN: usize = 32;
const IV_LEN: usize = 12;
const TAG_LEN: usize = 16;

pub fn encrypt(value: &str) -> Result<String, String> {
    #[cfg(windows)]
    {
        if let Some(blob) = dpapi::protect(value) {
            return Ok(format!("{DPAPI_PREFIX}{}", encode(&blob)));
        }
    }
    enc1_encrypt(value)
}

pub fn decrypt(blob: &str) -> Result<String, String> {
    #[cfg(windows)]
    if let Some(rest) = blob.strip_prefix(DPAPI_PREFIX) {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(rest)
            .map_err(|_| "corrupted dpapi blob".to_string())?;
        return dpapi::unprotect(&bytes).ok_or_else(|| "dpapi unprotect failed".to_string());
    }
    enc1_decrypt(blob)
}

fn encode(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

#[cfg(windows)]
mod dpapi {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    pub fn protect(value: &str) -> Option<Vec<u8>> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: value.len() as u32,
            pbData: value.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &input,
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            return None;
        }
        let bytes =
            unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
        unsafe { LocalFree(output.pbData.cast()) };
        Some(bytes)
    }

    pub fn unprotect(blob: &[u8]) -> Option<String> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: blob.len() as u32,
            pbData: blob.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            return None;
        }
        let bytes =
            unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
        unsafe { LocalFree(output.pbData.cast()) };
        String::from_utf8(bytes).ok()
    }
}

fn enc1_key_path() -> PathBuf {
    user_data_dir().join("secrets.key")
}

fn enc1_key() -> Result<[u8; ENC1_KEY_LEN], String> {
    let path = enc1_key_path();
    if path.exists() {
        let bytes = fs::read(&path).map_err(|error| error.to_string())?;
        if bytes.len() != ENC1_KEY_LEN {
            return Err("secret key file has wrong length".to_string());
        }
        let mut key = [0u8; ENC1_KEY_LEN];
        key.copy_from_slice(&bytes);
        return Ok(key);
    }
    let mut key = [0u8; ENC1_KEY_LEN];
    getrandom::fill(&mut key).map_err(|_| "rng unavailable".to_string())?;
    write_key_file(&path, &key)?;
    Ok(key)
}

fn write_key_file(path: &Path, key: &[u8; ENC1_KEY_LEN]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)
            .map_err(|error| error.to_string())?;
        file.write_all(key).map_err(|error| error.to_string())?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        fs::write(path, key).map_err(|error| error.to_string())
    }
}

fn enc1_encrypt(value: &str) -> Result<String, String> {
    use aes_gcm::aead::generic_array::GenericArray;
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::Aes256Gcm;
    let key = enc1_key()?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "invalid key length".to_string())?;
    let mut iv = [0u8; IV_LEN];
    getrandom::fill(&mut iv).map_err(|_| "rng unavailable".to_string())?;
    let sealed = cipher
        .encrypt(GenericArray::from_slice(&iv), value.as_bytes())
        .map_err(|_| "encryption failed".to_string())?;
    let split = sealed.len() - TAG_LEN;
    let mut body = Vec::with_capacity(IV_LEN + TAG_LEN + split);
    body.extend_from_slice(&iv);
    body.extend_from_slice(&sealed[split..]);
    body.extend_from_slice(&sealed[..split]);
    Ok(format!("{ENC1_PREFIX}{}", encode(&body)))
}

fn enc1_decrypt(blob: &str) -> Result<String, String> {
    use aes_gcm::aead::generic_array::GenericArray;
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::Aes256Gcm;
    let body_b64 = blob
        .strip_prefix(ENC1_PREFIX)
        .ok_or("secret blob is not in the enc1: format".to_string())?;
    let body = base64::engine::general_purpose::STANDARD
        .decode(body_b64)
        .map_err(|_| "corrupted secret blob".to_string())?;
    if body.len() < IV_LEN + TAG_LEN {
        return Err("corrupted secret blob".to_string());
    }
    let key = enc1_key()?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "invalid key length".to_string())?;
    let mut sealed = Vec::with_capacity(body.len() - IV_LEN);
    sealed.extend_from_slice(&body[IV_LEN + TAG_LEN..]);
    sealed.extend_from_slice(&body[IV_LEN..IV_LEN + TAG_LEN]);
    let plain = cipher
        .decrypt(GenericArray::from_slice(&body[..IV_LEN]), sealed.as_slice())
        .map_err(|_| "decryption failed".to_string())?;
    String::from_utf8(plain).map_err(|_| "decrypted bytes are not utf-8".to_string())
}

fn ssh_secrets_path() -> PathBuf {
    user_data_dir().join("ssh-secrets.json")
}

fn read_ssh_servers() -> Map<String, Value> {
    fs::read_to_string(ssh_secrets_path())
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value.get("servers").and_then(Value::as_object).cloned())
        .unwrap_or_default()
}

pub fn ssh_set_secret(server_id: &str, patch: &Map<String, Value>) -> Result<(), String> {
    if crate::settings::user_data_protected() {
        return Err("settings path is protected".to_string());
    }
    let mut servers = read_ssh_servers();
    let mut entry = servers
        .get(server_id)
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    for field in ["password", "keyPassphrase"] {
        match patch.get(field) {
            Some(Value::Null) => {
                entry.remove(field);
            }
            Some(Value::String(value)) => {
                entry.insert(field.to_string(), json!(encode(encrypt(value)?.as_bytes())));
            }
            _ => {}
        }
    }
    if entry.is_empty() {
        servers.remove(server_id);
    } else {
        servers.insert(server_id.to_string(), Value::Object(entry));
    }
    write_json_atomic(&ssh_secrets_path(), &json!({ "servers": servers }), false)
        .map_err(|error| error.to_string())?;
    log::info!("ssh secret stored");
    Ok(())
}

pub fn ssh_secret(server_id: &str, field: &str) -> Option<String> {
    if field != "password" && field != "keyPassphrase" {
        return None;
    }
    let servers = read_ssh_servers();
    let stored = servers.get(server_id)?.get(field)?.as_str()?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(stored).ok()?;
    let text = String::from_utf8(bytes).ok()?;
    decrypt(&text).ok()
}

pub fn ssh_secret_status(server_id: &str) -> (bool, bool) {
    match read_ssh_servers().get(server_id).and_then(Value::as_object) {
        Some(entry) => (
            entry.get("password").is_some_and(Value::is_string),
            entry.get("keyPassphrase").is_some_and(Value::is_string),
        ),
        None => (false, false),
    }
}

pub fn ssh_prune_missing(keep: &[String]) -> Result<(), String> {
    let mut servers = read_ssh_servers();
    let before = servers.len();
    servers.retain(|id, _| keep.iter().any(|kept| kept == id));
    if servers.len() != before {
        write_json_atomic(&ssh_secrets_path(), &json!({ "servers": servers }), false)
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn telegram_token_path() -> PathBuf {
    user_data_dir().join("telegram-token.bin")
}

pub fn telegram_set_token(token: &str) -> Result<(), String> {
    if crate::settings::user_data_protected() {
        return Err("settings path is protected".to_string());
    }
    let path = telegram_token_path();
    if token.trim().is_empty() {
        if path.exists() {
            fs::write(&path, []).map_err(|error| error.to_string())?;
            log::info!("telegram token cleared");
        }
        return Ok(());
    }
    fs::write(&path, encrypt(token)?.as_bytes()).map_err(|error| error.to_string())?;
    log::info!("telegram token stored");
    Ok(())
}

pub fn telegram_token_status() -> bool {
    telegram_token().is_some()
}

pub fn telegram_token() -> Option<String> {
    let bytes = fs::read(telegram_token_path()).ok()?;
    let text = String::from_utf8(bytes).ok()?;
    let token = decrypt(&text).ok()?.trim().to_string();
    if token.is_empty() {
        None
    } else {
        Some(token)
    }
}

#[cfg(test)]
pub(crate) static ENV_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use std::sync::OnceLock;

    static CAPTURE: OnceLock<Capture> = OnceLock::new();
    static LINES: OnceLock<std::sync::Arc<Mutex<Vec<String>>>> = OnceLock::new();

    struct Capture(std::sync::Arc<Mutex<Vec<String>>>);

    impl log::Log for Capture {
        fn enabled(&self, _metadata: &log::Metadata) -> bool {
            true
        }
        fn log(&self, record: &log::Record) {
            self.0.lock().unwrap().push(record.args().to_string());
        }
        fn flush(&self) {}
    }

    fn install_logger() -> std::sync::Arc<Mutex<Vec<String>>> {
        let lines = LINES
            .get_or_init(|| std::sync::Arc::new(Mutex::new(Vec::new())))
            .clone();
        let _ = unsafe { log::set_logger_racy(CAPTURE.get_or_init(|| Capture(lines.clone()))) };
        log::set_max_level(log::LevelFilter::Info);
        lines.clone()
    }

    fn temp_dir(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!("pwr-secrets-{tag}-{}", std::process::id()))
    }

    #[test]
    fn enc1_roundtrip_and_prefix() {
        let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
        let dir = temp_dir("enc1");
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).expect("dir");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
        let blob = enc1_encrypt("secret-value").expect("encrypt");
        assert!(blob.starts_with("enc1:"));
        assert!(!blob.contains("secret-value"));
        assert_eq!(enc1_decrypt(&blob).expect("decrypt"), "secret-value");
        assert!(dir.join("secrets.key").exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.join("secrets.key"))
                .expect("metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_roundtrip_and_prefix() {
        let blob = dpapi::protect("dpapi-secret-value").expect("dpapi protect");
        let encoded = format!("{DPAPI_PREFIX}{}", encode(&blob));
        assert!(encoded.starts_with("dpapi:"));
        assert!(!encoded.contains("dpapi-secret-value"));
        assert_eq!(
            dpapi::unprotect(&blob).expect("dpapi unprotect"),
            "dpapi-secret-value"
        );
    }

    #[test]
    fn secret_operations_log_fixed_lines_without_secret_values() {
        let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
        let dir = temp_dir("log");
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).expect("dir");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
        let lines = install_logger();
        let patch = json!({ "password": "log-pw-unique", "keyPassphrase": "log-kp-unique" });
        ssh_set_secret("srv-log", patch.as_object().expect("object")).expect("set secret");
        telegram_set_token("log-tok-unique").expect("set token");
        let captured = lines.lock().unwrap().join("\n");
        assert!(!captured.contains("log-pw-unique"));
        assert!(!captured.contains("log-kp-unique"));
        assert!(!captured.contains("log-tok-unique"));
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::fs::remove_dir_all(&dir).ok();
    }
}
