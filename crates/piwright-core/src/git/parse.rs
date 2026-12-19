pub struct StatusEntry {
    pub path: String,
    pub orig_path: Option<String>,
    pub index: String,
    pub worktree: String,
    pub untracked: bool,
    pub repo_root: Option<String>,
}

pub struct GitStatus {
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: Option<i64>,
    pub behind: Option<i64>,
    pub detached: bool,
    pub entries: Vec<StatusEntry>,
}

pub struct LogEntry {
    pub hash: String,
    pub author: String,
    pub date: i64,
    pub subject: String,
    pub parents: Vec<String>,
    pub refs: Vec<String>,
}

pub struct NameStatusEntry {
    pub status: String,
    pub path: String,
    pub orig_path: Option<String>,
}

pub fn unquote_git_path(path: &str) -> String {
    let bytes = path.as_bytes();
    if bytes.len() < 2 || bytes[0] != b'"' || bytes[bytes.len() - 1] != b'"' {
        return path.to_string();
    }
    let chars: Vec<char> = path[1..path.len() - 1].chars().collect();
    let mut out: Vec<u8> = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch != '\\' {
            let mut buf = [0u8; 4];
            out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
            i += 1;
            continue;
        }
        i += 1;
        if i >= chars.len() {
            break;
        }
        match chars[i] {
            'n' => {
                out.push(b'\n');
                i += 1;
            }
            't' => {
                out.push(b'\t');
                i += 1;
            }
            'r' => {
                out.push(b'\r');
                i += 1;
            }
            '"' => {
                out.push(b'"');
                i += 1;
            }
            '\\' => {
                out.push(b'\\');
                i += 1;
            }
            '0'..='7' => {
                let mut value: u32 = 0;
                let mut digits = 0;
                while digits < 3 && i < chars.len() && chars[i].is_ascii_digit() && chars[i] <= '7' {
                    value = value * 8 + (chars[i] as u32 - b'0' as u32);
                    i += 1;
                    digits += 1;
                }
                out.push((value & 0xff) as u8);
            }
            other => {
                let mut buf = [0u8; 4];
                out.extend_from_slice(other.encode_utf8(&mut buf).as_bytes());
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn status_char(value: Option<char>) -> String {
    match value {
        Some(ch) => ch.to_string(),
        None => ".".to_string(),
    }
}

fn signed_count(text: &str, sign: char) -> Option<i64> {
    let index = text.find(sign)?;
    let digits: String = text[index + 1..]
        .chars()
        .take_while(|ch| ch.is_ascii_digit())
        .collect();
    digits.parse().ok()
}

pub fn parse_status_output(output: &str) -> GitStatus {
    let mut status = GitStatus {
        branch: None,
        upstream: None,
        ahead: None,
        behind: None,
        detached: false,
        entries: Vec::new(),
    };
    for line in output.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.is_empty() {
            continue;
        }
        if line.starts_with("# ") {
            if let Some(name) = line.strip_prefix("# branch.head ") {
                status.branch = Some(name.to_string());
                status.detached = name.contains("(detached)");
            } else if let Some(name) = line.strip_prefix("# branch.upstream ") {
                status.upstream = Some(name.to_string());
            } else if let Some(ab) = line.strip_prefix("# branch.ab ") {
                status.ahead = signed_count(ab, '+');
                status.behind = signed_count(ab, '-');
            }
            continue;
        }
        if line.starts_with("! ") {
            continue;
        }
        let fields: Vec<&str> = line.split(' ').collect();
        match line.chars().next() {
            Some('1') => {
                if fields.len() >= 9 {
                    let xy = fields[1];
                    status.entries.push(StatusEntry {
                        path: unquote_git_path(&fields[8..].join(" ")),
                        orig_path: None,
                        index: status_char(xy.chars().next()),
                        worktree: status_char(xy.chars().nth(1)),
                        untracked: false,
                        repo_root: None,
                    });
                }
            }
            Some('2') => {
                if fields.len() >= 10 {
                    let xy = fields[1];
                    let tail = fields[9..].join(" ");
                    let (path, orig_path) = match tail.split_once('\t') {
                        Some((path, orig)) => (
                            unquote_git_path(path),
                            Some(unquote_git_path(orig)),
                        ),
                        None => (unquote_git_path(&tail), None),
                    };
                    status.entries.push(StatusEntry {
                        path,
                        orig_path,
                        index: status_char(xy.chars().next()),
                        worktree: status_char(xy.chars().nth(1)),
                        untracked: false,
                        repo_root: None,
                    });
                }
            }
            Some('u') => {
                if fields.len() >= 11 {
                    let xy = fields[1];
                    status.entries.push(StatusEntry {
                        path: unquote_git_path(&fields[10..].join(" ")),
                        orig_path: None,
                        index: status_char(xy.chars().next()),
                        worktree: status_char(xy.chars().nth(1)),
                        untracked: false,
                        repo_root: None,
                    });
                }
            }
            Some('?') => {
                if fields.len() >= 2 {
                    status.entries.push(StatusEntry {
                        path: unquote_git_path(&fields[1..].join(" ")),
                        orig_path: None,
                        index: ".".to_string(),
                        worktree: "?".to_string(),
                        untracked: true,
                        repo_root: None,
                    });
                }
            }
            _ => {}
        }
    }
    status
}

pub fn parse_log_rich(output: &str) -> Vec<LogEntry> {
    let mut entries = Vec::new();
    for record in output.split('\x1e') {
        let record = record
            .strip_prefix("\r\n")
            .or_else(|| record.strip_prefix('\n'))
            .unwrap_or(record);
        if record.trim().is_empty() {
            continue;
        }
        let fields: Vec<&str> = record.split('\x1f').collect();
        if fields.len() < 6 || fields[0].is_empty() {
            continue;
        }
        let refs = fields[5]
            .split(',')
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string)
            .collect();
        entries.push(LogEntry {
            hash: fields[0].to_string(),
            author: fields[1].to_string(),
            date: fields[2].parse().unwrap_or(0),
            subject: fields[3].to_string(),
            parents: if fields[4].is_empty() {
                Vec::new()
            } else {
                fields[4].split(' ').map(str::to_string).collect()
            },
            refs,
        });
    }
    entries
}

pub fn parse_name_status(output: &str) -> Vec<NameStatusEntry> {
    let mut entries = Vec::new();
    for line in output.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.trim().is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split('\t').collect();
        if parts.len() < 2 {
            continue;
        }
        let status = parts[0];
        if status.is_empty() {
            continue;
        }
        if status.len() > 1
            && (status.starts_with('R') || status.starts_with('C'))
            && parts.len() >= 3
        {
            entries.push(NameStatusEntry {
                status: status.chars().next().unwrap_or(' ').to_string(),
                path: parts[2].to_string(),
                orig_path: Some(parts[1].to_string()),
            });
        } else {
            entries.push(NameStatusEntry {
                status: status.to_string(),
                path: parts[1].to_string(),
                orig_path: None,
            });
        }
    }
    entries
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rename_line_parses_both_paths() {
        let line = "2 .M N... 100644 100644 100644 \
1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 R100 new name.txt\told name.txt";
        let status = parse_status_output(line);
        assert_eq!(status.entries.len(), 1);
        let entry = &status.entries[0];
        assert_eq!(entry.path, "new name.txt");
        assert_eq!(entry.orig_path.as_deref(), Some("old name.txt"));
        assert_eq!(entry.index, ".");
        assert_eq!(entry.worktree, "M");
        assert!(!entry.untracked);
    }

    #[test]
    fn quoted_path_unescapes_octal_utf8() {
        let status = parse_status_output("? \"caf\\303\\251.txt\"");
        assert_eq!(status.entries.len(), 1);
        assert_eq!(status.entries[0].path, "caf\u{e9}.txt");
        assert!(status.entries[0].untracked);
        assert_eq!(status.entries[0].index, ".");
        assert_eq!(status.entries[0].worktree, "?");
    }
}