use std::path::Path;
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

use fancy_regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const API_BASE: &str = "https://api.github.com";
const ATOM_BASE: &str = "https://github.com";
const CACHE_FILE: &str = "changelog-cache.json";

#[derive(Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChangelogRelease {
    pub version: String,
    pub date: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_html: Option<String>,
}

static REPO_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"github\.com/([^/\s]+)/([^/\s#?]+)").expect("repo regex"));
static HASH_PAREN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\s*\(`?(?:[0-9a-f]{7,40})`?(?:\s*,\s*`?[0-9a-f]{7,40}`?)*\)").expect("hash paren regex")
});
static HASH_BRACKET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\s*\[(?:`?[0-9a-f]{7,40})`?(?:\s*,\s*`?[0-9a-f]{7,40}`?)*\]").expect("hash bracket regex")
});
static HASH_BACKTICK_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s*`(?:[0-9a-f]{7,40})`").expect("hash backtick regex"));
static EMPTY_PARENS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s*\(\s*\)").expect("empty parens regex"));
static RELEASE_HEADING_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^##\s+v?\d+\.\d+\.\d+\s+\(\d{4}-\d{2}-\d{2}\)\s*\n?").expect("release heading regex")
});
static HTML_H2_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)<h2>\s*v?\d+\.\d+\.\d+\s+\([^<]*\)\s*</h2>").expect("h2 regex")
});
static HTML_COMMIT_LINK_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)<a class="commit-link"[^>]*>[\s\S]*?</a>"#).expect("commit link regex")
});
static HTML_CODE_HASH_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)<(code|tt)>\s*[0-9a-f]{7,40}\s*</\1>").expect("code hash regex")
});
static HTML_SCRIPT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<script[\s\S]*?</script>").expect("script regex"));
static HTML_STYLE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<style[\s\S]*?</style>").expect("style regex"));
static HTML_IFRAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<iframe[\s\S]*?</iframe>").expect("iframe regex"));
static HTML_DANGEROUS_TAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)<(object|embed|link|meta|base)\b[^>]*>").expect("dangerous tag regex")
});
static HTML_EVENT_ATTR_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)"#).expect("event attr regex")
});
static HTML_JS_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)(href|src)\s*=\s*("|')\s*javascript:[^"']*\2"#).expect("js url regex")
});
static ENTRY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<entry[\s>]").expect("entry regex"));
static LINK_HREF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"<link[^>]*href="([^"]+)"[^>]*/?>"#).expect("link href regex"));
static TITLE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<title>([\s\S]*?)</title>").expect("title regex"));
static UPDATED_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<updated>([\s\S]*?)</updated>").expect("updated regex"));
static CONTENT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<content[^>]*>([\s\S]*?)</content>").expect("content regex"));
static TAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"/tag/([^/?#]+)/*$").expect("tag regex"));

/// owner/repo from a generic feed URL like https://github.com/<owner>/<repo>/releases/latest/download/
pub fn parse_github_repo(update_url: &str) -> Option<String> {
    let caps = REPO_RE.captures(update_url.trim()).ok().flatten()?;
    let owner = caps.get(1)?.as_str();
    let repo = caps.get(2)?.as_str();
    let repo = repo.strip_suffix(".git").unwrap_or(repo);
    Some(format!("{owner}/{repo}"))
}

pub fn strip_commit_hashes(md: &str) -> String {
    let s = HASH_PAREN_RE.replace_all(md, "");
    let s = HASH_BRACKET_RE.replace_all(&s, "");
    let s = HASH_BACKTICK_RE.replace_all(&s, "");
    EMPTY_PARENS_RE.replace_all(&s, "").into_owned()
}

pub fn strip_release_heading(md: &str) -> String {
    RELEASE_HEADING_RE.replace(md, "").trim().to_string()
}

fn is_h2_heading(line: &str) -> bool {
    line.starts_with("##") && matches!(line[2..].chars().next(), Some(c) if c.is_whitespace())
}

/// Section = lines from the `## ` heading containing version to the next `## ` heading.
pub fn extract_section(changelog: &str, version: &str) -> Option<String> {
    let lines: Vec<&str> = changelog.lines().collect();
    let start = lines.iter().position(|l| is_h2_heading(l) && l.contains(version))?;
    let end = lines[start + 1..]
        .iter()
        .position(|l| is_h2_heading(l))
        .map_or(lines.len(), |i| start + 1 + i);
    Some(lines[start..end].join("\n").trim().to_string())
}

/// Release notes for the version in root_dir/package.json, from root_dir/CHANGELOG.md.
/// Single source for GitHub Release bodies and the npm README, port of scripts/release-notes.cjs.
pub fn release_notes(root_dir: &Path) -> Result<String, String> {
    let pkg_raw = std::fs::read_to_string(root_dir.join("package.json"))
        .map_err(|e| format!("read package.json: {e}"))?;
    let pkg: Value = serde_json::from_str(&pkg_raw).map_err(|e| format!("parse package.json: {e}"))?;
    let version = pkg
        .get("version")
        .and_then(Value::as_str)
        .ok_or("package.json has no version string")?;
    let changelog =
        std::fs::read_to_string(root_dir.join("CHANGELOG.md")).map_err(|e| format!("read CHANGELOG.md: {e}"))?;
    extract_section(&changelog, version)
        .ok_or_else(|| format!("CHANGELOG.md has no section for version {version}"))
}

pub fn sanitize_release_html(html: &str) -> String {
    let s = HTML_H2_RE.replace(html, "");
    let s = HTML_COMMIT_LINK_RE.replace_all(&s, "");
    let s = HTML_CODE_HASH_RE.replace_all(&s, "");
    let s = EMPTY_PARENS_RE.replace_all(&s, "");
    let s = HTML_SCRIPT_RE.replace_all(&s, "");
    let s = HTML_STYLE_RE.replace_all(&s, "");
    let s = HTML_IFRAME_RE.replace_all(&s, "");
    let s = HTML_DANGEROUS_TAG_RE.replace_all(&s, "");
    let s = HTML_EVENT_ATTR_RE.replace_all(&s, "");
    let s = HTML_JS_URL_RE.replace_all(&s, "${1}=\"#\"");
    strip_commit_hashes(&s)
}

// &amp; decodes last so that "&amp;lt;" does not collapse into "<".
fn decode_entities(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
}

fn first_group(re: &Regex, text: &str) -> Option<String> {
    re.captures(text)
        .ok()
        .flatten()
        .and_then(|caps| caps.get(1).map(|m| m.as_str().to_string()))
}

fn first_ten_chars(s: &str) -> String {
    s.chars().take(10).collect()
}

pub fn parse_releases_atom(xml: &str) -> Vec<ChangelogRelease> {
    let mut releases: Vec<ChangelogRelease> = Vec::new();
    for entry in ENTRY_RE.split(xml).skip(1).flatten() {
        let href = first_group(&LINK_HREF_RE, entry);
        let title = first_group(&TITLE_RE, entry).unwrap_or_default();
        let updated = first_group(&UPDATED_RE, entry).unwrap_or_default();
        let content = first_group(&CONTENT_RE, entry).unwrap_or_default();
        let tag = href.as_deref().and_then(|h| first_group(&TAG_RE, h));
        let decoded = decode_entities(tag.as_deref().unwrap_or(&title));
        let version = decoded.strip_prefix('v').unwrap_or(&decoded).to_string();
        if version.is_empty() {
            continue;
        }
        let body_html = sanitize_release_html(&decode_entities(&content)).trim().to_string();
        releases.push(ChangelogRelease {
            version,
            date: first_ten_chars(&updated),
            body: String::new(),
            body_html: (!body_html.is_empty()).then_some(body_html),
        });
    }
    // Stable sort keeps the feed order for equal dates, as in the TS original.
    releases.sort_by(|a, b| b.date.cmp(&a.date));
    releases
}

fn to_release(r: &Value) -> Option<ChangelogRelease> {
    let tag_name = r.get("tag_name").and_then(Value::as_str)?;
    if tag_name.is_empty() {
        return None;
    }
    let version = tag_name.strip_prefix('v').unwrap_or(tag_name).to_string();
    let date = r
        .get("published_at")
        .and_then(Value::as_str)
        .map(first_ten_chars)
        .unwrap_or_default();
    let body = r
        .get("body")
        .and_then(Value::as_str)
        .map(|b| strip_release_heading(&strip_commit_hashes(b)))
        .unwrap_or_default();
    Some(ChangelogRelease { version, date, body, body_html: None })
}

async fn fetch_via_api(api_base: &str, repo: &str) -> Result<Vec<ChangelogRelease>, String> {
    let url = format!("{api_base}/repos/{repo}/releases?per_page=30");
    let response = reqwest::Client::new()
        .get(url)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .header(reqwest::header::USER_AGENT, "PiWright")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = response.status();
    if !status.is_success() {
        let body: Option<Value> = response.json().await.ok();
        let msg = body
            .as_ref()
            .and_then(|b| b.get("message"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("GitHub API {}", status.as_u16()));
        return Err(msg);
    }
    let list: Vec<Value> = response.json().await.map_err(|e| e.to_string())?;
    Ok(list
        .iter()
        .filter(|r| {
            r.get("draft").and_then(Value::as_bool) != Some(true)
                && r.get("prerelease").and_then(Value::as_bool) != Some(true)
        })
        .filter_map(to_release)
        .collect())
}

async fn fetch_via_atom(atom_base: &str, repo: &str) -> Result<Vec<ChangelogRelease>, String> {
    let url = format!("{atom_base}/{repo}/releases.atom");
    let response = reqwest::Client::new()
        .get(url)
        .header(reqwest::header::ACCEPT, "application/atom+xml")
        .header(reqwest::header::USER_AGENT, "PiWright")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("GitHub releases feed {}", status.as_u16()));
    }
    let xml = response.text().await.map_err(|e| e.to_string())?;
    let releases = parse_releases_atom(&xml);
    if releases.is_empty() {
        return Err("empty releases feed".to_string());
    }
    Ok(releases)
}

// Hash stripping is idempotent — normalizing on output also repairs caches written by older versions.
fn normalize_releases(releases: &[ChangelogRelease]) -> Vec<ChangelogRelease> {
    releases
        .iter()
        .map(|r| ChangelogRelease {
            version: r.version.clone(),
            date: r.date.clone(),
            body: strip_release_heading(&strip_commit_hashes(&r.body)),
            body_html: r.body_html.as_deref().map(sanitize_release_html),
        })
        .collect()
}

async fn read_cache(user_data_dir: &Path) -> Option<Vec<ChangelogRelease>> {
    let raw = tokio::fs::read_to_string(user_data_dir.join(CACHE_FILE)).await.ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let releases = parsed.get("releases")?;
    if !releases.is_array() {
        return None;
    }
    serde_json::from_value(releases.clone()).ok()
}

async fn write_cache(user_data_dir: &Path, releases: &[ChangelogRelease]) {
    let fetched_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let Ok(text) = serde_json::to_string(&json!({
        "fetchedAt": fetched_at,
        "releases": serde_json::to_value(releases).expect("releases serialize"),
    })) else {
        return;
    };
    if tokio::fs::create_dir_all(user_data_dir).await.is_err() {
        return;
    }
    let _ = tokio::fs::write(&user_data_dir.join(CACHE_FILE), text).await;
}

pub async fn fetch_changelog(update_url: &str, user_data_dir: &Path) -> Value {
    fetch_changelog_with_bases(update_url, user_data_dir, API_BASE, ATOM_BASE).await
}

pub async fn fetch_changelog_with_bases(
    update_url: &str,
    user_data_dir: &Path,
    api_base: &str,
    atom_base: &str,
) -> Value {
    let Some(repo) = parse_github_repo(update_url) else {
        return json!({
            "ok": false,
            "releases": [],
            "stale": false,
            "error": "update feed is not a GitHub repository",
        });
    };
    let mut releases: Option<Vec<ChangelogRelease>> = None;
    let mut last_error = String::new();
    match fetch_via_api(api_base, &repo).await {
        Ok(r) => releases = Some(r),
        Err(e) => last_error = e,
    }
    if releases.is_none() {
        match fetch_via_atom(atom_base, &repo).await {
            Ok(r) => releases = Some(r),
            Err(e) => last_error = e,
        }
    }
    if let Some(releases) = releases {
        let normalized = normalize_releases(&releases);
        write_cache(user_data_dir, &normalized).await;
        return json!({
            "ok": true,
            "releases": serde_json::to_value(normalized).expect("releases serialize"),
            "stale": false,
            "error": Value::Null,
        });
    }
    if let Some(cached) = read_cache(user_data_dir).await {
        let normalized = normalize_releases(&cached);
        return json!({
            "ok": true,
            "releases": serde_json::to_value(normalized).expect("releases serialize"),
            "stale": true,
            "error": Value::Null,
        });
    }
    json!({ "ok": false, "releases": [], "stale": false, "error": last_error })
}
