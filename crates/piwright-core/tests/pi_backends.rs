use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use piwright_core::pi::ndjson::{ChildIo, NdjsonClient};
use piwright_core::pi::ssh::{Auth, HostKeyState, KnownHosts, SshServer};
use piwright_core::pi::wsl::parse_wsl_distros;
use piwright_core::pi::{native_plan, ssh_plan, wsl_plan, SpawnPath};
use serde_json::json;

#[tokio::test]
async fn fake_pi_echoes_request_line() {
    let mut child = tokio::process::Command::new(env!("CARGO_BIN_EXE_pi_fake"))
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("spawn fake");
    let io = ChildIo::new(&mut child).expect("pipes");
    let mut client = NdjsonClient::new(io);
    let sent = json!({ "id": 7, "type": "get_state" }).to_string();
    let response = client
        .request(7, "get_state", None)
        .await
        .expect("response");
    assert_eq!(response["command"], json!("get_state"));
    assert_eq!(response["success"], json!(true));
    assert_eq!(response["data"]["saw"], json!(sent));
    let status = child.wait().await.expect("wait");
    assert!(status.success());
}

#[test]
fn native_plan_wraps_pi_in_cmd_exe_on_windows_only() {
    let plan = native_plan(
        Path::new("C:\\tools\\pi.cmd"),
        &[String::from("--mode"), String::from("rpc")],
        None,
        &[],
    );
    match plan {
        SpawnPath::Native {
            program,
            args,
            raw_tail,
            ..
        } => {
            if cfg!(windows) {
                assert!(program.ends_with("cmd.exe"));
                assert!(args.iter().any(|arg| arg == "/d"));
                assert!(args.iter().any(|arg| arg == "/s"));
                assert!(args.iter().any(|arg| arg == "/c"));
                let tail = raw_tail.expect("verbatim tail");
                assert!(tail.starts_with('"') && tail.ends_with('"'));
                assert!(tail.contains("\"C:\\tools\\pi.cmd\""));
                assert!(tail.contains("\"--mode\""));
            } else {
                assert_eq!(program, "C:\\tools\\pi.cmd");
                assert_eq!(args, vec!["--mode".to_string(), "rpc".to_string()]);
                assert!(raw_tail.is_none());
            }
        }
        _ => panic!("expected native plan"),
    }
}

#[test]
fn wsl_plan_builds_login_shell_argv() {
    let plan = wsl_plan(
        "Ubuntu",
        "/usr/bin/pi",
        &["--mode".to_string(), "rpc".to_string()],
        Some("/home/dev/proj"),
        None,
    );
    match plan {
        SpawnPath::Wsl { program, args } => {
            assert_eq!(program, "wsl.exe");
            assert_eq!(
                args,
                vec![
                    "-d",
                    "Ubuntu",
                    "--cd",
                    "/home/dev/proj",
                    "--exec",
                    "bash",
                    "-lic",
                    "'/usr/bin/pi' '--mode' 'rpc'"
                ]
            );
        }
        _ => panic!("expected wsl plan"),
    }
    let with_env = wsl_plan(
        "Ubuntu",
        "/usr/bin/pi",
        &[],
        None,
        Some(&[("PI_MODE".to_string(), "rpc".to_string())]),
    );
    match with_env {
        SpawnPath::Wsl { args, .. } => {
            assert_eq!(
                args.last().cloned().unwrap_or_default(),
                "export PI_MODE='rpc'; '/usr/bin/pi'"
            );
        }
        _ => panic!("expected wsl plan"),
    }
}

#[test]
fn ssh_plan_command_uses_login_shell_and_cd() {
    let plan = ssh_plan(
        SshServer {
            host: "srv".to_string(),
            port: 22,
            user: "dev".to_string(),
        },
        Auth::Password("secret".to_string()),
        "/usr/bin/pi",
        &["--mode".to_string()],
        Some("/home/dev"),
    );
    let command = plan.ssh_command().expect("ssh command");
    assert!(command.starts_with("bash -lic 'cd"));
    assert!(command.contains("/home/dev"));
    assert!(command.contains("pi"));
}

#[test]
fn parse_wsl_distros_handles_utf16le_buffer() {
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
fn known_hosts_policy_in_temp_file() {
    let dir = std::env::temp_dir().join(format!("pwr-backends-known-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create dir");
    let path = dir.join("known.json");
    let mut known = KnownHosts::new(path.clone());
    assert!(matches!(
        known.state("host", 22, "sha256:aaa"),
        HostKeyState::New
    ));
    known.remember("host", 22, "sha256:aaa").expect("remember");
    assert!(matches!(
        known.state("HOST", 22, "sha256:aaa"),
        HostKeyState::Ok
    ));
    let stored = std::fs::read(&path).expect("read file");
    assert!(String::from_utf8_lossy(&stored).contains("\"host:22\": \"sha256:aaa\""));
    assert!(matches!(
        known.state("host", 22, "sha256:bbb"),
        HostKeyState::Changed
    ));
    assert_eq!(std::fs::read(&path).expect("read file"), stored);
    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn src_contains_no_include_macros() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    collect_rs_files(&src, &mut files);
    assert!(!files.is_empty());
    for file in files {
        if file.file_name().and_then(OsStr::to_str) == Some("extensions.rs") {
            // Bundled JS tables embed resources/ by design (AGENTS.md architecture).
            continue;
        }
        let text = std::fs::read_to_string(&file).expect("read source");
        assert!(!text.contains("include_str!"), "{}", file.display());
        assert!(!text.contains("include_bytes!"), "{}", file.display());
    }
}

fn collect_rs_files(dir: &Path, files: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).expect("read dir") {
        let path = entry.expect("entry").path();
        if path.is_dir() {
            collect_rs_files(&path, files);
        } else if path.extension().and_then(OsStr::to_str) == Some("rs") {
            files.push(path);
        }
    }
}
