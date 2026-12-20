use std::path::{Path, PathBuf};
use std::time::Instant;

use fancy_regex::{RegexBuilder, Regex};
use serde_json::{json, Value};

use super::{body_result, dir_of, SEARCH_SKIP_DIRS};
use crate::rpc::frames::ServerFrame;

pub(crate) const MAX_CONTENT_HITS: usize = 500;
pub(crate) const MAX_CONTENT_FILES: usize = 5000;
pub(crate) const CONTENT_BUDGET_MS: u64 = 8000;
const QUERY_MAX_LEN: usize = 500;
const MAX_BRACE_EXPANSIONS: usize = 64;

const BINARY_EXT: [&str; 34] = [
    "png", "jpg", "jpeg", "gif", "webp", "ico", "bmp", "pdf", "zip", "gz", "tgz", "7z", "rar",
    "woff", "woff2", "ttf", "eot", "otf", "mp3", "mp4", "mov", "avi", "webm", "wasm", "exe",
    "dll", "so", "dylib", "class", "jar", "bin", "pak", "dmg", "iso",
];

const REGEX_ESCAPE_CHARS: &[char] = &['\\', '^', '$', '.', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|'];

struct Query {
    text: String,
    match_case: bool,
    whole_word: bool,
    regex: bool,
    file_mask: String,
}

pub fn invoke(id: u64, args: &[Value]) -> ServerFrame {
    let dir = match dir_of(args) {
        Some(dir) => dir,
        None => return body_result(id, json!({ "ok": false, "error": "missing dir", "hits": [], "truncated": false })),
    };
    let query = match args.get(1).and_then(Value::as_object) {
        Some(query) => query,
        None => return body_result(id, json!({ "ok": false, "error": "Invalid request", "hits": [], "truncated": false })),
    };
    let parsed = Query {
        text: query.get("text").and_then(Value::as_str).unwrap_or("").to_string(),
        match_case: query.get("matchCase").and_then(Value::as_bool).unwrap_or(false),
        whole_word: query.get("wholeWord").and_then(Value::as_bool).unwrap_or(false),
        regex: query.get("regex").and_then(Value::as_bool).unwrap_or(false),
        file_mask: query.get("fileMask").and_then(Value::as_str).unwrap_or("").to_string(),
    };
    body_result(id, run(Path::new(dir), &parsed))
}

fn run(root: &Path, query: &Query) -> Value {
    if query.text.trim().is_empty() {
        return json!({ "ok": true, "error": null, "hits": [], "truncated": false });
    }
    if query.text.len() > QUERY_MAX_LEN || query.file_mask.len() > QUERY_MAX_LEN {
        return json!({ "ok": false, "error": "Query is too long", "hits": [], "truncated": false });
    }
    let compiled = compile(query);
    let re = match compiled {
        Ok(re) => re,
        Err(error) => return json!({ "ok": false, "error": error, "hits": [], "truncated": false }),
    };
    let mut state = SearchState {
        root: root.to_path_buf(),
        re,
        query,
        hits: Vec::new(),
        files_scanned: 0,
        truncated: false,
        started: Instant::now(),
    };
    state.walk("");
    json!({
        "ok": true,
        "error": null,
        "hits": state.hits,
        "truncated": state.truncated,
    })
}

pub(crate) enum PreparedQuery {
    Empty,
    TooLong,
    BadRegex(String),
    Ready {
        re: Regex,
        file_mask: String,
    },
}

pub(crate) fn prepare(text: &str, match_case: bool, whole_word: bool, regex: bool, file_mask: &str) -> PreparedQuery {
    if text.trim().is_empty() {
        return PreparedQuery::Empty;
    }
    if text.len() > QUERY_MAX_LEN || file_mask.len() > QUERY_MAX_LEN {
        return PreparedQuery::TooLong;
    }
    let query = Query {
        text: text.to_string(),
        match_case,
        whole_word,
        regex,
        file_mask: file_mask.to_string(),
    };
    match compile(&query) {
        Ok(re) => PreparedQuery::Ready {
            re,
            file_mask: file_mask.to_string(),
        },
        Err(error) => PreparedQuery::BadRegex(error),
    }
}

fn compile(query: &Query) -> Result<Regex, String> {
    let body = if query.regex {
        query.text.clone()
    } else {
        escape_literal(&query.text)
    };
    let source = if query.whole_word {
        format!("(?<![\\p{{L}}\\p{{N}}_])(?:{body})(?![\\p{{L}}\\p{{N}}_])")
    } else {
        body
    };
    RegexBuilder::new(&source)
        .case_insensitive(!query.match_case)
        .build()
        .map_err(|error| error.to_string())
}

fn escape_literal(text: &str) -> String {
    let mut escaped = String::new();
    for ch in text.chars() {
        if REGEX_ESCAPE_CHARS.contains(&ch) {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    escaped
}

pub(crate) fn is_skipped_binary_name(name: &str) -> bool {
    let dot = match name.rfind('.') {
        Some(dot) => dot,
        None => return false,
    };
    if dot == 0 || dot + 1 == name.len() {
        return false;
    }
    let extension = name[dot + 1..].to_ascii_lowercase();
    BINARY_EXT.contains(&extension.as_str())
}

struct SearchState<'a> {
    root: PathBuf,
    re: Regex,
    query: &'a Query,
    hits: Vec<Value>,
    files_scanned: usize,
    truncated: bool,
    started: Instant,
}

impl SearchState<'_> {
    fn over_budget(&self) -> bool {
        self.started.elapsed().as_millis() > CONTENT_BUDGET_MS as u128
    }

    fn limited(&self) -> bool {
        self.truncated
            || self.hits.len() >= MAX_CONTENT_HITS
            || self.files_scanned >= MAX_CONTENT_FILES
            || self.over_budget()
    }

    fn walk(&mut self, rel: &str) {
        if self.limited() {
            self.truncated = true;
            return;
        }
        let directory = if rel.is_empty() {
            self.root.clone()
        } else {
            self.root.join(rel)
        };
        let entries = match std::fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(_) => return,
        };
        for entry in entries.flatten() {
            if self.limited() {
                self.truncated = true;
                return;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let child_rel = if rel.is_empty() {
                name.clone()
            } else {
                format!("{rel}/{name}")
            };
            if entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
                if name.starts_with('.') || SEARCH_SKIP_DIRS.contains(&name.as_str()) {
                    continue;
                }
                self.walk(&child_rel);
                continue;
            }
            if is_skipped_binary_name(&name) {
                continue;
            }
            let size = entry.metadata().map(|meta| meta.len()).unwrap_or(0);
            if size > super::MAX_READ_BYTES {
                continue;
            }
            if !mask_matches(&child_rel, &self.query.file_mask) {
                continue;
            }
            self.files_scanned += 1;
            let path = directory.join(&name);
            let bytes = match std::fs::read(&path) {
                Ok(bytes) => bytes,
                Err(_) => continue,
            };
            if bytes.contains(&0) {
                continue;
            }
            let text = String::from_utf8_lossy(&bytes);
            let limit = MAX_CONTENT_HITS - self.hits.len();
            let (found, stopped) = hits_in_text(&child_rel, &text, &self.re, limit, &mut self.started);
            self.hits.extend(found);
            if stopped {
                self.truncated = true;
                return;
            }
        }
    }
}

pub(crate) fn hits_in_text(
    rel_path: &str,
    text: &str,
    re: &Regex,
    limit: usize,
    started: &Instant,
) -> (Vec<Value>, bool) {
    let mut hits: Vec<Value> = Vec::new();
    if limit == 0 {
        return (hits, true);
    }
    for (index, raw_line) in text.split('\n').enumerate() {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if started.elapsed().as_millis() > CONTENT_BUDGET_MS as u128 {
            return (hits, true);
        }
        let mut position = 0usize;
        while position <= line.len() {
            let found = match re.find_from_pos(line, position) {
                Ok(Some(found)) => found,
                _ => break,
            };
            let start = found.start();
            let end = found.end();
            let (preview, match_start, match_end) = preview_around(line, start, end);
            hits.push(json!({
                "path": rel_path,
                "line": index + 1,
                "column": line[..start].chars().count() + 1,
                "preview": preview,
                "matchStart": match_start,
                "matchEnd": match_end,
            }));
            if hits.len() >= limit {
                return (hits, true);
            }
            if end == start {
                position = start + 1;
                if position > line.len() {
                    break;
                }
            } else {
                position = end;
            }
        }
    }
    (hits, false)
}

fn preview_around(line: &str, start: usize, end: usize) -> (String, usize, usize) {
    const MAX: usize = 200;
    const PAD: usize = 60;
    let chars: Vec<char> = line.chars().collect();
    let start_char = line[..start].chars().count();
    let end_char = line[..end].chars().count();
    if chars.len() <= MAX {
        return (line.to_string(), start_char, end_char);
    }
    let from = start_char.saturating_sub(PAD);
    let to = (end_char + PAD).max(from + MAX).min(chars.len());
    let prefix = if from > 0 { "…" } else { "" };
    let suffix = if to < chars.len() { "…" } else { "" };
    let slice: String = chars[from..to].iter().collect();
    let shift = prefix.chars().count();
    (
        format!("{prefix}{slice}{suffix}"),
        shift + (start_char - from),
        shift + (end_char - from),
    )
}

fn split_mask(file_mask: &str) -> Vec<String> {
    let mut parts: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut depth = 0usize;
    for ch in file_mask.chars() {
        match ch {
            '{' => depth += 1,
            '}' if depth > 0 => depth -= 1,
            _ => {}
        }
        if ch == ',' && depth == 0 {
            let trimmed = current.trim();
            if !trimmed.is_empty() {
                parts.push(trimmed.to_string());
            }
            current.clear();
            continue;
        }
        current.push(ch);
    }
    let trimmed = current.trim();
    if !trimmed.is_empty() {
        parts.push(trimmed.to_string());
    }
    parts
}

fn expand_braces(pattern: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    expand_into(pattern, &mut out);
    out
}

fn expand_into(current: &str, out: &mut Vec<String>) {
    if out.len() >= MAX_BRACE_EXPANSIONS {
        return;
    }
    match find_braces(current) {
        Some((open, close, inner)) => {
            for alt in inner.split(',') {
                let expanded = format!("{}{}{}", &current[..open], alt.trim(), &current[close + 1..]);
                expand_into(&expanded, out);
                if out.len() >= MAX_BRACE_EXPANSIONS {
                    return;
                }
            }
        }
        None => out.push(current.to_string()),
    }
}

fn find_braces(current: &str) -> Option<(usize, usize, &str)> {
    let bytes = current.as_bytes();
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] == b'{' {
            let mut end = index + 1;
            while end < bytes.len() && bytes[end] != b'}' && bytes[end] != b'{' {
                end += 1;
            }
            if end < bytes.len() && bytes[end] == b'}' && end > index + 1 {
                return Some((index, end, &current[index + 1..end]));
            }
        }
        index += 1;
    }
    None
}

fn glob_to_regex(glob: &str) -> Option<Regex> {
    let mut source = String::from("^");
    for ch in glob.chars() {
        match ch {
            '*' => source.push_str(".*"),
            '?' => source.push('.'),
            _ => {
                if REGEX_ESCAPE_CHARS.contains(&ch) {
                    source.push('\\');
                }
                source.push(ch);
            }
        }
    }
    source.push('$');
    RegexBuilder::new(&source).case_insensitive(true).build().ok()
}

pub(crate) fn mask_matches(rel_path: &str, file_mask: &str) -> bool {
    let patterns = split_mask(file_mask);
    if patterns.is_empty() {
        return true;
    }
    let name = &rel_path[rel_path.rfind('/').map(|index| index + 1).unwrap_or(0)..];
    patterns.iter().any(|pattern| {
        expand_braces(pattern).iter().any(|glob| {
            let target = if glob.contains('/') { rel_path } else { name };
            glob_to_regex(glob)
                .map(|re| re.find(target).map(|found| found.is_some()).unwrap_or(false))
                .unwrap_or(false)
        })
    })
}