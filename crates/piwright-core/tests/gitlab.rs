use piwright_core::gitlab::invoke;
use piwright_core::gitlab::parse;
use piwright_core::gitlab::probe::{glab_auth_ok, glab_missing_lines};
use piwright_core::git::exec::{set_ssh_exec_override, ExecResult, SshExecHook, SshExecRequest};
use piwright_core::gitlab::service::{is_repo_rel, set_ssh_bytes_override, GLAB_NO_SSH};
use piwright_core::shell::ShellHost;
use std::sync::{Arc, Mutex};

static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn env_lock() -> std::sync::MutexGuard<'static, ()> {
    ENV_LOCK.lock().unwrap_or_else(|err| err.into_inner())
}

struct EnvVar(&'static str);

impl EnvVar {
    fn set(key: &'static str, value: impl AsRef<std::ffi::OsStr>) -> Self {
        std::env::set_var(key, value);
        Self(key)
    }
}

impl Drop for EnvVar {
    fn drop(&mut self) {
        std::env::remove_var(self.0);
    }
}

struct GitHookGuard;

impl Drop for GitHookGuard {
    fn drop(&mut self) {
        set_ssh_exec_override(None);
    }
}

struct BytesHookGuard;

impl Drop for BytesHookGuard {
    fn drop(&mut self) {
        set_ssh_bytes_override(None);
    }
}

struct DirShell(String);

impl ShellHost for DirShell {
    fn choose_directory(&self) -> Result<Option<String>, String> {
        Ok(Some(self.0.clone()))
    }
    fn choose_open_file(&self) -> Result<Option<String>, String> {
        Ok(None)
    }
    fn save_file(&self, _default_name: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
    fn open_external(&self, _url: &str) -> Result<(), String> {
        Ok(())
    }
    fn reveal(&self, _path: &str) -> Result<(), String> {
        Ok(())
    }
    fn exit_app(&self) {}
}
use piwright_core::rpc::frames::{ClientFrame, ServerFrame};
use serde_json::{json, Value};

fn frame(channel: &str, args: Value) -> ClientFrame {
    serde_json::from_value(json!({"t": "request", "id": 1, "channel": channel, "args": args})).expect("frame")
}

fn result(frame: ServerFrame) -> (bool, Option<Value>, Option<String>) {
    match frame {
        ServerFrame::Result { ok, value, error, .. } => (ok, value, error),
        other => panic!("unexpected frame: {other:?}"),
    }
}

fn empty_shell() -> piwright_core::gitlab::ShellSlot {
    std::sync::Arc::new(std::sync::RwLock::new(None))
}

#[test]
fn mr_list_rows_use_head_pipeline_and_fallback() {
    let raw = json!([
        {"iid": 1, "title": "One", "source_branch": "a", "target_branch": "b", "head_pipeline": {"id": 10, "status": "running"}},
        {"iid": 2, "title": "Two", "source_branch": "c", "target_branch": "d", "pipeline": {"status": "failed"}},
        {"title": "No iid"}
    ]);
    let rows = parse::parse_merge_request_list(&raw).expect("rows");
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["iid"], json!(1));
    assert_eq!(rows[0]["pipelineStatus"], json!("running"));
    assert_eq!(rows[0]["pipelineId"], json!(10));
    assert_eq!(rows[1]["pipelineStatus"], json!("failed"));
    assert_eq!(rows[1]["pipelineId"], Value::Null);
}

#[test]
fn mr_list_rows_require_array() {
    assert!(parse::parse_merge_request_list(&json!({"a": 1})).is_none());
}

#[test]
fn pipeline_rows_truncate_sha() {
    let raw = json!([{"id": 5, "status": "success", "ref": "main", "sha": "abcdef123456789"}]);
    let rows = parse::parse_pipeline_list(&raw).expect("rows");
    assert_eq!(rows[0]["sha"], json!("abcdef12"));
    assert_eq!(rows[0]["id"], json!(5));
}

#[test]
fn notes_skip_empty_and_system() {
    let raw = json!([
        {"id": "d1", "notes": [{"id": 1, "body": "hello", "system": false, "author": {"username": "u"}}]},
        {"id": "d2", "notes": [{"id": 2, "body": "  ", "system": false}]},
        {"id": "d3", "notes": [{"id": 3, "body": "sys", "system": true}]}
    ]);
    let notes = parse::parse_mr_notes(&raw).expect("notes");
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0]["id"], json!("d1:1"));
    assert_eq!(notes[0]["author"], json!("u"));
}

#[test]
fn note_ids_fallback_without_discussion() {
    let raw = json!([{"notes": [{"id": 7, "body": "x"}]}]);
    let notes = parse::parse_mr_notes(&raw).expect("notes");
    assert_eq!(notes[0]["id"], json!(":7"));
}

#[test]
fn merge_outcome_reads_state_and_pipeline() {
    let (merged, status) = parse::parse_merge_outcome(&json!({"iid": 1, "state": "merged", "head_pipeline": {"status": "success"}})).expect("outcome");
    assert!(merged);
    assert_eq!(status.as_deref(), Some("success"));
    let (merged, status) = parse::parse_merge_outcome(&json!({"iid": 1, "state": "opened"})).expect("outcome");
    assert!(!merged);
    assert_eq!(status, None);
    assert!(parse::parse_merge_outcome(&json!({"state": "merged"})).is_none());
}

#[test]
fn repo_default_branch_requires_string() {
    assert_eq!(parse::parse_repo_default_branch(&json!({"default_branch": "main"})).as_deref(), Some("main"));
    assert!(parse::parse_repo_default_branch(&json!({"default_branch": 1})).is_none());
}

#[test]
fn created_iid_from_json_and_url() {
    assert_eq!(parse::parse_created_mr_iid("{\"iid\": 5}"), Some(5));
    assert_eq!(parse::parse_created_mr_iid("created merge request !5\n"), Some(5));
    assert_eq!(parse::parse_created_mr_iid("https://gitlab.com/group/proj/-/merge_requests/7"), Some(7));
    assert_eq!(parse::parse_created_mr_iid("no id here"), None);
}

#[test]
fn project_paths_from_refs() {
    assert_eq!(parse::project_path_from_ref(&json!("group/proj!1")).as_deref(), Some("group/proj"));
    assert!(parse::project_path_from_ref(&json!("refs/heads/main")).is_none());
    assert_eq!(
        parse::project_path_from_web_url(&json!("https://gitlab.com/group/proj/-/merge_requests/3")).as_deref(),
        Some("group/proj")
    );
    assert_eq!(
        parse::project_path_from_ci_url("https://gitlab.com/group/proj/-/pipelines/9").as_deref(),
        Some("group/proj")
    );
}

#[test]
fn legacy_args_for_fallbacks() {
    let api = parse::legacy_glab_api_args(&["mr".to_string(), "list".to_string()]).expect("api");
    assert_eq!(api[1], "projects/:fullpath/merge_requests?state=opened&per_page=30");
    assert!(parse::legacy_glab_api_args(&["mr".to_string(), "checkout".to_string(), "1".to_string()]).is_none());
    let (header, jobs) = parse::legacy_glab_pipeline_queries(&[
        "ci".to_string(),
        "get".to_string(),
        "-p".to_string(),
        "42".to_string(),
        "--with-job-details".to_string(),
    ])
    .expect("pair");
    assert_eq!(header, "projects/:fullpath/pipelines/42");
    assert_eq!(jobs, "projects/:fullpath/pipelines/42/jobs?per_page=100");
    assert!(parse::legacy_glab_pipeline_queries(&[
        "ci".to_string(),
        "get".to_string(),
        "-p".to_string(),
        "0".to_string(),
        "--with-job-details".to_string(),
    ])
    .is_none());
}

#[test]
fn diff_parses_both_styles() {
    let git = "diff --git a/x.txt b/x.txt\nindex 1..2 100644\n--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-old\n+new\n";
    let files = parse::parse_unified_diff(git);
    assert_eq!(files.len(), 1);
    assert_eq!(files[0]["path"], json!("x.txt"));

    let glab = "--- a/old.txt\n+++ b/new.txt\n@@ -1 +1 @@\n-x\n+y\n";
    let files = parse::parse_unified_diff(glab);
    assert_eq!(files.len(), 1);
    assert_eq!(files[0]["path"], json!("b/new.txt"));

    let binary = "diff --git a/bin.bin b/bin.bin\nnew file mode 100644\nBinary files differ\n";
    let files = parse::parse_unified_diff(binary);
    assert_eq!(files.len(), 1);
    assert_eq!(files[0]["path"], json!("bin.bin"));
}

#[test]
fn strip_ansi_and_tail() {
    assert_eq!(parse::strip_ansi("\u{1b}[31mred\u{1b}[0m"), "red");
    let long = "a".repeat(200 * 1024 + 10);
    let (text, truncated) = parse::tail_job_log(&long, parse::JOB_LOG_TAIL_BYTES);
    assert!(truncated);
    assert_eq!(text.len(), parse::JOB_LOG_TAIL_BYTES);
}

#[test]
fn worst_status_prefers_failures() {
    assert_eq!(parse::worst_status(&["success".to_string(), "failed".to_string()]), "failed");
    assert_eq!(parse::worst_status(&["success".to_string(), "created".to_string()]), "created");
}

#[test]
fn merge_pipeline_nodes_fill_stages() {
    let mut items = vec![json!({"iid": 1, "stages": []})];
    let payload = json!({
        "data": {
            "project": {
                "mergeRequests": {
                    "nodes": [
                        {
                            "iid": 1,
                            "headPipeline": {
                                "id": "gid://gitlab/Ci::Pipeline/10",
                                "stages": {"nodes": [{"name": "test", "status": "success"}]}
                            }
                        }
                    ]
                }
            }
        }
    });
    parse::merge_pipeline_nodes(&payload, &mut items);
    assert_eq!(items[0]["stages"].as_array().map(Vec::len), Some(1));
}

#[test]
fn create_options_require_all_fields() {
    let ok = json!({"sourceBranch": "a", "targetBranch": "b", "title": "t", "description": "d", "draft": false});
    assert!(parse::parse_create_mr_options(&ok).is_some());
    let mut missing = ok.as_object().expect("obj").clone();
    missing.remove("draft");
    assert!(parse::parse_create_mr_options(&Value::Object(missing)).is_none());
}

#[test]
fn repo_rel_validation() {
    assert!(is_repo_rel("repo"));
    assert!(is_repo_rel("my-repo_1"));
    assert!(!is_repo_rel("a/b"));
    assert!(!is_repo_rel(".."));
    assert!(!is_repo_rel(""));
    assert!(!is_repo_rel(&"x".repeat(129)));
}

#[test]
fn probe_strings() {
    assert!(glab_auth_ok("{\"hosts\": [{\"state\": \"success\"}]}", 0, ""));
    assert!(glab_auth_ok("You are not logged in", 1, "not authenticated") == false);
    let lines = glab_missing_lines("win32");
    assert_eq!(lines[0]["kind"], json!("text"));
    assert!(lines.iter().any(|line| line["text"] == json!("winget install glab.glab")));
}

#[tokio::test]
async fn invalid_project_is_reported() {
    let (ok, value, error) = result(invoke(&frame("gitlab:mr-list", json!(["not-an-entry"])), empty_shell()).await);
    assert!(ok);
    assert_eq!(error, None);
    let value = value.expect("value");
    assert_eq!(value["ok"], json!(false));
    assert_eq!(value["error"], json!("Invalid project."));
    assert_eq!(value["items"], json!([]));
}

#[tokio::test]
async fn invalid_repo_is_reported() {
    let (ok, value, error) = result(
        invoke(&frame("gitlab:mr-list", json!([{"kind": "native", "dir": "/tmp/p"}, "a/b"])), empty_shell()).await,
    );
    assert!(ok);
    assert_eq!(error, None);
    let value = value.expect("value");
    assert_eq!(value["ok"], json!(false));
    assert_eq!(value["error"], json!("Invalid repository."));
    assert_eq!(value["items"], json!([]));
}

#[tokio::test]
async fn invalid_iid_is_reported() {
    let (ok, value, error) = result(
        invoke(&frame("gitlab:mr-view", json!([{"kind": "native", "dir": "/tmp/p"}, "01", null])), empty_shell()).await,
    );
    assert!(ok);
    assert_eq!(error, None);
    let value = value.expect("value");
    assert_eq!(value["ok"], json!(false));
    assert_eq!(value["error"], json!("Invalid request."));
    assert_eq!(value["detail"], Value::Null);
}

#[tokio::test]
async fn invalid_merge_options_are_reported() {
    let (ok, value, error) = result(
        invoke(&frame("gitlab:mr-merge", json!([{"kind": "native", "dir": "/tmp/p"}, 1, {"squash": true}, null])), empty_shell()).await,
    );
    assert!(ok);
    assert_eq!(error, None);
    let value = value.expect("value");
    assert_eq!(value["ok"], json!(false));
    assert_eq!(value["error"], json!("Invalid request."));
}

#[tokio::test]
async fn ssh_project_returns_ssh_error() {
    let _lock = env_lock();
    let dir = std::env::temp_dir().join(format!("pwr-gitlab-ssh-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("dir");
    let _user = EnvVar::set("PIWRIGHT_RUST_USER_DATA", &dir);
    let (ok, value, error) = result(
        invoke(&frame("gitlab:mr-list", json!([{"kind": "ssh", "serverId": "s", "dir": "/tmp/p"}])), empty_shell()).await,
    );
    assert!(ok);
    assert_eq!(error, None);
    let value = value.expect("value");
    assert_eq!(value["ok"], json!(false));
    assert_eq!(value["error"], json!(GLAB_NO_SSH));
    assert_eq!(value["items"], json!([]));
}

#[tokio::test]
async fn ssh_action_returns_ssh_error() {
    let _lock = env_lock();
    let dir = std::env::temp_dir().join(format!("pwr-gitlab-ssh-act-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("dir");
    let _user = EnvVar::set("PIWRIGHT_RUST_USER_DATA", &dir);
    let (ok, value, error) = result(
        invoke(&frame("gitlab:mr-approve", json!([{"kind": "ssh", "serverId": "s", "dir": "/tmp/p"}, 1, null])), empty_shell()).await,
    );
    assert!(ok);
    assert_eq!(error, None);
    let value = value.expect("value");
    assert_eq!(value["ok"], json!(false));
    assert_eq!(value["error"], json!(GLAB_NO_SSH));
    assert_eq!(value["stdout"], json!(""));
    assert_eq!(value["stderr"], json!(GLAB_NO_SSH));
}

#[tokio::test]
async fn checkout_and_diff_are_gated() {
    let _lock = env_lock();
    let dir = std::env::temp_dir().join(format!("pwr-gitlab-gate-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).expect("dir");
    let _user = EnvVar::set("PIWRIGHT_RUST_USER_DATA", &dir);
    let (ok, value, error) = result(
        invoke(&frame("gitlab:mr-checkout", json!([{"kind": "native", "dir": "/tmp/p"}, 1, null])), empty_shell()).await,
    );
    assert!(ok);
    assert_eq!(error, None);
    let value = value.expect("value");
    assert_eq!(value["ok"], json!(false));
    assert_eq!(value["error"], json!("Checkout and diff are disabled."));
    let (_, value, error) = result(
        invoke(&frame("gitlab:mr-diff", json!([{"kind": "native", "dir": "/tmp/p"}, 1, null])), empty_shell()).await,
    );
    assert_eq!(error, None);
    let value = value.expect("value");
    assert_eq!(value["ok"], json!(false));
    assert_eq!(value["error"], json!("Checkout and diff are disabled."));
}

#[tokio::test]
async fn probe_invalid_entry_and_ssh() {
    let (ok, value, error) = result(invoke(&frame("gitlab:probe", json!([{"kind": "bogus", "dir": "/tmp/p"}])), empty_shell()).await);
    assert!(ok);
    assert_eq!(error, None);
    let value = value.expect("value");
    assert_eq!(value["ok"], json!(false));
    assert_eq!(value["error"], json!("Invalid project."));
    assert_eq!(value["installed"], Value::Null);

    let _lock = env_lock();
    let dir = std::env::temp_dir().join(format!("pwr-gitlab-probe-ssh-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("dir");
    let _user = EnvVar::set("PIWRIGHT_RUST_USER_DATA", &dir);
    let (ok, value, error) = result(
        invoke(&frame("gitlab:probe", json!([{"kind": "ssh", "serverId": "s", "dir": "/tmp/p"}])), empty_shell()).await,
    );
    assert!(ok);
    assert_eq!(error, None);
    let value = value.expect("value");
    assert_eq!(value["ok"], json!(false));
    assert_eq!(value["error"], json!(GLAB_NO_SSH));
}

#[tokio::test]
async fn unknown_channel_is_not_ported() {
    let frame = frame("gitlab:nope", json!([]));
    let (ok, value, error) = result(invoke(&frame, empty_shell()).await);
    assert!(ok);
    assert_eq!(error, None);
    let value = value.expect("value");
    assert_eq!(value["ok"], json!(false));
    assert_eq!(value["error"], json!("not_ported"));
}

#[tokio::test]
async fn configured_ssh_server_runs_glab_on_host() {
    let _lock = env_lock();
    let dir = std::env::temp_dir().join(format!("pwr-gitlab-ssh-known-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("dir");
    std::fs::write(dir.join("settings.json"), r#"{"sshServers":[{"id":"s"}]}"#).expect("settings");
    let _user = EnvVar::set("PIWRIGHT_RUST_USER_DATA", &dir);
    let missing = std::env::temp_dir().join(format!("pwr-no-glab-ssh-{}", std::process::id()));
    let _bin = EnvVar::set("PIWRIGHT_GLAB_BIN", &missing);
    let args = json!([{"kind": "ssh", "serverId": "s", "dir": "/tmp/p"}, 4, null]);
    let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let hook_seen = Arc::clone(&seen);
    let hook: SshExecHook = Arc::new(move |request: SshExecRequest| {
        let seen = Arc::clone(&hook_seen);
        Box::pin(async move {
            seen.lock().unwrap().push(request.argv.first().cloned().unwrap_or_default());
            ExecResult { code: 7, stdout: "OUT".to_string(), stderr: "ERR".to_string() }
        })
    });
    set_ssh_exec_override(Some(hook));
    let _guard = GitHookGuard;
    let (ok, value, error) = result(invoke(&frame("gitlab:ci-retry", args), empty_shell()).await);
    assert!(ok);
    assert_eq!(error, None);
    let value = value.expect("value");
    assert_eq!(value["ok"], json!(false));
    assert_eq!(value["error"], json!("ERR"));
    assert_eq!(value["stdout"], json!("OUT"));
    assert_eq!(value["stderr"], json!("ERR"));
    assert!(!value.to_string().contains("SSH glab is not ported"));
    assert_eq!(*seen.lock().unwrap(), vec!["glab".to_string()]);
}

#[tokio::test]
async fn ssh_artifacts_keep_raw_bytes_and_clean_failures() {
    let _lock = env_lock();
    let dir = std::env::temp_dir().join(format!("pwr-gitlab-ssh-artifacts-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("dir");
    std::fs::write(dir.join("settings.json"), r#"{"sshServers":[{"id":"s"}]}"#).expect("settings");
    let _user = EnvVar::set("PIWRIGHT_RUST_USER_DATA", &dir);
    let shell: piwright_core::gitlab::ShellSlot =
        Arc::new(std::sync::RwLock::new(Some(Arc::new(DirShell(dir.to_string_lossy().into_owned())))));
    let text_hook: SshExecHook = Arc::new(|request: SshExecRequest| {
        Box::pin(async move {
            if request.argv.iter().any(|arg| arg == "ci") && request.argv.iter().any(|arg| arg == "get") {
                return ExecResult {
                    code: 0,
                    stdout: r#"{"id":5,"status":"success","web_url":"https://gitlab.example/group/proj/-/pipelines/5","jobs":[]}"#.to_string(),
                    stderr: String::new(),
                };
            }
            ExecResult { code: 1, stdout: String::new(), stderr: String::new() }
        })
    });
    set_ssh_exec_override(Some(text_hook));
    let _text_guard = GitHookGuard;
    let project = json!({"kind": "ssh", "serverId": "s", "dir": "/tmp/p"});
    let args = json!([project, 5, 9, null]);
    let ok_bytes: piwright_core::gitlab::service::SshBytesHook = Arc::new(|_request: SshExecRequest| {
        Box::pin(async move { (0, vec![0x50u8, 0x4b, 0x03, 0x04, 0xff, 0xfe], String::new()) })
    });
    set_ssh_bytes_override(Some(ok_bytes));
    let _bytes_guard = BytesHookGuard;
    let dest = dir.join("job-9-artifacts.zip");
    let (ok, value, error) = result(invoke(&frame("gitlab:ci-artifacts", args.clone()), shell.clone()).await);
    assert!(ok);
    assert_eq!(error, None);
    let value = value.expect("value");
    assert_eq!(value["ok"], json!(true), "{value}");
    assert_eq!(value["canceled"], json!(false));
    assert_eq!(value["path"], json!(dest.to_string_lossy()));
    assert_eq!(std::fs::read(&dest).expect("zip bytes"), vec![0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe]);
    let fail_bytes: piwright_core::gitlab::service::SshBytesHook = Arc::new(|_request: SshExecRequest| {
        Box::pin(async move { (2, Vec::new(), "nope".to_string()) })
    });
    set_ssh_bytes_override(Some(fail_bytes));
    let (ok, value, error) = result(invoke(&frame("gitlab:ci-artifacts", args), shell).await);
    assert!(ok);
    assert_eq!(error, None);
    let value = value.expect("value");
    assert_eq!(value["ok"], json!(false));
    assert_eq!(value["canceled"], json!(false));
    assert_eq!(value["path"], json!(Value::Null));
    assert!(value["error"].as_str().unwrap_or_default().contains("nope"), "{value}");
    assert!(!dest.exists());
}

#[tokio::test]
async fn missing_glab_probe_stays_up() {
    let _lock = env_lock();
    let missing = std::env::temp_dir().join(format!("pwr-no-glab-{}-{}", std::process::id(), line!()));
    let _bin = EnvVar::set("PIWRIGHT_GLAB_BIN", &missing);
    let (ok, value, error) = result(invoke(&frame("gitlab:probe", json!([null])), empty_shell()).await);
    assert!(ok);
    assert_eq!(error, None);
    let value = value.expect("value");
    assert_eq!(value["ok"], json!(false));
    assert_eq!(value["installed"], json!(false));
    assert_eq!(value["lines"][0]["text"], json!("glab was not found in PATH. PiWright does not install it."));
    let (ok, value, error) = result(invoke(&frame("gitlab:mr-list", json!(["nope"])), empty_shell()).await);
    assert!(ok);
    assert_eq!(error, None);
    assert_eq!(value.expect("value")["error"], json!("Invalid project."));
}

#[tokio::test]
async fn fake_glab_lists_mrs_and_runs_ci_actions() {
    let _lock = env_lock();
    let dir = std::env::temp_dir().join(format!("pwr-fake-glab-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("dir");
    let src = dir.join("fake.rs");
    let exe = dir.join("glab.exe");
    let log = dir.join("log.txt");
    std::fs::write(&src, FAKE_GLAB).expect("src");
    let rustc = rustc_bin();
    let status = std::process::Command::new(&rustc)
        .arg(&src)
        .arg("-o")
        .arg(&exe)
        .status()
        .expect("rustc");
    assert!(status.success(), "rustc {}", rustc.display());
    let _bin = EnvVar::set("PIWRIGHT_GLAB_BIN", &exe);
    let _log = EnvVar::set("PIWRIGHT_FAKE_GLAB_LOG", &log);
    let project = json!({"kind": "native", "dir": dir});
    let (ok, value, error) = result(invoke(&frame("gitlab:mr-list", json!([project.clone(), null])), empty_shell()).await);
    assert!(ok);
    assert_eq!(error, None);
    let value = value.expect("value");
    assert_eq!(value["ok"], json!(true), "{value}");
    assert_eq!(value["items"][0]["iid"], json!(7));
    assert_eq!(value["items"][0]["title"], json!("T"));
    let (ok, value, error) = result(invoke(&frame("gitlab:ci-retry", json!([project.clone(), 9, null])), empty_shell()).await);
    assert!(ok);
    assert_eq!(error, None);
    let value = value.expect("value");
    assert_eq!(value["ok"], json!(true), "{value}");
    assert_eq!(value["stdout"], json!("retried\n"));
    let (ok, value, error) = result(invoke(&frame("gitlab:ci-cancel-job", json!([project, 4, null])), empty_shell()).await);
    assert!(ok);
    assert_eq!(error, None);
    let value = value.expect("value");
    assert_eq!(value["ok"], json!(true), "{value}");
    let log_text = std::fs::read_to_string(&log).expect("log");
    assert!(log_text.contains("mr list -F json"), "{log_text}");
    assert!(log_text.contains("ci retry 9"), "{log_text}");
    assert!(log_text.contains("ci cancel job 4"), "{log_text}");
}

#[test]
fn parse_wsl_glab_path_picks_first_line_with_glab_and_ignores_noise() {
    let stdout = "banner noise\n\n  /home/dev/.local/bin/glab  \n/usr/bin/glab\n";
    assert_eq!(
        piwright_core::gitlab::service::parse_wsl_glab_path(stdout).as_deref(),
        Some("/home/dev/.local/bin/glab")
    );
    assert_eq!(piwright_core::gitlab::service::parse_wsl_glab_path("only noise\n"), None);
}

const FAKE_GLAB_REPO_VIEW: &str = r#"
fn main() {
    let joined = std::env::args().skip(1).collect::<Vec<_>>().join(" ");
    if let Ok(path) = std::env::var("PIWRIGHT_FAKE_GLAB_LOG") {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new().create(true).append(true).open(path).unwrap();
        let _ = writeln!(file, "{joined}");
    }
    if joined.starts_with("mr list") {
        println!("[{{\"iid\":7,\"title\":\"T\",\"source_branch\":\"s\",\"target_branch\":\"main\"}}]");
    } else if joined.starts_with("repo view") {
        println!("{{\"path_with_namespace\":\"g/p\"}}");
    } else if joined.starts_with("api graphql") {
        println!("{{}}");
    } else {
        eprintln!("unexpected {joined}");
        std::process::exit(2);
    }
}
"#;

#[tokio::test]
async fn mr_list_caches_repo_view_project_path() {
    let _lock = env_lock();
    let dir = std::env::temp_dir().join(format!("pwr-gitlab-path-cache-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("dir");
    let src = dir.join("fake.rs");
    let exe = dir.join("glab.exe");
    let log = dir.join("log.txt");
    std::fs::write(&src, FAKE_GLAB_REPO_VIEW).expect("src");
    let status = std::process::Command::new(rustc_bin())
        .arg(&src)
        .arg("-o")
        .arg(&exe)
        .status()
        .expect("rustc");
    assert!(status.success(), "rustc");
    let _bin = EnvVar::set("PIWRIGHT_GLAB_BIN", &exe);
    let _log = EnvVar::set("PIWRIGHT_FAKE_GLAB_LOG", &log);
    let project = json!({"kind": "native", "dir": dir});
    for _ in 0..2 {
        let (ok, value, error) =
            result(invoke(&frame("gitlab:mr-list", json!([project.clone(), null])), empty_shell()).await);
        assert!(ok);
        assert_eq!(error, None);
        let value = value.expect("value");
        assert_eq!(value["ok"], json!(true), "{value}");
        assert_eq!(value["items"][0]["iid"], json!(7));
    }
    let log_text = std::fs::read_to_string(&log).expect("log");
    assert_eq!(log_text.matches("repo view").count(), 1, "{log_text}");
}

fn rustc_bin() -> std::path::PathBuf {
    if let Ok(cargo) = std::env::var("CARGO") {
        let sibling = std::path::Path::new(&cargo).parent().unwrap().join("rustc.exe");
        if sibling.exists() {
            return sibling;
        }
    }
    std::path::PathBuf::from("rustc")
}

const FAKE_GLAB: &str = r#"
fn main() {
    let joined = std::env::args().skip(1).collect::<Vec<_>>().join(" ");
    if let Ok(path) = std::env::var("PIWRIGHT_FAKE_GLAB_LOG") {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new().create(true).append(true).open(path).unwrap();
        let _ = writeln!(file, "{joined}");
    }
    if joined.starts_with("mr list") {
        println!("[{{\"iid\":7,\"title\":\"T\",\"source_branch\":\"s\",\"target_branch\":\"main\",\"references\":{{\"full\":\"g/p!7\"}}}}]");
    } else if joined.starts_with("ci retry") {
        println!("retried");
    } else if joined.starts_with("ci cancel job") {
        println!("canceled");
    } else if joined.starts_with("api graphql") {
        println!("{{}}");
    } else {
        eprintln!("unexpected {joined}");
        std::process::exit(2);
    }
}
"#;
#[allow(clippy::await_holding_lock)]
mod agent {
    use super::*;


fn encode_body(body: &Value) -> String {
    use base64::Engine;
    format!("{}{}", piwright_core::gitlab::agent::GITLAB_AGENT_PREFIX, base64::engine::general_purpose::STANDARD.encode(body.to_string()))
}

fn project_from(entry: Value) -> piwright_core::git::exec::Project {
    piwright_core::gitlab::project_entry(&entry).expect("project")
}

fn build_fake_glab(dir: &std::path::Path, source: &str) -> std::path::PathBuf {
    let src = dir.join("fake_agent.rs");
    let exe = dir.join("glab_agent.exe");
    std::fs::write(&src, source).expect("src");
    let status = std::process::Command::new(rustc_bin()).arg(&src).arg("-o").arg(&exe).status().expect("rustc");
    assert!(status.success(), "rustc");
    exe
}

const FAKE_GLAB_AGENT: &str = r#"
fn main() {
    let joined = std::env::args().skip(1).collect::<Vec<_>>().join(" ");
    if joined.starts_with("mr list") {
        println!("{}", "[{\"iid\":7,\"title\":\"T\",\"source_branch\":\"s\",\"target_branch\":\"main\"}]");
    } else if joined.starts_with("mr view") {
        let mut description = String::new();
        for _ in 0..2001 { description.push('d'); }
        println!("{{\"iid\":7,\"title\":\"T\",\"description\":\"{}\",\"author\":{{\"username\":\"u\"}},\"source_branch\":\"s\",\"target_branch\":\"main\",\"state\":\"opened\",\"draft\":false,\"web_url\":\"https://g.example/g/p/-/merge_requests/7\"}}", description);
    } else if joined.starts_with("mr note list") {
        let mut out = String::from("[");
        for i in 0..25 {
            if i > 0 { out.push(','); }
            let mut body = String::new();
            for _ in 0..501 { body.push('n'); }
            out.push_str(&format!("{{\"id\":\"d{i}\",\"notes\":[{{\"id\":{i},\"body\":\"{}\",\"author\":{{\"username\":\"a\"}}}}]}}", body));
        }
        out.push(']');
        println!("{out}");
    } else if joined.starts_with("mr diff") {
        print!("{}", "p".repeat(200 * 1024 + 10));
    } else if joined.starts_with("api graphql") {
        println!("{{}}");
    } else if joined.starts_with("ci get") {
        println!("{}", "{\"id\":5,\"status\":\"success\",\"ref\":\"main\",\"sha\":\"abcdef1234\",\"web_url\":\"https://g.example/g/p/-/pipelines/5\",\"jobs\":[{\"id\":9,\"name\":\"build\",\"stage\":\"test\",\"status\":\"success\"}] }");
    } else if joined.starts_with("api projects") {
        print!("log line\n");
    } else {
        eprintln!("unexpected {joined}");
        std::process::exit(2);
    }
}
"#;

fn fake_glab_env(dir: &std::path::Path, source: &str) -> EnvVar {
    let exe = build_fake_glab(dir, source);
    EnvVar::set("PIWRIGHT_GLAB_BIN", &exe)
}

#[tokio::test]
async fn agent_decodes_title_and_lists_mrs() {
    let _lock = env_lock();
    let dir = std::env::temp_dir().join(format!("pwr-agent-list-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("dir");
    let _user = EnvVar::set("PIWRIGHT_RUST_USER_DATA", &dir);
    let _bin = fake_glab_env(&dir, FAKE_GLAB_AGENT);
    let project = project_from(json!({"kind": "native", "dir": dir}));
    let title = encode_body(&json!({"action": "mr_list"}));
    assert!(piwright_core::gitlab::agent::decode_title(&title).unwrap().is_some());
    let value = piwright_core::gitlab::agent::call(&project, &json!({"action": "mr_list"})).await;
    assert_eq!(value["ok"], json!(true), "{value}");
    assert_eq!(value["items"][0]["iid"], json!(7));
    assert_eq!(value["items"][0]["title"], json!("T"));
}

#[tokio::test]
async fn agent_mr_view_clips_description_and_limits_comments() {
    let _lock = env_lock();
    let dir = std::env::temp_dir().join(format!("pwr-agent-view-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("dir");
    let _user = EnvVar::set("PIWRIGHT_RUST_USER_DATA", &dir);
    let _bin = fake_glab_env(&dir, FAKE_GLAB_AGENT);
    let project = project_from(json!({"kind": "native", "dir": dir}));
    let value = piwright_core::gitlab::agent::call(&project, &json!({"action": "mr_view", "iid": 7})).await;
    assert_eq!(value["ok"], json!(true), "{value}");
    assert_eq!(value["description"].as_str().map(|text| text.chars().count()), Some(2000));
    let comments = value["comments"].as_array().expect("comments");
    assert_eq!(comments.len(), 20);
    assert_eq!(comments[0]["body"].as_str().map(|text| text.chars().count()), Some(500));
    assert!(value.get("commentsError").is_none());
    assert!(value.get("pipelines").is_none());
}

#[tokio::test]
async fn agent_mr_diff_caps_patch_tail() {
    let _lock = env_lock();
    let dir = std::env::temp_dir().join(format!("pwr-agent-diff-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("dir");
    std::fs::write(dir.join("settings.json"), r#"{"gitlabEnabled":true,"gitlabCheckoutDiff":true}"#).expect("settings");
    let _user = EnvVar::set("PIWRIGHT_RUST_USER_DATA", &dir);
    let _bin = fake_glab_env(&dir, FAKE_GLAB_AGENT);
    let project = project_from(json!({"kind": "native", "dir": dir}));
    let value = piwright_core::gitlab::agent::call(&project, &json!({"action": "mr_diff", "iid": 7})).await;
    assert_eq!(value["ok"], json!(true), "{value}");
    assert_eq!(value["truncated"], json!(true));
    assert_eq!(value["patch"].as_str().map(|text| text.len()), Some(200 * 1024));
}

#[tokio::test]
async fn agent_mr_diff_and_checkout_are_gated() {
    let _lock = env_lock();
    let dir = std::env::temp_dir().join(format!("pwr-agent-gate-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("dir");
    let _user = EnvVar::set("PIWRIGHT_RUST_USER_DATA", &dir);
    let project = project_from(json!({"kind": "native", "dir": dir}));
    let value = piwright_core::gitlab::agent::call(&project, &json!({"action": "mr_diff", "iid": 7})).await;
    assert_eq!(value, json!({"ok": false, "error": "Checkout and diff are disabled."}));
    let value = piwright_core::gitlab::agent::call(&project, &json!({"action": "mr_checkout", "iid": 7})).await;
    assert_eq!(value, json!({"ok": false, "error": "Checkout and diff are disabled."}));
}

#[tokio::test]
async fn agent_ci_log_returns_tail() {
    let _lock = env_lock();
    let dir = std::env::temp_dir().join(format!("pwr-agent-log-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("dir");
    let _user = EnvVar::set("PIWRIGHT_RUST_USER_DATA", &dir);
    let _bin = fake_glab_env(&dir, FAKE_GLAB_AGENT);
    let project = project_from(json!({"kind": "native", "dir": dir}));
    let value = piwright_core::gitlab::agent::call(&project, &json!({"action": "ci_log", "pipelineId": 5, "jobId": 9})).await;
    assert_eq!(value, json!({"ok": true, "text": "log line\n", "truncated": false}));
}

#[tokio::test]
async fn agent_ci_artifacts_rejects_outside_path() {
    let _lock = env_lock();
    let dir = std::env::temp_dir().join(format!("pwr-agent-artifacts-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("dir");
    let _user = EnvVar::set("PIWRIGHT_RUST_USER_DATA", &dir);
    let _bin = fake_glab_env(&dir, FAKE_GLAB_AGENT);
    let project = project_from(json!({"kind": "native", "dir": dir}));
    let value = piwright_core::gitlab::agent::call(
        &project,
        &json!({"action": "ci_artifacts", "pipelineId": 5, "jobId": 9, "dest": "../outside"}),
    )
    .await;
    assert_eq!(value, json!({"ok": false, "error": "Path is outside the project."}));
}

#[tokio::test]
async fn agent_rejects_unknown_action_and_bad_body() {
    let _lock = env_lock();
    let dir = std::env::temp_dir().join(format!("pwr-agent-unknown-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("dir");
    let _user = EnvVar::set("PIWRIGHT_RUST_USER_DATA", &dir);
    let project = project_from(json!({"kind": "native", "dir": dir}));
    let value = piwright_core::gitlab::agent::call(&project, &json!({"action": "bogus"})).await;
    assert_eq!(value, json!({"ok": false, "error": "Invalid request."}));
    let value = piwright_core::gitlab::agent::call(&project, &json!([])).await;
    assert_eq!(value, json!({"ok": false, "error": "Invalid request."}));
}

fn brace_balance(query: &str) -> (usize, usize) {
    let open = query.matches('{').count();
    let close = query.matches('}').count();
    (open, close)
}

#[test]
fn mr_pipelines_queries_have_balanced_braces() {
    let single = parse::mr_pipelines_query("overseer/core", 431);
    assert_eq!(brace_balance(&single), (9, 9), "single query: {single}");
    let list = parse::merge_request_pipeline_query("overseer/core", &[1, 2]);
    assert_eq!(brace_balance(&list), (9, 9), "list query: {list}");
}

}
