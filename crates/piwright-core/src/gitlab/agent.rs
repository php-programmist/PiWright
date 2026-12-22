use base64::Engine;
use serde_json::{json, Map, Value};

use crate::git::exec::{ExecResult, Project};

use super::ci;
use super::lists;
use super::mr;
use super::parse::{self, JOB_LOG_TAIL_BYTES};
use super::service::{run, run_to_file, ARTIFACT_TIMEOUT, GLAB_TIMEOUT};
use super::{CHECKOUT_DISABLED, INVALID_REQUEST};

pub const GITLAB_AGENT_PREFIX: &str = "piwright:gitlab:";

const CLIP_DESCRIPTION: usize = 2000;
const CLIP_NOTE: usize = 500;
const NOTE_LIMIT: usize = 20;
const MESSAGE_LIMIT: usize = 500;
const COMMENT_MESSAGE_MAX: usize = 20_000;
const PATH_OUTSIDE: &str = "Path is outside the project.";

pub fn decode_title(title: &str) -> Option<Option<Value>> {
    let rest = title.strip_prefix(GITLAB_AGENT_PREFIX)?;
    match base64::engine::general_purpose::STANDARD.decode(rest) {
        Ok(bytes) => Some(serde_json::from_slice::<Value>(&bytes).ok()),
        Err(_) => Some(None),
    }
}

pub async fn call(project: &Project, body: &Value) -> Value {
    let row = match body.as_object() {
        Some(row) => row,
        None => return failed(INVALID_REQUEST),
    };
    let repo = repo_of(row);
    let repo_ref = repo.as_deref();
    match row.get("action").and_then(Value::as_str) {
        Some("mr_list") => match lists::list_mrs(project, repo_ref).await {
            Ok(items) => json!({ "ok": true, "items": items }),
            Err(error) => failed(&error),
        },
        Some("ci_list") => match lists::list_pipelines(project, repo_ref).await {
            Ok(items) => json!({ "ok": true, "items": items }),
            Err(error) => failed(&error),
        },
        Some("mr_view") => match positive_int(row.get("iid")) {
            Some(iid) => view_reply(&mr::view_payload(project, repo_ref, iid).await),
            None => failed(INVALID_REQUEST),
        },
        Some("mr_diff") => match positive_int(row.get("iid")) {
            Some(iid) => {
                if !super::gitlab_checkout_on(project) {
                    return failed(CHECKOUT_DISABLED);
                }
                let result = run(project, repo_ref, &parse::diff_mr_args(iid), GLAB_TIMEOUT).await;
                if result.code != 0 {
                    return failed(&failed_run(&result));
                }
                let (patch, truncated) = head_utf8(&result.stdout, JOB_LOG_TAIL_BYTES);
                json!({ "ok": true, "patch": patch, "truncated": truncated })
            }
            None => failed(INVALID_REQUEST),
        },
        Some("mr_checkout") => match positive_int(row.get("iid")) {
            Some(iid) => {
                if !super::gitlab_checkout_on(project) {
                    return failed(CHECKOUT_DISABLED);
                }
                action(&run(project, repo_ref, &parse::checkout_mr_args(iid), GLAB_TIMEOUT).await)
            }
            None => failed(INVALID_REQUEST),
        },
        Some("mr_approve") => match positive_int(row.get("iid")) {
            Some(iid) => action(&run(project, repo_ref, &parse::approve_mr_args(iid), GLAB_TIMEOUT).await),
            None => failed(INVALID_REQUEST),
        },
        Some("mr_comment") => {
            let iid = positive_int(row.get("iid"));
            let message = row.get("message").and_then(Value::as_str).unwrap_or_default();
            if iid.is_none() || message.trim().is_empty() || message.chars().count() > COMMENT_MESSAGE_MAX {
                return failed(INVALID_REQUEST);
            }
            action(&run(project, repo_ref, &parse::comment_mr_args(iid.unwrap(), message), GLAB_TIMEOUT).await)
        }
        Some("mr_create") => {
            let options = match parse::parse_create_mr_options(&json!({
                "sourceBranch": row.get("source"),
                "targetBranch": row.get("target"),
                "title": row.get("title"),
                "description": row.get("description").and_then(Value::as_str).unwrap_or(""),
                "draft": row.get("draft").and_then(Value::as_bool).unwrap_or(false),
            })) {
                Some(options) => options,
                None => return failed(INVALID_REQUEST),
            };
            let payload = mr::create_payload(project, repo_ref, &options).await;
            match payload.get("iid").and_then(Value::as_i64) {
                Some(iid) => json!({ "ok": true, "iid": iid }),
                None => failed(payload.get("error").and_then(Value::as_str).unwrap_or_default()),
            }
        }
        Some("mr_merge") => match positive_int(row.get("iid")) {
            Some(iid) => {
                let options = parse::MergeOptions {
                    squash: row.get("squash").and_then(Value::as_bool).unwrap_or(false),
                    remove_source_branch: row.get("removeSourceBranch").and_then(Value::as_bool).unwrap_or(false),
                    auto_merge: false,
                };
                action_payload(&mr::merge_payload(project, repo_ref, iid, &options).await)
            }
            None => failed(INVALID_REQUEST),
        },
        Some("ci_get") => match positive_int(row.get("pipelineId")) {
            Some(pipeline_id) => {
                let (pipeline, error) = ci::view_pipeline(project, repo_ref, pipeline_id).await;
                let pipeline = match pipeline {
                    Some(pipeline) => pipeline,
                    None => return failed(&error.unwrap_or_else(|| "glab failed".to_string())),
                };
                json!({
                    "ok": true,
                    "id": pipeline.get("id"),
                    "status": pipeline.get("status"),
                    "ref": pipeline.get("ref"),
                    "sha": pipeline.get("sha"),
                    "webUrl": pipeline.get("webUrl"),
                    "jobs": pipeline.get("jobs"),
                })
            }
            None => failed(INVALID_REQUEST),
        },
        Some("ci_log") => {
            let pipeline_id = positive_int(row.get("pipelineId"));
            let job_id = positive_int(row.get("jobId"));
            if pipeline_id.is_none() || job_id.is_none() {
                return failed(INVALID_REQUEST);
            }
            let payload = ci::trace_payload(project, repo_ref, pipeline_id.unwrap(), job_id.unwrap()).await;
            if !payload.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                return failed(payload.get("error").and_then(Value::as_str).unwrap_or_default());
            }
            json!({
                "ok": true,
                "text": payload.get("text"),
                "truncated": payload.get("truncated"),
            })
        }
        Some("ci_retry") | Some("ci_cancel_job") | Some("ci_trigger") => match positive_int(row.get("jobId")) {
            Some(job_id) => {
                let args = match row.get("action").and_then(Value::as_str) {
                    Some("ci_retry") => parse::retry_job_args(job_id),
                    Some("ci_cancel_job") => parse::cancel_job_args(job_id),
                    _ => parse::trigger_job_args(job_id),
                };
                action(&run(project, repo_ref, &args, GLAB_TIMEOUT).await)
            }
            None => failed(INVALID_REQUEST),
        },
        Some("ci_cancel_pipeline") => match positive_int(row.get("pipelineId")) {
            Some(pipeline_id) => {
                action(&run(project, repo_ref, &parse::cancel_pipeline_args(pipeline_id), GLAB_TIMEOUT).await)
            }
            None => failed(INVALID_REQUEST),
        },
        Some("ci_artifacts") => {
            let pipeline_id = positive_int(row.get("pipelineId"));
            let job_id = positive_int(row.get("jobId"));
            let dest = row.get("dest").and_then(Value::as_str).unwrap_or_default();
            if pipeline_id.is_none() || job_id.is_none() || dest.is_empty() {
                return failed(INVALID_REQUEST);
            }
            let dir = match resolve_artifact_dir(project, dest) {
                Some(dir) => dir,
                None => return failed(PATH_OUTSIDE),
            };
            let path = match ci::artifact_zip_path(&dir, job_id.unwrap()) {
                Some(path) => path,
                None => return failed(INVALID_REQUEST),
            };
            let (pipeline, error) = ci::view_pipeline(project, repo_ref, pipeline_id.unwrap()).await;
            let pipeline = match pipeline {
                Some(pipeline) => pipeline,
                None => return failed(&error.unwrap_or_else(|| "glab failed".to_string())),
            };
            let project_path = match pipeline.get("projectPath").and_then(Value::as_str) {
                Some(project_path) => project_path.to_string(),
                None => return failed("Pipeline URL has no project path."),
            };
            let result = run_to_file(
                project,
                repo_ref,
                &parse::job_artifacts_args(&project_path, job_id.unwrap()),
                std::path::Path::new(&path),
                ARTIFACT_TIMEOUT,
            )
            .await;
            if result.code != 0 {
                return failed(&failed_run(&result));
            }
            json!({ "ok": true, "path": path })
        }
        _ => failed(INVALID_REQUEST),
    }
}

fn view_reply(payload: &Value) -> Value {
    if !payload.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        return failed(payload.get("error").and_then(Value::as_str).unwrap_or_default());
    }
    let detail = payload.get("detail").cloned().unwrap_or(Value::Null);
    let mut comments: Vec<Value> = Vec::new();
    if let Some(rows) = payload.get("comments").and_then(Value::as_array) {
        for row in rows.iter().take(NOTE_LIMIT) {
            comments.push(json!({
                "author": row.get("author"),
                "body": clip(row.get("body").and_then(Value::as_str).unwrap_or_default(), CLIP_NOTE),
                "file": row.get("file"),
                "line": row.get("line"),
            }));
        }
    }
    let mut reply = json!({
        "ok": true,
        "iid": detail.get("iid"),
        "title": detail.get("title"),
        "description": clip(detail.get("description").and_then(Value::as_str).unwrap_or_default(), CLIP_DESCRIPTION),
        "author": detail.get("author"),
        "sourceBranch": detail.get("sourceBranch"),
        "targetBranch": detail.get("targetBranch"),
        "state": detail.get("state"),
        "draft": detail.get("draft"),
        "webUrl": detail.get("webUrl"),
        "pipelineStatus": detail.get("pipelineStatus"),
        "pipelineId": detail.get("pipelineId"),
        "comments": comments,
    });
    let comments_error = payload.get("commentsError").cloned().unwrap_or(Value::Null);
    if !comments_error.is_null() {
        reply["commentsError"] = comments_error;
    }
    reply
}

fn failed(error: &str) -> Value {
    json!({ "ok": false, "error": if error.is_empty() { "glab failed" } else { error } })
}

fn failed_run(result: &ExecResult) -> String {
    let stderr = result.stderr.trim();
    if !stderr.is_empty() {
        return stderr.to_string();
    }
    let stdout = result.stdout.trim();
    if !stdout.is_empty() {
        return stdout.to_string();
    }
    format!("glab exited with code {}", result.code)
}

fn action(result: &ExecResult) -> Value {
    if result.code != 0 {
        return failed(&failed_run(result));
    }
    message_reply(&result.stdout)
}

fn action_payload(payload: &Value) -> Value {
    if !payload.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        return failed(payload.get("error").and_then(Value::as_str).unwrap_or_default());
    }
    message_reply(payload.get("stdout").and_then(Value::as_str).unwrap_or_default())
}

fn message_reply(stdout: &str) -> Value {
    let message = stdout.trim();
    if message.is_empty() {
        return json!({ "ok": true });
    }
    json!({ "ok": true, "message": clip(message, MESSAGE_LIMIT) })
}

fn repo_of(row: &Map<String, Value>) -> Option<String> {
    row.get("repo")
        .and_then(Value::as_str)
        .filter(|repo| !repo.is_empty())
        .map(str::to_string)
}

fn positive_int(value: Option<&Value>) -> Option<i64> {
    let f = value?.as_f64()?;
    if f > 0.0 && f.fract() == 0.0 && f <= 9_007_199_254_740_991.0 {
        Some(f as i64)
    } else {
        None
    }
}

fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    text.chars().take(max).collect()
}

fn head_utf8(text: &str, max_bytes: usize) -> (String, bool) {
    let bytes = text.as_bytes();
    if bytes.len() <= max_bytes {
        return (text.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && bytes[end] & 0xC0 == 0x80 {
        end -= 1;
    }
    (String::from_utf8_lossy(&bytes[..end]).into_owned(), true)
}

fn resolve_artifact_dir(project: &Project, dest: &str) -> Option<String> {
    if dest.contains('\0') {
        return None;
    }
    let slash = dest.trim().replace('\\', "/");
    if slash.is_empty() {
        return None;
    }
    let windows = project.kind != "ssh" && (project.dir.contains('\\') || drive_prefix(&project.dir));
    if absolute(&slash) {
        let relative = match project_relative(&project.dir, dest) {
            Some(relative) => relative,
            None => {
                let same = normalize(&slash).to_lowercase() == normalize(&project.dir).to_lowercase();
                return same.then(|| project.dir.clone());
            }
        };
        if relative.split('/').any(|part| part.is_empty() || part == "..") {
            return None;
        }
        return Some(join_host(&project.dir, &relative, windows));
    }
    let parts: Vec<&str> = slash.split('/').filter(|part| !part.is_empty() && *part != ".").collect();
    if parts.is_empty() || parts.contains(&"..") {
        return None;
    }
    Some(join_host(&project.dir, &parts.join("/"), windows))
}

fn project_relative(dir: &str, raw: &str) -> Option<String> {
    let normalized = normalize(raw);
    let dir_norm = normalize(dir);
    let dir_lower = dir_norm.to_lowercase();
    if normalized.to_lowercase() == dir_lower {
        return None;
    }
    if normalized.to_lowercase().starts_with(&format!("{dir_lower}/")) {
        return Some(normalized[dir_norm.len() + 1..].to_string());
    }
    None
}

fn normalize(path: &str) -> String {
    path.replace('\\', "/").trim_end_matches('/').to_string()
}

fn drive_prefix(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    path.starts_with('/')
        || (bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/')
}

fn join_host(dir: &str, relative: &str, windows: bool) -> String {
    let separator = if windows { '\\' } else { '/' };
    let base = dir.trim_end_matches(['\\', '/']);
    format!("{}{}{}", base, separator, relative.replace('/', &separator.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(kind: &str, dir: &str) -> Project {
        Project { kind: kind.to_string(), dir: dir.to_string(), server_id: None }
    }

    fn encode(body: &str) -> String {
        format!("{}{}", GITLAB_AGENT_PREFIX, base64::engine::general_purpose::STANDARD.encode(body))
    }

    #[test]
    fn decode_title_splits_agent_titles() {
        assert_eq!(decode_title("other:title"), None);
        assert_eq!(decode_title(&encode(r#"{"action":"ci_list"}"#)), Some(Some(json!({"action": "ci_list"}))));
        assert_eq!(decode_title(&encode("not json")), Some(None));
        assert_eq!(decode_title("piwright:gitlab:not base64 !!"), Some(None));
    }

    #[test]
    fn clip_counts_chars() {
        assert_eq!(clip("abc", 5), "abc");
        assert_eq!(clip("жжж", 2), "жж");
    }

    #[test]
    fn head_utf8_keeps_whole_characters() {
        let (head, truncated) = head_utf8(&"ж".repeat(10), 5);
        assert!(truncated);
        assert_eq!(head, "жж");
        let (head, truncated) = head_utf8("abc", 5);
        assert!(!truncated);
        assert_eq!(head, "abc");
    }

    #[test]
    fn positive_int_rejects_bad_numbers() {
        assert_eq!(positive_int(Some(&json!(3))), Some(3));
        assert_eq!(positive_int(Some(&json!(0))), None);
        assert_eq!(positive_int(Some(&json!(-4))), None);
        assert_eq!(positive_int(Some(&json!(1.5))), None);
        assert_eq!(positive_int(Some(&json!("3"))), None);
        assert_eq!(positive_int(None), None);
    }

    #[test]
    fn artifact_dir_stays_inside_project() {
        let native = project("native", r"D:\proj");
        assert_eq!(resolve_artifact_dir(&native, "out"), Some(r"D:\proj\out".to_string()));
        assert_eq!(resolve_artifact_dir(&native, "./out/deep"), Some(r"D:\proj\out\deep".to_string()));
        assert_eq!(resolve_artifact_dir(&native, "../out"), None);
        assert_eq!(resolve_artifact_dir(&native, "out/../../x"), None);
        assert_eq!(resolve_artifact_dir(&native, r"D:\proj\out"), Some(r"D:\proj\out".to_string()));
        assert_eq!(resolve_artifact_dir(&native, r"D:\proj"), Some(r"D:\proj".to_string()));
        assert_eq!(resolve_artifact_dir(&native, r"D:\other"), None);
        let posix = project("native", "/srv/proj");
        assert_eq!(resolve_artifact_dir(&posix, "out"), Some("/srv/proj/out".to_string()));
        assert_eq!(resolve_artifact_dir(&posix, "/srv/proj/out"), Some("/srv/proj/out".to_string()));
        assert_eq!(resolve_artifact_dir(&posix, "/etc/passwd"), None);
        assert_eq!(resolve_artifact_dir(&native, "a\0b"), None);
        assert_eq!(resolve_artifact_dir(&native, "  "), None);
    }
}