use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde_json::{json, Map, Value};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::deploy::{lookup_server, resolve_auth};
use crate::pi::shell::{bash_command, shell_quote};
use crate::pi::ssh::{ssh_exec_buffered, ssh_exec_raw, Auth, SshServer};
use crate::pi::wsl::{build_wsl_spawn_args_plain, parse_wsl_distros};
use crate::rpc::frames::ServerFrame;
use crate::settings;
use crate::win_spawn::hide_console;

pub const GIT_TIMEOUT: Duration = Duration::from_secs(30);
pub const LONG_TIMEOUT: Duration = Duration::from_secs(120);
pub const BINARY_PLACEHOLDER: &str = "(binary file)";
pub const INVALID_REQUEST: &str = "Invalid request";
pub const INVALID_PROJECT: &str = "Invalid project";
pub const INVALID_REPO: &str = "Invalid repository";
pub const INVALID_BRANCH: &str = "Invalid branch name";
pub const INVALID_TAG: &str = "Invalid tag name";
pub const INVALID_HASH: &str = "Invalid commit hash";
pub const INVALID_WORKTREE: &str = "Invalid worktree name";
pub const NOT_A_REPO: &str = "Not a git repository";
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

#[derive(Clone)]
pub struct SshExecRequest {
    pub cwd: String,
    pub argv: Vec<String>,
    pub env: Vec<(String, String)>,
    pub stdin: Vec<u8>,
}

pub type SshExecHook = Arc<dyn Fn(SshExecRequest) -> Pin<Box<dyn Future<Output = ExecResult> + Send>> + Send + Sync>;

static SSH_EXEC_OVERRIDE: OnceLock<Mutex<Option<SshExecHook>>> = OnceLock::new();

fn override_slot() -> &'static Mutex<Option<SshExecHook>> {
    SSH_EXEC_OVERRIDE.get_or_init(|| Mutex::new(None))
}

pub fn set_ssh_exec_override(hook: Option<SshExecHook>) {
    *override_slot().lock().expect("ssh exec override lock") = hook;
}

pub(crate) fn ssh_exec_override() -> Option<SshExecHook> {
    override_slot().lock().expect("ssh exec override lock").clone()
}

pub fn ssh_exec_command(request: &SshExecRequest) -> String {
    let mut parts: Vec<String> = Vec::new();
    if !request.cwd.is_empty() {
        parts.push(format!("cd {}", shell_quote(&request.cwd)));
    }
    let mut command = String::from("GIT_TERMINAL_PROMPT=0");
    for (key, value) in &request.env {
        command.push_str(&format!(" {key}={}", shell_quote(value)));
    }
    let head = request.argv.first().map(String::as_str).unwrap_or("");
    command.push(' ');
    command.push_str(&bash_command(head, &request.argv[1..]));
    parts.push(command);
    parts.join(" && ")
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

pub async fn nested_repos(project: &Project) -> Vec<String> {
    if project.kind == "ssh" {
        let dir = project.dir.replace('\\', "/");
        let result = run_program(
            project,
            "find",
            &[dir.as_str(), "-mindepth", "2", "-maxdepth", "2", "-name", ".git", "-type", "d"],
            GIT_TIMEOUT,
            None,
            &[],
        )
        .await;
        if result.code != 0 {
            return Vec::new();
        }
        return result
            .stdout
            .lines()
            .filter_map(|line| line.strip_suffix("/.git"))
            .filter_map(|parent| parent.rsplit_once('/').map(|(_, name)| name))
            .filter(|name| !name.is_empty() && !name.starts_with('.'))
            .map(str::to_string)
            .collect();
    }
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

pub async fn is_root_repo(project: &Project) -> bool {
    if project.kind == "ssh" {
        let dir = project.dir.replace('\\', "/");
        let result = run_program(project, "test", &["-e", &format!("{dir}/.git")], GIT_TIMEOUT, None, &[]).await;
        return result.code == 0;
    }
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
    run_program(project, "git", args, timeout, cwd, env).await
}

pub async fn run_git_stdin(
    project: &Project,
    args: &[&str],
    timeout: Duration,
    cwd: Option<&Path>,
    stdin: &[u8],
) -> ExecResult {
    run_program_stdin(project, "git", args, timeout, cwd, &[], stdin).await
}

pub async fn run_git_bytes_stdin(
    project: &Project,
    args: &[&str],
    timeout: Duration,
    cwd: Option<&Path>,
    stdin: &[u8],
) -> (i32, Vec<u8>, Vec<u8>) {
    match project.kind.as_str() {
        "wsl" => run_wsl_bytes(project, "git", args, timeout, cwd, &[], stdin).await,
        "ssh" => run_ssh_bytes(project, "git", args, timeout, cwd, &[], stdin).await,
        _ => run_native_bytes("git", args, timeout, cwd, &[], stdin).await,
    }
}

pub async fn run_ssh_command(project: &Project, command: &str, stdin: &[u8], timeout: Duration) -> ExecResult {
    match tokio::time::timeout(timeout, ssh_run(project.server_id.as_deref(), command, stdin)).await {
        Ok(Ok(result)) => result,
        Ok(Err(error)) => ExecResult {
            code: -1,
            stdout: String::new(),
            stderr: error,
        },
        Err(_) => ExecResult {
            code: -1,
            stdout: String::new(),
            stderr: format!("{command} timed out after {}s", timeout.as_secs()),
        },
    }
}

pub(crate) async fn run_program(
    project: &Project,
    program: &str,
    args: &[&str],
    timeout: Duration,
    cwd: Option<&Path>,
    env: &[(&str, &str)],
) -> ExecResult {
    run_program_stdin(project, program, args, timeout, cwd, env, &[]).await
}

async fn run_program_stdin(
    project: &Project,
    program: &str,
    args: &[&str],
    timeout: Duration,
    cwd: Option<&Path>,
    env: &[(&str, &str)],
    stdin: &[u8],
) -> ExecResult {
    match project.kind.as_str() {
        "wsl" => run_wsl(project, program, args, timeout, cwd, env, stdin).await,
        "ssh" => run_ssh(project, program, args, timeout, cwd, env, stdin).await,
        _ => run_native(program, args, timeout, cwd, env, stdin).await,
    }
}

fn lossy(result: (i32, Vec<u8>, Vec<u8>)) -> ExecResult {
    let (code, stdout, stderr) = result;
    ExecResult {
        code,
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
    }
}

async fn run_native(
    program: &str,
    args: &[&str],
    timeout: Duration,
    cwd: Option<&Path>,
    env: &[(&str, &str)],
    stdin: &[u8],
) -> ExecResult {
    lossy(run_native_bytes(program, args, timeout, cwd, env, stdin).await)
}

async fn run_native_bytes(
    program: &str,
    args: &[&str],
    timeout: Duration,
    cwd: Option<&Path>,
    env: &[(&str, &str)],
    stdin: &[u8],
) -> (i32, Vec<u8>, Vec<u8>) {
    let mut cmd = Command::new(program);
    hide_console(&mut cmd);
    cmd.args(args)
        .kill_on_drop(true)
        .stdin(if stdin.is_empty() { Stdio::null() } else { Stdio::piped() })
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
        Ok(child) => wait_child_bytes(child, args, timeout, stdin).await,
        Err(error) => (-1, Vec::new(), error.to_string().into_bytes()),
    }
}

async fn run_wsl(
    project: &Project,
    program: &str,
    args: &[&str],
    timeout: Duration,
    cwd: Option<&Path>,
    env: &[(&str, &str)],
    stdin: &[u8],
) -> ExecResult {
    lossy(run_wsl_bytes(project, program, args, timeout, cwd, env, stdin).await)
}

async fn run_wsl_bytes(
    project: &Project,
    program: &str,
    args: &[&str],
    timeout: Duration,
    cwd: Option<&Path>,
    env: &[(&str, &str)],
    stdin: &[u8],
) -> (i32, Vec<u8>, Vec<u8>) {
    let distro = match wsl_distro() {
        Some(distro) => distro,
        None => return (-1, Vec::new(), NO_WSL_DISTRO.as_bytes().to_vec()),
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
    command.push_str(&bash_command(program, &owned));
    let spawn_args = build_wsl_spawn_args_plain(&distro, posix.as_deref(), &command);
    let mut cmd = Command::new("wsl.exe");
    hide_console(&mut cmd);
    cmd.args(&spawn_args)
        .kill_on_drop(true)
        .stdin(if stdin.is_empty() { Stdio::null() } else { Stdio::piped() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    match cmd.spawn() {
        Ok(child) => wait_child_bytes(child, args, timeout, stdin).await,
        Err(error) => (-1, Vec::new(), error.to_string().into_bytes()),
    }
}

async fn wait_child_bytes(
    mut child: tokio::process::Child,
    args: &[&str],
    timeout: Duration,
    stdin: &[u8],
) -> (i32, Vec<u8>, Vec<u8>) {
    let run = async {
        if !stdin.is_empty() {
            if let Some(mut pipe) = child.stdin.take() {
                let _ = pipe.write_all(stdin).await;
            }
        }
        child.wait_with_output().await
    };
    match tokio::time::timeout(timeout, run).await {
        Ok(Ok(output)) => (output.status.code().unwrap_or(-1), output.stdout, output.stderr),
        Ok(Err(error)) => (-1, Vec::new(), error.to_string().into_bytes()),
        Err(_) => (
            -1,
            Vec::new(),
            format!(
                "git {} timed out after {}s",
                args.first().copied().unwrap_or(""),
                timeout.as_secs()
            )
            .into_bytes(),
        ),
    }
}

pub(crate) async fn run_ssh(
    project: &Project,
    program: &str,
    args: &[&str],
    timeout: Duration,
    cwd: Option<&Path>,
    env: &[(&str, &str)],
    stdin: &[u8],
) -> ExecResult {
    lossy(run_ssh_bytes(project, program, args, timeout, cwd, env, stdin).await)
}

pub(crate) async fn run_ssh_bytes(
    project: &Project,
    program: &str,
    args: &[&str],
    timeout: Duration,
    cwd: Option<&Path>,
    env: &[(&str, &str)],
    stdin: &[u8],
) -> (i32, Vec<u8>, Vec<u8>) {
    let request = SshExecRequest {
        cwd: ssh_posix(cwd.map(|path| path.to_string_lossy().into_owned()).as_deref().unwrap_or(&project.dir)),
        argv: std::iter::once(program.to_string()).chain(args.iter().map(|arg| arg.to_string())).collect(),
        env: env.iter().map(|(key, value)| (key.to_string(), value.to_string())).collect(),
        stdin: stdin.to_vec(),
    };
    let outcome = async {
        if let Some(hook) = ssh_exec_override() {
            let result = hook(request).await;
            return (result.code, result.stdout.into_bytes(), result.stderr.into_bytes());
        }
        match ssh_exec_bytes(project.server_id.as_deref(), &ssh_exec_command(&request), &request.stdin).await {
            Ok(result) => result,
            Err(error) => (-1, Vec::new(), error.into_bytes()),
        }
    };
    match tokio::time::timeout(timeout, outcome).await {
        Ok(result) => result,
        Err(_) => (
            -1,
            Vec::new(),
            format!("{} {} timed out after {}s", program, args.first().copied().unwrap_or(""), timeout.as_secs())
                .into_bytes(),
        ),
    }
}

pub(crate) fn ssh_parts(server_id: Option<&str>) -> Result<(SshServer, Auth, PathBuf), String> {
    let id = server_id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| "SSH server is not set".to_string())?;
    let settings = settings::get();
    let cfg = lookup_server(&settings, id).ok_or_else(|| "SSH server not found in settings".to_string())?;
    let auth = resolve_auth(&cfg, crate::secrets::ssh_secret)?;
    let server = SshServer {
        host: cfg.host.clone(),
        port: cfg.port,
        user: cfg.user.clone(),
    };
    let known_hosts = crate::window_state::user_data_dir().join("ssh-known-hosts.json");
    Ok((server, auth, known_hosts))
}

async fn ssh_run(server_id: Option<&str>, command: &str, stdin: &[u8]) -> Result<ExecResult, String> {
    let (server, auth, known_hosts) = ssh_parts(server_id)?;
    ssh_exec_buffered(&server, auth, &known_hosts, command, stdin).await
}

pub(crate) async fn ssh_exec_bytes(
    server_id: Option<&str>,
    command: &str,
    stdin: &[u8],
) -> Result<(i32, Vec<u8>, Vec<u8>), String> {
    let (server, auth, known_hosts) = ssh_parts(server_id)?;
    ssh_exec_raw(&server, auth, &known_hosts, command, stdin).await
}

fn ssh_posix(dir: &str) -> String {
    dir.replace('\\', "/")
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
    hide_console(&mut std::process::Command::new("wsl.exe"))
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
    let output = hide_console(&mut std::process::Command::new("wsl.exe"))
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

#[cfg(test)]
mod tests {
    use super::{ssh_exec_command, SshExecRequest};

    #[test]
    fn ssh_command_quotes_cwd_args_and_env_and_skips_stdin() {
        let request = SshExecRequest {
            cwd: "/srv/my app".to_string(),
            argv: vec!["git".to_string(), "commit".to_string(), "-m".to_string(), "it's".to_string()],
            env: vec![("GIT_INDEX_FILE".to_string(), "/tmp/idx file".to_string())],
            stdin: b"patch bytes".to_vec(),
        };
        let command = ssh_exec_command(&request);
        assert_eq!(
            command,
            "cd '/srv/my app' && GIT_TERMINAL_PROMPT=0 GIT_INDEX_FILE='/tmp/idx file' 'git' 'commit' '-m' 'it'\\''s'"
        );
        assert!(!command.contains("patch bytes"));
    }

    #[test]
    fn ssh_command_without_cwd_has_no_cd() {
        let request = SshExecRequest {
            cwd: String::new(),
            argv: vec!["find".to_string(), "/srv".to_string()],
            env: vec![],
            stdin: vec![],
        };
        assert_eq!(ssh_exec_command(&request), "GIT_TERMINAL_PROMPT=0 'find' '/srv'");
    }
}