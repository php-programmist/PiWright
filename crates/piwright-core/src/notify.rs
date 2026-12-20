use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value};

use crate::secrets;
use crate::settings;

static DAEMON: AtomicBool = AtomicBool::new(false);
static PHONE: AtomicU64 = AtomicU64::new(0);
static FLAGS: Mutex<Option<HashMap<String, bool>>> = Mutex::new(None);

pub fn set_daemon(enabled: bool) {
    DAEMON.store(enabled, Ordering::SeqCst);
}

pub fn phone_inc() {
    PHONE.fetch_add(1, Ordering::SeqCst);
}

pub fn phone_dec() {
    let mut current = PHONE.load(Ordering::SeqCst);
    while current > 0 {
        match PHONE.compare_exchange(current, current - 1, Ordering::SeqCst, Ordering::SeqCst) {
            Ok(_) => return,
            Err(actual) => current = actual,
        }
    }
}

pub fn clear_phone() {
    PHONE.store(0, Ordering::SeqCst);
}

pub fn note_status(value: &Value) {
    let Some(host_id) = value.get("hostId").and_then(Value::as_str) else {
        return;
    };
    let Some(enabled) = value.get("telegram").and_then(Value::as_bool) else {
        return;
    };
    FLAGS
        .lock()
        .expect("telegram flags")
        .get_or_insert_with(HashMap::new)
        .insert(host_id.to_string(), enabled);
}

pub fn from_owner(host_id: &str, event_type: &str, telegram_on: bool, clients: u64) {
    if DAEMON.load(Ordering::SeqCst) && clients > 0 {
        return;
    }
    if !DAEMON.load(Ordering::SeqCst) && PHONE.load(Ordering::SeqCst) > 0 {
        return;
    }
    if !telegram_on {
        return;
    }
    dispatch(host_id, event_type, None);
}

pub fn from_proxy(value: &Value) {
    if DAEMON.load(Ordering::SeqCst) || PHONE.load(Ordering::SeqCst) > 0 {
        return;
    }
    let Some(host_id) = value.get("hostId").and_then(Value::as_str) else {
        return;
    };
    let Some(event_type) = value
        .get("event")
        .and_then(|event| event.get("type"))
        .and_then(Value::as_str)
    else {
        return;
    };
    let enabled = FLAGS
        .lock()
        .expect("telegram flags")
        .as_ref()
        .and_then(|map| map.get(host_id).copied())
        .unwrap_or(false);
    if !enabled {
        return;
    }
    dispatch(host_id, event_type, None);
}

pub async fn test_message(chat_id: &str, token_arg: &str) -> Value {
    let chat_id = chat_id.trim();
    if chat_id.is_empty() {
        return json!({ "error": "telegram is not configured" });
    }
    let token = if token_arg.trim().is_empty() {
        secrets::telegram_token()
    } else {
        Some(token_arg.trim().to_string())
    };
    let Some(token) = token else {
        return json!({ "error": "telegram is not configured" });
    };
    match send(&token, chat_id, "PiWright test").await {
        Ok(()) => json!({ "error": null }),
        Err(error) => json!({ "error": error }),
    }
}

pub async fn send(token: &str, chat_id: &str, text: &str) -> Result<(), String> {
    let base = std::env::var("PIWRIGHT_TELEGRAM_API")
        .unwrap_or_else(|_| "https://api.telegram.org".to_string());
    let base = base.trim_end_matches('/');
    let url = format!("{base}/bot{token}/sendMessage");
    let text: String = text.chars().take(4096).collect();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| "telegram request failed".to_string())?;
    let response = client
        .post(&url)
        .json(&json!({
            "chat_id": chat_id,
            "text": text,
            "disable_web_page_preview": true
        }))
        .send()
        .await
        .map_err(|_| "telegram request failed".to_string())?;
    if !response.status().is_success() {
        log::info!("telegram send failed");
        return Err(format!("telegram HTTP {}", response.status()));
    }
    log::info!("telegram sent");
    Ok(())
}

fn dispatch(host_id: &str, event_type: &str, token_override: Option<String>) {
    let Some(key) = event_key(event_type) else {
        return;
    };
    let settings = settings::get();
    let telegram = settings.get("notifications").and_then(|value| value.get("telegram"));
    let allowed = telegram
        .and_then(|value| value.get("events"))
        .and_then(|value| value.get(key))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !allowed {
        return;
    }
    let chat_id = telegram
        .and_then(|value| value.get("chatId"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if chat_id.is_empty() {
        return;
    }
    let token = token_override.or_else(secrets::telegram_token);
    let Some(token) = token else {
        return;
    };
    let host_id = host_id.to_string();
    let event_type = event_type.to_string();
    spawn_send(token, chat_id, format!("PiWright\n{event_type}\n{host_id}"));
}

fn event_key(event_type: &str) -> Option<&'static str> {
    match event_type {
        "turn_end" => Some("turnEnd"),
        "dialog_open" => Some("question"),
        "turn_error" => Some("error"),
        "permission" => Some("permission"),
        "loop_end" => Some("loopEnd"),
        _ => None,
    }
}

fn spawn_send(token: String, chat_id: String, text: String) {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn(async move {
            let _ = send(&token, &chat_id, &text).await;
        });
        return;
    }
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("telegram runtime");
        let _ = runtime.block_on(send(&token, &chat_id, &text));
    });
}
