use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::window_state::user_data_dir;

const HOUR_MS: i64 = 3_600_000;
const HOURLY_RETENTION_MS: i64 = 48 * HOUR_MS;

#[derive(Clone)]
struct FileEntry {
    size: u64,
    mtime_ms: i64,
    cwd: String,
    hourly: BTreeMap<String, [i64; 3]>,
    daily: BTreeMap<String, [i64; 3]>,
}

struct Store {
    files: BTreeMap<String, FileEntry>,
}

pub async fn query(args: &[Value]) -> Value {
    let query = args.first().cloned().unwrap_or(Value::Null);
    let mut store = load();
    let roots = session_roots_all().await;
    if scan(&mut store, &roots) {
        save(&store);
    }
    let now = now_ms();
    let kind = query.get("kind").and_then(Value::as_str).unwrap_or("day");
    let month = query.get("month").and_then(Value::as_i64);
    let year = query.get("year").and_then(Value::as_i64);
    let project = query.get("project").and_then(Value::as_str);
    let model = query.get("model").and_then(Value::as_str);
    let (granularity, starts) = build_buckets(kind, month, year, now);
    let (points, projects, models) = aggregate(&store, &starts, granularity, project, model);
    json!({
        "granularity": granularity,
        "points": points,
        "projects": projects,
        "models": models,
        "updatedAt": now
    })
}

fn scan(store: &mut Store, roots: &[PathBuf]) -> bool {
    let mut seen = BTreeSet::new();
    let mut changed = false;
    for root in roots {
        let Ok(dirs) = fs::read_dir(&root) else { continue };
        for dir in dirs.flatten() {
            let path = dir.path();
            if !path.is_dir() {
                if path.extension().and_then(|ext| ext.to_str()) == Some("jsonl") {
                    changed |= take_file(store, &path, &mut seen);
                }
                continue;
            }
            changed |= walk(store, &path, &mut seen);
        }
    }
    let stale: Vec<String> = store.files.keys().filter(|path| !seen.contains(*path)).cloned().collect();
    if !stale.is_empty() {
        changed = true;
        for path in stale {
            store.files.remove(&path);
        }
    }
    if prune_hourly(store) {
        changed = true;
    }
    changed
}

fn walk(store: &mut Store, dir: &Path, seen: &mut BTreeSet<String>) -> bool {
    let mut changed = false;
    let Ok(entries) = fs::read_dir(dir) else { return false };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            changed |= walk(store, &path, seen);
        } else if path.extension().and_then(|ext| ext.to_str()) == Some("jsonl") {
            changed |= take_file(store, &path, seen);
        }
    }
    changed
}

fn take_file(store: &mut Store, path: &Path, seen: &mut BTreeSet<String>) -> bool {
    let key = path.to_string_lossy().to_string();
    seen.insert(key.clone());
    let Ok(meta) = fs::metadata(path) else { return false };
    let size = meta.len();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|time| time.as_millis() as i64)
        .unwrap_or(0);
    if let Some(prev) = store.files.get(&key) {
        if prev.size == size && prev.mtime_ms == mtime_ms {
            return false;
        }
    }
    match scan_file(path) {
        Some((cwd, hourly, daily)) => {
            store.files.insert(key, FileEntry { size, mtime_ms, cwd, hourly, daily });
            true
        }
        None => {
            store.files.remove(&key);
            true
        }
    }
}

fn scan_file(path: &Path) -> Option<(String, BTreeMap<String, [i64; 3]>, BTreeMap<String, [i64; 3]>)> {
    let file = File::open(path).ok()?;
    let mut lines = BufReader::new(file).lines();
    let header = lines.next()?.ok()?;
    let header: Value = serde_json::from_str(header.trim()).ok()?;
    if header.get("type").and_then(Value::as_str) != Some("session") {
        return None;
    }
    let cwd = header.get("cwd").and_then(Value::as_str).unwrap_or("").to_string();
    let mut hourly = BTreeMap::new();
    let mut daily = BTreeMap::new();
    for line in lines {
        let Ok(line) = line else { continue };
        if !line.contains("\"type\":\"message\"") || !line.contains("\"usage\"") || !line.contains("\"role\":\"assistant\"") {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(&line) else { continue };
        if record.get("type").and_then(Value::as_str) != Some("message") {
            continue;
        }
        let Some(message) = record.get("message") else { continue };
        if message.get("role").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        let Some(usage) = message.get("usage") else { continue };
        let counts = [
            num(usage.get("input")),
            num(usage.get("output")),
            num(usage.get("cacheRead")),
        ];
        if counts == [0, 0, 0] {
            continue;
        }
        let Some(ts) = message_timestamp(&record, message) else { continue };
        let model = message.get("model").and_then(Value::as_str).filter(|model| !model.is_empty()).unwrap_or("unknown");
        add(&mut hourly, &format!("{}|{model}", hour_start(ts)), counts);
        add(&mut daily, &format!("{}|{model}", day_start(ts)), counts);
    }
    Some((cwd, hourly, daily))
}

fn message_timestamp(record: &Value, message: &Value) -> Option<i64> {
    if let Some(ts) = message.get("timestamp").and_then(Value::as_i64) {
        return Some(ts);
    }
    if let Some(ts) = message.get("timestamp").and_then(Value::as_f64) {
        if ts.is_finite() {
            return Some(ts as i64);
        }
    }
    record.get("timestamp").and_then(Value::as_str).and_then(|text| parse_rfc3339_ms(text))
}

fn parse_rfc3339_ms(text: &str) -> Option<i64> {
    let date = text.get(0..10)?;
    let time = text.get(11..19)?;
    if text.as_bytes().get(10) != Some(&b'T') {
        return None;
    }
    let y: i32 = date.get(0..4)?.parse().ok()?;
    let m: u32 = date.get(5..7)?.parse().ok()?;
    let d: u32 = date.get(8..10)?.parse().ok()?;
    let h: u32 = time.get(0..2)?.parse().ok()?;
    let min: u32 = time.get(3..5)?.parse().ok()?;
    let s: u32 = time.get(6..8)?.parse().ok()?;
    let mut frac_ms: i64 = 0;
    if let Some(rest) = text.get(19..) {
        if let Some(digits) = rest.strip_prefix('.') {
            let digits = digits.trim_end_matches(|c| c == 'Z' || c == '+' || c == '-');
            let digits = &digits[..digits.len().min(3)];
            if !digits.is_empty() {
                let parsed: i64 = digits.parse().ok()?;
                let scale = 10_i64.pow(3 - digits.len() as u32);
                frac_ms = parsed * scale;
            }
        }
    }
    let secs = civil_utc_to_epoch(y, m, d, h, min, s)?;
    Some(secs * 1000 + frac_ms)
}

fn add(map: &mut BTreeMap<String, [i64; 3]>, key: &str, counts: [i64; 3]) {
    let slot = map.entry(key.to_string()).or_insert([0, 0, 0]);
    slot[0] += counts[0];
    slot[1] += counts[1];
    slot[2] += counts[2];
}

fn num(value: Option<&Value>) -> i64 {
    value.and_then(Value::as_i64).or_else(|| value.and_then(Value::as_f64).map(|n| n as i64)).unwrap_or(0)
}

fn build_buckets(kind: &str, month: Option<i64>, year: Option<i64>, now: i64) -> (&'static str, Vec<i64>) {
    let (y, m, d, h) = local_parts(now);
    if kind == "day" {
        let mut cursor = (y, m, d, h);
        let mut starts = Vec::new();
        for _ in 0..24 {
            starts.push(local_to_epoch_ms(cursor.0, cursor.1, cursor.2, cursor.3, 0, 0));
            cursor = add_hours(cursor, -1);
        }
        starts.reverse();
        return ("hour", starts);
    }
    if kind == "year" {
        let mut starts = Vec::new();
        for month in 1..=12 {
            starts.push(local_to_epoch_ms(y, month, 1, 0, 0, 0));
        }
        return ("month", starts);
    }
    let year = if kind == "custom" { year.unwrap_or(y as i64) as i32 } else { y };
    let month = if kind == "custom" { month.unwrap_or(m as i64) as u32 } else { m };
    let mut starts = Vec::new();
    let mut day = 1;
    while local_parts(local_to_epoch_ms(year, month, day, 0, 0, 0)).1 == month {
        starts.push(local_to_epoch_ms(year, month, day, 0, 0, 0));
        day += 1;
        if day > 31 {
            break;
        }
    }
    ("day", starts)
}

fn aggregate(
    store: &Store,
    starts: &[i64],
    granularity: &str,
    project: Option<&str>,
    model: Option<&str>,
) -> (Vec<Value>, Vec<Value>, Vec<String>) {
    let index: BTreeMap<i64, usize> = starts.iter().copied().enumerate().map(|(i, t)| (t, i)).collect();
    let mut points = vec![[0_i64, 0, 0]; starts.len()];
    let mut projects = BTreeMap::new();
    let mut models = BTreeSet::new();
    for entry in store.files.values() {
        let key = canonical_project(&entry.cwd);
        projects.entry(key.clone()).or_insert_with(|| project_name(&key));
        let pass_project = project.is_none_or(|project| project == key);
        for (map, map_granularity) in [(&entry.hourly, "hour"), (&entry.daily, "day")] {
            for (bucket_key, counts) in map {
                let Some((bucket, name)) = bucket_key.rsplit_once('|') else { continue };
                models.insert(name.to_string());
                if !pass_project {
                    continue;
                }
                if map_granularity != granularity && !(map_granularity == "day" && granularity == "month") {
                    continue;
                }
                let Ok(bucket) = bucket.parse::<i64>() else { continue };
                if model.is_some_and(|model| model != name) {
                    continue;
                }
                let bucket = if granularity == "month" { month_start(bucket) } else { bucket };
                let Some(slot) = index.get(&bucket).copied() else { continue };
                points[slot][0] += counts[0];
                points[slot][1] += counts[1];
                points[slot][2] += counts[2];
            }
        }
    }
    let points = starts
        .iter()
        .enumerate()
        .map(|(i, t)| json!({ "t": t, "input": points[i][0], "output": points[i][1], "cacheRead": points[i][2] }))
        .collect();
    let projects = projects
        .into_iter()
        .map(|(key, name)| json!({ "key": key, "name": name }))
        .collect();
    (points, projects, models.into_iter().collect())
}

fn canonical_project(cwd: &str) -> String {
    let unified = cwd.replace('\\', "/");
    let collapsed = match find_worktree(&unified) {
        Some(index) => unified[..index].to_string(),
        None => unified,
    };
    if collapsed.len() >= 3 && collapsed.as_bytes()[1] == b':' && collapsed.as_bytes()[2] == b'/' && collapsed.as_bytes()[0].is_ascii_alphabetic() {
        collapsed.to_lowercase()
    } else {
        collapsed
    }
}

fn find_worktree(path: &str) -> Option<usize> {
    let bytes = path.as_bytes();
    let needle = b"/.pi/worktrees/";
    if bytes.len() < needle.len() {
        return None;
    }
    (0..=bytes.len() - needle.len()).find(|&index| bytes[index..index + needle.len()].eq_ignore_ascii_case(needle))
}

fn project_name(key: &str) -> String {
    key.rsplit('/').next().filter(|name| !name.is_empty()).unwrap_or(key).to_string()
}

fn hour_start(ts: i64) -> i64 {
    let (y, m, d, h) = local_parts(ts);
    local_to_epoch_ms(y, m, d, h, 0, 0)
}

fn day_start(ts: i64) -> i64 {
    let (y, m, d, _) = local_parts(ts);
    local_to_epoch_ms(y, m, d, 0, 0, 0)
}

fn month_start(ts: i64) -> i64 {
    let (y, m, _, _) = local_parts(ts);
    local_to_epoch_ms(y, m, 1, 0, 0, 0)
}

fn add_hours(parts: (i32, u32, u32, u32), delta: i32) -> (i32, u32, u32, u32) {
    let epoch = local_to_epoch_ms(parts.0, parts.1, parts.2, parts.3, 0, 0) + delta as i64 * HOUR_MS;
    let (y, m, d, h) = local_parts(epoch);
    (y, m, d, h)
}

fn prune_hourly(store: &mut Store) -> bool {
    let cutoff = hour_start(now_ms()) - HOURLY_RETENTION_MS;
    let mut changed = false;
    for entry in store.files.values_mut() {
        let before = entry.hourly.len();
        entry.hourly.retain(|key, _| key.split('|').next().and_then(|n| n.parse::<i64>().ok()).unwrap_or(0) >= cutoff);
        changed |= entry.hourly.len() != before;
    }
    changed
}

pub(crate) fn session_roots() -> Vec<PathBuf> {
    if let Some(root) = std::env::var_os("PIWRIGHT_STATS_ROOT") {
        return vec![PathBuf::from(root)];
    }
    let home = std::env::var_os("PIWRIGHT_RUST_AGENT_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").map(|home| PathBuf::from(home).join(".pi").join("agent")))
        .unwrap_or_else(|| PathBuf::from(".pi/agent"));
    vec![home.join("sessions")]
}

async fn session_roots_all() -> Vec<PathBuf> {
    if let Some(root) = std::env::var_os("PIWRIGHT_STATS_ROOT") {
        return vec![PathBuf::from(root)];
    }
    let settings = crate::settings::get();
    let projects = settings.get("projects").and_then(Value::as_array);
    let mut roots: Vec<PathBuf> = Vec::new();
    for project in projects.into_iter().flatten() {
        let root = match project.get("kind").and_then(Value::as_str) {
            Some("native") => session_roots().into_iter().next(),
            Some("wsl") => wsl_sessions_root(project).await,
            _ => None,
        };
        if let Some(root) = root {
            if !roots.contains(&root) {
                roots.push(root);
            }
        }
    }
    if roots.is_empty() {
        roots.extend(session_roots().into_iter().next());
    }
    roots
}

async fn wsl_sessions_root(project: &Value) -> Option<PathBuf> {
    let entry = crate::git::exec::project_of(std::slice::from_ref(project))?;
    let distro = crate::mcp::wsl_distro(&entry).or_else(crate::git::exec::wsl_distro)?;
    match std::env::var_os("PIWRIGHT_WSL_SESSIONS_ROOT") {
        Some(root) => Some(PathBuf::from(root)),
        None => Some(crate::mcp::wsl_agent_dir(&distro).await?.join("sessions")),
    }
}

fn store_path() -> PathBuf {
    if let Some(path) = std::env::var_os("PIWRIGHT_STATS_STORE") {
        return PathBuf::from(path);
    }
    user_data_dir().join("token-stats.json")
}

fn load() -> Store {
    let mut store = Store { files: BTreeMap::new() };
    let Ok(text) = fs::read_to_string(store_path()) else { return store };
    let Ok(raw) = serde_json::from_str::<Value>(&text) else { return store };
    let Some(files) = raw.get("files").and_then(Value::as_object) else { return store };
    for (path, entry) in files {
        let Some(size) = entry.get("size").and_then(Value::as_u64) else { continue };
        let Some(mtime_ms) = entry.get("mtimeMs").and_then(Value::as_i64) else { continue };
        let Some(cwd) = entry.get("cwd").and_then(Value::as_str) else { continue };
        let Some(hourly) = counts_map(entry.get("hourly")) else { continue };
        let Some(daily) = counts_map(entry.get("daily")) else { continue };
        store.files.insert(path.clone(), FileEntry { size, mtime_ms, cwd: cwd.to_string(), hourly, daily });
    }
    store
}

fn counts_map(value: Option<&Value>) -> Option<BTreeMap<String, [i64; 3]>> {
    let map = value?.as_object()?;
    let mut out = BTreeMap::new();
    for (key, counts) in map {
        let counts = counts.as_array()?;
        if counts.len() != 3 {
            return None;
        }
        out.insert(key.clone(), [num(counts.first()), num(counts.get(1)), num(counts.get(2))]);
    }
    Some(out)
}

fn save(store: &Store) {
    let path = store_path();
    let mut files = serde_json::Map::new();
    for (path, entry) in &store.files {
        files.insert(
            path.clone(),
            json!({
                "size": entry.size,
                "mtimeMs": entry.mtime_ms,
                "cwd": entry.cwd,
                "hourly": counts_json(&entry.hourly),
                "daily": counts_json(&entry.daily)
            }),
        );
    }
    let body = json!({ "version": 1, "files": files });
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let tmp = path.with_extension("json.tmp");
    if fs::write(&tmp, body.to_string()).is_ok() {
        let _ = fs::rename(&tmp, &path);
    }
}

fn counts_json(map: &BTreeMap<String, [i64; 3]>) -> Value {
    let mut out = serde_json::Map::new();
    for (key, counts) in map {
        out.insert(key.clone(), json!(counts));
    }
    Value::Object(out)
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|time| time.as_millis() as i64).unwrap_or(0)
}

fn local_parts(epoch_ms: i64) -> (i32, u32, u32, u32) {
    #[cfg(windows)]
    {
        if let Some(parts) = windows_local_parts(epoch_ms) {
            return parts;
        }
    }
    let secs = epoch_ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let tod = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    (y, m, d, (tod / 3600) as u32)
}

fn local_to_epoch_ms(y: i32, m: u32, d: u32, h: u32, min: u32, s: u32) -> i64 {
    #[cfg(windows)]
    {
        if let Some(ms) = windows_local_to_epoch_ms(y, m, d, h, min, s) {
            return ms;
        }
    }
    civil_utc_to_epoch(y, m, d, h, min, s).unwrap_or(0) * 1000
}

fn civil_utc_to_epoch(y: i32, m: u32, d: u32, h: u32, min: u32, s: u32) -> Option<i64> {
    if !(1..=12).contains(&m) || d == 0 || d > 31 || h > 23 || min > 59 || s > 60 {
        return None;
    }
    let y = y as i64;
    let m = m as i64;
    let d = d as i64;
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy as u64;
    let days = era * 146097 + doe as i64 - 719468;
    Some(days * 86_400 + h as i64 * 3600 + min as i64 * 60 + s as i64)
}

fn civil_from_days(days: i64) -> (i32, u32, u32) {
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y as i32, m as u32, d as u32)
}

#[cfg(windows)]
fn windows_local_parts(epoch_ms: i64) -> Option<(i32, u32, u32, u32)> {
    use windows_sys::Win32::Foundation::{FILETIME, SYSTEMTIME};
    use windows_sys::Win32::System::Time::{FileTimeToSystemTime, SystemTimeToTzSpecificLocalTime};
    let ticks = (epoch_ms as i128 + 11_644_473_600_000) * 10_000;
    if ticks < 0 {
        return None;
    }
    let ticks = ticks as u64;
    let ft = FILETIME { dwLowDateTime: ticks as u32, dwHighDateTime: (ticks >> 32) as u32 };
    let mut utc: SYSTEMTIME = unsafe { std::mem::zeroed() };
    let mut local: SYSTEMTIME = unsafe { std::mem::zeroed() };
    unsafe {
        if FileTimeToSystemTime(&ft, &mut utc) == 0 {
            return None;
        }
        if SystemTimeToTzSpecificLocalTime(std::ptr::null(), &utc, &mut local) == 0 {
            return None;
        }
    }
    Some((local.wYear as i32, local.wMonth as u32, local.wDay as u32, local.wHour as u32))
}

#[cfg(windows)]
fn windows_local_to_epoch_ms(y: i32, m: u32, d: u32, h: u32, min: u32, s: u32) -> Option<i64> {
    use windows_sys::Win32::Foundation::{FILETIME, SYSTEMTIME};
    use windows_sys::Win32::System::Time::{SystemTimeToFileTime, TzSpecificLocalTimeToSystemTime};
    let local = SYSTEMTIME {
        wYear: y as u16,
        wMonth: m as u16,
        wDayOfWeek: 0,
        wDay: d as u16,
        wHour: h as u16,
        wMinute: min as u16,
        wSecond: s as u16,
        wMilliseconds: 0,
    };
    let mut utc: SYSTEMTIME = unsafe { std::mem::zeroed() };
    let mut ft: FILETIME = unsafe { std::mem::zeroed() };
    unsafe {
        if TzSpecificLocalTimeToSystemTime(std::ptr::null(), &local, &mut utc) == 0 {
            return None;
        }
        if SystemTimeToFileTime(&utc, &mut ft) == 0 {
            return None;
        }
    }
    let ticks = ((ft.dwHighDateTime as u64) << 32) | ft.dwLowDateTime as u64;
    Some((ticks as i128 / 10_000 - 11_644_473_600_000) as i64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    #[tokio::test]
    async fn rescan_replaces_file_counts() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let root = temp_root("rescan");
        let sessions = root.join("sessions").join("proj");
        fs::create_dir_all(&sessions).unwrap();
        let file = sessions.join("one.jsonl");
        let now = now_ms();
        fs::write(&file, sample(now, 10, 2, 3)).unwrap();
        let store_file = root.join("token-stats.json");
        std::env::set_var("PIWRIGHT_STATS_ROOT", root.join("sessions"));
        std::env::set_var("PIWRIGHT_STATS_STORE", &store_file);
        let first = query(&[json!({ "kind": "day", "project": null, "model": null })]).await;
        let again = query(&[json!({ "kind": "day", "project": null, "model": null })]).await;
        assert_eq!(sum_input(&first), 10);
        assert_eq!(sum_input(&again), 10);
        let mut text = fs::read_to_string(&file).unwrap();
        text.push_str(&sample_message(now, 5, 1, 1));
        fs::write(&file, text).unwrap();
        let third = query(&[json!({ "kind": "day", "project": null, "model": null })]).await;
        assert_eq!(sum_input(&third), 15);
        std::env::remove_var("PIWRIGHT_STATS_ROOT");
        std::env::remove_var("PIWRIGHT_STATS_STORE");
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn wsl_project_root_is_scanned() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let root = temp_root("wsl");
        let user_data = root.join("user-data");
        fs::create_dir_all(&user_data).unwrap();
        fs::write(
            user_data.join("settings.json"),
            r#"{"projects":[{"kind":"wsl","dir":"\\\\wsl.localhost\\Ubuntu\\home\\dev\\proj"}]}"#,
        )
        .unwrap();
        let sessions = root.join("sessions").join("d");
        fs::create_dir_all(&sessions).unwrap();
        let now = now_ms();
        fs::write(sessions.join("one.jsonl"), sample_with_cwd(now, "/home/dev/proj", 7, 1, 2)).unwrap();
        let store_file = root.join("token-stats.json");
        std::env::remove_var("PIWRIGHT_STATS_ROOT");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
        std::env::set_var("PIWRIGHT_WSL_SESSIONS_ROOT", root.join("sessions"));
        std::env::set_var("PIWRIGHT_STATS_STORE", &store_file);
        let all = query(&[json!({ "kind": "day", "project": null, "model": null })]).await;
        let keys: Vec<String> = all["projects"]
            .as_array()
            .unwrap()
            .iter()
            .map(|project| project["key"].as_str().unwrap().to_string())
            .collect();
        assert!(keys.contains(&"/home/dev/proj".to_string()));
        let filtered = query(&[json!({ "kind": "day", "project": "/home/dev/proj", "model": null })]).await;
        assert_eq!(sum_input(&filtered), 7);
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::env::remove_var("PIWRIGHT_WSL_SESSIONS_ROOT");
        std::env::remove_var("PIWRIGHT_STATS_STORE");
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn no_projects_falls_back_to_host_root() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let root = temp_root("no-projects");
        let user_data = root.join("user-data");
        fs::create_dir_all(&user_data).unwrap();
        fs::write(user_data.join("settings.json"), r#"{"projects":[]}"#).unwrap();
        let agent = root.join("agent");
        let sessions = agent.join("sessions").join("proj");
        fs::create_dir_all(&sessions).unwrap();
        let now = now_ms();
        fs::write(sessions.join("one.jsonl"), sample(now, 4, 1, 1)).unwrap();
        let store_file = root.join("token-stats.json");
        std::env::remove_var("PIWRIGHT_STATS_ROOT");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
        std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
        std::env::set_var("PIWRIGHT_STATS_STORE", &store_file);
        let result = query(&[json!({ "kind": "day", "project": null, "model": null })]).await;
        assert_eq!(sum_input(&result), 4);
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
        std::env::remove_var("PIWRIGHT_STATS_STORE");
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn ssh_project_root_is_skipped() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let root = temp_root("ssh");
        let user_data = root.join("user-data");
        fs::create_dir_all(&user_data).unwrap();
        fs::write(
            user_data.join("settings.json"),
            r#"{"projects":[{"kind":"ssh","dir":"/home/dev/proj","serverId":"s1"}]}"#,
        )
        .unwrap();
        let agent = root.join("agent");
        let sessions = agent.join("sessions").join("proj");
        fs::create_dir_all(&sessions).unwrap();
        let now = now_ms();
        fs::write(sessions.join("one.jsonl"), sample(now, 3, 1, 1)).unwrap();
        let store_file = root.join("token-stats.json");
        std::env::remove_var("PIWRIGHT_STATS_ROOT");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user_data);
        std::env::set_var("PIWRIGHT_RUST_AGENT_HOME", &agent);
        std::env::set_var("PIWRIGHT_STATS_STORE", &store_file);
        let result = query(&[json!({ "kind": "day", "project": null, "model": null })]).await;
        assert_eq!(sum_input(&result), 3);
        std::env::remove_var("PIWRIGHT_RUST_USER_DATA");
        std::env::remove_var("PIWRIGHT_RUST_AGENT_HOME");
        std::env::remove_var("PIWRIGHT_STATS_STORE");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn electron_userdata_stats_store_is_read() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let root = temp_root("electron-userdata");
        fs::create_dir_all(&root).unwrap();
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests")
            .join("fixtures")
            .join("electron-userdata")
            .join("token-stats.json");
        fs::copy(&fixture, root.join("token-stats.json")).unwrap();
        let previous = std::env::var_os("PIWRIGHT_RUST_USER_DATA");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &root);
        std::env::remove_var("PIWRIGHT_STATS_STORE");
        let store = load();
        let entry = store.files.get("/fixture/session.jsonl").expect("fixture entry");
        assert_eq!(entry.daily.get("1795381200000|model-x"), Some(&[14634, 1194, 109559]));
        match previous {
            Some(value) => std::env::set_var("PIWRIGHT_RUST_USER_DATA", value),
            None => std::env::remove_var("PIWRIGHT_RUST_USER_DATA"),
        }
        let _ = fs::remove_dir_all(&root);
    }

    fn temp_root(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("pwr-stats-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        root
    }

    fn sum_input(result: &Value) -> i64 {
        result["points"].as_array().unwrap().iter().map(|point| point["input"].as_i64().unwrap()).sum()
    }

    fn sample(ts: i64, input: i64, output: i64, cache: i64) -> String {
        sample_with_cwd(ts, "D:\\\\proj\\\\.pi\\\\worktrees\\\\wt", input, output, cache)
    }

    fn sample_with_cwd(ts: i64, cwd: &str, input: i64, output: i64, cache: i64) -> String {
        format!(
            "{{\"type\":\"session\",\"cwd\":\"{cwd}\"}}\n{}",
            sample_message(ts, input, output, cache)
        )
    }

    fn sample_message(ts: i64, input: i64, output: i64, cache: i64) -> String {
        format!(
            "{{\"type\":\"message\",\"message\":{{\"role\":\"assistant\",\"model\":\"m\",\"timestamp\":{ts},\"usage\":{{\"input\":{input},\"output\":{output},\"cacheRead\":{cache}}}}}}}\n"
        )
    }
}
