//! Вложения промпта: файлы складываются в `<root>/.piwright/attachments/` и упоминаются в тексте
//! как `@.piwright/attachments/<name>`; картинки дополнительно уходят в `prompt.images`
//! base64-блоками. В отличие от канбан-вложений папка НЕ добавляется в `.gitignore`.
use base64::Engine;
use serde_json::{json, Value};
use std::path::Path;

use crate::files::FileHub;
use crate::git::exec::Project;
use crate::git::ops::split_worktree_host_dir;
use crate::project_fs::ProjectFs;
use crate::rpc::frames::ServerFrame;
use crate::shell::ShellHost;

/// Потолок вложения (base64 приходит по WS-кадру 64 МиБ): декодированный файл не больше 32 МиБ.
pub const MAX_ATTACHMENT_BYTES: usize = 32 * 1024 * 1024;

pub fn image_mime(name: &str) -> Option<&'static str> {
    match name.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        _ => None,
    }
}

/// Корень хранилища: общая папка корня репо — у worktree-сессий вложения не должны пропадать
/// вместе с удалением worktree, поэтому пишем в `<root>/.piwright/attachments/`.
pub fn base_dir(dir: &str) -> String {
    match split_worktree_host_dir(dir) {
        Some((root, _)) => root,
        None => dir.to_string(),
    }
}

fn attachments_dir(fs: &ProjectFs, dir: &str) -> String {
    fs.join(&fs.join(&base_dir(dir), ".piwright"), "attachments")
}

/// Ссылка в тексте промпта: у worktree (`<root>/.pi/worktrees/<name>`) ref выходит на два уровня вверх.
fn attachment_ref(dir: &str, name: &str) -> String {
    if split_worktree_host_dir(dir).is_some() {
        format!("@../../.piwright/attachments/{name}")
    } else {
        format!("@.piwright/attachments/{name}")
    }
}

/// Имя файла внутри папки вложений: плоское; буквы/цифры Unicode сохраняются, прочие — в `_`.
fn sanitize_attachment_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|ch| if ch.is_alphanumeric() || matches!(ch, '.' | '_' | '-') { ch } else { '_' })
        .collect();
    let cleaned = if cleaned.starts_with('.') { format!("_{}", cleaned.trim_start_matches('.')) } else { cleaned };
    let cleaned: String = cleaned.chars().take(100).collect();
    if cleaned.is_empty() {
        "attachment".to_string()
    } else {
        cleaned
    }
}

fn split_name(base: &str) -> (String, String) {
    match base.rfind('.') {
        Some(index) => (base[..index].to_string(), base[index..].to_string()),
        None => (base.to_string(), String::new()),
    }
}

/// Свободное имя: `name.ext` → `name-1.ext`, `name-2.ext`, … Запись через create_new — без гонки.
async fn store(
    fs: &mut ProjectFs,
    dir_root: &str,
    suggested: &str,
    data: &[u8],
) -> Result<String, String> {
    let dir = attachments_dir(fs, dir_root);
    fs.mkdir_p(&dir).await?;
    let base = sanitize_attachment_name(suggested);
    let (stem, ext) = split_name(&base);
    let mut candidate = base.clone();
    for attempt in 1..1000 {
        let path = fs.join(&dir, &candidate);
        if fs.create_exclusive(&path, data).await {
            return Ok(candidate);
        }
        candidate = format!("{stem}-{attempt}{ext}");
    }
    Err("No free attachment name".to_string())
}

fn result_value(dir_root: &str, name: &str, data: &[u8]) -> Value {
    let mime = image_mime(name);
    let data_url = match mime {
        Some(mime) => format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(data)),
        None => String::new(),
    };
    json!({
        "ok": true,
        "error": null,
        "name": name,
        "isImage": mime.is_some(),
        "ref": attachment_ref(dir_root, name),
        "dataUrl": data_url,
    })
}

fn error_value(error: &str) -> Value {
    json!({ "ok": false, "error": error, "name": "", "isImage": false, "ref": "", "dataUrl": "" })
}

fn project_arg(args: &[Value]) -> Result<Project, Value> {
    let project = crate::git::exec::project_of(args).ok_or_else(|| error_value("Invalid request"))?;
    if project.dir.is_empty() {
        return Err(error_value("Invalid request"));
    }
    Ok(project)
}

fn body(id: u64, value: Value) -> ServerFrame {
    ServerFrame::Result { id, ok: true, value: Some(value), error: None }
}

/// base64 → файл в `.piwright/attachments/` (paste); name — желаемое, возвращается фактическое.
pub async fn put(id: u64, args: &[Value], hub: &FileHub) -> ServerFrame {
    let project = match project_arg(args) {
        Ok(project) => project,
        Err(value) => return body(id, value),
    };
    let name = match args.get(1).and_then(Value::as_str) {
        Some(name) => name,
        None => return body(id, error_value("Invalid request")),
    };
    let base64_data = match args.get(2).and_then(Value::as_str) {
        Some(base64_data) => base64_data,
        None => return body(id, error_value("Invalid request")),
    };
    let data = match base64::engine::general_purpose::STANDARD.decode(base64_data) {
        Ok(data) => data,
        Err(error) => return body(id, error_value(&format!("Invalid base64: {error}"))),
    };
    if data.len() > MAX_ATTACHMENT_BYTES {
        return body(id, error_value("Attachment is too large (limit is 32 MiB)"));
    }
    let mut fs = match ProjectFs::open(&project, hub).await {
        Ok(fs) => fs,
        Err(error) => return body(id, error_value(&error)),
    };
    match store(&mut fs, &project.dir, name, &data).await {
        Ok(stored) => body(id, result_value(&project.dir, &stored, &data)),
        Err(error) => body(id, error_value(&error)),
    }
}

/// Диалог выбора файла → копия в `.piwright/attachments/`.
pub async fn choose(
    id: u64,
    args: &[Value],
    host: Option<std::sync::Arc<dyn ShellHost>>,
    hub: &FileHub,
) -> ServerFrame {
    let project = match project_arg(args) {
        Ok(project) => project,
        Err(value) => return body(id, value),
    };
    let host = match host {
        Some(host) => host,
        None => return body(id, error_value("shell unavailable")),
    };
    let picked = match host.choose_open_file() {
        Ok(Some(picked)) => picked,
        Ok(None) => return body(id, error_value("cancelled")),
        Err(error) => return body(id, error_value(&error)),
    };
    let data = match std::fs::read(&picked) {
        Ok(data) => data,
        Err(error) => return body(id, error_value(&error.to_string())),
    };
    if data.len() > MAX_ATTACHMENT_BYTES {
        return body(id, error_value("Attachment is too large (limit is 32 MiB)"));
    }
    let file_name = Path::new(&picked)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("attachment")
        .to_string();
    let mut fs = match ProjectFs::open(&project, hub).await {
        Ok(fs) => fs,
        Err(error) => return body(id, error_value(&error)),
    };
    match store(&mut fs, &project.dir, &file_name, &data).await {
        Ok(stored) => body(id, result_value(&project.dir, &stored, &data)),
        Err(error) => body(id, error_value(&error)),
    }
}
