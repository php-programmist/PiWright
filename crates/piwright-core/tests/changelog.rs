#![allow(clippy::await_holding_lock)]

use futures_util::{SinkExt, StreamExt};
use piwright_core::changelog::{
    extract_section, fetch_changelog_with_bases, parse_github_repo, parse_releases_atom, release_notes,
    sanitize_release_html, strip_commit_hashes, strip_release_heading,
};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

const GITHUB_FEED_URL: &str = "https://github.com/foo/bar/releases/latest/download/";

static ENV_MUTEX: Mutex<()> = Mutex::new(());
static DIR_COUNTER: AtomicUsize = AtomicUsize::new(0);

mod common;

fn fresh_dir(tag: &str) -> PathBuf {
    common::isolate_user_data();
    let n = DIR_COUNTER.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("pwr-changelog-{tag}-{}-{n}", std::process::id()));
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).expect("dir");
    dir
}

// ---- mock GitHub server ----

#[derive(Clone)]
enum Reply {
    Http { status: u16, body: String },
    Offline,
}

fn http(status: u16, body: &str) -> Reply {
    Reply::Http { status, body: body.to_string() }
}

struct MockGithub {
    base: String,
}

async fn spawn_mock(api: Vec<Reply>, atom: Vec<Reply>) -> MockGithub {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("mock bind");
    let addr = listener.local_addr().expect("mock addr");
    let api = Arc::new(Mutex::new(VecDeque::from(api)));
    let atom = Arc::new(Mutex::new(VecDeque::from(atom)));
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let api = api.clone();
            let atom = atom.clone();
            tokio::spawn(async move {
                handle_mock_conn(stream, api, atom).await;
            });
        }
    });
    MockGithub { base: format!("http://{addr}") }
}

async fn handle_mock_conn(mut stream: tokio::net::TcpStream, api: Arc<Mutex<VecDeque<Reply>>>, atom: Arc<Mutex<VecDeque<Reply>>>) {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 1024];
    loop {
        let Ok(n) = stream.read(&mut tmp).await else {
            return;
        };
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    let head = String::from_utf8_lossy(&buf).into_owned();
    let path = head.lines().next().and_then(|line| line.split_whitespace().nth(1)).unwrap_or("").to_string();
    let reply = if path.contains("releases.atom") {
        atom.lock().unwrap().pop_front()
    } else if path.contains("/repos/") {
        api.lock().unwrap().pop_front()
    } else {
        None
    };
    // Offline mode: accept then close without writing any bytes.
    if let Some(Reply::Http { status, body }) = reply {
        let reason = match status {
            200 => "OK",
            403 => "Forbidden",
            500 => "Internal Server Error",
            _ => "Response",
        };
        let response = format!("HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
        let _ = stream.write_all(response.as_bytes()).await;
    }
    let _ = stream.shutdown().await;
}

fn gh_release(tag: &str, published_at: &str, body: &str) -> Value {
    json!({ "tag_name": tag, "published_at": published_at, "draft": false, "prerelease": false, "body": body })
}

fn gh_release_041() -> Value {
    gh_release(
        "v0.4.1",
        "2026-11-25T07:30:05Z",
        "## v0.4.1 (2026-11-25)\n### Added\n- New tab (032e4af)\n- Loop flags (`515e945`, `d6bd9f7`)\n- Another (a972283)",
    )
}

fn api_body(releases: &[Value]) -> String {
    Value::Array(releases.to_vec()).to_string()
}

async fn fetch(dir: &Path, update_url: &str, mock: &MockGithub) -> Value {
    fetch_changelog_with_bases(update_url, dir, &mock.base, &mock.base).await
}

fn versions(result: &Value) -> Vec<String> {
    result["releases"].as_array().expect("releases array").iter().map(|r| r["version"].as_str().expect("version").to_string()).collect()
}

// ---- parseGitHubRepo ----

#[test]
fn parse_github_repo_parses_owner_repo_from_generic_feed_url() {
    assert_eq!(parse_github_repo("https://github.com/php-programmist/PiWright/releases/latest/download/").as_deref(), Some("php-programmist/PiWright"));
}

#[test]
fn parse_github_repo_strips_git_suffix_and_tolerates_missing_trailing_slash() {
    assert_eq!(parse_github_repo("https://github.com/foo/bar.git").as_deref(), Some("foo/bar"));
    assert_eq!(parse_github_repo("  https://github.com/foo/bar/releases/latest/download").as_deref(), Some("foo/bar"));
}

#[test]
fn parse_github_repo_returns_none_for_non_github_feeds() {
    assert_eq!(parse_github_repo("https://updates.example.com/feed/"), None);
    assert_eq!(parse_github_repo(""), None);
}

// ---- stripCommitHashes ----

#[test]
fn strip_commit_hashes_removes_parenthesized_short_and_long_hashes() {
    assert_eq!(strip_commit_hashes("opens the card (3344b1a)"), "opens the card");
    assert_eq!(strip_commit_hashes("fixes crash (fa99926abcdef0123456789abcdef0123456789a)"), "fixes crash");
}

#[test]
fn strip_commit_hashes_removes_hash_lists_inside_one_pair_of_parens() {
    assert_eq!(strip_commit_hashes("kanban system (abe382a, 27bc4db, f02d450)"), "kanban system");
    assert_eq!(strip_commit_hashes("fixes (b342b16,5c04ed4) and (9f91e3e)"), "fixes and");
}

#[test]
fn strip_commit_hashes_removes_backtick_hashes_and_empty_parens_after_them() {
    assert_eq!(strip_commit_hashes("Project tabs (`2fefa4d`)"), "Project tabs");
    assert_eq!(strip_commit_hashes("keeps `session:<sessionId>` token"), "keeps `session:<sessionId>` token");
}

#[test]
fn strip_commit_hashes_removes_backtick_hash_lists_inside_one_pair_of_parens() {
    assert_eq!(strip_commit_hashes("loop flags (`515e945`, `d6bd9f7`, `9e27bd2`)"), "loop flags");
    assert_eq!(strip_commit_hashes("mixed (abe382a, `27bc4db`)"), "mixed");
}

#[test]
fn strip_commit_hashes_removes_bracketed_hashes_and_keeps_non_hash_parens() {
    assert_eq!(strip_commit_hashes("see [a1b2c3d] notes"), "see notes");
    assert_eq!(strip_commit_hashes("call foo(bar) and v0.4.1 (2026-11-25)"), "call foo(bar) and v0.4.1 (2026-11-25)");
}

#[test]
fn strip_commit_hashes_keeps_session_tokens_and_hex_looking_words_inside_backticks() {
    let md = "token is now `session:<sessionId>` instead of `kanban:session:<sessionId>`";
    assert_eq!(strip_commit_hashes(md), md);
}

// ---- stripReleaseHeading ----

#[test]
fn strip_release_heading_removes_the_version_date_heading_the_modal_renders_itself() {
    assert_eq!(strip_release_heading("## v0.6.0 (2026-11-26)\n### Added\n- x"), "### Added\n- x");
    assert_eq!(strip_release_heading("# v0.6.0 \u{2014} 2026-11-26\n- x"), "# v0.6.0 \u{2014} 2026-11-26\n- x");
    assert_eq!(strip_release_heading("## v0.6.0 (2026-11-26)"), "");
}

// ---- sanitizeReleaseHtml ----

#[test]
fn sanitize_release_html_removes_commit_link_anchors_and_empty_parens_after_them() {
    let html = "<li>New tab (<a class=\"commit-link\" data-hovercard-url=\"https://github.com/o/r/commit/032e4af9a4911be12a93cfdf97cec87f3a155bea/hovercard\" href=\"https://github.com/o/r/commit/032e4af9a4911be12a93cfdf97cec87f3a155bea\"><tt>032e4af</tt></a>)</li>";
    assert_eq!(sanitize_release_html(html), "<li>New tab</li>");
}

#[test]
fn sanitize_release_html_strips_scripts_styles_iframes_event_handlers_and_javascript_urls() {
    let html = "<p onclick=\"evil()\">x</p><script>evil()</script><style>.x{}</style><iframe src=\"https://evil\"></iframe><a href=\"javascript:evil()\">y</a>";
    let out = sanitize_release_html(html);
    assert!(!out.contains("script"), "must not contain script: {out}");
    assert!(!out.contains("onclick"), "must not contain onclick: {out}");
    assert!(!out.contains("iframe"), "must not contain iframe: {out}");
    assert!(!out.contains("javascript:"), "must not contain javascript: {out}");
    assert!(out.contains("<p>x</p>"), "must keep <p>x</p>: {out}");
}

#[test]
fn sanitize_release_html_strips_plain_text_hashes_but_keeps_versions() {
    assert_eq!(sanitize_release_html("<p>fixed (fa99926)</p>"), "<p>fixed</p>");
    assert_eq!(sanitize_release_html("<p>v0.4.1 (2026-11-25)</p>"), "<p>v0.4.1 (2026-11-25)</p>");
}

#[test]
fn sanitize_release_html_removes_the_version_date_h2_heading() {
    assert_eq!(sanitize_release_html("<h2>v0.6.0 (2026-11-26)</h2><h2>Added</h2><p>x</p>"), "<h2>Added</h2><p>x</p>");
}

#[test]
fn sanitize_release_html_removes_code_tt_elements_holding_a_bare_hash() {
    assert_eq!(sanitize_release_html("<li>tabs (<code>2fefa4d</code>)</li>"), "<li>tabs</li>");
    assert_eq!(sanitize_release_html("<li>tabs (<tt>2fefa4d</tt>)</li>"), "<li>tabs</li>");
    assert_eq!(sanitize_release_html("<code>session:&lt;sessionId&gt;</code>"), "<code>session:&lt;sessionId&gt;</code>");
}

// ---- parseReleasesAtom ----

fn entry(tag: &str, date: &str, content_html: &str) -> String {
    let escaped = content_html.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    format!(
        "<entry><id>tag:github.com,2008:Repository/1/{tag}</id><updated>{date}T07:30:05Z</updated>\
         <link rel=\"alternate\" type=\"text/html\" href=\"https://github.com/o/r/releases/tag/{tag}\"/>\
         <title>{tag}</title><content type=\"html\">{escaped}</content></entry>"
    )
}

#[test]
fn parse_releases_atom_parses_version_from_link_tag_date_from_updated_and_sanitizes_content() {
    let content = "<h2>Added</h2><ul><li>new tab (<a class=\"commit-link\" href=\"https://github.com/o/r/commit/032e4af9a491\"><tt>032e4af</tt></a>)</li><li>token <code>session:&lt;sessionId&gt;</code> works</li></ul>";
    let xml = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><feed xmlns=\"http://www.w3.org/2005/Atom\"><title>Release notes</title>{}{}</feed>",
        entry("v0.4.1", "2026-11-25", content),
        entry("v0.4.0", "2026-11-24", "<p>old (1111111)</p>")
    );
    let releases = parse_releases_atom(&xml);
    let names: Vec<&str> = releases.iter().map(|r| r.version.as_str()).collect();
    assert_eq!(names, ["0.4.1", "0.4.0"]);
    assert_eq!(releases[0].date, "2026-11-25");
    let html = releases[0].body_html.clone().expect("body html");
    assert!(html.contains("<h2>Added</h2>"), "missing h2: {html}");
    assert!(html.contains("<li>new tab</li>"), "missing stripped li: {html}");
    assert!(html.contains("<code>session:&lt;sessionId&gt;</code>"), "missing token: {html}");
    assert!(!html.contains("032e4af"), "hash must be gone: {html}");
    assert_eq!(releases[1].body_html.as_deref(), Some("<p>old</p>"));
}

#[test]
fn parse_releases_atom_falls_back_to_title_when_link_is_missing_and_sorts_newest_first() {
    let xml = "<feed><entry><title>v0.3.0</title><updated>2026-11-20T10:00:00Z</updated><content type=\"html\">&lt;p&gt;x&lt;/p&gt;</content></entry><entry><title>v0.4.0</title><updated>2026-11-24T10:00:00Z</updated><content type=\"html\">&lt;p&gt;y&lt;/p&gt;</content></entry></feed>";
    let releases = parse_releases_atom(xml);
    let names: Vec<&str> = releases.iter().map(|r| r.version.as_str()).collect();
    assert_eq!(names, ["0.4.0", "0.3.0"]);
}

// ---- fetchChangelog ----

#[tokio::test]
async fn fetch_releases_strips_hashes_and_heading_sorts_newest_first_and_writes_cache() {
    let dir = fresh_dir("fetch-success");
    let body = api_body(&[
        gh_release_041(),
        gh_release("v0.4.0", "2026-11-24T10:00:00Z", "old (1111111)"),
    ]);
    let mock = spawn_mock(vec![http(200, &body)], vec![]).await;
    let result = fetch(&dir, GITHUB_FEED_URL, &mock).await;
    assert_eq!(result["ok"], json!(true));
    assert_eq!(result["stale"], json!(false));
    assert_eq!(versions(&result), ["0.4.1", "0.4.0"]);
    assert_eq!(result["releases"][0]["date"], json!("2026-11-25"));
    assert_eq!(result["releases"][0]["body"], json!("### Added\n- New tab\n- Loop flags\n- Another"));
    let cache: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("changelog-cache.json")).expect("cache file")).expect("cache json");
    assert_eq!(cache["releases"].as_array().expect("cache releases").len(), 2);
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn fetch_skips_drafts_and_prereleases() {
    let dir = fresh_dir("fetch-drafts");
    let body = api_body(&[
        gh_release_041(),
        json!({ "tag_name": "v0.5.0-beta.1", "published_at": "2026-11-26T07:30:05Z", "draft": false, "prerelease": true, "body": "beta" }),
        json!({ "tag_name": "v0.5.0", "published_at": "2026-11-27T07:30:05Z", "draft": true, "prerelease": false, "body": "draft" }),
    ]);
    let mock = spawn_mock(vec![http(200, &body)], vec![]).await;
    let result = fetch(&dir, GITHUB_FEED_URL, &mock).await;
    assert_eq!(versions(&result), ["0.4.1"]);
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn fetch_network_failure_falls_back_to_cache_with_stale_flag() {
    let dir = fresh_dir("fetch-stale");
    let mock = spawn_mock(vec![http(200, &api_body(&[gh_release_041()])), Reply::Offline, Reply::Offline], vec![]).await;
    fetch(&dir, GITHUB_FEED_URL, &mock).await;
    let result = fetch(&dir, GITHUB_FEED_URL, &mock).await;
    assert_eq!(result["ok"], json!(true));
    assert_eq!(result["stale"], json!(true));
    assert_eq!(versions(&result), ["0.4.1"]);
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn fetch_network_failure_without_cache_returns_error() {
    let dir = fresh_dir("fetch-no-cache");
    // TS asserts error === 'offline' from the stubbed fetch; reqwest wording differs, so only non-empty is checked.
    let mock = spawn_mock(vec![Reply::Offline], vec![]).await;
    let result = fetch(&dir, GITHUB_FEED_URL, &mock).await;
    assert_eq!(result["ok"], json!(false));
    assert_eq!(result["releases"], json!([]));
    let error = result["error"].as_str().expect("error string");
    assert!(!error.is_empty(), "error must be non-empty: {result}");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn fetch_non_github_feed_returns_error_without_fetching() {
    let dir = fresh_dir("fetch-non-github");
    let result = fetch_changelog_with_bases("https://updates.example.com/feed/", &dir, "http://127.0.0.1:1", "http://127.0.0.1:1").await;
    assert_eq!(result["ok"], json!(false));
    assert!(result["error"].as_str().expect("error").contains("not a GitHub repository"), "error: {result}");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn fetch_http_error_status_falls_back_to_cache() {
    let dir = fresh_dir("fetch-403-cache");
    let mock = spawn_mock(
        vec![http(200, &api_body(&[gh_release_041()])), http(403, "[]")],
        vec![http(403, "[]")],
    )
    .await;
    fetch(&dir, GITHUB_FEED_URL, &mock).await;
    let result = fetch(&dir, GITHUB_FEED_URL, &mock).await;
    assert_eq!(result["stale"], json!(true));
    assert_eq!(result["releases"].as_array().expect("releases").len(), 1);
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn fetch_api_rate_limit_falls_back_to_atom_feed_with_html_bodies() {
    let dir = fresh_dir("fetch-rate-limit");
    let atom_xml = "<feed><entry><id>tag:x</id><updated>2026-11-25T07:30:05Z</updated><link href=\"https://github.com/foo/bar/releases/tag/v0.4.1\"/><title>v0.4.1</title><content type=\"html\">&lt;h2&gt;Added&lt;/h2&gt;&lt;ul&gt;&lt;li&gt;stuff (&lt;a class=\"commit-link\" href=\"https://github.com/foo/bar/commit/032e4af\"&gt;&lt;tt&gt;032e4af&lt;/tt&gt;&lt;/a&gt;)&lt;/li&gt;&lt;/ul&gt;</content></entry></feed>";
    let mock = spawn_mock(
        vec![http(403, "{\"message\":\"API rate limit exceeded\"}")],
        vec![http(200, atom_xml)],
    )
    .await;
    let result = fetch(&dir, GITHUB_FEED_URL, &mock).await;
    assert_eq!(result["ok"], json!(true));
    assert_eq!(result["stale"], json!(false));
    let releases = result["releases"].as_array().expect("releases");
    assert_eq!(releases.len(), 1);
    assert_eq!(releases[0]["version"], json!("0.4.1"));
    let html = releases[0]["bodyHtml"].as_str().expect("body html");
    assert!(html.contains("<li>stuff</li>"), "missing stripped li: {html}");
    assert!(!html.contains("032e4af"), "hash must be gone: {html}");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn fetch_api_and_atom_both_failing_falls_back_to_cache() {
    let dir = fresh_dir("fetch-both-fail");
    let mock = spawn_mock(vec![http(200, &api_body(&[gh_release_041()])), Reply::Offline], vec![http(500, "")]).await;
    fetch(&dir, GITHUB_FEED_URL, &mock).await;
    let result = fetch(&dir, GITHUB_FEED_URL, &mock).await;
    assert_eq!(result["ok"], json!(true));
    assert_eq!(result["stale"], json!(true));
    assert_eq!(result["releases"].as_array().expect("releases").len(), 1);
    std::fs::remove_dir_all(&dir).ok();
}

// ---- RPC channel ----

async fn next_frame(socket: &mut Socket) -> Value {
    match socket.next().await {
        Some(Ok(Message::Text(text))) => serde_json::from_str(text.as_str()).expect("frame is json"),
        Some(other) => panic!("unexpected frame: {other:?}"),
        None => panic!("socket closed before frame"),
    }
}

async fn send_invoke(socket: &mut Socket, id: u64, channel: &str) {
    let frame = json!({ "t": "invoke", "id": id, "channel": channel, "args": [] });
    socket.send(Message::text(frame.to_string())).await.expect("send");
    socket.flush().await.expect("flush");
}

async fn drop_server(server: RpcServer) {
    tokio::task::spawn_blocking(move || drop(server)).await.expect("drop server");
}

#[tokio::test]
async fn rpc_app_changelog_reports_non_github_feed() {
    let _env = ENV_MUTEX.lock().unwrap_or_else(|error| error.into_inner());
    let dir = fresh_dir("rpc-changelog");
    std::fs::write(dir.join("settings.json"), json!({ "updateUrl": "https://updates.example.com/feed/" }).to_string()).expect("settings");
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
    let server = RpcServer::start().expect("start");
    let mut socket = connect_async(&server.client_url()).await.expect("connect").0;
    let hello = next_frame(&mut socket).await;
    assert_eq!(hello["t"], "hello");
    send_invoke(&mut socket, 1, "app:changelog").await;
    let result = loop {
        let frame = next_frame(&mut socket).await;
        if frame["t"] == json!("result") && frame["id"] == json!(1) {
            break frame;
        }
    };
    assert_eq!(result["value"]["ok"], json!(false));
    assert_eq!(result["value"]["error"], json!("update feed is not a GitHub repository"));
    common::restore_user_data();
    std::fs::remove_dir_all(&dir).ok();
    drop_server(server).await;
}

// ---- extractSection (port of tests/release-notes.test.ts) ----

fn sample_changelog() -> String {
    [
        "# Changelog",
        "",
        "## v0.6.0 (2026-12-01)",
        "",
        "- next feature",
        "",
        "## v0.5.0 (2026-11-26)",
        "",
        "- web mode",
        "- background sessions",
        "",
        "text after list",
        "",
        "## v0.4.0 (2026-11-01)",
        "",
        "- older",
    ]
    .join("\n")
}

#[test]
fn extract_section_returns_section_until_next_heading() {
    let expected =
        ["## v0.5.0 (2026-11-26)", "", "- web mode", "- background sessions", "", "text after list"].join("\n");
    assert_eq!(extract_section(&sample_changelog(), "0.5.0").as_deref(), Some(expected.as_str()));
}

#[test]
fn extract_section_handles_first_and_last_section() {
    let changelog = sample_changelog();
    assert_eq!(extract_section(&changelog, "0.6.0").as_deref(), Some("## v0.6.0 (2026-12-01)\n\n- next feature"));
    assert_eq!(extract_section(&changelog, "0.4.0").as_deref(), Some("## v0.4.0 (2026-11-01)\n\n- older"));
}

#[test]
fn extract_section_returns_none_for_missing_version() {
    assert_eq!(extract_section(&sample_changelog(), "0.7.0"), None);
}

#[test]
fn extract_section_matches_version_inside_heading_with_v_prefix() {
    assert_eq!(extract_section("# Changelog\n\n## v1.2.3\n\n- only", "1.2.3").as_deref(), Some("## v1.2.3\n\n- only"));
}

// ---- releaseNotes ----

#[test]
fn release_notes_reads_version_from_package_json_and_extracts_section() {
    let dir = fresh_dir("release-notes");
    std::fs::write(dir.join("package.json"), json!({ "name": "piwright-server", "version": "0.5.0" }).to_string())
        .expect("package.json");
    std::fs::write(dir.join("CHANGELOG.md"), sample_changelog()).expect("CHANGELOG.md");
    let expected =
        ["## v0.5.0 (2026-11-26)", "", "- web mode", "- background sessions", "", "text after list"].join("\n");
    assert_eq!(release_notes(&dir).as_deref(), Ok(expected.as_str()));
    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn release_notes_errors_when_section_or_files_missing() {
    let dir = fresh_dir("release-notes-missing");
    std::fs::write(dir.join("package.json"), json!({ "version": "0.7.0" }).to_string()).expect("package.json");
    std::fs::write(dir.join("CHANGELOG.md"), sample_changelog()).expect("CHANGELOG.md");
    let error = release_notes(&dir).expect_err("missing section must error");
    assert_eq!(error, "CHANGELOG.md has no section for version 0.7.0");
    std::fs::remove_dir_all(&dir).ok();

    let empty = fresh_dir("release-notes-empty");
    let error = release_notes(&empty).expect_err("missing package.json must error");
    assert!(error.starts_with("read package.json:"), "unexpected error: {error}");
    std::fs::remove_dir_all(&empty).ok();
}
