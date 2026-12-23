use std::future::Future;

use serde_json::{json, Map, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, ChildStdout};

pub trait PiIo: Send {
    fn send_line(&mut self, line: &str) -> impl Future<Output = Result<(), String>> + Send;
    fn next_line(&mut self) -> impl Future<Output = Result<Option<String>, String>> + Send;
}

pub fn take_line(buffer: &mut Vec<u8>) -> Option<String> {
    let end = buffer.iter().position(|byte| *byte == b'\n')?;
    let mut line = buffer.drain(..=end).collect::<Vec<u8>>();
    line.pop();
    if line.last() == Some(&b'\r') {
        line.pop();
    }
    Some(String::from_utf8_lossy(&line).into_owned())
}

pub struct ChildIo {
    stdin: ChildStdin,
    stdout: ChildStdout,
    buffer: Vec<u8>,
}

impl ChildIo {
    pub fn new(child: &mut Child) -> Result<Self, String> {
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "pi stdin is not a pipe".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "pi stdout is not a pipe".to_string())?;
        Ok(Self {
            stdin,
            stdout,
            buffer: Vec::new(),
        })
    }
}

impl PiIo for ChildIo {
    async fn send_line(&mut self, line: &str) -> Result<(), String> {
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|error| error.to_string())?;
        self.stdin
            .write_all(b"\n")
            .await
            .map_err(|error| error.to_string())?;
        self.stdin.flush().await.map_err(|error| error.to_string())
    }

    async fn next_line(&mut self) -> Result<Option<String>, String> {
        loop {
            if let Some(line) = take_line(&mut self.buffer) {
                return Ok(Some(line));
            }
            let start = self.buffer.len();
            self.buffer.resize(start + 4096, 0);
            let read = self
                .stdout
                .read(&mut self.buffer[start..])
                .await
                .map_err(|error| error.to_string())?;
            self.buffer.truncate(start + read);
            if read == 0 {
                return Ok(None);
            }
        }
    }
}

pub enum Inbound {
    Response(Value),
    ExtensionUiRequest { id: String, method: String, payload: Value },
    Event { kind: String, payload: Value },
}

pub fn parse_inbound(line: &str) -> Option<Inbound> {
    let Ok(value) = serde_json::from_str::<Value>(line) else {
        return None;
    };
    let Value::Object(object) = &value else {
        return None;
    };
    let kind = object.get("type").and_then(Value::as_str)?;
    if kind == "response" {
        return Some(Inbound::Response(value));
    }
    if kind == "extension_ui_request" {
        let id = object.get("id").and_then(Value::as_str)?;
        let method = object.get("method").and_then(Value::as_str)?;
        return Some(Inbound::ExtensionUiRequest {
            id: id.to_string(),
            method: method.to_string(),
            payload: value,
        });
    }
    Some(Inbound::Event {
        kind: kind.to_string(),
        payload: value,
    })
}

pub struct NdjsonClient<T: PiIo> {
    io: T,
}

impl<T: PiIo> NdjsonClient<T> {
    pub fn new(io: T) -> Self {
        Self { io }
    }

    pub async fn request(
        &mut self,
        id: u64,
        kind: &str,
        args: Option<&Value>,
    ) -> Result<Value, String> {
        let mut frame = Map::new();
        frame.insert("id".to_string(), json!(id));
        frame.insert("type".to_string(), json!(kind));
        if let Some(Value::Object(extra)) = args {
            for (key, value) in extra {
                frame.insert(key.clone(), value.clone());
            }
        }
        let line = Value::Object(frame).to_string();
        self.io.send_line(&line).await?;
        loop {
            let next = self.io.next_line().await?;
            let Some(next) = next else {
                return Err("pi stream closed before response".to_string());
            };
            let Some(Inbound::Response(response)) = parse_inbound(&next) else {
                continue;
            };
            if response.get("id").and_then(Value::as_u64) != Some(id) {
                continue;
            }
            if !response
                .get("success")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                return Err(response
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("request failed")
                    .to_string());
            }
            return Ok(response);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{parse_inbound, take_line, Inbound};
    use serde_json::Value;

    const EDIT_TURN_FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/pi/edit-turn.jsonl");

    fn fixture_lines() -> Vec<String> {
        let text = std::fs::read_to_string(EDIT_TURN_FIXTURE).expect("fixture");
        text.lines().filter(|line| !line.trim().is_empty()).map(str::to_string).collect()
    }

    #[test]
    fn every_fixture_line_parses_to_an_inbound_message() {
        let lines = fixture_lines();
        assert!(lines.len() > 100, "fixture must be a real transcript, got {} lines", lines.len());
        for line in &lines {
            assert!(parse_inbound(line).is_some(), "line must parse: {line}");
        }
    }

    #[test]
    fn fixture_contains_the_documented_event_kinds() {
        let kinds: Vec<String> = fixture_lines()
            .iter()
            .filter_map(|line| match parse_inbound(line) {
                Some(Inbound::Event { kind, .. }) => Some(kind),
                _ => None,
            })
            .collect();
        for wanted in ["agent_start", "message_update", "agent_settled"] {
            assert!(kinds.iter().any(|kind| kind == wanted), "missing event kind {wanted}");
        }
    }

    #[test]
    fn fixture_message_update_carries_text_deltas_for_the_assistant_reply() {
        let mut reply = String::new();
        for line in fixture_lines() {
            let Some(Inbound::Event { kind, payload }) = parse_inbound(&line) else {
                continue;
            };
            if kind != "message_update" {
                continue;
            }
            let event = payload.get("assistantMessageEvent");
            if event.and_then(|event| event.get("type")).and_then(Value::as_str) == Some("text_delta") {
                if let Some(delta) = event.and_then(|event| event.get("delta")).and_then(Value::as_str) {
                    reply.push_str(delta);
                }
            }
        }
        assert_eq!(reply, "done");
    }

    #[test]
    fn lines_split_on_lf_only_with_cr_stripped() {
        let mut buffer = b"{\"a\":1}\r\nsecond\n".to_vec();
        assert_eq!(take_line(&mut buffer).as_deref(), Some("{\"a\":1}"));
        assert_eq!(take_line(&mut buffer).as_deref(), Some("second"));
        assert_eq!(take_line(&mut buffer), None);
    }
}
