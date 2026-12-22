//! Порт provider-extensions.ts из Electron.
//! Расширения пользователя, которые регистрируют провайдер модели (`registerProvider`).
//! Генератор названия запускает pi с `--no-extensions`, и такой провайдер (например xai-auth
//! из pi-xai-oauth) не попадает в реестр: `set_model` отвечает "Model not found", название
//! падает в обрезку первых слов. Явный `pi -e` при `--no-extensions` pi всё равно грузит.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use fancy_regex::Regex;
use serde_json::Value;

use crate::git::exec::Project;
use crate::mcp;

pub struct PiPackageRef {
    pub source: String,
    /// Фильтр `extensions` из settings.json; пустой вектор — пакет без расширений.
    pub extensions: Option<Vec<String>>,
}

fn is_extension_file(path: &str) -> bool {
    path.ends_with(".ts") || path.ends_with(".js")
}

/// `npm:name`, `npm:@scope/name`, с опциональной версией `@1.2.3` после имени. Иначе None.
pub fn npm_package_name(source: &str) -> Option<String> {
    let spec = source.strip_prefix("npm:")?.trim();
    if spec.is_empty() {
        return None;
    }
    let cut = if spec.starts_with('@') {
        let slash = spec.find('/')?;
        spec[slash + 1..].find('@').map(|at| at + slash + 1)
    } else {
        spec.find('@')
    };
    let name = match cut {
        Some(at) => &spec[..at],
        None => spec,
    };
    (!name.is_empty()).then(|| name.to_string())
}

/// Записи `packages` из settings.json pi: строка или `{source, extensions?}`.
pub fn read_pi_packages(settings_json: &Value) -> Vec<PiPackageRef> {
    let Some(packages) = settings_json.get("packages").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in packages {
        if let Some(source) = item.as_str() {
            out.push(PiPackageRef { source: source.to_string(), extensions: None });
            continue;
        }
        let Some(source) = item.get("source").and_then(Value::as_str) else { continue };
        let extensions = item.get("extensions").and_then(Value::as_array).map(|entries| {
            entries.iter().filter_map(Value::as_str).map(str::to_string).collect::<Vec<_>>()
        });
        out.push(PiPackageRef { source: source.to_string(), extensions });
    }
    out
}

/// Файл расширения включён фильтром пакета. `None` — все; `Some([])` — ни одного.
/// `-`/`!` выключают, `+` включает обратно, `-` побеждает `+`. Совпадение — путь или имя файла.
pub fn extension_enabled(rel_posix: &str, patterns: Option<&[String]>) -> bool {
    let Some(patterns) = patterns else { return true };
    if patterns.is_empty() {
        return false;
    }
    let base = rel_posix.rsplit('/').next().unwrap_or(rel_posix);
    let matches = |pattern: &str| pattern == rel_posix || pattern == base || rel_posix.ends_with(&format!("/{pattern}"));
    let plain: Vec<&str> = patterns
        .iter()
        .map(String::as_str)
        .filter(|p| !p.starts_with('+') && !p.starts_with('-') && !p.starts_with('!'))
        .collect();
    let excludes: Vec<&str> = patterns.iter().map(String::as_str).filter(|p| p.starts_with('!')).map(|p| &p[1..]).collect();
    let force_in: Vec<&str> = patterns.iter().map(String::as_str).filter(|p| p.starts_with('+')).map(|p| &p[1..]).collect();
    let force_out: Vec<&str> = patterns.iter().map(String::as_str).filter(|p| p.starts_with('-')).map(|p| &p[1..]).collect();
    let mut enabled = plain.is_empty() || plain.iter().any(|p| matches(p));
    if excludes.iter().any(|p| matches(p)) {
        enabled = false;
    }
    if force_in.iter().any(|p| matches(p)) {
        enabled = true;
    }
    if force_out.iter().any(|p| matches(p)) {
        enabled = false;
    }
    enabled
}

fn norm(value: &str) -> String {
    value.replace('\\', "/").trim_end_matches('/').to_string()
}

fn rel_posix(root: &str, file: &str) -> String {
    let base = norm(root);
    let target = norm(file);
    let prefix = format!("{base}/");
    if target.len() >= prefix.len() && target[..prefix.len()].eq_ignore_ascii_case(&prefix) {
        return target[prefix.len()..].to_string();
    }
    target
}

/// Путь из manifest (`./extensions`) под корнем пакета. `..` — None.
fn resolve_under(root: &Path, entry: &str) -> Option<PathBuf> {
    let mut path = root.to_path_buf();
    for part in entry.trim_start_matches("./").split(['/', '\\']).filter(|part| !part.is_empty() && *part != ".") {
        if part == ".." {
            return None;
        }
        path.push(part);
    }
    Some(path)
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

/// `pi.extensions` из package.json. `None` — поля нет, брать каталог `extensions/`.
fn manifest_extension_entries(package_root: &Path) -> Option<Vec<String>> {
    let json = read_json(&package_root.join("package.json"))?;
    let pi = json.get("pi")?;
    if !pi.as_object()?.contains_key("extensions") {
        return None;
    }
    let entries = pi.get("extensions").and_then(Value::as_array).cloned().unwrap_or_default();
    Some(entries.iter().filter_map(Value::as_str).map(str::to_string).collect())
}

fn list_dir(dir: &Path) -> Vec<(String, bool)> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else { continue };
        let Ok(meta) = entry.metadata() else { continue };
        out.push((name, meta.is_dir()));
    }
    out
}

/// Точки входа, как их видит pi: `.ts`/`.js` в каталоге и `index.ts` в подкаталогах.
fn collect_auto_entries(dir: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut entries = list_dir(dir);
    entries.sort();
    for (name, is_dir) in entries {
        if name.starts_with('.') || name == "node_modules" {
            continue;
        }
        let full = dir.join(&name);
        if !is_dir && is_extension_file(&name) {
            found.push(full);
            continue;
        }
        if !is_dir {
            continue;
        }
        let index_ts = full.join("index.ts");
        let index_js = full.join("index.js");
        if index_ts.is_file() {
            found.push(index_ts);
        } else if index_js.is_file() {
            found.push(index_js);
        }
    }
    found
}

fn expand_extension_path(path: &Path) -> Vec<PathBuf> {
    let Ok(meta) = std::fs::metadata(path) else { return Vec::new() };
    if !meta.is_dir() {
        return if is_extension_file(&path.to_string_lossy()) { vec![path.to_path_buf()] } else { Vec::new() };
    }
    collect_auto_entries(path)
}

fn package_entry_files(package_root: &Path) -> Vec<PathBuf> {
    if !package_root.exists() {
        return Vec::new();
    }
    if let Some(entries) = manifest_extension_entries(package_root) {
        let mut found = Vec::new();
        for entry in entries {
            if entry.starts_with('+') || entry.starts_with('-') || entry.starts_with('!') {
                continue;
            }
            let Some(abs) = resolve_under(package_root, &entry) else { continue };
            found.extend(expand_extension_path(&abs));
        }
        return found;
    }
    let convention = package_root.join("extensions");
    if !convention.exists() {
        return Vec::new();
    }
    expand_extension_path(&convention)
}

fn relative_import_specifiers(source: &str) -> Vec<String> {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r#"(?:import|export)\s+(?:[^'";]*?\s+from\s+)?['"](\.[^'"]+)['"]|require\(\s*['"](\.[^'"]+)['"]\s*\)"#)
            .expect("valid import regex")
    });
    let mut specs = Vec::new();
    for caps in re.captures_iter(source).flatten() {
        if let Some(m) = caps.get(1).or(caps.get(2)) {
            specs.push(m.as_str().to_string());
        }
    }
    specs
}

fn resolve_import(from_file: &Path, spec: &str) -> Vec<PathBuf> {
    let Some(base) = from_file.parent().and_then(|parent| resolve_under(parent, spec)) else {
        return Vec::new();
    };
    let base_str = base.to_string_lossy();
    if is_extension_file(&base_str) {
        return vec![base];
    }
    let mut out = Vec::new();
    for candidate in [format!("{base_str}.ts"), format!("{base_str}.js")] {
        out.push(PathBuf::from(candidate));
    }
    out.push(base.join("index.ts"));
    out.push(base.join("index.js"));
    out
}

fn is_inside(root: &Path, file: &Path) -> bool {
    let base = norm(&root.to_string_lossy()).to_lowercase();
    let target = norm(&file.to_string_lossy()).to_lowercase();
    target == base || target.starts_with(&format!("{base}/"))
}

/// Точка входа или её относительный импорт (в пределах пакета) вызывает `registerProvider(`.
fn entry_registers_provider(entry: &Path, package_root: &Path) -> bool {
    let mut pending = vec![entry.to_path_buf()];
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut left = 20usize;
    while let Some(file) = pending.pop() {
        if left == 0 {
            break;
        }
        if !seen.insert(file.clone()) || !is_inside(package_root, &file) {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&file) else { continue };
        left -= 1;
        if text.contains("registerProvider(") {
            return true;
        }
        for spec in relative_import_specifiers(&text) {
            pending.extend(resolve_import(&file, &spec));
        }
    }
    false
}

fn add_package(package_root: &Path, patterns: Option<&[String]>, into: &mut HashSet<PathBuf>) {
    for file in package_entry_files(package_root) {
        if !extension_enabled(&rel_posix(&package_root.to_string_lossy(), &file.to_string_lossy()), patterns) {
            continue;
        }
        if entry_registers_provider(&file, package_root) {
            into.insert(file);
        }
    }
}

fn add_npm_packages(node_modules: &Path, packages: &[PiPackageRef], into: &mut HashSet<PathBuf>) {
    for pkg in packages {
        let Some(name) = npm_package_name(&pkg.source) else { continue };
        let mut root = node_modules.to_path_buf();
        for part in name.split('/') {
            root.push(part);
        }
        add_package(&root, pkg.extensions.as_deref(), into);
    }
}

fn add_auto_dir(dir: &Path, into: &mut HashSet<PathBuf>) {
    if !dir.exists() {
        return;
    }
    for file in collect_auto_entries(dir) {
        if entry_registers_provider(&file, dir) {
            into.insert(file);
        }
    }
}

/// Пути точек входа, которые надо передать в `pi -e`.
pub fn find_provider_extensions(agent_dir: &Path, project_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut found: HashSet<PathBuf> = HashSet::new();
    let user_settings = read_json(&agent_dir.join("settings.json")).unwrap_or(Value::Null);
    add_npm_packages(&agent_dir.join("npm").join("node_modules"), &read_pi_packages(&user_settings), &mut found);
    add_auto_dir(&agent_dir.join("extensions"), &mut found);
    if let Some(project) = project_dir {
        let project_pi = project.join(".pi");
        let project_settings = read_json(&project_pi.join("settings.json")).unwrap_or(Value::Null);
        add_npm_packages(&project_pi.join("npm").join("node_modules"), &read_pi_packages(&project_settings), &mut found);
        add_auto_dir(&project_pi.join("extensions"), &mut found);
    }
    let mut paths: Vec<PathBuf> = found.into_iter().collect();
    paths.sort();
    paths
}

/// Пути для `pi -e` на бэкенде проекта. WSL: POSIX внутри дистрибутива, не UNC.
/// Любая ошибка чтения — пустой список, название тогда берёт запасной заголовок.
pub async fn list_provider_extensions(project: &Project) -> Vec<String> {
    let Some(root) = mcp::agent_dir_of(project).await else { return Vec::new() };
    let found = find_provider_extensions(&root, Some(Path::new(&project.dir)));
    if project.kind != "wsl" {
        return found.into_iter().map(|path| path.to_string_lossy().into_owned()).collect();
    }
    found
        .into_iter()
        .map(|path| mcp::strip_wsl_unc(&path.to_string_lossy()).unwrap_or_else(|| path.to_string_lossy().into_owned()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pwr-provext-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn write(path: &Path, text: &str) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("parent");
        }
        std::fs::write(path, text).expect("write");
    }

    #[test]
    fn parses_npm_package_names() {
        assert_eq!(npm_package_name("npm:pi-xai-oauth").as_deref(), Some("pi-xai-oauth"));
        assert_eq!(npm_package_name("npm:pi-xai-oauth@1.7.4").as_deref(), Some("pi-xai-oauth"));
        assert_eq!(npm_package_name("npm:@scope/pkg@1.0.0").as_deref(), Some("@scope/pkg"));
        assert_eq!(npm_package_name("git:https://example.com/pkg"), None);
        assert_eq!(npm_package_name("npm:"), None);
        assert_eq!(npm_package_name("npm:@scope"), None);
    }

    #[test]
    fn parses_settings_package_entries() {
        let parsed = read_pi_packages(&json!({ "packages": ["npm:a", { "source": "npm:b", "extensions": ["-index.ts"] }, 1] }));
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].source, "npm:a");
        assert_eq!(parsed[0].extensions, None);
        assert_eq!(parsed[1].source, "npm:b");
        assert_eq!(parsed[1].extensions.as_deref(), Some(["-index.ts".to_string()].as_slice()));
    }

    #[test]
    fn applies_package_extension_filters() {
        assert!(!extension_enabled("extensions/index.ts", Some(&["-index.ts".to_string()])));
        assert!(extension_enabled("extensions/xai-oauth.ts", Some(&["-index.ts".to_string()])));
        assert!(!extension_enabled("extensions/xai-oauth.ts", Some(&[])));
        assert!(extension_enabled("extensions/x.ts", None));
        assert!(!extension_enabled("extensions/x.ts", Some(&["other.ts".to_string()])));
        assert!(extension_enabled("extensions/x.ts", Some(&["x.ts".to_string()])));
        assert!(extension_enabled("extensions/sub/x.ts", Some(&["sub/x.ts".to_string()])));
        assert!(extension_enabled("extensions/x.ts", Some(&["!x.ts".to_string(), "+x.ts".to_string()])));
        assert!(!extension_enabled("extensions/x.ts", Some(&["+x.ts".to_string(), "-x.ts".to_string()])));
    }

    #[test]
    fn finds_only_entries_that_register_a_provider() {
        let root = temp_dir("discovery");
        let agent = root.join("agent");
        let project = root.join("proj");
        write(
            &agent.join("settings.json"),
            &json!({
                "packages": [
                    "npm:pi-xai-oauth",
                    { "source": "npm:pi-lsp-extension", "extensions": ["-index.ts"] },
                    "npm:pi-caveman",
                    "npm:@scope/models"
                ]
            })
            .to_string(),
        );
        let modules = agent.join("npm").join("node_modules");
        write(
            &modules.join("pi-xai-oauth").join("package.json"),
            &json!({ "pi": { "extensions": ["./extensions"] } }).to_string(),
        );
        write(
            &modules.join("pi-xai-oauth").join("extensions").join("xai-oauth.ts"),
            "import { register } from \"./xai/register\"\nexport default function (pi) { register(pi) }\n",
        );
        write(
            &modules.join("pi-xai-oauth").join("extensions").join("xai").join("register.ts"),
            "export function register(pi) { pi.registerProvider(\"xai-auth\", {}) }\n",
        );
        write(
            &modules.join("pi-lsp-extension").join("package.json"),
            &json!({ "pi": { "extensions": ["./index.ts"] } }).to_string(),
        );
        write(&modules.join("pi-lsp-extension").join("index.ts"), "pi.registerProvider(\"lsp\", {})\n");
        write(
            &modules.join("pi-caveman").join("package.json"),
            &json!({ "pi": { "extensions": ["./index.ts"] } }).to_string(),
        );
        write(&modules.join("pi-caveman").join("index.ts"), "export default function () {}\n");
        write(&modules.join("@scope").join("models").join("package.json"), &json!({ "name": "@scope/models" }).to_string());
        write(
            &modules.join("@scope").join("models").join("extensions").join("index.ts"),
            "pi.registerProvider(\"local\", {})\n",
        );
        write(&agent.join("extensions").join("local-provider.ts"), "pi.registerProvider(\"disk\", {})\n");
        write(&agent.join("extensions").join("notes.ts"), "export const note = \"no provider\"\n");
        write(
            &project.join(".pi").join("extensions").join("proj-provider").join("index.ts"),
            "pi.registerProvider(\"proj\", {})\n",
        );

        let found = find_provider_extensions(&agent, Some(&project));
        let expected = [
            agent.join("extensions").join("local-provider.ts"),
            modules.join("@scope").join("models").join("extensions").join("index.ts"),
            modules.join("pi-xai-oauth").join("extensions").join("xai-oauth.ts"),
            project.join(".pi").join("extensions").join("proj-provider").join("index.ts"),
        ];
        let mut expected: Vec<PathBuf> = expected.into_iter().collect();
        expected.sort();
        assert_eq!(found, expected);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn import_specifier_regex_covers_forms() {
        let specs = relative_import_specifiers(
            "import a from \"./a\"\nexport { b } from './b'\nconst c = require(\"./c\")\nimport x from \"pkg\"\n",
        );
        assert_eq!(specs, ["./a", "./b", "./c"]);
    }

    #[test]
    fn resolve_under_rejects_parent_escape() {
        assert_eq!(resolve_under(Path::new("C:/pkg"), "../evil.ts"), None);
        assert_eq!(resolve_under(Path::new("C:/pkg"), "./extensions"), Some(PathBuf::from("C:/pkg/extensions")));
    }
}
