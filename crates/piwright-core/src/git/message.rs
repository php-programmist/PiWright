use std::collections::VecDeque;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};

use super::exec::{error_of, run_git, Project, GIT_TIMEOUT};
use crate::pi::ssh::{session_command, ssh_exec_stdio, ssh_stdio_override, ProbeStdio};
use crate::sessions::{native_command, wsl_command};

const MAX_DIFF_CHARS: usize = 80_000;
const GEN_TIMEOUT: Duration = Duration::from_secs(240);
const GEN_ARGS: [&str; 6] = ["--mode", "rpc", "--no-session", "--no-extensions", "--no-tools", "--no-mcp"];
const STDERR_TAIL_LINES: usize = 20;
const STDERR_LINE_LIMIT: usize = 500;
const STDERR_TAIL_TEXT_LIMIT: usize = 800;

pub async fn generate(project: &Project, cwd: &Path) -> Value {
    let diff = run_git(project, &["diff", "--staged"], GIT_TIMEOUT, Some(cwd), &[]).await;
    if diff.code != 0 {
        return failed(&error_of(&diff, "diff"));
    }
    if diff.stdout.trim().is_empty() {
        return failed("No staged changes");
    }
    let args: Vec<String> = GEN_ARGS.iter().map(|arg| (*arg).to_string()).collect();
    if project.kind == "ssh" {
        return generate_ssh(project, &diff.stdout, &args).await;
    }
    let mut command = match project.kind.as_str() {
        "native" => match native_command(&project.dir, &args, &[]) {
            Ok(command) => command,
            Err(error) => return failed(&error),
        },
        "wsl" => match wsl_command(&project.dir, &args, &[]) {
            Ok(command) => command,
            Err(error) => return failed(&error),
        },
        _ => return failed("invalid project"),
    };
    command.stderr(std::process::Stdio::piped());
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return failed(&error.to_string()),
    };
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    if let Some(stderr) = stderr {
        let tail = Arc::clone(&tail);
        tokio::spawn(async move { drain_stderr(stderr, tail).await });
    }
    let (Some(stdin), Some(stdout)) = (stdin, stdout) else {
        let _ = child.start_kill();
        return failed("pi stdin/stdout unavailable");
    };
    let outcome = tokio::time::timeout(GEN_TIMEOUT, collect(stdin, stdout, &diff.stdout, &tail, &mut child)).await;
    let _ = child.start_kill();
    match outcome {
        Err(_) => failed("Commit message generation timed out"),
        Ok(Err(error)) => failed(&error),
        Ok(Ok(text)) => finish(&text),
    }
}

async fn generate_ssh(project: &Project, diff: &str, args: &[String]) -> Value {
    let value = json!({ "kind": project.kind, "dir": project.dir, "serverId": project.server_id });
    let pi_path = match crate::sessions::resolve_ssh_pi(&value, &crate::settings::get()).await {
        Ok(path) => path,
        Err(error) => return failed(&error),
    };
    let command = session_command(&pi_path, args, Some(&project.dir.replace('\\', "/")));
    let opened = match ssh_stdio_override() {
        Some(hook) => hook(command).await,
        None => match crate::git::exec::ssh_parts(project.server_id.as_deref()) {
            Ok((server, auth, known_hosts)) => ssh_exec_stdio(&server, auth, &known_hosts, &command)
                .await
                .map(|io| Box::new(io) as Box<dyn ProbeStdio>),
            Err(error) => Err(error),
        },
    };
    let io = match opened {
        Ok(io) => io,
        Err(error) => return failed(&error),
    };
    match tokio::time::timeout(GEN_TIMEOUT, collect_ssh(io, diff)).await {
        Err(_) => failed("Commit message generation timed out"),
        Ok(Err(error)) => failed(&error),
        Ok(Ok(text)) => finish(&text),
    }
}

fn finish(text: &str) -> Value {
    let message = clean_commit_message(text);
    if message.is_empty() {
        failed("Model returned an empty message")
    } else {
        json!({"ok": true, "error": null, "message": message})
    }
}

async fn collect(
    mut stdin: ChildStdin,
    stdout: ChildStdout,
    diff: &str,
    tail: &Arc<Mutex<VecDeque<String>>>,
    child: &mut Child,
) -> Result<String, String> {
    if !write_frame(&mut stdin, 0, "get_state", None).await {
        return Err(pi_died(child, tail).await);
    }
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    let mut text = String::new();
    let mut prompted = false;
    loop {
        line.clear();
        match reader.read_line(&mut line).await {
            Ok(0) | Err(_) => return Err(pi_died(child, tail).await),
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
                let id = frame.get("id").and_then(Value::as_u64).unwrap_or(u64::MAX);
                if id == 0 && !prompted {
                    prompted = true;
                    if !write_frame(&mut stdin, 1, "prompt", Some(build_commit_prompt(diff))).await {
                        return Err("failed to write prompt".to_string());
                    }
                } else if id == 1 && prompted {
                    if !frame.get("success").and_then(Value::as_bool).unwrap_or(false) {
                        let detail = frame.get("error").and_then(Value::as_str).unwrap_or("no details");
                        return Err(format!("prompt failed: {detail}"));
                    }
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
            Some("agent_settled") => return Ok(text),
            _ => {}
        }
    }
}

async fn collect_ssh(mut io: Box<dyn ProbeStdio>, diff: &str) -> Result<String, String> {
    let Some(line) = frame_line(0, "get_state", None) else {
        return Err("failed to write get_state".to_string());
    };
    if io.send_line(&line).await.is_err() {
        return Err("failed to write get_state".to_string());
    }
    let mut text = String::new();
    let mut prompted = false;
    loop {
        let line = match io.next_line().await {
            Ok(Some(line)) => line,
            Ok(None) | Err(_) => {
                let code = io
                    .exit_code()
                    .map(|code| code.to_string())
                    .unwrap_or_else(|| "?".to_string());
                let tail = clip_tail(io.stderr_tail().trim());
                return Err(format!("pi exited (code {code}). stderr: {tail}"));
            }
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(frame) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        match frame.get("type").and_then(Value::as_str) {
            Some("response") => {
                let id = frame.get("id").and_then(Value::as_u64).unwrap_or(u64::MAX);
                if id == 0 && !prompted {
                    prompted = true;
                    let Some(line) = frame_line(1, "prompt", Some(build_commit_prompt(diff))) else {
                        return Err("failed to write prompt".to_string());
                    };
                    if io.send_line(&line).await.is_err() {
                        return Err("failed to write prompt".to_string());
                    }
                } else if id == 1 && prompted {
                    if !frame.get("success").and_then(Value::as_bool).unwrap_or(false) {
                        let detail = frame.get("error").and_then(Value::as_str).unwrap_or("no details");
                        return Err(format!("prompt failed: {detail}"));
                    }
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
            Some("agent_settled") => return Ok(text),
            _ => {}
        }
    }
}

fn clip_tail(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let clipped: String = if chars.len() <= STDERR_TAIL_TEXT_LIMIT {
        text.to_string()
    } else {
        chars[chars.len() - STDERR_TAIL_TEXT_LIMIT..].iter().collect()
    };
    if clipped.is_empty() { "—".to_string() } else { clipped }
}

async fn drain_stderr(mut stderr: tokio::process::ChildStderr, tail: Arc<Mutex<VecDeque<String>>>) {
    let mut reader = BufReader::new(&mut stderr);
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let cut: String = trimmed.chars().take(STDERR_LINE_LIMIT).collect();
        let mut queue = tail.lock().expect("stderr tail lock");
        if queue.len() == STDERR_TAIL_LINES {
            queue.pop_front();
        }
        queue.push_back(cut);
    }
}

async fn pi_died(child: &mut Child, tail: &Arc<Mutex<VecDeque<String>>>) -> String {
    let code = child
        .wait()
        .await
        .ok()
        .and_then(|status| status.code())
        .map(|code| code.to_string())
        .unwrap_or_else(|| "?".to_string());
    for _ in 0..20 {
        if !tail_text(tail).is_empty() {
            break;
        }
        tokio::task::yield_now().await;
    }
    let tail_text = tail_text(tail);
    let tail_text = if tail_text.is_empty() { "—".to_string() } else { tail_text };
    format!("pi exited (code {code}). stderr: {tail_text}")
}

fn tail_text(tail: &Arc<Mutex<VecDeque<String>>>) -> String {
    let joined = tail
        .lock()
        .expect("stderr tail lock")
        .iter()
        .cloned()
        .collect::<Vec<_>>()
        .join(" | ");
    let chars: Vec<char> = joined.chars().collect();
    if chars.len() <= STDERR_TAIL_TEXT_LIMIT {
        return joined;
    }
    chars[chars.len() - STDERR_TAIL_TEXT_LIMIT..].iter().collect()
}

fn frame_line(id: u64, command: &str, message: Option<String>) -> Option<String> {
    let mut frame = json!({ "id": id, "type": command });
    if let Some(message) = message {
        frame["message"] = json!(message);
    }
    serde_json::to_string(&frame).ok()
}

async fn write_frame(stdin: &mut ChildStdin, id: u64, command: &str, message: Option<String>) -> bool {
    let Some(text) = frame_line(id, command, message) else {
        return false;
    };
    stdin.write_all(text.as_bytes()).await.is_ok()
        && stdin.write_all(b"\n").await.is_ok()
        && stdin.flush().await.is_ok()
}

fn failed(error: &str) -> Value {
    json!({"ok": false, "error": error, "message": ""})
}

pub fn truncate_diff(diff: &str) -> String {
    if diff.chars().count() <= MAX_DIFF_CHARS {
        return diff.to_string();
    }
    let head: String = diff.chars().take(MAX_DIFF_CHARS).collect();
    format!("{head}\n… [diff truncated]")
}

pub fn build_commit_prompt(diff: &str) -> String {
    [
        "Write a git commit message for the staged changes below.",
        "",
        "Rules:",
        "- Reply with the commit message text only: no explanations, no markdown fences, no quotes around the whole message.",
        "- First line: imperative summary, max 72 characters, no trailing period.",
        "- After a blank line add a short body only if the change is non-trivial.",
        "",
        "Staged diff:",
        "",
        truncate_diff(diff).as_str(),
    ]
    .join("\n")
}

pub fn clean_commit_message(raw: &str) -> String {
    let trimmed = raw.trim();
    let text = fenced_inner(trimmed).unwrap_or(trimmed);
    text.trim().to_string()
}

fn fenced_inner(text: &str) -> Option<&str> {
    let rest = text.strip_prefix("```")?;
    let newline = rest.find('\n')?;
    let body = &rest[newline + 1..];
    let inner = body.strip_suffix("```")?;
    Some(inner.strip_suffix('\n').unwrap_or(inner))
}

#[cfg(test)]
mod tests {
    use super::{build_commit_prompt, clean_commit_message, truncate_diff};

    #[test]
    fn clean_keeps_plain_message() {
        assert_eq!(clean_commit_message("  fix: something broken  "), "fix: something broken");
    }

    #[test]
    fn clean_strips_markdown_fences() {
        assert_eq!(clean_commit_message("```\nfix: fenced\n```"), "fix: fenced");
        assert_eq!(
            clean_commit_message("```text\nfix: fenced with lang\n\nbody\n```"),
            "fix: fenced with lang\n\nbody"
        );
    }

    #[test]
    fn truncate_keeps_short_diffs() {
        assert_eq!(truncate_diff("short"), "short");
    }

    #[test]
    fn truncate_long_diffs_with_note() {
        let truncated = truncate_diff(&"x".repeat(80_001));
        assert!(truncated.chars().count() < 80_100);
        assert!(truncated.ends_with("[diff truncated]"));
    }

    #[test]
    fn prompt_embeds_diff_and_rules() {
        let prompt = build_commit_prompt("diff --git a/x b/x");
        assert!(prompt.contains("diff --git a/x b/x"));
        assert!(prompt.contains("commit message"));
    }
}
