use base64::Engine;
use serde_json::{json, Value};

use crate::gitlab::agent::GITLAB_AGENT_PREFIX;
use crate::gitlab::parse::strip_ansi;

pub const DIALOG_EXPIRY_GRACE_MS: u64 = 2000;

const ASK_PAYLOAD_PREFIX: &str = "pi-wrapper:ask:";
const TELEGRAM_NOTIFY_PREFIX: &str = "piwright:telegram:";

fn str_field(payload: &Value, key: &str) -> Option<String> {
    payload.get(key).and_then(Value::as_str).map(str::to_string)
}

fn timeout_ms(payload: &Value) -> Option<u64> {
    payload
        .get("timeout")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .map(|value| value.max(0.0) as u64)
}

fn decode_base64_json(rest: &str) -> Option<Value> {
    let bytes = base64::engine::general_purpose::STANDARD.decode(rest).ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub fn is_telegram_title(title: &str) -> bool {
    title.starts_with(TELEGRAM_NOTIFY_PREFIX)
}

pub fn is_ask_title(title: &str) -> bool {
    title.starts_with(ASK_PAYLOAD_PREFIX)
}

/// Electron `decodeTelegramAgentTitle`: Some(None) = bad payload, Some(Some(text)) = text field.
pub fn telegram_text(title: &str) -> Option<Option<String>> {
    if !is_telegram_title(title) {
        return None;
    }
    let payload = decode_base64_json(&title[TELEGRAM_NOTIFY_PREFIX.len()..])?;
    Some(payload.get("text").and_then(Value::as_str).map(str::to_string))
}

pub fn decode_extension_dialog(method: &str, payload: &Value) -> Option<Value> {
    let title = str_field(payload, "title").unwrap_or_default();
    let timeout = timeout_ms(payload);
    match method {
        "confirm" => Some(json!({
            "kind": "confirm",
            "title": title,
            "message": str_field(payload, "message"),
            "timeoutMs": timeout
        })),
        "select" => {
            let (header, body) = split_title_body(&title);
            let options = payload
                .get("options")
                .and_then(Value::as_array)
                .map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect::<Vec<_>>())
                .unwrap_or_default();
            Some(json!({
                "kind": "select",
                "title": header,
                "body": if body.is_empty() { Value::Null } else { json!(body) },
                "options": options,
                "timeoutMs": timeout
            }))
        }
        "input" => {
            if title.starts_with(GITLAB_AGENT_PREFIX) {
                return None;
            }
            if is_telegram_title(&title) {
                return None;
            }
            if is_ask_title(&title) {
                let request = decode_ask_request(&title)?;
                return Some(json!({ "kind": "ask", "request": request, "timeoutMs": timeout }));
            }
            Some(json!({
                "kind": "input",
                "title": title,
                "placeholder": str_field(payload, "placeholder"),
                "timeoutMs": timeout
            }))
        }
        "editor" => Some(json!({
            "kind": "editor",
            "title": title,
            "prefill": str_field(payload, "prefill"),
            "timeoutMs": timeout
        })),
        _ => None,
    }
}

pub fn decode_extension_ui(method: &str, payload: &Value) -> Option<Value> {
    match method {
        "notify" => {
            let message = str_field(payload, "message")?;
            let is_error = payload.get("notifyType").and_then(Value::as_str) == Some("error");
            Some(json!({ "type": "notify", "message": strip_ansi(&message), "isError": is_error }))
        }
        "setStatus" => {
            let key = str_field(payload, "statusKey")?;
            let text = str_field(payload, "statusText")
                .filter(|text| !text.trim().is_empty())
                .map(|text| strip_ansi(&text));
            Some(json!({ "type": "extension_status", "key": key, "text": text }))
        }
        "setWidget" => {
            let key = str_field(payload, "widgetKey")?;
            let lines = payload
                .get("widgetLines")
                .and_then(Value::as_array)
                .map(|list| list.iter().filter_map(Value::as_str).map(strip_ansi).collect::<Vec<_>>())
                .unwrap_or_default();
            Some(json!({
                "type": "widget",
                "key": key,
                "lines": if lines.is_empty() { Value::Null } else { json!(lines) }
            }))
        }
        _ => None,
    }
}

pub fn decode_ask_qa_pairs(value: &str) -> Vec<(String, String)> {
    let parsed: Value = match serde_json::from_str(value) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let obj = match parsed.as_object() {
        Some(obj) => obj,
        None => return Vec::new(),
    };
    let answers = match obj.get("answers").and_then(Value::as_array) {
        Some(arr) => arr,
        None => return Vec::new(),
    };
    let mut result = Vec::new();
    for item in answers {
        let record = match item.as_object() {
            Some(r) => r,
            None => continue,
        };
        let question = record.get("question").and_then(Value::as_str).map(|s| s.trim()).unwrap_or("");
        if question.is_empty() {
            continue;
        }
        if record.get("kind").and_then(Value::as_str) == Some("chat") {
            continue;
        }
        let mut parts: Vec<String> = Vec::new();
        if let Some(selected) = record.get("selected").and_then(Value::as_array) {
            for s in selected {
                if let Some(text) = s.as_str() {
                    if !text.trim().is_empty() {
                        parts.push(text.to_string());
                    }
                }
            }
        }
        if let Some(text) = record.get("answer").and_then(Value::as_str) {
            if !text.trim().is_empty() {
                parts.push(text.trim().to_string());
            }
        }
        if let Some(text) = record.get("notes").and_then(Value::as_str) {
            if !text.trim().is_empty() {
                parts.push(format!("note: {}", text.trim()));
            }
        }
        if parts.is_empty() {
            continue;
        }
        result.push((question.to_string(), parts.join("; ")));
    }
    result
}

pub fn encode_dialog_answer(answer: &Value) -> Value {
    match answer.get("kind").and_then(Value::as_str) {
        Some("confirmed") => json!({
            "confirmed": answer.get("confirmed").and_then(Value::as_bool).unwrap_or(false)
        }),
        Some("value") => json!({
            "value": answer.get("value").and_then(Value::as_str).unwrap_or("")
        }),
        _ => json!({ "cancelled": true }),
    }
}

fn split_title_body(title: &str) -> (String, String) {
    match title.find('\n') {
        Some(index) => (title[..index].to_string(), title[index + 1..].trim().to_string()),
        None => (title.to_string(), String::new()),
    }
}

fn decode_ask_request(title: &str) -> Option<Value> {
    let root = decode_base64_json(&title[ASK_PAYLOAD_PREFIX.len()..])?;
    let questions = root.get("questions").and_then(Value::as_array)?;
    let decoded: Vec<Value> = questions.iter().filter_map(decode_ask_question).collect();
    if decoded.is_empty() {
        None
    } else {
        Some(json!({ "questions": decoded }))
    }
}

fn decode_ask_question(value: &Value) -> Option<Value> {
    let question = value.get("question").and_then(Value::as_str)?.trim().to_string();
    if question.is_empty() {
        return None;
    }
    let options = value
        .get("options")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(decode_ask_option).collect::<Vec<_>>())
        .unwrap_or_default();
    if options.is_empty() {
        return None;
    }
    Some(json!({
        "header": value.get("header").and_then(Value::as_str).unwrap_or(""),
        "question": question,
        "options": options,
        "multiSelect": value.get("multiSelect").and_then(Value::as_bool).unwrap_or(false)
    }))
}

fn decode_ask_option(value: &Value) -> Option<Value> {
    let label = value.get("label").and_then(Value::as_str)?;
    if label.is_empty() {
        return None;
    }
    let text = |key: &str| {
        value
            .get(key)
            .and_then(Value::as_str)
            .map(str::to_string)
            .filter(|text| !text.trim().is_empty())
    };
    Some(json!({
        "label": label,
        "description": value.get("description").and_then(Value::as_str).unwrap_or(""),
        "preview": text("preview"),
        "recommendedReason": text("recommendedReason")
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn confirm_dialog_shape() {
        let dialog = decode_extension_dialog("confirm", &json!({ "title": "T", "message": "M" })).expect("dialog");
        assert_eq!(dialog["kind"], json!("confirm"));
        assert_eq!(dialog["message"], json!("M"));
        assert!(dialog["timeoutMs"].is_null());
    }

    #[test]
    fn select_splits_title_and_body() {
        let dialog = decode_extension_dialog(
            "select",
            &json!({ "title": "Head\nBody text", "options": ["a", "b", 3] }),
        )
        .expect("dialog");
        assert_eq!(dialog["title"], json!("Head"));
        assert_eq!(dialog["body"], json!("Body text"));
        assert_eq!(dialog["options"], json!(["a", "b"]));
    }

    #[test]
    fn ask_payload_decodes_questions() {
        let payload = json!({
            "questions": [{
                "header": "H",
                "question": "Q?",
                "options": [
                    { "label": "A", "description": "d", "preview": "p", "recommendedReason": "r" },
                    { "label": "B" }
                ],
                "multiSelect": true
            }]
        });
        let title = format!("{}{}", ASK_PAYLOAD_PREFIX, base64_encode(&payload));
        let dialog = decode_extension_dialog("input", &json!({ "title": title })).expect("dialog");
        assert_eq!(dialog["kind"], json!("ask"));
        let question = &dialog["request"]["questions"][0];
        assert_eq!(question["question"], json!("Q?"));
        assert_eq!(question["options"][0]["preview"], json!("p"));
        assert_eq!(question["options"][1]["preview"], Value::Null);
        assert_eq!(dialog["request"]["questions"][0]["multiSelect"], json!(true));
    }

    #[test]
    fn telegram_prefix_is_not_a_dialog() {
        assert!(is_telegram_title("piwright:telegram:x"));
        assert!(decode_extension_dialog("input", &json!({ "title": "piwright:telegram:x" })).is_none());
    }

    #[test]
    fn gitlab_prefix_is_not_a_dialog() {
        assert!(decode_extension_dialog("input", &json!({ "title": format!("{}x", GITLAB_AGENT_PREFIX) })).is_none());
    }

    #[test]
    fn status_strips_ansi_and_empty_clears() {
        let event = decode_extension_ui("setStatus", &json!({ "statusKey": "k", "statusText": "\u{1b}[31mred\u{1b}[0m" })).expect("event");
        assert_eq!(event["text"], json!("red"));
        let cleared = decode_extension_ui("setStatus", &json!({ "statusKey": "k", "statusText": "  " })).expect("event");
        assert!(cleared["text"].is_null());
    }

    #[test]
    fn notify_strips_ansi_and_flags_error() {
        let event = decode_extension_ui(
            "notify",
            &json!({ "message": "\u{1b}[31mline1\u{1b}[0m\nline2", "notifyType": "error" }),
        )
        .expect("event");
        assert_eq!(event["type"], json!("notify"));
        assert_eq!(event["message"], json!("line1\nline2"));
        assert_eq!(event["isError"], json!(true));
        let info = decode_extension_ui("notify", &json!({ "message": "hi" })).expect("event");
        assert_eq!(info["isError"], json!(false));
        assert!(decode_extension_ui("notify", &json!({})).is_none());
    }

    fn base64_encode(value: &Value) -> String {
        base64::engine::general_purpose::STANDARD.encode(value.to_string())
    }

    #[test]
    fn decode_ask_qa_pairs_option_answer() {
        let value = json!({
            "answers": [{ "questionIndex": 0, "question": "Q?", "kind": "option", "answer": "A" }],
            "cancelled": false
        });
        let pairs = decode_ask_qa_pairs(&value.to_string());
        assert_eq!(pairs, vec![("Q?".to_string(), "A".to_string())]);
    }

    #[test]
    fn decode_ask_qa_pairs_multi_with_notes() {
        let value = json!({
            "answers": [{ "question": "Q?", "kind": "multi", "selected": ["A", "B"], "answer": "own", "notes": "note text" }]
        });
        let pairs = decode_ask_qa_pairs(&value.to_string());
        assert_eq!(pairs, vec![("Q?".to_string(), "A; B; own; note: note text".to_string())]);
    }

    #[test]
    fn decode_ask_qa_pairs_skips_chat_kind() {
        let value = json!({
            "answers": [{ "question": "Q?", "kind": "chat", "answer": "A" }]
        });
        assert!(decode_ask_qa_pairs(&value.to_string()).is_empty());
    }

    #[test]
    fn decode_ask_qa_pairs_skips_empty_question() {
        let value = json!({
            "answers": [{ "question": "", "kind": "option", "answer": "A" }]
        });
        assert!(decode_ask_qa_pairs(&value.to_string()).is_empty());
    }

    #[test]
    fn decode_ask_qa_pairs_bad_json() {
        assert!(decode_ask_qa_pairs("not json").is_empty());
    }

    #[test]
    fn decode_ask_qa_pairs_string_root() {
        assert!(decode_ask_qa_pairs("\"hello\"").is_empty());
    }

    #[test]
    fn decode_ask_qa_pairs_array_root() {
        assert!(decode_ask_qa_pairs("[]").is_empty());
    }

    #[test]
    fn decode_ask_qa_pairs_answers_not_array() {
        assert!(decode_ask_qa_pairs("{\"answers\":\"nope\"}").is_empty());
    }

    #[test]
    fn decode_ask_qa_pairs_null_and_number_items() {
        assert!(decode_ask_qa_pairs("[null,42,{\"question\":\"\",\"kind\":\"option\"}]").is_empty());
    }

    #[test]
    fn decode_ask_qa_pairs_no_parts() {
        let value = json!({
            "answers": [{ "question": "Q?", "kind": "option" }]
        });
        assert!(decode_ask_qa_pairs(&value.to_string()).is_empty());
    }
}
