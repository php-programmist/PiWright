/** Протокол-независимый контракт транспорт → UI. Порт `core/AgentEvents.kt` (нужное для фазы 2). */
import type { AskDialog } from './ask-questions'
import type { ProjectEntry } from './ipc-contracts'

/** Сигнал инструмента `handoff` (расширение → main через custom-entry `piwright:handoff`). */
export interface HandoffSignal {
  prompt: string
  model: string | null
  thinkingLevel: string | null
  project: string | null
}

/** Вызов инструмента pi: `tool_execution_start` (или `toolCall` в истории).
 *  `parentToolCallId` — вызов сделан другим инструментом (nested/субагент). */
export interface ToolCall {
  id: string
  name: string
  args: Record<string, unknown>
  parentToolCallId: string | null
}

/** Итог инструмента: текст из `result.content[]`, флаг ошибки, unified-патч (`details.patch`, у `edit`) и время выполнения (null в реплее без `durationMs`). */
export interface ToolResult {
  text: string
  isError: boolean
  patch: string | null
  durationMs: number | null
}

/** Скорость модели за ход: ttft — среднее по assistant-сообщениям до первой дельты (null в реплее — из истории невосстановим). */
export interface TurnSpeed {
  ttftMs: number | null
  tokensPerSecond: number | null
}

/** Токены одного хода. reasoningTokens — null, когда провайдер его не сообщает.
 *  durationMs — длительность хода; живой ход считает renderer, реплей — из таймстампов истории. */
export interface TurnUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number | null
  contextTokens: number | null
  speed: TurnSpeed | null
  durationMs?: number | null
}

/** Заполнение контекстного окна: токены последнего ответа модели / размер окна. */
export interface ContextUsage {
  used: number
  size: number
}

/** Суммарные токены сессии из `get_session_stats` (старт хоста и после каждого хода). */
export interface SessionTokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** Доля чтения промпта из кэша; null — промпт пуст. Порт `cacheHitOf`. */
export function cacheHitOf(inputTokens: number, cacheReadTokens: number, cacheWriteTokens: number): number | null {
  const prompt = inputTokens + cacheReadTokens + cacheWriteTokens
  if (prompt <= 0) return null
  return Math.round((cacheReadTokens * 100) / prompt)
}

/** Цвет процента заполнения: 11 бакетов по 10%, hue 120° (зелёный) → 0° (красный).
 *  Порт `PercentColor.kt` (HSB 0.9/0.7 → RGB). */
export function percentColor(p: number): string {
  const bucket = Math.min(10, Math.max(0, Math.floor(p / 10)))
  const hue = (120 * (1 - bucket / 10)) / 360
  const s = 0.9
  const v = 0.7
  const c = v * s
  const sector = hue * 6
  const x = c * (1 - Math.abs((sector % 2) - 1))
  let r = 0
  let g = 0
  let b = 0
  if (sector < 1) [r, g, b] = [c, x, 0]
  else if (sector < 2) [r, g, b] = [x, c, 0]
  else if (sector < 3) [r, g, b] = [0, c, x]
  else if (sector < 4) [r, g, b] = [0, x, c]
  else if (sector < 5) [r, g, b] = [x, 0, c]
  else [r, g, b] = [c, 0, x]
  const m = v - c
  const to = (f: number): string => Math.round((f + m) * 255)
    .toString(16)
    .padStart(2, '0')
  return `#${to(r)}${to(g)}${to(b)}`
}

/** Состояние петли PiWright (чекбокс «Петля»): remaining — сколько итераций ещё можно заспавнить.
 *  'paused' — восстановлена из настроек после рестарта приложения: настройки сохранены, цикл ждёт ручного resume. */
export type LoopStopReason =
  | 'agent'
  | 'exit'
  | 'user'
  | 'max'
  | 'short-circuit'
  | 'error'
  | 'turn-error'
  | 'paused'

export interface LoopInfo {
  active: boolean
  remaining: number
  reason: LoopStopReason | null
}

/** Авто-ретрай pi (`auto_retry_start`): попытка, пауза до следующей, текст ошибки. */
export interface AgentRetryStart {
  attempt: number
  maxAttempts: number
  delayMs: number
  errorMessage: string
}

/** Итог ретрай-цикла (`auto_retry_end`): success — ход продолжился; иначе finalError — последняя ошибка. */
export interface AgentRetryEnd {
  success: boolean
  attempt: number
  finalError: string | null
}

/** Итог компакции (`compaction_end`). reason — `manual` / `threshold` / `overflow`. */
export interface CompactionEnd {
  reason: string
  tokensBefore: number | null
  tokensAfter: number | null
  aborted: boolean
  error: string | null
  willRetry: boolean
}

/** Текст баннера на время компакции. */
export function compactionBannerText(reason: string): string {
  if (reason === 'threshold') return 'Compacting context (near the limit)…'
  if (reason === 'overflow') return 'Compacting context (overflow)…'
  return 'Compacting context…'
}

/** Итог успешной компакции для ленты. */
export function compactionSummaryText(end: CompactionEnd): string {
  const before = (end.tokensBefore ?? 0).toLocaleString('en-US')
  const after = end.tokensAfter !== null ? ` → ~${end.tokensAfter.toLocaleString('en-US')}` : ''
  const retry = end.willRetry ? ', retrying the request' : ''
  return `Context compacted: ${before}${after} tokens${retry}`
}

/** Диалог расширения pi (`extension_ui_request`), ждущий ответа пользователя. */
export type ExtensionDialog =
  | { kind: 'confirm'; title: string; message: string | null; timeoutMs: number | null }
  | { kind: 'select'; title: string; body: string | null; options: string[]; timeoutMs: number | null }
  | { kind: 'input'; title: string; placeholder: string | null; timeoutMs: number | null }
  | { kind: 'editor'; title: string; prefill: string | null; timeoutMs: number | null }
  | AskDialog

/** Ответ на диалог: confirmed у confirm, value у остальных; cancelled — закрыт без выбора. */
export type DialogAnswer =
  | { kind: 'confirmed'; confirmed: boolean }
  | { kind: 'value'; value: string }
  | { kind: 'cancelled' }

/** События транслятора (`PiEventTranslator`) — то, что renderer получает по `pi:event`. */
export type UiEvent =
  | { type: 'user_message'; text: string }
  | { type: 'injected_user_message'; text: string }
  | { type: 'assistant_delta'; text: string }
  | { type: 'thought_delta'; text: string }
  | { type: 'tool_start'; call: ToolCall }
  | { type: 'tool_update'; id: string; text: string }
  | { type: 'tool_end'; call: ToolCall; result: ToolResult }
  | { type: 'queue_update'; steering: string[]; followUp: string[] }
  | { type: 'context_usage'; used: number; size: number }
  | { type: 'session_stats'; tokens: SessionTokens }
  | { type: 'extension_status'; key: string; text: string | null }
  | { type: 'widget'; key: string; lines: string[] | null }
  | { type: 'session_name'; name: string | null }
  | { type: 'notify'; message: string; isError: boolean }
  | { type: 'compaction_start'; reason: string }
  | { type: 'compaction_end'; end: CompactionEnd }
  | { type: 'retry_start'; retry: AgentRetryStart }
  | { type: 'retry_end'; end: AgentRetryEnd }
  | { type: 'turn_result'; usage: TurnUsage }
  | { type: 'turn_error'; message: string }
  | { type: 'turn_start'; external?: boolean }
  | { type: 'turn_end'; check?: boolean; /** Ход закончился ошибкой модели — без completion-звука, статус error. */ error?: string }
  | { type: 'subagents_activity'; kind: 'started' | 'completed' | 'workflow_started' | 'workflow_settled' | 'disposed'; id: string | null }
  | { type: 'loop_state'; info: LoopInfo; previousHostId: string | null }
  | { type: 'assistant_message_start' }
  | { type: 'stream_speed'; kind: 'thinking' | 'text'; tps: number | null }
  /** Пачка событий реплея: длинная история отдаётся за один IPC вместо сотен. */
  | { type: 'replay_batch'; events: UiEvent[] }
  | { type: 'dialog_open'; id: string; dialog: ExtensionDialog }
  | { type: 'dialog_expired'; id: string }
  | { type: 'dialog_answered'; id: string; by: 'pc' | 'phone' }
  /** Handoff: main создал сессию-наследника — renderer открывает вкладку. */
  | { type: 'handoff_created'; project: ProjectEntry }
  /** Агент открыл панель браузера (browser_open_panel, гейт browserAgentPanel в session-host). */
  | { type: 'browser_open_panel' }
  /** Шаринг снят: телефонный сокет убирает строку сессии (десктопу не приходит). */
  | { type: 'session_unshared' }
