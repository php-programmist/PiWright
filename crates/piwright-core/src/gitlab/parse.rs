use serde_json::{json, Value};

pub const GLAB_UNEXPECTED_JSON: &str = "glab returned unexpected JSON";

const STATUS_RANK: &[(&str, u8)] = &[
    ("failed", 0),
    ("canceling", 1),
    ("canceled", 2),
    ("cancelled", 2),
    ("running", 3),
    ("pending", 4),
    ("preparing", 4),
    ("created", 4),
    ("waiting_for_resource", 4),
    ("scheduled", 4),
    ("manual", 5),
    ("success", 7),
    ("skipped", 8),
];

fn status_rank(status: &str) -> u8 {
    STATUS_RANK
        .iter()
        .find(|(name, _)| *name == status)
        .map_or(6, |(_, rank)| *rank)
}

pub fn worst_status(statuses: &[String]) -> String {
    let mut worst: Option<&str> = None;
    let mut worst_rank = u8::MAX;
    for status in statuses {
        let rank = status_rank(status);
        if rank < worst_rank {
            worst_rank = rank;
            worst = Some(status.as_str());
        }
    }
    worst.unwrap_or("").to_string()
}

fn record(value: &Value) -> Option<&serde_json::Map<String, Value>> {
    value.as_object()
}

fn positive_int(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => {
            let f = number.as_f64()?;
            if f > 0.0 && f.fract() == 0.0 && f <= 9_007_199_254_740_991.0 {
                Some(f as i64)
            } else {
                None
            }
        }
        Value::String(text) if is_iid_text(text) => text.parse().ok(),
        _ => None,
    }
}

pub fn is_iid_text(text: &str) -> bool {
    let bytes = text.as_bytes();
    !text.is_empty()
        && text.len() <= 16
        && bytes[0].is_ascii_digit()
        && bytes[0] != b'0'
        && bytes.iter().all(u8::is_ascii_digit)
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn author_of(value: &Value) -> String {
    let row = match record(value) {
        Some(row) => row,
        None => return String::new(),
    };
    let username = text(row.get("username").unwrap_or(&Value::Null));
    if !username.is_empty() {
        return username.to_string();
    }
    text(row.get("name").unwrap_or(&Value::Null)).to_string()
}

struct PipelineInfo {
    status: Option<String>,
    id: Option<i64>,
    reference: Option<String>,
}

fn pipeline_of(value: &Value, with_ref: bool) -> PipelineInfo {
    let row = match record(value) {
        Some(row) => row,
        None => {
            return PipelineInfo {
                status: None,
                id: None,
                reference: None,
            }
        }
    };
    let status = row
        .get("status")
        .and_then(Value::as_str)
        .filter(|status| !status.is_empty())
        .map(str::to_string);
    let reference = if with_ref {
        let text = text(row.get("ref").unwrap_or(&Value::Null));
        if text.is_empty() {
            None
        } else {
            Some(text.to_string())
        }
    } else {
        None
    };
    PipelineInfo {
        status,
        id: positive_int(row.get("id").unwrap_or(&Value::Null)),
        reference,
    }
}

pub fn parse_merge_request_list(data: &Value) -> Option<Vec<Value>> {
    let rows = data.as_array()?;
    let mut out = Vec::new();
    for row in rows {
        let row = match record(row) {
            Some(row) => row,
            None => continue,
        };
        let iid = match positive_int(row.get("iid").unwrap_or(&Value::Null)) {
            Some(iid) => iid,
            None => continue,
        };
        let head = pipeline_of(row.get("head_pipeline").unwrap_or(&Value::Null), false);
        let pipeline = if head.status.is_some() {
            head
        } else {
            pipeline_of(row.get("pipeline").unwrap_or(&Value::Null), false)
        };
        out.push(json!({
            "iid": iid,
            "title": text(row.get("title").unwrap_or(&Value::Null)),
            "sourceBranch": text(row.get("source_branch").unwrap_or(&Value::Null)),
            "targetBranch": text(row.get("target_branch").unwrap_or(&Value::Null)),
            "pipelineStatus": pipeline.status,
            "pipelineId": pipeline.id,
            "stages": [],
        }));
    }
    Some(out)
}

pub fn parse_pipeline_list(data: &Value) -> Option<Vec<Value>> {
    let rows = data.as_array()?;
    let mut out = Vec::new();
    for row in rows {
        let row = match record(row) {
            Some(row) => row,
            None => continue,
        };
        let id = match positive_int(row.get("id").unwrap_or(&Value::Null)) {
            Some(id) => id,
            None => continue,
        };
        let sha = text(row.get("sha").unwrap_or(&Value::Null));
        out.push(json!({
            "id": id,
            "ref": text(row.get("ref").unwrap_or(&Value::Null)),
            "status": text(row.get("status").unwrap_or(&Value::Null)),
            "sha": sha.chars().take(8).collect::<String>(),
        }));
    }
    Some(out)
}

fn nodes_of(value: &Value) -> Option<Vec<Value>> {
    let obj = record(value)?;
    let nodes = obj.get("nodes")?;
    nodes.as_array().cloned()
}

fn parse_job_briefs(value: &Value) -> Vec<Value> {
    let nodes = match nodes_of(value) {
        Some(nodes) => nodes,
        None => return Vec::new(),
    };
    let mut out = Vec::new();
    for job in nodes {
        let job = match record(&job) {
            Some(job) => job,
            None => continue,
        };
        let name = text(job.get("name").unwrap_or(&Value::Null));
        if name.is_empty() {
            continue;
        }
        out.push(json!({
            "name": name,
            "status": text(job.get("status").unwrap_or(&Value::Null)).to_lowercase(),
        }));
    }
    out
}

pub fn parse_ci_stages(value: &Value) -> Vec<Value> {
    let nodes = match nodes_of(value) {
        Some(nodes) => nodes,
        None => return Vec::new(),
    };
    let mut out = Vec::new();
    for stage in nodes {
        let stage = match record(&stage) {
            Some(stage) => stage,
            None => continue,
        };
        let name = text(stage.get("name").unwrap_or(&Value::Null));
        if name.is_empty() {
            continue;
        }
        let jobs = parse_job_briefs(stage.get("jobs").unwrap_or(&Value::Null));
        let own = text(stage.get("status").unwrap_or(&Value::Null)).to_lowercase();
        let status = if jobs.is_empty() {
            own
        } else {
            worst_status(&jobs.iter().map(|job| job["status"].as_str().unwrap_or_default().to_string()).collect::<Vec<_>>())
        };
        out.push(json!({ "name": name, "status": status, "jobs": jobs }));
    }
    out
}

fn pipeline_id_from_gid(value: &Value) -> Option<i64> {
    if let Some(text) = value.as_str() {
        if let Some(digits) = text.strip_prefix("gid://gitlab/Ci::Pipeline/") {
            if is_iid_text(digits) {
                return digits.parse().ok();
            }
        }
    }
    positive_int(value)
}

pub fn parse_mr_pipelines(data: &Value) -> Vec<Value> {
    let envelope = data.get("data").and_then(|data| record(data));
    let project = envelope.and_then(|project| record(project.get("project").unwrap_or(&Value::Null)));
    let merge_request = project.and_then(|project| record(project.get("mergeRequest").unwrap_or(&Value::Null)));
    let nodes = merge_request.and_then(|merge_request| nodes_of(merge_request.get("pipelines").unwrap_or(&Value::Null)));
    let Some(nodes) = nodes else { return Vec::new() };
    let mut out = Vec::new();
    for pipeline in nodes {
        let pipeline = match record(&pipeline) {
            Some(pipeline) => pipeline,
            None => continue,
        };
        let id = match pipeline_id_from_gid(pipeline.get("id").unwrap_or(&Value::Null)) {
            Some(id) => id,
            None => continue,
        };
        let sha = text(pipeline.get("sha").unwrap_or(&Value::Null));
        out.push(json!({
            "id": id,
            "status": text(pipeline.get("status").unwrap_or(&Value::Null)).to_lowercase(),
            "sha": sha.chars().take(8).collect::<String>(),
            "stages": parse_ci_stages(pipeline.get("stages").unwrap_or(&Value::Null)),
        }));
    }
    out
}

pub fn merge_pipeline_nodes(data: &Value, rows: &mut [Value]) {
    let envelope = data.get("data").and_then(|data| record(data));
    let project = envelope.and_then(|project| record(project.get("project").unwrap_or(&Value::Null)));
    let merge_requests = project.and_then(|project| record(project.get("mergeRequests").unwrap_or(&Value::Null)));
    let nodes = match merge_requests.and_then(|merge_requests| merge_requests.get("nodes")).and_then(Value::as_array) {
        Some(nodes) => nodes.clone(),
        None => return,
    };
    for node in nodes {
        let node = match record(&node) {
            Some(node) => node,
            None => continue,
        };
        let iid = match positive_int(node.get("iid").unwrap_or(&Value::Null)) {
            Some(iid) => iid,
            None => continue,
        };
        let row = match rows.iter_mut().find(|row| row.get("iid").and_then(Value::as_i64) == Some(iid)) {
            Some(row) => row,
            None => continue,
        };
        let pipeline = match record(node.get("headPipeline").unwrap_or(&Value::Null)) {
            Some(pipeline) => pipeline,
            None => continue,
        };
        if row.get("pipelineStatus").is_none() || row["pipelineStatus"].is_null() {
            let status = pipeline
                .get("status")
                .and_then(Value::as_str)
                .filter(|status| !status.is_empty())
                .map(|status| status.to_lowercase());
            row["pipelineStatus"] = json!(status);
        }
        if row.get("pipelineId").is_none() || row["pipelineId"].is_null() {
            row["pipelineId"] = json!(pipeline_id_from_gid(pipeline.get("id").unwrap_or(&Value::Null)));
        }
        if nodes_of(pipeline.get("stages").unwrap_or(&Value::Null)).is_some() {
            row["stages"] = Value::Array(parse_ci_stages(pipeline.get("stages").unwrap_or(&Value::Null)));
        }
    }
}

pub fn parse_mr_notes(data: &Value) -> Option<Vec<Value>> {
    let discussions = data.as_array()?;
    let mut comments = Vec::new();
    for entry in discussions {
        let discussion = match record(entry) {
            Some(discussion) => discussion,
            None => continue,
        };
        let notes = match discussion.get("notes").and_then(Value::as_array) {
            Some(notes) => notes.clone(),
            None => continue,
        };
        let discussion_id = text(discussion.get("id").unwrap_or(&Value::Null)).to_string();
        for raw in notes {
            let note = match record(&raw) {
                Some(note) => note,
                None => continue,
            };
            if note.get("system").and_then(Value::as_bool).unwrap_or(false) {
                continue;
            }
            let body = text(note.get("body").unwrap_or(&Value::Null)).trim();
            if body.is_empty() {
                continue;
            }
            let note_id = {
                let direct = text(note.get("id").unwrap_or(&Value::Null));
                if !direct.is_empty() {
                    direct.to_string()
                } else {
                    positive_int(note.get("id").unwrap_or(&Value::Null))
                        .map_or(String::new(), |id| id.to_string())
                }
            };
            let position = record(note.get("position").unwrap_or(&Value::Null));
            let file = position.and_then(|position| {
                let path = text(position.get("new_path").unwrap_or(&Value::Null));
                if !path.is_empty() {
                    Some(path.to_string())
                } else {
                    let old = text(position.get("old_path").unwrap_or(&Value::Null));
                    if old.is_empty() {
                        None
                    } else {
                        Some(old.to_string())
                    }
                }
            });
            let line = position.and_then(|position| {
                positive_int(position.get("new_line").unwrap_or(&Value::Null))
                    .or_else(|| positive_int(position.get("old_line").unwrap_or(&Value::Null)))
            });
            let id = if !discussion_id.is_empty() || !note_id.is_empty() {
                format!("{discussion_id}:{note_id}")
            } else {
                format!("note-{}", comments.len())
            };
            comments.push(json!({
                "id": id,
                "author": author_of(note.get("author").unwrap_or(&Value::Null)),
                "body": body,
                "file": file,
                "line": line,
            }));
        }
    }
    Some(comments)
}

pub fn parse_mr_detail(data: &Value) -> Option<Value> {
    let row = record(data)?;
    let iid = positive_int(row.get("iid")?)?;
    let head = pipeline_of(row.get("head_pipeline").unwrap_or(&Value::Null), true);
    let pipeline = if head.status.is_some() || head.id.is_some() {
        head
    } else {
        pipeline_of(row.get("pipeline").unwrap_or(&Value::Null), true)
    };
    Some(json!({
        "iid": iid,
        "title": text(row.get("title").unwrap_or(&Value::Null)),
        "description": text(row.get("description").unwrap_or(&Value::Null)),
        "author": author_of(row.get("author").unwrap_or(&Value::Null)),
        "sourceBranch": text(row.get("source_branch").unwrap_or(&Value::Null)),
        "targetBranch": text(row.get("target_branch").unwrap_or(&Value::Null)),
        "state": text(row.get("state").unwrap_or(&Value::Null)),
        "draft": row.get("draft").and_then(Value::as_bool).unwrap_or(false),
        "webUrl": text(row.get("web_url").unwrap_or(&Value::Null)),
        "pipelineStatus": pipeline.status,
        "pipelineId": pipeline.id,
        "pipelineRef": pipeline.reference,
        "mergeWhenPipelineSucceeds": row.get("merge_when_pipeline_succeeds").and_then(Value::as_bool).unwrap_or(false),
    }))
}

pub fn parse_merge_outcome(data: &Value) -> Option<(bool, Option<String>)> {
    let row = record(data)?;
    positive_int(row.get("iid")?)?;
    let head = pipeline_of(row.get("head_pipeline").unwrap_or(&Value::Null), false);
    let pipeline = if head.status.is_some() || head.id.is_some() {
        head
    } else {
        pipeline_of(row.get("pipeline").unwrap_or(&Value::Null), false)
    };
    Some((text(row.get("state").unwrap_or(&Value::Null)) == "merged", pipeline.status))
}

pub fn parse_repo_default_branch(data: &Value) -> Option<String> {
    let row = record(data)?;
    let branch = text(row.get("default_branch").unwrap_or(&Value::Null)).trim();
    if branch.is_empty() {
        None
    } else {
        Some(branch.to_string())
    }
}

fn iid_from_json_text(text: &str) -> Option<i64> {
    let value: Value = serde_json::from_str(text).ok()?;
    let row = record(&value)?;
    positive_int(row.get("iid").unwrap_or(&Value::Null))
}

pub fn parse_created_mr_iid(stdout: &str) -> Option<i64> {
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(iid) = iid_from_json_text(trimmed) {
        return Some(iid);
    }
    if let (Some(start), Some(end)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if end > start {
            if let Some(iid) = iid_from_json_text(&trimmed[start..=end]) {
                return Some(iid);
            }
        }
    }
    if let Some(iid) = scan_digits(trimmed, "merge_requests/") {
        return Some(iid);
    }
    for (index, ch) in trimmed.char_indices() {
        if ch == '!' && (index == 0 || trimmed.as_bytes()[index - 1].is_ascii_whitespace()) {
            if let Some(iid) = scan_digits(&trimmed[index + 1..], "") {
                return Some(iid);
            }
        }
    }
    None
}

fn scan_digits(text: &str, prefix: &str) -> Option<i64> {
    let rest = text.find(prefix)?;
    let digits: String = text[rest + prefix.len()..]
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    if is_iid_text(&digits) {
        digits.parse().ok()
    } else {
        None
    }
}

pub fn project_path_from_ref(full: &Value) -> Option<String> {
    let full = full.as_str()?;
    let index = full.rfind('!')?;
    if index == 0 {
        return None;
    }
    let path = &full[..index];
    if path.is_empty() {
        None
    } else {
        Some(path.to_string())
    }
}

pub fn project_path_from_web_url(web_url: &Value) -> Option<String> {
    let web_url = web_url.as_str()?;
    let index = web_url.find("/-/merge_requests/")?;
    if index == 0 {
        return None;
    }
    let url = &web_url[..index];
    let after_scheme = match url.find("://") {
        Some(index) => &url[index + 3..],
        None => url,
    };
    let path = match after_scheme.find('/') {
        Some(index) => &after_scheme[index + 1..],
        None => "",
    };
    if path.is_empty() {
        None
    } else {
        Some(path.to_string())
    }
}

pub fn mr_project_path(raw: &Value) -> Option<String> {
    let rows = raw.as_array()?;
    for entry in rows {
        let row = match record(entry) {
            Some(row) => row,
            None => continue,
        };
        let references = record(row.get("references").unwrap_or(&Value::Null));
        let from_ref = references.and_then(|references| project_path_from_ref(references.get("full").unwrap_or(&Value::Null)));
        if from_ref.is_some() {
            return from_ref;
        }
        let from_url = project_path_from_web_url(row.get("web_url").unwrap_or(&Value::Null));
        if from_url.is_some() {
            return from_url;
        }
    }
    None
}

pub fn merge_request_pipeline_query(project_path: &str, iids: &[i64]) -> String {
    let escaped = project_path.replace('\\', "\\\\").replace('"', "\\\"");
    let list: Vec<String> = iids.iter().map(|iid| format!("\"{iid}\"")).collect();
    format!(
        "query {{ project(fullPath: \"{}\") {{ mergeRequests(iids: [{}]) {{ nodes {{ iid headPipeline {{ id status stages(first: 20) {{ nodes {{ name status jobs(first: 50) {{ nodes {{ name status }} }} }} }} }} }} }} }} }} }}",
        escaped,
        list.join(", ")
    )
}

pub fn mr_pipelines_query(project_path: &str, iid: i64) -> String {
    let escaped = project_path.replace('\\', "\\\\").replace('"', "\\\"");
    format!(
        "query {{ project(fullPath: \"{}\") {{ mergeRequest(iid: \"{}\") {{ pipelines(first: 20) {{ nodes {{ id status sha stages(first: 20) {{ nodes {{ name status jobs(first: 50) {{ nodes {{ name status }} }} }} }} }} }} }} }} }}",
        escaped,
        iid
    )
}

pub fn pipeline_get_args(id: i64) -> Vec<String> {
    vec!["ci".into(), "get".into(), "-p".into(), id.to_string(), "--with-job-details".into()]
}

pub fn job_trace_args(project_path: &str, job_id: i64) -> Vec<String> {
    vec!["api".into(), format!("projects/{}/jobs/{}/trace", percent_encode(project_path), job_id)]
}

pub fn job_artifacts_args(project_path: &str, job_id: i64) -> Vec<String> {
    vec!["api".into(), format!("projects/{}/jobs/{}/artifacts", percent_encode(project_path), job_id)]
}

pub fn retry_job_args(job_id: i64) -> Vec<String> {
    vec!["ci".into(), "retry".into(), job_id.to_string()]
}

pub fn cancel_job_args(job_id: i64) -> Vec<String> {
    vec!["ci".into(), "cancel".into(), "job".into(), job_id.to_string()]
}

pub fn cancel_pipeline_args(id: i64) -> Vec<String> {
    vec!["ci".into(), "cancel".into(), "pipeline".into(), id.to_string()]
}

pub fn trigger_job_args(job_id: i64) -> Vec<String> {
    vec!["ci".into(), "trigger".into(), job_id.to_string()]
}

fn percent_encode(path: &str) -> String {
    let mut out = String::new();
    for byte in path.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            _ => out.push_str(&format!("%{:02X}", byte)),
        }
    }
    out
}

pub fn view_mr_args(iid: i64) -> Vec<String> {
    vec!["mr".into(), "view".into(), iid.to_string()]
}

pub fn note_list_args(iid: i64) -> Vec<String> {
    vec!["mr".into(), "note".into(), "list".into(), iid.to_string()]
}

pub fn approve_mr_args(iid: i64) -> Vec<String> {
    vec!["mr".into(), "approve".into(), iid.to_string()]
}

pub fn checkout_mr_args(iid: i64) -> Vec<String> {
    vec!["mr".into(), "checkout".into(), iid.to_string()]
}

pub fn diff_mr_args(iid: i64) -> Vec<String> {
    vec!["mr".into(), "diff".into(), iid.to_string(), "--color".into(), "never".into()]
}

pub struct MergeOptions {
    pub squash: bool,
    pub remove_source_branch: bool,
    pub auto_merge: bool,
}

pub fn merge_mr_args(iid: i64, options: &MergeOptions) -> Vec<String> {
    if options.auto_merge {
        let mut args = vec![
            "api".to_string(),
            "--method".to_string(),
            "PUT".to_string(),
            format!("projects/:fullpath/merge_requests/{}/merge", iid),
            "--field".to_string(),
            "auto_merge=true".to_string(),
            "--field".to_string(),
            "merge_when_pipeline_succeeds=true".to_string(),
        ];
        if options.squash {
            args.push("--field".into());
            args.push("squash=true".into());
        }
        if options.remove_source_branch {
            args.push("--field".into());
            args.push("should_remove_source_branch=true".into());
        }
        return args;
    }
    let mut args = vec!["mr".to_string(), "merge".to_string(), iid.to_string(), "--yes".to_string()];
    if options.squash {
        args.push("--squash".into());
    }
    if options.remove_source_branch {
        args.push("--remove-source-branch".into());
    }
    args
}

pub fn cancel_auto_merge_args(iid: i64) -> Vec<String> {
    vec!["api".into(), "--method".into(), "POST".into(), format!("projects/:fullpath/merge_requests/{}/cancel_auto_merge", iid)]
}

pub fn cancel_auto_merge_legacy_args(iid: i64) -> Vec<String> {
    vec!["api".into(), "--method".into(), "POST".into(), format!("projects/:fullpath/merge_requests/{}/cancel_merge_when_pipeline_succeeds", iid)]
}

pub fn comment_mr_args(iid: i64, message: &str) -> Vec<String> {
    vec!["mr".into(), "note".into(), "create".into(), iid.to_string(), "-m".into(), message.to_string()]
}

pub fn repo_view_args() -> Vec<String> {
    vec!["repo".into(), "view".into()]
}

pub fn branch_arg(value: &str) -> Option<String> {
    let text = value.trim();
    if text.is_empty() || text.chars().count() > 255 {
        return None;
    }
    if text.starts_with('-') || text.contains('\0') || text.chars().any(char::is_whitespace) {
        return None;
    }
    Some(text.to_string())
}

pub struct CreateOptions {
    pub source_branch: String,
    pub target_branch: String,
    pub title: String,
    pub description: String,
    pub draft: bool,
}

pub fn parse_create_mr_options(value: &Value) -> Option<CreateOptions> {
    let row = record(value)?;
    let source_branch = branch_arg(row.get("sourceBranch")?.as_str()?)?;
    let target_branch = branch_arg(row.get("targetBranch")?.as_str()?)?;
    let title = row.get("title")?.as_str()?.trim();
    if title.is_empty() || title.chars().count() > 255 || title.contains('\r') || title.contains('\n') {
        return None;
    }
    let description = row.get("description")?.as_str()?;
    if description.chars().count() > 20_000 {
        return None;
    }
    let draft = row.get("draft")?.as_bool()?;
    Some(CreateOptions {
        source_branch,
        target_branch,
        title: title.to_string(),
        description: description.to_string(),
        draft,
    })
}

pub fn create_mr_args(options: &CreateOptions) -> Vec<String> {
    let mut args = vec![
        "mr".to_string(),
        "create".to_string(),
        "--yes".to_string(),
        "--source-branch".to_string(),
        options.source_branch.clone(),
        "--target-branch".to_string(),
        options.target_branch.clone(),
        "--title".to_string(),
        options.title.clone(),
        "--description".to_string(),
        options.description.clone(),
    ];
    if options.draft {
        args.push("--draft".into());
    }
    args.push("-F".into());
    args.push("json".into());
    args
}

pub const JOB_LOG_TAIL_BYTES: usize = 200 * 1024;

const ANSI_RE: &str = "\u{1B}(?:[@-Z\\-_]|\\[[0-?]*[ -/]*[@-~]|\\][^\u{7}]*(?:\u{7}|\u{1B}\\\\))";

pub fn strip_ansi(value: &str) -> String {
    let re = fancy_regex::Regex::new(ANSI_RE).expect("ansi regex");
    re.replace_all(value, "").into_owned()
}

pub fn tail_job_log(raw: &str, max_bytes: usize) -> (String, bool) {
    let clean = strip_ansi(raw);
    let bytes = clean.as_bytes();
    if bytes.len() <= max_bytes {
        return (clean, false);
    }
    let mut start = bytes.len() - max_bytes;
    while start < bytes.len() && bytes[start] & 0xC0 == 0x80 {
        start += 1;
    }
    (String::from_utf8_lossy(&bytes[start..]).into_owned(), true)
}

pub fn project_path_from_ci_url(url: &str) -> Option<String> {
    let rest = if let Some(rest) = url.strip_prefix("http://") {
        rest
    } else {
        url.strip_prefix("https://")?
    };
    let slash = rest.find('/')?;
    let pathname = decode_percent(&rest[slash..]);
    let mut index: Option<usize> = None;
    for marker in ["/-/pipelines", "/-/jobs"] {
        let mut from = 0;
        while let Some(found) = pathname[from..].find(marker) {
            let found = from + found;
            let tail = &pathname[found + marker.len()..];
            if tail.is_empty() || tail.starts_with('/') {
                index = Some(index.map_or(found, |previous: usize| previous.max(found)));
            }
            from = found + 1;
        }
    }
    let index = index?;
    if index < 1 {
        return None;
    }
    let path = &pathname[1..index];
    if path.is_empty() {
        return None;
    }
    if path.split('/').any(|part| part.is_empty() || part == "." || part == "..") {
        return None;
    }
    Some(path.to_string())
}

fn decode_percent(path: &str) -> String {
    let bytes = path.as_bytes();
    let mut out = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok();
            if let Some(byte) = hex.and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
                out.push(byte);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_pipeline_jobs(value: &Value) -> Option<Vec<Value>> {
    match value {
        Value::Null => Some(Vec::new()),
        Value::Array(jobs) => Some(
            jobs
                .iter()
                .filter_map(|job| {
                    let job = record(job)?;
                    let id = positive_int(job.get("id").unwrap_or(&Value::Null))?;
                    Some(json!({
                        "id": id,
                        "name": text(job.get("name").unwrap_or(&Value::Null)),
                        "stage": text(job.get("stage").unwrap_or(&Value::Null)),
                        "status": text(job.get("status").unwrap_or(&Value::Null)),
                    }))
                })
                .collect(),
        ),
        _ => None,
    }
}

pub fn parse_pipeline_detail(data: &Value) -> Option<Value> {
    let row = record(data)?;
    let id = positive_int(row.get("id")?)?;
    let jobs = parse_pipeline_jobs(row.get("jobs").unwrap_or(&Value::Null))?;
    let web_url = text(row.get("web_url").unwrap_or(&Value::Null));
    let sha = text(row.get("sha").unwrap_or(&Value::Null));
    Some(json!({
        "id": id,
        "status": text(row.get("status").unwrap_or(&Value::Null)),
        "ref": text(row.get("ref").unwrap_or(&Value::Null)),
        "sha": sha.chars().take(8).collect::<String>(),
        "webUrl": web_url,
        "projectPath": project_path_from_ci_url(web_url),
        "jobs": jobs,
    }))
}

pub fn legacy_glab_api_args(args: &[String]) -> Option<Vec<String>> {
    let borrowed: Vec<&str> = args.iter().map(String::as_str).collect();
    let fullpath = ":fullpath";
    match borrowed.as_slice() {
        ["mr", "list"] => Some(vec!["api".to_string(), format!("projects/{fullpath}/merge_requests?state=opened&per_page=30")]),
        ["ci", "list"] => Some(vec!["api".to_string(), format!("projects/{fullpath}/pipelines?per_page=30")]),
        ["mr", "view", id] if is_iid_text(id) => Some(vec!["api".to_string(), format!("projects/{fullpath}/merge_requests/{id}")]),
        ["mr", "note", "list", id] if is_iid_text(id) => Some(vec!["api".to_string(), format!("projects/{fullpath}/merge_requests/{id}/discussions?per_page=100")]),
        ["repo", "view"] => Some(vec!["api".to_string(), format!("projects/{fullpath}")]),
        _ => None,
    }
}

pub fn legacy_glab_pipeline_queries(args: &[String]) -> Option<(String, String)> {
    let borrowed: Vec<&str> = args.iter().map(String::as_str).collect();
    let [_, _, id_flag, id, tail_flag] = borrowed.as_slice() else { return None };
    if *id_flag != "-p" || *tail_flag != "--with-job-details" || !is_iid_text(id) {
        return None;
    }
    let fullpath = ":fullpath";
    Some((
        format!("projects/{fullpath}/pipelines/{id}"),
        format!("projects/{fullpath}/pipelines/{id}/jobs?per_page=100"),
    ))
}

const DIFF_GIT: &str = "diff --git ";
const GLAB_FILE_MARKERS: &[&str] = &["@@", "--- ", DIFF_GIT, "Binary files ", "GIT binary patch"];

fn glab_file_start(lines: &[&str], index: usize) -> bool {
    if !lines.get(index).is_some_and(|line| line.starts_with("--- ")) {
        return false;
    }
    if !lines.get(index + 1).is_some_and(|line| line.starts_with("+++ ")) {
        return false;
    }
    match lines.get(index + 2).copied() {
        None => true,
        Some("") => true,
        Some(line) => GLAB_FILE_MARKERS.iter().any(|marker| line.starts_with(marker)),
    }
}

fn read_quoted(text: &str, start: usize) -> Option<(String, usize)> {
    if text.as_bytes().get(start) != Some(&b'"') {
        return None;
    }
    let mut index = start + 1;
    let mut out = String::new();
    while index < text.len() {
        let ch = text[index..].chars().next()?;
        if ch == '\\' && index + 1 < text.len() {
            let next = text[index + 1..].chars().next()?;
            out.push(match next {
                'n' => '\n',
                't' => '\t',
                other => other,
            });
            index += 2;
            continue;
        }
        if ch == '"' {
            return Some((out, index + 1));
        }
        out.push(ch);
        index += ch.len_utf8();
    }
    None
}

fn header_paths(line: &str) -> Option<(String, String)> {
    let rest = &line[DIFF_GIT.len()..];
    if rest.starts_with('"') {
        let old_quoted = read_quoted(rest, 0)?;
        let trimmed = rest[old_quoted.1..].trim_start();
        let new_quoted = read_quoted(trimmed, 0)?;
        return Some((strip_ab(&old_quoted.0), strip_ab(&new_quoted.0)));
    }
    if !rest.starts_with("a/") {
        return None;
    }
    let split = rest.rfind(" b/")?;
    if split < 2 {
        return None;
    }
    Some((rest[2..split].to_string(), rest[split + 3..].to_string()))
}

fn unescape_git_path(raw: &str) -> String {
    if raw.len() >= 2 && raw.starts_with('"') && raw.ends_with('"') {
        let inner = &raw[1..raw.len() - 1];
        let mut out = String::new();
        let mut chars = inner.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch == '\\' {
                match chars.next() {
                    Some('\\') => out.push('\\'),
                    Some('"') => out.push('"'),
                    Some(other) => out.push(other),
                    None => out.push('\\'),
                }
            } else {
                out.push(ch);
            }
        }
        return out.replace("\\n", "\n").replace("\\t", "\t");
    }
    raw.to_string()
}

fn strip_ab(path: &str) -> String {
    if path == "/dev/null" {
        return path.to_string();
    }
    if path.starts_with("a/") || path.starts_with("b/") {
        return path[2..].to_string();
    }
    path.to_string()
}

fn meta_path(line: &str, prefix: &str, strip: bool) -> Option<String> {
    if !line.starts_with(prefix) {
        return None;
    }
    let path = unescape_git_path(line[prefix.len()..].trim());
    Some(if strip { strip_ab(&path) } else { path })
}

fn join_side(lines: &[&str], trailing_newline: bool) -> String {
    if lines.is_empty() {
        return String::new();
    }
    let body = lines.join("\n");
    if trailing_newline {
        format!("{body}\n")
    } else {
        body
    }
}

fn parse_diff_file(lines: &[&str]) -> Option<Value> {
    let first = lines.first().copied().unwrap_or("");
    let git_header = first.starts_with(DIFF_GIT);
    let header = if git_header { header_paths(first) } else { None };
    let mut old_path = header.as_ref().map_or("", |(old, _)| old.as_str()).to_string();
    let mut new_path = header.as_ref().map_or("", |(_, new)| new.as_str()).to_string();
    let mut binary = false;
    let mut in_hunk = false;
    let mut original: Vec<&str> = Vec::new();
    let mut modified: Vec<&str> = Vec::new();
    let mut original_nl = true;
    let mut modified_nl = true;
    let mut additions = 0usize;
    let mut deletions = 0usize;
    let mut last: Option<char> = None;
    for line in lines {
        if !in_hunk {
            let minus = meta_path(line, "--- ", git_header);
            let plus = meta_path(line, "+++ ", git_header);
            if let Some(path) = minus {
                old_path = path;
            } else if let Some(path) = plus {
                new_path = path;
            } else if line.starts_with("Binary files ") || line.starts_with("GIT binary patch") {
                binary = true;
            } else if line.starts_with("@@") {
                in_hunk = true;
            }
            continue;
        }
        if line.starts_with("@@") {
            continue;
        }
        if line.starts_with('\\') {
            if last == Some('o') || last == Some('b') {
                original_nl = false;
            }
            if last == Some('n') || last == Some('b') {
                modified_nl = false;
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix('+') {
            modified.push(rest);
            additions += 1;
            last = Some('n');
            continue;
        }
        if let Some(rest) = line.strip_prefix('-') {
            original.push(rest);
            deletions += 1;
            last = Some('o');
            continue;
        }
        if let Some(rest) = line.strip_prefix(' ') {
            original.push(rest);
            modified.push(rest);
            last = Some('b');
        }
    }
    let path = if new_path == "/dev/null" || new_path.is_empty() {
        old_path.clone()
    } else {
        new_path.clone()
    };
    let from = if old_path == "/dev/null" || old_path.is_empty() {
        path.clone()
    } else {
        old_path.clone()
    };
    if path.is_empty() || path == "/dev/null" {
        return None;
    }
    Some(json!({
        "path": path,
        "oldPath": from,
        "binary": binary,
        "original": if binary { String::new() } else { join_side(&original, original_nl) },
        "modified": if binary { String::new() } else { join_side(&modified, modified_nl) },
        "additions": additions,
        "deletions": deletions,
    }))
}

pub fn parse_unified_diff(text: &str) -> Vec<Value> {
    let lines: Vec<&str> = text.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect();
    let mut files = Vec::new();
    let mut index = 0;
    while index < lines.len() {
        let line = lines[index];
        let mut start = None;
        if line.starts_with(DIFF_GIT) {
            start = Some(index);
            index += 1;
            while index < lines.len() && !lines[index].starts_with(DIFF_GIT) {
                index += 1;
            }
        } else if glab_file_start(&lines, index) {
            start = Some(index);
            index += 2;
            while index < lines.len() && !glab_file_start(&lines, index) && !lines[index].starts_with(DIFF_GIT) {
                index += 1;
            }
        }
        let Some(start) = start else {
            index += 1;
            continue;
        };
        if let Some(file) = parse_diff_file(&lines[start..index]) {
            files.push(file);
        }
    }
    files
}