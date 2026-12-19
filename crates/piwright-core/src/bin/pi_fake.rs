use serde_json::{json, Value};

fn main() {
    if std::env::args().any(|arg| arg == "--rpc") {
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
    let session_file =
        std::env::var("PIWRIGHT_FAKE_SESSION").unwrap_or_else(|_| "fake-session.jsonl".to_string());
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
        match command {
            "get_state" => respond(&id, command, json!({
                "sessionId": "fake",
                "sessionFile": session_file,
                "sessionName": "Fake",
                "model": { "provider": "fake", "id": "fake", "name": "fake", "contextWindow": 1000 },
                "thinkingLevel": "off"
            })),
            "get_available_models" => respond(&id, command, json!({ "models": [] })),
            "get_commands" => respond(&id, command, json!({ "commands": [] })),
            "get_session_stats" => respond(
                &id,
                command,
                json!({ "tokens": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 } }),
            ),
            "get_available_thinking_levels" => respond(&id, command, json!({ "levels": ["off"] })),
            "clear_queue" => respond(&id, command, json!({ "steering": [], "followUp": [] })),
            "get_messages" => respond(&id, command, json!({ "messages": [
                { "role": "user", "content": [{ "type": "text", "text": "one" }] },
                { "role": "user", "content": "two" },
                { "role": "assistant", "content": [{ "type": "text", "text": "pong" }] }
            ] })),
            "prompt" | "steer" | "follow_up" => {
                match (command, message) {
                    ("prompt", "hold") => emit(&json!({ "type": "agent_start" })),
                    ("prompt", "go") => {
                        emit(&json!({ "type": "agent_start" }));
                        emit(&json!({
                            "type": "message_update",
                            "assistantMessageEvent": { "type": "text_delta", "delta": "pong" }
                        }));
                        emit(&json!({ "type": "agent_end" }));
                    }
                    ("prompt", _) => {}
                    (_, _) => emit(&json!({ "type": "queue_update", "steering": [message], "followUp": [] })),
                }
                respond(&id, command, json!({}));
            }
            "abort" => {
                emit(&json!({ "type": "agent_end" }));
                respond(&id, command, json!({}));
            }
            _ => respond(&id, command, json!({})),
        }
    }
}

fn emit(event: &Value) {
    println!("{event}");
}

fn respond(id: &Value, command: &str, data: Value) {
    println!(
        "{}",
        json!({ "type": "response", "command": command, "success": true, "id": id, "data": data })
    );
}