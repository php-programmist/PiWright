use crate::pi::shell::{bash_command, shell_quote};

pub const WSL_PI_PROBE_SCRIPT: &str = "command -v pi 2>/dev/null || { [ -x \"$HOME/.local/bin/pi\" ] && echo \"$HOME/.local/bin/pi\"; } || { [ -x \"/usr/local/bin/pi\" ] && echo \"/usr/local/bin/pi\"; } || { [ -x \"/usr/bin/pi\" ] && echo \"/usr/bin/pi\"; }";

pub fn parse_wsl_pi_path(stdout: &str) -> Option<String> {
    stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && line.contains("/pi"))
        .next()
        .map(str::to_string)
}

pub fn build_wsl_spawn_args(
    distro: &str,
    wsl_cwd: Option<&str>,
    bash_command: &str,
) -> Vec<String> {
    spawn_args(distro, wsl_cwd, bash_command, "-lic")
}

pub fn build_wsl_spawn_args_plain(
    distro: &str,
    wsl_cwd: Option<&str>,
    bash_command: &str,
) -> Vec<String> {
    spawn_args(distro, wsl_cwd, bash_command, "-c")
}

fn spawn_args(distro: &str, wsl_cwd: Option<&str>, bash_command: &str, shell_flag: &str) -> Vec<String> {
    let mut args = vec!["-d".to_string(), distro.to_string()];
    if let Some(cwd) = wsl_cwd {
        args.push("--cd".to_string());
        args.push(cwd.to_string());
    }
    args.extend([
        "--exec".to_string(),
        "bash".to_string(),
        shell_flag.to_string(),
        bash_command.to_string(),
    ]);
    args
}

pub fn build_wsl_bash_command(
    env: Option<&[(String, String)]>,
    pi_path: &str,
    args: &[String],
) -> String {
    let mut prefix = String::new();
    if let Some(entries) = env {
        for (key, value) in entries {
            prefix.push_str(&format!("export {key}={}; ", shell_quote(value)));
        }
    }
    format!("{prefix}{}", bash_command(pi_path, args))
}

pub fn parse_wsl_distros(buffer: &[u8]) -> Vec<String> {
    let text = if buffer.contains(&0) || buffer.starts_with(&[0xFF, 0xFE]) {
        let bytes = buffer.strip_prefix(&[0xFF, 0xFE]).unwrap_or(buffer);
        let units = bytes
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect::<Vec<u16>>();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(buffer).into_owned()
    };
    text.split('\n')
        .map(|line| line.replace('\r', "").replace('\0', "").trim().to_string())
        .filter(|line| !line.is_empty() && !line.starts_with("docker-desktop"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{build_wsl_spawn_args, build_wsl_spawn_args_plain, parse_wsl_distros, parse_wsl_pi_path};

    #[test]
    fn spawn_args_differ_only_in_shell_flag() {
        assert_eq!(
            build_wsl_spawn_args("Ubuntu", Some("/srv"), "git status"),
            vec!["-d", "Ubuntu", "--cd", "/srv", "--exec", "bash", "-lic", "git status"]
        );
        assert_eq!(
            build_wsl_spawn_args_plain("Ubuntu", Some("/srv"), "git status"),
            vec!["-d", "Ubuntu", "--cd", "/srv", "--exec", "bash", "-c", "git status"]
        );
    }

    #[test]
    fn parse_wsl_pi_path_picks_first_line_with_pi_and_ignores_noise() {
        let stdout = "banner noise\n\n  /home/dev/.local/bin/pi  \n/usr/bin/pi\n";
        assert_eq!(
            parse_wsl_pi_path(stdout).as_deref(),
            Some("/home/dev/.local/bin/pi")
        );
        assert_eq!(parse_wsl_pi_path("only noise\n"), None);
    }

    #[test]
    fn utf16le_buffer_decodes_and_filters() {
        let text = "Ubuntu\r\nAlpine\r\ndocker-desktop-data\r\n\r\n";
        let mut buffer = Vec::new();
        for unit in text.encode_utf16() {
            buffer.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(
            parse_wsl_distros(&buffer),
            vec!["Ubuntu".to_string(), "Alpine".to_string()]
        );
    }

    #[test]
    fn utf16le_bom_does_not_prefix_first_name() {
        let text = "Ubuntu\n";
        let mut buffer = vec![0xFF, 0xFE];
        for unit in text.encode_utf16() {
            buffer.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(parse_wsl_distros(&buffer), vec!["Ubuntu".to_string()]);
    }

    #[test]
    fn plain_utf8_buffer_decodes() {
        assert_eq!(
            parse_wsl_distros(b"Ubuntu\nFedora\n"),
            vec!["Ubuntu".to_string(), "Fedora".to_string()]
        );
    }
}
