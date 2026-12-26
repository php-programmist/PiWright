//! Транскрипт исторической сессии без запуска pi: строки `type:"message"` из .jsonl
//! прогоняются через тот же реплей, что и восстановление живой сессии (`replay()` в mod.rs) —
//! те же UiEvent-ы. Порт `src/main/sessions/transcript.ts` и `replay()` из
//! `src/main/pi/event-translator.ts`; валидация пути — `checkSessionPath` из
//! `src/main/sessions/session-catalog.ts`.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::history;
use super::{content_text, num_u64};

/// Как SESSION_FILE_MAX_BYTES в Electron: дальше файла реплей не читает.
const SESSION_FILE_MAX_BYTES: usize = 64 * 1024 * 1024;
const PATH_OUTSIDE: &str = "Path is outside the sessions directory";
const SESSIONS_DIR_NOT_FOUND: &str = "Sessions directory not found";

/// Реплей сообщений `get_messages`/JSONL в список UiEvent-ов (чистая функция).
/// Тот же свиток, что и в живом `replay()`: user → injected_user_message,
/// assistant → thought_delta/assistant_delta/tool_start + аккумулятор хода,
/// toolResult → tool_end, compactionSummary → compaction_end.
pub(crate) fn replay_session_events(messages: &[Value]) -> Vec<Value> {
    let mut batch: Vec<Value> = Vec::new();
    let mut turn = ReplayTurn::default();
    let mut calls: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
    for message in messages {
        match message.get("role").and_then(Value::as_str) {
            Some("user") => {
                let text = content_text(message.get("content"));
                if text.trim().is_empty() {
                    continue;
                }
                if turn.stop_reason.is_none()
                    || matches!(turn.stop_reason.as_deref(), Some("stop") | Some("length") | Some("error") | Some("aborted"))
                {
                    turn.flush(&mut batch);
                }
                turn.active = true;
                if turn.start_ts.is_none() {
                    turn.start_ts = message.get("timestamp").and_then(Value::as_i64);
                }
                batch.push(json!({
                    "type": "injected_user_message",
                    "text": text
                }));
            }
            Some("assistant") => {
                let timestamp = message.get("timestamp").and_then(Value::as_i64);
                let duration = message.get("durationMs").and_then(Value::as_i64).unwrap_or(0);
                if turn.active {
                    let usage = message.get("usage");
                    turn.input += num_u64(usage.and_then(|usage| usage.get("input")));
                    turn.output += num_u64(usage.and_then(|usage| usage.get("output")));
                    turn.cache_read += num_u64(usage.and_then(|usage| usage.get("cacheRead")));
                    turn.cache_write += num_u64(usage.and_then(|usage| usage.get("cacheWrite")));
                    if let Some(reasoning) = usage.and_then(|usage| usage.get("reasoning")) {
                        if !reasoning.is_null() {
                            turn.reasoning = Some(turn.reasoning.unwrap_or(0) + num_u64(Some(reasoning)));
                        }
                    }
                    let total = num_u64(usage.and_then(|usage| usage.get("totalTokens")));
                    if total > 0 {
                        turn.context_tokens = Some(total);
                    }
                    turn.generation_ms += duration as u64;
                    if let Some(timestamp) = timestamp {
                        turn.end_ts = Some(timestamp + duration);
                    }
                }
                turn.stop_reason = message.get("stopReason").and_then(Value::as_str).map(str::to_string);
                if let Some(blocks) = message.get("content").and_then(Value::as_array) {
                    for block in blocks {
                        match block.get("type").and_then(Value::as_str) {
                            Some("thinking") => {
                                let Some(thinking) = block.get("thinking").and_then(Value::as_str) else { continue };
                                if !thinking.trim().is_empty() {
                                    batch.push(json!({ "type": "thought_delta", "text": thinking }));
                                }
                            }
                            Some("text") => {
                                let Some(text) = block.get("text").and_then(Value::as_str) else { continue };
                                if !text.is_empty() {
                                    batch.push(json!({ "type": "assistant_delta", "text": text }));
                                }
                            }
                            Some("toolCall") => {
                                let Some(id) = block.get("id").and_then(Value::as_str) else { continue };
                                let name = block.get("name").and_then(Value::as_str).unwrap_or("tool");
                                let call = json!({ "id": id, "name": name, "args": block.get("arguments").cloned().unwrap_or(json!({})), "parentToolCallId": null });
                                calls.insert(id.to_string(), call.clone());
                                batch.push(json!({ "type": "tool_start", "call": call }));
                            }
                            _ => {}
                        }
                    }
                }
            }
            Some("toolResult") => {
                let name = message.get("toolName").and_then(Value::as_str).unwrap_or("tool");
                if turn.active {
                    let duration = message.get("durationMs").and_then(Value::as_i64).unwrap_or(0);
                    if let Some(timestamp) = message.get("timestamp").and_then(Value::as_i64) {
                        turn.end_ts = Some(timestamp + duration);
                    }
                    if name == "ask_question" {
                        turn.ask_wait_ms += duration;
                    }
                }
                let Some(id) = message.get("toolCallId").and_then(Value::as_str) else { continue };
                let call = calls.remove(id).unwrap_or_else(|| json!({ "id": id, "name": name, "args": {}, "parentToolCallId": null }));
                batch.push(json!({
                    "type": "tool_end",
                    "call": call,
                    "result": {
                        "text": content_text(message.get("content")),
                        "isError": message.get("isError").and_then(Value::as_bool).unwrap_or(false),
                        "patch": message.get("details").and_then(|details| details.get("patch")).and_then(Value::as_str),
                        "durationMs": message.get("durationMs").and_then(Value::as_u64)
                    }
                }));
            }
            Some("compactionSummary") => {
                let tokens_before = num_u64(message.get("tokensBefore"));
                batch.push(json!({
                    "type": "compaction_end",
                    "end": {
                        "reason": "manual",
                        "tokensBefore": if tokens_before > 0 { Some(tokens_before) } else { None },
                        "tokensAfter": null,
                        "aborted": false,
                        "error": null,
                        "willRetry": false
                    }
                }));
            }
            _ => {}
        }
    }
    turn.flush(&mut batch);
    batch
}

#[derive(Default)]
struct ReplayTurn {
    active: bool,
    start_ts: Option<i64>,
    end_ts: Option<i64>,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    reasoning: Option<u64>,
    context_tokens: Option<u64>,
    generation_ms: u64,
    ask_wait_ms: i64,
    stop_reason: Option<String>,
}

impl ReplayTurn {
    fn flush(&mut self, batch: &mut Vec<Value>) {
        if !self.active {
            return;
        }
        let duration_ms = match (self.start_ts, self.end_ts) {
            (Some(start), Some(end)) if end > start => Some((end - start - self.ask_wait_ms).max(0)),
            _ => None,
        };
        if self.input > 0 || self.output > 0 || duration_ms.is_some() {
            let tps = if self.generation_ms > 0 && self.output > 0 {
                Some(self.output as f64 * 1000.0 / self.generation_ms as f64)
            } else {
                None
            };
            let speed = tps.map(|tps| json!({ "ttftMs": null, "tokensPerSecond": tps }));
            batch.push(json!({
                "type": "turn_result",
                "usage": {
                    "inputTokens": self.input,
                    "outputTokens": self.output,
                    "cacheReadTokens": self.cache_read,
                    "cacheWriteTokens": self.cache_write,
                    "reasoningTokens": self.reasoning,
                    "contextTokens": self.context_tokens,
                    "speed": speed,
                    "durationMs": duration_ms
                }
            }));
        }
        *self = Self::default();
    }
}

/// Сообщения сессии из .jsonl: значения `message` строк `type:"message"` по порядку.
/// Ошибка чтения — пустая лента (канал вернёт ok:false только при отказе валидации пути).
pub(crate) fn read_session_messages(path: &Path) -> Vec<Value> {
    let Ok(bytes) = fs::read(path) else {
        return Vec::new();
    };
    messages_from_bytes(&bytes)
}

pub(crate) fn messages_from_bytes(bytes: &[u8]) -> Vec<Value> {
    let bytes = &bytes[..bytes.len().min(SESSION_FILE_MAX_BYTES)];
    let mut messages = Vec::new();
    for line in String::from_utf8_lossy(bytes).lines() {
        if !line.contains("\"type\":\"message\"") {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if !record.is_object() || record.get("type").and_then(Value::as_str) != Some("message") {
            continue;
        }
        if let Some(message) = record.get("message").filter(|message| message.is_object()) {
            messages.push(message.clone());
        }
    }
    messages
}

/// Полный транскрипт файла сессии; битые строки пропускаются, ошибка чтения — пустая лента.
pub(crate) fn read_session_transcript(path: &Path) -> Vec<Value> {
    replay_session_events(&read_session_messages(path))
}

/// Нормализованный путь файла сессии внутри корня и в каталогах проекта/его worktrees.
/// Порт `checkSessionPath`/`validatedSessionPath` (session-catalog.ts) для host-бэкенда.
pub(crate) fn check_session_path(root: &Path, project_cwd: &str, file_path: &str) -> Result<PathBuf, String> {
    let normalized = normalize_path(Path::new(file_path));
    let root = normalize_path(root);
    let Ok(rel) = normalized.strip_prefix(&root) else {
        return Err(PATH_OUTSIDE.to_string());
    };
    if rel.as_os_str().is_empty() || rel.starts_with("..") || rel.is_absolute() {
        return Err(PATH_OUTSIDE.to_string());
    }
    let dir_name = normalized
        .parent()
        .and_then(|parent| parent.file_name())
        .and_then(|name| name.to_str())
        .unwrap_or("");
    if !history::is_project_session_dir(dir_name, project_cwd) {
        return Err(PATH_OUTSIDE.to_string());
    }
    Ok(normalized)
}

/// Аналог `path.normalize`: `Path::components` уже убирает `.` и сворачивает `..`.
fn normalize_path(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        normalized.push(component.as_os_str());
    }
    normalized
}

fn normalize_posix(path: &str) -> String {
    let mut stack: Vec<&str> = Vec::new();
    for segment in path.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                stack.pop();
            }
            part => stack.push(part),
        }
    }
    format!("/{}", stack.join("/"))
}

fn check_session_path_remote(root: &str, project_cwd: &str, file_path: &str) -> Result<String, String> {
    let normalized = normalize_posix(file_path);
    let root = normalize_posix(root);
    let Some(rest) = normalized.strip_prefix(&format!("{root}/")) else {
        return Err(PATH_OUTSIDE.to_string());
    };
    if rest.is_empty() {
        return Err(PATH_OUTSIDE.to_string());
    }
    let dir_name = normalized
        .rsplit_once('/')
        .and_then(|(parent, _)| parent.rsplit_once('/').map(|(_, dir)| dir))
        .unwrap_or("");
    if !history::is_project_session_dir(dir_name, project_cwd) {
        return Err(PATH_OUTSIDE.to_string());
    }
    Ok(normalized)
}

async fn ssh_sessions_fs(
    project: &Value,
    hub: &crate::files::FileHub,
) -> Result<(String, Box<dyn crate::files::RemoteFs>), String> {
    let Some(server_id) = project
        .get("serverId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
    else {
        return Err(SESSIONS_DIR_NOT_FOUND.to_string());
    };
    let Ok(Some(agent)) = crate::mcp::ssh_agent_dir_of(project).await else {
        return Err(SESSIONS_DIR_NOT_FOUND.to_string());
    };
    let root = format!("{agent}/sessions");
    let fs = hub.remote_factory()(server_id.to_string()).await?;
    Ok((root, fs))
}

pub(crate) async fn ssh_transcript(project: &Value, session_path: &str, hub: &crate::files::FileHub) -> Value {
    let (root, mut fs) = match ssh_sessions_fs(project, hub).await {
        Ok(opened) => opened,
        Err(error) => return json!({ "ok": false, "error": error, "events": [] }),
    };
    let cwd = project.get("dir").and_then(Value::as_str).unwrap_or("");
    let checked = match check_session_path_remote(&root, cwd, session_path) {
        Ok(checked) => checked,
        Err(error) => return json!({ "ok": false, "error": error, "events": [] }),
    };
    match fs.read(&checked).await {
        Ok(bytes) => json!({ "ok": true, "error": null, "events": replay_session_events(&messages_from_bytes(&bytes)) }),
        Err(error) => json!({ "ok": false, "error": error, "events": [] }),
    }
}

pub(crate) async fn ssh_delete_session(project: &Value, session_path: &str, hub: &crate::files::FileHub) -> Value {
    let (root, mut fs) = match ssh_sessions_fs(project, hub).await {
        Ok(opened) => opened,
        Err(error) => return json!({ "ok": false, "error": error }),
    };
    let cwd = project.get("dir").and_then(Value::as_str).unwrap_or("");
    let checked = match check_session_path_remote(&root, cwd, session_path) {
        Ok(checked) => checked,
        Err(error) => return json!({ "ok": false, "error": error }),
    };
    match fs.remove(&checked).await {
        Ok(()) => json!({ "ok": true, "error": null }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_file(tag: &str, body: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pwr-transcript-{}-{}", tag, std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).expect("dir");
        let path = dir.join("session.jsonl");
        std::fs::write(&path, body).expect("file");
        path
    }

    fn event_types(events: &[Value]) -> Vec<&str> {
        events.iter().map(|event| event["type"].as_str().unwrap()).collect()
    }

    #[test]
    fn replay_user_assistant_tool_result() {
        let events = replay_session_events(&[
            json!({"role":"user","content":[{"type":"text","text":"do it"}]}),
            json!({"role":"assistant","content":[
                {"type":"thinking","thinking":"hmm"},
                {"type":"text","text":"ok"},
                {"type":"toolCall","id":"t1","name":"read","arguments":{"path":"a"}}
            ]}),
            json!({"role":"toolResult","toolCallId":"t1","toolName":"read","content":[{"type":"text","text":"data"}],"isError":false}),
        ]);
        assert_eq!(
            event_types(&events),
            ["injected_user_message", "thought_delta", "assistant_delta", "tool_start", "tool_end"]
        );
        assert_eq!(events[4]["call"]["id"], json!("t1"));
        assert_eq!(events[4]["call"]["args"], json!({ "path": "a" }), "tool_end must reuse tool_start args");
        assert_eq!(events[4]["result"]["text"], json!("data"));
    }

    #[test]
    fn replay_turn_duration_excludes_ask_question_wait() {
        let events = replay_session_events(&[
            json!({"role":"user","content":[{"type":"text","text":"do it"}],"timestamp":1000}),
            json!({"role":"assistant","timestamp":2000,"durationMs":1000,"stopReason":"toolUse",
                "usage":{"input":1,"output":1},
                "content":[{"type":"toolCall","id":"q1","name":"ask_question","arguments":{}}]}),
            json!({"role":"toolResult","toolCallId":"q1","toolName":"ask_question","timestamp":30000,"durationMs":30000,
                "content":[{"type":"text","text":"answered"}],"isError":false}),
            json!({"role":"assistant","timestamp":61000,"durationMs":1000,"stopReason":"stop",
                "usage":{"input":2,"output":3},
                "content":[{"type":"text","text":"done"}]}),
        ]);
        let turn = events.last().expect("turn_result");
        assert_eq!(turn["type"], json!("turn_result"));
        assert_eq!(turn["usage"]["durationMs"], json!(31000));
        assert!(turn.get("durationMs").is_none());
    }

    #[test]
    fn replay_turn_duration_keeps_other_tool_time() {
        let events = replay_session_events(&[
            json!({"role":"user","content":[{"type":"text","text":"do it"}],"timestamp":1000}),
            json!({"role":"assistant","timestamp":2000,"durationMs":1000,"stopReason":"toolUse",
                "usage":{"input":1,"output":1},
                "content":[{"type":"toolCall","id":"b1","name":"bash","arguments":{}}]}),
            json!({"role":"toolResult","toolCallId":"b1","toolName":"bash","timestamp":30000,"durationMs":30000,
                "content":[{"type":"text","text":"out"}],"isError":false}),
            json!({"role":"assistant","timestamp":61000,"durationMs":1000,"stopReason":"stop",
                "usage":{"input":2,"output":3},
                "content":[{"type":"text","text":"done"}]}),
        ]);
        let turn = events.last().expect("turn_result");
        assert_eq!(turn["usage"]["durationMs"], json!(61000));
    }

    #[test]
    fn replay_compaction_and_junk_ignored() {
        let events = replay_session_events(&[json!({"role":"compactionSummary","tokensBefore":100}), json!("junk"), Value::Null]);
        assert_eq!(event_types(&events), ["compaction_end"]);
        assert_eq!(events[0]["end"]["tokensBefore"], json!(100));
    }

    #[test]
    fn read_messages_keeps_only_message_lines_in_order() {
        let path = temp_file(
            "lines",
            concat!(
                "{\"type\":\"session\",\"id\":\"s1\",\"cwd\":\"/p\"}\n",
                "{\"type\":\"model_change\",\"id\":\"x\",\"provider\":\"p\",\"modelId\":\"m\"}\n",
                "{\"type\":\"message\",\"id\":\"m1\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"do it\"}]}}\n",
                "not json\n",
                "{\"type\":\"custom_message\",\"customType\":\"caveman-rules\",\"content\":\"rawr\"}\n",
                "{\"type\":\"message\",\"id\":\"m2\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"ok\"}]}}\n",
                "{\"type\":\"message\",\"id\":\"m3\",\"message\":{\"role\":\"toolResult\",\"toolCallId\":\"t1\",\"toolName\":\"read\",\"content\":[{\"type\":\"text\",\"text\":\"data\"}],\"isError\":false}}\n",
                "\n",
            ),
        );
        let messages = read_session_messages(&path);
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[0]["role"], json!("user"));
        assert_eq!(messages[2]["role"], json!("toolResult"));
        let events = read_session_transcript(&path);
        assert_eq!(events.first().and_then(|e| e["type"].as_str()), Some("injected_user_message"));
        assert_eq!(events.last().and_then(|e| e["type"].as_str()), Some("tool_end"));
        std::fs::remove_dir_all(path.parent().expect("dir")).ok();
    }

    #[test]
    fn empty_file_replays_to_empty_events() {
        let path = temp_file("empty", "");
        assert!(read_session_transcript(&path).is_empty());
        std::fs::remove_dir_all(path.parent().expect("dir")).ok();
    }

    #[test]
    fn check_path_requires_project_session_dir() {
        let root = Path::new("C:\\home\\.pi\\agent\\sessions");
        let own = root.join("--C--home--").join("s.jsonl");
        assert_eq!(check_session_path(root, "C:\\home", &own.to_string_lossy()).expect("ok"), normalize_path(&own));
        let worktree = root.join("--C--home-.pi-worktrees-wt--").join("s.jsonl");
        assert!(check_session_path(root, "C:\\home", &worktree.to_string_lossy()).is_ok());
        // Чужой каталог проекта и выход за корень — отказ.
        let foreign = root.join("--D--Other--").join("s.jsonl");
        assert_eq!(check_session_path(root, "C:\\home", &foreign.to_string_lossy()).unwrap_err(), PATH_OUTSIDE);
        assert_eq!(check_session_path(root, "C:\\home", "C:\\windows\\evil.jsonl").unwrap_err(), PATH_OUTSIDE);
        assert_eq!(
            check_session_path(root, "C:\\home", &root.join("--C--home--").join("..").join("..").join("evil.jsonl").to_string_lossy()).unwrap_err(),
            PATH_OUTSIDE
        );
        assert_eq!(check_session_path(root, "C:\\home", &root.to_string_lossy()).unwrap_err(), PATH_OUTSIDE);
    }
}
