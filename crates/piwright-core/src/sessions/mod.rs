use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{broadcast, mpsc, oneshot, watch};

use crate::extensions;
use crate::git::exec::{project_of, ssh_exec_override, ssh_parts, wsl_cwd_for, wsl_distro, SshExecRequest};
use crate::gitlab;
use crate::notify;
use crate::provider_extensions;
use crate::secrets;
use crate::pi::native::{
    native_spawn_command, path_dirs_from_env, posix_pi_candidates, resolve_local_pi, windows_pi_candidates,
};
use crate::pi::ssh::{
    login_shell_command, session_command, ssh_exec_buffered, ssh_session, ssh_session_override, SshSessionKill,
};
use crate::pi::wsl::{parse_wsl_pi_path, WSL_PI_PROBE_SCRIPT};
use crate::pi::{native_plan, wsl_plan, SpawnPath};
use crate::rpc::frames::ServerFrame;
use crate::settings;
use crate::win_spawn::hide_console;

mod breakdown;
mod catalog;
mod checkpoints;
mod dialogs;
pub(crate) mod history;
mod plan;
mod tabs;
mod title;
mod usage_probes;
pub(crate) mod transcript;

use dialogs::{
    decode_ask_qa_pairs, decode_extension_dialog, decode_extension_ui, encode_dialog_answer, telegram_text,
    DIALOG_EXPIRY_GRACE_MS, is_telegram_title,
};

const HANDSHAKE: [&str; 6] = [
    "get_state",
    "get_available_models",
    "get_commands",
    "get_session_stats",
    "get_available_thinking_levels",
    "get_state",
];
const STATE_STARTING: u8 = 0;
const STATE_READY: u8 = 1;
const STATE_STREAMING: u8 = 2;
const STATE_IDLE: u8 = 3;
const STATE_DISCONNECTED: u8 = 4;
const STATE_WAITING: u8 = 5;
const STATE_ERROR: u8 = 6;
const OUTBOUND_BUFFER: usize = 64;
const STARTUP_TIMEOUT: Duration = Duration::from_secs(60);
const MODELS_REFRESH_COMMAND: &str = "piwright-refresh-models";
const SPEED_EMIT_INTERVAL: Duration = Duration::from_millis(400);

type Sessions = Arc<Mutex<HashMap<String, Arc<Session>>>>;
type SessionWriter = Box<dyn tokio::io::AsyncWrite + Unpin + Send>;
type SessionReader = Box<dyn tokio::io::AsyncRead + Unpin + Send>;

enum SessionProc {
    Child(Child),
    Ssh(SshSessionKill),
}

impl SessionProc {
    fn kill(&mut self) {
        match self {
            SessionProc::Child(child) => {
                let _ = child.start_kill();
            }
            SessionProc::Ssh(kill) => kill.kill(),
        }
    }
}

pub struct SessionHub {
    events: broadcast::Sender<ServerFrame>,
    files: Arc<crate::files::FileHub>,
    sessions: Sessions,
    plan_tx: mpsc::UnboundedSender<plan::Msg>,
    plan_rx: std::sync::Mutex<Option<mpsc::UnboundedReceiver<plan::Msg>>>,
    loops: std::sync::Mutex<plan::LoopBook>,
    schedule: std::sync::Mutex<plan::ScheduleBook>,
    catalogs: catalog::CatalogCache,
    next_seq: AtomicU64,
}

struct Session {
    host_id: String,
    created_seq: u64,
    project: Value,
    proc: Mutex<Option<SessionProc>>,
    outbound: Mutex<mpsc::Sender<Value>>,
    start_lock: tokio::sync::Mutex<()>,
    conn_gen: AtomicU64,
    next_id: AtomicU64,
    pending: Mutex<HashMap<u64, oneshot::Sender<Value>>>,
    dialogs: Mutex<HashMap<String, Value>>,
    turn_error: Mutex<Option<String>>,
    turn_stats: Mutex<TurnStats>,
    tool_calls: Mutex<HashMap<String, Value>>,
    speed_run: Mutex<Option<SpeedRun>>,
    state: AtomicU8,
    own_prompt: AtomicBool,
    turn_ended: AtomicBool,
    streaming: AtomicBool,
    telegram: AtomicBool,
    shared: AtomicBool,
    image_input: AtomicBool,
    check_turn: AtomicBool,
    subagents: Mutex<HashSet<String>>,
    workflows: Mutex<HashSet<String>>,
    waiting_subagents: AtomicBool,
    subagent_tool_seen: AtomicBool,
    turn_finished: AtomicBool,
    grace_gen: AtomicU64,
    closed: AtomicBool,
    startup: watch::Sender<bool>,
    meta: Mutex<Meta>,
    checkpoints: Mutex<HashMap<usize, (String, i64)>>,
    checkpoints_loaded: Mutex<bool>,
    next_prompt_slot: Mutex<Option<usize>>,
    usage_probed: Mutex<Option<String>>,
}

struct Meta {
    title: String,
    session_name: Option<String>,
    title_generated: bool,
    first_prompt_seen: bool,
    model: Option<String>,
    context_window: u64,
    session_id: Option<String>,
    session_file: Option<String>,
    thinking_level: Option<String>,
    thinking_levels: Vec<String>,
    models: Vec<Value>,
    commands: Vec<Value>,
}

struct TurnStats {
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    reasoning: Option<u64>,
    last_context_tokens: Option<u64>,
    ttft_total_ms: f64,
    ttft_count: u64,
    generation_ms: f64,
    generation_output: u64,
    message_start: Option<Instant>,
    first_delta_at: Option<Instant>,
}

impl TurnStats {
    fn fresh() -> Self {
        Self {
            input: 0,
            output: 0,
            cache_read: 0,
            cache_write: 0,
            reasoning: None,
            last_context_tokens: None,
            ttft_total_ms: 0.0,
            ttft_count: 0,
            generation_ms: 0.0,
            generation_output: 0,
            message_start: None,
            first_delta_at: None,
        }
    }
}

struct SpeedRun {
    kind: &'static str,
    start: Instant,
    chars: usize,
    last_emit: Instant,
}

impl SessionHub {
    pub fn new(events: broadcast::Sender<ServerFrame>, files: Arc<crate::files::FileHub>) -> Self {
        let (plan_tx, plan_rx) = mpsc::unbounded_channel();
        Self {
            events,
            files,
            sessions: Arc::new(Mutex::new(HashMap::new())),
            plan_tx,
            plan_rx: std::sync::Mutex::new(Some(plan_rx)),
            loops: std::sync::Mutex::new(plan::LoopBook::default()),
            schedule: std::sync::Mutex::new(plan::ScheduleBook::load()),
            catalogs: catalog::CatalogCache::load(),
            next_seq: AtomicU64::new(0),
        }
    }

    pub fn bind(self: &Arc<Self>) {
        let Some(rx) = self.plan_rx.lock().expect("plan rx").take() else { return };
        self.arm_schedule();
        let hub = Arc::clone(self);
        tokio::spawn(async move {
            let mut rx = rx;
            while let Some(msg) = rx.recv().await {
                hub.on_plan(msg).await;
            }
        });
    }

    pub async fn new_session(self: &Arc<Self>, project: Value) -> Result<String, String> {
        let entry = self.register(project, None, None).await?;
        self.arm_startup(&entry, false);
        Ok(entry.host_id.clone())
    }

    pub async fn open_session(
        self: &Arc<Self>,
        project: Value,
        session_file: &str,
        title: Option<&str>,
    ) -> Result<String, String> {
        if let Some(entry) = self.find_by_file(session_file).await {
            if let Some(title) = title.filter(|title| !title.is_empty()) {
                entry.meta.lock().expect("meta lock").title = title.to_string();
            }
            self.replay(&entry).await;
            return Ok(entry.host_id.clone());
        }
        let entry = self.register(project, Some(session_file), title).await?;
        let toggles = settings::get()
            .get("sessionToggles")
            .and_then(|map| map.get(session_file))
            .cloned();
        if let Some(toggles) = toggles {
            let mut changed = false;
            if toggles.get("telegram").and_then(Value::as_bool) == Some(true) {
                entry.telegram.store(true, Ordering::SeqCst);
                changed = true;
            }
            if toggles.get("shared").and_then(Value::as_bool) == Some(true) {
                entry.shared.store(true, Ordering::SeqCst);
                changed = true;
            }
            if changed {
                self.emit_status(&entry).await;
            }
        }
        self.arm_startup(&entry, true);
        Ok(entry.host_id.clone())
    }

    /// Переключение проекта: поднять отложенные восстановленные вкладки (Electron activateProject).
    /// Возвращает файлы сессий вкладок проекта — живые вкладки остаются в `openSessionTabs`.
    pub async fn activate_project(self: &Arc<Self>, key: &str) -> Vec<String> {
        let matched: Vec<Value> = {
            let _tabs = tabs::tabs_lock();
            tabs::list_tabs()
                .into_iter()
                .filter(|tab| {
                    let project = tab.get("project").cloned().unwrap_or(Value::Null);
                    tabs::tab_key_of(&project).as_deref() == Some(key)
                })
                .collect()
        };
        let mut files = Vec::new();
        for tab in matched {
            let Some(session_file) = tab.get("sessionFile").and_then(Value::as_str) else {
                continue;
            };
            files.push(session_file.to_string());
            if self.find_by_file(session_file).await.is_some() {
                continue;
            }
            let title = tab.get("title").and_then(Value::as_str);
            let project = tab.get("project").cloned().unwrap_or(Value::Null);
            let _ = self.open_session(project, session_file, title).await;
        }
        files
    }

    pub(crate) fn is_session_file_active(&self, session_file: &str) -> bool {
        self.sessions
            .lock()
            .expect("sessions lock")
            .values()
            .any(|entry| entry.meta.lock().expect("meta lock").session_file.as_deref() == Some(session_file))
    }

    pub fn is_shared(&self, host_id: &str) -> bool {
        self.sessions
            .lock()
            .expect("sessions lock")
            .get(host_id)
            .is_some_and(|entry| entry.shared.load(Ordering::SeqCst))
    }

    pub async fn session_file_shared(&self, session_file: &str) -> bool {
        if let Some(entry) = self.find_by_file(session_file).await {
            return entry.shared.load(Ordering::SeqCst);
        }
        settings::get()
            .get("sessionToggles")
            .and_then(|map| map.get(session_file))
            .and_then(|toggle| toggle.get("shared"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
    }

    fn ordered_entries(&self) -> Vec<Arc<Session>> {
        let mut entries: Vec<Arc<Session>> = self.sessions.lock().expect("sessions lock").values().cloned().collect();
        entries.sort_by_key(|entry| entry.created_seq);
        entries
    }

    pub async fn list_sessions(&self, shared_only: bool) -> Value {
        let entries = self.ordered_entries();
        let mut active = Vec::new();
        for entry in entries {
            if shared_only && !entry.shared.load(Ordering::SeqCst) {
                continue;
            }
            active.push(entry.status_json());
        }
        json!({ "active": active })
    }

    pub async fn prompt(&self, host_id: &str, text: &str, images: &[String], behavior: Option<&str>) -> Result<Value, String> {
        let entry = self.entry(host_id).await.ok_or_else(|| "unknown host".to_string())?;
        self.ensure_started(&entry).await?;
        // image_input known только после handshake: prompt ждёт старт, как ensureStarted в Electron.
        self.wait_startup(&entry).await;
        let command = if entry.streaming.load(Ordering::SeqCst) {
            match behavior {
                Some("steer") => "steer",
                Some("followUp") => "follow_up",
                _ => "prompt",
            }
        } else {
            "prompt"
        };
        if command == "prompt" {
            self.probe_usage(&entry).await;
            entry.own_prompt.store(true, Ordering::SeqCst);
            self.maybe_generate_title(&entry, text);
        }
        let mut fields = json!({ "message": text });
        if !images.is_empty() && entry.image_input.load(Ordering::SeqCst) {
            let blocks = attachment_images(&entry.project, images);
            if !blocks.is_empty() {
                fields["images"] = Value::Array(blocks);
            }
        }
        let captured_slot = self.capture_prompt_checkpoint(&entry).await;
        let result = self.call(&entry, command, Some(&fields)).await;
        if result.is_err() {
            if let Some(slot) = captured_slot {
                entry.checkpoints.lock().expect("checkpoints lock").remove(&slot);
                self.persist_checkpoints(&entry);
            }
        }
        result?;
        Ok(json!({ "ok": true, "error": null }))
    }

    /// Code checkpoint before sending a prompt: slot = count of user prompts in the branch; increment is unconditional.
    async fn capture_prompt_checkpoint(&self, entry: &Session) -> Option<usize> {
        let slot = (*entry.next_prompt_slot.lock().expect("next prompt slot lock"))?;
        *entry.next_prompt_slot.lock().expect("next prompt slot lock") = Some(slot + 1);
        if entry.meta.lock().expect("meta lock").session_file.is_none() {
            return None;
        }
        self.ensure_checkpoints_loaded(entry).await;
        let project = project_of(std::slice::from_ref(&entry.project))?;
        let capture = crate::git::checkpoints::capture(&project).await;
        let sha = capture.sha.filter(|_| capture.ok)?;
        entry
            .checkpoints
            .lock()
            .expect("checkpoints lock")
            .insert(slot, (sha, now_ms()));
        self.persist_checkpoints(entry);
        Some(slot)
    }

    async fn ensure_checkpoints_loaded(&self, entry: &Session) {
        if *entry.checkpoints_loaded.lock().expect("checkpoints loaded lock") {
            return;
        }
        let Some(session_file) = entry.meta.lock().expect("meta lock").session_file.clone() else {
            return;
        };
        let map = checkpoints::CheckpointStore::new().load(&session_file);
        *entry.checkpoints.lock().expect("checkpoints lock") = map;
        *entry.checkpoints_loaded.lock().expect("checkpoints loaded lock") = true;
    }

    fn persist_checkpoints(&self, entry: &Session) {
        let Some(session_file) = entry.meta.lock().expect("meta lock").session_file.clone() else {
            return;
        };
        let map = entry.checkpoints.lock().expect("checkpoints lock").clone();
        checkpoints::CheckpointStore::new().save(&session_file, &map);
    }

    async fn fork_messages(&self, entry: &Session) -> Result<Vec<(String, String)>, String> {
        let response = self.call(entry, "get_fork_messages", None).await?;
        let messages = response
            .get("data")
            .and_then(|data| data.get("messages"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Ok(messages
            .iter()
            .filter_map(|message| {
                let entry_id = message.get("entryId").and_then(Value::as_str)?;
                let text = message.get("text").and_then(Value::as_str)?;
                Some((entry_id.to_string(), text.to_string()))
            })
            .collect())
    }

    async fn sync_prompt_slot(&self, entry: &Session) {
        if let Ok(messages) = self.fork_messages(entry).await {
            *entry.next_prompt_slot.lock().expect("next prompt slot lock") = Some(messages.len());
        }
    }

    /// Rewind session and code to a prompt checkpoint: fork moves pi to a new branch, worktree comes from the snapshot.
    pub async fn rewind(&self, host_id: &str, text: &str, occurrence: u64) -> Result<Value, String> {
        let entry = self.entry(host_id).await.ok_or_else(|| "Session not found".to_string())?;
        if entry.streaming.load(Ordering::SeqCst) {
            return Ok(json!({
                "ok": false,
                "error": "Session is busy — wait for the current turn to finish",
                "codeRestored": Value::Null
            }));
        }
        let messages = self.fork_messages(&entry).await.unwrap_or_default();
        let Some(target) = match_prompt_from_tail(&messages, text, occurrence) else {
            return Ok(json!({ "ok": false, "error": "Prompt not found in session history", "codeRestored": Value::Null }));
        };
        self.ensure_checkpoints_loaded(&entry).await;
        let checkpoint = entry.checkpoints.lock().expect("checkpoints lock").get(&target).cloned();
        let code_restored = if let Some((sha, _)) = checkpoint {
            let Some(project) = project_of(std::slice::from_ref(&entry.project)) else {
                return Err("invalid project".to_string());
            };
            match crate::git::checkpoints::restore(&project, &sha).await {
                Ok(()) => json!(true),
                Err(error) => {
                    return Ok(json!({ "ok": false, "error": format!("Code restore failed: {error}"), "codeRestored": false }));
                }
            }
        } else {
            json!(false)
        };
        let note = if code_restored.as_bool() == Some(true) {
            " (code was rolled back; the previous state is in git stash)"
        } else {
            ""
        };
        let fork = match self.call(&entry, "fork", Some(&json!({ "entryId": messages[target].0 }))).await {
            Ok(response) => response,
            Err(error) => {
                return Ok(json!({ "ok": false, "error": format!("fork failed: {error}{note}"), "codeRestored": code_restored }));
            }
        };
        if fork
            .get("data")
            .and_then(|data| data.get("cancelled"))
            .and_then(Value::as_bool)
            == Some(true)
        {
            return Ok(json!({ "ok": false, "error": format!("Rewind was cancelled{note}"), "codeRestored": code_restored }));
        }
        if let Err(error) = self.apply_forked_state(&entry).await {
            return Ok(json!({ "ok": false, "error": error, "codeRestored": Value::Null }));
        }
        entry.checkpoints.lock().expect("checkpoints lock").retain(|slot, _| *slot < target);
        self.persist_checkpoints(&entry);
        Ok(json!({ "ok": true, "error": Value::Null, "codeRestored": code_restored }))
    }

    /// Форк ветки сессии (Electron createFork + branchAtStart): новый хост на файле родителя,
    /// fork/clone даёт свой файл ветки; родитель не тронут.
    pub async fn fork_session(self: &Arc<Self>, host_id: &str, user_text: Option<&str>, occurrence: u64) -> Result<Value, String> {
        let parent = self.entry(host_id).await.ok_or_else(|| "Session not found".to_string())?;
        if parent.streaming.load(Ordering::SeqCst) {
            return Ok(json!({ "ok": false, "error": "Session is busy — wait for the current turn to finish" }));
        }
        let parent_file = parent
            .meta
            .lock()
            .expect("meta lock")
            .session_file
            .clone()
            .filter(|file| !file.is_empty());
        let Some(parent_file) = parent_file else {
            return Ok(json!({ "ok": false, "error": "Session file is not available for forking" }));
        };
        let parent_title = parent.meta.lock().expect("meta lock").title.clone();
        let title = format!("(fork) {parent_title}");
        let entry = self.register(parent.project.clone(), Some(&parent_file), Some(&title)).await?;
        self.arm_startup(&entry, true);
        self.wait_startup(&entry).await;
        let branch = match user_text {
            None => self
                .call(&entry, "clone", Some(&json!({})))
                .await
                .map_err(|error| format!("clone failed: {error}")),
            Some(text) => {
                let messages = self.fork_messages(&entry).await.unwrap_or_default();
                match match_prompt_from_tail(&messages, text, occurrence) {
                    None => Err("Prompt not found in session history".to_string()),
                    Some(target) => self
                        .call(&entry, "fork", Some(&json!({ "entryId": messages[target].0 })))
                        .await
                        .map_err(|error| format!("fork failed: {error}")),
                }
            }
        };
        if let Err(error) = branch {
            self.close(&entry.host_id).await.ok();
            return Ok(json!({ "ok": false, "error": error }));
        }
        if let Err(error) = self.apply_forked_state(&entry).await {
            self.close(&entry.host_id).await.ok();
            return Ok(json!({ "ok": false, "error": error }));
        }
        // Имя ветки держит pi (Electron initialSessionName): handshake родителя перезаписал бы заголовок.
        if let Err(error) = self.rename(&entry.host_id, &title).await {
            self.close(&entry.host_id).await.ok();
            return Ok(json!({ "ok": false, "error": error }));
        }
        Ok(json!({ "ok": true, "error": null, "hostId": entry.host_id }))
    }

    /// applyForkedState: после fork обновить sessionFile/sessionId, слот промпта и статус.
    async fn apply_forked_state(&self, entry: &Session) -> Result<(), String> {
        let response = self.call(entry, "get_state", None).await?;
        let data = response.get("data");
        {
            let mut meta = entry.meta.lock().expect("meta lock");
            if let Some(file) = data
                .and_then(|data| data.get("sessionFile"))
                .and_then(Value::as_str)
                .filter(|file| !file.is_empty())
            {
                meta.session_file = Some(file.to_string());
            }
            if let Some(id) = data
                .and_then(|data| data.get("sessionId"))
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
            {
                meta.session_id = Some(id.to_string());
            }
        }
        self.sync_prompt_slot(entry).await;
        self.emit_status(entry).await;
        Ok(())
    }

    /// Rewind-редактирование отправленного промпта: форк на entryId совпавшего user-сообщения
    /// (история после него стирается), затем обычный prompt новым текстом (Electron editPrompt).
    pub async fn edit_prompt(&self, host_id: &str, text: &str, occurrence: u64, new_text: &str) -> Result<Value, String> {
        let entry = self.entry(host_id).await.ok_or_else(|| "Session not found".to_string())?;
        if entry.streaming.load(Ordering::SeqCst) {
            return Ok(json!({ "ok": false, "error": "Session is busy — wait for the current turn to finish" }));
        }
        let messages = self.fork_messages(&entry).await.unwrap_or_default();
        let Some(target) = match_prompt_from_tail(&messages, text, occurrence) else {
            return Ok(json!({ "ok": false, "error": "Prompt not found in session history" }));
        };
        let fork = match self.call(&entry, "fork", Some(&json!({ "entryId": messages[target].0 }))).await {
            Ok(response) => response,
            Err(error) => return Ok(json!({ "ok": false, "error": format!("fork failed: {error}") })),
        };
        if fork
            .get("data")
            .and_then(|data| data.get("cancelled"))
            .and_then(Value::as_bool)
            == Some(true)
        {
            return Ok(json!({ "ok": false, "error": "Edit was cancelled" }));
        }
        self.apply_forked_state(&entry).await?;
        entry.checkpoints.lock().expect("checkpoints lock").retain(|slot, _| *slot < target);
        self.persist_checkpoints(&entry);
        self.prompt(host_id, new_text, &[], None).await
    }

    /// Авто-переименование первого промпта (Electron maybeGenerateTitle): одноразовый pi придумывает
    /// имя 2-3 слова и ставит его через rename. Любая неудача — промпт уходит без названия.
    fn maybe_generate_title(&self, entry: &Arc<Session>, text: &str) {
        if !settings::advanced_flag(&settings::get(), &entry.project, "autoSessionRename") {
            return;
        }
        let trigger = {
            let meta = entry.meta.lock().expect("meta lock");
            !meta.title_generated && meta.session_name.is_none() && !meta.first_prompt_seen
        };
        if !trigger {
            return;
        }
        let model = {
            let mut meta = entry.meta.lock().expect("meta lock");
            meta.title_generated = true;
            meta.first_prompt_seen = true;
            meta.model.clone()
        };
        let entry = entry.clone();
        let events = self.events.clone();
        let text = text.to_string();
        tokio::spawn(async move {
            let project_args = [entry.project.clone()];
            let project = project_of(&project_args)
                .unwrap_or_else(|| crate::git::exec::Project { kind: "native".into(), dir: String::new(), server_id: None });
            let extension_paths = provider_extensions::list_provider_extensions(&project).await;
            let Some(title) = title::generate_title(&entry, &entry.project, model.as_deref(), &text, &extension_paths).await else {
                return;
            };
            if entry.closed.load(Ordering::SeqCst) || entry.meta.lock().expect("meta lock").session_name.is_some() {
                return;
            }
            let _ = rename_entry(&entry, &events, &title).await;
        });
    }

    pub(super) fn mark_check(&self, host_id: &str) {
        if let Some(entry) = self.sessions.lock().expect("sessions lock").get(host_id) {
            entry.check_turn.store(true, Ordering::SeqCst);
        }
    }

    pub(super) fn session_settled(&self, host_id: &str) -> bool {
        match self.sessions.lock().expect("sessions lock").get(host_id) {
            Some(entry) => matches!(entry.state.load(Ordering::SeqCst), STATE_READY | STATE_IDLE),
            None => false,
        }
    }

    pub async fn set_model(&self, host_id: &str, key: &str) -> Result<Value, String> {
        let entry = self.entry(host_id).await.ok_or_else(|| "Session not found".to_string())?;
        self.apply_model(&entry, key, true).await
    }

    async fn apply_model(&self, entry: &Arc<Session>, key: &str, probe: bool) -> Result<Value, String> {
        let trimmed = key.trim();
        if trimmed.is_empty() {
            return Err("Model key is empty".to_string());
        }
        let (provider, model_id) = trimmed.split_once('/').unwrap_or((trimmed, trimmed));
        self.call(entry, "set_model", Some(&json!({ "provider": provider, "modelId": model_id }))).await?;
        {
            let mut meta = entry.meta.lock().expect("meta lock");
            meta.model = Some(trimmed.to_string());
            let window = meta
                .models
                .iter()
                .find(|model| {
                    model.get("provider").and_then(Value::as_str) == Some(provider)
                        && model.get("id").and_then(Value::as_str) == Some(model_id)
                })
                .and_then(|model| model.get("contextWindow").and_then(Value::as_u64));
            if let Some(window) = window {
                meta.context_window = window;
            }
        }
        self.emit_status(entry).await;
        // pi clamps the level on a model switch (Electron applyModelKey) — restore the level remembered for the new model.
        let settings = settings::get();
        if let Some(remembered) = settings
            .get("thinkingLevelByModel")
            .and_then(Value::as_object)
            .and_then(|map| map.get(trimmed))
            .and_then(Value::as_str)
            .filter(|level| !level.is_empty())
        {
            let restore = {
                let meta = entry.meta.lock().expect("meta lock");
                meta.thinking_levels.iter().any(|level| level == remembered)
                    && meta.thinking_level.as_deref() != Some(remembered)
            };
            if restore {
                let _ = self.apply_thinking(entry, remembered, true).await;
            }
        }
        if probe {
            self.probe_usage(entry).await;
        }
        Ok(json!({ "ok": true, "error": null }))
    }

    /// Крестик строки: процесс останавливается, петля и расписание забываются.
    /// `closed` гасит отчёт дисконнекта reader-задачи — строка уже снята клиеном.
    pub async fn close(&self, host_id: &str) -> Result<Value, String> {
        let Some(entry) = self.entry(host_id).await else {
            return Ok(json!({ "ok": true, "error": null }));
        };
        entry.closed.store(true, Ordering::SeqCst);
        self.sessions.lock().expect("sessions lock").remove(&entry.host_id);
        let _ = self.plan_tx.send(plan::Msg::HostGone(entry.host_id.clone()));
        if let Some(session_file) = entry.meta.lock().expect("meta lock").session_file.clone() {
            tabs::drop_tab(&session_file);
        }
        if let Some(mut proc) = entry.proc.lock().expect("proc lock").take() {
            proc.kill();
        }
        Ok(json!({ "ok": true, "error": null }))
    }

    /// Переименование: заголовок в статусе + `set_session_name` у pi (имя пишет pi в файл сессии).
    pub async fn rename(&self, host_id: &str, name: &str) -> Result<Value, String> {
        let entry = self.entry(host_id).await.ok_or_else(|| "Session not found".to_string())?;
        rename_entry(&entry, &self.events, name).await
    }

    pub async fn set_thinking(&self, host_id: &str, level: &str) -> Result<(), String> {
        let entry = self.entry(host_id).await.ok_or_else(|| "Session not found".to_string())?;
        self.apply_thinking(&entry, level, true).await
    }

    /// Electron parity: fresh `get_commands` per call; handshake cache is fallback only and keeps `ok: true`.
    pub async fn commands(&self, host_id: &str) -> Value {
        let Some(entry) = self.entry(host_id).await else {
            return json!({ "ok": false, "error": "Session not found", "commands": [] });
        };
        self.wait_startup(&entry).await;
        match self.call(&entry, "get_commands", None).await {
            Ok(response) => {
                let commands: Vec<Value> = response
                    .get("data")
                    .and_then(|data| data.get("commands"))
                    .and_then(Value::as_array)
                    .map(|list| list.iter().filter_map(decode_slash_command).collect())
                    .unwrap_or_default();
                json!({ "ok": true, "error": null, "commands": commands })
            }
            Err(_) => {
                let commands = entry.meta.lock().expect("meta lock").commands.clone();
                json!({ "ok": true, "error": null, "commands": commands })
            }
        }
    }

    // Mirror of session-host.ts contextBreakdown(): a dead process yields breakdown null, not an error.
    pub async fn context_breakdown(&self, host_id: &str) -> Value {
        let Some(entry) = self.entry(host_id).await else {
            return json!({ "ok": false, "error": "Session not found", "breakdown": null });
        };
        self.wait_startup(&entry).await;
        if entry.state.load(Ordering::SeqCst) == STATE_DISCONNECTED {
            return json!({ "ok": true, "error": null, "breakdown": null });
        }
        match self.call(&entry, "get_messages", None).await {
            Ok(response) => {
                let messages = response
                    .get("data")
                    .and_then(|data| data.get("messages"))
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                json!({ "ok": true, "error": null, "breakdown": breakdown::estimate_context_breakdown(&messages) })
            }
            Err(error) => json!({ "ok": false, "error": error, "breakdown": null }),
        }
    }

    async fn apply_thinking(&self, entry: &Session, level: &str, persist: bool) -> Result<(), String> {
        self.call(entry, "set_thinking_level", Some(&json!({ "level": level }))).await?;
        entry.meta.lock().expect("meta lock").thinking_level = Some(level.to_string());
        if persist {
            self.remember_thinking(entry, level);
        }
        self.refresh_thinking(entry).await;
        Ok(())
    }

    async fn refresh_thinking(&self, entry: &Session) {
        if let Ok(response) = self.call(entry, "get_available_thinking_levels", None).await {
            self.apply_thinking_levels(entry, response.get("data"));
        }
        if let Ok(response) = self.call(entry, "get_state", None).await {
            self.apply_thinking_level(entry, response.get("data"));
        }
        self.emit_status(entry).await;
    }

    fn apply_thinking_levels(&self, entry: &Session, data: Option<&Value>) {
        let levels = string_array(data.and_then(|data| data.get("levels")));
        entry.meta.lock().expect("meta lock").thinking_levels = levels;
    }

    fn apply_thinking_level(&self, entry: &Session, data: Option<&Value>) {
        if let Some(level) = data.and_then(|data| data.get("thinkingLevel")).and_then(Value::as_str) {
            entry.meta.lock().expect("meta lock").thinking_level = Some(level.to_string());
        }
    }

    fn remember_thinking(&self, entry: &Session, level: &str) {
        let key = entry.meta.lock().expect("meta lock").model.clone();
        let Some(key) = key else { return };
        let settings = settings::get();
        let existing = settings.get("thinkingLevelByModel").and_then(Value::as_object);
        if existing.and_then(|map| map.get(&key)).and_then(Value::as_str) == Some(level) {
            return;
        }
        let mut map = existing.cloned().unwrap_or_default();
        map.insert(key, json!(level));
        let _ = settings::set(&json!({ "thinkingLevelByModel": Value::Object(map) }));
    }

    pub async fn set_telegram(&self, host_id: &str, enabled: bool) -> Result<(), String> {
        let entry = self.entry(host_id).await.ok_or_else(|| "Session not found".to_string())?;
        entry.telegram.store(enabled, Ordering::SeqCst);
        self.emit_status(&entry).await;
        Ok(())
    }

    pub async fn set_shared(&self, host_id: &str, enabled: bool) -> Result<(), String> {
        let entry = self.entry(host_id).await.ok_or_else(|| "Session not found".to_string())?;
        let was = entry.shared.swap(enabled, Ordering::SeqCst);
        if enabled && !was {
            let _ = self.events.send(ServerFrame::Event {
                channel: "phone:catchup".to_string(),
                value: json!({ "hostId": entry.host_id }),
            });
        }
        self.emit_status(&entry).await;
        if !enabled {
            emit_event(&self.events, &entry.host_id, json!({ "type": "session_unshared" }));
        }
        Ok(())
    }

    pub async fn inherit_toggles(&self, from: &str, to: &str) {
        let Some(parent) = self.entry(from).await else { return };
        let telegram = parent.telegram.load(Ordering::SeqCst);
        let shared = parent.shared.load(Ordering::SeqCst);
        if !telegram && !shared {
            return;
        }
        if telegram {
            let _ = self.set_telegram(to, true).await;
        }
        if shared {
            let _ = self.set_shared(to, true).await;
        }
        let Some(session_file) = self.session_file_of(to) else { return };
        let current = settings::get()
            .get("sessionToggles")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let _ = settings::set(&json!({
            "sessionToggles": settings::patch_session_toggles(&current, &session_file, Some(telegram), Some(shared))
        }));
    }

    pub async fn refresh_catalogs(&self) {
        let entries = self.ordered_entries();
        for entry in entries {
            if entry.closed.load(Ordering::SeqCst) {
                continue;
            }
            let state = entry.state.load(Ordering::SeqCst);
            if state == STATE_STARTING || state == STATE_DISCONNECTED {
                continue;
            }
            let _ = self.refresh_single_catalog(&entry).await;
        }
    }

    async fn refresh_single_catalog(&self, entry: &Session) -> Result<(), String> {
        let commands = entry.meta.lock().expect("meta lock").commands.clone();
        if commands.iter().any(|c| c.get("name").and_then(Value::as_str) == Some(MODELS_REFRESH_COMMAND)) {
            self.call(entry, "prompt", Some(&json!({ "message": format!("/{}", MODELS_REFRESH_COMMAND) }))).await?;
        }
        let response = self.call(entry, "get_available_models", None).await?;
        let models = response
            .get("data")
            .and_then(|data| data.get("models"))
            .and_then(Value::as_array)
            .map(|list| list.iter().filter_map(decode_pi_model).collect())
            .unwrap_or_default();
        entry.meta.lock().expect("meta lock").models = models;
        self.remember_catalog(entry);
        self.emit_status(entry).await;
        Ok(())
    }

    pub async fn abort(&self, host_id: &str) -> Result<Value, String> {
        let entry = self.entry(host_id).await.ok_or_else(|| "unknown host".to_string())?;
        let stopped = async {
            self.call(&entry, "clear_queue", None).await?;
            self.call(&entry, "abort", None).await?;
            Ok::<(), String>(())
        };
        match tokio::time::timeout(abort_timeout(), stopped).await {
            Ok(Ok(())) => Ok(json!({ "ok": true, "error": null })),
            Ok(Err(error)) => Err(error),
            Err(_) => {
                disconnect(
                    &entry,
                    &self.events,
                    &self.plan_tx,
                    entry.conn_gen.load(Ordering::SeqCst),
                );
                Err("pi is not responding — connection restarted".to_string())
            }
        }
    }

    pub async fn abort_retry(&self, host_id: &str) -> Result<Value, String> {
        let entry = self.entry(host_id).await.ok_or_else(|| "unknown host".to_string())?;
        self.call(&entry, "abort_retry", None).await?;
        Ok(json!({ "ok": true, "error": null }))
    }

    pub async fn queue_clear(&self, host_id: &str) -> Result<Value, String> {
        let entry = self.entry(host_id).await.ok_or_else(|| "Session not found".to_string())?;
        let cleared = self.clear_queue(&entry).await?;
        Ok(json!({ "ok": true, "error": null, "cleared": cleared }))
    }

    pub async fn queue_remove(&self, host_id: &str, kind: &str, index: usize) -> Result<Value, String> {
        let entry = self.entry(host_id).await.ok_or_else(|| "Session not found".to_string())?;
        let (remaining, _) = self.splice_queue(&entry, kind, index).await?;
        if !entry.streaming.load(Ordering::SeqCst) {
            return Ok(json!({ "ok": true, "error": null, "cleared": remaining }));
        }
        let failed = self.requeue_all(&entry, &remaining).await;
        Ok(json!({ "ok": true, "error": null, "cleared": { "steering": failed, "followUp": [] } }))
    }

    pub async fn queue_take(&self, host_id: &str, kind: &str, index: usize) -> Result<Value, String> {
        let entry = self.entry(host_id).await.ok_or_else(|| "Session not found".to_string())?;
        let (remaining, removed) = self.splice_queue(&entry, kind, index).await?;
        if !entry.streaming.load(Ordering::SeqCst) || removed.is_none() {
            return Ok(json!({ "ok": true, "error": null, "cleared": with_removed(&remaining, kind, removed) }));
        }
        let mut failed = self.requeue_all(&entry, &remaining).await;
        let removed = removed.expect("checked above");
        let cleared = if kind == "steering" {
            failed.push(removed);
            json!({ "steering": failed, "followUp": [] })
        } else {
            json!({ "steering": failed, "followUp": [removed] })
        };
        Ok(json!({ "ok": true, "error": null, "cleared": cleared }))
    }

    pub async fn queue_convert(&self, host_id: &str, kind: &str, index: usize, to_kind: &str) -> Result<Value, String> {
        let entry = self.entry(host_id).await.ok_or_else(|| "Session not found".to_string())?;
        let (remaining, removed) = self.splice_queue(&entry, kind, index).await?;
        if !entry.streaming.load(Ordering::SeqCst) || removed.is_none() {
            return Ok(json!({ "ok": true, "error": null, "cleared": with_removed(&remaining, kind, removed) }));
        }
        let mut failed = self.requeue_all(&entry, &remaining).await;
        let removed = removed.expect("checked above");
        let command = if to_kind == "steering" { "steer" } else { "follow_up" };
        if !self.requeue(&entry, command, &removed).await {
            failed.push(removed);
        }
        Ok(json!({ "ok": true, "error": null, "cleared": { "steering": failed, "followUp": [] } }))
    }

    async fn clear_queue(&self, entry: &Session) -> Result<Value, String> {
        let response = self.call(entry, "clear_queue", None).await?;
        let data = response.get("data").cloned().unwrap_or(Value::Null);
        let cleared = json!({
            "steering": string_array(data.get("steering")),
            "followUp": string_array(data.get("followUp")),
        });
        emit_event(&self.events, &entry.host_id, json!({ "type": "queue_update", "steering": [], "followUp": [] }));
        Ok(cleared)
    }

    async fn splice_queue(&self, entry: &Session, kind: &str, index: usize) -> Result<(Value, Option<String>), String> {
        let texts = self.clear_queue(entry).await?;
        Ok(splice_texts(&texts, kind, index))
    }

    async fn requeue_all(&self, entry: &Session, texts: &Value) -> Vec<String> {
        let mut failed = Vec::new();
        for text in string_array(texts.get("steering")) {
            if !self.requeue(entry, "steer", &text).await {
                failed.push(text);
            }
        }
        for text in string_array(texts.get("followUp")) {
            if !self.requeue(entry, "follow_up", &text).await {
                failed.push(text);
            }
        }
        failed
    }

    async fn requeue(&self, entry: &Session, command: &str, text: &str) -> bool {
        self.call(entry, command, Some(&json!({ "message": text }))).await.is_ok()
    }

    async fn entry(&self, host_id: &str) -> Option<Arc<Session>> {
        self.sessions.lock().expect("sessions lock").get(host_id).cloned()
    }

    pub async fn respond_dialog(&self, host_id: &str, id: &str, answer: &Value) -> Result<Value, String> {
        let entry = self.entry(host_id).await.ok_or_else(|| "unknown host".to_string())?;
        let removed = entry.dialogs.lock().expect("dialogs lock").remove(id);
        if removed.is_none() {
            return Ok(json!({ "ok": false, "error": "dialog already answered or expired" }));
        }
        let dialog = removed.expect("checked above");
        let qa_pairs = if dialog.get("kind").and_then(Value::as_str) == Some("ask")
            && answer.get("kind").and_then(Value::as_str) == Some("value")
        {
            decode_ask_qa_pairs(answer.get("value").and_then(Value::as_str).unwrap_or(""))
        } else {
            Vec::new()
        };
        let mut frame = json!({ "type": "extension_ui_response", "id": id });
        let fields = encode_dialog_answer(answer);
        if let (Some(target), Some(extra)) = (frame.as_object_mut(), fields.as_object()) {
            for (key, value) in extra {
                target.insert(key.clone(), value.clone());
            }
        }
        if !qa_pairs.is_empty() {
            let session_id = entry.meta.lock().expect("meta lock").session_id.clone();
            if let Some(session_id) = session_id {
                if !session_id.is_empty() {
                    if let Some(project) = project_of(std::slice::from_ref(&entry.project)) {
                        let files = Arc::clone(&self.files);
                        tokio::spawn(async move {
                            crate::kanban::record_qa(&project, &session_id, qa_pairs, &files).await;
                        });
                    }
                }
            }
        }
        if outbound(&entry).send(frame).await.is_err() {
            return Ok(json!({ "ok": false, "error": "pi writer is gone" }));
        }
        emit_event(&self.events, &entry.host_id, json!({ "type": "dialog_answered", "id": id, "by": "pc" }));
        self.emit_status(&entry).await;
        Ok(json!({ "ok": true, "error": null }))
    }

    pub async fn pending_dialogs(&self) -> Value {
        let entries: Vec<Arc<Session>> = self.sessions.lock().expect("sessions lock").values().cloned().collect();
        let mut list = Vec::new();
        for entry in entries {
            let dialogs = entry.dialogs.lock().expect("dialogs lock");
            let mut pairs: Vec<(&String, &Value)> = dialogs.iter().collect();
            pairs.sort_by(|left, right| left.0.cmp(right.0));
            for (id, dialog) in pairs {
                list.push(json!({ "hostId": entry.host_id, "id": id, "dialog": dialog }));
            }
        }
        Value::Array(list)
    }

    async fn find_by_file(&self, session_file: &str) -> Option<Arc<Session>> {
        let sessions = self.sessions.lock().expect("sessions lock");
        for entry in sessions.values() {
            let meta = entry.meta.lock().expect("meta lock");
            if meta.session_file.as_deref() == Some(session_file) {
                return Some(entry.clone());
            }
        }
        None
    }

    async fn spawn(
        &self,
        project: Value,
        session_file: Option<&str>,
        title: Option<&str>,
        extra: plan::SpawnExtra<'_>,
    ) -> Result<String, String> {
        let entry = self.register(project, session_file, title).await?;
        self.start(&entry, extra, session_file.is_some()).await?;
        Ok(entry.host_id.clone())
    }

    async fn register(
        &self,
        project: Value,
        session_file: Option<&str>,
        title: Option<&str>,
    ) -> Result<Arc<Session>, String> {
        project
            .get("dir")
            .and_then(Value::as_str)
            .ok_or_else(|| "invalid project".to_string())?;
        let kind = project
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("native");
        if kind != "native" && kind != "wsl" && kind != "ssh" {
            return Err("invalid project".to_string());
        }
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).expect("system RNG unavailable");
        let host_id = hex(&bytes);
        let (outbound_tx, _outbound_rx) = mpsc::channel(OUTBOUND_BUFFER);
        let (startup_tx, _startup_rx) = watch::channel(false);
        let (seed_models, seed_thinking_levels) = match self.catalogs.get(&catalog::key_for(&project)) {
            Some((models, thinking_levels)) => (models, thinking_levels),
            None => (Vec::new(), Vec::new()),
        };
        let created_seq = self.next_seq.fetch_add(1, Ordering::SeqCst);
        let entry = Arc::new(Session {
            host_id: host_id.clone(),
            created_seq,
            project: project.clone(),
            proc: Mutex::new(None),
            outbound: Mutex::new(outbound_tx),
            start_lock: tokio::sync::Mutex::new(()),
            conn_gen: AtomicU64::new(0),
            next_id: AtomicU64::new(0),
            pending: Mutex::new(HashMap::new()),
            dialogs: Mutex::new(HashMap::new()),
            turn_error: Mutex::new(None),
            turn_stats: Mutex::new(TurnStats::fresh()),
            tool_calls: Mutex::new(HashMap::new()),
            speed_run: Mutex::new(None),
            state: AtomicU8::new(STATE_STARTING),
            own_prompt: AtomicBool::new(false),
            turn_ended: AtomicBool::new(false),
            streaming: AtomicBool::new(false),
            telegram: AtomicBool::new(false),
            shared: AtomicBool::new(false),
            image_input: AtomicBool::new(false),
            check_turn: AtomicBool::new(false),
            subagents: Mutex::new(HashSet::new()),
            workflows: Mutex::new(HashSet::new()),
            waiting_subagents: AtomicBool::new(false),
            subagent_tool_seen: AtomicBool::new(false),
            turn_finished: AtomicBool::new(false),
            grace_gen: AtomicU64::new(0),
            closed: AtomicBool::new(false),
            startup: startup_tx,
            checkpoints: Mutex::new(HashMap::new()),
            checkpoints_loaded: Mutex::new(false),
            next_prompt_slot: Mutex::new(None),
            usage_probed: Mutex::new(None),
            meta: Mutex::new(Meta {
                title: title.unwrap_or("New Chat").to_string(),
                session_name: None,
                title_generated: false,
                first_prompt_seen: false,
                model: None,
                context_window: 0,
                session_id: None,
                session_file: session_file.map(str::to_string),
                thinking_level: None,
                thinking_levels: seed_thinking_levels,
                models: seed_models,
                commands: Vec::new(),
            }),
        });
        self.sessions.lock().expect("sessions lock").insert(host_id.clone(), entry.clone());
        self.emit_status(&entry).await;
        if let Some(session_file) = session_file {
            tabs::sync_tab(&project, session_file, title.unwrap_or("New Chat"));
        }
        Ok(entry)
    }

    fn arm_startup(self: &Arc<Self>, entry: &Arc<Session>, replay: bool) {
        let hub = Arc::clone(self);
        let entry = Arc::clone(entry);
        tokio::spawn(async move {
            let _ = hub.start(&entry, plan::SpawnExtra::default(), replay).await;
        });
    }

    /// Ленивый рестарт: упавший pi поднимается заново с `--session <файл>` и реплеем истории.
    async fn ensure_started(&self, entry: &Arc<Session>) -> Result<(), String> {
        let _guard = entry.start_lock.lock().await;
        if entry.closed.load(Ordering::SeqCst) {
            return Err("session was closed".to_string());
        }
        if entry.proc.lock().expect("proc lock").is_some() {
            return Ok(());
        }
        entry.turn_ended.store(false, Ordering::SeqCst);
        entry.turn_finished.store(false, Ordering::SeqCst);
        entry.waiting_subagents.store(false, Ordering::SeqCst);
        entry.subagent_tool_seen.store(false, Ordering::SeqCst);
        entry.check_turn.store(false, Ordering::SeqCst);
        *entry.turn_error.lock().expect("turn_error lock") = None;
        entry.startup.send_replace(false);
        entry.state.store(STATE_STARTING, Ordering::SeqCst);
        push_status(&self.events, entry);
        let result = self.start_inner(entry, plan::SpawnExtra::default(), true).await;
        entry.startup.send_replace(true);
        result
    }

    async fn start(&self, entry: &Arc<Session>, extra: plan::SpawnExtra<'_>, replay: bool) -> Result<(), String> {
        let _guard = entry.start_lock.lock().await;
        let result = self.start_inner(entry, extra, replay).await;
        // Как ensureStarted в Electron: операции над сессией ждут завершения старта,
        // иначе get_state из handshake перетирает title/model, заданные гонкой.
        // send_replace, а не send: receivers могут ещё не существовать (send тогда теряет значение).
        entry.startup.send_replace(true);
        result
    }

    pub async fn await_ready(&self, host_id: &str) {
        let Some(entry) = self.entry(host_id).await else { return };
        self.wait_startup(&entry).await;
    }

    async fn wait_startup(&self, entry: &Session) {
        let mut rx = entry.startup.subscribe();
        while !*rx.borrow_and_update() {
            if rx.changed().await.is_err() {
                return;
            }
        }
    }

    async fn start_inner(&self, entry: &Arc<Session>, extra: plan::SpawnExtra<'_>, replay: bool) -> Result<(), String> {
        if entry.closed.load(Ordering::SeqCst) {
            return Err("session was closed".to_string());
        }
        if entry.proc.lock().expect("proc lock").is_some() {
            return Ok(());
        }
        *entry.usage_probed.lock().expect("usage probe lock") = None;
        let project = entry.project.clone();
        let dir = project
            .get("dir")
            .and_then(Value::as_str)
            .ok_or_else(|| "invalid project".to_string())?;
        let kind = project
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("native");
        let settings = settings::get();
        let extension_paths = match kind {
            "ssh" => extensions::ensure_piwright_extensions_ssh(&project, &settings, &self.files).await,
            _ => extensions::ensure_piwright_extensions(&project, &settings),
        };
        let mut args = pi_args(&extension_paths);
        let session_file = entry.meta.lock().expect("meta lock").session_file.clone();
        if let Some(session_file) = &session_file {
            args.push("--session".to_string());
            args.push(if kind == "wsl" {
                crate::git::exec::wsl_unc_to_posix(session_file).unwrap_or_else(|| session_file.clone())
            } else {
                session_file.clone()
            });
        }
        let merge_env = gitlab::agent_merge_env(&project);
        let spawned: Result<(SessionProc, SessionWriter, SessionReader), String> = match kind {
            "native" | "wsl" => {
                let command = if kind == "native" {
                    native_command(dir, &args, &merge_env)
                } else {
                    wsl_command(dir, &args, &merge_env)
                };
                command.and_then(|mut command| {
                    let mut child = command.spawn().map_err(|error| error.to_string())?;
                    let stdin = child.stdin.take().ok_or_else(|| "pi stdin is not a pipe".to_string())?;
                    let stdout = child.stdout.take().ok_or_else(|| "pi stdout is not a pipe".to_string())?;
                    Ok((
                        SessionProc::Child(child),
                        Box::new(stdin) as SessionWriter,
                        Box::new(stdout) as SessionReader,
                    ))
                })
            }
            "ssh" => ssh_spawn(&project, &settings, &args).await,
            _ => Err("invalid project".to_string()),
        };
        let (mut proc, writer, reader) = match spawned {
            Ok(spawned) => spawned,
            Err(error) => {
                if !entry.closed.load(Ordering::SeqCst) {
                    self.startup_failed(entry, &error).await;
                }
                return Err(error);
            }
        };
        if entry.closed.load(Ordering::SeqCst) {
            proc.kill();
            return Err("session was closed".to_string());
        }
        *entry.proc.lock().expect("proc lock") = Some(proc);
        let (outbound_tx, outbound_rx) = mpsc::channel(OUTBOUND_BUFFER);
        *entry.outbound.lock().expect("outbound lock") = outbound_tx;
        let conn_gen = entry.conn_gen.fetch_add(1, Ordering::SeqCst) + 1;
        tokio::spawn(writer_task(writer, outbound_rx));
        tokio::spawn(reader_task(
            entry.clone(),
            reader,
            self.events.clone(),
            self.plan_tx.clone(),
            conn_gen,
        ));
        let seed_model: Option<String> = match extra.model {
            Some(model) => Some(model.to_string()),
            None if replay => None,
            None => settings::get()
                .get("lastModel")
                .and_then(Value::as_str)
                .filter(|model| !model.is_empty())
                .map(str::to_string),
        };
        let thinking = match extra.thinking {
            Some(level) => Some(level.to_string()),
            None if replay => None,
            None => thinking_seed(seed_model.as_deref().unwrap_or("")),
        };
        let startup = async {
            if let Some(parent) = extra.parent_session {
                self.call(entry, "new_session", Some(&json!({ "parentSession": parent }))).await?;
            }
            self.handshake(entry).await?;
            if entry.closed.load(Ordering::SeqCst) {
                return Err("session was closed".to_string());
            }
            self.sync_prompt_slot(entry).await;
            // Не здесь: зонд usage — на первом промпте, не на старте.
            if let Some(model) = extra.model {
                let _ = self.apply_model(entry, model, false).await;
            } else if let Some(model) = seed_model.as_deref() {
                let known = {
                    let meta = entry.meta.lock().expect("meta lock");
                    let (provider, model_id) = model.split_once('/').unwrap_or((model, model));
                    meta.model.as_deref() != Some(model)
                        && meta.models.iter().any(|candidate| {
                            candidate.get("provider").and_then(Value::as_str) == Some(provider)
                                && candidate.get("id").and_then(Value::as_str) == Some(model_id)
                        })
                };
                if known {
                    let _ = self.apply_model(entry, model, false).await;
                }
            }
            // Handshake semantics (handshake.ts): apply only when the level is available at pi and differs from the current one.
            if let Some(level) = thinking {
                let apply = {
                    let meta = entry.meta.lock().expect("meta lock");
                    !level.is_empty()
                        && meta.thinking_levels.iter().any(|available| *available == level)
                        && meta.thinking_level.as_deref() != Some(level.as_str())
                };
                if apply {
                    let _ = self.apply_thinking(entry, &level, false).await;
                }
            }
            Ok(())
        };
        let result = match tokio::time::timeout(STARTUP_TIMEOUT, startup).await {
            Ok(result) => result,
            Err(_) => Err("pi startup timed out".to_string()),
        };
        if let Err(error) = result {
            if entry.closed.load(Ordering::SeqCst) {
                // close() уже убрал запись и убил ребёнка; статус не шлём — строку сняли клиеном.
                if let Some(mut proc) = entry.proc.lock().expect("proc lock").take() {
                    proc.kill();
                }
                return Err(error);
            }
            self.startup_failed(entry, &error).await;
            return Err(error);
        }
        entry.state.store(STATE_READY, Ordering::SeqCst);
        self.emit_status(entry).await;
        if replay {
            self.replay(entry).await;
        }
        Ok(())
    }

    /// Провал старта: запись остаётся, статус error с причиной. Иначе фоновая петля
    /// старта оставила бы вкладку навечно в «starting» — RPC-ответ уже ушёл без ошибки.
    /// Следующий промпт поднимает pi заново (ensure_started).
    async fn startup_failed(&self, entry: &Arc<Session>, error: &str) {
        entry.state.store(STATE_ERROR, Ordering::SeqCst);
        entry.streaming.store(false, Ordering::SeqCst);
        *entry.turn_error.lock().expect("turn_error lock") = Some(format!("pi startup failed: {error}"));
        if let Some(mut proc) = entry.proc.lock().expect("proc lock").take() {
            proc.kill();
        }
        let _ = self.events.send(ServerFrame::Event {
            channel: "pi:event".to_string(),
            value: json!({ "hostId": entry.host_id, "event": { "type": "notify", "message": format!("pi startup failed: {error}") } }),
        });
        let _ = self.events.send(ServerFrame::Event {
            channel: "pi:status".to_string(),
            value: entry.status_json(),
        });
    }

    async fn handshake(&self, entry: &Session) -> Result<(), String> {
        for command in HANDSHAKE {
            let response = self.call(entry, command, None).await?;
            let data = response.get("data");
            match command {
                "get_state" => self.apply_state(entry, data),
                "get_available_models" => {
                    let models = data
                        .and_then(|data| data.get("models"))
                        .and_then(Value::as_array)
                        .map(|list| list.iter().filter_map(decode_pi_model).collect())
                        .unwrap_or_default();
                    entry.meta.lock().expect("meta lock").models = models;
                }
                "get_available_thinking_levels" => self.apply_thinking_levels(entry, data),
                "get_session_stats" => {
                    if let Some(tokens) = decode_session_tokens(data) {
                        emit_event(&self.events, &entry.host_id, json!({ "type": "session_stats", "tokens": tokens }));
                    }
                }
                "get_commands" => {
                    let commands = data
                        .and_then(|data| data.get("commands"))
                        .and_then(Value::as_array)
                        .map(|list| list.iter().filter_map(decode_slash_command).collect())
                        .unwrap_or_default();
                    entry.meta.lock().expect("meta lock").commands = commands;
                }
                _ => {}
            }
        }
        self.remember_catalog(entry);
        Ok(())
    }

    fn apply_state(&self, entry: &Session, data: Option<&Value>) {
        let Some(data) = data else { return };
        let mut meta = entry.meta.lock().expect("meta lock");
        let old_file = meta.session_file.clone();
        if let Some(file) = data.get("sessionFile").and_then(Value::as_str) {
            meta.session_file = Some(file.to_string());
        }
        if let Some(name) = data.get("sessionName").and_then(Value::as_str).filter(|name| !name.is_empty()) {
            meta.title = name.to_string();
            meta.session_name = Some(name.to_string());
        }
        if let Some(id) = data.get("sessionId").and_then(Value::as_str) {
            meta.session_id = Some(id.to_string());
        }
        if let Some(model) = data.get("model") {
            let provider = model.get("provider").and_then(Value::as_str);
            let id = model.get("id").and_then(Value::as_str);
            meta.model = match (provider, id) {
                (Some(provider), Some(id)) => Some(format!("{provider}/{id}")),
                _ => None,
            };
            meta.context_window = model.get("contextWindow").and_then(Value::as_u64).unwrap_or(0);
            entry.image_input.store(model.get("imageInput").and_then(Value::as_bool).unwrap_or(false), Ordering::SeqCst);
        }
        if let Some(level) = data.get("thinkingLevel").and_then(Value::as_str) {
            meta.thinking_level = Some(level.to_string());
        }
        let tab = match (meta.session_file.clone(), meta.title.clone()) {
            (Some(session_file), title) => Some((session_file, title)),
            _ => None,
        };
        drop(meta);
        if let Some(old_file) = old_file {
            if tab.as_ref().is_none_or(|(session_file, _)| session_file != &old_file) {
                tabs::drop_tab(&old_file);
            }
        }
        if let Some((session_file, title)) = tab {
            tabs::sync_tab(&entry.project, &session_file, &title);
        }
    }

    async fn call(&self, entry: &Session, command: &str, args: Option<&Value>) -> Result<Value, String> {
        pi_call(entry, command, args).await
    }

    async fn probe_usage(&self, entry: &Arc<Session>) {
        let provider = {
            let meta = entry.meta.lock().expect("meta lock");
            meta.model.as_deref().and_then(|model| model.split('/').next()).map(str::to_string)
        };
        let Some(provider) = provider else { return };
        {
            let mut probed = entry.usage_probed.lock().expect("usage probe lock");
            if probed.as_deref() == Some(provider.as_str()) {
                return;
            }
            *probed = Some(provider.clone());
        }
        let message = {
            let meta = entry.meta.lock().expect("meta lock");
            usage_probes::usage_prompt_for(Some(&provider), &meta.commands)
        };
        let Some(message) = message else { return };
        let _ = self.call(entry, "prompt", Some(&json!({ "message": message }))).await;
    }

    pub async fn shared_replay_frames(&self) -> Vec<ServerFrame> {
        let entries: Vec<Arc<Session>> = self
            .sessions
            .lock()
            .expect("sessions lock")
            .values()
            .filter(|entry| entry.shared.load(Ordering::SeqCst))
            .cloned()
            .collect();
        let mut frames = Vec::new();
        for entry in entries {
            if !replayable(&entry) {
                continue;
            }
            frames.push(ServerFrame::Event {
                channel: "pi:status".to_string(),
                value: entry.status_json(),
            });
            if let Some(frame) = self.replay_frame(&entry).await {
                frames.push(frame);
            }
        }
        frames
    }

    pub async fn replay_frame_for(&self, host_id: &str) -> Option<ServerFrame> {
        let entry = self.entry(host_id).await?;
        if !entry.shared.load(Ordering::SeqCst) || !replayable(&entry) {
            return None;
        }
        self.replay_frame(&entry).await
    }

    async fn replay(&self, entry: &Session) {
        if let Some(frame) = self.replay_frame(entry).await {
            let _ = self.events.send(frame);
        }
    }

    async fn replay_frame(&self, entry: &Session) -> Option<ServerFrame> {
        let Ok(response) = self.call(entry, "get_messages", None).await else {
            return None;
        };
        let Some(messages) = response
            .get("data")
            .and_then(|data| data.get("messages"))
            .and_then(Value::as_array)
        else {
            return None;
        };
        let batch = transcript::replay_session_events(messages);
        if batch.is_empty() {
            return None;
        }
        Some(ServerFrame::Event {
            channel: "pi:event".to_string(),
            value: json!({ "hostId": entry.host_id, "event": { "type": "replay_batch", "events": batch } }),
        })
    }

    fn remember_catalog(&self, entry: &Session) {
        let (key, models, thinking_levels) = {
            let meta = entry.meta.lock().expect("meta lock");
            if meta.models.is_empty() {
                return;
            }
            (catalog::key_for(&entry.project), meta.models.clone(), meta.thinking_levels.clone())
        };
        self.catalogs.set(&key, models, thinking_levels);
    }

    async fn emit_status(&self, entry: &Session) {
        push_status(&self.events, entry);
    }
}

fn replayable(entry: &Session) -> bool {
    if entry.closed.load(Ordering::SeqCst) {
        return false;
    }
    !matches!(entry.state.load(Ordering::SeqCst), STATE_STARTING | STATE_DISCONNECTED)
}

impl Session {
    fn status_json(&self) -> Value {
        let meta = self.meta.lock().expect("meta lock");
        let kinds: Vec<String> = self
            .dialogs
            .lock()
            .expect("dialogs lock")
            .values()
            .filter_map(|dialog| dialog.get("kind").and_then(Value::as_str).map(str::to_string))
            .collect();
        let error = self.turn_error.lock().expect("turn_error lock").clone();
        json!({
            "hostId": self.host_id,
            "state": state_name(self.state.load(Ordering::SeqCst)),
            "backend": "native",
            "model": meta.model,
            "sessionId": meta.session_id,
            "sessionFile": meta.session_file,
            "error": error,
            "models": meta.models,
            "thinkingLevels": meta.thinking_levels,
            "thinkingLevel": meta.thinking_level,
            "project": self.project,
            "title": meta.title,
            "telegram": self.telegram.load(Ordering::SeqCst),
            "shared": self.shared.load(Ordering::SeqCst),
            "dot": status_dot(&kinds, self.state.load(Ordering::SeqCst))
        })
    }
}

async fn writer_task(mut stdin: SessionWriter, mut rx: mpsc::Receiver<Value>) {
    while let Some(frame) = rx.recv().await {
        let Ok(text) = serde_json::to_string(&frame) else {
            continue;
        };
        if stdin.write_all(text.as_bytes()).await.is_err() {
            break;
        }
        if stdin.write_all(b"\n").await.is_err() {
            break;
        }
        if stdin.flush().await.is_err() {
            break;
        }
    }
}

async fn reader_task(
    entry: Arc<Session>,
    stdout: SessionReader,
    events: broadcast::Sender<ServerFrame>,
    plan_tx: mpsc::UnboundedSender<plan::Msg>,
    conn_gen: u64,
) {
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(kind) = value.get("type").and_then(Value::as_str) else {
            continue;
        };
        if kind == "response" {
            let id = value.get("id").and_then(Value::as_u64).unwrap_or(0);
            if let Some(tx) = entry.pending.lock().expect("pending lock").remove(&id) {
                let _ = tx.send(value);
            }
            continue;
        }
        if kind == "extension_ui_request" {
            handle_extension_ui_request(&entry, &events, &value).await;
            continue;
        }
        if kind == "entry_appended" {
            if let Some(msg) = plan::handoff_msg(&entry.host_id, &value) {
                let _ = plan_tx.send(msg);
            }
            if let Some((msg_kind, msg_id)) = plan::subagent_entry(&value) {
                subagent_activity(&entry, &events, &plan_tx, msg_kind, msg_id.as_deref());
            }
            continue;
        }
        translate(&entry, &events, &value, kind, &plan_tx);
    }
    disconnect(&entry, &events, &plan_tx, conn_gen);
}

/// Обрыв связи с pi: запись живёт, ход закрывается, следующий промпт поднимает процесс заново.
/// `conn_gen` отсекает запоздавший EOF старого процесса после рестарта.
fn disconnect(
    entry: &Arc<Session>,
    events: &broadcast::Sender<ServerFrame>,
    plan_tx: &mpsc::UnboundedSender<plan::Msg>,
    conn_gen: u64,
) {
    if entry.conn_gen.load(Ordering::SeqCst) != conn_gen {
        return;
    }
    entry.grace_gen.fetch_add(1, Ordering::SeqCst);
    if entry.closed.load(Ordering::SeqCst) {
        return;
    }
    let Some(mut proc) = entry.proc.lock().expect("proc lock").take() else {
        return;
    };
    proc.kill();
    entry.state.store(STATE_DISCONNECTED, Ordering::SeqCst);
    entry.streaming.store(false, Ordering::SeqCst);
    entry.subagents.lock().expect("subagents").clear();
    entry.workflows.lock().expect("workflows").clear();
    entry.waiting_subagents.store(false, Ordering::SeqCst);
    entry.dialogs.lock().expect("dialogs lock").clear();
    for (_, tx) in entry.pending.lock().expect("pending lock").drain() {
        let _ = tx.send(json!({ "success": false, "error": "pi connection is not running" }));
    }
    *entry.turn_error.lock().expect("turn_error lock") = Some("pi exited".to_string());
    finish_turn(entry, events, plan_tx);
    entry.state.store(STATE_DISCONNECTED, Ordering::SeqCst);
    let _ = events.send(ServerFrame::Event {
        channel: "pi:status".to_string(),
        value: entry.status_json(),
    });
}

async fn handle_extension_ui_request(entry: &Arc<Session>, events: &broadcast::Sender<ServerFrame>, frame: &Value) {
    let Some(id) = frame.get("id").and_then(Value::as_str) else {
        return;
    };
    let Some(method) = frame.get("method").and_then(Value::as_str) else {
        return;
    };
    if method == "input" {
        if let Some(title) = frame.get("title").and_then(Value::as_str) {
            if let Some(body) = gitlab::agent::decode_title(title) {
                answer_gitlab(entry, id, body).await;
                return;
            }
            if is_telegram_title(title) {
                answer_telegram(entry, id, title).await;
                return;
            }
        }
    }
    if let Some(dialog) = decode_extension_dialog(method, frame) {
        open_dialog(entry, events, id, dialog);
        return;
    }
    if let Some(event) = decode_extension_ui(method, frame) {
        emit_event(events, &entry.host_id, event.clone());
        let (project, title, telegram_on) = notify_context(entry);
        notify::on_session_event(&project, &title, telegram_on, &event);
    }
}

fn open_dialog(entry: &Arc<Session>, events: &broadcast::Sender<ServerFrame>, id: &str, dialog: Value) {
    let timeout = dialog.get("timeoutMs").and_then(Value::as_u64);
    entry.dialogs.lock().expect("dialogs lock").insert(id.to_string(), dialog.clone());
    if let Some(timeout) = timeout {
        let entry = entry.clone();
        let events = events.clone();
        let id = id.to_string();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(timeout + DIALOG_EXPIRY_GRACE_MS)).await;
            let expired = entry.dialogs.lock().expect("dialogs lock").remove(&id).is_some();
            if expired {
                emit_event(&events, &entry.host_id, json!({ "type": "dialog_expired", "id": id }));
                push_status(&events, &entry);
            }
        });
    }
    let opened = json!({ "type": "dialog_open", "id": id, "dialog": dialog });
    emit_event(events, &entry.host_id, opened.clone());
    let (project, title, telegram_on) = notify_context(entry);
    notify::on_session_event(&project, &title, telegram_on, &opened);
    push_status(events, entry);
}

fn notify_context(entry: &Session) -> (String, String, bool) {
    let project = entry
        .project
        .get("dir")
        .and_then(Value::as_str)
        .map(|dir| {
            let base = Path::new(dir).file_name().map(|name| name.to_string_lossy().into_owned());
            match base {
                Some(name) if !name.is_empty() => name,
                _ => dir.to_string(),
            }
        })
        .unwrap_or_default();
    let title = entry.meta.lock().expect("meta lock").title.clone();
    (project, title, entry.telegram.load(Ordering::SeqCst))
}

async fn answer_telegram(entry: &Arc<Session>, id: &str, title: &str) {
    let text = match telegram_text(title) {
        Some(Some(text)) => text,
        _ => {
            respond_telegram(entry, id, "invalid request").await;
            return;
        }
    };
    if text.trim().is_empty() {
        respond_telegram(entry, id, "text is empty").await;
        return;
    }
    let settings = settings::get();
    let telegram = settings.get("notifications").and_then(|value| value.get("telegram"));
    let chat_id = telegram
        .and_then(|value| value.get("chatId"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if chat_id.is_empty() {
        respond_telegram(entry, id, "chat_id is empty").await;
        return;
    }
    let Some(token) = secrets::telegram_token().filter(|token| !token.trim().is_empty()) else {
        respond_telegram(entry, id, "bot token is empty").await;
        return;
    };
    let (project, label, _) = notify_context(entry);
    let body = text.trim().to_string();
    let message = format!("{project} \u{00b7} {label}: {body}");
    if message.chars().count() > 4096 {
        respond_telegram(entry, id, "message is too long").await;
        return;
    }
    notify::spawn_send(token, chat_id, message);
    respond_telegram(entry, id, "queued").await;
}

async fn respond_telegram(entry: &Arc<Session>, id: &str, value: &str) {
    let _ = outbound(entry)
        .send(json!({ "type": "extension_ui_response", "id": id, "value": value }))
        .await;
}

async fn answer_gitlab(entry: &Arc<Session>, id: &str, body: Option<Value>) {
    let Some(body) = body else {
        respond_gitlab(entry, id, json!({ "ok": false, "error": gitlab::INVALID_REQUEST })).await;
        return;
    };
    let Some(project) = gitlab::project_entry(&entry.project) else {
        respond_gitlab(entry, id, json!({ "ok": false, "error": gitlab::probe::GLAB_BAD_PROJECT })).await;
        return;
    };
    let entry = entry.clone();
    let id = id.to_string();
    tokio::spawn(async move {
        respond_gitlab(&entry, &id, gitlab::agent::call(&project, &body).await).await;
    });
}

async fn respond_gitlab(entry: &Arc<Session>, id: &str, value: Value) {
    let _ = outbound(entry)
        .send(json!({ "type": "extension_ui_response", "id": id, "value": value.to_string() }))
        .await;
}

fn outbound(entry: &Session) -> mpsc::Sender<Value> {
    entry.outbound.lock().expect("outbound lock").clone()
}

fn translate(
    entry: &Arc<Session>,
    events: &broadcast::Sender<ServerFrame>,
    value: &Value,
    kind: &str,
    plan_tx: &mpsc::UnboundedSender<plan::Msg>,
) {
    if kind != "message_update" {
        end_speed_run(entry, events);
    }
    match kind {
        "agent_start" => {
            let external = !entry.own_prompt.swap(false, Ordering::SeqCst);
            entry.turn_ended.store(false, Ordering::SeqCst);
            entry.streaming.store(true, Ordering::SeqCst);
            entry.state.store(STATE_STREAMING, Ordering::SeqCst);
            entry.subagent_tool_seen.store(false, Ordering::SeqCst);
            entry.turn_finished.store(false, Ordering::SeqCst);
            entry.waiting_subagents.store(false, Ordering::SeqCst);
            entry.grace_gen.fetch_add(1, Ordering::SeqCst);
            *entry.turn_error.lock().expect("turn_error lock") = None;
            emit_event(events, &entry.host_id, json!({ "type": "turn_start", "external": external }));
            push_status(events, entry);
            let _ = plan_tx.send(plan::Msg::TurnStart { host_id: entry.host_id.clone(), external });
        }
        "tool_execution_start" => {
            let Some(id) = value.get("toolCallId").and_then(Value::as_str) else { return };
            let name = value.get("toolName").and_then(Value::as_str).unwrap_or("tool");
            let nested = value.get("parentToolCallId").and_then(Value::as_str).is_some();
            if !nested && (name == "Agent" || name == "SubagentWorkflow") {
                entry.subagent_tool_seen.store(true, Ordering::SeqCst);
            }
            let call = json!({ "id": id, "name": name, "args": value.get("args").cloned().unwrap_or(json!({})), "parentToolCallId": value.get("parentToolCallId") });
            entry.tool_calls.lock().expect("tool_calls lock").insert(id.to_string(), call.clone());
            emit_event(
                events,
                &entry.host_id,
                json!({ "type": "tool_start", "call": call }),
            );
            let _ = plan_tx.send(plan::Msg::Tool { host_id: entry.host_id.clone(), name: name.to_string(), nested });
        }
        "tool_execution_update" => {
            let Some(id) = value.get("toolCallId").and_then(Value::as_str) else { return };
            emit_event(
                events,
                &entry.host_id,
                json!({ "type": "tool_update", "id": id, "text": content_text(value.get("partialResult").and_then(|partial| partial.get("content"))) }),
            );
        }
        "tool_execution_end" => {
            let Some(id) = value.get("toolCallId").and_then(Value::as_str) else { return };
            let name = value.get("toolName").and_then(Value::as_str).unwrap_or("tool");
            let call = entry
                .tool_calls
                .lock()
                .expect("tool_calls lock")
                .remove(id)
                .unwrap_or_else(|| json!({ "id": id, "name": name, "args": {}, "parentToolCallId": value.get("parentToolCallId") }));
            emit_event(
                events,
                &entry.host_id,
                json!({
                    "type": "tool_end",
                    "call": call,
                    "result": {
                        "text": content_text(value.get("result").and_then(|result| result.get("content"))),
                        "isError": value.get("isError").and_then(Value::as_bool).unwrap_or(false),
                        "patch": value.get("result").and_then(|result| result.get("details")).and_then(|details| details.get("patch")).and_then(Value::as_str),
                        "durationMs": value.get("durationMs").and_then(Value::as_u64)
                    }
                }),
            );
        }
        "agent_end" => {
            turn_end_signal(entry, events, plan_tx);
        }
        "agent_settled" => {
            emit_turn_result(entry, events);
            turn_end_signal(entry, events, plan_tx);
        }
        "subagents:created" | "subagents:started" => {
            subagent_activity(entry, events, plan_tx, "started", value.get("id").and_then(Value::as_str));
        }
        "subagents:completed" | "subagents:failed" => {
            subagent_activity(entry, events, plan_tx, "completed", value.get("id").and_then(Value::as_str));
        }
        "subagents:workflow_started" => {
            subagent_activity(entry, events, plan_tx, "workflow_started", value.get("id").and_then(Value::as_str));
        }
        "subagents:workflow_settled" => {
            subagent_activity(entry, events, plan_tx, "workflow_settled", value.get("id").and_then(Value::as_str));
        }
        "subagents:disposed" => {
            subagent_activity(entry, events, plan_tx, "disposed", None);
        }
        "message_start" => {
            if value.get("message").and_then(|message| message.get("role")).and_then(Value::as_str) == Some("assistant") {
                let now = Instant::now();
                let mut stats = entry.turn_stats.lock().expect("turn_stats lock");
                stats.message_start = Some(now);
                stats.first_delta_at = None;
                drop(stats);
                emit_event(events, &entry.host_id, json!({ "type": "assistant_message_start" }));
            }
        }
        "message_update" => {
            let Some(event) = value.get("assistantMessageEvent") else {
                return;
            };
            let Some(event_kind) = event.get("type").and_then(Value::as_str) else {
                end_speed_run(entry, events);
                return;
            };
            if event_kind.ends_with("_delta") {
                mark_first_delta(entry);
            }
            if event_kind != "text_delta" && event_kind != "thinking_delta" {
                end_speed_run(entry, events);
                return;
            }
            let Some(delta) = event.get("delta").and_then(Value::as_str) else {
                return;
            };
            let speed_kind = if event_kind == "text_delta" { "text" } else { "thinking" };
            let out = if speed_kind == "text" {
                json!({ "type": "assistant_delta", "text": delta })
            } else {
                json!({ "type": "thought_delta", "text": delta })
            };
            emit_event(events, &entry.host_id, out);
            feed_speed(entry, events, speed_kind, delta);
        }
        "queue_update" => {
            emit_event(
                events,
                &entry.host_id,
                json!({
                    "type": "queue_update",
                    "steering": string_array(value.get("steering")),
                    "followUp": string_array(value.get("followUp"))
                }),
            );
        }
        "session_info_changed" => {
            if let Some(name) = value.get("name").and_then(Value::as_str).filter(|name| !name.trim().is_empty()) {
                let mut meta = entry.meta.lock().expect("meta lock");
                meta.title = name.to_string();
                meta.session_name = Some(name.to_string());
                let session_file = meta.session_file.clone();
                drop(meta);
                if let Some(session_file) = session_file {
                    tabs::sync_tab(&entry.project, &session_file, name);
                }
            }
            emit_event(
                events,
                &entry.host_id,
                json!({ "type": "session_name", "name": value.get("name").cloned().unwrap_or(Value::Null) }),
            );
            push_status(events, entry);
        }
        "message_end" => {
            let Some(message) = value.get("message") else {
                return;
            };
            let role = message.get("role").and_then(Value::as_str);
            if role == Some("user") {
                emit_event(
                    events,
                    &entry.host_id,
                    json!({ "type": "user_message", "text": content_text(message.get("content")) }),
                );
            } else if role == Some("assistant") {
                let usage = message.get("usage").filter(|usage| usage.is_object());
                let now = Instant::now();
                let mut stats = entry.turn_stats.lock().expect("turn_stats lock");
                if let Some(first) = stats.first_delta_at {
                    stats.generation_ms += (now - first).as_secs_f64() * 1000.0;
                    stats.generation_output += num_u64(usage.and_then(|usage| usage.get("output")));
                }
                stats.message_start = None;
                stats.first_delta_at = None;
                let mut context_emit: Option<u64> = None;
                if let Some(usage) = usage {
                    stats.input += num_u64(usage.get("input"));
                    stats.output += num_u64(usage.get("output"));
                    stats.cache_read += num_u64(usage.get("cacheRead"));
                    stats.cache_write += num_u64(usage.get("cacheWrite"));
                    if usage.get("reasoning").is_some_and(|value| !value.is_null()) {
                        stats.reasoning = Some(stats.reasoning.unwrap_or(0) + num_u64(usage.get("reasoning")));
                    }
                    let total = num_u64(usage.get("totalTokens"));
                    if total > 0 {
                        stats.last_context_tokens = Some(total);
                        context_emit = Some(total);
                    }
                }
                drop(stats);
                if let Some(total) = context_emit {
                    let window = entry.meta.lock().expect("meta lock").context_window;
                    if window > 0 {
                        emit_event(events, &entry.host_id, json!({ "type": "context_usage", "used": total, "size": window }));
                    }
                }
                if message.get("stopReason").and_then(Value::as_str) == Some("error") {
                    let text = message
                        .get("errorMessage")
                        .and_then(Value::as_str)
                        .unwrap_or("Model request failed.")
                        .to_string();
                    *entry.turn_error.lock().expect("turn_error lock") = Some(text);
                }
            }
        }
        "compaction_start" => {
            emit_event(
                events,
                &entry.host_id,
                json!({ "type": "compaction_start", "reason": value.get("reason").and_then(Value::as_str).unwrap_or("manual") }),
            );
        }
        "compaction_end" => {
            let result = value.get("result").filter(|result| result.is_object());
            let after = num_u64(result.and_then(|result| result.get("estimatedTokensAfter")));
            let tokens_after = (after > 0).then_some(after);
            if let Some(after) = tokens_after {
                entry.turn_stats.lock().expect("turn_stats lock").last_context_tokens = Some(after);
                let window = entry.meta.lock().expect("meta lock").context_window;
                if window > 0 {
                    emit_event(events, &entry.host_id, json!({ "type": "context_usage", "used": after, "size": window }));
                }
            }
            let tokens_before = num_u64(result.and_then(|result| result.get("tokensBefore")));
            emit_event(
                events,
                &entry.host_id,
                json!({
                    "type": "compaction_end",
                    "end": {
                        "reason": value.get("reason").and_then(Value::as_str).unwrap_or("manual"),
                        "tokensBefore": if tokens_before > 0 { json!(tokens_before) } else { Value::Null },
                        "tokensAfter": tokens_after,
                        "aborted": value.get("aborted").and_then(Value::as_bool).unwrap_or(false),
                        "error": value.get("errorMessage").and_then(Value::as_str),
                        "willRetry": value.get("willRetry").and_then(Value::as_bool).unwrap_or(false)
                    }
                }),
            );
        }
        "auto_retry_start" => {
            emit_event(
                events,
                &entry.host_id,
                json!({
                    "type": "retry_start",
                    "retry": {
                        "attempt": num_u64(value.get("attempt")),
                        "maxAttempts": num_u64(value.get("maxAttempts")),
                        "delayMs": num_u64(value.get("delayMs")),
                        "errorMessage": value.get("errorMessage").and_then(Value::as_str).unwrap_or("Unknown error")
                    }
                }),
            );
        }
        "auto_retry_end" => {
            emit_event(
                events,
                &entry.host_id,
                json!({
                    "type": "retry_end",
                    "end": {
                        "success": value.get("success").and_then(Value::as_bool).unwrap_or(false),
                        "attempt": num_u64(value.get("attempt")),
                        "finalError": value.get("finalError").and_then(Value::as_str)
                    }
                }),
            );
        }
        "extension_error" => {
            let event = json!({
                "type": "notify",
                "message": value.get("error").and_then(Value::as_str).unwrap_or("Extension error"),
                "isError": true
            });
            emit_event(events, &entry.host_id, event.clone());
            let (project, title, telegram_on) = notify_context(entry);
            notify::on_session_event(&project, &title, telegram_on, &event);
        }
        _ => {}
    }
}

fn turn_end_signal(entry: &Arc<Session>, events: &broadcast::Sender<ServerFrame>, plan_tx: &mpsc::UnboundedSender<plan::Msg>) {
    if entry.turn_ended.swap(true, Ordering::SeqCst) {
        return;
    }
    entry.streaming.store(false, Ordering::SeqCst);
    if std::env::var("PIWRIGHT_LOST_TURN_END").as_deref() == Ok("1") {
        entry.state.store(STATE_IDLE, Ordering::SeqCst);
        return;
    }
    let has_subagents = !entry.subagents.lock().expect("subagents").is_empty()
        || !entry.workflows.lock().expect("workflows").is_empty();
    if has_subagents {
        entry.waiting_subagents.store(true, Ordering::SeqCst);
        entry.state.store(STATE_WAITING, Ordering::SeqCst);
        push_status(events, entry);
        return;
    }
    if entry.subagent_tool_seen.load(Ordering::SeqCst) {
        entry.state.store(STATE_WAITING, Ordering::SeqCst);
        push_status(events, entry);
        arm_session_grace(entry, events, plan_tx);
        return;
    }
    finish_turn(entry, events, plan_tx);
}

fn emit_turn_result(entry: &Arc<Session>, events: &broadcast::Sender<ServerFrame>) {
    if entry.turn_error.lock().expect("turn_error lock").is_some() {
        *entry.turn_stats.lock().expect("turn_stats lock") = TurnStats::fresh();
        return;
    }
    let event = {
        let stats = entry.turn_stats.lock().expect("turn_stats lock");
        let tps = if stats.generation_ms > 0.0 && stats.generation_output > 0 {
            Some(stats.generation_output as f64 * 1000.0 / stats.generation_ms)
        } else {
            None
        };
        let speed = if stats.ttft_count == 0 && tps.is_none() {
            None
        } else {
            Some(json!({
                "ttftMs": if stats.ttft_count > 0 { Some(stats.ttft_total_ms / stats.ttft_count as f64) } else { None },
                "tokensPerSecond": tps
            }))
        };
        json!({
            "type": "turn_result",
            "usage": {
                "inputTokens": stats.input,
                "outputTokens": stats.output,
                "cacheReadTokens": stats.cache_read,
                "cacheWriteTokens": stats.cache_write,
                "reasoningTokens": stats.reasoning,
                "contextTokens": stats.last_context_tokens,
                "speed": speed
            }
        })
    };
    *entry.turn_stats.lock().expect("turn_stats lock") = TurnStats::fresh();
    emit_event(events, &entry.host_id, event);
}

fn mark_first_delta(entry: &Session) {
    let mut stats = entry.turn_stats.lock().expect("turn_stats lock");
    let Some(start) = stats.message_start.filter(|_| stats.first_delta_at.is_none()) else {
        return;
    };
    let now = Instant::now();
    stats.first_delta_at = Some(now);
    stats.ttft_total_ms += (now - start).as_secs_f64() * 1000.0;
    stats.ttft_count += 1;
}

fn feed_speed(entry: &Session, events: &broadcast::Sender<ServerFrame>, kind: &'static str, delta: &str) {
    let now = Instant::now();
    let mut run = entry.speed_run.lock().expect("speed_run lock");
    if run.as_ref().is_none_or(|current| current.kind != kind) {
        if let Some(old) = run.replace(SpeedRun { kind, start: now, chars: 0, last_emit: now }) {
            emit_event(events, &entry.host_id, json!({ "type": "stream_speed", "kind": old.kind, "tps": null }));
        }
    }
    let current = run.as_mut().expect("run present after replace or keep");
    current.chars += delta.chars().count();
    let elapsed = now - current.start;
    if elapsed < SPEED_EMIT_INTERVAL || now - current.last_emit < SPEED_EMIT_INTERVAL {
        return;
    }
    current.last_emit = now;
    let tps = (current.chars as f64 / 4.0) / elapsed.as_secs_f64();
    emit_event(events, &entry.host_id, json!({ "type": "stream_speed", "kind": kind, "tps": tps }));
}

fn end_speed_run(entry: &Session, events: &broadcast::Sender<ServerFrame>) {
    let old = entry.speed_run.lock().expect("speed_run lock").take();
    if let Some(old) = old {
        emit_event(events, &entry.host_id, json!({ "type": "stream_speed", "kind": old.kind, "tps": null }));
    }
}

fn num_u64(value: Option<&Value>) -> u64 {
    value.and_then(Value::as_u64).unwrap_or(0)
}

fn emit_event(events: &broadcast::Sender<ServerFrame>, host_id: &str, event: Value) {
    let _ = events.send(ServerFrame::Event {
        channel: "pi:event".to_string(),
        value: json!({ "hostId": host_id, "event": event }),
    });
}

fn push_status(events: &broadcast::Sender<ServerFrame>, entry: &Session) {
    let _ = events.send(ServerFrame::Event {
        channel: "pi:status".to_string(),
        value: entry.status_json(),
    });
}

async fn rename_entry(entry: &Arc<Session>, events: &broadcast::Sender<ServerFrame>, name: &str) -> Result<Value, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Session name is empty".to_string());
    }
    {
        let mut meta = entry.meta.lock().expect("meta lock");
        meta.title = trimmed.to_string();
        meta.session_name = Some(trimmed.to_string());
    }
    emit_event(events, &entry.host_id, json!({ "type": "session_name", "name": trimmed }));
    pi_call(entry, "set_session_name", Some(&json!({ "name": trimmed }))).await?;
    push_status(events, entry);
    let (session_file, title) = {
        let meta = entry.meta.lock().expect("meta lock");
        (meta.session_file.clone(), meta.title.clone())
    };
    if let Some(session_file) = session_file {
        tabs::sync_tab(&entry.project, &session_file, &title);
    }
    Ok(json!({ "ok": true, "error": null }))
}

async fn pi_call(entry: &Session, command: &str, args: Option<&Value>) -> Result<Value, String> {
    if entry.proc.lock().expect("proc lock").is_none() {
        return Err("pi connection is not running".to_string());
    }
    let id = entry.next_id.fetch_add(1, Ordering::SeqCst) + 1;
    let (tx, rx) = oneshot::channel();
    entry.pending.lock().expect("pending lock").insert(id, tx);
    let mut frame = json!({ "id": id, "type": command });
    if let Some(Value::Object(extra)) = args {
        if let Some(object) = frame.as_object_mut() {
            for (key, value) in extra {
                object.insert(key.clone(), value.clone());
            }
        }
    }
    if outbound(entry).send(frame).await.is_err() {
        entry.pending.lock().expect("pending lock").remove(&id);
        return Err("pi writer is gone".to_string());
    }
    match rx.await {
        Ok(response) => {
            if response.get("success").and_then(Value::as_bool).unwrap_or(false) {
                Ok(response)
            } else {
                Err(response
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("request failed")
                    .to_string())
            }
        }
        Err(_) => Err("pi stream closed".to_string()),
    }
}

// Порт `decodeSessionTokens` из Electron (handshake.ts): tokens обязателен и не массив,
// каждое число — конечное, иначе 0.
fn decode_session_tokens(data: Option<&Value>) -> Option<Value> {
    let tokens = data?.get("tokens")?.as_object()?;
    let number = |key: &str| match tokens.get(key) {
        Some(value) if value.as_f64().is_some_and(|number| number.is_finite()) => value.clone(),
        _ => json!(0),
    };
    Some(json!({
        "input": number("input"),
        "output": number("output"),
        "cacheRead": number("cacheRead"),
        "cacheWrite": number("cacheWrite")
    }))
}

fn refresh_session_stats(entry: &Arc<Session>, events: &broadcast::Sender<ServerFrame>) {
    if entry.closed.load(Ordering::SeqCst) {
        return;
    }
    let entry = entry.clone();
    let events = events.clone();
    tokio::spawn(async move {
        let Ok(response) = pi_call(&entry, "get_session_stats", None).await else {
            return;
        };
        let Some(tokens) = decode_session_tokens(response.get("data")) else {
            return;
        };
        emit_event(&events, &entry.host_id, json!({ "type": "session_stats", "tokens": tokens }));
    });
}

fn subagent_activity(
    entry: &Arc<Session>,
    events: &broadcast::Sender<ServerFrame>,
    plan_tx: &mpsc::UnboundedSender<plan::Msg>,
    msg_kind: &'static str,
    id: Option<&str>,
) {
    emit_event(events, &entry.host_id, json!({ "type": "subagents_activity", "kind": msg_kind, "id": id }));
    track_subagents(entry, events, plan_tx, msg_kind, id);
    let _ = plan_tx.send(plan::Msg::Subagents {
        host_id: entry.host_id.clone(),
        kind: msg_kind,
        id: id.map(str::to_string),
    });
}

fn track_subagents(
    entry: &Arc<Session>,
    events: &broadcast::Sender<ServerFrame>,
    plan_tx: &mpsc::UnboundedSender<plan::Msg>,
    kind: &str,
    id: Option<&str>,
) {
    let mut subagents = entry.subagents.lock().expect("subagents");
    let mut workflows = entry.workflows.lock().expect("workflows");
    match kind {
        "disposed" => {
            subagents.clear();
            workflows.clear();
        }
        "started" => if let Some(id) = id {
            subagents.insert(id.to_string());
        },
        "completed" => if let Some(id) = id {
            subagents.remove(id);
        },
        "workflow_started" => if let Some(id) = id {
            workflows.insert(id.to_string());
        },
        "workflow_settled" => if let Some(id) = id {
            workflows.remove(id);
        },
        _ => {}
    }
    let waiting = entry.waiting_subagents.load(Ordering::SeqCst);
    let empty = subagents.is_empty() && workflows.is_empty();
    drop((subagents, workflows));
    if waiting && empty {
        arm_session_grace(entry, events, plan_tx);
    }
}

fn arm_session_grace(
    entry: &Arc<Session>,
    events: &broadcast::Sender<ServerFrame>,
    plan_tx: &mpsc::UnboundedSender<plan::Msg>,
) {
    let gen = entry.grace_gen.load(Ordering::SeqCst);
    let entry = entry.clone();
    let events = events.clone();
    let plan_tx = plan_tx.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(grace_ms())).await;
        if entry.grace_gen.load(Ordering::SeqCst) != gen {
            return;
        }
        let empty = entry.subagents.lock().expect("subagents").is_empty()
            && entry.workflows.lock().expect("workflows").is_empty();
        if empty {
            finish_turn(&entry, &events, &plan_tx);
        } else {
            entry.waiting_subagents.store(true, Ordering::SeqCst);
        }
    });
}

fn finish_turn(entry: &Arc<Session>, events: &broadcast::Sender<ServerFrame>, plan_tx: &mpsc::UnboundedSender<plan::Msg>) {
    if entry.turn_finished.swap(true, Ordering::SeqCst) {
        return;
    }
    entry.waiting_subagents.store(false, Ordering::SeqCst);
    let error = entry.turn_error.lock().expect("turn_error lock").clone();
    if error.is_some() {
        entry.state.store(STATE_ERROR, Ordering::SeqCst);
    } else {
        entry.state.store(STATE_READY, Ordering::SeqCst);
    }
    let check = entry.check_turn.swap(false, Ordering::SeqCst);
    if let Some(message) = &error {
        emit_event(events, &entry.host_id, json!({ "type": "turn_error", "message": message }));
    }
    let event = match (check, error) {
        (true, Some(message)) => json!({ "type": "turn_end", "check": true, "error": message }),
        (true, None) => json!({ "type": "turn_end", "check": true }),
        (false, Some(message)) => json!({ "type": "turn_end", "error": message }),
        (false, None) => json!({ "type": "turn_end" }),
    };
    emit_event(events, &entry.host_id, event.clone());
    let (project, title, telegram_on) = notify_context(entry);
    notify::on_session_event(&project, &title, telegram_on, &event);
    push_status(events, entry);
    refresh_session_stats(entry, events);
    let _ = plan_tx.send(plan::Msg::TurnEnd { host_id: entry.host_id.clone(), check });
}

pub(super) fn grace_ms() -> u64 {
    std::env::var("PIWRIGHT_LOOP_GRACE_MS")
        .ok()
        .and_then(|raw| raw.parse().ok())
        .unwrap_or(2000)
}

fn abort_timeout() -> Duration {
    std::env::var("PIWRIGHT_ABORT_TIMEOUT_MS")
        .ok()
        .and_then(|raw| raw.parse().ok())
        .map(Duration::from_millis)
        .unwrap_or(Duration::from_secs(5))
}

const EXTENDED_THINKING_LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

// Порт `decodeModel` из Electron: провайдер и id обязательны, остальное подставляется.
// Port of Electron `decodeCommands`: string name required; description/source null when not strings.
fn decode_slash_command(value: &Value) -> Option<Value> {
    let name = value.get("name").and_then(Value::as_str)?;
    Some(json!({
        "name": name,
        "description": value.get("description").and_then(Value::as_str),
        "source": value.get("source").and_then(Value::as_str)
    }))
}

fn decode_pi_model(value: &Value) -> Option<Value> {
    let provider = value.get("provider").and_then(Value::as_str)?;
    let id = value.get("id").and_then(Value::as_str)?;
    Some(json!({
        "provider": provider,
        "id": id,
        "name": value.get("name").and_then(Value::as_str).unwrap_or(id),
        "contextWindow": value.get("contextWindow").and_then(Value::as_u64).unwrap_or(0),
        "imageInput": value
            .get("input")
            .and_then(Value::as_array)
            .map(|list| list.iter().any(|item| item.as_str() == Some("image")))
            .unwrap_or(false),
        "thinkingLevels": supported_thinking_levels(value)
    }))
}

// Порт `supportedThinkingLevels` из Electron: без reasoning остаётся только «off»;
// «xhigh»/«max» нужны с явным строковым маппингом, null или не-строка уровень запрещает.
fn supported_thinking_levels(value: &Value) -> Vec<String> {
    if value.get("reasoning").and_then(Value::as_bool) != Some(true) {
        return vec!["off".to_string()];
    }
    let map = value.get("thinkingLevelMap").and_then(Value::as_object);
    EXTENDED_THINKING_LEVELS
        .iter()
        .filter(|&&level| match map.and_then(|map| map.get(level)) {
            None => level != "xhigh" && level != "max",
            Some(entry) => entry.as_str().is_some(),
        })
        .map(|level| (*level).to_string())
        .collect()
}

fn thinking_seed(model: &str) -> Option<String> {
    let settings = settings::get();
    settings
        .get("thinkingLevelByModel")
        .and_then(Value::as_object)
        .and_then(|map| map.get(model))
        .and_then(Value::as_str)
        .or_else(|| settings.get("lastThinkingLevel").and_then(Value::as_str))
        .map(str::to_string)
}

fn status_dot(kinds: &[String], state: u8) -> &'static str {
    if kinds.iter().any(|kind| kind == "confirm") {
        return "confirm";
    }
    if !kinds.is_empty() {
        return "question";
    }
    match state {
        STATE_STREAMING => "busy",
        STATE_WAITING => "waiting",
        STATE_ERROR => "error",
        _ => "idle",
    }
}

fn state_name(state: u8) -> &'static str {
    match state {
        STATE_STARTING => "starting",
        STATE_READY => "ready",
        STATE_STREAMING => "streaming",
        STATE_IDLE => "idle",
        STATE_WAITING => "waiting",
        STATE_ERROR => "error",
        _ => "disconnected",
    }
}

fn string_array(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default()
}

fn with_removed(remaining: &Value, kind: &str, removed: Option<String>) -> Value {
    let Some(removed) = removed else { return remaining.clone() };
    let mut steering = string_array(remaining.get("steering"));
    let mut follow_up = string_array(remaining.get("followUp"));
    if kind == "steering" {
        steering.push(removed);
    } else {
        follow_up.push(removed);
    }
    json!({ "steering": steering, "followUp": follow_up })
}

fn splice_texts(texts: &Value, kind: &str, index: usize) -> (Value, Option<String>) {
    let mut steering = string_array(texts.get("steering"));
    let mut follow_up = string_array(texts.get("followUp"));
    let list = if kind == "steering" { &mut steering } else { &mut follow_up };
    let removed = if index < list.len() { Some(list.remove(index)) } else { None };
    (json!({ "steering": steering, "followUp": follow_up }), removed)
}

fn content_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter_map(|block| block.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn attachment_images(project: &Value, names: &[String]) -> Vec<Value> {
    let Some(dir) = project.get("dir").and_then(Value::as_str) else { return Vec::new() };
    let mut blocks = Vec::new();
    for name in names {
        if !safe_attachment_name(name) {
            continue;
        }
        let Some(mime) = crate::attachments::image_mime(name) else { continue };
        let path = std::path::Path::new(&crate::attachments::base_dir(dir)).join(".piwright").join("attachments").join(name);
        let Ok(bytes) = std::fs::read(&path) else { continue };
        let data = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes);
        blocks.push(json!({ "type": "image", "data": data, "mimeType": mime }));
    }
    blocks
}

fn safe_attachment_name(name: &str) -> bool {
    !name.is_empty() && !name.contains("..") && name.chars().all(|ch| ch.is_alphanumeric() || ch == '.' || ch == '_' || ch == '-')
}

fn filter_settings_pi_path(kind: &str, raw: &str) -> Option<String> {
    filter_settings_pi_path_on(kind, raw, cfg!(windows))
}

fn filter_settings_pi_path_on(kind: &str, raw: &str, windows: bool) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let posix = trimmed.starts_with('/') || trimmed.starts_with("~/");
    if kind == "native" {
        let windows_path = trimmed.contains('\\') || trimmed.as_bytes().get(1) == Some(&b':');
        if windows {
            (!posix).then(|| trimmed.to_string())
        } else {
            (!windows_path).then(|| trimmed.to_string())
        }
    } else if posix {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn resolve_native_pi(settings: &Value) -> Result<String, String> {
    if let Ok(program) = std::env::var("PIWRIGHT_PI_BIN") {
        if !program.trim().is_empty() {
            return Ok(program);
        }
    }
    let settings_path = filter_settings_pi_path(
        "native",
        settings.get("piPathNative").and_then(Value::as_str).unwrap_or(""),
    );
    let separator = if cfg!(windows) { ';' } else { ':' };
    let path_dirs = path_dirs_from_env(std::env::var("PATH").ok().as_deref(), separator);
    let exe_names: &[&str] = if cfg!(windows) {
        &["pi.cmd", "pi.exe", "pi"]
    } else {
        &["pi"]
    };
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_default();
    let candidates = if cfg!(windows) {
        windows_pi_candidates(&home)
    } else {
        posix_pi_candidates(&home)
    };
    resolve_local_pi(
        settings_path.as_deref(),
        &path_dirs,
        exe_names,
        &candidates,
        &|path| Path::new(path).exists(),
    )
    .ok_or_else(|| "Could not find the pi executable on the host. Set it in settings.".to_string())
}

pub(crate) fn native_command(dir: &str, args: &[String], extra_env: &[(String, String)]) -> Result<Command, String> {
    let settings = settings::get();
    let pi_path = resolve_native_pi(&settings)?;
    let plan = native_plan(Path::new(&pi_path), args, Some(Path::new(dir)), extra_env);
    match plan {
        SpawnPath::Native {
            program,
            args,
            raw_tail,
            cwd,
            env,
        } => {
            let mut command =
                native_spawn_command(&program, &args, raw_tail.as_deref(), cwd.as_deref(), &env);
            command.stderr(std::process::Stdio::null());
            command.kill_on_drop(true);
            Ok(command)
        }
        _ => unreachable!("native_plan only produces a native spawn"),
    }
}

pub(crate) fn wsl_command(dir: &str, args: &[String], extra_env: &[(String, String)]) -> Result<Command, String> {
    if !cfg!(windows) {
        return Err("WSL backend is only available on Windows.".to_string());
    }
    let distro =
        wsl_distro().ok_or_else(|| "No WSL distro available. Set it in settings.".to_string())?;
    let settings = settings::get();
    let configured = filter_settings_pi_path(
        "wsl",
        settings.get("piPathWsl").and_then(Value::as_str).unwrap_or(""),
    );
    let pi_path = match configured {
        Some(path) => path,
        None => probe_wsl_pi(&distro).ok_or_else(|| {
            format!("Could not find the pi executable in WSL distro \"{distro}\". Set it in settings.")
        })?,
    };
    let cwd = wsl_cwd_for(&distro, dir);
    let plan = wsl_plan(&distro, &pi_path, args, cwd.as_deref(), (!extra_env.is_empty()).then_some(extra_env));
    match plan {
        SpawnPath::Wsl { program, args } => {
            let mut command = Command::new(program);
            hide_console(&mut command);
            command.args(args);
            command
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .kill_on_drop(true);
            Ok(command)
        }
        _ => unreachable!("wsl_plan only produces a wsl spawn"),
    }
}

static WSL_PI_CACHE: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn probe_wsl_pi(distro: &str) -> Option<String> {
    if let Some(path) = WSL_PI_CACHE.lock().ok().and_then(|cache| cache.get(distro).cloned()) {
        return Some(path);
    }
    let output = hide_console(&mut std::process::Command::new("wsl.exe"))
        .args(["-d", distro, "--exec", "bash", "-lic", WSL_PI_PROBE_SCRIPT])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let path = parse_wsl_pi_path(&String::from_utf8_lossy(&output.stdout))?;
    if let Ok(mut cache) = WSL_PI_CACHE.lock() {
        cache.insert(distro.to_string(), path.clone());
    }
    Some(path)
}

const SSH_PI_PROBE: &str = r#"command -v pi 2>/dev/null || { [ -x "$HOME/.local/bin/pi" ] && echo "$HOME/.local/bin/pi"; } || { [ -x "/usr/local/bin/pi" ] && echo "/usr/local/bin/pi"; } || { [ -x "/usr/bin/pi" ] && echo "/usr/bin/pi"; }"#;
const SSH_PI_PROBE_TIMEOUT: Duration = Duration::from_secs(20);
const SSH_SERVER_MISSING: &str = "SSH server for this project is missing. Check settings.";

fn ssh_server_id(project: &Value) -> Result<String, String> {
    project
        .get("serverId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .ok_or_else(|| SSH_SERVER_MISSING.to_string())
}

fn ssh_server_name(settings: &Value, server_id: &str) -> String {
    let entry = settings
        .get("sshServers")
        .and_then(Value::as_array)
        .and_then(|servers| {
            servers
                .iter()
                .find(|server| server.get("id").and_then(Value::as_str) == Some(server_id))
        });
    let Some(entry) = entry else {
        return server_id.to_string();
    };
    entry
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .or_else(|| {
            entry
                .get("host")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|host| !host.is_empty())
        })
        .unwrap_or(server_id)
        .to_string()
}

pub(crate) async fn resolve_ssh_pi(project: &Value, settings: &Value) -> Result<String, String> {
    let server_id = ssh_server_id(project)?;
    if let Some(path) = filter_settings_pi_path(
        "ssh",
        settings.get("piPathSsh").and_then(Value::as_str).unwrap_or(""),
    ) {
        return Ok(path);
    }
    let stdout = match ssh_exec_override() {
        Some(hook) => {
            hook(SshExecRequest {
                cwd: String::new(),
                argv: vec!["bash".to_string(), "-lic".to_string(), SSH_PI_PROBE.to_string()],
                env: Vec::new(),
                stdin: Vec::new(),
            })
            .await
            .stdout
        }
        None => {
            let probe = async {
                let (server, auth, known_hosts) = ssh_parts(Some(&server_id))?;
                ssh_exec_buffered(&server, auth, &known_hosts, &login_shell_command(SSH_PI_PROBE), &[]).await
            };
            match tokio::time::timeout(SSH_PI_PROBE_TIMEOUT, probe).await {
                Ok(Ok(result)) => result.stdout,
                _ => String::new(),
            }
        }
    };
    stdout
        .lines()
        .map(str::trim)
        .find(|line| line.contains("/pi"))
        .map(str::to_string)
        .ok_or_else(|| {
            format!(
                "Could not find the pi executable on \"{}\". Set it in settings.",
                ssh_server_name(settings, &server_id)
            )
        })
}

async fn ssh_spawn(
    project: &Value,
    settings: &Value,
    args: &[String],
) -> Result<(SessionProc, SessionWriter, SessionReader), String> {
    let server_id = ssh_server_id(project)?;
    let pi_path = resolve_ssh_pi(project, settings).await?;
    let dir = project
        .get("dir")
        .and_then(Value::as_str)
        .ok_or_else(|| "invalid project".to_string())?;
    let command = session_command(&pi_path, args, Some(&dir.replace('\\', "/")));
    let session = match ssh_session_override() {
        Some(hook) => hook(command).await?,
        None => {
            let (server, auth, known_hosts) = ssh_parts(Some(&server_id))?;
            ssh_session(&server, auth, &known_hosts, &command).await?
        }
    };
    let (read, write, kill) = session.split();
    Ok((SessionProc::Ssh(kill), Box::new(write), Box::new(read)))
}

fn split_args(raw: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    for ch in raw.chars() {
        if ch == '"' {
            quoted = !quoted;
            continue;
        }
        if ch == ' ' && !quoted {
            if !current.is_empty() {
                out.push(std::mem::take(&mut current));
            }
            continue;
        }
        current.push(ch);
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

fn pi_args(extension_paths: &[String]) -> Vec<String> {
    if let Ok(raw) = std::env::var("PIWRIGHT_PI_ARGS") {
        let args = split_args(&raw);
        if !args.is_empty() {
            return args;
        }
    }
    let mut args = vec!["--mode".to_string(), "rpc".to_string()];
    for path in extension_paths {
        args.push("-e".to_string());
        args.push(path.clone());
    }
    args
}

/// Prompt index in get_fork_messages: match text from the tail, occurrence 0 = last match.
fn match_prompt_from_tail(messages: &[(String, String)], text: &str, occurrence: u64) -> Option<usize> {
    let mut seen: u64 = 0;
    for index in (0..messages.len()).rev() {
        if messages[index].1.trim() == text.trim() {
            if seen == occurrence {
                return Some(index);
            }
            seen += 1;
        }
    }
    None
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::{
        decode_pi_model, filter_settings_pi_path, filter_settings_pi_path_on, pi_args, splice_texts,
        split_args, status_dot, with_removed, STATE_ERROR, STATE_IDLE, STATE_READY, STATE_STREAMING,
        STATE_WAITING,
    };
    use crate::pi::native::{posix_pi_candidates, resolve_local_pi, windows_pi_candidates};
    use serde_json::json;

    #[test]
    fn decode_pi_model_matches_electron_rules() {
        let no_reasoning = json!({ "provider": "p", "id": "m", "reasoning": false, "thinkingLevelMap": { "high": "high" } });
        let decoded = decode_pi_model(&no_reasoning).expect("decodable");
        assert_eq!(decoded["thinkingLevels"], json!(["off"]));

        let with_map = json!({ "provider": "p", "id": "m", "reasoning": true, "thinkingLevelMap": { "xhigh": "xhigh", "max": null, "high": null } });
        let decoded = decode_pi_model(&with_map).expect("decodable");
        assert_eq!(decoded["thinkingLevels"], json!(["off", "minimal", "low", "medium", "xhigh"]));

        assert!(decode_pi_model(&json!({ "id": "m" })).is_none());

        let with_image = decode_pi_model(&json!({ "provider": "p", "id": "m", "input": ["text", "image"] })).expect("decodable");
        assert_eq!(with_image["imageInput"], json!(true));
        let no_input = decode_pi_model(&json!({ "provider": "p", "id": "m" })).expect("decodable");
        assert_eq!(no_input["imageInput"], json!(false));
    }

    #[test]
    fn native_resolve_falls_back_to_path_when_settings_empty_or_posix() {
        let dirs = vec!["C:\\tools".to_string()];
        let names = ["pi.cmd", "pi.exe", "pi"];
        let candidates = windows_pi_candidates("C:\\Users\\dev");
        let exists = |path: &str| path == "C:\\tools\\pi.cmd";

        let empty = filter_settings_pi_path("native", "");
        assert_eq!(empty, None);
        let resolved = resolve_local_pi(empty.as_deref(), &dirs, &names, &candidates, &exists);
        assert_eq!(resolved.as_deref(), Some("C:\\tools\\pi.cmd"));

        let posix = filter_settings_pi_path_on("native", "/usr/bin/pi", true);
        assert_eq!(posix, None);
        let resolved = resolve_local_pi(posix.as_deref(), &dirs, &names, &candidates, &exists);
        assert_eq!(resolved.as_deref(), Some("C:\\tools\\pi.cmd"));
    }

    #[test]
    fn native_pi_path_follows_host_flavor() {
        assert_eq!(
            filter_settings_pi_path_on("native", "/usr/local/bin/pi", false).as_deref(),
            Some("/usr/local/bin/pi")
        );
        assert_eq!(
            filter_settings_pi_path_on("native", "~/.local/bin/pi", false).as_deref(),
            Some("~/.local/bin/pi")
        );
        assert_eq!(filter_settings_pi_path_on("native", "C:\\tools\\pi.cmd", false), None);
        assert_eq!(filter_settings_pi_path_on("native", "D:\\pi\\pi.cmd", true).as_deref(), Some("D:\\pi\\pi.cmd"));
        assert_eq!(filter_settings_pi_path_on("native", "/usr/local/bin/pi", true), None);
        assert_eq!(filter_settings_pi_path_on("wsl", "/usr/bin/pi", false).as_deref(), Some("/usr/bin/pi"));
        assert_eq!(filter_settings_pi_path_on("ssh", "C:\\pi", false), None);
    }

    #[test]
    fn native_pi_path_resolves_posix_on_linux_host() {
        let dirs = vec!["/usr/local/bin".to_string()];
        let candidates = posix_pi_candidates("/home/dev");
        let exists = |path: &str| path == "/home/dev/.local/bin/pi";
        let from_settings = filter_settings_pi_path_on("native", "/opt/pi/bin/pi", false);
        assert_eq!(from_settings.as_deref(), Some("/opt/pi/bin/pi"));
        let resolved = resolve_local_pi(from_settings.as_deref(), &dirs, &["pi"], &candidates, &exists);
        assert_eq!(resolved.as_deref(), Some("/home/dev/.local/bin/pi"));
    }

    fn pi_args_env_lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        LOCK.lock().unwrap_or_else(|poison| poison.into_inner())
    }

    #[test]
    fn pi_args_extension_order_and_env_override() {
        let _guard = pi_args_env_lock();
        assert_eq!(pi_args(&[]), vec!["--mode", "rpc"]);
        assert_eq!(
            pi_args(&["ext-a".to_string(), "ext-b".to_string()]),
            vec!["--mode", "rpc", "-e", "ext-a", "-e", "ext-b"]
        );
        std::env::set_var("PIWRIGHT_PI_ARGS", "custom flag");
        let overridden = pi_args(&["ext-a".to_string()]);
        std::env::remove_var("PIWRIGHT_PI_ARGS");
        assert_eq!(overridden, vec!["custom", "flag"]);
    }

    #[test]
    fn split_args_splits_on_whitespace() {
        assert_eq!(split_args("  --no-extensions   -e x "), vec!["--no-extensions", "-e", "x"]);
    }

    #[test]
    fn split_args_keeps_double_quoted_parts_together() {
        assert_eq!(split_args("-e \"C:\\Program Files\\ext\""), vec!["-e", "C:\\Program Files\\ext"]);
    }

    #[test]
    fn split_args_empty_and_whitespace_only_give_empty_list() {
        assert!(split_args("").is_empty());
        assert!(split_args("   ").is_empty());
    }

    #[test]
    fn pi_args_env_override_respects_quoted_paths() {
        let _guard = pi_args_env_lock();
        std::env::set_var("PIWRIGHT_PI_ARGS", "-e \"C:\\Program Files\\ext\"");
        let overridden = pi_args(&[]);
        std::env::remove_var("PIWRIGHT_PI_ARGS");
        assert_eq!(overridden, vec!["-e", "C:\\Program Files\\ext"]);
    }

    #[test]
    fn status_dot_maps_states_and_dialog_precedence() {
        let kinds = |list: &[&str]| -> Vec<String> {
            list.iter().map(|kind| kind.to_string()).collect()
        };

        assert_eq!(status_dot(&kinds(&["confirm"]), STATE_READY), "confirm");
        assert_eq!(status_dot(&kinds(&["input", "confirm"]), STATE_STREAMING), "confirm");
        assert_eq!(status_dot(&kinds(&["input"]), STATE_READY), "question");
        assert_eq!(status_dot(&kinds(&["select"]), STATE_WAITING), "question");

        assert_eq!(status_dot(&[], STATE_STREAMING), "busy");
        assert_eq!(status_dot(&[], STATE_WAITING), "waiting");
        assert_eq!(status_dot(&[], STATE_ERROR), "error");
        assert_eq!(status_dot(&[], STATE_READY), "idle");
        assert_eq!(status_dot(&[], STATE_IDLE), "idle");

        assert_eq!(status_dot(&kinds(&["input"]), STATE_STREAMING), "question");
        assert_eq!(status_dot(&kinds(&["confirm"]), STATE_ERROR), "confirm");
    }

    #[test]
    fn splice_texts_removes_indexed_item_and_keeps_other_queue() {
        let texts = json!({ "steering": ["a", "b"], "followUp": ["c"] });
        let (remaining, removed) = splice_texts(&texts, "steering", 0);
        assert_eq!(removed.as_deref(), Some("a"));
        assert_eq!(remaining, json!({ "steering": ["b"], "followUp": ["c"] }));

        let (remaining, removed) = splice_texts(&texts, "followUp", 5);
        assert_eq!(removed, None);
        assert_eq!(remaining, texts);
    }

    #[test]
    fn with_removed_appends_to_its_kind() {
        let remaining = json!({ "steering": ["b"], "followUp": ["c"] });
        assert_eq!(
            with_removed(&remaining, "steering", Some("a".to_string())),
            json!({ "steering": ["b", "a"], "followUp": ["c"] })
        );
        assert_eq!(
            with_removed(&remaining, "followUp", Some("d".to_string())),
            json!({ "steering": ["b"], "followUp": ["c", "d"] })
        );
        assert_eq!(with_removed(&remaining, "steering", None), remaining);
    }
}
