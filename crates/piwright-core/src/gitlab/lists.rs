use serde_json::{json, Value};

use crate::git::exec::{body, fail, Project};
use crate::rpc::frames::ServerFrame;

use super::parse::{self, GLAB_UNEXPECTED_JSON};
use super::service::{run, run_json, GLAB_TIMEOUT};
use super::{project_entry, repo_option, INVALID_REPOSITORY, probe::GLAB_BAD_PROJECT};

fn failed(error: &str) -> String {
    if error.is_empty() {
        "glab failed".to_string()
    } else {
        error.to_string()
    }
}

pub(crate) async fn list_mrs(project: &Project, repo: Option<&str>) -> Result<Vec<Value>, String> {
    let result = run_json(project, repo, &["mr".to_string(), "list".to_string()], GLAB_TIMEOUT).await;
    if !result.ok {
        return Err(failed(&result.error));
    }
    let raw = result.data.unwrap_or(Value::Null);
    let mut items = match parse::parse_merge_request_list(&raw) {
        Some(items) => items,
        None => return Err(GLAB_UNEXPECTED_JSON.to_string()),
    };
    enrich_pipeline_statuses(project, repo, &raw, &mut items).await;
    Ok(items)
}

pub async fn mr_list(id: u64, args: &[Value]) -> ServerFrame {
    let project = match args.first().and_then(project_entry) {
        Some(project) => project,
        None => return fail(id, GLAB_BAD_PROJECT, json!({ "ok": false, "items": [] })),
    };
    let repo = match repo_option(args, 1) {
        Some(repo) => repo,
        None => return fail(id, INVALID_REPOSITORY, json!({ "ok": false, "items": [] })),
    };
    match list_mrs(&project, repo.as_deref()).await {
        Ok(items) => body(id, json!({ "ok": true, "items": items })),
        Err(error) => fail(id, &error, json!({ "ok": false, "items": [] })),
    }
}

async fn enrich_pipeline_statuses(project: &Project, repo: Option<&str>, raw: &Value, items: &mut [Value]) {
    if items.is_empty() {
        return;
    }
    let mut path = parse::mr_project_path(raw);
    if path.is_none() {
        let repo_view = run_json(project, repo, &["repo".to_string(), "view".to_string()], GLAB_TIMEOUT).await;
        if repo_view.ok {
            let ns = repo_view
                .data
                .as_ref()
                .and_then(|data| data.get("path_with_namespace"))
                .and_then(Value::as_str)
                .filter(|ns| !ns.is_empty());
            path = ns.map(str::to_string);
        }
    }
    let Some(path) = path else { return };
    let iids: Vec<i64> = items.iter().filter_map(|item| item.get("iid").and_then(Value::as_i64)).collect();
    if iids.is_empty() {
        return;
    }
    let query = parse::merge_request_pipeline_query(&path, &iids);
    let ran = run(project, repo, &["api".to_string(), "graphql".to_string(), "-f".to_string(), format!("query={query}")], GLAB_TIMEOUT).await;
    if ran.code != 0 {
        return;
    }
    let payload: Value = match serde_json::from_str(&ran.stdout) {
        Ok(payload) => payload,
        Err(_) => return,
    };
    parse::merge_pipeline_nodes(&payload, items);
}

pub(crate) async fn list_pipelines(project: &Project, repo: Option<&str>) -> Result<Vec<Value>, String> {
    let result = run_json(project, repo, &["ci".to_string(), "list".to_string()], GLAB_TIMEOUT).await;
    if !result.ok {
        return Err(failed(&result.error));
    }
    match parse::parse_pipeline_list(result.data.as_ref().unwrap_or(&Value::Null)) {
        Some(items) => Ok(items),
        None => Err(GLAB_UNEXPECTED_JSON.to_string()),
    }
}

pub async fn ci_list(id: u64, args: &[Value]) -> ServerFrame {
    let project = match args.first().and_then(project_entry) {
        Some(project) => project,
        None => return fail(id, GLAB_BAD_PROJECT, json!({ "ok": false, "items": [] })),
    };
    let repo = match repo_option(args, 1) {
        Some(repo) => repo,
        None => return fail(id, INVALID_REPOSITORY, json!({ "ok": false, "items": [] })),
    };
    match list_pipelines(&project, repo.as_deref()).await {
        Ok(items) => body(id, json!({ "ok": true, "items": items })),
        Err(error) => fail(id, &error, json!({ "ok": false, "items": [] })),
    }
}