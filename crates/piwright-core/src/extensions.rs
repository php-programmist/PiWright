use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::git::exec::wsl_distro;
use crate::settings;
use crate::win_spawn::hide_console;

struct BundledExtension {
    name: &'static str,
    version: &'static str,
    flag: Option<&'static str>,
    files: &'static [(&'static str, &'static str)],
}

const BUNDLED_EXTENSIONS: [BundledExtension; 9] = [
    BundledExtension {
        name: "ask-question",
        version: "ask-question-1",
        flag: None,
        files: &[
            ("index.ts", include_str!("../../../resources/ask-question/index.ts")),
            ("LICENSE", include_str!("../../../resources/ask-question/LICENSE")),
            ("NOTICE", include_str!("../../../resources/ask-question/NOTICE")),
            ("src/core.ts", include_str!("../../../resources/ask-question/src/core.ts")),
            ("src/dialogs.ts", include_str!("../../../resources/ask-question/src/dialogs.ts")),
            ("src/extension.ts", include_str!("../../../resources/ask-question/src/extension.ts")),
            ("src/questionnaire.ts", include_str!("../../../resources/ask-question/src/questionnaire.ts")),
            ("src/rpc.ts", include_str!("../../../resources/ask-question/src/rpc.ts")),
            ("src/schema.ts", include_str!("../../../resources/ask-question/src/schema.ts")),
            ("src/tui.ts", include_str!("../../../resources/ask-question/src/tui.ts")),
        ],
    },
    BundledExtension {
        name: "session-tools",
        version: "session-tools-2",
        flag: None,
        files: &[("index.ts", include_str!("../../../resources/session-tools/index.ts"))],
    },
    BundledExtension {
        name: "telegram-notify",
        version: "telegram-notify-2",
        flag: None,
        files: &[
            ("index.ts", include_str!("../../../resources/telegram-notify/index.ts")),
            ("catalog.ts", include_str!("../../../resources/telegram-notify/catalog.ts")),
        ],
    },
    BundledExtension {
        name: "models-refresh",
        version: "models-refresh-1",
        flag: None,
        files: &[("index.ts", include_str!("../../../resources/models-refresh/index.ts"))],
    },
    BundledExtension {
        name: "subagent-bridge",
        version: "subagent-bridge-1",
        flag: None,
        files: &[("index.ts", include_str!("../../../resources/subagent-bridge/index.ts"))],
    },
    BundledExtension {
        name: "handoff",
        version: "handoff-1",
        flag: Some("handoffEnabled"),
        files: &[
            ("index.ts", include_str!("../../../resources/handoff/index.ts")),
            ("lib/params.ts", include_str!("../../../resources/handoff/lib/params.ts")),
        ],
    },
    BundledExtension {
        name: "loop-stop",
        version: "loop-stop-2",
        flag: Some("loopsEnabled"),
        files: &[("index.ts", include_str!("../../../resources/loop-stop/index.ts"))],
    },
    BundledExtension {
        name: "kanban",
        version: "kanban-23",
        flag: Some("kanbanEnabled"),
        files: &[
            ("index.ts", include_str!("../../../resources/kanban/index.ts")),
            ("lib/core.ts", include_str!("../../../resources/kanban/lib/core.ts")),
            ("lib/root.ts", include_str!("../../../resources/kanban/lib/root.ts")),
            ("lib/store.ts", include_str!("../../../resources/kanban/lib/store.ts")),
            ("lib/tools.ts", include_str!("../../../resources/kanban/lib/tools.ts")),
        ],
    },
    BundledExtension {
        name: "gitlab",
        version: "gitlab-1",
        flag: Some("gitlabEnabled"),
        files: &[
            ("index.ts", include_str!("../../../resources/gitlab/index.ts")),
            ("catalog.ts", include_str!("../../../resources/gitlab/catalog.ts")),
        ],
    },
];

fn enabled_extensions(settings: &Value, project: &Value) -> Vec<&'static BundledExtension> {
    BUNDLED_EXTENSIONS
        .iter()
        .filter(|extension| match extension.flag {
            Some(flag) => settings::advanced_flag(settings, project, flag),
            None => true,
        })
        .collect()
}

fn install_extension(dir: &Path, extension: &BundledExtension) -> std::io::Result<()> {
    let marker = dir.join(".version");
    if let Ok(current) = std::fs::read_to_string(&marker) {
        if current.trim() == extension.version {
            return Ok(());
        }
    }
    std::fs::create_dir_all(dir)?;
    for (rel, text) in extension.files {
        let target = dir.join(rel);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&target, text)?;
    }
    std::fs::write(&marker, format!("{}\n", extension.version))
}

async fn install_extension_ssh(
    fs: &mut Box<dyn crate::files::RemoteFs>,
    dir: &str,
    extension: &BundledExtension,
) -> Result<(), String> {
    let marker = format!("{dir}/.version");
    if let Ok(current) = fs.read(&marker).await {
        if String::from_utf8_lossy(&current).trim() == extension.version {
            return Ok(());
        }
    }
    fs.mkdir_p(dir).await?;
    for (rel, text) in extension.files {
        let target = format!("{dir}/{rel}");
        if let Some(parent) = crate::deploy::parent_posix(&target) {
            fs.mkdir_p(parent).await?;
        }
        fs.write(&target, text.as_bytes()).await?;
    }
    let version = format!("{}\n", extension.version);
    fs.write(&marker, version.as_bytes()).await
}

pub(crate) async fn ensure_piwright_extensions_ssh(
    project: &Value,
    settings: &Value,
    hub: &crate::files::FileHub,
) -> Vec<String> {
    let Some(server_id) = project
        .get("serverId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
    else {
        return Vec::new();
    };
    let Ok(Some(agent_dir)) = crate::mcp::ssh_agent_dir_of(project).await else {
        return Vec::new();
    };
    let mut fs = match hub.remote_factory()(server_id.to_string()).await {
        Ok(fs) => fs,
        Err(error) => {
            log::warn!("bundled extension install failed: {error}");
            return Vec::new();
        }
    };
    let mut paths = Vec::new();
    for extension in enabled_extensions(settings, project) {
        let dir = format!("{agent_dir}/piwright/{}", extension.name);
        if let Err(error) = install_extension_ssh(&mut fs, &dir, extension).await {
            log::warn!("bundled extension install failed: {}: {error}", extension.name);
            continue;
        }
        paths.push(dir);
    }
    paths
}

fn agent_root(kind: &str) -> Option<PathBuf> {
    match kind {
        "native" => crate::mcp::agent_dir(),
        "wsl" => {
            let distro = wsl_distro()?;
            let home = wsl_home(&distro)?;
            Some(PathBuf::from(format!(
                "\\\\wsl.localhost\\{}\\{}\\.pi\\agent",
                distro,
                home.replace('/', "\\")
            )))
        }
        _ => None,
    }
}

fn wsl_home(distro: &str) -> Option<String> {
    let mut command = std::process::Command::new("wsl.exe");
    hide_console(&mut command);
    command.args(["-d", distro, "--exec", "bash", "-lc", "printf %s \"$HOME\""]);
    let output = command.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let home = String::from_utf8_lossy(&output.stdout).trim().to_string();
    home.starts_with('/').then_some(home)
}

fn extension_path(kind: &str, target: &Path) -> String {
    let raw = target.to_string_lossy().into_owned();
    match kind {
        "wsl" => crate::mcp::strip_wsl_unc(&raw).unwrap_or(raw),
        _ => raw,
    }
}

pub(crate) fn ensure_piwright_extensions(project: &Value, settings: &Value) -> Vec<String> {
    let kind = project.get("kind").and_then(Value::as_str).unwrap_or("native");
    let Some(root) = agent_root(kind) else {
        return Vec::new();
    };
    let mut paths = Vec::new();
    for extension in enabled_extensions(settings, project) {
        let target = root.join("piwright").join(extension.name);
        if let Err(error) = install_extension(&target, extension) {
            log::warn!("bundled extension install failed: {}: {error}", extension.name);
            continue;
        }
        paths.push(extension_path(kind, &target));
    }
    paths
}

#[cfg(test)]
mod tests {
    use super::{BUNDLED_EXTENSIONS, enabled_extensions, extension_path, install_extension};
    use serde_json::json;
    use std::path::Path;

    const DEMO_V1: super::BundledExtension = super::BundledExtension {
        name: "demo",
        version: "demo-1",
        flag: None,
        files: &[("index.ts", "content"), ("lib/params.ts", "content")],
    };

    const DEMO_V2: super::BundledExtension = super::BundledExtension {
        name: "demo",
        version: "demo-2",
        flag: None,
        files: &[("index.ts", "new content"), ("lib/params.ts", "new content")],
    };

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("pwr-ext-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    fn walk_rel(root: &Path, dir: &Path, out: &mut Vec<String>) {
        let entries = std::fs::read_dir(dir).expect("read_dir");
        for entry in entries {
            let path = entry.expect("entry").path();
            if path.is_dir() {
                walk_rel(root, &path, out);
            } else {
                out.push(
                    path.strip_prefix(root)
                        .expect("under root")
                        .to_string_lossy()
                        .replace('\\', "/"),
                );
            }
        }
    }

    #[test]
    fn file_maps_match_resources_listing() {
        let resources = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../resources");
        for extension in &BUNDLED_EXTENSIONS {
            assert!(!extension.files.is_empty());
            let dir = resources.join(extension.name);
            let mut on_disk = Vec::new();
            walk_rel(&dir, &dir, &mut on_disk);
            on_disk.sort();
            let mut embedded: Vec<&str> = extension.files.iter().map(|(rel, _)| *rel).collect();
            embedded.sort();
            assert_eq!(on_disk, embedded, "file map mismatch for {}", extension.name);
        }
    }

    #[test]
    fn fresh_install_writes_files_and_version_marker() {
        let dir = temp_dir("fresh");
        install_extension(&dir, &DEMO_V1).expect("install");
        assert_eq!(std::fs::read_to_string(dir.join("index.ts")).ok().as_deref(), Some("content"));
        assert_eq!(std::fs::read_to_string(dir.join("lib").join("params.ts")).ok().as_deref(), Some("content"));
        assert_eq!(std::fs::read_to_string(dir.join(".version")).ok().as_deref(), Some("demo-1\n"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn same_version_skips_rewrite() {
        let dir = temp_dir("skip");
        install_extension(&dir, &DEMO_V1).expect("install");
        std::fs::write(dir.join("index.ts"), "tampered").expect("tamper");
        install_extension(&dir, &DEMO_V1).expect("skip install");
        assert_eq!(std::fs::read_to_string(dir.join("index.ts")).ok().as_deref(), Some("tampered"));
        assert_eq!(std::fs::read_to_string(dir.join(".version")).ok().as_deref(), Some("demo-1\n"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn version_mismatch_recopies() {
        let dir = temp_dir("mismatch");
        install_extension(&dir, &DEMO_V1).expect("install");
        std::fs::write(dir.join("index.ts"), "tampered").expect("tamper");
        install_extension(&dir, &DEMO_V2).expect("recopy");
        assert_eq!(std::fs::read_to_string(dir.join("index.ts")).ok().as_deref(), Some("new content"));
        assert_eq!(std::fs::read_to_string(dir.join(".version")).ok().as_deref(), Some("demo-2\n"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn flag_gating_and_order() {
        let project = json!({ "kind": "native", "dir": "D:/proj" });
        let plain = enabled_extensions(&json!({}), &project);
        assert_eq!(
            plain.iter().map(|e| e.name).collect::<Vec<_>>(),
            vec!["ask-question", "session-tools", "telegram-notify", "models-refresh", "subagent-bridge"]
        );

        let all = json!({
            "handoffEnabled": true,
            "loopsEnabled": true,
            "kanbanEnabled": true,
            "gitlabEnabled": true
        });
        assert_eq!(
            enabled_extensions(&all, &project).iter().map(|e| e.name).collect::<Vec<_>>(),
            vec![
                "ask-question",
                "session-tools",
                "telegram-notify",
                "models-refresh",
                "subagent-bridge",
                "handoff",
                "loop-stop",
                "kanban",
                "gitlab"
            ]
        );

        let kanban_only = json!({ "kanbanEnabled": true });
        let names: Vec<&str> = enabled_extensions(&kanban_only, &project).iter().map(|e| e.name).collect();
        assert_eq!(names.last().copied(), Some("kanban"));
        assert!(!names.contains(&"handoff") && !names.contains(&"loop-stop"));
    }

    #[test]
    fn project_advanced_override_enables_flag() {
        let dir = "D:/proj";
        let project = json!({ "kind": "native", "dir": dir });
        let key = crate::settings::project_key("native", dir);
        let settings = json!({ "projectAdvanced": { key: { "kanbanEnabled": true, "gitlabEnabled": true } } });
        let names: Vec<&str> = enabled_extensions(&settings, &project).iter().map(|e| e.name).collect();
        assert!(names.contains(&"kanban"));
        assert_eq!(names.last().copied(), Some("gitlab"));
    }

    #[test]
    fn extension_paths_native_and_wsl_forms() {
        let (root, expected) = if cfg!(windows) {
            (
                Path::new("C:\\Users\\dev\\.pi\\agent"),
                "C:\\Users\\dev\\.pi\\agent\\piwright\\kanban",
            )
        } else {
            (Path::new("/home/dev/.pi/agent"), "/home/dev/.pi/agent/piwright/kanban")
        };
        let target = root.join("piwright").join("kanban");
        assert_eq!(extension_path("native", &target), expected);

        let unc = Path::new("\\\\wsl.localhost\\Ubuntu\\home\\dev\\.pi\\agent\\piwright\\kanban");
        assert_eq!(extension_path("wsl", &unc), "/home/dev/.pi/agent/piwright/kanban");
    }
}