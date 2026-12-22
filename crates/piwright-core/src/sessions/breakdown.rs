use serde_json::{json, Value};

// chars().count() matches JS string length for ASCII; non-ASCII code units differ.
fn char_len(text: &str) -> u64 {
    text.chars().count() as u64
}

fn bucket_num(breakdown: &Value, key: &str) -> u64 {
    breakdown.get(key).and_then(Value::as_u64).unwrap_or(0)
}

fn text_and_image_chars(content: Option<&Value>) -> u64 {
    if let Some(Value::String(text)) = content {
        return char_len(text);
    }
    let Some(blocks) = content.and_then(Value::as_array) else {
        return 0;
    };
    let mut chars = 0u64;
    for block in blocks {
        if !block.is_object() {
            continue;
        }
        if let Some(text) = block.get("text").and_then(Value::as_str) {
            chars += char_len(text);
        }
        if block.get("type").and_then(Value::as_str) == Some("image") {
            chars += 1600;
        }
    }
    chars
}

// Parity: D:\Projects\piwright\src\main\pi\context-breakdown.ts estimateMessageTokens.
fn estimate_message_tokens(message: &Value) -> (u64, u64) {
    let role = message.get("role").and_then(Value::as_str).unwrap_or("");
    let mut chars = 0u64;
    let mut tool_call_chars = 0u64;
    match role {
        "assistant" => {
            if let Some(blocks) = message.get("content").and_then(Value::as_array) {
                for block in blocks {
                    if !block.is_object() {
                        continue;
                    }
                    match block.get("type").and_then(Value::as_str).unwrap_or("") {
                        "text" => {
                            if let Some(text) = block.get("text").and_then(Value::as_str) {
                                chars += char_len(text);
                            }
                        }
                        "thinking" => {
                            if let Some(thinking) = block.get("thinking").and_then(Value::as_str) {
                                chars += char_len(thinking);
                            }
                        }
                        "toolCall" => {
                            tool_call_chars += block
                                .get("name")
                                .and_then(Value::as_str)
                                .map(char_len)
                                .unwrap_or(0);
                            let args = block.get("arguments").filter(|arg| !arg.is_null()).cloned().unwrap_or(json!({}));
                            tool_call_chars += serde_json::to_string(&args).map(|text| char_len(&text)).unwrap_or(0);
                        }
                        _ => {}
                    }
                }
            }
        }
        "bashExecution" => {
            if let Some(command) = message.get("command").and_then(Value::as_str) {
                chars += char_len(command);
            }
            if let Some(output) = message.get("output").and_then(Value::as_str) {
                chars += char_len(output);
            }
        }
        "branchSummary" | "compactionSummary" => {
            if let Some(summary) = message.get("summary").and_then(Value::as_str) {
                chars += char_len(summary);
            }
        }
        _ => {
            chars = text_and_image_chars(message.get("content"));
        }
    }
    let divisor = if role == "toolResult" { 3 } else { 4 };
    let tool_call_tokens = tool_call_chars.div_ceil(4);
    let tokens = (chars + tool_call_chars).div_ceil(divisor);
    (tokens, tool_call_tokens)
}

// Parity: estimateSystemAndTools — one leading prompt, not the sum of patches.
fn estimate_system_and_tools(messages: &[Value]) -> u64 {
    let mut sections: Vec<(String, String)> = Vec::new();
    let mut tools: Vec<(String, Value)> = Vec::new();
    let mut content_parts: Vec<String> = Vec::new();
    let mut image_chars = 0u64;
    for message in messages {
        if !message.is_object() {
            continue;
        }
        if message.get("role").and_then(Value::as_str) != Some("system") {
            continue;
        }
        let content = message.get("content");
        if let Some(Value::String(text)) = content {
            if !text.is_empty() {
                content_parts.push(text.to_string());
            }
        } else if let Some(blocks) = content.and_then(Value::as_array) {
            let mut texts: Vec<String> = Vec::new();
            for block in blocks {
                if !block.is_object() {
                    continue;
                }
                if block.get("type").and_then(Value::as_str) == Some("image") {
                    image_chars += 1600;
                } else if block.get("type").and_then(Value::as_str) == Some("text") {
                    if let Some(text) = block.get("text").and_then(Value::as_str).filter(|text| !text.is_empty()) {
                        texts.push(text.to_string());
                    }
                }
            }
            if !texts.is_empty() {
                content_parts.push(texts.join("\n"));
            }
        }
        if let Some(patch) = message.get("sections").and_then(Value::as_object) {
            for (name, value) in patch {
                if value.is_null() {
                    sections.retain(|(existing, _)| existing != name);
                } else if let Some(text) = value.as_str() {
                    match sections.iter_mut().find(|(existing, _)| existing == name) {
                        Some(slot) => slot.1 = text.to_string(),
                        None => sections.push((name.clone(), text.to_string())),
                    }
                }
            }
        }
        if let Some(removed) = message.get("toolsRemoved").and_then(Value::as_array) {
            for tool in removed {
                if let Some(name) = tool.get("name").and_then(Value::as_str) {
                    tools.retain(|(existing, _)| existing != name);
                }
            }
        }
        if let Some(added) = message.get("toolsAdded").and_then(Value::as_array) {
            for tool in added {
                if !tool.is_object() {
                    continue;
                }
                let name = tool
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| serde_json::to_string(tool).unwrap_or_default());
                match tools.iter_mut().find(|(existing, _)| *existing == name) {
                    Some(slot) => slot.1 = tool.clone(),
                    None => tools.push((name, tool.clone())),
                }
            }
        }
    }
    let mut chars = image_chars;
    if !content_parts.is_empty() {
        chars += char_len(&content_parts.join("\n\n"));
    }
    for (_, text) in &sections {
        chars += char_len(text);
    }
    if !tools.is_empty() {
        let tool_list: Vec<&Value> = tools.iter().map(|(_, tool)| tool).collect();
        chars += serde_json::to_string(&tool_list).map(|text| char_len(&text)).unwrap_or(0);
    }
    if chars == 0 {
        0
    } else {
        chars.div_ceil(4)
    }
}

const MESSAGE_BUCKETS: [&str; 5] = ["userMessages", "assistantText", "assistantToolCalls", "toolResults", "other"];

fn message_bucket_sum(breakdown: &Value) -> u64 {
    MESSAGE_BUCKETS.iter().map(|key| bucket_num(breakdown, key)).sum()
}

// Parity: fitMessageBuckets — slack to `other`, overshoot scaled down by largest remainder.
fn fit_message_buckets(breakdown: &mut Value, budget: u64) {
    let sum = message_bucket_sum(breakdown);
    if sum == budget {
        return;
    }
    if sum < budget {
        breakdown["other"] = json!(bucket_num(breakdown, "other") + (budget - sum));
        return;
    }
    if sum == 0 || budget == 0 {
        for key in MESSAGE_BUCKETS {
            breakdown[key] = json!(0);
        }
        return;
    }
    let sum_f = sum as f64;
    let budget_f = budget as f64;
    let mut parts: Vec<(&str, u64, f64)> = MESSAGE_BUCKETS
        .into_iter()
        .map(|key| {
            let exact = bucket_num(breakdown, key) as f64 * budget_f / sum_f;
            let floor = exact.floor() as u64;
            (key, floor, exact - floor as f64)
        })
        .collect();
    let used: u64 = parts.iter().map(|(_, floor, _)| *floor).sum();
    parts.sort_by(|left, right| {
        right
            .2
            .partial_cmp(&left.2)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(right.1.cmp(&left.1))
    });
    for part in parts.iter_mut().take((budget - used) as usize) {
        part.1 += 1;
    }
    for (key, floor, _) in &parts {
        breakdown[*key] = json!(floor);
    }
}

// Parity: estimateContextBreakdown.
pub fn estimate_context_breakdown(messages: &[Value]) -> Value {
    let mut breakdown = json!({
        "contextTokens": null,
        "userMessages": 0,
        "assistantText": 0,
        "assistantToolCalls": 0,
        "toolResults": 0,
        "other": 0,
        "systemAndTools": 0
    });
    for message in messages {
        if !message.is_object() {
            continue;
        }
        let role = message.get("role").and_then(Value::as_str).unwrap_or("");
        if role == "system" {
            continue;
        }
        let (tokens, tool_call_tokens) = estimate_message_tokens(message);
        match role {
            "user" => breakdown["userMessages"] = json!(bucket_num(&breakdown, "userMessages") + tokens),
            "assistant" => {
                breakdown["assistantToolCalls"] = json!(bucket_num(&breakdown, "assistantToolCalls") + tool_call_tokens);
                breakdown["assistantText"] = json!(bucket_num(&breakdown, "assistantText") + tokens - tool_call_tokens);
            }
            "toolResult" => breakdown["toolResults"] = json!(bucket_num(&breakdown, "toolResults") + tokens),
            "bashExecution" | "custom" | "branchSummary" | "compactionSummary" => {
                breakdown["other"] = json!(bucket_num(&breakdown, "other") + tokens)
            }
            _ => {}
        }
        if role == "assistant" {
            let total = message
                .get("usage")
                .and_then(|usage| usage.get("totalTokens"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            if total > 0 {
                breakdown["contextTokens"] = json!(total);
            }
        }
    }
    let context_tokens = match breakdown.get("contextTokens").and_then(Value::as_u64) {
        Some(total) => total,
        None => return breakdown,
    };
    let measured_system = estimate_system_and_tools(messages);
    if measured_system > 0 {
        breakdown["systemAndTools"] = json!(measured_system.min(context_tokens));
    } else {
        breakdown["systemAndTools"] = json!(context_tokens.saturating_sub(message_bucket_sum(&breakdown)));
    }
    let budget = context_tokens.saturating_sub(bucket_num(&breakdown, "systemAndTools"));
    fit_message_buckets(&mut breakdown, budget);
    breakdown
}

#[cfg(test)]
mod tests {
    use super::estimate_context_breakdown;
    use serde_json::json;

    fn breakdown(messages: serde_json::Value) -> serde_json::Value {
        let messages = messages.as_array().expect("array").clone();
        estimate_context_breakdown(&messages)
    }

    #[test]
    fn estimates_buckets_context_tokens_and_system() {
        let value = breakdown(json!([
            { "role": "user", "content": "hello" },
            { "role": "assistant", "content": [{ "type": "text", "text": "reply" }], "usage": { "totalTokens": 100 } },
            { "role": "toolResult", "content": [{ "type": "text", "text": "listed" }] },
            { "role": "system", "content": "sys" }
        ]));
        assert_eq!(value["contextTokens"], json!(100));
        assert_eq!(value["userMessages"], json!(2));
        assert_eq!(value["assistantText"], json!(2));
        assert_eq!(value["assistantToolCalls"], json!(0));
        assert_eq!(value["toolResults"], json!(2));
        assert_eq!(value["other"], json!(93));
        assert_eq!(value["systemAndTools"], json!(1));
    }

    #[test]
    fn system_and_tools_residual_when_no_system_payload() {
        let value = breakdown(json!([
            { "role": "user", "content": "hello" },
            { "role": "assistant", "content": [{ "type": "text", "text": "reply" }], "usage": { "totalTokens": 100 } }
        ]));
        assert_eq!(value["contextTokens"], json!(100));
        assert_eq!(value["userMessages"], json!(2));
        assert_eq!(value["assistantText"], json!(2));
        assert_eq!(value["systemAndTools"], json!(96));
        assert_eq!(value["other"], json!(0));
    }

    #[test]
    fn overshoot_scales_buckets_by_largest_remainder() {
        let value = breakdown(json!([
            { "role": "user", "content": "aaaaaaaa" },
            { "role": "assistant", "content": [{ "type": "text", "text": "bbbbbbbbbbbbbbbb" }], "usage": { "totalTokens": 10 } },
            { "role": "toolResult", "content": "cccccccccccccccc" },
            { "role": "system", "content": "sys" }
        ]));
        assert_eq!(value["contextTokens"], json!(10));
        assert_eq!(value["userMessages"], json!(1));
        assert_eq!(value["assistantText"], json!(3));
        assert_eq!(value["assistantToolCalls"], json!(0));
        assert_eq!(value["toolResults"], json!(5));
        assert_eq!(value["other"], json!(0));
        assert_eq!(value["systemAndTools"], json!(1));
    }

    #[test]
    fn zero_budget_clears_buckets() {
        let value = breakdown(json!([
            { "role": "user", "content": "aaaaaaaa" },
            { "role": "assistant", "usage": { "totalTokens": 5 } },
            { "role": "system", "content": "aaaaaaaaaaaaaaaaaaaa" }
        ]));
        assert_eq!(value["contextTokens"], json!(5));
        assert_eq!(value["userMessages"], json!(0));
        assert_eq!(value["assistantText"], json!(0));
        assert_eq!(value["assistantToolCalls"], json!(0));
        assert_eq!(value["toolResults"], json!(0));
        assert_eq!(value["other"], json!(0));
        assert_eq!(value["systemAndTools"], json!(5));
    }

    #[test]
    fn no_assistant_usage_returns_null_context() {
        let value = breakdown(json!([
            { "role": "user", "content": "hello" }
        ]));
        assert_eq!(value["contextTokens"], json!(null));
        assert_eq!(value["userMessages"], json!(2));
        assert_eq!(value["assistantText"], json!(0));
        assert_eq!(value["assistantToolCalls"], json!(0));
        assert_eq!(value["toolResults"], json!(0));
        assert_eq!(value["other"], json!(0));
        assert_eq!(value["systemAndTools"], json!(0));
    }
}