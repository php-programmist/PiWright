use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::process::Command;

use crate::git::exec::{wsl_cwd_for, wsl_distro, ExecResult, Project, NO_WSL_DISTRO};
use crate::pi::shell::bash_command;
use crate::pi::wsl::build_wsl_spawn_args;
use crate::settings;
use crate::win_spawn::hide_console;

use super::service::{glab_json_format_unsupported, glab_program, is_repo_rel, run, ssh_refusal};

const TIMEOUT: Duration = Duration::from_secs(30);
const OUTPUT_LIMIT: usize = 256 * 1024;

pub const GLAB_READY: &str = "glab is installed and logged in.";
pub const GLAB_LOGIN: &str = "glab is installed but not logged in. Run glab auth login. The host comes from the git remote. PiWright does not store the token or the host.";
pub const GLAB_MISSING: &str = "glab was not found in PATH. PiWright does not install it.";
pub const GLAB_WIN_EXE: &str = "Or download the exe from the gitlab-org/cli releases.";
pub const GLAB_LINUX_NOTE: &str = "brew install glab is the official method. The other commands are distro packages.";
pub const GLAB_TIMEOUT: &str = "Checking glab timed out.";
pub const GLAB_BAD_PROJECT: &str = "Invalid project.";

struct ProbeRun {
    code: i32,
    stdout: String,
    stderr: String,
    not_found: bool,
    timed_out: bool,
    failed: Option<String>,
}

fn exec_result(result: &ProbeRun) -> ExecResult {
    ExecResult { code: result.code, stdout: result.stdout.clone(), stderr: result.stderr.clone() }
}

pub fn glab_auth_hosts(stdout: &str) -> Option<Vec<String>> {
    let trimmed = stdout.trim();
    let start = trimmed.find('{')?;
    let end = trimmed.rfind('}')?;
    if end <= start {
        return None;
    }
    let value: Value = serde_json::from_str(&trimmed[start..=end]).ok()?;
    let hosts = value.get("hosts")?.as_array()?;
    let mut out = Vec::new();
    for host in hosts {
        if let Some(state) = host.get("state").and_then(Value::as_str) {
            out.push(state.to_string());
        }
    }
    Some(out)
}

pub fn glab_auth_ok(stdout: &str, code: i32, stderr: &str) -> bool {
    if let Some(hosts) = glab_auth_hosts(stdout) {
        return hosts.iter().any(|state| state == "success");
    }
    let text = format!("{}\n{}", stdout, stderr);
    if text.contains("Logged in to ") {
        return true;
    }
    if text.contains("not authenticated") || text.contains("No token provided") || text.contains("Invalid token provided") {
        return false;
    }
    code == 0
}

fn text_line(text: &str) -> Value {
    json!({ "kind": "text", "text": text })
}

fn command_line(text: &str) -> Value {
    json!({ "kind": "command", "text": text })
}

pub fn glab_missing_lines(os: &str) -> Vec<Value> {
    let mut lines = vec![text_line(GLAB_MISSING)];
    let platforms: &[&str] = if os == "win32" || os == "darwin" || os == "linux" {
        &[os]
    } else {
        &["win32", "darwin", "linux"]
    };
    for platform in platforms {
        let label = match *platform {
            "win32" => "Windows",
            "darwin" => "macOS",
            _ => "Linux",
        };
        lines.push(text_line(label));
        let commands: &[&str] = match *platform {
            "win32" => &["winget install glab.glab", "choco install glab", "scoop install glab"],
            "darwin" => &["brew install glab"],
            _ => &["brew install glab", "pacman -S glab", "dnf install glab", "apk add glab"],
        };
        for command in commands {
            lines.push(command_line(command));
        }
        if *platform == "win32" {
            lines.push(text_line(GLAB_WIN_EXE));
        }
        if *platform == "linux" {
            lines.push(text_line(GLAB_LINUX_NOTE));
        }
    }
    lines
}

fn ready() -> Value {
    json!({ "ok": true, "installed": true, "authenticated": true, "lines": [text_line(GLAB_READY)], "error": null })
}

fn login() -> Value {
    json!({ "ok": false, "installed": true, "authenticated": false, "lines": [text_line(GLAB_LOGIN)], "error": null })
}

fn missing(os: &str) -> Value {
    json!({ "ok": false, "installed": false, "authenticated": false, "lines": glab_missing_lines(os), "error": null })
}

fn error_value(error: &str) -> Value {
    json!({ "ok": false, "installed": null, "authenticated": false, "lines": [text_line(error)], "error": error })
}

fn cap(text: String) -> String {
    if text.len() <= OUTPUT_LIMIT {
        return text;
    }
    let mut end = OUTPUT_LIMIT;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_string()
}

pub async fn probe(args: &[Value]) -> Value {
    match args.first() {
        None | Some(Value::Null) => run_probe(None).await,
        Some(value) => match super::project_entry(value) {
            Some(project) => run_probe(Some(&project)).await,
            None => error_value(GLAB_BAD_PROJECT),
        },
    }
}

async fn run_probe(project: Option<&Project>) -> Value {
    let kind = project.map(|project| project.kind.as_str());
    match kind {
        None | Some("native") | Some("wsl") => {}
        Some("ssh") => {
            let project = project.unwrap();
            if let Some(error) = ssh_refusal(project) {
                return error_value(error);
            }
        }
        Some(_) => return error_value(GLAB_BAD_PROJECT),
    }
    let os = match kind {
        Some("wsl") => "linux",
        _ => crate::rpc::platform(),
    };
    let mut result = run_glab(project, &["auth", "status", "-F", "json"]).await;
    if glab_json_format_unsupported(&exec_result(&result)) {
        result = run_glab(project, &["auth", "status"]).await;
    }
    if result.timed_out {
        error_value(GLAB_TIMEOUT)
    } else if let Some(failed) = result.failed {
        error_value(&failed)
    } else if result.not_found || result.code == 127 {
        missing(os)
    } else if glab_auth_ok(&result.stdout, result.code, &result.stderr) {
        ready()
    } else {
        login()
    }
}

async fn run_glab(project: Option<&Project>, args: &[&str]) -> ProbeRun {
    match project.map(|project| project.kind.as_str()) {
        None | Some("native") => {
            let cwd = project.map(probe_cwd);
            let mut cmd = Command::new(glab_program());
            hide_console(&mut cmd);
            cmd.args(args)
                .kill_on_drop(true)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            if let Some(cwd) = cwd {
                cmd.current_dir(cwd);
            }
            match cmd.spawn() {
                Ok(child) => wait_probe(child).await,
                Err(error) => {
                    let not_found = error.kind() == std::io::ErrorKind::NotFound;
                    ProbeRun {
                        code: -1,
                        stdout: String::new(),
                        stderr: error.to_string(),
                        not_found,
                        timed_out: false,
                        failed: if not_found { None } else { Some(error.to_string()) },
                    }
                }
            }
        }
        Some("ssh") => {
            let project = project.unwrap();
            let owned: Vec<String> = args.iter().map(|arg| arg.to_string()).collect();
            let result = run(project, None, &owned, TIMEOUT).await;
            let timed_out = result.stderr.contains("timed out after");
            ProbeRun {
                code: result.code,
                stdout: cap(result.stdout),
                stderr: cap(result.stderr),
                not_found: result.code == 127,
                timed_out,
                failed: None,
            }
        }
        _ => {
            let distro = match wsl_distro() {
                Some(distro) => distro,
                None => {
                    return ProbeRun {
                        code: -1,
                        stdout: String::new(),
                        stderr: NO_WSL_DISTRO.to_string(),
                        not_found: false,
                        timed_out: false,
                        failed: Some(NO_WSL_DISTRO.to_string()),
                    };
                }
            };
            let dir_text = project
                .map(probe_cwd)
                .map(|path| path.to_string_lossy().into_owned())
                .unwrap_or_default();
            let posix = wsl_cwd_for(&distro, &dir_text);
            let owned: Vec<String> = args.iter().map(|arg| arg.to_string()).collect();
            let command = bash_command("glab", &owned);
            let spawn_args = build_wsl_spawn_args(&distro, posix.as_deref(), &command);
            let mut cmd = Command::new("wsl.exe");
            hide_console(&mut cmd);
            cmd.args(&spawn_args)
                .kill_on_drop(true)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            match cmd.spawn() {
                Ok(child) => wait_probe(child).await,
                Err(error) => ProbeRun {
                    code: -1,
                    stdout: String::new(),
                    stderr: error.to_string(),
                    not_found: false,
                    timed_out: false,
                    failed: Some(error.to_string()),
                },
            }
        }
    }
}

async fn wait_probe(child: tokio::process::Child) -> ProbeRun {
    match tokio::time::timeout(TIMEOUT, child.wait_with_output()).await {
        Ok(Ok(output)) => ProbeRun {
            code: output.status.code().unwrap_or(-1),
            stdout: cap(String::from_utf8_lossy(&output.stdout).into_owned()),
            stderr: cap(String::from_utf8_lossy(&output.stderr).into_owned()),
            not_found: false,
            timed_out: false,
            failed: None,
        },
        Ok(Err(error)) => ProbeRun {
            code: -1,
            stdout: String::new(),
            stderr: error.to_string(),
            not_found: false,
            timed_out: false,
            failed: Some(error.to_string()),
        },
        Err(_) => ProbeRun {
            code: -1,
            stdout: String::new(),
            stderr: String::new(),
            not_found: false,
            timed_out: true,
            failed: None,
        },
    }
}

fn probe_cwd(project: &Project) -> PathBuf {
    let settings = settings::get();
    let rel = settings
        .get("projectGitRepos")
        .and_then(Value::as_object)
        .and_then(|map| map.get(&settings::project_key(&project.kind, &project.dir)))
        .and_then(Value::as_str);
    match rel {
        Some(rel) if is_repo_rel(rel) => Path::new(&project.dir).join(rel),
        _ => PathBuf::from(&project.dir),
    }
}