//! Название сессии: одноразовый pi (RPC без сессии и инструментов) с той же моделью придумывает
//! имя 2-3 слова для первого промпта. Порт session-title.ts из Electron; любая неудача — None.

use std::sync::atomic::Ordering;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use fancy_regex::Regex;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout};
use tokio::time::timeout;

use super::{native_command, wsl_command, Session};

const TITLE_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_TITLE_CHARS: usize = 60;
const MAX_MESSAGE_CHARS: usize = 2000;
const TITLE_ARGS: [&str; 6] = ["--mode", "rpc", "--no-session", "--no-extensions", "--no-tools", "--no-mcp"];
const TOOL_CALL_MARKUP_RE: &str = r"</?(?:tool_call|function_call|function|parameter|invoke)\b[^>]*>";

#[derive(PartialEq, Clone, Copy)]
enum Phase {
    State,
    SwitchModel,
    Prompt,
    Settling,
}

/// Название или None при любой неудаче (таймаут, падение процесса, пустой ответ).
pub(super) async fn generate_title(
    entry: &Arc<Session>,
    project: &Value,
    model: Option<&str>,
    message: &str,
    extension_paths: &[String],
) -> Option<String> {
    if entry.closed.load(Ordering::SeqCst) {
        return None;
    }
    let dir = project.get("dir").and_then(Value::as_str)?;
    let kind = project.get("kind").and_then(Value::as_str).unwrap_or("native");
    let args = title_args(extension_paths);
    let mut command = match kind {
        "native" => native_command(dir, &args, &[]).ok()?,
        "wsl" => wsl_command(dir, &args, &[]).ok()?,
        _ => return None,
    };
    let mut child = command.spawn().ok()?;
    let stdin = child.stdin.take()?;
    let stdout = child.stdout.take()?;
    let title = timeout(TITLE_TIMEOUT, collect_title(stdin, stdout, model, message))
        .await
        .ok()
        .flatten();
    let _ = child.start_kill();
    title
}

/// `--no-extensions` глушит автозагрузку; пути провайдерных расширений приходят явным `-e`,
/// иначе `set_model` не находит модель из пакета (xai-auth).
fn title_args(extension_paths: &[String]) -> Vec<String> {
    let mut args: Vec<String> = TITLE_ARGS.iter().map(|arg| (*arg).to_string()).collect();
    for path in extension_paths.iter().filter(|path| !path.is_empty()) {
        args.push("-e".to_string());
        args.push(path.clone());
    }
    args
}

async fn collect_title(
    mut stdin: ChildStdin,
    stdout: ChildStdout,
    model: Option<&str>,
    message: &str,
) -> Option<String> {
    if !write_frame(&mut stdin, 0, "get_state", &json!({})).await {
        return None;
    }
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    let mut text = String::new();
    let mut phase = Phase::State;
    let mut expected = 0u64;
    let mut next_id = 1u64;
    loop {
        line.clear();
        match reader.read_line(&mut line).await {
            Ok(0) | Err(_) => return None,
            Ok(_) => {}
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(frame) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        match frame.get("type").and_then(Value::as_str) {
            Some("response") => {
                if frame.get("id").and_then(Value::as_u64).unwrap_or(u64::MAX) != expected {
                    continue;
                }
                match phase {
                    Phase::State => {
                        if let Some(model) = model {
                            let (provider, model_id) = model.split_once('/').unwrap_or((model, model));
                            if !write_frame(&mut stdin, next_id, "set_model", &json!({ "provider": provider, "modelId": model_id })).await {
                                return None;
                            }
                            expected = next_id;
                            next_id += 1;
                            phase = Phase::SwitchModel;
                        } else {
                            if !write_frame(&mut stdin, next_id, "prompt", &json!({ "message": build_title_prompt(message) })).await {
                                return None;
                            }
                            expected = next_id;
                            next_id += 1;
                            phase = Phase::Prompt;
                        }
                    }
                    Phase::SwitchModel | Phase::Prompt => {
                        if !frame.get("success").and_then(Value::as_bool).unwrap_or(false) {
                            return None;
                        }
                        if phase == Phase::SwitchModel {
                            if !write_frame(&mut stdin, next_id, "prompt", &json!({ "message": build_title_prompt(message) })).await {
                                return None;
                            }
                            expected = next_id;
                            next_id += 1;
                        }
                        phase = Phase::Settling;
                    }
                    Phase::Settling => {}
                }
            }
            Some("message_update") => {
                if let Some(event) = frame.get("assistantMessageEvent") {
                    if event.get("type").and_then(Value::as_str) == Some("text_delta") {
                        if let Some(delta) = event.get("delta").and_then(Value::as_str) {
                            text.push_str(delta);
                        }
                    }
                }
            }
            Some("agent_settled") => break,
            _ => {}
        }
    }
    let title = clean_session_title(&text);
    if title.is_empty() {
        None
    } else {
        Some(title)
    }
}

async fn write_frame(stdin: &mut ChildStdin, id: u64, command: &str, args: &Value) -> bool {
    let mut frame = json!({ "id": id, "type": command });
    if let (Some(fields), Some(extra)) = (frame.as_object_mut(), args.as_object()) {
        for (key, value) in extra {
            fields.insert(key.clone(), value.clone());
        }
    }
    let Ok(text) = serde_json::to_string(&frame) else {
        return false;
    };
    stdin.write_all(text.as_bytes()).await.is_ok()
        && stdin.write_all(b"\n").await.is_ok()
        && stdin.flush().await.is_ok()
}

pub(super) fn truncate_title_message(message: &str) -> String {
    if message.chars().count() <= MAX_MESSAGE_CHARS {
        return message.to_string();
    }
    let mut head: String = message.chars().take(MAX_MESSAGE_CHARS).collect();
    head.push('…');
    head
}

pub(super) fn build_title_prompt(message: &str) -> String {
    format!(
        "Invent a short title for a chat session based on the user message below.\n\nRules:\n- Reply with the title text only: no explanations, no quotes, no markdown.\n- 2-3 words, in the same language as the message.\n- No trailing period.\n\nUser message:\n\n{}",
        truncate_title_message(message)
    )
}

/// Ответ модели: первая непустая строка без заборов/кавычек, схлопнутые пробелы, лимит длины.
/// Разметка tool-call отвергается — пустая строка означает неудачу подбора названия.
pub(super) fn clean_session_title(raw: &str) -> String {
    let trimmed = raw.trim();
    let text = fenced_inner(trimmed).unwrap_or(trimmed);
    let line = text.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or("");
    if line.is_empty() {
        return String::new();
    }
    let unwrapped = line
        .trim_start_matches(['"', '\'', '«'])
        .trim_end_matches(['"', '\'', '»'])
        .trim();
    let collapsed: String = unwrapped.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() || tool_call_markup_re().is_match(&collapsed).unwrap_or(false) {
        return String::new();
    }
    if collapsed.chars().count() > MAX_TITLE_CHARS {
        let head: String = collapsed.chars().take(MAX_TITLE_CHARS - 1).collect();
        let mut out = head.trim_end().to_string();
        out.push('…');
        return out;
    }
    collapsed
}

/// Запасное название: первые 3 слова сообщения, суммарно не более 20 символов.
#[allow(dead_code)]
pub(super) fn fallback_title(message: &str) -> String {
    let words: Vec<&str> = message.split_whitespace().take(3).collect();
    let joined = words.join(" ");
    if joined.chars().count() > 20 {
        let head: String = joined.chars().take(20).collect();
        return head.trim_end().to_string();
    }
    joined
}

/// Тело fenced-блока `^```[^\n]*\n(…)\n?```$` — ровно содержимое между первой строкой и закрывающим забором.
fn fenced_inner(text: &str) -> Option<&str> {
    let rest = text.strip_prefix("```")?;
    let newline = rest.find('\n')?;
    let body = &rest[newline + 1..];
    let inner = body.strip_suffix("```")?;
    Some(inner.strip_suffix('\n').unwrap_or(inner))
}

fn tool_call_markup_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        fancy_regex::RegexBuilder::new(TOOL_CALL_MARKUP_RE)
            .case_insensitive(true)
            .build()
            .expect("tool call markup regex")
    })
}

#[cfg(test)]
mod tests {
    use super::{clean_session_title, fallback_title};

    #[test]
    fn clean_title_unwraps_fence_quotes_and_collapses_spaces() {
        assert_eq!(clean_session_title("```\n«Bright Idea»\n```"), "Bright Idea");
        assert_eq!(clean_session_title("\n\n  spaced   out  \n"), "spaced out");
    }

    #[test]
    fn clean_title_rejects_tool_call_markup() {
        assert_eq!(clean_session_title("<tool_call>fix bug</tool_call>"), "");
        assert_eq!(clean_session_title("<function=\"x\">"), "");
        assert_eq!(clean_session_title("<functional>x</functional>"), "<functional>x</functional>");
    }

    #[test]
    fn clean_title_caps_length_at_sixty() {
        let long = "a".repeat(100);
        let cleaned = clean_session_title(&long);
        assert_eq!(cleaned.chars().count(), 60);
        assert!(cleaned.ends_with('…'));
    }

    #[test]
    fn fallback_takes_three_words_capped_at_twenty() {
        assert_eq!(fallback_title("  hello   world  foo bar baz "), "hello world foo");
        assert_eq!(fallback_title("abcdefghij klmnopqrstuvwxyz"), "abcdefghij klmnopqrs");
    }
}