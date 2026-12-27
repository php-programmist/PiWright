mod apply;
mod echo;
pub(crate) mod russh_sftp;
mod service;
mod sync;
pub(crate) mod watch;

pub use service::invoke;
pub use sync::after_files;
pub(crate) use russh_sftp::connect as connect_sftp;
pub(crate) use service::{lookup_server, parent_posix, resolve_auth};

#[derive(Clone)]
pub struct Mapping {
    pub local: String,
    pub remote: String,
}

pub fn map_deploy_path(mappings: &[Mapping], rel_path: &str) -> Option<String> {
    let mut best: Option<&Mapping> = None;
    for mapping in mappings {
        if mapping.local.is_empty() {
            if best.is_none() {
                best = Some(mapping);
            }
            continue;
        }
        if rel_path == mapping.local || rel_path.starts_with(&format!("{}/", mapping.local)) {
            if best.is_none() || mapping.local.len() > best.unwrap().local.len() {
                best = Some(mapping);
            }
        }
    }
    let best = best?;
    let tail = if best.local.is_empty() {
        rel_path.to_string()
    } else {
        rel_path[best.local.len() + 1..].to_string()
    };
    if tail.is_empty() {
        Some(best.remote.clone())
    } else {
        Some(format!("{}/{}", best.remote, tail))
    }
}

pub fn reverse_map_deploy_path(mappings: &[Mapping], remote_path: &str) -> Option<String> {
    let mut best: Option<&Mapping> = None;
    for mapping in mappings {
        if mapping.remote.is_empty() {
            continue;
        }
        if remote_path == mapping.remote || remote_path.starts_with(&format!("{}/", mapping.remote))
        {
            if best.is_none() || mapping.remote.len() > best.unwrap().remote.len() {
                best = Some(mapping);
            }
        }
    }
    let best = best?;
    let tail = &remote_path[best.remote.len()..];
    let rel_tail = tail.strip_prefix('/').unwrap_or(tail);
    if best.local.is_empty() {
        return Some(rel_tail.to_string());
    }
    if rel_tail.is_empty() {
        return Some(best.local.clone());
    }
    Some(format!("{}/{}", best.local, rel_tail))
}

pub fn is_deploy_excluded(exclusions: Option<&[String]>, rel_path: &str) -> bool {
    let Some(items) = exclusions else {
        return false;
    };
    items
        .iter()
        .any(|item| rel_path == item.as_str() || rel_path.starts_with(&format!("{}/", item)))
}

#[derive(Clone)]
pub struct TargetPlan {
    pub deploy_mode: String,
    pub watch_mode: String,
    pub delete_remote: bool,
    pub mappings: Vec<Mapping>,
    pub exclusions: Option<Vec<String>>,
}

fn is_write_target(target: &TargetPlan) -> bool {
    target.deploy_mode == "save" || (target.deploy_mode == "auto" && target.watch_mode == "events")
}

pub fn write_targets(targets: &[TargetPlan]) -> Vec<usize> {
    targets
        .iter()
        .enumerate()
        .filter(|(_, target)| is_write_target(target))
        .map(|(index, _)| index)
        .collect()
}

pub fn delete_targets(targets: &[TargetPlan]) -> Vec<usize> {
    write_targets(targets)
        .into_iter()
        .filter(|index| targets[*index].delete_remote)
        .collect()
}

pub fn turn_targets(targets: &[TargetPlan]) -> Vec<usize> {
    targets
        .iter()
        .enumerate()
        .filter(|(_, target)| target.deploy_mode == "auto" && target.watch_mode == "events")
        .map(|(index, _)| index)
        .collect()
}

pub fn watcher_targets(targets: &[TargetPlan]) -> Vec<usize> {
    targets
        .iter()
        .enumerate()
        .filter(|(_, target)| target.deploy_mode == "auto" && target.watch_mode == "watcher")
        .map(|(index, _)| index)
        .collect()
}

pub fn upload_remote(target: &TargetPlan, rel_path: &str) -> Option<String> {
    if is_deploy_excluded(target.exclusions.as_deref(), rel_path) {
        return None;
    }
    map_deploy_path(&target.mappings, rel_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mapping(local: &str, remote: &str) -> Mapping {
        Mapping {
            local: local.to_string(),
            remote: remote.to_string(),
        }
    }

    fn target(deploy_mode: &str, watch_mode: &str, delete_remote: bool) -> TargetPlan {
        TargetPlan {
            deploy_mode: deploy_mode.to_string(),
            watch_mode: watch_mode.to_string(),
            delete_remote,
            mappings: vec![],
            exclusions: None,
        }
    }

    #[test]
    fn map_deploy_path_prefers_longest_local_prefix() {
        let mappings = vec![mapping("", "/r"), mapping("src", "/s")];
        assert_eq!(
            map_deploy_path(&mappings, "src/a.txt").as_deref(),
            Some("/s/a.txt")
        );
    }

    #[test]
    fn map_deploy_path_empty_local_is_fallback() {
        let mappings = vec![mapping("", "/r")];
        assert_eq!(map_deploy_path(&mappings, "readme").as_deref(), Some("/r/readme"));
    }

    #[test]
    fn map_deploy_path_returns_none_when_unmapped() {
        let mappings = vec![mapping("src", "/s")];
        assert_eq!(map_deploy_path(&mappings, "other/x"), None);
    }

    #[test]
    fn reverse_map_deploy_path_returns_rel_path() {
        let mappings = vec![
            mapping("a-very-long-local-name", "/r"),
            mapping("src", "/r/sub"),
        ];
        assert_eq!(
            reverse_map_deploy_path(&mappings, "/r/sub/a.txt").as_deref(),
            Some("src/a.txt")
        );
    }

    #[test]
    fn is_deploy_excluded_matches_exact_and_inner_paths() {
        assert!(!is_deploy_excluded(None, ".git"));
        assert!(!is_deploy_excluded(Some(&[]), ".git"));

        let exclusions = Some(vec![".git".to_string()]);
        assert!(is_deploy_excluded(exclusions.as_deref(), ".git"));
        assert!(is_deploy_excluded(exclusions.as_deref(), ".git/config"));
        assert!(!is_deploy_excluded(exclusions.as_deref(), ".github"));
    }

    #[test]
    fn write_targets_selects_save_and_auto_events() {
        let targets = vec![
            target("off", "watcher", false),
            target("save", "watcher", false),
            target("auto", "events", false),
            target("auto", "watcher", false),
        ];
        assert_eq!(write_targets(&targets), vec![1, 2]);
    }

    #[test]
    fn delete_targets_requires_delete_remote() {
        let targets = vec![target("save", "watcher", false), target("auto", "events", true)];
        assert_eq!(delete_targets(&targets), vec![1]);
    }

    #[test]
    fn turn_targets_selects_only_auto_events() {
        let targets = vec![
            target("save", "events", false),
            target("auto", "events", false),
            target("auto", "watcher", false),
        ];
        assert_eq!(turn_targets(&targets), vec![1]);
    }

    #[test]
    fn watcher_targets_selects_only_auto_watcher() {
        let targets = vec![
            target("auto", "events", false),
            target("auto", "watcher", false),
            target("save", "watcher", false),
        ];
        assert_eq!(watcher_targets(&targets), vec![1]);
    }

    #[test]
    fn upload_remote_returns_none_for_excluded_and_unmapped() {
        let target = TargetPlan {
            mappings: vec![mapping("src", "/s")],
            exclusions: Some(vec![".git".to_string()]),
            ..target("save", "watcher", false)
        };
        assert_eq!(upload_remote(&target, ".git/config"), None);
        assert_eq!(upload_remote(&target, "other/x"), None);
        assert_eq!(upload_remote(&target, "src/a.txt").as_deref(), Some("/s/a.txt"));
    }
}