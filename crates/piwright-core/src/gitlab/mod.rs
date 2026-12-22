pub mod agent;
pub mod ci;
pub mod lists;
pub mod mr;
pub mod parse;
pub mod probe;
pub mod service;

use std::sync::{Arc, RwLock};

use serde_json::{json, Value};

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
    crate::settings::advanced_flag(settings, &json!({ "kind": project.kind, "dir": project.dir }), key)
}

fn gitlab_checkout_on(project: &Project) -> bool {
    let settings = crate::settings::get();
    advanced_flag(&settings, project, "gitlabEnabled") && advanced_flag(&settings, project, "gitlabCheckoutDiff")
}

pub fn agent_merge_env(project: &Value) -> Vec<(String, String)> {
    merge_env(&crate::settings::get(), project)
}

fn merge_env(settings: &Value, project: &Value) -> Vec<(String, String)> {
    if !crate::settings::advanced_flag(settings, project, "gitlabEnabled")
        || !crate::settings::advanced_flag(settings, project, "gitlabAgentMerge")
    {
        return Vec::new();
    }
    vec![("PIWRIGHT_GITLAB_AGENT_MERGE".to_string(), "1".to_string())]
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

#[cfg(test)]
mod tests {
    use super::merge_env;
    use crate::settings::project_key;
    use serde_json::{json, Value};

    fn project(kind: &str, dir: &str) -> Value {
        json!({ "kind": kind, "dir": dir })
    }

    #[test]
    fn merge_env_needs_both_flags() {
        let entry = project("native", "D:/proj");
        assert_eq!(
            merge_env(&json!({ "gitlabEnabled": true, "gitlabAgentMerge": true }), &entry),
            vec![("PIWRIGHT_GITLAB_AGENT_MERGE".to_string(), "1".to_string())]
        );
        assert!(merge_env(&json!({ "gitlabEnabled": true }), &entry).is_empty());
        assert!(merge_env(&json!({}), &entry).is_empty());
    }

    #[test]
    fn merge_env_honors_project_override() {
        let entry = project("native", "D:/proj");
        let key = project_key("native", "D:/proj");
        let on = json!({ "projectAdvanced": { key.clone(): { "gitlabEnabled": true, "gitlabAgentMerge": true } } });
        assert_eq!(
            merge_env(&on, &entry),
            vec![("PIWRIGHT_GITLAB_AGENT_MERGE".to_string(), "1".to_string())]
        );

        let settings = json!({
            "gitlabEnabled": true,
            "gitlabAgentMerge": true,
            "projectAdvanced": { key: { "gitlabAgentMerge": false } }
        });
        assert!(merge_env(&settings, &entry).is_empty());
    }

    #[test]
    fn merge_env_uses_global_only_for_ssh() {
        let entry = project("ssh", "/srv/proj");
        let key = project_key("ssh", "/srv/proj");
        let override_on = json!({ "projectAdvanced": { key: { "gitlabEnabled": true, "gitlabAgentMerge": true } } });
        assert!(merge_env(&override_on, &entry).is_empty());

        let global = json!({ "gitlabEnabled": true, "gitlabAgentMerge": true });
        assert_eq!(
            merge_env(&global, &entry),
            vec![("PIWRIGHT_GITLAB_AGENT_MERGE".to_string(), "1".to_string())]
        );
    }
}
