use serde_json::{json, Value};

use crate::git::exec::{body, fail, ExecResult, Project};
use crate::rpc::frames::ServerFrame;

use super::parse::{self, GLAB_UNEXPECTED_JSON, JOB_LOG_TAIL_BYTES};
use super::service::{run, run_json, run_to_file, ARTIFACT_TIMEOUT, GLAB_TIMEOUT};
use super::{
    gitlab_iid, project_entry, repo_option, INVALID_REPOSITORY, INVALID_REQUEST, ShellSlot,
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

fn action_frame(id: u64, result: &ExecResult) -> ServerFrame {
    let value = action_result(result);
    if value.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        body(id, value)
    } else {
        let error = value.get("error").and_then(Value::as_str).unwrap_or_default().to_string();
        fail(id, &error, value)
    }
}

fn empty_ci(error: &str) -> Value {
    json!({ "ok": false, "pipeline": null, "error": error })
}

fn empty_action(error: &str) -> Value {
    json!({ "ok": false, "error": error, "stdout": "", "stderr": "" })
}

fn empty_trace(error: &str) -> Value {
    json!({ "ok": false, "text": "", "truncated": false, "error": error })
}

fn empty_artifact(error: &str, canceled: bool) -> Value {
    json!({ "ok": false, "canceled": canceled, "path": null, "error": error })
}

pub(crate) async fn view_pipeline(project: &Project, repo: Option<&str>, pipeline_id: i64) -> (Option<Value>, Option<String>) {
    let result = run_json(project, repo, &parse::pipeline_get_args(pipeline_id), GLAB_TIMEOUT).await;
    if !result.ok {
        return (None, Some(failed(&result.error)));
    }
    match parse::parse_pipeline_detail(result.data.as_ref().unwrap_or(&Value::Null)) {
        Some(pipeline) => (Some(pipeline), None),
        None => (None, Some(GLAB_UNEXPECTED_JSON.to_string())),
    }
}

pub(crate) fn artifact_zip_path(dir: &str, job_id: i64) -> Option<String> {
    if job_id <= 0 {
        return None;
    }
    let root = std::path::Path::new(dir);
    let dest = root.join(format!("job-{job_id}-artifacts.zip"));
    let root_text = root.to_string_lossy();
    let prefix = if root_text.ends_with(std::path::MAIN_SEPARATOR) {
        root_text.to_string()
    } else {
        format!("{root_text}{}", std::path::MAIN_SEPARATOR)
    };
    let dest_text = dest.to_string_lossy();
    if dest_text.starts_with(&prefix) {
        Some(dest_text.into_owned())
    } else {
        None
    }
}

pub(crate) async fn get_payload(project: &Project, repo: Option<&str>, pipeline_id: i64) -> Value {
    let (pipeline, error) = view_pipeline(project, repo, pipeline_id).await;
    match pipeline {
        Some(pipeline) => json!({ "ok": true, "pipeline": pipeline, "error": null }),
        None => {
            let error = error.unwrap_or_else(|| "glab failed".to_string());
            json!({ "ok": false, "pipeline": null, "error": error })
        }
    }
}

pub(crate) async fn trace_payload(project: &Project, repo: Option<&str>, pipeline_id: i64, job_id: i64) -> Value {
    let (pipeline, error) = view_pipeline(project, repo, pipeline_id).await;
    let pipeline = match pipeline {
        Some(pipeline) => pipeline,
        None => {
            let error = error.unwrap_or_else(|| "glab failed".to_string());
            return empty_trace(&error);
        }
    };
    let project_path = match pipeline.get("projectPath").and_then(Value::as_str) {
        Some(project_path) => project_path.to_string(),
        None => {
            let error = "Pipeline URL has no project path.";
            return empty_trace(error);
        }
    };
    let result = run(project, repo, &parse::job_trace_args(&project_path, job_id), GLAB_TIMEOUT).await;
    if result.code != 0 {
        return empty_trace(&failed_run(&result));
    }
    let (text, truncated) = parse::tail_job_log(&result.stdout, JOB_LOG_TAIL_BYTES);
    json!({ "ok": true, "text": text, "truncated": truncated, "error": null })
}

pub async fn get(id: u64, args: &[Value]) -> ServerFrame {
    let project = match args.first().and_then(project_entry) {
        Some(project) => project,
        None => return fail(id, GLAB_BAD_PROJECT, empty_ci(GLAB_BAD_PROJECT)),
    };
    let repo = match repo_option(args, 2) {
        Some(repo) => repo,
        None => return fail(id, INVALID_REPOSITORY, empty_ci(INVALID_REPOSITORY)),
    };
    let pipeline_id = match args.get(1).and_then(gitlab_iid) {
        Some(pipeline_id) => pipeline_id,
        None => return fail(id, INVALID_REQUEST, empty_ci(INVALID_REQUEST)),
    };
    frame_by_ok(id, &get_payload(&project, repo.as_deref(), pipeline_id).await)
}

fn frame_by_ok(id: u64, value: &Value) -> ServerFrame {
    if value.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        body(id, value.clone())
    } else {
        let error = value.get("error").and_then(Value::as_str).unwrap_or_default().to_string();
        fail(id, &error, value.clone())
    }
}

pub async fn trace(id: u64, args: &[Value]) -> ServerFrame {
    let project = match args.first().and_then(project_entry) {
        Some(project) => project,
        None => return fail(id, GLAB_BAD_PROJECT, empty_trace(GLAB_BAD_PROJECT)),
    };
    let repo = match repo_option(args, 3) {
        Some(repo) => repo,
        None => return fail(id, INVALID_REPOSITORY, empty_trace(INVALID_REPOSITORY)),
    };
    let pipeline_id = match args.get(1).and_then(gitlab_iid) {
        Some(pipeline_id) => pipeline_id,
        None => return fail(id, INVALID_REQUEST, empty_trace(INVALID_REQUEST)),
    };
    let job_id = match args.get(2).and_then(gitlab_iid) {
        Some(job_id) => job_id,
        None => return fail(id, INVALID_REQUEST, empty_trace(INVALID_REQUEST)),
    };
    frame_by_ok(id, &trace_payload(&project, repo.as_deref(), pipeline_id, job_id).await)
}

pub async fn retry(id: u64, args: &[Value]) -> ServerFrame {
    let project = match args.first().and_then(project_entry) {
        Some(project) => project,
        None => return fail(id, GLAB_BAD_PROJECT, empty_action(GLAB_BAD_PROJECT)),
    };
    let repo = match repo_option(args, 2) {
        Some(repo) => repo,
        None => return fail(id, INVALID_REPOSITORY, empty_action(INVALID_REPOSITORY)),
    };
    let job_id = match args.get(1).and_then(gitlab_iid) {
        Some(job_id) => job_id,
        None => return fail(id, INVALID_REQUEST, empty_action(INVALID_REQUEST)),
    };
    action_frame(id, &run(&project, repo.as_deref(), &parse::retry_job_args(job_id), GLAB_TIMEOUT).await)
}

pub async fn cancel_job(id: u64, args: &[Value]) -> ServerFrame {
    let project = match args.first().and_then(project_entry) {
        Some(project) => project,
        None => return fail(id, GLAB_BAD_PROJECT, empty_action(GLAB_BAD_PROJECT)),
    };
    let repo = match repo_option(args, 2) {
        Some(repo) => repo,
        None => return fail(id, INVALID_REPOSITORY, empty_action(INVALID_REPOSITORY)),
    };
    let job_id = match args.get(1).and_then(gitlab_iid) {
        Some(job_id) => job_id,
        None => return fail(id, INVALID_REQUEST, empty_action(INVALID_REQUEST)),
    };
    action_frame(id, &run(&project, repo.as_deref(), &parse::cancel_job_args(job_id), GLAB_TIMEOUT).await)
}

pub async fn cancel_pipeline(id: u64, args: &[Value]) -> ServerFrame {
    let project = match args.first().and_then(project_entry) {
        Some(project) => project,
        None => return fail(id, GLAB_BAD_PROJECT, empty_action(GLAB_BAD_PROJECT)),
    };
    let repo = match repo_option(args, 2) {
        Some(repo) => repo,
        None => return fail(id, INVALID_REPOSITORY, empty_action(INVALID_REPOSITORY)),
    };
    let pipeline_id = match args.get(1).and_then(gitlab_iid) {
        Some(pipeline_id) => pipeline_id,
        None => return fail(id, INVALID_REQUEST, empty_action(INVALID_REQUEST)),
    };
    action_frame(id, &run(&project, repo.as_deref(), &parse::cancel_pipeline_args(pipeline_id), GLAB_TIMEOUT).await)
}

pub async fn trigger(id: u64, args: &[Value]) -> ServerFrame {
    let project = match args.first().and_then(project_entry) {
        Some(project) => project,
        None => return fail(id, GLAB_BAD_PROJECT, empty_action(GLAB_BAD_PROJECT)),
    };
    let repo = match repo_option(args, 2) {
        Some(repo) => repo,
        None => return fail(id, INVALID_REPOSITORY, empty_action(INVALID_REPOSITORY)),
    };
    let job_id = match args.get(1).and_then(gitlab_iid) {
        Some(job_id) => job_id,
        None => return fail(id, INVALID_REQUEST, empty_action(INVALID_REQUEST)),
    };
    action_frame(id, &run(&project, repo.as_deref(), &parse::trigger_job_args(job_id), GLAB_TIMEOUT).await)
}

pub async fn artifacts(id: u64, args: &[Value], shell: ShellSlot) -> ServerFrame {
    let project = match args.first().and_then(project_entry) {
        Some(project) => project,
        None => return fail(id, GLAB_BAD_PROJECT, empty_artifact(GLAB_BAD_PROJECT, false)),
    };
    let repo = match repo_option(args, 3) {
        Some(repo) => repo,
        None => return fail(id, INVALID_REPOSITORY, empty_artifact(INVALID_REPOSITORY, false)),
    };
    let pipeline_id = match args.get(1).and_then(gitlab_iid) {
        Some(pipeline_id) => pipeline_id,
        None => return fail(id, INVALID_REQUEST, empty_artifact(INVALID_REQUEST, false)),
    };
    let job_id = match args.get(2).and_then(gitlab_iid) {
        Some(job_id) => job_id,
        None => return fail(id, INVALID_REQUEST, empty_artifact(INVALID_REQUEST, false)),
    };
    let host = match shell.read().unwrap().clone() {
        Some(host) => host,
        None => return fail(id, "shell unavailable", empty_artifact("shell unavailable", false)),
    };
    let picked = match host.choose_directory() {
        Ok(Some(path)) => path,
        _ => return body(id, json!({ "ok": false, "canceled": true, "path": null, "error": null })),
    };
    let dest = match artifact_zip_path(&picked, job_id) {
        Some(dest) => dest,
        None => return fail(id, INVALID_REQUEST, empty_artifact(INVALID_REQUEST, false)),
    };
    let (pipeline, error) = view_pipeline(&project, repo.as_deref(), pipeline_id).await;
    let pipeline = match pipeline {
        Some(pipeline) => pipeline,
        None => {
            let error = error.unwrap_or_else(|| "glab failed".to_string());
            return fail(id, &error, empty_artifact(&error, false));
        }
    };
    let project_path = match pipeline.get("projectPath").and_then(Value::as_str) {
        Some(project_path) => project_path.to_string(),
        None => {
            let error = "Pipeline URL has no project path.";
            return fail(id, error, empty_artifact(error, false));
        }
    };
    let result = run_to_file(&project, repo.as_deref(), &parse::job_artifacts_args(&project_path, job_id), std::path::Path::new(&dest), ARTIFACT_TIMEOUT).await;
    if result.code != 0 {
        return fail(id, &failed_run(&result), empty_artifact(&failed_run(&result), false));
    }
    body(id, json!({ "ok": true, "canceled": false, "path": dest, "error": null }))
}