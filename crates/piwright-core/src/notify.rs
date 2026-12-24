use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde_json::{json, Value};

use crate::secrets;
use crate::settings;

static PHONE: AtomicU64 = AtomicU64::new(0);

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

pub fn from_owner(project: &str, title: &str, kind: &str, detail: Option<&str>, telegram_on: bool) {
    if PHONE.load(Ordering::SeqCst) > 0 {
        return;
    }
    if !telegram_on {
        return;
    }
    dispatch(project, title, kind, detail, None);
}

pub fn on_session_event(project: &str, title: &str, telegram_on: bool, event: &Value) {
    let Some((kind, detail)) = classify_event(event) else {
        return;
    };
    from_owner(project, title, kind, detail.as_deref(), telegram_on);
}

pub(crate) fn telegram_message(project: &str, title: &str, kind: &str, detail: Option<&str>) -> String {
    let kind_text = match kind {
        "turnEnd" => "ход завершён",
        "permission" => "просит разрешение на команду",
        "question" => "нужен ответ",
        "error" => "ошибка",
        "loopEnd" => "петля завершена",
        other => other,
    };
    let suffix = match detail {
        Some(detail) if !detail.is_empty() => format!(" ({detail})"),
        _ => String::new(),
    };
    format!("{project} \u{00b7} {title}: {kind_text}{suffix}")
}

pub(crate) fn classify_event(event: &Value) -> Option<(&'static str, Option<String>)> {
    match event.get("type").and_then(Value::as_str)? {
        "turn_end" => {
            if event.get("check").and_then(Value::as_bool) == Some(true) {
                return None;
            }
            if let Some(error) = event.get("error").and_then(Value::as_str) {
                return Some(("error", Some(error.to_string())));
            }
            Some(("turnEnd", None))
        }
        "dialog_open" => {
            let confirm = event.get("dialog").and_then(|dialog| dialog.get("kind")).and_then(Value::as_str) == Some("confirm");
            Some((if confirm { "permission" } else { "question" }, None))
        }
        "notify" if event.get("isError").and_then(Value::as_bool) == Some(true) => Some(("error", None)),
        "loop_state" => classify_loop(event),
        _ => None,
    }
}

fn classify_loop(event: &Value) -> Option<(&'static str, Option<String>)> {
    let info = event.get("info")?;
    if info.get("active").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let reason = info.get("reason").and_then(Value::as_str).filter(|reason| !reason.is_empty())?;
    if reason == "paused" {
        return None;
    }
    Some(("loopEnd", Some(loop_reason_text(reason))))
}

fn loop_reason_text(reason: &str) -> String {
    let text = match reason {
        "agent" => "ход без вызовов инструментов",
        "exit" => "условие выхода выполнено",
        "user" => "остановлена пользователем",
        "max" => "достигнут лимит итераций",
        "short-circuit" => "3 итерации подряд быстрее 10 секунд",
        "error" => "не удалось запустить следующую итерацию",
        "turn-error" => "ход завершился ошибкой",
        "paused" => "на паузе после перезапуска приложения",
        other => other,
    };
    text.to_string()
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
    match send(&token, chat_id, &telegram_message("PiWright", "settings", "turnEnd", None)).await {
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

fn dispatch(project: &str, title: &str, kind: &str, detail: Option<&str>, token_override: Option<String>) {
    if !matches!(kind, "turnEnd" | "permission" | "question" | "error" | "loopEnd") {
        return;
    }
    let settings = settings::get();
    let telegram = settings.get("notifications").and_then(|value| value.get("telegram"));
    let allowed = telegram
        .and_then(|value| value.get("events"))
        .and_then(|value| value.get(kind))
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
    spawn_send(token, chat_id, telegram_message(project, title, kind, detail));
}

pub(crate) fn spawn_send(token: String, chat_id: String, text: String) {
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

#[cfg(test)]
mod tests {
    use super::{classify_event, telegram_message};
    use serde_json::json;

    #[test]
    fn telegram_message_matches_electron() {
        assert_eq!(telegram_message("api", "fix auth", "turnEnd", None), "api \u{00b7} fix auth: ход завершён");
        assert_eq!(
            telegram_message("api", "fix auth", "permission", None),
            "api \u{00b7} fix auth: просит разрешение на команду"
        );
        assert_eq!(telegram_message("api", "fix auth", "question", None), "api \u{00b7} fix auth: нужен ответ");
        assert_eq!(telegram_message("api", "fix auth", "error", None), "api \u{00b7} fix auth: ошибка");
        assert_eq!(telegram_message("api", "fix auth", "loopEnd", None), "api \u{00b7} fix auth: петля завершена");
        assert_eq!(
            telegram_message("api", "fix auth", "loopEnd", Some("условие выхода выполнено")),
            "api \u{00b7} fix auth: петля завершена (условие выхода выполнено)"
        );
        assert_eq!(telegram_message("api", "fix auth", "error", Some("boom")), "api \u{00b7} fix auth: ошибка (boom)");
        assert_eq!(telegram_message("api", "fix auth", "error", Some("")), "api \u{00b7} fix auth: ошибка");
    }

    #[test]
    fn classify_event_routes() {
        assert_eq!(classify_event(&json!({ "type": "turn_end", "check": true, "error": "boom" })), None);
        assert_eq!(classify_event(&json!({ "type": "turn_end", "check": true })), None);
        assert_eq!(
            classify_event(&json!({ "type": "turn_end", "error": "boom" })),
            Some(("error", Some("boom".to_string())))
        );
        assert_eq!(classify_event(&json!({ "type": "turn_end" })), Some(("turnEnd", None)));
        assert_eq!(
            classify_event(&json!({ "type": "dialog_open", "dialog": { "kind": "confirm" } })),
            Some(("permission", None))
        );
        assert_eq!(
            classify_event(&json!({ "type": "dialog_open", "dialog": { "kind": "ask" } })),
            Some(("question", None))
        );
        assert_eq!(
            classify_event(&json!({ "type": "notify", "message": "secret boom", "isError": true })),
            Some(("error", None))
        );
        assert_eq!(classify_event(&json!({ "type": "notify", "message": "ok" })), None);
        assert_eq!(
            classify_event(&json!({ "type": "loop_state", "info": { "active": false, "reason": "exit" } })),
            Some(("loopEnd", Some("условие выхода выполнено".to_string())))
        );
        assert_eq!(
            classify_event(&json!({ "type": "loop_state", "info": { "active": false, "reason": "weird" } })),
            Some(("loopEnd", Some("weird".to_string())))
        );
        assert_eq!(classify_event(&json!({ "type": "loop_state", "info": { "active": false, "reason": "paused" } })), None);
        assert_eq!(classify_event(&json!({ "type": "loop_state", "info": { "active": false, "reason": null } })), None);
        assert_eq!(classify_event(&json!({ "type": "loop_state", "info": { "active": false, "reason": "" } })), None);
        assert_eq!(classify_event(&json!({ "type": "loop_state", "info": { "active": true, "reason": "exit" } })), None);
        assert_eq!(classify_event(&json!({ "type": "agent_end" })), None);
    }
}
