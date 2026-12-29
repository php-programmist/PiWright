use base64::Engine;
use serde_json::{json, Value};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if let Ok(path) = std::env::var("PIWRIGHT_FAKE_ARGV") {
        use std::io::Write;
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
            let _ = writeln!(file, "{}", args.join("\u{1}"));
        }
    }
    let rpc = args.iter().any(|arg| arg == "--rpc")
        || args.windows(2).any(|pair| pair[0] == "--mode" && pair[1] == "rpc");
    if rpc {
        rpc_loop();
        return;
    }
    echo_once();
}

fn echo_once() {
    let mut line = String::new();
    std::io::stdin().read_line(&mut line).expect("request line");
    let raw = line
        .trim_end_matches('\n')
        .trim_end_matches('\r')
        .to_string();
    let request: Value = serde_json::from_str(&raw).expect("request json");
    let response = json!({
        "type": "response",
        "command": request["type"],
        "success": true,
        "id": request["id"],
        "data": { "saw": raw }
    });
    println!("{response}");
}

fn rpc_loop() {
    if let Ok(raw) = std::env::var("PIWRIGHT_FAKE_STARTUP_MS") {
        if let Ok(ms) = raw.parse::<u64>() {
            std::thread::sleep(std::time::Duration::from_millis(ms));
        }
    }
    if let Ok(raw) = std::env::var("PIWRIGHT_FAKE_EXIT") {
        if let Ok(code) = raw.parse::<i32>() {
            eprintln!("fake pi died");
            std::process::exit(code);
        }
    }
    let session_file =
        std::env::var("PIWRIGHT_FAKE_SESSION").unwrap_or_else(|_| "fake-session.jsonl".to_string());
    let session_file = match std::env::var("PIWRIGHT_FAKE_SESSION_PER_PROCESS") {
        Ok(raw) if raw == "1" => format!("{session_file}.{}", std::process::id()),
        _ => session_file,
    };
    let session_name = std::env::var("PIWRIGHT_FAKE_NAME").unwrap_or_else(|_| "Fake".to_string());
    let starting_thinking =
        std::env::var("PIWRIGHT_FAKE_STARTING_THINKING").unwrap_or_else(|_| "off".to_string());
    let mut thinking = starting_thinking.clone();
    let levels: Vec<String> = std::env::var("PIWRIGHT_FAKE_THINKING_LEVELS")
        .map(|raw| {
            raw.split(',')
                .map(|level| level.trim().to_string())
                .filter(|level| !level.is_empty())
                .collect()
        })
        .unwrap_or_else(|_| vec!["off".to_string()]);
    let commands: Vec<Value> = std::env::var("PIWRIGHT_FAKE_COMMANDS")
        .map(|raw| {
            raw.split(',')
                .map(|name| name.trim())
                .filter(|name| !name.is_empty())
                .map(|name| json!({ "name": name, "description": "", "source": "extension" }))
                .collect()
        })
        .unwrap_or_default();
    let models: Value = std::env::var("PIWRIGHT_FAKE_MODELS")
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .unwrap_or_else(|| json!([]));
    let fake_model = std::env::var("PIWRIGHT_FAKE_MODEL").unwrap_or_else(|_| "fake/fake".to_string());
    let (model_provider, model_id) =
        fake_model.split_once('/').unwrap_or((fake_model.as_str(), fake_model.as_str()));
    let mut fork_messages: Vec<Value> = std::env::var("PIWRIGHT_FAKE_FORK_MESSAGES")
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|raw| raw.as_array().cloned())
        .unwrap_or_default();
    let mut fork_entry_seq = fork_messages.len();
    let forked_session = std::env::var("PIWRIGHT_FAKE_FORKED_SESSION")
        .ok()
        .filter(|value| !value.is_empty());
    let mut forked = false;
    let mut hold_dialog = false;
    let mut hang_abort = false;
    let queue_value = std::env::var("PIWRIGHT_FAKE_QUEUE")
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    let mut queue_steering = queue_strings(queue_value.as_ref().and_then(|value| value.get("steering")));
    let mut queue_follow_up = queue_strings(queue_value.as_ref().and_then(|value| value.get("followUp")));
    let mut line = String::new();
    loop {
        line.clear();
        match std::io::stdin().read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let request: Value = match serde_json::from_str(trimmed) {
            Ok(request) => request,
            Err(_) => continue,
        };
        let command = request.get("type").and_then(Value::as_str).unwrap_or("");
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        let message = request.get("message").and_then(Value::as_str).unwrap_or("");
        note(&request);
        if command == "prompt" && message == "die-mid-turn" {
            emit(&json!({ "type": "agent_start" }));
            respond(&id, command, json!({}));
            let _ = std::io::Write::flush(&mut std::io::stdout());
            std::process::exit(1);
        }
        match command {
            "get_state" => respond(&id, command, json!({
                "sessionId": "fake",
                "sessionFile": if forked { forked_session.clone().unwrap_or_else(|| session_file.clone()) } else { session_file.clone() },
                "sessionName": session_name,
                "model": {
                    "provider": model_provider,
                    "id": model_id,
                    "name": model_id,
                    "contextWindow": 1000,
                    "imageInput": std::env::var("PIWRIGHT_FAKE_IMAGE").ok().as_deref() == Some("1")
                },
                "thinkingLevel": thinking.clone()
            })),
            "get_available_models" => respond(&id, command, json!({ "models": models })),
            "get_commands" => respond(&id, command, json!({ "commands": commands })),
            "get_session_stats" => respond(
                &id,
                command,
                json!({ "tokens": { "input": 1200, "output": 340, "cacheRead": 500, "cacheWrite": 12 } }),
            ),
            "get_available_thinking_levels" => respond(&id, command, json!({ "levels": levels.clone() })),
            "set_model" => {
                thinking = starting_thinking.clone();
                respond(&id, command, json!({}));
            }
            "set_thinking_level" => {
                let level = request.get("level").and_then(Value::as_str).unwrap_or("");
                if levels.iter().any(|available| available == level) {
                    thinking = level.to_string();
                    respond(&id, command, json!({}));
                } else {
                    respond_err(&id, command, "unknown thinking level");
                }
            }
            "get_fork_messages" => respond(&id, command, json!({ "messages": fork_messages.clone() })),
            "clone" => {
                forked = true;
                respond(&id, command, json!({}));
            }
            "fork" => {
                if std::env::var("PIWRIGHT_FAKE_FORK_FAIL").ok().as_deref() == Some("1") {
                    respond_err(&id, command, "nope");
                } else if std::env::var("PIWRIGHT_FAKE_FORK_CANCELLED").ok().as_deref() == Some("1") {
                    respond(&id, command, json!({ "cancelled": true }));
                } else {
                    forked = true;
                    let entry_id = request.get("entryId").and_then(Value::as_str).unwrap_or("");
                    if let Some(position) = fork_messages
                        .iter()
                        .position(|message| message.get("entryId").and_then(Value::as_str) == Some(entry_id))
                    {
                        fork_messages.truncate(position);
                    }
                    respond(&id, command, json!({}));
                }
            }
            "clear_queue" => {
                let steering = std::mem::take(&mut queue_steering);
                let follow_up = std::mem::take(&mut queue_follow_up);
                respond(&id, command, json!({ "steering": steering, "followUp": follow_up }))
            }
            "get_messages" => respond(&id, command, json!({ "messages": [
                { "role": "system", "content": "sys", "sections": { "intro": "abc", "old": null }, "toolsAdded": [{ "name": "read" }], "toolsRemoved": [{ "name": "old" }] },
                { "role": "user", "content": [{ "type": "text", "text": "one" }], "timestamp": 1700000000000i64 },
                { "role": "user", "content": "two", "timestamp": 1700000050000i64 },
                { "role": "assistant", "content": [{ "type": "text", "text": "pong" }] },
                { "role": "assistant", "content": [{ "type": "toolCall", "id": "r1", "name": "bash", "arguments": { "command": "ls" } }] },
                { "role": "toolResult", "toolCallId": "r1", "toolName": "bash", "content": [{ "type": "text", "text": "listed" }], "isError": false, "durationMs": 42, "details": { "patch": "--- a\n+++ b" } },
                { "role": "assistant", "content": [{ "type": "thinking", "thinking": "deep thought" }, { "type": "text", "text": "after" }], "usage": { "input": 30, "output": 12, "cacheRead": 4, "cacheWrite": 1, "totalTokens": 44 }, "durationMs": 2000, "timestamp": 1700000100000i64, "stopReason": "stop" },
                { "role": "compactionSummary", "tokensBefore": 1234 }
            ] })),
            "prompt" | "steer" | "follow_up" => {
                if command == "prompt" && !message.starts_with("Invent a short title") {
                    fork_entry_seq += 1;
                    fork_messages.push(json!({ "entryId": format!("e{fork_entry_seq}"), "text": message }));
                }
                match (command, message) {
                    ("prompt", "hold") => emit(&json!({ "type": "agent_start" })),
                    ("prompt", "hang-abort") => {
                        hang_abort = true;
                        emit(&json!({ "type": "agent_start" }));
                    }
                    ("prompt", "go") => {
                        emit(&json!({ "type": "agent_start" }));
                        emit(&json!({
                            "type": "message_update",
                            "assistantMessageEvent": { "type": "text_delta", "delta": "pong" }
                        }));
                        emit(&json!({ "type": "agent_end" }));
                    }
                    ("prompt", "again") => {
                        emit(&json!({ "type": "agent_start" }));
                        emit(&json!({ "type": "tool_execution_start", "toolCallId": "t1", "toolName": "bash", "args": {} }));
                        emit(&json!({ "type": "tool_execution_update", "toolCallId": "t1", "partialResult": { "content": [{ "type": "text", "text": "partial output" }] } }));
                        emit(&json!({ "type": "tool_execution_end", "toolCallId": "t1", "toolName": "bash", "isError": true, "durationMs": 1234, "result": { "content": [{ "type": "text", "text": "done output" }], "details": { "patch": "--- a\n+++ b" } } }));
                        emit(&json!({ "type": "agent_end" }));
                    }
                    ("prompt", "sub-hold") => {
                        emit(&json!({ "type": "agent_start" }));
                        emit(&json!({ "type": "tool_execution_start", "toolCallId": "t3", "toolName": "Agent", "args": {} }));
                        emit(&json!({ "type": "subagents:started", "id": "sa-1" }));
                        emit(&json!({ "type": "agent_end" }));
                    }
                    ("prompt", "sub-done") => {
                        emit(&json!({ "type": "agent_start" }));
                        emit(&json!({ "type": "tool_execution_start", "toolCallId": "t3", "toolName": "Agent", "args": {} }));
                        emit(&json!({ "type": "subagents:started", "id": "sa-1" }));
                        emit(&json!({ "type": "agent_end" }));
                        emit(&json!({ "type": "subagents:completed", "id": "sa-1" }));
                    }
                    ("prompt", "sub-nudge") => {
                        emit(&json!({ "type": "agent_start" }));
                        emit(&json!({ "type": "tool_execution_start", "toolCallId": "t3", "toolName": "Agent", "args": {} }));
                        emit(&json!({ "type": "subagents:started", "id": "sa-1" }));
                        emit(&json!({ "type": "agent_end" }));
                        emit(&json!({ "type": "subagents:completed", "id": "sa-1" }));
                        emit(&json!({ "type": "agent_start" }));
                        emit(&json!({ "type": "agent_end" }));
                    }
                    ("prompt", "err-turn") => {
                        emit(&json!({ "type": "message_end", "message": { "role": "assistant", "stopReason": "error", "errorMessage": "boom" } }));
                        emit(&json!({ "type": "agent_end" }));
                    }
                    ("prompt", "lost-end") => {
                        emit(&json!({ "type": "agent_start" }));
                        emit(&json!({ "type": "tool_execution_start", "toolCallId": "t4", "toolName": "bash", "args": {} }));
                        emit(&json!({ "type": "agent_end" }));
                    }
                    ("prompt", "evt-usage") => {
                        emit(&json!({ "type": "agent_start" }));
                        emit(&json!({ "type": "message_start", "message": { "role": "assistant" } }));
                        emit(&json!({ "type": "message_update", "assistantMessageEvent": { "type": "text_delta", "delta": "hello" } }));
                        emit(&json!({
                            "type": "message_end",
                            "message": {
                                "role": "assistant",
                                "stopReason": "stop",
                                "usage": { "input": 100, "output": 20, "cacheRead": 5, "cacheWrite": 2, "reasoning": 7, "totalTokens": 500 }
                            }
                        }));
                        emit(&json!({ "type": "agent_end" }));
                        emit(&json!({ "type": "agent_settled" }));
                    }
                    ("prompt", "evt-compact") => {
                        emit(&json!({ "type": "compaction_start", "reason": "threshold" }));
                        emit(&json!({
                            "type": "compaction_end",
                            "reason": "threshold",
                            "result": { "tokensBefore": 900, "estimatedTokensAfter": 500 },
                            "aborted": false,
                            "willRetry": false
                        }));
                    }
                    ("prompt", "evt-retry") => {
                        emit(&json!({ "type": "auto_retry_start", "attempt": 1, "maxAttempts": 3, "delayMs": 1500, "errorMessage": "boom" }));
                        emit(&json!({ "type": "auto_retry_end", "success": true, "attempt": 2 }));
                    }
                    ("prompt", "hold-retry") => {
                        emit(&json!({ "type": "auto_retry_start", "attempt": 1, "maxAttempts": 3, "delayMs": 60000, "errorMessage": "boom" }));
                    }
                    ("prompt", "evt-speed") => {
                        emit(&json!({ "type": "agent_start" }));
                        emit(&json!({ "type": "message_start", "message": { "role": "assistant" } }));
                        emit(&json!({ "type": "message_update", "assistantMessageEvent": { "type": "thinking_delta", "delta": "a".repeat(600) } }));
                        std::thread::sleep(std::time::Duration::from_millis(450));
                        emit(&json!({ "type": "message_update", "assistantMessageEvent": { "type": "thinking_delta", "delta": "a".repeat(600) } }));
                        emit(&json!({ "type": "agent_end" }));
                    }
                    ("prompt", "evt-ext-err") => {
                        emit(&json!({ "type": "extension_error", "error": "bad ext" }));
                    }
                    ("prompt", "evt-turn-err") => {
                        emit(&json!({ "type": "agent_start" }));
                        emit(&json!({ "type": "message_start", "message": { "role": "assistant" } }));
                        emit(&json!({ "type": "message_update", "assistantMessageEvent": { "type": "text_delta", "delta": "x" } }));
                        emit(&json!({
                            "type": "message_end",
                            "message": { "role": "assistant", "stopReason": "error", "errorMessage": "kaboom" }
                        }));
                        emit(&json!({ "type": "agent_end" }));
                        emit(&json!({ "type": "agent_settled" }));
                    }
                    ("prompt", "emit-handoff") => {
                        emit(&json!({
                            "type": "entry_appended",
                            "entry": {
                                "type": "custom",
                                "customType": "piwright:handoff",
                                "data": { "prompt": "carry context", "model": "fake/fake", "thinkingLevel": "low", "project": null }
                            }
                        }));
                    }
                    ("prompt", "replay") => {
                        if let Ok(path) = std::env::var("PIWRIGHT_FAKE_REPLAY") {
                            if let Ok(text) = std::fs::read_to_string(path) {
                                for line in text.lines().filter(|line| !line.trim().is_empty()) {
                                    println!("{line}");
                                }
                            }
                        }
                    }
                    ("prompt", "rename-me") => emit(&json!({ "type": "session_info_changed", "name": "Agent Named" })),
                    ("prompt", text) if text.starts_with("Invent a short title") => {
                        emit(&json!({
                            "type": "message_update",
                            "assistantMessageEvent": { "type": "text_delta", "delta": "Auto Title" }
                        }));
                        emit(&json!({ "type": "agent_settled" }));
                    }
                    ("prompt", text) if text.starts_with("Write a git commit message") => {
                        let delta = std::env::var("PIWRIGHT_FAKE_COMMIT")
                            .unwrap_or_else(|_| "```\nfix: generated message\n```".to_string());
                        emit(&json!({
                            "type": "message_update",
                            "assistantMessageEvent": { "type": "text_delta", "delta": delta }
                        }));
                        emit(&json!({ "type": "agent_settled" }));
                    }
                    ("prompt", text) if text.starts_with("Проверь условие") => {
                        emit(&json!({ "type": "agent_start" }));
                        emit(&json!({ "type": "tool_execution_start", "toolCallId": "t2", "toolName": "loop_stop", "args": {} }));
                        emit(&json!({ "type": "agent_end" }));
                    }
                    ("prompt", text) if text == "dlg-confirm" => {
                        emit(&json!({ "type": "extension_ui_request", "id": "d1", "method": "confirm", "title": "Confirm?", "message": "sure?" }));
                    }
                    ("prompt", text) if text == "dlg-ask" || text == "dlg-hold" => {
                        if text == "dlg-hold" {
                            hold_dialog = true;
                            emit(&json!({ "type": "agent_start" }));
                        }
                        let payload = json!({
                            "questions": [{
                                "header": "H",
                                "question": "Q?",
                                "options": [
                                    { "label": "A", "description": "da", "preview": "p", "recommendedReason": "r" },
                                    { "label": "B", "description": "db", "preview": null, "recommendedReason": null }
                                ],
                                "multiSelect": false
                            }]
                        });
                        let title = format!("pi-wrapper:ask:{}", base64::engine::general_purpose::STANDARD.encode(payload.to_string()));
                        emit(&json!({ "type": "extension_ui_request", "id": "d2", "method": "input", "title": title }));
                    }
                    ("prompt", text) if text == "dlg-input" => {
                        emit(&json!({ "type": "extension_ui_request", "id": "d3", "method": "input", "title": "Type", "placeholder": "ph" }));
                    }
                    ("prompt", text) if text == "dlg-timeout" => {
                        emit(&json!({ "type": "extension_ui_request", "id": "d4", "method": "confirm", "title": "Quick", "timeout": 50 }));
                    }
                    ("prompt", text) if text == "dlg-status" => {
                        emit(&json!({ "type": "extension_ui_request", "id": "d5", "method": "setStatus", "statusKey": "k", "statusText": "\u{1b}[31mred\u{1b}[0m" }));
                    }
                    ("prompt", text) if text == "dlg-notify" => {
                        emit(&json!({ "type": "extension_ui_request", "id": "d8", "method": "notify", "message": "\u{1b}[31mline1\u{1b}[0m\nline2", "notifyType": "error" }));
                    }
                    ("prompt", text) if text == "dlg-notify-info" => {
                        emit(&json!({ "type": "extension_ui_request", "id": "d9", "method": "notify", "message": "info line" }));
                    }
                    ("prompt", "dlg-gitlab") => {
                        let payload = json!({ "action": "bogus" });
                        let title = format!("piwright:gitlab:{}", base64::engine::general_purpose::STANDARD.encode(payload.to_string()));
                        emit(&json!({ "type": "extension_ui_request", "id": "d6", "method": "input", "title": title }));
                    }
                    ("prompt", "dlg-gitlab-broken") => {
                        emit(&json!({ "type": "extension_ui_request", "id": "d7", "method": "input", "title": "piwright:gitlab:not-base64!!" }));
                    }
                    ("prompt", _) => {}
                    ("steer", _) => {
                        queue_steering.push(message.to_string());
                        emit(&json!({ "type": "queue_update", "steering": queue_steering, "followUp": queue_follow_up }));
                    }
                    ("follow_up", _) => {
                        queue_follow_up.push(message.to_string());
                        emit(&json!({ "type": "queue_update", "steering": queue_steering, "followUp": queue_follow_up }));
                    }
                    (_, _) => {}
                }
                respond(&id, command, json!({}));
            }
            "extension_ui_response" => {
                if hold_dialog {
                    hold_dialog = false;
                    std::thread::sleep(std::time::Duration::from_millis(2500));
                    emit(&json!({ "type": "agent_end" }));
                    emit(&json!({ "type": "agent_settled" }));
                }
            }
            "abort" => {
                if hang_abort {
                    continue;
                }
                emit(&json!({ "type": "agent_end" }));
                respond(&id, command, json!({}));
            }
            "abort_retry" => {
                emit(&json!({ "type": "auto_retry_end", "success": false, "attempt": 1, "finalError": "Retry cancelled" }));
                emit(&json!({ "type": "agent_end" }));
                respond(&id, command, json!({}));
            }
            _ => respond(&id, command, json!({})),
        }
    }
}

fn note(request: &Value) {
    let Ok(path) = std::env::var("PIWRIGHT_FAKE_LOG") else { return };
    let mut line = request.to_string();
    line.push('\n');
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        use std::io::Write;
        let _ = file.write_all(line.as_bytes());
    }
}

fn emit(event: &Value) {
    println!("{event}");
}

fn queue_strings(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default()
}

fn respond(id: &Value, command: &str, data: Value) {
    println!(
        "{}",
        json!({ "type": "response", "command": command, "success": true, "id": id, "data": data })
    );
}

fn respond_err(id: &Value, command: &str, error: &str) {
    println!(
        "{}",
        json!({ "type": "response", "command": command, "success": false, "id": id, "error": error })
    );
}