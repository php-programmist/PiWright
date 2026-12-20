use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use base64::Engine;
use serde_json::{Map, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::now_ms;

#[derive(Clone)]
struct CachedToken {
    access_token: String,
    refresh_token: Option<String>,
    expires_at: Option<u64>,
}

static TOKEN_CACHE: LazyLock<Mutex<HashMap<(String, String), CachedToken>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

enum GrantType {
    Password,
    ClientCredentials,
    AuthorizationCode,
    Unsupported,
}

struct OAuthConfig {
    grant_type: GrantType,
    raw_grant_type: String,
    token_url: Option<String>,
    auth_url: Option<String>,
    redirect_url: Option<String>,
    client_id: Option<String>,
    client_secret: Option<String>,
    client_credentials_mode: String,
    scope: Option<String>,
    username: Option<String>,
    password: Option<String>,
}

struct AuthToken {
    access_token: String,
    refresh_token: Option<String>,
    expires_at: Option<u64>,
}

fn normalize_key(key: &str) -> String {
    key.chars()
        .filter(|ch| !ch.is_whitespace())
        .flat_map(|ch| ch.to_lowercase())
        .collect()
}

fn stringify(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

pub fn find_auth_config<'a>(env: &'a Value, auth_id: &str) -> Option<&'a Map<String, Value>> {
    env.get("Security")?
        .get("Auth")?
        .get(auth_id)?
        .as_object()
}

fn lookup_env(env: &Value, name: &str) -> Option<String> {
    if let Some(value) = env.get(name) {
        if let Some(text) = stringify(value) {
            return Some(text);
        }
    }
    let mut node = env;
    for part in name.split('.') {
        node = node.get(part)?;
    }
    stringify(node)
}

fn resolve_refs(text: &str, lookup: &dyn Fn(&str) -> Option<String>) -> String {
    let bytes = text.as_bytes();
    let mut out = String::new();
    let mut index = 0;
    while index < bytes.len() {
        if index + 1 < bytes.len() && bytes[index] == b'{' && bytes[index + 1] == b'{' {
            let mut scan = index + 2;
            let mut end = None;
            while scan + 1 < bytes.len() {
                if bytes[scan] == b'}' && bytes[scan + 1] == b'}' {
                    end = Some(scan);
                    break;
                }
                if bytes[scan] == b'{' || bytes[scan] == b'}' {
                    break;
                }
                scan += 1;
            }
            if let Some(end) = end {
                match lookup(text[index + 2..end].trim()) {
                    Some(value) => out.push_str(&value),
                    None => out.push_str(&text[index..end + 2]),
                }
                index = end + 2;
                continue;
            }
        }
        let ch = text[index..].chars().next().unwrap_or('\u{FFFD}');
        out.push(ch);
        index += ch.len_utf8();
    }
    out
}

fn resolve_config_values(raw: &Map<String, Value>, env: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    for (key, value) in raw {
        if let Some(text) = value.as_str() {
            out.insert(key.clone(), Value::String(resolve_refs(text, &|name| lookup_env(env, name))));
        } else {
            out.insert(key.clone(), value.clone());
        }
    }
    out
}

fn parse_auth_config(raw: &Map<String, Value>) -> OAuthConfig {
    let mut normalized: HashMap<String, String> = HashMap::new();
    for (key, value) in raw {
        if let Some(text) = stringify(value) {
            normalized.insert(normalize_key(key), text);
        }
    }
    let raw_grant_type = normalized.get("granttype").cloned().unwrap_or_default();
    let grant_type = match raw_grant_type.to_lowercase().as_str() {
        "password" => GrantType::Password,
        "client credentials" => GrantType::ClientCredentials,
        "authorization code" => GrantType::AuthorizationCode,
        _ => GrantType::Unsupported,
    };
    OAuthConfig {
        grant_type,
        raw_grant_type,
        token_url: normalized.get("tokenurl").cloned(),
        auth_url: normalized.get("authurl").cloned(),
        redirect_url: normalized.get("redirecturl").cloned(),
        client_id: normalized.get("clientid").cloned(),
        client_secret: normalized.get("clientsecret").cloned(),
        client_credentials_mode: normalized.get("clientcredentials").cloned().unwrap_or_else(|| "basic".to_string()),
        scope: normalized.get("scope").cloned(),
        username: normalized.get("username").cloned(),
        password: normalized.get("password").cloned(),
    }
}

fn encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{:02X}", byte)),
        }
    }
    out
}

fn decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'+' => out.push(b' '),
            b'%' if index + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or("");
                match u8::from_str_radix(hex, 16) {
                    Ok(byte) => {
                        out.push(byte);
                        index += 2;
                    }
                    Err(_) => out.push(b'%'),
                }
            }
            byte => out.push(byte),
        }
        index += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn snippet(text: &str) -> String {
    text.chars().take(200).collect()
}

fn store_token(key: (String, String), token: &AuthToken) {
    TOKEN_CACHE.lock().unwrap().insert(
        key,
        CachedToken {
            access_token: token.access_token.clone(),
            refresh_token: token.refresh_token.clone(),
            expires_at: token.expires_at,
        },
    );
}

async fn post_token_request(config: &OAuthConfig, extra: &[(&str, String)]) -> Result<AuthToken, String> {
    let token_url = config
        .token_url
        .as_deref()
        .ok_or("OAuth2: \"Token URL\" is not configured")?;
    let mut body = String::new();
    for (name, value) in extra {
        if !body.is_empty() {
            body.push('&');
        }
        body.push_str(&encode(name));
        body.push('=');
        body.push_str(&encode(value));
    }
    if let Some(scope) = &config.scope {
        body.push_str("&scope=");
        body.push_str(&encode(scope));
    }
    let mode = config.client_credentials_mode.to_lowercase();
    if mode == "in body" {
        if let Some(client_id) = &config.client_id {
            body.push_str("&client_id=");
            body.push_str(&encode(client_id));
        }
        if let Some(client_secret) = &config.client_secret {
            body.push_str("&client_secret=");
            body.push_str(&encode(client_secret));
        }
    }
    let mut request = reqwest::Client::new()
        .post(token_url)
        .header("Content-Type", "application/x-www-form-urlencoded");
    if mode == "basic" {
        if let Some(client_id) = &config.client_id {
            let secret = config.client_secret.clone().unwrap_or_default();
            request = request.header(
                "Authorization",
                format!(
                    "Basic {}",
                    base64::engine::general_purpose::STANDARD.encode(format!("{client_id}:{secret}"))
                ),
            );
        }
    }
    let response = request.body(body).send().await.map_err(|error| error.to_string())?;
    let status = response.status().as_u16();
    let text = response.text().await.map_err(|error| error.to_string())?;
    let parsed: Value = serde_json::from_str(&text).map_err(|_| {
        format!(
            "OAuth2: token endpoint returned non-JSON response ({}): {}",
            status,
            snippet(&text)
        )
    })?;
    let access_token = parsed.get("access_token").and_then(Value::as_str);
    if !(200..300).contains(&status) || access_token.is_none() {
        let description = parsed
            .get("error_description")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let description = if description.is_empty() { snippet(&text) } else { description };
        return Err(format!("OAuth2: token request failed ({}): {}", status, description));
    }
    let expires_at = parsed.get("expires_in").and_then(Value::as_f64).map(|seconds| {
        let value = now_ms() as i64 + (seconds * 1000.0) as i64 - 60_000;
        value.max(0) as u64
    });
    Ok(AuthToken {
        access_token: access_token.unwrap_or_default().to_string(),
        refresh_token: parsed.get("refresh_token").and_then(Value::as_str).map(str::to_string),
        expires_at,
    })
}

fn is_loopback_redirect(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    let Some(rest) = lower
        .strip_prefix("http://")
        .or_else(|| lower.strip_prefix("https://"))
    else {
        return false;
    };
    let host = rest.split(['/', ':', '?', '#']).next().unwrap_or("");
    host == "127.0.0.1" || host == "localhost"
}

async fn respond(stream: &mut tokio::net::TcpStream, status: u16, body: &str) {
    let _ = stream
        .write_all(
            format!(
                "HTTP/1.1 {} OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                status,
                body.len(),
                body
            )
            .as_bytes(),
        )
        .await;
}

async fn await_callback(listener: tokio::net::TcpListener) -> Result<String, String> {
    loop {
        let (mut stream, _) = listener.accept().await.map_err(|error| error.to_string())?;
        let mut line = Vec::new();
        let mut byte = [0u8; 1];
        while stream.read(&mut byte).await.map_err(|error| error.to_string())? == 1 {
            if byte[0] == b'\n' {
                break;
            }
            line.push(byte[0]);
        }
        let line = String::from_utf8_lossy(&line);
        let path = line.split_whitespace().nth(1).unwrap_or("");
        let query = path.split_once('?').map(|(_, rest)| rest).unwrap_or("");
        let mut code = None;
        let mut error = None;
        for pair in query.split('&') {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            match decode(name).as_str() {
                "code" => code = Some(decode(value)),
                "error" => error = Some(decode(value)),
                _ => {}
            }
        }
        if let Some(error) = error {
            respond(&mut stream, 400, &format!("<h2>Authorization failed: {}</h2>", error)).await;
            return Err(format!("OAuth2: authorization failed: {}", error));
        }
        if let Some(code) = code {
            respond(&mut stream, 200, "<h2>Authorization complete. You can close this tab.</h2>").await;
            return Ok(code);
        }
        respond(&mut stream, 400, "<h2>Missing authorization code</h2>").await;
    }
}

fn open_browser(url: &str) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use crate::win_spawn::CREATE_NO_WINDOW;
        let _ = std::process::Command::new("explorer")
            .arg(url)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
    #[cfg(not(windows))]
    {
        let program = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        let _ = std::process::Command::new(program).arg(url).spawn();
    }
}

async fn authorization_code_grant(config: &OAuthConfig) -> Result<AuthToken, String> {
    let auth_url = config
        .auth_url
        .as_deref()
        .ok_or("OAuth2: \"Auth URL\" is not configured")?;
    let client_id = config
        .client_id
        .as_deref()
        .ok_or("OAuth2: \"Client ID\" is not configured")?;
    let mut redirect_url = config.redirect_url.clone();
    if redirect_url.as_deref().is_some_and(|url| !is_loopback_redirect(url)) {
        redirect_url = None;
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.map_err(|error| error.to_string())?;
    let port = listener.local_addr().map_err(|error| error.to_string())?.port();
    let redirect_uri = redirect_url.unwrap_or_else(|| format!("http://127.0.0.1:{port}/callback"));
    let mut url = format!(
        "{}{}response_type=code&client_id={}&redirect_uri={}",
        auth_url,
        if auth_url.contains('?') { '&' } else { '?' },
        encode(client_id),
        encode(&redirect_uri)
    );
    if let Some(scope) = &config.scope {
        url.push_str("&scope=");
        url.push_str(&encode(scope));
    }
    open_browser(&url);
    let code = await_callback(listener).await?;
    post_token_request(
        config,
        &[
            ("grant_type", "authorization_code".to_string()),
            ("code", code),
            ("redirect_uri", redirect_uri.clone()),
        ],
    )
    .await
}

pub async fn acquire_token(project_key: &str, env: &Value, auth_id: &str) -> Result<String, String> {
    let raw = find_auth_config(env, auth_id)
        .ok_or_else(|| format!("OAuth2: auth config \"{}\" not found in environment", auth_id))?;
    let config = parse_auth_config(&resolve_config_values(raw, env));
    let key = (project_key.to_string(), auth_id.to_string());
    let cached = TOKEN_CACHE.lock().unwrap().get(&key).cloned();
    if let Some(cached) = cached {
        if cached.expires_at.is_none() || cached.expires_at.unwrap_or(0) > now_ms() {
            return Ok(cached.access_token);
        }
        if let Some(refresh_token) = cached.refresh_token {
            if !matches!(config.grant_type, GrantType::Unsupported) {
                if let Ok(fresh) = post_token_request(
                    &config,
                    &[
                        ("grant_type", "refresh_token".to_string()),
                        ("refresh_token", refresh_token),
                    ],
                )
                .await
                {
                    store_token(key, &fresh);
                    return Ok(fresh.access_token);
                }
            }
        }
    }
    let token = match config.grant_type {
        GrantType::Password => {
            let username = config
                .username
                .as_deref()
                .ok_or("OAuth2: \"Username\" is not configured")?;
            post_token_request(
                &config,
                &[
                    ("grant_type", "password".to_string()),
                    ("username", username.to_string()),
                    ("password", config.password.clone().unwrap_or_default()),
                ],
            )
            .await?
        }
        GrantType::ClientCredentials => {
            post_token_request(&config, &[("grant_type", "client_credentials".to_string())]).await?
        }
        GrantType::AuthorizationCode => authorization_code_grant(&config).await?,
        GrantType::Unsupported => {
            return Err(format!("OAuth2: unsupported grant type \"{}\"", config.raw_grant_type));
        }
    };
    store_token(key, &token);
    Ok(token.access_token)
}