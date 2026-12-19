use std::path::{Path, PathBuf};

pub mod native;
pub mod ndjson;
pub mod shell;
pub mod ssh;
pub mod wsl;

use ssh::{login_shell_command, remote_command};

pub enum SpawnPath {
    Native {
        program: String,
        args: Vec<String>,
        raw_tail: Option<String>,
        cwd: Option<PathBuf>,
        env: Vec<(String, String)>,
    },
    Wsl {
        program: String,
        args: Vec<String>,
    },
    Ssh {
        server: ssh::SshServer,
        auth: ssh::Auth,
        pi_path: String,
        args: Vec<String>,
        cwd: Option<String>,
    },
}

impl SpawnPath {
    pub fn ssh_command(&self) -> Option<String> {
        match self {
            SpawnPath::Ssh {
                pi_path, args, cwd, ..
            } => Some(login_shell_command(
                remote_command(&shell::bash_command(pi_path, args), cwd.as_deref()).as_str(),
            )),
            SpawnPath::Native { .. } | SpawnPath::Wsl { .. } => None,
        }
    }
}

pub fn native_plan(
    pi_path: &Path,
    args: &[String],
    cwd: Option<&Path>,
    extra_env: &[(String, String)],
) -> SpawnPath {
    let separator = if cfg!(windows) { ';' } else { ':' };
    let env = native::build_native_env(
        &std::env::vars().collect::<Vec<(String, String)>>(),
        &pi_path.to_string_lossy(),
        extra_env,
        separator,
    );
    if cfg!(windows) {
        let command_line = native::build_windows_command_line(&pi_path.to_string_lossy(), args);
        SpawnPath::Native {
            program: "cmd.exe".to_string(),
            args: vec!["/d".to_string(), "/s".to_string(), "/c".to_string()],
            raw_tail: Some(format!("\"{command_line}\"")),
            cwd: cwd.map(Path::to_path_buf),
            env,
        }
    } else {
        SpawnPath::Native {
            program: pi_path.to_string_lossy().into_owned(),
            args: args.to_vec(),
            raw_tail: None,
            cwd: cwd.map(Path::to_path_buf),
            env,
        }
    }
}

pub fn wsl_plan(
    distro: &str,
    pi_path: &str,
    args: &[String],
    wsl_cwd: Option<&str>,
    env: Option<&[(String, String)]>,
) -> SpawnPath {
    let bash_command = wsl::build_wsl_bash_command(env, pi_path, args);
    SpawnPath::Wsl {
        program: "wsl.exe".to_string(),
        args: wsl::build_wsl_spawn_args(distro, wsl_cwd, &bash_command),
    }
}

pub fn ssh_plan(
    server: ssh::SshServer,
    auth: ssh::Auth,
    pi_path: &str,
    args: &[String],
    cwd: Option<&str>,
) -> SpawnPath {
    SpawnPath::Ssh {
        server,
        auth,
        pi_path: pi_path.to_string(),
        args: args.to_vec(),
        cwd: cwd.map(str::to_string),
    }
}
