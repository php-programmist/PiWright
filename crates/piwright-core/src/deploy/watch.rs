use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use notify::{RecursiveMode, Watcher};
use serde_json::{json, Value};
use tokio::io::AsyncReadExt;
use tokio::sync::{broadcast, Notify};
use tokio::task::JoinHandle;

use crate::deploy::echo;
use crate::deploy::service::SftpOps;
use crate::deploy::sync::{journal, plans_for, project_label};
use crate::deploy::{upload_remote, watcher_targets, TargetPlan};
use crate::git::exec::{wsl_cwd_for, wsl_distro};
use crate::rpc::frames::ServerFrame;
use crate::settings;
use crate::win_spawn::hide_console;

const DEBOUNCE_MS: u64 = 1500;
const POLL_INTERVAL_MS: u64 = 1500;
const POLL_SLICE_MS: u64 = 250;
const WSL_SCAN_TIMEOUT_MS: u64 = 60_000;
const WATCHER_IGNORES: [&str; 3] = [".git", "node_modules", ".piwright"];
const FIND_FORMAT: &str = "%T@\u{1f}%p\u{1e}";

static EVENTS: OnceLock<broadcast::Sender<ServerFrame>> = OnceLock::new();
static STATES: LazyLock<Mutex<HashMap<String, Entry>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Op {
    Up,
    Del,
}

#[derive(Clone)]
struct Snapshot {
    source: &'static str,
    files: HashMap<String, u64>,
}

struct Wanted {
    project: Value,
    roots: Vec<String>,
    polling: bool,
}

struct Entry {
    roots: Vec<String>,
    polling: bool,
    flush: JoinHandle<()>,
    poll: Option<JoinHandle<()>>,
    watcher: Option<notify::RecommendedWatcher>,
}

#[derive(Default)]
struct Debounce {
    first_ms: Option<u64>,
}

impl Debounce {
    fn add(&mut self, now_ms: u64) {
        if self.first_ms.is_none() {
            self.first_ms = Some(now_ms);
        }
    }

    fn deadline_ms(&self) -> u64 {
        self.first_ms.unwrap_or(0) + DEBOUNCE_MS
    }

    fn due(&self, now_ms: u64) -> bool {
        now_ms >= self.deadline_ms()
    }

    fn clear(&mut self) {
        self.first_ms = None;
    }
}

fn poll_diff(prev: Option<&Snapshot>, next: &Snapshot) -> Vec<(String, Op)> {
    let Some(prev) = prev else {
        return Vec::new();
    };
    if prev.source != next.source {
        return Vec::new();
    }
    let mut changes = Vec::new();
    for (rel, mtime) in &next.files {
        if prev.files.get(rel) != Some(mtime) {
            changes.push((rel.clone(), Op::Up));
        }
    }
    for rel in prev.files.keys() {
        if !next.files.contains_key(rel) {
            changes.push((rel.clone(), Op::Del));
        }
    }
    changes.sort();
    changes
}

fn parse_find_output(stdout: &str, root: &str) -> Vec<(String, u64)> {
    let root_prefix = format!("{root}/");
    let mut out = Vec::new();
    for record in stdout.split('\u{1e}') {
        let Some(sep) = record.find('\u{1f}') else {
            continue;
        };
        if sep == 0 {
            continue;
        }
        let mtime: f64 = match record[..sep].parse::<f64>() {
            Ok(mtime) if mtime.is_finite() => mtime,
            _ => continue,
        };
        let path = &record[sep + 1..];
        let rel = if path == root { "" } else { path.strip_prefix(&root_prefix).unwrap_or("") };
        if rel.is_empty() {
            continue;
        }
        out.push((rel.to_string(), (mtime * 1000.0).round() as u64));
    }
    out
}

#[derive(Debug, PartialEq)]
enum Step {
    Upload { rel: String, remote: String, mtime: u64, size: u64 },
    Delete { rel: String, remote: String },
}

fn plan_steps(
    plan: &TargetPlan,
    items: &[(String, Op)],
    stat: impl Fn(&str) -> Option<(u64, u64)>,
    same: impl Fn(&str, u64, u64) -> bool,
) -> Vec<Step> {
    let mut steps = Vec::new();
    for (rel, op) in items {
        let Some(remote) = upload_remote(plan, rel) else {
            continue;
        };
        match op {
            Op::Up => {
                let Some((mtime, size)) = stat(rel) else {
                    continue;
                };
                if same(rel, mtime, size) {
                    continue;
                }
                steps.push(Step::Upload { rel: rel.clone(), remote, mtime, size });
            }
            Op::Del => {
                if plan.delete_remote {
                    steps.push(Step::Delete { rel: rel.clone(), remote });
                }
            }
        }
    }
    steps
}

fn prefers_poll(kind: &str, dir: &str) -> bool {
    kind == "wsl" || dir.starts_with('\\') || dir.starts_with("//")
}

pub fn init(events: broadcast::Sender<ServerFrame>) {
    let _ = EVENTS.set(events);
}

pub fn reconcile() {
    let settings = settings::get();
    let projects = settings
        .get("projects")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut wanted: HashMap<String, Wanted> = HashMap::new();
    for project in &projects {
        let kind = project.get("kind").and_then(Value::as_str).unwrap_or("");
        if kind == "ssh" {
            continue;
        }
        let Some(dir) = project.get("dir").and_then(Value::as_str) else {
            continue;
        };
        let pairs = plans_for(&settings, project);
        let plans: Vec<TargetPlan> = pairs.iter().map(|(_, plan)| plan.clone()).collect();
        let indexes = watcher_targets(&plans);
        if indexes.is_empty() {
            continue;
        }
        let watcher_plans: Vec<TargetPlan> = indexes.iter().map(|index| plans[*index].clone()).collect();
        let roots = roots_for(dir, &watcher_plans);
        if roots.is_empty() {
            continue;
        }
        wanted.insert(
            settings::project_key(kind, dir),
            Wanted { project: project.clone(), roots, polling: prefers_poll(kind, dir) },
        );
    }
    let mut states = STATES.lock().expect("watch states");
    let keys: Vec<String> = states.keys().cloned().collect();
    for key in &keys {
        let keep = match wanted.get(key) {
            None => false,
            Some(want) => keep_entry(states.get(key).expect("entry present"), &want.roots),
        };
        if keep {
            continue;
        }
        if let Some(entry) = states.remove(key) {
            entry.flush.abort();
            if let Some(poll) = entry.poll {
                poll.abort();
            }
        }
    }
    for (key, want) in wanted {
        if states.contains_key(&key) {
            continue;
        }
        states.insert(key.clone(), start_entry(key, want));
    }
}

pub fn shutdown() {
    if let Ok(mut states) = STATES.lock() {
        for (_, mut entry) in states.drain() {
            entry.watcher.take();
            entry.flush.abort();
            if let Some(poll) = entry.poll {
                poll.abort();
            }
        }
    }
}

fn keep_entry(entry: &Entry, roots: &[String]) -> bool {
    if !entry.polling {
        return true;
    }
    entry.roots == roots
}

fn start_entry(key: String, want: Wanted) -> Entry {
    let pending: Arc<Mutex<HashMap<String, Op>>> = Arc::new(Mutex::new(HashMap::new()));
    let wake = Arc::new(Notify::new());
    let flush = tokio::spawn(flush_loop(want.project.clone(), key, pending.clone(), wake.clone()));
    let (poll, watcher, polling) = if want.polling {
        (
            Some(tokio::spawn(poll_loop(want.project, want.roots.clone(), pending.clone(), wake))),
            None,
            true,
        )
    } else {
        match spawn_native(&want.project, &want.roots, pending.clone(), wake.clone()) {
            Ok(watcher) => (None, Some(watcher), false),
            Err(_) => {
                log::warn!("deploy watcher: notify unavailable, falling back to polling");
                (
                    Some(tokio::spawn(poll_loop(want.project, want.roots.clone(), pending, wake))),
                    None,
                    true,
                )
            }
        }
    };
    Entry { roots: want.roots, polling, flush, poll, watcher }
}

fn roots_for(dir: &str, plans: &[TargetPlan]) -> Vec<String> {
    let mut roots: Vec<String> = Vec::new();
    for plan in plans {
        for mapping in &plan.mappings {
            let root = if mapping.local.is_empty() {
                dir.to_string()
            } else {
                match super::service::join_inside(Path::new(dir), &mapping.local) {
                    Ok(path) => path.to_string_lossy().into_owned(),
                    Err(_) => continue,
                }
            };
            if !roots.contains(&root) {
                roots.push(root);
            }
        }
    }
    roots.sort();
    roots
}

fn spawn_native(
    project: &Value,
    roots: &[String],
    pending: Arc<Mutex<HashMap<String, Op>>>,
    wake: Arc<Notify>,
) -> Result<notify::RecommendedWatcher, notify::Error> {
    let dir = PathBuf::from(project.get("dir").and_then(Value::as_str).unwrap_or(""));
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        let event = match event {
            Ok(event) => event,
            Err(_) => return,
        };
        if matches!(event.kind, notify::EventKind::Access(_)) {
            return;
        }
        let op = match event.kind {
            notify::EventKind::Create(_) | notify::EventKind::Modify(_) => Op::Up,
            notify::EventKind::Remove(_) => Op::Del,
            _ => return,
        };
        for path in &event.paths {
            let Some(rel) = rel_from_notify(&dir, path) else {
                continue;
            };
            if rel.split('/').any(|part| WATCHER_IGNORES.contains(&part)) {
                continue;
            }
            pending.lock().expect("pending").insert(rel, op);
            wake.notify_one();
        }
    })?;
    for root in roots {
        watcher.watch(Path::new(root), RecursiveMode::Recursive)?;
    }
    Ok(watcher)
}

fn rel_from_notify(dir: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(dir).ok()?.to_string_lossy().replace('\\', "/");
    if rel.is_empty() || rel == ".." || rel.starts_with("../") || Path::new(&rel).is_absolute() {
        return None;
    }
    if rel.split('/').any(|part| part == "..") {
        return None;
    }
    Some(rel)
}

async fn flush_loop(project: Value, key: String, pending: Arc<Mutex<HashMap<String, Op>>>, wake: Arc<Notify>) {
    let mut debounce = Debounce::default();
    loop {
        wake.notified().await;
        let now = now_ms();
        if pending.lock().expect("pending").is_empty() {
            continue;
        }
        debounce.add(now);
        if !debounce.due(now) {
            tokio::time::sleep(Duration::from_millis(debounce.deadline_ms() - now)).await;
        }
        let batch: Vec<(String, Op)> = {
            let mut guard = pending.lock().expect("pending");
            debounce.clear();
            guard.drain().collect()
        };
        if batch.is_empty() {
            continue;
        }
        flush_batch(&project, &key, batch).await;
    }
}

async fn poll_loop(project: Value, roots: Vec<String>, pending: Arc<Mutex<HashMap<String, Op>>>, wake: Arc<Notify>) {
    let mut previous = scan_once(&project, &roots).await;
    loop {
        for _ in 0..(POLL_INTERVAL_MS / POLL_SLICE_MS) {
            tokio::time::sleep(Duration::from_millis(POLL_SLICE_MS)).await;
        }
        let next = scan_once(&project, &roots).await;
        let changes = poll_diff(Some(&previous), &next);
        previous = next;
        if changes.is_empty() {
            continue;
        }
        let mut guard = pending.lock().expect("pending");
        for (rel, op) in changes {
            guard.insert(rel, op);
        }
        wake.notify_one();
    }
}

async fn scan_once(project: &Value, roots: &[String]) -> Snapshot {
    let kind = project.get("kind").and_then(Value::as_str).unwrap_or("");
    let dir = project.get("dir").and_then(Value::as_str).unwrap_or("");
    if prefers_poll(kind, dir) {
        if let Some(distro) = wsl_distro() {
            if let Some(files) = scan_via_wsl(&distro, dir, roots).await {
                return Snapshot { source: "wsl", files };
            }
        }
    }
    let mut files = HashMap::new();
    scan_dirs(Path::new(dir), roots, &mut files);
    Snapshot { source: "unc", files }
}

async fn scan_via_wsl(distro: &str, dir: &str, roots: &[String]) -> Option<HashMap<String, u64>> {
    let project_posix = normalize_posix(wsl_cwd_for(distro, dir)?);
    let mut files = HashMap::new();
    for root in roots {
        let root_posix = normalize_posix(wsl_cwd_for(distro, root)?);
        let root_rel = root_rel_within(&project_posix, &root_posix)?;
        let output = run_find(distro, &root_posix).await?;
        for (rel, mtime) in parse_find_output(&String::from_utf8_lossy(&output.stdout), &root_posix) {
            let full = if root_rel.is_empty() { rel } else { format!("{root_rel}/{rel}") };
            files.insert(full, mtime);
        }
    }
    Some(files)
}

fn normalize_posix(path: String) -> String {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() { "/".to_string() } else { trimmed.to_string() }
}

fn root_rel_within(project_posix: &str, root_posix: &str) -> Option<String> {
    if project_posix == root_posix {
        return Some(String::new());
    }
    root_posix.strip_prefix(&format!("{project_posix}/")).map(str::to_string)
}

async fn run_find(distro: &str, posix_root: &str) -> Option<std::process::Output> {
    let mut child = hide_console(&mut tokio::process::Command::new("wsl.exe"))
        .args(["-d", distro, "--exec", "find", posix_root, "-type", "f", "-printf", FIND_FORMAT])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .ok()?;
    let mut stdout_pipe = child.stdout.take()?;
    let mut stderr_pipe = child.stderr.take()?;
    let mut stdout_buf = Vec::new();
    let mut stderr_buf = Vec::new();
    let read = async {
        let _ = stdout_pipe.read_to_end(&mut stdout_buf);
        let _ = stderr_pipe.read_to_end(&mut stderr_buf);
    };
    if tokio::time::timeout(Duration::from_millis(WSL_SCAN_TIMEOUT_MS), read).await.is_err() {
        let _ = child.kill().await;
        return None;
    }
    let status = child.wait().await.ok()?;
    if !matches!(status.code(), Some(0) | Some(1)) {
        return None;
    }
    Some(std::process::Output { status, stdout: stdout_buf, stderr: stderr_buf })
}

fn scan_dirs(dir: &Path, roots: &[String], out: &mut HashMap<String, u64>) {
    for root in roots {
        let mut stack = vec![PathBuf::from(root)];
        while let Some(current) = stack.pop() {
            let entries = match std::fs::read_dir(&current) {
                Ok(entries) => entries,
                Err(_) => continue,
            };
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if WATCHER_IGNORES.contains(&name.as_str()) {
                    continue;
                }
                let file_type = match entry.file_type() {
                    Ok(file_type) => file_type,
                    Err(_) => continue,
                };
                if !file_type.is_dir() && !file_type.is_file() {
                    continue;
                }
                let abs = current.join(&name);
                let meta = match std::fs::metadata(&abs) {
                    Ok(meta) => meta,
                    Err(_) => continue,
                };
                if let Some(rel) = rel_within(dir, &abs) {
                    out.insert(rel, super::service::epoch_millis(meta.modified().unwrap_or(UNIX_EPOCH)));
                }
                if file_type.is_dir() {
                    stack.push(abs);
                }
            }
        }
    }
}

fn rel_within(dir: &Path, abs: &Path) -> Option<String> {
    let rel = abs.strip_prefix(dir).ok()?.to_string_lossy().replace('\\', "/");
    if rel.is_empty() { None } else { Some(rel) }
}

fn local_stat(dir: &str, rel: &str) -> Option<(u64, u64)> {
    let path = super::service::join_inside(Path::new(dir), rel).ok()?;
    let meta = std::fs::metadata(&path).ok()?;
    if !meta.is_file() {
        return None;
    }
    Some((super::service::epoch_millis(meta.modified().unwrap_or(UNIX_EPOCH)), meta.len()))
}

fn local_text(dir: &str, rel: &str) -> String {
    super::service::join_inside(Path::new(dir), rel)
        .unwrap_or_else(|_| PathBuf::from(dir))
        .to_string_lossy()
        .into_owned()
}

async fn flush_batch(project: &Value, key: &str, batch: Vec<(String, Op)>) {
    let settings = settings::get();
    let pairs = plans_for(&settings, project);
    let plans: Vec<TargetPlan> = pairs.iter().map(|(_, plan)| plan.clone()).collect();
    let indexes = watcher_targets(&plans);
    if indexes.is_empty() {
        return;
    }
    let dir = project.get("dir").and_then(Value::as_str).unwrap_or("");
    for index in indexes {
        let (raw, plan) = &pairs[index];
        let items: Vec<(String, Op)> = batch
            .iter()
            .filter(|(rel, _)| upload_remote(plan, rel).is_some())
            .cloned()
            .collect();
        if items.is_empty() {
            continue;
        }
        let mut labeled = raw.clone();
        if let Some(object) = labeled.as_object_mut() {
            object.insert("projectLabel".to_string(), json!(project_label(project)));
        }
        let mut sftp = match super::service::open_target(raw, &settings, crate::secrets::ssh_secret, super::connect_sftp).await {
            Ok(sftp) => sftp,
            Err(error) => {
                for (rel, op) in &items {
                    let remote = upload_remote(plan, rel).unwrap_or_default();
                    journal(EVENTS.get(), &labeled, op_name(*op), &local_text(dir, rel), &remote, Some(&error), "auto");
                }
                continue;
            }
        };
        let steps = plan_steps(
            plan,
            &items,
            |rel| local_stat(dir, rel),
            |rel, mtime, size| echo::same(key, rel, mtime, size),
        );
        for step in steps {
            match step {
                Step::Upload { rel, remote, mtime, size } => {
                    let local = local_text(dir, &rel);
                    let bytes = match std::fs::read(&local) {
                        Ok(bytes) => bytes,
                        Err(error) => {
                            journal(EVENTS.get(), &labeled, "upload", &local, &remote, Some(&error.to_string()), "auto");
                            continue;
                        }
                    };
                    let result = super::service::write_remote(&mut sftp, &remote, &bytes).await;
                    journal(EVENTS.get(), &labeled, "upload", &local, &remote, result.as_ref().err().map(String::as_str), "auto");
                    if result.is_ok() {
                        echo::note(key, &rel, mtime, size);
                    }
                }
                Step::Delete { rel, remote } => {
                    let local = local_text(dir, &rel);
                    let result = sftp.remove_tree(&remote).await;
                    journal(EVENTS.get(), &labeled, "delete", &local, &remote, result.as_ref().err().map(String::as_str), "auto");
                }
            }
        }
    }
}

fn op_name(op: Op) -> &'static str {
    match op {
        Op::Up => "upload",
        Op::Del => "delete",
    }
}

fn now_ms() -> u64 {
    super::service::epoch_millis(SystemTime::now())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::deploy::Mapping;

    fn snapshot(source: &'static str, files: &[(&str, u64)]) -> Snapshot {
        Snapshot {
            source,
            files: files.iter().map(|(rel, mtime)| (rel.to_string(), *mtime)).collect(),
        }
    }

    fn target(delete_remote: bool) -> TargetPlan {
        TargetPlan {
            deploy_mode: "auto".to_string(),
            watch_mode: "watcher".to_string(),
            delete_remote,
            mappings: vec![Mapping { local: String::new(), remote: "/var/www".to_string() }],
            exclusions: None,
        }
    }

    #[test]
    fn debounce_arms_on_first_event_and_later_events_do_not_reset() {
        let mut debounce = Debounce::default();
        debounce.add(0);
        debounce.add(1000);
        assert_eq!(debounce.deadline_ms(), 1500);
        assert!(!debounce.due(1499));
        assert!(debounce.due(1500));
    }

    #[test]
    fn debounce_batch_drains_all_pending_rels() {
        let pending: Arc<Mutex<HashMap<String, Op>>> = Arc::new(Mutex::new(HashMap::new()));
        pending.lock().expect("pending").insert("a.txt".to_string(), Op::Up);
        pending.lock().expect("pending").insert("b.txt".to_string(), Op::Del);
        let batch: Vec<(String, Op)> = {
            let mut guard = pending.lock().expect("pending");
            guard.drain().collect()
        };
        assert_eq!(batch.len(), 2);
        assert!(pending.lock().expect("pending").is_empty());
    }

    #[test]
    fn poll_diff_needs_previous_snapshot_and_matching_source() {
        let next = snapshot("wsl", &[("a.txt", 10)]);
        assert!(poll_diff(None, &next).is_empty());
        let prev = snapshot("unc", &[("a.txt", 10)]);
        assert!(poll_diff(Some(&prev), &next).is_empty());
    }

    #[test]
    fn poll_diff_reports_mtime_change_and_missing_path() {
        let prev = snapshot("wsl", &[("a.txt", 10), ("gone.txt", 20)]);
        let next = snapshot("wsl", &[("a.txt", 11), ("new.txt", 5)]);
        let changes = poll_diff(Some(&prev), &next);
        assert_eq!(
            changes,
            vec![
                ("a.txt".to_string(), Op::Up),
                ("gone.txt".to_string(), Op::Del),
                ("new.txt".to_string(), Op::Up),
            ]
        );
    }

    #[test]
    fn parse_find_output_rounds_mtime_to_millis() {
        let stdout = format!("1700000000.5\u{1f}/proj/a.txt\u{1e}");
        assert_eq!(parse_find_output(&stdout, "/proj"), vec![("a.txt".to_string(), 1700000000500)]);
    }

    #[test]
    fn plan_steps_skips_upload_when_fingerprint_matches() {
        let items = vec![("a.txt".to_string(), Op::Up)];
        let steps = plan_steps(&target(false), &items, |_| Some((100, 5)), |_, _, _| true);
        assert!(steps.is_empty());
    }

    #[test]
    fn plan_steps_uploads_when_fingerprint_differs() {
        let items = vec![("a.txt".to_string(), Op::Up)];
        let steps = plan_steps(&target(false), &items, |_| Some((101, 5)), |_, _, _| false);
        assert_eq!(
            steps,
            vec![Step::Upload { rel: "a.txt".to_string(), remote: "/var/www/a.txt".to_string(), mtime: 101, size: 5 }]
        );
    }

    #[test]
    fn plan_steps_deletes_only_with_delete_remote() {
        let items = vec![("gone.txt".to_string(), Op::Del)];
        assert!(plan_steps(&target(false), &items, |_| Some((1, 1)), |_, _, _| false).is_empty());
        let steps = plan_steps(&target(true), &items, |_| Some((1, 1)), |_, _, _| false);
        assert_eq!(steps, vec![Step::Delete { rel: "gone.txt".to_string(), remote: "/var/www/gone.txt".to_string() }]);
    }

    #[test]
    fn prefers_poll_covers_wsl_and_unc() {
        assert!(prefers_poll("wsl", "//wsl.localhost/Ubu/home/me"));
        assert!(prefers_poll("native", "\\\\wsl.localhost\\Ubu\\home\\me"));
        assert!(prefers_poll("native", "//server/share/proj"));
        assert!(!prefers_poll("native", "D:\\Projects\\repo"));
    }

    #[test]
    fn scan_dirs_records_entries_under_root_and_skips_ignored() {
        let dir = std::env::temp_dir().join(format!("pwr-watch-scan-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(dir.join("src")).expect("tmp src");
        std::fs::create_dir_all(dir.join(".git")).expect("tmp git");
        std::fs::write(dir.join("src/a.txt"), b"x").expect("a");
        std::fs::write(dir.join(".git/x"), b"y").expect("ignored");
        let mut files = HashMap::new();
        scan_dirs(&dir, &[dir.join("src").to_string_lossy().into_owned()], &mut files);
        assert!(files.contains_key("src/a.txt"));
        assert!(!files.contains_key(".git/x"));
        std::fs::remove_dir_all(&dir).ok();
    }
}