use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::Duration;

use serde_json::Value;
use tokio::process::Command;

use crate::git::exec::{
    run_ssh, ssh_exec_bytes, ssh_exec_command, wsl_cwd_for, wsl_distro, ExecResult, Project, SshExecRequest,
    NO_WSL_DISTRO,
};
use crate::pi::shell::bash_command;
use crate::pi::wsl::{build_wsl_spawn_args, build_wsl_spawn_args_plain};
use crate::win_spawn::hide_console;

use super::parse::{
    legacy_glab_api_args, legacy_glab_pipeline_queries, GLAB_UNEXPECTED_JSON,
};
use super::probe::glab_auth_hosts;

pub const GLAB_TIMEOUT: Duration = Duration::from_secs(30);
pub const ARTIFACT_TIMEOUT: Duration = Duration::from_secs(300);
pub const GLAB_NO_SSH: &str = "SSH server for this project is missing. Check settings.";
pub const INVALID_REPOSITORY: &str = "Invalid repository.";

pub type SshBytesHook =
    Arc<dyn Fn(SshExecRequest) -> Pin<Box<dyn Future<Output = (i32, Vec<u8>, String)> + Send>> + Send + Sync>;

static SSH_BYTES_OVERRIDE: OnceLock<Mutex<Option<SshBytesHook>>> = OnceLock::new();

fn ssh_bytes_override_slot() -> &'static Mutex<Option<SshBytesHook>> {
    SSH_BYTES_OVERRIDE.get_or_init(|| Mutex::new(None))
}

pub fn set_ssh_bytes_override(hook: Option<SshBytesHook>) {
    *ssh_bytes_override_slot().lock().expect("ssh bytes override lock") = hook;
}

fn ssh_bytes_override() -> Option<SshBytesHook> {
    ssh_bytes_override_slot().lock().expect("ssh bytes override lock").clone()
}

pub struct GlabJson {
    pub ok: bool,
    pub data: Option<Value>,
    pub error: String,
}

fn blocked(args: &[String]) -> Option<&'static str> {
    for arg in args {
        if arg == "--live" || arg == "--wait" || arg.starts_with("--live=") || arg.starts_with("--wait=") {
            return Some("glab does not run with --live or --wait");
        }
        if arg == "--show-token" || arg.starts_with("--show-token=") {
            return Some("glab --show-token is not allowed");
        }
    }
    let positional: Vec<&str> = args.iter().map(String::as_str).filter(|arg| !arg.starts_with('-')).collect();
    let command = format!("{} {}", positional.first().copied().unwrap_or(""), positional.get(1).copied().unwrap_or(""));
    if command == "auth login" {
        return Some("glab auth login waits for a TTY");
    }
    if (command == "mr create" || command == "mr merge")
        && !args.iter().any(|arg| arg == "--yes")
        && !args.iter().any(|arg| arg == "-y")
    {
        return Some(match command.as_str() {
            "mr create" => "glab mr create needs --yes",
            _ => "glab mr merge needs --yes",
        });
    }
    if command == "mr checkout" && args.iter().any(|arg| arg == "--worktree" || arg.starts_with("--worktree=")) {
        return Some("glab mr checkout does not use --worktree");
    }
    None
}

fn with_json_format(args: &[String]) -> Vec<String> {
    for (index, arg) in args.iter().enumerate() {
        if arg == "-F=json" || arg == "--format=json" {
            return args.to_vec();
        }
        if (arg == "-F" || arg == "--format") && args.get(index + 1).map(String::as_str) == Some("json") {
            return args.to_vec();
        }
    }
    let mut out = args.to_vec();
    out.push("-F".to_string());
    out.push("json".to_string());
    out
}

pub fn without_json_format(args: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if arg == "-F=json" || arg == "--format=json" {
            index += 1;
            continue;
        }
        if (arg == "-F" || arg == "--format") && args.get(index + 1).map(String::as_str) == Some("json") {
            index += 2;
            continue;
        }
        out.push(arg.clone());
        index += 1;
    }
    out
}

pub fn glab_json_format_unsupported(result: &ExecResult) -> bool {
    if result.code == 0 {
        return false;
    }
    if glab_auth_hosts(&result.stdout).is_some() {
        return false;
    }
    let text = format!("{}\n{}", result.stderr, result.stdout);
    text.contains("unknown shorthand flag: 'F'") || text.contains("flag provided but not defined: -F")
}

fn failure_text(result: &ExecResult) -> String {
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

pub fn parsed(result: &ExecResult) -> GlabJson {
    if result.code != 0 {
        return GlabJson { ok: false, data: None, error: failure_text(result) };
    }
    match serde_json::from_str::<Value>(&result.stdout) {
        Ok(data) => GlabJson { ok: true, data: Some(data), error: String::new() },
        Err(_) => {
            let stderr = result.stderr.trim();
            GlabJson {
                ok: false,
                data: None,
                error: if stderr.is_empty() { "glab returned invalid JSON".to_string() } else { stderr.to_string() },
            }
        }
    }
}

pub fn is_repo_rel(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= 128
        && !text.contains('/')
        && !text.contains('\\')
        && text != "."
        && text != ".."
}

fn repo_cwd(project: &Project, repo: Option<&str>) -> Result<PathBuf, &'static str> {
    match repo {
        None => Ok(PathBuf::from(&project.dir)),
        Some(text) => {
            if !is_repo_rel(text) {
                Err(INVALID_REPOSITORY)
            } else {
                Ok(Path::new(&project.dir).join(text))
            }
        }
    }
}

pub async fn run(project: &Project, repo: Option<&str>, args: &[String], timeout: Duration) -> ExecResult {
    if let Some(denied) = blocked(args) {
        return ExecResult { code: -1, stdout: String::new(), stderr: denied.to_string() };
    }
    let cwd = match repo_cwd(project, repo) {
        Ok(cwd) => cwd,
        Err(error) => return ExecResult { code: -1, stdout: String::new(), stderr: error.to_string() },
    };
    if let Some(error) = ssh_refusal(project) {
        return ExecResult { code: -1, stdout: String::new(), stderr: error.to_string() };
    }
    if project.kind == "ssh" {
        let owned: Vec<&str> = args.iter().map(String::as_str).collect();
        return run_ssh(project, "glab", &owned, timeout, Some(&cwd), &[], &[]).await;
    }
    spawn_and_wait(project, args, &cwd, timeout).await
}

pub fn glab_program() -> String {
    match std::env::var("PIWRIGHT_GLAB_BIN") {
        Ok(path) if !path.is_empty() => path,
        _ => "glab".to_string(),
    }
}

pub fn ssh_refusal(project: &Project) -> Option<&'static str> {
    if project.kind != "ssh" {
        return None;
    }
    let Some(id) = project.server_id.as_deref().filter(|id| !id.is_empty()) else {
        return Some(GLAB_NO_SSH);
    };
    let settings = crate::settings::get();
    let found = settings.get("sshServers").and_then(Value::as_array).is_some_and(|list| {
        list.iter().any(|row| row.get("id").and_then(Value::as_str) == Some(id))
    });
    if found {
        None
    } else {
        Some(GLAB_NO_SSH)
    }
}

pub async fn run_json(project: &Project, repo: Option<&str>, args: &[String], timeout: Duration) -> GlabJson {
    let result = run(project, repo, &with_json_format(args), timeout).await;
    if result.code == 0 {
        return parsed(&result);
    }
    if glab_json_format_unsupported(&result) {
        if let Some(legacy) = legacy_json(project, repo, args, timeout).await {
            return legacy;
        }
    }
    GlabJson { ok: false, data: None, error: failure_text(&result) }
}

async fn legacy_json(project: &Project, repo: Option<&str>, args: &[String], timeout: Duration) -> Option<GlabJson> {
    if let Some(api_args) = legacy_glab_api_args(args) {
        let result = run(project, repo, &api_args, timeout).await;
        return Some(parsed(&result));
    }
    let pair = legacy_glab_pipeline_queries(args)?;
    let header = parsed(&run(project, repo, &["api".to_string(), pair.0], timeout).await);
    if !header.ok {
        return Some(GlabJson { ok: false, data: None, error: header.error });
    }
    let header_data = match header.data {
        Some(data) if data.is_object() => data,
        _ => return Some(GlabJson { ok: false, data: None, error: GLAB_UNEXPECTED_JSON.to_string() }),
    };
    let jobs = parsed(&run(project, repo, &["api".to_string(), pair.1], timeout).await);
    if !jobs.ok {
        return Some(GlabJson { ok: false, data: None, error: jobs.error });
    }
    let jobs_data = match jobs.data {
        Some(Value::Array(_)) => jobs.data,
        _ => return Some(GlabJson { ok: false, data: None, error: GLAB_UNEXPECTED_JSON.to_string() }),
    };
    let mut merged = header_data;
    if let Some(map) = merged.as_object_mut() {
        map.insert("jobs".to_string(), jobs_data.unwrap_or(Value::Array(Vec::new())));
    }
    Some(GlabJson { ok: true, data: Some(merged), error: String::new() })
}

pub async fn run_to_file(project: &Project, repo: Option<&str>, args: &[String], dest: &Path, timeout: Duration) -> ExecResult {
    if let Some(denied) = blocked(args) {
        return ExecResult { code: -1, stdout: String::new(), stderr: denied.to_string() };
    }
    let cwd = match repo_cwd(project, repo) {
        Ok(cwd) => cwd,
        Err(error) => return ExecResult { code: -1, stdout: String::new(), stderr: error.to_string() },
    };
    if let Some(error) = ssh_refusal(project) {
        return ExecResult { code: -1, stdout: String::new(), stderr: error.to_string() };
    }
    if project.kind == "ssh" {
        return run_ssh_to_file(project, &cwd, args, dest, timeout).await;
    }
    let mut file = match tokio::fs::File::create(dest).await {
        Ok(file) => tokio::io::BufWriter::new(file),
        Err(error) => return ExecResult { code: -1, stdout: String::new(), stderr: error.to_string() },
    };
    let mut child = match spawn_child(project, args, &cwd) {
        Ok(child) => child,
        Err(error) => {
            drop(file);
            return ExecResult { code: -1, stdout: String::new(), stderr: error.to_string() };
        }
    };
    let mut stdout = child.stdout.take().expect("stdout piped");
    let mut stderr_pipe = child.stderr.take().expect("stderr piped");
    let mut stderr_acc = String::new();
    let mut write_err: Option<String> = None;
    let work = async {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut buffer = [0u8; 8192];
        loop {
            match stdout.read(&mut buffer).await {
                Ok(0) => break,
                Ok(size) => {
                    if let Err(error) = file.write_all(&buffer[..size]).await {
                        write_err = Some(error.to_string());
                        break;
                    }
                }
                Err(error) => {
                    write_err = Some(error.to_string());
                    break;
                }
            }
        }
        let _ = file.flush().await;
        let _ = stderr_pipe.read_to_string(&mut stderr_acc).await;
    };
    match tokio::time::timeout(timeout, work).await {
        Ok(()) => {
            let code = match child.wait().await {
                Ok(status) => status.code().unwrap_or(-1),
                Err(_) => -1,
            };
            if write_err.is_some() || code != 0 {
                drop(std::fs::remove_file(dest));
            }
            let mut stderr = stderr_acc.trim().to_string();
            if let Some(write_err) = write_err {
                stderr = if stderr.is_empty() { write_err } else { format!("{stderr}\n{write_err}") };
            }
            ExecResult { code, stdout: String::new(), stderr }
        }
        Err(_) => {
            drop(child);
            drop(std::fs::remove_file(dest));
            ExecResult {
                code: -1,
                stdout: String::new(),
                stderr: format!("glab timed out after {}s", timeout.as_secs()),
            }
        }
    }
}

async fn run_ssh_to_file(project: &Project, cwd: &Path, args: &[String], dest: &Path, timeout: Duration) -> ExecResult {
    let mut argv = vec!["glab".to_string()];
    argv.extend(args.iter().cloned());
    let request = SshExecRequest {
        cwd: cwd.to_string_lossy().replace('\\', "/"),
        argv,
        env: Vec::new(),
        stdin: Vec::new(),
    };
    let outcome = async {
        if let Some(hook) = ssh_bytes_override() {
            return Ok(hook(request).await);
        }
        match ssh_exec_bytes(project.server_id.as_deref(), &ssh_exec_command(&request), &request.stdin).await {
            Ok((code, stdout, stderr)) => Ok((code, stdout, String::from_utf8_lossy(&stderr).into_owned())),
            Err(error) => Err(error),
        }
    };
    let (code, stdout, stderr) = match tokio::time::timeout(timeout, outcome).await {
        Ok(Ok(result)) => result,
        Ok(Err(error)) => return ExecResult { code: -1, stdout: String::new(), stderr: error },
        Err(_) => {
            drop(std::fs::remove_file(dest));
            return ExecResult {
                code: -1,
                stdout: String::new(),
                stderr: format!("glab timed out after {}s", timeout.as_secs()),
            };
        }
    };
    if code != 0 {
        drop(std::fs::remove_file(dest));
        return ExecResult { code, stdout: String::new(), stderr };
    }
    if let Err(error) = tokio::fs::write(dest, &stdout).await {
        drop(std::fs::remove_file(dest));
        let stderr = if stderr.trim().is_empty() {
            error.to_string()
        } else {
            format!("{stderr}\n{error}")
        };
        return ExecResult { code: -1, stdout: String::new(), stderr };
    }
    ExecResult { code: 0, stdout: String::new(), stderr }
}

pub const WSL_GLAB_PROBE_SCRIPT: &str = "command -v glab 2>/dev/null || { [ -x /snap/bin/glab ] && echo /snap/bin/glab; } || { [ -x \"$HOME/.local/bin/glab\" ] && echo \"$HOME/.local/bin/glab\"; } || { [ -x /usr/local/bin/glab ] && echo /usr/local/bin/glab; } || { [ -x /usr/bin/glab ] && echo /usr/bin/glab; }";

static WSL_GLAB_CACHE: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

pub fn parse_wsl_glab_path(stdout: &str) -> Option<String> {
    stdout
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && line.contains("/glab"))
        .map(str::to_string)
}

fn probe_wsl_glab(distro: &str) -> Option<String> {
    if let Some(path) = WSL_GLAB_CACHE.lock().ok().and_then(|cache| cache.get(distro).cloned()) {
        return Some(path);
    }
    let output = hide_console(&mut std::process::Command::new("wsl.exe"))
        .args(["-d", distro, "--exec", "bash", "-lic", WSL_GLAB_PROBE_SCRIPT])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let path = parse_wsl_glab_path(&String::from_utf8_lossy(&output.stdout))?;
    if let Ok(mut cache) = WSL_GLAB_CACHE.lock() {
        cache.insert(distro.to_string(), path.clone());
    }
    Some(path)
}

pub(crate) fn wsl_glab_spawn_args(distro: &str, wsl_cwd: Option<&str>, args: &[String]) -> Vec<String> {
    match probe_wsl_glab(distro) {
        Some(path) => build_wsl_spawn_args_plain(distro, wsl_cwd, &bash_command(&path, args)),
        None => build_wsl_spawn_args(distro, wsl_cwd, &bash_command("glab", args)),
    }
}

fn spawn_child(project: &Project, args: &[String], cwd: &Path) -> Result<tokio::process::Child, std::io::Error> {
    match project.kind.as_str() {
        "wsl" => {
            let distro = match wsl_distro() {
                Some(distro) => distro,
                None => return Err(std::io::Error::other(NO_WSL_DISTRO)),
            };
            let dir = cwd.to_string_lossy().into_owned();
            let posix = wsl_cwd_for(&distro, &dir);
            let spawn_args = wsl_glab_spawn_args(&distro, posix.as_deref(), args);
            let mut cmd = Command::new("wsl.exe");
            hide_console(&mut cmd);
            cmd.args(&spawn_args)
                .kill_on_drop(true)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            cmd.spawn()
        }
        _ => {
            let mut cmd = Command::new(glab_program());
            hide_console(&mut cmd);
            cmd.args(args)
                .kill_on_drop(true)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .current_dir(cwd);
            cmd.spawn()
        }
    }
}

async fn spawn_and_wait(project: &Project, args: &[String], cwd: &Path, timeout: Duration) -> ExecResult {
    let child = match spawn_child(project, args, cwd) {
        Ok(child) => child,
        Err(error) => return ExecResult { code: -1, stdout: String::new(), stderr: error.to_string() },
    };
    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(output)) => ExecResult {
            code: output.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        },
        Ok(Err(error)) => ExecResult { code: -1, stdout: String::new(), stderr: error.to_string() },
        Err(_) => ExecResult {
            code: -1,
            stdout: String::new(),
            stderr: format!("glab timed out after {}s", timeout.as_secs()),
        },
    }
}