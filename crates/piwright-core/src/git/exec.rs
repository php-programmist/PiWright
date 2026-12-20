use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::{json, Map, Value};
use tokio::process::Command;

use crate::pi::shell::{bash_command, shell_quote};
use crate::pi::wsl::{build_wsl_spawn_args, parse_wsl_distros};
use crate::rpc::frames::ServerFrame;
use crate::settings;

pub const GIT_TIMEOUT: Duration = Duration::from_secs(30);
pub const LONG_TIMEOUT: Duration = Duration::from_secs(120);
pub const BINARY_PLACEHOLDER: &str = "(binary file)";
pub const SSH_ERROR: &str = "SSH git is not ported";
pub const INVALID_REQUEST: &str = "Invalid request";
pub const INVALID_REPO: &str = "Invalid repository";
pub const INVALID_BRANCH: &str = "Invalid branch name";
pub const INVALID_TAG: &str = "Invalid tag name";
pub const INVALID_HASH: &str = "Invalid commit hash";
pub const INVALID_WORKTREE: &str = "Invalid worktree name";
pub const NOT_A_REPO: &str = "Not a git repository";
pub const GENERATE_NOT_PORTED: &str = "Commit message generation is not ported";
pub const NO_WSL_DISTRO: &str = "No WSL distro available. Set it in settings.";

#[derive(Clone)]
pub struct Project {
    pub kind: String,
    pub dir: String,
    pub server_id: Option<String>,
}

pub enum RepoArg {
    Root,
    One(String),
    Bad(&'static str),
}

pub struct ExecResult {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

pub fn project_of(args: &[Value]) -> Option<Project> {
    let first = args.first()?;
    let kind = first.get("kind")?.as_str()?;
    let dir = first.get("dir")?.as_str()?;
    let server_id = first.get("serverId").and_then(Value::as_str).map(str::to_string);
    Some(Project {
        kind: kind.to_string(),
        dir: dir.to_string(),
        server_id,
    })
}

pub fn repo_arg(args: &[Value], idx: usize) -> RepoArg {
    match args.get(idx) {
        None | Some(Value::Null) => RepoArg::Root,
        Some(Value::String(text)) if text.is_empty() => RepoArg::Root,
        Some(Value::String(text)) => {
            if text.contains('/') || text.contains('\\') || text.contains("..") || text.starts_with('.')
            {
                RepoArg::Bad(INVALID_REPO)
            } else {
                RepoArg::One(text.clone())
            }
        }
        Some(_) => RepoArg::Bad(INVALID_REQUEST),
    }
}

pub fn repo_name(repo: &RepoArg) -> Option<&str> {
    match repo {
        RepoArg::One(name) => Some(name.as_str()),
        _ => None,
    }
}

pub fn repo_cwd(project: &Project, repo: Option<&str>) -> PathBuf {
    match repo {
        Some(name) => Path::new(&project.dir).join(name),
        None => PathBuf::from(&project.dir),
    }
}

pub fn arg_str(args: &[Value], idx: usize) -> String {
    args.get(idx)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

pub fn arg_bool(args: &[Value], idx: usize) -> bool {
    args.get(idx).and_then(Value::as_bool).unwrap_or(false)
}

pub fn arg_str_list(args: &[Value], idx: usize) -> Vec<String> {
    args.get(idx)
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

pub fn nested_repos(project: &Project) -> Vec<String> {
    let read = match std::fs::read_dir(&project.dir) {
        Ok(entries) => entries,
        Err(_) => return Vec::new(),
    };
    let mut names = Vec::new();
    for entry in read.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        if !entry.path().is_dir() {
            continue;
        }
        if entry.path().join(".git").is_dir() {
            names.push(name);
        }
    }
    names
}

pub fn is_root_repo(project: &Project) -> bool {
    Path::new(&project.dir).join(".git").exists()
}

pub fn error_of(result: &ExecResult, label: &str) -> String {
    let stderr = result.stderr.trim();
    if !stderr.is_empty() {
        return last_lines(stderr, 10);
    }
    let stdout = result.stdout.trim();
    if !stdout.is_empty() {
        return last_lines(stdout, 10);
    }
    format!("git {} exited with code {}", label, result.code)
}

fn last_lines(text: &str, count: usize) -> String {
    let lines: Vec<&str> = text.split('\n').collect();
    let start = lines.len().saturating_sub(count);
    lines[start..].join("\n")
}

pub fn body(id: u64, value: Value) -> ServerFrame {
    ServerFrame::Result {
        id,
        ok: true,
        value: Some(value),
        error: None,
    }
}

pub fn with_error(extra: Value, error: &str) -> Value {
    let mut map = match extra {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    map.insert("ok".to_string(), json!(false));
    map.insert("error".to_string(), json!(error));
    Value::Object(map)
}

pub fn fail(id: u64, error: &str, extra: Value) -> ServerFrame {
    body(id, with_error(extra, error))
}

pub async fn run_git(
    project: &Project,
    args: &[&str],
    timeout: Duration,
    cwd: Option<&Path>,
    env: &[(&str, &str)],
) -> ExecResult {
    match project.kind.as_str() {
        "wsl" => run_wsl(project, args, timeout, cwd, env).await,
        _ => run_native(args, timeout, cwd, env).await,
    }
}

async fn run_native(
    args: &[&str],
    timeout: Duration,
    cwd: Option<&Path>,
    env: &[(&str, &str)],
) -> ExecResult {
    let mut cmd = Command::new("git");
    cmd.args(args)
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GIT_TERMINAL_PROMPT", "0");
    if let Some(cwd) = cwd {
        cmd.current_dir(cwd);
    }
    for (key, value) in env {
        cmd.env(key, value);
    }
    match cmd.spawn() {
        Ok(child) => wait_child(child, args, timeout).await,
        Err(error) => ExecResult {
            code: -1,
            stdout: String::new(),
            stderr: error.to_string(),
        },
    }
}

async fn run_wsl(
    project: &Project,
    args: &[&str],
    timeout: Duration,
    cwd: Option<&Path>,
    env: &[(&str, &str)],
) -> ExecResult {
    let distro = match wsl_distro() {
        Some(distro) => distro,
        None => {
            return ExecResult {
                code: -1,
                stdout: String::new(),
                stderr: NO_WSL_DISTRO.to_string(),
            };
        }
    };
    let dir = cwd
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|| project.dir.clone());
    let posix = wsl_cwd_for(&distro, &dir);
    let mut command = String::new();
    for (key, value) in env {
        command.push_str(&format!("{key}={} ", shell_quote(value)));
    }
    let owned: Vec<String> = args.iter().map(|arg| arg.to_string()).collect();
    command.push_str(&bash_command("git", &owned));
    let spawn_args = build_wsl_spawn_args(&distro, posix.as_deref(), &command);
    let mut cmd = Command::new("wsl.exe");
    cmd.args(&spawn_args)
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    match cmd.spawn() {
        Ok(child) => wait_child(child, args, timeout).await,
        Err(error) => ExecResult {
            code: -1,
            stdout: String::new(),
            stderr: error.to_string(),
        },
    }
}

async fn wait_child(child: tokio::process::Child, args: &[&str], timeout: Duration) -> ExecResult {
    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(output)) => ExecResult {
            code: output.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        },
        Ok(Err(error)) => ExecResult {
            code: -1,
            stdout: String::new(),
            stderr: error.to_string(),
        },
        Err(_) => ExecResult {
            code: -1,
            stdout: String::new(),
            stderr: format!(
                "git {} timed out after {}s",
                args.first().copied().unwrap_or(""),
                timeout.as_secs()
            ),
        },
    }
}

pub fn wsl_distro() -> Option<String> {
    let configured = settings::get()
        .get("wslDistro")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|distro| !distro.is_empty())
        .map(str::to_string);
    if configured.is_some() {
        return configured;
    }
    list_wsl_distros().into_iter().next()
}

fn list_wsl_distros() -> Vec<String> {
    std::process::Command::new("wsl.exe")
        .args(["-l", "-q"])
        .output()
        .map(|output| parse_wsl_distros(&output.stdout))
        .unwrap_or_default()
}

pub fn wsl_unc_to_posix(path: &str) -> Option<String> {
    let normalized = path.replace('\\', "/");
    let lower = normalized.to_lowercase();
    for prefix in ["//wsl.localhost/", "//wsl$/"] {
        if lower.starts_with(prefix) {
            let after = &normalized[prefix.len()..];
            let rest = match after.find('/') {
                Some(index) => &after[index + 1..],
                None => "",
            };
            let result = format!("/{rest}");
            return Some(if result == "//" { "/".to_string() } else { result });
        }
    }
    None
}

fn wslpath_probe(distro: &str, dir: &str) -> Option<String> {
    let output = std::process::Command::new("wsl.exe")
        .args(["-d", distro, "--exec", "wslpath", "-u", dir])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if text.starts_with('/') {
        Some(text)
    } else {
        None
    }
}

pub fn wsl_cwd_for(distro: &str, dir: &str) -> Option<String> {
    if let Some(posix) = wsl_unc_to_posix(dir) {
        return Some(posix);
    }
    if dir.starts_with('/') {
        return Some(dir.to_string());
    }
    wslpath_probe(distro, dir)
}

pub fn build_wsl_unc(distro: &str, wsl_path: &str) -> String {
    format!("//wsl.localhost/{distro}/{}", wsl_path.trim_start_matches('/'))
}