use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use super::SessionHub;
use crate::git::exec::project_of;
use crate::git::ops::{split_worktree_host_dir, worktree_merge_base};
use crate::rpc::frames::ServerFrame;
use crate::settings;
use crate::window_state::user_data_dir;

pub(super) enum Msg {
    TurnStart { host_id: String, external: bool },
    Tool { host_id: String, name: String, nested: bool },
    TurnEnd { host_id: String, check: bool },
    Grace { host_id: String, gen: u64 },
    Watchdog { host_id: String, gen: u64 },
    Subagents { host_id: String, kind: &'static str, id: Option<String> },
    Handoff {
        host_id: String,
        prompt: String,
        model: Option<String>,
        thinking: Option<String>,
        project: Option<String>,
    },
    Fire(String),
    HostGone(String),
}

pub(super) fn handoff_msg(host_id: &str, value: &Value) -> Option<Msg> {
    let entry = value.get("entry")?;
    if entry.get("customType").and_then(Value::as_str) != Some("piwright:handoff") {
        return None;
    }
    let data = entry.get("data")?;
    let prompt = data.get("prompt").and_then(Value::as_str)?.trim().to_string();
    if prompt.is_empty() {
        return None;
    }
    Some(Msg::Handoff {
        host_id: host_id.to_string(),
        prompt,
        model: data.get("model").and_then(Value::as_str).map(str::to_string),
        thinking: data.get("thinkingLevel").and_then(Value::as_str).map(str::to_string),
        project: data.get("project").and_then(Value::as_str).map(str::to_string),
    })
}

pub(super) fn subagent_entry(value: &Value) -> Option<(&'static str, Option<String>)> {
    let entry = value.get("entry")?;
    if entry.get("customType").and_then(Value::as_str) != Some("piwright:subagents") {
        return None;
    }
    let data = entry.get("data")?;
    let kind = match data.get("kind").and_then(Value::as_str)? {
        "started" => "started",
        "completed" => "completed",
        "workflow_started" => "workflow_started",
        "workflow_settled" => "workflow_settled",
        "disposed" => "disposed",
        _ => return None,
    };
    Some((kind, data.get("id").and_then(Value::as_str).map(str::to_string)))
}

#[derive(Default)]
pub(super) struct LoopBook {
    by_host: HashMap<String, LoopState>,
}

struct LoopState {
    prompt: String,
    exit_condition: String,
    remaining: i64,
    active: bool,
    reason: Option<String>,
    project: Value,
    session_file: Option<String>,
    tool_seen: bool,
    stop_requested: bool,
    checking: bool,
    turn_handled: bool,
    external: bool,
    iteration: i64,
    base_name: String,
    spawn_times: Vec<i64>,
    subagents: HashSet<String>,
    workflows: HashSet<String>,
    waiting_subagents: bool,
    work_turn_open: bool,
    grace_gen: u64,
    watchdog_gen: u64,
    grace_pending: bool,
}

pub(super) struct ScheduleBook {
    items: Vec<Scheduled>,
}

#[derive(Clone)]
struct Scheduled {
    id: String,
    target_host_id: String,
    target_title: String,
    project: Value,
    text: String,
    images: Vec<String>,
    model: Option<String>,
    thinking_level: Option<String>,
    trigger: Trigger,
    loop_spec: Option<LoopSpec>,
    created_at: i64,
}

#[derive(Clone)]
enum Trigger {
    After { source_host_id: String, source_title: String },
    At { at_epoch_ms: i64 },
}

#[derive(Clone)]
struct LoopSpec {
    max_iterations: i64,
    exit_condition: String,
}

enum Step {
    None,
    Stop { host_id: String, reason: String },
    Check { host_id: String, text: String },
    Spawn { host_id: String },
}

impl SessionHub {
    pub(super) fn arm_schedule(&self) {
        let due: Vec<(String, i64)> = self
            .schedule
            .lock()
            .expect("schedule")
            .items
            .iter()
            .filter_map(|item| match item.trigger {
                Trigger::At { at_epoch_ms } => Some((item.id.clone(), at_epoch_ms)),
                Trigger::After { .. } => None,
            })
            .collect();
        for (id, at) in due {
            self.arm_at(id, at);
        }
    }

    pub(super) async fn on_plan(self: &Arc<Self>, msg: Msg) {
        match msg {
            Msg::TurnStart { host_id, external } => self.on_turn_start(&host_id, external),
            Msg::Tool { host_id, name, nested } => self.on_tool(&host_id, &name, nested),
            Msg::TurnEnd { host_id, check } => {
                let step = self.on_turn_end(&host_id);
                self.run_step(step).await;
                if !check {
                    self.fire_after(&host_id).await;
                }
            }
            Msg::Grace { host_id, gen } => {
                let step = {
                    let mut loops = self.loops.lock().expect("loops");
                    let Some(state) = loops.by_host.get_mut(&host_id) else { return };
                    if gen != state.grace_gen || !state.active {
                        return;
                    }
                    state.grace_pending = false;
                    if state.external {
                        self.schedule_grace(&host_id, state);
                        return;
                    }
                    if !state.subagents.is_empty() || !state.workflows.is_empty() {
                        state.waiting_subagents = true;
                        drop(loops);
                        self.hold_for_subagents(&host_id);
                        return;
                    }
                    state.checking = true;
                    state.turn_handled = true;
                    state.tool_seen = false;
                    state.work_turn_open = false;
                    Step::Check { host_id: host_id.clone(), text: check_prompt(&state.exit_condition) }
                };
                self.run_step(step).await;
            }
            Msg::Watchdog { host_id, gen } => {
                enum Watch {
                    Rearm,
                    Hold,
                    Resolve,
                }
                let action = {
                    let mut loops = self.loops.lock().expect("loops");
                    let Some(state) = loops.by_host.get_mut(&host_id) else { return };
                    if gen != state.watchdog_gen {
                        return;
                    }
                    if !state.active || !state.work_turn_open || state.turn_handled {
                        return;
                    }
                    if state.grace_pending || !self.session_settled(&host_id) {
                        self.arm_watchdog(&host_id, state);
                        Watch::Rearm
                    } else if !state.subagents.is_empty() || !state.workflows.is_empty() {
                        // Clearing the set here used to start the next iteration while a subagent was still alive.
                        state.waiting_subagents = true;
                        self.arm_watchdog(&host_id, state);
                        Watch::Hold
                    } else {
                        state.grace_pending = false;
                        state.grace_gen += 1;
                        Watch::Resolve
                    }
                };
                match action {
                    Watch::Rearm => {}
                    Watch::Hold => self.hold_for_subagents(&host_id),
                    Watch::Resolve => {
                        self.emit_pi(&host_id, json!({ "type": "notify", "message": "loop: turn resolved by watchdog", "isError": true }));
                        let step = self.on_turn_end(&host_id);
                        self.run_step(step).await;
                    }
                }
            }
            Msg::Subagents { host_id, kind, id } => {
                let step = {
                    let mut loops = self.loops.lock().expect("loops");
                    let Some(state) = loops.by_host.get_mut(&host_id) else { return };
                    match kind {
                        "disposed" => {
                            state.subagents.clear();
                            state.workflows.clear();
                        }
                        "started" => if let Some(id) = id {
                            state.subagents.insert(id);
                        },
                        "completed" => if let Some(id) = id {
                            state.subagents.remove(&id);
                        },
                        "workflow_started" => if let Some(id) = id {
                            state.workflows.insert(id);
                        },
                        "workflow_settled" => if let Some(id) = id {
                            state.workflows.remove(&id);
                        },
                        _ => {}
                    }
                    if state.waiting_subagents && state.subagents.is_empty() && state.workflows.is_empty() {
                        state.waiting_subagents = false;
                        self.decide(state, &host_id)
                    } else {
                        Step::None
                    }
                };
                self.run_step(step).await;
            }
            Msg::Handoff { host_id, prompt, model, thinking, project } => {
                let hub = Arc::clone(self);
                tokio::spawn(async move {
                    hub.handoff(&host_id, &prompt, model.as_deref(), thinking.as_deref(), project.as_deref()).await;
                });
            }
            Msg::Fire(id) => self.fire_id(&id).await,
            Msg::HostGone(host_id) => {
                self.loops.lock().expect("loops").by_host.remove(&host_id);
                let mut schedule = self.schedule.lock().expect("schedule");
                let before = schedule.items.len();
                schedule.items.retain(|item| {
                    item.target_host_id != host_id
                        && !matches!(&item.trigger, Trigger::After { source_host_id, .. } if source_host_id == &host_id)
                });
                let changed = schedule.items.len() != before;
                drop(schedule);
                if changed {
                    self.persist_schedule();
                    self.emit_scheduled();
                }
            }
        }
    }

    pub(crate) fn start_loop(&self, host_id: &str, prompt: &str, max_iterations: i64, exit_condition: &str) -> Value {
        let Some(entry) = self.sessions.lock().expect("sessions").get(host_id).cloned() else {
            return Value::Null;
        };
        let meta = entry.meta.lock().expect("meta");
        let state = LoopState {
            prompt: prompt.to_string(),
            exit_condition: exit_condition.to_string(),
            remaining: clamp_iterations(max_iterations),
            active: true,
            reason: None,
            project: entry.project.clone(),
            session_file: meta.session_file.clone(),
            tool_seen: false,
            stop_requested: false,
            checking: false,
            turn_handled: false,
            external: false,
            iteration: 1,
            base_name: clean_title(&meta.title),
            spawn_times: Vec::new(),
            subagents: HashSet::new(),
            workflows: HashSet::new(),
            waiting_subagents: false,
            work_turn_open: false,
            grace_gen: 0,
            watchdog_gen: 0,
            grace_pending: false,
        };
        let info = info_json(&state);
        self.loops.lock().expect("loops").by_host.insert(host_id.to_string(), state);
        drop(meta);
        self.emit_loop(host_id, &info, Value::Null);
        self.persist_loops();
        info
    }

    pub(crate) fn stop_loop(&self, host_id: &str) -> Value {
        let mut loops = self.loops.lock().expect("loops");
        let Some(state) = loops.by_host.get_mut(host_id) else { return Value::Null };
        state.active = false;
        state.reason = Some("user".to_string());
        state.waiting_subagents = false;
        state.grace_pending = false;
        state.grace_gen += 1;
        state.watchdog_gen += 1;
        let info = info_json(state);
        drop(loops);
        self.emit_loop(host_id, &info, Value::Null);
        self.persist_loops();
        info
    }

    pub(crate) fn resume_loop(&self, host_id: &str) -> Value {
        let mut loops = self.loops.lock().expect("loops");
        let Some(state) = loops.by_host.get_mut(host_id) else { return Value::Null };
        state.active = true;
        state.reason = None;
        let info = info_json(state);
        drop(loops);
        self.emit_loop(host_id, &info, Value::Null);
        self.persist_loops();
        info
    }

    pub(crate) fn set_loop_remaining(&self, host_id: &str, remaining: i64) -> Value {
        let mut loops = self.loops.lock().expect("loops");
        let Some(state) = loops.by_host.get_mut(host_id) else { return Value::Null };
        state.remaining = clamp_iterations(remaining);
        let info = info_json(state);
        drop(loops);
        self.emit_loop(host_id, &info, Value::Null);
        self.persist_loops();
        info
    }

    pub(crate) fn get_loop(&self, host_id: &str) -> Value {
        self.loops.lock().expect("loops").by_host.get(host_id).map(info_json).unwrap_or(Value::Null)
    }

    pub(crate) fn loops_snapshot(&self) -> Value {
        let loops = self.loops.lock().expect("loops");
        let items: Vec<Value> = loops
            .by_host
            .iter()
            .map(|(host_id, state)| json!({ "hostId": host_id, "info": info_json(state) }))
            .collect();
        Value::Array(items)
    }

    pub(crate) fn schedule_prompt(&self, input: &Value) -> Value {
        let Some(target_host_id) = input.get("targetHostId").and_then(Value::as_str) else {
            return json!({ "ok": false, "error": "Invalid request" });
        };
        let Some(text) = input.get("text").and_then(Value::as_str) else {
            return json!({ "ok": false, "error": "Invalid request" });
        };
        let Some(entry) = self.sessions.lock().expect("sessions").get(target_host_id).cloned() else {
            return json!({ "ok": false, "error": "Target session not found" });
        };
        let Some(trigger) = parse_trigger(input.get("trigger")) else {
            return json!({ "ok": false, "error": "Invalid request" });
        };
        let meta = entry.meta.lock().expect("meta");
        let item = Scheduled {
            id: random_id(),
            target_host_id: target_host_id.to_string(),
            target_title: meta.title.clone(),
            project: entry.project.clone(),
            text: text.to_string(),
            images: string_list(input.get("images")),
            model: input.get("model").and_then(Value::as_str).map(str::to_string),
            thinking_level: input.get("thinkingLevel").and_then(Value::as_str).map(str::to_string),
            trigger,
            loop_spec: parse_loop(input.get("loop")),
            created_at: now_ms(),
        };
        drop(meta);
        if let Trigger::At { at_epoch_ms } = item.trigger {
            self.arm_at(item.id.clone(), at_epoch_ms);
        }
        self.schedule.lock().expect("schedule").items.push(item);
        self.persist_schedule();
        self.emit_scheduled();
        json!({ "ok": true, "error": null })
    }

    pub(crate) fn scheduled_list(&self) -> Value {
        let items: Vec<Value> = self.schedule.lock().expect("schedule").items.iter().map(scheduled_json).collect();
        json!({ "ok": true, "error": null, "items": items })
    }

    pub(crate) fn cancel_scheduled(&self, id: &str) -> Value {
        let mut schedule = self.schedule.lock().expect("schedule");
        let before = schedule.items.len();
        schedule.items.retain(|item| item.id != id);
        let removed = schedule.items.len() != before;
        drop(schedule);
        if !removed {
            return json!({ "ok": false, "error": "Scheduled prompt not found" });
        }
        self.persist_schedule();
        self.emit_scheduled();
        json!({ "ok": true, "error": null })
    }

    fn on_turn_start(&self, host_id: &str, external: bool) {
        let mut loops = self.loops.lock().expect("loops");
        let Some(state) = loops.by_host.get_mut(host_id) else { return };
        if external {
            state.external = true;
            return;
        }
        state.external = false;
        state.tool_seen = false;
        state.stop_requested = false;
        state.turn_handled = false;
        state.work_turn_open = true;
        state.grace_pending = false;
        state.grace_gen += 1;
        if state.active {
            self.arm_watchdog(host_id, state);
        }
    }

    fn hold_for_subagents(&self, host_id: &str) {
        let Some(entry) = self.sessions.lock().expect("sessions").get(host_id).cloned() else { return };
        entry.waiting_subagents.store(true, std::sync::atomic::Ordering::SeqCst);
        let current = entry.state.load(std::sync::atomic::Ordering::SeqCst);
        if current == super::STATE_READY || current == super::STATE_IDLE {
            entry.state.store(super::STATE_WAITING, std::sync::atomic::Ordering::SeqCst);
            super::push_status(&self.events, &entry);
        }
    }

    fn arm_watchdog(&self, host_id: &str, state: &mut LoopState) {
        state.watchdog_gen += 1;
        let gen = state.watchdog_gen;
        let host_id = host_id.to_string();
        let tx = self.plan_tx.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(watchdog_ms())).await;
            let _ = tx.send(Msg::Watchdog { host_id, gen });
        });
    }

    fn schedule_grace(&self, host_id: &str, state: &mut LoopState) {
        state.grace_gen += 1;
        state.grace_pending = true;
        let gen = state.grace_gen;
        let host_id = host_id.to_string();
        let tx = self.plan_tx.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(super::grace_ms())).await;
            let _ = tx.send(Msg::Grace { host_id, gen });
        });
    }

    fn on_tool(&self, host_id: &str, name: &str, nested: bool) {
        if nested {
            return;
        }
        let mut loops = self.loops.lock().expect("loops");
        let Some(state) = loops.by_host.get_mut(host_id) else { return };
        if state.external {
            return;
        }
        state.tool_seen = true;
        if name == "loop_stop" {
            state.stop_requested = true;
        }
    }

    fn on_turn_end(&self, host_id: &str) -> Step {
        let mut loops = self.loops.lock().expect("loops");
        let Some(state) = loops.by_host.get_mut(host_id) else { return Step::None };
        if state.external {
            state.external = false;
            if !state.work_turn_open {
                return Step::None;
            }
            if !state.subagents.is_empty() || !state.workflows.is_empty() {
                state.waiting_subagents = true;
                drop(loops);
                self.hold_for_subagents(host_id);
                return Step::None;
            }
            // Nudge turn_end resolves the open work turn; SessionHost withheld the work turn's turn_end.
        }
        if state.turn_handled {
            return Step::None;
        }
        if state.checking {
            state.checking = false;
            state.turn_handled = true;
            state.tool_seen = false;
            state.work_turn_open = false;
            return if state.stop_requested {
                Step::Stop { host_id: host_id.to_string(), reason: "exit".to_string() }
            } else {
                Step::Spawn { host_id: host_id.to_string() }
            };
        }
        self.decide(state, host_id)
    }

    fn decide(&self, state: &mut LoopState, host_id: &str) -> Step {
        if !state.tool_seen || state.stop_requested {
            state.turn_handled = true;
            state.work_turn_open = false;
            return if state.active {
                Step::Stop {
                    host_id: host_id.to_string(),
                    reason: if state.stop_requested { "exit" } else { "agent" }.to_string(),
                }
            } else {
                Step::None
            };
        }
        if !state.active {
            return Step::None;
        }
        if state.remaining <= 0 || short_circuit(&state.spawn_times) {
            state.turn_handled = true;
            state.work_turn_open = false;
            let reason = if state.remaining <= 0 { "max" } else { "short-circuit" };
            return Step::Stop { host_id: host_id.to_string(), reason: reason.to_string() };
        }
        if state.exit_condition.trim().is_empty() {
            state.turn_handled = true;
            state.tool_seen = false;
            state.work_turn_open = false;
            return Step::Spawn { host_id: host_id.to_string() };
        }
        self.schedule_grace(host_id, state);
        Step::None
    }

    async fn run_step(self: &Arc<Self>, step: Step) {
        match step {
            Step::None => {}
            Step::Stop { host_id, reason } => self.finish_loop(&host_id, &reason),
            Step::Check { host_id, text } => {
                let hub = Arc::clone(self);
                tokio::spawn(async move {
                    hub.mark_check(&host_id);
                    let _ = hub.prompt(&host_id, &text, &[], None).await;
                });
            }
            Step::Spawn { host_id } => {
                let hub = Arc::clone(self);
                tokio::spawn(async move { hub.spawn_iteration(&host_id).await });
            }
        }
    }

    fn finish_loop(&self, host_id: &str, reason: &str) {
        let mut loops = self.loops.lock().expect("loops");
        let Some(state) = loops.by_host.get_mut(host_id) else { return };
        state.active = false;
        state.reason = Some(reason.to_string());
        let info = info_json(state);
        drop(loops);
        self.emit_loop(host_id, &info, Value::Null);
        self.persist_loops();
    }

    async fn spawn_iteration(self: &Arc<Self>, previous: &str) {
        let (project, prompt, remaining) = {
            let mut loops = self.loops.lock().expect("loops");
            let Some(state) = loops.by_host.get_mut(previous) else { return };
            if !state.active {
                return;
            }
            state.remaining -= 1;
            state.iteration += 1;
            state.spawn_times.push(now_ms());
            if state.spawn_times.len() > 3 {
                state.spawn_times.remove(0);
            }
            let info = json!({ "active": false, "remaining": state.remaining, "reason": null });
            let project = state.project.clone();
            let prompt = state.prompt.clone();
            let remaining = state.remaining;
            drop(loops);
            self.emit_loop(previous, &info, Value::Null);
            (project, prompt, remaining)
        };
        let dir = project.get("dir").and_then(Value::as_str).unwrap_or("").to_string();
        let sync_error = match project_of(&[project.clone()]) {
            Some(project) => worktree_merge_base(&project).await.err(),
            None => None,
        };
        {
            let loops = self.loops.lock().expect("loops");
            let Some(state) = loops.by_host.get(previous) else { return };
            if !state.active {
                return;
            }
        }
        let (parent_model, parent_thinking) = self.model_and_thinking_of(previous);
        let created = self
            .spawn(
                project,
                None,
                None,
                SpawnExtra {
                    parent_session: None,
                    model: parent_model.as_deref(),
                    thinking: parent_thinking.as_deref(),
                },
            )
            .await;
        let Ok(created) = created else {
            self.finish_loop(previous, "error");
            return;
        };
        self.inherit_toggles(previous, &created).await;
        let session_file = self.session_file_of(&created);
        let moved = {
            let mut loops = self.loops.lock().expect("loops");
            let Some(mut state) = loops.by_host.remove(previous) else { return };
            if !state.active {
                return;
            }
            state.session_file = session_file;
            let info = info_json(&state);
            loops.by_host.insert(created.clone(), state);
            info
        };
        self.emit_loop(&created, &moved, json!(previous));
        self.persist_loops();
        if let Some(error) = sync_error {
            self.emit_pi(&created, json!({ "type": "notify", "message": format!("loop: worktree branch sync failed: {error}"), "isError": true }));
        }
        let text = match split_worktree_host_dir(&dir) {
            Some((_, name)) => format!(
                "Ты в git worktree «{name}» (ветка worktree-{name}) — его создала PiWright для этой серии сессий. Работай в нём: изменения и коммиты — в эту ветку; новые worktree не создавай, ветки не переключай.\n\n{prompt}"
            ),
            None => prompt,
        };
        if self.prompt(&created, &text, &[], None).await.is_err() {
            self.finish_loop(&created, "error");
        }
        let _ = remaining;
    }

    async fn fire_after(self: &Arc<Self>, host_id: &str) {
        let due: Vec<Scheduled> = {
            let mut schedule = self.schedule.lock().expect("schedule");
            let mut due = Vec::new();
            schedule.items.retain(|item| match &item.trigger {
                Trigger::After { source_host_id, .. } if source_host_id == host_id => {
                    due.push(item.clone());
                    false
                }
                _ => true,
            });
            due
        };
        if due.is_empty() {
            return;
        }
        self.persist_schedule();
        self.emit_scheduled();
        for item in due {
            self.deliver(item).await;
        }
    }

    async fn fire_id(self: &Arc<Self>, id: &str) {
        let item = {
            let schedule = self.schedule.lock().expect("schedule");
            schedule.items.iter().find(|item| item.id == id).cloned()
        };
        let Some(item) = item else { return };
        if let Trigger::At { at_epoch_ms } = item.trigger {
            if at_epoch_ms > now_ms() + 20 {
                self.arm_at(item.id.clone(), at_epoch_ms);
                return;
            }
        }
        {
            let mut schedule = self.schedule.lock().expect("schedule");
            schedule.items.retain(|stored| stored.id != id);
        }
        self.persist_schedule();
        self.emit_scheduled();
        self.deliver(item).await;
    }

    async fn deliver(self: &Arc<Self>, item: Scheduled) {
        let streaming = self
            .sessions
            .lock()
            .expect("sessions")
            .get(&item.target_host_id)
            .map(|entry| entry.streaming.load(std::sync::atomic::Ordering::SeqCst))
            .unwrap_or(false);
        if item.loop_spec.is_some() && streaming {
            self.schedule.lock().expect("schedule").items.push(item.clone());
            self.arm_at(item.id.clone(), now_ms() + 200);
            return;
        }
        if !streaming {
            if let Some(model) = &item.model {
                let _ = self.set_model(&item.target_host_id, model).await;
            }
            if let Some(level) = &item.thinking_level {
                let _ = self.set_thinking(&item.target_host_id, level).await;
            }
        }
        if let Some(spec) = &item.loop_spec {
            if settings::advanced_flag(&settings::get(), &item.project, "loopsEnabled") {
                let current = self.get_loop(&item.target_host_id);
                if current.get("active").and_then(Value::as_bool) != Some(true) {
                    self.start_loop(&item.target_host_id, &item.text, spec.max_iterations, &spec.exit_condition);
                }
            }
        }
        let behavior = if streaming { Some("followUp") } else { None };
        let _ = self.prompt(&item.target_host_id, &item.text, &item.images, behavior).await;
    }

    async fn handoff(&self, parent_host: &str, prompt: &str, model: Option<&str>, thinking: Option<&str>, project_name: Option<&str>) {
        let Some(parent) = self.sessions.lock().expect("sessions").get(parent_host).cloned() else { return };
        if !settings::advanced_flag(&settings::get(), &parent.project, "handoffEnabled") {
            self.emit_pi(parent_host, json!({ "type": "notify", "message": "Handoff is disabled in settings", "isError": true }));
            return;
        }
        let project = match project_name.map(str::trim).filter(|name| !name.is_empty()) {
            Some(name) => match resolve_project(name) {
                Some(project) => project,
                None => {
                    self.emit_pi(parent_host, json!({ "type": "notify", "message": format!("handoff failed: project not found: {name}"), "isError": true }));
                    return;
                }
            },
            None => parent.project.clone(),
        };
        let parent_file = parent.meta.lock().expect("meta").session_file.clone();
        let created = self
            .spawn(
                project.clone(),
                None,
                None,
                SpawnExtra { parent_session: parent_file.as_deref(), model, thinking },
            )
            .await;
        let Ok(created) = created else {
            self.emit_pi(parent_host, json!({ "type": "notify", "message": "handoff failed: session was not created", "isError": true }));
            return;
        };
        self.inherit_toggles(parent_host, &created).await;
        self.emit_pi(&created, json!({ "type": "handoff_created", "project": project }));
        if self.prompt(&created, prompt, &[], None).await.is_err() {
            self.emit_pi(&created, json!({ "type": "turn_error", "message": "Handoff prompt failed to start" }));
            self.emit_pi(parent_host, json!({ "type": "notify", "message": "handoff failed: prompt failed to start", "isError": true }));
        }
    }

    fn arm_at(&self, id: String, at_epoch_ms: i64) {
        let tx = self.plan_tx.clone();
        tokio::spawn(async move {
            let wait = (at_epoch_ms - now_ms()).clamp(0, 60_000) as u64;
            tokio::time::sleep(std::time::Duration::from_millis(wait)).await;
            let _ = tx.send(Msg::Fire(id));
        });
    }

    pub fn session_file_of(&self, host_id: &str) -> Option<String> {
        self.sessions.lock().expect("sessions").get(host_id).and_then(|entry| entry.meta.lock().expect("meta").session_file.clone())
    }

    fn model_and_thinking_of(&self, host_id: &str) -> (Option<String>, Option<String>) {
        let sessions = self.sessions.lock().expect("sessions");
        let Some(entry) = sessions.get(host_id) else { return (None, None) };
        let meta = entry.meta.lock().expect("meta");
        (meta.model.clone(), meta.thinking_level.clone())
    }

    fn emit_loop(&self, host_id: &str, info: &Value, previous: Value) {
        self.emit_pi(host_id, json!({ "type": "loop_state", "info": info, "previousHostId": previous }));
    }

    fn emit_pi(&self, host_id: &str, event: Value) {
        let ctx = {
            let sessions = self.sessions.lock().expect("sessions");
            sessions.get(host_id).map(|entry| super::notify_context(entry))
        };
        if let Some((project, title, telegram_on)) = ctx {
            crate::notify::on_session_event(&project, &title, telegram_on, &event);
        }
        let _ = self.events.send(ServerFrame::Event {
            channel: "pi:event".to_string(),
            value: json!({ "hostId": host_id, "event": event }),
        });
    }

    fn emit_scheduled(&self) {
        let _ = self.events.send(ServerFrame::Event { channel: "scheduled:changed".to_string(), value: Value::Null });
    }

    fn persist_loops(&self) {
        let loops = self.loops.lock().expect("loops");
        let items: Vec<Value> = loops
            .by_host
            .values()
            .filter(|state| state.session_file.is_some() && (state.active || state.reason.as_deref() == Some("paused")))
            .map(|state| {
                json!({
                    "sessionFile": state.session_file,
                    "project": state.project,
                    "prompt": state.prompt,
                    "exitCondition": state.exit_condition,
                    "remaining": state.remaining,
                    "iteration": state.iteration,
                    "baseName": state.base_name
                })
            })
            .collect();
        drop(loops);
        let _ = settings::set(&json!({ "loops": items }));
    }

    fn persist_schedule(&self) {
        let items: Vec<Value> = self.schedule.lock().expect("schedule").items.iter().map(scheduled_json).collect();
        let path = schedule_path();
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let tmp = path.with_extension("json.tmp");
        if fs::write(&tmp, json!({ "version": 1, "items": items }).to_string()).is_ok() {
            let _ = fs::rename(&tmp, path);
        }
    }
}

impl ScheduleBook {
    pub(super) fn load() -> Self {
        let Ok(text) = fs::read_to_string(schedule_path()) else { return Self { items: Vec::new() } };
        let Ok(raw) = serde_json::from_str::<Value>(&text) else { return Self { items: Vec::new() } };
        let Some(items) = raw.get("items").and_then(Value::as_array) else { return Self { items: Vec::new() } };
        Self { items: items.iter().filter_map(parse_scheduled).collect() }
    }
}

pub(super) struct SpawnExtra<'a> {
    pub parent_session: Option<&'a str>,
    pub model: Option<&'a str>,
    pub thinking: Option<&'a str>,
}

impl Default for SpawnExtra<'_> {
    fn default() -> Self {
        Self { parent_session: None, model: None, thinking: None }
    }
}

fn parse_scheduled(value: &Value) -> Option<Scheduled> {
    Some(Scheduled {
        id: value.get("id").and_then(Value::as_str)?.to_string(),
        target_host_id: value.get("targetHostId").and_then(Value::as_str)?.to_string(),
        target_title: value.get("targetTitle").and_then(Value::as_str).unwrap_or("Session").to_string(),
        project: value.get("project").cloned().unwrap_or(Value::Null),
        text: value.get("text").and_then(Value::as_str)?.to_string(),
        images: string_list(value.get("images")),
        model: value.get("model").and_then(Value::as_str).map(str::to_string),
        thinking_level: value.get("thinkingLevel").and_then(Value::as_str).map(str::to_string),
        trigger: parse_trigger(value.get("trigger"))?,
        loop_spec: parse_loop(value.get("loop")),
        created_at: value.get("createdAt").and_then(Value::as_i64).unwrap_or(0),
    })
}

fn parse_trigger(value: Option<&Value>) -> Option<Trigger> {
    let value = value?;
    match value.get("kind").and_then(Value::as_str) {
        Some("after") => Some(Trigger::After {
            source_host_id: value.get("sourceHostId").and_then(Value::as_str)?.to_string(),
            source_title: value.get("sourceTitle").and_then(Value::as_str).unwrap_or("").to_string(),
        }),
        Some("at") => Some(Trigger::At { at_epoch_ms: value.get("atEpochMs").and_then(json_i64)? }),
        _ => None,
    }
}

fn parse_loop(value: Option<&Value>) -> Option<LoopSpec> {
    let value = value?;
    if value.is_null() {
        return None;
    }
    Some(LoopSpec {
        max_iterations: value.get("maxIterations").and_then(json_i64)?,
        exit_condition: value.get("exitCondition").and_then(Value::as_str)?.to_string(),
    })
}

fn scheduled_json(item: &Scheduled) -> Value {
    let trigger = match &item.trigger {
        Trigger::After { source_host_id, source_title } => json!({ "kind": "after", "sourceHostId": source_host_id, "sourceTitle": source_title }),
        Trigger::At { at_epoch_ms } => json!({ "kind": "at", "atEpochMs": at_epoch_ms }),
    };
    let loop_spec = item.loop_spec.as_ref().map(|spec| json!({ "maxIterations": spec.max_iterations, "exitCondition": spec.exit_condition }));
    json!({
        "id": item.id,
        "targetHostId": item.target_host_id,
        "targetTitle": item.target_title,
        "project": item.project,
        "text": item.text,
        "images": item.images,
        "model": item.model,
        "thinkingLevel": item.thinking_level,
        "trigger": trigger,
        "loop": loop_spec,
        "createdAt": item.created_at
    })
}

fn info_json(state: &LoopState) -> Value {
    json!({ "active": state.active, "remaining": state.remaining, "reason": state.reason })
}

fn watchdog_ms() -> u64 {
    std::env::var("PIWRIGHT_LOOP_WATCHDOG_MS")
        .ok()
        .and_then(|raw| raw.parse().ok())
        .unwrap_or(15_000)
}

fn check_prompt(exit_condition: &str) -> String {
    format!("Проверь условие выхода из петли: «{exit_condition}». Если оно ВЫПОЛНЕНО — вызови инструмент loop_stop и заверши ход. Если НЕ выполнено — ответь одним коротким предложением, что условие пока не выполнено, БЕЗ вызова каких-либо инструментов.")
}

fn clamp_iterations(value: i64) -> i64 {
    value.clamp(1, 999)
}

fn clean_title(title: &str) -> String {
    let trimmed = title.trim();
    let bytes = trimmed.as_bytes();
    if bytes.last() == Some(&b')') {
        if let Some(open) = trimmed.rfind(" (") {
            if trimmed[open + 2..trimmed.len() - 1].chars().all(|c| c.is_ascii_digit()) {
                let cleaned = trimmed[..open].trim();
                if !cleaned.is_empty() {
                    return cleaned.to_string();
                }
            }
        }
    }
    trimmed.to_string()
}

fn short_circuit(times: &[i64]) -> bool {
    if times.len() < 2 {
        return false;
    }
    let now = now_ms();
    let start = times.len() - 2;
    let window = [times[start], times[start + 1], now];
    window.windows(2).all(|pair| pair[1] - pair[0] < 10_000)
}

fn resolve_project(name: &str) -> Option<Value> {
    let settings = settings::get();
    let projects = settings.get("projects").and_then(Value::as_array)?;
    find_project(projects, name)
}

fn find_project(projects: &[Value], name: &str) -> Option<Value> {
    let query = settings::normalize_dir(name.trim()).to_lowercase();
    let dir_of = |project: &Value| {
        settings::normalize_dir(project.get("dir").and_then(Value::as_str).unwrap_or("")).to_lowercase()
    };
    projects
        .iter()
        .find(|project| project.get("name").and_then(Value::as_str).unwrap_or("").to_lowercase() == query)
        .cloned()
        .or_else(|| projects.iter().find(|project| dir_of(project) == query).cloned())
        .or_else(|| projects.iter().find(|project| dir_of(project).ends_with(&format!("/{query}"))).cloned())
}

fn string_list(value: Option<&Value>) -> Vec<String> {
    value.and_then(Value::as_array).map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default()
}

fn json_i64(value: &Value) -> Option<i64> {
    value.as_i64().or_else(|| value.as_f64().map(|number| number as i64))
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|time| time.as_millis() as i64).unwrap_or(0)
}

fn random_id() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("system RNG unavailable");
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn schedule_path() -> PathBuf {
    if let Some(path) = std::env::var_os("PIWRIGHT_SCHEDULE_FILE") {
        return PathBuf::from(path);
    }
    user_data_dir().join("scheduled-prompts.json")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn electron_userdata_schedule_is_read() {
        let _guard = crate::secrets::ENV_MUTEX
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let dir = std::env::temp_dir().join(format!("pwr-plan-electron-userdata-{}", std::process::id()));
        fs::remove_dir_all(&dir).ok();
        fs::create_dir_all(&dir).unwrap();
        let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests")
            .join("fixtures")
            .join("electron-userdata")
            .join("scheduled-prompts.json");
        fs::copy(&fixture, dir.join("scheduled-prompts.json")).unwrap();
        let previous = std::env::var_os("PIWRIGHT_RUST_USER_DATA");
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", &dir);
        std::env::remove_var("PIWRIGHT_SCHEDULE_FILE");
        let book = ScheduleBook::load();
        assert_eq!(book.items.len(), 1);
        assert_eq!(book.items[0].id, "sp-1");
        assert_eq!(book.items[0].text, "hello");
        match previous {
            Some(value) => std::env::set_var("PIWRIGHT_RUST_USER_DATA", value),
            None => std::env::remove_var("PIWRIGHT_RUST_USER_DATA"),
        }
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn find_project_matches_wsl_posix_path() {
        let projects = vec![
            json!({ "name": "core", "kind": "wsl", "dir": "\\\\wsl.localhost\\Ubuntu\\home\\akostin\\projects\\overseer\\core" }),
            json!({ "name": "app", "kind": "native", "dir": "D:\\Projects\\app" }),
        ];
        assert_eq!(
            find_project(&projects, "/home/akostin/projects/overseer/core").and_then(|project| project.get("name").cloned()),
            Some(json!("core"))
        );
        assert_eq!(
            find_project(&projects, "core").and_then(|project| project.get("name").cloned()),
            Some(json!("core"))
        );
        assert!(find_project(&projects, "/home/akostin/projects/other").is_none());
        assert_eq!(
            find_project(&projects, "D:\\Projects\\app").and_then(|project| project.get("name").cloned()),
            Some(json!("app"))
        );
    }
}
