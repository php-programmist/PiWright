use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc};

use crate::pi::shell::shell_quote;
use crate::pi::ssh::{with_channel, Auth, SshServer};
use crate::rpc::frames::{ClientFrame, ServerFrame};
use crate::settings;
use crate::secrets;
use crate::window_state::user_data_dir;
use crate::win_spawn::hide_console;

const PROFILE_IDS: &[&str] = &["powershell", "cmd", "gitbash", "wsl", "ssh", "bash", "zsh", "fish"];

struct ServerRef {
    name: String,
}

struct Availability {
    git_bash: Option<String>,
    wsl_distro: Option<String>,
    ssh_server: Option<ServerRef>,
    posix: Vec<(String, String)>,
}

fn is_windows() -> bool {
    cfg!(windows)
}

fn find_git_bash() -> Option<String> {
    let mut candidates: Vec<String> = Vec::new();
    if let Ok(program_files) = std::env::var("ProgramFiles") {
        candidates.push(format!("{program_files}\\Git\\bin\\bash.exe"));
    }
    if let Ok(program_files_x86) = std::env::var("ProgramFiles(x86)") {
        candidates.push(format!("{program_files_x86}\\Git\\bin\\bash.exe"));
    }
    if let Ok(local_app_data) = std::env::var("LocalAppData") {
        candidates.push(format!("{local_app_data}\\Programs\\Git\\bin\\bash.exe"));
    }
    candidates
        .into_iter()
        .find(|path| std::path::Path::new(path).exists())
}

fn list_wsl_distros() -> Vec<String> {
    hide_console(&mut std::process::Command::new("wsl.exe"))
        .args(["-l", "-q"])
        .output()
        .map(|output| crate::pi::wsl::parse_wsl_distros(&output.stdout))
        .unwrap_or_default()
}

fn wsl_distro_from(settings: &Value) -> Option<String> {
    let configured = settings.get("wslDistro").and_then(Value::as_str).unwrap_or("").trim();
    if !configured.is_empty() {
        return Some(configured.to_string());
    }
    list_wsl_distros().into_iter().next()
}

const POSIX_SHELL_DIRS: [&str; 4] = ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"];

fn posix_shells_in(dirs: &[&str], exists: impl Fn(&str) -> bool) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for (id, label) in [("bash", "bash"), ("zsh", "zsh"), ("fish", "fish")] {
        if dirs.iter().any(|dir| exists(&format!("{dir}/{id}"))) {
            out.push((id.to_string(), label.to_string()));
        }
    }
    out
}

fn available_posix_shells() -> Vec<(String, String)> {
    posix_shells_in(&POSIX_SHELL_DIRS, |path| std::path::Path::new(path).exists())
}

fn availability(settings: &Value, project: &Value) -> Availability {
    let mut git_bash = None;
    let mut wsl_distro = None;
    let mut posix = Vec::new();
    if is_windows() {
        git_bash = find_git_bash();
        wsl_distro = wsl_distro_from(settings);
    } else {
        posix = available_posix_shells();
    }
    let ssh_server = if project.get("kind").and_then(Value::as_str) == Some("ssh") {
        let project_server = project.get("serverId").and_then(Value::as_str);
        let servers = settings.get("sshServers").and_then(Value::as_array).cloned().unwrap_or_default();
        project_server
            .and_then(|id| {
                servers
                    .iter()
                    .find(|server| server.get("id").and_then(Value::as_str) == Some(id))
            })
            .map(|server| ServerRef {
                name: server.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
            })
    } else {
        None
    };
    Availability {
        git_bash,
        wsl_distro,
        ssh_server,
        posix,
    }
}

fn profile_list(is_windows: bool, avail: &Availability) -> Vec<Value> {
    let mut out = Vec::new();
    if is_windows {
        out.push(json!({ "id": "powershell", "label": "PowerShell" }));
        out.push(json!({ "id": "cmd", "label": "cmd" }));
        if avail.git_bash.is_some() {
            out.push(json!({ "id": "gitbash", "label": "Git Bash" }));
        }
        if let Some(distro) = avail.wsl_distro.as_deref() {
            out.push(json!({ "id": "wsl", "label": distro }));
        }
    } else {
        for (id, label) in &avail.posix {
            out.push(json!({ "id": id, "label": label }));
        }
    }
    if let Some(server) = avail.ssh_server.as_ref() {
        out.push(json!({ "id": "ssh", "label": server.name }));
    }
    out
}

fn default_profile_id(kind: &str, is_windows: bool, avail: &Availability) -> String {
    if kind == "ssh" && avail.ssh_server.is_some() {
        return "ssh".to_string();
    }
    if is_windows && kind == "wsl" && avail.wsl_distro.is_some() {
        return "wsl".to_string();
    }
    if is_windows {
        return "powershell".to_string();
    }
    avail
        .posix
        .first()
        .map(|(id, _)| id.clone())
        .unwrap_or_else(|| "bash".to_string())
}

fn profile_label(profile_id: &str, avail: &Availability) -> String {
    match profile_id {
        "powershell" => "PowerShell".to_string(),
        "cmd" => "cmd".to_string(),
        "gitbash" => "Git Bash".to_string(),
        "wsl" => avail.wsl_distro.clone().unwrap_or_else(|| "wsl".to_string()),
        other => other.to_string(),
    }
}

fn wsl_unc_to_posix(path: &str) -> Option<String> {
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

fn wsl_args(distro: &str, wsl_cwd: Option<&str>) -> Vec<String> {
    let mut args = vec!["-d".to_string(), distro.to_string()];
    if let Some(cwd) = wsl_cwd {
        args.push("--cd".to_string());
        args.push(cwd.to_string());
    }
    args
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

fn wsl_cwd_for(distro: &str, dir: &str) -> Option<String> {
    if let Some(posix) = wsl_unc_to_posix(dir) {
        return Some(posix);
    }
    if dir.starts_with('/') {
        return Some(dir.to_string());
    }
    wslpath_probe(distro, dir)
}

fn resolve_local_spawn(
    profile_id: &str,
    dir: &str,
    avail: &Availability,
    is_windows: bool,
) -> Option<(String, Vec<String>)> {
    match profile_id {
        "powershell" if is_windows => Some(("powershell.exe".to_string(), vec!["-NoLogo".to_string()])),
        "cmd" if is_windows => Some(("cmd.exe".to_string(), Vec::new())),
        "gitbash" if is_windows => avail
            .git_bash
            .as_ref()
            .map(|path| (path.clone(), vec!["-i".to_string(), "-l".to_string()])),
        "bash" | "zsh" | "fish" => Some((profile_id.to_string(), vec!["-l".to_string()])),
        "wsl" if is_windows => {
            let distro = avail.wsl_distro.as_ref()?;
            let cwd = wsl_cwd_for(distro, dir);
            Some(("wsl.exe".to_string(), wsl_args(distro, cwd.as_deref())))
        }
        _ => None,
    }
}

fn select_ssh_server<'a>(project: &'a Value, servers: &'a [Value], server_arg: Option<&str>) -> Option<&'a Value> {
    let explicit = server_arg.filter(|value| !value.is_empty());
    if let Some(id) = explicit {
        return servers
            .iter()
            .find(|server| server.get("id").and_then(Value::as_str) == Some(id));
    }
    if project.get("kind").and_then(Value::as_str) == Some("ssh") {
        let project_server = project.get("serverId").and_then(Value::as_str)?;
        return servers
            .iter()
            .find(|server| server.get("id").and_then(Value::as_str) == Some(project_server));
    }
    None
}

fn ssh_cwd_for(project: &Value, server: &Value) -> String {
    if project.get("kind").and_then(Value::as_str) == Some("ssh")
        && project.get("serverId").and_then(Value::as_str) == server.get("id").and_then(Value::as_str)
    {
        return project.get("dir").and_then(Value::as_str).unwrap_or("").to_string();
    }
    server
        .get("workingDir")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

struct SshTarget {
    id: String,
    name: String,
    host: String,
    port: u16,
    user: String,
    auth: String,
    key_path: Option<String>,
    cwd: String,
}

fn ssh_target_from(server: &Value, cwd: String) -> Option<SshTarget> {
    Some(SshTarget {
        id: server.get("id").and_then(Value::as_str)?.to_string(),
        name: server.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
        host: server.get("host").and_then(Value::as_str)?.to_string(),
        port: server.get("port").and_then(Value::as_u64).unwrap_or(22) as u16,
        user: server.get("user").and_then(Value::as_str)?.to_string(),
        auth: server.get("auth").and_then(Value::as_str).unwrap_or("password").to_string(),
        key_path: server
            .get("keyPath")
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty())
            .map(str::to_string),
        cwd,
    })
}

fn ssh_auth_for(target: &SshTarget) -> Result<Auth, String> {
    match target.auth.as_str() {
        "password" => Ok(Auth::Password(secrets::ssh_secret(&target.id, "password").unwrap_or_default())),
        "key" => {
            let path = target
                .key_path
                .as_deref()
                .filter(|path| !path.is_empty())
                .ok_or_else(|| "ssh key path is missing".to_string())?;
            Ok(Auth::Key {
                path: PathBuf::from(path),
                passphrase: secrets::ssh_secret(&target.id, "keyPassphrase"),
            })
        }
        "agent" => Ok(Auth::Agent),
        _ => Err("unsupported ssh auth".to_string()),
    }
}

#[derive(Default)]
struct Utf8Decoder {
    tail: Vec<u8>,
}

impl Utf8Decoder {
    fn decode(&mut self, bytes: &[u8]) -> String {
        let mut buffer = std::mem::take(&mut self.tail);
        buffer.extend_from_slice(bytes);
        let mut out = String::with_capacity(buffer.len());
        let mut index = 0usize;
        let mut incomplete: Option<usize> = None;
        while index < buffer.len() {
            let byte = buffer[index];
            if byte < 0x80 {
                out.push(byte as char);
                index += 1;
                continue;
            }
            let need = match byte {
                0xC0..=0xDF => 2usize,
                0xE0..=0xEF => 3,
                0xF0..=0xF7 => 4,
                _ => {
                    out.push('\u{FFFD}');
                    index += 1;
                    continue;
                }
            };
            if index + need > buffer.len() {
                incomplete = Some(index);
                break;
            }
            if buffer[index + 1..index + need].iter().any(|byte| byte & 0xC0 != 0x80) {
                out.push('\u{FFFD}');
                index += 1;
                continue;
            }
            match std::str::from_utf8(&buffer[index..index + need]) {
                Ok(text) => {
                    out.push_str(text);
                    index += need;
                }
                Err(_) => {
                    out.push('\u{FFFD}');
                    index += 1;
                }
            }
        }
        self.tail = match incomplete {
            Some(start) => buffer[start..].to_vec(),
            None => Vec::new(),
        };
        out
    }
}

enum SshCmd {
    Input(Vec<u8>),
    Resize(u32, u32),
    Close,
}

struct LocalSession {
    master: Box<dyn MasterPty + Send>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

struct SshSession {
    cmd_tx: mpsc::UnboundedSender<SshCmd>,
}

enum Session {
    Local(LocalSession),
    Ssh(SshSession),
}

pub struct TerminalHub {
    events: broadcast::Sender<ServerFrame>,
    sessions: Mutex<HashMap<String, Session>>,
}

impl TerminalHub {
    pub fn new(events: broadcast::Sender<ServerFrame>) -> Self {
        Self {
            events,
            sessions: Mutex::new(HashMap::new()),
        }
    }

    fn remove(&self, id: &str) {
        self.sessions.lock().unwrap().remove(id);
    }
}

impl Drop for TerminalHub {
    fn drop(&mut self) {
        if let Ok(mut sessions) = self.sessions.lock() {
            for (_, session) in sessions.drain() {
                match session {
                    Session::Local(mut local) => {
                        let _ = local.killer.kill();
                    }
                    Session::Ssh(ssh) => {
                        let _ = ssh.cmd_tx.send(SshCmd::Close);
                    }
                }
            }
        }
    }
}

fn emit_data(events: &broadcast::Sender<ServerFrame>, id: &str, decoder: &mut Utf8Decoder, bytes: &[u8]) {
    let text = decoder.decode(bytes);
    if text.is_empty() {
        return;
    }
    let _ = events.send(ServerFrame::Event {
        channel: "term:data".to_string(),
        value: json!({ "id": id, "data": text }),
    });
}

fn emit_exit(events: &broadcast::Sender<ServerFrame>, id: &str, code: u32) {
    let _ = events.send(ServerFrame::Event {
        channel: "term:exit".to_string(),
        value: json!({ "id": id, "code": code }),
    });
}

fn new_id() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("system RNG unavailable");
    let mut out = String::with_capacity(32);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn spawn_local(
    profile_id: &str,
    dir: &str,
    avail: &Availability,
    is_windows: bool,
    events: broadcast::Sender<ServerFrame>,
    hub: Arc<TerminalHub>,
    id: String,
) -> Result<(), String> {
    let (file, args) = resolve_local_spawn(profile_id, dir, avail, is_windows)
        .ok_or_else(|| "Profile is not available".to_string())?;
    let pty = native_pty_system();
    let pair = pty
        .openpty(PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|error| error.to_string())?;
    let mut builder = CommandBuilder::new(file.as_str());
    for arg in &args {
        builder.arg(arg.as_str());
    }
    builder.env("TERM", "xterm-256color");
    builder.cwd(dir);
    let mut child = pair.slave.spawn_command(builder).map_err(|error| error.to_string())?;
    let reader = pair.master.try_clone_reader().map_err(|error| error.to_string())?;
    let writer = pair.master.take_writer().map_err(|error| error.to_string())?;
    let killer = child.clone_killer();
    hub.sessions.lock().unwrap().insert(
        id.clone(),
        Session::Local(LocalSession {
            master: pair.master,
            writer: Mutex::new(writer),
            killer,
        }),
    );

    let read_events = events.clone();
    let read_id = id.clone();
    std::thread::spawn(move || {
        let mut reader = reader;
        let mut decoder = Utf8Decoder::default();
        let mut buffer = [0u8; 8192];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => emit_data(&read_events, &read_id, &mut decoder, &buffer[..count]),
                Err(_) => break,
            }
        }
    });

    let wait_events = events;
    let wait_hub = hub;
    let wait_id = id;
    std::thread::spawn(move || {
        let status = child.wait();
        let code = status.map(|status| status.exit_code()).unwrap_or(0);
        emit_exit(&wait_events, &wait_id, code);
        wait_hub.remove(&wait_id);
    });
    Ok(())
}

async fn spawn_ssh(target: SshTarget, events: broadcast::Sender<ServerFrame>, hub: Arc<TerminalHub>, id: String) -> Result<(), String> {
    let known_hosts = user_data_dir().join("ssh-known-hosts.json");
    let server = SshServer {
        host: target.host.clone(),
        port: target.port,
        user: target.user.clone(),
    };
    let auth = ssh_auth_for(&target)?;
    let (_handle, mut channel) = with_channel(&server, auth, &known_hosts, |handle| {
        let handle = Arc::clone(handle);
        Box::pin(async move {
            let channel = handle
                .channel_open_session()
                .await
                .map_err(|error| format!("ssh channel open failed: {error}"))?;
            channel
                .request_pty(false, "xterm-256color", 80, 24, 0, 0, &[])
                .await
                .map_err(|error| format!("ssh pty request failed: {error}"))?;
            channel
                .request_shell(false)
                .await
                .map_err(|error| format!("ssh shell request failed: {error}"))?;
            Ok(channel)
        })
    })
    .await?;
    if !target.cwd.is_empty() {
        let prelude = format!("cd {} && clear\n", shell_quote(&target.cwd));
        channel
            .data_bytes(prelude.into_bytes())
            .await
            .map_err(|error| format!("ssh prelude failed: {error}"))?;
    }

    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();
    hub.sessions
        .lock()
        .unwrap()
        .insert(id.clone(), Session::Ssh(SshSession { cmd_tx }));
    let task_events = events;
    let task_hub = hub;
    let task_id = id;
    tokio::spawn(async move {
        let mut decoder = Utf8Decoder::default();
        let mut exit_code = 0u32;
        loop {
            tokio::select! {
                cmd = cmd_rx.recv() => {
                    match cmd {
                        Some(SshCmd::Input(bytes)) => {
                            if channel.data_bytes(bytes).await.is_err() {
                                break;
                            }
                        }
                        Some(SshCmd::Resize(cols, rows)) => {
                            if channel.window_change(cols, rows, 0, 0).await.is_err() {
                                break;
                            }
                        }
                        Some(SshCmd::Close) => {
                            let _ = channel.close().await;
                            let _ = channel.eof().await;
                            break;
                        }
                        None => {
                            let _ = channel.close().await;
                            break;
                        }
                    }
                }
                msg = channel.wait() => {
                    match msg {
                        Some(russh::ChannelMsg::Data { data }) => emit_data(&task_events, &task_id, &mut decoder, &data),
                        Some(russh::ChannelMsg::ExtendedData { data, .. }) => emit_data(&task_events, &task_id, &mut decoder, &data),
                        Some(russh::ChannelMsg::ExitStatus { exit_status }) => exit_code = exit_status,
                        Some(russh::ChannelMsg::Close) | Some(russh::ChannelMsg::Eof) | None => break,
                        _ => {}
                    }
                }
            }
        }
        emit_exit(&task_events, &task_id, exit_code);
        task_hub.remove(&task_id);
    });
    Ok(())
}

fn body(id: u64, value: Value) -> ServerFrame {
    ServerFrame::Result {
        id,
        ok: true,
        value: Some(value),
        error: None,
    }
}

fn profiles(id: u64, args: &[Value]) -> ServerFrame {
    let project = match args.first() {
        Some(value) if value.is_object() => value,
        _ => return body(id, json!({ "ok": false, "error": "invalid project", "profiles": [], "defaultProfileId": null })),
    };
    let settings = settings::get();
    let avail = availability(&settings, project);
    let kind = project.get("kind").and_then(Value::as_str).unwrap_or("");
    let list = profile_list(is_windows(), &avail);
    let default = default_profile_id(kind, is_windows(), &avail);
    body(id, json!({ "ok": true, "error": null, "profiles": list, "defaultProfileId": default }))
}

async fn create(id: u64, args: &[Value], hub: Arc<TerminalHub>) -> ServerFrame {
    let project = match args.first() {
        Some(value) if value.is_object() => value.clone(),
        _ => return body(id, json!({ "ok": false, "error": "invalid project", "terminal": null })),
    };
    let settings = settings::get();
    let avail = availability(&settings, &project);
    let kind = project.get("kind").and_then(Value::as_str).unwrap_or("");
    let dir = project.get("dir").and_then(Value::as_str).unwrap_or("");
    let requested = args
        .get(1)
        .and_then(Value::as_str)
        .filter(|profile| PROFILE_IDS.contains(profile))
        .map(str::to_string);
    let profile_id = requested.unwrap_or_else(|| default_profile_id(kind, is_windows(), &avail));
    let terminal_id = new_id();

    if profile_id == "ssh" {
        let servers = settings.get("sshServers").and_then(Value::as_array).cloned().unwrap_or_default();
        let server = select_ssh_server(&project, &servers, args.get(2).and_then(Value::as_str));
        let target = server.and_then(|server| ssh_target_from(server, ssh_cwd_for(&project, server)));
        let target = match target {
            Some(target) => target,
            None => return body(id, json!({ "ok": false, "error": "Profile is not available", "terminal": null })),
        };
        let label = target.name.clone();
        let server_id = target.id.clone();
        if let Err(error) = spawn_ssh(target, hub.events.clone(), hub.clone(), terminal_id.clone()).await {
            return body(id, json!({ "ok": false, "error": error, "terminal": null }));
        }
        return body(
            id,
            json!({ "ok": true, "error": null, "terminal": { "id": terminal_id, "profileId": "ssh", "label": label, "serverId": server_id } }),
        );
    }

    let label = profile_label(&profile_id, &avail);
    if let Err(error) = spawn_local(
        &profile_id,
        dir,
        &avail,
        is_windows(),
        hub.events.clone(),
        hub.clone(),
        terminal_id.clone(),
    ) {
        return body(id, json!({ "ok": false, "error": error, "terminal": null }));
    }
    body(id, json!({ "ok": true, "error": null, "terminal": { "id": terminal_id, "profileId": profile_id, "label": label } }))
}

fn close(id: u64, args: &[Value], hub: &TerminalHub) -> ServerFrame {
    let terminal_id = match args.first().and_then(Value::as_str).filter(|value| !value.is_empty()) {
        Some(terminal_id) => terminal_id,
        None => return body(id, json!({ "ok": false, "error": "Invalid request" })),
    };
    if let Some(session) = hub.sessions.lock().unwrap().remove(terminal_id) {
        match session {
            Session::Local(mut local) => {
                let _ = local.killer.kill();
            }
            Session::Ssh(ssh) => {
                let _ = ssh.cmd_tx.send(SshCmd::Close);
            }
        }
    }
    body(id, json!({ "ok": true, "error": null }))
}

fn input(id: u64, args: &[Value], hub: &TerminalHub) -> ServerFrame {
    let terminal_id = args.first().and_then(Value::as_str);
    let data = args.get(1).and_then(Value::as_str);
    if let (Some(terminal_id), Some(data)) = (terminal_id, data) {
        if let Some(session) = hub.sessions.lock().unwrap().get(terminal_id) {
            match session {
                Session::Local(local) => {
                    let mut writer = local.writer.lock().unwrap();
                    let _ = writer.write_all(data.as_bytes());
                    let _ = writer.flush();
                }
                Session::Ssh(ssh) => {
                    let _ = ssh.cmd_tx.send(SshCmd::Input(data.as_bytes().to_vec()));
                }
            }
        }
    }
    body(id, json!({ "ok": true, "error": null }))
}

fn resize(id: u64, args: &[Value], hub: &TerminalHub) -> ServerFrame {
    let terminal_id = args.first().and_then(Value::as_str);
    let cols = args.get(1).and_then(Value::as_u64);
    let rows = args.get(2).and_then(Value::as_u64);
    if let (Some(terminal_id), Some(cols), Some(rows)) = (terminal_id, cols, rows) {
        if let Some(session) = hub.sessions.lock().unwrap().get(terminal_id) {
            match session {
                Session::Local(local) => {
                    let _ = local.master.resize(PtySize {
                        rows: rows as u16,
                        cols: cols as u16,
                        pixel_width: 0,
                        pixel_height: 0,
                    });
                }
                Session::Ssh(ssh) => {
                    let _ = ssh.cmd_tx.send(SshCmd::Resize(cols as u32, rows as u32));
                }
            }
        }
    }
    body(id, json!({ "ok": true, "error": null }))
}

pub async fn invoke(frame: &ClientFrame, hub: Arc<TerminalHub>) -> ServerFrame {
    match frame.channel.as_str() {
        "term:profiles" => profiles(frame.id, &frame.args),
        "term:create" => create(frame.id, &frame.args, hub).await,
        "term:close" => close(frame.id, &frame.args, &hub),
        "term:input" => input(frame.id, &frame.args, &hub),
        "term:resize" => resize(frame.id, &frame.args, &hub),
        _ => ServerFrame::Result {
            id: frame.id,
            ok: false,
            value: None,
            error: Some("not_ported".to_string()),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn availability_fixture(git: Option<&str>, wsl: Option<&str>, ssh: Option<&str>, posix: &[(&str, &str)]) -> Availability {
        Availability {
            git_bash: git.map(str::to_string),
            wsl_distro: wsl.map(str::to_string),
            ssh_server: ssh.map(|name| ServerRef { name: name.to_string() }),
            posix: posix.iter().map(|(id, label)| (id.to_string(), label.to_string())).collect(),
        }
    }

    fn ids(list: &[Value]) -> Vec<String> {
        list.iter().map(|profile| profile["id"].as_str().unwrap().to_string()).collect()
    }

    #[test]
    fn profile_lists_follow_availability() {
        let full = availability_fixture(Some("bash"), Some("Ubuntu"), Some("srv"), &[]);
        assert_eq!(ids(&profile_list(true, &full)), vec!["powershell", "cmd", "gitbash", "wsl", "ssh"]);
        assert_eq!(profile_list(true, &full)[0]["label"], "PowerShell");
        assert_eq!(profile_list(true, &full)[3]["label"], "Ubuntu");
        assert_eq!(profile_list(true, &full)[4]["label"], "srv");

        let minimal = availability_fixture(None, None, None, &[]);
        assert_eq!(ids(&profile_list(true, &minimal)), vec!["powershell", "cmd"]);

        let posix = availability_fixture(None, None, None, &[("bash", "bash"), ("zsh", "zsh")]);
        assert_eq!(ids(&profile_list(false, &posix)), vec!["bash", "zsh"]);
    }

    #[test]
    fn default_profile_id_follows_rules() {
        let with_ssh = availability_fixture(None, None, Some("srv"), &[]);
        assert_eq!(default_profile_id("ssh", true, &with_ssh), "ssh");
        let with_wsl = availability_fixture(None, Some("Ubuntu"), None, &[]);
        assert_eq!(default_profile_id("wsl", true, &with_wsl), "wsl");
        assert_eq!(default_profile_id("native", true, &with_wsl), "powershell");
        assert_eq!(default_profile_id("native", false, &availability_fixture(None, None, None, &[("zsh", "zsh")])), "zsh");
        assert_eq!(default_profile_id("native", false, &availability_fixture(None, None, None, &[])), "bash");
    }

    #[test]
    fn wsl_argv_and_unc_conversion() {
        assert_eq!(wsl_args("Ubuntu", None), vec!["-d", "Ubuntu"]);
        assert_eq!(wsl_args("Ubuntu", Some("/home")), vec!["-d", "Ubuntu", "--cd", "/home"]);
        assert_eq!(wsl_unc_to_posix("\\\\wsl.localhost\\Ubuntu\\home\\me"), Some("/home/me".to_string()));
        assert_eq!(wsl_unc_to_posix("\\\\wsl$\\Ubuntu"), Some("/".to_string()));
        assert_eq!(wsl_unc_to_posix("C:\\projects"), None);
    }

    #[test]
    fn ssh_target_selection_and_prelude() {
        let server = json!({"id":"s1","name":"box","host":"h","port":22,"user":"u","auth":"password","workingDir":" /srv/app "});
        let native = json!({"kind":"native","dir":"D:\\local"});
        assert!(select_ssh_server(&native, &[server.clone()], Some("s1")).is_some());
        assert!(select_ssh_server(&native, &[server.clone()], None).is_none());
        assert_eq!(ssh_cwd_for(&native, &server), "/srv/app");
        let own = json!({"kind":"ssh","dir":"/remote","serverId":"s1"});
        assert!(select_ssh_server(&own, &[server.clone()], None).is_some());
        assert_eq!(ssh_cwd_for(&own, &server), "/remote");
        assert!(select_ssh_server(&json!({"kind":"native"}), &[], Some("ghost")).is_none());

        let prelude = format!("cd {} && clear\n", shell_quote("/srv/my dir"));
        assert_eq!(prelude, "cd '/srv/my dir' && clear\n");
    }

    #[test]
    fn ssh_agent_auth_is_supported() {
        let target = SshTarget {
            id: "s1".to_string(),
            name: "box".to_string(),
            host: "h".to_string(),
            port: 22,
            user: "u".to_string(),
            auth: "agent".to_string(),
            key_path: None,
            cwd: String::new(),
        };
        assert!(matches!(ssh_auth_for(&target), Ok(Auth::Agent)));
    }

    #[test]
    fn resolve_local_spawn_rejects_windows_profiles_on_posix() {
        let avail = availability_fixture(Some("bash"), Some("Ubuntu"), None, &[("bash", "bash")]);
        assert_eq!(resolve_local_spawn("powershell", "/tmp", &avail, false), None);
        assert_eq!(resolve_local_spawn("cmd", "/tmp", &avail, false), None);
        assert_eq!(resolve_local_spawn("gitbash", "/tmp", &avail, false), None);
        assert_eq!(resolve_local_spawn("wsl", "/tmp", &avail, false), None);
        assert_eq!(
            resolve_local_spawn("bash", "/tmp", &avail, false),
            Some(("bash".to_string(), vec!["-l".to_string()]))
        );
        assert_eq!(
            resolve_local_spawn("powershell", "C:\\proj", &avail, true),
            Some(("powershell.exe".to_string(), vec!["-NoLogo".to_string()]))
        );
    }

    #[test]
    fn utf8_decoder_holds_tail_and_replaces_invalid() {
        let mut decoder = Utf8Decoder::default();
        let sequence = [0xE4u8, 0xB8, 0xAD];
        assert_eq!(decoder.decode(&sequence[..1]), "");
        assert_eq!(decoder.decode(&sequence[1..]), "\u{4E2D}");
        assert_eq!(decoder.decode(&[0xFFu8]), "\u{FFFD}");
    }

    #[test]
    fn posix_shells_include_homebrew_directories() {
        let fish = posix_shells_in(&POSIX_SHELL_DIRS, |path| path == "/opt/homebrew/bin/fish");
        assert_eq!(fish, vec![("fish".to_string(), "fish".to_string())]);
        let zsh = posix_shells_in(&POSIX_SHELL_DIRS, |path| path == "/usr/local/bin/zsh");
        assert_eq!(zsh, vec![("zsh".to_string(), "zsh".to_string())]);
        assert!(posix_shells_in(&POSIX_SHELL_DIRS, |_| false).is_empty());
    }
}