use serde_json::{json, Value};

use crate::git::exec::{body, fail, ExecResult, Project};
use crate::rpc::frames::ServerFrame;

use super::parse::{self, GLAB_UNEXPECTED_JSON};
use super::service::{run, run_json, glab_json_format_unsupported, without_json_format, GLAB_TIMEOUT};
use super::{
    gitlab_iid, project_entry, repo_option, CHECKOUT_DISABLED, INVALID_REPOSITORY, INVALID_REQUEST,
    probe::GLAB_BAD_PROJECT,
};

fn failed(error: &str) -> String {
    if error.is_empty() {
        "glab failed".to_string()
    } else {
        error.to_string()
    }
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

fn action_result(result: &ExecResult) -> Value {
    if result.code != 0 {
        json!({ "ok": false, "error": failed_run(result), "stdout": result.stdout, "stderr": result.stderr })
    } else {
        json!({ "ok": true, "error": null, "stdout": result.stdout, "stderr": result.stderr })
    }
}

fn empty_view(error: &str) -> Value {
    json!({ "ok": false, "detail": null, "comments": [], "error": error, "commentsError": null, "pipelines": [] })
}

fn empty_action(error: &str) -> Value {
    json!({ "ok": false, "error": error, "stdout": "", "stderr": "" })
}

fn has_404(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut index = 0;
    while let Some(found) = text[index..].find("404") {
        let found = index + found;
        let before = found == 0 || !bytes[found - 1].is_ascii_alphanumeric();
        let after_index = found + 3;
        let after = after_index >= bytes.len() || !bytes[after_index].is_ascii_alphanumeric();
        if before && after {
            return true;
        }
        index = found + 1;
    }
    false
}

pub(crate) async fn view_payload(project: &Project, repo: Option<&str>, iid: i64) -> Value {
    let viewed = run_json(project, repo, &parse::view_mr_args(iid), GLAB_TIMEOUT).await;
    if !viewed.ok {
        return empty_view(&failed(&viewed.error));
    }
    let detail = match parse::parse_mr_detail(viewed.data.as_ref().unwrap_or(&Value::Null)) {
        Some(detail) => detail,
        None => return empty_view(GLAB_UNEXPECTED_JSON),
    };
    let notes = run_json(project, repo, &parse::note_list_args(iid), GLAB_TIMEOUT).await;
    let (comments, comments_error) = if !notes.ok {
        (json!([]), json!(failed(&notes.error)))
    } else {
        match parse::parse_mr_notes(notes.data.as_ref().unwrap_or(&Value::Null)) {
            Some(comments) => (json!(comments), json!(null)),
            None => (json!([]), json!(GLAB_UNEXPECTED_JSON)),
        }
    };
    let pipelines = mr_pipelines_of(project, repo, &detail).await;
    json!({
        "ok": true,
        "detail": detail,
        "comments": comments,
        "error": null,
        "commentsError": comments_error,
        "pipelines": pipelines,
    })
}

pub async fn view(id: u64, args: &[Value]) -> ServerFrame {
    let project = match args.first().and_then(project_entry) {
        Some(project) => project,
        None => return fail(id, GLAB_BAD_PROJECT, empty_view(GLAB_BAD_PROJECT)),
    };
    let repo = match repo_option(args, 2) {
        Some(repo) => repo,
        None => return fail(id, INVALID_REPOSITORY, empty_view(INVALID_REPOSITORY)),
    };
    let iid = match args.get(1).and_then(gitlab_iid) {
        Some(iid) => iid,
        None => return fail(id, INVALID_REQUEST, empty_view(INVALID_REQUEST)),
    };
    let payload = view_payload(&project, repo.as_deref(), iid).await;
    frame_by_ok(id, &payload)
}

fn frame_by_ok(id: u64, value: &Value) -> ServerFrame {
    if value.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        body(id, value.clone())
    } else {
        let error = value.get("error").and_then(Value::as_str).unwrap_or_default().to_string();
        fail(id, &error, value.clone())
    }
}

async fn mr_pipelines_of(project: &Project, repo: Option<&str>, detail: &Value) -> Vec<Value> {
    let path = match parse::project_path_from_web_url(detail.get("webUrl").unwrap_or(&Value::Null)) {
        Some(path) => path,
        None => return Vec::new(),
    };
    let iid = match detail.get("iid").and_then(Value::as_i64) {
        Some(iid) => iid,
        None => return Vec::new(),
    };
    let query = parse::mr_pipelines_query(&path, iid);
    let ran = run(project, repo, &["api".to_string(), "graphql".to_string(), "-f".to_string(), format!("query={query}")], GLAB_TIMEOUT).await;
    if ran.code != 0 {
        return Vec::new();
    }
    match serde_json::from_str(&ran.stdout) {
        Ok(payload) => parse::parse_mr_pipelines(&payload),
        Err(_) => Vec::new(),
    }
}

fn merge_options(args: &[Value]) -> Option<parse::MergeOptions> {
    let row = args.get(2)?.as_object()?;
    Some(parse::MergeOptions {
        squash: row.get("squash")?.as_bool()?,
        remove_source_branch: row.get("removeSourceBranch")?.as_bool()?,
        auto_merge: row.get("autoMerge")?.as_bool()?,
    })
}

pub(crate) async fn merge_payload(project: &Project, repo: Option<&str>, iid: i64, options: &parse::MergeOptions) -> Value {
    let result = run(project, repo, &parse::merge_mr_args(iid, options), GLAB_TIMEOUT).await;
    if !options.auto_merge || result.code != 0 {
        return action_result(&result);
    }
    let data: Value = match serde_json::from_str(&result.stdout) {
        Ok(data) => data,
        Err(_) => return json!({ "ok": true, "error": null, "stdout": result.stdout, "stderr": result.stderr }),
    };
    let (merged, pipeline_status) = match parse::parse_merge_outcome(&data) {
        Some(outcome) => outcome,
        None => return json!({ "ok": true, "error": null, "stdout": result.stdout, "stderr": result.stderr }),
    };
    if !merged {
        return json!({ "ok": true, "error": null, "stdout": "Will auto-merge", "stderr": result.stderr });
    }
    if pipeline_status.as_deref() == Some("success") || pipeline_status.as_deref() == Some("skipped") {
        return json!({ "ok": true, "error": null, "stdout": "Merged", "stderr": result.stderr });
    }
    let error = match pipeline_status {
        Some(status) => format!("Merge request merged before the pipeline succeeded ({status})"),
        None => "Merge request merged before the pipeline succeeded".to_string(),
    };
    json!({ "ok": false, "error": error, "stdout": result.stdout, "stderr": result.stderr })
}

pub async fn merge(id: u64, args: &[Value]) -> ServerFrame {
    let project = match args.first().and_then(project_entry) {
        Some(project) => project,
        None => return fail(id, GLAB_BAD_PROJECT, empty_action(GLAB_BAD_PROJECT)),
    };
    let repo = match repo_option(args, 3) {
        Some(repo) => repo,
        None => return fail(id, INVALID_REPOSITORY, empty_action(INVALID_REPOSITORY)),
    };
    let iid = match args.get(1).and_then(gitlab_iid) {
        Some(iid) => iid,
        None => return fail(id, INVALID_REQUEST, empty_action(INVALID_REQUEST)),
    };
    let options = match merge_options(args) {
        Some(options) => options,
        None => return fail(id, INVALID_REQUEST, empty_action(INVALID_REQUEST)),
    };
    frame_by_ok(id, &merge_payload(&project, repo.as_deref(), iid, &options).await)
}

fn action_frame(id: u64, result: &ExecResult) -> ServerFrame {
    frame_by_ok(id, &action_result(result))
}

pub async fn cancel_auto_merge(id: u64, args: &[Value]) -> ServerFrame {
    let project = match args.first().and_then(project_entry) {
        Some(project) => project,
        None => return fail(id, GLAB_BAD_PROJECT, empty_action(GLAB_BAD_PROJECT)),
    };
    let repo = match repo_option(args, 2) {
        Some(repo) => repo,
        None => return fail(id, INVALID_REPOSITORY, empty_action(INVALID_REPOSITORY)),
    };
    let iid = match args.get(1).and_then(gitlab_iid) {
        Some(iid) => iid,
        None => return fail(id, INVALID_REQUEST, empty_action(INVALID_REQUEST)),
    };
    let repo_ref = repo.as_deref();
    let current = run(&project, repo_ref, &parse::cancel_auto_merge_args(iid), GLAB_TIMEOUT).await;
    let result = if current.code != 0 && has_404(&format!("{}\n{}", current.stdout, current.stderr)) {
        run(&project, repo_ref, &parse::cancel_auto_merge_legacy_args(iid), GLAB_TIMEOUT).await
    } else {
        current
    };
    if result.code != 0 {
        return action_frame(id, &result);
    }
    if let Some(legacy_error) = legacy_cancel_error(&result.stdout) {
        return fail(
            id,
            &legacy_error,
            json!({ "ok": false, "error": legacy_error, "stdout": result.stdout, "stderr": result.stderr }),
        );
    }
    body(id, action_result(&result))
}

fn legacy_cancel_error(stdout: &str) -> Option<String> {
    let trimmed = stdout.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let row: Value = serde_json::from_str(trimmed).ok()?;
    let row = row.as_object()?;
    if row.get("status").and_then(Value::as_str) != Some("error") {
        return None;
    }
    Some(
        row.get("message")
            .and_then(Value::as_str)
            .filter(|message| !message.is_empty())
            .unwrap_or("Can't cancel the automatic merge")
            .to_string(),
    )
}

pub async fn approve(id: u64, args: &[Value]) -> ServerFrame {
    let project = match args.first().and_then(project_entry) {
        Some(project) => project,
        None => return fail(id, GLAB_BAD_PROJECT, empty_action(GLAB_BAD_PROJECT)),
    };
    let repo = match repo_option(args, 2) {
        Some(repo) => repo,
        None => return fail(id, INVALID_REPOSITORY, empty_action(INVALID_REPOSITORY)),
    };
    let iid = match args.get(1).and_then(gitlab_iid) {
        Some(iid) => iid,
        None => return fail(id, INVALID_REQUEST, empty_action(INVALID_REQUEST)),
    };
    action_frame(id, &run(&project, repo.as_deref(), &parse::approve_mr_args(iid), GLAB_TIMEOUT).await)
}

pub async fn checkout(id: u64, args: &[Value]) -> ServerFrame {
    let project = match args.first().and_then(project_entry) {
        Some(project) => project,
        None => return fail(id, GLAB_BAD_PROJECT, empty_action(GLAB_BAD_PROJECT)),
    };
    let repo = match repo_option(args, 2) {
        Some(repo) => repo,
        None => return fail(id, INVALID_REPOSITORY, empty_action(INVALID_REPOSITORY)),
    };
    let iid = match args.get(1).and_then(gitlab_iid) {
        Some(iid) => iid,
        None => return fail(id, INVALID_REQUEST, empty_action(INVALID_REQUEST)),
    };
    if !super::gitlab_checkout_on(&project) {
        return fail(id, CHECKOUT_DISABLED, empty_action(CHECKOUT_DISABLED));
    }
    action_frame(id, &run(&project, repo.as_deref(), &parse::checkout_mr_args(iid), GLAB_TIMEOUT).await)
}

pub async fn diff(id: u64, args: &[Value]) -> ServerFrame {
    let project = match args.first().and_then(project_entry) {
        Some(project) => project,
        None => return fail(id, GLAB_BAD_PROJECT, json!({ "ok": false, "files": [], "error": GLAB_BAD_PROJECT })),
    };
    let repo = match repo_option(args, 2) {
        Some(repo) => repo,
        None => return fail(id, INVALID_REPOSITORY, json!({ "ok": false, "files": [], "error": INVALID_REPOSITORY })),
    };
    let iid = match args.get(1).and_then(gitlab_iid) {
        Some(iid) => iid,
        None => return fail(id, INVALID_REQUEST, json!({ "ok": false, "files": [], "error": INVALID_REQUEST })),
    };
    if !super::gitlab_checkout_on(&project) {
        return fail(id, CHECKOUT_DISABLED, json!({ "ok": false, "files": [], "error": CHECKOUT_DISABLED }));
    }
    let result = run(&project, repo.as_deref(), &parse::diff_mr_args(iid), GLAB_TIMEOUT).await;
    if result.code != 0 {
        return fail(id, &failed_run(&result), json!({ "ok": false, "files": [], "error": failed_run(&result) }));
    }
    body(id, json!({ "ok": true, "files": parse::parse_unified_diff(&result.stdout), "error": null }))
}

pub async fn note(id: u64, args: &[Value]) -> ServerFrame {
    let project = match args.first().and_then(project_entry) {
        Some(project) => project,
        None => return fail(id, GLAB_BAD_PROJECT, empty_action(GLAB_BAD_PROJECT)),
    };
    let repo = match repo_option(args, 3) {
        Some(repo) => repo,
        None => return fail(id, INVALID_REPOSITORY, empty_action(INVALID_REPOSITORY)),
    };
    let iid = match args.get(1).and_then(gitlab_iid) {
        Some(iid) => iid,
        None => return fail(id, INVALID_REQUEST, empty_action(INVALID_REQUEST)),
    };
    let message = match args.get(2).and_then(Value::as_str).map(str::trim) {
        Some(message) if !message.is_empty() => message.to_string(),
        _ => return fail(id, INVALID_REQUEST, empty_action(INVALID_REQUEST)),
    };
    action_frame(id, &run(&project, repo.as_deref(), &parse::comment_mr_args(iid, &message), GLAB_TIMEOUT).await)
}

fn empty_create(error: &str) -> Value {
    json!({ "ok": false, "iid": null, "error": error, "stdout": "", "stderr": "" })
}

pub(crate) async fn create_payload(project: &Project, repo: Option<&str>, options: &parse::CreateOptions) -> Value {
    let mut result = run(project, repo, &parse::create_mr_args(options), GLAB_TIMEOUT).await;
    if result.code != 0 && glab_json_format_unsupported(&result) {
        result = run(project, repo, &without_json_format(&parse::create_mr_args(options)), GLAB_TIMEOUT).await;
    }
    if result.code != 0 {
        return json!({ "ok": false, "iid": null, "error": failed_run(&result), "stdout": result.stdout, "stderr": result.stderr });
    }
    match parse::parse_created_mr_iid(&result.stdout) {
        Some(iid) => json!({ "ok": true, "iid": iid, "error": null, "stdout": result.stdout, "stderr": result.stderr }),
        None => {
            let stdout = result.stdout.trim();
            let error = if stdout.is_empty() {
                "glab did not return a merge request id".to_string()
            } else {
                stdout.to_string()
            };
            json!({ "ok": false, "iid": null, "error": error, "stdout": result.stdout, "stderr": result.stderr })
        }
    }
}

pub async fn create(id: u64, args: &[Value]) -> ServerFrame {
    let project = match args.first().and_then(project_entry) {
        Some(project) => project,
        None => return fail(id, GLAB_BAD_PROJECT, empty_create(GLAB_BAD_PROJECT)),
    };
    let repo = match repo_option(args, 2) {
        Some(repo) => repo,
        None => return fail(id, INVALID_REPOSITORY, empty_create(INVALID_REPOSITORY)),
    };
    let options = match args.get(1).and_then(parse::parse_create_mr_options) {
        Some(options) => options,
        None => return fail(id, INVALID_REQUEST, empty_create(INVALID_REQUEST)),
    };
    frame_by_ok(id, &create_payload(&project, repo.as_deref(), &options).await)
}

fn empty_branch(error: &str) -> Value {
    json!({ "ok": false, "branch": null, "error": error })
}

pub async fn repo_default(id: u64, args: &[Value]) -> ServerFrame {
    let project = match args.first().and_then(project_entry) {
        Some(project) => project,
        None => return fail(id, GLAB_BAD_PROJECT, empty_branch(GLAB_BAD_PROJECT)),
    };
    let repo = match repo_option(args, 1) {
        Some(repo) => repo,
        None => return fail(id, INVALID_REPOSITORY, empty_branch(INVALID_REPOSITORY)),
    };
    let viewed = run_json(&project, repo.as_deref(), &parse::repo_view_args(), GLAB_TIMEOUT).await;
    if !viewed.ok {
        return fail(id, &failed(&viewed.error), empty_branch(&failed(&viewed.error)));
    }
    match parse::parse_repo_default_branch(viewed.data.as_ref().unwrap_or(&Value::Null)) {
        Some(branch) => body(id, json!({ "ok": true, "branch": branch, "error": null })),
        None => fail(id, GLAB_UNEXPECTED_JSON, empty_branch(GLAB_UNEXPECTED_JSON)),
    }
}