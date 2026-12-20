pub mod ci;
pub mod lists;
pub mod mr;
pub mod parse;
pub mod probe;
pub mod service;

use std::sync::{Arc, RwLock};

use serde_json::Value;

use crate::git::exec::{body, fail, Project};
use crate::rpc::frames::{ClientFrame, ServerFrame};
use crate::shell::ShellHost;

pub type ShellSlot = Arc<RwLock<Option<Arc<dyn ShellHost>>>>;

pub const INVALID_REPOSITORY: &str = "Invalid repository.";
pub const INVALID_REQUEST: &str = "Invalid request.";
pub const CHECKOUT_DISABLED: &str = "Checkout and diff are disabled.";

pub fn project_entry(value: &Value) -> Option<Project> {
    let row = value.as_object()?;
    let kind = row.get("kind")?.as_str()?;
    if !matches!(kind, "native" | "wsl" | "ssh") {
        return None;
    }
    let dir = row.get("dir")?.as_str()?;
    if kind == "ssh" && row.get("serverId").and_then(Value::as_str).is_none() {
        return None;
    }
    match row.get("name") {
        None => {}
        Some(Value::Null) => return None,
        Some(value) if value.is_string() => {}
        Some(_) => return None,
    }
    let server_id = row.get("serverId").and_then(Value::as_str).map(str::to_string);
    Some(Project { kind: kind.to_string(), dir: dir.to_string(), server_id })
}

pub fn repo_option(args: &[Value], idx: usize) -> Option<Option<String>> {
    match args.get(idx) {
        None | Some(Value::Null) => Some(None),
        Some(Value::String(text)) if text.is_empty() => Some(None),
        Some(Value::String(text)) if service::is_repo_rel(text) => Some(Some(text.clone())),
        _ => None,
    }
}

pub fn gitlab_iid(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => {
            let f = number.as_f64()?;
            if f > 0.0 && f.fract() == 0.0 && f <= 9_007_199_254_740_991.0 {
                let text = f as i64;
                if text.to_string().len() <= 16 {
                    Some(text)
                } else {
                    None
                }
            } else {
                None
            }
        }
        Value::String(text) if parse::is_iid_text(text) => text.parse().ok(),
        _ => None,
    }
}

fn advanced_flag(settings: &Value, project: &Project, key: &str) -> bool {
    let global = settings.get(key).and_then(Value::as_bool).unwrap_or(false);
    if project.kind != "native" && project.kind != "wsl" {
        return global;
    }
    let root = crate::git::ops::split_worktree_host_dir(&project.dir)
        .map(|(root, _)| root)
        .unwrap_or(project.dir.clone());
    let id = crate::settings::project_key(&project.kind, &root);
    settings
        .get("projectAdvanced")
        .and_then(Value::as_object)
        .and_then(|map| map.get(&id))
        .and_then(Value::as_object)
        .and_then(|map| map.get(key))
        .and_then(Value::as_bool)
        .unwrap_or(global)
}

fn gitlab_checkout_on(project: &Project) -> bool {
    let settings = crate::settings::get();
    advanced_flag(&settings, project, "gitlabEnabled") && advanced_flag(&settings, project, "gitlabCheckoutDiff")
}

pub async fn invoke(frame: &ClientFrame, shell: ShellSlot) -> ServerFrame {
    let id = frame.id;
    let args = &frame.args;
    match frame.channel.strip_prefix("gitlab:") {
        Some("probe") => body(id, probe::probe(args).await),
        Some("mr-list") => lists::mr_list(id, args).await,
        Some("ci-list") => lists::ci_list(id, args).await,
        Some("mr-view") => mr::view(id, args).await,
        Some("mr-merge") => mr::merge(id, args).await,
        Some("mr-cancel-auto-merge") => mr::cancel_auto_merge(id, args).await,
        Some("mr-approve") => mr::approve(id, args).await,
        Some("mr-checkout") => mr::checkout(id, args).await,
        Some("mr-diff") => mr::diff(id, args).await,
        Some("mr-note") => mr::note(id, args).await,
        Some("mr-create") => mr::create(id, args).await,
        Some("repo-default") => mr::repo_default(id, args).await,
        Some("ci-get") => ci::get(id, args).await,
        Some("ci-trace") => ci::trace(id, args).await,
        Some("ci-retry") => ci::retry(id, args).await,
        Some("ci-cancel-job") => ci::cancel_job(id, args).await,
        Some("ci-cancel-pipeline") => ci::cancel_pipeline(id, args).await,
        Some("ci-trigger") => ci::trigger(id, args).await,
        Some("ci-artifacts") => ci::artifacts(id, args, shell).await,
        _ => fail(id, "not_ported", serde_json::json!({})),
    }
}
