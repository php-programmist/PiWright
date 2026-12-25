use std::path::Path;

use tokio::process::Command;

use crate::pi::shell::quote_windows_arg;

pub fn resolve_local_pi(
    settings_path: Option<&str>,
    path_dirs: &[String],
    exe_names: &[&str],
    candidates: &[String],
    exists: &dyn Fn(&str) -> bool,
) -> Option<String> {
    if let Some(path) = settings_path {
        if !path.trim().is_empty() && exists(path) {
            return Some(path.to_string());
        }
    }
    for dir in path_dirs {
        let base = dir.trim().trim_end_matches(['\\', '/']);
        let separator = if base.contains('\\') { '\\' } else { '/' };
        for name in exe_names {
            let candidate = format!("{base}{separator}{name}");
            if exists(&candidate) {
                return Some(candidate);
            }
        }
    }
    candidates
        .iter()
        .find(|candidate| exists(candidate))
        .cloned()
}

pub fn windows_pi_candidates(home: &str) -> Vec<String> {
    let home = home.trim_end_matches(['\\', '/']);
    vec![Path::new(home)
        .join(".pi")
        .join("agent")
        .join("bin")
        .join("pi.cmd")
        .to_string_lossy()
        .into_owned()]
}

pub fn posix_pi_candidates(home: &str) -> Vec<String> {
    let home = home.trim_end_matches(['\\', '/']);
    vec![
        format!("{home}/.local/bin/pi"),
        format!("{home}/.pi/agent/bin/pi"),
    ]
}

pub fn path_dirs_from_env(path_env: Option<&str>, separator: char) -> Vec<String> {
    path_env
        .unwrap_or("")
        .split(separator)
        .map(str::trim)
        .map(|dir| dir.trim_end_matches(['\\', '/']))
        .filter(|dir| !dir.is_empty())
        .map(str::to_string)
        .collect()
}

pub fn build_native_env(
    base: &[(String, String)],
    pi_path: &str,
    extra: &[(String, String)],
    separator: char,
) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = Vec::new();
    let mut original_path = String::new();
    for (key, value) in base {
        if key.eq_ignore_ascii_case("path") {
            original_path.clone_from(value);
        } else {
            env.push((key.clone(), value.clone()));
        }
    }
    let bin_dir = Path::new(pi_path)
        .parent()
        .map(|parent| parent.to_string_lossy().into_owned())
        .unwrap_or_default();
    env.push((
        "PATH".to_string(),
        format!("{bin_dir}{separator}{original_path}"),
    ));
    for (key, value) in extra {
        env.retain(|(existing, _)| !existing.eq_ignore_ascii_case(key));
        env.push((key.clone(), value.clone()));
    }
    env
}

pub fn build_windows_command_line(pi_path: &str, args: &[String]) -> String {
    std::iter::once(pi_path)
        .chain(args.iter().map(String::as_str))
        .map(quote_windows_arg)
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn native_spawn_command(
    program: &str,
    args: &[String],
    raw_tail: Option<&str>,
    cwd: Option<&Path>,
    env: &[(String, String)],
) -> Command {
    let mut command = Command::new(program);
    command
        .args(args)
        .env_clear()
        .envs(
            env.iter()
                .map(|(key, value)| (key.as_str(), value.as_str())),
        )
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    #[cfg(windows)]
    {
        use crate::win_spawn::CREATE_NO_WINDOW;
        command.creation_flags(CREATE_NO_WINDOW);
        if let Some(tail) = raw_tail {
            command.raw_arg(tail);
        }
    }
    command
}

#[cfg(test)]
mod tests {
    use super::{build_native_env, path_dirs_from_env, resolve_local_pi, windows_pi_candidates};

    #[test]
    fn resolve_prefers_settings_then_path_then_candidates() {
        let dirs = vec!["C:\\tools".to_string()];
        let candidates = windows_pi_candidates("C:\\Users\\dev");
        let from_path = resolve_local_pi(
            None,
            &dirs,
            &["pi.cmd", "pi.exe", "pi"],
            &candidates,
            &|path| path == "C:\\tools\\pi.exe",
        );
        assert_eq!(from_path.as_deref(), Some("C:\\tools\\pi.exe"));
        let from_settings = resolve_local_pi(
            Some("D:\\pi.cmd"),
            &dirs,
            &["pi.cmd"],
            &candidates,
            &|path| path == "D:\\pi.cmd",
        );
        assert_eq!(from_settings.as_deref(), Some("D:\\pi.cmd"));
        assert_eq!(
            resolve_local_pi(None, &dirs, &["pi.cmd"], &candidates, &|_| false),
            None
        );
    }

    #[test]
    fn env_keeps_single_path_key_and_overlays_extra() {
        let base = vec![
            ("Path".to_string(), "/usr/bin".to_string()),
            ("HOME".to_string(), "/home/dev".to_string()),
        ];
        let (pi_path, separator, expected_path) = if cfg!(windows) {
            ("C:\\tools\\pi.cmd", ';', "C:\\tools;/usr/bin")
        } else {
            ("/opt/pi/bin/pi", ':', "/opt/pi/bin:/usr/bin")
        };
        let env = build_native_env(
            &base,
            pi_path,
            &[("PI_MODE".to_string(), "rpc".to_string())],
            separator,
        );
        let path_keys: Vec<&(String, String)> = env
            .iter()
            .filter(|(key, _)| key.eq_ignore_ascii_case("path"))
            .collect();
        assert_eq!(path_keys.len(), 1);
        assert_eq!(path_keys[0].1, expected_path);
        assert!(env.contains(&("PI_MODE".to_string(), "rpc".to_string())));
    }

    #[test]
    fn path_dirs_strip_trailing_separators_and_blanks() {
        let dirs = path_dirs_from_env(Some("C:\\a\\; ;C:\\b\\"), ';');
        assert_eq!(dirs, vec!["C:\\a".to_string(), "C:\\b".to_string()]);
    }
}
